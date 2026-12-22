import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  serializeTranscriptMessage,
  type TranscriptMessage,
} from "../../transcript.js";
import type { ValidatedAttachment } from "../../attachments.js";
import {
  MAX_RUN_TRANSCRIPT_BYTES,
  type AppendRunMessagesOutcome,
  type BeginRunOptions,
  type ConversationAttachmentView,
  type ConversationProjectAssignment,
  type BegunConversationRun,
  type ConversationListQuery,
  type ConversationStore,
  type LocalTranscript,
  type CreateConversationForkCommand,
  type FinishConversationForkCommand,
  type RunContextCompaction,
  type StoredRunUsage,
  type StoredWorkspaceKind,
  type SubAgentRunRecord,
  type WorktreeConversationCommit,
} from "../../application/conversation-store.js";
import {
  emptyRunUsageTotals,
  sumRunUsageTotals,
  type RunUsageTotals,
} from "../../run-usage.js";
import {
  ConversationArchivedError,
  ConversationBusyError,
  ConversationStateError,
  RunAlreadyAcceptedError,
  type ConversationSummaryView,
  type ConversationView,
  type ExecutionMode,
  type RunSteeringMessageView,
  type SubAgentRunView,
} from "../../domain/conversation.js";
import {
  ConversationHasOpenChildError,
  ConversationNotRootError,
  type ConversationFinishResult,
  type ConversationForkView,
  type ConversationChainEntry,
} from "../../domain/conversation-fork.js";
import {
  insertForkConversation,
  closeForkConversation,
} from "./conversation-fork-writes.js";
import {
  assertForkOpen,
  isSeqVisible,
  readConversationAnchors,
  readForkRedirect,
  readLocalTranscript,
  readConversationChain,
  readForkRow,
  readInheritedMessages,
  readOpenChildId,
  readVisibleReturns,
  readVisibleTranscript,
} from "./conversation-forks.js";
import {
  nextConversationSeq,
  settlePendingReturns,
} from "./conversation-seq.js";
import {
  insertContextCompactions,
  readConversationCompactions,
  validateRunContextCompactions,
} from "./context-compactions.js";
import {
  expectInteger,
  expectString,
  findLatestCompletedRun,
  mapConversationSummaryRow,
  readConversationSummaryRow,
  mapRunRow,
  mapSteeringMessageRow,
  mapTurnRow,
  readConversationRow,
  readRunRow,
  toConversationProject,
  toConversationSummary,
  type ConversationRow,
  type RunRow,
} from "./rows.js";
import {
  inactiveRunError,
  openNewTurn,
  reopenTurnForRetry,
} from "./run-lifecycle.js";
import {
  aggregateRunUsageTotals,
  insertRunModelCallSuffix,
  readRunUsageTotals,
  validateRunModelCalls,
} from "./run-model-calls.js";
import { SQLiteSubAgentRunStore } from "./sub-agent-runs.js";
import {
  finishToolBatch,
  readPendingToolBatch,
  recoverRunTranscript,
  runTranscriptStats,
  savePendingToolResult,
  writeRunMessages,
} from "./run-transcript.js";
import { immediateTransaction } from "./transaction.js";

export const MAX_SQLITE_RUN_TRANSCRIPT_BYTES = MAX_RUN_TRANSCRIPT_BYTES;

export class SQLiteConversationStore implements ConversationStore {
  readonly #subAgentRuns: SQLiteSubAgentRunStore;

  constructor(private readonly database: DatabaseSync) {
    this.#subAgentRuns = new SQLiteSubAgentRunStore(database);
  }

  createConversation(
    canonicalWorkspaceRoot: string,
    executionMode: ExecutionMode,
    project?: ConversationProjectAssignment,
    workspaceKind?: StoredWorkspaceKind,
  ): ConversationView {
    return immediateTransaction(this.database, () => {
      const id = this.insertConversation(
        canonicalWorkspaceRoot,
        executionMode,
        project,
        workspaceKind,
      );
      return this.getConversation(id);
    });
  }

  createWorktreeConversation(
    commit: WorktreeConversationCommit,
  ): ConversationView {
    return immediateTransaction(this.database, () => {
      const id = this.insertConversation(
        commit.canonicalWorkspaceRoot,
        commit.executionMode,
        commit.project,
        commit.workspaceKind,
      );
      const updated = this.database.prepare(`
        UPDATE worktree_operations
        SET status = 'completed', conversation_id = $conversationId
        WHERE id = $operationId
          AND status = 'started'
      `).run({
        "$conversationId": id,
        "$operationId": commit.worktreeOperationId,
      });
      if (updated.changes !== 1) {
        throw new ConversationStateError(
          `Worktree operation ${commit.worktreeOperationId} is not started.`,
        );
      }
      return this.getConversation(id);
    });
  }

  recordConversationProject(
    conversationId: string,
    project: ConversationProjectAssignment,
  ): boolean {
    const updated = this.database.prepare(`
      UPDATE conversations
      SET project_key = $projectKey, project_root = $projectRoot
      WHERE id = $conversationId
        AND project_key IS NULL
        AND project_root IS NULL
    `).run({
      "$projectKey": project.projectKey,
      "$projectRoot": project.projectRoot,
      "$conversationId": conversationId,
    });
    return updated.changes === 1;
  }

  private insertConversation(
    canonicalWorkspaceRoot: string,
    executionMode: ExecutionMode,
    project: ConversationProjectAssignment | undefined,
    workspaceKind: StoredWorkspaceKind | undefined,
  ): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.database.prepare(`
      INSERT INTO conversations (
        id,
        revision,
        workspace_root,
        execution_mode,
        project_key,
        project_root,
        workspace_kind,
        active_run_id,
        created_at,
        updated_at
      ) VALUES (
        $id, 0, $workspaceRoot, $executionMode, $projectKey, $projectRoot,
        $workspaceKind, NULL, $now, $now
      )
    `).run({
      "$id": id,
      "$workspaceRoot": canonicalWorkspaceRoot,
      "$executionMode": executionMode,
      "$projectKey": project?.projectKey ?? null,
      "$projectRoot": project?.projectRoot ?? null,
      "$workspaceKind": workspaceKind ?? null,
      "$now": now,
    });
    return id;
  }

  recordConversationMembership(
    conversationId: string,
    project: ConversationProjectAssignment,
    workspaceKind: StoredWorkspaceKind,
  ): boolean {
    // 归属与目录类型同一条 UPDATE：要么都写，要么都不写。
    const updated = this.database.prepare(`
      UPDATE conversations
      SET
        project_key = $projectKey,
        project_root = $projectRoot,
        workspace_kind = $workspaceKind
      WHERE id = $conversationId
        AND project_key IS NULL
        AND project_root IS NULL
    `).run({
      "$projectKey": project.projectKey,
      "$projectRoot": project.projectRoot,
      "$workspaceKind": workspaceKind,
      "$conversationId": conversationId,
    });
    return updated.changes === 1;
  }

  recordConversationWorkspaceKind(
    conversationId: string,
    kind: StoredWorkspaceKind,
  ): void {
    this.database.prepare(`
      UPDATE conversations
      SET workspace_kind = $workspaceKind
      WHERE id = $conversationId
        AND workspace_kind IS NULL
    `).run({
      "$workspaceKind": kind,
      "$conversationId": conversationId,
    });
  }

  getConversation(conversationId: string): ConversationView {
    const conversation = this.getConversationRow(conversationId);
    const turns = this.database.prepare(`
      SELECT
        id,
        conversation_id,
        position,
        user_message,
        opening_seq,
        status,
        created_at,
        updated_at
      FROM turns
      WHERE conversation_id = $conversationId
      ORDER BY position ASC
    `).all({ "$conversationId": conversationId }).map(mapTurnRow);
    const runsByTurn = new Map<string, RunRow[]>();
    let usageByRun = new Map<string, RunUsageTotals>();
    if (turns.length > 0) {
      const runs = this.database.prepare(`
        SELECT
          runs.id,
          runs.turn_id,
          runs.attempt,
          runs.status,
          runs.final_answer,
          runs.message_count,
          runs.transcript_bytes,
          runs.error_code,
          runs.error_message,
          runs.internal_error,
          runs.created_at,
          runs.updated_at
        FROM runs
        INNER JOIN turns ON turns.id = runs.turn_id
        WHERE turns.conversation_id = $conversationId
        ORDER BY turns.position ASC, runs.attempt ASC
      `).all({ "$conversationId": conversationId }).map(mapRunRow);
      for (const run of runs) {
        const turnRuns = runsByTurn.get(run.turnId);
        if (turnRuns === undefined) {
          runsByTurn.set(run.turnId, [run]);
        } else {
          turnRuns.push(run);
        }
      }
      usageByRun = aggregateRunUsageTotals(this.database, conversationId);
    }

    const steeringMessages = this.listConversationRunSteeringMessages(
      conversationId,
    );
    const subAgentRuns = this.#subAgentRuns.listByConversation(conversationId);
    const attachmentsByTurn = this.listTurnAttachments(conversationId);
    const firstSeqsByRun = this.#readRunFirstSeqs(conversationId);
    const anchors = readConversationAnchors(this.database, conversationId);
    const forkRow = readForkRow(this.database, conversationId);

    return {
      id: conversation.id,
      revision: conversation.revision,
      executionMode: conversation.executionMode,
      title: conversation.title,
      workspace: {
        name: basename(conversation.workspaceRoot) ||
          conversation.workspaceRoot,
        canonicalPath: conversation.workspaceRoot,
      },
      project: toConversationProject(conversation),
      workspaceKind: conversation.workspaceKind,
      workspaceStatus: {
        kind: "unknown",
        branch: { status: "unknown" },
        availability: { status: "available" },
      },
      archived: conversation.archived,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      usage: sumRunUsageTotals(usageByRun.values()),
      fork: forkRow === null
        ? null
        : {
            parentId: forkRow.parentId,
            forkSeq: forkRow.forkSeq,
            state: forkRow.state,
          },
      chain: readConversationChain(this.database, conversationId),
      inherited: readInheritedMessages(this.database, conversationId),
      returns: readVisibleReturns(this.database, conversationId),
      anchors,
      defaultForkSeq: this.#readDefaultForkSeq(
        conversation.activeRunId,
        conversationId,
        anchors,
      ),
      turns: turns.map((turn) => {
        const runs = runsByTurn.get(turn.id) ?? [];
        const completedRun = findLatestCompletedRun(runs);
        const attachments = attachmentsByTurn.get(turn.id);
        return {
          id: turn.id,
          userMessage: turn.userMessage,
          openingSeq: turn.openingSeq,
          ...(attachments === undefined
            ? {}
            : { attachments }),
          ...(completedRun?.finalAnswer === null ||
              completedRun?.finalAnswer === undefined
            ? {}
            : { assistantMessage: completedRun.finalAnswer }),
          status: turn.status,
          createdAt: turn.createdAt,
          updatedAt: turn.updatedAt,
          runs: runs.map((run) => ({
            id: run.id,
            attempt: run.attempt,
            status: run.status,
            firstSeq: firstSeqsByRun.get(run.id) ?? null,
            ...(run.errorCode === null || run.errorMessage === null
              ? {}
              : {
                  error: {
                    code: run.errorCode,
                    message: run.errorMessage,
                  },
                }),
            usage: usageByRun.get(run.id) ?? emptyRunUsageTotals(),
            steeringMessages: steeringMessages.get(run.id) ?? [],
            subAgentRuns: subAgentRuns.get(run.id) ?? [],
            createdAt: run.createdAt,
            updatedAt: run.updatedAt,
          })),
        };
      }),
    };
  }

  /**
   * 查询每个 Run 写入的第一条消息的序号（seq）。
   * 首次运行取用户提问的序号，重试取本次新增的第一条消息的序号。
   * 没有新增消息的重试不出现在结果中。
   */
  #readRunFirstSeqs(conversationId: string): Map<string, number> {
    const rows = this.database.prepare(`
      SELECT transcript_messages.run_id AS run_id, MIN(transcript_messages.seq) AS first_seq
      FROM transcript_messages
      INNER JOIN runs ON runs.id = transcript_messages.run_id
      INNER JOIN turns ON turns.id = runs.turn_id
      WHERE turns.conversation_id = $conversationId
      GROUP BY transcript_messages.run_id
    `).all({ "$conversationId": conversationId });
    const result = new Map<string, number>();
    for (const row of rows) {
      result.set(
        expectString(row.run_id, "run_id"),
        expectInteger(row.first_seq, "first_seq"),
      );
    }
    return result;
  }

  /**
   * 顶部「分叉」的默认位置：运行中取本轮已提交的开场消息，空闲取最近的历史入口。
   * 没有可用锚点时返回 null，界面据此禁用入口。
   */
  #readDefaultForkSeq(
    activeRunId: string | null,
    conversationId: string,
    anchors: readonly { readonly seq: number }[],
  ): number | null {
    if (activeRunId !== null) {
      const running = this.database.prepare(`
        SELECT opening_seq
        FROM turns
        WHERE conversation_id = $conversationId
          AND status = 'running'
        ORDER BY position DESC
        LIMIT 1
      `).get({ "$conversationId": conversationId });
      if (running !== undefined) {
        return expectInteger(running.opening_seq, "opening_seq");
      }
    }
    return anchors.at(-1)?.seq ?? null;
  }

  findFork(conversationId: string): ConversationForkView | null {
    this.getConversationRow(conversationId);
    const fork = readForkRow(this.database, conversationId);
    return fork === null
      ? null
      : {
          parentId: fork.parentId,
          forkSeq: fork.forkSeq,
          state: fork.state,
        };
  }

  readConversationChain(
    conversationId: string,
  ): readonly ConversationChainEntry[] {
    this.getConversationRow(conversationId);
    return readConversationChain(this.database, conversationId);
  }

  readForkRedirect(
    conversationId: string,
  ): { readonly id: string; readonly archived: boolean } | undefined {
    return readForkRedirect(this.database, conversationId);
  }

  readLocalTranscript(conversationId: string): LocalTranscript {
    this.getConversationRow(conversationId);
    return readLocalTranscript(this.database, conversationId);
  }

  createFork(command: CreateConversationForkCommand): string {
    return immediateTransaction(this.database, () =>
      insertForkConversation(this.database, command)
    );
  }

  finishFork(command: FinishConversationForkCommand): ConversationFinishResult {
    return immediateTransaction(this.database, () =>
      closeForkConversation(this.database, command)
    );
  }

  getActiveRunId(conversationId: string): string | undefined {
    const conversation = this.getConversationRow(conversationId);
    // 已结束的子会话不再对外提供运行状态，避免向已回收的轮次追加消息。
    assertForkOpen(this.database, conversationId);
    return conversation.activeRunId ?? undefined;
  }

  /**
   * 设置会话标题，`null` 表示回到工作区名。只改 `title`，不动 `updated_at` 和
   * `revision`：改名不属于会话活动，列表位置和内容版本都应保持原样。
   * 运行中的会话不允许改名。返回会话摘要，调用方不需要轮次、Run 和用量。
   */
  renameConversation(
    conversationId: string,
    title: string | null,
  ): ConversationSummaryView {
    immediateTransaction(this.database, () => {
      const conversation = this.getConversationRow(conversationId);
      if (conversation.archived) {
        throw new ConversationArchivedError(conversationId);
      }
      if (conversation.activeRunId !== null) {
        throw new ConversationBusyError(conversationId);
      }
      const renamed = this.database.prepare(`
        UPDATE conversations
        SET title = $title
        WHERE id = $conversationId
          AND active_run_id IS NULL
      `).run({
        "$title": title,
        "$conversationId": conversationId,
      });
      if (renamed.changes !== 1) {
        throw new ConversationBusyError(conversationId);
      }
    });
    return toConversationSummary(
      readConversationSummaryRow(this.database, conversationId),
    );
  }

  deleteConversation(conversationId: string): void {
    immediateTransaction(this.database, () => {
      const conversation = this.getConversationRow(conversationId);
      this.#assertRootWithoutOpenChild(conversationId);
      if (conversation.activeRunId !== null) {
        throw new ConversationBusyError(conversationId);
      }
      // 关系表的 parent_id 是 RESTRICT，必须先按叶到根删掉全部后代。
      for (const descendantId of this.#readDescendantIds(conversationId)) {
        this.database.prepare(`
          DELETE FROM conversations WHERE id = $conversationId
        `).run({ "$conversationId": descendantId });
      }
      const deleted = this.database.prepare(`
        DELETE FROM conversations
        WHERE id = $conversationId
      `).run({ "$conversationId": conversationId });
      if (deleted.changes !== 1) {
        throw new ConversationStateError(
          `Conversation ${conversationId} could not be deleted.`,
        );
      }
    });
  }

  /** 归档与永久删除只接受根会话，且必须没有未结束的后代。 */
  #assertRootWithoutOpenChild(conversationId: string): void {
    if (readForkRow(this.database, conversationId) !== null) {
      throw new ConversationNotRootError(conversationId);
    }
    const openChildId = readOpenChildId(this.database, conversationId);
    if (openChildId !== undefined) {
      throw new ConversationHasOpenChildError(conversationId, openChildId);
    }
  }

  /** 全部后代，叶在前；`parent_id` 的外键是 RESTRICT，删除顺序必须从叶到根。 */
  #readDescendantIds(conversationId: string): readonly string[] {
    const rows = this.database.prepare(`
      WITH RECURSIVE descendants(id, depth) AS (
        SELECT child_id, 1
        FROM conversation_forks
        WHERE parent_id = $conversationId
        UNION ALL
        SELECT conversation_forks.child_id, descendants.depth + 1
        FROM conversation_forks
        INNER JOIN descendants
          ON conversation_forks.parent_id = descendants.id
      )
      SELECT id FROM descendants ORDER BY depth DESC
    `).all({ "$conversationId": conversationId });
    return rows.map((row) => expectString(row.id, "id"));
  }

  findConversationProject(projectKey: string): ConversationProjectAssignment | undefined {
    const row = this.database.prepare(`
      SELECT project_key, project_root FROM conversations
      WHERE project_key = ?
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get(projectKey);
    if (row === undefined) return undefined;
    return {
      projectKey: expectString(row.project_key, "project_key"),
      projectRoot: expectString(row.project_root, "project_root"),
    };
  }

  listConversations(
    query: ConversationListQuery,
  ): readonly ConversationSummaryView[] {
    if (!Number.isSafeInteger(query.limit) || query.limit <= 0) {
      throw new Error("Conversation list limit must be a positive integer.");
    }
    const select =
      `SELECT
        id,
        revision,
        workspace_root,
        execution_mode,
        title,
        project_key,
        project_root,
        workspace_kind,
        archived,
        created_at,
        updated_at
        FROM conversations`;
    // 侧栏只列根会话：子会话在分页和计数之前排除，分叉链通过详情导航。
    const filters = [
      `NOT EXISTS (
        SELECT 1 FROM conversation_forks
        WHERE conversation_forks.child_id = conversations.id
      )`,
      ...(query.archived === undefined ? [] : ["archived = $archived"]),
    ];
    const whereClause = `WHERE ${filters.join(" AND ")}`;
    const commonParams = {
      ...(query.archived === undefined
        ? {}
        : { "$archived": query.archived ? 1 : 0 }),
    };
    const rows =
      query.after === undefined
        ? this.database.prepare(`
            ${select}
            ${whereClause}
            ORDER BY updated_at DESC, id DESC
            LIMIT $limit
          `).all({ ...commonParams, "$limit": query.limit })
        : this.database.prepare(`
            ${select}
            ${whereClause}
            AND (updated_at < $updatedAt OR (updated_at = $updatedAt AND id < $id))
            ORDER BY updated_at DESC, id DESC
            LIMIT $limit
          `).all({
            "$updatedAt": query.after.updatedAt,
            "$id": query.after.id,
            ...commonParams,
            "$limit": query.limit,
          });
    return rows.map((row) =>
      toConversationSummary(mapConversationSummaryRow(row))
    );
  }

  hasActiveConversationAt(
    exceptConversationId: string,
    workspaceRoot: string,
  ): boolean {
    // 已结束的子会话不再占用工作目录：它们的轮次已回收，只剩用于跳转的基础行。
    const row = this.database.prepare(`
      SELECT id
      FROM conversations
      WHERE workspace_root = $workspaceRoot
        AND archived = 0
        AND id <> $conversationId
        AND NOT EXISTS (
          SELECT 1
          FROM conversation_forks
          WHERE conversation_forks.child_id = conversations.id
            AND conversation_forks.state <> 'open'
        )
      LIMIT 1
    `).get({
      "$workspaceRoot": workspaceRoot,
      "$conversationId": exceptConversationId,
    });
    return row !== undefined;
  }

  archiveConversation(conversationId: string): void {
    immediateTransaction(this.database, () => {
      const conversation = this.getConversationRow(conversationId);
      // 目录操作已在事务外完成；这里复查根与后代状态，避免跨异步等待持有写锁。
      this.#assertRootWithoutOpenChild(conversationId);
      if (conversation.activeRunId !== null) {
        throw new ConversationBusyError(conversationId);
      }
      if (conversation.archived) {
        throw new ConversationArchivedError(conversationId);
      }
      const now = new Date().toISOString();
      const updated = this.database.prepare(`
        UPDATE conversations
        SET
          archived = 1,
          revision = revision + 1,
          updated_at = $now
        WHERE id = $conversationId
          AND active_run_id IS NULL
          AND archived = 0
      `).run({
        "$now": now,
        "$conversationId": conversationId,
      });
      if (updated.changes !== 1) {
        throw new ConversationStateError(
          `Conversation ${conversationId} could not be archived.`,
        );
      }
    });
  }

  beginRun(
    conversationId: string,
    input: string,
    runId: string,
    { attempt = 1, attachments = [], idempotencyKey }: BeginRunOptions = {},
  ): BegunConversationRun {
    if (!Number.isInteger(attempt) || attempt < 1) {
      throw new Error("attempt must be a positive integer.");
    }
    if (attempt === 1 && attachments.some((attachment) => attachment.data.byteLength === 0)) {
      throw new Error("Attachments must contain non-empty image data.");
    }
    return immediateTransaction(this.database, () => {
      const conversation = this.getConversationRow(conversationId);
      // 已结束的子会话已回收本地轮次，不能再开轮；Lark 等非 HTTP 入口也走这里。
      assertForkOpen(this.database, conversationId);
      if (attempt === 1) this.#assertFreshIdempotencyKey(conversationId, idempotencyKey);
      if (conversation.archived) {
        throw new ConversationArchivedError(conversationId);
      }
      if (conversation.activeRunId !== null) {
        throw new ConversationBusyError(conversationId);
      }

      const now = new Date().toISOString();
      // 开场 user 消息要等 runs 行落库后再插入：transcript_messages.run_id
      // 有指向 runs(id) 的外键。attempt >= 2 的重试沿用原有开场消息。
      const opened = attempt === 1
        ? openNewTurn(this.database, conversationId, input, now, idempotencyKey)
        : {
            turnId: reopenTurnForRetry(
              this.database,
              conversationId,
              attempt,
              now,
            ),
            openingSeq: undefined,
          };

      this.database.prepare(`
        INSERT INTO runs (
          id,
          turn_id,
          attempt,
          status,
          final_answer,
          message_count,
          transcript_bytes,
          created_at,
          updated_at
        ) VALUES (
          $id,
          $turnId,
          $attempt,
          'running',
          NULL,
          NULL,
          NULL,
          $now,
          $now
        )
      `).run({
        "$id": runId,
        "$turnId": opened.turnId,
        "$attempt": attempt,
        "$now": now,
      });

      if (opened.openingSeq !== undefined) {
        const attachmentIds = this.#insertTurnAttachments(opened.turnId, attachments);
        this.database.prepare(`
          INSERT INTO transcript_messages (
            conversation_id,
            seq,
            run_id,
            role,
            message_json
          ) VALUES (
            $conversationId,
            $seq,
            $runId,
            'user',
            $messageJson
          )
        `).run({
          "$conversationId": conversationId,
          "$seq": opened.openingSeq,
          "$runId": runId,
          "$messageJson": serializeTranscriptMessage({
            role: "user",
            content: input,
            ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
          }),
        });
      }

      const updated = this.database.prepare(`
        UPDATE conversations
        SET
          active_run_id = $runId,
          revision = revision + 1,
          updated_at = $now
        WHERE id = $conversationId
          AND active_run_id IS NULL
      `).run({
        "$runId": runId,
        "$now": now,
        "$conversationId": conversationId,
      });
      if (updated.changes !== 1) {
        throw new ConversationBusyError(conversationId);
      }

      return {
        conversationId,
        turnId: opened.turnId,
        runId,
        workspaceRoot: conversation.workspaceRoot,
        executionMode: conversation.executionMode,
        projectKey: conversation.projectKey,
        projectRoot: conversation.projectRoot,
        workspaceKind: conversation.workspaceKind,
      };
    });
  }

  #insertTurnAttachments(
    turnId: string,
    attachments: readonly ValidatedAttachment[],
  ): string[] {
    if (attachments.length === 0) return [];

    const insertAttachment = this.database.prepare(`
      INSERT INTO turn_attachments (
        id,
        turn_id,
        position,
        filename,
        media_type,
        width,
        height,
        data
      ) VALUES (
        $id,
        $turnId,
        $position,
        $filename,
        $mediaType,
        $width,
        $height,
        $data
      )
    `);
    const attachmentIds: string[] = [];
    for (const [position, attachment] of attachments.entries()) {
      insertAttachment.run({
        "$id": attachment.id,
        "$turnId": turnId,
        "$position": position,
        "$filename": attachment.name,
        "$mediaType": attachment.mediaType,
        "$width": attachment.width,
        "$height": attachment.height,
        "$data": attachment.data,
      });
      attachmentIds.push(attachment.id);
    }
    return attachmentIds;
  }

  listTurnAttachments(
    conversationId: string,
  ): Map<string, readonly ConversationAttachmentView[]> {
    this.getConversationRow(conversationId);
    const rows = this.database.prepare(`
      SELECT
        turn_attachments.id,
        turn_attachments.turn_id,
        turn_attachments.position,
        turn_attachments.filename,
        turn_attachments.media_type,
        turn_attachments.width,
        turn_attachments.height
      FROM turn_attachments
      INNER JOIN turns ON turns.id = turn_attachments.turn_id
      WHERE turns.conversation_id = $conversationId
      ORDER BY turn_attachments.turn_id ASC, turn_attachments.position ASC
    `).all({ "$conversationId": conversationId });
    const result = new Map<string, ConversationAttachmentView[]>();
    for (const row of rows) {
      const turnId = expectString(row.turn_id, "turn_id");
      const attachments = result.get(turnId) ?? [];
      attachments.push({
        id: expectString(row.id, "id"),
        name: expectString(row.filename, "filename"),
        mediaType: expectString(row.media_type, "media_type"),
        width: expectInteger(row.width, "width"),
        height: expectInteger(row.height, "height"),
      });
      result.set(turnId, attachments);
    }
    return result;
  }

  readAttachment(
    conversationId: string,
    attachmentId: string,
  ): { readonly mediaType: string; readonly data: Buffer } | undefined {
    this.getConversationRow(conversationId);
    // 已结束的子会话没有可访问入口：本地轮次已回收，继承图片也不再对外提供。
    assertForkOpen(this.database, conversationId);
    // 附件先按可见段校验：轮次开场落在继承范围内才算可见，越界按不存在处理。
    const row = this.database.prepare(`
      SELECT
        turn_attachments.media_type AS media_type,
        turn_attachments.data AS data,
        turns.conversation_id AS owner_conversation_id,
        turns.opening_seq AS opening_seq
      FROM turn_attachments
      INNER JOIN turns ON turns.id = turn_attachments.turn_id
      WHERE turn_attachments.id = $attachmentId
    `).get({ "$attachmentId": attachmentId });
    if (row === undefined) return undefined;
    const visible = isSeqVisible(
      this.database,
      conversationId,
      expectString(row.owner_conversation_id, "conversation_id"),
      expectInteger(row.opening_seq, "opening_seq"),
    );
    if (!visible) return undefined;
    const mediaType = expectString(row.media_type, "media_type");
    const data = row.data;
    if (!(data instanceof Uint8Array)) {
      throw new Error("SQLite column data has an invalid value.");
    }
    return { mediaType, data: Buffer.from(data) };
  }

  loadAttachment(
    attachmentId: string,
  ): { readonly mediaType: string; readonly data: Buffer } | undefined {
    const row = this.database.prepare(`
      SELECT media_type, data
      FROM turn_attachments
      WHERE id = $attachmentId
    `).get({ "$attachmentId": attachmentId });
    if (row === undefined) return undefined;
    const mediaType = expectString(row.media_type, "media_type");
    const data = row.data;
    if (!(data instanceof Uint8Array)) {
      throw new Error("SQLite column data has an invalid value.");
    }
    return { mediaType, data: Buffer.from(data) };
  }

  loadAttachmentSize(
    attachmentId: string,
  ): number | undefined {
    const row = this.database.prepare(`
      SELECT length(data) AS size
      FROM turn_attachments WHERE id = $attachmentId
    `).get({ "$attachmentId": attachmentId });
    return row === undefined ? undefined : expectInteger(row.size, "size");
  }

  findIdempotentRun(conversationId: string, idempotencyKey: string): string | undefined {
    const row = this.database.prepare(`
      SELECT runs.id
      FROM runs
      INNER JOIN turns ON turns.id = runs.turn_id
      WHERE turns.conversation_id = $conversationId
        AND turns.idempotency_key = $idempotencyKey
        AND runs.attempt = 1
    `).get({ "$conversationId": conversationId, "$idempotencyKey": idempotencyKey });
    return row === undefined ? undefined : expectString(row.id, "id");
  }

  #assertFreshIdempotencyKey(conversationId: string, idempotencyKey: string | undefined): void {
    if (idempotencyKey === undefined) return;
    const existingRunId = this.findIdempotentRun(conversationId, idempotencyKey);
    if (existingRunId !== undefined) {
      throw new RunAlreadyAcceptedError(conversationId, existingRunId);
    }
  }

  recordRunSystemPrompt(
    conversationId: string,
    turnId: string,
    runId: string,
    systemPrompt: string,
  ): void {
    if (systemPrompt.trim() === "") {
      throw new Error("systemPrompt must not be empty.");
    }
    immediateTransaction(this.database, () => {
      this.assertActiveRun(conversationId, turnId, runId);
      const now = new Date().toISOString();
      const updated = this.database.prepare(`
        UPDATE runs
        SET
          system_prompt = $systemPrompt,
          updated_at = $now
        WHERE id = $runId
          AND turn_id = $turnId
          AND status = 'running'
          AND system_prompt IS NULL
      `).run({
        "$systemPrompt": systemPrompt,
        "$now": now,
        "$runId": runId,
        "$turnId": turnId,
      });
      if (updated.changes !== 1) {
        throw inactiveRunError(conversationId, runId);
      }
    });
  }

  loadConversationTranscript(
    conversationId: string,
  ): readonly TranscriptMessage[] {
    const { activeRunId } = this.getConversationRow(conversationId);
    const messages = readVisibleTranscript(this.database, conversationId);
    if (activeRunId === null) return messages;
    return [...messages, ...readPendingToolBatch(this.database, activeRunId)];
  }

  loadConversationCompactions(
    conversationId: string,
  ): readonly RunContextCompaction[] {
    this.getConversationRow(conversationId);
    return readConversationCompactions(this.database, conversationId);
  }

  listRunSteeringMessages(
    runId: string,
  ): readonly RunSteeringMessageView[] {
    return this.database.prepare(`
      SELECT
        transcript_messages.seq AS seq,
        transcript_messages.message_json AS message_json
      FROM transcript_messages
      INNER JOIN runs ON runs.id = transcript_messages.run_id
      INNER JOIN turns ON turns.id = runs.turn_id
      WHERE transcript_messages.run_id = $runId
        AND transcript_messages.role = 'user'
        AND transcript_messages.seq <> turns.opening_seq
        AND json_extract(transcript_messages.message_json, '$.source') IS NULL
      ORDER BY transcript_messages.seq ASC
    `).all({ "$runId": runId }).map(mapSteeringMessageRow);
  }

  private listConversationRunSteeringMessages(
    conversationId: string,
  ): Map<string, readonly RunSteeringMessageView[]> {
    const rows = this.database.prepare(`
      SELECT
        transcript_messages.run_id AS run_id,
        transcript_messages.seq AS seq,
        transcript_messages.message_json AS message_json
      FROM transcript_messages
      INNER JOIN runs ON runs.id = transcript_messages.run_id
      INNER JOIN turns ON turns.id = runs.turn_id
      WHERE turns.conversation_id = $conversationId
        AND transcript_messages.role = 'user'
        AND transcript_messages.seq <> turns.opening_seq
        AND json_extract(transcript_messages.message_json, '$.source') IS NULL
      ORDER BY transcript_messages.run_id ASC, transcript_messages.seq ASC
    `).all({ "$conversationId": conversationId });
    const result = new Map<string, RunSteeringMessageView[]>();
    for (const row of rows) {
      const runId = expectString(row.run_id, "run_id");
      const entry = result.get(runId) ?? [];
      entry.push(mapSteeringMessageRow(row));
      result.set(runId, entry);
    }
    return result;
  }

  appendRunMessages(
    conversationId: string,
    turnId: string,
    runId: string,
    messages: readonly TranscriptMessage[],
    outcome: AppendRunMessagesOutcome,
  ): void {
    const status = outcome.status;
    const finalAnswer = outcome.finalAnswer ?? null;
    const validatedCompactions = validateRunContextCompactions(
      outcome.contextCompactions ?? [],
    );
    const validatedModelCalls = validateRunModelCalls(
      outcome.modelCalls ?? [],
    );

    immediateTransaction(this.database, () => {
      this.assertActiveRun(conversationId, turnId, runId);
      const now = new Date().toISOString();

      let messagesToWrite = messages;
      if (status !== "running" || messages.some((message) => message.role === "tool")) {
        // 工具批次完成或 Run 结束时，清理暂存结果并确定要写入的消息。
        messagesToWrite = finishToolBatch(this.database, runId, messages);
      }
      const nextSeq = writeRunMessages(this.database, conversationId, runId, messagesToWrite);

      let pendingBytes = 0;
      if (outcome.pendingToolResult !== undefined) {
        pendingBytes = savePendingToolResult(this.database, runId, outcome.pendingToolResult);
      }
      const stats = runTranscriptStats(this.database, conversationId, turnId, runId);
      if (stats.bytes + pendingBytes > MAX_SQLITE_RUN_TRANSCRIPT_BYTES) {
        throw new Error(
          `Run transcript exceeds ${MAX_SQLITE_RUN_TRANSCRIPT_BYTES} bytes.`,
        );
      }
      // 压缩切点是可见数组下标；此时待定回传还没结算，正与本轮请求使用的视图一致。
      insertContextCompactions(this.database, conversationId, validatedCompactions);
      if (status === "running") return;

      // 先追加本轮实际后缀，再给待定回传连续编号：回传因此始终排在本轮之后。
      settlePendingReturns(this.database, conversationId, nextSeq);
      insertRunModelCallSuffix(this.database, runId, validatedModelCalls);

      const updatedRun = this.database.prepare(`
        UPDATE runs
        SET
          status = $status,
          final_answer = $finalAnswer,
          message_count = $messageCount,
          transcript_bytes = $transcriptBytes,
          error_code = $errorCode,
          error_message = $errorMessage,
          internal_error = $internalError,
          updated_at = $now
        WHERE id = $runId
          AND turn_id = $turnId
          AND status = 'running'
      `).run({
        "$status": status,
        "$finalAnswer": finalAnswer,
        "$messageCount": stats.count,
        "$transcriptBytes": stats.bytes,
        "$errorCode": outcome.errorCode ?? null,
        "$errorMessage": outcome.errorMessage ?? null,
        "$internalError": outcome.internalError ?? null,
        "$now": now,
        "$runId": runId,
        "$turnId": turnId,
      });
      const updatedTurn = this.database.prepare(`
        UPDATE turns
        SET status = $status, updated_at = $now
        WHERE id = $turnId
          AND conversation_id = $conversationId
          AND status = 'running'
      `).run({
        "$status": status,
        "$now": now,
        "$turnId": turnId,
        "$conversationId": conversationId,
      });
      const updatedConversation = this.database.prepare(`
        UPDATE conversations
        SET
          active_run_id = NULL,
          revision = revision + 1,
          updated_at = $now
        WHERE id = $conversationId
          AND active_run_id = $runId
      `).run({
        "$now": now,
        "$conversationId": conversationId,
        "$runId": runId,
      });
      if (
        updatedRun.changes !== 1 ||
        updatedTurn.changes !== 1 ||
        updatedConversation.changes !== 1
      ) {
        throw inactiveRunError(conversationId, runId);
      }
    });
  }

  recoverStaleRuns(): number {
    return immediateTransaction(this.database, () => {
      const conversationIds = this.database.prepare(`
        SELECT id
        FROM conversations
        WHERE active_run_id IS NOT NULL
          OR EXISTS (
            SELECT 1
            FROM turns
            WHERE turns.conversation_id = conversations.id
              AND turns.status = 'running'
          )
          OR EXISTS (
            SELECT 1
            FROM turns
            INNER JOIN runs ON runs.turn_id = turns.id
            WHERE turns.conversation_id = conversations.id
              AND runs.status = 'running'
          )
      `).all().map((row) => expectString(row.id, "id"));
      // 父会话没有活动 Run、但有回传等在运行中写入，也要结算一次。
      const pendingParentIds = this.database.prepare(`
        SELECT DISTINCT parent_id AS id
        FROM conversation_forks
        WHERE state = 'returned'
          AND return_seq IS NULL
          AND NOT EXISTS (
            SELECT 1
            FROM conversations
            WHERE conversations.id = conversation_forks.parent_id
              AND conversations.active_run_id IS NOT NULL
          )
      `).all().map((row) => expectString(row.id, "id"));
      if (conversationIds.length === 0 && pendingParentIds.length === 0) {
        return 0;
      }

      const now = new Date().toISOString();
      const staleRuns = this.database.prepare(`
        SELECT runs.id, runs.turn_id FROM runs JOIN turns ON turns.id = runs.turn_id
        WHERE turns.conversation_id = ? AND runs.status = 'running'
      `);
      const failRun = this.database.prepare(`
        UPDATE runs
        SET
          status = 'failed',
          error_code = 'RUN_INTERRUPTED',
          error_message = 'Agent service stopped before the run completed.',
          message_count = ?,
          transcript_bytes = ?,
          updated_at = ?
        WHERE id = ? AND status = 'running'
      `);
      const failTurns = this.database.prepare(`
        UPDATE turns
        SET status = 'failed', updated_at = $now
        WHERE conversation_id = $conversationId
          AND status = 'running'
      `);
      const recoverConversation = this.database.prepare(`
        UPDATE conversations
        SET
          active_run_id = NULL,
          revision = revision + 1,
          updated_at = $now
        WHERE id = $conversationId
      `);
      for (const conversationId of conversationIds) {
        const parameters = {
          "$now": now,
          "$conversationId": conversationId,
        };
        for (const row of staleRuns.all(conversationId)) {
          const runId = expectString(row.id, "id");
          const stats = recoverRunTranscript(
            this.database, conversationId, expectString(row.turn_id, "turn_id"),
            runId, this.listSubAgentRuns(runId),
          );
          failRun.run(stats.count, stats.bytes, now, runId);
        }
        failTurns.run(parameters);
        recoverConversation.run(parameters);
        // 恢复后父侧已空闲，待定回传可以按关系 id 排在已写入的历史之后。
        settlePendingReturns(
          this.database,
          conversationId,
          nextConversationSeq(this.database, conversationId),
        );
      }
      for (const parentId of pendingParentIds) {
        settlePendingReturns(
          this.database,
          parentId,
          nextConversationSeq(this.database, parentId),
        );
      }
      return conversationIds.length;
    });
  }

  close(): void {
    if (this.database.isOpen) this.database.close();
  }

  getRunUsageTotals(runId: string): RunUsageTotals {
    return readRunUsageTotals(this.database, runId);
  }

  appendSubAgentRun(
    record: SubAgentRunRecord,
    usage: StoredRunUsage = {},
  ): void {
    this.#subAgentRuns.append(record, usage);
  }

  listSubAgentRuns(runId: string): readonly SubAgentRunView[] {
    return this.#subAgentRuns.listByParentRun(runId);
  }

  loadSubAgentTranscript(subAgentRunId: string): readonly TranscriptMessage[] {
    return this.#subAgentRuns.loadTranscript(subAgentRunId);
  }

  private getConversationRow(conversationId: string): ConversationRow {
    return readConversationRow(this.database, conversationId);
  }

  private assertActiveRun(
    conversationId: string,
    turnId: string,
    runId: string,
  ): void {
    const conversation = this.getConversationRow(conversationId);
    const run = readRunRow(this.database, runId);
    if (
      conversation.activeRunId !== runId ||
      run === undefined ||
      run.turnId !== turnId ||
      run.status !== "running"
    ) {
      throw inactiveRunError(conversationId, runId);
    }
    const turn = this.database.prepare(`
      SELECT status
      FROM turns
      WHERE id = $turnId
        AND conversation_id = $conversationId
    `).get({
      "$turnId": turnId,
      "$conversationId": conversationId,
    });
    if (turn?.status !== "running") {
      throw inactiveRunError(conversationId, runId);
    }
  }
}

// 分叉创建与结束子会话的写操作。调用方必须已经开启写事务，本模块只负责表内写入
// 与状态校验，不提交事务。

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import {
  MAX_CONTEXT_SUMMARY_BYTES,
  type CreateConversationForkCommand,
  type FinishConversationForkCommand,
} from "../../application/conversation-store.js";
import {
  ConversationArchivedError,
  ConversationBusyError,
  ConversationNotFoundError,
  ConversationStateError,
} from "../../domain/conversation.js";
import {
  ConversationForkAnchorError,
  ConversationForkDepthError,
  ConversationHasOpenChildError,
  ConversationNotChildError,
  ConversationReturnTextError,
  ConversationReturnTextTooLargeError,
  ConversationRevisionConflictError,
  deriveForkTitle,
  type ConversationFinishResult,
  type ConversationForkState,
} from "../../domain/conversation-fork.js";
import {
  assertForkOpen,
  forkTitleText,
  readForkAnchor,
  readForkRedirect,
  readForkRow,
  readOpenChildId,
  readVisibleEntryIndex,
  readVisibleSegments,
  MAX_CHAIN_DEPTH,
} from "./conversation-forks.js";
import { nextConversationSeq } from "./conversation-seq.js";
import { readConversationCompactions } from "./context-compactions.js";
import { readConversationRow } from "./rows.js";

/**
 * 从父会话的可见历史创建子会话：普通会话行、分叉关系和分叉点之前的压缩记录在
 * 同一事务内写入。子会话继承工作目录、执行模式与项目归属，不创建 worktree、
 * 工具授权、飞书绑定或自动 Run。
 */
export function insertForkConversation(
  database: DatabaseSync,
  command: CreateConversationForkCommand,
): string {
  const parent = readConversationRow(database, command.parentId);
  // 已结束的子会话只允许查询跳转结果和重放结束。从它继续分叉会建出一条不在任何
  // 开放链上的子节点：父会话的 chain 只沿开放子节点下行，看不到这一层，回传也
  // 只能落在已回收的父层上，用户确认的结论永远不会出现在祖先的可见历史里。
  assertForkOpen(database, command.parentId);
  if (parent.archived) {
    throw new ConversationArchivedError(command.parentId);
  }
  const openChildId = readOpenChildId(database, command.parentId);
  if (openChildId !== undefined) {
    throw new ConversationHasOpenChildError(command.parentId, openChildId);
  }
  const segments = readVisibleSegments(database, command.parentId);
  if (segments.length >= MAX_CHAIN_DEPTH) {
    throw new ConversationForkDepthError(command.parentId, MAX_CHAIN_DEPTH);
  }
  const anchor = readForkAnchor(database, segments, command.forkSeq);
  if (anchor === undefined) {
    throw new ConversationForkAnchorError(command.parentId, command.forkSeq);
  }
  // `covered_through_seq` 是可见数组下标（见 `ContextCompactor.createCompaction`），
  // 分叉点要换算成同一个下标再比较：子会话继承的是父会话可见数组的前缀，
  // 下标在下一层保持不变，摘要切点因此可以直接沿用。
  const forkIndex = readVisibleEntryIndex(
    database,
    command.parentId,
    command.forkSeq,
  );
  if (forkIndex === undefined) {
    throw new ConversationForkAnchorError(command.parentId, command.forkSeq);
  }

  const id = randomUUID();
  const now = new Date().toISOString();
  database.prepare(`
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
      updated_at,
      title,
      archived
    ) VALUES (
      $id, 0, $workspaceRoot, $executionMode, $projectKey, $projectRoot,
      $workspaceKind, NULL, $now, $now, $title, 0
    )
  `).run({
    "$id": id,
    "$workspaceRoot": parent.workspaceRoot,
    "$executionMode": parent.executionMode,
    "$projectKey": parent.projectKey,
    "$projectRoot": parent.projectRoot,
    "$workspaceKind": parent.workspaceKind,
    "$now": now,
    // 标题取锚点自身文字；纯图片开场没有文字，由 `deriveForkTitle` 回退到「子会话」。
    "$title": command.title ?? deriveForkTitle(forkTitleText(anchor)),
  });

  database.prepare(`
    INSERT INTO conversation_forks (child_id, parent_id, fork_seq, state)
    VALUES ($childId, $parentId, $forkSeq, 'open')
  `).run({
    "$childId": id,
    "$parentId": command.parentId,
    "$forkSeq": command.forkSeq,
  });

  // 新增子节点也递增直接父的版本：父详情里多了 chain 和锚点，已打开的确认框
  // 需要刷新。活动时间只由回传更新。
  database.prepare(`
    UPDATE conversations
    SET revision = revision + 1
    WHERE id = $parentId
  `).run({ "$parentId": command.parentId });

  // 分叉点之前的累计摘要按覆盖范围复制，position 从 0 重排；更早的版本一并保留，
  // 供下一层从更早位置分叉。
  const inherited = readConversationCompactions(database, command.parentId)
    .filter((compaction) => compaction.coveredThroughSeq <= forkIndex);
  if (inherited.length > 0) {
    const insert = database.prepare(`
      INSERT INTO conversation_context_compactions (
        conversation_id,
        position,
        covered_through_seq,
        summary_text,
        created_at
      ) VALUES (
        $conversationId,
        $position,
        $coveredThroughSeq,
        $summaryText,
        $createdAt
      )
    `);
    for (const [position, compaction] of inherited.entries()) {
      insert.run({
        "$conversationId": id,
        "$position": position,
        "$coveredThroughSeq": compaction.coveredThroughSeq,
        "$summaryText": compaction.summary,
        "$createdAt": compaction.createdAt,
      });
    }
  }
  return id;
}

/**
 * 结束子会话：写入回传或丢弃结果、递增直接父的版本，再回收子会话的本地轮次与
 * 压缩记录。保留关闭会话的基础行和关系，用于去重、回传排序和旧地址跳转。
 *
 * 重复结束直接返回已保存的结果：已丢弃时不能提示回传成功，重发的文本和相反操作
 * 都忽略。
 */
export function closeForkConversation(
  database: DatabaseSync,
  command: FinishConversationForkCommand,
): ConversationFinishResult {
  const child = readConversationRow(database, command.conversationId);
  const fork = readForkRow(database, command.conversationId);
  if (fork === null) {
    throw new ConversationNotChildError(command.conversationId);
  }
  if (fork.state !== "open") {
    return toFinishResult(database, command.conversationId, fork.state);
  }

  const parent = readConversationRow(database, fork.parentId);
  if (child.revision !== command.revision) {
    throw new ConversationRevisionConflictError(command.conversationId);
  }
  if (child.activeRunId !== null) {
    throw new ConversationBusyError(command.conversationId);
  }
  const openChildId = readOpenChildId(database, command.conversationId);
  if (openChildId !== undefined) {
    throw new ConversationHasOpenChildError(
      command.conversationId,
      openChildId,
    );
  }
  if (parent.archived) {
    throw new ConversationArchivedError(fork.parentId);
  }

  const returned = command.action === "return";
  const summary = returned
    ? readReturnText(command)
    : readDiscardedText(command);
  const now = new Date().toISOString();
  // 父侧空闲就立即排在该轮之后；正在运行则留空，等收尾统一结算。
  const returnSeq = returned && parent.activeRunId === null
    ? nextConversationSeq(database, fork.parentId)
    : null;

  const updated = database.prepare(`
    UPDATE conversation_forks
    SET
      state = $state,
      return_summary = $returnSummary,
      return_seq = $returnSeq
    WHERE id = $id
      AND state = 'open'
  `).run({
    "$state": returned ? "returned" : "discarded",
    "$returnSummary": summary,
    "$returnSeq": returnSeq,
    "$id": fork.id,
  });
  if (updated.changes !== 1) {
    throw new ConversationStateError(
      `Conversation ${command.conversationId} could not be closed.`,
    );
  }

  // 创建子节点和结束子节点都递增直接父的版本；只有回传才更新父的活动时间。
  const touched = database.prepare(`
    UPDATE conversations
    SET
      revision = revision + 1,
      updated_at = CASE WHEN $touch = 1 THEN $now ELSE updated_at END
    WHERE id = $parentId
  `).run({
    "$touch": returned ? 1 : 0,
    "$now": now,
    "$parentId": fork.parentId,
  });
  if (touched.changes !== 1) {
    throw new ConversationNotFoundError(fork.parentId);
  }

  // 本地轮次删除后，Run、转录、调用明细、子代理记录和附件按外键级联清理。
  database.prepare(`
    DELETE FROM turns WHERE conversation_id = $conversationId
  `).run({ "$conversationId": command.conversationId });
  database.prepare(`
    DELETE FROM conversation_context_compactions
    WHERE conversation_id = $conversationId
  `).run({ "$conversationId": command.conversationId });

  return toFinishResult(
    database,
    command.conversationId,
    returned ? "returned" : "discarded",
  );
}

/** 最近仍可访问的上级；沿父链跳过同样已结束的祖先。 */
function toFinishResult(
  database: DatabaseSync,
  conversationId: string,
  state: Exclude<ConversationForkState, "open">,
): ConversationFinishResult {
  const redirect = readForkRedirect(database, conversationId);
  if (redirect === undefined) {
    throw new ConversationNotFoundError(conversationId);
  }
  return { state, redirectId: redirect.id, archived: redirect.archived };
}

/** 回传文本：去掉首尾空白后必须非空，且不超过确认文本上限。 */
function readReturnText(
  command: FinishConversationForkCommand,
): string {
  const summary = (command.summary ?? "").trim();
  if (summary === "") {
    throw new ConversationReturnTextError(command.conversationId);
  }
  if (Buffer.byteLength(summary, "utf8") > MAX_CONTEXT_SUMMARY_BYTES) {
    throw new ConversationReturnTextTooLargeError(MAX_CONTEXT_SUMMARY_BYTES);
  }
  return summary;
}

/** 丢弃不允许携带文本，避免用户误以为摘要已经回传。 */
function readDiscardedText(
  command: FinishConversationForkCommand,
): null {
  if (command.summary !== undefined) {
    throw new ConversationReturnTextError(command.conversationId);
  }
  return null;
}

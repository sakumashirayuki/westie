import type { TranscriptMessage } from "../transcript.js";
import type { ValidatedAttachment } from "../attachments.js";
import type { RunModelCall, RunUsageTotals } from "../run-usage.js";
import type {
  ConversationSummaryView,
  ConversationView,
  ExecutionMode,
  RunSteeringMessageView,
  SubAgentRunStatus,
  SubAgentRunView,
} from "../domain/conversation.js";
import type {
  ConversationChainEntry,
  ConversationFinishAction,
  ConversationFinishResult,
  ConversationForkView,
} from "../domain/conversation-fork.js";

export const MAX_RUN_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
/** 压缩器和存储层共用的摘要 UTF-8 字节上限。 */
export const MAX_CONTEXT_SUMMARY_BYTES = 64 * 1024;

export interface RunContextCompaction {
  readonly position: number;
  readonly coveredThroughSeq: number;
  readonly summary: string;
  readonly createdAt: string;
}

export interface BegunConversationRun {
  readonly conversationId: string;
  readonly turnId: string;
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly executionMode: ExecutionMode;
  /** 会话已保存的项目归属；历史会话可能尚未识别，此时为 null。 */
  readonly projectKey: string | null;
  readonly projectRoot: string | null;
  /** 会话工作目录的已知类型；历史会话可能为 null。 */
  readonly workspaceKind: StoredWorkspaceKind | null;
}

export interface BeginRunOptions {
  /** 从 1 开始。后续尝试沿用该轮开场消息和附件。 */
  readonly attempt?: number;
  readonly attachments?: readonly ValidatedAttachment[];
  readonly idempotencyKey?: string;
}

/** 详情读取时按轮次返回的附件展示元数据；原始字节由附件 GET 单独返回。 */
export interface ConversationAttachmentView {
  readonly id: string;
  readonly name: string;
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
}

export interface StoredRunUsage {
  readonly contextCompactions?: readonly RunContextCompaction[];
  readonly modelCalls?: readonly RunModelCall[];
}

export interface RunOutcome extends StoredRunUsage {}

export interface AppendRunMessagesOutcome extends RunOutcome {
  readonly status: "running" | "completed" | "failed" | "cancelled";
  /** 用同一批次的新结果替换末尾的 assistant / tool 消息。 */
  readonly replacePartialBatch?: boolean;
  readonly finalAnswer?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly internalError?: string;
}

/** 子 Run 结束时一次写入的完整记录；transcript 归属子 Run 自己的 id。 */
export interface SubAgentRunRecord {
  readonly id: string;
  readonly parentRunId: string;
  readonly toolCallId: string;
  readonly description: string;
  readonly status: SubAgentRunStatus;
  /** 仅 completed 非空：正常结束为 final，达到步数上限为 step_limit。 */
  readonly stopReason?: SubAgentStopReason;
  readonly finalAnswer?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly internalError?: string;
  readonly systemPrompt: string;
  readonly transcript: readonly TranscriptMessage[];
  readonly createdAt: string;
}

export type SubAgentStopReason = "final" | "step_limit";

/** 新建会话时一并写入的项目归属；省略表示该会话尚未识别。 */
export interface ConversationProjectAssignment {
  readonly projectKey: string;
  readonly projectRoot: string;
}

/**
 * 会话工作目录的已知类型。创建会话时按用户选择写入；历史会话为 NULL，
 * 由读取时的实时探测推断。
 */
export type StoredWorkspaceKind =
  | "main"
  | "worktree"
  | "subdirectory"
  | "directory";

/** 同一事务里创建会话并关联 worktree 操作记录；两者必须同时生效。 */
export interface WorktreeConversationCommit {
  readonly canonicalWorkspaceRoot: string;
  readonly executionMode: ExecutionMode;
  readonly project: ConversationProjectAssignment;
  readonly workspaceKind: StoredWorkspaceKind;
  readonly worktreeOperationId: string;
}

export interface ConversationListPosition {
  readonly updatedAt: string;
  readonly id: string;
}

export interface ConversationListQuery {
  readonly limit: number;
  readonly after?: ConversationListPosition;
  /** 按归档状态过滤；省略返回全部会话。 */
  readonly archived?: boolean;
}

/** 创建子会话的参数；父级、目录、执行模式与压缩继承都由存储层从父会话读取。 */
export interface CreateConversationForkCommand {
  readonly parentId: string;
  /** 父会话可见历史中包含在快照内的最后一个序号。 */
  readonly forkSeq: number;
  /** 子会话初始标题；省略时由锚点预览文本推导。 */
  readonly title?: string;
}

/** 结束子会话：回传需带最终文本，丢弃禁止携带文本。 */
export interface FinishConversationForkCommand {
  readonly conversationId: string;
  /** 子会话详情版本；不一致说明期间有新消息或新子节点。 */
  readonly revision: number;
  readonly action: ConversationFinishAction;
  readonly summary?: string;
}

/** 一层自己的可见条目；`seq` 与转录、回传共用同一序号空间。 */
export interface LocalTranscriptEntry {
  readonly seq: number;
  readonly message: TranscriptMessage;
}

export interface LocalTranscript {
  /** 完整模型历史中本层之前的条目数，包含继承的已排定回传。 */
  readonly inheritedCount: number;
  /** 本层的原始转录和已排定回传，按序号升序。 */
  readonly entries: readonly LocalTranscriptEntry[];
}

export interface ConversationStore {
  createConversation(
    canonicalWorkspaceRoot: string,
    executionMode: ExecutionMode,
    project?: ConversationProjectAssignment,
    workspaceKind?: StoredWorkspaceKind,
  ): ConversationView;
  /** 创建会话、写入项目归属并把 worktree 操作标记为 `completed`，三者同一事务。 */
  createWorktreeConversation(commit: WorktreeConversationCommit): ConversationView;
  getConversation(conversationId: string): ConversationView;
  /**
   * 从父会话的可见历史创建子会话：插入普通会话、`conversation_forks` 行，并复制
   * 覆盖范围不超过分叉点的压缩记录。同一事务内校验父会话可访问、未归档、没有
   * 开放子节点、锚点可选。返回新会话 ID。
   */
  createFork(command: CreateConversationForkCommand): string;
  /**
   * 结束子会话：回传或丢弃、回收子会话数据、递增父会话版本。父侧空闲时立即给回传
   * 分配序号，运行中留空等待收尾结算。重复结束返回已保存的结果。
   */
  finishFork(command: FinishConversationForkCommand): ConversationFinishResult;
  /** 会话作为子节点的关系；根会话返回 null。 */
  findFork(conversationId: string): ConversationForkView | null;
  /**
   * 已结束子会话的最近可访问上级；沿父链跳过同样已结束的祖先。根已被删除或
   * 会话不存在时返回 undefined，调用方按 404 处理。
   */
  readForkRedirect(
    conversationId: string,
  ): { readonly id: string; readonly archived: boolean } | undefined;
  /** 根到最深开放叶的路径；会话不存在时抛 `ConversationNotFoundError`。 */
  readConversationChain(conversationId: string): readonly ConversationChainEntry[];
  /**
   * 回填项目归属。只在该会话两列仍为 NULL 时写入，不改变 `revision`、
   * `updated_at`、标题或运行状态；已被其它请求回填时返回 false。
   */
  recordConversationProject(
    conversationId: string,
    project: ConversationProjectAssignment,
  ): boolean;
  /** 仅当会话此时仍无归属时写入项目归属和目录类型；任一列已有值则不写。 */
  recordConversationMembership(
    conversationId: string,
    project: ConversationProjectAssignment,
    workspaceKind: StoredWorkspaceKind,
  ): boolean;
  /** 设置工作目录类型；历史会话第一次读取探测成功后再写入。 */
  recordConversationWorkspaceKind(
    conversationId: string,
    kind: StoredWorkspaceKind,
  ): void;
  /** 设置标题，`null` 清除；运行中的会话抛 `ConversationBusyError`。返回会话摘要。 */
  renameConversation(
    conversationId: string,
    title: string | null,
  ): ConversationSummaryView;
  getActiveRunId(conversationId: string): string | undefined;
  deleteConversation(conversationId: string): void;
  /** 从最近更新的会话中查找已保存的项目归属。 */
  findConversationProject(projectKey: string): ConversationProjectAssignment | undefined;
  listConversations(
    query: ConversationListQuery,
  ): readonly ConversationSummaryView[];
  /**
   * 归档一个没有活动 Run 的会话：把 `archived` 置为 1，`revision` 自增，
   * `updated_at` 更新。已有活动 Run 抛 `ConversationBusyError`，已归档抛
   * `ConversationArchivedError`。
   */
  archiveConversation(conversationId: string): void;
  /** 是否存在另一个未归档会话，其 canonical workspace_root 等于给定目录。 */
  hasActiveConversationAt(
    exceptConversationId: string,
    workspaceRoot: string,
  ): boolean;
  /**
   * 首次尝试在同一个事务里创建轮次、Run、开场用户消息与全部附件。附件按传入顺序
   * 从 position 0 开始写入，并生成对应的 attachmentIds 写进开场转录消息。
   * 会话内的幂等键已受理时抛 `RunAlreadyAcceptedError`。
   */
  beginRun(
    conversationId: string,
    input: string,
    runId: string,
    options?: BeginRunOptions,
  ): BegunConversationRun;
  /** 会话详情读取各轮附件元数据；没有附件的轮次不携带该字段。 */
  listTurnAttachments(
    conversationId: string,
  ): Map<string, readonly ConversationAttachmentView[]>;
  /** 按附件 ID 校验会话归属并返回原始字节与展示 MIME。 */
  readAttachment(
    conversationId: string,
    attachmentId: string,
  ): { readonly mediaType: string; readonly data: Buffer } | undefined;
  /** 按附件 ID 返回图片字节与媒体类型；用于模型请求边界加载。 */
  loadAttachment(
    attachmentId: string,
  ): { readonly mediaType: string; readonly data: Buffer } | undefined;
  loadAttachmentSize(
    attachmentId: string,
  ): number | undefined;
  findIdempotentRun(conversationId: string, idempotencyKey: string): string | undefined;
  recordRunSystemPrompt(
    conversationId: string,
    turnId: string,
    runId: string,
    systemPrompt: string,
  ): void;
  loadConversationTranscript(
    conversationId: string,
  ): readonly TranscriptMessage[];
  readLocalTranscript(conversationId: string): LocalTranscript;
  loadConversationCompactions(
    conversationId: string,
  ): readonly RunContextCompaction[];
  listRunSteeringMessages(
    runId: string,
  ): readonly RunSteeringMessageView[];
  appendRunMessages(
    conversationId: string,
    turnId: string,
    runId: string,
    messages: readonly TranscriptMessage[],
    outcome: AppendRunMessagesOutcome,
  ): void;
  getRunUsageTotals(runId: string): RunUsageTotals;
  /** 父 Run 仍在运行时写入一个已结束的子 Run 及其全部消息。 */
  appendSubAgentRun(
    record: SubAgentRunRecord,
    usage?: StoredRunUsage,
  ): void;
  listSubAgentRuns(runId: string): readonly SubAgentRunView[];
  loadSubAgentTranscript(subAgentRunId: string): readonly TranscriptMessage[];
}

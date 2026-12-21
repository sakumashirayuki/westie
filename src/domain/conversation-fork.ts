// 会话树与回传的领域类型。一个会话要么是根，要么是某个直接父会话的子节点；
// 子节点关系保存在 `conversation_forks`，结束后仍保留一行用于去重与旧地址跳转。

import type { TranscriptMessage } from "../transcript.js";

export type ConversationForkState = "open" | "returned" | "discarded";

/** 会话树路径上的一项；根节点的 `forkSeq` 为 null。 */
export interface ConversationChainEntry {
  readonly id: string;
  /** 显示标题：用户设置的标题，未设置时回退到工作区名。 */
  readonly title: string;
  readonly forkSeq: number | null;
}

/**
 * 可见范围内的回传卡片。`seq` 为空表示父会话正在运行、摘要已保存但还没排定位置，
 * 界面标注「下一轮可用」。
 */
export interface ConversationReturnView {
  readonly seq: number | null;
  readonly summary: string;
}

/** 可选的历史分叉点：已完成轮次的末尾或已排定的回传。 */
export interface ConversationAnchorView {
  readonly seq: number;
  readonly text: string;
  /** 仅当前层的已完成轮次携带，用于把入口挂到具体回答下。 */
  readonly turnId?: string;
}

/** 子会话继承区的一条展示记录，保留父侧序号用于排序和分叉定位。 */
export interface InheritedMessageView {
  readonly seq: number;
  readonly roleLabel: string;
  readonly preview: string;
  readonly attachmentIds?: readonly string[];
  readonly details?: {
    readonly label: string;
    readonly records: readonly Record<string, unknown>[];
  };
}

/** 从已校验的转录生成预览。工具详情保留结构化数据，按需展开。 */
export function toInheritedMessageView(
  seq: number,
  message: TranscriptMessage,
): InheritedMessageView {
  if (message.role === "user") {
    const text = message.content.trim();
    if ("attachmentIds" in message) {
      return {
        seq,
        roleLabel: "你",
        preview: `${text}（含 ${message.attachmentIds.length} 张图片）`,
        attachmentIds: message.attachmentIds,
      };
    }
    let roleLabel = "你";
    if ("source" in message) {
      roleLabel = message.source === "sub_agent" ? "子任务结果" : "完成检查";
    }
    return { seq, roleLabel, preview: text || "（空消息）" };
  }
  if (message.role === "assistant") {
    if (message.content !== null) {
      return { seq, roleLabel: "Westie", preview: message.content.trim() || "（无文字回答）" };
    }
    return {
      seq,
      roleLabel: "Westie",
      preview: `调用工具：${message.toolCalls.map((call) => call.name).join("、")}`,
      details: { label: "查看工具调用", records: message.toolCalls },
    };
  }
  return {
    seq,
    roleLabel: "工具",
    preview: `工具结果：${message.results.map(({ result }) => result.tool).join("、")}`,
    details: {
      label: "查看工具结果",
      records: message.results.map(({ toolCallId, result }) => ({
        toolCallId,
        status: result.status,
        tool: result.tool,
        ...(result.status === "success" ? { output: result.output } : { error: result.error }),
      })),
    },
  };
}

/** 一个会话作为子节点的关系；根会话为 null。 */
export interface ConversationForkView {
  readonly parentId: string;
  readonly forkSeq: number;
  readonly state: ConversationForkState;
}

/** 结束子会话的结果；`redirectId` 是最近仍可访问的上级会话。 */
export interface ConversationFinishResult {
  readonly state: Exclude<ConversationForkState, "open">;
  readonly redirectId: string;
  readonly archived: boolean;
}

/** 结束操作；回传必须带非空文本，丢弃禁止携带文本。 */
export type ConversationFinishAction = "return" | "discard";

/**
 * 已结束的子会话不能再作为会话打开。`redirectId` 指向最近可访问的上级，
 * `archived` 决定前端走活动路由还是归档路由。
 */
export class ConversationClosedError extends Error {
  constructor(
    conversationId: string,
    readonly state: Exclude<ConversationForkState, "open">,
    readonly redirectId: string,
    readonly archived: boolean,
  ) {
    super(`Conversation ${conversationId} is closed.`);
    this.name = "ConversationClosedError";
  }
}

/** 结束操作只接受子会话；根会话没有任何可回收的关系。 */
export class ConversationNotChildError extends Error {
  constructor(conversationId: string) {
    super(`Conversation ${conversationId} is not a child conversation.`);
    this.name = "ConversationNotChildError";
  }
}

/** 目标会话还有未结束的直接子节点，必须先结束最深层。 */
export class ConversationHasOpenChildError extends Error {
  constructor(
    conversationId: string,
    readonly openChildId: string,
  ) {
    super(`Conversation ${conversationId} still has an open child conversation.`);
    this.name = "ConversationHasOpenChildError";
  }
}

/** 详情版本与提交时不一致，说明期间有新消息或新子节点。 */
export class ConversationRevisionConflictError extends Error {
  constructor(conversationId: string) {
    super(`Conversation ${conversationId} has changed since it was read.`);
    this.name = "ConversationRevisionConflictError";
  }
}

/** 分叉点不在该会话可见历史内，或落在不可选的流式/未结算位置。 */
export class ConversationForkAnchorError extends Error {
  constructor(conversationId: string, forkSeq: number) {
    super(`Seq ${forkSeq} is not a forkable position of ${conversationId}.`);
    this.name = "ConversationForkAnchorError";
  }
}

/** 分叉链不能超过存储读取支持的最大深度。 */
export class ConversationForkDepthError extends Error {
  constructor(conversationId: string, maxDepth: number) {
    super(`Conversation ${conversationId} cannot create a child beyond depth ${maxDepth}.`);
    this.name = "ConversationForkDepthError";
  }
}

/** 归档、永久删除和飞书绑定只接受根会话。 */
export class ConversationNotRootError extends Error {
  constructor(conversationId: string) {
    super(`Conversation ${conversationId} is a child conversation.`);
    this.name = "ConversationNotRootError";
  }
}

/** 生成回传草稿的输入超出预算，用户可手写摘要。 */
export class ConversationSummaryTooLargeError extends Error {
  constructor() {
    super("The child conversation is too large to summarize.");
    this.name = "ConversationSummaryTooLargeError";
  }
}

/** 单次草稿生成超过时限；调用方按 504 返回，用户可以重试或手写。 */
export class ConversationSummaryTimeoutError extends Error {
  constructor() {
    super("Generating the summary draft timed out.");
    this.name = "ConversationSummaryTimeoutError";
  }
}

/** 分叉初始标题的字符上限，与 `conversations.title` 的 CHECK 约束一致。 */
const MAX_FORK_TITLE_LENGTH = 120;

/**
 * 分叉初始标题：取预览文字的首行并按字符截断。纯图片消息没有文字，用「子会话」。
 */
export function deriveForkTitle(previewText: string | undefined): string {
  const firstLine = (previewText ?? "").split("\n", 1)[0]?.trim() ?? "";
  if (firstLine === "") return "子会话";
  const characters = [...firstLine];
  if (characters.length <= MAX_FORK_TITLE_LENGTH) return firstLine;
  return characters.slice(0, MAX_FORK_TITLE_LENGTH).join("");
}

/** 回传文本非法：回传为空，或丢弃时携带了文本。 */
export class ConversationReturnTextError extends Error {
  constructor(conversationId: string) {
    super(`Conversation ${conversationId} was given an invalid return text.`);
    this.name = "ConversationReturnTextError";
  }
}

/** 回传文本超过确认文本上限；调用方按 413 返回并保留草稿。 */
export class ConversationReturnTextTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`The return text exceeds ${maxBytes} bytes.`);
    this.name = "ConversationReturnTextTooLargeError";
  }
}

/** 当前会话不允许生成草稿：不是子会话、还有子节点或正在运行。 */
export class ConversationSummaryUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationSummaryUnavailableError";
  }
}

/**
 * 同一根会话正在归档：从预检到异步目录清理和落库期间，进程内拒绝分叉、开轮、
 * 重复归档和删除，避免目录已删除而会话仍被写入。
 */
export class ConversationArchivingError extends Error {
  constructor(conversationId: string) {
    super(`Conversation ${conversationId} is being archived.`);
    this.name = "ConversationArchivingError";
  }
}

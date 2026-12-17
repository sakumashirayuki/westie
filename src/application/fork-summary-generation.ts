// 回传草稿生成负责预算裁剪、模型调用、超时与错误映射。

import type { LlmProvider } from "../provider-protocol.js";
import { createTimeoutSignal } from "../timeout-signal.js";
import {
  ConversationSummaryTimeoutError,
  ConversationSummaryTooLargeError,
  ConversationSummaryUnavailableError,
} from "../domain/conversation-fork.js";
import type { ContextBudget } from "./context-budget.js";
import {
  MAX_CONTEXT_SUMMARY_BYTES,
  type LocalTranscriptEntry,
} from "./conversation-store.js";
import {
  buildForkSummarySource,
  FORK_SUMMARY_SYSTEM_PROMPT,
} from "./fork-summary.js";
import { generateProviderSummary } from "./summary-request.js";

/** 单次草稿生成的默认时限；超时后终止 provider 请求，调用方按 504 返回。 */
export const FORK_SUMMARY_TIMEOUT_MS = 60_000;

export interface GenerateForkSummaryDraftRequest {
  readonly provider: LlmProvider;
  readonly budget: ContextBudget;
  /** 子会话分叉后新增的本地消息，按序号升序。 */
  readonly entries: readonly LocalTranscriptEntry[];
  /** 客户端断线信号；触发后不再等待模型结果。 */
  readonly signal?: AbortSignal;
  /** 覆盖默认时限，仅供测试或调用方收紧。 */
  readonly timeoutMs?: number;
}

export interface ForkSummaryDraft {
  readonly summary: string;
  /** 只使用了近期完整轮次时为 true。 */
  readonly partial?: true;
}

/**
 * 生成可编辑的回传草稿。输入装不下预算时抛 `ConversationSummaryTooLargeError`，
 * 超时抛 `ConversationSummaryTimeoutError`，模型失败抛
 * `ConversationSummaryUnavailableError`。客户端主动断开时原样抛出中断原因，由
 * 调用方判断是否还有响应可写。
 */
export async function generateForkSummaryDraft(
  request: GenerateForkSummaryDraftRequest,
): Promise<ForkSummaryDraft> {
  const source = buildForkSummarySource(request.entries, request.budget);
  if (source === undefined) {
    throw new ConversationSummaryTooLargeError();
  }

  using timeout = createTimeoutSignal(
    request.signal,
    request.timeoutMs ?? FORK_SUMMARY_TIMEOUT_MS,
    new ConversationSummaryTimeoutError(),
  );
  try {
    const generated = await generateProviderSummary({
      provider: request.provider,
      systemPrompt: FORK_SUMMARY_SYSTEM_PROMPT,
      source: source.source,
      maxOutputTokens: request.budget.summaryOutputTokens,
      // 字节上限是存储层允许的摘要大小，与按输入字节估算的预留空间无关。
      maxSummaryBytes: MAX_CONTEXT_SUMMARY_BYTES,
      signal: timeout.signal,
    });
    return {
      summary: generated.summary,
      ...(source.partial ? { partial: true as const } : {}),
    };
  } catch (error) {
    timeout.signal.throwIfAborted();
    if (
      error instanceof ConversationSummaryTooLargeError ||
      error instanceof ConversationSummaryTimeoutError ||
      error instanceof ConversationSummaryUnavailableError
    ) {
      throw error;
    }
    throw new ConversationSummaryUnavailableError(
      error instanceof Error
        ? `Generating the summary draft failed: ${error.message}`
        : "Generating the summary draft failed.",
    );
  }
}

// 一次回传草稿生成的编排：预算裁剪、超时与断线信号合并、错误映射。
//
// 服务层只负责校验会话状态与读取本地消息；模型调用、计时器和监听器清理都收在
// 这里，避免把资源生命周期混进会话服务。

import type { LlmProvider } from "../provider-protocol.js";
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

  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs = request.timeoutMs ?? FORK_SUMMARY_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Summary generation timed out."));
  }, timeoutMs);
  const detach = forwardAbort(request.signal, controller);
  try {
    const generated = await generateProviderSummary({
      provider: request.provider,
      systemPrompt: FORK_SUMMARY_SYSTEM_PROMPT,
      source: source.source,
      maxOutputTokens: request.budget.summaryOutputTokens,
      // 字节上限是存储层允许的摘要大小，与按输入字节估算的预留空间无关。
      maxSummaryBytes: MAX_CONTEXT_SUMMARY_BYTES,
      signal: controller.signal,
    });
    return {
      summary: generated.summary,
      ...(source.partial ? { partial: true as const } : {}),
    };
  } catch (error) {
    if (timedOut) throw new ConversationSummaryTimeoutError();
    if (request.signal?.aborted === true) throw error;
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
  } finally {
    clearTimeout(timer);
    detach();
  }
}

/** 把调用方的中断转发给本次请求的 controller；返回清理监听器的函数。 */
function forwardAbort(
  source: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (source === undefined) return () => {};
  if (source.aborted) {
    controller.abort(source.reason);
    return () => {};
  }
  const abort = (): void => controller.abort(source.reason);
  source.addEventListener("abort", abort, { once: true });
  return () => source.removeEventListener("abort", abort);
}

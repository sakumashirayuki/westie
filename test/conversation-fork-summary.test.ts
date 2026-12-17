import assert from "node:assert/strict";
import test from "node:test";

import { ContextBudget } from "../src/application/context-budget.js";
import type { LocalTranscriptEntry } from "../src/application/conversation-store.js";
import {
  buildForkSummarySource,
  FORK_SUMMARY_SYSTEM_PROMPT,
} from "../src/application/fork-summary.js";
import {
  FORK_SUMMARY_TIMEOUT_MS,
  generateForkSummaryDraft,
} from "../src/application/fork-summary-generation.js";
import {
  ConversationSummaryTimeoutError,
  ConversationSummaryTooLargeError,
  ConversationSummaryUnavailableError,
} from "../src/domain/conversation-fork.js";
import type { LlmProvider, ProviderRequest } from "../src/provider-protocol.js";
import type { TranscriptMessage } from "../src/transcript.js";
import {
  finalTurn,
  providerFromTurnFactory,
  toolCallTurn,
} from "./support/provider.js";

/** 16K 窗口：inputTokenLimit = 16384 - 2048 - 2048 = 12288。 */
const SMALL_BUDGET = new ContextBudget({
  contextWindowTokens: 16_384,
  maxOutputTokens: 2_048,
});

function entry(seq: number, message: TranscriptMessage): LocalTranscriptEntry {
  return { seq, message };
}

function userMessage(seq: number, content: string): LocalTranscriptEntry {
  return entry(seq, { role: "user", content });
}

function assistantMessage(seq: number, content: string): LocalTranscriptEntry {
  return entry(seq, { role: "assistant", content });
}

test("a transcript that fits the budget is summarized in full", () => {
  const entries = [
    userMessage(2, "修一下超时"),
    assistantMessage(3, "已改成复用原幂等键"),
  ];

  const source = buildForkSummarySource(entries, SMALL_BUDGET);
  assert.ok(source !== undefined);
  assert.equal(source.partial, false);
  assert.deepEqual(JSON.parse(source.source), [
    { role: "user", content: "修一下超时" },
    { role: "assistant", content: "已改成复用原幂等键" },
  ]);
});

test("an oversized transcript keeps the newest complete turns and marks partial", () => {
  const padding = "填充".repeat(3_000);
  const entries = [
    userMessage(2, `最早的请求 ${padding}`),
    assistantMessage(3, `最早的回答 ${padding}`),
    userMessage(4, "最新的请求"),
    assistantMessage(5, "最新的回答"),
  ];

  const source = buildForkSummarySource(entries, SMALL_BUDGET);
  assert.ok(source !== undefined);
  assert.equal(source.partial, true);
  // 只保留完整轮次：最新的问答都在，最早的一轮被整体丢弃。
  assert.deepEqual(JSON.parse(source.source), [
    { role: "user", content: "最新的请求" },
    { role: "assistant", content: "最新的回答" },
  ]);
});

test("a newest turn that alone exceeds the budget cannot be summarized", () => {
  const entries = [userMessage(2, "很长".repeat(30_000))];

  assert.equal(buildForkSummarySource(entries, SMALL_BUDGET), undefined);
});

test("tool calls and results stay grouped and images only record their count", () => {
  const entries: LocalTranscriptEntry[] = [
    entry(2, { role: "user", content: "看图并跑测试", attachmentIds: ["att-1"] }),
    entry(3, {
      role: "assistant",
      content: null,
      toolCalls: [{ callId: "call-1", name: "bash", arguments: "{\"command\":\"npm test\"}" }],
    }),
    entry(4, {
      role: "tool",
      results: [{
        toolCallId: "call-1",
        result: { type: "tool_result", tool: "bash", status: "success", output: "ok" },
      }],
    }),
    assistantMessage(5, "测试通过"),
  ];

  const source = buildForkSummarySource(entries, SMALL_BUDGET);
  assert.ok(source !== undefined);
  assert.deepEqual(JSON.parse(source.source), [
    { role: "user", content: "看图并跑测试", images: 1 },
    {
      role: "assistant",
      toolCalls: [{ name: "bash", arguments: "{\"command\":\"npm test\"}" }],
    },
    { role: "tool", results: [{ tool: "bash", status: "success", output: "ok" }] },
    { role: "assistant", content: "测试通过" },
  ]);
});

test("an empty transcript still produces a request with an empty list", () => {
  const source = buildForkSummarySource([], SMALL_BUDGET);
  assert.ok(source !== undefined);
  assert.equal(source.partial, false);
  assert.deepEqual(JSON.parse(source.source), []);
});

test("the draft request uses the fixed system prompt, no tools and the budget output", async () => {
  const requests: ProviderRequest[] = [];
  const provider = providerFromTurnFactory((request) => {
    requests.push(request);
    return finalTurn("  重试要复用原键  ");
  });

  const draft = await generateForkSummaryDraft({
    provider,
    budget: SMALL_BUDGET,
    entries: [userMessage(2, "修一下超时")],
  });

  assert.deepEqual(draft, { summary: "重试要复用原键" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.systemPrompt, FORK_SUMMARY_SYSTEM_PROMPT);
  assert.deepEqual(requests[0]?.tools, []);
  assert.equal(requests[0]?.maxOutputTokens, SMALL_BUDGET.summaryOutputTokens);
  assert.equal(requests[0]?.transcript.length, 1);
  assert.equal(requests[0]?.transcript[0]?.role, "user");
});

test("a partial source is reported back to the caller", async () => {
  const padding = "填充".repeat(3_000);
  const provider = providerFromTurnFactory(() => finalTurn("只依据近期消息"));

  const draft = await generateForkSummaryDraft({
    provider,
    budget: SMALL_BUDGET,
    entries: [
      userMessage(2, `旧请求 ${padding}`),
      assistantMessage(3, `旧回答 ${padding}`),
      userMessage(4, "新请求"),
      assistantMessage(5, "新回答"),
    ],
  });

  assert.deepEqual(draft, { summary: "只依据近期消息", partial: true });
});

test("an oversized input fails before calling the provider", async () => {
  let calls = 0;
  const provider = providerFromTurnFactory(() => {
    calls += 1;
    return finalTurn("不该被调用");
  });

  await assert.rejects(
    generateForkSummaryDraft({
      provider,
      budget: SMALL_BUDGET,
      entries: [userMessage(2, "很长".repeat(30_000))],
    }),
    ConversationSummaryTooLargeError,
  );
  assert.equal(calls, 0);
});

test("a tool request, an empty answer or an oversized answer is a failed generation", async () => {
  const toolProvider = providerFromTurnFactory(() => toolCallTurn("bash", { command: "ls" }));
  await assert.rejects(
    generateForkSummaryDraft({
      provider: toolProvider,
      budget: SMALL_BUDGET,
      entries: [userMessage(2, "跑测试")],
    }),
    ConversationSummaryUnavailableError,
  );

  const emptyProvider = providerFromTurnFactory(() => finalTurn("   "));
  await assert.rejects(
    generateForkSummaryDraft({
      provider: emptyProvider,
      budget: SMALL_BUDGET,
      entries: [userMessage(2, "跑测试")],
    }),
    ConversationSummaryUnavailableError,
  );

  const providerError = providerFromTurnFactory(() => {
    throw new Error("model exploded");
  });
  await assert.rejects(
    generateForkSummaryDraft({
      provider: providerError,
      budget: SMALL_BUDGET,
      entries: [userMessage(2, "跑测试")],
    }),
    (error: unknown) =>
      error instanceof ConversationSummaryUnavailableError &&
      /model exploded/.test(error.message),
  );
});

test("a provider that never finishes is aborted by the timeout", async () => {
  const provider: LlmProvider = {
    model: "test-model",
    async *stream(request) {
      // 挂住直到超时信号触发，模拟模型迟迟不返回。
      await new Promise<void>((_resolve, reject) => {
        request.signal?.addEventListener(
          "abort",
          () => reject(request.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
      });
      yield { type: "completed", turn: finalTurn("迟到的结果") };
    },
  };

  const started = Date.now();
  await assert.rejects(
    generateForkSummaryDraft({
      provider,
      budget: SMALL_BUDGET,
      entries: [userMessage(2, "跑测试")],
      timeoutMs: 20,
    }),
    ConversationSummaryTimeoutError,
  );
  assert.ok(Date.now() - started < FORK_SUMMARY_TIMEOUT_MS);
});

test("a disconnect keeps its reason when provider cleanup outlasts the timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const disconnect = new Error("client disconnected");
  const provider: LlmProvider = {
    model: "test-model",
    async *stream() {
      controller.abort(disconnect);
      t.mock.timers.tick(FORK_SUMMARY_TIMEOUT_MS);
      throw new Error("provider stopped");
    },
  };

  await assert.rejects(
    generateForkSummaryDraft({
      provider,
      budget: SMALL_BUDGET,
      entries: [userMessage(2, "跑测试")],
      signal: controller.signal,
    }),
    (error) => error === disconnect,
  );
});

test("an aborted caller signal stops the request without a timeout error", async () => {
  const controller = new AbortController();
  const provider: LlmProvider = {
    model: "test-model",
    async *stream(request) {
      controller.abort(new Error("client disconnected"));
      request.signal?.throwIfAborted();
      yield { type: "completed", turn: finalTurn("不该返回") };
    },
  };

  await assert.rejects(
    generateForkSummaryDraft({
      provider,
      budget: SMALL_BUDGET,
      entries: [userMessage(2, "跑测试")],
      signal: controller.signal,
    }),
    (error: unknown) =>
      error instanceof Error &&
      !(error instanceof ConversationSummaryTimeoutError) &&
      !(error instanceof ConversationSummaryUnavailableError),
  );
});

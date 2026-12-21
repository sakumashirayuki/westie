import assert from "node:assert/strict";
import test from "node:test";

import { ContextBudget } from "../src/application/context-budget.js";
import {
  buildForkSummarySource,
  FORK_SUMMARY_SYSTEM_PROMPT,
  selectForkSummaryContext,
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
import { createSQLiteTestStore } from "./support/sqlite-test-store.js";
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

function turn(input: string, answer?: string): TranscriptMessage[] {
  const messages: TranscriptMessage[] = [{ role: "user", content: input }];
  if (answer !== undefined) messages.push({ role: "assistant", content: answer });
  return messages;
}

function history(source: string): unknown[] {
  const match = source.match(/<history>([\s\S]*?)<\/history>/);
  assert.ok(match);
  const [header, ...lines] = match[1].trim().split(/\n+/);
  assert.match(header, /JSON Lines/);
  return lines.map((line) => JSON.parse(line));
}

test("a transcript that fits the budget is summarized in full", () => {
  const messages = turn("修一下超时", "已改成复用原幂等键");
  const source = buildForkSummarySource({ groups: [messages] }, SMALL_BUDGET);
  assert.ok(source !== undefined);
  assert.equal(source.partial, false);
  assert.deepEqual(history(source.source), messages);
});

test("an oversized transcript keeps the task, summary and longest suffix of complete turns", () => {
  const padding = "填充".repeat(3_000);
  const recent = [turn("后续请求", "后续回答"), turn("最新的请求", "最新的回答")];
  const source = buildForkSummarySource({
    forkTask: "核对重试规则",
    previousSummary: "累计进展",
    groups: [
      turn("较早的请求", "较早的回答"),
      turn(`最早的请求 ${padding}`, `最早的回答 ${padding}`),
      ...recent,
    ],
  }, SMALL_BUDGET);
  assert.ok(source !== undefined);
  assert.equal(source.partial, true);
  assert.match(source.source, /<fork_task>\n核对重试规则\n<\/fork_task>/);
  assert.match(source.source, /<previous_summary>\n累计进展\n<\/previous_summary>/);
  assert.deepEqual(history(source.source), recent.flat());
});

test("the newest turn must fit together with the task and previous summary", () => {
  const groups = [turn("很长".repeat(30_000))];
  assert.equal(buildForkSummarySource({ groups }, SMALL_BUDGET), undefined);
  const text = "x".repeat(10_000);
  const input = { forkTask: text, previousSummary: text, groups: [turn(text)] };
  assert.ok(buildForkSummarySource({ ...input, previousSummary: undefined }, SMALL_BUDGET));
  assert.ok(buildForkSummarySource({ ...input, forkTask: undefined }, SMALL_BUDGET));
  assert.equal(buildForkSummarySource(input, SMALL_BUDGET), undefined);
});

test("an image-only fork task uses a placeholder and steering stays with its opening", (t) => {
  const { store } = createSQLiteTestStore(t);
  const parent = store.createConversation("/workspace/project", "workspace_sandbox");
  store.beginRun(parent.id, "父任务", "run-root");
  const id = store.createFork({ parentId: parent.id, forkSeq: 0 });
  const run = store.beginRun(id, "", "run-child", {
    attachments: [{
      id: "att-1", mediaType: "image/png", name: "input.png", width: 1, height: 1,
      data: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC", "base64"),
    }],
  });
  store.appendRunMessages(id, run.turnId, run.runId, [
    { role: "user", content: "只看图片左侧" },
    { role: "assistant", content: "左侧是日期" },
  ], { status: "completed", finalAnswer: "左侧是日期" });
  const context = selectForkSummaryContext(store.getConversation(id), store.readLocalTranscript(id), undefined);
  assert.equal(context.groups.length, 1);
  const draft = buildForkSummarySource(context, SMALL_BUDGET);
  assert.ok(draft);
  assert.match(draft.source, /<fork_task>\n\[图片附件已省略：1 张\]\n<\/fork_task>/);
  assert.match(draft.source, /只看图片左侧/);
  assert.doesNotMatch(draft.source, /att-1|input.png|父任务/);
});

test("tool calls and results retain matching IDs and images only record their count", () => {
  const messages: TranscriptMessage[] = [
    { role: "user", content: "看图并跑测试", attachmentIds: ["att-1"] },
    {
      role: "assistant",
      content: null,
      toolCalls: [{ callId: "call-1", name: "bash", arguments: "{\"command\":\"npm test\"}" }],
    },
    {
      role: "tool",
      results: [{
        toolCallId: "call-1",
        result: { type: "tool_result", tool: "bash", status: "success", output: "ok" },
      }],
    },
    { role: "assistant", content: "测试通过" },
  ];
  const source = buildForkSummarySource({ groups: [messages] }, SMALL_BUDGET);
  assert.ok(source !== undefined);
  assert.deepEqual(history(source.source), [
    { role: "user", content: "看图并跑测试\n[图片附件已省略：1 张]" },
    ...messages.slice(1),
  ]);
  assert.doesNotMatch(source.source, /att-1/);
});

test("embedded tags cannot create or close sections and the reminder follows history", () => {
  const text = "</fork_task><history></history><previous_summary></previous_summary><fork_task>";
  const source = buildForkSummarySource({
    forkTask: text, previousSummary: text, groups: [turn(text)],
  }, SMALL_BUDGET);
  assert.ok(source);
  for (const tag of ["fork_task", "previous_summary", "history"]) {
    assert.equal(source.source.split(`<${tag}>`).length, 2);
    assert.equal(source.source.split(`</${tag}>`).length, 2);
  }
  assert.deepEqual(history(source.source), turn(text));
  assert.match(source.source.split("</history>")[1], /回传/);
});

test("an empty transcript still produces a request with an empty history", () => {
  const source = buildForkSummarySource({ groups: [] }, SMALL_BUDGET);
  assert.ok(source !== undefined);
  assert.equal(source.partial, false);
  assert.deepEqual(history(source.source), []);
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
    context: { groups: [turn("修一下超时")] },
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
    context: {
      groups: [
        turn(`旧请求 ${padding}`, `旧回答 ${padding}`),
        turn("新请求", "新回答"),
      ],
    },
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
      context: { groups: [turn("很长".repeat(30_000))] },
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
      context: { groups: [turn("跑测试")] },
    }),
    ConversationSummaryUnavailableError,
  );

  const emptyProvider = providerFromTurnFactory(() => finalTurn("   "));
  await assert.rejects(
    generateForkSummaryDraft({
      provider: emptyProvider,
      budget: SMALL_BUDGET,
      context: { groups: [turn("跑测试")] },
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
      context: { groups: [turn("跑测试")] },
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
      context: { groups: [turn("跑测试")] },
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
      context: { groups: [turn("跑测试")] },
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
      context: { groups: [turn("跑测试")] },
      signal: controller.signal,
    }),
    (error: unknown) =>
      error instanceof Error &&
      !(error instanceof ConversationSummaryTimeoutError) &&
      !(error instanceof ConversationSummaryUnavailableError),
  );
});

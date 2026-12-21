import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import { ConversationRunService } from "../src/application/conversation-run-service.js";
import { openSqliteDatabase, SQLiteConversationStore } from "../src/infrastructure/sqlite/index.js";
import { HostSandboxRunner } from "../src/sandbox/host-sandbox-runner.js";
import { defineTool } from "../src/tools.js";
import { transcriptBytes, validateTranscriptBatches, type TranscriptMessage } from "../src/transcript.js";
import { finalTurn, providerFromTurnFactory } from "./support/provider.js";
import { createSQLiteTestStore } from "./support/sqlite-test-store.js";

const capacity = { contextWindowTokens: 64_000, maxOutputTokens: 4_000 };

test("restart preserves completed tools and delivers a child report once before or after parent consumption", async (t) => {
  const { database, store } = createSQLiteTestStore(t);
  const { id } = store.createConversation("/workspace", "workspace_sandbox");
  const dir = await mkdtemp(join(tmpdir(), "run-progress-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const duringBatch = join(dir, "during.sqlite");
  const afterDelivery = join(dir, "delivered.sqlite");
  const snapshot = (path: string) => database.prepare("VACUUM INTO ?").run(path);
  let saved!: () => void;
  const childSaved = new Promise<void>((resolve) => { saved = resolve; });
  const saveChild = store.appendSubAgentRun.bind(store);
  store.appendSubAgentRun = (...args) => {
    saveChild(...args);
    saved();
  };
  const probe = defineTool({
    name: "probe",
    description: "Check the workspace.",
    inputSchema: z.strictObject({}),
    async execute() {
      await childSaved;
      // 子任务已保存，父循环还在执行同一批次的第二个调用。
      snapshot(duringBatch);
      return "检查完毕";
    },
  });
  const runtime = {
    loadWorkspaceInstructions: async () => undefined,
    workspaceRuntimeProvider: {
      async get(workspaceRoot: string, executionMode: "workspace_sandbox" | "full_access") {
        return { workspaceRoot, executionMode, sandboxRunner: new HostSandboxRunner(), tools: [probe] };
      },
    },
  };
  const service = new ConversationRunService({
    ...runtime,
    conversationStore: store,
    provider: providerFromTurnFactory((request) => {
      if (request.systemPrompt.includes("You are a sub agent")) return finalTurn("子任务报告");
      if (request.transcript.length === 1) {
        return { type: "tool_calls", calls: [
          { callId: "delegate", name: "agent", arguments: JSON.stringify({ description: "Web", task: "查资料" }) },
          { callId: "check", name: "probe", arguments: "{}" },
        ] };
      }
      snapshot(afterDelivery);
      return finalTurn("done");
    }, capacity),
  });
  const run = service.startRun({ conversationId: id, input: "开始" });
  for await (const _ of run.events) { /* drain */ }
  const full = store.loadConversationTranscript(id);
  assert.deepEqual(full.map((message) => message.role), ["user", "assistant", "tool", "user", "assistant"]);
  validateTranscriptBatches(full);
  const report = full[3]!;
  assert.ok("source" in report && report.source === "sub_agent");
  assert.match(report.content, /子任务报告/);

  for (const path of [duringBatch, afterDelivery]) {
    const db = openSqliteDatabase(path);
    const recovered = new SQLiteConversationStore(db);
    t.after(() => recovered.close());
    const before = recovered.loadConversationTranscript(id);
    assert.equal(before.length, path === duringBatch ? 3 : 4);
    assert.equal(recovered.recoverStaleRuns(), 1);
    assert.equal(recovered.recoverStaleRuns(), 0);
    const history = recovered.loadConversationTranscript(id);
    validateTranscriptBatches(history);
    assert.deepEqual(history.map((message) => message.role), ["user", "assistant", "tool", "user"]);
    assert.deepEqual(history[3], report);
    const tools = history[2]!;
    assert.ok(tools.role === "tool");
    assert.equal(tools.results[0]?.toolCallId, "delegate");
    assert.equal(tools.results[0]?.result.status, "success");
    if (path === afterDelivery) assert.deepEqual(history, full.slice(0, -1));
    const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(run.runId);
    assert.equal(row?.error_code, "RUN_INTERRUPTED");
    assert.equal(row?.message_count, history.length - 1);
    assert.equal(row?.transcript_bytes, transcriptBytes(history.slice(1)));

    let input: readonly TranscriptMessage[] = [];
    const next = new ConversationRunService({
      ...runtime,
      conversationStore: recovered,
      provider: providerFromTurnFactory((request) => {
        input = request.transcript;
        return finalTurn("继续完成");
      }, capacity),
    });
    for await (const _ of next.startRun({ conversationId: id, input: "继续" }).events) { /* drain */ }
    assert.deepEqual(input, [...history, { role: "user", content: "继续" }]);
  }
});

test("out-of-order completions stay paired and a failed replacement rolls back to the last saved result", async (t) => {
  const { database, store } = createSQLiteTestStore(t);
  const { id } = store.createConversation("/workspace", "workspace_sandbox");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const read = defineTool({
    name: "read",
    description: "Read a file.",
    inputSchema: z.strictObject({ path: z.string() }),
    async execute({ path }) {
      if (path === "slow") await gate;
      return path;
    },
  });
  const service = new ConversationRunService({
    conversationStore: store,
    loadWorkspaceInstructions: async () => undefined,
    workspaceRuntimeProvider: {
      async get(workspaceRoot, executionMode) {
        return { workspaceRoot, executionMode, sandboxRunner: new HostSandboxRunner(), tools: [read] };
      },
    },
    provider: providerFromTurnFactory(({ transcript }) => {
      if (transcript.length > 1) return finalTurn("done");
      const call = (path: string) => ({
        callId: path, name: "read", arguments: JSON.stringify({ path }),
      });
      return { type: "tool_calls", calls: [call("slow"), call("fast")] };
    }, capacity),
  });
  const run = service.startRun({ conversationId: id, input: "read" });
  let partial: readonly TranscriptMessage[] = [];
  for await (const { event } of run.events) {
    if (event.type === "tool.completed" && event.data.toolCallId === "fast") {
      partial = store.loadConversationTranscript(id);
      release();
    }
  }
  validateTranscriptBatches(partial);
  const first = partial[2];
  assert.ok(first?.role === "tool");
  assert.deepEqual(first.results.map((entry) => entry.toolCallId), ["fast"]);
  const full = store.loadConversationTranscript(id);
  validateTranscriptBatches(full);
  const batch = full[2];
  assert.ok(batch?.role === "tool");
  assert.deepEqual(batch.results.map((entry) => entry.toolCallId), ["slow", "fast"]);
  assert.equal(full.length, 4);
  const row = database.prepare("SELECT * FROM runs WHERE id = ?").get(run.runId);
  assert.equal(row?.message_count, 3);
  assert.equal(row?.transcript_bytes, transcriptBytes(full.slice(1)));

  const next = store.beginRun(id, "again", "next");
  store.appendRunMessages(id, next.turnId, next.runId, partial.slice(1), { status: "running" });
  const saved = store.loadConversationTranscript(id);
  database.exec(`
    CREATE TRIGGER reject_result BEFORE INSERT ON transcript_messages
    WHEN NEW.role = 'tool' BEGIN SELECT RAISE(ABORT, 'result rejected'); END
  `);
  assert.throws(() => store.appendRunMessages(id, next.turnId, next.runId, full.slice(1, 3), {
    status: "running", replacePartialBatch: true,
  }), /result rejected/);
  assert.equal(store.getActiveRunId(id), next.runId);
  assert.deepEqual(store.loadConversationTranscript(id), saved);
});

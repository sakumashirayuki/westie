import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";

import { ContextBudget } from "../src/application/context-budget.js";
import { ConversationService } from "../src/application/conversation-service.js";
import { ConversationRunService } from "../src/application/conversation-run-service.js";
import { InMemoryInteractionBroker } from "../src/application/interaction-broker.js";
import { RunRegistry } from "../src/application/run-registry.js";
import type { LlmProvider } from "../src/provider-protocol.js";
import { AgentController } from "../src/http/agent-controller.js";
import { createAgentServer } from "../src/server.js";
import { HostSandboxRunner } from "../src/sandbox/host-sandbox-runner.js";
import {
  createSQLiteTestStore,
  type SQLiteTestStore,
} from "./support/sqlite-test-store.js";

interface ForkHttpFixture {
  readonly store: SQLiteTestStore["store"];
  readonly origin: string;
}

/**
 * 启动一个只服务分叉端点的 HTTP 服务。
 *
 * 模型只在草稿端点被调用，这里用固定文本的 provider；Run 服务永远不执行，避免
 * 测试依赖真实沙箱。
 */
async function startForkServer(
  t: TestContext,
  options: {
    readonly provider?: LlmProvider;
    readonly budget?: ContextBudget;
  } = {},
): Promise<ForkHttpFixture> {
  const { store } = createSQLiteTestStore(t);
  const provider = options.provider ?? {
    model: "test-model",
    async *stream() {
      throw new Error("Provider should not be called.");
    },
  };
  const service = new ConversationService(store, {
    provider,
    budget: options.budget ??
      new ContextBudget({ contextWindowTokens: 128_000, maxOutputTokens: 8_192 }),
  });
  const runService = new ConversationRunService({
    conversationStore: store,
    loadWorkspaceInstructions: async () => undefined,
    workspaceRuntimeProvider: {
      async get(workspaceRoot, executionMode) {
        return {
          workspaceRoot,
          executionMode,
          sandboxRunner: new HostSandboxRunner(),
          tools: [],
        };
      },
    },
    provider,
  });
  const server = createAgentServer(new AgentController({
    conversationService: service,
    conversationStore: store,
    conversationRunService: runService,
    registry: new RunRegistry({ runService }),
    interactionBroker: new InMemoryInteractionBroker(),
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))
    )
  );
  const { port } = server.address() as AddressInfo;
  return { store, origin: `http://127.0.0.1:${port}` };
}

/** 跑完一轮，让父会话有一个可选的分叉点。 */
function runTurn(
  store: SQLiteTestStore["store"],
  conversationId: string,
  input: string,
  runId: string,
  answer: string,
): void {
  const begun = store.beginRun(conversationId, input, runId);
  store.appendRunMessages(conversationId, begun.turnId, begun.runId, [
    { role: "assistant", content: answer },
  ], { status: "completed", finalAnswer: answer });
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function errorCode(response: Response): Promise<string | undefined> {
  const body = await response.json() as { error?: { code?: string } };
  return body.error?.code;
}

test("POST :fork creates one open child and rejects a second one", async (t) => {
  const { store, origin } = await startForkServer(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "问题一", "run-1", "回答一");

  const created = await postJson(
    `${origin}/v1/agent/conversations/${root.id}:fork`,
    { forkSeq: 1 },
  );
  assert.equal(created.status, 201);
  const { conversationId } = await created.json() as { conversationId: string };
  assert.deepEqual(store.findFork(conversationId), {
    parentId: root.id,
    forkSeq: 1,
    state: "open",
  });

  // 子详情可直接读取，并带上继承前缀与路径。
  const detail = await fetch(`${origin}/v1/agent/conversations/${conversationId}`);
  assert.equal(detail.status, 200);
  const body = await detail.json() as {
    chain: { id: string; forkSeq: number | null }[];
    inherited: unknown[];
    returns: unknown[];
  };
  assert.deepEqual(body.chain.map(({ id, forkSeq }) => [id, forkSeq]), [
    [root.id, null],
    [conversationId, 1],
  ]);
  assert.deepEqual(body.inherited, [
    { seq: 0, roleLabel: "你", preview: "问题一" },
    { seq: 1, roleLabel: "Westie", preview: "回答一" },
  ]);
  assert.deepEqual(body.returns, []);

  // 同一父会话已有开放子节点。
  const second = await postJson(
    `${origin}/v1/agent/conversations/${root.id}:fork`,
    { forkSeq: 1 },
  );
  assert.equal(second.status, 409);
  assert.equal(await errorCode(second), "CONVERSATION_HAS_OPEN_CHILD");

  // 不可选的锚点：工具批之外的序号越界。
  store.finishFork({ conversationId, revision: 0, action: "discard" });
  const invalidAnchor = await postJson(
    `${origin}/v1/agent/conversations/${root.id}:fork`,
    { forkSeq: 9 },
  );
  assert.equal(invalidAnchor.status, 400);
  assert.equal(await errorCode(invalidAnchor), "FORK_ANCHOR_INVALID");

  // 请求体严格：缺字段、负数与多余字段都是 422。
  for (const body of [{}, { forkSeq: -1 }, { forkSeq: 1, extra: true }]) {
    const rejected = await postJson(
      `${origin}/v1/agent/conversations/${root.id}:fork`,
      body,
    );
    assert.equal(rejected.status, 422, JSON.stringify(body));
    assert.equal(await errorCode(rejected), "INVALID_REQUEST");
  }

  // 方法、来源与不存在会话的既有约定。
  const methodNotAllowed = await fetch(
    `${origin}/v1/agent/conversations/${root.id}:fork`,
  );
  assert.equal(methodNotAllowed.status, 405);
  const untrusted = await postJson(
    `${origin}/v1/agent/conversations/${root.id}:fork`,
    { forkSeq: 1 },
    { Origin: "https://evil.example" },
  );
  assert.equal(untrusted.status, 403);
  const missing = await postJson(
    `${origin}/v1/agent/conversations/00000000-0000-4000-8000-000000000000:fork`,
    { forkSeq: 1 },
  );
  assert.equal(missing.status, 404);
  assert.equal(await errorCode(missing), "CONVERSATION_NOT_FOUND");
});

test("POST :summary returns an editable draft and maps conflicts", async (t) => {
  const requests: { systemPrompt: string; source: string; tools: number }[] = [];
  const provider: LlmProvider = {
    model: "test-model",
    async *stream(request) {
      requests.push({
        systemPrompt: request.systemPrompt,
        source: request.transcript[0]?.role === "user"
          ? String(request.transcript[0].content)
          : "",
        tools: request.tools.length,
      });
      yield { type: "completed", turn: { type: "final", content: "  重试要复用原键  " } };
    },
  };
  const { store, origin } = await startForkServer(t, { provider });
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "问题一", "run-1", "回答一");
  const child = store.createFork({ parentId: root.id, forkSeq: 1 });
  runTurn(store, child, "子任务", "run-b", "子结论");
  const revision = store.getConversation(child).revision;

  const draft = await postJson(
    `${origin}/v1/agent/conversations/${child}:summary`,
    { revision },
  );
  assert.equal(draft.status, 200);
  assert.deepEqual(await draft.json(), { summary: "重试要复用原键" });
  // 只总结本层新增消息，工具为空。
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.tools, 0);
  assert.match(requests[0]?.source ?? "", /子任务/);
  assert.match(requests[0]?.source ?? "", /子结论/);
  assert.doesNotMatch(requests[0]?.source ?? "", /问题一/);
  assert.match(requests[0]?.systemPrompt ?? "", /回传给父会话/);

  // 版本冲突要求刷新详情。
  const conflict = await postJson(
    `${origin}/v1/agent/conversations/${child}:summary`,
    { revision: revision + 5 },
  );
  assert.equal(conflict.status, 409);
  assert.equal(await errorCode(conflict), "CONVERSATION_REVISION_CONFLICT");

  // 根会话不是子节点。
  const rootAttempt = await postJson(
    `${origin}/v1/agent/conversations/${root.id}:summary`,
    { revision: store.getConversation(root.id).revision },
  );
  assert.equal(rootAttempt.status, 409);
  assert.equal(await errorCode(rootAttempt), "CONVERSATION_NOT_CHILD");

  // 请求体严格。
  const invalid = await postJson(
    `${origin}/v1/agent/conversations/${child}:summary`,
    { revision: 1.5 },
  );
  assert.equal(invalid.status, 422);
});

test("POST :summary uses the local task and only the history after the latest child compaction", async (t) => {
  const requests: string[] = [];
  const provider: LlmProvider = {
    model: "test-model",
    async *stream(request) {
      const message = request.transcript[0];
      assert.equal(message?.role, "user");
      requests.push(message.content);
      yield { type: "completed", turn: { type: "final", content: "整理后的子会话结论" } };
    },
  };
  const { store, origin } = await startForkServer(t, { provider });

  // 压缩切点落在工具结果上，同一轮的最终回答仍在未压缩的尾部。
  function compactTurn(id: string, input: string, summary: string, through: number) {
    const run = store.beginRun(id, input, `run-${id}`);
    const answer = `${input}的最终回答`;
    store.appendRunMessages(id, run.turnId, run.runId, [
      { role: "assistant", content: null, toolCalls: [{ callId: "call", name: "read", arguments: "{}" }] },
      { role: "tool", results: [{
        toolCallId: "call",
        result: { type: "tool_result", tool: "read", status: "success", output: "已压缩的文件内容" },
      }] },
      { role: "assistant", content: answer },
    ], {
      status: "completed", finalAnswer: answer,
      contextCompactions: [{ position: 0, coveredThroughSeq: through, summary, createdAt: new Date().toISOString() }],
    });
  }

  function addReturn(parentId: string, forkSeq: number, summary: string) {
    const id = store.createFork({ parentId, forkSeq });
    store.finishFork({ conversationId: id, revision: 0, action: "return", summary });
  }

  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  compactTurn(root.id, "父任务", "父侧累计摘要", 2);
  addReturn(root.id, 3, "父侧回传");
  const child = store.createFork({ parentId: root.id, forkSeq: 4 });
  async function draft() {
    const response = await postJson(
      `${origin}/v1/agent/conversations/${child}:summary`,
      { revision: store.getConversation(child).revision },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { summary: "整理后的子会话结论" });
    assert.equal(requests.length, 1);
    return requests.pop()!;
  }

  // 本层先收到回传，尚无本地用户请求，继承的摘要只覆盖父侧。
  addReturn(child, 4, "先收到的下层回传");
  const first = await draft();
  assert.match(first, /先收到的下层回传/);
  assert.doesNotMatch(first, /<fork_task>|<previous_summary>|父侧|父任务/);

  // 继承 5 条、本地回传 1 条，开场、调用和结果的可见下标分别为 6、7、8。
  compactTurn(child, "子任务", "混合了祖先背景和早期工作的摘要", 8);
  addReturn(child, 9, "最新下层回传");
  runTurn(store, child, "后续要求", "run-later", "最新结论");
  const source = await draft();
  assert.match(source, /<fork_task>\n子任务\n<\/fork_task>/);
  assert.match(source, /<previous_summary>\n混合了祖先背景和早期工作的摘要\n<\/previous_summary>/);
  assert.match(source, /<history>[\s\S]*子任务的最终回答[\s\S]*最新下层回传[\s\S]*后续要求[\s\S]*最新结论[\s\S]*<\/history>/);
  assert.doesNotMatch(source, /父任务|父侧|已压缩的文件内容|先收到的下层回传/);
  assert.equal(store.loadConversationCompactions(child).length, 2);
});

test("POST :summary answers 413 when the child is too large and 409 without a provider", async (t) => {
  const { store, origin } = await startForkServer(t, {
    budget: new ContextBudget({ contextWindowTokens: 16_384, maxOutputTokens: 2_048 }),
  });
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "问题一", "run-1", "回答一");
  const child = store.createFork({ parentId: root.id, forkSeq: 1 });
  runTurn(store, child, "长".repeat(60_000), "run-b", "子结论");

  const tooLarge = await postJson(
    `${origin}/v1/agent/conversations/${child}:summary`,
    { revision: store.getConversation(child).revision },
  );
  assert.equal(tooLarge.status, 413);
  assert.equal(await errorCode(tooLarge), "CONVERSATION_SUMMARY_TOO_LARGE");
});

test("POST :summary answers 409 when the server has no summary provider", async (t) => {
  const { store } = createSQLiteTestStore(t);
  const service = new ConversationService(store);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "问题一", "run-1", "回答一");
  const child = store.createFork({ parentId: root.id, forkSeq: 1 });

  await assert.rejects(
    service.generateForkSummary(child, store.getConversation(child).revision),
    (error: unknown) =>
      error instanceof Error && error.name === "ConversationSummaryUnavailableError",
  );
});

test("POST :finishFork returns or discards and rejects root, text and size errors", async (t) => {
  const { store, origin } = await startForkServer(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "问题一", "run-1", "回答一");

  const returned = store.createFork({ parentId: root.id, forkSeq: 1 });
  runTurn(store, returned, "子任务", "run-b", "子结论");
  const returnedRevision = store.getConversation(returned).revision;
  const result = await postJson(
    `${origin}/v1/agent/conversations/${returned}:finishFork`,
    { revision: returnedRevision, action: "return", summary: "  复用原幂等键  " },
  );
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    state: "returned",
    redirectId: root.id,
    archived: false,
  });
  assert.deepEqual(store.getConversation(root.id).returns, [
    { seq: 2, summary: "复用原幂等键" },
  ]);
  assert.equal(store.getConversation(returned).turns.length, 0);

  // 旧地址按 410 跳转，错误体带三项跳转信息。
  const closed = await fetch(`${origin}/v1/agent/conversations/${returned}`);
  assert.equal(closed.status, 410);
  const closedBody = await closed.json() as {
    error: { code: string; state: string; redirectId: string; archived: boolean };
  };
  assert.deepEqual(closedBody.error, {
    code: "CONVERSATION_CLOSED",
    message: "Conversation is already returned.",
    state: "returned",
    redirectId: root.id,
    archived: false,
  });
  // 已结束会话的其它入口同样 410。
  const closedRun = await postJson(
    `${origin}/v1/agent/conversations/${returned}/runs:stream`,
    { input: "再来一轮" },
  );
  assert.equal(closedRun.status, 410);
  assert.equal(await errorCode(closedRun), "CONVERSATION_CLOSED");

  // 从已结束的子会话再分叉同样 410，不新建会话、不留关系行。
  const closedFork = await postJson(
    `${origin}/v1/agent/conversations/${returned}:fork`,
    { forkSeq: 1 },
  );
  assert.equal(closedFork.status, 410);
  assert.equal(await errorCode(closedFork), "CONVERSATION_CLOSED");
  assert.deepEqual(store.getConversation(root.id).chain.map(({ id }) => id), [root.id]);
  assert.deepEqual(store.listConversations({ limit: 10 }).map(({ id }) => id), [root.id]);

  // 已结束子会话的归档与删除按详情口径 410，而不是 500 或 409。
  const closedArchive = await fetch(
    `${origin}/v1/agent/conversations/${returned}:archive`,
    { method: "POST" },
  );
  assert.equal(closedArchive.status, 410);
  assert.deepEqual(
    (await closedArchive.json() as { error: { code: string; state: string; redirectId: string } }).error,
    {
      code: "CONVERSATION_CLOSED",
      message: "Conversation is already returned.",
      state: "returned",
      redirectId: root.id,
      archived: false,
    },
  );
  const closedDelete = await fetch(
    `${origin}/v1/agent/conversations/${returned}`,
    { method: "DELETE" },
  );
  assert.equal(closedDelete.status, 410);
  assert.equal(await errorCode(closedDelete), "CONVERSATION_CLOSED");
  // 拒绝后会话行与其关系仍完整，根会话可正常归档。
  assert.equal(store.getConversation(returned).fork?.state, "returned");

  // 重放结束返回已保存结果，忽略重发的相反操作。
  const repeated = await postJson(
    `${origin}/v1/agent/conversations/${returned}:finishFork`,
    { revision: 0, action: "discard" },
  );
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), {
    state: "returned",
    redirectId: root.id,
    archived: false,
  });

  // 丢弃不写父侧消息。
  const discarded = store.createFork({ parentId: root.id, forkSeq: 1 });
  const discardedResult = await postJson(
    `${origin}/v1/agent/conversations/${discarded}:finishFork`,
    { revision: 0, action: "discard" },
  );
  assert.equal(discardedResult.status, 200);
  assert.equal((await discardedResult.json() as { state: string }).state, "discarded");
  assert.equal(store.getConversation(root.id).returns.length, 1);

  // 根会话不能结束：两次合法请求都 409，状态不变。
  for (const action of ["return", "discard"] as const) {
    const rootAttempt = await postJson(
      `${origin}/v1/agent/conversations/${root.id}:finishFork`,
      action === "return"
        ? { revision: store.getConversation(root.id).revision, action, summary: "根回传" }
        : { revision: store.getConversation(root.id).revision, action },
    );
    assert.equal(rootAttempt.status, 409);
    assert.equal(await errorCode(rootAttempt), "CONVERSATION_NOT_CHILD");
  }
  assert.equal(store.getConversation(root.id).returns.length, 1);
  assert.equal(store.getConversation(root.id).turns.length, 1);

  // 文本约束：return 必须非空，discard 禁止携带文本。
  const open = store.createFork({ parentId: root.id, forkSeq: 1 });
  const blank = await postJson(
    `${origin}/v1/agent/conversations/${open}:finishFork`,
    { revision: 0, action: "return", summary: "   " },
  );
  assert.equal(blank.status, 400);
  assert.equal(await errorCode(blank), "INVALID_REQUEST");
  const discardWithText = await postJson(
    `${origin}/v1/agent/conversations/${open}:finishFork`,
    { revision: 0, action: "discard", summary: "不该出现" },
  );
  assert.equal(discardWithText.status, 400);

  // 超过 64 KiB 的确认文本按 413 返回，前端据此提示缩短。
  const oversized = await postJson(
    `${origin}/v1/agent/conversations/${open}:finishFork`,
    { revision: 0, action: "return", summary: "x".repeat(64 * 1024 + 1) },
  );
  assert.equal(oversized.status, 413);
  assert.equal(await errorCode(oversized), "CONVERSATION_RETURN_TOO_LARGE");
  assert.equal(store.findFork(open)?.state, "open");
});

test("closed children redirect to the archived root after archiving", async (t) => {
  const { store, origin } = await startForkServer(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "问题一", "run-1", "回答一");
  const child = store.createFork({ parentId: root.id, forkSeq: 1 });
  store.finishFork({ conversationId: child, revision: 0, action: "discard" });

  const service = new ConversationService(store);
  await service.archiveConversation(root.id);

  const closed = await fetch(`${origin}/v1/agent/conversations/${child}`);
  assert.equal(closed.status, 410);
  const body = await closed.json() as {
    error: { redirectId: string; archived: boolean };
  };
  assert.deepEqual(
    [body.error.redirectId, body.error.archived],
    [root.id, true],
  );

  // 归档详情仍可读，轮次与回传保持原样。
  const archived = await fetch(`${origin}/v1/agent/conversations/${root.id}`);
  assert.equal(archived.status, 200);
  const archivedBody = await archived.json() as {
    archived: boolean;
    returns: unknown[];
    turns: unknown[];
  };
  assert.equal(archivedBody.archived, true);
  assert.equal(archivedBody.turns.length, 1);
  assert.deepEqual(archivedBody.returns, []);
});

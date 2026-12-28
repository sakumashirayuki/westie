import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { NestApplication } from "@nestjs/core";
import { NodeAdapter } from "@nestjs/platform-node";

import { LarkOutbound } from "../src/application/lark-outbound.js";
import { RunRegistry } from "../src/application/run-registry.js";
import type { HostDirectoryPicker } from "../src/infrastructure/host-file-picker.js";
import {
  initializeSqliteSchema, LarkBindingStore, openSqliteDatabase, SQLiteConversationStore,
} from "../src/infrastructure/sqlite/index.js";
import { LarkClient } from "../src/lark/lark-client.js";
import { McpServerPool } from "../src/mcp/server-pool.js";
import { ServiceProcessManager } from "../src/application/service-process-manager.js";
import { HostSandboxRunner } from "../src/sandbox/host-sandbox-runner.js";
import {
  startAgentServer,
  type RunningAgentServer,
} from "../src/server-bootstrap.js";

const PROVIDER_HOST = "api.deepseek.com";

// node --test 为每个测试文件单独起进程，这里改 process.env 与 globalThis.fetch
// 不会影响其他测试文件。工具沙箱换成宿主机执行，目录选择器固定选回临时 HOME，
// 用例只验证宿主生命周期，不依赖本机 sandbox-exec 与系统窗口。
test("listening on port 0 returns a reachable url and close is idempotent", async () => {
  const directory = await prepareEnvironment();

  let server: RunningAgentServer | undefined;
  try {
    server = await startAgentServer({
      port: 0,
      sandboxRunnerFactory: async () => new HostSandboxRunner(),
      hostDirectoryPicker: pickWorkspace(directory),
    });

    // 端口由操作系统分配：URL 与实际监听地址一致，且不是配置端口。
    const url = new URL(server.url);
    assert.equal(url.protocol, "http:");
    assert.equal(url.hostname, "127.0.0.1");
    assert.match(url.port, /^\d+$/);
    assert.notEqual(Number(url.port), 3000);
    const response = await fetch(`${server.url}/v1/agent/conversations`);
    assert.equal(response.status, 200);
    await response.text();

    // 两次 close 返回同一个 Promise。
    const first = server.close();
    const second = server.close();
    assert.equal(first, second);
    await first;

    // 关闭后端口释放、SQLite 可再次打开。
    await assert.rejects(fetch(`${server.url}/v1/agent/conversations`));
    openDatabase(join(directory, "agent.sqlite")).close();
  } finally {
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Nest initialization failure closes the HTTP adapter, bridge timer and store", async (t) => {
  const directory = await prepareEnvironment();
  t.mock.timers.enable({ apis: ["setInterval"] });
  const adapterClose = t.mock.method(NodeAdapter.prototype, "close");
  const databaseClose = t.mock.method(DatabaseSync.prototype, "close");
  t.mock.method(NestApplication.prototype, "init", async () => {
    throw new Error("Nest init failed");
  });
  try {
    await assert.rejects(startAgentServer({ port: 0 }), /Nest init failed/);
    assert.equal(adapterClose.mock.callCount(), 1);
    assert.equal(databaseClose.mock.callCount(), 1);
    assert.doesNotThrow(() => t.mock.timers.tick(61 * 60 * 1000));
  } finally {
    t.mock.timers.reset();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Nest close failure still releases the listener and store exactly once", async (t) => {
  const directory = await prepareEnvironment();
  const databaseClose = t.mock.method(DatabaseSync.prototype, "close");
  const close = NodeAdapter.prototype.close;
  const adapterClose = t.mock.method(NodeAdapter.prototype, "close", async function (this: NodeAdapter) {
    await close.call(this);
    throw new Error("Nest close failed");
  });
  try {
    const server = await startAgentServer({ port: 0 });
    const closing = server.close();
    assert.equal(server.close(), closing);
    await assert.rejects(closing, /Nest close failed/);
    assert.equal(adapterClose.mock.callCount(), 1);
    assert.equal(databaseClose.mock.callCount(), 1);
    await assert.rejects(fetch(server.url));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const causes of [[], [new Error("transport failed")]]) {
  test(`close preserves an adapter AggregateError with ${causes.length} causes`, async t => {
    const directory = await prepareEnvironment();
    t.after(() => rm(directory, { recursive: true, force: true }));
    const failure = new AggregateError(causes, "adapter close failed");
    const close = NodeAdapter.prototype.close;
    t.mock.method(NodeAdapter.prototype, "close", async function (this: NodeAdapter) {
      await close.call(this);
      throw failure;
    });
    const server = await startAgentServer({ port: 0 });
    await assert.rejects(server.close(), error => error === failure);
  });
}

test("close flattens the Lark shutdown group but preserves nested dependency errors", async t => {
  const directory = await prepareEnvironment();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cancel = new AggregateError([new Error("transport failed")], "cancellation failed");
  const outbound = new Error("outbound failed");
  t.mock.method(RunRegistry.prototype, "cancelAll", async () => { throw cancel; });
  t.mock.method(LarkOutbound.prototype, "close", () => { throw outbound; });
  const server = await startAgentServer({ port: 0 });
  await assert.rejects(server.close(), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], cancel);
    assert.equal(error.errors[1], outbound);
    return true;
  });
});

test("listen failure tears down the Lark bridge before closing the database", async (t) => {
  // 只接管 interval：飞书桥的 purge 定时器在监听前就建立，listen 失败路径
  // 必须通过 shutdown 清掉它，否则快进后会在已关闭的数据库上执行 purge。
  // mock setInterval 时 clearInterval 会被配对接管，apis 不接受 clear* 条目。
  t.mock.timers.enable({ apis: ["setInterval"] });
  const directory = await prepareEnvironment();

  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const { port } = blocker.address() as AddressInfo;
  let server: RunningAgentServer | undefined;
  try {
    await assert.rejects(
      startAgentServer({
        port,
        sandboxRunnerFactory: async () => new HostSandboxRunner(),
        hostDirectoryPicker: pickWorkspace(directory),
      }),
      /EADDRINUSE/,
    );

    // 定时器已随桥关停：快进超过一个 purge 周期也不会触碰已关闭的数据库。
    assert.doesNotThrow(() => t.mock.timers.tick(61 * 60 * 1000));
    // 数据库已正常关闭，文件可以重新打开。
    openDatabase(join(directory, "agent.sqlite")).close();
  } finally {
    t.mock.timers.reset();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("listen failure cancels a run started by Lark during bootstrap", async t => {
  const directory = await prepareEnvironment();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "agent.sqlite");
  const database = openDatabase(path);
  let conversationId: string;
  try {
    initializeSqliteSchema(database);
    const store = new SQLiteConversationStore(database);
    conversationId = store.createConversation(directory, "workspace_sandbox").id;
    new LarkBindingStore(database).bind({
      chatId: "chat", openId: "user", conversationId, createdAt: new Date().toISOString(),
    });
  } finally {
    database.close();
  }

  Object.assign(process.env, { LARK_APP_ID: "test", LARK_APP_SECRET: "test" });
  t.mock.method(LarkClient.prototype, "start", async (receive: (data: unknown) => void) => {
    receive({
      sender: { sender_type: "user", sender_id: { open_id: "user" } },
      message: {
        message_id: "first", chat_id: "chat", chat_type: "p2p", message_type: "text",
        content: JSON.stringify({ text: "start" }),
      },
    });
  });
  t.mock.method(LarkClient.prototype, "sendMessage", async () => ({ status: "sent" as const }));
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    assert.ok(signal);
    if (!signal.aborted) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    throw signal.reason;
  });
  const blocker = createServer();
  await new Promise<void>(resolve => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => blocker.close(() => resolve())));
  await assert.rejects(startAgentServer({
    port: (blocker.address() as AddressInfo).port,
    sandboxRunnerFactory: async () => new HostSandboxRunner(),
  }), /EADDRINUSE/);

  const reopened = openDatabase(path);
  try {
    assert.deepEqual(reopened.prepare("SELECT status FROM runs").all().map(row => row.status), ["cancelled"]);
    assert.equal(new SQLiteConversationStore(reopened).getActiveRunId(conversationId), undefined);
  } finally {
    reopened.close();
  }
});

test("close cancels an in-flight run and persists its terminal state", async () => {
  const directory = await prepareEnvironment();

  // 去 provider 的请求一直挂着，只有被 abort 才结束：Run 停在模型调用里。
  const realFetch = globalThis.fetch;
  let providerRequested!: () => void;
  const providerRequest = new Promise<void>((resolve) => {
    providerRequested = resolve;
  });
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== PROVIDER_HOST) return realFetch(input, init);
    providerRequested();
    const signal = init?.signal ??
      (input instanceof Request ? input.signal : undefined);
    return new Promise<Response>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
  };

  const clients = new AbortController();
  let server: RunningAgentServer | undefined;
  try {
    server = await startAgentServer({
      port: 0,
      sandboxRunnerFactory: async () => new HostSandboxRunner(),
      hostDirectoryPicker: pickWorkspace(directory),
    });
    const inspected = await realFetch(
      `${server.url}/v1/agent/conversations:select-workspace`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "inspect" }),
      },
    );
    assert.equal(inspected.status, 200);
    const { selectionToken } = await inspected.json() as { selectionToken: string };
    const created = await realFetch(`${server.url}/v1/agent/conversations:open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        selectionToken,
        executionMode: "workspace_sandbox",
        workspace: { kind: "selected_directory" },
      }),
    });
    assert.equal(created.status, 201);
    const { id: conversationId } = await created.json() as { id: string };

    const run = await realFetch(
      `${server.url}/v1/agent/conversations/${conversationId}/runs:stream`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: "hello" }),
        signal: clients.signal,
      },
    );
    assert.equal(run.status, 200);
    const runId = run.headers.get("x-run-id");
    assert.ok(runId);
    await Promise.race([
      providerRequest,
      run.text().then((body) => {
        throw new Error(`run ended before reaching the provider:\n${body}`);
      }),
    ]);

    await server.close();

    // Run 收到取消并写入终态；连接与数据库都已释放。
    const database = openDatabase(join(directory, "agent.sqlite"));
    try {
      const row = database.prepare(
        "SELECT status FROM runs WHERE id = $runId",
      ).get({ "$runId": runId });
      assert.equal(row?.status, "cancelled");
      const conversation = database.prepare(
        "SELECT active_run_id FROM conversations",
      ).get();
      assert.equal(conversation?.active_run_id, null);
    } finally {
      database.close();
    }
    await assert.rejects(fetch(`${server.url}/v1/agent/conversations`));
  } finally {
    clients.abort();
    globalThis.fetch = realFetch;
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/** 临时 HOME、可写数据库和固定 Provider 配置；目录选择器固定选择 workspace 子目录。 */
async function prepareEnvironment(): Promise<string> {
  const directory = await realpath(
    await mkdtemp(join(tmpdir(), "agent-lifecycle-")),
  );
  Object.assign(process.env, {
    HOME: directory,
    LARK_APP_ID: "", LARK_APP_SECRET: "",
    HOST: "127.0.0.1",
    AGENT_DATABASE_PATH: join(directory, "agent.sqlite"),
    AGENT_MODEL_CONTEXT_TOKENS: "64000",
    AGENT_MODEL_MAX_OUTPUT_TOKENS: "4000",
    LLM_PROVIDER: "deepseek",
    DEEPSEEK_API_KEY: "test-key",
    DEEPSEEK_MODEL: "deepseek-test",
    TAVILY_API_KEY: "test-key",
  });
  return directory;
}

/**
 * 选择工作区的接口会调用宿主目录选择器。测试固定选回临时 HOME 目录，
 * 避免触发 /usr/bin/osascript 弹出真实系统窗口并阻塞用例。
 */
function pickWorkspace(directory: string): HostDirectoryPicker {
  return {
    async pickDirectory() {
      return { status: "selected", path: directory };
    },
  };
}

function openDatabase(databasePath: string) {
  return openSqliteDatabase(databasePath);
}

test("provider creation failure releases acquired resources before returning the startup error", async t => {
  const directory = await prepareEnvironment();
  t.after(() => rm(directory, { recursive: true, force: true }));
  delete process.env.DEEPSEEK_API_KEY;
  const close = t.mock.method(DatabaseSync.prototype, "close");
  const adapter = t.mock.method(NodeAdapter.prototype, "close");
  const pool = t.mock.method(McpServerPool.prototype, "close");
  await assert.rejects(startAgentServer({ port: 0 }), /DEEPSEEK_API_KEY/);
  assert.equal(adapter.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(pool.mock.callCount(), 1);
});

test("schema rejection closes the database once and preserves the migration error", async t => {
  const directory = await prepareEnvironment();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = openDatabase(join(directory, "agent.sqlite"));
  db.exec("PRAGMA user_version = 12");
  db.close();
  const close = t.mock.method(DatabaseSync.prototype, "close");
  const releaseError = new Error("adapter failed after schema rejection");
  t.mock.method(NodeAdapter.prototype, "close", async () => { throw releaseError; });
  const log = t.mock.method(console, "error", (..._args: unknown[]) => {});
  await assert.rejects(startAgentServer({ port: 0 }), /schema version 12 is newer/);
  assert.equal(close.mock.callCount(), 1);
  assert.ok(log.mock.calls.some(call => call.arguments.includes(releaseError)));
});

test("a partial bootstrap failure still drains resources and closes the database", async t => {
  const directory = await prepareEnvironment();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const startup = new Error("purge failed");
  t.mock.method(LarkBindingStore.prototype, "purgeOldInboundMessages", () => { throw startup; });
  const close = t.mock.method(DatabaseSync.prototype, "close");
  const pool = t.mock.method(McpServerPool.prototype, "close");
  await assert.rejects(startAgentServer({ port: 0 }), error => error === startup);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(pool.mock.callCount(), 1);
});

test("prepareClose failure falls back to the host and aggregates distinct errors in release order", async t => {
  const directory = await prepareEnvironment();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls: string[] = [];
  const prepareError = new Error("prepare failed");
  const managerError = new Error("manager failed");
  const poolError = new Error("pool failed");
  t.mock.method(NodeAdapter.prototype, "beforeClose", () => {
    calls.push("prepare");
    throw prepareError;
  });
  t.mock.method(NodeAdapter.prototype, "close", async () => {
    calls.push("adapter");
    throw prepareError;
  });
  t.mock.method(ServiceProcessManager.prototype, "shutdown", async () => {
    calls.push("services");
    throw managerError;
  });
  const dbClose = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
    calls.push("database");
    dbClose.call(this);
  });
  t.mock.method(McpServerPool.prototype, "close", async () => {
    calls.push("mcp");
    throw poolError;
  });
  const server = await startAgentServer({
    port: 0,
    serviceLauncher: {
      async spawn() { throw new Error("unexpected spawn"); },
      async terminate() {},
      async cleanupCanary() {},
    },
  });
  const closing = server.close();
  await assert.rejects(closing, error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [prepareError, managerError, poolError]);
    return true;
  });
  assert.equal(server.close(), closing);
  assert.deepEqual(calls, ["prepare", "adapter", "services", "database", "mcp"]);
  await assert.rejects(fetch(server.url));
});

test("a failed PRAGMA closes the local connection and preserves the cause", t => {
  const failure = new Error("pragma rejected");
  const close = t.mock.method(DatabaseSync.prototype, "close");
  t.mock.method(DatabaseSync.prototype, "exec", () => { throw failure; });
  assert.throws(() => openSqliteDatabase(":memory:"), error => error === failure);
  assert.equal(close.mock.callCount(), 1);
});

test("failed manager recovery rolls back the manager and leaves HTTP usable", async t => {
  const directory = await prepareEnvironment();
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(ServiceProcessManager.prototype, "reconcileInterrupted", async () => {
    throw new Error("recovery failed");
  });
  const shutdown = t.mock.method(ServiceProcessManager.prototype, "shutdown");
  const server = await startAgentServer({
    port: 0,
    serviceLauncher: {
      async spawn() { throw new Error("unexpected service"); },
      async terminate() {},
      async cleanupCanary() {},
    },
  });
  try {
    assert.equal(shutdown.mock.callCount(), 1);
    const response = await fetch(server.url + "/v1/agent/conversations");
    assert.equal(response.status, 200);
    await response.text();
  } finally {
    await server.close();
  }
  assert.equal(shutdown.mock.callCount(), 1);
});

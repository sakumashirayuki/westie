import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { NodeAdapter } from "@nestjs/platform-node";
import { Test } from "@nestjs/testing";

import { InMemoryInteractionBroker } from "../src/application/interaction-broker.js";
import { createTestServer } from "./support/http-server.js";
import { createSQLiteTestStore } from "./support/sqlite-test-store.js";
import { ConversationArchiveGate } from "../src/application/conversation-archive-gate.js";
import { ConversationService } from "../src/application/conversation-service.js";
import type { ConversationStore } from "../src/application/conversation-store.js";
import { LarkOutbound } from "../src/application/lark-outbound.js";
import { LarkRunBridge } from "../src/application/lark-run-bridge.js";
import { RunControlService } from "../src/application/run-control-service.js";
import { RunExecutionService } from "../src/application/run-execution-service.js";
import { RunRegistry, type RunStarter } from "../src/application/run-registry.js";
import { RunSteeringQueue } from "../src/application/run-steering-queue.js";
import { InMemoryToolGrantStore } from "../src/application/tool-grant-store.js";
import { WorkspaceGrantInteractionService } from "../src/application/workspace-grant-interaction-service.js";
import { InMemoryWorkspaceGrantStore } from "../src/application/workspace-grant-store.js";
import { ConversationRunAccess } from "../src/http/runs/conversation-run-access.js";
import { LarkBindingStore } from "../src/infrastructure/sqlite/lark-binding-store.js";
import type { LarkBridge } from "../src/lark/lark-bridge.js";
import { LarkClient } from "../src/lark/lark-client.js";
import { AppModule } from "../src/nest/app.module.js";
import { ApplicationLifecycle } from "../src/nest/application-lifecycle.js";
import { ServerResourceCleanup } from "../src/nest/server-resource-cleanup.js";
import {
  CONVERSATION_STORE, HOST_DIRECTORY_PICKER, INTERACTION_BROKER, LARK_BINDING, LARK_BRIDGE,
  LLM_PROVIDER, SQLITE_DATABASE,
} from "../src/nest/tokens.js";
import { loadAgentServerConfig } from "../src/server-config.js";
import { configureAgentHttp } from "../src/server.js";
import { providerFromTurnFactory, finalTurn } from "./support/provider.js";

async function assemble(t: TestContext, enableLark = false) {
  const config = loadAgentServerConfig({
    AGENT_MODEL_CONTEXT_TOKENS: "64000",
    AGENT_MODEL_MAX_OUTPUT_TOKENS: "4000",
    CORS_ALLOW_ORIGIN: "http://localhost:8000",
    ...(enableLark ? { LARK_APP_ID: "test-app", LARK_APP_SECRET: "test-secret" } : {}),
  });
  const cleanup = new ServerResourceCleanup();
  const picker = { async pickDirectory() { return { status: "cancelled" as const }; } };
  const root = AppModule.register({ ...config, databasePath: ":memory:" }, {
    hostDirectoryPicker: picker,
    serviceLauncher: {
      async spawn() { throw new Error("unexpected service"); },
      async terminate() {},
      async cleanupCanary() {},
    },
  }, cleanup);
  const moduleRef = await Test.createTestingModule({ imports: [root] })
    .overrideProvider(LLM_PROVIDER)
    .useValue(providerFromTurnFactory(() => finalTurn("test")))
    .compile();
  const adapter = new NodeAdapter();
  const app = moduleRef.createNestApplication(adapter, { bodyParser: false });
  const listener = configureAgentHttp(app, adapter, config, () => cleanup.isClosing);
  app.get(ApplicationLifecycle).attachListener(listener);
  t.after(async () => {
    if (!cleanup.isClosing) await app.close();
  });
  assert.equal(app.get(HOST_DIRECTORY_PICKER), picker);
  return { app, listener, bridge: app.get<LarkBridge>(LARK_BRIDGE) };
}

test("provider instances are shared within each app and isolated across apps", async t => {
  const first = await assemble(t);
  const second = await assemble(t);
  for (const token of [
    ConversationService, ConversationArchiveGate, RunRegistry, RunSteeringQueue, RunControlService,
    WorkspaceGrantInteractionService, InMemoryToolGrantStore, InMemoryWorkspaceGrantStore,
    INTERACTION_BROKER, SQLITE_DATABASE, CONVERSATION_STORE,
  ]) {
    const instances = first.app.get(token, { each: true });
    assert.equal(instances.length, 1, token.toString());
    assert.notEqual(instances[0], second.app.get(token));
  }
  const { app, bridge } = first;
  assert.equal(app.get(LARK_BINDING), bridge);
  assert.equal(app.get(LarkBindingStore), bridge.bindingStore);
  assert.equal(bridge.enabled, false);
  const service = app.get(ConversationService);
  assert.equal(service.archiveGate, app.get(ConversationArchiveGate));
  assert.equal(service.toolGrantStore, app.get(InMemoryToolGrantStore));
  const store = app.get<ConversationStore>(CONVERSATION_STORE);
  const conversation = store.createConversation("/workspace", "workspace_sandbox");
  service.archiveGate.begin(conversation.id);
  assert.throws(() => app.get(RunRegistry).start({ conversationId: conversation.id, input: "blocked" }),
    { name: "ConversationArchivingError" });
  assert.equal(store.getActiveRunId(conversation.id), undefined);
  assert.equal(Reflect.getMetadata("design:paramtypes", ConversationRunAccess)[0], ConversationService);

  const purge = t.mock.method(bridge.bindingStore, "purgeOldInboundMessages");
  await app.init();
  assert.equal(purge.mock.callCount(), 1);
  const db = app.get<DatabaseSync>(SQLITE_DATABASE);
  await app.close();
  assert.equal(db.isOpen, false);
  assert.equal(second.app.get<DatabaseSync>(SQLITE_DATABASE).isOpen, true);
});

test("RunRegistry resolves a RunStarter override without registry options and propagates cancellation", async () => {
  let cancellation: AbortSignal | undefined;
  const starter: RunStarter = {
    startRun({ signal }) {
      cancellation = signal;
      return {
        runId: "run",
        events: (async function* () { await once(signal, "abort"); })(),
      };
    },
  };
  const moduleRef = await Test.createTestingModule({
    providers: [RunRegistry, { provide: RunExecutionService, useValue: starter }],
  }).compile();
  try {
    const registry = moduleRef.get(RunRegistry);
    registry.start({ conversationId: "c", input: "run" });
    assert.equal(cancellation?.aborted, false);
    await registry.cancelAll("stopped");
    assert.equal(cancellation?.aborted, true);
  } finally {
    await moduleRef.close();
  }
});

test("Lark starts once, shares the web registry and steering queue, and still drains after failures", async t => {
  let receive!: (data: unknown) => void;
  const start = t.mock.method(LarkClient.prototype, "start", async (callback: typeof receive) => {
    receive = callback;
  });
  const send = t.mock.method(LarkClient.prototype, "sendMessage", async () => ({ status: "sent" as const }));
  const { app, bridge, listener } = await assemble(t, true);
  assert.equal(start.mock.callCount(), 0);
  const purge = t.mock.method(bridge.bindingStore, "purgeOldInboundMessages");
  await app.init();
  assert.equal(bridge.start(), bridge.start());
  assert.equal(purge.mock.callCount(), 1);
  assert.equal(start.mock.callCount(), 1);
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const store = app.get<ConversationStore>(CONVERSATION_STORE);
  const { id } = store.createConversation("/workspace", "workspace_sandbox");
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/v1/agent/conversations/${id}`;
  const code = await fetch(base + "/lark-binding/code", { method: "POST" });
  assert.equal(code.status, 200);
  const binding = await code.json() as { code: string };
  function message(text: string) {
    receive({
      sender: { sender_type: "user", sender_id: { open_id: "user" } },
      message: {
        message_id: text, chat_id: "chat", chat_type: "p2p", message_type: "text",
        content: JSON.stringify({ text }),
      },
    });
  }
  const registry = app.get(RunRegistry);
  const queue = app.get(RunSteeringQueue);
  const execution = app.get(RunExecutionService);
  t.mock.method(execution, "startRun", ({ signal, conversationId, input }: Parameters<RunStarter["startRun"]>[0]) => {
    store.beginRun(conversationId, input, "from-lark");
    return {
      runId: "from-lark",
      events: (async function* () { await once(signal, "abort"); })(),
    };
  });
  message(binding.code);
  message("start");
  message("steer");
  await t.waitFor(() => assert.ok(queue.hasPending("from-lark")), { timeout: 3000 });
  assert.ok(send.mock.callCount() > 0);
  assert.equal(registry.getByConversation(id, "from-lark")?.runId, "from-lark");
  assert.equal(queue.take("from-lark", 1)[0]?.content, "steer");
  const response = await fetch(base + "/runs/from-lark:cancel", { method: "POST" });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { runId: "from-lark", status: "cancelling" });

  const inbound = new Error("client close failed");
  const cancel = new Error("cancel failed");
  const close = t.mock.method(LarkClient.prototype, "close", () => { throw inbound; });
  const outbound = t.mock.method(LarkOutbound.prototype, "close");
  const stop = t.mock.method(LarkRunBridge.prototype, "stop");
  const shutdown = bridge.shutdown(async () => { throw cancel; });
  assert.equal(bridge.shutdown(async () => {}), shutdown);
  await assert.rejects(shutdown, error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [inbound, cancel]);
    return true;
  });
  assert.equal(close.mock.callCount(), 1);
  assert.equal(outbound.mock.callCount(), 1);
  assert.equal(stop.mock.callCount(), 1);
  await assert.rejects(bridge.start(), /closed/);
});

test("steering availability precedes request parsing and duplicate keys precede image validation", async t => {
  const { store } = createSQLiteTestStore(t);
  const conversation = store.createConversation("/workspace", "workspace_sandbox");
  store.beginRun(conversation.id, "original", "first", { idempotencyKey: "repeat" });
  const server = await createTestServer({
    conversationService: new ConversationService(store),
    conversationStore: store,
    registry: new RunRegistry({ startRun() { throw new Error("unexpected second run"); } }),
    interactionBroker: new InMemoryInteractionBroker(),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/agent/conversations/${conversation.id}`;
  const steer = await fetch(base + "/runs:steer", { method: "POST", body: "invalid" });
  assert.equal(steer.status, 501);
  assert.deepEqual(await steer.json(), {
    error: { code: "STEERING_UNAVAILABLE", message: "Run steering is unavailable for this server." },
  });
  const repeat = await fetch(base + "/runs:stream", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      input: "retry", idempotencyKey: "repeat",
      attachments: [{ name: "bad.png", mediaType: "image/png", data: "invalid" }],
    }),
  });
  assert.equal(repeat.status, 409);
  assert.equal(repeat.headers.get("x-run-id"), "first");
  assert.deepEqual(await repeat.json(), {
    error: { code: "RUN_ALREADY_ACCEPTED", message: "This run has already been accepted." },
    runId: "first",
  });
});

test("a Lark connection failure leaves HTTP available and closes the client only once", async t => {
  t.mock.method(LarkClient.prototype, "start", async () => { throw new Error("offline"); });
  const close = t.mock.method(LarkClient.prototype, "close");
  const { app, listener } = await assemble(t, true);
  await app.init();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const response = await fetch(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/v1/agent/conversations`);
  assert.equal(response.status, 200);
  await response.text();
  await app.close();
  assert.equal(close.mock.callCount(), 1);
});

import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";

import { ConversationService } from "../src/application/conversation-service.js";
import { openSqliteDatabase } from "../src/infrastructure/sqlite/index.js";
import { HostSandboxRunner } from "../src/sandbox/host-sandbox-runner.js";
import { startAgentServer } from "../src/server-bootstrap.js";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

for (const stage of ["conversation access", "image validation"]) {
  test(`close rejects a run delayed in ${stage} and the next keep-alive request`, { timeout: 15_000 }, async t => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "westie-closing-")));
    Object.assign(process.env, {
      HOME: directory, HOST: "127.0.0.1", AGENT_DATABASE_PATH: join(directory, "agent.sqlite"),
      AGENT_MODEL_CONTEXT_TOKENS: "64000", AGENT_MODEL_MAX_OUTPUT_TOKENS: "4000",
      LLM_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "test-key", DEEPSEEK_MODEL: "deepseek-flash",
      TAVILY_API_KEY: "test-key", LARK_APP_ID: "", LARK_APP_SECRET: "",
    });
    const providerStarted = gate();
    const cancelled = gate();
    const finish = gate();
    const paused = gate();
    const resume = gate();
    const fetchHttp = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input: Request | string, init?: RequestInit) => {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      assert.ok(signal);
      providerStarted.open();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      cancelled.open();
      await finish.wait;
      throw signal.reason;
    });
    const server = await startAgentServer({
      port: 0,
      sandboxRunnerFactory: async () => new HostSandboxRunner(),
      hostDirectoryPicker: { async pickDirectory() { return { status: "selected", path: directory }; } },
    });
    const { port, host } = new URL(server.url);
    const socket = connect(Number(port), "127.0.0.1");
    t.after(async () => {
      resume.open();
      finish.open();
      socket.destroy();
      await server.close();
      await rm(directory, { recursive: true, force: true });
    });
    const base = server.url + "/v1/agent/conversations";
    async function post(path: string, body: unknown) {
      const response = await fetchHttp(base + path, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      assert.ok(response.ok, String(response.status));
      return response;
    }
    async function openConversation(): Promise<string> {
      const { selectionToken } = await (await post(":select-workspace", { action: "inspect" })).json() as { selectionToken: string };
      const { id } = await (await post(":open", {
        selectionToken, executionMode: "workspace_sandbox", workspace: { kind: "selected_directory" },
      })).json() as { id: string };
      return id;
    }
    const a = await openConversation();
    const b = await openConversation();
    const stream = await post(`/${a}/runs:stream`, { input: "A" });
    const runId = stream.headers.get("x-run-id");
    assert.ok(runId);
    await providerStarted.wait;

    let body = JSON.stringify({ input: "B" });
    if (stage === "conversation access") {
      const get = ConversationService.prototype.getConversation;
      t.mock.method(ConversationService.prototype, "getConversation", async function (this: ConversationService, id: string) {
        const conversation = await get.call(this, id);
        paused.open();
        await resume.wait;
        return conversation;
      });
    } else {
      const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: "red" } }).png().toBuffer();
      body = JSON.stringify({
        input: "B", idempotencyKey: "image", attachments: [
          { name: "image.png", mediaType: "image/png", data: image.toString("base64") },
        ],
      });
      const metadata = sharp.prototype.metadata;
      t.mock.method(sharp.prototype, "metadata", async function (this: ReturnType<typeof sharp>) {
        paused.open();
        await resume.wait;
        return metadata.call(this);
      });
    }

    // 用同一条连接发送第二个请求。关闭期间新建 TCP 连接会被系统直接拒绝。
    const replies = new Promise<string>((resolve, reject) => {
      let data = "";
      socket.setEncoding("utf8").on("data", chunk => { data += chunk; });
      socket.on("error", reject).on("end", () => resolve(data));
    });
    socket.write(`POST /v1/agent/conversations/${b}/runs:stream HTTP/1.1\r\nHost: ${host}\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    await paused.wait;
    const closing = server.close();
    await cancelled.wait;
    socket.write(`GET /v1/agent/conversations HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    resume.open();
    const response = await replies;
    finish.open();
    await closing;
    assert.equal(response.match(/HTTP\/1.1 503/g)?.length, 2, response);
    assert.equal(response.match(/SERVER_SHUTTING_DOWN/g)?.length, 2);
    assert.doesNotMatch(response, /text\/event-stream|x-run-id/i);
    const db = openSqliteDatabase(join(directory, "agent.sqlite"));
    try {
      const rows = db.prepare("SELECT id, status FROM runs").all();
      assert.deepEqual(rows.map(row => ({ ...row })), [{ id: runId, status: "cancelled" }]);
    } finally {
      db.close();
    }
  });
}

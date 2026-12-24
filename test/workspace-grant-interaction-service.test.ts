import assert from "node:assert/strict";
import fs, { realpath } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { InMemoryInteractionBroker } from "../src/application/interaction-broker.js";
import { WorkspaceGrantInteractionService } from "../src/application/workspace-grant-interaction-service.js";

test("a disconnect during stat keeps the file request pending and allows a retry", async t => {
  const broker = new InMemoryInteractionBroker();
  const path = await realpath(fileURLToPath(import.meta.url));
  const pending = broker.create({
    kind: "workspace_grant", reason: "outside_workspace", runId: "r", step: 1,
    toolCallId: "t", toolName: "read", conversationId: "c",
    requestedPath: path, canonicalPath: path, access: "read", scope: "once",
  });
  t.after(() => pending.dispose());
  const service = new WorkspaceGrantInteractionService(broker, {
    async pickFile() { return { status: "selected", path }; },
  });
  const controller = new AbortController();
  const stat = fs.stat;
  const paused = t.mock.method(fs, "stat", async (file: string) => {
    const result = await stat(file);
    controller.abort();
    return result;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(service.selectFile(pending.interactionId, controller.signal), { name: "AbortError" });
    assert.equal(broker.inspect(pending.interactionId).status, "pending");
  } finally {
    paused.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await service.selectFile(pending.interactionId), {
    interactionId: pending.interactionId, status: "accepted",
  });
});

test("file selection checks picker availability before inspecting the request", async () => {
  const service = new WorkspaceGrantInteractionService(new InMemoryInteractionBroker(), undefined);
  await assert.rejects(service.selectFile("missing"), { code: "HOST_FILE_PICKER_UNAVAILABLE" });
});

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./fixtures.js";

const pixel = {
  name: "pixel.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC",
    "base64",
  ),
};

test("streams an answer and restores the conversation after refresh", async ({ page, testSession }) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["流式", "回答"], pauseAfterFirst: true }],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  await page.locator("#task").fill("你好");
  await page.getByRole("button", { name: "发送" }).click();

  const turn = page.getByRole("article");
  await expect(turn).toContainText("你好");
  await expect(turn.locator(".agent-markdown")).toHaveText("流式");
  await expect(turn).toContainText("运行中");
  resumeResponse();
  await expect(turn.locator(".agent-markdown")).toHaveText("流式回答");
  await expect(turn).toContainText("已完成");

  await page.reload();
  await expect(page).toHaveURL(`${url}/conversations/${conversationId}`);
  await expect(turn).toContainText("你好");
  await expect(turn.locator(".agent-markdown")).toHaveText("流式回答");
  await expect(turn).toContainText("已完成");
});

test("opens draft, streaming and saved images in the same window", async ({ page, testSession }) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["看到了", "图片"], pauseAfterFirst: true }],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  const picker = page.locator("#attachment-picker");
  await expect(picker).toBeEnabled();
  await picker.setInputFiles(pixel);
  const preview = page.getByRole("dialog", { name: pixel.name });
  const original = preview.getByRole("img", { name: pixel.name });
  const draftButton = page.locator("form").getByRole("button", { name: `查看 ${pixel.name}` });
  await draftButton.click();
  await expect(original).toHaveJSProperty("naturalWidth", 1);
  await expect(original).toHaveAttribute("src", /^blob:/);
  await page.keyboard.press("Escape");
  await expect(draftButton).toBeFocused();
  await page.getByRole("button", { name: "发送" }).click();

  const turn = page.getByRole("article");
  const image = turn.getByRole("img", { name: "pixel.png" });
  await expect(image).toHaveJSProperty("naturalWidth", 1);
  await expect(turn).toContainText("运行中");
  const imageButton = turn.getByRole("button", { name: `查看 ${pixel.name}` });
  await imageButton.click();
  await expect(original).toHaveJSProperty("naturalWidth", 1);
  await preview.getByRole("button", { name: "关闭" }).click();

  resumeResponse();
  await expect(turn).toContainText("已完成");
  await expect(image).toHaveJSProperty("naturalWidth", 1);

  await page.reload();
  await expect(image).toHaveJSProperty("naturalWidth", 1);
  await imageButton.click();
  await expect(original).toHaveAttribute("src", /\/attachments\/[\da-f-]+$/);
  await expect(original).toHaveJSProperty("naturalWidth", 1);
  expect(page.context().pages()).toHaveLength(1);
});

test("reports which selected image is invalid and keeps the draft", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({ responses: [] });
  const gifWithPngExtension = {
    name: "misnamed.png",
    mimeType: "image/png",
    buffer: Buffer.from("R0lGODlhAQABAIABAP///wAAACwAAAAAAQABAAACAkQBADs=", "base64"),
  };
  await page.goto(`${url}/conversations/${conversationId}`);
  const picker = page.locator("#attachment-picker");
  await expect(picker).toBeEnabled();
  await picker.setInputFiles([pixel, gifWithPngExtension]);
  const draft = page.locator("form").getByRole("img", { name: gifWithPngExtension.name });
  await expect(draft).toHaveJSProperty("naturalWidth", 1);
  await page.getByRole("button", { name: "发送" }).click();

  await expect(page.getByText(/Attachment 2: File content is not a JPEG or PNG image\./)).toBeVisible();
  await expect(draft).toHaveJSProperty("naturalWidth", 1);
  await expect(page.locator("form").getByRole("img", { name: pixel.name })).toHaveJSProperty("naturalWidth", 1);
});

test("waits for the selected image to finish reading before sending", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["已读取图片"] }],
  });
  await page.addInitScript(() => {
    const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (file) {
      window.addEventListener("release-image-read", () => read.call(this, file), { once: true });
    };
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  const picker = page.locator("#attachment-picker");
  await expect(picker).toBeEnabled();
  await page.locator("#task").fill("带上刚选择的图片");
  await picker.setInputFiles(pixel);
  await expect(page.getByRole("button", { name: "读取图片中…" })).toBeDisabled();
  await page.locator("form").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect(page.getByRole("article")).toHaveCount(0);

  await page.evaluate(() => window.dispatchEvent(new Event("release-image-read")));
  const [request] = await Promise.all([
    page.waitForRequest((request) => request.url().endsWith("/runs:stream")),
    page.getByRole("button", { name: "发送" }).click(),
  ]);
  expect(request.postDataJSON()).toMatchObject({
    input: "带上刚选择的图片",
    attachments: [{ name: pixel.name, data: pixel.buffer.toString("base64") }],
  });
  await expect(page.getByRole("article")).toContainText("已读取图片");
});

test("releases an unsent image preview when leaving for archived conversations", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({ responses: [] });
  await page.goto(`${url}/conversations/${conversationId}`);
  const picker = page.locator("#attachment-picker");
  await expect(picker).toBeEnabled();
  await picker.setInputFiles(pixel);
  const preview = page.locator("form").getByRole("img", { name: pixel.name });
  await expect(preview).toHaveJSProperty("naturalWidth", 1);
  const objectUrl = await preview.evaluate((image: HTMLImageElement) => image.src);
  expect(objectUrl).toMatch(/^blob:/);

  await page.getByRole("button", { name: "已归档", exact: true }).click();
  await expect(page).toHaveURL(`${url}/archived`);
  await expect.poll(() => page.evaluate((src) => fetch(src).then(() => true, () => false), objectUrl)).toBe(false);
});

test("can stop an accepted run before receiving the first event", async ({ page, testSession }) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["正在", "完成"], pauseAfterFirst: true }],
  });
  await page.addInitScript(() => {
    const fetchResponse = window.fetch;
    const eventsReleased = new Promise<void>((resolve) => {
      window.addEventListener("release-run-events", () => resolve(), { once: true });
    });
    window.fetch = async (...args) => {
      const response = await fetchResponse(...args);
      if (!response.url.endsWith("/runs:stream") || !response.ok || response.body === null) return response;
      const reader = response.body.getReader();
      const body = new ReadableStream({
        async pull(controller) {
          await eventsReleased;
          const chunk = await reader.read();
          if (chunk.done) controller.close();
          else controller.enqueue(chunk.value);
        },
        cancel: () => reader.cancel(),
      });
      return new Response(body, { status: response.status, headers: response.headers });
    };
  });
  try {
    await page.goto(`${url}/conversations/${conversationId}`);
    await page.locator("#task").fill("请执行分析");
    const [accepted] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/runs:stream")),
      page.getByRole("button", { name: "发送" }).click(),
    ]);
    const runId = accepted.headers()["x-run-id"];
    expect(runId).toBeTruthy();
    const stop = page.getByRole("button", { name: "停止", exact: true });
    await expect(stop).toBeEnabled();
    const [cancelled] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith(`/runs/${runId}:cancel`)),
      stop.click(),
    ]);
    expect(cancelled.ok()).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event("release-run-events")));
    await expect(page.getByRole("article")).toContainText("已停止");
  } finally {
    resumeResponse();
  }
});

for (const mode of ["text", "image"] as const) {
  test(`recovers the original ${mode} run when the initial response is lost`, async ({ page, testSession }) => {
    const { url, conversationId, resumeResponse } = await testSession.prepare({
      responses: [{ type: "text", chunks: ["已接回", "原运行"], pauseAfterFirst: true }],
    });
    let allowUpload!: () => void;
    const upload = new Promise<void>((resolve) => { allowUpload = resolve; });
    const requests: unknown[] = [];
    let originalRunId: string | null = null;
    await page.route("**/runs:stream", async (route) => {
      requests.push(route.request().postDataJSON());
      if (requests.length > 1) {
        await route.continue();
        return;
      }
      await upload;
      const response = await fetch(route.request().url(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: route.request().postData(),
      });
      originalRunId = response.headers.get("x-run-id");
      expect(originalRunId).toBeTruthy();
      await response.body?.cancel();
      await route.abort("connectionreset");
    });

    try {
      await page.goto(`${url}/conversations/${conversationId}`);
      if (mode === "image") {
        const picker = page.locator("#attachment-picker");
        await expect(picker).toBeEnabled();
        await picker.setInputFiles(pixel);
        await expect(page.locator("form").getByRole("img", { name: pixel.name })).toBeVisible();
      }
      await page.locator("#task").fill("首次发送");
      await page.getByRole("button", { name: "发送" }).click();
      await page.locator("#task").fill("稍后插话");
      const steer = page.getByRole("button", { name: "插话" });
      const stop = page.getByRole("button", { name: "停止", exact: true });
      await expect(steer).toBeDisabled();
      await expect(stop).toBeDisabled();

      const duplicate = page.waitForResponse((response) =>
        response.url().endsWith("/runs:stream") && response.status() === 409);
      allowUpload();
      const response = await duplicate;
      expect(response.headers()["x-run-id"]).toBe(originalRunId);
      expect(await response.json()).toMatchObject({
        runId: originalRunId,
        error: { code: "RUN_ALREADY_ACCEPTED" },
      });
      const turn = page.getByRole("article");
      await expect(turn.locator(".agent-markdown")).toHaveText("已接回");
      await expect(steer).toBeEnabled();
      await expect(stop).toBeEnabled();
      resumeResponse();
      await expect(turn).toContainText("已完成");
      await expect(turn).toHaveCount(1);
      expect(requests).toHaveLength(2);
      expect(requests[0]).toMatchObject({ idempotencyKey: expect.any(String) });
      expect(requests[0]).not.toHaveProperty("runId");
      expect(requests[0]).not.toHaveProperty("idempotencyKey", originalRunId);
      expect(requests[1]).toEqual(requests[0]);
    } finally {
      allowUpload();
      resumeResponse();
    }
  });
}

test("restores text and image drafts after a busy conversation rejects submission", async ({ page, context, testSession }) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["正在", "完成"], pauseAfterFirst: true }],
  });
  const conversationUrl = `${url}/conversations/${conversationId}`;
  const other = await context.newPage();
  try {
    await page.goto(conversationUrl);
    const picker = page.locator("#attachment-picker");
    await expect(picker).toBeEnabled();
    await page.locator("#task").fill("保留这条草稿");
    await picker.setInputFiles(pixel);
    const draft = page.locator("form").getByRole("img", { name: pixel.name });
    await expect(draft).toBeVisible();

    await other.goto(conversationUrl);
    await other.locator("#task").fill("先开始运行");
    await other.getByRole("button", { name: "发送" }).click();
    await expect(other.getByRole("article").locator(".agent-markdown")).toHaveText("正在");

    const [rejected] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/runs:stream")),
      page.getByRole("button", { name: "发送" }).click(),
    ]);
    expect(rejected.status()).toBe(409);
    await expect(page.locator("#task")).toHaveValue("保留这条草稿");
    await expect(draft).toHaveJSProperty("naturalWidth", 1);
    await expect(page.getByText("Conversation already has an active run.")).toBeVisible();
  } finally {
    resumeResponse();
    await other.close();
  }
});

test("reuses the idempotency key when manually retrying an unchanged draft", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["已完成重试"] }],
  });
  const submittedKeys: string[] = [];
  await page.route("**/runs:stream", async (route) => {
    submittedKeys.push(route.request().postDataJSON().idempotencyKey);
    if (submittedKeys.length <= 2) await route.abort("connectionreset");
    else await route.continue();
  });

  await page.goto(`${url}/conversations/${conversationId}`);
  const picker = page.locator("#attachment-picker");
  await expect(picker).toBeEnabled();
  await page.locator("#task").fill("保留原提交 ID");
  await picker.setInputFiles(pixel);
  const draft = page.locator("form").getByRole("img", { name: pixel.name });
  await expect(draft).toBeVisible();

  const send = page.getByRole("button", { name: "发送" });
  await send.click();
  await expect(send).toBeEnabled();
  await expect(page.locator("#task")).toHaveValue("保留原提交 ID");
  await expect(draft).toHaveJSProperty("naturalWidth", 1);
  await send.click();
  const turn = page.getByRole("article");
  await expect(turn).toHaveCount(1);
  await expect(turn).toContainText("已完成重试");
  expect(submittedKeys).toHaveLength(3);
  expect(submittedKeys[0]).toMatch(/^[\da-f-]{36}$/);
  expect(new Set(submittedKeys).size).toBe(1);
});

test("reuses the service with an isolated workspace and tool response", async ({ testSession }) => {
  const { url, conversationId, workspacePath } = await testSession.prepare({
    workspace: "isolated",
    responses: [
      { type: "tool_call", name: "write", arguments: { path: "README.md", content: "# 示例\n" } },
      { type: "text", chunks: ["已创建 README.md"] },
    ],
  });
  const response = await fetch(`${url}/v1/agent/conversations/${conversationId}/runs:stream`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: "创建 README.md" }),
  });
  expect(response.ok).toBe(true);
  const events = await response.text();
  expect(events).toContain("event: run.completed");
  expect(await readFile(join(workspacePath, "README.md"), "utf8")).toBe("# 示例\n");
});

test("preserves the legacy attachment request and duplicate response without a key", async ({ testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["已读取图片"] }],
  });
  const runId = randomUUID();
  const endpoint = `${url}/v1/agent/conversations/${conversationId}/runs:stream`;
  const request = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      input: "",
      runId,
      attachments: [{ name: pixel.name, mediaType: pixel.mimeType, data: pixel.buffer.toString("base64") }],
    }),
  };
  const first = await fetch(endpoint, request);
  expect(first.status).toBe(200);
  expect(first.headers.get("x-run-id")).toBe(runId);
  expect(await first.text()).toContain("event: run.completed");

  const duplicate = await fetch(endpoint, request);
  expect(duplicate.status).toBe(409);
  expect(duplicate.headers.get("x-run-id")).toBeNull();
  const error = await duplicate.json();
  expect(error).toMatchObject({ error: { code: "RUN_ALREADY_ACCEPTED" } });
  expect(error).not.toHaveProperty("runId");
});

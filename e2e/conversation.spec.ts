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
  expect(response.headers.get("x-run-id")).toMatch(/^[\da-f-]{36}$/);
  const events = await response.text();
  expect(events).toContain("event: run.completed");
  expect(await readFile(join(workspacePath, "README.md"), "utf8")).toBe("# 示例\n");
});

test("rejects client-generated run IDs on submission", async ({ testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [],
  });
  const endpoint = `${url}/v1/agent/conversations/${conversationId}/runs:stream`;
  const attachment = { name: pixel.name, mediaType: pixel.mimeType, data: pixel.buffer.toString("base64") };
  for (const body of [
    { input: "这张图", attachments: [attachment], runId: randomUUID() },
    { input: "这张图", attachments: [attachment], runId: randomUUID(), idempotencyKey: randomUUID() },
  ]) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(422);
    expect(response.headers.get("x-run-id")).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
  }
});

test("forks a child conversation and returns its summary to the parent", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["父会话", "回答"] },
      { type: "text", chunks: ["子会话", "结论"] },
      { type: "text", chunks: ["模型整理的", "摘要"] },
    ],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  await page.locator("#task").fill("父会话的问题");
  await page.getByRole("button", { name: "发送" }).click();
  const parentTurn = page.getByRole("article");
  await expect(parentTurn).toContainText("已完成");
  await expect(parentTurn.locator(".agent-markdown")).toHaveText("父会话回答");

  // 首轮收尾后详情会刷新，顶部「分叉」按最新锚点启用；确认框展示该锚点原文。
  const forkButton = page.getByRole("button", { name: "分叉", exact: true });
  await expect(forkButton).toBeEnabled();
  await forkButton.click();
  const forkDialog = page.getByRole("dialog", { name: "分叉子会话" });
  await expect(forkDialog).toContainText("父会话回答");
  const [forked] = await Promise.all([
    page.waitForResponse((response) =>
      response.url().endsWith(":fork") && response.request().method() === "POST"
    ),
    forkDialog.getByRole("button", { name: "创建子会话" }).click(),
  ]);
  expect(forked.status()).toBe(201);
  const childId = (await forked.json() as { conversationId: string }).conversationId;
  await expect(page).toHaveURL(`${url}/conversations/${childId}`);

  // 子会话先渲染继承的历史与分叉点，再渲染本地轮次。
  await expect(page.getByText("继承的历史 · 2 条消息")).toBeVisible();
  await expect(page.getByText("分叉点", { exact: true })).toBeVisible();
  await page.locator("#task").fill("子会话的问题");
  await page.getByRole("button", { name: "发送" }).click();
  const childTurn = page.getByRole("article");
  await expect(childTurn).toContainText("已完成");
  await expect(childTurn.locator(".agent-markdown")).toHaveText("子会话结论");

  // 结束窗口预填最近一次完成的本地回答，生成摘要后覆盖草稿。
  const finishButton = page.getByRole("button", { name: "结束子会话", exact: true });
  await expect(finishButton).toBeEnabled();
  await finishButton.click();
  const finishDialog = page.getByRole("dialog", { name: "结束子会话" });
  const summary = finishDialog.locator("#fork-return-summary");
  await expect(summary).toHaveValue("子会话结论");
  await finishDialog.getByRole("button", { name: "生成摘要" }).click();
  await expect(summary).toHaveValue("模型整理的摘要");
  await finishDialog.getByRole("button", { name: "回传并结束" }).click();

  // 回到直接父会话，父侧出现回传卡片；子会话不再出现在会话树上。
  await expect(page).toHaveURL(`${url}/conversations/${conversationId}`);
  const returnCard = page.getByRole("article", { name: "子会话回传" });
  await expect(returnCard).toContainText("模型整理的摘要");
  const parent = await fetch(`${url}/v1/agent/conversations/${conversationId}`);
  expect(parent.ok).toBe(true);
  expect(await parent.json()).toMatchObject({
    chain: [{ id: conversationId }],
    returns: [{ seq: 2, summary: "模型整理的摘要" }],
  });

  // 再打开已结束的子会话：410 带上跳转目标，界面回到父会话并提示。
  const closed = await fetch(`${url}/v1/agent/conversations/${childId}`);
  expect(closed.status).toBe(410);
  expect(await closed.json()).toMatchObject({
    error: {
      code: "CONVERSATION_CLOSED",
      state: "returned",
      redirectId: conversationId,
      archived: false,
    },
  });
  await page.goto(`${url}/conversations/${childId}`);
  await expect(page).toHaveURL(`${url}/conversations/${conversationId}`);
  await expect(page.getByText("子会话已结束，已回到上级会话。")).toBeVisible();
  await expect(page.getByRole("article", { name: "子会话回传" })).toContainText("模型整理的摘要");
});

test("previews the running opening message with its image in the fork dialog", async ({ page, testSession }) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["收到图片"], pauseAfterFirst: true }],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  const picker = page.locator("#attachment-picker");
  await expect(picker).toBeEnabled();
  await picker.setInputFiles(pixel);
  // 图片读完之前「发送」保持禁用，先等草稿缩略图可用。
  await expect(
    page.locator("form").getByRole("img", { name: pixel.name }),
  ).toHaveJSProperty("naturalWidth", 1);
  await page.getByRole("button", { name: "发送" }).click();
  const turn = page.getByRole("article");
  await expect(turn).toContainText("运行中");

  // 开场消息随开轮落库：运行中顶部「分叉」已可用，确认框预览本轮开场消息与附件。
  const forkButton = page.getByRole("button", { name: "分叉", exact: true });
  await expect(forkButton).toBeEnabled();
  await forkButton.click();
  const forkDialog = page.getByRole("dialog", { name: "分叉子会话" });
  await expect(forkDialog).toContainText("本轮开场消息 · 包含本条");
  await expect(forkDialog).toContainText("（本条消息只有图片）");
  await expect(forkDialog.getByRole("img", { name: pixel.name })).toHaveJSProperty("naturalWidth", 1);

  await forkDialog.getByRole("button", { name: "取消" }).click();
  resumeResponse();
  await expect(turn).toContainText("已完成");
});

test("discards a child conversation while its summary draft is generating", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["父会话", "回答"] },
      { type: "text", chunks: ["子会话", "结论"] },
      { type: "text", chunks: ["迟到的"], pauseAfterFirst: true },
    ],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  await page.locator("#task").fill("父会话的问题");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.getByRole("article")).toContainText("已完成");

  await page.getByRole("button", { name: "分叉", exact: true }).click();
  const forkDialog = page.getByRole("dialog", { name: "分叉子会话" });
  const [forked] = await Promise.all([
    page.waitForResponse((response) =>
      response.url().endsWith(":fork") && response.request().method() === "POST"
    ),
    forkDialog.getByRole("button", { name: "创建子会话" }).click(),
  ]);
  const childId = (await forked.json() as { conversationId: string }).conversationId;
  await expect(page).toHaveURL(`${url}/conversations/${childId}`);
  await page.locator("#task").fill("子会话的问题");
  await page.getByRole("button", { name: "发送" }).click();
  const childTurn = page.getByRole("article");
  await expect(childTurn).toContainText("已完成");
  await expect(childTurn.locator(".agent-markdown")).toHaveText("子会话结论");

  // 生成摘要期间回传锁定，丢弃仍可提交；提交前中止生成请求。
  await page.getByRole("button", { name: "结束子会话", exact: true }).click();
  const finishDialog = page.getByRole("dialog", { name: "结束子会话" });
  await finishDialog.getByRole("button", { name: "生成摘要" }).click();
  await expect(finishDialog).toContainText("正在生成摘要…可直接丢弃子会话。");
  await expect(finishDialog.getByRole("button", { name: "回传并结束" })).toBeDisabled();
  await finishDialog.getByRole("button", { name: "丢弃子会话" }).click();

  // 回到直接父会话，父侧没有回传卡片；子会话旧地址 410 指向父会话。
  await expect(page).toHaveURL(`${url}/conversations/${conversationId}`);
  await expect(page.getByRole("article", { name: "子会话回传" })).toHaveCount(0);
  const parent = await fetch(`${url}/v1/agent/conversations/${conversationId}`);
  expect(await parent.json()).toMatchObject({ returns: [] });
  const closed = await fetch(`${url}/v1/agent/conversations/${childId}`);
  expect(closed.status).toBe(410);
  expect(await closed.json()).toMatchObject({
    error: { code: "CONVERSATION_CLOSED", state: "discarded", redirectId: conversationId },
  });
});

test("opens inherited images and inspects tool arguments and results", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    workspace: "isolated",
    responses: [
      { type: "tool_call", name: "write", arguments: { path: "demo.md", content: "# preview" } },
      { type: "text", chunks: ["写入完成"] },
    ],
  });
  const parentUrl = `${url}/conversations/${conversationId}`;
  await page.goto(parentUrl);
  await expect(page.locator("#attachment-picker")).toBeEnabled();
  await page.locator("#attachment-picker").setInputFiles(pixel);
  await expect(page.locator("form").getByRole("img")).toHaveJSProperty("naturalWidth", 1);
  await page.locator("#task").fill("根据图片写文件");
  await page.getByRole("button", { name: "发送" }).click();
  await page.getByRole("button", { name: "从此处分叉" }).click();
  await page.getByRole("button", { name: "创建子会话" }).click();
  const history = page.locator(".conversation-inheritance");
  await history.locator("summary").first().click();
  const image = history.getByRole("button", { name: "查看 继承图片 1" });
  await expect(image).toBeVisible();
  await image.click();
  await expect(page.getByRole("dialog").getByRole("img")).toHaveJSProperty("naturalWidth", 1);
  await page.keyboard.press("Escape");
  await history.getByText("查看工具调用").click();
  await expect(history.locator("pre")).toContainText("# preview");
  await history.getByText("查看工具结果").click();
  await expect(history.locator("pre").last()).toContainText("bytesWritten");
  await expect(history.getByRole("button", { name: "从此处分叉" })).toHaveCount(1);
  await page.getByRole("button", { name: "结束子会话", exact: true }).click();
  await page.getByRole("button", { name: "丢弃子会话" }).click();
  await expect(page).toHaveURL(parentUrl);
});

test("refreshing an active run replays an applied steering message only once", async ({ page, testSession }) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["初步", "答复"], pauseAfterFirst: true },
      { type: "text", chunks: ["最终", "结论"], pauseAfterFirst: true },
    ],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  await page.locator("#task").fill("检查代码");
  await page.getByRole("button", { name: "发送" }).click();
  const turn = page.getByRole("article");
  await expect(turn).toContainText("初步");
  await page.locator("#task").fill("先看测试");
  const accepted = page.waitForResponse((response) => response.url().endsWith(":steer"));
  await page.getByRole("button", { name: "插话" }).click();
  expect((await accepted).ok()).toBeTruthy();
  resumeResponse();
  await expect(turn).toContainText("最终");
  await page.reload();
  await expect(turn).toContainText("已在 STEP 2 生效");
  await expect(turn.getByText("先看测试", { exact: true })).toHaveCount(1);
  resumeResponse();
  await expect(turn).toContainText("已完成");
  await expect(turn.getByText("先看测试", { exact: true })).toHaveCount(1);
});

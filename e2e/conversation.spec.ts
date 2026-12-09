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

test("shows a newly sent image during streaming and after refresh", async ({ page, testSession }) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["看到了", "图片"], pauseAfterFirst: true }],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  const picker = page.locator("#attachment-picker");
  await expect(picker).toBeEnabled();
  await picker.setInputFiles(pixel);
  const [draftPreview] = await Promise.all([
    page.waitForEvent("popup"),
    page.locator("form").getByRole("link", { name: pixel.name }).click(),
  ]);
  await expect(draftPreview.locator("img").first()).toHaveJSProperty("naturalWidth", 1);
  await draftPreview.close();
  await page.getByRole("button", { name: "发送" }).click();

  const turn = page.getByRole("article");
  const image = turn.getByRole("img", { name: "pixel.png" });
  await expect(image).toHaveJSProperty("naturalWidth", 1);
  await expect(turn).toContainText("运行中");
  const link = turn.getByRole("link", { name: "pixel.png" });
  const [original] = await Promise.all([page.waitForEvent("popup"), link.click()]);
  await expect(original.locator("img").first()).toHaveJSProperty("naturalWidth", 1);
  await original.close();

  resumeResponse();
  await expect(turn).toContainText("已完成");
  await expect(image).toHaveJSProperty("naturalWidth", 1);

  await page.reload();
  await expect(image).toHaveJSProperty("naturalWidth", 1);
  await expect(link).toHaveAttribute("href", /\/attachments\/[\da-f-]+$/);
});

test("waits for image submission before enabling run controls and recovers lost headers", async ({ page, testSession }) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["已接回", "原运行"], pauseAfterFirst: true }],
  });
  let allowUpload!: () => void;
  const upload = new Promise<void>((resolve) => { allowUpload = resolve; });
  await page.route("**/runs:stream", async (route) => {
    await upload;
    const response = await fetch(route.request().url(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: route.request().postData(),
    });
    expect(response.headers.get("x-run-id")).toBeTruthy();
    await response.body?.cancel();
    await route.abort("connectionreset");
  });

  try {
    await page.goto(`${url}/conversations/${conversationId}`);
    const picker = page.locator("#attachment-picker");
    await expect(picker).toBeEnabled();
    await picker.setInputFiles(pixel);
    await page.getByRole("button", { name: "发送" }).click();
    await page.locator("#task").fill("稍后插话");
    const steer = page.getByRole("button", { name: "插话" });
    const stop = page.getByRole("button", { name: "停止", exact: true });
    await expect(steer).toBeDisabled();
    await expect(stop).toBeDisabled();

    allowUpload();
    const turn = page.getByRole("article");
    await expect(turn.locator(".agent-markdown")).toHaveText("已接回");
    await expect(steer).toBeEnabled();
    await expect(stop).toBeEnabled();
    resumeResponse();
    await expect(turn).toContainText("已完成");
    await expect(turn).toHaveCount(1);
  } finally {
    allowUpload();
    resumeResponse();
  }
});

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

test("reuses the submission ID when retrying an unchanged image draft after a disconnect", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["已完成重试"] }],
  });
  const submittedIds: string[] = [];
  await page.route("**/runs:stream", async (route) => {
    submittedIds.push(route.request().postDataJSON().runId);
    if (submittedIds.length === 1) await route.abort("connectionreset");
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
  expect(submittedIds).toHaveLength(2);
  expect(submittedIds[0]).toMatch(/^[\da-f-]{36}$/);
  expect(submittedIds[1]).toBe(submittedIds[0]);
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

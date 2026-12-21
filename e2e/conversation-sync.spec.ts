import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

const pixel = {
  name: "pixel.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC",
    "base64",
  ),
};

async function completeTurn(page: Page, text: string): Promise<void> {
  await page.locator("#task").fill(text);
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.getByRole("article").filter({ hasText: text })).toContainText("已完成");
}

async function createChild(page: Page): Promise<void> {
  await page.getByRole("button", { name: "分叉", exact: true }).click();
  await page.getByRole("dialog", { name: "分叉子会话" })
    .getByRole("button", { name: "创建子会话" }).click();
  await expect(page.getByText("分叉点", { exact: true })).toBeVisible();
}

test("keeps an unsent text and image draft when another window changes the conversation", async ({
  page,
  context,
  testSession,
}) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["父会话回答"] },
      { type: "text", chunks: ["另一窗口的回答"] },
    ],
  });
  const parentUrl = `${url}/conversations/${conversationId}`;
  await page.goto(parentUrl);
  await completeTurn(page, "父会话问题");
  const trace = page.getByRole("article").locator("details").first();
  await trace.locator("summary").click();
  await page.locator("#task").fill("尚未发送的草稿");
  await page.locator("#attachment-picker").setInputFiles(pixel);
  await expect(page.locator("form").getByRole("img", { name: pixel.name })).toBeVisible();

  const other = await context.newPage();
  await other.goto(parentUrl);
  await completeTurn(other, "另一窗口的问题");
  await createChild(other);
  await expect(page.getByRole("button", { name: "继续子会话" })).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(2);
  await expect(page.getByRole("article").last()).toContainText("另一窗口的回答");
  await expect(trace).toHaveJSProperty("open", true);
  await expect(page.locator("#task")).toHaveValue("尚未发送的草稿");
  await expect(page.locator("form").getByRole("img", { name: pixel.name })).toBeVisible();
  await other.getByRole("button", { name: "结束子会话", exact: true }).click();
  await other.getByRole("button", { name: "丢弃子会话" }).click();
  await expect(other).toHaveURL(parentUrl);
  await other.close();
});

test("keeps the newest fork point when detail responses return out of order", async ({
  page,
  testSession,
}) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["回答", "完成"], pauseAfterFirst: true }],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  await expect(page.locator("#task")).toBeEnabled();
  let releaseOld!: () => void;
  const hold = new Promise<void>((resolve) => { releaseOld = resolve; });
  let captured!: () => void;
  const ready = new Promise<void>((resolve) => { captured = resolve; });
  const endpoint = `${url}/v1/agent/conversations/${conversationId}`;
  await page.route(endpoint, async (route) => {
    const response = await route.fetch();
    expect((await response.json()).revision).toBe(1);
    captured();
    await hold;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.locator("#task").fill("问题");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.locator(".agent-markdown")).toHaveText("回答");
  await ready;
  resumeResponse();
  const history = page.getByRole("button", { name: "从此处分叉", exact: true });
  await expect(history).toBeVisible();
  const old = page.waitForResponse(endpoint);
  releaseOld();
  await (await old).finished();
  await page.getByRole("button", { name: "分叉", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("回答完成");
  await page.keyboard.press("Escape");
  await expect(history).toBeVisible();
});

test("places a return received during a parent run after that run completes", async ({
  page,
  context,
  testSession,
}) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["首轮回答"] },
      { type: "text", chunks: ["正在处理", "完成"], pauseAfterFirst: true },
    ],
  });
  const parentUrl = `${url}/conversations/${conversationId}`;
  await page.goto(parentUrl);
  await completeTurn(page, "首轮问题");
  const child = await context.newPage();
  await child.goto(parentUrl);
  await createChild(child);
  await expect(page.getByRole("button", { name: "继续子会话" })).toBeVisible();
  await page.locator("#task").fill("父会话第二轮");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.locator(".agent-markdown").last()).toHaveText("正在处理");
  await child.getByRole("button", { name: "结束子会话", exact: true }).click();
  await child.locator("#fork-return-summary").fill("运行期间回传");
  await child.getByRole("button", { name: "回传并结束" }).click();
  await expect(page.getByText("下一轮可用", { exact: true })).toBeVisible();
  resumeResponse();
  await expect(page.getByRole("article").filter({ hasText: "父会话第二轮" }))
    .toContainText("已完成");
  await expect(page.getByText("下一轮可用", { exact: true })).toHaveCount(0);
  await expect(page.locator(".conversation-thread > div")).toHaveText([
    /首轮问题/, /父会话第二轮/, /运行期间回传/,
  ]);
  await child.close();
});

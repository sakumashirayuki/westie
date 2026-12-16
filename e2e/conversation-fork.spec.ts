import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

async function sendTurn(page: Page, question: string) {
  await page.locator("#task").fill(question);
  await page.getByRole("button", { name: "发送" }).click();
  const turn = page.getByRole("article").filter({ hasText: question });
  await expect(turn).toContainText("已完成");
  await expect(turn.getByRole("button", { name: "从此处分叉" })).toBeVisible();
}

async function forkAt(page: Page, preview: string) {
  await page.getByRole("button", { name: "分叉", exact: true }).click();
  await confirmFork(page, preview);
}

async function confirmFork(page: Page, preview: string) {
  const dialog = page.getByRole("dialog", { name: "分叉子会话" });
  await expect(dialog).toContainText(preview);
  const previousUrl = page.url();
  await dialog.getByRole("button", { name: "创建子会话" }).click();
  await expect(page).not.toHaveURL(previousUrl);
  await expect(page.getByText("分叉点", { exact: true })).toBeVisible();
}

async function discardChild(page: Page, parentUrl: string) {
  await page.getByRole("button", { name: "结束子会话", exact: true }).click();
  await page.getByRole("button", { name: "丢弃子会话" }).click();
  await expect(page).toHaveURL(parentUrl);
}

test("forks from an earlier streamed answer without reloading", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["第一轮回答"] },
      { type: "text", chunks: ["第二轮回答"] },
    ],
  });
  const parentUrl = `${url}/conversations/${conversationId}`;
  await page.goto(parentUrl);
  await sendTurn(page, "第一轮问题");
  await sendTurn(page, "第二轮问题");

  const first = page.getByRole("article").filter({ hasText: "第一轮问题" });
  await first.getByRole("button", { name: "从此处分叉" }).click();
  await confirmFork(page, "第一轮回答");
  const history = page.locator(".conversation-inheritance");
  await history.locator("summary").click();
  await expect(history.locator("li")).toHaveText([/第一轮问题/, /第一轮回答/]);
  await discardChild(page, parentUrl);
});

test("closes the finish dialog when another window discards the same child", async ({ page, context, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["主会话回答"] },
      { type: "text", chunks: ["孙会话回答"] },
    ],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  await sendTurn(page, "主会话问题");
  await forkAt(page, "主会话回答");
  const parentUrl = page.url();
  await forkAt(page, "主会话回答");
  await sendTurn(page, "孙会话问题");

  const finish = { name: "结束子会话", exact: true };
  await page.getByRole("button", finish).click();
  const dialog = page.getByRole("dialog", finish);
  await expect(dialog.locator("textarea")).toHaveValue("孙会话回答");
  const other = await context.newPage();
  await other.goto(page.url());
  await discardChild(other, parentUrl);

  await expect(page).toHaveURL(parentUrl);
  await expect(page.getByText("子会话已结束，已回到上级会话。")).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await discardChild(page, `${url}/conversations/${conversationId}`);
});

test("keeps inherited return cards between the original messages before the fork divider", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["首次回答"] },
      { type: "text", chunks: ["后续回答"] },
    ],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  await sendTurn(page, "首次提问");
  await forkAt(page, "首次回答");
  await page.getByRole("button", { name: "结束子会话", exact: true }).click();
  await page.locator("#fork-return-summary").fill("子会话结论");
  await page.getByRole("button", { name: "回传并结束" }).click();
  await expect(page.getByRole("article", { name: "子会话回传" })).toContainText("子会话结论");
  await sendTurn(page, "后续提问");
  await forkAt(page, "后续回答");

  const history = page.locator(".conversation-inheritance");
  await history.locator("summary").click();
  await expect(history.locator("summary")).toHaveText("继承的历史 · 5 条消息");
  await expect(history.locator("li")).toHaveText([
    /首次提问/, /首次回答/, /子会话回传.*子会话结论/, /后续提问/, /后续回答/,
  ]);
  await expect(page.getByText("在下方输入，开始子会话。")).toBeVisible();
  await expect(page.locator("#fork-anchor-2")).toHaveCount(1);
  await expect(page.getByRole("article", { name: "子会话回传" })).toHaveCount(1);
  await discardChild(page, `${url}/conversations/${conversationId}`);
});

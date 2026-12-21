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

test("navigates the conversation tree and locates an inherited fork point", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["主会话回答"] }],
  });
  const rootUrl = `${url}/conversations/${conversationId}`;
  await page.goto(rootUrl);
  await sendTurn(page, "主会话问题");
  await forkAt(page, "主会话回答");
  const parentUrl = page.url();
  await forkAt(page, "主会话回答");
  const childUrl = page.url();

  const tree = page.getByRole("dialog", { name: "会话树" });
  await page.getByRole("button", { name: "会话树" }).click();
  const rows = tree.getByRole("navigation").getByRole("button");
  await expect(rows).toHaveCount(3);
  await expect(rows.last()).toHaveAttribute("aria-current", "page");
  await rows.first().click();
  await expect(tree).toBeHidden();
  await expect(page).toHaveURL(rootUrl);
  await page.getByRole("button", { name: "继续子会话" }).click();
  await expect(page).toHaveURL(childUrl);

  await page.getByRole("button", { name: "定位分叉点" }).click();
  await expect(page).toHaveURL(parentUrl);
  const history = page.locator(".conversation-inheritance");
  await expect(history).toHaveJSProperty("open", true);
  await expect(history.getByText("主会话回答", { exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "继续子会话" }).click();
  await discardChild(page, parentUrl);
  await discardChild(page, rootUrl);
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

test("recovers committed fork and finish operations after losing both responses", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [{ type: "text", chunks: ["父会话回答"] }],
  });
  const parentUrl = `${url}/conversations/${conversationId}`;
  await page.goto(parentUrl);
  await sendTurn(page, "父会话问题");
  for (const endpoint of [":fork", ":finishFork"]) {
    await page.route(`**/*${endpoint}`, async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      await route.abort("connectionreset");
    }, { times: 1 });
  }
  await forkAt(page, "父会话回答");
  await discardChild(page, parentUrl);
  await expect(page.getByText("子会话已丢弃，没有回传摘要。")).toBeVisible();
  await expect(page.getByRole("button", { name: "分叉", exact: true })).toBeEnabled();
});

test("forks from returns and inherited answers and summarizes only local returns", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["最早回答"] },
      { type: "text", chunks: ["后续回答"] },
      { type: "text", chunks: ["整理后的结论"] },
    ],
  });
  const parentUrl = `${url}/conversations/${conversationId}`;
  await page.goto(parentUrl);
  await sendTurn(page, "最早提问");
  await forkAt(page, "最早回答");
  const finish = page.getByRole("button", { name: "结束子会话", exact: true });
  const submit = page.getByRole("button", { name: "回传并结束" });
  const summary = page.locator("#fork-return-summary");
  const generate = page.getByRole("button", { name: "生成摘要" });
  await finish.click();
  await summary.fill("已排定的回传");
  await submit.click();
  await expect(page).toHaveURL(parentUrl);
  await sendTurn(page, "后续提问");
  const card = page.getByRole("article", { name: "子会话回传" });
  await card.getByRole("button", { name: "从此处分叉" }).click();
  await confirmFork(page, "已排定的回传");
  await finish.click();
  await expect(generate).toBeDisabled();
  await page.keyboard.press("Escape");
  const history = page.locator(".conversation-inheritance");
  await history.locator("summary").first().click();
  await expect(history.locator("li")).toHaveText([/最早提问/, /最早回答/, /已排定的回传/]);
  await expect(card.getByRole("button", { name: "从此处分叉" })).toBeVisible();
  await history.getByRole("button", { name: "从此处分叉" }).first().click();
  await confirmFork(page, "最早回答");
  await finish.click();
  await summary.fill("孙会话结论");
  await submit.click();
  await expect(card).toContainText("孙会话结论");
  await finish.click();
  await generate.click();
  await expect(summary).toHaveValue("整理后的结论");
  await submit.click();
  await expect(page).toHaveURL(parentUrl);
  await expect(card.last()).toContainText("整理后的结论");
});

test("locates the opening selected during a run even after its answer completes", async ({ page, testSession }) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["前文\n\n".repeat(60)] },
      { type: "text", chunks: ["正在写", "第二轮回答"], pauseAfterFirst: true },
    ],
  });
  const parentUrl = `${url}/conversations/${conversationId}`;
  await page.goto(parentUrl);
  await sendTurn(page, "第一轮");
  await page.locator("#task").fill("第二轮开场");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.locator(".agent-markdown").last()).toHaveText("正在写");
  await page.getByRole("button", { name: "分叉", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("第二轮开场");
  resumeResponse();
  await expect(page.locator(".conversation-thread")).toContainText("第二轮回答");
  await confirmFork(page, "第二轮开场");
  await page.getByRole("button", { name: "定位分叉点" }).click();
  await expect(page).toHaveURL(parentUrl);
  const opening = page.locator("article #fork-anchor-2");
  await expect(opening).toContainText("第二轮开场");
  await expect(opening).toBeInViewport();
  await page.getByRole("button", { name: "继续子会话" }).click();
  await discardChild(page, parentUrl);
});

test("rejects a steering message as a fork point through the HTTP API", async ({ page, testSession }) => {
  const { url, conversationId, resumeResponse } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["正在", "答复"], pauseAfterFirst: true },
      { type: "text", chunks: ["最终结论"] },
    ],
  });
  await page.goto(`${url}/conversations/${conversationId}`);
  await page.locator("#task").fill("首问");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.locator(".agent-markdown")).toHaveText("正在");
  await page.locator("#task").fill("追加要求");
  const queued = page.waitForResponse((response) => response.url().endsWith(":steer"));
  await page.getByRole("button", { name: "插话" }).click();
  expect((await queued).ok()).toBeTruthy();
  resumeResponse();
  await expect(page.getByRole("article")).toContainText("已完成");
  const endpoint = `${url}/v1/agent/conversations/${conversationId}`;
  const detail = await (await fetch(endpoint)).json();
  expect(detail.turns[0].runs[0].steeringMessages).toEqual([{ seq: 1, content: "追加要求" }]);
  const response = await page.request.post(`${endpoint}:fork`, { data: { forkSeq: 1 } });
  expect(response.status()).toBe(400);
  expect(await response.text()).toContain("FORK_ANCHOR_INVALID");
});

test("warns when only part of the local history fits and returns the edited draft", async ({ page, testSession }) => {
  const { url, conversationId } = await testSession.prepare({
    responses: [
      { type: "text", chunks: ["根会话回答"] },
      { type: "text", chunks: ["模型草稿"] },
    ],
  });
  const root = `${url}/conversations/${conversationId}`;
  await page.goto(root);
  await sendTurn(page, "核对重试");
  await forkAt(page, "根会话回答");
  const child = page.url();
  const finish = page.getByRole("button", { name: "结束子会话", exact: true });
  const summary = page.locator("#fork-return-summary");
  const submit = page.getByRole("button", { name: "回传并结束" });

  // 两条下层回传单独都小于 64 KiB，合并后超过本地模型的输入预算。
  for (const label of ["第一份", "第二份"]) {
    await page.getByRole("button", { name: "分叉", exact: true }).click();
    await page.getByRole("button", { name: "创建子会话" }).click();
    await expect(page).not.toHaveURL(child);
    await finish.click();
    await summary.fill(label + "结果".repeat(6_000));
    await submit.click();
    await expect(page).toHaveURL(child);
    await expect(page.locator(".conversation-return-card").last()).toContainText(label);
  }

  await finish.click();
  await page.getByRole("button", { name: "生成摘要" }).click();
  await expect(summary).toHaveValue("模型草稿");
  await expect(page.getByText("部分历史消息未纳入摘要，请核对后再回传。")).toBeVisible();
  await summary.fill("已核对的结论");
  await submit.click();
  await expect(page).toHaveURL(root);
  await expect(page.locator(".conversation-return-card")).toContainText("已核对的结论");
});

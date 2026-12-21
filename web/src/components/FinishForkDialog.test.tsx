import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { FinishForkDialogState } from "../hooks/useConversationFork";
import { FinishForkDialog } from "./FinishForkDialog";

function render(
  state: FinishForkDialogState | null,
  running = false,
): string {
  return renderToStaticMarkup(createElement(FinishForkDialog, {
    state,
    running,
    onCancel: vi.fn(),
    onChangeSummary: vi.fn(),
    onGenerate: vi.fn(),
    onCancelGenerate: vi.fn(),
    onSubmit: vi.fn(),
  }));
}

const base: FinishForkDialogState = {
  conversationId: "child",
  parentTitle: "排查支付失败",
  revision: 2,
  summary: "子会话结论",
  generating: false,
  partial: false,
  status: "editing",
  canGenerate: true,
};

/** 取出指定文案的按钮标签，便于逐项检查禁用状态。 */
function buttons(html: string, label: string): string[] {
  const matches = html.match(
    new RegExp(`<button[^>]*>[^<]*${label}[^<]*</button>`, "g"),
  );
  if (matches === null) throw new Error(`button ${label} not found`);
  return matches;
}

/** 只认 `disabled=""` 属性：按钮的 class 里也有 `disabled:` 前缀的工具类。 */
function isDisabled(tag: string): boolean {
  return tag.includes('disabled=""');
}

describe("FinishForkDialog", () => {
  it("allows discard but locks return and editing while generating", () => {
    const html = render({ ...base, generating: true });

    expect(buttons(html, "丢弃子会话").every((tag) => !isDisabled(tag))).toBe(true);
    expect(buttons(html, "回传并结束").every(isDisabled)).toBe(true);
    expect(html).toContain("正在生成摘要…可直接丢弃子会话。");
    expect(html).toContain("取消生成");
    expect(html).toContain('readOnly=""');
  });

  it("locks every action while submitting", () => {
    const html = render({ ...base, status: "submitting" });

    expect(buttons(html, "取消").every(isDisabled)).toBe(true);
    expect(buttons(html, "正在提交…").every(isDisabled)).toBe(true);
    expect(buttons(html, "正在提交…")).toHaveLength(2);
  });

  it("blocks finishing while the child is running", () => {
    const html = render(base, true);

    expect(buttons(html, "丢弃子会话").every(isDisabled)).toBe(true);
    expect(buttons(html, "回传并结束").every(isDisabled)).toBe(true);
    expect(html).toContain("子会话正在运行，停止或等待运行结束后再结束。");
  });

  it("disables return for an empty summary", () => {
    const html = render({ ...base, summary: "   " });

    expect(buttons(html, "丢弃子会话").every((tag) => !isDisabled(tag))).toBe(true);
    expect(buttons(html, "回传并结束").every(isDisabled)).toBe(true);
  });
});

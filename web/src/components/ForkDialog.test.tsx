import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { ForkDialogState } from "../hooks/useConversationFork";
import { ForkDialog } from "./ForkDialog";

function render(state: ForkDialogState | null): string {
  return renderToStaticMarkup(createElement(ForkDialog, {
    state,
    onCancel: vi.fn(),
    onConfirm: vi.fn(),
  }));
}

const base: ForkDialogState = {
  parentTitle: "排查支付失败",
  forkSeq: 1,
  anchorText: "父会话回答",
  source: "anchor",
  attachments: [],
  conversationId: "a",
  status: "confirming",
};

describe("ForkDialog", () => {
  it("labels a history anchor as the fork point", () => {
    const html = render(base);

    expect(html).toContain("分叉点 · 包含本条");
    expect(html).toContain("父会话回答");
    expect(html).not.toContain("本轮开场消息");
  });

  it("labels a running turn's opening message and shows its images", () => {
    const html = render({
      ...base,
      forkSeq: 0,
      anchorText: "",
      source: "opening",
      attachments: [{
        id: "att-1",
        name: "支付截图.png",
        mediaType: "image/png",
        width: 10,
        height: 10,
      }],
    });

    // 纯图开场没有原文：用占位文案说明本条只有图片，并给出附件缩略图。
    expect(html).toContain("本轮开场消息 · 包含本条");
    expect(html).toContain("（本条消息只有图片）");
    expect(html).toContain("支付截图.png");
    expect(html).toContain(
      "/v1/agent/conversations/a/attachments/att-1",
    );
  });

  it("shows the error and keeps the dialog open after a failure", () => {
    const html = render({
      ...base,
      status: "error",
      error: "当前会话已有未结束的子会话，请先结束它。",
    });

    expect(html).toContain("当前会话已有未结束的子会话，请先结束它。");
    expect(html).toContain("创建子会话");
  });
});

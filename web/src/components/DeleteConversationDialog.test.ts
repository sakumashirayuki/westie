import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { type ConversationSummary } from "../run-client";
import {
  DeleteConversationDialog,
  type DeleteConversationDialogState,
} from "./DeleteConversationDialog";

const conversation: ConversationSummary = {
  id: "conversation-id-123",
  revision: 0,
  executionMode: "workspace_sandbox",
  title: null,
  createdAt: "2026-08-11T00:00:00.000Z",
  updatedAt: "2026-08-11T00:00:00.000Z",
  project: null,
  workspace: { name: "my-project" },
  archived: false,
};

function render(state: DeleteConversationDialogState | null): string {
  return renderToStaticMarkup(createElement(DeleteConversationDialog, {
    state,
    onCancel: vi.fn(),
    onSubmit: vi.fn(),
  }));
}

describe("DeleteConversationDialog", () => {
  it("shows the project, short id, and irreversible warning", () => {
    const html = render({ conversation, status: "confirming" });

    expect(html).toContain("my-project");
    expect(html).toContain("conversa");
    expect(html).not.toContain("conversation-id-123");
    expect(html).toContain("删除后无法恢复");
    expect(html).toContain("确认删除");
  });

  it("lists the deletion scope of a root conversation", () => {
    const html = render({ conversation, status: "confirming" });

    // 删除以根会话为单位：消息、附件、回传与已结束子会话都要在确认框里出现。
    expect(html).toContain("根会话");
    expect(html).toContain("全部消息、插话与 Run 记录");
    expect(html).toContain("图片附件");
    expect(html).toContain("子会话回传摘要");
    expect(html).toContain("已结束的子会话记录");
  });

  it("locks actions while submitting and retains retryable errors", () => {
    const submitting = render({ conversation, status: "submitting" });
    expect(submitting).toContain("正在删除…");
    // 关闭 ✕、取消、确认三个按钮在提交中都禁用。
    expect(submitting.match(/disabled=""/g)).toHaveLength(3);

    const failed = render({
      conversation,
      status: "error",
      error: "会话正在运行，请等待运行结束后再删除。",
    });
    expect(failed).toContain("会话正在运行，请等待运行结束后再删除。");
    expect(failed).toContain('role="alert"');
    expect(failed).not.toContain("正在删除…");
  });

  it("renders nothing while closed", () => {
    expect(render(null)).toBe("");
  });
});

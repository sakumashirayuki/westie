// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getConversation,
  UNKNOWN_WORKSPACE_STATUS,
  type ConversationDetail,
} from "../run-client";
import { ArchivedConversationDetail } from "./ArchivedConversationDetail";

vi.mock("../run-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("../run-client")>();
  return { ...original, getConversation: vi.fn() };
});

const usage = {
  calls: 0,
  unmeasuredCalls: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};
const at = "2026-01-01T00:00:00.000Z";

/**
 * 归档详情的最小会话：两轮已完成回答（序号 0 和 2），中间一张已排定回传（序号 1），
 * 末尾一张父会话运行中保存的待定回传（序号 null）。
 */
function archivedDetail(): ConversationDetail {
  return {
    id: "root-1",
    revision: 4,
    executionMode: "workspace_sandbox",
    title: "归档的根会话",
    createdAt: at,
    updatedAt: at,
    workspace: { name: "westie", canonicalPath: "/work/westie" },
    project: { key: "git:/work/westie/.git", root: "/work/westie", name: "westie" },
    archived: true,
    workspaceStatus: UNKNOWN_WORKSPACE_STATUS,
    usage,
    fork: null,
    chain: [{ id: "root-1", title: "归档的根会话", forkSeq: null }],
    inherited: [],
    returns: [
      { seq: 1, summary: "已排定的回传摘要" },
      { seq: null, summary: "待定回传摘要" },
    ],
    anchors: [],
    defaultForkSeq: null,
    turns: [
      {
        id: "turn-1",
        userMessage: "第一个问题",
        status: "completed",
        openingSeq: 0,
        createdAt: at,
        updatedAt: at,
        runs: [{
          id: "run-1",
          attempt: 1,
          status: "completed",
          firstSeq: 0,
          createdAt: at,
          updatedAt: at,
          usage,
          steeringMessages: [],
          subAgentRuns: [],
        }],
      },
      {
        id: "turn-2",
        userMessage: "第二个问题",
        status: "completed",
        openingSeq: 2,
        createdAt: at,
        updatedAt: at,
        runs: [{
          id: "run-2",
          attempt: 1,
          status: "completed",
          firstSeq: 2,
          createdAt: at,
          updatedAt: at,
          usage,
          steeringMessages: [],
          subAgentRuns: [],
        }],
      },
    ],
  };
}

function renderArchivedDetail() {
  return render(
    <MemoryRouter initialEntries={["/archived/root-1"]}>
      <Routes>
        <Route
          path="/archived/:conversationId"
          element={<ArchivedConversationDetail />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ArchivedConversationDetail", () => {
  it("shows settled and pending returns between the archived turns", async () => {
    vi.mocked(getConversation).mockResolvedValue(archivedDetail());

    const { container } = renderArchivedDetail();
    const cards = await screen.findAllByLabelText("子会话回传");

    // 已排定回传按序号插在第二轮之前，待定回传排在最后一轮之后。
    expect(cards).toHaveLength(2);
    const text = container.textContent ?? "";
    const firstTurn = text.indexOf("TURN 1");
    const settled = text.indexOf("已排定的回传摘要");
    const secondTurn = text.indexOf("TURN 2");
    const pending = text.indexOf("待定回传摘要");
    expect(firstTurn).toBeGreaterThanOrEqual(0);
    expect(firstTurn).toBeLessThan(settled);
    expect(settled).toBeLessThan(secondTurn);
    expect(secondTurn).toBeLessThan(pending);
    // 只有未排定位置的卡片标注「下一轮可用」。
    expect(screen.getAllByText("下一轮可用")).toHaveLength(1);
  });

  it("keeps the archive read-only: no composer and no fork entry", async () => {
    vi.mocked(getConversation).mockResolvedValue(archivedDetail());

    renderArchivedDetail();
    await screen.findByText("TURN 1");

    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "分叉" })).toBeNull();
    expect(screen.queryByRole("button", { name: "结束子会话" })).toBeNull();
  });
});

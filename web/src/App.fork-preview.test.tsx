// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import {
  getConversation,
  listConversations,
  streamConversationRun,
  UNKNOWN_WORKSPACE_STATUS,
  type ConversationDetail,
  type ConversationSummary,
} from "./run-client";

vi.mock("./run-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("./run-client")>();
  return {
    ...original,
    listConversations: vi.fn(),
    getConversation: vi.fn(),
    streamConversationRun: vi.fn(),
  };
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

function summary(id: string, name: string): ConversationSummary {
  return {
    id,
    revision: 0,
    executionMode: "workspace_sandbox",
    title: null,
    createdAt: at,
    updatedAt: at,
    workspace: { name },
    project: { key: `git:/work/${name}/.git`, root: `/work/${name}`, name },
    archived: false,
  };
}

/** 空闲会话：还没有任何轮次，顶部没有可分叉的位置。 */
function idleDetail(): ConversationDetail {
  return {
    ...summary("delta", "delta"),
    workspace: { name: "delta", canonicalPath: "/work/delta" },
    workspaceStatus: UNKNOWN_WORKSPACE_STATUS,
    usage,
    fork: null,
    chain: [{ id: "delta", title: "delta", forkSeq: null }],
    inherited: [],
    returns: [],
    anchors: [],
    defaultForkSeq: null,
    turns: [],
  };
}

/** 本轮已落库开场消息（含图片附件），但还没有历史锚点。 */
function runningDetail(): ConversationDetail {
  return {
    ...idleDetail(),
    revision: 1,
    defaultForkSeq: 0,
    turns: [{
      id: "turn-delta",
      userMessage: "本轮开场消息",
      status: "running",
      openingSeq: 0,
      createdAt: at,
      updatedAt: at,
      attachments: [{
        id: "att-1",
        name: "截图.png",
        mediaType: "image/png",
        width: 10,
        height: 10,
      }],
      runs: [{
        id: "run-delta",
        attempt: 1,
        status: "running",
        firstSeq: 0,
        createdAt: at,
        updatedAt: at,
        usage,
        steeringMessages: [],
        subAgentRuns: [],
      }],
    }],
  };
}

/** runs:watch：发一条空快照后保持连接。 */
function stubRunActivity() {
  const body = `event: snapshot\ndata: ${JSON.stringify({ runs: [] })}\n\n`;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes("runs:watch")) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response("{}", { status: 404 });
  }));
}

beforeEach(() => {
  vi.mocked(listConversations).mockResolvedValue({
    items: [summary("delta", "delta")],
    nextCursor: null,
  });
  // 首次加载是空闲会话；受理后的刷新能取到本轮已落库的开场消息。
  vi.mocked(getConversation).mockResolvedValueOnce(idleDetail());
  vi.mocked(getConversation).mockResolvedValue(runningDetail());
  stubRunActivity();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("App fork preview after the opening message is persisted", () => {
  it("refreshes the detail on acceptance and previews this turn's opening message", async () => {
    let streamOptions!: Parameters<typeof streamConversationRun>[2];
    vi.mocked(streamConversationRun).mockImplementation((_id, _request, options) => {
      streamOptions = options;
      // 连接保持打开：Run 仍在跑，测试只关心受理后的详情刷新。
      return new Promise<void>(() => {});
    });

    render(
      <MemoryRouter initialEntries={["/conversations/delta"]}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => expect(getConversation).toHaveBeenCalledTimes(1));

    // 开场消息还没提交：没有可分叉的位置。
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "分叉" }).hasAttribute("disabled"),
      ).toBe(true)
    );

    fireEvent.change(screen.getByLabelText("开始对话"), {
      target: { value: "本轮开场消息" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(streamConversationRun).toHaveBeenCalled());
    // 受理前不刷新：此时服务端还没有本轮的轮次。
    expect(getConversation).toHaveBeenCalledTimes(1);

    // 响应头带 runId：开场消息已在 beginRun 事务里落库，详情随即刷新。
    await act(async () => {
      streamOptions.onRunId?.("run-delta");
    });
    await waitFor(() => expect(getConversation).toHaveBeenCalledTimes(2));

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "分叉" }).hasAttribute("disabled"),
      ).toBe(false)
    );
    fireEvent.click(screen.getByRole("button", { name: "分叉" }));

    const dialog = await screen.findByRole("dialog", { name: "分叉子会话" });
    expect(dialog.textContent).toContain("本轮开场消息 · 包含本条");
    expect(dialog.textContent).toContain("本轮开场消息");
    // 开场消息的图片附件用缩略图展示，地址指向当前会话的附件 GET。
    const thumbnail = dialog.querySelector("img");
    expect(thumbnail?.getAttribute("alt")).toBe("截图.png");
    expect(thumbnail?.getAttribute("src")).toBe(
      "/v1/agent/conversations/delta/attachments/att-1",
    );
  });
});

// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useConversationFork } from "./useConversationFork";
import {
  finishFork,
  forkConversation,
  generateForkSummary,
  getConversation,
  UNKNOWN_WORKSPACE_STATUS,
  type ConversationDetail,
} from "../run-client";

vi.mock("../run-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("../run-client")>();
  return {
    ...original,
    forkConversation: vi.fn(),
    generateForkSummary: vi.fn(),
    finishFork: vi.fn(),
    getConversation: vi.fn(),
  };
});

const forkMock = vi.mocked(forkConversation);
const generateMock = vi.mocked(generateForkSummary);
const finishMock = vi.mocked(finishFork);
const setRedirectNotice = vi.fn();

const at = "2026-01-01T00:00:00.000Z";
const usage = {
  calls: 0,
  unmeasuredCalls: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

/**
 * 运行中的父会话：本轮已落库开场消息，序号 0；历史锚点还没有这一轮，
 * `defaultForkSeq` 指向开场消息。
 */
function runningDetail(): ConversationDetail {
  return {
    id: "a",
    revision: 1,
    executionMode: "workspace_sandbox",
    title: "排查支付失败",
    createdAt: at,
    updatedAt: at,
    workspace: { name: "project", canonicalPath: "/project" },
    project: null,
    workspaceStatus: UNKNOWN_WORKSPACE_STATUS,
    archived: false,
    usage,
    fork: null,
    chain: [{ id: "a", title: "排查支付失败", forkSeq: null }],
    inherited: [],
    returns: [],
    anchors: [],
    defaultForkSeq: 0,
    turns: [{
      id: "turn-1",
      userMessage: "",
      status: "running",
      openingSeq: 0,
      createdAt: at,
      updatedAt: at,
      attachments: [{
        id: "att-1",
        name: "支付截图.png",
        mediaType: "image/png",
        width: 10,
        height: 10,
      }],
      runs: [{
        id: "run-1",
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

/** 空闲的子会话：有已完成轮次与历史锚点，没有本地消息时也能打开结束窗口。 */
function idleChildDetail(): ConversationDetail {
  return {
    ...runningDetail(),
    id: "b",
    revision: 2,
    fork: { parentId: "a", forkSeq: 1, state: "open" },
    chain: [
      { id: "a", title: "排查支付失败", forkSeq: null },
      { id: "b", title: "支付超时", forkSeq: 1 },
    ],
    anchors: [{ seq: 1, text: "父会话回答" }],
    defaultForkSeq: 1,
    turns: [{
      id: "turn-b",
      userMessage: "子任务",
      status: "completed",
      openingSeq: 2,
      createdAt: at,
      updatedAt: at,
      runs: [{
        id: "run-b",
        attempt: 1,
        status: "completed",
        firstSeq: 2,
        createdAt: at,
        updatedAt: at,
        usage,
        steeringMessages: [],
        subAgentRuns: [],
      }],
    }],
  };
}

function renderFork(detail: ConversationDetail) {
  return renderHook(
    ({ conversation }: { conversation: ConversationDetail }) =>
      useConversationFork({
        detail: conversation,
        running: conversation.turns.some((turn) => turn.status === "running"),
        navigate: vi.fn(),
        onConversationChanged: vi.fn(),
        reload: vi.fn(),
        setRedirectNotice,
      }),
    { initialProps: { conversation: detail } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("useConversationFork", () => {
  it("opens the fork dialog for a running turn's opening message", () => {
    const detail = runningDetail();
    const { result } = renderFork(detail);

    // 运行中的本轮还不是历史锚点；顶部默认位置指向它的开场消息。
    act(() => result.current.openForkDialog(detail.defaultForkSeq!));

    expect(result.current.forkDialog).toMatchObject({
      parentTitle: "排查支付失败",
      forkSeq: 0,
      anchorText: "",
      source: "opening",
      status: "confirming",
      conversationId: "a",
    });
    expect(result.current.forkDialog?.attachments.map(({ id }) => id)).toEqual(["att-1"]);
  });

  it("prefers the history anchor text for a completed turn", () => {
    const detail = idleChildDetail();
    const { result } = renderFork(detail);

    act(() => result.current.openForkDialog(1));

    expect(result.current.forkDialog).toMatchObject({
      forkSeq: 1,
      anchorText: "父会话回答",
      source: "anchor",
      attachments: [],
    });
  });

  it("ignores a seq that is neither an anchor nor an opening message", () => {
    const { result } = renderFork(runningDetail());

    act(() => result.current.openForkDialog(7));

    expect(result.current.forkDialog).toBeNull();
  });

  it("keeps the preview on refresh but rejects the old confirmation after navigation", async () => {
    const detail = runningDetail();
    const { result, rerender } = renderFork(detail);
    act(() => result.current.openForkDialog(0));
    rerender({ conversation: { ...detail, revision: 2 } });
    expect(result.current.forkDialog?.forkSeq).toBe(0);

    const confirm = result.current.confirmFork;
    rerender({ conversation: idleChildDetail() });
    expect(result.current.forkDialog).toBeNull();
    await act(confirm);
    expect(forkMock).not.toHaveBeenCalled();
  });

  it("aborts the draft and ignores old finish actions after navigation", async () => {
    const detail = idleChildDetail();
    const { result, rerender } = renderFork(detail);
    generateMock.mockImplementationOnce(() => new Promise(() => {}));
    act(() => result.current.openFinishDialog());
    const { generateSummary, submitFinish } = result.current;
    act(() => { void generateSummary(); });
    const signal = generateMock.mock.calls[0]![2]?.signal;

    rerender({ conversation: { ...detail, id: "c" } });
    expect(signal?.aborted).toBe(true);
    expect(result.current.finishDialog).toBeNull();
    await act(async () => {
      await generateSummary();
      await submitFinish("discard");
    });
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(finishMock).not.toHaveBeenCalled();
  });

  it("keeps the draft and rechecks an uncertain finish without posting twice", async () => {
    const detail = idleChildDetail();
    const { result } = renderFork(detail);
    finishMock.mockRejectedValueOnce(new TypeError("offline"));
    vi.mocked(getConversation).mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(detail);
    act(() => result.current.openFinishDialog());
    act(() => result.current.changeSummary("保留的草稿"));
    await act(() => result.current.submitFinish("return"));
    expect(result.current.finishDialog).toMatchObject({
      status: "unconfirmed", summary: "保留的草稿",
    });
    await act(() => result.current.submitFinish("discard"));
    await act(() => result.current.submitFinish("check"));
    expect(getConversation).toHaveBeenCalledTimes(2);
    expect(finishMock).toHaveBeenCalledTimes(1);
    expect(result.current.finishDialog).toMatchObject({
      status: "error", summary: "保留的草稿", error: "子会话尚未结束，可重新提交。",
    });
  });

  it("reports the actual outcome if another window already discarded the child", async () => {
    const { result } = renderFork(idleChildDetail());
    finishMock.mockResolvedValueOnce({ state: "discarded", redirectId: "a", archived: false });
    act(() => result.current.openFinishDialog());
    act(() => result.current.changeSummary("准备回传"));
    await act(() => result.current.submitFinish("return"));
    expect(setRedirectNotice).toHaveBeenCalledWith("子会话已丢弃，没有回传摘要。");
    expect(result.current.finishDialog).toBeNull();
  });

  it("keeps the new draft when a cancelled summary arrives late", async () => {
    const { result } = renderFork(idleChildDetail());
    let resolveOld!: (value: { summary: string }) => void;
    generateMock.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ summary: "新摘要" });

    act(() => result.current.openFinishDialog());
    let pending!: Promise<void>;
    act(() => { pending = result.current.generateSummary(); });
    act(() => result.current.cancelGenerateSummary());
    expect(generateMock.mock.calls[0]![2]?.signal?.aborted).toBe(true);
    await act(() => result.current.generateSummary());
    await act(async () => {
      resolveOld({ summary: "旧摘要" });
      await pending;
    });

    expect(result.current.finishDialog).toMatchObject({
      summary: "新摘要", generating: false, status: "editing",
    });
  });

  it("blocks return but allows discard while the summary is generating", async () => {
    const detail = idleChildDetail();
    const { result } = renderFork(detail);
    // 生成请求保持挂起，界面停在「正在生成摘要」。
    let aborted = false;
    generateMock.mockImplementation((_id, _revision, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      })
    );
    finishMock.mockResolvedValue({
      state: "discarded",
      redirectId: "a",
      archived: false,
    });

    act(() => result.current.openFinishDialog());
    await act(async () => {
      void result.current.generateSummary();
    });
    expect(result.current.finishDialog?.generating).toBe(true);

    // 生成中「回传并结束」保持锁定，丢弃仍然可以提交。
    await act(async () => {
      await result.current.submitFinish("return");
    });
    expect(finishMock).not.toHaveBeenCalled();
    expect(result.current.finishDialog?.generating).toBe(true);

    await act(async () => {
      await result.current.submitFinish("discard");
    });
    expect(aborted).toBe(true);
    expect(finishMock).toHaveBeenCalledWith("b", {
      revision: 2,
      action: "discard",
    });
    expect(result.current.finishDialog).toBeNull();
  });
});

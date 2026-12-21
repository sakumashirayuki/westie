import { useCallback, useEffect, useReducer, useRef, useState } from "react";

import {
  conversationReducer,
  initialConversationState,
} from "../conversation-state";
import type { AgentEvent, RunEventSource } from "../events";
import {
  selectPendingInteractions,
  type PendingInteraction,
} from "../pending-interactions";
import {
  AgentRunError,
  cancelConversationRun,
  cancelSubAgentRun,
  getConversation,
  HttpRunError,
  steerConversationRun,
  streamConversationRun,
  subscribeConversationRun,
  type ConversationDetail,
  type SubscribeRunOptions,
} from "../run-client";
import {
  sameAttachmentContent,
  toRunAttachments,
  toTurnAttachments,
  type AttachmentDraft,
} from "../attachments";

import { useConversationAttachments } from "./useConversationAttachments";
import { useRunInteractions } from "./useRunInteractions";

interface ActiveRun {
  readonly controller: AbortController;
  turnId: string;
  conversationId: string;
  runId?: string;
  accepted: boolean;
  lastSeq: number;
  terminated: boolean;
  undeliveredSteering: { seq: number; content: string }[];
  appliedSteering: Set<number>;
  submittedInput: string;
  submittedAttachments: readonly AttachmentDraft[];
}

const RECONNECT_BACKOFF_MS = [500, 1_000, 2_000, 4_000];
const MAX_RECONNECT_ATTEMPTS = 5;

/**
 * 会话运行状态机。`onRunSettled` 在 Run 收尾后触发，用于刷新详情与侧栏；
 * `onRunAccepted` 在本次 Run 第一次被服务端受理后触发一次，此时开场消息已在
 * `beginRun` 事务里落库，详情可以取到本轮的开场序号与附件。
 */
export function useConversationRun(
  onRunSettled: () => void,
  onRunAccepted?: () => void,
) {
  const [input, setInput] = useState("");
  const [state, dispatch] = useReducer(
    conversationReducer,
    initialConversationState,
  );
  const [stopping, setStopping] = useState(false);
  const [canSteer, setCanSteer] = useState(false);
  const [subAgentStopError, setSubAgentStopError] = useState<string | undefined>();
  const attachmentDrafts = useConversationAttachments();
  const retrySubmission = useRef<{
    turnId: string;
    idempotencyKey: string;
    input: string;
    attachments: readonly AttachmentDraft[];
  } | undefined>(undefined);
  const activeRef = useRef<ActiveRun | null>(null);
  const interactions = useRunInteractions(isActive);

  useEffect(() => disconnectRun, []);

  function disconnectRun(): void {
    activeRef.current?.controller.abort();
    activeRef.current = null;
  }

  const activeTurn = state.turns.find(
    (turn) => turn.id === state.activeTurnId,
  );
  const latestTurn = state.turns.at(-1);
  const status = activeTurn?.run.status ?? latestTurn?.run.status ?? "idle";
  const pendingInteractions: PendingInteraction[] =
    selectPendingInteractions(activeTurn);
  const isStopping = stopping;

  function isActive(): boolean {
    return activeRef.current !== null;
  }

  function clearActiveRun(): void {
    disconnectRun();
    setCanSteer(false);
    setStopping(false);
    interactions.reset();
  }

  function clearDraft(): void {
    setInput("");
    attachmentDrafts.reset();
  }

  function reset(): void {
    retrySubmission.current = undefined;
    clearActiveRun();
    clearDraft();
    dispatch({ type: "reset" });
  }

  function hydrate(conversation: ConversationDetail): void {
    retrySubmission.current = undefined;
    clearActiveRun();
    clearDraft();
    dispatch({ type: "hydrate", conversation });
  }

  /** 合并同一会话的服务端元数据，保留当前窗口的草稿和实时 Run。 */
  function mergeDetail(conversation: ConversationDetail): void {
    dispatch({ type: "mergeDetail", conversation });
  }

  function start(conversationId: string, blocked: boolean): void {
    if (blocked || activeRef.current !== null) return;
    const trimmed = input.trim();
    const draft = attachmentDrafts.getReadyDraft();
    if (draft === undefined || (!trimmed && draft.length === 0)) return;

    const retry = retrySubmission.current;
    const sameRetry = retry !== undefined && retry.input === trimmed &&
      sameAttachmentContent(retry.attachments, draft);
    const turnId = sameRetry ? retry.turnId : crypto.randomUUID();
    const idempotencyKey = sameRetry ? retry.idempotencyKey : crypto.randomUUID();
    retrySubmission.current = undefined;
    setStopping(false);
    const active: ActiveRun = {
      controller: new AbortController(),
      turnId,
      conversationId,
      accepted: false,
      lastSeq: 0,
      terminated: false,
      undeliveredSteering: [],
      appliedSteering: new Set(),
      submittedInput: trimmed,
      submittedAttachments: draft,
    };
    activeRef.current = active;
    dispatch({
      type: "start",
      turnId,
      conversationId,
      userMessage: trimmed,
      attachments: toTurnAttachments(draft),
    });
    setInput("");
    attachmentDrafts.submitDraft();
    void executeRun(active, idempotencyKey);
  }

  async function executeRun(
    active: ActiveRun,
    idempotencyKey: string,
    attempt = 0,
  ): Promise<void> {
    const { conversationId, turnId, submittedInput: input, submittedAttachments: draft } = active;
    try {
      await streamConversationRun(
        conversationId,
        {
          input,
          idempotencyKey,
          ...(draft.length === 0 ? {} : { attachments: toRunAttachments(draft) }),
        },
        streamOptions(active),
      );
    } catch (error) {
      if (activeRef.current !== active || error instanceof AgentRunError) return;
      const unknownSubmission = !(error instanceof HttpRunError) || error.status >= 500;
      if (error instanceof HttpRunError && error.code === "RUN_ALREADY_ACCEPTED" && error.runId !== undefined) {
        acceptRun(active, error.runId);
        if (await reconcileAcceptedRun(active, error.runId) || activeRef.current !== active) return;
      }
      if (!active.accepted && unknownSubmission && attempt === 0) {
        await executeRun(active, idempotencyKey, 1);
        return;
      }
      if (active.accepted && active.runId !== undefined) {
        await followRun(active, active.runId, "reconnect");
        return;
      }
      restoreSubmittedDraft(active, idempotencyKey);
      failTurn(turnId, error instanceof HttpRunError
        ? { kind: "http", code: error.code, message: error.message }
        : {
            kind: "transport",
            message: "提交结果未知，已保留草稿，请确认后重试。",
          });
      finishActive();
    } finally {
      if (activeRef.current === active && active.terminated) finishActive();
    }
  }

  /** 提交、回放和重连共用同一组事件回调，只处理当前 Run 的消息。 */
  function streamOptions(active: ActiveRun): SubscribeRunOptions {
    return {
      signal: active.controller.signal,
      onRunId: (runId) => {
        if (activeRef.current === active) acceptRun(active, runId);
      },
      onEvent: (event, source) => {
        if (activeRef.current === active) handleEvent(active.turnId, event, source);
      },
      onStreamSeq: (seq) => {
        if (activeRef.current === active) active.lastSeq = seq;
      },
      onSnapshot: (snapshot) => {
        if (activeRef.current !== active) return;
        active.accepted = true;
        dispatch({ type: "snapshot", turnId: active.turnId, snapshot });
        if (snapshot.terminal !== undefined) active.terminated = true;
      },
    };
  }

  function subscribeActiveRun(active: ActiveRun, runId: string, snapshot = false): Promise<void> {
    return subscribeConversationRun(active.conversationId, runId, {
      ...streamOptions(active),
      ...(snapshot ? { snapshot: true } : { after: active.lastSeq }),
    });
  }

  async function reconcileAcceptedRun(active: ActiveRun, runId: string): Promise<boolean> {
    try {
      await subscribeActiveRun(active, runId);
      if (activeRef.current !== active) return true;
      if (!active.terminated) return false;
      finishActive();
      return true;
    } catch (error) {
      if (activeRef.current !== active) return true;
      if (error instanceof HttpRunError && error.status === 410) {
        active.accepted = true;
        if (error.code === "RUN_STREAM_ENDED") return restorePersistedTurn(active, runId);
      }
      if (error instanceof AgentRunError) {
        finishActive();
        return true;
      }
      return false;
    }
  }

  async function restorePersistedTurn(active: ActiveRun, runId: string): Promise<boolean> {
    try {
      const conversation = await getConversation(active.conversationId, { signal: active.controller.signal });
      if (activeRef.current !== active) return true;
      const turn = conversation.turns.find((item) => item.runs.at(-1)?.id === runId);
      if (turn === undefined || turn.runs.at(-1)?.status === "running") return false;
      dispatch({
        type: "restoreTurn",
        turnId: active.turnId,
        turn,
        conversationId: conversation.id,
        usage: conversation.usage,
      });
      finishActive();
      return true;
    } catch {
      return activeRef.current !== active;
    }
  }

  /** 增量事件无法回放时，从快照接回同一个 Run。 */
  async function subscribeWithFallback(active: ActiveRun, runId: string): Promise<void> {
    try {
      await subscribeActiveRun(active, runId);
    } catch (error) {
      if (activeRef.current !== active) return;
      if (
        error instanceof HttpRunError &&
        error.status === 410 &&
        error.code === "RUN_STREAM_NOT_REPLAYABLE"
      ) {
        return subscribeActiveRun(active, runId, true);
      }
      throw error;
    }
  }

  async function followRun(
    active: ActiveRun,
    runId: string,
    mode: "resume" | "reconnect",
  ): Promise<void> {
    let retries = 0;
    while (activeRef.current === active) {
      try {
        await subscribeWithFallback(active, runId);
        if (activeRef.current === active) finishActive();
        return;
      } catch (error) {
        if (activeRef.current !== active) return;
        if (error instanceof AgentRunError) {
          finishActive();
          return;
        }
        if (error instanceof HttpRunError && error.status === 410) {
          if (
            active.submittedAttachments.length > 0 &&
            await restorePersistedTurn(active, runId)
          ) return;
          dispatch({
            type: "fail",
            turnId: active.turnId,
            error: {
              kind: "run",
              code: error.code ?? "RUN_STREAM_ENDED",
              message: error.message,
            },
          });
          finishActive();
          return;
        }
      }
      // 首次回放失败立即重连，重连失败后再按退避时间重试。
      if (mode === "resume") {
        mode = "reconnect";
        continue;
      }
      if (retries >= MAX_RECONNECT_ATTEMPTS) break;
      await new Promise<void>((resolve) => setTimeout(resolve, RECONNECT_BACKOFF_MS[retries]));
      retries += 1;
    }
    if (activeRef.current !== active) return;
    // 重试用尽：重新渲染为失败状态。
    dispatch({
      type: "fail",
      turnId: active.turnId,
      error: {
        kind: "transport",
        message: "运行连接多次断开，无法恢复。",
      },
    });
    finishActive();
  }

  function failTurn(
    turnId: string,
    error: { kind: "http" | "transport"; code?: string; message: string },
  ): void {
    dispatch({ type: "fail", turnId, error });
  }

  function finishActive(): void {
    const active = activeRef.current;
    if (active === null) return;
    for (const message of active.undeliveredSteering) {
      restoreInput(message.content);
    }
    active.undeliveredSteering = [];
    activeRef.current = null;
    setCanSteer(false);
    setStopping(false);
    onRunSettled();
  }

  function restoreSubmittedDraft(active: ActiveRun, idempotencyKey: string): void {
    if (active.submittedInput !== "") restoreInput(active.submittedInput);
    attachmentDrafts.restoreDraft(active.submittedAttachments);
    retrySubmission.current = {
      turnId: active.turnId,
      idempotencyKey,
      input: active.submittedInput,
      attachments: active.submittedAttachments,
    };
  }

  function acceptRun(active: ActiveRun, runId: string): void {
    const firstAccept = !active.accepted;
    active.runId = runId;
    active.accepted = true;
    setCanSteer(true);
    // 开场消息在服务端受理时随 beginRun 事务落库；这里只通知一次，让详情取到
    // 本轮的 openingSeq 与附件，顶部「分叉」才能预览本轮开场而不是上一个锚点。
    if (firstAccept) onRunAccepted?.();
  }

  function handleEvent(turnId: string, event: AgentEvent, source?: RunEventSource["subAgent"]): void {
    dispatch({ type: "event", turnId, event, source });
    const active = activeRef.current;
    if (active !== null && source === undefined && event.type === "run.started") {
      acceptRun(active, event.runId);
    }
    // lastSeq is the transport stream cursor, advanced by the stream parser.
    if (
      active !== null &&
      source === undefined &&
      (event.type === "run.completed" ||
        event.type === "run.cancelled" ||
        event.type === "run.error")
    ) {
      active.terminated = true;
      // 收到终态后清除「正在停止」，回到可发送状态。
      setStopping(false);
    }
    if (active !== null && event.type === "steering.applied") {
      active.appliedSteering.add(event.data.messageSeq);
      active.undeliveredSteering = active.undeliveredSteering.filter(
        (message) => message.seq !== event.data.messageSeq,
      );
    }
    interactions.handleEvent(event);
  }

  async function steer(): Promise<void> {
    const active = activeRef.current;
    const trimmed = input.trim();
    if (active === null || !active.accepted || active.runId === undefined || trimmed === "") return;
    setInput("");
    try {
      const { seq } = await steerConversationRun(
        active.conversationId,
        { runId: active.runId, input: trimmed },
      );
      if (active.appliedSteering.has(seq)) return;
      active.undeliveredSteering.push({ seq, content: trimmed });
      dispatch({ type: "steer", turnId: active.turnId, seq, content: trimmed });
    } catch (error) {
      restoreInput(trimmed);
      dispatch({
        type: "fail",
        turnId: active.turnId,
        error: {
          kind: error instanceof HttpRunError ? "http" : "transport",
          ...(error instanceof HttpRunError && error.code !== undefined
            ? { code: error.code }
            : {}),
          message: error instanceof HttpRunError
            ? error.message
            : "插话没有送达，请重试。",
        },
      });
    }
  }

  function restoreInput(content: string): void {
    setInput((current) =>
      current.trim() === "" ? content : `${content}\n\n${current}`
    );
  }

  /** 通过 cancel 接口停止 Run。 */
  function stop(): void {
    const active = activeRef.current;
    if (active === null || !active.accepted || active.runId === undefined) return;
    setStopping(true);
    void cancelConversationRun(active.conversationId, active.runId).catch(() => {
      if (activeRef.current === active) {
        setStopping(false);
        dispatch({
          type: "fail",
          turnId: active.turnId,
          error: { kind: "transport", message: "停止请求失败，请重试。" },
        });
      }
    });
  }

  function stopSubAgent(toolCallId: string): void {
    const active = activeRef.current;
    const turn = state.turns.find((item) => item.id === active?.turnId);
    const child = turn?.subAgentRuns[toolCallId];
    if (active === null || active.runId === undefined || child?.runId === undefined) return;
    setSubAgentStopError(undefined);
    void cancelSubAgentRun(active.conversationId, active.runId, child.runId).catch(() => {
      setSubAgentStopError("停止子任务失败，请重试。");
    });
  }

  /** 接回运行中的 Run：从 0 回放，衔接实时。 */
  const resume = useCallback(
    (
      conversationId: string,
      turnId: string,
      runId: string,
    ): void => {
      if (activeRef.current !== null) return;
      const active: ActiveRun = {
        controller: new AbortController(),
        turnId,
        conversationId,
        runId,
        accepted: true,
        lastSeq: 0,
        terminated: false,
        undeliveredSteering: [],
        appliedSteering: new Set(),
        submittedInput: "",
        submittedAttachments: [],
      };
      activeRef.current = active;
      setCanSteer(true);
      void followRun(active, runId, "resume");
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  return {
    input,
    setInput,
    state,
    status,
    interactionRequests: interactions.interactionRequests,
    pendingInteractions,
    canSteer,
    isActive,
    isStopping,
    attachments: attachmentDrafts.attachments,
    attachmentFailures: attachmentDrafts.attachmentFailures,
    readingAttachments: attachmentDrafts.readingAttachments,
    selectImages: attachmentDrafts.selectImages,
    removeAttachment: attachmentDrafts.removeAttachment,
    reset,
    hydrate,
    mergeDetail,
    start,
    steer,
    stop,
    stopSubAgent,
    subAgentStopError,
    respond: interactions.respond,
    selectFile: interactions.selectFile,
    resume,
  };
}

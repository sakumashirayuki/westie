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
  type ConversationAttachment,
  type ConversationDetail,
} from "../run-client";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  releaseAttachmentDraft,
  readAttachments,
  toTurnAttachments,
  type AttachmentDraft,
} from "../attachments";

import { useRunInteractions } from "./useRunInteractions";

interface ActiveRun {
  controller: AbortController;
  turnId: string;
  conversationId: string;
  runId?: string;
  accepted: boolean;
  lastSeq: number;
  terminated: boolean;
  undeliveredSteering: { seq: number; content: string }[];
  appliedSteering: Set<number>;
  submittedInput: string;
  submittedAttachments: AttachmentDraft[];
}

const RECONNECT_BACKOFF_MS = [500, 1_000, 2_000, 4_000];
const MAX_RECONNECT_ATTEMPTS = 5;

export function useConversationRun(onRunSettled: () => void) {
  const [input, setInput] = useState("");
  const [state, dispatch] = useReducer(
    conversationReducer,
    initialConversationState,
  );
  const [stopping, setStopping] = useState(false);
  const [canSteer, setCanSteer] = useState(false);
  const [subAgentStopError, setSubAgentStopError] = useState<string | undefined>();
  const [attachments, setAttachments] = useState<AttachmentDraft[]>([]);
  const attachmentsRef = useRef<AttachmentDraft[]>([]);
  const [attachmentFailures, setAttachmentFailures] = useState<string[]>([]);
  const [readingAttachments, setReadingAttachments] = useState(false);
  const pendingAttachmentReads = useRef(0);
  // 已发送的消息在会话状态重置前继续使用这些预览地址。
  const submittedAttachmentPreviews = useRef(new Set<string>());
  const attachmentReadEpoch = useRef(0);
  const retrySubmission = useRef<{
    turnId: string;
    idempotencyKey: string;
    input: string;
    attachments: AttachmentDraft[];
  } | undefined>(undefined);
  const activeRef = useRef<ActiveRun | null>(null);
  const interactions = useRunInteractions(isActive);

  const releaseSubmittedAttachmentPreviews = useCallback(() => {
    submittedAttachmentPreviews.current.forEach((url) => URL.revokeObjectURL(url));
    submittedAttachmentPreviews.current.clear();
  }, []);
  const releaseDraftAttachmentPreviews = useCallback(() => {
    for (const attachment of attachmentsRef.current) {
      if (!submittedAttachmentPreviews.current.has(attachment.previewUrl)) {
        releaseAttachmentDraft(attachment);
      }
    }
  }, []);
  useEffect(() => () => {
    attachmentReadEpoch.current += 1;
    activeRef.current?.controller.abort();
    activeRef.current = null;
    releaseDraftAttachmentPreviews();
    releaseSubmittedAttachmentPreviews();
  }, [releaseDraftAttachmentPreviews, releaseSubmittedAttachmentPreviews]);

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
    activeRef.current?.controller.abort();
    activeRef.current = null;
    setCanSteer(false);
    setStopping(false);
    interactions.reset();
  }

  function replaceAttachments(next: AttachmentDraft[]): void {
    attachmentsRef.current = next;
    setAttachments(next);
  }

  function clearDraft(): void {
    attachmentReadEpoch.current += 1;
    pendingAttachmentReads.current = 0;
    setReadingAttachments(false);
    releaseDraftAttachmentPreviews();
    replaceAttachments([]);
    setInput("");
    setAttachmentFailures([]);
  }

  /** 从文件选择器读取并预览图片；仅预览校验，服务端仍会做最终校验。 */
  function selectImages(files: readonly File[]): void {
    const epoch = attachmentReadEpoch.current;
    pendingAttachmentReads.current += 1;
    setReadingAttachments(true);
    void readAttachments(files).then(({ attachments: added, failures }) => {
      if (epoch !== attachmentReadEpoch.current) {
        for (const item of added) releaseAttachmentDraft(item);
        return;
      }
      const current = attachmentsRef.current;
      const available = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - current.length);
      for (const item of added.slice(available)) {
        releaseAttachmentDraft(item);
        failures.push({
          name: item.name,
          reason: `每条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 张图片。`,
        });
      }
      replaceAttachments([...current, ...added.slice(0, available)]);
      setAttachmentFailures(failures.map((failure) => `${failure.name}：${failure.reason}`));
    }).finally(() => {
      if (epoch !== attachmentReadEpoch.current) return;
      pendingAttachmentReads.current -= 1;
      setReadingAttachments(pendingAttachmentReads.current > 0);
    });
  }

  function removeAttachment(index: number): void {
    const current = attachmentsRef.current;
    const target = current[index];
    if (target !== undefined && !submittedAttachmentPreviews.current.has(target.previewUrl)) {
      releaseAttachmentDraft(target);
    }
    replaceAttachments(current.filter((_, currentIndex) => currentIndex !== index));
  }

  function reset(): void {
    retrySubmission.current = undefined;
    clearActiveRun();
    clearDraft();
    releaseSubmittedAttachmentPreviews();
    dispatch({ type: "reset" });
  }

  function hydrate(conversation: ConversationDetail): void {
    retrySubmission.current = undefined;
    clearActiveRun();
    clearDraft();
    releaseSubmittedAttachmentPreviews();
    dispatch({ type: "hydrate", conversation });
  }

  function start(conversationId: string, blocked: boolean): void {
    if (blocked || activeRef.current !== null || pendingAttachmentReads.current > 0) return;
    const trimmed = input.trim();
    const draft = attachmentsRef.current;
    if (!trimmed && draft.length === 0) return;

    const retry = retrySubmission.current;
    const sameRetry = retry !== undefined && retry.input === trimmed &&
      retry.attachments.length === draft.length &&
      retry.attachments.every(({ name, mediaType, data }, index) => {
        const attachment = draft[index];
        return name === attachment?.name && mediaType === attachment.mediaType && data === attachment.data;
      });
    const turnId = sameRetry ? retry.turnId : crypto.randomUUID();
    const idempotencyKey = sameRetry ? retry.idempotencyKey : crypto.randomUUID();
    retrySubmission.current = undefined;
    const controller = new AbortController();
    setStopping(false);
    activeRef.current = {
      controller,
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
    dispatch({
      type: "start",
      turnId,
      conversationId,
      userMessage: trimmed,
      attachments: toTurnAttachments(draft),
    });
    setInput("");
    for (const attachment of draft) {
      submittedAttachmentPreviews.current.add(attachment.previewUrl);
    }
    replaceAttachments([]);
    void executeRun(
      conversationId,
      trimmed,
      idempotencyKey,
      draft,
      turnId,
      controller,
    );
  }

  async function executeRun(
    conversationId: string,
    input: string,
    idempotencyKey: string,
    draft: readonly AttachmentDraft[],
    turnId: string,
    controller: AbortController,
    attempt = 0,
  ): Promise<void> {
    try {
      await streamConversationRun(
        conversationId,
        {
          input,
          idempotencyKey,
          ...(draft.length === 0
            ? {}
            : {
                attachments: draft.map(({ data, mediaType, name }) => ({
                  data,
                  mediaType,
                  name,
                })),
              }),
        },
        {
          signal: controller.signal,
          onEvent: (event, source) => {
            if (activeRef.current?.controller === controller) {
              handleEvent(turnId, event, source);
            }
          },
          onRunId: (receivedRunId) => {
            const active = activeRef.current;
            if (active !== null && active.controller === controller) {
              acceptRun(active, receivedRunId);
            }
          },
          onStreamSeq: (seq) => {
            if (activeRef.current?.controller === controller) activeRef.current.lastSeq = seq;
          },
          onSnapshot: (snapshot) => {
            const active = activeRef.current;
            if (active?.controller === controller) {
              active.accepted = true;
              dispatch({ type: "snapshot", turnId, snapshot });
            }
          },
        },
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof AgentRunError) return;
      const active = activeRef.current;
      if (active === null || active.controller !== controller) return;
      const unknownSubmission = !(error instanceof HttpRunError) || error.status >= 500;
      if (error instanceof HttpRunError && error.code === "RUN_ALREADY_ACCEPTED" && error.runId !== undefined) {
        acceptRun(active, error.runId);
        if (await reconcileAcceptedRun(active, error.runId) || activeRef.current !== active) return;
      }
      if (!active.accepted && unknownSubmission && attempt === 0) {
        await executeRun(conversationId, input, idempotencyKey, draft, turnId, controller, 1);
        return;
      }
      if (active.accepted && active.runId !== undefined) {
        const acceptedRunId = active.runId;
        await resumeWithReconnect(active, (snapshot) =>
          subscribeActiveRun(active, acceptedRunId, snapshot));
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
      const active = activeRef.current;
      // 连接正常结束（读到终态）时清理 activeRef。
      if (
        active !== null &&
        active.controller === controller &&
        active.terminated
      ) {
        finishActive();
      }
    }
  }

  function subscribeActiveRun(active: ActiveRun, runId: string, snapshot = false): Promise<void> {
    return subscribeConversationRun(active.conversationId, runId, {
      signal: active.controller.signal,
      ...(snapshot ? { snapshot: true } : { after: active.lastSeq }),
      onRunId: () => {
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

  /**
   * 用给定的事件订阅源接续一个 active Run：退避重连，最多 5 次；收到 410 或
   * 重试用尽则按数据库状态渲染（通过 fail 或完成）。返回后 activeRef 已清理。
   */
  async function resumeWithReconnect(
    active: ActiveRun,
    subscribe: (snapshot?: boolean) => Promise<void>,
  ): Promise<void> {
    for (
      let attempt = 0;
      attempt <= MAX_RECONNECT_ATTEMPTS;
      attempt += 1
    ) {
      if (attempt > 0) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, RECONNECT_BACKOFF_MS[attempt - 1])
        );
      }
      if (activeRef.current !== active) return;
      const controller = new AbortController();
      active.controller = controller;
      try {
        await subscribe();
        if (activeRef.current !== active) return;
        // 读到终态才到这里。
        active.terminated = true;
        finishActive();
        return;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof HttpRunError && error.status === 410 && error.code === "RUN_STREAM_NOT_REPLAYABLE") {
          try {
            await subscribe(true);
            if (activeRef.current !== active) return;
            active.terminated = true;
            finishActive();
            return;
          } catch (snapshotError) {
            // 使用快照订阅的错误决定重试或结束。
            error = snapshotError;
          }
        }
        if (controller.signal.aborted || activeRef.current !== active) return;
        if (error instanceof AgentRunError) {
          finishActive();
          return;
        }
        if (error instanceof HttpRunError && error.status === 410) {
          if (
            active.submittedAttachments.length > 0 &&
            active.runId !== undefined &&
            await restorePersistedTurn(active, active.runId)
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
        // 其他错误退避重试（lastSeq 已由 handleEvent 推进）。
      }
    }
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
    replaceAttachments([...active.submittedAttachments, ...attachmentsRef.current]);
    retrySubmission.current = {
      turnId: active.turnId,
      idempotencyKey,
      input: active.submittedInput,
      attachments: active.submittedAttachments,
    };
  }

  function acceptRun(active: ActiveRun, runId: string): void {
    active.runId = runId;
    active.accepted = true;
    setCanSteer(true);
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
      const controller = new AbortController();
      const active: ActiveRun = {
        controller,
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
      void (async () => {
        try {
          await subscribeConversationRun(conversationId, runId, {
            signal: controller.signal,
            after: 0,
            onEvent: (event, source) => {
              if (activeRef.current === active) {
                handleEvent(turnId, event, source);
              }
            },
            onStreamSeq: (seq) => { if (activeRef.current === active) active.lastSeq = seq; },
            onSnapshot: (snapshot) => dispatch({ type: "snapshot", turnId, snapshot }),
          });
          active.terminated = true;
          finishActive();
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof HttpRunError && error.status === 410 && error.code === "RUN_STREAM_NOT_REPLAYABLE") {
            try {
              await subscribeConversationRun(active.conversationId, active.runId!, {
                signal: active.controller.signal,
                snapshot: true,
            onEvent: (event, source) => handleEvent(turnId, event, source),
            onStreamSeq: (seq) => { if (activeRef.current === active) active.lastSeq = seq; },
            onSnapshot: (snapshot) => dispatch({ type: "snapshot", turnId, snapshot }),
              });
              active.terminated = true;
              finishActive();
              return;
            } catch (snapshotError) {
              error = snapshotError;
            }
          }
          if (controller.signal.aborted) return;
          if (error instanceof AgentRunError) {
            finishActive();
            return;
          }
          if (error instanceof HttpRunError && error.status === 410) {
            dispatch({
              type: "fail",
              turnId,
              error: {
                kind: "run",
                code: error.code ?? "RUN_STREAM_ENDED",
                message: error.message,
              },
            });
            finishActive();
            return;
          }
          // 其他错误走重连。
          await resumeWithReconnect(active, (snapshot) =>
            subscribeConversationRun(active.conversationId, active.runId!, {
              signal: active.controller.signal,
              ...(snapshot === true ? { snapshot: true } : { after: active.lastSeq }),
              onEvent: (event, source) => {
                if (activeRef.current === active) {
                  handleEvent(active.turnId, event, source);
                }
              },
              onStreamSeq: (seq) => { if (activeRef.current === active) active.lastSeq = seq; },
              onSnapshot: (snapshot) => dispatch({ type: "snapshot", turnId: active.turnId, snapshot }),
            })
          );
        }
      })();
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
    attachments,
    attachmentFailures,
    readingAttachments,
    selectImages,
    removeAttachment,
    reset,
    hydrate,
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

import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { isRootConversation } from "../conversation-tree";
import {
  getConversation,
  HttpRunError,
  type ConversationDetail,
} from "../run-client";
import type { useConversationList } from "./useConversationList";
import type { useConversationRun } from "./useConversationRun";

export interface ConversationLoaderOptions {
  /** 路由里的会话 id；undefined 表示首页，没有当前会话。 */
  readonly conversationId: string | undefined;
  readonly run: ReturnType<typeof useConversationRun>;
  readonly catalog: ReturnType<typeof useConversationList>;
}

/** 已结束子会话跳转后给用户的提示。 */
export const CLOSED_CHILD_NOTICE = "子会话已结束，已回到上级会话。";

/**
 * 当前会话跟着路由走：id 变了就加载并灌进运行状态。打开已结束的子会话时按
 * 410 响应里的 redirectId 跳转，并提示已回到上级会话。404 回首页。
 *
 * 只有根详情写入侧栏：子会话不是侧栏条目，选中子会话时由调用方高亮其根。
 */
export function useConversationLoader({
  conversationId,
  run,
  catalog,
}: ConversationLoaderOptions) {
  const navigate = useNavigate();
  const [conversation, setConversation] =
    useState<ConversationDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const runRef = useRef(run);
  runRef.current = run;
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  /** 当前路由的会话 ID；reload 的响应回来时据此丢弃已切走的旧结果。 */
  const currentIdRef = useRef(conversationId);
  currentIdRef.current = conversationId;
  /** 跳转后保留到目标会话加载完成的提示。 */
  const pendingNoticeRef = useRef<string | undefined>(undefined);
  const revisionRef = useRef<number | undefined>(undefined);

  /**
   * 打开已结束子会话时按 410 响应跳转到最近可访问上级；是这类错误返回 true。
   * 提示要跨过这次跳转：目标会话的加载 effect 会先清空旧提示，这里先存起来。
   */
  function redirectClosedConversation(error: unknown): boolean {
    if (!(error instanceof HttpRunError) || error.closed === undefined) {
      return false;
    }
    const closed = error.closed;
    setRedirectNotice(CLOSED_CHILD_NOTICE);
    navigate(
      closed.archived
        ? `/archived/${encodeURIComponent(closed.redirectId)}`
        : `/conversations/${encodeURIComponent(closed.redirectId)}`,
      { replace: true },
    );
    return true;
  }

  // 初次加载、跨窗口刷新和 Run 收尾请求可能乱序返回。
  const applyDetail = useCallback((detail: ConversationDetail, resume: boolean) => {
    if (detail.id !== currentIdRef.current) return false;
    if (revisionRef.current !== undefined && detail.revision < revisionRef.current) {
      return false;
    }
    const initial = revisionRef.current === undefined;
    revisionRef.current = detail.revision;
    setConversation(detail);
    if (isRootConversation(detail)) catalogRef.current.upsert(detail);
    const currentRun = runRef.current;
    const lastTurn = detail.turns.at(-1);
    const lastRun = lastTurn?.runs.at(-1);
    if (initial) {
      currentRun.hydrate(detail);
    } else if (!currentRun.isActive() && (resume || lastRun?.status !== "running")) {
      currentRun.mergeDetail(detail);
    }
    if (resume && lastTurn !== undefined && lastRun?.status === "running") {
      currentRun.resume(detail.id, lastTurn.id, lastRun.id);
    }
    return true;
  }, []);

  useEffect(() => {
    if (conversationId === undefined) {
      setConversation(null);
      setNotice(undefined);
      run.setInput("");
      run.reset();
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setError(undefined);
    // 已结束子会话的跳转提示要跟着跳到目标会话继续显示，普通切换则清空旧提示。
    setNotice(pendingNoticeRef.current);
    pendingNoticeRef.current = undefined;
    setLoading(true);
    setConversation(null);
    revisionRef.current = undefined;
    run.reset();
    void getConversation(conversationId, { signal: controller.signal })
      .then((detail) => {
        if (!controller.signal.aborted) applyDetail(detail, true);
      })
      .catch((loadError: unknown) => {
        if (controller.signal.aborted) return;
        if (redirectClosedConversation(loadError)) return;
        const notFound = loadError instanceof HttpRunError &&
          loadError.status === 404;
        setError(notFound ? "会话不存在或已被删除。" : "加载会话失败，请重试。");
        if (notFound) navigate("/", { replace: true });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
    // 只跟路由 id 走；run、catalog、conversation 都是读当下的值，不应触发重载。
  }, [conversationId]);

  /** 同会话只合并已保存的轮次。聚焦或跨窗口同步时也接回其他窗口发起的 Run。 */
  const fetchDetail = useCallback(async (
    resume: boolean,
  ): Promise<ConversationDetail | undefined> => {
    if (conversationId === undefined) return undefined;
    try {
      const detail = await getConversation(conversationId);
      return applyDetail(detail, resume) ? detail : undefined;
    } catch (reloadError: unknown) {
      if (currentIdRef.current !== conversationId) return undefined;
      if (redirectClosedConversation(reloadError)) return undefined;
      if (reloadError instanceof HttpRunError && reloadError.status === 404) {
        setError("会话不存在或已被删除。");
        navigate("/", { replace: true });
      }
      return undefined;
    }
  }, [conversationId, navigate, applyDetail]);

  /** 同步类刷新：同时按最新详情恢复运行状态。 */
  const reload = useCallback(() => fetchDetail(true), [fetchDetail]);

  /** Run 收尾后的刷新：只更新详情里的锚点、回传与版本，保留本轮已渲染的内容。 */
  const refreshDetail = useCallback(() => fetchDetail(false), [fetchDetail]);

  function setRedirectNotice(text: string): void {
    pendingNoticeRef.current = text;
    setNotice(text);
  }

  /** 外部动作（打开新项目、删除当前会话）直接指定当前会话，不经过加载。 */
  function show(detail: ConversationDetail | null): void {
    setConversation(detail);
    setError(undefined);
    setNotice(undefined);
    setLoading(false);
  }

  return {
    conversation,
    loading,
    error,
    notice,
    show,
    reload,
    refreshDetail,
    setRedirectNotice,
  };
}

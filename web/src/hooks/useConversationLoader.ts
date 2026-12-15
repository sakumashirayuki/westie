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
  /** 410 跳转后要保留到目标会话加载完成的提示。 */
  const pendingNoticeRef = useRef<string | undefined>(undefined);

  /**
   * 打开已结束子会话时按 410 响应跳转到最近可访问上级；是这类错误返回 true。
   * 提示要跨过这次跳转：目标会话的加载 effect 会先清空旧提示，这里先存起来。
   */
  function redirectClosedConversation(error: unknown): boolean {
    if (!(error instanceof HttpRunError) || error.closed === undefined) {
      return false;
    }
    const closed = error.closed;
    pendingNoticeRef.current = CLOSED_CHILD_NOTICE;
    setNotice(CLOSED_CHILD_NOTICE);
    navigate(
      closed.archived
        ? `/archived/${encodeURIComponent(closed.redirectId)}`
        : `/conversations/${encodeURIComponent(closed.redirectId)}`,
      { replace: true },
    );
    return true;
  }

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
    run.reset();
    void getConversation(conversationId, { signal: controller.signal })
      .then((detail) => {
        setConversation(detail);
        run.hydrate(detail);
        // 只有根会话属于侧栏；子会话不新增条目，也不改动列表顺序。
        if (isRootConversation(detail)) catalog.upsert(detail);
        // 打开运行中的会话：最后一个 turn 的 Run 是 running 时，接回事件流。
        const lastTurn = detail.turns.at(-1);
        const lastRun = lastTurn?.runs.at(-1);
        if (lastTurn !== undefined && lastRun?.status === "running") {
          run.resume(detail.id, lastTurn.id, lastRun.id);
        }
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

  /**
   * 重新拉取当前详情。`hydrateRun` 为 true 时同时按最新详情恢复运行状态（同源窗口
   * 广播、窗口聚焦、分叉或结束成功后使用）；为 false 时只替换详情，保留本轮的
   * 流式内容与草稿（Run 刚收尾时使用）。
   */
  const fetchDetail = useCallback((hydrateRun: boolean) => {
    if (conversationId === undefined) return;
    void getConversation(conversationId)
      .then((detail) => {
        // 请求期间切走了会话：旧详情不能覆盖新会话。
        if (currentIdRef.current !== conversationId) return;
        setConversation(detail);
        if (isRootConversation(detail)) catalogRef.current.upsert(detail);
        if (!hydrateRun) return;
        const active = runRef.current.isActive();
        if (!active) {
          runRef.current.hydrate(detail);
          const lastTurn = detail.turns.at(-1);
          const lastRun = lastTurn?.runs.at(-1);
          if (lastTurn !== undefined && lastRun?.status === "running") {
            runRef.current.resume(detail.id, lastTurn.id, lastRun.id);
          }
        }
      })
      .catch((reloadError: unknown) => {
        if (currentIdRef.current !== conversationId) return;
        if (redirectClosedConversation(reloadError)) return;
        if (reloadError instanceof HttpRunError && reloadError.status === 404) {
          setError("会话不存在或已被删除。");
          navigate("/", { replace: true });
        }
      });
  }, [conversationId, navigate]);

  /** 同步类刷新：同时按最新详情恢复运行状态。 */
  const reload = useCallback(() => fetchDetail(true), [fetchDetail]);

  /** Run 收尾后的刷新：只更新详情里的锚点、回传与版本，保留本轮已渲染的内容。 */
  const refreshDetail = useCallback(() => fetchDetail(false), [fetchDetail]);

  /** 外部动作（打开新项目、删除当前会话）直接指定当前会话，不经过加载。 */
  function show(detail: ConversationDetail | null): void {
    setConversation(detail);
    setError(undefined);
    setNotice(undefined);
    setLoading(false);
  }

  return { conversation, loading, error, notice, show, reload, refreshDetail };
}

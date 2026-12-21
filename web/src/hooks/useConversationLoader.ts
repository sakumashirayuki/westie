import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { isRootConversation } from "../conversation-tree";
import {
  getConversation,
  HttpRunError,
  type ConversationDetail,
} from "../run-client";
import { useAbortableEffect } from "./useAbortableEffect";
import { redirectPath } from "./useConversationFork";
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
 * 会话详情请求的触发原因。
 * - route：打开或切换会话时加载详情。
 * - sync：窗口重新聚焦、收到跨窗口通知、打开会话树或遇到操作冲突时同步详情。
 * - local-run：本窗口的 Run 被受理或结束时刷新详情，无需重新订阅事件流。
 *
 * 请求可能乱序返回，只有当前会话收到的第一份有效详情会让 syncRun 的 initial 为 true。
 */
type LoadSource = "route" | "sync" | "local-run";

/** 切换路由时重置会话，同一会话内的刷新保留草稿和正在显示的事件流。 */
export function useConversationLoader(options: ConversationLoaderOptions) {
  const { conversationId } = options;
  const navigate = useNavigate();
  const [conversation, setConversation] = useState<ConversationDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  // 请求返回时读取当前路由和最新的 run、catalog，避免它们的变化触发重新加载。
  const latest = useRef(options);
  latest.current = options;
  // 同一路由下的请求可以并发，切换会话时一起取消并重置版本。
  const routeRef = useRef<{ signal: AbortSignal; revision?: number } | null>(null);
  const pendingNoticeRef = useRef<string | undefined>(undefined);

  useAbortableEffect((signal) => {
    latest.current.run.reset();
    routeRef.current = { signal };
    setConversation(null);
    setLoading(conversationId !== undefined);
    if (conversationId === undefined) {
      setNotice(undefined);
      return;
    }

    setError(undefined);
    setNotice(pendingNoticeRef.current);
    pendingNoticeRef.current = undefined;
    void loadDetail("route").finally(() => {
      if (!signal.aborted) setLoading(false);
    });
  }, [conversationId]);

  async function loadDetail(source: LoadSource): Promise<ConversationDetail | undefined> {
    const route = routeRef.current;
    if (!route || route.signal.aborted || conversationId === undefined) return;
    const { signal } = route;
    try {
      const detail = await getConversation(conversationId, { signal });
      if (signal.aborted || detail.id !== latest.current.conversationId) return;

      // 首次加载和刷新可能乱序返回。只用第一份有效详情初始化页面。
      const previousRevision = route.revision;
      if (previousRevision !== undefined && detail.revision < previousRevision) return;
      route.revision = detail.revision;
      setConversation(detail);
      if (isRootConversation(detail)) latest.current.catalog.upsert(detail);
      syncRun(detail, source, previousRevision === undefined);
      return detail;
    } catch (error) {
      if (signal.aborted || conversationId !== latest.current.conversationId) return;
      if (error instanceof HttpRunError && error.closed) {
        setRedirectNotice(CLOSED_CHILD_NOTICE);
        navigate(redirectPath(error.closed), { replace: true });
      } else if (error instanceof HttpRunError && error.status === 404) {
        setError("会话不存在或已被删除。");
        navigate("/", { replace: true });
      } else if (source === "route") {
        setError("加载会话失败，请重试。");
      }
    }
  }

  function syncRun(
    detail: ConversationDetail,
    source: LoadSource,
    initial: boolean,
  ): void {
    const { run } = latest.current;
    const lastTurn = detail.turns.at(-1);
    const lastRun = lastTurn?.runs.at(-1);
    const running = lastRun?.status === "running";

    if (initial) {
      run.hydrate(detail);
    } else {
      // 实时内容由事件流更新。本窗口受理时发出的请求也可能在 Run 结束后才返回。
      if (run.isActive()) return;
      if (source === "local-run" && running) return;
      run.mergeDetail(detail);
    }
    // 打开会话或跨窗口同步时，接回服务端仍在运行的 Run。
    if (source !== "local-run" && lastTurn && running) {
      run.resume(detail.id, lastTurn.id, lastRun.id);
    }
  }

  /** 跳转提示保留到下一个会话，普通切换时清空。 */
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
    reload: () => loadDetail("sync"),
    refreshDetail: () => loadDetail("local-run"),
    setRedirectNotice,
  };
}

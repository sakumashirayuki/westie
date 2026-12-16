import { useEffect, useRef, useState } from "react";

import {
  anchorForSeq,
  chainIndexOf,
  latestCompletedAnswer,
} from "../conversation-tree";
import {
  finishFork,
  forkConversation,
  generateForkSummary,
  getConversation,
  HttpRunError,
  RunProtocolError,
  type ConversationAttachment,
  type ConversationDetail,
  type FinishForkResult,
} from "../run-client";

/** 分叉确认框的状态；`error` 时保留原文，可重试或取消。 */
export interface ForkDialogState {
  parentTitle: string;
  forkSeq: number;
  /** 确认框展示的原文：历史锚点原文，或运行中本轮的开场消息。 */
  anchorText: string;
  /**
   * 原文来源。运行中的本轮还没形成历史锚点，顶部默认位置指向它的开场消息，
   * 确认框按「本轮开场消息」标注包含范围。
   */
  source: "anchor" | "opening";
  /** 开场消息的图片附件；历史锚点为空数组。 */
  attachments: readonly ConversationAttachment[];
  /** 打开确认框时的父会话。 */
  conversationId: string;
  status: "confirming" | "submitting" | "error";
  error?: string;
}

/** 结束子会话窗口的状态；生成摘要期间锁定编辑与回传。 */
export interface FinishForkDialogState {
  /** 打开确认框时的子会话。 */
  conversationId: string;
  /** 直接父会话的显示标题，也就是回传对象。 */
  parentTitle: string;
  /** 打开窗口时子会话的版本；生成与提交都用它做冲突检测。 */
  revision: number;
  summary: string;
  /** 生成中：暂停编辑与回传，取消与丢弃仍可用。 */
  generating: boolean;
  /** 服务端只用近期消息生成时的提示。 */
  partial: boolean;
  status: "editing" | "submitting" | "unconfirmed" | "error";
  error?: string;
  /** 生成摘要只使用本层的消息和已排定回传。 */
  canGenerate: boolean;
}

export interface ConversationForkOptions {
  /** 当前会话详情；null 表示还没有加载出来。 */
  detail: ConversationDetail | null;
  /** 当前会话是否正在运行；运行中禁止结束子会话。 */
  running: boolean;
  /** 路由跳转；分叉与结束成功后使用。 */
  navigate: (path: string, options?: { replace?: boolean }) => void;
  /** 分叉或结束成功后刷新所属根会话；同源窗口广播由页面负责。 */
  onConversationChanged: (rootId: string) => void;
  reload: () => Promise<ConversationDetail | undefined>;
  setRedirectNotice: (text: string) => void;
}

/**
 * 会话分叉与结束的操作状态机：调用三个新接口、维护两个确认框，成功后按
 * `redirectId` 跳转。线程与顶部的渲染由页面组件负责。
 */
export function useConversationFork({
  detail,
  running,
  navigate,
  onConversationChanged,
  reload,
  setRedirectNotice,
}: ConversationForkOptions) {
  const [forkDialog, setForkDialog] = useState<ForkDialogState | null>(null);
  const [finishDialog, setFinishDialog] = useState<FinishForkDialogState | null>(
    null,
  );
  const summaryController = useRef<AbortController | null>(null);
  const latestDetail = useRef(detail);
  latestDetail.current = detail;

  useEffect(() => {
    setForkDialog(null);
    setFinishDialog(null);
    return () => {
      summaryController.current?.abort();
      summaryController.current = null;
    };
  }, [detail?.id]);

  function isCurrent(dialog: ForkDialogState | FinishForkDialogState): boolean {
    return dialog.conversationId === latestDetail.current?.id;
  }

  /** 当前会话所属根 ID：分叉与结束都改变这棵树，成功后按它刷新与广播。 */
  const rootId = detail === null
    ? undefined
    : detail.chain[0]?.id ?? detail.id;

  /**
   * 打开分叉确认框。优先用历史锚点原文；运行中的本轮还没有锚点，顶部默认位置
   * 指向它的开场消息，此时回退到 `turns` 里的开场原文与附件元数据。
   */
  function openForkDialog(forkSeq: number): void {
    const current = latestDetail.current;
    if (current === null) return;
    const anchor = anchorForSeq(current.anchors, forkSeq);
    const parentTitle = current.title ?? current.workspace.name;
    if (anchor !== undefined) {
      setForkDialog({
        parentTitle,
        forkSeq: anchor.seq,
        anchorText: anchor.text,
        source: "anchor",
        attachments: [],
        conversationId: current.id,
        status: "confirming",
      });
      return;
    }
    const opening = current.turns.find((turn) => turn.openingSeq === forkSeq);
    if (opening === undefined) return;
    setForkDialog({
      parentTitle,
      forkSeq,
      anchorText: opening.userMessage,
      source: "opening",
      attachments: opening.attachments ?? [],
      conversationId: current.id,
      status: "confirming",
    });
  }

  function closeForkDialog(): void {
    setForkDialog((current) =>
      current?.status === "submitting" ? current : null
    );
  }

  async function confirmFork(): Promise<void> {
    const dialog = forkDialog;
    if (dialog === null || !isCurrent(dialog)) return;
    if (dialog.status === "submitting") return;
    setForkDialog({ ...dialog, status: "submitting", error: undefined });
    let childId: string;
    try {
      const result = await forkConversation(
        dialog.conversationId,
        dialog.forkSeq,
      );
      childId = result.conversationId;
    } catch (error) {
      if (!isCurrent(dialog)) return;
      const uncertain = responseUncertain(error);
      const parent = uncertain || (error instanceof HttpRunError && error.status === 409)
        ? await reload()
        : undefined;
      if (!isCurrent(dialog)) return;
      const child = parent?.chain[chainIndexOf(parent.chain, dialog.conversationId) + 1];
      if (!uncertain || child?.forkSeq !== dialog.forkSeq) {
        setForkDialog({
          ...dialog,
          status: "error",
          error: uncertain && !parent
            ? "暂时无法确认创建结果，请恢复连接后查看会话树。"
            : forkErrorMessage(error),
        });
        return;
      }
      childId = child.id;
    }
    notifyChanged();
    if (!isCurrent(dialog)) return;
    setForkDialog(null);
    navigate(`/conversations/${encodeURIComponent(childId)}`);
  }

  function openFinishDialog(): void {
    const current = latestDetail.current;
    if (current === null) return;
    const parent = current.chain[chainIndexOf(current.chain, current.id) - 1];
    const forkSeq = current.fork?.forkSeq ?? -1;
    setFinishDialog({
      conversationId: current.id,
      parentTitle: parent?.title ?? current.title ?? current.workspace.name,
      revision: current.revision,
      summary: latestCompletedAnswer(current.turns),
      generating: false,
      partial: false,
      status: "editing",
      canGenerate: current.turns.length > 0 ||
        current.returns.some((item) => item.seq !== null && item.seq > forkSeq),
    });
  }

  function closeFinishDialog(): void {
    summaryController.current?.abort();
    summaryController.current = null;
    setFinishDialog((current) =>
      current?.status === "submitting" ? current : null
    );
  }

  function changeSummary(summary: string): void {
    setFinishDialog((current) =>
      current === null || current.generating
        ? current
        : { ...current, summary, status: "editing", error: undefined }
    );
  }

  /** 取消正在进行的摘要生成；已生成的草稿与手填内容保持不变。 */
  function cancelGenerateSummary(): void {
    summaryController.current?.abort();
    summaryController.current = null;
    setFinishDialog((current) =>
      current === null ? current : { ...current, generating: false }
    );
  }

  async function generateSummary(): Promise<void> {
    const dialog = finishDialog;
    if (
      dialog === null ||
      !isCurrent(dialog) ||
      dialog.generating ||
      dialog.status === "submitting" ||
      dialog.status === "unconfirmed" ||
      !dialog.canGenerate
    ) {
      return;
    }
    summaryController.current?.abort();
    const controller = new AbortController();
    summaryController.current = controller;
    setFinishDialog({ ...dialog, generating: true, error: undefined });
    try {
      const result = await generateForkSummary(
        dialog.conversationId,
        dialog.revision,
        { signal: controller.signal },
      );
      if (summaryController.current !== controller) return;
      summaryController.current = null;
      setFinishDialog((latest) =>
        latest === null
          ? latest
          : {
              ...latest,
              summary: result.summary,
              partial: result.partial === true,
              generating: false,
              status: "editing",
              error: undefined,
            }
      );
    } catch (error) {
      if (summaryController.current !== controller) return;
      summaryController.current = null;
      // 生成失败保留原稿，用户可以重试或直接编辑。
      setFinishDialog((latest) =>
        latest === null
          ? latest
          : {
              ...latest,
              generating: false,
              status: "error",
              error: summaryErrorMessage(error),
            }
      );
    }
  }

  function completeFinish(
    dialog: FinishForkDialogState,
    result: FinishForkResult,
    action?: "return" | "discard",
  ): void {
    notifyChanged();
    if (!isCurrent(dialog)) return;
    const expected = action === "return" ? "returned" : "discarded";
    if (action === undefined || result.state !== expected) {
      setRedirectNotice(result.state === "returned"
        ? "子会话已回传并结束，请在上级会话查看实际回传内容。"
        : "子会话已丢弃，没有回传摘要。");
    }
    setFinishDialog(null);
    navigate(redirectPath(result), { replace: true });
  }

  /** 响应丢失后只查询结束结果，确认子会话仍开放时才恢复编辑。 */
  async function checkFinish(dialog: FinishForkDialogState): Promise<void> {
    try {
      await getConversation(dialog.conversationId);
      if (!isCurrent(dialog)) return;
      setFinishDialog({ ...dialog, status: "error", error: "子会话尚未结束，可重新提交。" });
    } catch (error) {
      if (!isCurrent(dialog)) return;
      if (error instanceof HttpRunError && error.closed) {
        completeFinish(dialog, error.closed);
        return;
      }
      setFinishDialog({
        ...dialog,
        status: "unconfirmed",
        error: "暂时无法确认结束结果，请恢复连接后重新检查。",
      });
    }
  }

  async function submitFinish(action: "return" | "discard" | "check"): Promise<void> {
    const dialog = finishDialog;
    if (dialog === null || !isCurrent(dialog)) return;
    if (dialog.status === "submitting") return;
    if (action === "check") {
      setFinishDialog({ ...dialog, status: "submitting" });
      return checkFinish(dialog);
    }
    if (dialog.status === "unconfirmed" || running) return;
    // 生成中暂停编辑与回传；丢弃不依赖模型结果，先中止请求再提交。
    if (dialog.generating) {
      if (action === "return") return;
      summaryController.current?.abort();
      summaryController.current = null;
    }
    const summary = dialog.summary.trim();
    if (action === "return" && summary === "") return;
    setFinishDialog({
      ...dialog,
      generating: false,
      status: "submitting",
      error: undefined,
    });
    try {
      const result = await finishFork(
        dialog.conversationId,
        action === "return"
          ? { revision: dialog.revision, action: "return", summary }
          : { revision: dialog.revision, action: "discard" },
      );
      completeFinish(dialog, result, action);
    } catch (error) {
      if (!isCurrent(dialog)) return;
      const draft = { ...dialog, generating: false };
      if (responseUncertain(error)) return checkFinish(draft);
      if (error instanceof HttpRunError && error.status === 409) void reload();
      setFinishDialog({
        ...draft,
        status: "error",
        error: finishErrorMessage(error),
      });
    }
  }

  function notifyChanged(): void {
    if (rootId !== undefined) onConversationChanged(rootId);
  }

  return {
    forkDialog,
    finishDialog,
    openForkDialog,
    closeForkDialog,
    confirmFork,
    openFinishDialog,
    closeFinishDialog,
    changeSummary,
    generateSummary,
    cancelGenerateSummary,
    submitFinish,
  };
}

/** 结束后跳转的最近可访问上级：归档会话走只读路由。 */
export function redirectPath(result: FinishForkResult): string {
  const id = encodeURIComponent(result.redirectId);
  return result.archived ? `/archived/${id}` : `/conversations/${id}`;
}

function responseUncertain(error: unknown): boolean {
  return !(error instanceof HttpRunError) || error.status >= 500;
}

function forkErrorMessage(error: unknown): string {
  if (error instanceof HttpRunError) {
    if (error.code === "CONVERSATION_FORK_TOO_DEEP") {
      return "已达到会话层数上限，请回到上级会话继续。";
    }
    if (error.code === "CONVERSATION_HAS_OPEN_CHILD") {
      return "当前会话已有未结束的子会话，请先结束它。";
    }
    if (error.code === "CONVERSATION_BUSY") {
      return "会话正在运行，请停止或等待运行结束后再分叉。";
    }
    if (error.code === "CONVERSATION_ARCHIVED") {
      return "会话已归档，不能分叉。";
    }
    if (error.code === "FORK_ANCHOR_INVALID") {
      return "分叉点已失效，请刷新会话后重试。";
    }
    if (error.status === 404) return "会话不存在或已被删除。";
    return error.message;
  }
  if (error instanceof RunProtocolError) return error.message;
  return "创建子会话失败，请重试。";
}

function summaryErrorMessage(error: unknown): string {
  if (error instanceof HttpRunError) {
    if (error.code === "CONVERSATION_REVISION_CONFLICT") {
      return "子会话已有新消息，请重新打开结束窗口。";
    }
    if (error.code === "CONVERSATION_HAS_OPEN_CHILD") {
      return "当前会话已有未结束的子会话，请先结束它。";
    }
    if (error.code === "CONVERSATION_BUSY") {
      return "子会话正在运行，请停止或等待运行结束后再生成。";
    }
    if (error.code === "CONVERSATION_SUMMARY_TOO_LARGE") {
      return "子会话消息过多，暂时无法生成摘要，可手动填写。";
    }
    if (error.code === "CONVERSATION_SUMMARY_TIMEOUT") {
      return "生成摘要超时，请重试或手动填写。";
    }
    return error.message;
  }
  if (error instanceof RunProtocolError) return error.message;
  return "生成摘要失败，原稿已保留，请重试。";
}

function finishErrorMessage(error: unknown): string {
  if (error instanceof HttpRunError) {
    if (error.code === "CONVERSATION_REVISION_CONFLICT") {
      return "子会话已有新消息，请重新打开结束窗口。";
    }
    if (error.code === "CONVERSATION_HAS_OPEN_CHILD") {
      return "子会话下还有未结束的子会话，请先结束最深层。";
    }
    if (error.code === "CONVERSATION_BUSY") {
      return "子会话正在运行，请停止或等待运行结束后再结束。";
    }
    if (error.code === "CONVERSATION_NOT_CHILD") {
      return "只有子会话可以结束。";
    }
    if (error.code === "CONVERSATION_ARCHIVED") {
      return "子会话已归档，无法结束。";
    }
    if (error.code === "CONVERSATION_RETURN_TOO_LARGE") {
      return "摘要过长，请缩短后重试。";
    }
    return error.message;
  }
  if (error instanceof RunProtocolError) return error.message;
  return "结束子会话失败，请重试。";
}

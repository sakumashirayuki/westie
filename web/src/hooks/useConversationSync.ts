import { useEffect, useRef } from "react";

import { isRecord } from "../run-client";

const CHANNEL_NAME = "westie-conversations";

interface ConversationChangedMessage {
  type: "conversation-changed";
  /** 发生变化的根会话 ID；同源的另一个窗口据此决定是否重新拉取详情。 */
  rootId: string;
}

/**
 * 同源窗口共用的变更广播通道。每个窗口持有一个实例：BroadcastChannel 不会把
 * 消息回送给发送它的对象，因此本窗口不会收到自己的通知。
 */
let channel: BroadcastChannel | null = null;

function conversationsChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  channel ??= new BroadcastChannel(CHANNEL_NAME);
  return channel;
}

/** 分叉或结束成功后广播变化的根会话；不支持 BroadcastChannel 时静默跳过。 */
export function broadcastConversationChanged(rootId: string): void {
  const target = conversationsChannel();
  if (target === null) return;
  const message: ConversationChangedMessage = {
    type: "conversation-changed",
    rootId,
  };
  target.postMessage(message);
}

function isChangedMessage(value: unknown): value is ConversationChangedMessage {
  return (
    isRecord(value) &&
    value.type === "conversation-changed" &&
    typeof value.rootId === "string" &&
    value.rootId.length > 0
  );
}

/**
 * 同源多窗口同步：其他窗口广播当前根会话变化时，以及窗口重新聚焦时，
 * 重新拉取当前详情。`rootId` 是当前会话所属的根，子会话也跟随根的变化。
 */
export function useConversationSync({
  rootId,
  onRefresh,
}: {
  rootId: string | undefined;
  onRefresh: () => void;
}) {
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;

  useEffect(() => {
    if (rootId === undefined) return;
    const target = conversationsChannel();
    const handleMessage = (event: MessageEvent<unknown>): void => {
      if (isChangedMessage(event.data) && event.data.rootId === rootId) {
        refreshRef.current();
      }
    };
    target?.addEventListener("message", handleMessage);
    const handleFocus = (): void => refreshRef.current();
    window.addEventListener("focus", handleFocus);
    return () => {
      target?.removeEventListener("message", handleMessage);
      window.removeEventListener("focus", handleFocus);
    };
  }, [rootId]);
}

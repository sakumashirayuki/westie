import { useEffect } from "react";

import { chainIndexOf } from "../conversation-tree";
import type { ConversationDetail } from "../run-client";

/**
 * 右侧会话树抽屉：按 `chain` 层级展示根到最深开放叶，标记当前层。点击节点进入
 * 该会话并收起；只有根一层时显示空状态。Esc 与遮罩点击关闭。
 */
export function ConversationTreeDrawer({
  conversation,
  open,
  onClose,
  onNavigate,
}: {
  conversation: ConversationDetail;
  open: boolean;
  onClose: () => void;
  onNavigate: (conversationId: string) => void;
}) {
  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;
  const currentIndex = chainIndexOf(conversation.chain, conversation.id);
  const root = conversation.chain[0];

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button
        type="button"
        aria-label="关闭会话树"
        className="flex-1 cursor-default bg-[rgba(20,32,27,0.28)]"
        onClick={onClose}
      />
      <aside
        className="conversation-tree-drawer flex h-full w-full max-w-[420px] flex-col border-l border-[rgba(20,32,27,0.12)] bg-[#fcfcf9] shadow-[-18px_0_60px_rgba(50,57,48,0.18)]"
        role="dialog"
        aria-modal="true"
        aria-label="会话树"
      >
        <header className="flex items-start justify-between gap-3 border-b border-[rgba(20,32,27,0.09)] px-5 py-[18px]">
          <div className="min-w-0">
            <h2 className="text-lg font-bold">会话树</h2>
            {root !== undefined && (
              <p className="mt-1 truncate text-xs text-[#657068]">
                {root.title}
              </p>
            )}
          </div>
          <button
            type="button"
            className="shrink-0 cursor-pointer rounded-[9px] border border-[#d8dbd4] bg-white px-3 py-1.5 text-xs text-[#405048] hover:bg-[#eff0eb]"
            onClick={onClose}
          >
            关闭
          </button>
        </header>

        <nav className="min-h-0 flex-1 overflow-y-auto p-3" aria-label="会话树">
          <ul className="conversation-tree-list">
            {conversation.chain.map((entry, index) => {
              const current = index === currentIndex;
              return (
                <li
                  key={entry.id}
                  style={{ marginLeft: `${index * 14}px` }}
                  className="mb-1"
                >
                  <button
                    type="button"
                    className={`conversation-tree-row flex w-full cursor-pointer items-center justify-between gap-2 rounded-[9px] border px-2.5 py-2 text-left text-sm transition ${
                      current
                        ? "border-[#c9ddcc] bg-[#e8f0e8] font-bold text-[#245c46]"
                        : "border-transparent hover:bg-[#f4f5ef]"
                    }`}
                    aria-current={current ? "page" : undefined}
                    onClick={() => {
                      onNavigate(entry.id);
                      onClose();
                    }}
                  >
                    <span className="min-w-0 break-words">{entry.title}</span>
                    <small className="shrink-0 text-[11px] font-normal text-[#657068]">
                      {entry.forkSeq === null ? "根会话" : `#${entry.forkSeq}`}
                    </small>
                  </button>
                </li>
              );
            })}
          </ul>
          {conversation.chain.length <= 1 && (
            <p className="px-2 py-2 text-[13px] text-[#657068]">
              没有可打开的子会话。
            </p>
          )}
        </nav>
      </aside>
    </div>
  );
}

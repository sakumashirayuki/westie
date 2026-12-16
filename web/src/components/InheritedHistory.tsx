import { useState } from "react";

import type { InheritedEntry } from "../conversation-tree";
import {
  transcriptMessagePreview,
  transcriptMessageRoleLabel,
} from "../transcript-message";
import { attachmentUrl } from "./AttachmentThumbnails";
import { ConversationReturnCard } from "./ConversationReturnCard";
import { ImagePreview } from "./ImagePreview";
import { surfaceClasses } from "./view-styles";

/**
 * 子会话顶部的继承历史：默认折叠，标题显示继承的消息条数；展开后按 `seq` 逐条
 * 渲染消息预览或回传卡片。每条消息带 `fork-anchor-<seq>` 锚点，供更深一层「定位分叉点」
 * 滚动定位。分隔线标明本地续跑的起点。
 */
export function InheritedHistory({
  entries,
  conversationId,
  forkable,
  onFork,
}: {
  entries: readonly InheritedEntry[];
  conversationId: string;
  forkable: ReadonlySet<number>;
  onFork: (seq: number) => void;
}) {
  return (
    <>
      <details
        className={`${surfaceClasses} conversation-inheritance rounded-[14px] px-[15px] py-[11px] text-[13px] text-[#657068]`}
      >
        <summary className="cursor-pointer">
          继承的历史 · {entries.length} 条消息
        </summary>
        {entries.length === 0 ? (
          <p className="mt-3 text-xs text-[#8a938d]">没有继承的消息。</p>
        ) : (
          <ol className="mt-3 space-y-3">
            {entries.map((entry) => (
              <li
                key={entry.seq}
                id={`fork-anchor-${entry.seq}`}
                className="conversation-inherited-entry"
              >
                {"summary" in entry ? (
                  <ConversationReturnCard
                    item={entry}
                    onFork={forkable.has(entry.seq) ? onFork : undefined}
                  />
                ) : (
                  <div>
                    <span className="text-xs font-bold text-[#3c4741]">
                      {transcriptMessageRoleLabel(entry.message)}
                    </span>
                    {forkable.has(entry.seq) && (
                      <button
                        type="button"
                        className="ml-2 cursor-pointer text-xs text-[#276c53] hover:underline"
                        onClick={() => onFork(entry.seq)}
                      >
                        从此处分叉
                      </button>
                    )}
                    <p className="mt-1 leading-[1.6] break-words whitespace-pre-wrap text-[#3f4942]">
                      {transcriptMessagePreview(entry.message)}
                    </p>
                    {entry.message.role === "user" && entry.message.attachmentIds?.map((id, index) => {
                      const src = attachmentUrl(conversationId, id);
                      const name = `继承图片 ${index + 1}`;
                      return (
                        <ImagePreview key={id} src={src} name={name} className="mt-2 max-w-full">
                          <img src={src} alt={name} loading="lazy" className="max-h-48 rounded-lg" />
                        </ImagePreview>
                      );
                    })}
                    {entry.message.role === "assistant" && entry.message.toolCalls && entry.message.toolCalls.length > 0 && (
                      <ToolDetails label="查看工具调用" records={entry.message.toolCalls} />
                    )}
                    {entry.message.role === "tool" && (
                      <ToolDetails label="查看工具结果" records={entry.message.results} />
                    )}
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}
      </details>
      <div
        className="conversation-fork-divider my-[18px] flex items-center gap-2.5 text-xs text-[#657068]"
        role="separator"
      >
        <span className="conversation-fork-divider-line" aria-hidden="true" />
        <span>分叉点</span>
        <span className="conversation-fork-divider-line" aria-hidden="true" />
      </div>
    </>
  );
}

function ToolDetails({ label, records }: { label: string; records: readonly unknown[] }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="mt-2" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-xs text-[#276c53]">{label}</summary>
      {open && (
        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-[#f4f3ed] p-2 text-xs">
          {JSON.stringify(records, null, 2)}
        </pre>
      )}
    </details>
  );
}

import type { InheritedEntry } from "../conversation-tree";
import {
  transcriptMessagePreview,
  transcriptMessageRoleLabel,
} from "../transcript-message";
import { ConversationReturnCard } from "./ConversationReturnCard";
import { surfaceClasses } from "./view-styles";

/**
 * 子会话顶部的继承历史：默认折叠，标题显示继承的消息条数；展开后按 `seq` 逐条
 * 渲染消息预览或回传卡片。每条消息带 `fork-anchor-<seq>` 锚点，供更深一层「定位分叉点」
 * 滚动定位。分隔线标明本地续跑的起点。
 */
export function InheritedHistory({
  entries,
}: {
  entries: readonly InheritedEntry[];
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
                  <ConversationReturnCard item={entry} />
                ) : (
                  <>
                    <span className="text-xs font-bold text-[#3c4741]">
                      {transcriptMessageRoleLabel(entry.message)}
                    </span>
                    <p className="mt-1 leading-[1.6] break-words whitespace-pre-wrap text-[#3f4942]">
                      {transcriptMessagePreview(entry.message)}
                    </p>
                  </>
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

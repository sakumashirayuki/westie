import type { ConversationReturn } from "../run-client";

/**
 * 父会话里的「子会话回传」卡片。`seq` 为 null 表示父会话当时正在运行、摘要已保存
 * 但还没排定位置，卡片标注「下一轮可用」。
 */
export function ConversationReturnCard({
  item,
  onFork,
}: {
  item: ConversationReturn;
  onFork?: (seq: number) => void;
}) {
  const seq = item.seq;
  return (
    <article
      className="conversation-return-card rounded-[14px] border border-[#d3e0d5] bg-[#f0f5ef] px-[15px] py-[12px]"
      aria-label="子会话回传"
    >
      <header className="flex flex-wrap items-center gap-2 text-xs text-[#657068]">
        <strong className="text-[#3c4741]">子会话回传</strong>
        {seq !== null && onFork !== undefined && (
          <button
            type="button"
            className="ml-auto cursor-pointer text-[#276c53] underline-offset-2 hover:underline"
            onClick={() => onFork(seq)}
          >
            从此处分叉
          </button>
        )}
        {item.seq === null && (
          <span className="rounded-full bg-[#f7efdc] px-2 py-0.5 text-[11px] font-bold text-[#6e501c]">
            下一轮可用
          </span>
        )}
      </header>
      <p className="mt-1.5 leading-[1.65] break-words whitespace-pre-wrap text-[#14201b]">
        {item.summary}
      </p>
    </article>
  );
}

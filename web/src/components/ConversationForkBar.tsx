import { Fragment } from "react";
import { ListTree } from "lucide-react";

import {
  chainAncestors,
  chainIndexOf,
  openDescendant,
} from "../conversation-tree";
import type { ConversationDetail } from "../run-client";
import {
  primaryButtonClasses,
  secondaryButtonClasses,
  smallButtonClasses,
  surfaceClasses,
} from "./view-styles";

/**
 * 对话区顶部：会话路径、当前层标题和分叉/结束入口。
 *
 * 入口口径与原型一致：有开放后代时只提供「继续子会话」直达最深一层，历史分叉
 * 入口同时隐藏；没有开放后代时按 `defaultForkSeq` 提供「分叉」，没有可用锚点
 * 时禁用并说明原因。子会话额外提供「结束子会话」与「定位分叉点」。
 */
export function ConversationForkBar({
  conversation,
  running,
  onNavigate,
  onOpenTree,
  onFork,
  onFinish,
  onLocateForkPoint,
}: {
  conversation: ConversationDetail;
  /** 当前会话是否正在运行；运行中不展示历史分叉入口。 */
  running: boolean;
  onNavigate: (conversationId: string) => void;
  onOpenTree: () => void;
  /** 使用 `defaultForkSeq` 打开分叉确认框。 */
  onFork: (forkSeq: number) => void;
  onFinish: () => void;
  /** 跳到直接父会话并定位 `forkSeq`。 */
  onLocateForkPoint: () => void;
}) {
  const chain = conversation.chain;
  const isChild = conversation.fork !== null || chainIndexOf(chain, conversation.id) > 0;
  const ancestors = chainAncestors(chain, conversation.id);
  const deepest = openDescendant(chain, conversation.id);
  const title = conversation.title ?? conversation.workspace.name;
  const forkSeq = conversation.defaultForkSeq;
  const statusLabel = running ? "运行中" : isChild ? "未结束" : "空闲";

  // 结束只能从最深层开始；运行中先停止或等待收尾。
  let finishHint: string | undefined;
  if (isChild) {
    if (deepest !== null) {
      finishHint = `先结束下一层子会话「${deepest.title}」。`;
    } else if (running) {
      finishHint = "停止或等待当前运行结束后再结束子会话。";
    }
  }

  return (
    <section
      className={`${surfaceClasses} conversation-fork-bar mb-[18px] rounded-[18px] px-[18px] py-[15px] max-[600px]:rounded-[14px]`}
      aria-label="会话路径"
    >
      <nav
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#657068]"
        aria-label="会话路径"
      >
        {ancestors.map((entry) => (
          <Fragment key={entry.id}>
            <button
              type="button"
              className="conversation-path-link cursor-pointer text-[#276c53] underline-offset-2 hover:underline"
              onClick={() => onNavigate(entry.id)}
            >
              {entry.title}
            </button>
            <span aria-hidden="true">›</span>
          </Fragment>
        ))}
        <span>{isChild ? "子会话" : "主会话"}</span>
      </nav>

      <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <h1 className="min-w-0 text-xl leading-snug font-bold break-words">
          {title}
        </h1>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={smallButtonClasses}
            aria-haspopup="dialog"
            onClick={onOpenTree}
          >
            <span className="inline-flex items-center gap-1.5">
              <ListTree className="size-3.5" aria-hidden="true" />
              会话树
            </span>
          </button>
          {deepest !== null ? (
            <button
              type="button"
              className={primaryButtonClasses}
              onClick={() => onNavigate(deepest.id)}
            >
              继续子会话
            </button>
          ) : (
            <button
              type="button"
              className={primaryButtonClasses}
              disabled={forkSeq === null}
              title={
                forkSeq === null
                  ? "有已完成的轮次后可以分叉"
                  : "从当前分叉点创建子会话"
              }
              onClick={() => {
                if (forkSeq !== null) onFork(forkSeq);
              }}
            >
              分叉
            </button>
          )}
          {isChild && (
            <button
              type="button"
              className={secondaryButtonClasses}
              disabled={deepest !== null || running}
              title={finishHint}
              onClick={onFinish}
            >
              结束子会话
            </button>
          )}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#657068]">
        <span className="rounded-full bg-[#f4f3ed] px-2 py-0.5 font-bold">
          {statusLabel}
        </span>
        <span>工作区 · {conversation.workspace.name}</span>
        {isChild && (
          <button
            type="button"
            className="conversation-path-link cursor-pointer text-[#276c53] underline-offset-2 hover:underline"
            onClick={onLocateForkPoint}
          >
            定位分叉点
          </button>
        )}
      </div>

      {forkSeq === null && deepest === null && (
        <p className="mt-2 text-xs text-[#8a938d]">暂无可分叉的历史。</p>
      )}
      {finishHint !== undefined && (
        <p className="mt-2 text-xs text-[#a5650d]">{finishHint}</p>
      )}
    </section>
  );
}

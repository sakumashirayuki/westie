import type { ConversationTurnState } from "../conversation-state";
import {
  anchorForTurn,
  buildThreadItems,
  openDescendant,
  splitThreadHistory,
} from "../conversation-tree";
import type {
  InteractionRequestMap,
  InteractionResponder,
  WorkspaceGrantSelector,
} from "../interaction-ui";
import type { ConversationDetail } from "../run-client";
import { ConversationReturnCard } from "./ConversationReturnCard";
import { ConversationTurn } from "./ConversationTurn";
import { InheritedHistory } from "./InheritedHistory";

/**
 * 会话线程：子会话先渲染继承区与「分叉点」分隔线，然后按序号归并本地轮次与
 * 回传卡片。`seq` 为 null 的卡片始终排在最后一个轮次之后。
 *
 * 「从此处分叉」只挂在已完成轮次和已排定回传的锚点上，运行中或已有开放后代时整体隐藏，
 * 与顶部入口保持同一口径。
 */
export function ConversationThread({
  conversation,
  turns,
  running,
  interactionRequests,
  onRespond,
  onSelectFile,
  onOpenSubAgent,
  onStopSubAgent,
  onFork,
}: {
  conversation: ConversationDetail;
  turns: readonly ConversationTurnState[];
  /** 当前会话是否正在运行。 */
  running: boolean;
  interactionRequests: InteractionRequestMap;
  onRespond: InteractionResponder;
  onSelectFile: WorkspaceGrantSelector;
  onOpenSubAgent?: (turnId: string, toolCallId: string) => void;
  onStopSubAgent?: (toolCallId: string) => void;
  /** 历史入口：用该分叉点的序号打开确认框。 */
  onFork: (forkSeq: number) => void;
}) {
  const hasOpenChild = openDescendant(conversation.chain, conversation.id) !== null;
  const canForkHistory = !running && !hasOpenChild;
  const forkable = new Set(canForkHistory ? conversation.anchors.map(({ seq }) => seq) : []);
  const { inherited, localReturns } = splitThreadHistory(conversation);
  const items = buildThreadItems(turns, localReturns);
  const isChild = conversation.fork !== null || conversation.chain[0]?.id !== conversation.id;
  const turnNumbers = new Map(turns.map((turn, index) => [turn.id, index + 1]));

  return (
    <div className="conversation-thread">
      {isChild && (
        <InheritedHistory
          entries={inherited}
          conversationId={conversation.id}
          forkable={forkable}
          onFork={onFork}
        />
      )}
      {items.map((item) => {
        if (item.kind === "return") {
          return (
            <div
              key={item.key}
              id={item.seq === null ? undefined : `fork-anchor-${item.seq}`}
              className="mb-[15px]"
            >
              <ConversationReturnCard
                item={item.item}
                onFork={item.seq !== null && forkable.has(item.seq) ? onFork : undefined}
              />
            </div>
          );
        }
        const anchor = anchorForTurn(conversation, item.turn);
        return (
          <div
            key={item.key}
            id={anchor === undefined ? undefined : `fork-anchor-${anchor.seq}`}
            className="mb-[15px]"
          >
            <ConversationTurn
              turn={item.turn}
              number={turnNumbers.get(item.turn.id) ?? 1}
              interactionRequests={interactionRequests}
              onRespond={onRespond}
              onSelectFile={onSelectFile}
              onOpenSubAgent={
                onOpenSubAgent === undefined
                  ? undefined
                  : (toolCallId) => onOpenSubAgent(item.turn.id, toolCallId)
              }
              onStopSubAgent={onStopSubAgent}
              {...(anchor !== undefined && canForkHistory && item.turn.run.status === "completed"
                ? { forkSeq: anchor.seq, onFork }
                : {})}
            />
          </div>
        );
      })}
      {isChild && items.length === 0 && (
        <p className="text-[13px] text-[#657068]">在下方输入，开始子会话。</p>
      )}
    </div>
  );
}

import type { ConversationTurnState } from "./conversation-state";
import type {
  ConversationAnchor,
  ConversationAttachment,
  ConversationChainEntry,
  ConversationDetail,
  ConversationReturn,
  ConversationTurn,
  InheritedMessage,
} from "./run-client";

/**
 * 会话树与线程归并的纯函数。界面只依赖这些结果，不自己推断父子和序号关系。
 */

/** 当前会话所属的根会话 ID；`chain` 缺失时回退到自身。 */
export function conversationRootId(
  detail: Pick<ConversationDetail, "id" | "chain"> | null,
  fallbackId?: string,
): string | undefined {
  return detail?.chain[0]?.id ?? detail?.id ?? fallbackId;
}

/** 根详情才写入侧栏；子会话不新增侧栏条目。 */
export function isRootConversation(detail: ConversationDetail): boolean {
  return detail.chain[0]?.id === detail.id;
}

/** 当前层在 `chain` 里的位置；找不到时按最后一项处理。 */
export function chainIndexOf(
  chain: readonly ConversationChainEntry[],
  conversationId: string,
): number {
  const index = chain.findIndex((entry) => entry.id === conversationId);
  return index >= 0 ? index : Math.max(chain.length - 1, 0);
}

/** 当前层上方的祖先，根在前。 */
export function chainAncestors(
  chain: readonly ConversationChainEntry[],
  conversationId: string,
): ConversationChainEntry[] {
  return chain.slice(0, chainIndexOf(chain, conversationId));
}

/**
 * 当前层之下最深的未结束子会话；没有开放后代时为 null。
 *
 * `chain` 是根到最深开放叶的完整路径，当前层之后的所有层都是开放后代，末项即
 * 最深一层。「继续子会话」与结束入口都按它判断，避免逐层点击。
 */
export function openDescendant(
  chain: readonly ConversationChainEntry[],
  conversationId: string,
): ConversationChainEntry | null {
  const index = chainIndexOf(chain, conversationId);
  if (index >= chain.length - 1) return null;
  return chain.at(-1) ?? null;
}

/** 实时轮次使用临时 ID，通过同一次 Run 找到服务端保存的轮次和分叉点。 */
export function anchorForTurn(
  { anchors, turns }: Pick<ConversationDetail, "anchors" | "turns">,
  turn: ConversationTurnState,
): ConversationAnchor | undefined {
  const anchor = anchors.find((entry) => entry.turnId === turn.id);
  const runId = turn.run.runId;
  if (anchor !== undefined || runId === undefined) return anchor;

  const saved = turns.find((entry) => entry.runs.at(-1)?.id === runId);
  if (saved === undefined) return undefined;
  return anchors.find((entry) => entry.turnId === saved.id);
}

/** 按序号找到分叉点；`anchors` 是唯一来源，不猜测原文。 */
export function anchorForSeq(
  anchors: readonly ConversationAnchor[],
  seq: number | null,
): ConversationAnchor | undefined {
  if (seq === null) return undefined;
  return anchors.find((anchor) => anchor.seq === seq);
}

/**
 * 结束窗口的预填内容：最近一次完成的本地回答。只有继承内容时返回空串。
 */
export function latestCompletedAnswer(
  turns: readonly ConversationTurn[],
): string {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]!;
    if (turn.status !== "completed") continue;
    const answer = turn.assistantMessage ?? "";
    if (answer.trim() !== "") return answer;
  }
  return "";
}

export type InheritedEntry = InheritedMessage | (ConversationReturn & { seq: number });

/** 分叉点本身属于继承历史，待排定的回传只属于当前会话。 */
export function splitThreadHistory(
  conversation: Pick<ConversationDetail, "fork" | "inherited" | "returns">,
) {
  const forkSeq = conversation.fork?.forkSeq;
  const inherited: InheritedEntry[] = [...conversation.inherited];
  const localReturns: ConversationReturn[] = [];
  for (const item of conversation.returns) {
    if (forkSeq !== undefined && item.seq !== null && item.seq <= forkSeq) {
      inherited.push({ seq: item.seq, summary: item.summary });
    } else {
      localReturns.push(item);
    }
  }
  inherited.sort((left, right) => left.seq - right.seq);
  return { inherited, localReturns };
}

export type ThreadItem =
  | {
      kind: "turn";
      key: string;
      /** 该轮开场消息序号；本地新开的轮次为最大安全整数，排在已落库内容之后。 */
      seq: number;
      turn: ConversationTurnState;
    }
  | {
      kind: "return";
      key: string;
      seq: number | null;
      item: ConversationReturn;
    };

/**
 * 每轮只渲染一次，按开场序号与回传卡片一起排序。
 * 未落库的轮次跟在已排定内容之后，待排定的回传按原顺序放在最后。
 */
export function buildThreadItems(
  turns: readonly ConversationTurnState[],
  returns: readonly ConversationReturn[],
): ThreadItem[] {
  const items: ThreadItem[] = turns.map((turn) => ({
    kind: "turn",
    key: turn.id,
    seq: turn.openingSeq ?? Number.MAX_SAFE_INTEGER,
    turn,
  }));
  returns.forEach((item, index) => {
    items.push({
      kind: "return",
      key: `return-${item.seq ?? "pending"}-${index}`,
      seq: item.seq,
      item,
    });
  });
  return items.sort((left, right) => {
    if (left.seq === right.seq) return 0;
    if (left.seq === null) return 1;
    if (right.seq === null) return -1;
    return left.seq - right.seq;
  });
}

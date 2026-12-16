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

/**
 * 轮次的排序序号：已落库轮次用开场消息序号；本地刚提交、尚未落库的轮次没有
 * 序号，用最大安全整数排在最后，与「等待中的卡片始终跟在当前轮之后」一致。
 */
export function turnSeq(turn: ConversationTurnState): number {
  return turn.openingSeq ?? Number.MAX_SAFE_INTEGER;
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
 * 把本地轮次和回传卡片按序号归并。
 *
 * 有位置的卡片排在序号小于它的最近一个位置之后：位置包括每轮开场和轮内各次
 * 尝试的起始序号（失败后重试时回传按尝试穿插）。序号为 null 的卡片（父会话
 * 运行中保存的摘要）始终排在最后一个轮次之后。
 */
export function buildThreadItems(
  turns: readonly ConversationTurnState[],
  returns: readonly ConversationReturn[],
): ThreadItem[] {
  const positioned = returns
    .map((item, index) => ({ item, index }))
    .filter((entry): entry is { item: ConversationReturn & { seq: number }; index: number } =>
      entry.item.seq !== null
    )
    .sort((left, right) => left.item.seq - right.item.seq);
  const pending = returns
    .map((item, index) => ({ item, index }))
    .filter((entry) => entry.item.seq === null);

  const items: ThreadItem[] = [];
  let cursor = 0;
  const emitReturnsBefore = (seq: number) => {
    while (cursor < positioned.length && positioned[cursor]!.item.seq < seq) {
      const entry = positioned[cursor]!;
      items.push({
        kind: "return",
        key: `return-${entry.item.seq}-${entry.index}`,
        seq: entry.item.seq,
        item: entry.item,
      });
      cursor += 1;
    }
  };

  const orderedTurns = [...turns].sort(
    (left, right) => turnSeq(left) - turnSeq(right),
  );
  for (const turn of orderedTurns) {
    const seq = turnSeq(turn);
    emitReturnsBefore(seq);
    items.push({
      kind: "turn",
      key: turn.id,
      seq,
      turn,
    });
    // 比本轮开场更靠前的卡片已由上面的 emitReturnsBefore 发出；这里再按每次
    // 尝试的起始序号推进，把落在本轮重试之间的回传排到对应尝试之前。没有新增
    // 转录的重试没有起始序号，不产生位置。
    for (const firstSeq of turn.runFirstSeqs ?? []) {
      if (firstSeq > seq) emitReturnsBefore(firstSeq);
    }
  }
  while (cursor < positioned.length) {
    const entry = positioned[cursor]!;
    items.push({
      kind: "return",
      key: `return-${entry.item.seq}-${entry.index}`,
      seq: entry.item.seq,
      item: entry.item,
    });
    cursor += 1;
  }
  for (const entry of pending) {
    items.push({
      kind: "return",
      key: `return-pending-${entry.index}`,
      seq: null,
      item: entry.item,
    });
  }
  return items;
}

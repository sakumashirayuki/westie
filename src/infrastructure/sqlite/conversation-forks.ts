// conversation_forks 表：父子会话关系、分叉点与回传结果。
//
// 一个会话的可见历史由分段前缀组成：每层只贡献 `(本层 fork_seq, 上界]` 区间内的
// 原始转录和已排定的子会话回传，最后按根到叶拼接。详情读取与模型输入共用这套
// 边界，避免半个轮次的快照把父侧后来的回答带进子会话。

import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { LocalTranscript } from "../../application/conversation-store.js";
import {
  parseTranscriptMessage,
  type TranscriptMessage,
} from "../../transcript.js";
import { ConversationNotFoundError } from "../../domain/conversation.js";
import {
  ConversationClosedError,
  toInheritedMessageView,
  type ConversationAnchorView,
  type ConversationChainEntry,
  type ConversationForkState,
  type ConversationReturnView,
  type InheritedMessageView,
} from "../../domain/conversation-fork.js";
import {
  expectInteger,
  expectNullableInteger,
  expectNullableString,
  expectString,
  type SQLiteRow,
} from "./rows.js";

/** 分段前缀的最大层数；超过说明数据里存在环，按损坏数据处理。 */
export const MAX_CHAIN_DEPTH = 64;

export interface ForkRow {
  readonly id: number;
  readonly childId: string;
  readonly parentId: string;
  readonly forkSeq: number;
  readonly state: ConversationForkState;
  readonly returnSummary: string | null;
  readonly returnSeq: number | null;
}

/** 当前会话作为子节点的关系；根会话返回 null。 */
export function readForkRow(
  database: DatabaseSync,
  childId: string,
): ForkRow | null {
  const row = database.prepare(`
    SELECT
      id,
      child_id,
      parent_id,
      fork_seq,
      state,
      return_summary,
      return_seq
    FROM conversation_forks
    WHERE child_id = $childId
  `).get({ "$childId": childId });
  return row === undefined ? null : mapForkRow(row);
}

export function mapForkRow(row: SQLiteRow): ForkRow {
  return {
    id: expectInteger(row.id, "id"),
    childId: expectString(row.child_id, "child_id"),
    parentId: expectString(row.parent_id, "parent_id"),
    forkSeq: expectInteger(row.fork_seq, "fork_seq"),
    state: expectForkState(row.state),
    returnSummary: expectNullableString(row.return_summary, "return_summary"),
    returnSeq: expectNullableInteger(row.return_seq, "return_seq"),
  };
}

export function expectForkState(
  value: unknown,
): ConversationForkState {
  if (value !== "open" && value !== "returned" && value !== "discarded") {
    throw new Error("SQLite column state has an invalid value.");
  }
  return value;
}

/** 同一父会话最多一个开放子节点，由局部唯一索引保证。 */
export function readOpenChildId(
  database: DatabaseSync,
  parentId: string,
): string | undefined {
  const row = database.prepare(`
    SELECT child_id
    FROM conversation_forks
    WHERE parent_id = $parentId
      AND state = 'open'
  `).get({ "$parentId": parentId });
  return row === undefined ? undefined : expectString(row.child_id, "child_id");
}

/**
 * 已结束的子会话只允许查询跳转结果和重放结束；其余入口（开轮、读附件、改名、
 * 绑定）一律按 410 拒绝。根会话与开放子会话直接放行。
 *
 * 跳转目标沿父链跳过同样已结束的祖先；根已被删除时按 404 处理。
 */
export function assertForkOpen(
  database: DatabaseSync,
  conversationId: string,
): void {
  const fork = readForkRow(database, conversationId);
  if (fork === null || fork.state === "open") return;
  const redirect = readForkRedirect(database, conversationId);
  if (redirect === undefined) {
    throw new ConversationNotFoundError(conversationId);
  }
  throw new ConversationClosedError(
    conversationId,
    fork.state,
    redirect.id,
    redirect.archived,
  );
}

/** 一层在可见历史里的序号区间：下界不含、上界含。 */
export interface VisibleSegment {
  readonly conversationId: string;
  readonly lowerExclusive: number;
  readonly upperInclusive: number;
}

/**
 * 自当前层向上收集分段，再按根到叶返回。根的下界是 −1，叶的上界是无限。
 */
export function readVisibleSegments(
  database: DatabaseSync,
  conversationId: string,
): readonly VisibleSegment[] {
  const layers: VisibleSegment[] = [];
  let currentId = conversationId;
  let upper = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const fork = readForkRow(database, currentId);
    layers.push({
      conversationId: currentId,
      lowerExclusive: fork?.forkSeq ?? -1,
      upperInclusive: upper,
    });
    if (fork === null) break;
    upper = Math.min(upper, fork.forkSeq);
    currentId = fork.parentId;
    if (layers.length >= MAX_CHAIN_DEPTH) {
      throw new Error("Conversation fork chain is too deep or cyclic.");
    }
  }
  return layers.reverse();
}

/** 一段可见历史里的一条记录；`seq` 与转录、回传共用同一序号空间。 */
export interface SegmentEntry {
  readonly seq: number;
  readonly message: TranscriptMessage;
}

// 条目计数和模型转录共用相同的可见范围。
const SEGMENT_MESSAGES_SQL = `
  FROM transcript_messages
  WHERE conversation_id = $conversationId
    AND seq > $lower
    AND seq <= $upper`;

const SEGMENT_RETURNS_SQL = `
  FROM conversation_forks
  WHERE parent_id = $conversationId
    AND state = 'returned'
    AND return_seq IS NOT NULL
    AND return_seq > $lower
    AND return_seq <= $upper`;

function segmentParams(segment: VisibleSegment) {
  return {
    "$conversationId": segment.conversationId,
    "$lower": segment.lowerExclusive,
    "$upper": segment.upperInclusive,
  };
}

function readSegmentMessages(
  database: DatabaseSync,
  segment: VisibleSegment,
): readonly SegmentEntry[] {
  return database.prepare(`
    SELECT seq, message_json ${SEGMENT_MESSAGES_SQL}
  `).all(segmentParams(segment)).map((row) => ({
    seq: expectInteger(row.seq, "seq"),
    message: parseTranscriptMessage(expectString(row.message_json, "message_json")),
  }));
}

function readSegmentEntries(
  database: DatabaseSync,
  segment: VisibleSegment,
): readonly SegmentEntry[] {
  const entries: SegmentEntry[] = [...readSegmentMessages(database, segment)];
  const returns = database.prepare(`
    SELECT return_seq, return_summary ${SEGMENT_RETURNS_SQL}
  `).all(segmentParams(segment));
  for (const row of returns) {
    // 回传在模型输入里就是一条普通 user 消息，只用用户确认的文本。
    entries.push({
      seq: expectInteger(row.return_seq, "return_seq"),
      message: {
        role: "user",
        content: expectString(row.return_summary, "return_summary"),
      },
    });
  }
  return entries.sort((left, right) => left.seq - right.seq);
}

/**
 * 当前会话的可见转录，按序号升序。已排定的回传映射成 user 消息；待定回传不在
 * 范围内。
 */
export function readVisibleTranscript(
  database: DatabaseSync,
  conversationId: string,
): readonly TranscriptMessage[] {
  return readVisibleEntries(database, conversationId)
    .map((entry) => entry.message);
}

function readVisibleEntries(
  database: DatabaseSync,
  conversationId: string,
): readonly SegmentEntry[] {
  const entries: SegmentEntry[] = [];
  for (const segment of readVisibleSegments(database, conversationId)) {
    entries.push(...readSegmentEntries(database, segment));
  }
  return entries;
}

/**
 * 子会话继承的只读前缀：除本层以外的所有可见消息。
 *
 * 继承前缀里的已排定回传不重复放进消息列表：它们已经出现在 `returns` 里，界面按
 * 同位置的「子会话回传」卡片渲染。两处都放会让同一条回传出现两次，并让
 * `fork-anchor-<seq>` 同时挂在继承条目与卡片上，定位分叉点时只能命中第一个。
 */
export function readInheritedMessages(
  database: DatabaseSync,
  conversationId: string,
): readonly InheritedMessageView[] {
  const segments = readVisibleSegments(database, conversationId);
  const inherited: InheritedMessageView[] = [];
  for (const segment of segments.slice(0, -1)) {
    for (const { seq, message } of readSegmentMessages(database, segment)) {
      inherited.push(toInheritedMessageView(seq, message));
    }
  }
  return inherited;
}

/**
 * 可见范围内的回传卡片：继承前缀与本层的已排定回传，末尾追加本层待定回传。
 */
export function readVisibleReturns(
  database: DatabaseSync,
  conversationId: string,
): readonly ConversationReturnView[] {
  const segments = readVisibleSegments(database, conversationId);
  const settled: ConversationReturnView[] = [];
  for (const segment of segments) {
    const rows = database.prepare(`
      SELECT return_seq, return_summary ${SEGMENT_RETURNS_SQL}
      ORDER BY return_seq ASC
    `).all(segmentParams(segment));
    for (const row of rows) {
      settled.push({
        seq: expectInteger(row.return_seq, "return_seq"),
        summary: expectString(row.return_summary, "return_summary"),
      });
    }
  }
  settled.sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));

  const pending = database.prepare(`
    SELECT return_summary
    FROM conversation_forks
    WHERE parent_id = $conversationId
      AND state = 'returned'
      AND return_seq IS NULL
    ORDER BY id ASC
  `).all({ "$conversationId": conversationId }).map((row) => ({
    seq: null,
    summary: expectString(row.return_summary, "return_summary"),
  }));
  return [...settled, ...pending];
}

/** 根到最深开放叶的路径；用于顶部导航、会话树和结束顺序提示。 */
export function readConversationChain(
  database: DatabaseSync,
  conversationId: string,
): readonly ConversationChainEntry[] {
  // 先沿父链找到根，再从根沿开放子节点下到最深的开放叶：这样每个会话只出现
  // 一次，从中间层读取时也不会把当前层再当作子节点追加一遍。
  let rootId = conversationId;
  const visited = new Set<string>();
  for (;;) {
    if (visited.has(rootId)) {
      throw new Error("Conversation fork chain is cyclic.");
    }
    visited.add(rootId);
    if (visited.size > MAX_CHAIN_DEPTH) {
      throw new Error("Conversation fork chain is too deep or cyclic.");
    }
    const fork = readForkRow(database, rootId);
    if (fork === null) break;
    rootId = fork.parentId;
  }

  const chain: ConversationChainEntry[] = [];
  let currentId = rootId;
  let forkSeq: number | null = null;
  for (;;) {
    const row = readConversationTitleRow(database, currentId);
    // 每项记录自己在父会话里的分叉点；根没有父节点，因此为 null。
    chain.push({ id: currentId, title: row.title, forkSeq });
    if (chain.length > MAX_CHAIN_DEPTH) {
      throw new Error("Conversation fork chain is too deep or cyclic.");
    }
    const childId = readOpenChildId(database, currentId);
    if (childId === undefined) break;
    forkSeq = readForkRow(database, childId)?.forkSeq ?? null;
    currentId = childId;
  }
  return chain;
}

function readConversationTitleRow(
  database: DatabaseSync,
  conversationId: string,
): { readonly title: string; readonly archived: boolean } {
  const row = database.prepare(`
    SELECT title, workspace_root, archived
    FROM conversations
    WHERE id = $conversationId
  `).get({ "$conversationId": conversationId });
  if (row === undefined) {
    throw new Error(`Conversation ${conversationId} was not found.`);
  }
  const title = expectNullableString(row.title, "title");
  const workspaceRoot = expectString(row.workspace_root, "workspace_root");
  return {
    title: title ?? (basename(workspaceRoot) || workspaceRoot),
    archived: row.archived === 1,
  };
}

/**
 * 已结束会话的最近可访问上级。沿父链向上跳过同样已结束的祖先；根已被删除时
 * 返回 undefined，调用方按 404 处理。
 */
export function readForkRedirect(
  database: DatabaseSync,
  conversationId: string,
): { readonly id: string; readonly archived: boolean } | undefined {
  let currentId = conversationId;
  const visited = new Set<string>();
  for (;;) {
    if (visited.has(currentId)) return undefined;
    visited.add(currentId);
    const row = database.prepare(`
      SELECT id, archived
      FROM conversations
      WHERE id = $conversationId
    `).get({ "$conversationId": currentId });
    if (row === undefined) return undefined;
    const fork = readForkRow(database, currentId);
    if (fork === null || fork.state === "open") {
      return { id: currentId, archived: row.archived === 1 };
    }
    currentId = fork.parentId;
    if (visited.size >= MAX_CHAIN_DEPTH) return undefined;
  }
}

/**
 * 分叉锚点（anchor）是允许创建子会话的位置，继承范围包含该条消息。
 * 返回消息和它在完整可见历史中的下标，位置不可见或不允许分叉时返回 undefined。
 */
export function readForkAnchor(
  database: DatabaseSync,
  segments: readonly VisibleSegment[],
  forkSeq: number,
): { readonly message: TranscriptMessage; readonly index: number } | undefined {
  if (!Number.isSafeInteger(forkSeq) || forkSeq < 0) return undefined;
  const segmentIndex = segments.findIndex(({ lowerExclusive, upperInclusive }) =>
    forkSeq > lowerExclusive && forkSeq <= upperInclusive
  );
  if (segmentIndex < 0) return undefined;
  const segment = segments[segmentIndex];

  const returned = database.prepare(`
    SELECT return_summary ${SEGMENT_RETURNS_SQL} AND return_seq = $seq
  `).get({ ...segmentParams(segment), "$seq": forkSeq });
  const isSettledReturn = returned !== undefined;
  const forkable =
    isSettledReturn ||
    isTurnOpening(database, segment.conversationId, forkSeq) ||
    isCompletedTurnEnd(database, segment, forkSeq);
  if (!forkable) return undefined;

  const message: TranscriptMessage | undefined = isSettledReturn
    ? { role: "user", content: expectString(returned.return_summary, "return_summary") }
    : readTranscriptMessage(database, segment.conversationId, forkSeq);
  if (message === undefined) return undefined;

  // 分叉点之前的可见条数就是它的数组下标，包含祖先消息和已排定的回传。
  const prefix = segments.slice(0, segmentIndex);
  prefix.push({ ...segment, upperInclusive: forkSeq - 1 });
  return { message, index: countSegmentEntries(database, prefix) };
}

// 用户选中开场后，轮次可能在确认前结束。按 opening_seq 识别开场，排除 steering。
function isTurnOpening(database: DatabaseSync, conversationId: string, seq: number): boolean {
  return database.prepare(`
    SELECT 1 FROM turns WHERE conversation_id = ? AND opening_seq = ?
  `).get(conversationId, seq) !== undefined;
}

function isCompletedTurnEnd(database: DatabaseSync, segment: VisibleSegment, seq: number): boolean {
  const ends = readCompletedTurnEnds(database, [segment], { conversationId: segment.conversationId, seq });
  return ends.some((end) => end.lastSeq === seq);
}

/**
 * 分叉初始标题的来源文本：只取消息自身的文字。纯图片开场与工具消息没有文字，
 * 返回空串，由 `deriveForkTitle` 回退到「子会话」。
 */
export function forkTitleText(message: TranscriptMessage): string {
  if (message.role === "user") return message.content;
  if (message.role === "assistant") return message.content ?? "";
  return "";
}

/** 锚点与历史入口的展示文本；只用于预览，不进入模型请求。 */
export function describeMessageText(message: TranscriptMessage): string {
  if (message.role === "user") {
    if (message.content !== "") return message.content;
    return "attachmentIds" in message ? "[图片附件]" : "（空消息）";
  }
  if (message.role === "assistant") {
    if (message.content !== null) return message.content;
    const names = message.toolCalls.map((call) => call.name).join("、");
    return `[工具调用：${names}]`;
  }
  return "[工具结果]";
}

/** 详情展示和创建分叉共用同一套轮次末尾判定。 */
function readCompletedTurnEnds(
  database: DatabaseSync,
  visible: readonly VisibleSegment[],
  target?: { readonly conversationId: string; readonly seq: number },
) {
  // 只扫可见段所属的会话：这条查询要读全库已完成轮次，不限定范围时成本随库内
  // 会话总量增长，而结果只会用到路径上的几层。
  const scope = visible.map((_, index) => `$conversationId${index}`);
  const scopeParams = Object.fromEntries(
    visible.map((segment, index) => [
      `$conversationId${index}`,
      segment.conversationId,
    ]),
  );
  // 校验单个位置时只查所属轮次，仍保留该轮的全部成功尝试。
  const turnFilter = target === undefined ? "" : `
    AND turns.id = (
      SELECT runs.turn_id FROM transcript_messages AS message
      JOIN runs ON runs.id = message.run_id
      WHERE message.conversation_id = $owner AND message.seq = $seq
    )`;
  const completedTurnEnds = database.prepare(`
    SELECT
      turns.conversation_id AS conversation_id,
      turns.id AS turn_id,
      turns.opening_seq AS opening_seq,
      (
        SELECT MAX(seq) FROM transcript_messages
        WHERE conversation_id = turns.conversation_id
          AND run_id = runs.id
      ) AS last_seq
    FROM turns
    INNER JOIN runs ON runs.turn_id = turns.id
    WHERE runs.status = 'completed'
      AND turns.conversation_id IN (${scope.join(", ")})
    ${turnFilter}
    ORDER BY turns.conversation_id ASC, turns.position ASC, runs.attempt ASC
  `).all(target === undefined ? scopeParams : {
    ...scopeParams, "$owner": target.conversationId, "$seq": target.seq,
  });

  const endsByTurn = new Map<
    string,
    {
      readonly conversationId: string;
      readonly openingSeq: number;
      readonly lastSeq: number;
    }
  >();
  for (const row of completedTurnEnds) {
    const lastSeq = expectNullableInteger(row.last_seq, "last_seq");
    if (lastSeq === null) continue;
    // 同一轮的后一次尝试覆盖前一次，只保留最后一条已完成尝试的末尾。
    endsByTurn.set(expectString(row.turn_id, "turn_id"), {
      conversationId: expectString(row.conversation_id, "conversation_id"),
      openingSeq: expectInteger(row.opening_seq, "opening_seq"),
      lastSeq,
    });
  }
  const ends = [];
  for (const [turnId, end] of endsByTurn) {
    const segment = visible.find((candidate) =>
      candidate.conversationId === end.conversationId
    );
    if (segment === undefined) continue;
    if (end.openingSeq <= segment.lowerExclusive) continue;
    if (end.openingSeq > segment.upperInclusive) continue;
    // 只有整轮都在快照内的轮次才可选，半个轮次的末尾落在范围外。
    if (end.lastSeq > segment.upperInclusive) continue;
    ends.push({ turnId, ...end });
  }
  return ends;
}

/**
 * 可选分叉点：可见范围内每个已完成轮次的最后一条转录，以及已排定的回传，
 * 按序号升序。继承来的完整轮次与回传同样可选，只有当前层的轮次带 `turnId`。
 */
export function readConversationAnchors(
  database: DatabaseSync,
  conversationId: string,
  visible = readVisibleSegments(database, conversationId),
): readonly ConversationAnchorView[] {
  const anchors: ConversationAnchorView[] = [];
  for (const end of readCompletedTurnEnds(database, visible)) {
    const message = readTranscriptMessage(database, end.conversationId, end.lastSeq);
    if (message === undefined) continue;
    anchors.push({
      seq: end.lastSeq,
      text: describeMessageText(message),
      ...(end.conversationId === conversationId ? { turnId: end.turnId } : {}),
    });
  }

  for (const segment of visible) {
    const rows = database.prepare(`
      SELECT return_seq, return_summary ${SEGMENT_RETURNS_SQL}
    `).all(segmentParams(segment));
    for (const row of rows) {
      anchors.push({
        seq: expectInteger(row.return_seq, "return_seq"),
        text: expectString(row.return_summary, "return_summary"),
      });
    }
  }
  return anchors.sort((left, right) => left.seq - right.seq);
}

function readTranscriptMessage(
  database: DatabaseSync,
  conversationId: string,
  seq: number,
): TranscriptMessage | undefined {
  const row = database.prepare(`
    SELECT message_json FROM transcript_messages WHERE conversation_id = ? AND seq = ?
  `).get(conversationId, seq);
  return row === undefined
    ? undefined
    : parseTranscriptMessage(expectString(row.message_json, "message_json"));
}

/** 祖先分段只统计条数，最后一段读取本层消息和已排定的回传。 */
export function readLocalTranscript(
  database: DatabaseSync,
  conversationId: string,
): LocalTranscript {
  const segments = readVisibleSegments(database, conversationId);
  return {
    inheritedCount: countSegmentEntries(database, segments.slice(0, -1)),
    entries: readSegmentEntries(database, segments[segments.length - 1]),
  };
}

export function readVisibleEntryCount(
  database: DatabaseSync,
  conversationId: string,
): number {
  return countSegmentEntries(database, readVisibleSegments(database, conversationId));
}

function countSegmentEntries(
  database: DatabaseSync,
  segments: readonly VisibleSegment[],
): number {
  const count = database.prepare(`
    SELECT (SELECT COUNT(*) ${SEGMENT_MESSAGES_SQL})
         + (SELECT COUNT(*) ${SEGMENT_RETURNS_SQL}) AS entry_count
  `);
  let total = 0;
  for (const segment of segments) {
    const row = count.get(segmentParams(segment));
    total += expectInteger(row?.entry_count, "entry_count");
  }
  return total;
}

/** 序号是否落在某会话的可见范围内。附件读取用它判断轮次是否继承可见。 */
export function isSeqVisible(
  database: DatabaseSync,
  conversationId: string,
  ownerConversationId: string,
  seq: number,
): boolean {
  return readVisibleSegments(database, conversationId).some((segment) =>
    segment.conversationId === ownerConversationId &&
    seq > segment.lowerExclusive &&
    seq <= segment.upperInclusive
  );
}

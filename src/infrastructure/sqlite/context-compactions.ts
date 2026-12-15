// conversation_context_compactions 表：Run 结束时随 transcript 一起落库的压缩摘要。

import type { DatabaseSync } from "node:sqlite";

import {
  MAX_CONTEXT_SUMMARY_BYTES,
  type RunContextCompaction,
} from "../../application/conversation-store.js";
import { expectInteger, expectString } from "./rows.js";

export function validateRunContextCompactions(
  compactions: readonly RunContextCompaction[],
): readonly RunContextCompaction[] {
  let previousCoverage = -1;
  return compactions.map((compaction, index) => {
    if (compaction.position !== index) {
      throw new Error(
        "Context compaction positions must be contiguous from zero.",
      );
    }
    if (
      !Number.isSafeInteger(compaction.coveredThroughSeq) ||
      compaction.coveredThroughSeq <= previousCoverage
    ) {
      throw new Error(
        "Context compaction coverage must strictly increase within the transcript.",
      );
    }
    if (
      compaction.summary.trim() === "" ||
      Buffer.byteLength(compaction.summary, "utf8") > MAX_CONTEXT_SUMMARY_BYTES
    ) {
      throw new Error(
        "Context compaction summary must be non-empty and within the absolute byte bound.",
      );
    }
    if (compaction.createdAt.trim() === "") {
      throw new Error("Context compaction createdAt must not be empty.");
    }
    previousCoverage = compaction.coveredThroughSeq;
    return { ...compaction };
  });
}

/**
 * 写入一批新的压缩记录。
 *
 * `compaction.position` 是当次批次内的位置，由 `ContextCompactor.adopt` 从 0 编排；
 * 持久化位置要接在已有记录之后，因为子会话在创建时已经继承了父会话的摘要。
 * `lastWrittenIndex` 是本轮消息写入后可见数组的最后一个下标，用来确认新切点没有
 * 越过已落库的末尾。
 */
export function insertContextCompactions(
  database: DatabaseSync,
  conversationId: string,
  compactions: readonly RunContextCompaction[],
  lastWrittenIndex: number,
): void {
  if (compactions.length === 0) return;

  // 压缩器在每个 Run 内从 0 编号，落库时接续当前会话的已有记录。
  const row = database.prepare(`
    SELECT COALESCE(MAX(position), -1) + 1 AS next_position
    FROM conversation_context_compactions
    WHERE conversation_id = $conversationId
  `).get({ "$conversationId": conversationId });
  const base = expectInteger(row?.next_position, "next_position");
  const existing = readConversationCompactions(database, conversationId);
  const storedCoverage = existing.at(-1)?.coveredThroughSeq ?? -1;
  const first = compactions[0];
  if (first.coveredThroughSeq <= storedCoverage) {
    throw new Error(
      "Context compaction coverage must exceed the stored coverage.",
    );
  }
  const last = compactions[compactions.length - 1];
  if (last.coveredThroughSeq > lastWrittenIndex) {
    throw new Error(
      "Context compaction coverage must not exceed the written transcript.",
    );
  }

  const insert = database.prepare(`
    INSERT INTO conversation_context_compactions (
      conversation_id,
      position,
      covered_through_seq,
      summary_text,
      created_at
    ) VALUES (
      $conversationId,
      $position,
      $coveredThroughSeq,
      $summaryText,
      $createdAt
    )
  `);
  for (const compaction of compactions) {
    insert.run({
      "$conversationId": conversationId,
      "$position": base + compaction.position,
      "$coveredThroughSeq": compaction.coveredThroughSeq,
      "$summaryText": compaction.summary,
      "$createdAt": compaction.createdAt,
    });
  }
}

export function readConversationCompactions(
  database: DatabaseSync,
  conversationId: string,
): readonly RunContextCompaction[] {
  return database.prepare(`
    SELECT position, covered_through_seq, summary_text, created_at
    FROM conversation_context_compactions
    WHERE conversation_id = $conversationId
    ORDER BY position ASC
  `).all({ "$conversationId": conversationId }).map((row) => ({
    position: expectInteger(row.position, "position"),
    coveredThroughSeq: expectInteger(
      row.covered_through_seq,
      "covered_through_seq",
    ),
    summary: expectString(row.summary_text, "summary_text"),
    createdAt: expectString(row.created_at, "created_at"),
  }));
}

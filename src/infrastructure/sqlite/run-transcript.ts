import type { DatabaseSync } from "node:sqlite";

import { MAX_RUN_TRANSCRIPT_BYTES } from "../../application/conversation-store.js";
import type { SubAgentRunView } from "../../domain/conversation.js";
import { subAgentReportMessage } from "../../sub-agent-report.js";
import { serializeTranscriptMessage, type TranscriptMessage } from "../../transcript.js";
import { nextConversationSeq } from "./conversation-seq.js";
import { expectInteger, expectString } from "./rows.js";

/** 调用方持有写事务。统计只包含本次尝试追加的消息，排除开场消息和其他尝试。 */
export function runTranscriptStats(
  database: DatabaseSync,
  conversationId: string,
  turnId: string,
  runId: string,
) {
  const row = database.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(octet_length(message_json)), 0) AS bytes
    FROM transcript_messages
    WHERE conversation_id = ? AND seq > (SELECT opening_seq FROM turns WHERE id = ?)
      AND run_id = ?
  `).get(conversationId, turnId, runId);
  return { count: expectInteger(row?.count, "count"), bytes: expectInteger(row?.bytes, "bytes") };
}

export function writeRunMessages(
  database: DatabaseSync,
  conversationId: string,
  runId: string,
  messages: readonly TranscriptMessage[],
  replacePartialBatch = false,
): number {
  let nextSeq = nextConversationSeq(database, conversationId);
  if (replacePartialBatch) {
    nextSeq -= 2;
    const removed = database.prepare(`
      DELETE FROM transcript_messages
      WHERE conversation_id = ? AND run_id = ? AND seq >= ?
        AND role IN ('assistant', 'tool')
    `).run(conversationId, runId, nextSeq);
    if (removed.changes !== 2) throw new Error("Missing partial tool batch.");
  }
  const insert = database.prepare(`
    INSERT INTO transcript_messages (conversation_id, seq, run_id, role, message_json)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const message of messages) {
    insert.run(conversationId, nextSeq++, runId, message.role, serializeTranscriptMessage(message));
  }
  return nextSeq;
}

/** 子任务可能在父循环取走报告之前就已提交。恢复时只补交本 Run 缺少的报告。 */
export function recoverRunTranscript(
  database: DatabaseSync,
  conversationId: string,
  turnId: string,
  runId: string,
  children: readonly SubAgentRunView[],
) {
  const stats = runTranscriptStats(database, conversationId, turnId, runId);
  if (children.length === 0) return stats;
  const delivered = new Set(database.prepare(`
    SELECT json_extract(message_json, '$.subAgentRunId') AS child_id
    FROM transcript_messages
    WHERE conversation_id = ? AND seq > (SELECT opening_seq FROM turns WHERE id = ?)
      AND run_id = ? AND role = 'user' AND json_extract(message_json, '$.source') = 'sub_agent'
  `).all(conversationId, turnId, runId).map((row) => expectString(row.child_id, "child_id")));
  const reports: TranscriptMessage[] = [];
  for (const child of children) {
    if (child.status !== "completed" || delivered.has(child.id)) continue;
    const message = subAgentReportMessage({
      runId: child.id,
      toolCallId: child.toolCallId,
      description: child.description,
      status: child.status,
      stopReason: child.stopReason,
      answer: child.finalAnswer,
    });
    const bytes = Buffer.byteLength(serializeTranscriptMessage(message));
    // 单条报告放不下时保留子 Run 原文，不能让恢复失败阻塞整个服务启动。
    if (stats.bytes + bytes > MAX_RUN_TRANSCRIPT_BYTES) continue;
    reports.push(message);
    stats.bytes += bytes;
    stats.count++;
  }
  writeRunMessages(database, conversationId, runId, reports);
  return stats;
}

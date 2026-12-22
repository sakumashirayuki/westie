import type { DatabaseSync } from "node:sqlite";

import { MAX_RUN_TRANSCRIPT_BYTES } from "../../application/conversation-store.js";
import type { SubAgentRunView } from "../../domain/conversation.js";
import { subAgentReportMessage } from "../../sub-agent-report.js";
import {
  nativeToolCallSchema,
  serializeTranscriptMessage,
  toolResultEntrySchema,
  type PendingToolResult,
  type TranscriptMessage,
} from "../../transcript.js";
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
): number {
  let nextSeq = nextConversationSeq(database, conversationId);
  if (messages.length === 0) return nextSeq;
  const insert = database.prepare(`
    INSERT INTO transcript_messages (conversation_id, seq, run_id, role, message_json)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const message of messages) {
    insert.run(conversationId, nextSeq++, runId, message.role, serializeTranscriptMessage(message));
  }
  return nextSeq;
}

const TOOL_BATCH_ENVELOPE_BYTES =
  Buffer.byteLength(JSON.stringify({ role: "assistant", content: null, toolCalls: [] })) +
  Buffer.byteLength(JSON.stringify({ role: "tool", results: [] }));

/** 同一 Run 同时只有一个工具批次。单条结果到达时只写它自己的调用和结果。 */
export function savePendingToolResult(
  database: DatabaseSync,
  runId: string,
  { position, call, result }: PendingToolResult,
): number {
  database.prepare(`
    INSERT INTO pending_tool_results (run_id, position, call_json, result_json)
    VALUES (?, ?, ?, ?)
  `).run(
    runId,
    position,
    JSON.stringify(nativeToolCallSchema.parse(call)),
    JSON.stringify(toolResultEntrySchema.parse({ toolCallId: call.callId, result })),
  );
  // 按最终两条消息的 JSON 字节数检查上限。每增加一项，两个数组各多一个逗号。
  const row = database.prepare(`
    SELECT SUM(octet_length(call_json) + octet_length(result_json)) + 2 * (COUNT(*) - 1) AS bytes
    FROM pending_tool_results WHERE run_id = ?
  `).get(runId);
  return expectInteger(row?.bytes, "bytes") + TOOL_BATCH_ENVELOPE_BYTES;
}

export function readPendingToolBatch(
  database: DatabaseSync,
  runId: string,
): readonly TranscriptMessage[] {
  const rows = database.prepare(`
    SELECT call_json, result_json FROM pending_tool_results
    WHERE run_id = ? ORDER BY position
  `).all(runId);
  if (rows.length === 0) return [];
  return [
    {
      role: "assistant",
      content: null,
      toolCalls: rows.map((row) =>
        nativeToolCallSchema.parse(JSON.parse(expectString(row.call_json, "call_json")))
      ),
    },
    {
      role: "tool",
      results: rows.map((row) =>
        toolResultEntrySchema.parse(JSON.parse(expectString(row.result_json, "result_json")))
      ),
    },
  ];
}

/** 整批提交与删除暂存记录共用事务。异常收尾没有完整批次时，保留已提交的调用对。 */
export function finishToolBatch(
  database: DatabaseSync,
  runId: string,
  messages: readonly TranscriptMessage[],
): readonly TranscriptMessage[] {
  let batch = messages;
  if (messages.length === 0) {
    batch = readPendingToolBatch(database, runId);
  }
  database.prepare("DELETE FROM pending_tool_results WHERE run_id = ?").run(runId);
  return batch;
}

/** 子任务可能在父循环取走报告之前就已提交。恢复时只补交本 Run 缺少的报告。 */
export function recoverRunTranscript(
  database: DatabaseSync,
  conversationId: string,
  turnId: string,
  runId: string,
  children: readonly SubAgentRunView[],
) {
  const batch = finishToolBatch(database, runId, []);
  writeRunMessages(database, conversationId, runId, batch);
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
    if (delivered.has(child.id)) continue;
    const message = subAgentReportMessage({
      runId: child.id,
      toolCallId: child.toolCallId,
      description: child.description,
      status: child.status,
      stopReason: child.stopReason,
      answer: child.finalAnswer,
      ...(child.error === undefined ? {} : { error: child.error }),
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

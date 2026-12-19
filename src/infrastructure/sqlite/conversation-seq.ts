// 会话可见历史的统一序号分配与回传结算。
//
// 一个会话的可见序号来自三处：本层原始转录 `transcript_messages.seq`、本层作为
// 子会话的分叉点 `conversation_forks.fork_seq`、以及子会话回传的
// `conversation_forks.return_seq`。三者共用同一序号空间，因此开轮、收尾和回传
// 结算必须在同一个写事务里取同一个起点。

import type { DatabaseSync } from "node:sqlite";

import { expectInteger } from "./rows.js";

/**
 * 取下一个可用的会话序号。
 *
 * 调用方必须已经处于写事务中，否则并发写入可能拿到同一个序号。
 */
export function nextConversationSeq(
  database: DatabaseSync,
  conversationId: string,
): number {
  const row = database.prepare(`
    SELECT MAX(
      COALESCE(
        (SELECT fork_seq FROM conversation_forks WHERE child_id = $conversationId),
        -1
      ),
      COALESCE(
        (SELECT MAX(seq) FROM transcript_messages
         WHERE conversation_id = $conversationId),
        -1
      ),
      COALESCE(
        (SELECT MAX(return_seq) FROM conversation_forks
         WHERE parent_id = $conversationId),
        -1
      )
    ) + 1 AS next_seq
  `).get({ "$conversationId": conversationId });
  return expectInteger(row?.next_seq, "next_seq");
}

/**
 * 给所有已回传但还没排定位置的子会话按关系 id 连续编号，返回下一个可用序号。
 *
 * 只在 Run 收尾或进程恢复时调用：父侧运行中的回传必须先保持「待定」，否则摘要
 * 会插到本轮回答之前，甚至进入已经开轮、还没读取初始输入的请求。
 */
export function settlePendingReturns(
  database: DatabaseSync,
  conversationId: string,
  startSeq: number,
): number {
  const rows = database.prepare(`
    SELECT id
    FROM conversation_forks
    WHERE parent_id = $conversationId
      AND state = 'returned'
      AND return_seq IS NULL
    ORDER BY id ASC
  `).all({ "$conversationId": conversationId });
  if (rows.length === 0) return startSeq;

  const update = database.prepare(`
    UPDATE conversation_forks
    SET return_seq = $returnSeq
    WHERE id = $id
      AND return_seq IS NULL
  `);
  let seq = startSeq;
  for (const row of rows) {
    update.run({
      "$returnSeq": seq,
      "$id": expectInteger(row.id, "id"),
    });
    seq += 1;
  }
  return seq;
}

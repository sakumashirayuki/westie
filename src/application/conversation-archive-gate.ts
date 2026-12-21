// 归档进行中的根会话门闩。
//
// 归档包含一段不可回滚的目录清理：worktree 删除后会话仍可能被写入。归档从预检到
// 清理与落库期间在进程内标记该根，分叉、开轮、重复归档与删除都在写入前拒绝。
// 门闩由会话服务与 Run 服务共享同一个实例，保证两条写入路径看到同一份状态。

import { ConversationArchivingError } from "../domain/conversation-fork.js";

export class ConversationArchiveGate {
  readonly #archiving = new Set<string>();

  /** 进入归档；同一根已在归档中时抛 `ConversationArchivingError`。 */
  begin(conversationId: string): void {
    if (this.#archiving.has(conversationId)) {
      throw new ConversationArchivingError(conversationId);
    }
    this.#archiving.add(conversationId);
  }

  /** 离开归档；由归档流程在 `finally` 中调用，重复释放不报错。 */
  end(conversationId: string): void {
    this.#archiving.delete(conversationId);
  }

  /** 写入前检查：该根正在归档时抛 `ConversationArchivingError`。 */
  assertOpen(conversationId: string): void {
    if (this.#archiving.has(conversationId)) {
      throw new ConversationArchivingError(conversationId);
    }
  }

  isArchiving(conversationId: string): boolean {
    return this.#archiving.has(conversationId);
  }
}

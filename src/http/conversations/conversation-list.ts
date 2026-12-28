import type { PipeTransform } from "@nestjs/common";
import { z } from "zod";

import {
  InvalidConversationListRequestError,
  MAX_CONVERSATION_LIST_LIMIT,
  type ListConversationsOptions,
} from "../../application/conversation-service.js";
import type { ConversationSummaryView } from "../../domain/conversation.js";

const listQuery = z.strictObject({
  limit: z.string().regex(/^[1-9]\d*$/).transform(Number)
    .pipe(z.int().positive().max(MAX_CONVERSATION_LIST_LIMIT)).optional(),
  archived: z.enum(["true", "false"]).transform(value => value === "true").optional(),
  cursor: z.string().optional(),
});

export class ConversationListPipe implements PipeTransform {
  transform(query: unknown): ListConversationsOptions {
    const result = listQuery.safeParse(query);
    if (!result.success) throw new InvalidConversationListRequestError();
    return result.data;
  }
}

/** 列表只返回用于项目分组和会话摘要展示的数据；详情接口返回完整工作目录状态。 */
export function toConversationListItem(conversation: ConversationSummaryView) {
  return {
    id: conversation.id,
    revision: conversation.revision,
    executionMode: conversation.executionMode,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    workspace: { name: conversation.workspace.name },
    project: conversation.project,
    workspaceKind: conversation.workspaceKind,
    archived: conversation.archived,
  };
}

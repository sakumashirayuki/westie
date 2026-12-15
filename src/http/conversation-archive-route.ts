import type { IncomingMessage, ServerResponse } from "node:http";

import type { ConversationService } from "../application/conversation-service.js";
import {
  ConversationArchivedError,
  ConversationBusyError,
  ConversationWorkspaceSharedError,
} from "../domain/conversation.js";
import {
  ConversationArchivingError,
  ConversationHasOpenChildError,
  ConversationNotRootError,
} from "../domain/conversation-fork.js";
import { writeConversationAccessError } from "./conversation-fork-errors.js";
import { writeHttpError } from "./http-response.js";

export interface ConversationArchiveRouteOptions {
  readonly conversationService: ConversationService;
}

/**
 * `POST /v1/agent/conversations/:id:archive`：归档一个没有活动 Run 的根会话。
 * 归档同时清理该会话创建的 worktree；成功后返回 204。方法与 Origin 由
 * `AgentController` 的 `guardRoute` 统一校验。
 *
 * 归档只接受根会话：子会话返回 409 `CONVERSATION_NOT_ROOT`，还有未结束后代时
 * 返回 409 `CONVERSATION_HAS_OPEN_CHILD`，同一根正在归档时返回 409
 * `CONVERSATION_ARCHIVING`（可重试）。
 */
export class ConversationArchiveRoute {
  constructor(private readonly options: ConversationArchiveRouteOptions) {}

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    conversationId: string,
  ): Promise<void> {
    try {
      await this.options.conversationService.archiveConversation(conversationId);
      response.writeHead(204);
      response.end();
    } catch (error) {
      if (writeConversationAccessError(response, error)) return;
      if (error instanceof ConversationBusyError) {
        writeHttpError(response, {
          status: 409,
          code: "CONVERSATION_BUSY",
          message: "Conversation already has an active run.",
        });
        return;
      }
      if (error instanceof ConversationArchivedError) {
        writeHttpError(response, {
          status: 409,
          code: "CONVERSATION_ARCHIVED",
          message: "Conversation is already archived.",
        });
        return;
      }
      if (error instanceof ConversationNotRootError) {
        writeHttpError(response, {
          status: 409,
          code: "CONVERSATION_NOT_ROOT",
          message: "Only a root conversation can be archived or deleted.",
        });
        return;
      }
      if (error instanceof ConversationHasOpenChildError) {
        writeHttpError(response, {
          status: 409,
          code: "CONVERSATION_HAS_OPEN_CHILD",
          message: "Finish the open child conversation first.",
        });
        return;
      }
      if (error instanceof ConversationArchivingError) {
        writeHttpError(response, {
          status: 409,
          code: "CONVERSATION_ARCHIVING",
          message: "The conversation is being archived.",
          retryable: true,
        });
        return;
      }
      if (error instanceof ConversationWorkspaceSharedError) {
        writeHttpError(response, {
          status: 409,
          code: "CONVERSATION_WORKSPACE_SHARED",
          message: error.message,
        });
        return;
      }
      throw error;
    }
  }
}

import type { IncomingMessage, ServerResponse } from "node:http";

import type { ConversationStore } from "../application/conversation-store.js";
import {
  ConversationNotFoundError,
} from "../domain/conversation.js";
import { writeConversationAccessError } from "./conversation-fork-errors.js";
import {
  writeConversationNotFound,
  writeHttpError,
} from "./http-response.js";

export interface ConversationAttachmentRouteOptions {
  readonly conversationStore: ConversationStore;
}

/**
 * 会话图片原字节读取。会话归属不符、附件越界或不存在都返回 404；归档会话可读取。
 * 已结束的子会话按 410 返回跳转信息。响应不缓存，浏览器用同源请求懒加载。
 */
export class ConversationAttachmentRoute {
  constructor(private readonly options: ConversationAttachmentRouteOptions) {}

  handle(
    response: ServerResponse,
    conversationId: string,
    attachmentId: string,
  ): void {
    let attachment;
    try {
      attachment = this.options.conversationStore.readAttachment(
        conversationId,
        attachmentId,
      );
    } catch (error) {
      if (writeConversationAccessError(response, error)) return;
      if (error instanceof ConversationNotFoundError) {
        writeConversationNotFound(response);
        return;
      }
      throw error;
    }
    if (attachment === undefined) {
      writeHttpError(response, {
        status: 404,
        code: "ATTACHMENT_NOT_FOUND",
        message: "Attachment was not found in this conversation.",
      });
      return;
    }
    response.writeHead(200, {
      "Content-Type": attachment.mediaType,
      "Content-Length": attachment.data.byteLength,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(attachment.data);
  }
}

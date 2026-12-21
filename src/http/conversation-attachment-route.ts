import type { ServerResponse } from "node:http";

import { Inject, Injectable } from "@nestjs/common";

import type { ConversationStore } from "../application/conversation-store.js";

import { writeNotFound, writeHttpError } from "./http-response.js";
import { CONVERSATION_STORE } from "./http.tokens.js";

/**
 * 会话图片原字节读取。会话归属不符、附件越界或不存在都返回 404；归档会话可读取。
 * 已结束的子会话按 410 返回跳转信息。响应不缓存，浏览器用同源请求懒加载。
 */
@Injectable()
export class ConversationAttachmentRoute {
  constructor(
    @Inject(CONVERSATION_STORE) private readonly conversationStore: ConversationStore | undefined,
  ) {}

  handle(
    response: ServerResponse,
    conversationId: string,
    attachmentId: string,
  ): void {
    if (!this.conversationStore) return writeNotFound(response);
    const attachment = this.conversationStore.readAttachment(conversationId, attachmentId);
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

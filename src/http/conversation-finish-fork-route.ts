import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import type { ConversationService } from "../application/conversation-service.js";
import { MAX_CONTEXT_SUMMARY_BYTES } from "../application/conversation-store.js";
import { writeConversationForkError } from "./conversation-fork-errors.js";
import { writeHttpError, writeJson } from "./http-response.js";
import { parseJsonRequest } from "./request-json.js";

/**
 * 结束请求体的字节上限。确认文本上限是 64 KiB，加上 JSON 结构后留一倍余量：
 * 只略超文本上限的请求会进入业务校验，由服务返回
 * `CONVERSATION_RETURN_TOO_LARGE`，前端据此提示缩短草稿。
 */
const MAX_FINISH_FORK_BODY_BYTES = MAX_CONTEXT_SUMMARY_BYTES * 2;

const finishForkRequestSchema = z.strictObject({
  /** 子会话详情版本；不一致说明期间有新消息或新子节点。 */
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  action: z.enum(["return", "discard"]),
  /** 回传文本；丢弃时禁止携带。空白与长度由服务校验。 */
  summary: z.string().optional(),
});

export interface ConversationFinishForkRouteOptions {
  readonly conversationService: ConversationService;
}

/**
 * `POST /v1/agent/conversations/:id:finishFork`：结束子会话。回传把用户确认的
 * 文本送进直接父会话，丢弃不写父侧消息；两者都在同一事务内回收子会话数据并返回
 * 最近可访问上级，供页面跳转。
 */
export class ConversationFinishForkRoute {
  constructor(private readonly options: ConversationFinishForkRouteOptions) {}

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    conversationId: string,
  ): Promise<void> {
    const parsed = await parseJsonRequest(
      request,
      finishForkRequestSchema,
      {
        code: "INVALID_REQUEST",
        message: "Request body does not match the finish-fork schema.",
      },
      { maxBytes: MAX_FINISH_FORK_BODY_BYTES },
    );
    if (!parsed.ok) {
      // 请求体整体超限按回传文本超限处理，前端提示缩短草稿并保留原文。
      if (parsed.error.code === "REQUEST_TOO_LARGE") {
        writeHttpError(response, {
          status: 413,
          code: "CONVERSATION_RETURN_TOO_LARGE",
          message: `The return text exceeds ${MAX_CONTEXT_SUMMARY_BYTES} bytes.`,
        });
        return;
      }
      writeHttpError(response, parsed.error);
      return;
    }
    try {
      const result = this.options.conversationService.finishFork({
        conversationId,
        revision: parsed.data.revision,
        action: parsed.data.action,
        ...(parsed.data.summary === undefined
          ? {}
          : { summary: parsed.data.summary }),
      });
      writeJson(response, 200, result);
    } catch (error) {
      if (writeConversationForkError(response, error)) return;
      throw error;
    }
  }
}

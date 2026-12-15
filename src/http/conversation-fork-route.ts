import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import type { ConversationService } from "../application/conversation-service.js";
import { writeConversationForkError } from "./conversation-fork-errors.js";
import { writeHttpError, writeJson } from "./http-response.js";
import { parseJsonRequest } from "./request-json.js";

const forkRequestSchema = z.strictObject({
  /** 父会话可见历史中包含在快照内的最后一个序号。 */
  forkSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

export interface ConversationForkRouteOptions {
  readonly conversationService: ConversationService;
}

/**
 * `POST /v1/agent/conversations/:id:fork`：从父会话的指定历史位置创建子会话。
 * 成功返回 201 与新会话 ID，调用方随后 GET 子详情。方法与 Origin 由
 * `AgentController` 的 `guardRoute` 统一校验。
 */
export class ConversationForkRoute {
  constructor(private readonly options: ConversationForkRouteOptions) {}

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    parentId: string,
  ): Promise<void> {
    const parsed = await parseJsonRequest(request, forkRequestSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the fork schema.",
    });
    if (!parsed.ok) {
      writeHttpError(response, parsed.error);
      return;
    }
    try {
      const conversationId = this.options.conversationService.createFork(
        parentId,
        parsed.data.forkSeq,
      );
      writeJson(response, 201, { conversationId });
    } catch (error) {
      if (writeConversationForkError(response, error)) return;
      throw error;
    }
  }
}

import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import type { ConversationService } from "../application/conversation-service.js";
import { watchClientDisconnect } from "./client-disconnect.js";
import { writeConversationForkError } from "./conversation-fork-errors.js";
import { writeHttpError, writeJson } from "./http-response.js";
import { parseJsonRequest } from "./request-json.js";

const summaryRequestSchema = z.strictObject({
  /** 子会话详情版本；生成期间有新消息则要求刷新确认。 */
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

export interface ConversationForkSummaryRouteOptions {
  readonly conversationService: ConversationService;
}

/**
 * `POST /v1/agent/conversations/:id:summary`：让模型整理子会话结论，返回可编辑
 * 草稿。预算不足导致历史被裁剪时响应带 `partial: true`。请求处理器把客户端断线信号
 * 传给生成流程，断线后不再等待模型结果。
 */
export class ConversationForkSummaryRoute {
  constructor(private readonly options: ConversationForkSummaryRouteOptions) {}

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    conversationId: string,
  ): Promise<void> {
    const parsed = await parseJsonRequest(request, summaryRequestSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the summary schema.",
    });
    if (!parsed.ok) {
      writeHttpError(response, parsed.error);
      return;
    }
    const watcher = watchClientDisconnect(request, response);
    try {
      const draft = await this.options.conversationService.generateForkSummary(
        conversationId,
        parsed.data.revision,
        { signal: watcher.signal },
      );
      // 客户端已断开：没有可写的响应，结果直接丢弃。
      if (watcher.signal.aborted) return;
      writeJson(response, 200, {
        summary: draft.summary,
        ...(draft.partial === true ? { partial: true } : {}),
      });
    } catch (error) {
      if (watcher.signal.aborted) return;
      if (writeConversationForkError(response, error)) return;
      throw error;
    } finally {
      watcher.release();
    }
  }
}

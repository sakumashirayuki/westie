import type { IncomingMessage, ServerResponse } from "node:http";

import { Inject, Injectable } from "@nestjs/common";

import { ConversationService } from "../application/conversation-service.js";
import type { ConversationView } from "../domain/conversation.js";

import { writeFullAccessRequiresLoopback, writeUntrustedFullAccessOrigin } from "./http-response.js";
import { ALLOWED_ORIGIN, FULL_ACCESS_AVAILABLE } from "./http.tokens.js";
import { evaluateFullAccessRequest } from "./origin-policy.js";

/** 在各操作完成前置校验后，按会话的实际执行模式检查 Full Access。 */
@Injectable()
export class ConversationRunAccess {
  constructor(
    @Inject(ConversationService) private readonly conversations: ConversationService,
    @Inject(ALLOWED_ORIGIN) private readonly allowedOrigin: string | undefined,
    @Inject(FULL_ACCESS_AVAILABLE) private readonly fullAccessAvailable: boolean,
  ) {}

  async getConversation(
    request: IncomingMessage,
    response: ServerResponse,
    conversationId: string,
  ): Promise<ConversationView | undefined> {
    const conversation = await this.conversations.getConversation(conversationId);
    const decision = evaluateFullAccessRequest(
      conversation.executionMode,
      this.fullAccessAvailable,
      request,
      this.allowedOrigin,
    );
    if (decision === "requires_loopback") {
      writeFullAccessRequiresLoopback(response);
      return;
    }
    if (decision === "untrusted_origin") {
      writeUntrustedFullAccessOrigin(response);
      return;
    }
    return conversation;
  }
}

export function findRunStatus(
  conversation: ConversationView,
  runId: string,
): "running" | "completed" | "failed" | "cancelled" | undefined {
  for (const turn of conversation.turns) {
    for (const run of turn.runs) {
      if (run.id === runId) return run.status;
    }
  }
  return undefined;
}

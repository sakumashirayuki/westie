import type { IncomingMessage } from "node:http";

import { Inject, Injectable } from "@nestjs/common";

import { ConversationService } from "../../application/conversation-service.js";
import type { ConversationView } from "../../domain/conversation.js";

import { fullAccessRequiresLoopback, untrustedFullAccessOrigin } from "../shared/http-response.js";
import { ALLOWED_ORIGIN, FULL_ACCESS_AVAILABLE } from "../http.tokens.js";
import { evaluateFullAccessRequest } from "../shared/origin-policy.js";

/** 在各操作完成前置校验后，按会话的实际执行模式检查 Full Access。 */
@Injectable()
export class ConversationRunAccess {
  constructor(
    private readonly conversations: ConversationService,
    @Inject(ALLOWED_ORIGIN) private readonly allowedOrigin: string | undefined,
    @Inject(FULL_ACCESS_AVAILABLE) private readonly fullAccessAvailable: boolean,
  ) {}

  async getConversation(
    request: IncomingMessage,
    conversationId: string,
  ): Promise<ConversationView> {
    const conversation = await this.conversations.getConversation(conversationId);
    const decision = evaluateFullAccessRequest(
      conversation.executionMode,
      this.fullAccessAvailable,
      request,
      this.allowedOrigin,
    );
    if (decision === "requires_loopback") {
      throw fullAccessRequiresLoopback();
    }
    if (decision === "untrusted_origin") {
      throw untrustedFullAccessOrigin();
    }
    return conversation;
  }
}

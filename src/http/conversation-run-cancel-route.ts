import type { IncomingMessage } from "node:http";

import { Inject, Injectable } from "@nestjs/common";

import { RunRegistry } from "../application/run-registry.js";

import {
  findRunStatus,
  ConversationRunAccess,
} from "./conversation-run-access.js";
import { ApiException } from "./http-response.js";

/**
 * 取消 Run：`registry.cancel`，返回 `202 { runId, status: "cancelling" }`。
 * 幂等：已在取消中也返回 202。
 */
@Injectable()
export class ConversationRunCancelRoute {
  constructor(
    @Inject(ConversationRunAccess) private readonly access: ConversationRunAccess,
    @Inject(RunRegistry) private readonly registry: RunRegistry,
  ) {}

  async handle(
    request: IncomingMessage,
    conversationId: string,
    runId: string,
  ): Promise<{ runId: string; status: "cancelling" }> {
    const conversation = await this.access.getConversation(request, conversationId);

    const active = this.registry.getByConversation(
      conversationId,
      runId,
    );
    if (active === undefined) {
      // Run 不在 registry 时，根据会话中的 Run 状态返回 404 或 409。
      const runStatus = findRunStatus(conversation, runId);
      if (runStatus === undefined) {
        throw new ApiException({
          status: 404,
          code: "NOT_FOUND",
          message: "Run was not found in this conversation.",
        });
      }
      if (runStatus === "running") {
        throw new ApiException({
          status: 409,
          code: "RUN_NOT_ACTIVE",
          message: "The run is not active.",
        });
      }
      throw new ApiException({
        status: 409,
        code: "RUN_NOT_ACTIVE",
        message: "The run has already ended.",
      });
    }

    const result = this.registry.cancel(
      runId,
      "Run cancelled by request.",
    );
    if (result === "not_found") {
      throw new ApiException({
        status: 409,
        code: "RUN_NOT_ACTIVE",
        message: "The run has already ended.",
      });
    }
    return { runId, status: "cancelling" };
  }
}

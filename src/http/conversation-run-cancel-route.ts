import type { IncomingMessage, ServerResponse } from "node:http";

import { Inject, Injectable } from "@nestjs/common";

import { RunRegistry } from "../application/run-registry.js";

import {
  findRunStatus,
  ConversationRunAccess,
} from "./conversation-run-access.js";
import { writeHttpError, writeJson } from "./http-response.js";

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
    response: ServerResponse,
    conversationId: string,
    runId: string,
  ): Promise<void> {
    const conversation = await this.access.getConversation(request, response, conversationId);
    if (conversation === undefined) return;

    const active = this.registry.getByConversation(
      conversationId,
      runId,
    );
    if (active === undefined) {
      // Run 不在 registry 时，根据会话中的 Run 状态返回 404 或 409。
      const runStatus = findRunStatus(conversation, runId);
      if (runStatus === undefined) {
        writeHttpError(response, {
          status: 404,
          code: "NOT_FOUND",
          message: "Run was not found in this conversation.",
        });
        return;
      }
      if (runStatus === "running") {
        writeHttpError(response, {
          status: 409,
          code: "RUN_NOT_ACTIVE",
          message: "The run is not active.",
        });
        return;
      }
      writeHttpError(response, {
        status: 409,
        code: "RUN_NOT_ACTIVE",
        message: "The run has already ended.",
      });
      return;
    }

    const result = this.registry.cancel(
      runId,
      "Run cancelled by request.",
    );
    if (result === "not_found") {
      writeHttpError(response, {
        status: 409,
        code: "RUN_NOT_ACTIVE",
        message: "The run has already ended.",
      });
      return;
    }
    writeJson(response, 202, { runId, status: "cancelling" });
  }
}

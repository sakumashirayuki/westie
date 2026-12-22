import type { IncomingMessage } from "node:http";

import { Inject, Injectable } from "@nestjs/common";

import { RunRegistry } from "../application/run-registry.js";

import { ConversationRunAccess } from "./conversation-run-access.js";
import { ApiException } from "./http-response.js";

@Injectable()
export class ConversationSubAgentCancelRoute {
  constructor(
    @Inject(ConversationRunAccess) private readonly access: ConversationRunAccess,
    @Inject(RunRegistry) private readonly registry: RunRegistry,
  ) {}

  async handle(
    request: IncomingMessage,
    conversationId: string,
    parentRunId: string,
    childRunId: string,
  ) {
    const conversation = await this.access.getConversation(request, conversationId);
    const active = this.registry.getByConversation(conversationId, parentRunId);
    if (active !== undefined) {
      const result = this.registry.cancelChild(parentRunId, childRunId);
      if (result !== "not_found") return result;
    }
    const parent = conversation.turns.flatMap((turn) => turn.runs).find((run) => run.id === parentRunId);
    const child = parent?.subAgentRuns.find((run) => run.id === childRunId);
    if (child === undefined) {
      throw new ApiException({
        status: 404,
        code: "SUB_AGENT_NOT_FOUND",
        message: "The sub agent was not found in this run.",
      });
    }
    return { runId: child.id, status: child.status };
  }
}

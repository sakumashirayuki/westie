import type { IncomingMessage, ServerResponse } from "node:http";

import { Inject, Injectable } from "@nestjs/common";

import { RunRegistry } from "../application/run-registry.js";

import { ConversationRunAccess } from "./conversation-run-access.js";
import { writeHttpError, writeJson } from "./http-response.js";

@Injectable()
export class ConversationSubAgentCancelRoute {
  constructor(
    @Inject(ConversationRunAccess) private readonly access: ConversationRunAccess,
    @Inject(RunRegistry) private readonly registry: RunRegistry,
  ) {}

  async handle(request: IncomingMessage, response: ServerResponse, conversationId: string, parentRunId: string, childRunId: string): Promise<void> {
    const conversation = await this.access.getConversation(request, response, conversationId);
    if (conversation === undefined) return;
    const active = this.registry.getByConversation(conversationId, parentRunId);
    if (active !== undefined) {
      const result = this.registry.cancelChild(parentRunId, childRunId);
      if (result !== "not_found") {
        writeJson(response, result.status === "stopping" ? 202 : 200, result);
        return;
      }
    }
    const parent = conversation.turns.flatMap((turn) => turn.runs).find((run) => run.id === parentRunId);
    const child = parent?.subAgentRuns.find((run) => run.id === childRunId);
    if (child === undefined) {
      writeHttpError(response, { status: 404, code: "SUB_AGENT_NOT_FOUND", message: "The sub agent was not found in this run." });
      return;
    }
    const result = { runId: child.id, status: child.status };
    writeJson(response, 200, result);
  }
}

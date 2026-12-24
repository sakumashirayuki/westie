import type { IncomingMessage, ServerResponse } from "node:http";

import { All, Controller, HttpCode, Inject, Param, Post, Req, Res } from "@nestjs/common";

import { z } from "zod";
import type { InteractionBroker } from "../../application/interaction-broker.js";
import { WorkspaceGrantInteractionService } from "../../application/workspace-grant-interaction-service.js";
import { INTERACTION_BROKER } from "../../nest/tokens.js";
import { watchClientDisconnect } from "../shared/client-disconnect.js";
import { ApiException, MethodNotAllowed } from "../shared/http-response.js";
import { parseJsonRequest } from "../shared/request-json.js";
import { TrustedOrigin } from "../shared/trusted-origin.guard.js";

const interactionResponseSchema = z.strictObject({
  response: z.strictObject({
    decision: z.enum(["approve", "deny"]),
  }),
});

@Controller("v1/agent/interactions")
export class InteractionController {
  constructor(
    @Inject(INTERACTION_BROKER) private readonly interactionBroker: InteractionBroker,
    private readonly grants: WorkspaceGrantInteractionService,
  ) {}

  @Post(":interactionId\\:respond")
  @HttpCode(200)
  @TrustedOrigin("This origin cannot answer an interaction.")
  async respond(
    @Req() request: IncomingMessage,
    @Param("interactionId") interactionId: string,
  ) {
    const parsed = await parseJsonRequest(
      request,
      interactionResponseSchema,
      {
        code: "INVALID_INTERACTION_RESPONSE",
        message:
          "Request body does not match the interaction response schema.",
      },
    );
    if (!parsed.ok) {
      throw new ApiException(parsed.error);
    }

    const result = this.interactionBroker.resolve(
      interactionId,
      parsed.data.response,
    );
    switch (result.status) {
      case "accepted":
      case "idempotent":
        return {
          interactionId,
          status: result.status,
        };
      case "conflict":
        throw new ApiException({
          status: 409,
          code: "INTERACTION_RESPONSE_CONFLICT",
          message: "Interaction was already resolved with another response.",
        });
      case "gone":
        throw new ApiException({
          status: 410,
          code: "INTERACTION_GONE",
          message: "Interaction expired or its run has ended.",
        });
      case "not_found":
        throw new ApiException({
          status: 404,
          code: "INTERACTION_NOT_FOUND",
          message: "Interaction was not found.",
        });
      case "invalid_response":
        throw new ApiException({
          status: 422,
          code: "INVALID_INTERACTION_RESPONSE",
          message: "This interaction cannot be approved by this endpoint.",
        });
    }
  }

  @Post(":interactionId\\:select-file")
  @HttpCode(200)
  @TrustedOrigin("This origin cannot select a file.")
  async selectFile(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
    @Param("interactionId") interactionId: string,
  ) {
    const watcher = watchClientDisconnect(request, response);
    try {
      return await this.grants.selectFile(interactionId, watcher.signal);
    } catch (error) {
      if (!watcher.signal.aborted) throw error;
    } finally {
      watcher.release();
    }
  }

  @All([":interactionId\\:respond", ":interactionId\\:select-file"])
  rejectMethod() {
    throw new MethodNotAllowed("POST, OPTIONS");
  }
}

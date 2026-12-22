import { realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";

import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";

import type { InteractionBroker } from "../application/interaction-broker.js";
import type { HostFilePicker } from "../infrastructure/host-file-picker.js";

import { watchClientDisconnect } from "./client-disconnect.js";
import { ApiException, retryableSelectionError } from "./http-response.js";
import { INTERACTION_BROKER, HOST_FILE_PICKER } from "./http.tokens.js";
import { parseJsonRequest } from "./request-json.js";

const interactionResponseSchema = z.strictObject({
  response: z.strictObject({
    decision: z.enum(["approve", "deny"]),
  }),
});

@Injectable()
export class InteractionRoutes {
  constructor(
    @Inject(INTERACTION_BROKER) private readonly interactionBroker: InteractionBroker,
    @Inject(HOST_FILE_PICKER) private readonly hostFilePicker: HostFilePicker | undefined,
  ) {}

  async respondToInteraction(
    request: IncomingMessage,
    interactionId: string,
  ): Promise<{ interactionId: string; status: "accepted" | "idempotent" }> {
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

  async selectFileForInteraction(
    request: IncomingMessage,
    response: ServerResponse,
    interactionId: string,
  ): Promise<{ interactionId: string; status: "accepted" | "idempotent" } | undefined> {
    if (this.hostFilePicker === undefined) {
      throw new ApiException({
        status: 501,
        code: "HOST_FILE_PICKER_UNAVAILABLE",
        message: "The host file picker is unavailable.",
      });
    }

    const inspected = this.interactionBroker.inspect(interactionId);
    if (inspected.status === "not_found") {
      throw new ApiException({
        status: 404,
        code: "INTERACTION_NOT_FOUND",
        message: "Interaction was not found.",
      });
    }
    if (inspected.status === "gone") {
      throw new ApiException({
        status: 410,
        code: "INTERACTION_GONE",
        message: "Interaction expired or its run has ended.",
      });
    }
    if (inspected.interaction.kind !== "workspace_grant") {
      throw new ApiException({
        status: 409,
        code: "INTERACTION_KIND_MISMATCH",
        message: "This interaction does not request file access.",
      });
    }

    const watcher = watchClientDisconnect(request, response);
    try {
      const selection = await this.hostFilePicker.pickFile(
        watcher.signal,
      );
      if (selection.status === "cancelled") {
        throw retryableSelectionError("HOST_FILE_PICKER_CANCELLED", "File selection was cancelled.");
      }

      let selectedPath: string;
      let isFile: boolean;
      try {
        selectedPath = await realpath(selection.path);
        isFile = (await stat(selectedPath)).isFile();
      } catch {
        throw retryableSelectionError("WORKSPACE_GRANT_SELECTION_INVALID", "Selected file is unavailable.");
      }

      if (!isFile) {
        throw retryableSelectionError("WORKSPACE_GRANT_SELECTION_INVALID", "Selected path is not a regular file.");
      }
      if (selectedPath !== inspected.interaction.canonicalPath) {
        throw retryableSelectionError(
          "WORKSPACE_GRANT_SELECTION_MISMATCH",
          "Selected file does not match the requested file.",
        );
      }

      const result = this.interactionBroker.resolve(interactionId, {
        decision: "approve",
        selectedPath,
      });
      if (result.status === "accepted" || result.status === "idempotent") {
        return {
          interactionId,
          status: result.status,
        };
      }
      if (result.status === "gone") {
        throw new ApiException({
          status: 410,
          code: "INTERACTION_GONE",
          message: "Interaction expired or its run has ended.",
        });
      }
      throw new ApiException({
        status: 409,
        code: "INTERACTION_RESPONSE_CONFLICT",
        message: "Interaction could not be resolved.",
      });
    } catch (error) {
      if (watcher.signal.aborted) return;
      if (error instanceof ApiException) throw error;
      throw new ApiException({
        status: 500,
        code: "HOST_FILE_PICKER_FAILED",
        message: "Could not open the host file picker.",
      });
    } finally {
      watcher.release();
    }
  }
}

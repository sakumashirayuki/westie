import type { IncomingMessage } from "node:http";

import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";

import type { ConversationStore } from "../application/conversation-store.js";
import { RunSteeringQueue } from "../application/run-steering-queue.js";
import { SteeringQueueFullError } from "../domain/conversation.js";
import {
  MAX_PENDING_STEERING_MESSAGES,
  MAX_STEERING_MESSAGE_BYTES,
} from "../protocol.js";

import { ConversationRunAccess } from "./conversation-run-access.js";
import { ApiException } from "./http-response.js";
import { CONVERSATION_STORE } from "./http.tokens.js";
import { parseJsonRequest } from "./request-json.js";

const steeringRequestSchema = z.strictObject({
  runId: z.string().min(1),
  input: z.string().trim().min(1),
});

@Injectable()
export class ConversationRunSteerRoute {
  constructor(
    @Inject(ConversationRunAccess) private readonly access: ConversationRunAccess,
    @Inject(CONVERSATION_STORE) private readonly conversationStore: ConversationStore | undefined,
    @Inject(RunSteeringQueue) private readonly steeringQueue: RunSteeringQueue | undefined,
  ) {}

  async handle(
    request: IncomingMessage,
    conversationId: string,
  ): Promise<{ runId: string; seq: number; status: "queued" }> {
    if (
      this.steeringQueue === undefined ||
      this.conversationStore === undefined
    ) {
      throw new ApiException({
        status: 501,
        code: "STEERING_UNAVAILABLE",
        message: "Run steering is unavailable for this server.",
      });
    }

    const parsed = await parseJsonRequest(request, steeringRequestSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the steering schema.",
    });
    if (!parsed.ok) {
      throw new ApiException(parsed.error);
    }
    if (
      Buffer.byteLength(parsed.data.input, "utf8") > MAX_STEERING_MESSAGE_BYTES
    ) {
      throw new ApiException({
        status: 422,
        code: "INVALID_REQUEST",
        message: `Steering message exceeds ${MAX_STEERING_MESSAGE_BYTES} bytes.`,
      });
    }

    const conversation = await this.access.getConversation(request, conversationId);

    if (conversation.archived) {
      throw new ApiException({
        status: 409,
        code: "CONVERSATION_ARCHIVED",
        message: "Conversation is archived.",
      });
    }

    const activeRunId = this.conversationStore.getActiveRunId(conversationId);
    if (activeRunId === undefined) {
      throw new ApiException({
        status: 409,
        code: "CONVERSATION_IDLE",
        message: "This conversation has no active run to steer.",
      });
    }
    if (parsed.data.runId !== activeRunId) {
      throw new ApiException({
        status: 409,
        code: "STEERING_RUN_MISMATCH",
        message: "The supplied runId does not match the active run.",
      });
    }

    try {
      const seq = this.steeringQueue.enqueue(
        activeRunId,
        parsed.data.input,
      );
      return {
        runId: activeRunId,
        seq,
        status: "queued",
      };
    } catch (error) {
      if (error instanceof SteeringQueueFullError) {
        throw new ApiException({
          status: 409,
          code: "STEERING_QUEUE_FULL",
          message:
            `At most ${MAX_PENDING_STEERING_MESSAGES} steering messages may be queued.`,
        });
      }
      throw error;
    }
  }
}

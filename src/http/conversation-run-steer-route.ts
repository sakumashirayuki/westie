import type { IncomingMessage, ServerResponse } from "node:http";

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
import {
  writeHttpError,
  writeJson,
} from "./http-response.js";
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
    response: ServerResponse,
    conversationId: string,
  ): Promise<void> {
    if (
      this.steeringQueue === undefined ||
      this.conversationStore === undefined
    ) {
      writeHttpError(response, {
        status: 501,
        code: "STEERING_UNAVAILABLE",
        message: "Run steering is unavailable for this server.",
      });
      return;
    }

    const parsed = await parseJsonRequest(request, steeringRequestSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the steering schema.",
    });
    if (!parsed.ok) {
      writeHttpError(response, parsed.error);
      return;
    }
    if (
      Buffer.byteLength(parsed.data.input, "utf8") > MAX_STEERING_MESSAGE_BYTES
    ) {
      writeHttpError(response, {
        status: 422,
        code: "INVALID_REQUEST",
        message: `Steering message exceeds ${MAX_STEERING_MESSAGE_BYTES} bytes.`,
      });
      return;
    }

    const conversation = await this.access.getConversation(request, response, conversationId);
    if (conversation === undefined) return;

    if (conversation.archived) {
      writeHttpError(response, {
        status: 409,
        code: "CONVERSATION_ARCHIVED",
        message: "Conversation is archived.",
      });
      return;
    }

    const activeRunId = this.conversationStore.getActiveRunId(conversationId);
    if (activeRunId === undefined) {
      writeHttpError(response, {
        status: 409,
        code: "CONVERSATION_IDLE",
        message: "This conversation has no active run to steer.",
      });
      return;
    }
    if (parsed.data.runId !== activeRunId) {
      writeHttpError(response, {
        status: 409,
        code: "STEERING_RUN_MISMATCH",
        message: "The supplied runId does not match the active run.",
      });
      return;
    }

    try {
      const seq = this.steeringQueue.enqueue(
        activeRunId,
        parsed.data.input,
      );
      writeJson(response, 202, {
        runId: activeRunId,
        seq,
        status: "queued",
      });
    } catch (error) {
      if (error instanceof SteeringQueueFullError) {
        writeHttpError(response, {
          status: 409,
          code: "STEERING_QUEUE_FULL",
          message:
            `At most ${MAX_PENDING_STEERING_MESSAGES} steering messages may be queued.`,
        });
        return;
      }
      throw error;
    }
  }
}

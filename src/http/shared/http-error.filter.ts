import type { IncomingMessage, ServerResponse } from "node:http";

import {
  Catch, ForbiddenException, NotFoundException,
  type ArgumentsHost, type ExceptionFilter,
} from "@nestjs/common";

import { RunControlError } from "../../application/run-control-service.js";
import { RUN_CANCELLED_SHUTDOWN } from "../../application/run-registry.js";
import { WorkspaceGrantInteractionError } from "../../application/workspace-grant-interaction-service.js";
import { MAX_PENDING_STEERING_MESSAGES } from "../../protocol.js";
import { OpenConversationError } from "../../application/conversation-open-service.js";
import {
  InvalidConversationListRequestError, InvalidConversationTitleError,
} from "../../application/conversation-service.js";
import { ConversationWorkspaceSharedError } from "../../domain/conversation.js";

import { writeConversationError } from "../conversations/conversation-errors.js";
import {
  ApiException, type HttpError, MethodNotAllowed, writeHttpError, writeInternalError, writeJson, writeNotFound,
} from "./http-response.js";
import { serveSpaEntry, serveStaticFile } from "./static-files.js";

@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  constructor(private readonly staticDirectory?: string) {}

  async catch(error: unknown, host: ArgumentsHost): Promise<void> {
    const http = host.switchToHttp();
    const response = http.getResponse<ServerResponse>();
    if (response.headersSent) {
      response.end();
      return;
    }
    if (error instanceof ApiException) {
      if (error instanceof MethodNotAllowed) response.setHeader("Allow", error.allow);
      writeJson(response, error.getStatus(), error.getResponse());
      return;
    }
    if (error instanceof RunControlError) {
      const { code } = error;
      const detail = runErrors[code];
      const message = error.reason === "ended" ? "The run has already ended." : detail.message;
      return writeHttpError(response, { code, ...detail, message });
    }
    if (error instanceof WorkspaceGrantInteractionError) {
      const { code } = error;
      const detail = grantErrors[code];
      const message = error.reason === "not_file" ? "Selected path is not a regular file." : detail.message;
      return writeHttpError(response, { code, ...detail, message });
    }
    if (error instanceof ForbiddenException) {
      writeHttpError(response, { status: 403, code: "UNTRUSTED_ORIGIN", message: error.message });
      return;
    }
    if (error instanceof InvalidConversationListRequestError ||
        error instanceof InvalidConversationTitleError) {
      writeHttpError(response, { status: 422, code: "INVALID_REQUEST", message: error.message });
      return;
    }
    if (error instanceof OpenConversationError) {
      writeHttpError(response, {
        status: error.status,
        code: error.code,
        message: error.message,
        retryable: error.retryable || undefined,
      });
      return;
    }
    if (error instanceof ConversationWorkspaceSharedError) {
      writeHttpError(response, { status: 409, code: "CONVERSATION_WORKSPACE_SHARED", message: error.message });
      return;
    }
    if (writeConversationError(response, error)) return;
    if (error instanceof NotFoundException) {
      await this.notFound(http.getRequest<IncomingMessage>(), response);
      return;
    }
    writeInternalError(response);
  }

  private async notFound(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === "GET" && this.staticDirectory !== undefined) {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      if (await serveStaticFile(response, pathname, this.staticDirectory)) return;
      const acceptsHtml = request.headers.accept?.split(",")
        .some(value => value.trim().split(";", 1)[0] === "text/html");
      if (!pathname.startsWith("/v1/") && acceptsHtml &&
          await serveSpaEntry(response, this.staticDirectory)) return;
    }
    writeNotFound(response);
  }
}

const runErrors: Record<RunControlError["code"], Omit<HttpError, "code">> = {
  SERVER_SHUTTING_DOWN: { status: 503, message: RUN_CANCELLED_SHUTDOWN },
  IMAGE_INPUT_UNSUPPORTED: { status: 422, message: "The current model does not support image input." },
  NOT_FOUND: { status: 404, message: "Run was not found in this conversation." },
  RUN_NOT_ACTIVE: { status: 409, message: "The run is not active." },
  SUB_AGENT_NOT_FOUND: { status: 404, message: "The sub agent was not found in this run." },
  STEERING_UNAVAILABLE: { status: 501, message: "Run steering is unavailable for this server." },
  CONVERSATION_ARCHIVED: { status: 409, message: "Conversation is archived." },
  CONVERSATION_IDLE: { status: 409, message: "This conversation has no active run to steer." },
  STEERING_RUN_MISMATCH: { status: 409, message: "The supplied runId does not match the active run." },
  STEERING_QUEUE_FULL: {
    status: 409, message: `At most ${MAX_PENDING_STEERING_MESSAGES} steering messages may be queued.`,
  },
  RUN_STREAM_NOT_REPLAYABLE: { status: 410, message: "The run's event stream cannot be replayed." },
  RUN_STREAM_ENDED: { status: 410, message: "The run has already ended." },
};

const grantErrors: Record<WorkspaceGrantInteractionError["code"], Omit<HttpError, "code">> = {
  HOST_FILE_PICKER_UNAVAILABLE: { status: 501, message: "The host file picker is unavailable." },
  HOST_FILE_PICKER_FAILED: { status: 500, message: "Could not open the host file picker." },
  HOST_FILE_PICKER_CANCELLED: { status: 409, message: "File selection was cancelled.", retryable: true },
  INTERACTION_NOT_FOUND: { status: 404, message: "Interaction was not found." },
  INTERACTION_GONE: { status: 410, message: "Interaction expired or its run has ended." },
  INTERACTION_KIND_MISMATCH: { status: 409, message: "This interaction does not request file access." },
  WORKSPACE_GRANT_SELECTION_INVALID: { status: 409, message: "Selected file is unavailable.", retryable: true },
  WORKSPACE_GRANT_SELECTION_MISMATCH: {
    status: 409, message: "Selected file does not match the requested file.", retryable: true,
  },
  INTERACTION_RESPONSE_CONFLICT: { status: 409, message: "Interaction could not be resolved." },
};

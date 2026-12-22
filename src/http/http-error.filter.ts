import type { IncomingMessage, ServerResponse } from "node:http";

import {
  Catch, ForbiddenException, NotFoundException,
  type ArgumentsHost, type ExceptionFilter,
} from "@nestjs/common";

import { OpenConversationError } from "../application/conversation-open-service.js";
import {
  InvalidConversationListRequestError, InvalidConversationTitleError,
} from "../application/conversation-service.js";
import { ConversationWorkspaceSharedError } from "../domain/conversation.js";

import { writeConversationError } from "./conversation-errors.js";
import {
  ApiException, MethodNotAllowed, writeHttpError, writeInternalError, writeJson, writeNotFound,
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

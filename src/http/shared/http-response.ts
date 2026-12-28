import type { ServerResponse } from "node:http";

import { HttpException } from "@nestjs/common";

export interface HttpError {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
}

export function writeJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(body));
}

function errorBody({ code, message, retryable }: HttpError) {
  return { error: { code, message, retryable } };
}

export class ApiException extends HttpException {
  constructor(error: HttpError, extra?: Record<string, unknown>) {
    super({ ...errorBody(error), ...extra }, error.status);
  }
}

export class MethodNotAllowed extends ApiException {
  constructor(readonly allow: string) {
    super({ status: 405, code: "METHOD_NOT_ALLOWED", message: "Method not allowed." });
  }
}

export function retryableSelectionError(code: string, message: string): ApiException {
  return new ApiException({ status: 409, code, message, retryable: true });
}

export function fullAccessRequiresLoopback(): ApiException {
  return new ApiException({
    status: 403,
    code: "FULL_ACCESS_REQUIRES_LOOPBACK",
    message: "Full Access is available only on a loopback-bound server.",
  });
}

export function untrustedFullAccessOrigin(): ApiException {
  return new ApiException({
    status: 403,
    code: "UNTRUSTED_ORIGIN",
    message: "This origin cannot use Full Access.",
  });
}

export function writeHttpError(
  response: ServerResponse,
  error: HttpError,
): void {
  writeJson(response, error.status, errorBody(error));
}

export function writeConversationNotFound(response: ServerResponse): void {
  writeHttpError(response, {
    status: 404,
    code: "CONVERSATION_NOT_FOUND",
    message: "Conversation not found.",
  });
}

/**
 * 已结束的子会话不再作为会话打开。410 的 `error` 里带结束状态、最近可访问上级和
 * 归档标记，前端据此选择活动或归档路由并提示已回到上级。
 */
export function writeConversationClosed(
  response: ServerResponse,
  closed: {
    readonly state: "returned" | "discarded";
    readonly redirectId: string;
    readonly archived: boolean;
  },
): void {
  writeJson(response, 410, {
    error: {
      code: "CONVERSATION_CLOSED",
      message: `Conversation is already ${closed.state}.`,
      state: closed.state,
      redirectId: closed.redirectId,
      archived: closed.archived,
    },
  });
}

export function writeNotFound(response: ServerResponse): void {
  writeHttpError(response, {
    status: 404,
    code: "NOT_FOUND",
    message: "Route not found.",
  });
}

export function writeInternalError(response: ServerResponse): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  writeHttpError(response, {
    status: 500,
    code: "INTERNAL_ERROR",
    message: "Internal server error.",
  });
}

import type { IncomingMessage, ServerResponse } from "node:http";

import { writeNotFound } from "./http-response.js";
import type { ExecutionMode } from "../../domain/conversation.js";

export type FullAccessRequestDecision =
  | "allowed"
  | "requires_loopback"
  | "untrusted_origin";

export function applyCors(
  request: IncomingMessage,
  response: ServerResponse,
  allowedOrigin: string | undefined,
): void {
  if (
    allowedOrigin !== undefined &&
    request.headers.origin === allowedOrigin
  ) {
    response.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    response.setHeader("Vary", "Origin");
  }
}

export function isTrustedHostActionOrigin(
  request: IncomingMessage,
  allowedOrigin: string | undefined,
): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  if (allowedOrigin !== undefined && origin === allowedOrigin) return true;

  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" &&
      isLoopbackHostname(parsed.hostname) &&
      parsed.host === request.headers.host;
  } catch {
    return false;
  }
}

export function evaluateFullAccessRequest(
  executionMode: ExecutionMode,
  fullAccessAvailable: boolean | undefined,
  request: IncomingMessage,
  allowedOrigin: string | undefined,
): FullAccessRequestDecision {
  if (executionMode !== "full_access") return "allowed";
  if (fullAccessAvailable !== true) return "requires_loopback";
  return isTrustedFullAccessOrigin(request, allowedOrigin)
    ? "allowed"
    : "untrusted_origin";
}

function isTrustedFullAccessOrigin(
  request: IncomingMessage,
  allowedOrigin: string | undefined,
): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" || !isLoopbackHostname(parsed.hostname)) {
      return false;
    }
    if (parsed.host === request.headers.host) return true;
    if (allowedOrigin !== origin) return false;
    const allowed = new URL(allowedOrigin);
    return allowed.protocol === "http:" &&
      isLoopbackHostname(allowed.hostname);
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]";
}

/** 浏览器预检覆盖会话和交互的子路径，包括尚未匹配的资源 ID。 */
function isAgentApiPath(path: string): boolean {
  return path === "/v1/agent/conversations" ||
    path.startsWith("/v1/agent/conversations/") ||
    path === "/v1/agent/conversations:select-workspace" ||
    path === "/v1/agent/conversations:open" ||
    path.startsWith("/v1/agent/interactions/") ||
    path === "/v1/agent/lark/capability" ||
    path === "/v1/agent/projects/worktrees" ||
    path === "/v1/agent/projects/branches" ||
    /^\/v1\/agent\/worktree-operations\/[^/]+$/.test(path) ||
    path === "/v1/agent/runs:watch" ||
    path === "/v1/agent/mcp-config" ||
    path === "/v1/agent/mcp-config:probe";
}

export function corsAndPreflight(allowedOrigin?: string) {
  return (request: IncomingMessage, response: ServerResponse, next: () => void): void => {
    applyCors(request, response, allowedOrigin);
    let path: string;
    try {
      path = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      return writeNotFound(response);
    }
    if (request.method === "OPTIONS" && isAgentApiPath(path)) {
      response.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "600",
      });
      response.end();
      return;
    }
    // NodeRouter 默认忽略末尾斜杠，API 只接受已声明的精确路径。
    if (path.startsWith("/v1/agent/") && path.endsWith("/")) {
      return writeNotFound(response);
    }
    next();
  };
}

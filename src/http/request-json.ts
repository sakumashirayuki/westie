import type { IncomingMessage } from "node:http";

import type { z } from "zod";

import type { HttpError } from "./http-response.js";

/** 服务端常量：非图片 JSON 的序列化字节上限。 */
export const MAX_REQUEST_BYTES = 64 * 1024;

/** 读出的请求体；`parse: false` 表示内容不是合法 JSON，由调用方决定错误响应。 */
export type ReadJsonBody =
  | { readonly ok: true; readonly body: unknown; readonly size: number }
  | { readonly ok: false; readonly error: HttpError };

export type ParsedJsonRequest<T> =
  | { readonly ok: true; readonly data: T; readonly size: number }
  | { readonly ok: false; readonly error: HttpError };

export async function parseJsonRequest<T>(
  request: IncomingMessage,
  schema: z.ZodType<T>,
  invalidRequest: { readonly code: string; readonly message: string },
  options: { readonly maxBytes?: number } = {},
): Promise<ParsedJsonRequest<T>> {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return {
      ok: false,
      error: {
        status: 415,
        code: "UNSUPPORTED_MEDIA_TYPE",
        message: "Content-Type must be application/json.",
      },
    };
  }

  const read = await readJsonBody(request, options.maxBytes);
  if (!read.ok) return { ok: false, error: read.error };
  const body = read.body;

  const parsed = schema.safeParse(body);
  return parsed.success
    ? { ok: true, data: parsed.data, size: read.size }
    : {
        ok: false,
        error: {
          status: 422,
          code: invalidRequest.code,
          message: invalidRequest.message,
        },
      };
}

/**
 * 读取并解析请求体。一个请求体只能读一次，后续校验应使用返回的 `body`。
 */
export async function readJsonBody(
  request: IncomingMessage,
  maxBytes = MAX_REQUEST_BYTES,
): Promise<ReadJsonBody> {
  try {
    return await readJsonStream(request, maxBytes);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof RequestTooLargeError
        ? { status: 413, code: "REQUEST_TOO_LARGE", message: error.message }
        : {
            status: 400,
            code: "INVALID_JSON",
            message: "Request body is not valid JSON.",
          },
    };
  }
}

async function readJsonStream(
  request: IncomingMessage,
  maxBytes: number,
): Promise<Extract<ReadJsonBody, { ok: true }>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) throw new RequestTooLargeError(maxBytes);
    chunks.push(buffer);
  }
  return {
    ok: true,
    body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
    size,
  };
}

class RequestTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes.`);
  }
}

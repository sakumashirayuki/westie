import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import {
  validateAttachments,
  AttachmentValidationError,
} from "../attachments.js";
import type { ConversationStore } from "../application/conversation-store.js";
import type { ConversationService } from "../application/conversation-service.js";
import type { RunRegistry } from "../application/run-registry.js";
import {
  ConversationArchivedError,
  ConversationBusyError,
  ConversationNotFoundError,
  RunAlreadyAcceptedError,
} from "../domain/conversation.js";
import {
  writeConversationNotFound,
  writeFullAccessRequiresLoopback,
  writeHttpError,
  writeJson,
  writeUntrustedFullAccessOrigin,
} from "./http-response.js";
import { evaluateFullAccessRequest } from "./origin-policy.js";
import { parseJsonRequest } from "./request-json.js";
import { watchClientDisconnect } from "./client-disconnect.js";
import { writeSseEvent } from "./sse.js";

/** 图文请求允许的 JSON 上限；Base64 展开后四张 5 MiB 图片约 26.67 MiB。 */
const MAX_RUN_JSON_BYTES = 27 * 1024 * 1024;
/** 移除图片数组和客户端 Run ID 后，非图片 JSON 的序列化字节上限。 */
const MAX_RUN_NON_IMAGE_JSON_BYTES = 64 * 1024;

const attachmentRequestSchema = z.strictObject({
  name: z.string(),
  mediaType: z.string(),
  data: z.string(),
});

const runRequestSchema = z.strictObject({
  input: z.string().trim(),
  runId: z.uuidv4().optional(),
  idempotencyKey: z.string().min(1).max(128)
    .refine((value) => value.trim() !== "", "idempotencyKey must not be blank")
    .optional(),
  attachments: z.array(attachmentRequestSchema).min(1).max(4).optional(),
  maxSteps: z.number().int().positive().max(512).optional(),
}).refine(({ input, runId, idempotencyKey, attachments }) => {
  if (runId !== undefined && idempotencyKey !== undefined) return false;
  if (attachments === undefined) return input.length > 0 && runId === undefined;
  return runId !== undefined || idempotencyKey !== undefined;
});

type ParsedRunRequest = z.infer<typeof runRequestSchema>;

function writeRunAlreadyAccepted(response: ServerResponse, runId?: string): void {
  const error = {
    code: "RUN_ALREADY_ACCEPTED",
    message: "This run has already been accepted.",
  };
  if (runId !== undefined) {
    response.setHeader("X-Run-Id", runId);
    writeJson(response, 409, { error, runId });
    return;
  }
  writeHttpError(response, { status: 409, ...error });
}

export interface ConversationRunSseRouteOptions {
  readonly conversationService: ConversationService;
  /** 缺省时跳过启动前的幂等预检查；事务内的去重仍由存储层保证。 */
  readonly conversationStore?: ConversationStore;
  readonly registry: RunRegistry;
  readonly allowedOrigin?: string;
  readonly fullAccessAvailable?: boolean;
  /** 当前 Provider 与模型是否支持图片输入。 */
  readonly supportsImageInput?: boolean;
}

export class ConversationRunSseRoute {
  constructor(private readonly options: ConversationRunSseRouteOptions) {}

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    conversationId: string,
  ): Promise<void> {
    const parsed = await parseJsonRequest(
      request,
      runRequestSchema,
      {
        code: "INVALID_REQUEST",
        message: "Request body does not match the run schema.",
      },
      { maxBytes: MAX_RUN_JSON_BYTES },
    );
    if (!parsed.ok) {
      writeHttpError(response, parsed.error);
      return;
    }

    const body = parsed.data;
    const nonImageBytes = nonImageJsonBytes(body);
    if (nonImageBytes > MAX_RUN_NON_IMAGE_JSON_BYTES) {
      writeHttpError(response, {
        status: 413,
        code: "REQUEST_TOO_LARGE",
        message:
          `Request body exceeds ${MAX_RUN_NON_IMAGE_JSON_BYTES} bytes ` +
          "excluding image data.",
      });
      return;
    }

    let conversation;
    try {
      conversation = await this.options.conversationService.getConversation(
        conversationId,
      );
    } catch (error) {
      if (error instanceof ConversationNotFoundError) {
        writeConversationNotFound(response);
        return;
      }
      throw error;
    }

    const accessDecision = evaluateFullAccessRequest(
      conversation.executionMode,
      this.options.fullAccessAvailable,
      request,
      this.options.allowedOrigin,
    );
    if (accessDecision === "requires_loopback") {
      writeFullAccessRequiresLoopback(response);
      return;
    }
    if (accessDecision === "untrusted_origin") {
      writeUntrustedFullAccessOrigin(response);
      return;
    }

    if (body.idempotencyKey !== undefined) {
      const existing = this.options.conversationStore?.findIdempotentRun(
        conversationId,
        body.idempotencyKey,
      );
      if (existing !== undefined) {
        writeRunAlreadyAccepted(response, existing);
        return;
      }
    }

    if (body.attachments !== undefined) {
      if (this.options.supportsImageInput !== true) {
        writeHttpError(response, {
          status: 422,
          code: "IMAGE_INPUT_UNSUPPORTED",
          message: "The current model does not support image input.",
        });
        return;
      }
    }

    const runId = body.runId;
    if (
      this.options.conversationStore !== undefined &&
      runId !== undefined && this.options.conversationStore.isRunAccepted(conversationId, runId)
    ) {
      writeRunAlreadyAccepted(response);
      return;
    }

    let startedRunId: string;
    try {
      ({ runId: startedRunId } = this.options.registry.start({
        conversationId,
        input: body.input,
        ...(body.maxSteps === undefined
          ? {}
          : { maxSteps: body.maxSteps }),
        ...(body.attachments === undefined
          ? {}
          : {
              ...(runId === undefined ? {} : { runId }),
              attachments: await validateAttachments(body.attachments),
            }),
        ...(body.idempotencyKey === undefined ? {} : { idempotencyKey: body.idempotencyKey }),
      }));
    } catch (error) {
      if (error instanceof ConversationNotFoundError) {
        writeConversationNotFound(response);
        return;
      }
      if (error instanceof RunAlreadyAcceptedError) {
        writeRunAlreadyAccepted(
          response,
          body.idempotencyKey === undefined ? undefined : error.existingRunId,
        );
        return;
      }
      if (error instanceof AttachmentValidationError) {
        writeHttpError(response, {
          status: 422,
          code: "ATTACHMENT_INVALID",
          message: [
            "One or more attachments are invalid.",
            ...error.issues.map((issue) =>
              `Attachment ${issue.index + 1}: ${issue.reason}`,
            ),
          ].join("\n"),
        });
        return;
      }
      if (error instanceof ConversationBusyError) {
        writeHttpError(response, {
          status: 409,
          code: "CONVERSATION_BUSY",
          message: "Conversation already has an active run.",
        });
        return;
      }
      if (error instanceof ConversationArchivedError) {
        writeHttpError(response, {
          status: 409,
          code: "CONVERSATION_ARCHIVED",
          message: "Conversation is archived.",
        });
        return;
      }
      throw error;
    }

    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Run-Id": startedRunId,
    });
    response.flushHeaders();

    // 从头推送 Run 事件；连接断开时结束订阅，Run 继续执行。
    const watcher = watchClientDisconnect(request, response);
    try {
      const iterable = this.options.registry.subscribe(
        startedRunId,
        0,
        watcher.signal,
      );
      for await (const event of iterable) {
        await writeSseEvent(response, event, watcher.signal, startedRunId);
      }
      if (!response.destroyed) response.end();
    } finally {
      watcher.release();
    }
  }
}

export type { ParsedRunRequest };

function nonImageJsonBytes(body: ParsedRunRequest): number {
  const nonImage = {
    input: body.input,
    ...(body.maxSteps === undefined ? {} : { maxSteps: body.maxSteps }),
  };
  return Buffer.byteLength(JSON.stringify(nonImage), "utf8");
}

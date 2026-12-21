import type { IncomingMessage, ServerResponse } from "node:http";

import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";

import type { ConversationStore } from "../application/conversation-store.js";
import { RunRegistry } from "../application/run-registry.js";
import {
  validateAttachments,
  AttachmentValidationError,
} from "../attachments.js";
import { RunAlreadyAcceptedError } from "../domain/conversation.js";

import { watchClientDisconnect } from "./client-disconnect.js";
import { ConversationRunAccess } from "./conversation-run-access.js";
import {
  writeHttpError,
  writeJson,
} from "./http-response.js";
import { CONVERSATION_STORE, SUPPORTS_IMAGE_INPUT } from "./http.tokens.js";
import { parseJsonRequest } from "./request-json.js";
import { writeSseEvent } from "./sse.js";

/** 图文请求允许的 JSON 上限；Base64 展开后四张 5 MiB 图片约 26.67 MiB。 */
const MAX_RUN_JSON_BYTES = 27 * 1024 * 1024;
/** 文本输入和运行参数的序列化字节上限。 */
const MAX_RUN_NON_IMAGE_JSON_BYTES = 64 * 1024;

const attachmentRequestSchema = z.strictObject({
  name: z.string(),
  mediaType: z.string(),
  data: z.string(),
});

const runRequestSchema = z.strictObject({
  input: z.string().trim(),
  idempotencyKey: z.string().min(1).max(128)
    .refine((value) => value.trim() !== "", "idempotencyKey must not be blank")
    .optional(),
  attachments: z.array(attachmentRequestSchema).min(1).max(4).optional(),
  maxSteps: z.number().int().positive().max(512).optional(),
}).refine(({ input, idempotencyKey, attachments }) =>
  attachments === undefined ? input.length > 0 : idempotencyKey !== undefined,
);

type ParsedRunRequest = z.infer<typeof runRequestSchema>;

function writeRunAlreadyAccepted(response: ServerResponse, runId: string): void {
  const error = {
    code: "RUN_ALREADY_ACCEPTED",
    message: "This run has already been accepted.",
  };
  response.setHeader("X-Run-Id", runId);
  writeJson(response, 409, { error, runId });
}

@Injectable()
export class ConversationRunSseRoute {
  constructor(
    @Inject(ConversationRunAccess) private readonly access: ConversationRunAccess,
    @Inject(RunRegistry) private readonly registry: RunRegistry,
    @Inject(CONVERSATION_STORE) private readonly conversationStore: ConversationStore | undefined,
    @Inject(SUPPORTS_IMAGE_INPUT) private readonly supportsImageInput: boolean,
  ) {}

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

    if (!await this.access.getConversation(request, response, conversationId)) return;

    if (body.idempotencyKey !== undefined) {
      const existing = this.conversationStore?.findIdempotentRun(
        conversationId,
        body.idempotencyKey,
      );
      if (existing !== undefined) {
        writeRunAlreadyAccepted(response, existing);
        return;
      }
    }

    if (body.attachments !== undefined) {
      if (this.supportsImageInput !== true) {
        writeHttpError(response, {
          status: 422,
          code: "IMAGE_INPUT_UNSUPPORTED",
          message: "The current model does not support image input.",
        });
        return;
      }
    }

    let startedRunId: string;
    try {
      ({ runId: startedRunId } = this.registry.start({
        conversationId,
        input: body.input,
        ...(body.maxSteps === undefined
          ? {}
          : { maxSteps: body.maxSteps }),
        ...(body.attachments === undefined
          ? {}
          : { attachments: await validateAttachments(body.attachments) }),
        ...(body.idempotencyKey === undefined ? {} : { idempotencyKey: body.idempotencyKey }),
      }));
    } catch (error) {
      if (error instanceof RunAlreadyAcceptedError) {
        writeRunAlreadyAccepted(response, error.existingRunId);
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
      const iterable = this.registry.subscribe(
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

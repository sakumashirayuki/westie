import type { IncomingMessage, ServerResponse } from "node:http";

import {
  All, Controller, Delete, Get, Head, Inject, Param, Patch, Post, Query, Req, Res,
} from "@nestjs/common";
import { z } from "zod";

import { ConversationService, type ListConversationsOptions } from "../application/conversation-service.js";
import { MAX_CONTEXT_SUMMARY_BYTES } from "../application/conversation-store.js";
import { ConversationArchivedError } from "../domain/conversation.js";
import { LarkBindingStore } from "../infrastructure/sqlite/lark-binding-store.js";

import { watchClientDisconnect } from "./client-disconnect.js";
import { ConversationAttachmentRoute } from "./conversation-attachment-route.js";
import { ConversationListPipe, toConversationListItem } from "./conversation-list.js";
import { writeHttpError, writeJson, writeMethodNotAllowed } from "./http-response.js";
import { SUPPORTS_IMAGE_INPUT } from "./http.tokens.js";
import { RawParam } from "./raw-param.js";
import { parseJsonRequest } from "./request-json.js";
import { TrustedOrigin } from "./trusted-origin.guard.js";

const attachmentPath = ":id/attachments/:attachmentId";
const archivePath = ":id\\:archive";
const forkPath = ":id\\:fork";
const summaryPath = ":id\\:summary";
const finishForkPath = ":id\\:finishFork";
const modifyDenied = "This origin cannot modify a conversation.";

const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const renameSchema = z.strictObject({ title: z.string().nullable() });
const forkSchema = z.strictObject({ forkSeq: revision });
const summarySchema = z.strictObject({ revision });
const finishForkSchema = z.strictObject({
  revision,
  action: z.enum(["return", "discard"]),
  summary: z.string().optional(),
});

@Controller("v1/agent/conversations")
export class ConversationController {
  constructor(
    @Inject(ConversationService) private readonly conversations: ConversationService,
    @Inject(LarkBindingStore) private readonly bindings: LarkBindingStore | undefined,
    @Inject(SUPPORTS_IMAGE_INPUT) private readonly supportsImageInput: boolean,
    @Inject(ConversationAttachmentRoute) private readonly attachments: ConversationAttachmentRoute,
  ) {}

  @Head()
  rejectListHead(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }

  @Get()
  async list(@Query(ConversationListPipe) query: ListConversationsOptions, @Res() response: ServerResponse) {
    const page = await this.conversations.listConversations(query);
    const items = page.items.map(toConversationListItem);
    const bound = this.bindings?.findBoundConversationIds(items.map(item => item.id));
    writeJson(response, 200, {
      items: items.map(item => ({ ...item, larkBound: bound?.has(item.id) ?? false })),
      nextCursor: page.nextCursor,
    });
  }

  @All()
  rejectListMethod(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }

  @Head(attachmentPath)
  rejectAttachmentHead(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }

  @Get(attachmentPath)
  attachment(
    @RawParam("id") id: string,
    @Param("attachmentId") attachmentId: string,
    @Res() response: ServerResponse,
  ) {
    this.attachments.handle(response, id, attachmentId);
  }

  @All(attachmentPath)
  rejectAttachmentMethod(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }

  @Post(archivePath)
  @TrustedOrigin("This origin cannot archive a conversation.")
  async archive(@Param("id") id: string, @Res() response: ServerResponse) {
    try {
      await this.conversations.archiveConversation(id);
    } catch (error) {
      if (!(error instanceof ConversationArchivedError)) throw error;
      return writeHttpError(response, {
        status: 409,
        code: "CONVERSATION_ARCHIVED",
        message: "Conversation is already archived.",
      });
    }
    response.writeHead(204);
    response.end();
  }

  @Post(forkPath)
  @TrustedOrigin("This origin cannot fork a conversation.")
  async fork(@Param("id") id: string, @Req() request: IncomingMessage, @Res() response: ServerResponse) {
    const parsed = await parseJsonRequest(request, forkSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the fork schema.",
    });
    if (!parsed.ok) return writeHttpError(response, parsed.error);
    const conversationId = this.conversations.createFork(id, parsed.data.forkSeq);
    writeJson(response, 201, { conversationId });
  }

  @Post(summaryPath)
  @TrustedOrigin("This origin cannot summarize a conversation.")
  async summary(@Param("id") id: string, @Req() request: IncomingMessage, @Res() response: ServerResponse) {
    const parsed = await parseJsonRequest(request, summarySchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the summary schema.",
    });
    if (!parsed.ok) return writeHttpError(response, parsed.error);
    const watcher = watchClientDisconnect(request, response);
    try {
      const draft = await this.conversations.generateForkSummary(id, parsed.data.revision, {
        signal: watcher.signal,
      });
      if (watcher.signal.aborted) return;
      writeJson(response, 200, {
        summary: draft.summary,
        ...(draft.partial === true ? { partial: true } : {}),
      });
    } catch (error) {
      if (!watcher.signal.aborted) throw error;
    } finally {
      watcher.release();
    }
  }

  @Post(finishForkPath)
  @TrustedOrigin("This origin cannot finish a conversation.")
  async finishFork(@Param("id") id: string, @Req() request: IncomingMessage, @Res() response: ServerResponse) {
    // 为 JSON 结构留出一倍余量，正文上限由服务校验。
    const parsed = await parseJsonRequest(request, finishForkSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the finish-fork schema.",
    }, { maxBytes: MAX_CONTEXT_SUMMARY_BYTES * 2 });
    if (!parsed.ok) {
      if (parsed.error.code === "REQUEST_TOO_LARGE") {
        return writeHttpError(response, {
          status: 413,
          code: "CONVERSATION_RETURN_TOO_LARGE",
          message: `The return text exceeds ${MAX_CONTEXT_SUMMARY_BYTES} bytes.`,
        });
      }
      return writeHttpError(response, parsed.error);
    }
    writeJson(response, 200, this.conversations.finishFork({ conversationId: id, ...parsed.data }));
  }

  @All([archivePath, forkPath, summaryPath, finishForkPath])
  rejectActionMethod(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "POST, OPTIONS");
  }

  @Head(":id")
  rejectItemHead(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, PATCH, DELETE, OPTIONS");
  }

  @Get(":id")
  @TrustedOrigin(modifyDenied)
  async detail(@RawParam("id") id: string, @Res() response: ServerResponse) {
    const conversation = await this.conversations.getConversation(id);
    writeJson(response, 200, {
      ...conversation,
      larkBound: this.bindings?.findByConversationId(id) !== undefined,
      supportsImageInput: this.supportsImageInput,
    });
  }

  @Patch(":id")
  @TrustedOrigin(modifyDenied)
  async rename(@RawParam("id") id: string, @Req() request: IncomingMessage, @Res() response: ServerResponse) {
    const parsed = await parseJsonRequest(request, renameSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the rename schema.",
    });
    if (!parsed.ok) return writeHttpError(response, parsed.error);
    const renamed = await this.conversations.renameConversation(id, parsed.data.title);
    writeJson(response, 200, {
      ...renamed,
      larkBound: this.bindings?.findByConversationId(id) !== undefined,
    });
  }

  @Delete(":id")
  @TrustedOrigin(modifyDenied)
  remove(@RawParam("id") id: string, @Res() response: ServerResponse) {
    this.conversations.deleteConversation(id);
    response.writeHead(204);
    response.end();
  }

  @All(":id")
  rejectItemMethod(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, PATCH, DELETE, OPTIONS");
  }
}

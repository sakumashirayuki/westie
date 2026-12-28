import type { IncomingMessage, ServerResponse } from "node:http";

import {
  All, Controller, Delete, Get, Head, HttpCode, Inject, Param, Patch, Post, Query, Req, Res,
} from "@nestjs/common";
import { z } from "zod";

import { ConversationService, type ListConversationsOptions } from "../../application/conversation-service.js";
import { MAX_CONTEXT_SUMMARY_BYTES } from "../../application/conversation-store.js";
import { ConversationArchivedError } from "../../domain/conversation.js";
import { LarkBindingStore } from "../../infrastructure/sqlite/lark-binding-store.js";

import { watchClientDisconnect } from "../shared/client-disconnect.js";
import type { ConversationStore } from "../../application/conversation-store.js";
import { ConversationListPipe, toConversationListItem } from "./conversation-list.js";
import { ApiException, MethodNotAllowed, writeHttpError, writeNotFound } from "../shared/http-response.js";
import { CONVERSATION_STORE, SUPPORTS_IMAGE_INPUT } from "../../nest/tokens.js";
import { parseJsonRequest } from "../shared/request-json.js";
import { TrustedOrigin } from "../shared/trusted-origin.guard.js";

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
    private readonly conversations: ConversationService,
    @Inject(LarkBindingStore) private readonly bindings: LarkBindingStore | undefined,
    @Inject(SUPPORTS_IMAGE_INPUT) private readonly supportsImageInput: boolean,
    @Inject(CONVERSATION_STORE) private readonly store: ConversationStore | undefined,
  ) {}

  @Get()
  async list(@Query(ConversationListPipe) query: ListConversationsOptions) {
    const page = await this.conversations.listConversations(query);
    const items = page.items.map(toConversationListItem);
    const bound = this.bindings?.findBoundConversationIds(items.map(item => item.id));
    return {
      items: items.map(item => ({ ...item, larkBound: bound?.has(item.id) ?? false })),
      nextCursor: page.nextCursor,
    };
  }

  @All()
  rejectListMethod() {
    throw new MethodNotAllowed("GET, HEAD, OPTIONS");
  }

  @Head(attachmentPath)
  rejectAttachmentHead() {
    throw new MethodNotAllowed("GET, OPTIONS");
  }

  @Get(attachmentPath)
  attachment(
    @Param("id") id: string,
    @Param("attachmentId") attachmentId: string,
    @Res() response: ServerResponse,
  ) {
    if (!this.store) return writeNotFound(response);
    const attachment = this.store.readAttachment(id, attachmentId);
    if (attachment === undefined) {
      writeHttpError(response, {
        status: 404,
        code: "ATTACHMENT_NOT_FOUND",
        message: "Attachment was not found in this conversation.",
      });
      return;
    }
    response.writeHead(200, {
      "Content-Type": attachment.mediaType,
      "Content-Length": attachment.data.byteLength,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(attachment.data);
  }

  @All(attachmentPath)
  rejectAttachmentMethod() {
    throw new MethodNotAllowed("GET, OPTIONS");
  }

  @Post(archivePath)
  @HttpCode(204)
  @TrustedOrigin("This origin cannot archive a conversation.")
  async archive(@Param("id") id: string) {
    try {
      await this.conversations.archiveConversation(id);
    } catch (error) {
      if (!(error instanceof ConversationArchivedError)) throw error;
      throw new ApiException({
        status: 409,
        code: "CONVERSATION_ARCHIVED",
        message: "Conversation is already archived.",
      });
    }
  }

  @Post(forkPath)
  @TrustedOrigin("This origin cannot fork a conversation.")
  async fork(@Param("id") id: string, @Req() request: IncomingMessage) {
    const parsed = await parseJsonRequest(request, forkSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the fork schema.",
    });
    if (!parsed.ok) throw new ApiException(parsed.error);
    const conversationId = this.conversations.createFork(id, parsed.data.forkSeq);
    return { conversationId };
  }

  @Post(summaryPath)
  @HttpCode(200)
  @TrustedOrigin("This origin cannot summarize a conversation.")
  async summary(
    @Param("id") id: string,
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const parsed = await parseJsonRequest(request, summarySchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the summary schema.",
    });
    if (!parsed.ok) throw new ApiException(parsed.error);
    const watcher = watchClientDisconnect(request, response);
    try {
      const draft = await this.conversations.generateForkSummary(id, parsed.data.revision, {
        signal: watcher.signal,
      });
      if (watcher.signal.aborted) return;
      return {
        summary: draft.summary,
        ...(draft.partial === true ? { partial: true } : {}),
      };
    } catch (error) {
      if (!watcher.signal.aborted) throw error;
    } finally {
      watcher.release();
    }
  }

  @Post(finishForkPath)
  @HttpCode(200)
  @TrustedOrigin("This origin cannot finish a conversation.")
  async finishFork(@Param("id") id: string, @Req() request: IncomingMessage) {
    // 为 JSON 结构留出一倍余量，正文上限由服务校验。
    const parsed = await parseJsonRequest(request, finishForkSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the finish-fork schema.",
    }, { maxBytes: MAX_CONTEXT_SUMMARY_BYTES * 2 });
    if (!parsed.ok) {
      if (parsed.error.code === "REQUEST_TOO_LARGE") {
        throw new ApiException({
          status: 413,
          code: "CONVERSATION_RETURN_TOO_LARGE",
          message: `The return text exceeds ${MAX_CONTEXT_SUMMARY_BYTES} bytes.`,
        });
      }
      throw new ApiException(parsed.error);
    }
    return this.conversations.finishFork({ conversationId: id, ...parsed.data });
  }

  @All([archivePath, forkPath, summaryPath, finishForkPath])
  rejectActionMethod() {
    throw new MethodNotAllowed("POST, OPTIONS");
  }

  @Get(":id")
  @TrustedOrigin(modifyDenied)
  async detail(@Param("id") id: string) {
    const conversation = await this.conversations.getConversation(id);
    return {
      ...conversation,
      larkBound: this.bindings?.findByConversationId(id) !== undefined,
      supportsImageInput: this.supportsImageInput,
    };
  }

  @Patch(":id")
  @TrustedOrigin(modifyDenied)
  async rename(@Param("id") id: string, @Req() request: IncomingMessage) {
    const parsed = await parseJsonRequest(request, renameSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the rename schema.",
    });
    if (!parsed.ok) throw new ApiException(parsed.error);
    const renamed = await this.conversations.renameConversation(id, parsed.data.title);
    return {
      ...renamed,
      larkBound: this.bindings?.findByConversationId(id) !== undefined,
    };
  }

  @Delete(":id")
  @HttpCode(204)
  @TrustedOrigin(modifyDenied)
  remove(@Param("id") id: string) {
    this.conversations.deleteConversation(id);
  }

  @All(":id")
  rejectItemMethod() {
    throw new MethodNotAllowed("GET, HEAD, PATCH, DELETE, OPTIONS");
  }
}

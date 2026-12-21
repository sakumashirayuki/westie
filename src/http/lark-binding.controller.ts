import type { ServerResponse } from "node:http";

import { All, Controller, Delete, Get, Head, Inject, Post, Res } from "@nestjs/common";

import { ConversationService } from "../application/conversation-service.js";
import type { LarkBridge } from "../lark/lark-bridge.js";

import { writeHttpError, writeJson, writeMethodNotAllowed } from "./http-response.js";
import { LARK_BINDING } from "./http.tokens.js";
import { RawParam } from "./raw-param.js";
import { TrustedOrigin } from "./trusted-origin.guard.js";

const capability = "lark/capability";
const binding = "conversations/:id/lark-binding";
const code = binding + "/code";

@Controller("v1/agent")
export class LarkBindingController {
  constructor(
    @Inject(ConversationService) private readonly conversations: ConversationService,
    @Inject(LARK_BINDING) private readonly bridge: Pick<LarkBridge, "bindingStore" | "tokenStore" | "enabled"> | undefined,
  ) {}

  @Head([capability, binding])
  rejectHead(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }

  @Get(capability)
  capability(@Res() response: ServerResponse) {
    writeJson(response, 200, { enabled: this.bridge?.enabled ?? false });
  }

  @Get(binding)
  async getBinding(@RawParam("id") id: string, @Res() response: ServerResponse) {
    if (!this.bridge?.enabled) return writeBridgeDisabled(response);
    await this.conversations.getConversation(id);
    const result = this.bridge.bindingStore.findByConversationId(id);
    writeJson(response, 200, result
      ? { bound: true, createdAt: result.createdAt }
      : { bound: false });
  }

  @Delete(binding)
  @TrustedOrigin("This origin cannot unbind a Lark chat.")
  async unbind(@RawParam("id") id: string, @Res() response: ServerResponse) {
    if (!this.bridge?.enabled) return writeBridgeDisabled(response);
    await this.conversations.getConversation(id);
    this.bridge.bindingStore.unbindByConversationId(id);
    writeJson(response, 200, {});
  }

  @Post(code)
  @TrustedOrigin("This origin cannot issue a Lark binding code.")
  async issueCode(@RawParam("id") id: string, @Res() response: ServerResponse) {
    if (!this.bridge?.enabled) return writeBridgeDisabled(response);
    const conversation = await this.conversations.getConversation(id);
    if (conversation.fork !== null) {
      return writeHttpError(response, {
        status: 409,
        code: "CONVERSATION_NOT_ROOT",
        message: "Only a root conversation can be bound to a Lark chat.",
      });
    }
    const { code, expiresAt } = this.bridge.tokenStore.issue(id);
    writeJson(response, 200, { code, expiresAt });
  }

  @All([capability, binding])
  rejectReadMethod(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }

  @All(code)
  rejectCodeMethod(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "POST, OPTIONS");
  }
}

function writeBridgeDisabled(response: ServerResponse): void {
  writeHttpError(response, {
    status: 501,
    code: "LARK_BRIDGE_DISABLED",
    message: "The Lark bridge is not configured.",
  });
}

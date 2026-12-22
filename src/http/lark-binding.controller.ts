import { All, Controller, Delete, Get, HttpCode, Inject, Post } from "@nestjs/common";

import { ConversationService } from "../application/conversation-service.js";
import type { LarkBridge } from "../lark/lark-bridge.js";

import { ApiException, MethodNotAllowed } from "./http-response.js";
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

  @Get(capability)
  capability() {
    return { enabled: this.bridge?.enabled ?? false };
  }

  @Get(binding)
  async getBinding(@RawParam("id") id: string) {
    if (!this.bridge?.enabled) throw bridgeDisabled();
    await this.conversations.getConversation(id);
    const result = this.bridge.bindingStore.findByConversationId(id);
    return result
      ? { bound: true, createdAt: result.createdAt }
      : { bound: false };
  }

  @Delete(binding)
  @TrustedOrigin("This origin cannot unbind a Lark chat.")
  async unbind(@RawParam("id") id: string) {
    if (!this.bridge?.enabled) throw bridgeDisabled();
    await this.conversations.getConversation(id);
    this.bridge.bindingStore.unbindByConversationId(id);
    return {};
  }

  @Post(code)
  @HttpCode(200)
  @TrustedOrigin("This origin cannot issue a Lark binding code.")
  async issueCode(@RawParam("id") id: string) {
    if (!this.bridge?.enabled) throw bridgeDisabled();
    const conversation = await this.conversations.getConversation(id);
    if (conversation.fork !== null) {
      throw new ApiException({
        status: 409,
        code: "CONVERSATION_NOT_ROOT",
        message: "Only a root conversation can be bound to a Lark chat.",
      });
    }
    const { code, expiresAt } = this.bridge.tokenStore.issue(id);
    return { code, expiresAt };
  }

  @All([capability, binding])
  rejectReadMethod() {
    throw new MethodNotAllowed("GET, HEAD, OPTIONS");
  }

  @All(code)
  rejectCodeMethod() {
    throw new MethodNotAllowed("POST, OPTIONS");
  }
}

function bridgeDisabled(): ApiException {
  return new ApiException({
    status: 501,
    code: "LARK_BRIDGE_DISABLED",
    message: "The Lark bridge is not configured.",
  });
}

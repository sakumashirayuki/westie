import type { IncomingMessage, ServerResponse } from "node:http";

import type { ConversationService } from "../application/conversation-service.js";
import type { LarkBindingTokenStore } from "../application/lark-binding-token-store.js";
import type { LarkBindingStore } from "../infrastructure/sqlite/lark-binding-store.js";
import { writeConversationAccessError } from "./conversation-fork-errors.js";
import {
  writeConversationNotFound,
  writeHttpError,
  writeJson,
} from "./http-response.js";
import { defineRoute, type RouteContext, type RouteHandler } from "./route.js";

export interface LarkBindingRoutesOptions {
  readonly bindingStore: LarkBindingStore;
  readonly tokenStore: LarkBindingTokenStore;
  readonly conversationService: ConversationService;
  /** 桥接是否已配置凭证；未配置时变更接口返回 501。 */
  readonly bridgeEnabled: boolean;
  readonly allowedOrigin?: string;
}

/**
 * 网页使用的飞书绑定接口：能力查询、绑定码签发、绑定状态查询与解绑。
 *
 * - `GET /lark/capability` 只返回是否配置了凭证，不返回任何密钥；为假时前端不
 *   显示绑定入口。
 * - 签发绑定码是变更操作（trusted Origin）；重复调用会作废旧码。
 * - 所有写入以数据库约束为最终裁决，返回结果与前端展示一致。
 */
export class LarkBindingRoutes {
  private readonly options: LarkBindingRoutesOptions;
  readonly capability: RouteHandler;
  readonly issueCode: RouteHandler;
  readonly getBinding: RouteHandler;
  readonly unbind: RouteHandler;

  constructor(options: LarkBindingRoutesOptions) {
    this.options = options;
    // 与 AgentController 同一套 context 构造：未配置 allowedOrigin 时保持空 context。
    // 路由必须在构造函数体内创建：实例字段初始化器先于参数属性赋值执行，在初始化器
    // 里读取 this.options 会拿到 undefined（useDefineForClassFields 语义）。
    const routeContext: RouteContext =
      options.allowedOrigin === undefined
        ? {}
        : { allowedOrigin: options.allowedOrigin };

    this.capability = defineRoute(
      {
        methods: ["GET"],
        origin: "public",
        denyMessage: "This origin cannot query Lark capability.",
        handle: ({ response }) =>
          writeJson(response, 200, { enabled: this.options.bridgeEnabled }),
      },
      routeContext,
    );

    this.issueCode = defineRoute(
      {
        methods: ["POST"],
        origin: "trusted",
        denyMessage: "This origin cannot issue a Lark binding code.",
        handle: ({ request, response }) => this.#issueCode(request, response),
      },
      routeContext,
    );

    this.getBinding = defineRoute(
      {
        methods: ["GET"],
        origin: "public",
        denyMessage: "This origin cannot read a Lark binding.",
        handle: ({ request, response }) => this.#getBinding(request, response),
      },
      routeContext,
    );

    this.unbind = defineRoute(
      {
        methods: ["DELETE"],
        origin: "trusted",
        denyMessage: "This origin cannot unbind a Lark chat.",
        handle: ({ request, response }) => this.#unbind(request, response),
      },
      routeContext,
    );
  }

  async #issueCode(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const conversationId = readConversationId(request.url);
    if (conversationId === undefined) {
      writeConversationNotFound(response);
      return;
    }
    if (!this.options.bridgeEnabled) {
      writeBridgeDisabled(response);
      return;
    }
    try {
      const conversation = await this.options.conversationService.getConversation(conversationId);
      if (conversation.fork !== null) {
        writeHttpError(response, {
          status: 409,
          code: "CONVERSATION_NOT_ROOT",
          message: "Only a root conversation can be bound to a Lark chat.",
        });
        return;
      }
    } catch (error) {
      if (writeConversationAccessError(response, error)) return;
      throw error;
    }
    const issued = this.options.tokenStore.issue(conversationId);
    writeJson(response, 200, {
      code: issued.code,
      expiresAt: issued.expiresAt,
    });
  }

  async #getBinding(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const conversationId = readConversationId(request.url);
    if (conversationId === undefined) {
      writeConversationNotFound(response);
      return;
    }
    if (!this.options.bridgeEnabled) {
      writeBridgeDisabled(response);
      return;
    }
    if (!(await this.#isAccessible(conversationId, response))) return;
    const binding = this.options.bindingStore.findByConversationId(conversationId);
    if (binding === undefined) {
      writeJson(response, 200, { bound: false });
      return;
    }
    writeJson(response, 200, { bound: true, createdAt: binding.createdAt });
  }

  async #unbind(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const conversationId = readConversationId(request.url);
    if (conversationId === undefined) {
      writeConversationNotFound(response);
      return;
    }
    if (!this.options.bridgeEnabled) {
      writeBridgeDisabled(response);
      return;
    }
    if (!(await this.#isAccessible(conversationId, response))) return;
    this.options.bindingStore.unbindByConversationId(conversationId);
    writeJson(response, 200, {});
  }

  /**
   * 查询与解绑保留对存量绑定的访问。会话不存在时返回 404，子会话已结束时返回 410。
   */
  async #isAccessible(
    conversationId: string,
    response: ServerResponse,
  ): Promise<boolean> {
    try {
      await this.options.conversationService.getConversation(conversationId);
      return true;
    } catch (error) {
      if (writeConversationAccessError(response, error)) return false;
      throw error;
    }
  }
}

export function writeBridgeDisabled(response: ServerResponse): void {
  writeHttpError(response, {
    status: 501,
    code: "LARK_BRIDGE_DISABLED",
    message: "The Lark bridge is not configured.",
  });
}

function readConversationId(url: string | undefined): string | undefined {
  const match = /^\/v1\/agent\/conversations\/([^/]+)\/lark-binding/.exec(
    new URL(url ?? "/", "http://localhost").pathname,
  );
  return match?.[1];
}
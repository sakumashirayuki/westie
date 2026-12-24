import { Module } from "@nestjs/common";
import { NodeAdapter } from "@nestjs/platform-node";
import { Test } from "@nestjs/testing";

import { ConversationOpenService } from "../../src/application/conversation-open-service.js";
import { ConversationService } from "../../src/application/conversation-service.js";
import type { ConversationStore } from "../../src/application/conversation-store.js";
import type { InteractionBroker } from "../../src/application/interaction-broker.js";
import { RunControlService } from "../../src/application/run-control-service.js";
import { RunRegistry } from "../../src/application/run-registry.js";
import { RunSteeringQueue } from "../../src/application/run-steering-queue.js";
import { WorkspaceGrantInteractionService } from "../../src/application/workspace-grant-interaction-service.js";
import { WorkspaceService } from "../../src/application/workspace-service.js";
import { HttpModule } from "../../src/http/http.module.js";
import { ALLOWED_ORIGIN, FULL_ACCESS_AVAILABLE, MCP_CONFIG } from "../../src/http/http.tokens.js";
import type { McpConfigOptions } from "../../src/http/mcp/mcp-config.controller.js";
import type { HostFilePicker } from "../../src/infrastructure/host-file-picker.js";
import { LarkBindingStore } from "../../src/infrastructure/sqlite/lark-binding-store.js";
import type { LarkBridge } from "../../src/lark/lark-bridge.js";
import { ConversationModule } from "../../src/nest/conversation.module.js";
import { InfrastructureModule } from "../../src/nest/infrastructure.module.js";
import { LarkModule } from "../../src/nest/lark.module.js";
import { RunModule } from "../../src/nest/run.module.js";
import { ServerResourceCleanup } from "../../src/nest/server-resource-cleanup.js";
import { CONVERSATION_STORE, HOST_FILE_PICKER, INTERACTION_BROKER, LARK_BINDING, SUPPORTS_IMAGE_INPUT } from "../../src/nest/tokens.js";
import { configureAgentHttp } from "../../src/server.js";

interface HttpTestOptions {
  readonly conversationService: ConversationService;
  readonly conversationStore?: ConversationStore;
  readonly registry: RunRegistry;
  readonly steeringQueue?: RunSteeringQueue;
  readonly interactionBroker: InteractionBroker;
  readonly hostFilePicker?: HostFilePicker;
  readonly supportsImageInput?: boolean;
  readonly fullAccessAvailable?: boolean;
  readonly allowedOrigin?: string;
  readonly staticDirectory?: string;
  readonly mcpConfig?: McpConfigOptions;
  readonly workspaceService?: WorkspaceService;
  readonly conversationOpenService?: ConversationOpenService;
  readonly lark?: Pick<LarkBridge, "bindingStore" | "tokenStore" | "enabled">;
}

export async function createTestServer(options: HttpTestOptions) {
  const cleanup = new ServerResourceCleanup();
  const supportsImages = options.supportsImageInput ?? false;
  const providers = [
    { provide: CONVERSATION_STORE, useValue: options.conversationStore },
    { provide: SUPPORTS_IMAGE_INPUT, useValue: supportsImages },
    { provide: INTERACTION_BROKER, useValue: options.interactionBroker },
    { provide: ConversationService, useValue: options.conversationService },
    { provide: WorkspaceService, useValue: options.workspaceService },
    { provide: ConversationOpenService, useValue: options.conversationOpenService },
    { provide: RunRegistry, useValue: options.registry },
    { provide: ServerResourceCleanup, useValue: cleanup },
    { provide: RunSteeringQueue, useValue: options.steeringQueue },
    { provide: HOST_FILE_PICKER, useValue: options.hostFilePicker },
    { provide: LarkBindingStore, useValue: options.lark?.bindingStore },
    { provide: LARK_BINDING, useValue: options.lark },
  ];
  @Module({
    providers: [...providers, RunControlService, WorkspaceGrantInteractionService],
    exports: [...providers.map(provider => provider.provide), RunControlService, WorkspaceGrantInteractionService],
  })
  class TestServices {}

  const moduleRef = await Test.createTestingModule({ imports: [HttpModule] })
    .overrideModule(InfrastructureModule).useModule(TestServices)
    .overrideModule(ConversationModule).useModule(TestServices)
    .overrideModule(RunModule).useModule(TestServices)
    .overrideModule(LarkModule).useModule(TestServices)
    .overrideProvider(ALLOWED_ORIGIN).useValue(options.allowedOrigin)
    .overrideProvider(FULL_ACCESS_AVAILABLE).useValue(options.fullAccessAvailable ?? false)
    .overrideProvider(MCP_CONFIG).useValue(options.mcpConfig)
    .compile();
  const adapter = new NodeAdapter();
  const app = moduleRef.createNestApplication(adapter, { bodyParser: false });
  try {
    const server = configureAgentHttp(app, adapter, options, () => cleanup.isClosing);
    await app.init();
    server.once("close", () => app.close());
    return server;
  } catch (error) {
    await app.close();
    throw error;
  }
}

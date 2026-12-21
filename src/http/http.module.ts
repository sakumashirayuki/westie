import { Module, type DynamicModule } from "@nestjs/common";

import { ConversationOpenService } from "../application/conversation-open-service.js";
import { ConversationService } from "../application/conversation-service.js";
import type { ConversationStore } from "../application/conversation-store.js";
import type { InteractionBroker } from "../application/interaction-broker.js";
import { RunRegistry } from "../application/run-registry.js";
import { RunSteeringQueue } from "../application/run-steering-queue.js";
import type { HostFilePicker } from "../infrastructure/host-file-picker.js";
import { LarkBindingStore } from "../infrastructure/sqlite/lark-binding-store.js";
import type { LarkBridge } from "../lark/lark-bridge.js";

import { ConversationAttachmentRoute } from "./conversation-attachment-route.js";
import { ConversationRunAccess } from "./conversation-run-access.js";
import { ConversationRunCancelRoute } from "./conversation-run-cancel-route.js";
import { ConversationRunEventsRoute } from "./conversation-run-events-route.js";
import { ConversationRunSseRoute } from "./conversation-run-sse-route.js";
import { ConversationRunSteerRoute } from "./conversation-run-steer-route.js";
import { ConversationSubAgentCancelRoute } from "./conversation-sub-agent-cancel-route.js";
import { ConversationController } from "./conversation.controller.js";
import {
  ALLOWED_ORIGIN, CONVERSATION_STORE, FULL_ACCESS_AVAILABLE, HOST_FILE_PICKER,
  INTERACTION_BROKER, LARK_BINDING, MCP_CONFIG, SUPPORTS_IMAGE_INPUT, WORKSPACE_SELECTION,
} from "./http.tokens.js";
import { InteractionRoutes } from "./interaction-routes.js";
import { InteractionController } from "./interaction.controller.js";
import { LarkBindingController } from "./lark-binding.controller.js";
import { McpConfigController, type McpConfigOptions } from "./mcp-config.controller.js";
import { ProjectWorkspaceRoutes } from "./project-workspace-routes.js";
import { RunActivityRoute } from "./run-activity-route.js";
import { RunController } from "./run.controller.js";
import { WorkspaceProjectsRoutes, type WorkspaceSelection } from "./workspace-projects-route.js";
import { WorkspaceController } from "./workspace.controller.js";

export interface HttpDependencies {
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
  readonly workspaceSelection?: WorkspaceSelection;
  readonly conversationOpenService?: ConversationOpenService;
  readonly lark?: Pick<LarkBridge, "bindingStore" | "tokenStore" | "enabled">;
}

@Module({
  controllers: [
    ConversationController, WorkspaceController, LarkBindingController,
    McpConfigController, InteractionController, RunController,
  ],
  providers: [
    ConversationAttachmentRoute, WorkspaceProjectsRoutes, ProjectWorkspaceRoutes,
    InteractionRoutes, ConversationRunAccess, RunActivityRoute,
    ConversationRunSseRoute, ConversationRunEventsRoute, ConversationRunSteerRoute,
    ConversationRunCancelRoute, ConversationSubAgentCancelRoute,
  ],
})
export class HttpModule {
  static register(options: HttpDependencies): DynamicModule {
    const { conversationStore, lark } = options;
    return {
      module: HttpModule,
      providers: [
        { provide: ALLOWED_ORIGIN, useValue: options.allowedOrigin },
        { provide: SUPPORTS_IMAGE_INPUT, useValue: options.supportsImageInput ?? false },
        { provide: ConversationService, useValue: options.conversationService },
        { provide: ConversationOpenService, useValue: options.conversationOpenService },
        { provide: WORKSPACE_SELECTION, useValue: options.workspaceSelection },
        { provide: CONVERSATION_STORE, useValue: conversationStore },
        { provide: FULL_ACCESS_AVAILABLE, useValue: options.fullAccessAvailable ?? false },
        { provide: RunRegistry, useValue: options.registry },
        { provide: RunSteeringQueue, useValue: options.steeringQueue },
        { provide: INTERACTION_BROKER, useValue: options.interactionBroker },
        { provide: HOST_FILE_PICKER, useValue: options.hostFilePicker },
        { provide: LarkBindingStore, useValue: lark?.bindingStore },
        { provide: LARK_BINDING, useValue: lark },
        { provide: MCP_CONFIG, useValue: options.mcpConfig },
      ],
    };
  }
}

import { homedir } from "node:os";
import { Module } from "@nestjs/common";

import { probeMcpServer } from "../mcp/probe.js";
import { ConversationModule } from "../nest/conversation.module.js";
import { InfrastructureModule } from "../nest/infrastructure.module.js";
import { LarkModule } from "../nest/lark.module.js";
import { RunModule } from "../nest/run.module.js";
import { SERVER_CONFIG } from "../nest/tokens.js";
import { isLoopbackBindHost, type AgentServerConfig } from "../server-config.js";
import { ConversationController } from "./conversations/conversation.controller.js";
import { ALLOWED_ORIGIN, FULL_ACCESS_AVAILABLE, MCP_CONFIG } from "./http.tokens.js";
import { InteractionController } from "./interactions/interaction.controller.js";
import { LarkBindingController } from "./lark/lark-binding.controller.js";
import { McpConfigController } from "./mcp/mcp-config.controller.js";
import { ConversationRunAccess } from "./runs/conversation-run-access.js";
import { RunActivityHandler } from "./runs/run-activity-handler.js";
import { RunEventsHandler } from "./runs/run-events-handler.js";
import { RunStreamHandler } from "./runs/run-stream-handler.js";
import { RunController } from "./runs/run.controller.js";
import { WorkspaceController } from "./workspaces/workspace.controller.js";

@Module({
  imports: [InfrastructureModule, ConversationModule, RunModule, LarkModule],
  controllers: [
    ConversationController, WorkspaceController, LarkBindingController,
    McpConfigController, InteractionController, RunController,
  ],
  providers: [
    ConversationRunAccess, RunActivityHandler, RunStreamHandler, RunEventsHandler,
    {
      provide: ALLOWED_ORIGIN,
      inject: [SERVER_CONFIG],
      useFactory: (config: AgentServerConfig) => config.allowedOrigin,
    },
    {
      provide: FULL_ACCESS_AVAILABLE,
      inject: [SERVER_CONFIG],
      useFactory: (config: AgentServerConfig) => isLoopbackBindHost(config.host),
    },
    { provide: MCP_CONFIG, useFactory: () => ({ homeDir: homedir(), probe: probeMcpServer }) },
  ],
})
export class HttpModule {}

import { Module, type DynamicModule } from "@nestjs/common";
import { HttpModule } from "../http/http.module.js";
import type { StartAgentServerOptions } from "../server-bootstrap.js";
import type { AgentServerConfig } from "../server-config.js";
import { ApplicationLifecycle } from "./application-lifecycle.js";
import { ConversationModule } from "./conversation.module.js";
import { InfrastructureModule } from "./infrastructure.module.js";
import { LarkModule } from "./lark.module.js";
import { RunModule } from "./run.module.js";
import { ServerContextModule } from "./server-context.module.js";
import type { ServerResourceCleanup } from "./server-resource-cleanup.js";

@Module({
  imports: [InfrastructureModule, ConversationModule, RunModule, LarkModule, HttpModule],
  providers: [ApplicationLifecycle],
})
export class AppModule {
  static register(
    config: AgentServerConfig,
    options: StartAgentServerOptions,
    cleanup: ServerResourceCleanup,
  ): DynamicModule {
    return { module: AppModule, imports: [ServerContextModule.forRoot(config, options, cleanup)] };
  }
}

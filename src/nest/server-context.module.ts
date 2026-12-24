import { Global, Module, type DynamicModule } from "@nestjs/common";
import type { StartAgentServerOptions } from "../server-bootstrap.js";
import type { AgentServerConfig } from "../server-config.js";
import { ServerResourceCleanup } from "./server-resource-cleanup.js";
import { SERVER_CONFIG, SERVER_OPTIONS } from "./tokens.js";

@Global()
@Module({})
export class ServerContextModule {
  static forRoot(
    config: AgentServerConfig,
    options: StartAgentServerOptions,
    cleanup: ServerResourceCleanup,
  ): DynamicModule {
    return {
      module: ServerContextModule,
      providers: [
        { provide: SERVER_CONFIG, useValue: config },
        { provide: SERVER_OPTIONS, useValue: options },
        { provide: ServerResourceCleanup, useValue: cleanup },
      ],
      exports: [SERVER_CONFIG, SERVER_OPTIONS, ServerResourceCleanup],
    };
  }
}

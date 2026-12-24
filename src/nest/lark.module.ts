import type { DatabaseSync } from "node:sqlite";
import { Module } from "@nestjs/common";
import { ConversationService } from "../application/conversation-service.js";
import type { ConversationStore } from "../application/conversation-store.js";
import { RunRegistry } from "../application/run-registry.js";
import { RunSteeringQueue } from "../application/run-steering-queue.js";
import { LarkBindingStore } from "../infrastructure/sqlite/lark-binding-store.js";
import { createLarkBridge, type LarkBridge } from "../lark/lark-bridge.js";
import type { AgentServerConfig } from "../server-config.js";
import { ConversationModule } from "./conversation.module.js";
import { InfrastructureModule } from "./infrastructure.module.js";
import { RunModule } from "./run.module.js";
import { CONVERSATION_STORE, LARK_BINDING, LARK_BRIDGE, SERVER_CONFIG, SQLITE_DATABASE } from "./tokens.js";

@Module({
  imports: [InfrastructureModule, ConversationModule, RunModule],
  providers: [
    {
      provide: LARK_BRIDGE,
      inject: [SERVER_CONFIG, SQLITE_DATABASE, ConversationService, CONVERSATION_STORE, RunRegistry, RunSteeringQueue],
      useFactory: (
        config: AgentServerConfig,
        database: DatabaseSync,
        conversationService: ConversationService,
        conversationStore: ConversationStore,
        runRegistry: RunRegistry,
        steeringQueue: RunSteeringQueue,
      ) => createLarkBridge({ config, database, conversationService, conversationStore, runRegistry, steeringQueue }),
    },
    { provide: LARK_BINDING, useExisting: LARK_BRIDGE },
    { provide: LarkBindingStore, inject: [LARK_BRIDGE], useFactory: (bridge: LarkBridge) => bridge.bindingStore },
  ],
  exports: [LARK_BRIDGE, LARK_BINDING, LarkBindingStore],
})
export class LarkModule {}

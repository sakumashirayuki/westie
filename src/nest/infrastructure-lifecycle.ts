import type { DatabaseSync } from "node:sqlite";
import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";

import type { ServiceProcessManager } from "../application/service-process-manager.js";
import type { SQLiteConversationStore } from "../infrastructure/sqlite/index.js";
import { SQLiteWorktreeOperationStore } from "../infrastructure/sqlite/worktree-operation-store.js";
import type { StartAgentServerOptions } from "../server-bootstrap.js";
import type { AgentServerConfig } from "../server-config.js";
import { initializeServiceProcessManager } from "../service-process-bootstrap.js";
import { ServerResourceCleanup } from "./server-resource-cleanup.js";
import { CONVERSATION_STORE, SERVER_CONFIG, SERVER_OPTIONS, SQLITE_DATABASE } from "./tokens.js";

@Injectable()
export class InfrastructureLifecycle implements OnModuleInit {
  private manager?: ServiceProcessManager;

  constructor(
    @Inject(SQLITE_DATABASE) private readonly database: DatabaseSync,
    @Inject(CONVERSATION_STORE) private readonly store: SQLiteConversationStore,
    private readonly worktrees: SQLiteWorktreeOperationStore,
    @Inject(SERVER_CONFIG) private readonly config: AgentServerConfig,
    @Inject(SERVER_OPTIONS) private readonly options: StartAgentServerOptions,
    private readonly cleanup: ServerResourceCleanup,
  ) {
    cleanup.register("services", () => this.manager?.shutdown());
  }

  get serviceProcessManager() {
    return this.manager;
  }

  async onModuleInit(): Promise<void> {
    const operations = this.worktrees.markInterruptedOperations();
    if (operations > 0) {
      console.warn(JSON.stringify({
        event: "worktree_operation_recovery", reason: "PROCESS_RESTARTED", operations,
      }));
    }
    const conversations = this.store.recoverStaleRuns();
    if (conversations > 0) {
      console.warn(JSON.stringify({
        event: "conversation_recovery", reason: "PROCESS_RESTARTED", conversations,
      }));
    }
    this.cleanup.assertAcquiring();
    this.manager = await initializeServiceProcessManager(
      this.database, this.config.databasePath, this.options.serviceLauncher,
    );
  }
}

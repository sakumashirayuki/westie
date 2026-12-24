import { Module } from "@nestjs/common";

import { ContextBudget } from "../application/context-budget.js";
import { ConversationArchiveGate } from "../application/conversation-archive-gate.js";
import { ConversationOpenService } from "../application/conversation-open-service.js";
import { ConversationService } from "../application/conversation-service.js";
import { createProjectServices, type ProjectServices } from "../application/project-services.js";
import { WorkspaceService } from "../application/workspace-service.js";
import { createMemoryIdentifier, createMemoryRuntime } from "../infrastructure/run-memory.js";
import { SQLiteWorktreeOperationStore } from "../infrastructure/sqlite/worktree-operation-store.js";
import type { StartAgentServerOptions } from "../server-bootstrap.js";
import type { AgentServerConfig } from "../server-config.js";
import { InfrastructureModule } from "./infrastructure.module.js";
import { MEMORY_RUNTIME, PROJECT_SERVICES, SERVER_CONFIG, SERVER_OPTIONS } from "./tokens.js";

@Module({
  imports: [InfrastructureModule],
  providers: [
    ConversationArchiveGate, ConversationService, WorkspaceService, ConversationOpenService,
    {
      provide: PROJECT_SERVICES,
      inject: [SQLiteWorktreeOperationStore, SERVER_OPTIONS],
      useFactory: (worktreeOperations: SQLiteWorktreeOperationStore, options: StartAgentServerOptions) =>
        createProjectServices({
          worktreeOperations,
          gitExecutable: options.gitExecutable,
          worktreeRoot: options.worktreeRoot,
        }),
    },
    {
      provide: ContextBudget,
      inject: [SERVER_CONFIG],
      useFactory: (config: AgentServerConfig) => new ContextBudget({
        contextWindowTokens: config.modelContextTokens,
        maxOutputTokens: config.modelMaxOutputTokens,
        bytesPerToken: config.bytesPerToken,
        summaryBudgetRatio: config.summaryBudgetRatio,
      }),
    },
    {
      provide: MEMORY_RUNTIME,
      inject: [SERVER_CONFIG, PROJECT_SERVICES],
      useFactory: (config: AgentServerConfig, projects: ProjectServices) => createMemoryRuntime({
        rootDirectory: config.memoryRoot,
        identify: createMemoryIdentifier({ projectInspection: projects.projectInspection }),
      }),
    },
  ],
  exports: [ConversationService, WorkspaceService, ConversationOpenService, ConversationArchiveGate, MEMORY_RUNTIME],
})
export class ConversationModule {}

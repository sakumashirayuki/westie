import { homedir } from "node:os";
import { Module } from "@nestjs/common";

import type { ConversationStore } from "../application/conversation-store.js";
import { InMemoryInteractionBroker, type InteractionBroker } from "../application/interaction-broker.js";
import { RunControlService } from "../application/run-control-service.js";
import { RunExecutionService, type RunExecutionServiceOptions } from "../application/run-execution-service.js";
import { RunRegistry } from "../application/run-registry.js";
import { RunSteeringQueue } from "../application/run-steering-queue.js";
import { InMemoryToolGrantStore } from "../application/tool-grant-store.js";
import { WorkspaceGrantInteractionService } from "../application/workspace-grant-interaction-service.js";
import { InMemoryWorkspaceGrantStore } from "../application/workspace-grant-store.js";
import type { MemoryRuntime } from "../infrastructure/run-memory.js";
import { loadWorkspaceInstructions } from "../infrastructure/workspace-instructions.js";
import { discoverWorkspaceSkills, reportWorkspaceSkillDiagnostics } from "../infrastructure/workspace-skills.js";
import { loadStopHookConfig } from "../infrastructure/workspace-stop-hook-config.js";
import { acquireMcpToolSet } from "../mcp/acquire-tools.js";
import { McpServerPool } from "../mcp/server-pool.js";
import type { AgentServerConfig } from "../server-config.js";
import { AuthorizedToolExecutor, createDefaultToolPermissionPolicy, JsonLineToolAuditSink } from "../tool-permissions.js";
import { ConversationModule } from "./conversation.module.js";
import { InfrastructureModule } from "./infrastructure.module.js";
import { CONVERSATION_STORE, INTERACTION_BROKER, MEMORY_RUNTIME, RUN_OPTIONS, SERVER_CONFIG } from "./tokens.js";

function createRunOptions(
  config: AgentServerConfig,
  store: ConversationStore,
  memory: MemoryRuntime,
  pool: McpServerPool,
  queue: RunSteeringQueue,
): RunExecutionServiceOptions {
  return {
    bytesPerToken: config.bytesPerToken,
    summaryBudgetRatio: config.summaryBudgetRatio,
    compactionRecentPairs: config.compactionRecentPairs,
    loadWorkspaceInstructions,
    loadStopHookConfig,
    loadAttachment: id => store.loadAttachment(id),
    loadAttachmentSize: id => store.loadAttachmentSize(id),
    loadMemory: (run, signal) => memory.loadMemory(run, signal),
    async discoverWorkspaceSkills(root) {
      const registry = await discoverWorkspaceSkills(root, { homeDir: homedir() });
      reportWorkspaceSkillDiagnostics(registry.diagnostics);
      return registry;
    },
    async acquireMcpTools(root) {
      const tools = await acquireMcpToolSet(pool, root);
      return tools.length === 0 ? undefined : { tools };
    },
    steeringSource: runId => ({
      async take(step) { return queue.take(runId, step); },
      hasPending: () => queue.hasPending(runId),
      onEnqueued: listener => queue.onEnqueued(runId, listener),
    }),
  };
}

@Module({
  imports: [InfrastructureModule, ConversationModule],
  providers: [
    RunSteeringQueue, RunRegistry, RunExecutionService, RunControlService,
    WorkspaceGrantInteractionService, JsonLineToolAuditSink,
    { provide: INTERACTION_BROKER, useClass: InMemoryInteractionBroker },
    {
      provide: AuthorizedToolExecutor,
      inject: [InMemoryToolGrantStore, InMemoryWorkspaceGrantStore, INTERACTION_BROKER, JsonLineToolAuditSink],
      useFactory: (
        toolGrantStore: InMemoryToolGrantStore,
        workspaceGrantStore: InMemoryWorkspaceGrantStore,
        interactionBroker: InteractionBroker,
        auditSink: JsonLineToolAuditSink,
      ) => new AuthorizedToolExecutor({
        policy: createDefaultToolPermissionPolicy({ toolGrantStore }),
        toolGrantStore, workspaceGrantStore, interactionBroker, auditSink,
      }),
    },
    {
      provide: RUN_OPTIONS,
      inject: [SERVER_CONFIG, CONVERSATION_STORE, MEMORY_RUNTIME, McpServerPool, RunSteeringQueue],
      useFactory: createRunOptions,
    },
  ],
  exports: [INTERACTION_BROKER, RunSteeringQueue, RunRegistry, RunControlService, WorkspaceGrantInteractionService],
})
export class RunModule {}

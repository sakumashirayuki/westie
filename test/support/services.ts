import type { ToolGrantStore } from "../../src/application/tool-grant-store.js";
import type { AuthorizedToolExecutor } from "../../src/tool-permissions.js";
import type { LlmProvider } from "../../src/provider-protocol.js";
import type { ContextBudget } from "../../src/application/context-budget.js";
import type { ConversationArchiveGate } from "../../src/application/conversation-archive-gate.js";
import type { ConversationStore } from "../../src/application/conversation-store.js";
import type { WorkspaceRuntimeProvider } from "../../src/application/workspace-runtime.js";
import type { WorkspaceStatusDependencies } from "../../src/application/conversation-service.js";
import type { GitRunner } from "../../src/infrastructure/git-process-runner.js";
import type { SQLiteWorktreeOperationStore } from "../../src/infrastructure/sqlite/worktree-operation-store.js";
import { ConversationService } from "../../src/application/conversation-service.js";
import { RunExecutionService, type RunExecutionServiceOptions } from "../../src/application/run-execution-service.js";

type RunExecutionOverrides = RunExecutionServiceOptions & {
  provider: LlmProvider;
  conversationStore: ConversationStore;
  workspaceRuntimeProvider: WorkspaceRuntimeProvider;
  authorizedToolExecutor?: AuthorizedToolExecutor;
  archiveGate?: ConversationArchiveGate;
};

export function createRunExecutionService(options: RunExecutionOverrides): RunExecutionService {
  const {
    provider,
    conversationStore,
    workspaceRuntimeProvider,
    authorizedToolExecutor,
    archiveGate,
    ...rest
  } = options;
  return new RunExecutionService(
    conversationStore,
    provider,
    workspaceRuntimeProvider,
    rest,
    authorizedToolExecutor,
    archiveGate,
  );
}

export interface ConversationServiceOverrides {
  archiveGate?: ConversationArchiveGate;
  toolGrantStore?: ToolGrantStore;
  provider?: LlmProvider;
  budget?: ContextBudget;
  gitRunner?: GitRunner;
  worktreeOperations?: SQLiteWorktreeOperationStore;
  statusSource?: WorkspaceStatusDependencies;
}

export function createConversationService(
  store: ConversationStore,
  options: ConversationServiceOverrides = {},
): ConversationService {
  return new ConversationService(
    store,
    options.archiveGate,
    options.toolGrantStore,
    options.provider,
    options.budget,
    {
      gitRunner: options.gitRunner,
      worktreeOperations: options.worktreeOperations,
      statusDependencies: options.statusSource,
    },
  );
}

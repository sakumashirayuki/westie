import type { DatabaseSync } from "node:sqlite";
import { Module } from "@nestjs/common";

import { resolveSupportsImageInput } from "../application/image-input-policy.js";
import { InMemoryToolGrantStore } from "../application/tool-grant-store.js";
import { InMemoryWorkspaceGrantStore } from "../application/workspace-grant-store.js";
import { CachedWorkspaceRuntimeProvider } from "../application/workspace-runtime.js";
import { MacOsHostDirectoryPicker, MacOsHostFilePicker } from "../infrastructure/host-file-picker.js";
import { initializeSqliteSchema, openSqliteDatabase, SQLiteConversationStore } from "../infrastructure/sqlite/index.js";
import { SQLiteWorktreeOperationStore } from "../infrastructure/sqlite/worktree-operation-store.js";
import { McpServerPool } from "../mcp/server-pool.js";
import { createDefaultWorkspaceRuntime, createProviderFromEnvironment } from "../runtime.js";
import type { StartAgentServerOptions } from "../server-bootstrap.js";
import type { AgentServerConfig } from "../server-config.js";
import { InfrastructureLifecycle } from "./infrastructure-lifecycle.js";
import { ServerResourceCleanup } from "./server-resource-cleanup.js";
import {
  CONVERSATION_STORE, HOST_DIRECTORY_PICKER, HOST_FILE_PICKER, LLM_PROVIDER,
  SERVER_CONFIG, SERVER_OPTIONS, SQLITE_DATABASE, SUPPORTS_IMAGE_INPUT, WORKSPACE_RUNTIME_PROVIDER,
} from "./tokens.js";

function createDatabase(config: AgentServerConfig, cleanup: ServerResourceCleanup) {
  cleanup.assertAcquiring();
  const database = openSqliteDatabase(config.databasePath);
  cleanup.register("database", () => database.close());
  try {
    initializeSqliteSchema(database);
    return database;
  } catch (error) {
    void cleanup.run("database").catch(() => {});
    throw error;
  }
}

@Module({
  providers: [
    InfrastructureLifecycle,
    InMemoryToolGrantStore,
    InMemoryWorkspaceGrantStore,
    { provide: SQLITE_DATABASE, inject: [SERVER_CONFIG, ServerResourceCleanup], useFactory: createDatabase },
    {
      provide: CONVERSATION_STORE,
      inject: [SQLITE_DATABASE],
      useFactory: (database: DatabaseSync) => new SQLiteConversationStore(database),
    },
    {
      provide: SQLiteWorktreeOperationStore,
      inject: [SQLITE_DATABASE],
      useFactory: (database: DatabaseSync) => new SQLiteWorktreeOperationStore(database),
    },
    {
      provide: LLM_PROVIDER,
      inject: [SERVER_CONFIG],
      useFactory: (config: AgentServerConfig) => createProviderFromEnvironment({
        contextWindowTokens: config.modelContextTokens,
        maxOutputTokens: config.modelMaxOutputTokens,
      }),
    },
    { provide: SUPPORTS_IMAGE_INPUT, inject: [LLM_PROVIDER], useFactory: resolveSupportsImageInput },
    {
      provide: HOST_DIRECTORY_PICKER,
      inject: [SERVER_OPTIONS],
      useFactory: (options: StartAgentServerOptions) => options.hostDirectoryPicker ?? new MacOsHostDirectoryPicker(),
    },
    { provide: HOST_FILE_PICKER, useClass: MacOsHostFilePicker },
    {
      provide: McpServerPool,
      inject: [ServerResourceCleanup],
      useFactory: (cleanup: ServerResourceCleanup) => {
        cleanup.assertAcquiring();
        const pool = new McpServerPool();
        cleanup.register("mcp", () => pool.close());
        return pool;
      },
    },
    {
      provide: WORKSPACE_RUNTIME_PROVIDER,
      inject: [InMemoryWorkspaceGrantStore, InfrastructureLifecycle, SERVER_OPTIONS],
      useFactory: (
        workspaceGrantStore: InMemoryWorkspaceGrantStore,
        lifecycle: InfrastructureLifecycle,
        options: StartAgentServerOptions,
      ) => new CachedWorkspaceRuntimeProvider((root, mode) =>
        createDefaultWorkspaceRuntime(root, mode, {
          workspaceGrantStore,
          sandboxRunnerFactory: options.sandboxRunnerFactory,
          serviceProcessManager: lifecycle.serviceProcessManager,
        }),
      ),
    },
  ],
  exports: [
    SQLITE_DATABASE, CONVERSATION_STORE, SQLiteWorktreeOperationStore,
    InMemoryWorkspaceGrantStore, InMemoryToolGrantStore, LLM_PROVIDER, SUPPORTS_IMAGE_INPUT,
    HOST_DIRECTORY_PICKER, HOST_FILE_PICKER, McpServerPool, WORKSPACE_RUNTIME_PROVIDER,
  ],
})
export class InfrastructureModule {}

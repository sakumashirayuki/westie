import {
  createDefaultWorkspaceRuntime,
  createProviderFromEnvironment,
  type SandboxRunnerFactory,
} from "./runtime.js";
import { resolveSupportsImageInput } from "./application/image-input-policy.js";
import { createAgentServer } from "./server.js";
import { initializeServiceProcessManager } from "./service-process-bootstrap.js";
import {
  isLoopbackBindHost,
  loadAgentServerConfig,
} from "./server-config.js";
import { ConversationRunService } from "./application/conversation-run-service.js";
import { ConversationArchiveGate } from "./application/conversation-archive-gate.js";
import { ConversationService } from "./application/conversation-service.js";
import { ContextBudget } from "./application/context-budget.js";
import { InMemoryInteractionBroker } from "./application/interaction-broker.js";
import { CachedWorkspaceRuntimeProvider } from "./application/workspace-runtime.js";
import { InMemoryWorkspaceGrantStore } from "./application/workspace-grant-store.js";
import { InMemoryToolGrantStore } from "./application/tool-grant-store.js";
import { RunSteeringQueue } from "./application/run-steering-queue.js";
import { RunRegistry } from "./application/run-registry.js";
import { createLarkBridge, type LarkBridge } from "./lark/lark-bridge.js";
import { AgentController } from "./http/agent-controller.js";
import {
  initializeSqliteSchema,
  openSqliteDatabase,
  SQLiteConversationStore,
} from "./infrastructure/sqlite/index.js";
import type { ServiceProcessManager } from "./application/service-process-manager.js";
import {
  MacOsHostDirectoryPicker,
  MacOsHostFilePicker,
  type HostDirectoryPicker,
} from "./infrastructure/host-file-picker.js";
import { loadWorkspaceInstructions } from "./infrastructure/workspace-instructions.js";
import { loadStopHookConfig } from "./infrastructure/workspace-stop-hook-config.js";
import {
  discoverWorkspaceSkills,
  reportWorkspaceSkillDiagnostics,
} from "./infrastructure/workspace-skills.js";
import { acquireMcpToolSet } from "./mcp/acquire-tools.js";
import { McpServerPool } from "./mcp/server-pool.js";
import { McpConfigRoutes } from "./http/mcp-config-routes.js";
import { ProjectWorkspaceRoutes } from "./http/project-workspace-routes.js";
import { WorkspaceProjectsRoutes } from "./http/workspace-projects-route.js";
import { createProjectServices } from "./application/project-services.js";
import { SQLiteWorktreeOperationStore } from "./infrastructure/sqlite/worktree-operation-store.js";
import { probeMcpServer } from "./mcp/probe.js";
import {
  createMemoryIdentifier,
  createMemoryRuntime,
} from "./infrastructure/run-memory.js";
import { homedir } from "node:os";
import type { AddressInfo } from "node:net";
import {
  AuthorizedToolExecutor,
  createDefaultToolPermissionPolicy,
  JsonLineToolAuditSink,
} from "./tool-permissions.js";
import type { ServiceLauncher } from "./sandbox/service-sandbox-launcher.js";

export interface StartAgentServerOptions {
  /** 建会话时的目录来源；缺省弹 macOS 原生选择器。 */
  readonly hostDirectoryPicker?: HostDirectoryPicker;
  /** 监听端口；允许 0 表示由操作系统分配，缺省使用配置端口。 */
  readonly port?: number;
  /** 工具的沙箱实现；缺省 macOS Seatbelt，测试可替换。 */
  readonly sandboxRunnerFactory?: SandboxRunnerFactory;
  /** Git 可执行文件；缺省按 PATH 解析 `git`。 */
  readonly gitExecutable?: string;
  /** Westie 管理的 worktree 根目录；缺省 `~/.westie/worktrees`。 */
  readonly worktreeRoot?: string;
  /** 持久进程的沙箱 launcher；缺省 macOS Seatbelt，测试可替换。 */
  readonly serviceLauncher?: ServiceLauncher;
}

/** 已启动的服务句柄：宿主据此加载页面并在退出时等待业务清理。 */
export interface RunningAgentServer {
  readonly url: string;
  close(): Promise<void>;
}

/** 装配并启动 HTTP 服务；进程入口与其他宿主脚本共用这一份装配。 */
export async function startAgentServer(
  options: StartAgentServerOptions = {},
): Promise<RunningAgentServer> {
  const workspaceRoot = process.cwd();
  const config = loadAgentServerConfig(process.env, workspaceRoot);
  const database = openSqliteDatabase(config.databasePath);
  const conversationStore = new SQLiteConversationStore(database);
  // 飞书桥在 try 内装配，catch 中需要拿到它做关停，声明提到外层。
  let larkBridge: LarkBridge | undefined;
  // 持久进程管理器在 catch 关停分支同样需要访问，声明提到 try 外层。
  let serviceProcessManager: ServiceProcessManager | undefined;

  try {
    initializeSqliteSchema(database);
    const worktreeOperations = new SQLiteWorktreeOperationStore(database);
    const interruptedOperations = worktreeOperations.markInterruptedOperations();
    if (interruptedOperations > 0) {
      console.warn(JSON.stringify({
        event: "worktree_operation_recovery",
        reason: "PROCESS_RESTARTED",
        operations: interruptedOperations,
      }));
    }
    const recoveredConversations = conversationStore.recoverStaleRuns();
    if (recoveredConversations > 0) {
      console.warn(JSON.stringify({
        event: "conversation_recovery",
        reason: "PROCESS_RESTARTED",
        conversations: recoveredConversations,
      }));
    }

    serviceProcessManager = await initializeServiceProcessManager(
      database,
      config.databasePath,
      options.serviceLauncher,
    );

    const workspaceGrantStore = new InMemoryWorkspaceGrantStore();
    const toolGrantStore = new InMemoryToolGrantStore();
    const steeringQueue = new RunSteeringQueue();
    const mcpServerPool = new McpServerPool();
    const workspaceRuntimeProvider = new CachedWorkspaceRuntimeProvider(
      (canonicalWorkspaceRoot, executionMode) =>
        createDefaultWorkspaceRuntime(
          canonicalWorkspaceRoot,
          executionMode,
          {
            workspaceGrantStore,
            ...(options.sandboxRunnerFactory === undefined
              ? {}
              : { sandboxRunnerFactory: options.sandboxRunnerFactory }),
            ...(serviceProcessManager === undefined
              ? {}
              : { serviceProcessManager }),
          },
        ),
    );
    const provider = createProviderFromEnvironment({
      contextWindowTokens: config.modelContextTokens,
      maxOutputTokens: config.modelMaxOutputTokens,
    });
    const interactionBroker = new InMemoryInteractionBroker();
    const authorizedToolExecutor = new AuthorizedToolExecutor({
      policy: createDefaultToolPermissionPolicy({ toolGrantStore }),
      interactionBroker,
      auditSink: new JsonLineToolAuditSink(),
      workspaceGrantStore,
      toolGrantStore,
    });
    // 项目识别、worktree 创建与操作日志；宿主 Git 操作都在服务进程内启动并等待。
    const projectServices = createProjectServices({
      conversationStore,
      workspaceRuntimeProvider,
      worktreeOperations,
      ...(options.gitExecutable === undefined
        ? {}
        : { gitExecutable: options.gitExecutable }),
      ...(options.worktreeRoot === undefined
        ? {}
        : { worktreeRoot: options.worktreeRoot }),
    });
    // 归档门闩由会话服务与 Run 服务共享：归档进行中的根不接受分叉、开轮与删除。
    const archiveGate = new ConversationArchiveGate();
    const conversationService = new ConversationService(conversationStore, {
      archiveGate,
      toolGrantStore,
      worktreeOperations,
      gitRunner: projectServices.gitRunner,
      statusSource: projectServices.statusDependencies,
      // 回传草稿使用与 Run 相同的模型和预算口径：草稿只是另一次请求，不改窗口。
      provider,
      budget: new ContextBudget({
        contextWindowTokens: config.modelContextTokens,
        maxOutputTokens: config.modelMaxOutputTokens,
        ...(config.bytesPerToken === undefined
          ? {}
          : { bytesPerToken: config.bytesPerToken }),
        ...(config.summaryBudgetRatio === undefined
          ? {}
          : { summaryBudgetRatio: config.summaryBudgetRatio }),
      }),
    });
    const conversationOpenService =
      projectServices.createOpenService(conversationService);
    // 记忆身份复用项目识别；归属缺失时现场识别，不写数据库。
    const memoryRuntime = createMemoryRuntime({
      rootDirectory: config.memoryRoot,
      identify: createMemoryIdentifier({
        projectInspection: projectServices.projectInspection,
      }),
    });
    const conversationRunService = new ConversationRunService({
      archiveGate,
      provider,
      conversationStore,
      authorizedToolExecutor,
      workspaceRuntimeProvider,
      loadWorkspaceInstructions,
      loadStopHookConfig,
      loadAttachment: (attachmentId) =>
        conversationStore.loadAttachment(attachmentId),
      loadAttachmentSize: (attachmentId) =>
        conversationStore.loadAttachmentSize(attachmentId),
      async discoverWorkspaceSkills(canonicalWorkspaceRoot) {
        const registry = await discoverWorkspaceSkills(canonicalWorkspaceRoot, {
          homeDir: homedir(),
        });
        reportWorkspaceSkillDiagnostics(registry.diagnostics);
        return registry;
      },
      bytesPerToken: config.bytesPerToken,
      summaryBudgetRatio: config.summaryBudgetRatio,
      compactionRecentPairs: config.compactionRecentPairs,
      loadMemory: (begunRun, signal) =>
        memoryRuntime.loadMemory(begunRun, signal),
      async acquireMcpTools(canonicalWorkspaceRoot) {
        const tools = await acquireMcpToolSet(
          mcpServerPool,
          canonicalWorkspaceRoot,
        );
        return tools.length === 0 ? undefined : { tools };
      },
      steeringSource: (runId) => ({
        async take(step) {
          return steeringQueue.take(runId, step);
        },
        hasPending: () => steeringQueue.hasPending(runId),
        onEnqueued: (listener) => steeringQueue.onEnqueued(runId, listener),
      }),
    });
    const runRegistry = new RunRegistry({
      runService: conversationRunService,
    });
    // 飞书渠道的装配、入站协议解析与启停时序都收敛在 LarkBridge 门面内。
    const bridge = createLarkBridge({
      config,
      database,
      conversationService,
      conversationStore,
      runRegistry,
      steeringQueue,
    });
    larkBridge = bridge;
    await bridge.start();
    const controller = new AgentController({
      conversationService,
      conversationStore,
      conversationRunService,
      registry: runRegistry,
      supportsImageInput: resolveSupportsImageInput(provider),
      interactionBroker,
      steeringQueue,
      getActiveRunId: (conversationId) =>
        conversationStore.getActiveRunId(conversationId),
      hostFilePicker: new MacOsHostFilePicker(),
      allowedOrigin: config.allowedOrigin,
      fullAccessAvailable: isLoopbackBindHost(config.host),
      staticDirectory: "web/dist",
      workspaceProjectsRoutes: new WorkspaceProjectsRoutes({
        conversationService,
        conversationOpenService,
        selectionTokens: projectServices.selectionTokens,
        projectInspection: projectServices.projectInspection,
        git: projectServices.git,
        hostDirectoryPicker:
          options.hostDirectoryPicker ?? new MacOsHostDirectoryPicker(),
        allowedOrigin: config.allowedOrigin,
        fullAccessAvailable: isLoopbackBindHost(config.host),
      }),
      projectWorkspaceRoutes: new ProjectWorkspaceRoutes({
        conversationOpenService,
      }),
      conversationOpenService,
      mcpConfigRoutes: new McpConfigRoutes({
        homeDir: homedir(),
        allowedOrigin: config.allowedOrigin,
        fullAccessAvailable: isLoopbackBindHost(config.host),
        probe: probeMcpServer,
      }),
      larkBindingRoutes: bridge.bindingRoutes,
      larkBindingStore: bridge.bindingStore,
    });
    const server = createAgentServer(controller);

    const listenPort = options.port ?? config.port;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenPort, config.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const url = `http://${config.host}:${
      (server.address() as AddressInfo).port
    }`;
    console.log(`Agent SSE server listening on ${url}`);

    // 幂等关闭：先停接新连接，再由飞书门面停收事件、取消 Run、停出站泵，
    // 最后关残留连接、关库、等 MCP pool 退出。
    const shutdown = async (): Promise<void> => {
      // server.close 只停止接受新连接，已建立的 SSE 连接保留到门面关停结束。
      const stopped = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await bridge.shutdown(() =>
        // 取消运行中的 Run 并等它们落库（上限 10 秒）；飞书启动的 Run 一并被取消，
        // 终态事件推动出站泵把取消/结果通知放入出站队列。
        new Promise<void>((resolve) => {
          const timeout = setTimeout(resolve, 10_000);
          timeout.unref();
          runRegistry.cancelAll("Agent service is shutting down.").then(
            () => {
              clearTimeout(timeout);
              resolve();
            },
          );
        }),
      );
      server.closeAllConnections();
      try {
        await stopped;
      } finally {
        try {
          await serviceProcessManager?.shutdown();
        } finally {
          try {
            conversationStore.close();
          } finally {
            await mcpServerPool.close();
          }
        }
      }
    };

    let closing: Promise<void> | undefined;
    return {
      url,
      close(): Promise<void> {
        return closing ??= shutdown();
      },
    };
  } catch (error) {
    // listen 失败等启动期错误也必须回收飞书桥：长连接与 purge 定时器在装配阶段
    // 就已建立，不主动关停会在数据库关闭后继续访问，形成资源泄漏与后台报错。
    if (larkBridge !== undefined) {
      await larkBridge.shutdown(async () => {}).catch((shutdownError) => {
        console.error(JSON.stringify({
          event: "lark.bridge.shutdown_on_startup_failed",
          message:
            shutdownError instanceof Error
              ? shutdownError.message
              : String(shutdownError),
        }));
      });
    }
    await serviceProcessManager?.shutdown().catch(() => {});
    conversationStore.close();
    throw error;
  }
}

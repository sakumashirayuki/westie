# Westie 应用层依赖注入与生命周期管理重构

2026-12-22 · 基线 [`67ad64e`](https://github.com/sakumashirayuki/westie/commit/67ad64e9a11662aefa1a6c567494df7ead432c4b) · [第一阶段方案](2026-12-17-nestjs-server-migration-technical-spec.md) · [PR #14](https://github.com/sakumashirayuki/westie/pull/14)

NestJS 统一管理应用服务的创建、共享和启停。HTTP 层删除七个 Route 类，保留三个处理长连接的 SSE handler。

除职责迁移外，本次还补全启停失败时的资源清理，并修复两处竞态。文件授权提交前检查客户端是否断连（§4.1），启动 Run 前检查服务是否正在关闭（§5.3）。

## 1. 当前实现

### 1.1 服务装配与共享

[`server-bootstrap.ts`](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/server-bootstrap.ts) 手工创建服务，用 [`HttpModule.register()`](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/http.module.ts) 的 `useValue` 将 HTTP 所需实例交给 Nest。当前的装配关系如下，箭头表示传入现成的依赖。

```text
server-bootstrap.ts
  ├─→ createAgentHttp → HttpModule.register → Controller / Route
  └─→ createLarkBridge → 飞书消息处理
```

Nest 负责 HTTP 路由、Controller、Guard、Pipe、Filter 和 HTTP 层依赖注入。

[新建会话](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/web/src/hooks/useProjectOpen.ts)时，用户选中 Git 目录后，网页用返回的 `selectionToken` 并行查询分支和 worktree。用户可以直接关闭弹窗，只有提交后才创建会话。从侧栏已登记项目进入时，网页直接用 `projectKey` 查询。

网页发消息时，`runs:stream` 通过 RunRegistry 启动 ConversationRunService，后者在 SQLite 创建 Run、加载工作区工具并调用模型。网页通过 SSE 接收事件。飞书也能开轮，两端运行中追加的消息（steering）进入同一个 RunSteeringQueue。

以下行为依赖同一应用内的共享实例。

- HTTP 和飞书共用会话服务、存储与 RunRegistry，网页可以查看和取消飞书启动的 Run。
- 会话和 Run 服务共用 ConversationArchiveGate，保证归档与开轮互斥。
- 工具执行和 HTTP 审批共用 InMemoryInteractionBroker 和两类授权存储。

### 1.2 启停与资源归属

[`server-main.ts`](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/server-main.ts)、[Electron 后端](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/desktop/backend-entry.mjs)和[评测入口](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/scripts/eval-server.mjs)处理信号或 IPC，统一使用 `startAgentServer()` 返回的 `{ url, close }`。[`CLI`](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/index.ts) 直接调用 Agent 核心、工具和 MCP。

- 启动时，宿主迁移 SQLite、恢复 worktree 和中断 Run，初始化持久进程管理器，创建业务服务和飞书桥，再初始化 Nest、启动飞书、监听 HTTP。
- 关闭时，宿主停止接收连接，依次处理飞书入站、Run 取消、飞书出站、残余连接，再关闭 Nest、持久进程、SQLite 和 MCP。
- [现有清理逻辑](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/server-bootstrap.ts) 用连续的 `.finally()` 保证 Nest、持久进程管理器或数据库关闭失败后仍继续清理。启动失败时，宿主尝试释放已取得的资源，记录清理错误并抛回原启动错误。

[`server.ts`](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/server.ts) 用 Nest 的 NodeRouter 创建实际监听的 HTTP Server。NodeAdapter 的内部 Server 从未监听，`app.close()` 只负责后者。

## 2. 问题与设计选择

| 当前问题 | 目标做法与取舍 |
| --- | --- |
| bootstrap 手工传递实例，服务依赖和配置混在同一个 options 里 | 共享 Provider 在所属模块注册一次。服务通过构造函数声明依赖，模块导出供其他模块使用的 Provider |
| 业务装配与启停交错，飞书桥构造时就清理数据、创建定时器和 SDK client | 两个生命周期 Provider 分别负责基础设施和应用启停。Nest 创建失败时宿主拿不到 app，因此宿主与钩子共用一份清理记录 |
| 目录选择写在 HTTP Route 中，项目查询和会话创建混在 ConversationOpenService 中 | WorkspaceService 负责选目录和查项目。ConversationOpenService 负责打开会话和检查 worktree 创建操作 |
| Controller 经六个 JSON Route 转发，业务判断散落在 Route 和 SSE 中 | 新增 Run 控制与文件授权服务。HTTP 保留校验、响应和连接管理 |

模块划分参考 Nest [Modules](https://docs.nestjs.com/modules)、[Custom providers](https://docs.nestjs.com/fundamentals/custom-providers) 和 Vendure [ServiceModule](https://github.com/vendure-ecommerce/vendure/blob/master/packages/core/src/service/service.module.ts) 的业务与 API 分离方式。资源工厂和释放参考 [TypeOrmCoreModule](https://github.com/nestjs/typeorm/blob/master/lib/typeorm-core.module.ts)，沿用 `node:sqlite` 和项目迁移机制。

## 3. 目标模块与依赖注入

### 3.1 模块划分

所有模块都在同一后端进程中。宿主调用 `AppModule.register(config, options, cleanup)`。AppModule 通过 `ServerContextModule.forRoot` 注册这三个宿主输入，并直接导入图中的五个模块。仅 HttpModule 为已有模块。

**箭头指向直接导入的模块。** 组间箭头代表组内每个模块的共同依赖。HTTP 和飞书都导入 RunModule、ConversationModule，这四个模块都导入 InfrastructureModule。

```mermaid
flowchart LR
  subgraph Channels["接入层"]
    direction TB
    HTTP["HttpModule<br/>路由与 SSE"] -->|绑定查询| Lark["LarkModule<br/>飞书桥与绑定"]
  end
  subgraph Services["应用层"]
    direction TB
    Run["RunModule<br/>Run 执行、控制与审批"] -->|归档控制与记忆| Conv["ConversationModule<br/>会话与工作区"]
  end
  Infra["InfrastructureModule<br/>SQLite · 模型 · MCP"]
  Channels --> Services
  Services --> Infra
  Channels --> Infra
  style Channels fill:#eff6ff,stroke:#93b7e6,color:#194376
  style Services fill:#effaf5,stroke:#86c9ac,color:#175844
  classDef channel fill:#fff,stroke:#4677b5,color:#194376
  classDef service fill:#fff,stroke:#339273,color:#175844
  class HTTP,Lark channel
  class Run,Conv service
  style Infra fill:#f1f3f7,stroke:#75849a,color:#263650
```

| Module | 内部职责与私有 Provider | 对外导出 |
| --- | --- | --- |
| ServerContextModule | 注册宿主输入，唯一的全局模块 | SERVER_CONFIG、SERVER_OPTIONS、ServerResourceCleanup |
| InfrastructureModule | InfrastructureLifecycle 管理基础设施启停 | 数据库、存储、授权、模型、MCP、工作区 runtime、两类 picker、SUPPORTS_IMAGE_INPUT |
| ConversationModule | 组装 ProjectServices 和回传草稿的 ContextBudget | ConversationService、WorkspaceService、ConversationOpenService、ConversationArchiveGate、MEMORY_RUNTIME |
| RunModule | audit sink、executor、RunExecutionService、RUN_OPTIONS | INTERACTION_BROKER、RunSteeringQueue、RunRegistry、RunControlService、WorkspaceGrantInteractionService |
| LarkModule | 创建一份飞书桥 | LARK_BRIDGE、LARK_BINDING、LarkBindingStore |
| HttpModule | Controller、三个 SSE handler、ConversationRunAccess、HTTP 配置 | 无 |
| AppModule | 组合模块并注册 ApplicationLifecycle | 无 |

默认单例在每个 app 内共享。工作区 runtime 复用缓存，AbortController、事件日志和子 Agent coordinator 仍按 Run 创建。

### 3.2 Provider 注册方式

原 `ConversationRunService` 更名为 `RunExecutionService`。Nest 将 RunExecutionService 注入 RunRegistry，HTTP 和飞书共享 RunModule 导出的 RunRegistry。

| 注册方式 | 使用场景 | 本次用途 |
| --- | --- | --- |
| 直接注册类 | Nest 解析构造参数并实例化 | 应用服务、RunRegistry、生命周期适配器 |
| `useFactory` | 创建资源、调用已有工厂或组合配置与回调，依赖列在 `inject` 中 | SQLite、模型、MCP、runtime、ProjectServices、Run 配置和飞书桥 |
| `useValue` | 直接使用宿主提供的值 | 配置、启动选项和 ServerResourceCleanup |

在 [`tsconfig.json`](../../tsconfig.json) 中开启 `emitDecoratorMetadata`，保留 `experimentalDecorators` 和 [服务入口](../../src/server-bootstrap.ts) 的 `reflect-metadata` 导入。应用服务和生命周期适配器标记 `@Injectable()`，Controller 保留 `@Controller()`。

以 [ConversationRunAccess](../../src/http/runs/conversation-run-access.ts) 为例，Nest 从构造参数的类型元数据中取得按值导入的 `ConversationService`。两个配置值仍用 `@Inject` 指定注入标识（token）。

```diff
-    @Inject(ConversationService) private readonly conversations: ConversationService,
+    private readonly conversations: ConversationService,
     @Inject(ALLOWED_ORIGIN) private readonly allowedOrigin: string | undefined,
     @Inject(FULL_ACCESS_AVAILABLE) private readonly fullAccessAvailable: boolean,
```

接口、联合类型和配置值保留 `@Inject(token)`。共享 Symbol 定义在 `src/nest/tokens.ts`，HTTP 专用 token 留在 `http.tokens.ts`。

- WorkspaceService 和 ConversationOpenService 注入同一份 `CONVERSATION_STORE` 和 `PROJECT_SERVICES`，共用 GitProjectService、ProjectInspection 和 SelectionTokenStore。前者另注入目录选择器，后者另注入 ConversationService 和 `WORKSPACE_RUNTIME_PROVIDER`。
- ConversationService 和 RunExecutionService 共享 store、归档门闩、模型与预算配置。前者另注入项目能力、工具授权存储和 ContextBudget，后者另注入 runtime、executor 和 `RUN_OPTIONS`。

宿主配置和启动选项分别注册为 `SERVER_CONFIG`、`SERVER_OPTIONS`，沿用 [StartAgentServerOptions](../../src/server-bootstrap.ts) 的默认值和覆盖规则。

| 模块 | 装配规则 |
| --- | --- |
| InfrastructureModule | 数据库迁移完成后再提供 `SQLITE_DATABASE` 和 `CONVERSATION_STORE`。由 `LLM_PROVIDER` 推导 `SUPPORTS_IMAGE_INPUT`，供会话详情和开轮校验共用。`HOST_DIRECTORY_PICKER` 支持宿主覆盖，`HOST_FILE_PICKER` 使用 MacOsHostFilePicker |
| ConversationModule | `PROJECT_SERVICES` 和 `MEMORY_RUNTIME` 复用现有工厂 |
| RunModule | `RUN_OPTIONS` 只保留预算参数和[现有回调](../../src/nest/run.module.ts)。`INTERACTION_BROKER` 由工具执行和审批共用 |
| LarkModule | `LARK_BINDING` 通过 `useExisting: LARK_BRIDGE` 复用同一实例。LarkBindingStore 取自 `bridge.bindingStore`，禁用飞书时仍可查绑定 |
| HttpModule | 保留 `ALLOWED_ORIGIN`、`FULL_ACCESS_AVAILABLE` 和 `MCP_CONFIG` 的[现有取值](../../src/http/http.module.ts) |

### 3.3 RunRegistry 的构造函数改造

[RunRegistry](../../src/application/run-registry.ts) 只调用 `startRun`。将 `RunRegistryDeps["runService"]` 提取为 `RunStarter` 接口，用于构造参数和 `#runService` 字段，保留必传的取消信号。生产用 `@Inject(RunExecutionService)` 指定实现，单测只需提供 `startRun`。

```diff
+@Injectable()
 export class RunRegistry {
@@
-  constructor(deps: RunRegistryDeps) {
-    this.#runService = deps.runService;
-    this.#retentionMs = deps.retentionMs ?? 60_000;
-    this.#now = deps.now ?? (() => Date.now());
-    this.#eventLogMaxBytes = deps.eventLogMaxBytes;
+  constructor(
+    @Inject(RunExecutionService) runService: RunStarter,
+    @Optional() @Inject(RUN_REGISTRY_OPTIONS) options: RunRegistryOptions = {},
+  ) {
+    this.#runService = runService;
+    this.#retentionMs = options.retentionMs ?? 60_000;
+    this.#now = options.now ?? (() => Date.now());
+    this.#eventLogMaxBytes = options.eventLogMaxBytes;
   }
```

将 `eventLogMaxBytes` 并入 `RunRegistryOptions`，删除 `RunRegistryDeps`。Nest 也会解析带默认值的参数，`@Optional()` 允许生产省略配置，日志容量沿用 [RunEventLog](../../src/application/run-event-log.ts) 的默认值。单测仍可直接构造 `new RunRegistry(fakeRunExecutionService, { retentionMs: 100 })`。

## 4. HTTP 与应用服务分工

### 4.1 HTTP 入口与职责迁移

以取消 Run 为例，RunController 校验来源和会话访问权限，调用 `RunControlService.cancel(conversation, runId)`。服务检查归属和状态并发起取消，Controller 返回 `202 { runId, status: "cancelling" }`。

删除以下七个 Route 类。Controller 负责请求校验，只向服务传递业务参数和可选的 `AbortSignal`。新增业务错误携带 `code` 和可选的 `reason`，由 [HTTP 层](../../src/http/shared/http-error.filter.ts) 映射状态码和文案。

| 原 Route | 接管入口 | 调用对象 |
| --- | --- | --- |
| [WorkspaceProjectsRoutes](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/workspace-projects-route.ts)、[ProjectWorkspaceRoutes](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/project-workspace-routes.ts) | [WorkspaceController](../../src/http/workspaces/workspace.controller.ts) | 选目录和查项目调用 WorkspaceService，打开会话和查询创建操作调用 ConversationOpenService |
| [RunCancelRoute](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/conversation-run-cancel-route.ts)、[SubAgentCancelRoute](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/conversation-sub-agent-cancel-route.ts)、[RunSteerRoute](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/conversation-run-steer-route.ts) | [RunController](../../src/http/runs/run.controller.ts) | [RunControlService](../../src/application/run-control-service.ts) |
| [InteractionRoutes](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/interaction-routes.ts) | [InteractionController](../../src/http/interactions/interaction.controller.ts) | 普通响应调用 `broker.resolve`，文件授权调用 WorkspaceGrantInteractionService |
| [AttachmentRoute](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/conversation-attachment-route.ts) | [ConversationController](../../src/http/conversations/conversation.controller.ts) | 直接调用 `store.readAttachment`，保留归属检查及二进制响应头 |

普通 JSON 由 Nest 序列化，附件和 SSE 用 `@Res()` 直接写响应。三个 SSE handler 负责响应头、订阅、背压和断连。

| 用户操作 | 原 Route → 目标 handler | 事件来源 |
| --- | --- | --- |
| 发消息 | [RunSseRoute](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/conversation-run-sse-route.ts) → [RunStreamHandler](../../src/http/runs/run-stream-handler.ts) | `RunControlService.start` 返回 runId 后，从头订阅该 Run 的事件 |
| 刷新、重连或切回会话 | [RunEventsRoute](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/conversation-run-events-route.ts) → [RunEventsHandler](../../src/http/runs/run-events-handler.ts) | `RunControlService.inspectReplay` 通过后，按游标续传或获取快照，再接收实时事件 |
| 查看侧栏 | [RunActivityRoute](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/run-activity-route.ts) → [RunActivityHandler](../../src/http/runs/run-activity-handler.ts) | 先发送 Registry 的活跃 Run 快照，再推送各会话的 `run.state` |

**断连处理的职责迁移。** SSE 断连仍只取消订阅，Run 继续执行。选目录和文件授权的断连监听从 Route 移到 Controller，由 Controller 将[断连信号](../../src/http/shared/client-disconnect.ts)传给服务，在 `finally` 中释放监听。WorkspaceService 沿用原逻辑，将信号传给目录选择器和 Git，签发令牌前再次检查信号。

**新增断连检查。** 当前实现中，用户选完文件后若在 [realpath/stat](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/http/interaction-routes.ts) 等待期间断连，路径校验通过后仍可能提交批准。改造后，[WorkspaceGrantInteractionService](../../src/application/workspace-grant-interaction-service.ts) 在提交前执行 `signal?.throwIfAborted()`，通过后立即同步调用 `broker.resolve`。已提交的结果保留。

### 4.2 应用服务接口

#### WorkspaceService

```ts
type DirectoryIdentity = Awaited<ReturnType<ProjectInspection["inspectSelectedDirectory"]>>;

declare class WorkspaceService {
  selectWorkspace(signal?: AbortSignal): Promise<{ identity: DirectoryIdentity; selectionToken: string }>;
  describeProject(target: ProjectQueryTarget, signal?: AbortSignal): Promise<ProjectDescription | null>;
}
```

选目录只做[项目识别](../../src/application/project-inspection.ts)并签发令牌。令牌绑定本次选择的真实路径，可并行查询分支和 worktree。查询不消费令牌，普通目录返回 `null`。

#### ConversationOpenService

```ts
declare class ConversationOpenService {
  open(request: OpenConversationRequest, signal?: AbortSignal): Promise<OpenConversationResult>;
  inspectOperation(operationId: string): Promise<WorktreeOperationView | undefined>;
}
```

沿用[现有请求和结果类型](../../src/application/conversation-open-service.ts)。`open` 重新校验项目和工作目录，按需创建 worktree，仅在返回 `kind: "conversation"` 时消费本次令牌。创建响应丢失时，`inspectOperation` 读取操作日志，必要时核对 Git 登记。

#### RunControlService

网页发消息时，调用顺序为 `RunControlService.start → RunRegistry.start → RunExecutionService.startRun`。RunControlService 协调 Registry、store 和 queue，执行服务无需反向依赖 Registry。

```ts
declare class RunControlService {
  start(conversation: ConversationView, command: StartRunInput): Promise<{ runId: string }>;
  cancel(conversation: ConversationView, runId: string): { runId: string; status: "cancelling" };
  cancelChild(conversation: ConversationView, parentRunId: string, childRunId: string):
    { runId: string; status: string };
  assertSteeringAvailable(): void;
  steer(conversation: ConversationView, command: { runId: string; input: string }):
    { runId: string; seq: number; status: "queued" };
  inspectReplay(conversation: ConversationView, runId: string): void;
}
```

- `start` 接收通过[请求校验](../../src/http/runs/run-stream-handler.ts)的输入，从 [ConversationRunAccess](../../src/http/runs/conversation-run-access.ts) 返回的 `ConversationView` 取会话 ID，依次检查幂等键、[校验附件](../../src/attachments.ts)，再组装 [StartRunCommand](../../src/application/run-registry.ts) 交给 RunRegistry。
- `cancel` 和 `inspectReplay` 先按会话与 Run ID 查 Registry，未命中时调用 `findRunStatus` 查询会话历史。该函数从 ConversationRunAccess 迁入。
- `cancelChild` 先核对父 Run 归属，Registry 未命中时只查该父 Run 的子任务历史。
- `assertSteeringAvailable` 检查 store 和 queue 是否可用。`steer` 检查归档状态和活动 Run ID，从读取 ID 到入队之间没有 `await`。

#### WorkspaceGrantInteractionService

```ts
declare class WorkspaceGrantInteractionService {
  selectFile(interactionId: string, signal?: AbortSignal):
    Promise<{ interactionId: string; status: "accepted" | "idempotent" }>;
}
```

`selectFile` 先确认交互是待处理的文件授权，再打开选择器。只有选中的普通文件真实路径与 `canonicalPath` 一致，才向 broker 提交批准。过期和并发提交由 broker 裁决。

## 5. 生命周期

### 5.1 启动

宿主按 [Nest 生命周期](https://docs.nestjs.com/fundamentals/lifecycle-events) 完成初始化并开始监听后，返回 `{ url, close }`。

| 阶段 | 责任与顺序 |
| --- | --- |
| 宿主 | 校验配置，创建 ServerResourceCleanup 和 NodeAdapter，登记 adapter 原始 close |
| NestFactory.create | SQLite 工厂打开库后立即登记关闭，完成迁移才返回。依赖数据库的 Provider 此后才能读表。连接、定时器和子进程延迟到初始化或首次使用 |
| app.init 前 | 配置 CORS 和 Filter，创建实际 listener 并交给 ApplicationLifecycle，暂不监听 |
| InfrastructureLifecycle.onModuleInit | 标记中断的 worktree 操作，调用 recoverStaleRuns，再[初始化持久进程管理器](../../src/service-process-bootstrap.ts)。初始化失败时沿用记录日志、保留普通 Run 的策略，新增对已创建管理器的清理 |
| ApplicationLifecycle.onApplicationBootstrap | 将过期入站记录清理、定时器和 LarkClient 创建从飞书桥构造阶段移到 [bridge.start](../../src/lark/lark-bridge.ts)。仅启用飞书时创建 client 并连接。清理或构造失败则启动失败，WS 连接失败仅记录日志 |
| 宿主 listen | 返回实际 URL，桌面后端发送 ready |

[`NestFactory.create`](../../src/server-bootstrap.ts) 沿用 `bodyParser: false`、`abortOnError: false` 和 `logger: ["error"]`。HTTP 层继续自行读取请求体，Provider 创建失败时由宿主接管清理。

runtime 工厂注入 InfrastructureLifecycle，首次创建工作区 runtime 时才读取 manager。InfrastructureLifecycle 只依赖数据库、store、配置、选项和清理记录。飞书出站也在发送时读取 client，避免捕获初始化前的空值。

飞书桥新增启停保护，`start` 和 `shutdown` 各缓存首次 Promise，部分启动也能关闭，关闭后禁止重启。

### 5.2 新增共享清理记录

[Nest 12.7.2](../../package.json) 创建失败时不会自动回滚资源，关闭钩子的错误也可能只写日志。宿主和生命周期钩子共用一份 ServerResourceCleanup。例如迁移失败时，数据库工厂调用 `void cleanup.run("database").catch(() => {})` 后抛回迁移错误，宿主随后等待同一 Promise 并读取清理错误。

```ts
declare class ServerResourceCleanup {
  assertAcquiring(): void;
  register(key: CleanupKey, release: () => void | Promise<void>): void;
  beginClosing(): void;
  readonly isClosing: boolean;
  run(key: CleanupKey): Promise<void>;
  readonly errors: readonly { key: CleanupKey; error: unknown }[];
}
```

`CleanupKey` 取 §5.3 流程图中编号 ①–⑥ 对应的六个名称。资源工厂在获取资源前调用 `assertAcquiring()`，关闭开始后拒绝获取。每个 key 只登记一次。`beginClosing()` 同步、幂等地标记关闭。

宿主和数据库工厂按 §5.1 的时机登记 `adapter` 和 `database`。ApplicationLifecycle 和 InfrastructureLifecycle 在构造时分别登记 `drain` 和 `services`。实际 HTTP Server 交给 ApplicationLifecycle 时登记 `listener`，创建 MCP 连接池时登记 `mcp`。

`run` 立即执行已登记的释放动作，缓存首次 Promise，记录同步和异步错误。未登记时直接完成且不占用 key。相同错误对象只记录一次。

### 5.3 关闭顺序与失败处理

**已有行为。** [桌面后端](../../desktop/backend-entry.mjs) 收到退出消息或独立服务收到退出信号时，都调用 [宿主的 `close()`](../../src/server-bootstrap.ts)。重复调用返回同一个 Promise，包括失败结果。正常关闭仍先停止接收任务，再取消 Run、等待落库和飞书出站收尾，最后释放连接和底层资源。

#### 架构迁移 · 由 Nest 生命周期钩子协调关闭

当前宿主在 `app.close()` 前处理飞书、Run 和 HTTP 连接，在其后释放持久进程、SQLite 和 MCP。改造后，宿主仍发起关闭，AppModule 的 ApplicationLifecycle 在两个钩子中按图中编号逐项 `await cleanup.run(key)`，每步失败都记录错误并继续。第 ③ 步仍由 Nest 内部的 `dispose()` 执行。

```mermaid
flowchart TB
  Host["宿主调用 close()<br/>标记关闭，停止接收新连接"]
  Destroy["onModuleDestroy()<br/>本方案无清理任务"]
  subgraph Before["beforeApplicationShutdown()"]
    direction LR
    D["① drain<br/>停止飞书入站，取消 Run<br/>等待落库和飞书出站收尾"]
    L["② listener<br/>关闭残余 SSE 连接<br/>等待 HTTP Server 关闭"]
    D --> L
  end
  Adapter["Nest 内部 dispose()<br/>③ adapter<br/>关闭 NodeAdapter"]
  subgraph After["onApplicationShutdown()"]
    direction LR
    S["④ services<br/>停止持久服务进程"]
    DB["⑤ database<br/>关闭 SQLite"]
    M["⑥ mcp<br/>关闭 MCP 连接池"]
    S --> DB --> M
  end
  F["宿主 finally 兜底<br/>按序补做未执行的步骤"]
  Host -->|"app.close()"| Destroy
  Destroy --> Before --> Adapter --> After --> F
  classDef host fill:#eff6ff,stroke:#4677b5,color:#194376
  classDef hook fill:#fff,stroke:#339273,color:#175844
  classDef nest fill:#f1f3f7,stroke:#75849a,color:#263650
  class Host,F host
  class D,L,S,DB,M hook
  class Destroy,Adapter nest
  style Before fill:#effaf5,stroke:#86c9ac,color:#175844
  style After fill:#effaf5,stroke:#86c9ac,color:#175844
```

**① 飞书与 Run。** ApplicationLifecycle 调用 LarkModule 的 `bridge.shutdown(cancelRuns)`。飞书桥停掉定时器和 client，在宽限期结束后丢弃积压，再通过 `cancelRuns` 调用 RunModule 的 `RunRegistry.cancelAll()`。

**② 实际监听端口的 HTTP Server。** 宿主在调用 `app.close()` 前同步执行 `beginClosing()` 和 `ApplicationLifecycle.stopAccepting()`。后者只调用一次 `server.close()`，立即为回调 Promise 注册错误处理。等到第 ② 步调用 `closeAllConnections()` 后才等待该 Promise，避免 SSE 长连接阻塞第 ① 步的 Run 取消。

**③ Nest 的 NodeAdapter。** 宿主提供的 NodeAdapter 内部 Server 从未监听。Nest 调用 `adapter.close()`，通过 `cleanup.run("adapter")` 执行原始关闭方法。

**④–⑥ InfrastructureModule。** 若持久服务进程管理器已初始化，先执行 InfrastructureLifecycle 登记的 `manager.shutdown()`，等管理器写完最终状态后再关库。最后关闭 [McpServerPool](../../src/mcp/server-pool.ts)，等待在途连接并释放 transport。

#### 新增机制 · 宿主按步骤兜底并汇总错误

现有 `closeResources()` 已通过 `.finally()` 继续清理底层资源。迁移后，`prepareClose` 或 `dispose` 抛错可能跳过后续钩子。宿主在 `finally` 中按 ① → ⑥ 逐项调用 `cleanup.run(key)`，复用已执行步骤的 Promise，补做未执行的步骤。每步独立捕获失败，继续下一步。

例如，第 ③ 步 `adapter.close()` 抛错时，宿主复用前 3 步的结果，继续执行第 ④–⑥ 步。若 Nest 正常完成全部步骤，宿主只读取结果，数据库只关闭一次。

**启动失败。** 保留原启动错误，清理错误单独记录。宿主先标记关闭、停止已创建的 listener，有 app 就尝试 `app.close()`，随后清理所有已登记的资源。

- [数据库打开函数](../../src/infrastructure/sqlite/database.ts) 在返回前执行 PRAGMA。此时宿主尚未拿到数据库实例，因此改由打开函数在 PRAGMA 失败时立即关库。
- 当前监听失败时，宿主给 `bridge.shutdown` 传入空的取消回调。改造后即使端口占用，也会取消飞书已启动的 Run。仅在未监听或监听失败时忽略 `ERR_SERVER_NOT_RUNNING`。

**关闭失败。** 飞书桥改为分阶段处理错误。入站清理失败仍取消 Run，取消失败仍停止出站并等待 runBridge 收尾。宿主合并 `app.close()` 抛出的错误与 `cleanup.errors`，仅展开飞书桥的 [LarkBridgeShutdownError](../../src/lark/lark-bridge.ts)，保留依赖抛出的原始错误并按对象身份去重。单个错误原样抛出，多个错误用 `AggregateError`。

#### 新增行为 · 关闭期间拒绝启动新 Run

**当前实现。** 用户发送带图消息后，服务可能在图片校验期间开始关闭。停止监听只能阻止新连接，[RunRegistry.cancelAll()](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/application/run-registry.ts) 只能取消已登记的 Run。已接收的请求仍可能在图片校验结束后启动 Run，错过这次取消。

**本次改动。** `beginClosing()` 设置 ServerResourceCleanup 的 `isClosing` 标记，HTTP 入口和 RunControlService 共同读取它。

- **新请求**由 HTTP 入口直接拒绝。
- **已接收的请求**由 `RunControlService.start` 在会话访问检查完成后、查询幂等键前检查关闭标记。若还要异步校验附件，校验完成后再检查一次。最后一次检查通过后同步调用 `RunRegistry.start`，中间没有 `await`。

任一检查发现服务正在关闭，就不创建 Run。连接可写时返回 503 和 `{ error: { code: "SERVER_SHUTTING_DOWN", message: "Agent service is shutting down." } }`，不发送 SSE 响应头。

## 6. 文件改动

HTTP 保留单一 HttpModule，按业务目录组织 Controller 和 handler，shared 只放 HTTP 辅助逻辑。

```text
src/http/
├─ http.module.ts
├─ http.tokens.ts
├─ conversations/  conversation.controller.ts, conversation-list.ts, conversation-errors.ts
├─ workspaces/     workspace.controller.ts
├─ runs/           run.controller.ts, conversation-run-access.ts,
│                  run-stream-handler.ts, run-events-handler.ts, run-activity-handler.ts
├─ interactions/   interaction.controller.ts
├─ lark/           lark-binding.controller.ts
├─ mcp/            mcp-config.controller.ts
└─ shared/         client-disconnect.ts, http-error.filter.ts, http-response.ts,
                   origin-policy.ts, request-json.ts, sse.ts, static-files.ts,
                   trusted-origin.guard.ts
```

| 路径 | 改动 |
| --- | --- |
| [`tsconfig.json`](../../tsconfig.json) | 在 `compilerOptions` 中设置 `"emitDecoratorMetadata": true` |
| `src/nest/{app,server-context,infrastructure,conversation,run,lark}.module.ts` | 新增 6 个 Module |
| `src/nest/tokens.ts` | 新增共享 token |
| `src/nest/{infrastructure-lifecycle,application-lifecycle,server-resource-cleanup}.ts` | 新增 3 个启停与清理文件 |
| `src/application/{conversation-service,run-registry}.ts` | 改用构造函数注入，分离服务依赖和配置 |
| [`conversation-run-service.ts`](https://github.com/sakumashirayuki/westie/blob/67ad64e9a11662aefa1a6c567494df7ead432c4b/src/application/conversation-run-service.ts) → [`src/application/run-execution-service.ts`](../../src/application/run-execution-service.ts) | 类名改为 RunExecutionService，配置类型改为 RunExecutionServiceOptions，改用构造函数注入，同步更新引用和测试文件名 |
| [`project-services.ts`](../../src/application/project-services.ts) | 移除 createOpenService 及仅供它使用的 conversationStore、workspaceRuntimeProvider 入参 |
| `src/application/workspace-service.ts` | 新增 WorkspaceService，迁入选目录、describeProject、项目查询逻辑和 ProjectQueryTarget、ProjectDescription |
| [`conversation-open-service.ts`](../../src/application/conversation-open-service.ts) | 改用构造函数注入，与 WorkspaceService 复用 ConversationStore.findConversationProject 和 GitProjectService.verifyProject |
| `src/application/{run-control-service,workspace-grant-interaction-service}.ts` | 新增 RunControlService 和 WorkspaceGrantInteractionService |
| [`server-bootstrap.ts`](../../src/server-bootstrap.ts) | 用 AppModule 创建 Nest 应用，移除手工业务装配。在 `app.init()` 前将 listener 交给 ApplicationLifecycle，初始化成功后开始监听，负责关闭和失败兜底 |
| [`server.ts`](../../src/server.ts) | 将 `createAgentHttp` 改为生产和测试共用的 `configureAgentHttp(app, adapter, httpOptions, isClosing)`，配置 CORS 和 Filter，返回尚未监听的 listener |
| `src/http/` | 移动 20 个文件（含三个 handler 改名），删除七个 Route。移除可由类型推断的 `@Inject` |
| [`http.module.ts`](../../src/http/http.module.ts)、[`http.tokens.ts`](../../src/http/http.tokens.ts) | 移除 HttpDependencies、HttpModule.register 和 WORKSPACE_SELECTION。HttpModule 移除 RunRegistry 的本地注册，改用 RunModule 导出的实例 |
| [`lark-bridge.ts`](../../src/lark/lark-bridge.ts) | 资源延迟到 start、启停幂等、分阶段清理 |
| [`database.ts`](../../src/infrastructure/sqlite/database.ts)、[`service-process-bootstrap.ts`](../../src/service-process-bootstrap.ts) | 资源取得后初始化失败的局部回滚 |
| [`test/support/http-server.ts`](../../test/support/http-server.ts) | 在测试夹具中创建测试应用，调用 `configureAgentHttp`。关闭 listener 后仍需关闭测试应用 |
| 受影响的测试 | 迁移构造函数和 `createOpenService` 调用，更新测试模块与导入路径 |
| [`package.json`](../../package.json)、[`package-lock.json`](../../package-lock.json) | 新增开发依赖 `@nestjs/testing`，锁定版本 12.7.2 |

## 7. 保持不变

- HTTP 行为变化限于文件授权提交前的断连检查（§4.1）和服务关闭期间的请求拦截（§5.3）。其他协议、校验顺序、错误映射、CORS、Origin、静态页面和前端操作保持不变。
- [Agent 执行](../../src/agent-loop.ts)、子 Agent、工具权限、审批、steering、归档互斥、回传草稿及飞书绑定、去重和回复策略保持不变。
- 保留宿主接口、进程关系和沙箱边界。CLI、runtime、工具和 Agent 核心保持框架独立。
- 飞书、Run、持久服务、MCP 和[桌面后端](../../desktop/backend-process.mjs)沿用现有超时与强制终止策略。各阶段独立计时，累计清理耗时仍可能超过桌面端 20 秒的退出等待上限。

**SQLite 沿用 v11，无新增 DDL。** 继续使用[现有迁移](../../src/infrastructure/sqlite/migrations.ts)和[版本检查](../../src/infrastructure/sqlite/schema.ts)。启动时，[recoverStaleRuns](../../src/infrastructure/sqlite/sqlite-conversation-store.ts) 在同一事务中将中断 Run 标为 `failed`（`RUN_INTERRUPTED`）并[恢复转录](../../src/infrastructure/sqlite/run-transcript.ts)。

## 8. 迁移与验收

### 8.1 实施与回退

先用临时库和隔离的数据副本验证迁移、恢复与回退。选择无活动 Run 的窗口停服，完整备份 SQLite（含必要的 WAL 等配套文件），重启切换构建。连接和内存队列随进程结束。

**直接回退须使用兼容 v11 的完整构建及锁文件。** 仅支持 v10 的构建会拒绝打开升级后的库。禁止手改 `user_version` 或删库重建。

### 8.2 自动化与产品验收

单元测试直接传入替身，测试夹具集中适配新构造函数。应用编排测试保留真实服务，将 picker、store 或 queue 设为 `undefined` 验证能力检查。HTTP 测试用 `overrideModule` 替换 Infrastructure、Conversation、Run、Lark 四个模块，通过替身验证能力缺失时的 501 响应。生产装配测试使用完整 AppModule、临时库、假模型和假 launcher。

| 范围 | 必须证明 |
| --- | --- |
| Module 与实例 | 完整 AppModule 能解析 RunControlService 和 WorkspaceGrantInteractionService，宿主覆盖选项生效。HTTP 和飞书共用 Registry、queue、会话服务。gate、broker、两类授权存储在应用内唯一，两个 app 彼此隔离 |
| 构造函数注入 | 用 `tsc` 构建后，ConversationRunAccess 自动取得共享的 ConversationService，两个配置 token 分别生效。省略 RUN_REGISTRY_OPTIONS 时 RunRegistry 能启动，调用 RunExecutionService 替身的 startRun 并传入取消信号。直接构造时仍可覆盖保留时间、时钟和日志容量 |
| [迁移](../../test/sqlite-migrations.test.ts) | 迁移先于业务读表。v10 升至 v11，v11 可重开，v12 被拒绝。用回退构建打开升级后的副本并读取已有会话 |
| [中断恢复](../../test/run-transcript-recovery.test.ts) | 接收输入前按序合入工具结果、清空暂存表，在容量内补齐缺失的子报告。再次重启无重复 |
| 正常关闭回归 | 活动 Run 正常取消落库，SSE/watch 不阻塞，端口释放、数据库实际关闭一次且可重开，重复 close 返回同一 Promise |
| 新增关闭保护 | 关闭期间经 keep-alive 到达入口的新请求返回 503。A 正在运行，分别暂停 B 的目录探测和附件校验，待 A 收到取消信号后恢复 B。断言 A 落库为 cancelled，B 无新 Run、无 SSE，连接可写时收到 `503 SERVER_SHUTTING_DOWN` |
| 失败清理 | create/init/listen、prepareClose、adapter、飞书、manager 失败均尝试后续资源，无 timer/子进程遗留，原启动错误保留，独立清理错误不丢失也不重复 |
| 飞书启停 | 构造不建定时器和 client，重复 start 只启动一次。禁用时仍清理过期记录，不连接飞书。启用后能发送，WS 失败仍可用 HTTP。部分启动、取消回调失败及重复关闭均释放资源一次 |
| HTTP 兼容性 | 七个 Route 已移除，业务方法不接收 HTTP 对象。验证状态码、请求限制、错误优先级、文案和 HEAD/Allow 保持不变。steering 在读请求体前调用 `assertSteeringAvailable`，能力缺失时返回 501 |
| Run 与 SSE | 幂等命中优先于图片校验，返回原 Run ID 且不重复开轮。覆盖取消归属、历史回退、子 Run 终态、steering 错配与满队列、断线续传、快照、背压和游标 |
| [工作区选择与查询](../../test/project-worktree.test.ts) | 取消或断连不签发令牌。同一令牌可并行查询分支和 worktree，响应按接口裁剪，关闭弹窗后无新会话。已登记项目可直接用 projectKey 查询 |
| 打开会话 | 用查询后的令牌打开会话。创建失败不消费令牌，成功后令牌失效。创建操作仍可按 operationId 查询 |
| 项目校验 | 同一未登记的 Git 项目 key，查询分支返回 404，打开主工作目录返回 409，错误码均为 `PROJECT_NOT_FOUND` |
| 新增文件授权断连保护 | 暂停 stat，等断连信号触发后恢复。无并发操作且未过期时，审批仍 pending，grant store 无读授权。选错可重试，过期和并发提交按 broker 结果响应 |
| 资源与宿主 | MCP 关闭等待在途连接，manager 落库后再关 DB。核对桌面 ready/退出、独立服务信号、评测和 CLI |

产品复验覆盖以下流程。

1. 网页选目录 → 查 branches/worktrees → 建会话 → 发消息 → 流中刷新 → steering → 取消。
2. 工具审批分别批准和拒绝。文件授权先取消或选错，再选正确文件。另验分叉、回传和归档冲突。
3. 飞书绑定 → 开轮 → 网页查看、审批和取消，核对跨渠道共享状态。
4. Run 使用 MCP/持久服务 → 桌面退出 → 重启恢复，独立服务信号退出与 CLI 单轮运行。
5. 端口占用、缺模型凭证启动失败，核对错误和资源清理。

实施时运行 `npm run check`、适用 server/web/desktop 测试和 e2e。先检查 `MY_AGENT_HARNESS_SANDBOX`，为 seatbelt 或 full-access-tagged 时，跳过真正启动 macOS Seatbelt 的用例，mock 用例照常执行，并列明“待宿主验证”。

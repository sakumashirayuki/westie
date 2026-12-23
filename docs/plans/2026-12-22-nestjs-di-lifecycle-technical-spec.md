# Westie 应用层依赖注入与生命周期管理重构

2026-12-22 · 基线 `67ad64e` · [第一阶段方案](2026-12-17-nestjs-server-migration-technical-spec.md) · [PR #14](https://github.com/sakumashirayuki/westie/pull/14)

本次重构将业务服务的创建、共享和启停交给 NestJS。业务类保留普通 TypeScript 构造函数。HTTP 层删除七个 Route 类，Controller 和 SSE handler 直接调用应用服务。

## 1. 当前实现

### 1.1 服务装配与共享

[`server-bootstrap.ts`](../../src/server-bootstrap.ts) 手动创建数据库、运行时、会话服务、Run 服务和飞书桥，再通过 [`HttpModule.register()`](../../src/http/http.module.ts) 的 `useValue` 交给 Nest。Nest 已负责 HTTP 路由、Controller、Guard、Pipe、Filter 和 HTTP 层依赖注入。

网页发消息时，`runs:stream` 通过 RunRegistry 启动 ConversationRunService，后者在 SQLite 创建 Run、加载工作区工具并调用模型。网页通过 SSE 接收事件。飞书也能开轮，两端运行中追加的消息（steering）进入同一个 RunSteeringQueue。

每个应用实例内需要共享以下对象。

| 对象 | 使用方 / 作用 |
| --- | --- |
| ConversationService、ConversationStore | HTTP、飞书、会话打开和 Run 使用同一会话数据 |
| RunRegistry、RunSteeringQueue | 网页能查看和取消飞书启动的 Run，两端都能追加消息 |
| ConversationArchiveGate | 会话服务和 Run 服务通过同一实例保证归档与开轮互斥 |
| InMemoryInteractionBroker、两类 grant store | 工具执行与 HTTP 审批共享待处理交互和授权 |
| 模型、workspace runtime | Run 与回传草稿复用模型和预算配置，工作区工具复用 runtime 缓存 |

### 1.2 启停与资源归属

[`server-main.ts`](../../src/server-main.ts)、[Electron 后端](../../desktop/backend-entry.mjs)和[评测入口](../../scripts/eval-server.mjs)处理信号或 IPC，统一使用 `startAgentServer()` 返回的 `{ url, close }`。[`CLI`](../../src/index.ts) 直接调用 Agent 核心、工具和 MCP。

- 启动时，宿主迁移 SQLite、恢复 worktree 和中断 Run，初始化持久进程管理器，创建业务服务和飞书桥，再初始化 Nest、启动飞书、监听 HTTP。
- 关闭时，宿主停止接收连接，依次处理飞书入站、Run 取消、飞书出站、残余连接，再关闭 Nest、持久进程、SQLite 和 MCP。

[`server.ts`](../../src/server.ts) 用 Nest 的 NodeRouter 创建实际监听的 HTTP Server。NodeAdapter 的内部 Server 从未监听，`app.close()` 只负责后者。

## 2. 问题与设计选择

| 当前问题 | 目标做法与取舍 |
| --- | --- |
| bootstrap 逐层传参，HTTP 与飞书靠手工传递共享实例 | 每个共享 Provider 只在所属模块注册一次，通过 imports/exports 共享。业务类用 `useFactory` 保留现有 options 和独立测试，模块负责参数映射 |
| 业务装配与启停交错，飞书桥构造时就清理数据、创建定时器和 SDK client | 两个生命周期 Provider 分别负责基础设施和应用启停。Nest 创建失败时宿主拿不到 app，因此宿主与钩子共用一份清理记录 |
| Controller 经六个 JSON Route 转发，业务判断散落在 Route 和 SSE 中 | 将目录选择并入 ConversationOpenService（下称 OpenService），新增 Run 控制与文件授权服务。HTTP 保留校验、响应和连接管理 |

模块划分参考 Nest [Modules](https://docs.nestjs.com/modules)、[Custom providers](https://docs.nestjs.com/fundamentals/custom-providers) 和 Vendure [ServiceModule](https://github.com/vendure-ecommerce/vendure/blob/master/packages/core/src/service/service.module.ts) 的业务与 API 分离方式。资源工厂和释放参考 [TypeOrmCoreModule](https://github.com/nestjs/typeorm/blob/master/lib/typeorm-core.module.ts)，沿用 `node:sqlite` 和项目迁移机制。

## 3. 目标模块与依赖注入

### 3.1 模块划分

模块都在同一后端进程中，箭头表示 Nest 的 imports 关系。

```mermaid
flowchart TD
  App["新增 AppModule"] --> Context["新增 ServerContextModule.forRoot"]
  App --> Infra["新增 InfrastructureModule"]
  App --> Conv["新增 ConversationModule"]
  App --> Run["新增 RunModule"]
  App --> Lark["新增 LarkModule"]
  App --> HTTP["修改 HttpModule"]
  HTTP --> Infra
  HTTP --> Conv
  HTTP --> Run
  HTTP --> Lark
  Lark --> Infra
  Lark --> Conv
  Lark --> Run
  Run --> Infra
  Run --> Conv
  Conv --> Infra
  classDef added fill:#e6f4ea,stroke:#348555,color:#163d25
  classDef changed fill:#e8f0fe,stroke:#4169a1,color:#17385f
  class App,Context,Infra,Conv,Run,Lark added
  class HTTP changed
```

| Module | Provider / 职责 | exports |
| --- | --- | --- |
| ServerContextModule | 宿主配置、启动选项、ServerResourceCleanup，唯一的 global 模块 | SERVER_CONFIG、SERVER_OPTIONS、ServerResourceCleanup |
| InfrastructureModule | SQLite/stores、grants、模型、MCP、runtime、两类 picker、InfrastructureLifecycle | 基础能力及 SUPPORTS_IMAGE_INPUT，Lifecycle 保持私有 |
| ConversationModule | ProjectServices、archive gate、ContextBudget、会话服务、OpenService、MemoryRuntime | ConversationService、OpenService、gate、MEMORY_RUNTIME |
| RunModule | broker、audit sink、executor、queue、RunService、Registry、两个新增应用服务 | broker、queue、Registry、两个新增服务 |
| LarkModule | 一份 LarkBridge，绑定视图和绑定 store 从桥取得 | LARK_BRIDGE、LARK_BINDING、LarkBindingStore |
| HttpModule | Controller、三个 SSE handler、ConversationRunAccess、HTTP 配置 | 无 |
| AppModule | 组合模块，注册 ApplicationLifecycle | 无 |

宿主调用 `AppModule.register(config, options, cleanup)`，每个 app 只调用一次 `ServerContextModule.forRoot`。配置、选项和清理记录用 `useValue` 注册，仅在该 app 内共享。

### 3.2 Provider 与 token

例如 RunModule 注入 `CONVERSATION_STORE` 时，得到 InfrastructureModule 创建的 SQLiteConversationStore。类直接作注入标识（token），接口用共享的 Symbol。跨模块 token 定义在 `src/nest/tokens.ts`，HTTP 专用 token 留在 `http.tokens.ts`。

- 业务服务使用默认单例作用域。AbortController、事件日志和子 Agent coordinator 仍按 Run 创建。
- [`tsconfig.json`](../../tsconfig.json) 未启用 `emitDecoratorMetadata`。Controller 用 `@Controller`，生命周期适配器用 `@Injectable`，构造参数显式写 `@Inject`，工厂写 `inject` 数组。
- [ProjectServices](../../src/application/project-services.ts) 先提供项目能力供 ConversationService 使用，再由 `createOpenService(conversationService)` 创建 OpenService。目录选择、查询与打开会话复用 ProjectServices 中的项目识别和选择令牌存储，删除 `WORKSPACE_SELECTION`。
- LarkBridge 工厂只组装对象。`LARK_BINDING` 用 `useExisting: LARK_BRIDGE`，LarkBindingStore 工厂返回 `bridge.bindingStore`，关闭飞书时仍可查询绑定。

| 配置 / token | 来源、必填性与含义 |
| --- | --- |
| SERVER_CONFIG | 宿主 loadAgentServerConfig 的必填结果，保持现有校验和默认值 |
| SERVER_OPTIONS | 宿主可选输入，默认 `{}`，字段见下表 |
| SQLITE_DATABASE / CONVERSATION_STORE | Infrastructure 必填输出，分别是迁移就绪的数据库与会话存储 |
| LLM_PROVIDER / PROJECT_SERVICES / MEMORY_RUNTIME | 必填的现有模型、项目能力、记忆运行时 |
| INTERACTION_BROKER | RunModule 必填输出，共享审批状态 |
| HOST_DIRECTORY_PICKER / HOST_FILE_PICKER | 生产必填。目录选择器用工厂接受宿主覆盖，文件选择器用 `useClass: MacOsHostFilePicker`。测试可提供 `undefined` 验证 501 |
| LARK_BRIDGE / LARK_BINDING | 必填，分别供生命周期和 HTTP 使用 |
| ALLOWED_ORIGIN / FULL_ACCESS_AVAILABLE | HttpModule 由配置提供 allowedOrigin（可缺省）和 isLoopbackBindHost(host)（必填） |
| SUPPORTS_IMAGE_INPUT | 必填，取 `resolveSupportsImageInput(provider)` 的结果，供会话详情与开轮校验共用 |
| MCP_CONFIG | 生产必填，HttpModule 提供 `{ homeDir: homedir(), probe: probeMcpServer }` |

| 启动选项 | 必填性 / 默认值与用途 |
| --- | --- |
| port | 可选，默认 config.port，传 `0` 时由系统分配端口 |
| hostDirectoryPicker | 可选，默认 MacOsHostDirectoryPicker |
| sandboxRunnerFactory | 可选，默认现有 executionMode 对应实现 |
| gitExecutable | 可选，默认 PATH 中的 git |
| worktreeRoot | 可选，默认 `~/.westie/worktrees` |
| serviceLauncher | 可选，默认 MacOsServiceSandboxLauncher |

### 3.3 以 RunRegistry 为例

将 [server-bootstrap.ts](../../src/server-bootstrap.ts) 中的实例创建移到 RunModule 的 providers，导出 RunRegistry，删除 [HttpModule](../../src/http/http.module.ts) 中的 `{ provide: RunRegistry, useValue: options.registry }`。

```diff
-    const runRegistry = new RunRegistry({
-      runService: conversationRunService,
-    });
+    {
+      provide: RunRegistry,
+      inject: [ConversationRunService],
+      useFactory: (runService: ConversationRunService) =>
+        new RunRegistry({ runService }),
+    },
```

会话工厂和 RunService 工厂注入同一份 gate、模型与预算配置。前者为回传草稿注入 ContextBudget，后者保留 runtime、executor 和现有的指令、Stop Hook、技能、附件、记忆、MCP、steering 回调。

## 4. HTTP 与应用服务分工

### 4.1 职责迁移

以取消 Run 为例，`RunController` 校验来源和会话访问权限，再调用 `control.cancel(conversation, runId)`。应用服务检查 Run 归属和状态，发起取消。Controller 返回 `202 { runId, status: "cancelling" }`。

| 当前组件 | 目标处理 |
| --- | --- |
| [WorkspaceProjectsRoutes](../../src/http/workspace-projects-route.ts) | 删除。Controller 保留 schema、来源检查、断连和响应映射，选择目录交给 OpenService.selectWorkspace |
| [ProjectWorkspaceRoutes](../../src/http/project-workspace-routes.ts) | 删除。Controller 校验 projectKey 与 selectionToken 二选一，调用 OpenService.describeProject，按 branches/worktrees 裁剪结果，普通目录保留空列表 |
| [RunCancelRoute](../../src/http/conversation-run-cancel-route.ts)、[SubAgentCancelRoute](../../src/http/conversation-sub-agent-cancel-route.ts)、[RunSteerRoute](../../src/http/conversation-run-steer-route.ts) | 删除。ConversationRunControlService 承接取消、子 Run 取消和 steering |
| [InteractionRoutes](../../src/http/interaction-routes.ts) | 删除。普通 respond 直接调用 broker.resolve，选择文件授权交给 WorkspaceGrantInteractionService |
| [AttachmentRoute](../../src/http/conversation-attachment-route.ts) | 删除。ConversationController 直接调用 store.readAttachment，保留归属检查及二进制 headers |
| [RunSseRoute](../../src/http/conversation-run-sse-route.ts)、[RunEventsRoute](../../src/http/conversation-run-events-route.ts) | 改为 handler。控制服务判断开轮与历史状态，handler 负责 SSE 响应头、订阅、背压和断连 |
| [RunActivityRoute](../../src/http/run-activity-route.ts) | 改名 handler，继续使用 Registry 活动事件 API |
| [ConversationRunAccess](../../src/http/conversation-run-access.ts) | 保留 HTTP 访问检查，返回已读取 ConversationView，findRunStatus 移入控制服务 |

应用服务只接收业务参数和可选的 AbortSignal。普通 JSON 由 Nest 序列化，固定状态用 `@HttpCode`，动态状态和断连监听用 `@Res({ passthrough: true })`。SSE 和附件用 `@Res()`。

### 4.2 应用接口

RunRegistry 已依赖 ConversationRunService，故由独立的 ConversationRunControlService（`control`）组合 Registry、store 和 queue。WorkspaceGrantInteractionService（`grants`）负责选择文件和路径校验，broker 专注审批状态。

```ts
await control.start(conversation, { input: "解释这个仓库", maxSteps: 8 });
// { runId: "run-1" }
control.steer(conversation, { runId: "run-1", input: "先解释，再修改" });
// { runId: "run-1", seq: 0, status: "queued" }
await grants.selectFile("interaction-1", signal);
// { interactionId: "interaction-1", status: "accepted" }
```

| 方法 | 输入来源 / 必填性 | 结果与责任 |
| --- | --- | --- |
| OpenService.selectWorkspace(signal?) | 可选 HTTP watcher signal，注入共享 picker/ProjectInspection/SelectionTokenStore | 返回 `{ identity, selectionToken }`，缺 picker 返回能力不可用错误 |
| control.assertSteeringAvailable() | 无参数，检查测试中可能缺省的 store/queue | 保持读取 body 前的 501 次序 |
| control.start(conversation, command) | 会话与命令必填，字段见下表 | 校验通过后调用 Registry.start，返回 `Promise<{ runId: string }>` |
| control.cancel(conversation, runId) | 会话与路径 ID 必填 | `{ runId, status: "cancelling" }`，区分缺失、不活跃、已结束 |
| control.cancelChild(conversation, parentRunId, childRunId) | 会话与两个路径 ID 必填 | `{ runId, status }`，优先 Registry.cancelChild，缺失时查持久历史 |
| control.steer(conversation, command) | 必填 runId、trim 后 input | 检查归档、活动 Run 和 ID，再 enqueue，活动状态读取至入队之间无 await |
| control.inspectReplay(conversation, runId) | 会话与路径 ID 必填 | Registry 有记录时由 handler 选择快照或增量订阅，缺记录时按历史区分 404、410 不可回放或已结束 |
| grants.selectFile(interactionId, signal?) | 路径 ID 必填，watcher signal 可选 | inspect → picker → realpath/stat → 路径匹配 → broker.resolve，结果沿用 accepted/idempotent |

访问检查返回的 ConversationView 作为 `conversation` 传入，会话 ID 只取自该对象。`command` 定义在应用层，HTTP 传入通过 schema 校验的字段。

| start command 字段 | 来源 / 必填性 / 默认值 | 语义 |
| --- | --- | --- |
| input | HTTP schema trim 后的 string，必填 | 无附件时须非空的用户输入 |
| maxSteps | HTTP body，可选 number | 缺省使用 RunService 现有默认值 |
| idempotencyKey | HTTP body，可选 string，有附件时必填 | 原值传入，在当前会话内查询已接受的 Run |
| attachments | HTTP body，可选数组，无默认数组 | 每项为 name、mediaType、data，经过 validateAttachments 后交给 Registry |
| attachments[].name | 必填 string | 文件名 |
| attachments[].mediaType | 必填 string | 声明的图片 MIME 类型，与内容一同校验 |
| attachments[].data | 必填 string | Base64 编码的图片数据 |

新增业务错误包含 `code` 和可选的 `reason`，如 `RUN_NOT_ACTIVE` 的 `inactive` 或 `ended`。HTTP 负责映射状态码和文案，沿用已有的幂等、附件、队列异常及 OpenConversationError。

### 4.3 关闭与断连

**关闭期间开轮。** 当 [cancelAll](../../src/application/run-registry.ts) 开始取消会话 A 时，会话 B 的请求可能仍在等目录探测或图片校验。此时 B 还没有 Run，停止监听无法阻止它稍后开轮。

RunModule 工厂给 `control` 传入 `isClosing: () => cleanup.isClosing`，与 HTTP 入口共用状态。`control.start` 在会话访问完成后、查幂等键前检查一次，若异步校验了附件则在校验后再检查。最后一次检查与 `Registry.start` 之间没有 `await`。若已开始关闭，应用服务抛出 `SERVER_SHUTTING_DOWN`，不创建 Run。连接可写时，HTTP 返回 503 和 `{ error: { code: "SERVER_SHUTTING_DOWN", message: "Agent service is shutting down." } }`，不发送 SSE 响应头。正常服务时幂等命中仍返回 `409 RUN_ALREADY_ACCEPTED` 和原 Run ID。

**选择器断连。** Controller 将[断连信号](../../src/http/client-disconnect.ts)传给应用服务，在 `finally` 释放监听。Controller 捕获断连引起的中止，结束请求并保留已提交的操作。

- 目录选择将信号传到 picker 和 Git，签发令牌前检查信号。
- 文件选择器返回后，[realpath/stat](../../src/http/interaction-routes.ts) 仍可能在等待。确认是普通文件且路径等于 `canonicalPath` 后，执行 `signal?.throwIfAborted()`，随即同步调用 `broker.resolve`。断连时跳过审批提交，过期或并发提交由 broker 裁决。

### 4.4 目录与协议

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

保留单一 HttpModule。schema 和响应映射放在对应的 Controller，shared 只放 HTTP 辅助逻辑。各入口保留原校验顺序，确保多个条件同时不满足时返回相同的首个错误。

| 入口 | 校验顺序 |
| --- | --- |
| steer | 能力 → schema 和字节限制 → 会话访问 → 运行状态 |
| stream | schema 和大小 → 会话访问 → 幂等 → 图片能力与附件 |
| open | JSON 和 schema → 能力 → Full Access → 项目解析 |
| select-file | picker 能力 → 交互状态与类型 → 文件选择和路径校验 |

stream/steer 继续使用 `@All`。普通 JSON GET 保留默认 HEAD。两个 SSE GET 和附件显式拒绝 HEAD，附件仅 GET，拒绝响应保持 `Allow: GET, OPTIONS`。URL、转义冒号、`@Param` 解码、code/message/retryable、X-Run-Id、Last-Event-ID 均不变。

| 限制对象 | 单位 | 现有上限 / 默认值 | 处理 |
| --- | --- | --- | --- |
| 选择令牌 TTL | ms | 300,000 | 过期按原规则拒绝，成功 open 后消费 |
| steering / 待处理队列 | UTF-8 bytes / 条 | 16 × 1024 / 4 | 保留原 422 / 409，应用层继续执行字节与队列约束 |
| Run JSON / 仅 input 和 maxSteps 的序列化结果 | bytes | 27 MiB / 64 KiB | HTTP 保留 413 |
| maxSteps | 步 | 提供时为 1–512 的整数 | 原 schema 校验，缺省交给 RunService |
| idempotencyKey | JS 字符串长度 | 1–128，且非全空白 | 原 schema 校验，保留原值 |
| attachments | 张 / decoded bytes | 1–4 张，每张 5 MiB | 数量由 schema 校验，文件名、JPEG/PNG 内容及像素限制继续复用 validateAttachments |
| runs:watch 心跳 | ms | 30,000 | 连接释放时清 timer |

## 5. 生命周期

### 5.1 启动

以 `startAgentServer({ port: 0 })` 为例，宿主在初始化和监听都成功后返回 `{ url: "http://127.0.0.1:49152", close }`。端口由操作系统分配。按 [Nest 生命周期](https://docs.nestjs.com/fundamentals/lifecycle-events)，Provider 通过依赖关系确定创建顺序，所有模块初始化后才启动飞书。

| 阶段 | 责任与顺序 |
| --- | --- |
| 宿主 | 校验配置，创建 ServerResourceCleanup 和 NodeAdapter，登记 adapter 原始 close |
| NestFactory.create | SQLite 工厂打开库、登记关闭、完成迁移后才返回。其他工厂同步装配对象，连接、定时器与子进程延迟到初始化或首次使用 |
| app.init 前 | 配置 CORS 和 Filter，创建实际 listener 并交给 ApplicationLifecycle，暂不监听 |
| InfrastructureLifecycle.onModuleInit | 标记中断的 worktree 操作，调用 recoverStaleRuns，再[初始化持久进程管理器](../../src/service-process-bootstrap.ts)。管理器初始化失败时清理已取得的实例，记录日志，保留普通 Run |
| ApplicationLifecycle.onApplicationBootstrap | 调用 [bridge.start](../../src/lark/lark-bridge.ts) 清理过期入站记录并启动定时器。启用飞书时再构造 LarkClient 并连接。清理或构造失败则启动失败，WS 连接失败仅记录日志 |
| 宿主 listen | 返回实际 URL，桌面后端发送 ready |

[`NestFactory.create` 的三个选项](../../src/server.ts)沿用现有配置。

| 参数 | 显式取值 | 作用 |
| --- | --- | --- |
| bodyParser | `false` | HTTP 层自行读取请求体，保留校验顺序和字节限制 |
| abortOnError | `false` | Provider 创建失败时抛给宿主，由宿主清理 |
| logger | `["error"]` | 沿用现有日志级别 |

runtime 工厂注入同模块的 InfrastructureLifecycle，在创建工作区 runtime 时读取可选的 manager。InfrastructureLifecycle 只依赖数据库、store、配置、选项和清理记录。飞书 outbound 也在发送时读取 client，避免捕获初始化前的空值。

### 5.2 清理记录

[Nest 12.7.2](../../package.json) 创建失败时不会自动回滚资源，关闭钩子的错误也可能只写日志。宿主与生命周期钩子通过 ServerResourceCleanup 共享释放动作和错误。例如迁移失败时，数据库工厂立即执行 `void cleanup.run("database").catch(() => {})` 并抛回迁移错误，宿主随后等待同一个 Promise 并读取清理错误。

| cleanup 接口 | 契约 |
| --- | --- |
| assertAcquiring() | 资源工厂在副作用前调用，关闭已开始则拒绝获取 |
| register(key, release) | 固定 key 只注册一次，release 为 `() => void \| Promise<void>` |
| beginClosing() / isClosing | 同步、幂等地标记关闭，listener 和 control.start 读取同一状态 |
| run(key) | 首次立即执行并捕获同步/异步失败，永久缓存 Promise，未登记项完成且不占用 key |
| errors | 保存原错误及 key，相同错误对象只记录一次 |

### 5.3 关闭顺序与失败处理

宿主统一处理信号和 IPC。`close()` 使用普通方法，永久缓存第一次返回的 Promise，包括失败结果。

1. 同步调用 `beginClosing()` 和 `ApplicationLifecycle.stopAccepting()`。后者幂等调用实际 listener 的 `server.close`，立即为回调 Promise 注册错误处理，暂不等待。此后到达入口的请求与在途开轮共用 §4.3 的 503 响应。
2. 调用 `app.close()`。ApplicationLifecycle 在 `beforeApplicationShutdown` 排空请求，在 `onApplicationShutdown` 释放底层资源。
3. 宿主在 `finally` 中按下表顺序逐项调用 `cleanup.run(key)`。钩子和宿主复用同一 Promise，每步独立捕获失败并继续。

| key | 登记时机 | 正常释放位置与操作 |
| --- | --- | --- |
| drain | ApplicationLifecycle 构造时 | `beforeApplicationShutdown` 确保入口已关闭，调用 `bridge.shutdown(cancelRuns)`，等待 Run 终态落库和飞书出站收尾 |
| listener | listener 交给 ApplicationLifecycle 时 | 同一钩子在 drain 后调用 `closeAllConnections()` 关闭残余 SSE，再等 server.close 回调 |
| adapter | 创建 NodeAdapter 时 | 将 adapter.close 包装为 `cleanup.run("adapter")`，Nest dispose 执行原始 close |
| services | InfrastructureLifecycle 构造时 | `onApplicationShutdown` 读取已初始化的 manager，等待 shutdown 完成 |
| database | 打开 SQLite 后、迁移前 | 同一钩子在 manager 收尾后关闭共享数据库 |
| mcp | 创建 McpServerPool 时 | 同一钩子最后关闭 [pool](../../src/mcp/server-pool.ts)，等待在途连接并释放 transport |

飞书桥清除定时器、停 client、等待入站宽限并丢弃积压，再由 `cancelRuns` 调用 `Registry.cancelAll`。入站失败仍取消 Run，取消失败仍停 outbound 并等待 runBridge。start 和 shutdown 各缓存一次 Promise，部分启动也能关闭，关闭后禁止重启。

- **启动失败**时先标记关闭，已创建的 listener 停接连接，有 app 则尝试关闭，再按表清理。PRAGMA 在数据库返回前失败，由打开函数局部关库。仅未监听或监听失败时忽略 `ERR_SERVER_NOT_RUNNING`。端口占用时也要取消飞书已启动的 Run。清理错误单独记录，始终抛出原启动错误。
- **关闭失败**时，即使 prepareClose 或 dispose 阻断后续钩子，宿主仍尝试全部清理。合并 `app.close()` 和 `cleanup.errors`，展开本应用产生的汇总错误，按对象身份去重。单个错误原样抛出，多个错误用 AggregateError。

### 5.4 时间限制

| 对象 | 单位 | 当前上限 | 超限行为 |
| --- | --- | --- | --- |
| 飞书入站 / 出站泵 | ms | 3,000 / 5,000 | 丢弃排队事件 / 放弃等待剩余泵 |
| Run 取消等待 | ms | 10,000 | 继续清理，不保证不响应取消的 Run 已结束 |
| 持久服务优雅停止 / manager budget | ms | 5,000 / 10,000 | 强制终止，后续强杀和指纹清理可能额外耗时 |
| MCP stdio | ms | 关闭 stdin 后 2,000，再 SIGTERM 后 2,000 | 仍存活则 SIGKILL，pool 另需等待在途连接 |
| 桌面 ready / 退出等待 | ms | 30,000 / 20,000 | 宿主杀进程并报告失败 |
| Registry 终态保留 | ms | 60,000 | 删除进程内日志和映射，timer unref |

飞书 pendingCount 只统计排队事件。各阶段独立计时，总耗时可能超过桌面退出预算，强制退出后的中断状态由下次启动恢复。

## 6. 文件改动

| 路径 | 改动 |
| --- | --- |
| `src/nest/{app,server-context,infrastructure,conversation,run,lark}.module.ts` | 新增 6 个 Module |
| `src/nest/tokens.ts` | 新增共享 token |
| `src/nest/{infrastructure-lifecycle,application-lifecycle,server-resource-cleanup}.ts` | 新增 3 个启停与清理文件 |
| `src/application/{conversation-run-control-service,workspace-grant-interaction-service}.ts` | 新增 2 个应用服务 |
| [`conversation-open-service.ts`](../../src/application/conversation-open-service.ts)、[`project-services.ts`](../../src/application/project-services.ts) | 扩展目录选择和 picker 透传 |
| [`server-bootstrap.ts`](../../src/server-bootstrap.ts)、[`server.ts`](../../src/server.ts) | 移除手工业务装配，建立 AppModule、HTTP 配置和宿主兜底 |
| `src/http/` 的 29 个文件 | 移动 20 个（含三个 handler 改名），删除 7 个，修改 module/tokens |
| [`lark-bridge.ts`](../../src/lark/lark-bridge.ts) | 资源延迟到 start、启停幂等、分阶段清理 |
| [`database.ts`](../../src/infrastructure/sqlite/database.ts)、[`service-process-bootstrap.ts`](../../src/service-process-bootstrap.ts) | 资源取得后初始化失败的局部回滚 |
| [`test/support/http-server.ts`](../../test/support/http-server.ts)、受影响测试、package.json/lock | 测试替换模块和路径，新增锁定 12.7.2 的 @nestjs/testing |

生产和测试共用 `configureAgentHttp(app, adapter, httpOptions, isClosing)`，返回尚未监听的 listener。移除生产代码中的 HttpDependencies 和 HttpModule.register，测试夹具留在 test/support，关闭 listener 后仍需关闭测试 app。

## 7. 保持不变

- 除 §4.3 的关闭与断连处理外，保留 HTTP 协议、CORS、Origin、静态页面和前端操作。断开 SSE 只取消订阅。
- 保留 Agent 执行、子 Agent、工具权限、审批、取消、steering、归档互斥、回传草稿、附件及飞书绑定、去重和回复策略。
- 保留宿主接口、进程关系和沙箱边界。CLI、runtime、工具和 Agent 核心保持框架独立。

**SQLite 沿用主干 v11，本次无新增 DDL。** [现有迁移](../../src/infrastructure/sqlite/migrations.ts) 在事务内逐级升级旧库，v10 → v11 创建 `pending_tool_results`。[初始化](../../src/infrastructure/sqlite/schema.ts) 拒绝高于 v11 的库。

启动时，[recoverStaleRuns](../../src/infrastructure/sqlite/sqlite-conversation-store.ts) 在同一事务中将中断 Run 标为 `failed`（`RUN_INTERRUPTED`）并[恢复转录](../../src/infrastructure/sqlite/run-transcript.ts)。按调用顺序合入并清除暂存结果，在转录容量内按 `subAgentRunId` 补齐缺失的子 Agent 报告。

## 8. 迁移与验收

### 8.1 实施与回退

先用临时库和隔离的数据副本验证迁移、恢复与回退。选择无活动 Run 的窗口停服，完整备份 SQLite（含必要的 WAL 等配套文件），重启切换构建。连接和内存队列随进程结束。

**直接回退须使用兼容 v11 的完整构建及锁文件。** 仅支持 v10 的构建会拒绝打开升级后的库。禁止手改 `user_version` 或删库重建。

### 8.2 自动化与产品验收

HTTP 测试用 `overrideModule` 替换 Infrastructure、Conversation、Run、Lark 四个模块。应用编排测试保留真实服务，替换底层依赖。生产装配测试使用完整 AppModule、临时库、假模型和假 launcher。

| 范围 | 必须证明 |
| --- | --- |
| Module 与实例 | 完整 AppModule 可初始化，宿主覆盖选项生效。HTTP 和飞书共用 Registry、queue、会话服务。gate、broker、grants 在应用内唯一，两个 app 彼此隔离 |
| [迁移](../../test/sqlite-migrations.test.ts) | 迁移先于业务读表。v10 升至 v11，v11 可重开，v12 被拒绝。用回退构建打开升级后的副本并读取已有会话 |
| [中断恢复](../../test/run-transcript-recovery.test.ts) | 接收输入前按序合入工具结果、清空暂存表，在容量内补齐缺失的子报告。再次重启无重复 |
| 正常关闭 | 活动 Run 正常取消落库，SSE/watch 不阻塞，端口释放、数据库实际关闭一次且可重开，到达入口的 keep-alive 新请求返回 503，重复 close 返回同一 Promise |
| 关闭期间开轮 | A 正在运行，分别暂停 B 的目录探测和附件校验，待 A 收到取消信号后恢复 B。断言 A 落库为 cancelled，B 无新 Run、无 SSE，连接可写时收到 `503 SERVER_SHUTTING_DOWN` |
| 失败清理 | create/init/listen、prepareClose、adapter、飞书、manager 失败均尝试后续资源，无 timer/子进程遗留，原启动错误保留，独立清理错误不丢失也不重复 |
| 飞书启停 | 构造不建定时器和 client，重复 start 只启动一次，启用后能发送。禁用时只清理过期记录，WS 失败仍可用 HTTP。部分启动、取消回调失败及重复关闭均释放资源一次 |
| HTTP 与应用下沉 | 移除六个 JSON Route 和附件 Route，应用层不依赖 HTTP 或 Nest。正常服务时状态码、参数、HEAD/Allow、错误次序和文案不变 |
| Run 与 SSE | 取消归属、持久态回退、子 Run 终态、steering 错配/满队列、幂等先于图片校验，失败不新增 Run，重订阅、快照、背压和游标不变 |
| 目录选择 | 取消或断连不签发令牌。成功 open 后消费令牌，项目查询仍按接口裁剪字段 |
| 文件授权 | 暂停 stat，等断连信号触发后恢复。无并发操作且未过期时，审批仍 pending，grant store 无读授权。选错可重试，过期和并发提交按 broker 结果响应 |
| 资源与宿主 | MCP 关闭等待在途连接，manager 落库后再关 DB。核对桌面 ready/退出、独立服务信号、评测和 CLI |

产品复验覆盖以下流程。

1. 网页选目录 → 查 branches/worktrees → 建会话 → 发消息 → 流中刷新 → steering → 取消。
2. 工具审批分别批准和拒绝。文件授权先取消或选错，再选正确文件。另验分叉、回传和归档冲突。
3. 飞书绑定 → 开轮 → 网页查看、审批和取消，核对跨渠道共享状态。
4. Run 使用 MCP/持久服务 → 桌面退出 → 重启恢复，独立服务信号退出与 CLI 单轮运行。
5. 端口占用、缺模型凭证启动失败，核对错误和资源清理。

实施时运行 `npm run check`、适用 server/web/desktop 测试和 e2e。先检查 `MY_AGENT_HARNESS_SANDBOX`，为 seatbelt 或 full-access-tagged 时，跳过真正启动 macOS Seatbelt 的用例，mock 用例照常执行，并列明“待宿主验证”。

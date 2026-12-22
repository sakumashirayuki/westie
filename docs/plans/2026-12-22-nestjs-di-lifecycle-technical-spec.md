# Westie 应用层依赖注入与生命周期管理重构

2026-12-22 · 基线 `0ccd0d0`（`origin/main`）· 待 Review，尚未实施

**目标：由 NestJS 创建和共享业务服务、调度应用启停；业务类保持框架独立。同时删除普通 JSON Routes，按功能组织 HTTP 目录，把业务编排移入 Application。**

本次仅修改本文。分支已无冲突 rebase 到最新主干；主项目工作区干净，第一阶段的 JSON 返回值、`@Param`、HEAD 和附件方法调整均已合入。背景见 [PR #14](https://github.com/sakumashirayuki/westie/pull/14)、[第一阶段方案](2026-12-17-nestjs-server-migration-technical-spec.md)和[学习路线](file:///Users/bytedance/projects/job-interview/notes/agent全栈学习路线计划.md)。

## 1. 当前实现

### 1.1 服务装配与共享

[`server-bootstrap.ts`](../../src/server-bootstrap.ts) 手动创建数据库、运行时、会话服务、Run 服务和飞书桥，再通过 [`HttpModule.register()`](../../src/http/http.module.ts) 的 `useValue` 交给 Nest。Nest 已负责 HTTP 路由、Controller、Guard、Pipe、Filter 和 HTTP 层依赖注入。

下图表示当前同一后端进程内的装配依赖：

```mermaid
flowchart TD
  Host["宿主：独立服务 / Electron 后端 / 评测"] --> Boot["server-bootstrap 手动装配"]
  Boot --> Infra["SQLite / 模型 / runtime / MCP / 持久进程"]
  Boot --> Conv["ConversationService / OpenService / ProjectServices"]
  Boot --> Run["RunService / RunRegistry / SteeringQueue"]
  Boot --> Lark["createLarkBridge"]
  Boot --> HTTP["HttpModule.register：useValue"]
  Conv --> Infra
  Run --> Infra
  Lark --> Conv
  Lark --> Run
  HTTP --> Conv
  HTTP --> Run
  HTTP --> Lark
```

真实路径是：网页选择目录并创建会话 → `runs:stream` 调用 RunRegistry → ConversationRunService 读取 SQLite、取得工作区工具和模型 → 执行 Agent → SSE 推送结果。运行中追加消息称为 **steering**，HTTP 和飞书都写入同一个 RunSteeringQueue。

以下对象必须在一个应用实例内共享：

| 对象 | 使用方 / 作用 |
| --- | --- |
| ConversationService、ConversationStore | HTTP、飞书、会话打开和 Run 使用同一会话数据 |
| RunRegistry、RunSteeringQueue | HTTP 与飞书共享活动 Run、取消、事件和 steering |
| ConversationArchiveGate | 会话归档与开轮互斥；生产必须显式传入同一个实例 |
| InMemoryInteractionBroker、两类 grant store | 工具执行与 HTTP 审批共享待处理交互和授权 |
| 模型、workspace runtime | Run 与回传草稿复用模型，工作区工具复用缓存；两处预算使用相同配置 |

[`ProjectServices`](../../src/application/project-services.ts) 先创建项目能力，ConversationService 使用这些能力，再由 `createOpenService(conversationService)` 创建 OpenService。这个依赖方向已经无环，可以复用。

### 1.2 启动、关闭与资源所有者

当前启动顺序：读配置 → 打开 SQLite 并迁移 → 恢复中断 worktree 操作和 stale Runs → 初始化持久进程管理器 → 创建业务服务 → 创建飞书桥 → 初始化 Nest → 启动飞书 → HTTP listen。

当前关闭顺序：HTTP 停接连接 → 飞书停收和入站宽限 → 取消 Run 并等待 → 停飞书出站 → 关闭 SSE 等连接 → Nest app.close → 持久进程 → 数据库 → MCP。外层 close 永久缓存同一个 Promise；启动失败有外层清理。

| 资源 | 当前实现与注意点 |
| --- | --- |
| SQLite | 会话、worktree、持久服务和飞书绑定共用 DatabaseSync；目前由 SQLiteConversationStore.close 关闭 |
| 持久进程 | [`initializeServiceProcessManager`](../../src/service-process-bootstrap.ts) 创建并恢复；失败后禁用该工具，保留普通 Run |
| MCP pool | [`McpServerPool`](../../src/mcp/server-pool.ts) 按需连接；关闭先等待在途连接，再释放 transport |
| 飞书桥 | [`createLarkBridge`](../../src/lark/lark-bridge.ts) 当前在构造时 purge、建定时器和 SDK client |
| HTTP | [`server.ts`](../../src/server.ts) 另建实际 listener；Nest adapter 的内部 Server 不监听，app.close 不会自动关闭实际 listener |

[`server-main.ts`](../../src/server-main.ts)、[`desktop/backend-entry.mjs`](../../desktop/backend-entry.mjs)和[评测入口](../../scripts/eval-server.mjs)负责信号或 IPC，统一调用 `{ url, close() }`。[`CLI`](../../src/index.ts)直接使用 Agent 核心、工具和 MCP，不创建 HTTP、Registry 或 Nest 应用。本次保持这些入口、进程关系和沙箱边界。

### 1.3 HTTP 的剩余问题

`src/http` 有 29 个平铺文件。普通 JSON 已由 Controller 返回对象、Nest 序列化，错误交给 Filter；路径参数已使用 `@Param`。但 Controller 仍经六类 JSON Routes 转发，Routes 还混有项目选择、Run 状态判断和文件授权编排。SSE 组件也混有开轮检查和历史回放判断。

## 2. 问题与设计选择

| 当前问题 | 目标做法 | 收益与代价 |
| --- | --- | --- |
| bootstrap 手动创建并逐层传参 | Module 声明 Provider 与依赖 | 新增依赖集中在所属模块；工厂仍需写参数映射 |
| 共享实例依赖手工传递 | 单处注册，imports/exports 共享 | 避免渠道各自创建 Registry、queue、gate；需用身份和跨渠道行为测试保证 |
| 启停代码与业务装配交错 | 两个生命周期 Provider + 一个清理记录对象 | 正常启停交给 Nest，创建失败仍可清理；增加少量适配代码 |
| Controller 与 Routes 重复分层 | Controller 直接调用应用服务 | 减少跳转；迁移时保持校验顺序与错误响应 |
| HTTP 协议与业务编排混合 | 优先扩展已有 Service，仅新增两个聚焦服务 | 应用用例可独立测试，HTTP 保留连接与协议处理 |

**业务类采用普通 TypeScript 类 + `useFactory`。** `@Injectable()` 用于 Controller 和 Nest 生命周期适配器。这样可以保留现有构造签名、单元测试和 CLI/Core 边界，代价是 Module 中保留工厂代码。

业务类直接使用 `@Injectable()` 也可行，但当前大量依赖通过 options 对象传入，改成装饰器注入需要调整签名或新增 token，收益有限。`useFactory` 内创建的实例同样归 Nest 管理。

依据与取舍：

| 参考 | 本项目采用的部分 |
| --- | --- |
| Nest [Modules](https://docs.nestjs.com/modules)、[Custom providers](https://docs.nestjs.com/fundamentals/custom-providers)、[Async providers](https://docs.nestjs.com/fundamentals/async-providers) | 模块导出、工厂、接口 token；默认单例。Provider 数组顺序不作为初始化保证 |
| Nest [Lifecycle events](https://docs.nestjs.com/fundamentals/lifecycle-events) | 用钩子调度启动和关闭；具体执行行为以锁定的 12.7.2 源码为准 |
| Vendure [ServiceModule](https://github.com/vendure-ecommerce/vendure/blob/master/packages/core/src/service/service.module.ts)、[ConnectionModule](https://github.com/vendure-ecommerce/vendure/blob/master/packages/core/src/connection/connection.module.ts) | 共享业务模块与 API 分离、连接独立装配；Westie 保持少量模块 |
| Nest [TypeOrmCoreModule](https://github.com/nestjs/typeorm/blob/master/lib/typeorm-core.module.ts) | 模块包装资源工厂和释放；Westie 继续使用 node:sqlite 与已有迁移 |

## 3. 目标模块与依赖注入

### 3.1 模块划分

目标仍在同一后端进程。箭头表示 imports；绿色为新增模块，蓝色为修改模块，内部业务类优先复用。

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
| ServerContextModule | 宿主配置、启动选项、ServerResourceCleanup；唯一的 global 模块 | SERVER_CONFIG、SERVER_OPTIONS、ServerResourceCleanup |
| InfrastructureModule | SQLite/stores、grants、模型、MCP、runtime、两类 picker、InfrastructureLifecycle | 前述基础能力；Lifecycle 保持私有 |
| ConversationModule | ProjectServices、archive gate、ContextBudget、会话服务、OpenService、MemoryRuntime | 两个会话服务、gate、MEMORY_RUNTIME |
| RunModule | broker、audit sink、executor、queue、RunService、Registry、两个新增应用服务 | broker、queue、Registry、两个新增服务 |
| LarkModule | 一份 LarkBridge；绑定视图和绑定 store 从桥取得 | LARK_BRIDGE、LARK_BINDING、LarkBindingStore |
| HttpModule | Controller、三个 SSE handler、ConversationRunAccess、HTTP 配置 | 无 |
| AppModule | 组合模块，注册 ApplicationLifecycle | 无 |

例如 `startAgentServer({ port: 0 })` 仍返回 `{ url: "http://127.0.0.1:49152", close }`。内部调用 `AppModule.register(config, options, cleanup)`，业务对象由 Nest 创建。ServerContextModule.forRoot 只调用一次，使宿主配置对子模块可见；每个 app 拥有独立 context，不使用静态字段保存实例。

共享服务只在所属 Module 注册一次。AppModule 显式 import 生命周期协调者需要的模块；基础设施不反向依赖业务模块，runtime 延迟读取 manager，均无需 `forwardRef()` 或 `ModuleRef.get()`。

### 3.2 Provider 与 token

Injection Token 是容器查找对象的标识。class 可直接作 token；接口编译后消失，使用同一个导出的 Symbol。例如注入 `CONVERSATION_STORE` 得到已创建的 SQLiteConversationStore。

| 对象 | 注册方式与原因 |
| --- | --- |
| config、options、cleanup | `useValue`：宿主已创建的输入与失败清理上下文 |
| SQLite | 同步 `useFactory`：打开后登记释放，迁移成功后才返回 |
| stores、grants、模型、MCP、runtime | `useFactory`：复用现有构造，保持框架独立；MCP 构造不连接 |
| ProjectServices、gate、budget、会话服务、OpenService、memory | `useFactory`：保留现有依赖方向和 options |
| broker、audit sink、executor、queue、RunService、Registry、两个新服务 | `useFactory`：共享状态唯一注册；Run 内部对象仍按 Run 创建 |
| LarkBridge | `useFactory`：保留桥内组合；资源获取延迟到 start |
| LARK_BINDING / LarkBindingStore | `useExisting: LARK_BRIDGE` / `bridge => bridge.bindingStore`，取得同一实例 |
| HostFilePicker | `useClass: MacOsHostFilePicker`，构造参数已有默认值 |
| HostDirectoryPicker | `useFactory`，优先用宿主覆盖，否则创建 MacOsHostDirectoryPicker |
| 生命周期 Provider、HTTP 组件 | class Provider / `@Injectable()`，显式 `@Inject` |

[`tsconfig.json`](../../tsconfig.json) 未启用 emitDecoratorMetadata，因此 class Provider 的依赖显式写 `@Inject`，工厂写 `inject` 数组。所有服务保持默认单例 scope；AbortController、事件日志、子 Agent coordinator 等继续按 Run 创建。

| 配置 / token | 来源、必填性与含义 |
| --- | --- |
| SERVER_CONFIG | 宿主 loadAgentServerConfig 的必填结果，保持现有校验和默认值 |
| SERVER_OPTIONS | 宿主可选输入，默认 `{}`；字段见下表 |
| SQLITE_DATABASE / CONVERSATION_STORE | Infrastructure 必填输出，分别是迁移就绪的数据库与会话存储 |
| LLM_PROVIDER / PROJECT_SERVICES / MEMORY_RUNTIME | 必填的现有模型、项目能力、记忆运行时 |
| INTERACTION_BROKER | RunModule 必填输出，共享审批状态 |
| HOST_DIRECTORY_PICKER / HOST_FILE_PICKER | 生产必填；测试可缺省以验证原能力不可用响应 |
| LARK_BRIDGE / LARK_BINDING | 必填；关闭飞书时仍提供绑定查询 |
| ALLOWED_ORIGIN / FULL_ACCESS_AVAILABLE | HTTP 从 config 投影；分别为 allowedOrigin（可缺省）、isLoopbackBindHost(host) |
| SUPPORTS_IMAGE_INPUT | 同一 provider 经 resolveSupportsImageInput 得到；会话声明与开轮检查一致 |
| MCP_CONFIG | 保持 `{ homeDir: homedir(), probe: probeMcpServer }` |

跨层 token 放入 `src/nest/tokens.ts`，HTTP 配置 token 留在 `http.tokens.ts`。删除 WORKSPACE_SELECTION，项目识别和令牌由 OpenService 持有；基础设施无需 import HTTP。

| 启动选项 | 必填性 / 默认值与用途 |
| --- | --- |
| port | 可选；默认 config.port，`0` 由 OS 分配端口；环境 PORT 校验不变 |
| hostDirectoryPicker | 可选；默认 MacOsHostDirectoryPicker |
| sandboxRunnerFactory | 可选；默认现有 executionMode 对应实现 |
| gitExecutable | 可选；默认 PATH 中的 git |
| worktreeRoot | 可选；默认 `~/.westie/worktrees` |
| serviceLauncher | 可选；默认 MacOsServiceSandboxLauncher |

### 3.3 代表性 diff

**以下均为建议，尚未实施；删除行来自当前源码。** 将 [`server-bootstrap.ts`](../../src/server-bootstrap.ts) 中 Registry 的创建移入 RunModule：

```diff
-    const runRegistry = new RunRegistry({
-      runService: conversationRunService,
-    });
```

```ts
// RunModule.providers 中新增；简化示例，省略 imports 和其他 Provider。
{
  provide: RunRegistry,
  inject: [ConversationRunService],
  useFactory: (runService: ConversationRunService) =>
    new RunRegistry({ runService }),
}
```

[`HttpModule`](../../src/http/http.module.ts) 改为 import 业务模块，移除生产 `register` 中对应的 useValue：

```diff
 @Module({
+  imports: [InfrastructureModule, ConversationModule, RunModule, LarkModule],
   controllers: [
```

```diff
-        { provide: RunRegistry, useValue: options.registry },
-        { provide: RunSteeringQueue, useValue: options.steeringQueue },
-        { provide: INTERACTION_BROKER, useValue: options.interactionBroker },
```

会话工厂显式注入共享 gate、grants、provider、ProjectServices，以及回传草稿的 ContextBudget。RunService 工厂完整保留当前 bootstrap 的 runtime/executor、instructions/stop-hook/skills loaders、附件加载、上下文预算配置、memory、MCP acquire 和 steeringSource；这些回调直接搬迁，无需逐个变成 Provider。

## 4. HTTP 收敛与业务下沉

### 4.1 分工

例如“取消 Run”：当前 `RunController → ConversationRunCancelRoute → Registry/会话历史`；目标 `RunController → ConversationRunControlService → 同一 Registry/会话历史`。Controller 保留协议校验和 202 响应，应用服务判断归属、状态并取消。

| 当前组件 | 目标处理 |
| --- | --- |
| [WorkspaceProjectsRoutes](../../src/http/workspace-projects-route.ts) | 删除；Controller 保留 schema、来源检查、断连和响应映射；选择目录编排加入 ConversationOpenService.selectWorkspace |
| [ProjectWorkspaceRoutes](../../src/http/project-workspace-routes.ts) | 删除；Controller 校验查询、裁剪结果，直接复用 OpenService.describeProject |
| [RunCancelRoute](../../src/http/conversation-run-cancel-route.ts)、[SubAgentCancelRoute](../../src/http/conversation-sub-agent-cancel-route.ts)、[RunSteerRoute](../../src/http/conversation-run-steer-route.ts) | 删除；Controller 处理 HTTP，新增 ConversationRunControlService 承接取消、子 Run 取消和 steering 判断 |
| [InteractionRoutes](../../src/http/interaction-routes.ts) | 删除；普通 respond 直接调用 broker.resolve；文件选择授权加入 WorkspaceGrantInteractionService |
| [AttachmentRoute](../../src/http/conversation-attachment-route.ts) | 删除薄转发；ConversationController 直接调用 store.readAttachment，保留归属检查及二进制 headers |
| [RunSseRoute](../../src/http/conversation-run-sse-route.ts)、[RunEventsRoute](../../src/http/conversation-run-events-route.ts) | 改名 handler；开轮检查、历史回放判断移到控制服务，SSE 连接、订阅、背压、断连保留 |
| [RunActivityRoute](../../src/http/run-activity-route.ts) | 改名 handler，继续使用 Registry 活动事件 API |
| [ConversationRunAccess](../../src/http/conversation-run-access.ts) | 保留 HTTP 访问检查，返回已读取 ConversationView；findRunStatus 移入控制服务 |

应用服务接收普通参数和 AbortSignal，返回业务值或抛业务错误，不接收 Request/Response。普通 JSON 由 Nest 序列化；固定状态用 `@HttpCode`，动态状态和断连 watcher 用 passthrough response；SSE、附件继续使用 `@Res()`。

### 4.2 应用接口

只新增两个服务：Run 控制需要组合持久状态、Registry 和 queue，放进 RunService 会形成循环依赖；文件授权需要组合 broker、picker 和文件系统，独立于 broker 的审批状态机。其余优先复用 OpenService。

最小调用示例（建议）：

```ts
await openService.selectWorkspace(signal);
// { identity: <现有项目识别结果>, selectionToken: "..." }
control.steer(conversation, { runId: "run-1", input: "先解释，再修改" });
// { runId: "run-1", seq: 0, status: "queued" }
await control.start(conversation, { input: "解释这个仓库", maxSteps: 8 });
// { runId: "run-2" }
await grants.selectFile("interaction-1", signal);
// { interactionId: "interaction-1", status: "accepted" }
```

| 方法 | 输入来源 / 必填性 | 结果与责任 |
| --- | --- | --- |
| OpenService.selectWorkspace(signal?) | 可选 HTTP watcher signal；注入共享 picker/ProjectInspection/SelectionTokenStore | 选择、识别、签发令牌；取消或失败不签发；缺 picker 保持能力不可用响应 |
| control.assertSteeringAvailable() | 无参数，检查测试中可能缺省的 store/queue | 保持读取 body 前的 501 次序 |
| control.start(conversation, command) | 会话与命令必填；字段见下表 | `Promise<{ runId: string }>`；先幂等查询，再图片能力/附件校验，最后 Registry.start |
| control.cancel(conversation, runId) | 会话与路径 ID 必填 | `{ runId, status: "cancelling" }`；区分缺失、不活跃、已结束 |
| control.cancelChild(conversation, parentRunId, childRunId) | 会话与两个路径 ID 必填 | `{ runId, status }`；优先 Registry.cancelChild，缺失时查持久历史 |
| control.steer(conversation, command) | 必填 runId、trim 后 input | 检查归档、活动 Run 和 ID，再 enqueue；活动状态读取至入队之间无 await |
| control.inspectReplay(conversation, runId) | 会话与路径 ID 必填 | 返回可订阅、缺失、不可回放或已结束，HTTP 映射原 404/410 |
| grants.selectFile(interactionId, signal?) | 路径 ID 必填，watcher signal 可选 | inspect → picker → realpath/stat → 路径匹配 → broker.resolve；结果沿用 accepted/idempotent |

conversation 必须来自 ConversationService，HTTP 访问检查后传入同一份 ConversationView。控制服务依赖 Registry/store/queue/provider，Registry 不反向依赖它。飞书 Router 继续使用原有应用流程，保留渠道自己的限制和回复策略。

| start command 字段 | 来源 / 必填性 / 默认值 | 语义 |
| --- | --- | --- |
| input | HTTP schema trim 后的 string，必填 | 无附件时须非空的用户输入 |
| maxSteps | HTTP body，可选 number | 缺省使用 RunService 现有默认值 |
| idempotencyKey | HTTP body，可选 string；有附件时必填 | 原值传入，在当前会话内查询已接受的 Run |
| attachments | HTTP body，可选数组，无默认数组 | 每项为 name、mediaType、data；经过 validateAttachments 后交给 Registry |
| attachments[].name | 必填 string | 文件名 |
| attachments[].mediaType | 必填 string | 声明的图片 MIME 类型，与内容一同校验 |
| attachments[].data | 必填 string | Base64 编码的图片数据 |

command 类型定义在应用服务内，HTTP schema 结果按结构传入。HTTP 不允许请求体覆盖已读取会话的 ID。新业务错误仅包含必填 `code` 和可选 `reason`（如 RUN_NOT_ACTIVE 的 inactive/ended），HTTP 映射原状态和消息；已有幂等、附件、队列异常及 OpenConversationError 保留。

目录选择由 ProjectServices.createOpenService 透传 picker；HTTP watcher 在 finally 释放，signal 传到 picker/Git。文件授权只接受普通文件和匹配的 canonicalPath，错误时不 resolve；picker 返回后仍由 broker.resolve 检查过期或并发处理结果。

### 4.3 目录与协议

保留单一 HttpModule，目录按功能组织：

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

29 个文件变为 22 个：删除 7 个 Routes，移动 20 个文件（含三个 handler 改名），根目录保留 module/tokens。schema 和小型响应映射就近放在 Controller，shared 只放 HTTP 辅助逻辑。

[`WorkspaceController`](../../src/http/workspace.controller.ts) 的建议 diff：

```diff
   worktrees(@Req() request: IncomingMessage) {
-    return this.projects.listWorktrees(request);
+    return this.describeProject(request, "worktrees");
   }
```

这里的 describeProject 是 Controller 私有协议适配方法：校验 projectKey/selectionToken 二选一，调用已有 OpenService.describeProject，裁剪字段并映射错误。`inspectOperation` 保持现有调用。

[`RunController`](../../src/http/run.controller.ts) 移除取消 Route 注入，新增 access 和 control；目标方法简化示例：

```ts
@Post(cancelPath)
@HttpCode(202)
@TrustedOrigin("This origin cannot cancel a run.")
async cancelRun(
  @Req() request: IncomingMessage,
  @Param("id") id: string,
  @Param("runId") runId: string,
) {
  const conversation = await this.access.getConversation(request, id);
  return this.control.cancel(conversation, runId);
}
```

校验次序随逻辑一起保留：steering 先能力、schema/字节限制，再会话访问与运行态；start 先大小与访问，再幂等和图片；open 先 JSON/能力/Full Access，再项目解析；select-file 先 picker 能力，再 inspect。多错误同时出现时，首个响应仍与当前一致。

stream/steer 继续使用 `@All`。普通 JSON GET 保留默认 HEAD；两个 SSE GET 和附件显式拒绝 HEAD，附件仅 GET，拒绝响应保持 `Allow: GET, OPTIONS`。URL、转义冒号、`@Param` 解码、code/message/retryable、X-Run-Id、Last-Event-ID 均不变。

| 限制对象 | 单位 | 现有上限 / 默认值 | 处理 |
| --- | --- | --- | --- |
| 选择令牌 TTL | ms | 300,000 | 过期按原规则拒绝，成功 open 后消费 |
| steering / 待处理队列 | UTF-8 bytes / 条 | 16 × 1024 / 4 | 保留原 422 / 409；应用层继续执行字节与队列约束 |
| Run JSON / 非图片部分 | bytes | 27 MiB / 64 KiB | HTTP 保留 413 |
| maxSteps | 步 | 提供时为 1–512 的整数 | 原 schema 校验，缺省交给 RunService |
| idempotencyKey | JS 字符串长度 | 1–128，且非全空白 | 原 schema 校验，保留原值 |
| attachments | 张 / decoded bytes | 1–4 张，每张 5 MiB | 数量由 schema 校验；文件名、JPEG/PNG 内容及像素限制继续复用 validateAttachments |
| runs:watch 心跳 | ms | 30,000 | 连接释放时清 timer |

## 5. 生命周期

### 5.1 Nest 能力与本项目责任

已核对锁定的 `12.7.2` 的 [NestFactory](file:///Users/bytedance/projects/westie/node_modules/@nestjs/core/nest-factory.js)、[ApplicationContext](file:///Users/bytedance/projects/westie/node_modules/@nestjs/core/nest-application-context.js)、[NestApplication](file:///Users/bytedance/projects/westie/node_modules/@nestjs/core/nest-application.js)和 [NodeAdapter](file:///Users/bytedance/projects/westie/node_modules/@nestjs/platform-node/adapters/node-adapter.js)：

- Provider 创建先于 init，模块和同层 Provider 可并发创建；顺序由依赖关系保证。
- 所有 OnModuleInit 完成后才执行 OnApplicationBootstrap。
- 关闭顺序为 `prepareClose → OnModuleDestroy → BeforeApplicationShutdown → dispose → OnApplicationShutdown`。当前版本关闭钩子用 allSettled 记录并吞掉错误，prepareClose/dispose 失败仍可能阻断后续阶段。
- Nest create 失败时没有返回 app，也不自动回滚已创建资源；close 完成后再次调用会重跑钩子。

无业务 IO 的最小探针已确认钩子吞错、重复 close 和 create 失败不自动销毁。目标重构尚未实施。

| 组件 / 钩子 | 责任 |
| --- | --- |
| InfrastructureLifecycle / OnModuleInit | 恢复 worktree、stale Runs，再初始化 manager；保留当前日志和 manager 不可用时的降级 |
| ApplicationLifecycle / OnApplicationBootstrap | 调用 bridge.start，最后由宿主 listen |
| OnModuleDestroy | 本次无需使用；过早关闭数据库会影响 Run 终态落库 |
| ApplicationLifecycle / BeforeApplicationShutdown | 飞书停收、取消 Run、出站收尾、实际 listener 排空 |
| ApplicationLifecycle / OnApplicationShutdown | manager → database → MCP，每步失败后继续 |
| ServerResourceCleanup | 记录固定资源的释放动作、缓存执行结果与错误，供钩子和宿主共用 |
| startAgentServer / server.ts | config、Nest app、adapter/listener、URL/close 句柄和启动失败兜底 |

### 5.2 启动

1. 宿主校验配置，创建 cleanup 和 NodeAdapter，登记 adapter 原始 close。
2. Nest create 建立依赖图。数据库工厂打开、登记关闭、完成 schema 后才返回；其他工厂同步组装对象，不启动连接、timer 或子进程。
3. 配置现有 CORS/Filter，创建实际 listener，附给 ApplicationLifecycle，此时尚未 listen。
4. app.init：先恢复数据并初始化 manager，再 bridge.start。
5. bridge.start 执行 purge、建 timer；enabled 时构造 LarkClient 并连接。WS 连接失败只记录日志；purge/client 构造失败仍使启动失败。
6. init 成功后 listen，返回实际 URL，桌面发送 ready。

runtime 工厂捕获同模块内的 InfrastructureLifecycle，在创建工作区 runtime 时读取已初始化的可选 manager。Lifecycle 只依赖数据库、store、config/options、cleanup，不依赖 runtime 或业务服务。

飞书的 timer 和 SDK client 都延迟到 start。outbound 的发送闭包在发送时读取当前 client，避免构造时永久捕获 undefined。start/shutdown 各缓存自己的 Promise；未启动或部分启动后均可 shutdown，shutdown 后禁止重新 start。disabled 时仍保留现有 purge timer 行为。

### 5.3 清理记录与失败保护

例如数据库迁移失败时，工厂启动同一条已登记释放动作，再抛原错误：

```ts
// 简化示例：run 立即执行释放函数并缓存 Promise、记录错误。
cleanup.assertAcquiring();
const database = openSqliteDatabase(config.databasePath);
cleanup.register("database", () => {
  if (database.isOpen) database.close();
});
try {
  initializeSqliteSchema(database);
  return database;
} catch (error) {
  void cleanup.run("database").catch(() => {});
  throw error; // 宿主随后等待同一个释放 Promise，保留原启动错误。
}
```

| cleanup 接口 | 契约 |
| --- | --- |
| assertAcquiring() | 资源工厂在副作用前调用；关闭已开始则拒绝获取 |
| register(key, release) | 固定 key 只注册一次，release 为 `() => void \| Promise<void>` |
| beginClosing() / isClosing | 同步、幂等地设为关闭中；listener 直接读取此状态 |
| run(key) | 首次立即执行并捕获同步/异步失败，永久缓存 Promise；未登记项完成且不占用 key |
| errors | 保存原错误及 key，相同错误对象只记录一次 |

固定 key 为 `drain、listener、adapter、services、database、mcp`。数据库和 MCP 创建后登记；services 在 InfrastructureLifecycle 构造时登记，执行时读取 manager；drain 在 ApplicationLifecycle 构造时登记；listener 在 attach 时登记。

正常 close 和启动 catch 均先 beginClosing、stopAccepting，再尝试 app.close；最终按上述 key 顺序尝试全部清理。Nest adapter.close 包装为等待 `cleanup.run("adapter")`，使 Nest dispose 与兜底共享同一次释放。

数据库打开函数在返回前若 PRAGMA 失败，必须局部关闭；关闭失败单独记录，原 PRAGMA 错误继续抛出。manager 初始化失败也需清理已取得的 manager，再保持原降级行为。工厂保持同步，避免 create 失败后仍有异步资源获取留在后台。

### 5.4 正常关闭

以桌面退出时仍有网页 SSE 和飞书 Run 为例：

1. 对外 close 同步 beginClosing，stopAccepting 调用实际 server.close，暂不等待回调；keep-alive 新请求由入口返回 503。
2. app.close 触发生命周期。bridge.shutdown 清 timer、停 client、等待入站宽限并丢弃积压。
3. 取消所有 Run，最多等待 10 秒；正常可取消链路先写终态并推送事件。
4. 停飞书 outbound，等待 runBridge；closeAllConnections 关闭残余 SSE，然后等待 listener 的 close 回调。
5. Nest dispose 关闭 adapter，application shutdown 依次关闭 manager、数据库、MCP。
6. 宿主 finally 尝试全部清理项，合并 app.close 与 cleanup 的错误，最后 resolve/reject。

ApplicationLifecycle 提供幂等 stopAccepting，立即为 close 回调 Promise 附 rejection 处理，避免收尾等待期间出现未处理 rejection。未 listen 或 listen 失败时的 `ERR_SERVER_NOT_RUNNING` 视为无需排空，其他错误保留。drain 自身也先 beginClosing/stopAccepting，且不调用 app.close。

每阶段独立保护：飞书入口失败仍取消 Run，取消失败仍停出站，listener 排空失败仍关闭底层资源。单个错误原样抛出，多个独立错误用 AggregateError；按错误身份去重，展开本应用生成的汇总，避免同一 adapter/listener 错误重复上报。启动失败始终抛原启动错误，清理错误另行记录。

对外 close 保持普通方法并永久缓存 Promise，包括失败结果；不能用 async 方法包装后破坏 Promise 身份。宿主继续统一处理信号/IPC，不启用第二套 `enableShutdownHooks()`。

| 失败位置 | 处理 |
| --- | --- |
| 配置 / SQLite / Provider 创建 | 无 app 时使用已登记动作；数据库局部回滚，保留原错误 |
| init / 飞书本地初始化 | 先关闭入口，尝试 app.close 和全部清理；未监听 Server 正常结束 |
| 飞书 WS 连接 | 保持降级，HTTP 可启动，退出仍清 timer/client |
| listen 端口占用 | 完整收尾，包括飞书可能已启动的 Run，返回 listen 错误 |
| prepareClose / adapter.dispose | 即使钩子未执行，宿主仍尝试 drain 和全部资源；原 close 错误必须对外可见 |

### 5.5 保留的时间边界

| 对象 | 单位 | 当前上限 | 超限行为 |
| --- | --- | --- | --- |
| 飞书入站 / 出站泵 | ms | 3,000 / 5,000 | 丢弃排队事件 / 放弃等待剩余泵 |
| Run 取消等待 | ms | 10,000 | 继续清理，不保证不响应取消的 Run 已结束 |
| 持久服务优雅停止 / manager budget | ms | 5,000 / 10,000 | 强制终止；后续强杀和指纹清理可能额外耗时 |
| MCP stdio | ms | 关闭 stdin 后 2,000，再 SIGTERM 后 2,000 | 仍存活则 SIGKILL；pool 另需等待在途连接 |
| 桌面 ready / 退出等待 | ms | 30,000 / 20,000 | 宿主杀进程并报告失败 |
| Registry 终态保留 | ms | 60,000 | 删除进程内日志和映射，timer unref |

入站 pendingCount 不含正在执行的 handler，各阶段上限也不构成严格总 deadline。桌面 20 秒预算仍可能强杀；超时残留由下次启动恢复。本次保证正常链路的顺序，保留这些既有边界。

## 6. 文件改动

新增 12 个生产文件，触及 36 个既有生产文件；一次切换到目标架构。

| 路径 | 改动 |
| --- | --- |
| `src/nest/{app,server-context,infrastructure,conversation,run,lark}.module.ts` | 新增 6 个 Module |
| `src/nest/tokens.ts` | 新增共享 token |
| `src/nest/{infrastructure-lifecycle,application-lifecycle,server-resource-cleanup}.ts` | 新增 3 个启停与清理文件 |
| `src/application/{conversation-run-control-service,workspace-grant-interaction-service}.ts` | 新增 2 个应用服务 |
| [`conversation-open-service.ts`](../../src/application/conversation-open-service.ts)、[`project-services.ts`](../../src/application/project-services.ts) | 扩展目录选择和 picker 透传 |
| [`server-bootstrap.ts`](../../src/server-bootstrap.ts)、[`server.ts`](../../src/server.ts) | 移除手工业务装配；建立 AppModule、HTTP 配置和宿主兜底 |
| `src/http/` 的 29 个文件 | 移动 20、删除 7、修改 module/tokens；详见第 4 章 |
| [`lark-bridge.ts`](../../src/lark/lark-bridge.ts) | 资源延迟到 start、启停幂等、分阶段清理 |
| [`database.ts`](../../src/infrastructure/sqlite/database.ts)、[`service-process-bootstrap.ts`](../../src/service-process-bootstrap.ts) | 资源取得后初始化失败的局部回滚 |
| [`test/support/http-server.ts`](../../test/support/http-server.ts)、受影响测试、package.json/lock | 测试替换模块和路径；新增锁定 12.7.2 的 @nestjs/testing |

HTTP 配置提取为 `configureAgentHttp(app, adapter, httpOptions, isClosing)`，生产和测试复用，返回尚未监听的 listener。生产在 init 前 attach，测试在关闭 listener 后仍关闭 app。

生产移除 HttpDependencies/register；fixture 类型留在 test/support。HTTP 测试用 overrideModule 替换四个资源/业务模块，避免真实资源初始化；编排回归使用真实应用服务加 fake 底层依赖。另用完整 AppModule、临时库、假模型/launcher 验证生产依赖图。共享 token 可 re-export，但只定义一次。

## 7. 保持不变

- HTTP URL、状态、JSON/SSE、CORS、Origin、HEAD/Allow、静态页面和前端操作不变；断开 SSE 仍只取消订阅。
- Agent 执行、子 Agent、审批、取消、steering、归档互斥、回传草稿、附件、工具权限保持现有语义。
- 飞书绑定、去重和渠道回复策略保持；HTTP 与飞书共享同一组服务。
- 独立服务、桌面、评测继续使用 `{ url, close() }`；CLI、runtime、工具和 Agent 核心保持框架独立。
- 不改变进程、通信和沙箱边界。MCP pool 继续管理连接，manager 管理持久子进程，Run 内异步任务沿用现有归属与取消。

**数据库无结构变化：** 表、物理列、类型、主外键、CHECK/UNIQUE、索引及 TEXT/JSON 语义均不变，无新增 DDL。[`LATEST_SCHEMA_VERSION`](../../src/infrastructure/sqlite/migrations.ts) 保持 **10**；旧库沿用现有事务迁移到 v10，大于 v10 仍拒绝。恢复继续更新原运行状态，不改 ID、不重写历史、不删库重建。

## 8. 迁移与验收

### 8.1 实施与回退

实施前检查新主干和工作区差异，保留用户改动。完成 Module 装配、应用下沉和目录迁移后，在临时库验证，再用真实数据的安全副本检查恢复。发布前正常退出，备份 SQLite 及必要 sidecar；运行中的 WAL 库不能只复制主文件。

以一次重启切换完整产物，尽量选择无活动 Run 的窗口。回退使用上一版完整构建与锁文件；schema 同为 v10，可继续读库。已有连接和内存队列不跨进程保留，代码回退不降数据库版本。

### 8.2 自动化与产品验收

| 范围 | 必须证明 |
| --- | --- |
| Module 与实例 | 完整 AppModule 可 init；HTTP/飞书的 Registry、queue、会话服务严格相等，gate/broker/grants 唯一；两个 app 相互隔离 |
| 配置与恢复 | 宿主覆盖进入实际调用；迁移先于表读取、恢复先于输入；v10 不变，新版本库拒绝 |
| 正常关闭 | 活动 Run 正常取消落库；SSE/watch 不阻塞；端口释放、DB 可重开；keep-alive 新请求 503；重复 close 返回同一 Promise |
| 失败清理 | create/init/listen、prepareClose、adapter、飞书、manager 失败均尝试后续资源；无 timer/子进程遗留；原启动错误保留，独立清理错误不丢失也不重复 |
| 飞书启停 | 构造不建 timer/client，start 一次；延迟 client 可实际发送；disabled、WS 降级、部分启动失败、取消回调失败和重复 shutdown 正确 |
| HTTP 与应用下沉 | 六个 JSON Routes 与附件 Route 消失；状态、参数、HEAD/Allow、错误次序和文案不变；application 无 HTTP/Nest 依赖 |
| Run 与 SSE | 取消归属、持久态回退、子 Run 终态、steering 错配/满队列、幂等先于图片校验；失败不新增 Run；重订阅、快照、背压和游标不变 |
| 目录与文件授权 | picker 取消/断连不产生令牌或授权；令牌签发/消费、项目查询裁剪不变；选错文件可重试，picker 返回后审批过期或并发处理正确 |
| 资源与宿主 | MCP acquire 中关闭、manager 先落库后关 DB；桌面 ready/退出、独立服务信号、评测和 CLI 正常 |

复用 [`server-lifecycle`](../../test/server-lifecycle.test.ts)、[`shutdown`](../../test/shutdown.test.ts)、[`server`](../../test/server.test.ts)、[`project-worktree`](../../test/project-worktree.test.ts)、[`sqlite-server-restart`](../../test/sqlite-server-restart.test.ts)、飞书/MCP/持久进程及前端测试；新增模块组合、飞书生命周期、两个新应用服务的用例。断言实际结果：例如 DB 确实关闭一次，不能只因 store.close 调用位置变化而删除保障。

产品复验覆盖以下连续流程：

1. 网页选目录 → 查 branches/worktrees → 建会话 → 发消息 → 流中刷新 → steering → 取消。
2. 工具待审批 → 批准/拒绝；文件授权先取消或选错，再选正确文件；分叉 → 回传 → 归档冲突。
3. 飞书绑定 → 开轮 → 网页查看、审批和取消，核对跨渠道共享状态。
4. Run 使用 MCP/持久服务 → 桌面退出 → 重启恢复；独立服务信号退出与 CLI 单轮运行。
5. 端口占用、缺模型凭证启动失败，核对错误和资源清理。

实施时运行 `npm run check`、适用 server/web/desktop 测试和 e2e。先检查 `MY_AGENT_HARNESS_SANDBOX`；为 seatbelt 或 full-access-tagged 时，跳过真正启动 macOS Seatbelt 的用例，mock 用例照常执行，并列明“待宿主验证”。上述重构测试和产品验收尚未执行。

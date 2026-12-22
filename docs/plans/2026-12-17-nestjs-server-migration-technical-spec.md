# Westie 服务端平滑迁移到 NestJS

2026-12-17 · 实施基线 `ad73381` · 2026-12-21 更新

**本次交付覆盖服务端全部 25 个 HTTP 路径模板、29 个业务操作，以及跨域预检、静态资源和页面回退。** NestJS 接管路由、Controller、依赖注入、来源校验和异常处理。现有 Node HTTP 监听器负责连接生命周期，Agent 核心与存储层继续复用。

**全部 HTTP 接口在同一版本切换到 NestJS。** 发布前，用同一组 HTTP 用例分别验证旧版和新版。发布后如需回退，直接换回上一版完整产物。

平滑迁移的验收标准是旧客户端无需升级、旧游标仍能翻页、同一份会话库可向前切换和向后回退。**换版本需要重启服务。** 当前关停会取消运行中的任务，正常升级安排在没有活动 Run 的时候。已有流连接和运行中的模型调用无法跨进程延续。

## 当前实现存在的问题

Westie 已经有共享的路由、校验和响应函数。维护 29 个 HTTP 操作时，开发者仍要逐个接口决定如何传递依赖、匹配请求、调用校验函数和处理错误。接入 NestJS 后，框架可以按统一的声明执行这些步骤，减少每次新增接口时要写的重复代码。

| 维护项 | 手动维护的成本 | NestJS 带来的收益 |
| --- | --- | --- |
| 依赖注入 | 启动代码创建服务实例，经 `AgentController` 转交给各路由。一个路由新增依赖，中间层也要修改参数和构造代码。 | 在 Module 中注册已有实例，Controller 在构造函数中声明所需依赖，容器负责注入。新增依赖时可以直接看出谁在使用它，无需逐层传递。 |
| 路由分发 | 路径匹配、HTTP 方法和处理函数分散在不同位置。新增路由要手写分支，还要检查匹配顺序是否影响已有接口。 | 用 `@Get`、`@Post` 等装饰器把方法和路径写在处理函数旁，框架负责注册和匹配。新增常规接口只需修改所属 Controller。 |
| 错误映射 | 多个处理函数分别捕获同一种异常，指定状态码、错误码和响应体。调整规则时容易漏改，导致不同接口对同一错误返回不同结果。 | 用[异常过滤器](https://docs.nestjs.com/exception-filters)集中维护共用映射。多个接口可以直接抛出同一种异常，修改响应格式时只需调整和测试一处。 |
| 参数校验 | 即使已有 Zod 校验规则，各接口仍要显式调用校验函数、判断结果并在失败时提前返回。这些步骤容易遗漏或顺序不一致。 | 对采用 [Pipe（参数处理管道）](https://docs.nestjs.com/pipes) 的参数，框架在调用处理方法前执行校验。Pipe 可以复用 Zod 规则，校验失败时抛出异常，处理方法只接收通过校验的值。 |

列表查询沿用现有参数解析规则。写接口保留来源校验、读取请求体和业务校验的先后顺序及请求体大小限制。

## 迁移风险

### 用户操作可能受到的影响

| 用户操作 | 迁移时需要防止的变化 | 验证方式 |
| --- | --- | --- |
| 打开侧栏、加载更多、查看归档页 | [列表请求](../../web/src/hooks/useConversationList.ts)显式区分 `archived=false` 和 `true`。若把非空字符串 `"false"` 转成了 `true`，侧栏就会显示已归档会话。若响应漏掉 `nextCursor`，[客户端](../../web/src/run-client.ts)会判定整页数据无效 | 准备 51 条未归档会话和 1 条已归档会话，核对两处列表、翻页结果和飞书绑定标记 |
| 发送消息后，服务端已受理但首次响应丢失 | [发送逻辑](../../web/src/hooks/useConversationRun.ts)用原幂等键重试。若迁移后 409 响应丢失 `RUN_ALREADY_ACCEPTED` 错误码，客户端无法识别原任务，可能把已受理的消息显示为提交失败 | 复用[首次响应丢失用例](../../e2e/conversation.spec.ts)，分别发送文本和图片，确认重试后接回同一个 Run，界面只有一个回合 |
| 生成回答时断线或刷新页面 | 如果将订阅断开当成任务取消，重新打开会话后就无法继续接收输出 | 等首段内容显示后断开订阅，保持服务进程运行，重连后核对后续内容和终态。另测点击停止会取消任务 |

### 服务启动与版本切换

- **路由注册**。在 Nest 12.7.2 的 NodeAdapter 上实测，直接注册 `conversations/:id:archive` 会把 `archive` 解析成第二个参数，导致 `app.init()` 失败，整个服务无法就绪。只在路由声明中转义字面冒号，[归档请求](../../web/src/hooks/useConversationArchive.ts)的 URL 保持不变。验收时启动完整服务，确认能打开详情并归档空闲会话。
- **切换进程**。新版启动时会执行[中断恢复](../../src/infrastructure/sqlite/sqlite-conversation-store.ts)。如果旧进程仍在同一库上执行任务，新进程可能把运行中的任务标为 `RUN_INTERRUPTED`。切换和回退都要先等任务结束、旧进程退出，再启动另一版本。

## 目标实现

### 全部接口的目标架构

用户从桌面端选择一个新的 Git 项目时，先用 `POST /v1/agent/conversations:select-workspace` 选目录，得到 `selectionToken`。[新建会话弹窗](../../web/src/hooks/useProjectOpen.ts)用该令牌并行查询分支和 worktree，再通过 `POST /v1/agent/conversations:open` 创建会话，返回 201 和会话详情。随后发消息得到流式响应，审批请求通过独立 HTTP 接口提交，原来的流继续输出。这里跨越工作区、会话、Run 和交互四组接口，依赖同一个选择令牌存储、运行注册表和交互代理。

```text
浏览器 / Electron 渲染进程
    │ HTTP，地址不变
    ▼
[复用] Node HTTP Server，宿主负责 listen 和 close
    └─ [新增] Nest NodeRouter
         ├─ [迁入] 通用中间件，沿用 CORS 和 OPTIONS
         ├─ [新增] 6 个 Controller，按路径和方法匹配
         │    ├─ Conversation、Workspace → 会话、项目、附件
         │    ├─ LarkBinding、McpConfig → 绑定和 MCP 配置
         │    └─ Interaction、Run → 审批、运行控制、SSE
         ├─ [复用] 应用服务、SQLite、飞书桥、RunRegistry 和工具权限策略
         └─ [迁入] 未匹配路径、静态文件和页面回退、错误方法、异常响应
```

`createAgentServer` 将所有请求直接交给 Nest 路由器，删除原 `AgentController` 的路径正则和方法分发。每个 Controller 直接注入所需依赖，复用现有业务校验、存储和流式写入逻辑。

### 25 个路径模板和 29 个业务操作

所有路径都省略前缀 `/v1/agent`。`{id}` 是会话 ID，其他花括号是对应资源的路径参数。冒号是 URL 中的字面字符。

| Controller | 方法与路径 | 保留的关键行为 |
| --- | --- | --- |
| Conversation | `GET /conversations` | 游标、字段裁剪、归档筛选和批量绑定查询 |
| Conversation | `GET /conversations/{id}` | 可信来源，详情保留目录状态、绑定和图片能力 |
| Conversation | `GET /conversations/{id}/attachments/{attachmentId}` | 校验会话归属，返回原始媒体字节、长度、no-store 和 nosniff，允许归档后读取 |
| Conversation | `PATCH /conversations/{id}` | 可信来源，改名或清空标题，200 摘要保留绑定标记 |
| Conversation | `DELETE /conversations/{id}` | 可信来源，成功 204，活动 Run 冲突 409 |
| Conversation | `POST /conversations/{id}:archive` | 可信来源，成功 204，保留共享目录保护与 worktree 清理 |
| Conversation | `POST /conversations/{id}:fork` | 可信来源，按历史位置创建子会话，201 返回子会话 ID |
| Conversation | `POST /conversations/{id}:summary` | 可信来源，校验修订号，生成回传草稿，断线时中止生成 |
| Conversation | `POST /conversations/{id}:finishFork` | 可信来源，回传或丢弃子会话，保留冲突检查和跳转信息 |
| Workspace | `GET /projects/branches` | 可信来源，`projectKey` 与 `selectionToken` 二选一，保留推荐分支 |
| Workspace | `GET /projects/worktrees` | 同上，返回项目、主目录及 worktree 列表 |
| Workspace | `GET /worktree-operations/{operationId}` | 服务端接口，可信来源，查询创建操作记录，缺失返回 404 |
| Workspace | `POST /conversations:select-workspace` | 先验证可信来源再读请求体，返回选择令牌，断线中止选择，不创建会话 |
| Workspace | `POST /conversations:open` | 可信来源，按执行模式检查 Full Access，成功 201，保留冲突和操作错误信息 |
| LarkBinding | `GET /lark/capability` | 公开读取，未启用时返回 `enabled: false` |
| LarkBinding | `GET /conversations/{id}/lark-binding` | 公开读取，返回绑定状态和已绑定时间，桥关闭时 501 |
| LarkBinding | `POST /conversations/{id}/lark-binding/code` | 可信来源，返回绑定码和到期时间，新码替代旧码 |
| LarkBinding | `DELETE /conversations/{id}/lark-binding` | 可信来源，幂等解绑，200 和空对象 |
| McpConfig | `GET /mcp-config` | 可信来源，返回配置与诊断 |
| McpConfig | `PUT /mcp-config` | 可信来源且服务绑定本机回环地址，保存后重读配置 |
| McpConfig | `POST /mcp-config:probe` | 可信来源，校验并探测草稿，不落盘 |
| Interaction | `POST /interactions/{interactionId}:respond` | 可信来源，首次答复与相同答复重试返回 200，冲突、过期分别为 409、410 |
| Interaction | `POST /interactions/{interactionId}:select-file` | 可信来源，校验所选文件真实路径，选错时保留待审批状态 |
| Run | `POST /conversations/{id}/runs:steer` | 按执行模式校验权限，活动 Run 匹配后入队，返回 202 |
| Run | `POST /conversations/{id}/runs/{runId}:cancel` | 可信来源和运行权限检查，取消中返回 202，已结束返回 409 |
| Run | `POST /conversations/{id}/runs/{parentRunId}/sub-agents/{childRunId}:cancel` | 同上校验权限，正在停止返回 202，已终止返回 200，缺失返回 404 |
| Run | `GET /runs:watch` | 全局状态流，初始快照、状态变化、心跳与断线清理 |
| Run | `GET /conversations/{id}/runs/{runId}/events` | 按执行模式校验权限，续传、快照、结束或无法回放时的 410 |
| Run | `POST /conversations/{id}/runs:stream` | 按执行模式校验权限，保留图片、幂等键、Run ID 和流式输出 |

按服务端的“方法 + 路径”计数。预检、错误方法、静态资源和页面回退另行验证。Web 和桌面端共用 [Web 客户端](../../web/src/run-client.ts)、[附件缩略图](../../web/src/components/AttachmentThumbnails.tsx)和[状态订阅](../../web/src/hooks/useRunActivity.ts)。操作记录查询已在[服务端注册](../../src/http/workspace.controller.ts)，当前未找到页面调用，单独做接口回归。

### 路由和权限如何兼容

- **路径和方法**。普通方法用 `@Get`、`@Post`、`@Patch`、`@Delete`、`@Put`。先注册动作路径再注册通用 ID，装饰器路径里转义字面冒号，例如在前缀为 `v1/agent` 的 Controller 中写 `@Post("conversations/:id\\:archive")`。保留路径参数当前的解码次数。归档等需要解码一次的参数用 `@Param`。详情、Run 和交互等按原文查找的 ID 用 [@RawParam](../../src/http/raw-param.ts) 保留路径中的百分号编码。
- **方法检查**。受方法限制的路径在具体方法后注册 `@All`，统一对不支持的方法返回 405 和 `Allow` 响应头。普通 `@Get` 接口由 NodeAdapter 自动处理 HEAD，执行相同的来源检查和查询，只返回状态码和响应头。[两个 SSE 订阅接口](../../src/http/run.controller.ts) 用 `@Head` 返回 405，避免建立长连接。[会话附件](../../src/http/conversation.controller.ts)原先只匹配路径，任意方法都能触发读取。迁移后仅 GET 读取附件，OPTIONS 由全局预检处理，其他方法返回 405 和 `Allow: GET, OPTIONS`。[启动 Run](../../src/http/conversation-run-sse-route.ts) 和 [steering](../../src/http/conversation-run-steer-route.ts) 仍用 `@All` 按路径分发。
- **来源与权限**。可信来源沿用 [isTrustedHostActionOrigin](../../src/http/origin-policy.ts)，允许缺省 Origin、配置明确允许的来源以及本机回环同源。将现有 `defineRoute` 中的可信来源判断迁入对应方法的 Nest Guard，拒绝时抛出携带原文案的 `ForbiddenException`，过滤器将其映射为 403 和 `UNTRUSTED_ORIGIN`，避免被兜底为 500。先判断方法，再判断来源，再按该接口顺序读取请求体。Full Access 依赖执行模式，仍在取得配置或会话后执行 [evaluateFullAccessRequest](../../src/http/origin-policy.ts)。全局 CORS 只设置响应头。
- **中间件和未匹配请求**。在 `app.init()` 前注册。复用 `applyCors`、`isAgentApiPath` 和预检响应。业务路径进入 Controller。其他 GET 在路由未命中时沿用 [静态文件校验](../../src/http/static-files.ts)，只有非 `/v1/` 且接受 HTML 的未命中请求可返回首页。由过滤器单独处理 Nest 路由未命中的 `NotFoundException`，按原顺序尝试静态资源与页面回退，均未命中时调用 `writeNotFound`。业务 404 沿用各接口错误码。保留 JSON 错误格式和已发头保护。

### 依赖和原有路由代码的归属

`HttpModule` 注册全部六个 Controller，通过 `useValue` 注入启动层已创建的实例。Web 和飞书继续共享会话服务、运行注册表和 steering 队列。类直接作为注入标识，TypeScript 接口等运行时不存在的类型另用 Symbol。

| Controller | 复用依赖和代码 | 迁移完成时移除 |
| --- | --- | --- |
| ConversationController | `ConversationService`、会话存储、绑定存储和图片能力。列表保留查询解析与摘要映射，详情、改名和删除分成独立方法 | `ConversationListRoutes` 的方法分发、`ConversationItemRoutes.#dispatch` 与重复的方法守卫 |
| WorkspaceController | [目录选择与打开](../../src/http/workspace-projects-route.ts)、[项目查询](../../src/http/project-workspace-routes.ts)、`ConversationOpenService`、既有选择令牌存储及宿主选择器 | 原控制器中的弹窗入口和操作记录分支 |
| LarkBindingController | [飞书桥](../../src/lark/lark-bridge.ts) 持有的绑定存储、绑定令牌和启用状态。网页签码和飞书验码共用同一个 `tokenStore` | 桥中构造 HTTP 路由的职责和旧 `bindingRoutes` 出口 |
| McpConfigController | [配置读取、保存、校验和探测](../../src/http/mcp-config.controller.ts)，复用主目录与探测函数 | 旧配置分发和重复的 Origin 校验 |
| InteractionController | [交互处理](../../src/http/interaction-routes.ts)、同一个 `interactionBroker` 和文件选择器 | 旧路由对交互 ID 的手工分发 |
| RunController | `RunRegistry`、`RunSteeringQueue`、会话服务和存储。复用运行权限、订阅、背压和取消逻辑 | 旧入口对 Run 和子任务的路径匹配及方法分发 |

原 Route 类中仅用于 HTTP 接入的逻辑移入对应 Controller。可独立测试的请求解析、领域错误映射和流式处理继续留在现有文件中。

### 为什么用 NodeAdapter

Nest 的 [NodeAdapter](https://docs.nestjs.com/techniques/performance) 直接使用 Node 的请求和响应对象。[NodeRouter.handle](https://github.com/nestjs/nest/blob/master/packages/platform-node/router/node-router.ts) 可以挂到已有 HTTP 服务。Westie 因此能继续使用原来的监听、断线检测和关闭顺序。ExpressAdapter 也可用，当前没有依赖 Express 的中间件，直接使用 NodeAdapter 即可。仅用 Nest 应用上下文做依赖注入则无法验证真实的 Controller 路由。

参考 [Immich 的 AlbumController](https://github.com/immich-app/immich/blob/main/server/src/controllers/album.controller.ts)，列表 GET 由 Controller 接收，查询交给注入的服务。Westie 的 `ConversationController` 复用列表参数校验和字段裁剪逻辑，按页批量查询飞书绑定状态。

## 具体改动

### 1. 记录旧版全部 HTTP 接口的行为

按 29 个操作复用现有 HTTP 测试，分别记录请求、响应头、响应体和可观察的副作用。旧版和新版分别使用初始数据一致的独立临时库、工作区和外部服务替身。列表 GET 也可能[写回历史会话的项目归属](../../src/application/conversation-service.ts)，因此每个真实请求只执行一次。动态生成的 ID 和时间验证格式及后续引用关系。

把 [列表 HTTP 用例](../../test/conversation-list.test.ts) 中的请求和断言提取为可接收服务地址的同一组用例。结合[归档筛选](../../test/conversation-archive.test.ts)及[飞书绑定](../../test/lark-binding-http.test.ts)补齐全字段断言，保留原有服务层、存储层和写接口测试。新版复用同一组请求和预期。

### 2. 用 Nest 接管全部 HTTP 请求

在根包 `dependencies` 安装同版本的 `@nestjs/common`、`@nestjs/core`、`@nestjs/platform-node`，以及 `reflect-metadata`、`rxjs`。更新 `package-lock.json`。三个 Nest 包均固定为 12.7.2。沿用 NodeNext、ESM 和现有 tsc 构建，根 `tsconfig.json` 开启 `experimentalDecorators`。显式使用 `@Inject`，无需开启 `emitDecoratorMetadata`。

在 `src/http/http.module.ts` 中注册上表的六个 Controller。由 [server-bootstrap.ts](../../src/server-bootstrap.ts) 把已有依赖传入 `HttpModule.register`。以下节选展示会话列表用到的两个 [useValue](https://docs.nestjs.com/fundamentals/custom-providers) 注册项，类名作为注入标识，使用运行时导入。

```ts
const providers = [
  { provide: ConversationService, useValue: options.conversationService },
  { provide: LarkBindingStore, useValue: options.lark?.bindingStore },
];
```

在 `src/http/conversation.controller.ts` 中，列表方法直接调用注入的服务。由 [ConversationListPipe](../../src/http/conversation-list.ts) 使用 Zod 校验并转换列表参数，保留 `toConversationListItem` 的字段裁剪。飞书关闭时仍注入 `bridge.bindingStore`，以便展示库中已有绑定。

```ts
@Controller("v1/agent/conversations")
export class ConversationController {
  constructor(
    @Inject(ConversationService) private readonly conversations: ConversationService,
    @Inject(LarkBindingStore) private readonly bindings: LarkBindingStore | undefined,
  ) {}

  @Get()
  async list(@Query(ConversationListPipe) query: ListConversationsOptions) {
    const page = await this.conversations.listConversations(query);
    const items = page.items.map(toConversationListItem);
    const boundIds = this.bindings?.findBoundConversationIds(items.map(item => item.id));
    return {
      items: items.map(item => ({ ...item, larkBound: boundIds?.has(item.id) ?? false })),
      nextCursor: page.nextCursor,
    };
  }
}
```

启动入口先导入 `reflect-metadata`。创建飞书桥并保存清理句柄后，将上表中的现有依赖传给模块。初始化 Nest 和 HTTP Server 后，再启动飞书连接并监听原端口。

```ts
const adapter = new NodeAdapter();
const app = await NestFactory.create(
  HttpModule.register(dependencies),
  adapter,
  { bodyParser: false, abortOnError: false, logger: ["error"] },
);
app.use(corsAndPreflight(dependencies.allowedOrigin));
app.useGlobalFilters(new HttpErrorFilter(dependencies.staticDirectory));
await app.init();
const server = createAgentServer(adapter.getInstance<NodeRouter>());
```

`corsAndPreflight` 复用原有 CORS 和 OPTIONS 逻辑。在 [server.ts](../../src/server.ts) 中，将 `createAgentServer` 的参数从 `AgentRequestHandler` 改为 Node 的 `RequestListener`。删除 `AgentController` 及其手写路由表。HTTP 测试也使用相同的 Nest 模块和监听函数。

| 接入点 | 取值或来源 | 作用 |
| --- | --- | --- |
| `bodyParser` | 显式设为 `false`，默认启用 | 禁用[自动请求体解析](https://docs.nestjs.com/middleware)，保留原路由读取顺序和字节限制 |
| `abortOnError` | 显式设为 `false`，默认启用 | [创建失败时抛错](https://docs.nestjs.com/first-steps)，由现有启动代码回收资源 |

普通 JSON 接口直接返回数据，由 Nest 序列化并发送。需要覆盖默认状态码时使用 `@HttpCode`。需要监听断线或根据子任务取消结果选择 200 或 202 时，使用 `@Res({ passthrough: true })`，响应体仍由 Nest 发送。SSE 和附件下载继续使用 `@Res()` 直接写入事件流和原始字节。

[全局异常过滤器](../../src/http/http-error.filter.ts) 通过 `@Catch()` 处理请求异常。接口抛出的 `ApiException` 保留原有错误体和状态码，`MethodNotAllowed` 同时携带 `Allow` 响应头。过滤器将 `InvalidConversationListRequestError` 映射为 422 和 `INVALID_REQUEST`，并按前述规则处理来源拒绝和未命中路由。未处理异常和监听函数同步抛错共用 [http-response.ts](../../src/http/http-response.ts) 中的兜底逻辑。响应头已发送时只结束响应，否则返回原有 500 错误体。

### 3. 保持启动、关闭和测试入口一致

[服务进程](../../src/server-main.ts)、[桌面后端](../../desktop/backend-entry.mjs)和 [E2E fixture](../../e2e/fixtures.ts) 仍然调用 `startAgentServer()`，获取 `{ url, close }`。只有现有 HTTP Server 调用 `listen`。Nest 仅执行 `init()`，它内部创建的 Server 不监听端口。沿用原有信号和 IPC 处理，不启用第二套关停钩子。

**进程树在迁移前后相同**，下图只列相关宿主与后端进程，连线表示父子关系。

```text
独立启动                            桌面启动
Node 服务进程（server-main）         Electron 主进程
                                    └── Node 服务进程（backend-entry）
```

Nest 在现有 Node 服务进程内运行。桌面主进程通过 IPC 等待 `ready` 后加载实际的 loopback URL，退出时发送 `shutdown`。渲染进程沙箱、宿主目录选择权限、工具的 Seatbelt 边界均不变。

- **成功启动**。沿用 `options.port ?? config.port` 和 `config.host`。端口 0 由操作系统分配，从 `server.address()` 获取实际端口。Nest 初始化和监听都成功后才返回 URL。
- **启动失败**。在外层保存已创建的 app，覆盖 `init()` 失败。创建、初始化、飞书启动或监听失败时，不报告就绪。沿用现有启动失败清理，停止飞书桥、关闭已创建的 app、关闭持久进程管理器和数据库，保留原始错误。单项清理失败仍执行后续清理。
- **正常关闭**。复用同一个 `closing` Promise。先调用 `server.close()` 停止接收新连接，暂不等待它完成。飞书桥停止入站，调用 `runRegistry.cancelAll` 等待终态落库，再停出站。随后 `closeAllConnections()` 并等待 HTTP Server 关闭，执行一次 `app.close()`，最后依次关闭持久进程管理器、会话库和 MCP 池。用 `finally` 确保 Nest 清理失败也能释放后续资源。Nest 注入的业务实例继续由原宿主管理。
- **桌面打包**。[准备脚本](../../scripts/prepare-desktop.mjs) 用锁文件安装生产依赖。用打包后的独立 runtime 验证模块解析、动态端口、页面加载和退出，避免开发机根目录依赖掩盖缺包。

| 已有限制 | 单位 | 上限 | 超限行为 |
| --- | --- | --- | --- |
| [桌面等待就绪](../../desktop/backend-process.mjs) | 秒 | 30 | 启动失败，宿主清理子进程 |
| [飞书入站排空](../../src/lark/lark-bridge.ts) | 秒 | 3 | 丢弃仍在排队的事件，继续关闭 |
| 关停时等待 Run 取消 | 秒 | 10 | 继续关停，不能保证超时的任务已落库 |
| [飞书出站等待](../../src/application/lark-run-bridge.ts) | 秒 | 5 | 放弃等待仍在执行的出站任务 |
| [桌面等待后端退出](../../desktop/backend-process.mjs) | 秒 | 20 | 宿主强制终止并报告错误 |

桌面退出上限覆盖整个关闭过程。上述步骤共用这段时间。保持现有超时，新增 Nest 清理耗时纳入实际桌面退出验收。

**E2E 加载方式**。现有 `test:e2e` 先构建，再由 Playwright 从源码加载 fixture。使用仓库的 Playwright 1.64.1 做隔离验证时，直接导入包含参数装饰器的 TypeScript 在测试发现阶段报 `Decorators cannot be used to decorate parameters`。开启 `experimentalDecorators` 后仍可复现。改用 tsc 产物后可以发现测试。因此仅调整 fixture 的后端入口导入，继续从源码获取类型。

```diff
-import { startAgentServer, type RunningAgentServer } from "../src/server-bootstrap.js";
+import type { RunningAgentServer } from "../src/server-bootstrap.js";
+const { startAgentServer }: typeof import("../src/server-bootstrap.js") =
+  await import(new URL("../dist/src/server-bootstrap.js", import.meta.url).href);
```

保留原有临时 HOME、数据库、模型拦截和沙箱替身。单独运行 Playwright 前也要先构建。验证时先执行测试发现，再实际运行浏览器用例。

### 4. 保留流式响应与恢复行为

[启动接口](../../src/http/conversation-run-sse-route.ts)返回 `X-Run-Id`，通过服务端推送事件（SSE）逐步输出内容。[页面重连](../../web/src/hooks/useConversationRun.ts)使用 `after` 传递最近收到的序号，重新打开仍在运行的会话时从 `after=0` 开始。若[订阅接口](../../src/http/conversation-run-events-route.ts)返回 410 和 `RUN_STREAM_NOT_REPLAYABLE`，页面用 `snapshot=1` 请求快照。验证首包及时到达、断开只释放订阅、显式取消能终止 Run，以及[全局状态流](../../src/http/run-activity-route.ts)的首次快照。保留[写入逻辑](../../src/http/sse.ts)对 `drain` 的等待。

| 请求限制 | 单位 | 上限 | 超限行为 |
| --- | --- | --- | --- |
| [普通 JSON](../../src/http/request-json.ts) 默认值、Run 非图片部分 | KiB | 64 | 413，`REQUEST_TOO_LARGE` |
| 结束子会话的 JSON 请求体 | KiB | 128 | 413，`CONVERSATION_RETURN_TOO_LARGE` |
| Run 完整 JSON 请求体 | MiB | 27 | 413，`REQUEST_TOO_LARGE` |

## 保持不变

- Web 请求 URL、HTTP 方法、响应格式、前端分页与合并逻辑、运行状态来源保持不变。桌面 IPC 与 CLI 入口保持不变。
- [数据库版本](../../src/infrastructure/sqlite/migrations.ts) 在本基线为 `user_version = 10`。框架迁移不改变版本、表、列、约束、索引或数据格式，无新增 DDL、清库或数据复制。旧库仍通过原迁移链升级。若实施前主线已升级数据库，使用合入时相同 schema 的前后两个版本验证回退。
- Agent 循环、模型适配、飞书长连接、Git、工具权限、沙箱、MCP 和持久进程仍由原模块负责。一次服务启动只执行一遍恢复，不增加常驻进程、代理、独立端口或运行时开关。

## 验收、切换与回退

### 产品流程与发布验收

| 覆盖范围 | 现有验证入口 | 需要补齐的验收 |
| --- | --- | --- |
| 路由与页面 | [会话页面](../../e2e/conversation.spec.ts)、[归档操作](../../web/src/hooks/useConversationArchive.ts) | 直接打开并刷新会话链接，确认页面和历史可用。归档空闲会话后，侧栏移除该项，归档页可见 |
| 会话与工作区 | [项目测试](../../test/project-worktree.test.ts)、[归档](../../test/conversation-archive.test.ts)、[附件](../../test/attachments.test.ts) | 选 Git 目录后加载分支和 worktree，打开会话、改名、发送图片，刷新后仍能打开原图 |
| 会话分叉 | [分叉 HTTP 测试](../../test/conversation-fork-http.test.ts)、[浏览器分叉流程](../../e2e/conversation-fork.spec.ts) | 从历史回复创建子会话，验证生成草稿、回传和丢弃。已结束的子会话返回带跳转信息的 410 |
| 飞书与 MCP | [绑定](../../test/lark-binding-http.test.ts)、[MCP 配置](../../test/mcp-config-routes.test.ts) | 启用飞书后验证签码、绑定和解绑。关闭飞书时隐藏绑定入口。用临时 HOME 验证配置读写和探测草稿，探测不写入配置 |
| 交互与 Run | [HTTP 集成测试](../../test/server.test.ts)、[子任务](../../test/async-sub-agent-http.test.ts)、[全局状态流](../../test/run-activity-route.test.ts) | 让任务等待审批，答复后原流继续且工具只执行一次。验证重试接回原任务、断线续传、steering、父子取消和终态落库 |
| 发布与回滚 | [生命周期](../../test/server-lifecycle.test.ts)、[重启](../../test/sqlite-server-restart.test.ts)、[浏览器](../../e2e/fixtures.ts) | 旧客户端访问新服务，切回旧服务可读新数据。桌面端从独立 runtime 启动，无第二个监听端口或残留进程 |

### 会话列表兼容性验收

用两份相同的测试数据分别运行旧版和新版服务。准备 51 条未归档会话和 1 条已归档会话，包含已绑定和未绑定的会话。通过实际监听的随机端口发请求，剔除动态的 Date 和连接信息后比较状态码、响应头和完整响应体。

| 场景 | 通过标准 |
| --- | --- |
| 侧栏翻页 | 首次显示 50 条未归档会话。点击「加载更多」后补齐第 51 条，末页 `nextCursor` 为 `null`。更新时间相同的记录跨页时无重复、无遗漏 |
| 归档与绑定 | 归档列表只显示已归档项。两边摘要字段一致，绑定标记与库中记录一致。每页只批量查询一次本页 ID。启用飞书后解绑并刷新，标记消失 |
| 项目归属 | 已识别项不探测 Git。旧记录识别失败不影响其余项，成功回填后修订号和更新时间不变 |
| 跨版本翻页 | 用旧版第一页返回的游标请求新版第二页，再反向验证。两种情况下结果都与同一版本连续翻页一致 |
| 启停与失败 | 沿用[生命周期用例](../../test/server-lifecycle.test.ts)验证端口 0、重复关闭、端口占用和取消落库。补充 Nest 初始化失败和关闭失败，检查无残留监听、定时器和数据库占用 |

### 接口回归测试

直接调用服务端验证协议边界和权限。保留已有断言，覆盖页面未使用的参数、请求方法和服务端接口。

| 覆盖范围 | 回归要求 |
| --- | --- |
| 列表参数 | 复用[列表测试](../../test/conversation-list.test.ts)和[归档测试](../../test/conversation-archive.test.ts)。非法 `limit`、重复参数、空游标、未知参数、无效归档值仍返回 422，错误码为 `INVALID_REQUEST`，消息为 `Conversation list pagination parameters are invalid.` |
| HTTP 方法与来源 | 普通查询的 HEAD 与 GET 状态码一致且无响应体，两个 SSE 订阅接口的 HEAD 返回 405。验证 `Allow`、OPTIONS 和跨域响应头。[桌面端](../../desktop/main.mjs)从后端地址加载，[开发环境](../../web/vite.config.ts)通过同源代理请求 `/v1`。跨域预检由 HTTP 测试覆盖 |
| 权限与资源边界 | 验证方法或来源被拒绝时不会触发宿主弹窗或写入。保留[来源策略](../../test/origin-policy.test.ts)、Full Access、非回环地址保存 MCP 配置、附件归属和静态文件越界测试。页面未提供对应操作时，服务端仍执行权限检查 |
| 附件下载 | 对照原始字节、媒体类型、长度和禁止缓存响应头，验证附件缺失时返回 404 |
| 续传请求头 | [订阅函数](../../web/src/run-client.ts)支持 `Last-Event-ID`，当前页面调用时使用 `after` 或 `snapshot=1`。请求头兼容性沿用[服务端续传测试](../../test/server.test.ts) |
| 工作树操作记录 | 用[项目测试](../../test/project-worktree.test.ts)验证按操作 ID 查询记录，保留记录不存在时的 404 |

### 完成条件

合并前逐项核对 29 个操作的 Nest 路由、响应和副作用。每个成功请求只命中一次对应的 Controller 方法，写操作只执行一次。服务端和测试均移除旧 `AgentController` 的实例化及旧 API 正则分发。分别记录产品流程、接口回归和版本回退演练的结果。

实施时运行 `npm run check`、`npm run test:server`、`npm run test:web`、`npm run test:desktop`、`npm run test:e2e`，并在 macOS 验证 `npm run desktop:pack` 的产物。按仓库沙箱规则选择可运行的服务端用例。升级演练用停服后的一致性测试库副本，包含历史会话、归档、附件和绑定。

### 切换与回退操作

1. **切换前**保留上一版完整可运行产物和锁文件。先用测试库演练旧版读第一页、新版接着读并写入一条测试会话、旧版重新打开并读取该会话。每次先关闭前一个进程，确认端口已释放。
2. **正式切换**时，选择 Web 和飞书均无活动 Run、无待审批任务、无进行中 worktree 操作的窗口，暂停发起新任务，关闭旧进程并确认退出，再用原配置和库启动新版。桌面端更换完整应用，重新获取动态 URL。核对列表、历史详情、绑定和一次流式交互。
3. **停止条件**包括启动失败、重复初始化、用户流程异常、旧游标失效、权限变化、流式中断、关停超时或现有回归测试失败。切换前发现则不发布。切换后发现则先停止新任务，能等待时让活动 Run 完成。紧急关闭会触发现有取消与恢复语义。
4. **回退**确认新版进程已退出，用上一版完整产物和原库重启。源码运行时恢复对应依赖并重新构建，避免混用新旧 `dist`。验证旧版能读到切换后新增的会话，重复列表、详情、绑定和流式检查。保留期间产生的数据，不用旧快照覆盖当前库，不自动重放写请求。

### 迁移验证记录

- 附件接口限定为 GET 前，对照基线和新版的生产启动入口。两版使用独立临时库，按 25 个路径、7 种 HTTP 方法和 2 种来源发送 350 组请求。8 条普通查询路径的 HEAD 由 405 改为复用 GET，相关 405 响应的 `Allow` 增加 HEAD。其余状态码、选定响应头及响应体一致。写接口使用空请求体验证路由和拒绝行为，成功写入由集成测试和浏览器流程覆盖。
- [附件方法测试](../../test/server.test.ts)验证仅 GET 读取附件，OPTIONS 返回 204，HEAD、POST、PUT、PATCH 和 DELETE 返回 405 且不读取存储。
- 使用同一个临时 SQLite 库依次启动旧版、新版、旧版，每次确认前一个服务已关闭。用 51 条会话验证双向游标翻页，回退后可读取新版创建的会话。另用包含历史对话、归档记录、子会话、飞书绑定和 PNG 附件的测试库验证读取、附件字节和响应头，回退后保留新版改动的标题。
- [生命周期测试](../../test/server-lifecycle.test.ts)覆盖动态端口、重复关闭、监听失败、Nest 初始化失败、关闭失败和活动 Run 取消落库。
- TypeScript 检查通过。服务端 1,004 项、Web 366 项、桌面 14 项、Playwright 28 项测试通过。
- macOS arm64 未签名 DMG 校验通过。将打包应用内的后端复制到仓库外，使用独立的 Node 和临时数据目录启动，验证 IPC 就绪、动态端口、首页、脚本、会话列表、页面回退和关闭后端口释放。

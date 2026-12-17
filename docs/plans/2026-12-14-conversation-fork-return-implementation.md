# 会话 fork 与 return 实施记录

状态：已实施。对应[产品方案](./2026-12-11-conversation-fork-return-product-spec.md)与[技术方案](./2026-12-14-conversation-fork-return-technical-spec.md)。本文记录落地后的实际结构、与方案不一致的地方及验证结果。

## 当前实现

主会话顶部有「分叉」，每条已完成回答下也有「从此处分叉」。确认框展示父会话标题与锚点原文，确认后创建子会话并跳转。运行中顶部默认指向本轮开场消息，确认框预览该消息原文与图片附件；已有开放后代时入口换成「继续子会话」，直达最深一层。子会话顶部折叠展示「继承的历史 · N 条消息」，分隔线以下是本层轮次。结束子会话时窗口预填最近一次完成的本地回答，可让模型生成草稿、编辑后回传，也可直接丢弃；生成期间丢弃仍可提交。侧栏始终平铺根会话，子会话通过顶部路径和「会话树」抽屉进入。

实施后：

- `schema.ts` 共 **14 张表**（实施前 13 张）。`conversations` 仍为 **12 个物理列**：`id, revision, workspace_root, execution_mode, active_run_id, created_at, updated_at, title, project_key, project_root, workspace_kind, archived`，列、约束与索引均未变化。
- 新增 `conversation_forks`，**7 个物理列**：`id, child_id, parent_id, fork_seq, state, return_summary, return_seq`，另有 3 个索引。`turns`、`runs`、`transcript_messages`、`conversation_context_compactions`、`turn_attachments`、`sub_agent_runs`、`sub_agent_transcript_messages`、`run_model_calls`、`worktree_operations`、`lark_chat_bindings`、`lark_inbound_messages`、`persistent_services` 的结构不变。
- `LATEST_SCHEMA_VERSION` 从 9 改为 10。9 → 10 只建空表与索引，不读写既有行；存量会话没有子行，自然都是根。迁移记录补在[数据结构与迁移](../data-storage.md)的「版本 10」。
- 服务端新增 7 个模块：领域类型与错误（`src/domain/conversation-fork.ts`）、可见段读取（`src/infrastructure/sqlite/conversation-forks.ts`）、分叉与结束的写事务（`conversation-fork-writes.ts`）、序号分配与结算（`conversation-seq.ts`）、归档门闩（`src/application/conversation-archive-gate.ts`）、草稿输入组织（`fork-summary.ts`）与生成编排（`fork-summary-generation.ts`）。
- HTTP 新增 3 个 POST 端点与 1 个错误映射模块（`src/http/conversation-fork-errors.ts`）：`POST /v1/agent/conversations/:id:fork`、`:summary`、`:finishFork`。详情响应增加 `fork`、`chain`、`inherited`、`returns`、`anchors`、`defaultForkSeq`，并下发 `turns[].openingSeq` 与 `turns[].runs[].firstSeq`。
- 前端新增 7 个组件（`ConversationForkBar`、`InheritedHistory`、`ConversationThread`、`ConversationReturnCard`、`ConversationTreeDrawer`、`ForkDialog`、`FinishForkDialog`）与 4 个模块（`conversation-tree.ts`、`transcript-message.ts`、`hooks/useConversationFork.ts`、`hooks/useConversationSync.ts`）。

## 与方案的差异

| 方案 | 实施 | 原因 |
| --- | --- | --- |
| 归档期间在会话服务内标记「归档中」 | 独立 `ConversationArchiveGate`，`server-bootstrap` 构造一个实例同时交给 `ConversationService` 与 `ConversationRunService`；`startRun` 在开轮前 `assertOpen` | 归档与开轮分属两个服务，各自持有一份状态会漏掉另一条写入路径 |
| 4.5 只描述草稿的输入与一次 `generateProviderSummary` 调用 | `fork-summary.ts` 选择本层任务、可用的累计摘要和最近历史，按预算裁剪。`summary-request.ts` 与压缩流程共用序列化。`fork-summary-generation.ts` 负责模型调用、超时和错误映射 | 纯函数可单独测试；计时器、监听器和 provider 生命周期不混进会话服务 |
| 复制 `covered_through_seq <= fork_seq` 的压缩记录 | 先用 `readVisibleEntryIndex` 把 `forkSeq` 换算成可见数组下标，再按该下标过滤 | `covered_through_seq` 存的是可见数组下标，`fork_seq` 是消息序号，直接比较会错拷或漏拷摘要 |
| 压缩写入只把 `position` 改为 `base + position` | 同时传入 `lastWrittenIndex`，校验新批首切点超过已存最大切点、末切点不超过本轮已写入末尾；该下标取结算待定回传之前的可见条目数减一 | 继承摘要后 position 会冲突，切点也可能越过本轮；视图必须与当次模型请求一致 |
| `hasActiveConversationAt` 排除已关闭的会话 | 用 `NOT EXISTS (... conversation_forks.state <> 'open')` 排除已结束的子会话 | 已结束子会话的轮次已回收，只剩跳转用的基础行，不再占用工作目录 |
| 列表「在分页和计数前排除所有 child_id」 | 把 `NOT EXISTS (child_id = conversations.id)` 放进与 `archived` 共用的 `filters`，分页查询与计数共用同一 `WHERE` | 一处拼接保证分页结果与 total 一致 |
| chain 描述为「当前根至开放叶的有序路径」，未规定算法 | 先沿父链上溯到根，再从根沿开放子节点下到最深开放叶；`MAX_CHAIN_DEPTH = 64` 防环 | 从中间层读取时只向下会漏祖先，先上后下保证每层只出现一次 |
| 结束请求沿用默认请求体上限 | `MAX_FINISH_FORK_BODY_BYTES = MAX_CONTEXT_SUMMARY_BYTES * 2`（128 KiB），请求体整体超限映射为 413 `CONVERSATION_RETURN_TOO_LARGE` | JSON 结构本身占空间，64 KiB 文本需要余量；前端只按文本超限提示 |
| 同窗口操作成功后「立即拉取详情」 | `onConversationChanged` 只广播并刷新侧栏，目标会话由路由切换重新加载；同源窗口由 `useConversationSync` 监听 BroadcastChannel 与 `window.focus` 后调用 `reload()` | 分叉与结束都会跳转，主动刷新会与路由加载竞争 |
| 详情刷新未区分场景 | `useConversationLoader` 拆出 `reload()`（hydrate 为 true）与 `refreshDetail()`（hydrate 为 false），Run 收尾用后者 | 收尾时整份 hydrate 会覆盖刚渲染的流式内容与草稿 |
| 410 后「提示已回到上级」 | 提示先存进 `pendingNoticeRef`，在目标会话加载时再写入 `notice` | 跳转后路由 effect 会先清空旧提示 |
| 侧栏选中项未规定 | `selectedId` 用 `currentRootId ?? conversationId`，只有根详情 upsert 侧栏 | 子会话不是侧栏条目，选中子会话时高亮其根 |
| 飞书入口未提及 | `lark-message-router` 新增 `#replyClosed`（提示先 `/unbind` 再重新绑定）、归档中提示，并在 `getActiveRunId` 捕获 `ConversationClosedError` | 绑定入口复用 `getActiveRunId`，不处理会把 410 变成 500 |
| 归档详情「只读展示原轮次、附件和已排定回传」 | `ArchivedConversationDetail` 复用 `buildThreadItems` 与 `ConversationReturnCard` | 与未归档线程共用一套排序，避免两处规则漂移 |
| 未规定测试断言随版本变化 | `test/sqlite-migrations.test.ts` 的 v8 用例终点从硬编码 9 改为 `LATEST_SCHEMA_VERSION` | v10 落地后该用例终点是 10，用常量避免每加一版都改 |

## 关键规则

- 可见段：自当前层向上，初始上界为无限；每层取 `(本层 fork_seq, 上界]`，根的 `lowerExclusive` 为 −1；上界取两者较小值，收集完成后反转为根到叶的顺序。区间内没有条目的层自然贡献空段。段内合并本层 `transcript_messages.seq` 与以本层为 `parent_id` 的 `return_seq`，按序号升序。已排定回传在模型输入中映射为 `{"role":"user","content":"<确认文本>"}`。
- 详情与模型输入共用同一套分段边界。`readVisibleTranscript` 供 Run 服务使用，`readInheritedTranscript` 供详情继承区使用。`readLocalTranscript` 返回本层记录和继承条数，祖先分段只统计原始消息和已排定回传的数量，供回传草稿换算压缩切点。
- 序号：`nextConversationSeq` 取 `MAX(COALESCE(child fork_seq, -1), COALESCE(MAX(seq), -1), COALESCE(MAX(return_seq), -1)) + 1`，调用方必须已处于写事务。开轮、收尾、空闲回传共用这一分配器。
- 结算：`settlePendingReturns` 只在 Run 收尾与 `recoverStaleRuns` 中调用，按关系 id 升序给 `state = 'returned' AND return_seq IS NULL` 的行连续编号。收尾顺序为追加本轮消息 → 写压缩记录 → 结算待定回传 → 写模型调用明细。
- 锚点：只接受 user 消息与 `content` 非空的 assistant 消息；工具调用批次、工具结果、流式片段与未结算回传都不可选。历史入口取已完成轮次最后一次成功尝试的最后一条转录，或已排定回传；只有本层轮次带 `turnId`。
- 默认分叉位置：运行中取最后一条 running 轮次的 `opening_seq`，空闲取 `anchors` 末项；没有可用锚点时为 `null`，顶部「分叉」禁用并说明原因。
- 压缩继承：创建子会话时复制 `coveredThroughSeq <= forkIndex` 的记录，按覆盖范围升序把 `position` 从 0 重排，保留原 `summary_text` 与 `created_at`。
- 单子会话：局部唯一索引 `conversation_forks_open_idx` 限制同一父会话只有一个 `state = 'open'` 子行。创建前还检查父未归档、没有开放子节点、锚点属于父会话可见范围；两个窗口同时创建只允许一个成功。
- 结束：`closeForkConversation` 在一个写事务里依次校验：没有关系 → `NOT_CHILD`；已结束 → 直接返回保存的结果并忽略重发文本与相反操作；随后校验 revision、活动 Run、开放子节点、父是否归档。回传文本去首尾空白后必须非空且不超过 64 KiB，丢弃禁止携带文本。`UPDATE ... WHERE state = 'open'` 的 `changes` 必须为 1；随后递增父 `revision`（只有回传更新 `updated_at`），删除子会话的 `turns` 与压缩记录，Run、转录、调用明细、子代理记录与附件按外键级联清理。
- 关闭后：`conversations` 基础行与关系保留，用于去重、回传排序和旧地址跳转。`getConversation`、`readAttachment`、`getActiveRunId`、`beginRun` 都经 `assertForkOpen` 抛 410，错误体带 `state`、`redirectId`、`archived`。
- 归档门闩：`archiveConversation` 在 `begin…finally end` 之间独占该根，分叉、开轮、重复归档与删除都在写入前拒绝（409 `CONVERSATION_ARCHIVING`，`retryable: true`）。根与后代状态在目录操作之前预检，存储层写事务内再查一次。
- 归档与删除只接受根：服务先用 `readConversationChain` 预检（链首不是自己 → `NOT_ROOT`，链长大于 1 → `HAS_OPEN_CHILD`），存储层在事务内复查。删除用递归 CTE 收集后代，按 `depth DESC` 从叶到根删除，关系行随 `child_id` 级联清理。

| 对象 | 单位与上限 | 超限行为 |
| --- | --- | --- |
| 每个父会话的开放直接子节点 | 1 个，嵌套沿用同一规则 | 409 `CONVERSATION_HAS_OPEN_CHILD`，界面引导继续最深层 |
| 分叉初始标题 | 120 字符，取锚点原文首行 | 截断；空文本或纯图用「子会话」 |
| 确认回传文本 | UTF-8 64 KiB（`MAX_CONTEXT_SUMMARY_BYTES`） | 413 `CONVERSATION_RETURN_TOO_LARGE`，前端保留草稿 |
| 结束请求体 | 128 KiB，回传文本上限的 2 倍 | 413 `CONVERSATION_RETURN_TOO_LARGE` |
| 草稿输入 | `ContextBudget` 的 `inputTokenLimit`，单位 token | 超限时保留任务和累计摘要，按轮次与回传裁剪历史并返回 `partial: true`。加上最新一组仍超限返回 413 `CONVERSATION_SUMMARY_TOO_LARGE` |
| 草稿输出 | `summaryOutputTokens` 与 `summaryMaxBytes` | 空结果、工具请求、超限或模型失败按生成失败处理，保留原稿 |
| 单次草稿生成 | 60 秒（`FORK_SUMMARY_TIMEOUT_MS`） | 终止 provider 请求，504 `CONVERSATION_SUMMARY_TIMEOUT`，可重试 |
| 分叉链深度 | 64 层（`MAX_CHAIN_DEPTH`） | 按环或过深处理，服务端报错 |

## 审查修复

实施中按实际调用路径复核后修正的问题：

- 路由顺序：三条新端点的路径同时满足 `CONVERSATION_PATH`（`:` 属于 `[^/]+`），分发必须早于详情路由，否则 `A:fork` 会被当成会话 ID 查询。`agent-controller.ts` 按 `:fork`、`:summary`、`:finishFork` 的顺序注册，详情判断放在其后。
- 压缩位置冲突：子会话已有继承记录时，`ContextCompactor.adopt` 从 0 编排的批次位置会撞主键；改为按已存最大 `position` 加一写入，并在同一处校验切点严格递增且不越过本轮末尾。
- 侧栏写回：详情加载原先无条件 `catalog.upsert(detail)`，打开子会话会把非根条目写进侧栏；改为只有 `isRootConversation(detail)` 时 upsert。
- 收尾刷新：Run 收尾回调改用 `refreshDetail()`，保留本轮已渲染的流式内容与输入草稿。
- 410 提示：跳转后的路由 effect 会清空提示，改用 `pendingNoticeRef` 跨跳转保留，并同时处理首次加载与重载两条路径。
- 多入口一致：`writeConversationAccessError` 被 run-access、attachment、item、sse、steer、lark-binding 复用；`writeConversationClosed` 统一写 410 的三个字段；sse 另把 `ConversationArchivingError` 映射为 409 retryable。
- 飞书：`#replyClosed` 提示先 `/unbind` 再重新绑定，归档中提示稍后重试，`getActiveRunId` 的 `ConversationClosedError` 转成同样回复。
- 测试断言：v8 → 当前版本的迁移用例终点改为 `LATEST_SCHEMA_VERSION`，不再硬编码版本号。
- 运行中预览：`defaultForkSeq` 指向本轮 `openingSeq` 时，`anchors` 还没有这一条，确认框回退到 `turns` 取开场原文与附件，并把包含范围标为「本轮开场消息 · 包含本条」；纯图片开场显示「（本条消息只有图片）」加缩略图。
- 纯图开场标题：锚点是 user 消息且原文为空时，`forkTitleText` 返回空串，创建时落「子会话」，避免子会话标题为空。
- 继续子会话：`openDescendant` 取 `chain` 末项，也就是服务端算出的最深开放叶；中间层点击一次直达最深层。
- 生成中丢弃：生成摘要期间只锁编辑与回传，「丢弃子会话」仍可点；提交前先中止摘要请求，再按原版本提交 `discard`。
- 受理刷新：`useConversationRun` 增加 `onRunAccepted`，在本次 Run 首次受理（收到 `X-Run-Id`）时触发一次，`App` 用它调用 `refreshDetail()`。开场消息随 `beginRun` 事务落库，刷新后顶部「分叉」才能预览本轮开场与附件；收尾刷新沿用同一函数。
- 已结束子会话不可再分叉：`insertForkConversation` 在写事务内先调 `assertForkOpen(database, command.parentId)`，与读取路径使用同一判定。修复前 `GET /B` 返回 410，但 `POST /B:fork` 仍返回 201，建出的游离子节点把回传写进已回收的层级，祖先永远读不到；现在返回 410 `CONVERSATION_CLOSED`，不新增 `conversation_forks` 行。
- 继承区与回传卡片不重复：`readInheritedTranscript` 改用只读 `transcript_messages` 的 `readSegmentMessages`，已排定的回传只经 `readSegmentEntries` 合并进模型输入，不再进入继承前缀。修复前从 `return(seq 2)` 分叉时，`inherited` 与 `returns` 同时包含 seq 2，`InheritedHistory` 与 `ConversationReturnCard` 各渲染一次并共用 `id="fork-anchor-2"`，`App.tsx` 的 `getElementById` 定位失效。
- 锚点查询范围：`readConversationAnchors` 的 completed-runs 查询先按 `readVisibleSegments` 限定 `turns.conversation_id IN (...)`，`MAX(seq)` 子查询补 `conversation_id = turns.conversation_id`。`EXPLAIN QUERY PLAN` 由全表扫描改为走索引，同一查询 2.087 ms → 0.034 ms（200 次均值，120 会话 / 1200 Run / 8400 消息）。
- 已结束子会话的归档与删除：`archiveConversation` 与 `deleteConversation` 在写事务前先调 `#assertNotClosed`，`conversation-archive-route.ts` 的 catch 先走 `writeConversationAccessError`。修复前归档返回 500 `INTERNAL_ERROR`（`getActiveRunId` 抛 `ConversationClosedError` 未映射），删除返回 409 `CONVERSATION_NOT_ROOT`（根校验先于状态校验）；现在两者都返回 410 `CONVERSATION_CLOSED`，与详情、分叉、改名、附件与 Run 入口一致。
- 飞书绑定入口：`#getBinding` 与 `#unbind` 先经 `conversationService.getConversation` 校验可访问性，已结束子会话返回 410，绑定行不被改写；`#issueCode` 本已校验。`LarkMessageRouter.#handleBinding` 在消费绑定码之后、写绑定之前再查一次会话，遇到 `ConversationClosedError` 还码并回复「原会话已结束」，消除「开放期签发码 → 结束子会话 → 有效期内绑定写入已结束子会话」的竞态。
- 按尝试穿插回传：`hydrateTurn` 从 `runs`（按 `attempt` 升序）收集非 null 的 `firstSeq` 写入 `ConversationTurnState.runFirstSeqs`，`buildThreadItems` 在每轮开场之后按这些位置推进回传卡片。修复前只按轮次 `openingSeq` 与回传 `seq` 排序，同一轮失败后重试期间落定的回传会排到整个轮次之前。服务端 `firstSeq` 在 `getConversation` 中已下发，无需改动接口。

## 验证

已运行（`MY_AGENT_HARNESS_SANDBOX=full-access-tagged`）：

- `npm run check`：server `tsc --noEmit` 与 web `tsc -b` 均通过。
- `npm run test:server`：`# tests 987`、`# pass 962`、`# fail 0`、`# skipped 25`（19.4 s）。
- `cd web && npx vitest run --maxWorkers=1`：45 个文件、346 个用例通过（14.8 s；直接 `npm run test:web` 在本机会 OOM）。
- `npm run test:e2e`：15 个用例通过（9.2 s），其中「forks a child conversation and returns its summary to the parent」906 ms、「previews the running opening message with its image in the fork dialog」552 ms、「discards a child conversation while its summary draft is generating」857 ms。
- 定向 `node --test dist/test/conversation-fork*.test.js`：32 个用例通过（`conversation-fork` 15、`conversation-fork-summary` 11、`conversation-fork-http` 6）。

新增测试：

- `test/conversation-fork.test.ts`（15 个）：v9 → v10 升级、v10 DDL 失败回滚到 v9、新库与迁移库结构一致、分段继承、附件越界、压缩继承、锚点可选范围、序号结算、待定回传按关系顺序结算并在恢复后保留、`finishFork` 原子性与非法转换、410 跳转、归档与删除、开放子节点唯一索引、纯图开场标题、回传锚点只以卡片出现一次且不进继承前缀。
- `test/conversation-fork-http.test.ts`（6 个）：分叉与第二个子节点被拒、草稿与冲突映射、草稿 413、无 provider 的 409、`finishFork` 的根会话与文本及大小错误（含已结束子会话分叉、归档、删除返回 410 且不落库）、归档后 410 指向归档路由。
- `test/conversation-fork-summary.test.ts`（11 个）：完整输入、超限取近期完整轮次、最新一组超限、工具组与图片计数、空输入、固定 system prompt 且无工具、`partial` 透传、超限在调用 provider 前失败、工具请求与空结果及超限视为失败、超时中断、调用方中断。
- `web/src/components/ArchivedConversationDetail.test.tsx`（2 个）：归档详情穿插已排定与待定回传、只读且没有输入框与分叉入口。
- `web/src/components/DeleteConversationDialog.test.ts`（新增 1 个）：列出根会话的删除范围。
- `web/src/conversation-tree.test.ts`（10 个）：前 7 个为路径、锚点辅助函数；新增 3 个覆盖 `buildThreadItems`：轮内按各次尝试的 `firstSeq` 穿插回传、无重试位置时保持轮次顺序、待定回传排在最后。
- `test/lark-message-router.test.ts`（新增 1 个）：绑定码有效期内目标子会话已结束时还码、不写绑定并回复「原会话已结束」。
- `test/lark-binding-http.test.ts`（新增 1 个）：已结束子会话的 `GET` 与 `DELETE /lark-binding` 返回 410 `CONVERSATION_CLOSED`，绑定行不被改写。
- `web/src/conversation-state.test.ts`（新增 1 个）：`hydrateConversation` 按 `attempt` 升序收集非 null 的 `firstSeq` 写入 `runFirstSeqs`。
- `web/src/hooks/useConversationFork.test.ts`（4 个）：运行中按开场消息打开确认框、已完成轮次优先用历史锚点原文、既非锚点也非开场的 `seq` 不打开、生成中锁回传但允许丢弃。
- `web/src/components/ForkDialog.test.tsx`（3 个）：历史锚点标为分叉点、运行中开场标为「本轮开场消息」并展示图片、失败后就地提示并保持打开。
- `web/src/components/FinishForkDialog.test.tsx`（4 个）：生成中允许丢弃并锁定回传与编辑、提交中锁定全部动作、子会话运行中禁止结束、空摘要禁用回传。
- `web/src/hooks/useConversationRun.test.ts`（新增 1 个，共 15 个）：首次受理触发一次 `onRunAccepted`，随后 `run.started` 不重复触发。
- `web/src/App.fork-preview.test.tsx`（1 个）：空闲详情发送后不刷新，收到 `X-Run-Id` 才拉取详情，顶部「分叉」随即启用并预览本轮开场消息与附件缩略图。
- `e2e/conversation.spec.ts`：父轮 → 分叉 → 继承区与分叉点 → 子轮 → 生成草稿覆盖预填 → 回传 → 父侧回传卡片与 `returns[].seq` → 旧地址 410 跳转；运行中纯图开场 → 顶部分叉弹窗显示「本轮开场消息」占位与缩略图 → 取消后本轮继续收尾；生成摘要期间「回传并结束」锁定、「丢弃子会话」提交成功 → 父侧无回传卡片 → 旧地址 410 `state: "discarded"`。

待宿主验证：

- 25 个跳过用例全部报 `Seatbelt sandbox unavailable in this host environment`，本机无法初始化 macOS Seatbelt。
- Electron 桌面宿主内的同一流程未在本机复验；Web 端已用 e2e 走通。

## 遗留

- 首版同一父会话只允许一个开放子节点，兄弟并行未实现。后续支持时需要同时调整局部唯一索引、路径选择、树展示与回传排序。
- 已结束子会话保留基础行与关系，只随根永久删除一起清理，不提供单独清理入口；其详情不可读取，只能通过 410 跳转。
- 回传文本上限与上下文压缩摘要共用 64 KiB 常量，更长的结论需要用户自行压缩。
- 草稿聚焦本层结论。覆盖本层的累计摘要可能混有祖先背景，用户在回传前核对成果归属。分叉后父侧产生的摘要不进入子会话。
- 归档门闩是进程内状态，多进程部署或桌面端同时运行两个后端时不能互斥。
- 回传按 `seq` 在父会话内定位：同一会话重试产生的多个 `attempt` 共用 `firstSeq`，服务端没有按尝试分别排定回传位置。当前 HTTP 入口不接受 `attempt`，重试只发生在测试与 CLI。界面已按 `firstSeq` 把回传穿插到轮内各次尝试之间，但没有新增转录的重试（`firstSeq` 为 null）不产生位置。
- 锚点取已完成 Run 的末条消息。`step_limit` 收尾会先写入 assistant 消息再结束 Run（`DEFAULT_MAX_STEPS = 512`），锚点落在工具结果上的情形没有构造出真实链路，列为验证缺口。

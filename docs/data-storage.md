# 数据结构与迁移

记录 `src/infrastructure/sqlite/schema.ts` 无法直接表达的结论：版本如何演进、每个版本改了什么、降级与升级的边界。`schema.ts` 保留当前完整建表结构；本文记录存量库如何从旧版本升级到该结构，具体 DDL 仍以代码为准。

## 版本机制

结构版本记录在 SQLite 的 `PRAGMA user_version`，代码侧的 `LATEST_SCHEMA_VERSION`（`src/infrastructure/sqlite/migrations.ts`）是唯一事实来源。

- 启动时在写事务中读取 `PRAGMA user_version` 并判断数据库是否为空。空库直接使用 `schema.ts` 的当前完整 DDL 建表，并将版本号写到当前版本；已有库按版本逐步执行 `migrations.ts` 中的升级步骤。新建库和升级后的存量库必须得到相同的当前结构。
- 已有库的待执行迁移、必要的数据转换和版本号更新在同一个事务中；迁移后执行 `CREATE TABLE IF NOT EXISTS` 补建缺少的表，沿用此前的初始化行为。失败时整个初始化事务回滚，服务不会开始监听请求；成功后才继续恢复运行状态并启动 HTTP 服务。
- `user_version = 0` 只表示未记录迁移版本，不能单独证明数据库为空。非空数据库必须包含 `conversations` 表，否则启动失败；迁移过程中结构不符合所需条件时同样失败。这不是对已有表结构的完整校验。
- 当前版本代码遇到高于 `LATEST_SCHEMA_VERSION` 的数据库时抛出 `SchemaVersionError`，拒绝降级运行。引入版本检查之前的旧程序不会读取该版本号，因此不能依赖旧程序主动拒绝打开新库。
- 迁移只前向进行，不写降级路径；升级前的备份由使用者自行负责，代码不做自动备份。

## 版本 1：会话标题

会话需要一个独立于工作区路径的名称。此前侧栏标题由 `basename(workspace_root)` 现算，同一目录下的多个会话无法区分。

`conversations` 从 7 个物理列变为 8 个：

| 列 | 变更 | 类型与约束 |
| --- | --- | --- |
| `id` | 不变 | `TEXT PRIMARY KEY` |
| `revision` | 不变 | `INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)` |
| `workspace_root` | 不变 | `TEXT NOT NULL` |
| `execution_mode` | 不变 | `TEXT NOT NULL CHECK (execution_mode IN ('workspace_sandbox', 'full_access'))` |
| `active_run_id` | 不变 | `TEXT NULL REFERENCES runs(id) ON DELETE SET NULL` |
| `created_at` | 不变 | `TEXT NOT NULL` |
| `updated_at` | 不变 | `TEXT NOT NULL` |
| `title` | **新增** | `TEXT NULL CHECK (title IS NULL OR length(title) BETWEEN 1 AND 120)` |

- 主键、外键、其他 CHECK/UNIQUE 约束和 `conversations_updated_at_id_idx` 索引均不变。
- `title` 保存普通文本，不是 JSON，数据库按 CHECK 约束校验长度。
- `NULL` 表示未命名，界面回退显示 `basename(workspace_root)`。空串因 CHECK 约束无法落库，规范化在 `ConversationService` 完成。
- `schema.ts` 的当前建表 DDL 直接包含 `title`。从 version 0 升级时，迁移用 `ALTER TABLE conversations ADD COLUMN title`，已有行取 `NULL`；会话、轮次、Run、转录等其它表的行数不变。新库不再重复执行该 `ADD COLUMN`。
- 改名只写 `title`，不改 `updated_at` 与 `revision`：列表按 `updated_at DESC, id DESC` 排序，改名不能让会话跳到顶部；`revision` 只随 Run 状态变化。

## 版本 3：项目归属查询索引

为 `conversations(project_key, updated_at DESC, id DESC)` 新增索引，加速按项目查找最近的会话归属。迁移只创建索引，不修改会话数据或表字段。

## 版本 10：会话分叉关系

会话树需要记录「哪个会话从哪个会话的哪个位置分叉」以及子会话回传给父会话的摘要。版本 10 新增 `conversation_forks`，`LATEST_SCHEMA_VERSION` 从 9 改为 10。表从 13 张变为 14 张，`conversations`、`turns`、`runs`、`transcript_messages`、`conversation_context_compactions`、`turn_attachments`、`sub_agent_runs`、`sub_agent_transcript_messages`、`run_model_calls`、`worktree_operations`、`lark_chat_bindings`、`lark_inbound_messages`、`persistent_services` 的列、约束与索引均不变。

`conversation_forks` 共 7 个物理列，全部为新增：

| 列 | 类型与约束 | 含义 |
| --- | --- | --- |
| `id` | `INTEGER PRIMARY KEY` | 行号，固定创建顺序；待定回传按它升序结算 |
| `child_id` | `TEXT NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE` | 子会话 ID；每个会话最多一行关系 |
| `parent_id` | `TEXT NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT` | 直接父会话 ID；父会话删除前必须先删除后代 |
| `fork_seq` | `INTEGER NOT NULL CHECK (fork_seq >= 0)` | 父会话可见历史中包含在快照内的最后一个序号 |
| `state` | `TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'returned', 'discarded'))` | 开放、已回传、已丢弃 |
| `return_summary` | `TEXT NULL` | 用户确认的回传文本；`returned` 时必填 |
| `return_seq` | `INTEGER NULL CHECK (return_seq IS NULL OR return_seq >= 0)` | 回传在父会话中的序号；`returned` 且为空表示等待父轮收尾 |

- 表级约束：`CHECK (child_id <> parent_id)` 禁止自指；`CHECK ((state = 'returned' AND return_summary IS NOT NULL AND length(trim(return_summary)) > 0) OR (state IN ('open', 'discarded') AND return_summary IS NULL AND return_seq IS NULL))` 保证回传有文本、开放与丢弃不带回传值。
- 索引：`conversation_forks_open_idx` 是 `ON conversation_forks(parent_id) WHERE state = 'open'` 的局部唯一索引，限制同一父会话只有一个开放子节点；`conversation_forks_return_idx` 是 `ON conversation_forks(parent_id, return_seq) WHERE return_seq IS NOT NULL` 的局部唯一索引，保证同一父会话的回传序号不重复；`conversation_forks_parent_idx` 是普通索引 `ON conversation_forks(parent_id, id)`，用于按父节点按创建顺序读取后代。
- 文本类型：`return_summary` 保存用户确认的普通文本，数据库不校验 JSON，只按 CHECK 约束校验非空白。序号分为两种用途：`fork_seq` 记录父会话可见历史中已有的消息序号，作为子会话可见段的下界；`return_seq` 与父会话自己的 `transcript_messages.seq` 同处一个序号空间，由写事务内的 `nextConversationSeq` 统一分配，数据库不校验两者的互斥。
- 版本 10 的新库直接创建该表与 3 个索引，并写入 `user_version = 10`。
- 9 → 10：迁移只执行上述 `CREATE TABLE IF NOT EXISTS` 与 `CREATE ... INDEX IF NOT EXISTS`，不读写既有行。存量会话没有对应的子行，因此全部是根会话，历史消息、附件和压缩记录原样保留。
- 旧代码遇到 v10 库：`LATEST_SCHEMA_VERSION = 9` 的版本在 `initializeSqliteSchema` 读取 `PRAGMA user_version` 后抛 `SchemaVersionError` 拒绝启动。降级路径不存在，升级前的备份由使用者自行负责。

## 版本 11　多工具批次的暂存结果

例如模型依次请求读取 A、B、C，B 先完成，服务就先为 B 写入一行，`position = 1`。随后 A 完成，服务为 A 写入另一行，`position = 0`。若此时进程退出，重启时按 A、B 的顺序合并成一对 assistant 和 tool 消息。完整批次或恢复结果写入 `transcript_messages` 与清除本批暂存行在同一事务中完成。

版本 11 新增 `pending_tool_results`，从 0 列变为 4 个物理列。其余表的列、约束和索引保持不变。

| 新增列 | 类型 | 含义 |
| --- | --- | --- |
| `run_id` | TEXT | 主 Run ID，同一 Run 同时只执行一个工具批次 |
| `position` | INTEGER | 调用在模型返回数组中的下标，从 0 开始 |
| `call_json` | TEXT | 单个工具调用的 JSON 文本，包含调用 ID、工具名和参数 |
| `result_json` | TEXT | 对应结果的 JSON 文本，包含调用 ID 和执行结果 |

四列均为 `NOT NULL`。联合主键为 `(run_id, position)`，使用 SQLite 自动创建的唯一索引，无额外索引或 UNIQUE 约束。外键 `run_id` 引用 `runs.id`，删除 Run 时级联删除。CHECK 要求下标非负，两个 JSON 文本均为合法对象。

```sql
CREATE TABLE IF NOT EXISTS pending_tool_results (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  call_json TEXT NOT NULL CHECK (json_valid(call_json) AND json_type(call_json) = 'object'),
  result_json TEXT NOT NULL CHECK (json_valid(result_json) AND json_type(result_json) = 'object'),
  PRIMARY KEY (run_id, position)
) STRICT;
```

存量库从版本 10 升级时在迁移事务内执行以上 DDL，将 `user_version` 更新为 11。新表初始为空，原有会话、工具结果和摘要保留原值。版本 10 的代码打开版本 11 的数据库时会抛出 `SchemaVersionError`，拒绝启动。

## 验证

`test/sqlite-migrations.test.ts` 覆盖：空库按当前 `schema.ts` 建表、完整旧版库升级后行数与列名及约束一致、二次初始化幂等、`title` 的 CHECK 边界、迁移失败回滚、未知非空结构拒绝启动，以及库版本高于 `LATEST_SCHEMA_VERSION` 时拒绝降级。

`test/conversation-fork.test.ts` 覆盖版本 10：带转录、图片与压缩记录的 v9 库升级后 `conversation_forks` 为 7 列且 3 个索引齐全，转录、图片字节与压缩摘要保持不变，升级后可直接创建子会话；v10 DDL 失败时版本仍为 9、没有 `conversation_forks`，既有会话行不受影响；新库与迁移库的 `conversation_forks` 表定义和 3 个索引定义完全一致。

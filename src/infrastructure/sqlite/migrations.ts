import type { DatabaseSync } from "node:sqlite";

import { immediateTransaction } from "./transaction.js";

/**
 * 数据库结构版本，保存在 SQLite 的 `user_version` 里。
 *
 * 存量库从当前版本逐级升级到 `LATEST_SCHEMA_VERSION`。结构变更与版本号
 * 在同一事务中提交。
 */
export const LATEST_SCHEMA_VERSION = 11;

export class SchemaVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaVersionError";
  }
}

interface Migration {
  readonly version: number;
  readonly apply: (database: DatabaseSync) => void;
}

/** 0 → 1：`conversations` 增加可空的 `title` 列，存量会话保持 NULL（显示工作区名）。 */
const addConversationTitle: Migration = {
  version: 1,
  apply(database) {
    database.exec(`
      ALTER TABLE conversations
        ADD COLUMN title TEXT NULL
          CHECK (title IS NULL OR length(title) BETWEEN 1 AND 120);
    `);
  },
};

/**
 * 1 → 2：`conversations` 增加项目归属列，并新增 worktree 创建操作日志表。
 *
 * 存量会话的三个新列保持 NULL（项目归属在读取时异步识别，目录类型按实时
 * Git 状态推断）；`worktree_operations` 是新增表，没有存量行。迁移不访问文件
 * 系统，也不执行 Git。
 */
const addProjectMembership: Migration = {
  version: 2,
  apply(database) {
    database.exec(`
      ALTER TABLE conversations ADD COLUMN project_key TEXT NULL;
      ALTER TABLE conversations ADD COLUMN project_root TEXT NULL;
      ALTER TABLE conversations ADD COLUMN workspace_kind TEXT NULL
        CHECK (
          workspace_kind IN ('main', 'worktree', 'subdirectory', 'directory')
        );

      CREATE TABLE worktree_operations (
        id TEXT PRIMARY KEY,
        project_key TEXT NOT NULL,
        project_root TEXT NOT NULL,
        target_path TEXT NOT NULL UNIQUE,
        branch TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        execution_mode TEXT NOT NULL
          CHECK (execution_mode IN ('workspace_sandbox', 'full_access')),
        status TEXT NOT NULL
          CHECK (
            status IN ('prepared', 'started', 'completed', 'needs_inspection')
          ),
        conversation_id TEXT NULL
          REFERENCES conversations(id) ON DELETE SET NULL
      ) STRICT;
    `);
  },
};

const MIGRATIONS: readonly Migration[] = [
  addConversationTitle,
  addProjectMembership,
  {
    version: 3,
    apply(database) {
      database.exec(`CREATE INDEX conversations_project_key_updated_at_id_idx
        ON conversations(project_key, updated_at DESC, id DESC);`);
    },
  },
  /**
   * 3 → 4：`worktree_operations` 增加可空的 `base_remote` 列，记录远端起点的
   * 远端名。存量行的起点都是本地分支，保持 NULL。列可空且无 CHECK、UNIQUE 或
   * 索引；远端起点的 `base_branch` 存 `<remote>/<branch>`。
   */
  {
    version: 4,
    apply(database) {
      // 列位置与 `initializeSqliteSchema` 的新建表一致：SQLite 不能插入列，
      // 只能重建表。操作日志只有本机创建记录，重建时按 id 原样拷贝；表结构
      // 不变，因此外键、UNIQUE 与 CHECK 一并按新定义重建。
      database.exec(`
        ALTER TABLE worktree_operations RENAME TO worktree_operations_v3;

        CREATE TABLE worktree_operations (
          id TEXT PRIMARY KEY,
          project_key TEXT NOT NULL,
          project_root TEXT NOT NULL,
          target_path TEXT NOT NULL UNIQUE,
          branch TEXT NOT NULL,
          base_branch TEXT NOT NULL,
          base_remote TEXT NULL,
          base_commit TEXT NOT NULL,
          execution_mode TEXT NOT NULL
            CHECK (execution_mode IN ('workspace_sandbox', 'full_access')),
          status TEXT NOT NULL
            CHECK (
              status IN ('prepared', 'started', 'completed', 'needs_inspection')
            ),
          conversation_id TEXT NULL
            REFERENCES conversations(id) ON DELETE SET NULL
        ) STRICT;

        INSERT INTO worktree_operations (
          id, project_key, project_root, target_path, branch,
          base_branch, base_remote, base_commit, execution_mode, status,
          conversation_id
        )
        SELECT
          id, project_key, project_root, target_path, branch,
          base_branch, NULL, base_commit, execution_mode, status,
          conversation_id
        FROM worktree_operations_v3;

        DROP TABLE worktree_operations_v3;
      `);
    },
  },
  /**
   * 4 → 5：`conversations` 增加 `archived` 列，标记会话是否已归档。存量行用
   * 默认值 0（未归档）。归档只改变会话的可见性与可写性，不删除任何数据；
   * 该列无需索引（首版归档会话数量少，查询通常还带 project_key）。
   */
  {
    version: 5,
    apply(database) {
      database.exec(`
        ALTER TABLE conversations
          ADD COLUMN archived INTEGER NOT NULL DEFAULT 0
            CHECK (archived IN (0, 1));
      `);
    },
  },
  /**
   * 5 → 6：新增飞书单聊绑定关系表与入站消息去重表。两张都是新增表，没有存量
   * 行；`conversations` 及其余所有表不做任何改动。
   *
   * 兼容历史重写前的开发库：飞书功能曾在未合入的分支上占用过版本号 5，这类库
   * 的 user_version=5、已含两张 lark 表但缺少 `archived` 列。此迁移先补列，再用
   * IF NOT EXISTS 建表（对已存在的 lark 表成为空操作），使两类库都收敛到同一
   * 结构。新库由 initializeSqliteSchema 直接建成 v6，不经过升级路径。
   */
  {
    version: 6,
    apply(database) {
      const columns = database
        .prepare("SELECT name FROM pragma_table_info('conversations')")
        .all() as unknown as ReadonlyArray<{ name: string }>;
      if (!columns.some((column) => column.name === "archived")) {
        database.exec(`
          ALTER TABLE conversations
            ADD COLUMN archived INTEGER NOT NULL DEFAULT 0
              CHECK (archived IN (0, 1));
        `);
      }

      // 建库脚本在 initializeSqliteSchema 中已用 IF NOT EXISTS 建过这两张表（新库
      // 直接是 v6），升级路径上也用 IF NOT EXISTS 保持幂等、避免与建库脚本冲突。
      database.exec(`
        CREATE TABLE IF NOT EXISTS lark_chat_bindings (
          chat_id TEXT NOT NULL PRIMARY KEY,
          open_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL UNIQUE
            REFERENCES conversations(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS lark_inbound_messages (
          message_id TEXT NOT NULL PRIMARY KEY,
          chat_id TEXT NOT NULL,
          received_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  /**
   * 6 → 7：新增持久进程（service）表。`persistent_services` 是全新表，没有存量
   * 行；其余 11 张表的结构均不变。存量库只做纯新增 DDL，不回填、不转换数据。
   *
   * 建库脚本在 initializeSqliteSchema 中已用 IF NOT EXISTS 建过这张表（新库直接
   * 是 v7），升级路径上也用 IF NOT EXISTS 保持幂等、避免与建库脚本冲突。
   */
  {
    version: 7,
    apply(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS persistent_services (
          id TEXT PRIMARY KEY,
          workspace_root TEXT NOT NULL,
          name TEXT NULL
            CHECK (name IS NULL OR length(trim(name)) BETWEEN 1 AND 64),
          command TEXT NOT NULL
            CHECK (length(trim(command)) > 0 AND length(command) <= 4096),
          cwd TEXT NOT NULL CHECK (length(cwd) BETWEEN 1 AND 4096),
          execution_mode TEXT NOT NULL
            CHECK (execution_mode IN ('workspace_sandbox', 'full_access')),
          status TEXT NOT NULL
            CHECK (status IN (
              'starting', 'running', 'stopping',
              'exited', 'stopped', 'failed', 'interrupted'
            )),
          pid INTEGER NULL CHECK (pid IS NULL OR pid > 0),
          artifacts_dir TEXT NOT NULL,
          exit_code INTEGER NULL
            CHECK (exit_code IS NULL OR (exit_code >= 0 AND exit_code <= 255)),
          exit_signal TEXT NULL
            CHECK (exit_signal IS NULL OR length(exit_signal) BETWEEN 1 AND 32),
          final_log_tail TEXT NULL
            CHECK (final_log_tail IS NULL OR length(final_log_tail) <= 4096),
          log_truncated INTEGER NOT NULL DEFAULT 0 CHECK (log_truncated IN (0, 1)),
          created_by_conversation_id TEXT NULL
            REFERENCES conversations(id) ON DELETE SET NULL,
          created_by_tool_call_id TEXT NULL
            CHECK (
              created_by_tool_call_id IS NULL
              OR length(created_by_tool_call_id) <= 128
            ),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          ended_at TEXT NULL,
          CHECK ((status IN ('starting', 'running', 'stopping')) = (pid IS NOT NULL)),
          CHECK (
            (status IN ('starting', 'running', 'stopping')) = (ended_at IS NULL)
          ),
          CHECK (
            (status IN ('exited', 'stopped'))
            = (exit_code IS NOT NULL OR exit_signal IS NOT NULL)
          )
        ) STRICT;

        CREATE INDEX IF NOT EXISTS persistent_services_workspace_status_idx
          ON persistent_services(workspace_root, status, created_at DESC);
      `);
    },
  },
  /**
   * 7 → 8：新增 `turn_attachments` 表，保存用户消息的图片附件原始字节与展示
   * 元数据。该表是新增表，没有存量行；已有轮次的用户消息与转录原样读取。
   * 附件通过 `turn_id → turns.id` 随轮次级联删除，最终随会话删除一起清理。
   *
   * 建库脚本在 initializeSqliteSchema 中已用 IF NOT EXISTS 建过这张表（新库直接
   * 是 v8），升级路径上也用 IF NOT EXISTS 保持幂等、避免与建库脚本冲突。
   */
  {
    version: 8,
    apply(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS turn_attachments (
          id TEXT NOT NULL PRIMARY KEY,
          turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
          position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 3),
          filename TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
          media_type TEXT NOT NULL CHECK (media_type IN ('image/jpeg', 'image/png')),
          width INTEGER NOT NULL CHECK (width BETWEEN 1 AND 8192),
          height INTEGER NOT NULL CHECK (height BETWEEN 1 AND 8192),
          data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 5242880),
          CHECK (width * height <= 16777216),
          UNIQUE (turn_id, position)
        ) STRICT;
      `);
    },
  },
  /** 8 → 9：为首次发送保存可空幂等键，存量轮次保持 NULL。 */
  {
    version: 9,
    apply(database) {
      database.exec(`
        ALTER TABLE turns ADD COLUMN idempotency_key TEXT NULL
          CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 128);
        CREATE UNIQUE INDEX turns_idempotency_key_idx
          ON turns(conversation_id, idempotency_key)
          WHERE idempotency_key IS NOT NULL;
      `);
    },
  },
  /**
   * 9 → 10：新增 `conversation_forks` 表，保存父子会话关系与回传结果。这是新增
   * 表，没有存量行；存量会话自然都是根会话，原始消息、图片和压缩记录原样保留。
   *
   * 建库脚本在 initializeSqliteSchema 中已用 IF NOT EXISTS 建过这张表和三个索引
   * （新库直接是 v10），升级路径上也用 IF NOT EXISTS 保持幂等、避免与建库脚本
   * 冲突。
   */
  {
    version: 10,
    apply(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS conversation_forks (
          id INTEGER PRIMARY KEY,
          child_id TEXT NOT NULL UNIQUE
            REFERENCES conversations(id) ON DELETE CASCADE,
          parent_id TEXT NOT NULL
            REFERENCES conversations(id) ON DELETE RESTRICT,
          fork_seq INTEGER NOT NULL CHECK (fork_seq >= 0),
          state TEXT NOT NULL DEFAULT 'open'
            CHECK (state IN ('open', 'returned', 'discarded')),
          return_summary TEXT,
          return_seq INTEGER CHECK (return_seq IS NULL OR return_seq >= 0),
          CHECK (child_id <> parent_id),
          CHECK (
            (state = 'returned' AND return_summary IS NOT NULL
              AND length(trim(return_summary)) > 0)
            OR (state IN ('open', 'discarded') AND return_summary IS NULL
              AND return_seq IS NULL)
          )
        ) STRICT;

        CREATE UNIQUE INDEX IF NOT EXISTS conversation_forks_open_idx
          ON conversation_forks(parent_id) WHERE state = 'open';
        CREATE UNIQUE INDEX IF NOT EXISTS conversation_forks_return_idx
          ON conversation_forks(parent_id, return_seq)
          WHERE return_seq IS NOT NULL;
        CREATE INDEX IF NOT EXISTS conversation_forks_parent_idx
          ON conversation_forks(parent_id, id);
      `);
    },
  },
  /** 10 → 11：多工具批次进行中按调用暂存结果，存量转录保持原样。 */
  {
    version: 11,
    apply(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS pending_tool_results (
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          position INTEGER NOT NULL CHECK (position >= 0),
          call_json TEXT NOT NULL CHECK (json_valid(call_json) AND json_type(call_json) = 'object'),
          result_json TEXT NOT NULL CHECK (json_valid(result_json) AND json_type(result_json) = 'object'),
          PRIMARY KEY (run_id, position)
        ) STRICT;
      `);
    },
  },
];

export function readSchemaVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA user_version").get();
  const value = row?.user_version;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new SchemaVersionError("Could not read the database schema version.");
  }
  return value;
}

export function writeSchemaVersion(database: DatabaseSync, version: number): void {
  // PRAGMA 不接受参数绑定，版本号来自代码常量，只能内联。
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new SchemaVersionError(`Invalid schema version: ${version}.`);
  }
  database.exec(`PRAGMA user_version = ${version}`);
}

/**
 * 把库升级到最新结构。返回升级前的版本，供调用方记录日志；结构已是最新时
 * 返回该版本本身。
 *
 * 版本高于本代码支持的 `LATEST_SCHEMA_VERSION` 时抛出 `SchemaVersionError`。
 */
export function migrateSqliteSchema(database: DatabaseSync): number {
  if (!database.isTransaction) {
    return immediateTransaction(database, () => migrateSqliteSchema(database));
  }
  const current = readSchemaVersion(database);
  if (current > LATEST_SCHEMA_VERSION) {
    throw new SchemaVersionError(
      `Database schema version ${current} is newer than supported version ` +
        `${LATEST_SCHEMA_VERSION}. Update the application.`,
    );
  }
  const pending = MIGRATIONS.filter((migration) => migration.version > current);
  for (const migration of pending) {
    migration.apply(database);
    writeSchemaVersion(database, migration.version);
  }
  return current;
}

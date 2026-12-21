import type { DatabaseSync } from "node:sqlite";

import {
  LATEST_SCHEMA_VERSION,
  migrateSqliteSchema,
  readSchemaVersion,
  SchemaVersionError,
  writeSchemaVersion,
} from "./migrations.js";
import { immediateTransaction } from "./transaction.js";

/**
 * 新库按最新结构建表；已有库按版本执行迁移。
 */
export function initializeSqliteSchema(database: DatabaseSync): void {
  immediateTransaction(database, () => {
    const version = readSchemaVersion(database);
    if (version > LATEST_SCHEMA_VERSION) {
      throw new SchemaVersionError(
        `Database schema version ${version} is newer than supported version ` +
          `${LATEST_SCHEMA_VERSION}. Update the application.`,
      );
    }
    const objects = database.prepare(
      "SELECT name, type FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
    ).all();
    if (objects.length > 0) {
      if (!objects.some((object) =>
        object.type === "table" && object.name === "conversations"
      )) {
        throw new SchemaVersionError("Unrecognized database schema.");
      }
      // 已有库是否需要迁移由数据库版本决定；版本已是最新时不执行迁移。
      migrateSqliteSchema(database);
    } else if (version !== 0) {
      throw new SchemaVersionError("Database schema is missing its tables.");
    }
    database.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        workspace_root TEXT NOT NULL,
        execution_mode TEXT NOT NULL
          CHECK (execution_mode IN ('workspace_sandbox', 'full_access')),
        active_run_id TEXT NULL
          REFERENCES runs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        title TEXT NULL
          CHECK (title IS NULL OR length(title) BETWEEN 1 AND 120),
        project_key TEXT NULL,
        project_root TEXT NULL,
        workspace_kind TEXT NULL
          CHECK (
            workspace_kind IN ('main', 'worktree', 'subdirectory', 'directory')
          ),
        archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
        ) STRICT;

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL
          REFERENCES conversations(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        user_message TEXT NOT NULL,
        opening_seq INTEGER NOT NULL CHECK (opening_seq >= 0),
        status TEXT NOT NULL
          CHECK (
            status IN ('running', 'completed', 'failed', 'cancelled')
          ),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        idempotency_key TEXT NULL
          CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 128),
        UNIQUE (conversation_id, position),
        UNIQUE (conversation_id, opening_seq)
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS turns_idempotency_key_idx
        ON turns(conversation_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL
          REFERENCES turns(id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL CHECK (attempt >= 1),
        status TEXT NOT NULL
          CHECK (
            status IN ('running', 'completed', 'failed', 'cancelled')
          ),
        final_answer TEXT NULL,
        message_count INTEGER NULL
          CHECK (message_count IS NULL OR message_count >= 0),
        transcript_bytes INTEGER NULL
          CHECK (transcript_bytes IS NULL OR transcript_bytes >= 0),
        error_code TEXT NULL,
        error_message TEXT NULL,
        internal_error TEXT NULL,
        system_prompt TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (turn_id, attempt),
        CHECK (
          (status = 'completed' AND final_answer IS NOT NULL)
          OR (status <> 'completed' AND final_answer IS NULL)
        ),
        CHECK ((status = 'running') = (message_count IS NULL)),
        CHECK ((message_count IS NULL) = (transcript_bytes IS NULL))
      ) STRICT;

      CREATE TABLE IF NOT EXISTS transcript_messages (
        conversation_id TEXT NOT NULL
          REFERENCES conversations(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL CHECK (seq >= 0),
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        role TEXT NOT NULL
          CHECK (role IN ('user', 'assistant', 'tool')),
        message_json TEXT NOT NULL
          CHECK (json_valid(message_json))
          CHECK (json_type(message_json) IS 'object')
          CHECK (json_type(message_json, '$.role') IS 'text')
          CHECK (json_extract(message_json, '$.role') = role),
        PRIMARY KEY (conversation_id, seq)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS pending_tool_results (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        call_json TEXT NOT NULL CHECK (json_valid(call_json) AND json_type(call_json) = 'object'),
        result_json TEXT NOT NULL CHECK (json_valid(result_json) AND json_type(result_json) = 'object'),
        PRIMARY KEY (run_id, position)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS conversation_context_compactions (
        conversation_id TEXT NOT NULL
          REFERENCES conversations(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        covered_through_seq INTEGER NOT NULL CHECK (covered_through_seq >= 0),
        summary_text TEXT NOT NULL CHECK (length(trim(summary_text)) > 0),
        created_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, position),
        UNIQUE (conversation_id, covered_through_seq)
      ) STRICT;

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

      CREATE TABLE IF NOT EXISTS sub_agent_runs (
        id TEXT PRIMARY KEY,
        parent_run_id TEXT NOT NULL
          REFERENCES runs(id) ON DELETE CASCADE,
        tool_call_id TEXT NOT NULL,
        description TEXT NOT NULL CHECK (length(trim(description)) > 0),
        status TEXT NOT NULL
          CHECK (status IN ('completed', 'failed', 'cancelled')),
        stop_reason TEXT NULL
          CHECK (stop_reason IN ('final', 'step_limit')),
        final_answer TEXT NULL,
        error_code TEXT NULL,
        error_message TEXT NULL,
        internal_error TEXT NULL,
        system_prompt TEXT NOT NULL,
        message_count INTEGER NOT NULL CHECK (message_count >= 0),
        transcript_bytes INTEGER NOT NULL CHECK (transcript_bytes >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (parent_run_id, tool_call_id),
        CHECK ((status = 'completed') = (stop_reason IS NOT NULL)),
        CHECK (
          (status = 'completed' AND final_answer IS NOT NULL)
          OR (status <> 'completed' AND final_answer IS NULL)
        )
      ) STRICT;

      CREATE TABLE IF NOT EXISTS sub_agent_transcript_messages (
        sub_agent_run_id TEXT NOT NULL
          REFERENCES sub_agent_runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL CHECK (seq >= 0),
        role TEXT NOT NULL
          CHECK (role IN ('user', 'assistant', 'tool')),
        message_json TEXT NOT NULL
          CHECK (json_valid(message_json))
          CHECK (json_type(message_json) IS 'object')
          CHECK (json_type(message_json, '$.role') IS 'text')
          CHECK (json_extract(message_json, '$.role') = role),
        PRIMARY KEY (sub_agent_run_id, seq)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS run_model_calls (
        run_id TEXT NOT NULL
          REFERENCES runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL CHECK (seq >= 0),
        kind TEXT NOT NULL
          CHECK (
            kind IN ('step', 'context_compaction', 'history_summary', 'sub_agent')
          ),
        step INTEGER NULL CHECK (step IS NULL OR step >= 1),
        sub_agent_run_id TEXT NULL
          REFERENCES sub_agent_runs(id) ON DELETE CASCADE,
        model TEXT NOT NULL CHECK (length(trim(model)) > 0),
        input_tokens INTEGER NULL,
        cached_input_tokens INTEGER NULL,
        output_tokens INTEGER NULL,
        reasoning_tokens INTEGER NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, seq),
        CHECK ((kind = 'step') = (step IS NOT NULL)),
        CHECK ((kind = 'sub_agent') = (sub_agent_run_id IS NOT NULL)),
        CHECK (
          (input_tokens IS NULL AND cached_input_tokens IS NULL
            AND output_tokens IS NULL AND reasoning_tokens IS NULL)
          OR
          (input_tokens IS NOT NULL AND cached_input_tokens IS NOT NULL
            AND output_tokens IS NOT NULL AND reasoning_tokens IS NOT NULL)
        ),
        CHECK (input_tokens IS NULL OR input_tokens >= 0),
        CHECK (output_tokens IS NULL OR output_tokens >= 0),
        CHECK (
          cached_input_tokens IS NULL
          OR (cached_input_tokens >= 0 AND cached_input_tokens <= input_tokens)
        ),
        CHECK (
          reasoning_tokens IS NULL
          OR (reasoning_tokens >= 0 AND reasoning_tokens <= output_tokens)
        )
      ) STRICT;

      CREATE INDEX IF NOT EXISTS conversations_updated_at_id_idx
        ON conversations(updated_at DESC, id DESC);

      CREATE INDEX IF NOT EXISTS conversations_project_key_updated_at_id_idx
        ON conversations(project_key, updated_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS worktree_operations (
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
    if (objects.length === 0) {
      writeSchemaVersion(database, LATEST_SCHEMA_VERSION);
    }
  });
}

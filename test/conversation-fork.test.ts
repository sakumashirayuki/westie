import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import type { ValidatedAttachment } from "../src/attachments.js";
import type { TranscriptMessage } from "../src/transcript.js";
import { ConversationService } from "../src/application/conversation-service.js";
import type { RunContextCompaction } from "../src/application/conversation-store.js";
import {
  ConversationArchivedError,
  ConversationBusyError,
  ConversationNotFoundError,
} from "../src/domain/conversation.js";
import {
  ConversationClosedError,
  ConversationForkAnchorError,
  ConversationForkDepthError,
  ConversationHasOpenChildError,
  ConversationNotChildError,
  ConversationNotRootError,
  ConversationReturnTextError,
  ConversationReturnTextTooLargeError,
  ConversationRevisionConflictError,
} from "../src/domain/conversation-fork.js";
import {
  LATEST_SCHEMA_VERSION,
  initializeSqliteSchema,
  migrateSqliteSchema,
  openSqliteDatabase,
  readSchemaVersion,
  SQLiteConversationStore,
} from "../src/infrastructure/sqlite/index.js";
import {
  createSQLiteTestStore,
  type SQLiteTestStore,
} from "./support/sqlite-test-store.js";

function createStore(t: TestContext): SQLiteTestStore {
  return createSQLiteTestStore(t);
}

/** 转录里的文本消息；工具批与工具结果没有 `content`。 */
function texts(messages: readonly TranscriptMessage[]): string[] {
  return messages.map((message) =>
    "content" in message ? (message.content ?? "<tool>") : "<tool>"
  );
}

/** 1×1 PNG；附件读取用例只比较原始字节。 */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC",
  "base64",
);

function image(id: string, name = `${id}.png`): ValidatedAttachment {
  return { id, name, mediaType: "image/png", width: 1, height: 1, data: PNG };
}

function compaction(coveredThroughSeq: number, summary: string): RunContextCompaction {
  return {
    position: 0,
    coveredThroughSeq,
    summary,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

/** 跑完一轮：开轮、写入一条最终回答，可选附件与压缩记录。 */
function runTurn(
  store: SQLiteConversationStore,
  conversationId: string,
  input: string,
  runId: string,
  answer: string,
  options: {
    readonly attachments?: readonly ValidatedAttachment[];
    readonly compactions?: readonly RunContextCompaction[];
  } = {},
): void {
  const begun = store.beginRun(conversationId, input, runId, {
    ...(options.attachments === undefined
      ? {}
      : { attachments: options.attachments }),
  });
  store.appendRunMessages(
    conversationId,
    begun.turnId,
    begun.runId,
    [{ role: "assistant", content: answer }],
    {
      status: "completed",
      finalAnswer: answer,
      ...(options.compactions === undefined
        ? {}
        : { contextCompactions: options.compactions }),
    },
  );
}

function objectNames(database: DatabaseSync, type: "table" | "index"): string[] {
  return database
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all(type)
    .map((row) => String(row.name));
}

function schemaSql(database: DatabaseSync, name: string): string | undefined {
  const row = database
    .prepare("SELECT sql FROM sqlite_schema WHERE name = ?")
    .get(name);
  // 建库脚本与迁移脚本的缩进不同，比较结构时按行折叠空白。
  return row === undefined
    ? undefined
    : String(row.sql).split("\n").map((line) => line.trim()).join("\n");
}

function columnNames(database: DatabaseSync, table: string): string[] {
  return database
    .prepare(`SELECT name FROM pragma_table_info('${table}')`)
    .all()
    .map((row) => String(row.name));
}

const FORK_INDEXES = [
  "conversation_forks_open_idx",
  "conversation_forks_parent_idx",
  "conversation_forks_return_idx",
];

test("upgrades a version 9 database to version 10 with the fork table and its indexes", (t) => {
  const database = openSqliteDatabase(":memory:");
  t.after(() => {
    if (database.isOpen) database.close();
  });
  initializeSqliteSchema(database);
  const store = new SQLiteConversationStore(database);
  t.after(() => store.close());

  const conversation = store.createConversation("/workspace/legacy", "workspace_sandbox");
  runTurn(store, conversation.id, "看图", "run-1", "答", {
    attachments: [image("att-1")],
    compactions: [compaction(0, "第一份摘要")],
  });
  const transcriptBefore = store.loadConversationTranscript(conversation.id);
  const imageBefore = store.readAttachment(conversation.id, "att-1")?.data;

  // 构造真实的 v9 存量库：没有分叉表，其余表与数据保持原样。
  database.exec(`
    DROP TABLE conversation_forks;
    PRAGMA user_version = 9;
  `);
  assert.equal(readSchemaVersion(database), 9);
  assert.deepEqual(columnNames(database, "conversations"), [
    "id",
    "revision",
    "workspace_root",
    "execution_mode",
    "active_run_id",
    "created_at",
    "updated_at",
    "title",
    "project_key",
    "project_root",
    "workspace_kind",
    "archived",
  ]);

  assert.equal(migrateSqliteSchema(database), 9);
  assert.equal(readSchemaVersion(database), LATEST_SCHEMA_VERSION);
  assert.deepEqual(columnNames(database, "conversation_forks"), [
    "id",
    "child_id",
    "parent_id",
    "fork_seq",
    "state",
    "return_summary",
    "return_seq",
  ]);
  for (const index of FORK_INDEXES) {
    assert.ok(objectNames(database, "index").includes(index), `${index} should exist`);
  }
  // 存量会话、图片字节与压缩记录原样保留。
  assert.deepEqual(store.loadConversationTranscript(conversation.id), transcriptBefore);
  assert.deepEqual(store.readAttachment(conversation.id, "att-1")?.data, imageBefore);
  assert.deepEqual(
    store.loadConversationCompactions(conversation.id).map(({ summary }) => summary),
    ["第一份摘要"],
  );
  // 升级后的库可以直接创建子会话。
  const childId = store.createFork({ parentId: conversation.id, forkSeq: 1 });
  assert.deepEqual(store.findFork(childId), {
    parentId: conversation.id,
    forkSeq: 1,
    state: "open",
  });
});

test("a failing v10 DDL rolls back to version 9 without the fork table", (t) => {
  const database = openSqliteDatabase(":memory:");
  t.after(() => {
    if (database.isOpen) database.close();
  });
  initializeSqliteSchema(database);
  database.exec(`
    INSERT INTO conversations (id, workspace_root, execution_mode, created_at, updated_at)
    VALUES ('kept', '/workspace/kept', 'workspace_sandbox', 'created', 'updated');
    DROP TABLE conversation_forks;
    -- 同名表顶替索引名：v10 的 CREATE UNIQUE INDEX IF NOT EXISTS 因此失败。
    CREATE TABLE conversation_forks_open_idx (id INTEGER PRIMARY KEY);
    PRAGMA user_version = 9;
  `);

  assert.throws(
    () => migrateSqliteSchema(database),
    /already a table named conversation_forks_open_idx/,
  );

  assert.equal(readSchemaVersion(database), 9);
  assert.equal(objectNames(database, "table").includes("conversation_forks"), false);
  assert.equal(
    database.prepare("SELECT workspace_root FROM conversations WHERE id = 'kept'").get()
      ?.workspace_root,
    "/workspace/kept",
  );
});

test("a new database and a migrated database share the same fork schema", (t) => {
  const fresh = openSqliteDatabase(":memory:");
  t.after(() => {
    if (fresh.isOpen) fresh.close();
  });
  initializeSqliteSchema(fresh);

  const upgraded = openSqliteDatabase(":memory:");
  t.after(() => {
    if (upgraded.isOpen) upgraded.close();
  });
  initializeSqliteSchema(upgraded);
  upgraded.exec(`
    DROP TABLE conversation_forks;
    PRAGMA user_version = 9;
  `);
  migrateSqliteSchema(upgraded);

  const names = ["conversation_forks", ...FORK_INDEXES];
  for (const name of names) {
    assert.equal(schemaSql(upgraded, name), schemaSql(fresh, name), name);
  }
});

test("segmented inheritance reads only the parent prefix and the child's own turns", (t) => {
  const { store } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "q1", "run-1", "a1");
  runTurn(store, root.id, "q2", "run-2", "a2");

  const childB = store.createFork({ parentId: root.id, forkSeq: 1 });
  const b = store.getConversation(childB);
  assert.deepEqual(b.fork, { parentId: root.id, forkSeq: 1, state: "open" });
  assert.deepEqual(b.inherited, [
    { seq: 0, roleLabel: "你", preview: "q1" },
    { seq: 1, roleLabel: "Westie", preview: "a1" },
  ]);
  assert.deepEqual(b.turns, []);
  assert.equal(b.title, "a1");
  assert.deepEqual(b.chain.map(({ id, forkSeq }) => [id, forkSeq]), [
    [root.id, null],
    [childB, 1],
  ]);
  // 继承来的完整轮次仍是可选锚点，但不带本层 turnId。
  assert.deepEqual(b.anchors, [{ seq: 1, text: "a1" }]);
  assert.equal(b.defaultForkSeq, 1);
  assert.deepEqual(b.returns, []);
  assert.deepEqual(b.usage, {
    calls: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    unmeasuredCalls: 0,
  });

  // 子会话自己的序号接在分叉点之后，不重复父侧的 0～1。
  runTurn(store, childB, "b1", "run-b1", "b2");
  assert.deepEqual(store.loadConversationTranscript(childB), [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "b1" },
    { role: "assistant", content: "b2" },
  ]);
  const local = store.readLocalTranscript(childB);
  assert.equal(local.inheritedCount, 2);
  assert.deepEqual(local.entries.map((entry) => entry.seq), [2, 3]);

  const childC = store.createFork({ parentId: childB, forkSeq: 2 });
  assert.deepEqual(store.loadConversationTranscript(childC), [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "b1" },
  ]);
  assert.deepEqual(
    store.getConversation(childC).chain.map(({ id, forkSeq }) => [id, forkSeq]),
    [
      [root.id, null],
      [childB, 1],
      [childC, 2],
    ],
  );
  assert.equal(store.readLocalTranscript(childC).inheritedCount, 3);

  // 从继承区再分叉：只继承到该位置为止，界面上的直接父节点仍是上一跳。
  const childD = store.createFork({ parentId: childC, forkSeq: 0 });
  assert.deepEqual(store.getConversation(childD).inherited, [
    { seq: 0, roleLabel: "你", preview: "q1" },
  ]);
  assert.deepEqual(
    store.getConversation(childD).chain.map(({ id }) => id),
    [root.id, childB, childC, childD],
  );
  runTurn(store, childD, "d1", "run-d1", "d2");
  assert.deepEqual(
    texts(store.loadConversationTranscript(childD)),
    ["q1", "d1", "d2"],
  );
  assert.equal(store.readLocalTranscript(childD).inheritedCount, 1);
  // 空子会话从分叉点后一条开始。
  assert.equal(store.getConversation(childD).turns[0]?.openingSeq, 1);
});

test("rejects a child beyond the maximum fork depth without corrupting the chain", (t) => {
  const { store } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "root question", "run-root", "root answer");

  let leaf = root.id;
  for (let depth = 2; depth <= 64; depth += 1) {
    leaf = store.createFork({ parentId: leaf, forkSeq: 1 });
  }
  assert.equal(store.getConversation(leaf).chain.length, 64);

  assert.throws(
    () => store.createFork({ parentId: leaf, forkSeq: 1 }),
    ConversationForkDepthError,
  );
  assert.equal(store.getConversation(root.id).chain.length, 64);
  store.finishFork({ conversationId: leaf, action: "discard", revision: 0 });
  assert.equal(store.getConversation(root.id).chain.length, 63);
});

test("a return anchor shows up once as a return card and never in the inherited prefix", (t) => {
  const { store } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "q1", "run-1", "a1", {
    compactions: [compaction(1, "父摘要")],
  });
  const child = store.createFork({ parentId: root.id, forkSeq: 1 });
  runTurn(store, child, "b1", "run-b1", "b2");
  store.finishFork({
    conversationId: child,
    revision: store.getConversation(child).revision,
    action: "return",
    summary: "子结论",
  });

  // 顶部「分叉」默认取最新锚点；这条回传就是最新的可选位置。
  assert.equal(store.getConversation(root.id).defaultForkSeq, 2);
  const grandChild = store.createFork({ parentId: root.id, forkSeq: 2 });
  const detail = store.getConversation(grandChild);
  const rootTranscript = store.readLocalTranscript(root.id);
  assert.equal(rootTranscript.inheritedCount, 0);
  assert.deepEqual(rootTranscript.entries.map(({ seq }) => seq), [0, 1, 2]);
  assert.deepEqual(store.readLocalTranscript(grandChild), { inheritedCount: 3, entries: [] });

  // 继承区只放原始消息；回传由 `returns` 渲染成同位置的卡片。
  assert.deepEqual(detail.inherited.map(({ seq }) => seq), [0, 1]);
  assert.deepEqual(detail.returns, [{ seq: 2, summary: "子结论" }]);
  const inheritedSeqs = new Set(detail.inherited.map(({ seq }) => seq));
  assert.equal(
    detail.returns.some(({ seq }) => seq !== null && inheritedSeqs.has(seq)),
    false,
  );
  // 模型输入仍然包含这条回传，且只出现一次。
  assert.deepEqual(
    texts(store.loadConversationTranscript(grandChild)),
    ["q1", "a1", "子结论"],
  );
  // 从继承的回传再分叉，标题取回传内容，分叉点之后的摘要不随之继承。
  runTurn(store, grandChild, "q2", "run-2", "a2", {
    compactions: [compaction(3, "后续摘要")],
  });
  const nested = store.createFork({ parentId: grandChild, forkSeq: 2 });
  assert.equal(store.getConversation(nested).title, "子结论");
  assert.deepEqual(store.loadConversationCompactions(nested), [compaction(1, "父摘要")]);
});

test("inherited previews label automatic messages without changing the model transcript", (t) => {
  const { store } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  const run = store.beginRun(root.id, "排查", "run-1");
  const messages: TranscriptMessage[] = [
    { role: "user", source: "sub_agent", subAgentRunId: "child-run", content: " 子任务完成 " },
    { role: "user", source: "stop_hook", content: '{"passed":true}' },
    { role: "assistant", content: "完成" },
  ];
  store.appendRunMessages(root.id, run.turnId, run.runId, messages, {
    status: "completed",
    finalAnswer: "完成",
  });
  const child = store.createFork({ parentId: root.id, forkSeq: 3 });
  assert.deepEqual(store.getConversation(child).inherited.slice(1, 3), [
    { seq: 1, roleLabel: "子任务结果", preview: "子任务完成" },
    { seq: 2, roleLabel: "完成检查", preview: '{"passed":true}' },
  ]);
  assert.deepEqual(store.loadConversationTranscript(child).slice(1), messages);
});

test("attachments are readable only inside the visible prefix", (t) => {
  const { store } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "看图", "run-1", "答一", { attachments: [image("att-1")] });
  runTurn(store, root.id, "再看", "run-2", "答二", { attachments: [image("att-2")] });

  const early = store.createFork({ parentId: root.id, forkSeq: 1 });
  assert.deepEqual(
    store.getConversation(early).inherited[0],
    { seq: 0, roleLabel: "你", preview: "看图（含 1 张图片）", attachmentIds: ["att-1"] },
  );
  assert.deepEqual(store.readAttachment(early, "att-1")?.data, PNG);
  // 越界图片按不存在处理，不泄露父侧后来的内容。
  assert.equal(store.readAttachment(early, "att-2"), undefined);

  store.finishFork({ conversationId: early, revision: 0, action: "discard" });
  // 已结束子会话的图片入口整体关闭，返回 410 语义的错误。
  assert.throws(
    () => store.readAttachment(early, "att-1"),
    (error: unknown) =>
      error instanceof ConversationClosedError &&
      error.state === "discarded" &&
      error.redirectId === root.id &&
      error.archived === false,
  );

  const late = store.createFork({ parentId: root.id, forkSeq: 3 });
  assert.deepEqual(store.readAttachment(late, "att-1")?.data, PNG);
  assert.deepEqual(store.readAttachment(late, "att-2")?.data, PNG);
  // 不属于该会话的附件仍是 404。
  assert.equal(store.readAttachment(late, "att-unknown"), undefined);
});

test("a fork from an image-only opening uses the fallback title", (t) => {
  const { store } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "", "run-1", "答一", { attachments: [image("att-1")] });

  // 开场只有图片：锚点预览保留 `[图片附件]`，标题回退到「子会话」。
  assert.deepEqual(
    store.getConversation(root.id).turns[0]?.attachments?.map(({ id }) => id),
    ["att-1"],
  );
  const fromImage = store.createFork({ parentId: root.id, forkSeq: 0 });
  assert.equal(store.getConversation(fromImage).title, "子会话");
  assert.deepEqual(store.getConversation(fromImage).inherited, [
    { seq: 0, roleLabel: "你", preview: "（含 1 张图片）", attachmentIds: ["att-1"] },
  ]);

  store.finishFork({ conversationId: fromImage, revision: 0, action: "discard" });
  // 有文字的回答仍按首行取标题。
  const fromAnswer = store.createFork({ parentId: root.id, forkSeq: 1 });
  assert.equal(store.getConversation(fromAnswer).title, "答一");
});

test("fork copies only compactions covered by the fork point and keeps positions contiguous", (t) => {
  const { store } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "q1", "run-1", "a1", { compactions: [compaction(0, "摘要一")] });
  runTurn(store, root.id, "q2", "run-2", "a2", { compactions: [compaction(2, "摘要二")] });
  assert.deepEqual(
    store.loadConversationCompactions(root.id).map(({ position, coveredThroughSeq }) => [
      position,
      coveredThroughSeq,
    ]),
    [
      [0, 0],
      [1, 2],
    ],
  );

  const shallow = store.createFork({ parentId: root.id, forkSeq: 1 });
  assert.deepEqual(
    store.loadConversationCompactions(shallow).map(({ position, coveredThroughSeq, summary }) => [
      position,
      coveredThroughSeq,
      summary,
    ]),
    [[0, 0, "摘要一"]],
  );

  store.finishFork({ conversationId: shallow, revision: 0, action: "discard" });
  const deep = store.createFork({ parentId: root.id, forkSeq: 3 });
  assert.deepEqual(
    store.loadConversationCompactions(deep).map(({ position, coveredThroughSeq }) => [
      position,
      coveredThroughSeq,
    ]),
    [
      [0, 0],
      [1, 2],
    ],
  );

  // 子会话新批压缩接在继承记录之后，批次位置仍是 0。
  runTurn(store, deep, "q3", "run-3", "a3", { compactions: [compaction(4, "摘要三")] });
  assert.deepEqual(
    store.loadConversationCompactions(deep).map(({ position, coveredThroughSeq }) => [
      position,
      coveredThroughSeq,
    ]),
    [
      [0, 0],
      [1, 2],
      [2, 4],
    ],
  );

  // 父侧后来新增的摘要不进入已经创建的子会话。
  runTurn(store, root.id, "q4", "run-4", "a4", { compactions: [compaction(4, "父侧摘要")] });
  assert.deepEqual(
    store.loadConversationCompactions(deep).map(({ summary }) => summary),
    ["摘要一", "摘要二", "摘要三"],
  );
  assert.deepEqual(
    store.loadConversationCompactions(root.id).map(({ summary }) => summary),
    ["摘要一", "摘要二", "父侧摘要"],
  );
});

test("compaction coverage includes inherited returns but excludes pending returns", (t) => {
  const { store } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "q1", "run-1", "a1", {
    compactions: [compaction(1, "根摘要")],
  });

  function addReturn(parentId: string, forkSeq: number) {
    const child = store.createFork({ parentId, forkSeq });
    store.finishFork({ conversationId: child, revision: 0, action: "return", summary: "子结论" });
  }

  addReturn(root.id, 1);
  const branch = store.createFork({ parentId: root.id, forkSeq: 2 });
  const run = store.beginRun(branch, "q2", "run-2");
  addReturn(branch, 3);

  function finish(coverage: number) {
    store.appendRunMessages(branch, run.turnId, run.runId, [{ role: "assistant", content: "a2" }], {
      status: "completed",
      finalAnswer: "a2",
      contextCompactions: [compaction(coverage, "本层摘要")],
    });
  }

  // 继承两条消息和一条回传，本轮新增两条消息。待定回传在本轮收尾后才可见。
  assert.throws(() => finish(0), /must exceed the stored coverage/);
  assert.throws(() => finish(5), /must not exceed the written transcript/);
  assert.equal(store.loadConversationCompactions(branch).length, 1);
  finish(4);
  assert.deepEqual(
    store.loadConversationCompactions(branch).map(({ position, coveredThroughSeq }) => [position, coveredThroughSeq]),
    [[0, 1], [1, 4]],
  );
});

test("fork anchors accept user messages and completed answers, not tool batches", (t) => {
  const { store } = createStore(t);
  const conversation = store.createConversation("/workspace/project", "workspace_sandbox");
  const begun = store.beginRun(conversation.id, "跑一下", "run-1");
  store.appendRunMessages(
    conversation.id,
    begun.turnId,
    begun.runId,
    [
      {
        role: "assistant",
        content: null,
        toolCalls: [{ callId: "call-1", name: "read_file", arguments: "{}" }],
      },
      {
        role: "tool",
        results: [{
          toolCallId: "call-1",
          result: {
            type: "tool_result",
            tool: "read_file",
            status: "success",
            output: { text: "ok" },
          },
        }],
      },
      { role: "assistant", content: "完成" },
    ],
    { status: "completed", finalAnswer: "完成" },
  );

  // 锚点只包含已完成轮次的末尾；开场用户消息可选，但不作为历史入口。
  assert.deepEqual(
    store.getConversation(conversation.id).anchors.map(({ seq, text }) => [seq, text]),
    [[3, "完成"]],
  );
  assert.equal(store.getConversation(conversation.id).defaultForkSeq, 3);
  // 开场用户消息可选，只是不作为历史入口。
  const fromOpening = store.createFork({ parentId: conversation.id, forkSeq: 0 });
  assert.deepEqual(store.getConversation(fromOpening).inherited, [
    { seq: 0, roleLabel: "你", preview: "跑一下" },
  ]);
  store.finishFork({ conversationId: fromOpening, revision: 0, action: "discard" });
  // 已完成轮次的末尾也是可选分叉点，标题和继承范围都取该序号对应的消息。
  const fromCompletedAnswer = store.createFork({ parentId: conversation.id, forkSeq: 3 });
  const detail = store.getConversation(fromCompletedAnswer);
  assert.equal(detail.title, "完成");
  assert.deepEqual(detail.inherited.map(({ seq }) => seq), [0, 1, 2, 3]);
  assert.deepEqual(detail.inherited.slice(1, 3), [
    {
      seq: 1,
      roleLabel: "Westie",
      preview: "调用工具：read_file",
      details: {
        label: "查看工具调用",
        records: [{ callId: "call-1", name: "read_file", arguments: "{}" }],
      },
    },
    {
      seq: 2,
      roleLabel: "工具",
      preview: "工具结果：read_file",
      details: {
        label: "查看工具结果",
        records: [{
          toolCallId: "call-1",
          status: "success",
          tool: "read_file",
          output: { text: "ok" },
        }],
      },
    },
  ]);
  store.finishFork({
    conversationId: fromCompletedAnswer,
    revision: 0,
    action: "discard",
  });
  const next = store.beginRun(conversation.id, "继续", "run-2");
  store.appendRunMessages(conversation.id, next.turnId, next.runId, [
    { role: "user", content: "运行中追加" },
    { role: "assistant", content: "第二轮完成" },
  ], { status: "completed", finalAnswer: "第二轮完成" });
  // 工具调用、工具结果、steering 和越界序号都不可选。
  for (const forkSeq of [1, 2, 5, 7, -1]) {
    assert.throws(
      () => store.createFork({ parentId: conversation.id, forkSeq }),
      ConversationForkAnchorError,
      `seq ${forkSeq} should not be forkable`,
    );
  }
  // 失败时整体回滚，没有留下半个子会话。
  assert.equal(
    store.getConversation(conversation.id).chain.length,
    1,
  );
  assert.deepEqual(
    store.getConversation(conversation.id).fork,
    null,
  );
});

test("seq allocation settles pending returns after the running turn and leaves no gaps", (t) => {
  const { store } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "q1", "run-1", "a1");

  // 空闲父侧：回传立即拿到序号。
  const idleChild = store.createFork({ parentId: root.id, forkSeq: 1 });
  const idleResult = store.finishFork({
    conversationId: idleChild,
    revision: 0,
    action: "return",
    summary: "空闲回传",
  });
  assert.deepEqual(idleResult, { state: "returned", redirectId: root.id, archived: false });
  assert.deepEqual(store.getConversation(root.id).returns, [
    { seq: 2, summary: "空闲回传" },
  ]);
  // 下一轮排在其后，模型输入能看到回传。
  runTurn(store, root.id, "q2", "run-2", "a2");
  assert.equal(store.getConversation(root.id).turns[1]?.openingSeq, 3);
  assert.deepEqual(store.loadConversationTranscript(root.id), [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "空闲回传" },
    { role: "user", content: "q2" },
    { role: "assistant", content: "a2" },
  ]);

  // 运行中父侧：回传保持待定，收尾时排在当前轮之后。
  const running = store.beginRun(root.id, "q3", "run-3");
  const pendingChild = store.createFork({ parentId: root.id, forkSeq: 3 });
  store.finishFork({
    conversationId: pendingChild,
    revision: 0,
    action: "return",
    summary: "运行中回传",
  });
  assert.deepEqual(store.getConversation(root.id).returns, [
    { seq: 2, summary: "空闲回传" },
    { seq: null, summary: "运行中回传" },
  ]);
  assert.equal(
    texts(store.loadConversationTranscript(root.id)).includes("运行中回传"),
    false,
  );

  store.appendRunMessages(
    root.id,
    running.turnId,
    running.runId,
    [{ role: "assistant", content: "a3" }],
    { status: "completed", finalAnswer: "a3" },
  );
  assert.deepEqual(store.getConversation(root.id).returns, [
    { seq: 2, summary: "空闲回传" },
    { seq: 7, summary: "运行中回传" },
  ]);
  assert.deepEqual(
    texts(store.loadConversationTranscript(root.id)),
    ["q1", "a1", "空闲回传", "q2", "a2", "q3", "a3", "运行中回传"],
  );
  assert.equal(store.beginRun(root.id, "q4", "run-4").turnId.length > 0, true);
  assert.equal(store.getConversation(root.id).turns.at(-1)?.openingSeq, 8);
});

test("pending returns settle in relation order and survive recovery", (t) => {
  const { store, database } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "q1", "run-1", "a1");
  const running = store.beginRun(root.id, "q2", "run-2");

  const first = store.createFork({ parentId: root.id, forkSeq: 1 });
  store.finishFork({ conversationId: first, revision: 0, action: "return", summary: "先结束" });
  const second = store.createFork({ parentId: root.id, forkSeq: 1 });
  store.finishFork({ conversationId: second, revision: 0, action: "return", summary: "后结束" });
  assert.deepEqual(
    store.getConversation(root.id).returns.map(({ seq }) => seq),
    [null, null],
  );

  store.appendRunMessages(
    root.id,
    running.turnId,
    running.runId,
    [{ role: "assistant", content: "a2" }],
    { status: "completed", finalAnswer: "a2" },
  );
  assert.deepEqual(store.getConversation(root.id).returns, [
    { seq: 4, summary: "先结束" },
    { seq: 5, summary: "后结束" },
  ]);

  // 进程退出后恢复：未完成 Run 失败，待定回传在同一事务里结算。
  const interrupted = store.beginRun(root.id, "q3", "run-3");
  const orphan = store.createFork({ parentId: root.id, forkSeq: 5 });
  store.finishFork({ conversationId: orphan, revision: 0, action: "return", summary: "中断回传" });
  assert.equal(store.recoverStaleRuns(), 1);
  const recovered = store.getConversation(root.id);
  assert.equal(recovered.turns.at(-1)?.status, "failed");
  assert.equal(recovered.turns.at(-1)?.id, interrupted.turnId);
  assert.deepEqual(recovered.returns, [
    { seq: 4, summary: "先结束" },
    { seq: 5, summary: "后结束" },
    { seq: 7, summary: "中断回传" },
  ]);
  assert.deepEqual(
    texts(store.loadConversationTranscript(root.id)),
    ["q1", "a1", "q2", "a2", "先结束", "后结束", "q3", "中断回传"],
  );

  // 父侧没有活动 Run 但有待定回传：恢复也要补一次结算。
  const idlePending = store.createFork({ parentId: root.id, forkSeq: 7 });
  store.finishFork({
    conversationId: idlePending,
    revision: 0,
    action: "return",
    summary: "待定回传",
  });
  database.prepare(
    "UPDATE conversation_forks SET return_seq = NULL WHERE child_id = $childId",
  ).run({ "$childId": idlePending });
  database.prepare("UPDATE conversations SET active_run_id = NULL WHERE id = $id")
    .run({ "$id": root.id });
  assert.equal(store.recoverStaleRuns(), 0);
  assert.deepEqual(
    store.getConversation(root.id).returns.at(-1),
    { seq: 8, summary: "待定回传" },
  );
});

test("finishFork returns or discards atomically and rejects invalid transitions", (t) => {
  const { store, database } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "q1", "run-1", "a1");
  const rootRevision = store.getConversation(root.id).revision;
  const rootUpdatedAt = store.getConversation(root.id).updatedAt;

  const returned = store.createFork({ parentId: root.id, forkSeq: 1 });
  runTurn(store, returned, "子任务", "run-b", "子结论");
  const childRevision = store.getConversation(returned).revision;
  assert.equal(store.getConversation(returned).turns.length, 1);

  const result = store.finishFork({
    conversationId: returned,
    revision: childRevision,
    action: "return",
    summary: "  复用原幂等键  ",
  });
  assert.deepEqual(result, { state: "returned", redirectId: root.id, archived: false });
  // 回传文本去掉首尾空白后进入父侧；子会话本地轮次与压缩记录被回收。
  assert.deepEqual(store.getConversation(root.id).returns, [
    { seq: 2, summary: "复用原幂等键" },
  ]);
  assert.equal(store.getConversation(returned).turns.length, 0);
  assert.deepEqual(store.loadConversationCompactions(returned), []);
  assert.equal(store.getConversation(root.id).revision, rootRevision + 2);
  assert.notEqual(store.getConversation(root.id).updatedAt, rootUpdatedAt);

  // 重复结束返回已保存结果，忽略重发的文本与相反操作。
  const repeated = store.finishFork({
    conversationId: returned,
    revision: 0,
    action: "discard",
    summary: "另一次",
  });
  assert.deepEqual(repeated, result);
  assert.equal(store.getConversation(root.id).revision, rootRevision + 2);
  assert.deepEqual(store.getConversation(root.id).returns, [
    { seq: 2, summary: "复用原幂等键" },
  ]);

  // 丢弃不写父侧消息，也不更新时间。
  const discarded = store.createFork({ parentId: root.id, forkSeq: 1 });
  const beforeDiscard = store.getConversation(root.id);
  assert.deepEqual(
    store.finishFork({ conversationId: discarded, revision: 0, action: "discard" }),
    { state: "discarded", redirectId: root.id, archived: false },
  );
  const afterDiscard = store.getConversation(root.id);
  assert.equal(afterDiscard.returns.length, 1);
  assert.equal(afterDiscard.revision, beforeDiscard.revision + 1);
  assert.equal(afterDiscard.updatedAt, beforeDiscard.updatedAt);
  assert.equal(store.getConversation(discarded).turns.length, 0);

  // 根会话不能结束。
  assert.throws(
    () => store.finishFork({ conversationId: root.id, revision: 1, action: "discard" }),
    ConversationNotChildError,
  );

  // revision 不一致、文本非法与超限都保留子会话。
  const open = store.createFork({ parentId: root.id, forkSeq: 1 });
  assert.throws(
    () => store.finishFork({ conversationId: open, revision: 99, action: "discard" }),
    ConversationRevisionConflictError,
  );
  assert.equal(store.findFork(open)?.state, "open");
  assert.throws(
    () => store.finishFork({ conversationId: open, revision: 0, action: "return", summary: "  " }),
    ConversationReturnTextError,
  );
  assert.throws(
    () => store.finishFork({ conversationId: open, revision: 0, action: "discard", summary: "x" }),
    ConversationReturnTextError,
  );
  assert.throws(
    () =>
      store.finishFork({
        conversationId: open,
        revision: 0,
        action: "return",
        summary: "x".repeat(64 * 1024 + 1),
      }),
    ConversationReturnTextTooLargeError,
  );
  assert.equal(store.findFork(open)?.state, "open");
  store.finishFork({ conversationId: open, revision: 0, action: "discard" });

  // 有活动 Run 的子会话不能结束。
  const busy = store.createFork({ parentId: root.id, forkSeq: 1 });
  store.beginRun(busy, "还在跑", "run-busy");
  assert.throws(
    () => store.finishFork({ conversationId: busy, revision: 1, action: "discard" }),
    ConversationBusyError,
  );
  store.appendRunMessages(
    busy,
    store.getConversation(busy).turns[0]!.id,
    "run-busy",
    [],
    { status: "failed" },
  );
  // 有开放子节点时先结束最深层。
  const leaf = store.createFork({ parentId: busy, forkSeq: 2 });
  const busyRevision = store.getConversation(busy).revision;
  assert.throws(
    () => store.finishFork({ conversationId: busy, revision: busyRevision, action: "discard" }),
    ConversationHasOpenChildError,
  );
  store.finishFork({ conversationId: leaf, revision: 0, action: "discard" });
  // 结束子节点同样递增父版本，这里重新读取。
  assert.equal(
    store.finishFork({
      conversationId: busy,
      revision: store.getConversation(busy).revision,
      action: "discard",
    }).state,
    "discarded",
  );

  // 父会话已归档（防御性检查）：子会话保持开放。
  const archivedParentChild = store.createFork({ parentId: root.id, forkSeq: 1 });
  database.prepare("UPDATE conversations SET archived = 1 WHERE id = $id")
    .run({ "$id": root.id });
  assert.throws(
    () =>
      store.finishFork({
        conversationId: archivedParentChild,
        revision: 0,
        action: "discard",
      }),
    ConversationArchivedError,
  );
  assert.equal(store.findFork(archivedParentChild)?.state, "open");
});

test("closed children answer 410 with the nearest accessible ancestor", async (t) => {
  const { store, database } = createStore(t);
  const service = new ConversationService(store);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "q1", "run-1", "a1");
  const middle = store.createFork({ parentId: root.id, forkSeq: 1 });
  const leaf = store.createFork({ parentId: middle, forkSeq: 1 });

  store.finishFork({ conversationId: leaf, revision: 0, action: "return", summary: "叶子回传" });
  // 新增子节点会递增父的 revision，结束前先读当前版本。
  store.finishFork({
    conversationId: middle,
    revision: store.getConversation(middle).revision,
    action: "discard",
  });

  // 沿父链跳过同样已结束的祖先，直达根。
  assert.deepEqual(store.readForkRedirect(leaf), { id: root.id, archived: false });
  await assert.rejects(
    service.getConversation(leaf),
    (error: unknown) =>
      error instanceof ConversationClosedError &&
      error.state === "returned" &&
      error.redirectId === root.id &&
      error.archived === false,
  );
  await assert.rejects(
    service.renameConversation(leaf, "改名"),
    ConversationClosedError,
  );
  assert.throws(() => store.beginRun(leaf, "再来", "run-x"), ConversationClosedError);
  assert.throws(
    () => store.getActiveRunId(leaf),
    (error: unknown) =>
      error instanceof ConversationClosedError && error.state === "returned",
  );
  // 已结束的子会话不能再分叉：否则会建出一条挂在已回收父层上的游离子节点，
  // 它结束时的回传只能写进已结束的父层，祖先的可见历史永远看不到。
  const forkCount = database.prepare("SELECT COUNT(*) AS n FROM conversation_forks").get()?.n;
  assert.throws(
    () => store.createFork({ parentId: leaf, forkSeq: 1 }),
    (error: unknown) =>
      error instanceof ConversationClosedError &&
      error.state === "returned" &&
      error.redirectId === root.id &&
      error.archived === false,
  );
  assert.equal(
    database.prepare("SELECT COUNT(*) AS n FROM conversation_forks").get()?.n,
    forkCount,
  );
  // 已结束子会话仍可重放结束并读到跳转信息，但不再是可访问会话。
  assert.deepEqual(store.findFork(leaf), {
    parentId: middle,
    forkSeq: 1,
    state: "returned",
  });
  assert.deepEqual(
    store.finishFork({ conversationId: leaf, revision: 0, action: "discard" }),
    { state: "returned", redirectId: root.id, archived: false },
  );

  // 根会话归档后，跳转目标带 archived 标记。
  await service.archiveConversation(root.id);
  await assert.rejects(
    service.getConversation(leaf),
    (error: unknown) =>
      error instanceof ConversationClosedError && error.archived === true,
  );
  assert.deepEqual(store.readForkRedirect(middle), { id: root.id, archived: true });

  // 根被永久删除后，关闭会话的旧地址按 404 处理。
  service.deleteConversation(root.id);
  assert.equal(store.readForkRedirect(leaf), undefined);
  await assert.rejects(service.getConversation(leaf), ConversationNotFoundError);
  assert.throws(() => store.beginRun(leaf, "再来", "run-y"), ConversationNotFoundError);
});

test("archive and delete operate on the root and clean descendants", async (t) => {
  const { store, database } = createStore(t);
  const service = new ConversationService(store);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  runTurn(store, root.id, "q1", "run-1", "a1");
  const child = store.createFork({ parentId: root.id, forkSeq: 1 });

  // 有开放子节点时阻止归档与删除；子会话本身不能删除。
  await assert.rejects(service.archiveConversation(root.id), ConversationHasOpenChildError);
  assert.throws(() => store.deleteConversation(root.id), ConversationHasOpenChildError);
  assert.throws(() => store.deleteConversation(child), ConversationNotRootError);
  // 子会话不进入侧栏列表，也不占用工作目录。
  assert.deepEqual(
    store.listConversations({ limit: 10 }).map(({ id }) => id),
    [root.id],
  );
  assert.equal(store.hasActiveConversationAt(root.id, "/workspace/project"), true);

  store.finishFork({ conversationId: child, revision: 0, action: "discard" });
  assert.equal(store.hasActiveConversationAt(root.id, "/workspace/project"), false);
  assert.deepEqual(
    store.listConversations({ limit: 10 }).map(({ id }) => id),
    [root.id],
  );

  await service.archiveConversation(root.id);
  assert.equal(store.getConversation(root.id).archived, true);
  // 归档根保留自身历史，可继续读详情。
  assert.deepEqual(
    texts(store.loadConversationTranscript(root.id)),
    ["q1", "a1"],
  );

  service.deleteConversation(root.id);
  assert.throws(() => store.getConversation(root.id), ConversationNotFoundError);
  assert.throws(() => store.getConversation(child), ConversationNotFoundError);
  assert.equal(
    database.prepare("SELECT COUNT(*) AS n FROM conversation_forks").get()?.n,
    0,
  );
  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a parent keeps at most one open child, enforced by the partial unique index", (t) => {
  const { store, database } = createStore(t);
  const root = store.createConversation("/workspace/project", "workspace_sandbox");
  const other = store.createConversation("/workspace/other", "workspace_sandbox");
  runTurn(store, root.id, "q1", "run-1", "a1");

  const child = store.createFork({ parentId: root.id, forkSeq: 1 });
  assert.throws(
    () => store.createFork({ parentId: root.id, forkSeq: 1 }),
    (error: unknown) =>
      error instanceof ConversationHasOpenChildError && error.openChildId === child,
  );
  // 直接写库同样被局部唯一索引拦住。
  assert.throws(
    () =>
      database.prepare(`
        INSERT INTO conversation_forks (child_id, parent_id, fork_seq, state)
        VALUES ($childId, $parentId, 1, 'open')
      `).run({ "$childId": other.id, "$parentId": root.id }),
    /UNIQUE constraint failed/,
  );

  // 子节点结束后，同一分叉点可以再开一个。
  store.finishFork({ conversationId: child, revision: 0, action: "discard" });
  const reopened = store.createFork({ parentId: root.id, forkSeq: 1 });
  assert.deepEqual(store.getConversation(reopened).chain.map(({ id }) => id), [
    root.id,
    reopened,
  ]);
});

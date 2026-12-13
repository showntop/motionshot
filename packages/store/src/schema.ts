// @motionshot/store — 库结构:9 张表,只用标准 SQL;方言只决定 JSON 列与自增列的写法。
import type { Dialect } from './dialect.js'

export interface Migration {
  /** 版本号:严格递增;已经应用过的版本不会再执行 */
  readonly version: number
  /** 这份迁移做了什么:失败时给人看 */
  readonly note: string
  /** 要执行的语句,按方言渲染 */
  statements(dialect: Dialect): string[]
}

/** 迁移版本表。迁移框架自己先建它,所以它不在任何一份迁移里 */
export const SCHEMA_VERSION_DDL = `CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
)`

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    note: '建工作区、片子、门禁、手改、对话、决策、素材、变更集八张表',
    statements: (dialect) => [
      // 工作区:权威只有 id 与 slug,其余从 workspace.json 派生
      `CREATE TABLE workspace (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  idx_title TEXT,
  idx_description TEXT
)`,
      // 片子:权威列 + idx_ 派生摘要(可从文件重建)
      `CREATE TABLE film (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  variant_of TEXT REFERENCES film(id),
  review_rounds INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  idx_label TEXT,
  idx_status TEXT NOT NULL DEFAULT 'empty',
  idx_seconds REAL,
  idx_thumb TEXT,
  UNIQUE(workspace_id, slug)
)`,
      // 门禁批准:只有人能写
      `CREATE TABLE checkpoint (
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  decision ${dialect.jsonType},
  at TEXT NOT NULL,
  PRIMARY KEY(film_id, stage)
)`,
      // 手改补丁:盖在 agent 产出之上
      `CREATE TABLE override (
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  clip_id TEXT NOT NULL,
  field TEXT NOT NULL,
  value ${dialect.jsonType} NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(film_id, clip_id, field)
)`,
      // 对话:一次问答 = 一行,round 是它的编号
      `CREATE TABLE conversation (
  id TEXT PRIMARY KEY,
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  model TEXT,
  requests INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  committed_at TEXT,
  voided_at TEXT,
  UNIQUE(film_id, round)
)`,
      // 决策审计:只追加
      `CREATE TABLE decision (
  id TEXT PRIMARY KEY,
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversation(id),
  at TEXT NOT NULL,
  payload ${dialect.jsonType} NOT NULL
)`,
      // 素材与联系表索引:内容留文件
      `CREATE TABLE asset (
  id TEXT PRIMARY KEY,
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  call_key TEXT NOT NULL,
  ref TEXT NOT NULL,
  sha256 TEXT,
  bytes INTEGER,
  hits INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT NOT NULL,
  UNIQUE(film_id, call_key)
)`,
      // 变更集:写前日志
      `CREATE TABLE journal (
  id ${dialect.identityColumn},
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  before_hash TEXT,
  after_hash TEXT,
  at TEXT NOT NULL
)`,
      'CREATE INDEX journal_by_conversation ON journal(film_id, conversation_id, id)',
    ],
  },
  {
    version: 2,
    note: '决策可以挂在工作区上:film_id 与 workspace_id 二选一',
    statements: (dialect) => [
      // SQLite 不支持改列的 NOT NULL,只能重建一张表再搬过去;标准 SQL,两种方言同一套
      `CREATE TABLE decision_new (
  id TEXT PRIMARY KEY,
  film_id TEXT REFERENCES film(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspace(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversation(id),
  at TEXT NOT NULL,
  payload ${dialect.jsonType} NOT NULL,
  CHECK ((film_id IS NULL) <> (workspace_id IS NULL))
)`,
      `INSERT INTO decision_new (id, film_id, workspace_id, conversation_id, at, payload)
  SELECT id, film_id, NULL, conversation_id, at, payload FROM decision`,
      'DROP TABLE decision',
      'ALTER TABLE decision_new RENAME TO decision',
    ],
  },
  {
    version: 3,
    note: '对话可以挂在工作区上:film_id 与 workspace_id 二选一(工作区层的会话同样有状态与用量)',
    statements: () => [
      // SQLite 不支持改列的 NOT NULL,只能重建一张表再搬过去;标准 SQL,两种方言同一套
      `CREATE TABLE conversation_new (
  id TEXT PRIMARY KEY,
  film_id TEXT REFERENCES film(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspace(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  model TEXT,
  requests INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  committed_at TEXT,
  voided_at TEXT,
  UNIQUE(film_id, round),
  UNIQUE(workspace_id, round),
  CHECK ((film_id IS NULL) <> (workspace_id IS NULL))
)`,
      `INSERT INTO conversation_new (id, film_id, workspace_id, round, status, model, requests, prompt_tokens, completion_tokens, cached_tokens, elapsed_ms, started_at, committed_at, voided_at)
  SELECT id, film_id, NULL, round, status, model, requests, prompt_tokens, completion_tokens, cached_tokens, elapsed_ms, started_at, committed_at, voided_at FROM conversation`,
      'DROP TABLE conversation',
      'ALTER TABLE conversation_new RENAME TO conversation',
    ],
  },
  {
    version: 4,
    note: '渲染记录进 film:上一次成功渲染的整片键与输出(派生列)、上一次整片渲染失败的原因',
    statements: (dialect) => [
      'ALTER TABLE film ADD COLUMN idx_render_key TEXT',
      'ALTER TABLE film ADD COLUMN idx_render_out TEXT',
      `ALTER TABLE film ADD COLUMN render_failed ${dialect.jsonType}`,
    ],
  },
  {
    version: 5,
    note: '对话行记下是谁开的(agent_key)与属于哪一批并行轮次(batch_id):并行写镜头时每个写手各开一轮,撤销按批一起撤',
    statements: () => [
      // 存量的轮次都是主对话开的:补 'main'
      "ALTER TABLE conversation ADD COLUMN agent_key TEXT NOT NULL DEFAULT 'main'",
      'ALTER TABLE conversation ADD COLUMN batch_id TEXT',
    ],
  },
]

import { describe, expect, it } from 'vitest'
import { POSTGRES, SQLITE, type Dialect } from './dialect.js'
import { MIGRATIONS, SCHEMA_VERSION_DDL } from './schema.js'

const statementsOf = (dialect: Dialect, migration = 0): string[] => MIGRATIONS[migration]!.statements(dialect)

/** 把两处方言差异抹平,剩下的应当一字不差 */
const canonical = (sql: string, dialect: Dialect): string =>
  sql
    .replace(`decision ${dialect.jsonType}`, 'decision <json>')
    .replace(`value ${dialect.jsonType} NOT NULL`, 'value <json> NOT NULL')
    .replace(`payload ${dialect.jsonType} NOT NULL`, 'payload <json> NOT NULL')
    .replace(`render_failed ${dialect.jsonType}`, 'render_failed <json>')
    .replace(dialect.identityColumn, '<identity>')

const tableNames = (sql: string): string[] => [...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/g)].map((match) => match[1]!)

describe('库结构', () => {
  it('一共 9 张表:8 张业务表 + 迁移版本表', () => {
    const names = [...tableNames(SCHEMA_VERSION_DDL), ...statementsOf(SQLITE).flatMap(tableNames)].sort()
    expect(names).toEqual(['asset', 'checkpoint', 'conversation', 'decision', 'film', 'journal', 'override', 'schema_version', 'workspace'])
  })

  it('两种方言只在 JSON 列与自增列上不同,其余是同一套标准 SQL', () => {
    const all = MIGRATIONS.flatMap((migration) => [migration.statements(SQLITE), migration.statements(POSTGRES)])
    for (let index = 0; index < all.length; index += 2) {
      const sqlite = all[index]!
      const postgres = all[index + 1]!
      expect(sqlite).toHaveLength(postgres.length)
      sqlite.forEach((statement, position) => expect(canonical(statement, SQLITE)).toBe(canonical(postgres[position]!, POSTGRES)))
    }
  })

  it('SQLite:JSON 存 TEXT,自增列用 AUTOINCREMENT;Postgres:jsonb 与 IDENTITY', () => {
    const sqlite = MIGRATIONS.flatMap((migration) => migration.statements(SQLITE)).join('\n')
    const postgres = MIGRATIONS.flatMap((migration) => migration.statements(POSTGRES)).join('\n')
    expect(sqlite).toContain('id INTEGER PRIMARY KEY AUTOINCREMENT')
    expect(sqlite).not.toContain('IDENTITY')
    expect(sqlite).not.toContain('jsonb')
    expect(postgres).toContain('id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY')
    expect(postgres).not.toContain('AUTOINCREMENT')
    for (const column of ['decision jsonb', 'value jsonb NOT NULL', 'payload jsonb NOT NULL', 'render_failed jsonb']) expect(postgres).toContain(column)
    for (const column of ['decision TEXT', 'value TEXT NOT NULL', 'payload TEXT NOT NULL', 'render_failed TEXT']) expect(sqlite).toContain(column)
  })

  it('外键都带 ON DELETE CASCADE:删工作区/片子/一轮,跟着的行走级联', () => {
    const sql = statementsOf(SQLITE).join('\n')
    expect(sql.match(/REFERENCES \w+\(id\) ON DELETE CASCADE/g)).toHaveLength(8)
  })

  it('v2:决策可以挂在工作区上,film_id 与 workspace_id 二选一', () => {
    expect(MIGRATIONS.map((migration) => migration.version)).toEqual([1, 2, 3, 4, 5])
    const rebuild = statementsOf(SQLITE, 1)
    expect(rebuild).toHaveLength(4)
    expect(rebuild[0]).toContain('workspace_id TEXT REFERENCES workspace(id) ON DELETE CASCADE')
    expect(rebuild[0]).toContain('CHECK ((film_id IS NULL) <> (workspace_id IS NULL))')
    expect(rebuild.slice(1)).toEqual([
      `INSERT INTO decision_new (id, film_id, workspace_id, conversation_id, at, payload)
  SELECT id, film_id, NULL, conversation_id, at, payload FROM decision`,
      'DROP TABLE decision',
      'ALTER TABLE decision_new RENAME TO decision',
    ])
  })

  it('v3:对话也可以挂在工作区上,film_id 与 workspace_id 二选一', () => {
    const rebuild = statementsOf(SQLITE, 2)
    expect(rebuild).toHaveLength(4)
    expect(rebuild[0]).toContain('workspace_id TEXT REFERENCES workspace(id) ON DELETE CASCADE')
    expect(rebuild[0]).toContain('UNIQUE(film_id, round)')
    expect(rebuild[0]).toContain('UNIQUE(workspace_id, round)')
    expect(rebuild[0]).toContain('CHECK ((film_id IS NULL) <> (workspace_id IS NULL))')
    expect(rebuild[1]).toContain('SELECT id, film_id, NULL, round, status, model,')
  })

  it('v4:渲染记录进 film:整片键与输出是派生列,失败原因是一个 JSON 列', () => {
    expect(statementsOf(SQLITE, 3)).toEqual([
      'ALTER TABLE film ADD COLUMN idx_render_key TEXT',
      'ALTER TABLE film ADD COLUMN idx_render_out TEXT',
      'ALTER TABLE film ADD COLUMN render_failed TEXT',
    ])
    expect(statementsOf(POSTGRES, 3)[2]).toBe('ALTER TABLE film ADD COLUMN render_failed jsonb')
  })

  it('v5:对话行记下是谁开的与属于哪一批:两种方言同一套语句', () => {
    const expected = ["ALTER TABLE conversation ADD COLUMN agent_key TEXT NOT NULL DEFAULT 'main'", 'ALTER TABLE conversation ADD COLUMN batch_id TEXT']
    expect(statementsOf(SQLITE, 4)).toEqual(expected)
    expect(statementsOf(POSTGRES, 4)).toEqual(expected)
  })
})

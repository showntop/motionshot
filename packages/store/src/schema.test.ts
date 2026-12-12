import { describe, expect, it } from 'vitest'
import { POSTGRES, SQLITE, type Dialect } from './dialect.js'
import { MIGRATIONS, SCHEMA_VERSION_DDL } from './schema.js'

const statementsOf = (dialect: Dialect): string[] => MIGRATIONS.flatMap((migration) => migration.statements(dialect))

/** 把两处方言差异抹平,剩下的应当一字不差 */
const canonical = (sql: string, dialect: Dialect): string =>
  sql
    .replace(`decision ${dialect.jsonType}`, 'decision <json>')
    .replace(`value ${dialect.jsonType} NOT NULL`, 'value <json> NOT NULL')
    .replace(`payload ${dialect.jsonType} NOT NULL`, 'payload <json> NOT NULL')
    .replace(dialect.identityColumn, '<identity>')

const tableNames = (sql: string): string[] => [...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/g)].map((match) => match[1]!)

describe('库结构', () => {
  it('一共 9 张表:8 张业务表 + 迁移版本表', () => {
    const names = [...tableNames(SCHEMA_VERSION_DDL), ...statementsOf(SQLITE).flatMap(tableNames)].sort()
    expect(names).toEqual(['asset', 'checkpoint', 'conversation', 'decision', 'film', 'journal', 'override', 'schema_version', 'workspace'])
  })

  it('两种方言只在 JSON 列与自增列上不同,其余是同一套标准 SQL', () => {
    const sqlite = statementsOf(SQLITE)
    const postgres = statementsOf(POSTGRES)
    expect(sqlite).toHaveLength(9)
    expect(postgres).toHaveLength(sqlite.length)
    sqlite.forEach((statement, index) => expect(canonical(statement, SQLITE)).toBe(canonical(postgres[index]!, POSTGRES)))
  })

  it('SQLite:JSON 存 TEXT,自增列用 AUTOINCREMENT;Postgres:jsonb 与 IDENTITY', () => {
    const sqlite = statementsOf(SQLITE).join('\n')
    const postgres = statementsOf(POSTGRES).join('\n')
    expect(sqlite).toContain('id INTEGER PRIMARY KEY AUTOINCREMENT')
    expect(sqlite).not.toContain('IDENTITY')
    expect(sqlite).not.toContain('jsonb')
    expect(postgres).toContain('id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY')
    expect(postgres).not.toContain('AUTOINCREMENT')
    for (const column of ['decision jsonb', 'value jsonb NOT NULL', 'payload jsonb NOT NULL']) expect(postgres).toContain(column)
    for (const column of ['decision TEXT', 'value TEXT NOT NULL', 'payload TEXT NOT NULL']) expect(sqlite).toContain(column)
  })

  it('外键都带 ON DELETE CASCADE:删工作区/片子/一轮,跟着的行走级联', () => {
    const sql = statementsOf(SQLITE).join('\n')
    expect(sql.match(/REFERENCES \w+\(id\) ON DELETE CASCADE/g)).toHaveLength(8)
  })
})

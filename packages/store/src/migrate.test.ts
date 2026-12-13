import { describe, expect, it } from 'vitest'
import type { SqlDriver } from './driver.js'
import { MigrationError, migrate } from './migrate.js'
import type { Migration } from './schema.js'
import { openSqlite } from './sqlite.js'

const tables = (driver: SqlDriver): string[] =>
  driver
    .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .map((row) => row.name)
    // sqlite_sequence 是 AUTOINCREMENT 自己带的内部表
    .filter((name) => !name.startsWith('sqlite_'))

const versions = (driver: SqlDriver): number[] => driver.all<{ version: number }>('SELECT version FROM schema_version ORDER BY version').map((row) => row.version)

describe('迁移', () => {
  it('空库:建出 9 张表与变更集索引,版本记到最新', () => {
    const driver = openSqlite(':memory:')
    expect(migrate(driver)).toBe(5)
    expect(tables(driver)).toEqual(['asset', 'checkpoint', 'conversation', 'decision', 'film', 'journal', 'override', 'schema_version', 'workspace'])
    expect(driver.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'journal_by_conversation'")).toEqual({ name: 'journal_by_conversation' })
    expect(versions(driver)).toEqual([1, 2, 3, 4, 5])
    expect(driver.get<{ applied_at: string }>('SELECT applied_at FROM schema_version WHERE version = 1')?.applied_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    driver.close()
  })

  it('再跑一次什么都不做', () => {
    const driver = openSqlite(':memory:')
    migrate(driver)
    const before = driver.get<{ n: number }>('SELECT count(*) AS n FROM schema_version')
    expect(migrate(driver)).toBe(5)
    expect(driver.get<{ n: number }>('SELECT count(*) AS n FROM schema_version')).toEqual(before)
    driver.close()
  })

  it('按版本号从小到大应用,版本号重复直接报错', () => {
    const driver = openSqlite(':memory:')
    const migrations: Migration[] = [
      { version: 2, note: '第二版', statements: () => ['CREATE TABLE second (id TEXT PRIMARY KEY)'] },
      { version: 1, note: '第一版', statements: () => ['CREATE TABLE first (id TEXT PRIMARY KEY)'] },
    ]
    expect(migrate(driver, migrations)).toBe(2)
    expect(tables(driver)).toEqual(['first', 'schema_version', 'second'])
    expect(versions(driver)).toEqual([1, 2])
    expect(() =>
      migrate(driver, [
        ...migrations,
        { version: 2, note: '又来一个第二版', statements: () => ['CREATE TABLE again (id TEXT PRIMARY KEY)'] },
      ]),
    ).toThrow(/版本号重复:v2/)
    driver.close()
  })

  it('一份迁移失败:整份回滚,报出版本与说明,之前升过的版本留着', () => {
    const driver = openSqlite(':memory:')
    const migrations: Migration[] = [
      { version: 1, note: '建第一张表', statements: () => ['CREATE TABLE first (id TEXT PRIMARY KEY)'] },
      { version: 2, note: '建两张表,第二张会撞名', statements: () => ['CREATE TABLE second (id TEXT PRIMARY KEY)', 'CREATE TABLE first (id TEXT PRIMARY KEY)'] },
      { version: 3, note: '不该被执行', statements: () => ['CREATE TABLE third (id TEXT PRIMARY KEY)'] },
    ]
    expect(() => migrate(driver, migrations)).toThrow(MigrationError)
    expect(() => migrate(driver, migrations)).toThrow(/v2\(建两张表,第二张会撞名\)失败/)
    expect(tables(driver)).toEqual(['first', 'schema_version'])
    expect(versions(driver)).toEqual([1])
    driver.close()
  })

  it('库比程序新:拒绝启动,不硬升', () => {
    const driver = openSqlite(':memory:')
    migrate(driver, [{ version: 7, note: '未来的版本', statements: () => ['CREATE TABLE future (id TEXT PRIMARY KEY)'] }])
    expect(() => migrate(driver)).toThrow(/库结构是 v7,比这个程序认识的 v5 还新/)
    expect(() => migrate(driver, [])).toThrow(/比这个程序认识的 v0 还新/)
    driver.close()
  })
})

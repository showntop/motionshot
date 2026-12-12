import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { libraryDatabaseFile, openDatabase, openLibraryDatabase } from './database.js'
import type { SqlDriver } from './driver.js'
import { MigrationError } from './migrate.js'
import { openSqlite } from './sqlite.js'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'motionshot-store-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('连接管理', () => {
  it('空库启动:建出 db/library.db 并升到最新结构;再开一次数据还在', () => {
    const database = openLibraryDatabase(root)
    expect(existsSync(libraryDatabaseFile(root))).toBe(true)
    expect(database.schemaVersion).toBe(4)
    database.driver.run('INSERT INTO workspace (id, slug, created_at, updated_at) VALUES (?, ?, ?, ?)', ['w1', 'brand', 'now', 'now'])
    expect(database.driver.get('SELECT slug FROM workspace WHERE id = ?', ['w1'])).toEqual({ slug: 'brand' })
    database.close()

    const again = openLibraryDatabase(root)
    expect(again.schemaVersion).toBe(4)
    expect(again.driver.get('SELECT slug FROM workspace WHERE id = ?', ['w1'])).toEqual({ slug: 'brand' })
    again.close()
  })

  it('升级失败:先关掉连接再抛错,不留下半开着的库', () => {
    const inner = openSqlite(':memory:')
    let closed = 0
    const driver: SqlDriver = { ...inner, close: () => ((closed += 1), inner.close()) }
    expect(() => openDatabase(driver, [{ version: 1, note: '坏的迁移', statements: () => ['这不是 SQL'] }])).toThrow(MigrationError)
    expect(closed).toBe(1)
  })
})

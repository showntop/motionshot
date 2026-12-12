// @motionshot/store — 连接管理:打开库并把结构升到最新;升级失败就拒绝启动。
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { SqlDriver } from './driver.js'
import { migrate } from './migrate.js'
import type { Migration } from './schema.js'
import { openSqlite } from './sqlite.js'

export interface Database {
  readonly driver: SqlDriver
  /** 当前结构版本 */
  readonly schemaVersion: number
  close(): void
}

/** 在已经打开的驱动上升级结构;升级失败会关掉驱动再抛错 */
export function openDatabase(driver: SqlDriver, migrations?: readonly Migration[]): Database {
  try {
    return { driver, schemaVersion: migrate(driver, migrations), close: () => driver.close() }
  } catch (error) {
    driver.close()
    throw error
  }
}

/** 库文件在库根下的位置:<库根>/db/library.db */
export function libraryDatabaseFile(libraryRoot: string): string {
  return join(libraryRoot, 'db', 'library.db')
}

/** 打开本地库:建目录、开 SQLite、升级结构 */
export function openLibraryDatabase(libraryRoot: string): Database {
  const file = libraryDatabaseFile(libraryRoot)
  mkdirSync(dirname(file), { recursive: true })
  return openDatabase(openSqlite(file))
}

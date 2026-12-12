// @motionshot/store — SQLite 适配:node:sqlite 的薄封装,业务层只见 SqlDriver。
import { DatabaseSync } from 'node:sqlite'
import { SQLITE } from './dialect.js'
import { isJsonParam, type RunResult, type SqlDriver, type SqlParam } from './driver.js'

/** node:sqlite 给的行是 null 原型对象;转成普通对象,序列化与解构才正常 */
function plain<T>(row: unknown): T {
  return { ...(row as object) } as T
}

function bind(params: SqlParam[]): Array<string | number | null> {
  return params.map((param) => (isJsonParam(param) ? JSON.stringify(param.json) : param))
}

/**
 * 打开一个 SQLite 库。外键约束打开;写事务用 BEGIN IMMEDIATE:
 * 两个进程同时写时第二个排队等锁,不会等到事务中途才报 database is locked。
 */
export function openSqlite(file: string): SqlDriver {
  const db = new DatabaseSync(file, { timeout: 5_000 })
  db.exec('PRAGMA foreign_keys = ON')
  let depth = 0
  return {
    dialect: SQLITE,
    exec: (sql) => db.exec(sql),
    get: <T>(sql: string, params: SqlParam[] = []): T | undefined => {
      const row = db.prepare(sql).get(...bind(params))
      return row === undefined ? undefined : plain<T>(row)
    },
    all: <T>(sql: string, params: SqlParam[] = []): T[] => db.prepare(sql).all(...bind(params)).map((row) => plain<T>(row)),
    run: (sql: string, params: SqlParam[] = []): RunResult => {
      const result = db.prepare(sql).run(...bind(params))
      return { changes: Number(result.changes), insertId: Number(result.lastInsertRowid) }
    },
    transaction<T>(run: () => T): T {
      if (depth > 0) return run()
      db.exec('BEGIN IMMEDIATE')
      depth += 1
      try {
        const result = run()
        db.exec('COMMIT')
        return result
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // 事务已经被 SQLite 自己撤掉了
        }
        throw error
      } finally {
        depth -= 1
      }
    },
    close: () => db.close(),
  }
}

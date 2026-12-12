// @motionshot/store — SQL 驱动接口:业务层只认它,SQLite 与 Postgres 各有一个实现。
// 语句里一律用 `?` 占位符;JSON 值用 json() 包一层,怎么落列由适配层决定。
import type { Dialect } from './dialect.js'

/** JSON 列的值 */
export interface JsonParam {
  readonly json: unknown
}

export type SqlParam = string | number | null | JsonParam

/** 绑定一个 JSON 列的值 */
export function json(value: unknown): JsonParam {
  return { json: value }
}

export function isJsonParam(value: SqlParam): value is JsonParam {
  return typeof value === 'object' && value !== null && 'json' in value
}

/** JSON 列读出来的值:两种适配都给文本,这里统一解析;已经是对象就原样给 */
export function parseJson(value: unknown): unknown {
  return typeof value === 'string' ? (JSON.parse(value) as unknown) : value
}

export interface RunResult {
  /** 影响的行数 */
  changes: number
  /** 最近一次 INSERT 拿到的自增主键;只对带自增列的 INSERT 有意义 */
  insertId: number
}

export interface SqlDriver {
  readonly dialect: Dialect
  /** 执行一条或多条不取结果的语句(建表等) */
  exec(sql: string): void
  /** 取一行;没有就是 undefined */
  get<T>(sql: string, params?: SqlParam[]): T | undefined
  /** 取全部行 */
  all<T>(sql: string, params?: SqlParam[]): T[]
  /** 执行写入 */
  run(sql: string, params?: SqlParam[]): RunResult
  /**
   * 在一个事务里执行:抛错就回滚。嵌套调用复用外层事务
   * (SQLite 没有嵌套事务;要一个独立事务就别在事务里调它)。
   */
  transaction<T>(run: () => T): T
  close(): void
}

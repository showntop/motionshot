// @motionshot/store — 方言:同一套标准 SQL 里只有两处写法不同,都在这里。
export interface Dialect {
  readonly name: 'sqlite' | 'postgres'
  /** JSON 列的类型:SQLite 存 TEXT,Postgres 存 jsonb */
  readonly jsonType: string
  /** 自增主键的列定义 */
  readonly identityColumn: string
}

export const SQLITE: Dialect = {
  name: 'sqlite',
  jsonType: 'TEXT',
  identityColumn: 'INTEGER PRIMARY KEY AUTOINCREMENT',
}

export const POSTGRES: Dialect = {
  name: 'postgres',
  jsonType: 'jsonb',
  identityColumn: 'BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY',
}

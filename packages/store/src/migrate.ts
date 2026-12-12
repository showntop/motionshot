// @motionshot/store — 迁移:按序应用未执行的版本,每个版本一个事务;失败就报错,绝不静默降级。
import type { SqlDriver } from './driver.js'
import { MIGRATIONS, SCHEMA_VERSION_DDL, type Migration } from './schema.js'

export class MigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MigrationError'
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 应用所有未执行的迁移,返回库现在的结构版本 */
export function migrate(driver: SqlDriver, migrations: readonly Migration[] = MIGRATIONS): number {
  const ordered = [...migrations].sort((a, b) => a.version - b.version)
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index]!.version === ordered[index - 1]!.version) {
      throw new MigrationError(`迁移版本号重复:v${ordered[index]!.version}`)
    }
  }

  driver.exec(SCHEMA_VERSION_DDL)
  const applied = new Set(driver.all<{ version: number }>('SELECT version FROM schema_version').map((row) => row.version))
  const latest = ordered.at(-1)?.version ?? 0
  const highest = Math.max(0, ...applied)
  if (highest > latest) {
    throw new MigrationError(`库结构是 v${highest},比这个程序认识的 v${latest} 还新:升级程序,或换一个库目录`)
  }

  for (const migration of ordered) {
    if (applied.has(migration.version)) continue
    try {
      driver.transaction(() => {
        // 别的进程可能刚升过这一版:事务里再看一眼
        if (driver.get('SELECT version FROM schema_version WHERE version = ?', [migration.version])) return
        for (const statement of migration.statements(driver.dialect)) driver.exec(statement)
        driver.run('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)', [migration.version, new Date().toISOString()])
      })
    } catch (error) {
      throw new MigrationError(`库结构升级到 v${migration.version}(${migration.note})失败:${messageOf(error)}`)
    }
  }
  return latest
}

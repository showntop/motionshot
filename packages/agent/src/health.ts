// @motionshot/agent — 能力健康表:哪家供应商上次为什么失败。
// 记在工作区层:额度、账号这类问题是账号级的,一部片子撞过,下一部不该再撞一遍。
// 只记 fatal 与 config——retryable 的偶发失败下次多半就好了,记下来只会让模型白绕路。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { STATE_DIR } from '@motionshot/protocol'
import { isCapabilityError } from '@motionshot/capabilities'
import type { FilmWorkspace } from './film-workspace.js'

export interface HealthEntry {
  kind: 'fatal' | 'config'
  /** 稳定分类:quota / auth / … */
  code: string
  /** 供应商当时的原话,一行 */
  message: string
  at: string
}

export type HealthTable = Record<string, HealthEntry>

/** 能力键:`tts:minimaxcn`、`image:openai` 这样,按"哪一类能力的哪一家"记 */
export const healthKey = (domain: string, id: string): string => `${domain}:${id}`

/** 工作区层的状态文件;片子不在工作区里(测试、导入的散片)就退回片子自己的状态目录 */
function healthFile(workspace: FilmWorkspace): string {
  const parent = dirname(workspace.home)
  const dir = existsSync(join(parent, STATE_DIR, 'workspace.json')) ? parent : workspace.home
  return join(dir, STATE_DIR, 'health.json')
}

export function readHealth(workspace: FilmWorkspace): HealthTable {
  try {
    const raw = JSON.parse(readFileSync(healthFile(workspace), 'utf8')) as unknown
    return raw && typeof raw === 'object' ? (raw as HealthTable) : {}
  } catch {
    return {}
  }
}

export function healthOf(workspace: FilmWorkspace, key: string): HealthEntry | null {
  return readHealth(workspace)[key] ?? null
}

/** 记下这次失败;retryable 不记。返回记下的条目(没记则 null) */
export function noteHealth(workspace: FilmWorkspace, key: string, error: unknown): HealthEntry | null {
  if (!isCapabilityError(error) || error.kind === 'retryable') return null
  const table = readHealth(workspace)
  const entry: HealthEntry = { kind: error.kind, code: error.code, message: error.message.split('\n')[0]!.slice(0, 300), at: new Date().toISOString() }
  table[key] = entry
  writeHealth(workspace, table)
  return entry
}

/** 成功过一次就清掉:额度补上了、配置改对了,不该继续按旧记录拦 */
export function clearHealth(workspace: FilmWorkspace, key: string): void {
  const table = readHealth(workspace)
  if (!(key in table)) return
  delete table[key]
  writeHealth(workspace, table)
}

function writeHealth(workspace: FilmWorkspace, table: HealthTable): void {
  const file = healthFile(workspace)
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(table, null, 2)}\n`, 'utf8')
  renameSync(temp, file)
}

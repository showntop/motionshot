// @motionshot/agent — 保留策略:一部片子长期做下去,分片与改前内容不能无限增长。
// 分片:最近 N 轮的完整过程留着;更早的轮次压成首末两行——用户问了什么、agent 最后答了什么还在,
//       过程细节(工具调用、模型请求与响应)随分片走。库里的 conversation 行永久保留(状态与用量)。
// objects/:只留变更集还在引用的改前内容(还可能撤销的轮次用得上);没人引用的删掉。
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { STATE_DIR } from '@motionshot/protocol'
import { writeAtomic } from './files.js'
import { shardFile, shardRounds } from './shards.js'

const OBJECTS_DIR = `${STATE_DIR}/objects`
/** 分片保留最近多少轮的完整过程 */
const DEFAULT_KEEP_ROUNDS = 20
/** 刚写下的改前内容先留着:另一个进程可能刚存完内容、还没来得及记进变更集(存内容与记一行只隔几行代码) */
const DEFAULT_GRACE_MS = 60 * 1000

/** 分片保留多少轮:每次调用时读环境变量;没配或配错按缺省的 20 轮 */
export function keepRoundsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOTIONSHOT_CONVERSATION_KEEP_ROUNDS?.trim()
  const asked = raw ? Number(raw) : Number.NaN
  return Number.isInteger(asked) && asked >= 1 ? asked : DEFAULT_KEEP_ROUNDS
}

/** 一行是不是完整的事件行;崩在半路写了一半的那一行不算 */
function intact(line: string): boolean {
  if (!line.trim()) return false
  try {
    const parsed = JSON.parse(line) as { v?: unknown; seq?: unknown }
    return parsed.v === 1 && typeof parsed.seq === 'number'
  } catch {
    return false
  }
}

/** 把一轮的分片压成首末两行;本来就只有两行以内就不动。返回有没有动过 */
function compactShard(home: string, round: number): boolean {
  const file = shardFile(home, round)
  if (!existsSync(file)) return false
  const lines = readFileSync(file, 'utf8').split('\n').filter(intact)
  if (lines.length <= 2) return false
  writeAtomic(file, `${lines[0]}\n${lines[lines.length - 1]}\n`)
  return true
}

/**
 * 分片保留策略:把早于最近 keepRounds 轮的分片压成首末两行,返回压过的轮次。
 * alive 是库里还活着的轮次(从旧到新);已经撤销的轮次没人读,同样压掉。
 */
export function compactShards(home: string, alive: number[], options: { keepRounds?: number } = {}): number[] {
  const newest = new Set(alive.slice(-(options.keepRounds ?? keepRoundsFromEnv())))
  const compacted: number[] = []
  for (const round of shardRounds(home)) {
    if (newest.has(round) || !compactShard(home, round)) continue
    compacted.push(round)
  }
  return compacted
}

/**
 * objects/ 保留策略:删掉没有任何变更集行引用的改前内容,返回删掉的文件名。
 * 刚写下的先留着(graceMs):另一个进程可能刚存完内容、还没记进变更集,删了那一轮的撤销就只能降级。
 */
export function pruneObjects(home: string, referenced: Iterable<string>, options: { graceMs?: number; now?: number } = {}): string[] {
  const dir = join(home, OBJECTS_DIR)
  if (!existsSync(dir)) return []
  const live = new Set(referenced)
  const cutoff = (options.now ?? Date.now()) - (options.graceMs ?? DEFAULT_GRACE_MS)
  const removed: string[] = []
  for (const name of readdirSync(dir)) {
    if (live.has(name)) continue
    const file = join(dir, name)
    try {
      if (statSync(file).mtimeMs >= cutoff) continue
    } catch {
      continue // 列出来之后被删掉的
    }
    rmSync(file, { force: true })
    removed.push(name)
  }
  return removed
}

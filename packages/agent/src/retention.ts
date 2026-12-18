// @motionshot/agent — 保留策略:一部片子长期做下去,分片、改前内容与执行 span 都不能无限增长。
// 分片:最近 N 轮的完整过程留着;更早的轮次压成首末两行——用户问了什么、agent 最后答了什么还在,
//       过程细节(工具调用、模型请求与响应)随分片走。库里的 conversation 行永久保留(状态与用量)。
// objects/:只留变更集还在引用的改前内容(还可能撤销的轮次用得上);没人引用的删掉。
// spans.jsonl:执行 span 只用于排障、没人读;mtime 早于 N 天的删掉(正在写的那份与归档一样算)。
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { STATE_DIR } from '@motionshot/protocol'
import { writeAtomic } from './files.js'
import { isSpanFile } from './otel.js'
import { readLine, shardFile, shardRounds, warnUnknownLine } from './shards.js'

const OBJECTS_DIR = `${STATE_DIR}/objects`
/** 分片保留最近多少轮的完整过程 */
const DEFAULT_KEEP_ROUNDS = 20
/** span 保留多少天 */
const DEFAULT_SPAN_KEEP_DAYS = 14
/** 刚写下的改前内容先留着:另一个进程可能刚存完内容、还没来得及记进变更集(存内容与记一行只隔几行代码) */
const DEFAULT_GRACE_MS = 60 * 1000
/**
 * 大对象:超过这个体积的改前内容按「最近 N 份」留。
 * 成片动辄几百 MB,每轮返修都存一份改前副本,实测一支 7 分钟的片子存了 2 × 427 MB。
 * 更早的删掉之后,撤销那一轮时那个文件找不回改前内容,会降级成「保留现在这一版」(film-workspace 的 rollback 已经这样处理)。
 */
const DEFAULT_LARGE_OBJECT_BYTES = 32 * 1024 * 1024
const DEFAULT_KEEP_LARGE = 2

/** 多大算大对象,每次调用时读环境变量;0 是不按体积裁 */
export function largeObjectBytesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOTIONSHOT_OBJECT_LARGE_MB?.trim()
  const asked = raw ? Number(raw) : Number.NaN
  return Number.isFinite(asked) && asked >= 0 ? Math.floor(asked) * 1024 * 1024 : DEFAULT_LARGE_OBJECT_BYTES
}

/** 大对象最多留最近几份,每次调用时读环境变量 */
export function keepLargeFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOTIONSHOT_OBJECT_KEEP_LARGE?.trim()
  const asked = raw ? Number(raw) : Number.NaN
  return Number.isInteger(asked) && asked >= 0 ? asked : DEFAULT_KEEP_LARGE
}

/** 分片保留多少轮:每次调用时读环境变量;没配或配错按缺省的 20 轮 */
export function keepRoundsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOTIONSHOT_CONVERSATION_KEEP_ROUNDS?.trim()
  const asked = raw ? Number(raw) : Number.NaN
  return Number.isInteger(asked) && asked >= 1 ? asked : DEFAULT_KEEP_ROUNDS
}

/**
 * 把一轮的分片压成首末两行;本来就只有两行以内就不动。返回有没有动过。
 * 读得懂的首末两行留着(用户问了什么、agent 最后答了什么);写了一半的行丢掉;
 * 认不出的行版本原样带着——只是这个程序读不懂,不该因为压缩把它丢了。
 */
function compactShard(home: string, round: number): boolean {
  const file = shardFile(home, round)
  if (!existsSync(file)) return false
  const known: string[] = []
  const unknown: string[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const read = readLine(line)
    if (read.kind === 'known') known.push(line)
    else if (read.kind === 'unknown') {
      unknown.push(line)
      warnUnknownLine(file, read.row)
    }
  }
  if (known.length <= 2) return false
  writeAtomic(file, `${[known[0]!, ...unknown, known[known.length - 1]!].join('\n')}\n`)
  return true
}

/**
 * 分片保留策略:把早于最近 keepRounds 轮的分片压成首末两行,返回压过的轮次。
 * alive 是库里还活着的轮次(从旧到新);已经撤销的轮次没人读,同样压掉。
 * running 是正在写的轮次:并行写镜头时它们可能比最近几轮都老,压掉就把还在写的对话丢了,一律不碰。
 */
export function compactShards(home: string, alive: number[], options: { keepRounds?: number; running?: number[] } = {}): number[] {
  const newest = new Set(alive.slice(-(options.keepRounds ?? keepRoundsFromEnv())))
  const busy = new Set(options.running ?? [])
  const compacted: number[] = []
  for (const round of shardRounds(home)) {
    if (newest.has(round) || busy.has(round) || !compactShard(home, round)) continue
    compacted.push(round)
  }
  return compacted
}

/**
 * objects/ 保留策略:删掉没有任何变更集行引用的改前内容,再把大对象压到最近 N 份,返回删掉的文件名。
 * 刚写下的先留着(graceMs):另一个进程可能刚存完内容、还没记进变更集,删了那一轮的撤销就只能降级。
 */
export function pruneObjects(
  home: string,
  referenced: Iterable<string>,
  options: { graceMs?: number; now?: number; largeBytes?: number; keepLarge?: number } = {},
): string[] {
  const dir = join(home, OBJECTS_DIR)
  if (!existsSync(dir)) return []
  const live = new Set(referenced)
  const cutoff = (options.now ?? Date.now()) - (options.graceMs ?? DEFAULT_GRACE_MS)
  const removed: string[] = []
  const kept: Array<{ name: string; file: string; used: number; size: number }> = []
  for (const name of readdirSync(dir)) {
    const file = join(dir, name)
    let used: number
    let size: number
    try {
      const stat = statSync(file)
      used = stat.mtimeMs
      size = stat.size
    } catch {
      continue // 列出来之后被删掉的
    }
    if (!live.has(name) && used < cutoff) {
      rmSync(file, { force: true })
      removed.push(name)
      continue
    }
    kept.push({ name, file, used, size })
  }
  const largeBytes = options.largeBytes ?? largeObjectBytesFromEnv()
  const keepLarge = options.keepLarge ?? keepLargeFromEnv()
  if (largeBytes > 0) {
    // 最近写下的排前面:越新的一轮越可能还在被撤销
    const large = kept.filter((item) => item.size >= largeBytes).sort((a, b) => b.used - a.used)
    for (const item of large.slice(keepLarge)) {
      rmSync(item.file, { force: true })
      removed.push(item.name)
    }
  }
  return removed
}

/** span 保留多少天:每次调用时读环境变量;没配或配错按缺省的 14 天 */
export function spanKeepDaysFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOTIONSHOT_SPAN_KEEP_DAYS?.trim()
  const asked = raw ? Number(raw) : Number.NaN
  return Number.isFinite(asked) && asked >= 0 ? asked : DEFAULT_SPAN_KEEP_DAYS
}

/**
 * span 的保留策略:删掉 mtime 早于 keepDays 天的 span 文件(正在写的那份与归档一样算),返回删掉的文件名。
 * 别的状态文件一个都不碰。span 是排障用的,没人读;不清理的话片子停下来很久之后还留着几十 MB 的旧 span。
 */
export function pruneSpans(home: string, options: { keepDays?: number; now?: number } = {}): string[] {
  const dir = join(home, STATE_DIR)
  if (!existsSync(dir)) return []
  const cutoff = (options.now ?? Date.now()) - (options.keepDays ?? spanKeepDaysFromEnv()) * 86_400_000
  const removed: string[] = []
  for (const name of readdirSync(dir)) {
    if (!isSpanFile(name)) continue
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

// @motionshot/agent — 分片放在哪:一轮一个文件(.state/conversation/<轮次>.jsonl)。
// 单独一个只认文件系统的模块:对话读写与保留策略都要用,不能让它们互相牵连成一圈。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { STATE_DIR } from '@motionshot/protocol'

export const CONVERSATION_DIR = `${STATE_DIR}/conversation`

/** 分片行的当前版本:写出来的每一行都带它 */
export const SHARD_LINE_VERSION = 1

export function shardFile(home: string, round: number): string {
  return join(home, CONVERSATION_DIR, `${String(round).padStart(4, '0')}.jsonl`)
}

/** 目录里现存的轮次(文件名的数字),从旧到新 */
export function shardRounds(home: string): number[] {
  const dir = join(home, CONVERSATION_DIR)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => /^\d+\.jsonl$/.test(name))
    .map((name) => Number(name.slice(0, -'.jsonl'.length)))
    .sort((a, b) => a - b)
}

/**
 * 认一认分片里的一行:
 * - known:当前版本、序号是数字,读得懂;
 * - unknown:能解析但版本认不出(或形状不对)——不读它,但原样留着;
 * - broken:空行或写了一半的行(崩在半路),没有内容可留。
 */
export type LineKind = 'known' | 'unknown' | 'broken'

export interface LineRead {
  kind: LineKind
  /** 解析出来的整行;broken 没有 */
  row: Record<string, unknown> | null
}

export function readLine(line: string): LineRead {
  if (!line.trim()) return { kind: 'broken', row: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { kind: 'broken', row: null }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'unknown', row: null }
  const row = parsed as Record<string, unknown>
  return row.v === SHARD_LINE_VERSION && typeof row.seq === 'number' ? { kind: 'known', row } : { kind: 'unknown', row }
}

const warned = new Set<string>()

/**
 * 认不出的行版本:告警一次。未知版本原样保留(压缩分片时也带着),读到它的程序只是读不懂,
 * 不该把它悄悄丢掉——换回认得这个版本的程序还能读。按文件与版本去重:读一遍分片不该刷屏。
 */
export function warnUnknownLine(file: string, row: Record<string, unknown> | null): void {
  const version = row ? String(row.v) : '?'
  const key = `${file}\u0000${version}`
  if (warned.has(key)) return
  warned.add(key)
  process.emitWarning(`${file} 里有读不懂的分片行(v=${version}):原样保留,没有读它;要读它得用认得这个版本的程序`, { code: 'MOTIONSHOT_SHARD_LINE_VERSION' })
}

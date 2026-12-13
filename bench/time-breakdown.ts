// 实测:一部片子的时间花在哪——模型往返 vs 各工具执行,以及一次回复写了几页。
// 用来决定先做哪一档提速(一步多调用 / 渲染并段并发 / patch_film / 并行写镜头),改完再跑一遍对比。
// 用法:pnpm tsx bench/time-breakdown.ts [库根=.] [工作区/片子 ...]
//   不给片子就统计库里全部;撤销过的轮次不计入,只报数量。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { libraryRoot } from '@motionshot/protocol'
import { conversationStore, libraryService, openLibraryDatabase, type ConversationRow } from '../packages/store/src/index.js'

interface Line {
  type: string
  at: string
  payload: Record<string, unknown>
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const clock = (ms: number): string => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} 分` : `${(ms / 1000).toFixed(1)} 秒`)
const pct = (part: number, total: number): string => (total > 0 ? `${Math.round((part / total) * 100)}%` : '—')

function readShard(file: string): Line[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((raw) => JSON.parse(raw) as Line)
}

function histogram(counts: number[], buckets: number[]): string {
  const parts = buckets.map((bucket) => {
    const hits = counts.filter((count) => (bucket === buckets.at(-1) ? count >= bucket : count === bucket)).length
    return `${bucket}${bucket === buckets.at(-1) ? '+' : ''} 个 ${hits} 次`
  })
  return parts.join(' · ')
}

function report(filmDir: string, rounds: ConversationRow[]): void {
  const alive = rounds.filter((row) => row.status !== 'voided')
  const voided = rounds.length - alive.length
  const byRound = new Map(alive.map((row) => [row.round, row]))
  const dir = join(filmDir, '.state/conversation')
  if (!existsSync(dir)) return console.log(`\n${filmDir}:还没有对话分片`)

  const lines: Array<Line & { round: number }> = []
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.jsonl')).sort()) {
    const round = Number(name.replace(/\.jsonl$/, ''))
    if (!byRound.has(round)) continue
    for (const line of readShard(join(dir, name))) lines.push({ ...line, round })
  }
  if (lines.length === 0) return console.log(`\n${filmDir}:没有还活着的轮次`)

  let requests = 0
  let modelMs = 0
  let maxModelMs = 0
  let toolMs = 0
  let tools = 0
  const byTool = new Map<string, { count: number; ms: number }>()
  const callsPerReply: number[] = []
  const writesPerReply: number[] = []
  /** 每次回复:耗时、当时的上下文、输出量、带不带写页面——用来看单次请求慢在哪 */
  const replies: Array<{ ms: number; chars: number; out: number; writes: number }> = []
  let pendingChars = 0
  let writeCalls = 0
  let repliesWithWrite = 0
  let firstChars = 0
  let lastChars = 0
  let maxChars = 0
  let maxTokens = 0
  const spans = new Map<number, { from: number; to: number }>()

  for (const line of lines) {
    const at = Date.parse(line.at)
    const span = spans.get(line.round)
    if (Number.isFinite(at)) spans.set(line.round, { from: Math.min(span?.from ?? at, at), to: Math.max(span?.to ?? at, at) })
    if (line.type === 'request') {
      const view = (line.payload.view ?? {}) as { chars?: unknown; tokens?: unknown }
      const chars = num(view.chars)
      pendingChars = chars
      if (firstChars === 0) firstChars = chars
      lastChars = chars
      maxChars = Math.max(maxChars, chars)
      maxTokens = Math.max(maxTokens, num(view.tokens))
    }
    if (line.type === 'response') {
      requests++
      const ms = num(line.payload.ms)
      modelMs += ms
      maxModelMs = Math.max(maxModelMs, ms)
      const calls = Array.isArray(line.payload.toolCalls) ? (line.payload.toolCalls as Array<{ function?: { name?: unknown } }>) : []
      const names = calls.map((call) => text(call.function?.name))
      const writes = names.filter((name) => name === 'write_file').length
      callsPerReply.push(calls.length)
      writesPerReply.push(writes)
      writeCalls += writes
      if (writes > 0) repliesWithWrite++
      replies.push({ ms, chars: pendingChars, out: text(line.payload.content).length + JSON.stringify(calls).length, writes })
    }
    if (line.type === 'tool') {
      tools++
      const ms = num(line.payload.ms)
      toolMs += ms
      const name = text(line.payload.name) || '(未知)'
      const row = byTool.get(name) ?? { count: 0, ms: 0 }
      byTool.set(name, { count: row.count + 1, ms: row.ms + ms })
    }
  }

  const wall = [...spans.values()].reduce((sum, span) => sum + (span.to - span.from), 0)
  const active = modelMs + toolMs
  console.log(`\n=== ${filmDir} ===`)
  console.log(`轮次 ${alive.length} 个(另有 ${voided} 个已撤销不计) · 事件 ${lines.length} 条 · 轮内墙钟 ${clock(wall)} · 活跃 ${clock(active)}`)
  console.log(`模型请求 ${requests} 次 · 共 ${clock(modelMs)}(占活跃 ${pct(modelMs, active)},平均 ${clock(modelMs / Math.max(1, requests))},最长 ${clock(maxModelMs)})`)
  console.log(`工具调用 ${tools} 次 · 共 ${clock(toolMs)}(占活跃 ${pct(toolMs, active)})`)
  console.log(`上下文:首 ${firstChars} 字 → 末 ${lastChars} 字,最大 ${maxChars} 字${maxTokens > 0 ? `(${maxTokens} token)` : ''}`)
  console.log(`每次回复带的调用:${histogram(callsPerReply, [0, 1, 2, 3])}`)
  console.log(`每次回复写的页面:${histogram(writesPerReply, [0, 1, 2, 3])}`)
  console.log(`写页面 ${writeCalls} 次,分布在 ${repliesWithWrite} 次回复里(平均每次带写的回复 ${(writeCalls / Math.max(1, repliesWithWrite)).toFixed(2)} 页)`)
  const packed = Math.ceil(writeCalls / 4)
  if (repliesWithWrite > packed) console.log(`  → 若每次带 4 页,带写的回复可从 ${repliesWithWrite} 次降到约 ${packed} 次(少 ${repliesWithWrite - packed} 次往返)`)

  const avg = (rows: Array<{ ms: number }>): string => (rows.length > 0 ? clock(rows.reduce((sum, row) => sum + row.ms, 0) / rows.length) : '—')
  const groups: Array<[string, Array<{ ms: number }>]> = [
    ['上下文 < 50K 字', replies.filter((row) => row.chars < 50_000)],
    ['上下文 50K–150K', replies.filter((row) => row.chars >= 50_000 && row.chars < 150_000)],
    ['上下文 ≥ 150K', replies.filter((row) => row.chars >= 150_000)],
    ['输出 < 2K 字', replies.filter((row) => row.out < 2_000)],
    ['输出 2K–8K', replies.filter((row) => row.out >= 2_000 && row.out < 8_000)],
    ['输出 ≥ 8K', replies.filter((row) => row.out >= 8_000)],
  ]
  console.log('单次请求耗时与什么有关:')
  for (const [label, rows] of groups) console.log(`  ${label.padEnd(16)} ${String(rows.length).padStart(4)} 次 · 平均 ${avg(rows).padStart(8)}`)
  const writing = replies.filter((row) => row.writes > 0)
  const reading = replies.filter((row) => row.writes === 0)
  console.log(`  带写页面的回复 ${writing.length} 次 · 平均 ${avg(writing)};不写的 ${reading.length} 次 · 平均 ${avg(reading)}`)

  const rows = [...byTool.entries()].sort((a, b) => b[1].ms - a[1].ms)
  console.log('工具耗时(按总时长):')
  for (const [name, row] of rows.slice(0, 8)) {
    console.log(`  ${name.padEnd(18)} ${String(row.count).padStart(4)} 次 · ${clock(row.ms).padStart(8)} · 平均 ${clock(row.ms / row.count).padStart(8)} · 占活跃 ${pct(row.ms, active)}`)
  }
  const perRound = [...spans.entries()].sort((a, b) => a[0] - b[0])
  if (perRound.length > 1) {
    console.log('每一轮:')
    for (const [round, span] of perRound) {
      const row = byRound.get(round)!
      console.log(`  第 ${round} 轮 ${row.status.padEnd(9)} ${clock(span.to - span.from).padStart(8)} · ${row.requests} 次请求 · ${row.promptTokens + row.completionTokens} token`)
    }
  }
}

const args = process.argv.slice(2)
const rootDir = args[0] && !args[0].includes('/') ? args[0] : '.'
const wanted = new Set(args.slice(args[0] && !args[0].includes('/') ? 1 : 0).filter((item) => item.includes('/')))
const root = libraryRoot(rootDir)
const database = openLibraryDatabase(root)
const service = libraryService(root, database.driver)
const conversations = conversationStore(database.driver)
let found = 0
for (const entry of service.list()) {
  for (const film of entry.films) {
    const key = `${entry.workspace.slug}/${film.slug}`
    if (wanted.size > 0 && !wanted.has(key)) continue
    const filmDir = join(libraryRoot(rootDir), entry.workspace.slug, film.slug)
    if (!existsSync(filmDir)) continue
    found++
    report(filmDir, conversations.list({ filmId: film.id }))
  }
}
database.close()
if (found === 0) console.log(wanted.size > 0 ? `没有这些片子:${[...wanted].join('、')}` : '库里没有片子')

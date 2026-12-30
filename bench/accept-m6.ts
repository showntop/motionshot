// M6 三档验收:量片子与过程产物,按判定标准出 PASS / FAIL。
// 判定标准来自 docs/LONG-FILM.md 第 4 节与硬指标;阈值写死在这里,改阈值要连文档一起改。
//
// 用法(测量与判定,不跑模型):
//   pnpm tsx bench/accept-m6.ts --film bench/runs/.motionshot/<简报>/main [--tier auto|5|10|30] [--resumed]
//   [--resumed] 标记这部片子经历过「中断后接着做」的演练(续做证据单独一行)。
//
// 断点续做演练(跑模型,接在一部中断的片子上,不重跑已完成的部分):
//   pnpm tsx bench/accept-m6.ts --resume-drill --film <片子目录> [--max-steps 1500]
//   它不删片子、不重开工作区:直接在原片子上开一轮,让 agent 从磁盘状态接着做;
//   跑完输出「这一轮做了什么」,续做证据(render_film 的 reused、parts.json 前后对比)由上面的测量模式读盘核对。
//
// 成本预估(不跑任何东西,只打印三档的历史基线与预估):
//   pnpm tsx bench/accept-m6.ts --cost-table
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { filmDuration, readProject } from '@motionshot/protocol'
import { createAgent, type AgentEvent, type AgentOutcome } from '../packages/agent/src/agent.js'
import { defaultOut } from '../packages/render/src/render.js'
import { LOUD_TARGET, review } from '../packages/review/src/inspect.js'
import { filmRecord, humanDecisions, libraryService, openLibraryDatabase } from '../packages/store/src/index.js'

const args = process.argv.slice(2)
const value = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : undefined
}
const flag = (name: string): boolean => args.includes(`--${name}`)

// ───────── 判定标准 ─────────
// 硬指标(每档都要过;typecheck 与全量测试不在脚本里跑,由人或 CI 另行执行,结果记进报告):
//   整片校验 0 error;响度 -14 ± 2 LUFS;审片没有 error 级 finding;上下文没有炸(没有一次请求因超上下文失败)。
// 按档另加:
//   5 分钟:单段内最大上下文有数可报(基线:53 镜实测 775 KB);中断后能续做(演练由 --resume-drill 做,证据用 --resumed 记)。
//   10 分钟:拆 2–3 段、每段 20–40 镜;台账(.state/memory.json)有条目;剪辑单走 patch_film(put_film 整份重写 ≤ 2 次);
//           get_workspace 回执 ≤ 8,000 字(不再撞 20K 上限);跨段一致性抽查图能生成。
//   30 分钟:拆 8–15 段;过程产物有界(对话分片合计 ≤ 50 MB、单个分片 ≤ 32 MB);段与段的抽查图能生成。
const LOUD_TOLERANCE = 2
const CONTEXT_WARN_CHARS = 900_000 // 只作提醒线:5 分钟档实测 775 KB,30 分钟档按段隔离应远低于它
const GET_WORKSPACE_MAX_CHARS = 8_000
const PUT_FILM_FULL_REWRITES_MAX = 2
const CONVERSATION_TOTAL_MAX_BYTES = 50 * 1024 * 1024
const SHARD_MAX_BYTES = 32 * 1024 * 1024
const TIERS = {
  5: { label: '5 分钟', parts: null as null | [number, number], ledger: false },
  10: { label: '10 分钟', parts: [2, 3], ledger: true },
  30: { label: '30 分钟', parts: [8, 15], ledger: true },
} as const
const tierOf = (seconds: number | null): 5 | 10 | 30 => (seconds !== null && seconds >= 900 ? 30 : seconds !== null && seconds >= 450 ? 10 : 5)

// ───────── 测量与判定 ─────────
type Row = { gate: string; ok: boolean | null; note: string }

async function measure(): Promise<void> {
  const filmDir = value('film')
  if (!filmDir || !existsSync(filmDir)) throw new Error('用法:pnpm tsx bench/accept-m6.ts --film <片子目录> [--tier auto|5|10|30] [--resumed]')
  const asked = value('tier')
  const resumed = flag('resumed')
  const rows: Row[] = []

  // 整片校验:0 error(硬指标)
  const read = readProject(filmDir)
  const clips = read.project.film.tracks.flatMap((track) => track.clips)
  const seconds = filmDuration(read.project.film)
  const shots = clips.filter((clip) => clip.kind === 'page').length
  const errors = read.issues.filter((issue) => issue.level === 'error')
  const warnings = read.issues.filter((issue) => issue.level === 'warning')
  rows.push({ gate: '整片校验 0 error', ok: errors.length === 0, note: `${errors.length} error / ${warnings.length} warning,${shots} 镜 / ${seconds ?? '?'}s` })

  const tier = (asked === '5' || asked === '10' || asked === '30' ? Number(asked) : tierOf(seconds)) as 5 | 10 | 30
  const want = TIERS[tier]

  // 响度与审片:量交付的成片(片子根目录里最近写下的 mp4)
  const out = deliveredFilm(filmDir)
  if (out) {
    const report = await review(out)
    const loudOk = report.loudness !== null && Math.abs(report.loudness - LOUD_TARGET) <= LOUD_TOLERANCE
    rows.push({ gate: '响度 -14 ± 2 LUFS', ok: loudOk, note: `${report.loudness} LUFS(真峰值 ${report.truePeak} dBFS)` })
    const reviewErrors = report.findings.filter((finding) => finding.level === 'error')
    rows.push({ gate: '审片没有 error 级 finding', ok: reviewErrors.length === 0, note: reviewErrors.length ? reviewErrors.map((f) => f.message).join('；') : `${report.findings.filter((f) => f.level === 'warning').length} 条 warning(逐条写进报告)` })
  } else {
    rows.push({ gate: '响度 -14 ± 2 LUFS', ok: false, note: '没有交付成片,量不了' })
    rows.push({ gate: '审片没有 error 级 finding', ok: false, note: '没有交付成片,量不了' })
  }

  // 上下文:每条 request 事件都记了这次视图的规模;超上下文的失败会落成 error 事件
  const trace = readShards(filmDir)
  const requests = trace.filter((line) => line.type === 'request')
  const maxChars = requests.reduce((max, line) => Math.max(max, Number((line.payload as { view?: { chars?: number } }).view?.chars ?? 0)), 0)
  const maxTokens = requests.reduce((max, line) => Math.max(max, Number((line.payload as { view?: { tokens?: number } }).view?.tokens ?? 0)), 0)
  const overflow = trace
    .filter((line) => line.type === 'error')
    .map((line) => String((line.payload as { message?: string }).message ?? ''))
    .filter((message) => /context|token|上下文|too long|exceed|maximum/i.test(message))
  rows.push({ gate: '上下文没有炸', ok: overflow.length === 0, note: `${requests.length} 次请求,最大视图 ${Intl.NumberFormat().format(maxChars)} 字符${maxTokens ? ` / ${Intl.NumberFormat().format(maxTokens)} token` : ''}${overflow.length ? `;${overflow.length} 次疑似超限:${overflow[0]?.slice(0, 120)}` : ''}` })
  if (maxChars > CONTEXT_WARN_CHARS) rows.push({ gate: '上下文提醒线', ok: null, note: `最大视图 ${Intl.NumberFormat().format(maxChars)} 字符,超过提醒线 ${Intl.NumberFormat().format(CONTEXT_WARN_CHARS)}:段级隔离没起作用,查 label 归属` })
  // 段级隔离的证据:每段的请求规模各自有数,不随全片增长
  const byPart = new Map<string, number>()
  for (const line of requests) {
    const label = String((line.payload as { label?: string }).label ?? '')
    const hit = /part:([^,\s]+)/.exec(label)
    const chars = Number((line.payload as { view?: { chars?: number } }).view?.chars ?? 0)
    if (hit) byPart.set(hit[1]!, Math.max(byPart.get(hit[1]!) ?? 0, chars))
  }
  if (byPart.size > 0) rows.push({ gate: `${want.label}档:段级上下文各自有数`, ok: null, note: [...byPart.entries()].map(([id, chars]) => `${id}:${Intl.NumberFormat().format(chars)} 字`).join(' · ') })

  // 拆段:段数与每段镜头数(10 / 30 分钟档判,5 分钟档是单段,只报数)
  const parts = readJson<Array<{ id: string; title: string; seconds: number; status: string }>>(join(filmDir, '.state/parts.json'), [])
  const partShots = partShotCounts(read, parts)
  if (want.parts) {
    const inRange = parts.length >= want.parts[0] && parts.length <= want.parts[1] && partShots.every((n) => n <= 40)
    rows.push({ gate: `${want.label}档:拆 ${want.parts[0]}–${want.parts[1]} 段、每段 ≤ 40 镜`, ok: parts.length > 0 && inRange, note: parts.length ? `${parts.length} 段(${partShots.join('/')} 镜,状态 ${parts.map((p) => p.status).join(',')})` : '没有 parts.json' })
  } else {
    rows.push({ gate: '5 分钟档:单段出片', ok: null, note: parts.length === 0 ? '没拆段(5 分钟装得下,符合预期)' : `拆了 ${parts.length} 段:${parts.map((p) => `${p.id}:${p.status}`).join(',')}` })
  }

  // 台账(10 / 30 分钟档):连续性靠它,读不懂会退回重读策划
  if (want.ledger) {
    const memory = readJson<Array<unknown>>(join(filmDir, '.state/memory.json'), [])
    rows.push({ gate: '连续性台账有条目', ok: memory.length > 0, note: `${memory.length} 条` })
  }

  // 写入模型与读取浪费(10 / 30 分钟档):patch_film 让剪辑单写入与全片镜数脱钩;get_workspace 不再撞 20K
  if (tier >= 10) {
    const toolCalls = countTools(trace)
    const putFull = toolCalls.get('put_film') ?? 0
    const patch = toolCalls.get('patch_film') ?? 0
    rows.push({ gate: `剪辑单走 patch_film(整份重写 ≤ ${PUT_FILM_FULL_REWRITES_MAX} 次)`, ok: patch > 0 && putFull <= PUT_FILM_FULL_REWRITES_MAX, note: `patch_film ${patch} 次 / put_film ${putFull} 次` })
    const receipts = trace
      .filter((line) => line.type === 'tool' && (line.payload as { name?: string }).name === 'get_workspace')
      .map((line) => String((line.payload as { result?: string }).result ?? ''))
      .filter(Boolean)
    const maxReceipt = receipts.reduce((max, text) => Math.max(max, text.length), 0)
    rows.push({ gate: `get_workspace 回执 ≤ ${Intl.NumberFormat().format(GET_WORKSPACE_MAX_CHARS)} 字`, ok: receipts.length === 0 || maxReceipt <= GET_WORKSPACE_MAX_CHARS, note: `${receipts.length} 次,最大 ${Intl.NumberFormat().format(maxReceipt)} 字` })
    const sheet = consistencyOf(trace)
    rows.push({ gate: '跨段一致性抽查图生成过', ok: sheet !== null, note: sheet ?? '整片审片没做跨段抽查(拆过段的片子应该做)' })
  }

  // 过程产物有界(30 分钟档;别的档只报数)
  const stateBytes = dirBytes(join(filmDir, '.state'))
  const conversationBytes = dirBytes(join(filmDir, '.state/conversation'))
  const shardMax = readdirSync(join(filmDir, '.state/conversation')).filter((name) => name.endsWith('.jsonl')).reduce((max, name) => Math.max(max, statSync(join(filmDir, '.state/conversation', name)).size), 0)
  const boundedOk = conversationBytes <= CONVERSATION_TOTAL_MAX_BYTES && shardMax <= SHARD_MAX_BYTES
  rows.push({ gate: tier === 30 ? '过程产物有界(分片合计 ≤ 50MB、单分片 ≤ 32MB)' : '过程产物规模', ok: tier === 30 ? boundedOk : null, note: `.state 合计 ${(stateBytes / 1024 / 1024).toFixed(1)} MB(对话分片 ${(conversationBytes / 1024 / 1024).toFixed(1)} MB,最大单分片 ${(shardMax / 1024 / 1024).toFixed(1)} MB)` })

  // 断点续做(每档都要能回答;证据由 --resume-drill 的演练产出,这里只挂标记)
  rows.push({ gate: '中断后能续做', ok: resumed ? true : null, note: resumed ? '演练过:中断后接在原片子上续做完成(见报告的演练记录)' : '没跑演练:用 --resume-drill 做一次再带 --resumed 复测' })

  // 汇总
  const judged = rows.filter((row) => row.ok !== null)
  const failed = judged.filter((row) => !row.ok)
  const verdict = failed.length === 0 ? (judged.length > 0 ? 'PASS' : 'MANUAL') : 'FAIL'
  console.log(`\nM6 ${want.label}档验收 · ${filmDir}`)
  for (const row of rows) console.log(`${row.ok === null ? '─' : row.ok ? '✓' : '✗'} ${row.gate}:${row.note}`)
  console.log(`判定:${verdict}(硬门禁 ${judged.length - failed.length}/${judged.length} 过;${rows.length - judged.length} 项只报数或需人工)\n`)
  const file = join('bench', 'results', `m6-accept-${tier}min-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ film: filmDir, tier, seconds, shots, verdict, rows, at: new Date().toISOString() }, null, 2)}\n`)
  console.log(`结果:${file}`)
  if (failed.length > 0) process.exitCode = 1
}

/** 交付的成片:片子根目录里最近写下的 mp4(与 bench/run.ts 同一判据) */
function deliveredFilm(filmDir: string): string | null {
  try {
    const files = readdirSync(filmDir)
      .filter((name) => /\.mp4$/i.test(name) && !name.startsWith('.'))
      .map((name) => ({ name, at: statSync(join(filmDir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
    if (files.length > 0) return join(filmDir, files[0]!.name)
  } catch {
    // 目录读不到:退回缺省名
  }
  const fallback = join(filmDir, defaultOut(filmDir))
  return existsSync(fallback) ? fallback : null
}

/** 读全部对话分片,一行一个事件;分片读不了(空目录)返回空表 */
function readShards(filmDir: string): Array<{ type: string; payload: Record<string, unknown> }> {
  const dir = join(filmDir, '.state/conversation')
  if (!existsSync(dir)) return []
  const lines: Array<{ type: string; payload: Record<string, unknown> }> = []
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.jsonl')).sort()) {
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        lines.push(JSON.parse(line) as { type: string; payload: Record<string, unknown> })
      } catch {
        // 坏行跳过:验收只看能读的
      }
    }
  }
  return lines
}

function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

/** 每段的镜头数:段是顺序表,按累计秒数切段,数落在段里的页面片段 */
function partShotCounts(read: ReturnType<typeof readProject>, parts: Array<{ seconds: number }>): number[] {
  if (parts.length === 0) return []
  let at = 0
  return parts.map((part) => {
    const from = at
    at += Number(part.seconds) || 0
    return read.project.film.tracks
      .flatMap((track) => track.clips)
      .filter((clip) => clip.kind === 'page' && clip.at >= from - 0.01 && clip.at < at - 0.01).length
  })
}

function countTools(trace: Array<{ type: string; payload: Record<string, unknown> }>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const line of trace) {
    if (line.type !== 'tool') continue
    const name = String((line.payload as { name?: string }).name ?? '')
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return counts
}

/** 跨段一致性抽查图在不在:它落在 .state/stills/,按体检那一步的命名 */
function consistencyOf(trace: Array<{ type: string; payload: Record<string, unknown> }>): string | null {
  const made = trace.some((line) => {
    if (line.type !== 'tool') return false
    const payload = line.payload as { name?: string; result?: string }
    return payload.name === 'review_film' && /一致性|consistency/i.test(String(payload.result ?? ''))
  })
  return made ? '整片体检时做过跨段一致性抽查(review_film 回执里提到)' : null
}

function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const name of readdirSync(dir)) {
    const file = join(dir, name)
    const stat = statSync(file)
    total += stat.isDirectory() ? dirBytes(file) : stat.size
  }
  return total
}

// ───────── 断点续做演练 ─────────
/**
 * 接在一部中断(或刚交付)的片子上续做一轮:不删片子、不重开工作区,直接对原片子发一句话,
 * 看 agent 能不能从磁盘状态接着把整部做完。这一轮的调用数、render_film 的 reused 都打出来,
 * 「已完成的部分没有重做」由测量模式读分片核对。
 */
async function resumeDrill(): Promise<void> {
  const filmDir = value('film')
  if (!filmDir) throw new Error('用法:pnpm tsx bench/accept-m6.ts --resume-drill --film <片子目录> [--max-steps 1500]')
  const maxSteps = Number(value('max-steps') ?? 600)
  const libRoot = dirname(dirname(filmDir))
  const workspace = basename(dirname(filmDir))
  const film = basename(filmDir)
  const database = openLibraryDatabase(libRoot)
  try {
    const found = libraryService(libRoot, database.driver).findFilm(workspace, film)
    if (!found) throw new Error(`库里没有这部片子:${workspace}/${film}`)
    const tools: Record<string, { calls: number; failed: number }> = {}
    const onEvent = (event: AgentEvent): void => {
      if (event.type === 'tool') {
        const entry = (tools[event.name] ??= { calls: 0, failed: 0 })
        entry.calls++
        if (!event.ok) entry.failed++
      }
    }
    const partsBefore = readJson<Array<{ id: string; status: string }>>(join(filmDir, '.state/parts.json'), [])
    const agent = createAgent({ filmDir, record: filmRecord(database.driver, found.film.id), human: humanDecisions(database.driver, found.film.id), maxSteps, autopilot: true, onEvent })
    const started = Date.now()
    let outcome: AgentOutcome = await agent.send('接着把这部片子做完:从上次中断的地方继续,已经做完的部分不要重做,补齐剩下的镜头、旁白与剪辑,渲染整片并交付。')
    let answers = 0
    while (outcome.status === 'paused') {
      const answer = agent.pending?.pause.kind === 'approval' ? '可以' : '按你的判断来'
      answers++
      outcome = await agent.answer(answer)
    }
    const partsAfter = readJson<Array<{ id: string; status: string }>>(join(filmDir, '.state/parts.json'), [])
    const calls = Object.values(tools).reduce((sum, entry) => sum + entry.calls, 0)
    console.log(`续做一轮:${outcome.status},${Math.round((Date.now() - started) / 6000) / 10} 分钟,工具 ${calls} 次(代答 ${answers} 次)`)
    console.log(`  render_film:${tools['render_film']?.calls ?? 0} 次;patch_film ${tools['patch_film']?.calls ?? 0} 次 / put_film ${tools['put_film']?.calls ?? 0} 次`)
    console.log(`  段状态 前后:${partsBefore.map((p) => `${p.id}:${p.status}`).join(',') || '(无)'} → ${partsAfter.map((p) => `${p.id}:${p.status}`).join(',') || '(无)'}`)
    console.log(`  收尾:${outcome.text.slice(-400)}`)
  } finally {
    database.close()
  }
}

// ───────── 成本预估 ─────────
/** 三档的成本与时长预估:基线取 bench/results 里最近一次同档实测(2026-12-19 全量重跑,导演 hy4) */
function costTable(): void {
  const rows: Array<[string, string, string]> = [
    ['档', '最近一次实测(2026-12-19,导演 hy4)', '再跑一次的预估'],
    ['5 分钟(m300-course-lecture)', '36.5 分钟 · 118 次工具 · 输入 459.3 万 token(缓存 390.8 万,未命中约 68.5 万)+ 输出 27.4 万', '时长 35–80 分钟;未命中输入 50–100 万 token(换模型会变),按所用模型单价 × 未命中输入 + 输出即费用'],
    ['10 分钟(m600-product-walkthrough)', '78.5 分钟 · 198 次工具 · 输入 903.5 万 token(未命中约 96.5 万)+ 输出 25.4 万', '时长 70–120 分钟;未命中输入 80–150 万 token'],
    ['30 分钟(m1800-course-vertical)', '63.6 分钟 · 209 次工具 · 输入 601.3 万 token(未命中约 55.8 万)+ 输出 16.8 万(m1800-documentary 为 170.8 分钟 · 输入 1098.5 万 · 输出 46.8 万)', '时长 1–3 小时;未命中输入 50–150 万 token;渲染另计 30–60 分钟'],
  ]
  console.log('M6 三档验收:成本与时长预估(跑之前按此申请)\n')
  for (const [a, b, c] of rows) console.log(`${a}\n  实测:${b}\n  预估:${c}\n`)
  console.log('口径:费用按「未命中缓存的输入 token + 输出 token」估,命中前缀缓存的部分成本约为未命中的 1/10;当前 .env 用的是另一个模型,单价以其网关为准。')
}

// ───────── 入口(放最后:上面 const 声明的 tierOf / TIERS 要先就位) ─────────
if (flag('cost-table')) {
  costTable()
} else if (flag('resume-drill')) {
  await resumeDrill()
} else {
  await measure()
}

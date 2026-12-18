// 测试集:用真实模型把一条简报从开工跑到交付,再体检,结果写进 bench/results/。
//   pnpm bench --list                      列出简报
//   pnpm bench --brief s30-knowledge-card  跑一条
//   pnpm bench --all                       全跑(30 分钟的简报会跑很久)
//   pnpm bench --rescore                   给 bench/results 里已有的结果补体检与评分(成片还在 bench/runs 里,不重跑)
// 需要 .env 里的 MOTIONSHOT_LLM_KEY 与 MOTIONSHOT_LLM_MODEL;能力(旁白、图片)按环境变量可用性降级。
// 提问与门禁由脚本代答:提问回「按你的判断来」,门禁回「可以」。这不代表用户,只用来量流程是否走得通。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { filmDuration, libraryRoot, readProject } from '@motionshot/protocol'
import { createAgent, type AgentEvent, type AgentOutcome } from '../packages/agent/src/agent.js'
import { currencyFromEnv, estimateCost, pricesFromEnv, reviewLlmFromEnv, visionMessage, type LLM } from '../packages/agent/src/index.js'
import { defaultOut } from '../packages/render/src/render.js'
import { contactSheet, review } from '../packages/review/src/inspect.js'
import { libraryService, openLibraryDatabase, conversationStore, filmRecord, humanDecisions, type LibraryService, type SqlDriver } from '../packages/store/src/index.js'

interface Brief {
  id: string
  title: string
  description: string
  intent?: string
  goals?: string[]
  audience?: string
  platform?: string
  style?: string
  say: string
  expect: { seconds: number; orientation: 'landscape' | 'portrait'; voice: boolean; music: boolean; parts?: boolean }
}

const here = import.meta.dirname
const briefsDir = join(here, 'briefs')
const args = process.argv.slice(2)
const flag = (name: string): boolean => args.includes(`--${name}`)
const value = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : undefined
}

function loadBriefs(): Brief[] {
  return readdirSync(briefsDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(briefsDir, name), 'utf8')) as Brief)
}

/**
 * 交付的成片:agent 可以起中文名,不能只按目录名找(实测有片子交付的是「一张会动的画布.mp4」)。
 * 取片子根目录里最近写下的 mp4;没有就退回缺省名,再没有就是 null(这一轮没出成片)。
 */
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

/** 评分模型的名字:记进结果里,同一个 rubric、同一个评分模型才可比 */
const scorerModelOf = (scorer: LLM): string | null => (scorer as unknown as { model?: string }).model ?? null

/** 用评分模型按 rubric 打分:给它策划、实测与联系表;读不出分数就带原因 */
async function scoreFilm(scorer: LLM, filmDir: string, out: string, report: Awaited<ReturnType<typeof review>>): Promise<Record<string, unknown>> {
  let sheet = ''
  try {
    sheet = await contactSheet(out)
    const rubric = readFileSync(join(here, 'rubric.md'), 'utf8')
    const treatmentFile = join(filmDir, 'treatment.md')
    const treatment = existsSync(treatmentFile) ? readFileSync(treatmentFile, 'utf8').slice(0, 6000) : '(没有策划)'
    const findings = report.findings.map((finding) => `- [${finding.level}] ${finding.message}`).join('\n') || '(无)'
    const reply = await scorer.chat({
      messages: [
        { role: 'system', content: rubric },
        visionMessage(`## 策划\n${treatment}\n\n## 实测\n时长 ${report.duration.toFixed(2)} 秒\n${findings}\n\n## 联系表\n见下图,每格约一秒一帧。`, [`data:image/png;base64,${readFileSync(sheet).toString('base64')}`]),
      ],
      tools: [],
    })
    return { ...parseScore(typeof reply.content === 'string' ? reply.content : ''), model: scorerModelOf(scorer) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), model: scorerModelOf(scorer) }
  } finally {
    if (sheet) rmSync(sheet, { force: true })
  }
}

/**
 * 给已经跑出来的结果补体检与评分:成片还在 bench/runs 里,不重跑整条简报
 * (重跑一条要十几分钟到几十分钟、几十万 token;评分只是换一个模型看一遍成片)。
 */
async function rescore(root: string): Promise<void> {
  const scorer = reviewLlmFromEnv()
  if (!scorer) throw new Error('没配 MOTIONSHOT_LLM_REVIEW_MODEL:评分模型必须与导演不是同一个')
  const resultsDir = join(here, 'results')
  for (const name of readdirSync(resultsDir).filter((file) => file.endsWith('.json')).sort()) {
    const file = join(resultsDir, name)
    const result = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const id = typeof result.id === 'string' ? result.id : ''
    const filmDir = join(root, id, 'main')
    const out = id ? deliveredFilm(filmDir) : null
    if (!out) {
      console.log(`跳过 ${name}:找不到成片(${filmDir})`)
      continue
    }
    const report = await review(out)
    result.out = {
      megabytes: Math.round((statSync(out).size / 1024 / 1024) * 10) / 10,
      duration: Math.round(report.duration * 100) / 100,
      loudness: report.loudness,
      findings: report.findings,
    }
    result.score = await scoreFilm(scorer, filmDir, out, report)
    result.rescoredAt = new Date().toISOString()
    writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`)
    console.log(`补评 ${id}:${JSON.stringify(result.score).slice(0, 260)}`)
  }
}

async function runBrief(brief: Brief, library: LibraryService, driver: SqlDriver, maxSteps: number): Promise<Record<string, unknown>> {
  const workspace = brief.id
  // 重跑同一条简报:上一次的片子连同库里的行一起清掉
  if (library.findWorkspace(workspace) || existsSync(join(library.root, workspace))) library.deleteWorkspace(workspace)
  library.createWorkspace({ name: workspace, info: { title: brief.title, description: brief.description } })
  const film = library.createFilm({ workspace, name: 'main', options: { label: brief.title } })
  const filmDir = join(library.root, workspace, film.slug)

  const tools: Record<string, { calls: number; failed: number }> = {}
  let steps = 0
  const onEvent = (event: AgentEvent): void => {
    if (event.type === 'tool') {
      const entry = (tools[event.name] ??= { calls: 0, failed: 0 })
      entry.calls++
      if (!event.ok) entry.failed++
      steps++
    }
  }

  const started = Date.now()
  // 托管:提问、候选与门禁都由 agent 自己答复;下面的循环只是兜底(托管答到上限时还会停下来)
  const agent = createAgent({ filmDir, record: filmRecord(driver, film.id), human: humanDecisions(driver, film.id), maxSteps, autopilot: true, onEvent })
  let outcome: AgentOutcome = await agent.send(brief.say)
  const answers: string[] = []
  while (outcome.status === 'paused') {
    const answer = agent.pending?.pause.kind === 'approval' ? '可以' : '按你的判断来,事实只用简报里给的'
    answers.push(`${agent.pending?.pause.kind}:${answer}`)
    outcome = await agent.answer(answer)
  }
  const minutes = Math.round((Date.now() - started) / 6000) / 10

  const read = readProject(filmDir)
  const out = deliveredFilm(filmDir)
  const clips = read.project.film.tracks.flatMap((track) => track.clips)
  const hasVoice = clips.some((clip) => clip.kind === 'audio' && clip.shot)
  const hasMusic = clips.some((clip) => clip.kind === 'audio' && !clip.shot)
  const seconds = filmDuration(read.project.film)
  const orientation = read.project.film.width >= read.project.film.height ? 'landscape' : 'portrait'
  const tolerance = Math.max(2, brief.expect.seconds * 0.15)

  const result: Record<string, unknown> = {
    id: brief.id,
    at: new Date().toISOString(),
    status: outcome.status,
    minutes,
    toolCalls: steps,
    tools,
    autoAnswers: answers.length,
    film: {
      shots: clips.filter((clip) => clip.kind === 'page').length,
      seconds,
      orientation,
      hasVoice,
      hasMusic,
      errors: read.issues.filter((issue) => issue.level === 'error').length,
      warnings: read.issues.filter((issue) => issue.level === 'warning').length,
    },
    checks: {
      duration: seconds !== null && Math.abs(seconds - brief.expect.seconds) <= tolerance,
      orientation: orientation === brief.expect.orientation,
      voice: hasVoice === brief.expect.voice,
      music: hasMusic === brief.expect.music,
    },
    text: outcome.text.slice(-1500),
  }
  // 用量与成本:库里按轮记的 token,按价格表估费用(没配价格就只报 token,不编费用)
  const rows = conversationStore(driver)
    .list({ filmId: film.id })
    .filter((row) => row.status !== 'voided')
  const usage = rows.reduce(
    (sum, row) => ({
      requests: sum.requests + row.requests,
      promptTokens: sum.promptTokens + row.promptTokens,
      completionTokens: sum.completionTokens + row.completionTokens,
      cachedTokens: sum.cachedTokens + row.cachedTokens,
      elapsedMs: sum.elapsedMs + row.elapsedMs,
    }),
    { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, elapsedMs: 0 },
  )
  const prices = pricesFromEnv()
  const cost = estimateCost(usage, rows.at(-1)?.model ?? null, prices, currencyFromEnv())
  result.usage = { ...usage, model: rows.at(-1)?.model ?? null }
  result.cost = { ...cost, priced: Object.keys(prices).length > 0 }
  if (out) {
    const report = await review(out)
    result.out = {
      megabytes: Math.round((statSync(out).size / 1024 / 1024) * 10) / 10,
      duration: Math.round(report.duration * 100) / 100,
      loudness: report.loudness,
      findings: report.findings,
    }
    // 质量分:换一个模型按 rubric 打分(评分提示与阈值在 bench/rubric.md);没配就只留数字
    const scorer = reviewLlmFromEnv()
    result.score = scorer
      ? await scoreFilm(scorer, filmDir, out, report)
      : { skipped: '没配 MOTIONSHOT_LLM_REVIEW_MODEL:评分模型必须与导演不是同一个,这一轮只有数字' }
  } else {
    result.out = null
  }
  return result
}

/** 从评分回复里取出五项分数:每项 0–5 的整数,0 是弃权;读不出来就带原因 */
function parseScore(text: string): Record<string, unknown> {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return { error: '评分回复里没有 JSON', raw: text.slice(0, 300) }
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
  } catch (error) {
    return { error: `评分回复不是合法 JSON:${error instanceof Error ? error.message : String(error)}`, raw: text.slice(0, 300) }
  }
  const dims = ['hook', 'clarity', 'pacing', 'consistency', 'motion'] as const
  const score: Record<string, unknown> = {}
  for (const dim of dims) {
    const value = parsed[dim]
    score[dim] = typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 5 ? value : null
  }
  const total = dims.reduce((sum, dim) => sum + (typeof score[dim] === 'number' ? (score[dim] as number) : 0), 0)
  return { ...score, total, ...(typeof parsed.notes === 'string' ? { notes: parsed.notes } : {}) }
}

async function main(): Promise<void> {
  // 补评与列清单不走 createAgent(它自己会加载 .env),这里先加载一次:否则入口密钥不在环境里,评分模型解析不到
  try {
    process.loadEnvFile()
  } catch {
    // 没有 .env:用进程环境变量里的配置
  }
  const briefs = loadBriefs()
  if (flag('list')) {
    for (const brief of briefs) console.log(`${brief.id.padEnd(26)} ${String(brief.expect.seconds).padStart(5)}s  ${brief.expect.orientation.padEnd(9)} ${brief.title}`)
    return
  }
  const root = libraryRoot(value('root') ?? join(here, 'runs'))
  if (flag('rescore')) {
    await rescore(root)
    return
  }
  const maxSteps = Number(value('max-steps') ?? 400)
  const wanted = flag('all') ? briefs : briefs.filter((brief) => brief.id === value('brief'))
  if (wanted.length === 0) throw new Error('没有选中简报:用 --list 看有哪些,或 --all')
  mkdirSync(root, { recursive: true })
  mkdirSync(join(here, 'results'), { recursive: true })
  const database = openLibraryDatabase(root)
  try {
    const library = libraryService(root, database.driver)
    for (const brief of wanted) {
      console.log(`\n=== ${brief.id}(${brief.expect.seconds}s ${brief.expect.orientation})`)
      const result = await runBrief(brief, library, database.driver, maxSteps)
      const file = join(here, 'results', `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${brief.id}.json`)
      writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`)
      console.log(`状态 ${result.status} · ${result.minutes} 分钟 · 工具 ${result.toolCalls} 次 · 检查 ${JSON.stringify(result.checks)}`)
      console.log(`结果:${file}`)
    }
  } finally {
    database.close()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})

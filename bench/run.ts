// 测试集:用真实模型把一条简报从开工跑到交付,再体检,结果写进 bench/results/。
//   pnpm bench --list                      列出简报
//   pnpm bench --brief s30-knowledge-card  跑一条
//   pnpm bench --all                       全跑(30 分钟的简报会跑很久)
// 需要 .env 里的 MOTIONSHOT_LLM_KEY 与 MOTIONSHOT_LLM_MODEL;能力(旁白、图片)按环境变量可用性降级。
// 提问与门禁由脚本代答:提问回「按你的判断来」,门禁回「可以」。这不代表用户,只用来量流程是否走得通。
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { filmDuration, libraryRoot, readProject } from '@motionshot/protocol'
import { createAgent, type AgentEvent, type AgentOutcome } from '../packages/agent/src/agent.js'
import { defaultOut } from '../packages/render/src/render.js'
import { review } from '../packages/review/src/inspect.js'
import { libraryService, openLibraryDatabase, filmRecord, humanDecisions, type LibraryService, type SqlDriver } from '../packages/store/src/index.js'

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
  expect: { seconds: number; orientation: 'landscape' | 'portrait'; voice: boolean; music: boolean; chapters?: boolean }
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
  const agent = createAgent({ filmDir, record: filmRecord(driver, film.id), human: humanDecisions(driver, film.id), maxSteps, onEvent })
  let outcome: AgentOutcome = await agent.send(brief.say)
  const answers: string[] = []
  while (outcome.status === 'paused') {
    const answer = agent.pending?.pause.kind === 'approval' ? '可以' : '按你的判断来,事实只用简报里给的'
    answers.push(`${agent.pending?.pause.kind}:${answer}`)
    outcome = await agent.answer(answer)
  }
  const minutes = Math.round((Date.now() - started) / 6000) / 10

  const read = readProject(filmDir)
  const out = join(filmDir, defaultOut(filmDir))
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
    draft: outcome.draft ?? null,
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
  if (existsSync(out)) {
    const report = await review(out)
    result.out = {
      megabytes: Math.round((statSync(out).size / 1024 / 1024) * 10) / 10,
      duration: Math.round(report.duration * 100) / 100,
      loudness: report.loudness,
      findings: report.findings,
    }
  } else {
    result.out = null
  }
  return result
}

async function main(): Promise<void> {
  const briefs = loadBriefs()
  if (flag('list')) {
    for (const brief of briefs) console.log(`${brief.id.padEnd(26)} ${String(brief.expect.seconds).padStart(5)}s  ${brief.expect.orientation.padEnd(9)} ${brief.title}`)
    return
  }
  const root = libraryRoot(value('root') ?? join(here, 'runs'))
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

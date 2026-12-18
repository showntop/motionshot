// @motionshot/agent — 命令行:用一句话让 agent 从简报开始做片。
//   pnpm agent --brief "做一个 15 秒竖屏介绍,主题是代码即画面" --workspace demo --film main
// 库根缺省是当前目录(库在 <当前目录>/.motionshot/);--root 可指别处。
// 工作区或片子不存在就建(片子带上一份工作区层的共享素材);之后进入交互:每输入一句返修意见就是新一轮。
// 门禁、手改与决策审计在库里:片子必须在库中(--root 指向的那个库),没有库的散文件夹做不了片。
// 每一轮的改动直接落在片子里并记进库里的变更集:做错了在界面上撤销这一轮,文件回到开工前的样子。
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCapabilities } from '@motionshot/capabilities'
import { libraryRoot, slug, type PlanShot } from '@motionshot/protocol'
import { filmRecord, humanDecisions, libraryService, openLibraryDatabase, type HumanDecisions, type LibraryRecord, type LibraryService } from '@motionshot/store'
import { createAgent, type Agent, type AgentEvent, type AgentOutcome } from './agent.js'
import { audioSources } from './audio.js'
import { runParts } from './director.js'
import { runShots } from './shots.js'
import { FilmWorkspace } from './film-workspace.js'
import { llmFromEnv } from './agent.js'
import { shotLlmFromEnv } from './providers.js'
import { qualityProfile, autoReply, type Pause } from './tools/shared.js'

interface Options {
  brief?: string
  variantOf?: string
  label?: string
  /** 用户给的库根目录(缺省当前目录);库在它的 .motionshot/ 之下,下面是"工作区/片子"两级 */
  root: string
  workspace?: string
  film?: string
  maxSteps: number
  /** 按制作段落推进长片:每段一个干净上下文 */
  parts: boolean
  /** 并行写镜头:把分镜表里的镜头分给几个写手同时写 */
  shots: boolean
  /** 并行写镜头的镜头清单(JSON 数组);不给就用片子里选定的分镜结构 */
  shotsFile?: string
  /** 几个写手同时写 */
  workers?: number
  /** 提问时自动回「按你的判断来」(无人值守) */
  autoAnswer: boolean
  /** 门禁自动批准:只给测试集用 */
  autoApprove: boolean
  /** 托管:提问、候选与门禁都由 agent 自己答复,这一轮不停;缺省开,--no-autopilot 关掉 */
  autopilot: boolean
  /** 整轮的工具调用预算;缺省读 MOTIONSHOT_BUDGET */
  budget?: number
}

const HELP = `用法:pnpm agent [--brief "一句话简报"] [--root <目录> --workspace <名> --film <名>] [--variant-of <同工作区的片子>] [--max-steps 600]
      pnpm agent --parts [--root <目录> --workspace <名> --film <名>] [--budget 400] [--auto-answer]
      pnpm agent --shots [--shots-file <shots.json>] [--workers 3] [--root <目录> --workspace <名> --film <名>] [--budget 400]
  库根缺省是当前目录(库在 <当前目录>/.motionshot/);工作区或片子不存在就建;没给工作区时缺省 --workspace untitled --film main
  --variant-of:做一部变体,剪辑单、页面、素材原样带过来,只重做你要求的部分
  --parts:长片按制作段落推进,每段一个干净上下文;跑到等用户确认的段就停
  --shots:并行写镜头,把镜头分给几个写手同时写(每人只写自己那几页);镜头清单来自 --shots-file,不给就用片子里选定的分镜结构
  --auto-answer:无人值守;提问自动回「按你的判断来」,候选方案自动挑推荐的那一版
  --auto-approve:门禁自动批准,只给测试集用
  --no-autopilot:关掉托管(缺省开:命令行里提问、候选与门禁由 agent 自己答复,一轮不停)`

function parse(argv: string[]): Options {
  const options: Options = { root: '.', maxSteps: qualityProfile().maxSteps, parts: false, shots: false, autoAnswer: false, autoApprove: false, autopilot: true }
  const take = (index: number): string => argv[index + 1] ?? ''
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ''
    if (arg === '--help' || arg === '-h') {
      console.log(HELP)
      process.exit(0)
    } else if (arg === '--brief' || arg === '-b') options.brief = take(index++)
    else if (arg === '--root' || arg === '-r') options.root = take(index++)
    else if (arg === '--workspace' || arg === '-w') options.workspace = take(index++)
    else if (arg === '--film' || arg === '-f') options.film = take(index++)
    else if (arg === '--variant-of') options.variantOf = take(index++)
    else if (arg === '--label') options.label = take(index++)
    else if (arg === '--max-steps') options.maxSteps = Number(take(index++)) || qualityProfile().maxSteps
    else if (arg === '--budget') options.budget = Number(take(index++)) || undefined
    else if (arg === '--workers') options.workers = Number(take(index++)) || undefined
    else if (arg === '--shots-file') options.shotsFile = take(index++)
    else if (arg === '--parts') options.parts = true
    else if (arg === '--shots') options.shots = true
    else if (arg === '--auto-answer') options.autoAnswer = true
    else if (arg === '--auto-approve') options.autoApprove = true
    else if (arg === '--no-autopilot') options.autopilot = false
    else if (!arg.startsWith('-') && !options.brief) options.brief = arg
  }
  return options
}

/** 定位要做的片子:在库里找"工作区/片子",不存在就建;返回片子的文件夹与它在库里的那一行 */
function locate(options: Options, library: LibraryService): { dir: string; filmId: string } {
  const workspace = slug(options.workspace ?? '', 'untitled')
  const film = slug(options.film ?? '', 'main')
  if (options.variantOf) {
    if (!library.findFilm(workspace, options.variantOf)) throw new Error(`找不到要复用的片子:${workspace}/${options.variantOf}`)
    library.createFilm({ workspace, name: film, options: { variantOf: options.variantOf, label: options.label ?? film } })
  } else if (!library.findFilm(workspace, film)) {
    // 工作区或片子不存在就建;新片子自动带上一份工作区层的共享素材
    if (!library.findWorkspace(workspace)) library.createWorkspace({ name: workspace })
    library.createFilm({ workspace, name: film })
  }
  const found = library.findFilm(workspace, film)
  if (!found) throw new Error(`找不到片子:${workspace}/${film}`)
  return { dir: join(library.root, workspace, film), filmId: found.film.id }
}

function showPause(pause: { question: string; options?: string[] }): void {
  console.log(`\n需要你的答复:${pause.question}`)
  for (const [index, option] of (pause.options ?? []).entries()) console.log(`  ${index + 1}. ${option}`)
}

/**
 * 无人值守时替用户回一句:问题回「按你的判断来」,候选方案挑推荐的那一版,
 * 门禁只在 --auto-approve 时批准。回不了就返回 null,交给读终端或停下来。
 */
function autoReplyFor(pause: Pause, options: Options): { text: string; choice?: string } | null {
  if (pause.kind === 'approval') return options.autoApprove ? { text: '可以', choice: 'approve' } : null
  if (!options.autoAnswer) return null
  return autoReply(pause)
}

function onEvent(event: AgentEvent): void {
  if (event.type === 'assistant' && event.text.trim()) console.log(`\n${event.text.trim()}`)
  else if (event.type === 'tool') console.log(`  · ${event.name} ${event.ok ? '' : '✗ '}${event.note ?? event.detail.slice(0, 160)}`)
  else if (event.type === 'auto') console.log(`  · (托管替你答:${event.text})`)
  else if (event.type === 'pause') showPause(event.pause)
  else if (event.type === 'usage') {
    const u = event.usage
    console.log(`  · 本轮用量:输入 ${u.promptTokens} · 输出 ${u.completionTokens} · 缓存命中 ${u.cachedTokens} · 共 ${u.totalTokens} tokens · ${u.requests} 次请求 · 用时 ${(u.elapsedMs / 1000).toFixed(1)} 秒`)
  }
}

async function main(): Promise<void> {
  const options = parse(process.argv.slice(2))
  const root = libraryRoot(options.root)
  // 库:工作区与片子的行、门禁、手改与决策审计都在库里
  const database = openLibraryDatabase(root)
  try {
    const { dir, filmId } = locate(options, libraryService(root, database.driver))
    await run(options, dir, filmRecord(database.driver, filmId), humanDecisions(database.driver, filmId))
  } finally {
    database.close()
  }
}

/** 并行写镜头的镜头清单:--shots-file 给的 JSON 数组,否则用片子里选定的分镜结构(提案里挑中的那一版) */
function shotsOf(options: Options, filmDir: string, record: LibraryRecord): PlanShot[] {
  if (options.shotsFile) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(options.shotsFile, 'utf8'))
    } catch (error) {
      throw new Error(`读不了镜头清单 ${options.shotsFile}:${error instanceof Error ? error.message : String(error)}`)
    }
    const list = Array.isArray(parsed) ? parsed : (parsed as { shots?: unknown })?.shots
    if (!Array.isArray(list) || list.length === 0) throw new Error(`镜头清单要是非空数组:[{ id, title, say?, seconds? }]:${options.shotsFile}`)
    return list as PlanShot[]
  }
  const structure = new FilmWorkspace(filmDir, record).decision('treatment')?.structure
  if (!structure || structure.shots.length === 0) {
    throw new Error('这部片子还没有选定的分镜结构:先用 --brief 让 agent 出分镜并让用户选定,或用 --shots-file 给一份镜头清单')
  }
  return structure.shots
}

async function run(options: Options, filmDir: string, record: LibraryRecord, human: HumanDecisions): Promise<void> {
  if (options.shots) {
    // 并行写镜头:镜头清单来自 --shots-file,不给就用片子里选定的分镜结构
    const llm = shotLlmFromEnv() ?? llmFromEnv()
    if (!llm) throw new Error('未配置 LLM:在 .env 里填 MOTIONSHOT_LLM_KEY 与 MOTIONSHOT_LLM_MODEL(任意 OpenAI 兼容接口)')
    const shots = shotsOf(options, filmDir, record)
    console.log(`片子:${filmDir};并行写 ${shots.length} 个镜头`)
    const result = await runShots({
      filmDir,
      shots,
      record,
      llm,
      capabilities: createCapabilities({ audioSources: audioSources() }),
      maxSteps: options.maxSteps,
      ...(options.workers ? { workers: options.workers } : {}),
      ...(options.budget ? { budget: options.budget } : {}),
      onEvent: (worker, event) => {
        if (event.type === 'tool') console.log(`  · [${worker.shots.join('、')}] ${event.name} ${event.ok ? '' : '✗ '}${event.note ?? event.detail.slice(0, 160)}`)
      },
    })
    for (const worker of result.workers) {
      console.log(`  写手 ${worker.key}(${worker.shots.join('、')}):${worker.status}${worker.error ? ` —— ${worker.error}` : ''}`)
      if (worker.text?.trim()) console.log(`    ${worker.text.trim().replace(/\n+/g, ' ')}`)
    }
    console.log(`工具调用 ${result.used}/${result.budget}`)
    if (result.missing.length > 0) {
      console.error(`这些镜头还没有页面:${result.missing.join('、')}(再跑一次 --shots,或让 agent 补写)`)
      process.exitCode = 1
    }
    return
  }
  if (options.parts) {
    // 按制作段落推进:每段一个干净上下文,跑到等用户确认的段就停;批准永远由用户给
    const llm = llmFromEnv()
    if (!llm) throw new Error('未配置 LLM:在 .env 里填 MOTIONSHOT_LLM_KEY 与 MOTIONSHOT_LLM_MODEL(任意 OpenAI 兼容接口)')
    console.log(`片子:${filmDir}`)
    const result = await runParts({
      filmDir,
      record,
      human,
      llm,
      capabilities: createCapabilities({ audioSources: audioSources() }),
      maxSteps: options.maxSteps,
      ...(options.budget ? { budget: options.budget } : {}),
      autoAnswer: options.autoAnswer,
      autoApprove: options.autoApprove,
      autopilot: options.autopilot,
      onEvent: (_part, event) => onEvent(event),
    })
    for (const run of result.parts) console.log(`  ${run.id} 《${run.title}》:${run.status}`)
    console.log(`工具调用 ${result.used}/${result.budget}${result.stopped ? `;停下:${result.stopped}` : ''}`)
    return
  }
  let agent: Agent
  try {
    agent = createAgent({ filmDir, record, human, maxSteps: options.maxSteps, autopilot: options.autopilot, onEvent })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
    return
  }
  console.log(`片子:${agent.workspace.home}`)
  if (options.autopilot) console.log('托管已开:提问、候选与门禁由 agent 自己答复(--no-autopilot 关掉)')
  // 后台跑没有终端:readline 一问就崩,只能在挂起处停下,不能替用户拿主意
  const interactive = Boolean(process.stdin.isTTY)
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null
  const ask = (prompt: string): Promise<string> =>
    new Promise((done) => (rl ? rl.question(prompt, (line) => done(line.trim())) : done('')))

  // 一轮:先答复挂起的问题,再跑完这一轮,直到模型给出最终答复
  const settle = async (outcome: AgentOutcome): Promise<void> => {
    let current = outcome
    while (current.status === 'paused' && current.pause) {
      const reply = autoReplyFor(current.pause, options)
      if (reply) {
        console.log(`\n(无人值守,替你回:${reply.text})`)
        current = await agent.answer(reply.text, reply.choice)
        continue
      }
      if (!rl) {
        console.log(`\n(无人值守,停在需要你答复的地方:${current.pause.question})`)
        process.exitCode = 1
        return
      }
      current = await agent.answer(await ask('> '))
    }
    if (current.status === 'done') {
      if (current.text.trim()) console.log(`\n${current.text.trim()}`)
    } else console.log(`\n(轮次用尽:${current.text})`)
  }

  if (options.brief) await settle(await agent.send(options.brief))
  if (!rl) return
  for (;;) {
    const line = await ask('\n返修意见(或 exit):')
    if (line === 'exit' || line === '退出') break
    if (!line) continue
    await settle(agent.pending ? await agent.answer(line) : await agent.send(line))
  }
  rl.close()
}

main().catch((error: unknown) => {
  // 配置问题给人看一句话就够;其余的留下堆栈
  const message = error instanceof Error ? error.message : String(error)
  console.error(/未配置|找不到|不存在|已经有/.test(message) ? message : (error instanceof Error ? error.stack ?? message : message))
  process.exitCode = 1
})

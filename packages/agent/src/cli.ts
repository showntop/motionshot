// @motionshot/agent — 命令行:用一句话让 agent 从简报开始做片。
//   pnpm agent --brief "做一个 15 秒竖屏介绍,主题是代码即画面" --root films --workspace demo --film main
// 工作区或片子不存在就建(片子带上一份工作区层的共享素材);之后进入交互:每输入一句返修意见就是新一轮。
// 门禁、手改与决策审计在库里:片子必须在库中(--root 指向的那个库),没有库的散文件夹做不了片。
// 返修的改动先落在草稿里,agent 交付且片子合规才合并;没合并就退出时草稿保留,下次开工前丢掉。
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { createCapabilities } from '@motionshot/capabilities'
import { libraryRoot, slug } from '@motionshot/protocol'
import { filmRecord, humanDecisions, libraryService, openLibraryDatabase, type HumanDecisions, type LibraryRecord, type LibraryService } from '@motionshot/store'
import { createAgent, type Agent, type AgentEvent, type AgentOutcome } from './agent.js'
import { audioSources } from './audio.js'
import { runChapters } from './director.js'
import { llmFromEnv } from './agent.js'
import { qualityProfile, autoReply, type Pause } from './tools/shared.js'

interface Options {
  brief?: string
  variantOf?: string
  label?: string
  /** 用户给的库根目录(缺省 ./films);库在它的 .motionshot/ 之下,下面是"工作区/片子"两级 */
  root: string
  workspace?: string
  film?: string
  maxSteps: number
  /** 按章推进长片:每章一个干净上下文 */
  chapters: boolean
  /** 提问时自动回「按你的判断来」(无人值守) */
  autoAnswer: boolean
  /** 门禁自动批准:只给测试集用 */
  autoApprove: boolean
  /** 整轮的工具调用预算;缺省读 MOTIONSHOT_BUDGET */
  budget?: number
}

const HELP = `用法:pnpm agent [--brief "一句话简报"] [--root films --workspace <名> --film <名>] [--variant-of <同工作区的片子>] [--max-steps 600]
      pnpm agent --chapters [--root films --workspace <名> --film <名>] [--budget 400] [--auto-answer]
  工作区或片子不存在就建;没给工作区时缺省 --workspace untitled --film main
  --variant-of:做一部变体,剪辑单、页面、素材原样带过来,只重做你要求的部分
  --chapters:长片按章推进,每章一个干净上下文;跑到等用户确认的章就停
  --auto-answer:无人值守;提问自动回「按你的判断来」,候选方案自动挑推荐的那一版
  --auto-approve:门禁自动批准,只给测试集用`

function parse(argv: string[]): Options {
  const options: Options = { root: 'films', maxSteps: qualityProfile().maxSteps, chapters: false, autoAnswer: false, autoApprove: false }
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
    else if (arg === '--chapters') options.chapters = true
    else if (arg === '--auto-answer') options.autoAnswer = true
    else if (arg === '--auto-approve') options.autoApprove = true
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
  else if (event.type === 'done' && event.draft === 'committed') console.log('\n(这一轮的改动已合并进片子)');
  else if (event.type === 'done' && event.draft === 'kept') console.log('\n(这一轮的改动留在草稿里,没有合并:片子不合规。可以让我接着修,或撤销这一轮)');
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

async function run(options: Options, filmDir: string, record: LibraryRecord, human: HumanDecisions): Promise<void> {
  if (options.chapters) {
    // 按章推进:每章一个干净上下文,跑到等用户确认的章就停;批准永远由用户给
    const llm = llmFromEnv()
    if (!llm) throw new Error('未配置 LLM:在 .env 里填 MOTIONSHOT_LLM_KEY 与 MOTIONSHOT_LLM_MODEL(任意 OpenAI 兼容接口)')
    console.log(`片子:${filmDir}`)
    const result = await runChapters({
      filmDir,
      record,
      human,
      llm,
      capabilities: createCapabilities({ audioSources: audioSources() }),
      maxSteps: options.maxSteps,
      ...(options.budget ? { budget: options.budget } : {}),
      autoAnswer: options.autoAnswer,
      autoApprove: options.autoApprove,
      onEvent: (_chapter, event) => onEvent(event),
    })
    for (const run of result.chapters) console.log(`  ${run.id} 《${run.title}》:${run.status}`)
    console.log(`工具调用 ${result.used}/${result.budget}${result.stopped ? `;停下:${result.stopped}` : ''}`)
    return
  }
  let agent: Agent
  try {
    agent = createAgent({ filmDir, record, human, maxSteps: options.maxSteps, onEvent })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
    return
  }
  console.log(`片子:${agent.workspace.home}`)
  if (agent.workspace.inDraft) console.log('(上一轮返修没有交付完,草稿还留着:再发一句会丢掉它重新开工)')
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
    await settle(agent.pending ? await agent.answer(line) : await agent.send(line, { snapshotLabel: line.slice(0, 60) }))
  }
  rl.close()
}

main().catch((error: unknown) => {
  // 配置问题给人看一句话就够;其余的留下堆栈
  const message = error instanceof Error ? error.message : String(error)
  console.error(/未配置|找不到|不存在|已经有/.test(message) ? message : (error instanceof Error ? error.stack ?? message : message))
  process.exitCode = 1
})

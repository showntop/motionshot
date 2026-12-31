// @motionshot/agent — 长片总控:按制作段落开上下文干净的会话,一段做完再下一段。
// 进度落在 .state/parts.json,中断后从断点接着做;预算用完就停下等人。
// 门禁照旧:批准只能来自用户(autoApprove 只给测试集用)。
import type { Capabilities } from '@motionshot/capabilities'
import type { ReferenceOptions } from '@motionshot/guides'
import type { HumanDecisions, LibraryRecord } from '@motionshot/store'
import { Agent, type AgentEvent, type AgentOutcome } from './agent.js'
import { readMemory, type MemoryEntry } from './context.js'
import { costBudgetFromEnv, splitFilmBudget, type CostBudget } from './cost.js'
import type { LLM } from './llm.js'
import { FilmWorkspace, type Part } from './film-workspace.js'
import { AUTO_ANSWER, qualityProfile, tryRead } from './tools/shared.js'
import { PART_MAX_SHOTS, PART_MIN_SHOTS, partShotCounts } from './tools/parts.js'

export interface DirectorOptions {
  filmDir: string
  /** 这部片子在库里的记录 */
  record: LibraryRecord
  /** 人的决定通道:批准与选择由它写进库;不给就只能停在等确认的地方 */
  human?: HumanDecisions
  llm: LLM
  capabilities: Capabilities
  references?: ReferenceOptions
  /** 每段最多的工具轮次 */
  maxSteps?: number
  /** 整轮的工具调用预算;缺省读 MOTIONSHOT_BUDGET,再缺省 400 */
  budget?: number
  /** 成本预算:缺省读环境变量;长片按段分摊(每段一份,未用完的不结转),全片上限照旧 */
  costBudget?: CostBudget
  /** 提问时自动回「按你的判断来」(无人值守时用);缺省 false:停下来等用户 */
  autoAnswer?: boolean
  /** 门禁自动批准:只给测试集用;缺省 false,批准永远由用户给 */
  autoApprove?: boolean
  /** 托管:段落里每个挂起都由 agent 自己答复(提问、候选选择、门禁);缺省 false */
  autopilot?: boolean
  onEvent?: (part: Part, event: AgentEvent) => void
}

export interface PartRun {
  id: string
  title: string
  status: Part['status']
  outcome?: AgentOutcome
  /** 这一段最后一次替用户答的话(自动答复或自动批准) */
  answer?: string
}

export interface DirectorResult {
  parts: PartRun[]
  /** 这一轮用掉的工具调用数 */
  used: number
  budget: number
  /** 为什么停下:等用户确认、等用户答复、预算用完 */
  stopped?: string
}

export function budgetFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const asked = Number(env.MOTIONSHOT_BUDGET)
  return Number.isFinite(asked) && asked > 0 ? asked : 400
}

/**
 * 每一段的开工消息:边界与 id,加上前面几段已经定下的东西(连续性台账)。
 * 台账只提醒不门禁:读不懂或没记时,模型退回重读 treatment.md。
 * 镜头数按现有剪辑单算:超过上限就先拆段,别把一整段做成超长上下文。
 */
function partBrief(part: Part, index: number, total: number, memory: MemoryEntry[], shots: number | null): string {
  const carried =
    memory.length > 0
      ? `前面几段已经定下这些(不要改说法,不要重复已用过的手法):\n${memory.map((item) => `- [${item.kind}] ${item.text}`).join('\n')}`
      : '还没有记下任何东西:这一段结尾用 add_memory 记下新定的术语、风格锚、用过的手法、还没兑现的承诺。'
  const shotsLine =
    shots === null
      ? ''
      : shots > PART_MAX_SHOTS
        ? `\n这一段在剪辑单里已经有 ${shots} 镜,超过 ${PART_MAX_SHOTS} 镜:先用 plan_parts 把它拆成两段(每段 ${PART_MIN_SHOTS}–${PART_MAX_SHOTS} 镜,已渲过的段保留进度),再按新的段落做。`
        : `\n这一段在剪辑单里现在有 ${shots} 镜(每段 ${PART_MIN_SHOTS}–${PART_MAX_SHOTS} 镜;镜头数合适就照这个做,不够就补到分镜表要求的数)。`
  return `这是长片内部第 ${index + 1} 段《${part.title}》(共 ${total} 段,这一段约 ${Math.round(part.seconds)} 秒,id ${part.id})。${shotsLine}
${carried}
只做这一段的镜头、旁白、配乐和剪辑单片段,不要动别的段。策划全文在 treatment.md,要看再用 read_file;台账读不懂或与策划对不上时也重读它。
做完用 render_film(part="${part.id}") 渲这一段的样片自己看,再用 plan_parts(mark={ id: "${part.id}", status: "rendered" }) 记 rendered。段末把这一段新定的术语、风格锚、用过的手法、还没兑现的承诺用 add_memory 记下(每条一句话)。不要请用户确认这一段,也不要提分段。`
}

/** 从没做完的段接着做:每段一个干净上下文,已渲染的段跳过 */
export async function runParts(options: DirectorOptions): Promise<DirectorResult> {
  const workspace = new FilmWorkspace(options.filmDir, options.record)
  const budget = options.budget ?? budgetFromEnv()
  // 每段一份成本上限:段里超了只停这一段;全片上限由 agent 按库里全部轮次累计判断
  const partCostBudget = splitFilmBudget(options.costBudget ?? costBudgetFromEnv(), workspace.parts().length)
  const runs: PartRun[] = []
  /** 已经开过工的段:每段只做一次;段里重新拆出来的段另算 */
  const attempted = new Set<string>()
  let used = 0
  let stopped: string | undefined

  for (;;) {
    // 每轮重读段落表:段里重新拆了段(一段超过 40 镜要拆)也认;已渲过的段只记一笔
    const parts = workspace.parts()
    for (const part of parts) {
      if (part.status === 'rendered' && !runs.some((run) => run.id === part.id)) runs.push({ id: part.id, title: part.title, status: part.status })
    }
    const index = parts.findIndex((part) => part.status !== 'rendered' && !attempted.has(part.id))
    if (index < 0) break
    const part = parts[index]!
    attempted.add(part.id)
    if (used >= budget) {
      stopped = `预算用完(${used}/${budget}):第 ${index + 1} 段《${part.title}》没有开始`
      break
    }
    // 一段一个干净的上下文:文件与状态都在磁盘上,只清对话
    const agent = new Agent({
      llm: options.llm,
      capabilities: options.capabilities,
      workspace,
      ...(options.human ? { human: options.human } : {}),
      ...(options.references ? { references: options.references } : {}),
      maxSteps: options.maxSteps ?? qualityProfile().maxSteps,
      // 时间线日志里标出是哪一段:同一个片子按段推进时才好把日志分开看
      timelineLabel: `part:${part.id}`,
      ...(options.autopilot ? { autopilot: true } : {}),
      costBudget: partCostBudget,
      onEvent: (event) => {
        if (event.type === 'tool') used++
        options.onEvent?.(part, event)
      },
    })
    agent.reset()
    part.status = 'making'
    workspace.setParts(parts)

    // 连续性台账:这一段开工前读进来,收工后看有没有新增(只提醒不门禁)
    const memoryBefore = readMemory(workspace).entries.length
    // 这一段现有多少镜:剪辑单已经排过才算得出;超过上限就先拆段
    const read = tryRead(workspace)
    const counts = read ? partShotCounts(read.project.film, parts) : null
    let outcome = await agent.send(partBrief(part, index, parts.length, readMemory(workspace).entries, counts ? (counts[part.id] ?? 0) : null))
    let answer: string | undefined
    while (outcome.status === 'paused') {
      const pause = agent.pending?.pause
      if (pause?.kind === 'approval') {
        if (!options.autoApprove) {
          stopped = `第 ${index + 1} 段《${part.title}》在等用户确认(阶段 ${pause.stage ?? '?'})`
          break
        }
        answer = '可以'
      } else if (options.autoAnswer) {
        answer = AUTO_ANSWER
      } else {
        stopped = `第 ${index + 1} 段《${part.title}》在等用户答复:${pause?.question ?? ''}`
        break
      }
      outcome = await agent.answer(answer)
    }
    const status = workspace.parts().find((item) => item.id === part.id)?.status ?? part.status
    runs.push({ id: part.id, title: part.title, status, outcome, ...(answer ? { answer } : {}) })
    // 这一段做完了却没往台账里记东西:留一条痕,下一段开头照样读台账与策划(只提醒,不拦)
    if (readMemory(workspace).entries.length === memoryBefore) {
      workspace.appendDecision({
        category: 'agent',
        subject: '连续性台账',
        choice: `第 ${index + 1} 段《${part.title}》没有新增记忆`,
        reason: '台账只提醒不门禁:下一段开头仍会读台账,读不懂就退回 treatment.md',
      })
    }
    // 这一段做完片子还不合规:下一段不开始(带着坏片子往下做,后面的段只会跟着错)
    const errors = workspace.errors()
    if (errors.length > 0) {
      if (!stopped) {
        stopped =
          `第 ${index + 1} 段《${part.title}》做完后片子不合规,下一段不会开始。修好或撤销这一轮再继续。\n` +
          errors.map((issue) => `- ${issue.message}`).join('\n')
      }
      break
    }
    if (stopped) break
    if (used >= budget) {
      stopped = `预算用完(${used}/${budget})`
      break
    }
  }
  return { parts: runs, used, budget, ...(stopped ? { stopped } : {}) }
}

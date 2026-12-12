// @motionshot/agent — 长片总控:按章开上下文干净的会话,一章做完再下一章。
// 进度落在 .state/chapters.json,中断后从断点接着做;预算用完就停下等人。
// 门禁照旧:批准只能来自用户(autoApprove 只给测试集用)。
import type { Capabilities } from '@motionshot/capabilities'
import type { ReferenceOptions } from '@motionshot/guides'
import type { HumanDecisions, LibraryRecord } from '@motionshot/store'
import { Agent, type AgentEvent, type AgentOutcome } from './agent.js'
import type { LLM } from './llm.js'
import { FilmWorkspace, type Chapter } from './film-workspace.js'
import { AUTO_ANSWER, qualityProfile } from './tools/shared.js'

export interface DirectorOptions {
  filmDir: string
  /** 这部片子在库里的记录 */
  record: LibraryRecord
  /** 人的决定通道:批准与选择由它写进库;不给就只能停在等确认的地方 */
  human?: HumanDecisions
  llm: LLM
  capabilities: Capabilities
  references?: ReferenceOptions
  /** 每章最多的工具轮次 */
  maxSteps?: number
  /** 整轮的工具调用预算;缺省读 MOTIONSHOT_BUDGET,再缺省 400 */
  budget?: number
  /** 提问时自动回「按你的判断来」(无人值守时用);缺省 false:停下来等用户 */
  autoAnswer?: boolean
  /** 门禁自动批准:只给测试集用;缺省 false,批准永远由用户给 */
  autoApprove?: boolean
  /** 托管:章节里每个挂起都由 agent 自己答复(提问、候选选择、门禁);缺省 false */
  autopilot?: boolean
  onEvent?: (chapter: Chapter, event: AgentEvent) => void
}

export interface ChapterRun {
  id: string
  title: string
  status: Chapter['status']
  outcome?: AgentOutcome
  /** 这一章最后一次替用户答的话(自动答复或自动批准) */
  answer?: string
}

export interface DirectorResult {
  chapters: ChapterRun[]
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

function chapterBrief(chapter: Chapter, index: number, total: number): string {
  return `这是长片内部第 ${index + 1} 段《${chapter.title}》(共 ${total} 段,这一段约 ${Math.round(chapter.seconds)} 秒,id ${chapter.id})。
第一条消息里如果有已有记忆,那就是前面定下的称呼、手法和承诺:不要改说法,不要重复已用手法。只做这一段的镜头、旁白、配乐和剪辑单片段,不要动别的段。策划全文在 treatment.md,要看再用 read_file。
做完用 render_film(chapter="${chapter.id}") 渲这一段的样片自己看,再用 mark_chapter 记 rendered。章末把新定的术语、用过的手法、还没兑现的承诺用 add_memory 记下。不要请用户确认这一段,也不要提分章。`
}

/** 从没做完的章接着做:每章一个干净上下文,已确认或已渲染的章跳过 */
export async function runChapters(options: DirectorOptions): Promise<DirectorResult> {
  const workspace = new FilmWorkspace(options.filmDir, options.record)
  const chapters = workspace.chapters()
  const budget = options.budget ?? budgetFromEnv()
  const runs: ChapterRun[] = []
  let used = 0
  let stopped: string | undefined

  for (const [index, chapter] of chapters.entries()) {
    if (chapter.status === 'approved' || chapter.status === 'rendered') {
      runs.push({ id: chapter.id, title: chapter.title, status: chapter.status })
      continue
    }
    if (used >= budget) {
      stopped = `预算用完(${used}/${budget}):第 ${index + 1} 章《${chapter.title}》没有开始`
      break
    }
    // 一章一个干净的上下文:文件与状态都在磁盘上,只清对话
    const agent = new Agent({
      llm: options.llm,
      capabilities: options.capabilities,
      workspace,
      ...(options.human ? { human: options.human } : {}),
      ...(options.references ? { references: options.references } : {}),
      maxSteps: options.maxSteps ?? qualityProfile().maxSteps,
      // 上一章停在半路的草稿就是这一章要接着修的,不能丢
      continueDraft: true,
      // 时间线日志里标出是哪一章:同一个片子按章推进时才好把日志分开看
      timelineLabel: `chapter:${chapter.id}`,
      ...(options.autopilot ? { autopilot: true } : {}),
      onEvent: (event) => {
        if (event.type === 'tool') used++
        options.onEvent?.(chapter, event)
      },
    })
    agent.reset()
    chapter.status = 'making'
    workspace.setChapters(chapters)

    let outcome = await agent.send(chapterBrief(chapter, index, chapters.length))
    let answer: string | undefined
    while (outcome.status === 'paused') {
      const pause = agent.pending?.pause
      if (pause?.kind === 'approval') {
        if (!options.autoApprove) {
          stopped = `第 ${index + 1} 章《${chapter.title}》在等用户确认(阶段 ${pause.stage ?? '?'})`
          break
        }
        answer = '可以'
      } else if (options.autoAnswer) {
        answer = AUTO_ANSWER
      } else {
        stopped = `第 ${index + 1} 章《${chapter.title}》在等用户答复:${pause?.question ?? ''}`
        break
      }
      outcome = await agent.answer(answer)
    }
    const status = workspace.chapters().find((item) => item.id === chapter.id)?.status ?? chapter.status
    runs.push({ id: chapter.id, title: chapter.title, status, outcome, ...(answer ? { answer } : {}) })
    // 这一章的草稿要么合并,要么带着它停下:不能带着未合并的改动进入下一章
    // (下一章开工时 agent 会把上一轮没交付的草稿丢掉,那就等于静默丢了一整章的工作)
    if (workspace.inDraft) {
      const errors = workspace.errors()
      if (errors.length > 0) {
        if (!stopped) {
          stopped =
            `第 ${index + 1} 章《${chapter.title}》的改动没有合并:片子仍不合规,下一章不会开始。修好或撤销这一轮再继续。\n` +
            errors.map((issue) => `- ${issue.message}`).join('\n')
        }
        break
      }
      workspace.commitDraft()
    }
    if (stopped) break
    if (used >= budget) {
      stopped = `预算用完(${used}/${budget})`
      break
    }
  }
  return { chapters: runs, used, budget, ...(stopped ? { stopped } : {}) }
}

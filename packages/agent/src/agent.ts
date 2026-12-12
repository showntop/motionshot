// @motionshot/agent — 工具循环。模型每步返回 assistant 消息加可选 tool_calls,
// 工具同步执行,结果原样回喂,直到模型给出最终答复或需要用户介入。
// 门禁在这里强制:批准只在用户答复后写入检查点,agent 没有批准用的工具。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { calibrateCharsPerToken, contextViewWithStats, messageChars, projectForModel, type FoldState } from './context.js'
import { CONVERSATION_FILE, ConversationLog, humanArgs, pauseTool, plainUserText, readConversation, replayConversation, rewriteConversation, type ConversationAppend, type ConversationEntry } from './conversation.js'
import { SpanLog, type SpanHandle } from './otel.js'
import { createOpenAILLM, countImageMessages, hydrateImages, pruneImages, visionMessage, IMAGE_CAPTION, LLMTimeoutError, type LLM, type LLMMessage, type LLMUsage } from './llm.js'
import { resetReferenceReads } from './reference.js'
import { lemoPackInfo, listReferences, type ReferenceOptions } from '@motionshot/guides'
import { STATE_DIR, type CheckpointDecision, type PlanOption, type StyleOption } from '@motionshot/protocol'
import type { HumanDecisions, LibraryRecord } from '@motionshot/store'
import { capabilitySummary, createCapabilities, type Capabilities } from '@motionshot/capabilities'
import { executeTool, qualityProfile, readOnlyToolNames, toolDefinitionsOf, toolNote, autoReply, tryRead, type Pause, type ToolContext, type ToolDefinition, type ToolRun } from './tools/index.js'
import { systemPrompt } from './prompt.js'
import { audioSources } from './audio.js'
import { FilmWorkspace, type UndoResult } from './film-workspace.js'
import { TraceLog, readFullTrace, type TraceEvent } from './trace.js'

export type AgentEvent =
  | { type: 'assistant'; text: string }
  /** 模型请求在途:界面据此显示"正在想下一步",慢请求期间不会像冻结 */
  | { type: 'thinking'; step: number }
  /** 工具开始执行:结果要等执行完才发,长工具(渲染、合成、审片)期间靠这条说清在做什么。只带工具名,参数留给结果那条 */
  | { type: 'tool_start'; name: string }
  | { type: 'tool'; name: string; args: unknown; ok: boolean; detail: string; note: string | null; images: string[] }
  | { type: 'pause'; pause: Pause }
  /** 托管时替用户答复了一个挂起:界面据此明示"已自动批准/已自动选" */
  | { type: 'auto'; pause: Pause; text: string; choice?: string }
  /** 工具新开了一部片子:界面据此跳到那部片子 */
  | { type: 'film'; film: string }
  | { type: 'done'; text: string; status: 'done' | 'max_steps' | 'aborted'; draft?: DraftState }
  /** 这一轮花掉多少:收尾前发出(交付、暂停、超步、中止、出错都有),界面据此显示每轮的 token 与耗时 */
  | { type: 'usage'; usage: RoundUsage }

/** 一轮对话的用量与耗时 */
export interface RoundUsage {
  /** 这一轮发了几次模型请求 */
  requests: number
  /** 输入 token(网关口径:含命中前缀缓存的那部分) */
  promptTokens: number
  /** 输出 token */
  completionTokens: number
  /** 输入里命中前缀缓存的部分 */
  cachedTokens: number
  /** 网关回的总数;没回就按输入 + 输出算 */
  totalTokens: number
  /** 这一轮从开工到收尾的毫秒数 */
  elapsedMs: number
}

/** 一轮结束时草稿的去向:合并回了真正的文件夹,还是因为不合规留在草稿里 */
export type DraftState = 'committed' | 'kept'

/** aborted:用户在半途要求停下,这一轮的改动留在草稿里 */
export type AgentStatus = 'done' | 'paused' | 'max_steps' | 'aborted'

export interface AgentOutcome {
  status: AgentStatus
  text: string
  pause?: Pause
  draft?: DraftState
}

const YES = /^(?:就)?(?:这样(?:就)?(?:可以|行|好)|可以|同意|批准|通过|确认|好|行|ok|没问题)(?:的|了|啊|呀|吧|哦|啦)?$/
const GO_ON = /^(?:就)?(?:渲染|开始|继续|开始渲染|去渲染|开始做|做|就这样|go)(?:吧|啊|了)?$/
const DELEGATE = /^(?:就)?(?:按你的(?:建议|想法|方案|意思)?(?:来|做|办)|按你说的(?:来|做|办)|你(?:来)?定|随你|都可以|都行)/

/**
 * 用户对"请批准"的答复算不算批准:只认纯肯定的句子("可以""好的""批准,开始渲染吧");
 * "按你的建议来…""你定"是把决定交给模型,后面带什么都算批准。
 * 句里带了修改意见("可以,但标题改小一点")不算,那是要改;不以肯定词开头的("不批准""再想想")也不算。
 */
export function isApproval(text: string): boolean {
  const clauses = text
    .toLowerCase()
    .replace(/^(?:嗯+|哦|噢|呃|额|那个)+[，,。\s]*/, '')
    .split(/[，。！？!?,;；\n]+/)
    .map((clause) => clause.replace(/^[\s~～、.．]+|[\s~～、.．]+$/g, '').trim())
    .filter(Boolean)
  if (clauses.length === 0) return false
  const [first, ...rest] = clauses as [string, ...string[]]
  if (DELEGATE.test(first)) return true
  return YES.test(first) && rest.every((clause) => GO_ON.test(clause))
}

export interface AgentOptions {
  llm: LLM
  capabilities: Capabilities
  workspace: FilmWorkspace
  /**
   * 人的决定通道:用户(或托管)答复之后,门禁批准与提案里的选择由它写进库。
   * 不给就没有人能批准:agent 的工具拿不到它,只能读门禁。
   */
  human?: HumanDecisions
  /** 参考从哪来:片子自带的指南、案例目录、外部风格包 */
  references?: ReferenceOptions
  /** 最大工具轮次(缺省 600:长片每镜写页面加配旁白就上百步,分档只会让它半途断掉) */
  maxSteps?: number
  /** 一轮最多多少次工具调用(缺省 1200):步数之外再压一道 */
  maxToolCalls?: number
  /** 交付时片子不合规,最多让模型修几次(缺省按质量档位:普通 2,精品 4) */
  maxFixRounds?: number
  onEvent?: (event: AgentEvent) => void
  /** 这一轮在讨论哪一层:缺省 'film'(某部片子);'workspace' 是工作区层的对话 */
  scope?: 'film' | 'workspace'
  /** 只给这些工具;缺省全部 */
  tools?: ToolDefinition[]
  /** 系统提示;缺省按片子层生成 */
  system?: (agent: Agent) => string
  /** 工作区层不开草稿与快照:写工作区层的信息风险低,也不该把整个工作区复制一份 */
  draft?: boolean
  /** 已有草稿就接着用(长片续章 / 上一轮停在半路):缺省接着用,严重坏掉时由用户撤销 */
  continueDraft?: boolean
  /** trace 里给这一轮打的标签(长片用章 id),便于把并发的记录分开看 */
  timelineLabel?: string
  /**
   * 托管:提问自动回「按你的判断来」、候选方案自动挑推荐的那一版、门禁自动批准。
   * 缺省 false:每个挂起都停下来等用户。运行时可以用 setAutopilot 切。
   */
  autopilot?: boolean
}

const MAX_CALLS_PER_STEP = 8
/** 仓库里的案例目录:范例工程的缺省位置 */
const DEFAULT_CASES_DIR = resolve(import.meta.dirname, '..', '..', '..', 'cases')
/** 正文里写成了工具调用标签的回复,最多让它重发这么多次 */
const MAX_TOOL_LEAKS = 2
/** 一轮里最多容许几次「模型请求超时后接着做」:超过就停下来,免得一直卡在同一个大回复上 */
const MAX_TIMEOUT_RECOVERIES = 2
/** 托管时一轮里最多替用户答这么多次:超过就停下来,免得模型反复申请同一个批准白烧轮次 */
const MAX_AUTO_REPLIES = 12
/**
 * 图片按水位裁剪:攒到 IMAGE_PRUNE_AT 条才一次裁到 IMAGE_KEEP_LOW 条,两步之间不动历史。
 * 每步都裁会让刚发出去的消息变样(图片被摘掉),网关的前缀缓存从那一处起全部重算。
 */
const IMAGE_PRUNE_AT = 6
const IMAGE_KEEP_LOW = 2
const TOOL_MARKUP = /<\/?tool_calls?[:>]/i
const MAX_DATA_URL_BYTES = 6_000_000
/** 同一个工具 + 完全相同的参数:第 2 次提醒,第 3 次起不再执行(在 dispatch 之前就拦,副作用不会发生) */
const REPEAT_NUDGE_AT = 2
const REPEAT_BLOCK_AT = 3
/** 同一个工具连续这么多次参数不合法:这一轮不再让它调这个工具 */
const MAX_INVALID_ARGS = 3
/** 一轮最多多少次工具调用(步数之外再压一道:一步可以并发 8 个调用) */
const DEFAULT_MAX_TOOL_CALLS = 1_200
/** 连续这么多步片子里什么都没变:先提醒,再多就停下来交回用户 */
const STALL_NUDGE_STEPS = 20
const STALL_STOP_STEPS = 40
/** trace 超过这个大小就在新一轮开工前归档旧轮次 */
const TRACE_ARCHIVE_BYTES = 8 * 1024 * 1024

/** 挂起类工具不参与重复熔断:它们有自己的上限(托管最多替用户答 MAX_AUTO_REPLIES 次),拦在这里会改掉"停下来等用户"的语义 */
const PAUSE_TOOLS = new Set(['ask_user', 'request_approval', 'propose_options'])

/** 参数的规范化序列化:键排序,同一个调用永远得到同一个字符串 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
}

/** 一次调用的签名:工具名 + 规范化参数。重复检测与 trace 里的 sig 都用它 */
function signatureOf(name: string, args: unknown): string {
  return createHash('sha256').update(`${name}:${canonical(args)}`).digest('hex').slice(0, 16)
}

function digestOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/**
 * 同一个调用重复发时回给模型的那句话;不需要提醒时返回 null。
 * 会写片子的工具:第 2 次就提醒(第 3 次起不执行)。
 * 只读工具:永远不拦,只在"这一次读到的和上一次一模一样"时如实说一句——结果变了就什么都不说,
 * 免得它为了躲提醒去换假参数(offset、maxChars 之类)绕路。
 */
function repeatNote(name: string, seen: number, readOnly: boolean, same: number): string | null {
  if (PAUSE_TOOLS.has(name)) return null
  if (readOnly) return same > 0 ? `这是第 ${seen} 次用同样的参数读,结果和上一次一模一样:没有新信息,不用再读一遍。` : null
  return seen === REPEAT_NUDGE_AT ? `这个调用你已经发过 ${seen - 1} 次,结果不会变:再发同样的参数没有新信息。` : null
}

function parseArguments(raw: string | undefined): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = (raw ?? '').trim()
  if (trimmed === '') return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch (error) {
    return { ok: false, error: `工具参数不是合法 JSON:${error instanceof Error ? error.message : String(error)}` }
  }
}

function imageDataUrls(paths: string[]): string[] {
  return paths.flatMap((path) => {
    const url = readImageDataUrl(path)
    return url ? [url] : []
  })
}

/** 一张图读成 data URL;读不到或超过上限返回 null(草稿合并、文件被删都会走到这里) */
function readImageDataUrl(path: string): string | null {
  try {
    const bytes = readFileSync(path)
    if (bytes.length > MAX_DATA_URL_BYTES) return null
    const mime = /\.png$/i.test(path) ? 'image/png' : 'image/jpeg'
    return `data:${mime};base64,${bytes.toString('base64')}`
  } catch {
    return null
  }
}

/** 旧片子留下的对话投影(整份 messages);只用来一次性迁进 trace,不再读写 */
const LEGACY_CONVERSATION_FILE = `${STATE_DIR}/conversation.json`

/**
 * 没有活跃 agent(只浏览)时的撤销:工作区回滚之后,回滚点也要记进 trace 与对话日志。
 * 两份都是只追加的标记(丢掉哪一轮起),不重写历史;不记的话,重启后会把撤掉的那一轮又找回来。
 */
export function undoWithoutAgent(workspace: FilmWorkspace): UndoResult | null {
  const trace = new TraceLog(workspace.home)
  const target = trace.state().undoTarget
  const undone = workspace.undo()
  if (!undone) return null
  if (target > 0) {
    trace.append({ type: 'undo', round: target })
    new ConversationLog(workspace.path(CONVERSATION_FILE)).append({ kind: 'undo', round: target, target })
  }
  return undone
}

export class Agent {
  readonly options: AgentOptions
  readonly workspace: FilmWorkspace
  private messages: LLMMessage[] = []
  /** 等待用户答复的工具调用 */
  pending: { id: string; pause: Pause } | null = null
  /** 托管开关:每轮开始时由调用方按界面上的开关设一次,轮内不再变 */
  private autopilot: boolean
  /** 这一轮的中止开关:每轮开工时换新的 */
  private controller = new AbortController()
  /** 执行 trace:append-only 的事实源,重启后从这里恢复对话与断点 */
  private trace: TraceLog
  /** 执行 span(OTel GenAI 形状):排障与指标用,提示与回执正文不进 span */
  private spans: SpanLog
  /**
   * 这一轮里每个调用签名的历史:发过几次、上一次的结果摘要、连续几次结果一模一样。
   * 会写片子的工具按次数熔断;只读工具不拦,只在"读到的东西和上次一模一样"时如实提醒。
   */
  private signatures = new Map<string, { seen: number; lastResult?: string; same: number; settled?: string }>()
  /** 折叠边界按批推进:两次折叠之间前缀不变,网关的自动前缀缓存才命中 */
  private foldState: FoldState = {}
  /** 这一轮的用量累计:每轮开头清零,收尾前由 emitUsage 发出一次 */
  private roundUsage = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0 }
  private roundStartedAt = 0
  private usageSent = false
  /** 工具调用 id → 它在 trace 里的 seq:折叠占位符靠它给出"全文在哪"的地址 */
  private toolSeqs = new Map<string, number>()
  /** 每个工具连续多少次参数不合法 */
  private invalidArgs = new Map<string, number>()
  /** 这一轮已经被熔断的工具 */
  private blockedTools = new Set<string>()
  /** 这一轮累计多少次工具调用 */
  private toolCalls = 0
  private round = 0
  private step = 0
  private label: string | null

  constructor(options: AgentOptions) {
    this.options = options
    this.workspace = options.workspace
    this.autopilot = options.autopilot === true
    this.label = options.timelineLabel ?? null
    this.trace = new TraceLog(this.workspace.home)
    this.spans = new SpanLog(this.workspace.home)
    this.load()
  }

  /** 托管开关:界面上每轮可切;下一轮生效(正在跑的那一轮不中途改主意) */
  setAutopilot(on: boolean): void {
    this.autopilot = on
  }

  get onAutopilot(): boolean {
    return this.autopilot
  }

  /** 用户要求停下这一轮:在途的模型请求与渲染会被打断,做完的改动留在草稿里 */
  abort(): void {
    this.controller.abort()
  }

  private get conversationFile(): string {
    return this.workspace.path(CONVERSATION_FILE)
  }

  /** 对话日志的追加器:草稿切换后路径会变,变了就重新读一次序号 */
  private conversation: { path: string; log: ConversationLog } | null = null

  private get conversationLog(): ConversationLog {
    const path = this.conversationFile
    if (!this.conversation || this.conversation.path !== path) this.conversation = { path, log: new ConversationLog(path) }
    return this.conversation.log
  }

  /** 往人侧对话里追加一行:只追加,不改写。traceSeq 记下它来自哪条 trace 事件,坏了好对齐 */
  private say(entry: ConversationAppend, traceSeq?: number): void {
    this.conversationLog.append({ round: this.round, ...(traceSeq === undefined ? {} : { traceSeq }), ...entry } as ConversationEntry)
  }

  /** 模型名(接口上可选):时间线里标出这次请求用的是哪个模型 */
  private get modelName(): string | null {
    const model = (this.options.llm as { model?: unknown }).model
    return typeof model === 'string' && model ? model : null
  }

  /** 对话以落盘的为准(比如撤销丢掉草稿之后重新读) */
  reload(): void {
    this.pending = null
    this.load()
  }

  private load(): void {
    // 模型侧的对话与挂起从执行轨迹回放(trace 是事实源);人侧对话在 conversation.jsonl,这里只修缺口
    if (this.trace.state().events === 0) this.importLegacyConversation()
    const restored = this.trace.state()
    // 恢复出来的图片消息只记着路径:读得出来的换成 data URL,读不到的整条丢掉
    this.messages = hydrateImages(restored.messages, readImageDataUrl)
    this.pending = restored.pending ? { id: restored.pending.id, pause: restored.pending.pause as unknown as Pause } : null
    this.round = restored.round
    // 工具调用 id → trace 序号:折叠占位符要给出取回地址,重启后也得有
    this.toolSeqs = new Map()
    for (const event of readFullTrace(this.workspace.home)) {
      if (event.type === 'tool' && typeof event.toolCallId === 'string' && event.toolCallId) this.toolSeqs.set(event.toolCallId, event.seq)
    }
    this.repairConversation()
  }

  /** 旧片子只有对话投影(conversation.json)、没有 trace:一次性迁成事件,之后 trace 就是事实源 */
  private importLegacyConversation(): void {
    const file = this.workspace.path(LEGACY_CONVERSATION_FILE)
    if (!existsSync(file)) return
    let saved: { messages?: LLMMessage[] } | null = null
    try {
      saved = JSON.parse(readFileSync(file, 'utf8')) as { messages?: LLMMessage[] }
    } catch {
      return
    }
    // 旧投影里没有轮次:每条用户自己说的话起一轮,撤销与重放才有"丢掉哪一轮起"的依据
    let round = 0
    for (const message of Array.isArray(saved?.messages) ? saved!.messages : []) {
      if (message.role === 'user' && typeof message.content === 'string') {
        round++
        this.record({ type: 'user', round, text: message.content })
      } else if (message.role === 'user') {
        // 带图片的 user 消息是工具产出回喂给模型看的,不是用户说的话:原样留下,不占一轮
        this.record({ type: 'inject', round, message })
      } else if (message.role === 'assistant') {
        this.record({ type: 'response', round, content: typeof message.content === 'string' ? message.content : null, toolCalls: message.tool_calls ?? [] })
      } else if (message.role === 'tool') {
        this.record({ type: 'tool', round, toolCallId: message.tool_call_id ?? '', name: 'tool', args: {}, ok: true, result: typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? {}) })
      }
    }
  }

  /** 人侧对话日志缺失、有坏行或序号有缺口:从 trace 重放一遍并重写(trace 是修复源) */
  private repairConversation(): void {
    const file = this.conversationFile
    if (readConversation(file).complete) return
    const events = readFullTrace(this.workspace.home)
    if (events.length === 0) return
    rewriteConversation(file, replayConversation(events))
    this.conversation = null
  }

  /** 对话历史(只读):模型侧的完整消息序列 */
  get history(): LLMMessage[] {
    return this.messages
  }

  /** 已经有过对话:下一条用户消息算返修轮 */
  get hasHistory(): boolean {
    return this.messages.length > 0
  }

  /** 当前是第几轮(工作台用它区分"这一轮之前"的对话) */
  get currentRound(): number {
    return this.round
  }

  /**
   * 不跑模型的一轮:用户只打了句招呼,这一部还空着,没有可做的事。
   * 把这句与固定回复记进对话(后面的轮次读得到),回复由调用方发给界面。
   */
  recordGreeting(userText: string, reply: string): AgentOutcome {
    this.round++
    this.messages.push({ role: 'user', content: userText })
    this.messages.push({ role: 'assistant', content: reply })
    const user = this.record({ type: 'user', text: userText, greeting: true })
    this.say({ kind: 'user', text: plainUserText(userText) }, user.seq)
    this.record({ type: 'inject', message: { role: 'assistant', content: reply } })
    const done = this.record({ type: 'done', status: 'done', text: reply })
    this.say({ kind: 'agent', text: reply, status: 'done', draft: null }, done.seq)
    return { status: 'done', text: '' }
  }

  /** 重开一轮对话:清空历史,保留片子文件与状态。两份日志都只追加一条标记,读时截断 */
  reset(): void {
    this.messages = []
    this.pending = null
    this.toolSeqs = new Map()
    this.record({ type: 'reset' })
    this.say({ kind: 'reset' })
  }

  /**
   * 撤销最近一轮:丢掉最后一条用户消息所在那一轮起的一切。
   * trace 与对话日志都只追加一条标记(撤销前的记录仍在),然后从 trace 回放出新的对话。
   */
  undo(): UndoResult | null {
    const target = this.trace.state().undoTarget
    const undone = this.workspace.undo()
    if (!undone) return null
    if (target > 0) {
      this.record({ type: 'undo', round: target })
      this.say({ kind: 'undo', round: target, target })
    }
    this.load()
    return undone
  }

  private get context(): ToolContext {
    return { workspace: this.workspace, scope: this.options.scope ?? 'film', capabilities: this.options.capabilities, references: this.references, signal: this.controller.signal, llm: this.options.llm }
  }

  /** 参考从哪来:调用方给的优先;案例目录缺省用仓库里的 */
  private get references(): ReferenceOptions {
    return { casesDir: DEFAULT_CASES_DIR, ...this.options.references }
  }

  /**
   * 系统提示按轮缓存:网关按前缀复用缓存,系统提示必须逐字节稳定。
   * 门禁状态已经移出系统提示(每步都在变,见 gateStatus);参考清单一轮内不重扫,顺带省掉每步的目录枚举。
   */
  private systemCache?: { round: number; text: string }

  private system(): string {
    if (this.options.system) return this.options.system(this)
    if (!this.systemCache || this.systemCache.round !== this.round) {
      const references = listReferences({ ...this.references, filmDir: this.workspace.dir }, '').map(({ id, kind, title, description, source }) => ({ id, kind, title, description, source }))
      // 外部风格库装了多少个风格要说出来:它们默认不在常驻清单里,不说模型不会想到去检索
      const pack = lemoPackInfo(this.references)
      const externalStyles = pack ? { count: pack.styles, indexId: pack.indexId } : null
      this.systemCache = { round: this.round, text: systemPrompt({ references, externalStyles })+`\n\n可用能力:${JSON.stringify(capabilitySummary(this.options.capabilities))}` }
    }
    return this.systemCache.text
  }

  /**
   * 用户发来一条消息。每一轮开工前都拍快照、开草稿(第一次制作也一样):
   * 这一轮的改动全落在草稿里,交付且合规才合并;做到一半停下,真正的文件夹还是开工前的样子。
   * snapshotLabel 缺省取这句话的开头。
   */
  async send(userText: string, options: { snapshotLabel?: string; displayText?: string; images?: string[] } = {}): Promise<AgentOutcome> {
    if (this.pending) return { status: 'paused', text: '还有一个问题在等用户答复', pause: this.pending.pause }
    if (this.options.draft !== false) {
      // 上一轮没交付完的草稿默认接着用:trace 与草稿都在,断点能续上。
      // 只有显式 continueDraft:false(想从交付过的版本重新开工)才丢掉它。
      if (this.workspace.inDraft && this.options.continueDraft === false) {
        this.workspace.discardDraft()
        this.reload()
      }
      if (!this.workspace.inDraft) {
        // 标签会显示在界面上(草稿提示、撤销说明):去掉拼在前面给模型看的描述,只留用户自己写的那句
        const plain = userText.replace(/^【已有记忆】[\s\S]*?【已有记忆完】\n\n/, '').replace(/^【工作区描述】[\s\S]*?\n\n/, '')
        const label = options.snapshotLabel ?? plain.slice(0, 60)
        this.workspace.beginDraft(label, this.workspace.snapshot(label))
      }
    }
    const imagePaths = (options.images ?? []).filter((path) => existsSync(path))
    const imageUrls = imageDataUrls(imagePaths)
    this.messages.push(imageUrls.length > 0 ? visionMessage(userText, imageUrls) : { role: 'user', content: userText })
    this.workspace.appendDecision({ category: 'user', subject: '用户消息', choice: (options.displayText ?? userText).slice(0, 200) })
    // trace 太大时把旧轮次归档(归档不是删除):当前文件只留这一轮起的内容
    if (this.trace.size() > TRACE_ARCHIVE_BYTES) this.trace.archive(this.round + 1)
    this.round++
    this.step = 0
    const shown = options.displayText ?? plainUserText(userText)
    const user = this.record({
      type: 'user',
      text: userText,
      ...(options.displayText && options.displayText !== plainUserText(userText) ? { displayText: options.displayText } : {}),
      ...(imagePaths.length > 0 ? { images: imagePaths } : {}),
    })
    this.say({ kind: 'user', text: shown }, user.seq)
    try {
      return await this.loop()
    } catch (error) {
      this.emitUsage()
      this.record({ type: 'error', message: error instanceof Error ? (error.stack ?? error.message) : String(error) })
      throw error
    }
  }

  /** 答复挂起的问题或批准申请;工具结果回喂后继续循环。choice 是界面上点中的选项 id */
  async answer(text: string, choice?: string): Promise<AgentOutcome> {
    const pending = this.pending
    if (!pending) return { status: 'done', text: '没有在等答复的问题' }
    this.pending = null
    this.round++
    this.step = 0
    const answered = this.record({ type: 'answer', text, choice: choice ?? null, pause: pending.pause })
    this.say({ kind: 'answer', text, ...(choice ? { choice } : {}) }, answered.seq)
    const result = this.settle(pending, text, choice, false)
    this.inject({ role: 'tool', tool_call_id: pending.id, content: JSON.stringify(result) })
    try {
      return await this.loop()
    } catch (error) {
      this.emitUsage()
      this.record({ type: 'error', message: error instanceof Error ? (error.stack ?? error.message) : String(error) })
      throw error
    }
  }

  /**
   * 把一个挂起结算成工具结果:批准与选择交给人的决定通道写进库,答复写决策审计。
   * 托管的自动答复也走这里(auto=true),只是留痕写明是托管替用户答的。
   */
  private settle(pending: { id: string; pause: Pause }, text: string, choice: string | undefined, auto: boolean): Record<string, unknown> {
    if (pending.pause.kind === 'approval') {
      const stage = pending.pause.stage!
      // 界面上的批准/不批准是结构化结果;CLI 仍然可以从文字判断
      const approved = choice === 'approve' ? true : choice === 'reject' ? false : isApproval(text)
      if (approved) this.human().approve(stage, { summary: pending.pause.question })
      this.workspace.appendDecision({
        category: 'approval',
        subject: stage,
        choice: approved ? `${auto ? '托管自动' : ''}批准` : `不批准:${text}`,
        reason: pending.pause.question,
        ...(auto ? { auto: true } : {}),
      })
      return approved
        ? { ok: true, approved: true, stage, note: auto ? '托管自动批准(用户开了托管):门禁已通过' : '门禁已通过' }
        : { ok: false, approved: false, stage, error: `用户没有批准:${text || '(无说明)'}。按意见修改后再申请。` }
    }
    if (pending.pause.kind === 'options') {
      // 用户在候选方案里挑了一个:把选中的那个连同它的说明一起回喂,免得模型自己猜是哪一版
      const options = [...(pending.pause.plans ?? []), ...(pending.pause.styles ?? [])]
      const picked = choice
        ? options.find((option) => option.id === choice)
        : options.find((option) => text.includes(option.id) || text.includes('title' in option ? option.title : option.name))
      const subject = pending.pause.subject ?? (pending.pause.plans?.length ? 'structure' : 'style')
      const label = picked ? ('title' in picked ? picked.title : picked.name) : ''
      if (picked) {
        // 用户的选择就是这一阶段的决定:和审批一样写回库里,主区/进度/门禁都读它
        const stage = pending.pause.stage ?? 'treatment'
        const previous = this.workspace.decision(stage)
        const decision: CheckpointDecision = {
          at: new Date().toISOString(),
          ...(previous?.style ? { style: previous.style } : {}),
          ...(previous?.structure ? { structure: previous.structure } : {}),
          ...(subject === 'style' ? { style: picked as StyleOption } : { structure: picked as PlanOption }),
        }
        // 结构/风格变了,之前确认过的分镜与样片不再作数——作废 look/sample,逼着重新确认
        this.human().choose(stage, decision, { summary: label, invalidate: ['look', 'sample'] })
      }
      this.workspace.appendDecision({
        category: 'user',
        subject: pending.pause.question,
        choice: text.slice(0, 200),
        ...(picked ? { reason: `${auto ? '托管自动' : ''}选定${subject === 'style' ? '风格' : '结构'}:${label}` } : {}),
        ...(auto ? { auto: true } : {}),
      })
      return {
        ok: true,
        answer: text,
        ...(picked
          ? {
              chosen: picked,
              decision: { kind: subject, recorded: true },
              note: auto ? '托管自动选了这一版(用户开了托管);已记为 treatment 的决定,不需要再单独申请 treatment 审批' : '已记为 treatment 的决定;不需要再单独申请 treatment 审批',
            }
          : { note: '用户没有直接选某个方案,按答复里的意见办' }),
      }
    }
    this.workspace.appendDecision({ category: 'user', subject: pending.pause.question, choice: text.slice(0, 200), ...(auto ? { auto: true } : {}) })
    return { ok: true, answer: text, ...(auto ? { note: '托管自动答复(用户开了托管):按你自己的判断办,事实只用策划里给的,不要编' } : {}) }
  }

  /** 人的决定通道:批准与选择只能由带着用户答复的那一层写进库 */
  private human(): HumanDecisions {
    if (!this.options.human) throw new Error('没有接上人的决定通道:门禁批准与提案里的选择要由带着用户答复的那一层写进库')
    return this.options.human
  }

  /** 这一轮的用量与耗时:收尾前发一次(先于 done / pause,界面才能接在最后一段话后面);一轮只发一次 */
  private emitUsage(): void {
    if (this.usageSent) return
    this.usageSent = true
    const usage: RoundUsage = { ...this.roundUsage, elapsedMs: Date.now() - this.roundStartedAt }
    this.record({ type: 'usage', ...usage })
    this.emit({ type: 'usage', usage })
  }

  /** 事件只是通知:观察者出错(如连接断开)不能打断工具循环 */
  private emit(event: AgentEvent): void {
    try {
      this.options.onEvent?.(event)
    } catch {
      // 状态以落盘为准,丢了这条通知不影响后续
    }
  }

  /**
   * 往对话里放一条不是模型说、也不是工具回的消息(纠偏、返修提醒、挂起的结算结果、中止补齐)。
   * 同时记进 trace:对话从事件流重建,漏记一条恢复后就少一条。
   */
  private inject(message: LLMMessage): void {
    this.messages.push(message)
    this.record({ type: 'inject', ...(this.step >= 0 ? { step: this.step } : {}), message })
  }

  /**
   * 给还没有结果的工具调用补上"没做完":模型接口要求每个 tool_call 都有对应的 tool 消息,
   * 缺一条整次请求就会被拒。keepOpen 是正等用户答复的那个调用,它本来就还没有结果。
   */
  private closeOpenCalls(reason: string, keepOpen?: string): void {
    const open = new Set<string>()
    for (const message of this.messages) {
      if (message.role === 'assistant') for (const call of message.tool_calls ?? []) open.add(call.id)
      if (message.role === 'tool' && message.tool_call_id !== undefined) open.delete(message.tool_call_id)
    }
    if (keepOpen) open.delete(keepOpen)
    for (const id of open) {
      this.inject({ role: 'tool', tool_call_id: id, content: JSON.stringify({ ok: false, error: reason }) })
    }
  }

  /** 写一条 trace 事件(自动带轮次与章标签),返回落下的事件(带 seq,给对话日志对齐用) */
  private record(entry: Omit<TraceEvent, 'v' | 'seq' | 'at' | 'pid' | 'round'> & { round?: number }): TraceEvent {
    return this.trace.append({ round: this.round, ...(this.label ? { label: this.label } : {}), ...entry })
  }

  private async loop(): Promise<AgentOutcome> {
    // 上一轮被中止过:这一轮重新开始计数
    if (this.controller.signal.aborted) this.controller = new AbortController()
    const { signal } = this.controller
    // 参考视频每轮重新计次。次数写在片子真正的文件夹上,草稿切换也不丢
    resetReferenceReads(this.workspace.home)
    // 用量从零记起:answer() 续跑的那一段算这一轮
    this.roundUsage = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0 }
    this.roundStartedAt = Date.now()
    this.usageSent = false
    const maxSteps = this.options.maxSteps ?? qualityProfile().maxSteps
    const maxFixRounds = this.options.maxFixRounds ?? qualityProfile().maxFixRounds
    const maxToolCalls = this.options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS
    const traceId = this.spans.trace()
    const roundSpan = this.spans.begin(traceId, 'invoke_agent', { 'gen_ai.operation.name': 'invoke_agent', ...(this.modelName ? { 'gen_ai.request.model': this.modelName } : {}) })
    // 这一轮的护栏状态每轮清零
    this.signatures = new Map()
    this.invalidArgs = new Map()
    this.blockedTools = new Set()
    this.toolCalls = 0
    this.foldState = {}
    // 只读工具不参与重复拦截:这一轮实际给的是哪批工具就按哪批算(工作区层的对话只给工作区层的)
    const readOnlyTools = readOnlyToolNames(this.options.tools)
    let lastFingerprint = this.fingerprint()
    let stalled = 0
    let fixes = 0
    let leaks = 0
    let autos = 0
    let timeouts = 0
    for (let step = 0; step < maxSteps; step++) {
      this.step = step
      if (signal.aborted) return this.stopped()
      if (this.toolCalls >= maxToolCalls) return this.exhausted('tool_calls', `这一轮已经调了 ${this.toolCalls} 次工具(上限 ${maxToolCalls})`, roundSpan)
      if (countImageMessages(this.messages) > IMAGE_PRUNE_AT) this.messages = pruneImages(this.messages, IMAGE_KEEP_LOW)
      const system = this.system()
      const tools = toolDefinitionsOf(this.options.tools)
      // 固定开销:系统提示 + 工具定义每一步都原样重发,预算必须先扣掉它们,否则视图看着没超、整次请求早就超了
      const overheadChars = system.length + JSON.stringify(tools).length
      const startedAt = Date.now()
      // 发给模型的是摘要视图;this.messages 仍留着完整对话,对话框读的是它
      // 折叠占位符要带 trace 序号:没有地址的"全文在 trace"模型取不回来,只会再调一次工具
      const { messages: modelMessages, stats: viewStats } = contextViewWithStats(this.messages, this.workspace, (id) => this.toolSeqs.get(id), overheadChars, this.foldState)
      // 请求写进 trace:只记这次视图的规模。对话本体从事件流重建——存一份完整 messages 会让 trace 按步数放大二十倍以上,
      // 而且恢复时会把压缩过的视图当成对话,丢掉被折叠的消息
      this.trace.request({
        round: this.round,
        step,
        ...(this.modelName ? { model: this.modelName } : {}),
        ...(this.label ? { label: this.label } : {}),
        system,
        tools: tools.map((tool) => tool.function.name),
        view: viewStats,
      })
      const chatSpan = this.spans.begin(
        traceId,
        'chat',
        { 'gen_ai.operation.name': 'chat', ...(this.modelName ? { 'gen_ai.request.model': this.modelName } : {}), 'gen_ai.request.message_count': modelMessages.length, 'gen_ai.request.chars': viewStats.chars, 'motionshot.context.folded': viewStats.folded, 'motionshot.context.dropped': viewStats.dropped },
        roundSpan.spanId,
      )
      let reply: LLMMessage
      // 请求在途先说一声:结果要等模型回话才有,慢请求期间界面不至于一动不动
      this.emit({ type: 'thinking', step })
      try {
        reply = await this.options.llm.chat({ messages: [{ role: 'system', content: system }, ...modelMessages], tools, signal })
      } catch (error) {
        const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
        this.spans.end(chatSpan, {}, message)
        // 被中止打断的请求不算故障;其余先记进 trace
        this.record({ type: 'error', step, ...(signal.aborted ? { aborted: true } : {}), message })
        if (signal.aborted) return this.stopped()
        // 超时不等于这一轮做不下去:告诉模型这一步没做成、让它把活拆小再继续。
        // 一轮十几分钟的成果不该死在一次慢响应上(实测单步响应到过 152 秒,离 180 秒上限很近)
        if (error instanceof LLMTimeoutError && timeouts < MAX_TIMEOUT_RECOVERIES) {
          timeouts++
          this.inject({ role: 'user', content: `上一步的模型请求超时了,这一步没有做成(这一轮已经超时 ${timeouts} 次)。把这一步拆小再继续:一次回复最多写 3–5 个镜头页或一两个文件,不要一口气写完整部片子。` })
          continue
        }
        this.spans.end(roundSpan, { 'motionshot.stop_reason': 'error' }, message)
        throw error
      }
      // 拿接口回的真实用量:先记进 span 与 trace,再拿 promptTokens 校准字符/token 系数。
      // 不记这一步就答不出"这一步花了多少 token、前缀缓存命中多少",优化上下文也只能靠猜。
      const usage = this.options.llm.lastUsage
      if (usage) {
        // 两种网关口径的前缀缓存命中:OpenAI 兼容回 cached_tokens,Anthropic 回 cache_read_input_tokens
        const acc = this.roundUsage
        acc.requests++
        acc.promptTokens += usage.promptTokens
        acc.completionTokens += usage.completionTokens
        acc.cachedTokens += usage.cachedTokens ?? usage.cacheReadTokens ?? 0
        acc.totalTokens += usage.totalTokens || usage.promptTokens + usage.completionTokens
      }
      this.spans.end(chatSpan, {
        'gen_ai.response.tool_calls': reply.tool_calls?.length ?? 0,
        ...(usage
          ? {
              'gen_ai.usage.input_tokens': usage.promptTokens,
              'gen_ai.usage.output_tokens': usage.completionTokens,
              ...(usage.cachedTokens !== undefined ? { 'motionshot.usage.cached_tokens': usage.cachedTokens } : {}),
              ...(usage.cacheCreationTokens !== undefined ? { 'motionshot.usage.cache_creation_tokens': usage.cacheCreationTokens } : {}),
              ...(usage.cacheReadTokens !== undefined ? { 'motionshot.usage.cache_read_tokens': usage.cacheReadTokens } : {}),
            }
          : {}),
      })
      // 这一步发出去的字符数是已知的,两边一除就是真实密度;校准只影响后面几步的预算换算,不改这一步已经发出去的内容。
      // 带图的请求不校准:图片的字符数是估的,拿它除出来的密度会把系数顶到上限,之后纯文本步骤就会低估 token
      if (usage && usage.promptTokens > 0 && countImageMessages(modelMessages) === 0) calibrateCharsPerToken(viewStats.chars + overheadChars, usage.promptTokens)
      const responded = this.record({
        type: 'response',
        step,
        ...(this.modelName ? { model: this.modelName } : {}),
        content: typeof reply.content === 'string' ? reply.content : null,
        toolCalls: reply.tool_calls ?? [],
        ms: Date.now() - startedAt,
        ...(usage ? { usage } : {}),
      })
      this.messages.push(reply)
      const calls = (reply.tool_calls ?? []).slice(0, MAX_CALLS_PER_STEP)
      // 超出每步上限的调用当场回执:不留悬空的 tool_call(它们会一直挂到挂起时才被统一补成"没有执行",而且那句文案对不上)
      for (const call of (reply.tool_calls ?? []).slice(MAX_CALLS_PER_STEP)) {
        this.inject({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ ok: false, code: 'too_many_calls', error: `这一步最多执行 ${MAX_CALLS_PER_STEP} 个调用,这个没有执行;剩下的请在下一步分批发。` }) })
      }
      // 边调工具边说的话也是人看得到的:记进对话。没有工具调用时,这句话就是交付,由下面的 done 记
      if (calls.length > 0 && typeof reply.content === 'string' && reply.content.trim()) {
        this.say({ kind: 'agent', text: reply.content }, responded.seq)
      }
      if (calls.length === 0) {
        const text = typeof reply.content === 'string' ? reply.content : ''
        // 有的模型会把工具调用当成正文吐出来(<tool_calls>… 标签):那不是给用户的答复,也没有被执行,让它重发
        if (leaks < MAX_TOOL_LEAKS && TOOL_MARKUP.test(text)) {
          leaks++
          this.inject({ role: 'user', content: '上一条回复把工具调用写成了正文:既不会执行,也不算交付。要调工具就用 tool_calls,要交付就直接写文字。' })
          continue
        }
        const useDraft = this.options.draft !== false
        const errors = useDraft ? this.workspace.errors() : []
        if (errors.length > 0 && fixes < maxFixRounds) {
          // 片子不合规不能交付:把问题告诉模型,让它修完再交付
          fixes++
          this.inject({ role: 'user', content: `片子现在不合规,先修好再说交付:\n${errors.map((issue) => `- ${issue.message}`).join('\n')}` })
          continue
        }
        let draft: DraftState | undefined
        const draftDir = useDraft && this.workspace.inDraft ? this.workspace.draftDir : null
        if (useDraft && this.workspace.inDraft) {
          if (errors.length > 0) draft = 'kept'
          else if (this.workspace.commitDraft()) draft = 'committed'
        }
        // 合并后草稿文件夹就没了:交付说明里的草稿路径换成片子的真实路径
        let shown = text
        if (draft === 'committed' && draftDir) {
          shown = text.replaceAll(draftDir, this.workspace.home)
          const last = this.messages.at(-1)
          if (last && typeof last.content === 'string') last.content = shown
        }
        const note = draft === 'kept' ? `\n\n(这一轮的改动还没有合并进片子:片子仍不合规。可以继续让我修,或撤销这一轮。)\n${errors.map((issue) => `- ${issue.message}`).join('\n')}` : ''
        this.emitUsage()
        this.spans.end(roundSpan, { 'motionshot.stop_reason': 'done', 'motionshot.steps': step + 1, 'motionshot.tool_calls': this.toolCalls })
        const delivered = this.record({ type: 'done', step, status: 'done', draft: draft ?? null, text: shown + note })
        this.say({ kind: 'agent', text: shown + note, status: 'done', draft: draft ?? null }, delivered.seq)
        this.emit({ type: 'done', text: shown + note, status: 'done', ...(draft ? { draft } : {}) })
        return { status: 'done', text: shown + note, ...(draft ? { draft } : {}) }
      }
      if (typeof reply.content === 'string' && reply.content) this.emit({ type: 'assistant', text: reply.content })
      for (const call of calls) {
        // 用户中途叫停:剩下的调用不再执行,由 stopped() 补上"没做完"的结果
        if (signal.aborted) return this.stopped()
        const parsed = parseArguments(call.function.arguments)
        const toolStartedAt = Date.now()
        this.toolCalls++
        // 同一个工具 + 完全相同的参数:会写片子的工具第 2 次提醒、第 3 次起在执行之前就拦下来(重复的调用不该再产生副作用);
        // 只读工具不拦——重读没有副作用,拦它只会把模型逼去换假参数绕路。
        // 拦之前先看片子有没有变:上一次同参数调用之后改过文件,这次的结果本来就会不同,不该按重复处理
        const signature = signatureOf(call.function.name, parsed.ok ? parsed.value : call.function.arguments)
        const history = this.signatures.get(signature) ?? { seen: 0, same: 0 }
        const readOnly = readOnlyTools.has(call.function.name)
        const tracked = !PAUSE_TOOLS.has(call.function.name) && !readOnly
        // 上一次同参数调用结束之后片子里有文件变过:同一个调用不再是重复(改了素材再渲同一段是正常流程),计数从头来
        const changed = tracked && history.seen > 0 && history.settled !== undefined && this.fingerprint() !== history.settled
        const seen = changed ? 1 : history.seen + 1
        this.signatures.set(signature, { ...history, seen })
        const repeated = tracked && seen >= REPEAT_BLOCK_AT
        const toolSpan = this.spans.begin(
          traceId,
          'execute_tool',
          { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': call.function.name, 'motionshot.tool.signature': signature, 'motionshot.tool.repeat': seen },
          roundSpan.spanId,
        )
        let run: ToolRun
        // 结果摘要必须在注入提醒之前算:提醒会改回执,算进去的话"结果变没变"永远判成变了
        let resultSig = ''
        if (this.blockedTools.has(call.function.name)) {
          run = {
            result: { ok: false, code: 'tool_blocked', error: `${call.function.name} 这一轮已经被熔断:连续 ${MAX_INVALID_ARGS} 次参数不合法。`, retry_hint: '先把参数按工具说明写对再调,或换一个工具。' },
            images: [],
          }
        } else if (repeated) {
          run = {
            result: { ok: false, code: 'repeated_call', error: `这是第 ${seen} 次用完全相同的参数调用 ${call.function.name},没有执行。`, retry_hint: '上一次的结果你已经拿到:直接用它继续。' },
            images: [],
          }
        } else {
          // 开工先说一声:结果要等执行完才发,渲染、合成、审片这类长工具期间界面靠这条知道在做什么
          // (被熔断、重复拦下或参数不合法的调用没有真正执行,不算开工)
          if (parsed.ok) this.emit({ type: 'tool_start', name: call.function.name })
          run = parsed.ok
            ? await executeTool(call.function.name, parsed.value, this.context, this.options.tools)
            : { result: { ok: false, code: 'invalid_args', error: parsed.error, retry_hint: '参数要写成合法 JSON。' }, images: [] }
          resultSig = digestOf(projectForModel(call.function.name, run.result, run.images).content)
          const same = history.lastResult === resultSig ? history.same + 1 : 0
          // settled:这次调用做完之后片子的指纹。下一次同参数调用拿它比:没变才算重复
          this.signatures.set(signature, { seen, lastResult: resultSig, same, settled: this.fingerprint() })
          const note = repeatNote(call.function.name, seen, readOnly, same)
          if (note) run = { ...run, result: { ...run.result, note } }
          // 连续参数错误:这一轮不再让它调这个工具,免得刷步数
          if (run.result.ok === false && run.result.code === 'invalid_args') {
            const bad = (this.invalidArgs.get(call.function.name) ?? 0) + 1
            this.invalidArgs.set(call.function.name, bad)
            if (bad >= MAX_INVALID_ARGS) this.blockedTools.add(call.function.name)
          } else if (run.result.ok !== false) {
            this.invalidArgs.delete(call.function.name)
          }
        }
        this.spans.end(
          toolSpan,
          { 'motionshot.tool.ok': run.result.ok !== false, ...(typeof run.result.code === 'string' ? { 'motionshot.tool.error_code': run.result.code } : {}) },
          run.result.ok === false ? String(run.result.error ?? '') : undefined,
        )
        const errorHead = String(run.result.error ?? '').split('\n')[0] ?? ''
        this.emit({
          type: 'tool',
          name: call.function.name,
          args: parsed.ok ? parsed.value : call.function.arguments,
          ok: run.result.ok,
          detail: JSON.stringify(run.result).slice(0, 600),
          note: run.result.ok ? toolNote(call.function.name, run.result) : errorHead,
          images: [...run.images],
        })
        if (run.film) this.emit({ type: 'film', film: run.film })
        if (run.pause) {
          // 托管:替用户答复,这一轮接着跑。仍然落 pause + answer 两条 trace 事件,
          // 重启后 rebuild 才不会把它误判成"还在等用户答复"。
          if (this.autopilot && !signal.aborted) {
            // 同一个阶段反复申请批准会被自动批准到天荒地老:超过上限就停下来交回用户
            if (autos >= MAX_AUTO_REPLIES) {
              this.pending = { id: call.id, pause: run.pause }
              this.closeOpenCalls('同一批里前面的调用在等你答复,这次调用没有执行', call.id)
              this.spans.end(roundSpan, { 'motionshot.stop_reason': 'paused' })
              const paused = this.record({ type: 'pause', step, toolCallId: call.id, pause: run.pause })
              this.say({ kind: 'tool', name: pauseTool(run.pause), args: run.pause, ok: true, note: null, images: [], pending: true }, paused.seq)
              this.emitUsage()
              this.emit({ type: 'pause', pause: run.pause })
              return { status: 'paused', text: `托管已经替你答了 ${MAX_AUTO_REPLIES} 次,这一次停下来等你:${run.pause.question}`, pause: run.pause }
            }
            autos++
            const reply = autoReply(run.pause)
            const pending = { id: call.id, pause: run.pause }
            const paused = this.record({ type: 'pause', step, toolCallId: call.id, pause: run.pause })
            this.say({ kind: 'tool', name: pauseTool(run.pause), args: run.pause, ok: true, note: null, images: [], pending: true }, paused.seq)
            const answered = this.record({ type: 'answer', text: reply.text, choice: reply.choice ?? null, pause: run.pause, auto: true })
            this.say({ kind: 'answer', text: reply.text, ...(reply.choice ? { choice: reply.choice } : {}), auto: true }, answered.seq)
            const settled = this.settle(pending, reply.text, reply.choice, true)
            this.inject({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(settled) })
            this.emit({ type: 'auto', pause: run.pause, text: reply.text, ...(reply.choice ? { choice: reply.choice } : {}) })
            continue
          }
          this.pending = { id: call.id, pause: run.pause }
          this.closeOpenCalls('同一批里前面的调用在等你答复,这次调用没有执行', call.id)
          this.spans.end(roundSpan, { 'motionshot.stop_reason': 'paused' })
          // 挂起的调用还没有工具结果:只记 pause,恢复时对话才和当时一致
          const paused = this.record({ type: 'pause', step, toolCallId: call.id, pause: run.pause })
          this.say({ kind: 'tool', name: pauseTool(run.pause), args: run.pause, ok: true, note: null, images: [], pending: true }, paused.seq)
          this.emitUsage()
          this.emit({ type: 'pause', pause: run.pause })
          return { status: 'paused', text: run.pause.question, pause: run.pause }
        }
        const projected = projectForModel(call.function.name, run.result, run.images)
        const full = JSON.stringify(run.result)
        const tool = this.record({
          type: 'tool',
          step,
          toolCallId: call.id,
          name: call.function.name,
          args: parsed.ok ? parsed.value : call.function.arguments,
          ok: run.result.ok !== false,
          // 结构化字段:同一个签名重复几次、结果有没有变、错误属于哪一类——排障与回归都靠它们
          sig: signature,
          repeat: seen,
          // 摘要按"没有提醒的回执"算:提醒会改回执,算进去的话同一个读永远判成"结果变了"
          resultSig: resultSig || digestOf(projected.content),
          ...(typeof run.result.code === 'string' ? { code: run.result.code } : {}),
          result: projected.content,
          ...(full !== projected.content ? { full } : {}),
          ms: Date.now() - toolStartedAt,
          images: [...run.images],
        })
        // 折叠占位符要给出取回地址:这条回执在 trace 里的序号
        this.toolSeqs.set(call.id, tool.seq)
        // 人侧对话只留裁剪过的一行:工具名、参数形状、成没成、一句人话;完整结果在 trace 里
        this.say(
          {
            kind: 'tool',
            name: call.function.name,
            args: humanArgs(parsed.ok ? parsed.value : call.function.arguments),
            ok: run.result.ok !== false,
            note: run.result.ok ? toolNote(call.function.name, run.result) : errorHead,
            images: [...run.images],
          },
          tool.seq,
        )
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: projected.content })
        const urls = imageDataUrls(projected.images)
        if (urls.length > 0) {
          // 图片消息也要进 trace(只记路径):不记的话重启后模型侧恢复会少掉这一步看到的图
          this.record({ type: 'images', step, paths: [...projected.images] })
          this.messages.push(visionMessage(IMAGE_CAPTION, urls))
        }
      }
      // 停滞检测:这一步之后片子里的文件、剪辑单、关键帧都没变,先提醒,再多就停下来交回用户
      const fingerprint = this.fingerprint()
      if (fingerprint === lastFingerprint) {
        stalled++
        if (stalled === STALL_NUDGE_STEPS) {
          this.inject({ role: 'user', content: `已经连续 ${STALL_NUDGE_STEPS} 步片子里的文件、剪辑单与关键帧都没有变化。读文件、查资料不会让片子往前走:要么动手写/渲,要么把卡住的地方说清楚并交付。` })
        }
        if (stalled >= STALL_STOP_STEPS) return this.exhausted('stalled', `连续 ${stalled} 步片子都没有变化`, roundSpan)
      } else {
        lastFingerprint = fingerprint
        stalled = 0
      }
    }
    return this.exhausted('max_steps', '工具轮次已用尽', roundSpan)
  }

  /** 预算用尽或停滞:统一收尾。状态沿用 max_steps(界面与调用方都认它),原因写进 trace 与 span */
  private exhausted(reason: 'max_steps' | 'tool_calls' | 'stalled', text: string, roundSpan?: SpanHandle): AgentOutcome {
    this.emitUsage()
    const shown = `${text},请继续或换一种做法`
    this.spans.end(roundSpan ?? { traceId: '', spanId: '', name: 'invoke_agent', startedAt: Date.now(), attributes: {} }, { 'motionshot.stop_reason': reason })
    const done = this.record({ type: 'done', step: this.step, status: 'max_steps', reason, draft: null, text: shown })
    this.say({ kind: 'agent', text: shown, status: 'max_steps', draft: null }, done.seq)
    this.emit({ type: 'done', text: shown, status: 'max_steps' })
    return { status: 'max_steps', text: shown }
  }

  /**
   * 片子的现状指纹:源文件数与最新修改时间、关键帧数、剪辑单片段数。判断"这一步有没有让片子往前走"。
   * assets/ 下自己写的绘图库与样式也算:整套画面代码常放在 assets/scenes.js 里,
   * 漏掉它会把"写了五百行绘图库"判成原地踏步,写完就被停滞熔断杀掉。
   */
  private fingerprint(): string {
    const files = [...this.workspace.sourceFileStats(), ...this.workspace.authoredAssetStats()]
    const newest = files.reduce((max, file) => Math.max(max, file.mtimeMs), 0)
    const images = this.workspace.images().length
    const clips = tryRead(this.workspace)?.project.film.tracks.reduce((sum, track) => sum + track.clips.length, 0) ?? 0
    return `${files.length}:${newest}:${images}:${clips}`
  }

  /**
   * 被用户中止。还没有结果的工具调用补上一条"没做完":模型下次看到的对话是完整的,
   * 也不会把被中止的那次调用当成做过了。这一轮的改动留在草稿里(没有交付就不合并)。
   */
  private stopped(): AgentOutcome {
    this.emitUsage()
    this.closeOpenCalls('这一轮被用户中止,这次调用没有做完')
    const text = this.workspace.inDraft ? '已停下。这一轮的改动留在草稿里,没有合并进片子:可以撤销这一轮,或再说一句重新开工' : '已停下'
    const done = this.record({ type: 'done', step: this.step, status: 'aborted', draft: null, text })
    this.say({ kind: 'agent', text, status: 'aborted', draft: null }, done.seq)
    this.emit({ type: 'done', text, status: 'aborted' })
    return { status: 'aborted', text }
  }
}

/** 从环境变量装配 LLM(任意 OpenAI 兼容接口);密钥或模型名没配齐返回 null */
export function llmFromEnv(env: Record<string, string | undefined> = process.env, onUsage?: (usage: LLMUsage) => void): LLM | null {
  const apiKey = env.MOTIONSHOT_LLM_KEY?.trim()
  const model = env.MOTIONSHOT_LLM_MODEL?.trim()
  if (!apiKey || !model) return null
  const baseUrl = env.MOTIONSHOT_LLM_BASE_URL?.trim()
  const timeout = Number(env.MOTIONSHOT_LLM_TIMEOUT_MS)
  const retries = Number(env.MOTIONSHOT_LLM_RETRIES)
  const promptCache = env.MOTIONSHOT_LLM_PROMPT_CACHE?.trim().toLowerCase()
  return createOpenAILLM({
    apiKey,
    model,
    ...(baseUrl ? { baseUrl } : {}),
    ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
    ...(Number.isFinite(retries) && retries >= 0 ? { retries: Math.floor(retries) } : {}),
    ...(promptCache === 'anthropic' ? { promptCache: 'anthropic' as const } : {}),
    ...(onUsage ? { onUsage } : {}),
  })
}

/** 从环境变量装配:LLM、能力、工作区。record 与 human 由调用方从库里取:片子在库里的那一行,以及写人的决定的那条通道 */
export function createAgent(options: { filmDir: string; record: LibraryRecord; human?: HumanDecisions; maxSteps?: number; onEvent?: (event: AgentEvent) => void }): Agent {
  try {
    process.loadEnvFile()
  } catch {
    // 没有 .env 时继续用进程环境变量
  }
  const llm = llmFromEnv()
  if (!llm) throw new Error('未配置 LLM:在 .env 里填 MOTIONSHOT_LLM_KEY 与 MOTIONSHOT_LLM_MODEL(任意 OpenAI 兼容接口)')
  return new Agent({
    llm,
    capabilities: createCapabilities({ audioSources: audioSources() }),
    workspace: new FilmWorkspace(options.filmDir, options.record),
    ...(options.human ? { human: options.human } : {}),
    ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  })
}

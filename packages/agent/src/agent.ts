// @motionshot/agent — 工具循环。模型每步返回 assistant 消息加可选 tool_calls,
// 工具同步执行,结果原样回喂,直到模型给出最终答复或需要用户介入。
// 门禁在这里强制:批准只在用户答复后写入检查点,agent 没有批准用的工具。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { calibrateCharsPerToken, contextViewWithStats, projectForModel, type FoldState } from './context.js'
import { ConversationShard, pauseTool, plainUserText, readRounds, readUsage, rebuild, toolLine, type ConversationView, type EventType, type ShardLine } from './conversation.js'
import { SpanLog, type SpanHandle } from './otel.js'
import { countImageMessages, hydrateImages, pruneImages, visionMessage, IMAGE_CAPTION, LLMTimeoutError, type LLM, type LLMMessage, type LLMProgress, type LLMStreamStats } from './llm.js'
import { llmFromProviders } from './providers.js'
import { resetVideoReads } from './materials.js'
import { lemoPackInfo, listReferences, styleLibInfo, type ReferenceOptions } from '@motionshot/guides'
import { type CheckpointDecision, type PlanOption, type StyleOption } from '@motionshot/protocol'
import type { HumanDecisions, LibraryRecord } from '@motionshot/store'
import { capabilitySummary, createCapabilities, type Capabilities } from '@motionshot/capabilities'
import { executeTool, filmStageOf, maxFilmStage, qualityProfile, readOnlyToolNames, resolveFilmTools, toolDefinitionsOf, toolNote, autoReply, tryRead, type FilmStage, type Pause, type ToolContext, type ToolDefinition, type ToolRun, type WriteGuard } from './tools/index.js'
import { systemPrompt } from './prompt.js'
import { audioSources } from './audio.js'
import { budgetVerdict, costBudgetFromEnv, currencyFromEnv, estimateCost, formatCost, paidToolThresholdFromEnv, pricesFromEnv, toolCostsFromEnv, type CostBudget } from './cost.js'
import { FilmWorkspace } from './film-workspace.js'
import { approvalDecisionOf, lookDecisionOf, modeOf, readScriptDoc } from './script.js'

export type AgentEvent =
  | { type: 'assistant'; text: string }
  /** 模型请求在途:界面据此显示"正在想下一步",慢请求期间不会像冻结;typicalMs 是最近几步的中位耗时,给界面做预期 */
  | { type: 'thinking'; step: number; typicalMs?: number }
  /** 模型请求在途的进度:在等首字节、还是已经在写、写的是哪个文件。只带统计,不带正文 */
  | { type: 'model_progress'; step: number; stream: LLMProgress }
  /** 工具开始执行:结果要等执行完才发,长工具(渲染、合成、审片)期间靠这条说清在做什么。只带工具名,参数留给结果那条 */
  | { type: 'tool_start'; name: string }
  /** 长工具自己的进度:整片重渲要一小时,只报「开工」的话界面只能显示一个在涨的秒数 */
  | { type: 'tool_progress'; name: string; done: number; total: number; reused: number }
  | { type: 'tool'; name: string; args: unknown; ok: boolean; detail: string; note: string | null; images: string[] }
  | { type: 'pause'; pause: Pause }
  /** 托管时替用户答复了一个挂起:界面据此明示"已自动批准/已自动选" */
  | { type: 'auto'; pause: Pause; text: string; choice?: string }
  /** 工具新开了一部片子:界面据此跳到那部片子 */
  | { type: 'film'; film: string }
  | { type: 'done'; text: string; status: 'done' | 'max_steps' | 'aborted' }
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
  /** 这一轮估算花了多少(按价格表算);没配价格就是 null,只报 token */
  cost?: number | null
  /** 费用的货币单位 */
  currency?: string
}

/** aborted:用户在半途要求停下,这一轮已经做出来的改动留在片子里(撤销这一轮可以收回去) */
export type AgentStatus = 'done' | 'paused' | 'max_steps' | 'aborted'

export interface AgentOutcome {
  status: AgentStatus
  text: string
  pause?: Pause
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
  scope?: 'film' | 'workspace' | 'styles'
  /** 只给这些工具;缺省全部 */
  tools?: ToolDefinition[]
  /** 系统提示;缺省按片子层生成 */
  system?: (agent: Agent) => string
  /** 分片里给这一轮打的标签(长片用段 id),便于把并发的记录分开看 */
  timelineLabel?: string
  /**
   * 这一轮是谁开的:主对话缺省 'main';并行写镜头的每个写手各有各的键。
   * 恢复对话、认领没跑完的一轮、重开对话都只认自己这个键——别的写手正在跑的那一轮不会被这里收尾或作废。
   */
  agentKey?: string
  /** 这一轮属于哪一批并行轮次(同一次并行写镜头开出的几轮);撤销时整批一起撤 */
  batchId?: string
  /** 写路径白名单:并行写镜头的写手只放行自己那几页;缺省不拦 */
  writeGuard?: WriteGuard
  /**
   * 托管:提问自动回「按你的判断来」、候选方案自动挑推荐的那一版、门禁自动批准。
   * 缺省 false:每个挂起都停下来等用户。运行时可以用 setAutopilot 切。
   */
  autopilot?: boolean
  /** 成本预算:缺省按环境变量(observe / warn / cap + 全片与单轮上限) */
  costBudget?: CostBudget
}

const MAX_CALLS_PER_STEP = 8
/** 中位数:给界面报"这一步通常要多久"用,平均值会被一次十分钟的大回复带偏 */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? Math.round((sorted[middle - 1]! + sorted[middle]!) / 2) : sorted[middle]!
}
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

/** 挂起类工具不参与重复熔断:它们有自己的上限(托管最多替用户答 MAX_AUTO_REPLIES 次),拦在这里会改掉"停下来等用户"的语义 */
const PAUSE_TOOLS = new Set(['ask_user', 'request_approval', 'propose_options'])

/** 参数的规范化序列化:键排序,同一个调用永远得到同一个字符串 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
}

/** 一次调用的签名:工具名 + 规范化参数。重复检测与分片里的 sig 都用它 */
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

/** 一张图读成 data URL;读不到或超过上限返回 null(文件被删、撤销回滚都会走到这里) */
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

/**
 * 流进度写进 span 的属性。outcome 给定时覆盖:失败时 lastStream 里的 outcome 还是初值,照抄会把失败记成 done。
 * bytes 是判断「卡死」还是「太慢」的关键——一个字节都没收到就是卡死,收到了却断在中途是另一回事。
 * thinking_chars 与 chars 一起给:这一步思考了多少、写出多少,哪个工具组合最费思考,直接聚合这两个数就行。
 */
function streamAttributes(stream: LLMStreamStats | undefined, outcome?: LLMStreamStats['outcome']): Record<string, unknown> {
  if (!stream) return {}
  return {
    'motionshot.stream.outcome': outcome ?? stream.outcome,
    'motionshot.stream.continuations': stream.continuations,
    'motionshot.stream.max_idle_ms': stream.maxIdleMs,
    'motionshot.stream.bytes': stream.bytes,
    'motionshot.stream.thinking_chars': stream.thinkingChars,
    'motionshot.stream.chars': stream.chars,
    ...(stream.firstByteMs !== undefined ? { 'motionshot.stream.first_byte_ms': stream.firstByteMs } : {}),
  }
}

/**
 * 拼入主对话系统提示末尾的能力简表:保留已配置/可用供应商的要点,未配置供应商压缩为紧凑 ID 列表,
 * 避免每步重发 ~2.6K 字未配置项的许可与原因说明(全量详情仍由 get_workspace 返回)。
 */
export function compactCapabilitySummary(capabilities: Capabilities): Record<string, unknown> {
  const full = capabilitySummary(capabilities)
  const ttsReady = full.tts.providers
    .filter((provider) => provider.available)
    .map((provider) => (provider.label && provider.label !== provider.id ? { id: provider.id, label: provider.label } : provider.id))
  const ttsUnconfigured = full.tts.providers.filter((provider) => !provider.available).map((provider) => provider.id)
  const audioReady = full.audio.providers
    .filter((provider) => provider.available)
    .map((provider) => ({
      id: provider.id,
      kinds: provider.kinds,
      modes: provider.modes,
      cost: provider.cost,
      ...(provider.maxSeconds ? { maxSeconds: provider.maxSeconds } : {}),
    }))
  const audioUnconfigured = full.audio.providers.filter((provider) => !provider.available).map((provider) => provider.id)
  return {
    stock: full.stock.available,
    image: full.image.available,
    stt: full.stt.available,
    tts: {
      available: full.tts.available,
      default: full.tts.default,
      ...(full.tts.reason ? { reason: full.tts.reason } : {}),
      ready: ttsReady,
      ...(ttsUnconfigured.length > 0 ? { unconfigured: ttsUnconfigured } : {}),
    },
    audio: {
      available: full.audio.available,
      ...(full.audio.reason ? { reason: full.audio.reason } : {}),
      auto: full.audio.auto,
      ready: audioReady,
      ...(audioUnconfigured.length > 0 ? { unconfigured: audioUnconfigured } : {}),
    },
  }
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
  /** 对话分片:一轮一个文件,重启后从这里恢复对话与断点 */
  private shard: ConversationShard
  /** 执行 span(OTel GenAI 形状):排障与指标用,提示与回执正文不进 span */
  private spans: SpanLog
  /**
   * 这一轮里每个调用签名的历史:发过几次、上一次的结果摘要、连续几次结果一模一样。
   * 会写片子的工具按次数熔断;只读工具不拦,只在"读到的东西和上次一模一样"时如实提醒。
   */
  private signatures = new Map<string, { seen: number; lastResult?: string; same: number; settled?: string; lastOk?: boolean }>()
  /** 折叠边界按批推进:两次折叠之间前缀不变,网关的自动前缀缓存才命中 */
  private foldState: FoldState = {}
  /** 本轮的粗粒度阶段:每次 send() 新轮重算,同一轮内只允许单调前进(plan → produce → deliver) */
  private roundStage: FilmStage | null = null
  /** 这一轮的用量累计:每轮开头清零,收尾前由 emitUsage 发出一次 */
  private roundUsage = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0 }
  private roundStartedAt = 0
  private usageSent = false
  /** 成本提醒每轮只说一次:超了上限还接着烧,提醒第二次没有新信息 */
  private costWarned = false
  /** 这一轮已经问过一次的付费工具:问过一次就不再问,答完接着用 */
  private paidAsked = new Set<string>()
  /** 这一轮(一次问答)的用量合计:停在挂起后接着答的那几段也算在同一次问答里,收尾时写进库 */
  private roundTotal = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, elapsedMs: 0 }
  /** 工具调用 id → 它在分片里的 seq:折叠占位符靠它给出"全文在哪"的地址 */
  private toolSeqs = new Map<string, number>()
  /** 每个工具连续多少次参数不合法 */
  private invalidArgs = new Map<string, number>()
  /** 这一轮已经被熔断的工具 */
  private blockedTools = new Set<string>()
  /** 这一轮累计多少次工具调用 */
  private toolCalls = 0
  /** 这一轮的根 span:中止时也要把它收掉,不然这条 trace 的 span 全是没有根的孤儿 */
  private roundSpan?: SpanHandle
  /** 这一轮的失败已经由循环里记进分片了:send/answer 的兜底不再重复记一条 */
  private loopErrorRecorded = false
  private round = 0
  /** 这一轮在库里那一行的 id;没有在跑的一轮时为 null */
  private roundId: string | null = null
  /** 这一轮是谁开的:只认自己这个键下的轮次(主对话缺省 'main') */
  private readonly agentKey: string
  /** 这一轮属于哪一批并行轮次;没有批次就是 null */
  private readonly batchId: string | null
  private step = 0
  private label: string | null

  constructor(options: AgentOptions) {
    this.options = options
    this.workspace = options.workspace
    this.autopilot = options.autopilot === true
    this.label = options.timelineLabel ?? null
    this.agentKey = options.agentKey ?? 'main'
    this.batchId = options.batchId ?? null
    this.shard = new ConversationShard(this.workspace.home)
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

  /** 用户要求停下这一轮:在途的模型请求与渲染会被打断,已经做完的改动留在片子里 */
  abort(): void {
    this.controller.abort()
  }

  /** 模型名(接口上可选):时间线里标出这次请求用的是哪个模型 */
  private get modelName(): string | null {
    const model = (this.options.llm as { model?: unknown }).model
    return typeof model === 'string' && model ? model : null
  }

  /** 对话以落盘的为准(比如撤销掉一轮之后重新读) */
  reload(): void {
    this.load()
  }

  private load(): void {
    // 库里的行说哪些轮次还活着;分片是内容:模型侧的对话与挂起从还活着的那几轮重建。
    // 只认自己这个键开的轮次:并行写镜头时别的写手正在跑的那一轮既不进我的对话,也不由我收尾。
    const alive = this.workspace.record.rounds().filter((row) => row.status !== 'voided' && row.agentKey === this.agentKey)
    const events = readRounds(this.workspace.home, alive.map((row) => row.round))
    const restored = rebuild(events)
    // 恢复出来的图片消息只记着路径:读得出来的换成 data URL,读不到的整条丢掉
    this.messages = hydrateImages(restored.messages, readImageDataUrl)
    // 重读对话:上一段没贴完的图片与阶段缓存不再属于这份对话
    this.deferredImages = []
    this.roundStage = null
    this.pending = restored.pending ? { id: restored.pending.id, pause: restored.pending.pause as unknown as Pause } : null
    // 工具调用 id → 事件序号:折叠占位符要给出取回地址,重启后也得有
    this.toolSeqs = new Map()
    for (const event of events) {
      if (event.type === 'tool' && typeof event.payload.toolCallId === 'string' && event.payload.toolCallId) this.toolSeqs.set(event.payload.toolCallId, event.seq)
    }
    this.roundTotal = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, elapsedMs: 0 }
    const last = alive.at(-1)
    this.round = last?.round ?? 0
    this.roundId = last?.status === 'running' ? last.id : null
    // 上一轮停在半路(进程崩过)又没在等答复:分片是完整的,状态由它补上,用量从分片重算
    if (last && last.status === 'running' && !restored.pending) {
      this.workspace.record.commitRound(last.id, readUsage(this.workspace.home, [last.round]).get(last.round))
      this.roundId = null
    }
    // 记账跟着「现在有没有在跑的一轮」走:重读之后,只有还活着的那一轮接着记
    if (this.roundId) this.workspace.beginChanges(this.roundId)
    else this.workspace.endChanges()
  }

  /** 开一轮:库里有一行 running,之后的事件写进这一轮的分片,这一轮改的文件记进变更集 */
  private begin(): void {
    const row = this.workspace.record.beginRound({
      ...(this.modelName ? { model: this.modelName } : {}),
      agentKey: this.agentKey,
      ...(this.batchId ? { batchId: this.batchId } : {}),
    })
    this.round = row.round
    this.roundId = row.id
    this.workspace.beginChanges(row.id)
    this.step = 0
    // 付费闸门每轮问一次:answer() 续跑时不能清,否则答完「用」下一个调用又被问一遍,永远问不完
    this.paidAsked = new Set()
    this.roundTotal = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, elapsedMs: 0 }
  }

  /** 一轮收尾:库里那一行记下这一次问答的用量,标记 committed;之后的写入不再记账 */
  private commit(): void {
    if (!this.roundId) return
    this.workspace.record.commitRound(this.roundId, this.roundTotal)
    this.workspace.endChanges()
    this.roundId = null
    // 收尾顺手做保留策略:旧轮的分片压成首末两行,没人引用的改前内容删掉
    this.workspace.applyRetention()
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
    this.begin()
    this.messages.push({ role: 'user', content: userText })
    this.messages.push({ role: 'assistant', content: reply })
    this.record({ type: 'user', payload: { text: userText, greeting: true } }, { kind: 'user', text: plainUserText(userText) })
    this.record({ type: 'inject', payload: { message: { role: 'assistant', content: reply } } })
    this.record({ type: 'done', payload: { status: 'done', text: reply } }, { kind: 'agent', text: reply, status: 'done' })
    this.commit()
    return { status: 'done', text: '' }
  }

  /** 重开一轮对话:清空历史,保留片子文件与状态。库里的轮次全部标成撤销(变更集作废,文件不回滚),分片文件不动 */
  reset(): void {
    // 只作废自己这个键开的轮次:并行写镜头时别的写手正在跑的那一轮不能被这里清掉
    for (const row of this.workspace.record.rounds()) {
      if (row.status !== 'voided' && row.agentKey === this.agentKey) this.workspace.record.abandonRound(row.id)
    }
    this.load()
    // 变更集都作废了:改前内容没人要了,分片也都成了没人读的旧轮
    this.workspace.applyRetention()
  }

  private get context(): ToolContext {
    return {
      workspace: this.workspace,
      scope: this.options.scope ?? 'film',
      capabilities: this.options.capabilities,
      references: this.references,
      signal: this.controller.signal,
      llm: this.options.llm,
      ...(this.options.writeGuard ? { writeGuard: this.options.writeGuard } : {}),
    }
  }

  /** 单次工具调用的上下文:多一个进度口子,把段进度发给界面(工具名跟着这次调用)
   *  这是「没有进度事件」的直接修复:整片重渲要一小时,只有开工那一条的话界面只能显示一个在涨的秒数 */
  private contextWith(tool: string): ToolContext {
    return {
      ...this.context,
      progress: (update) => this.emit({ type: 'tool_progress', name: tool, done: update.done, total: update.total, reused: update.reused }),
    }
  }

  /** 参考从哪来:调用方给的优先;案例目录缺省用仓库里的;工作区目录就是这部片子的上一级;风格库目录由层级推出 */
  private get references(): ReferenceOptions {
    const scope = this.options.scope ?? 'film'
    const home = resolve(this.workspace.home)
    const defaultStylesDir = scope === 'styles' ? home : scope === 'workspace' ? resolve(home, '..', 'styles') : resolve(home, '..', '..', 'styles')
    return { casesDir: DEFAULT_CASES_DIR, workspaceDir: resolve(home, '..'), stylesDir: defaultStylesDir, ...this.options.references }
  }

  /**
   * 系统提示按轮缓存:网关按前缀复用缓存,系统提示必须逐字节稳定。
   * 门禁状态已经移出系统提示(每步都在变,见 gateStatus);参考清单一轮内不重扫,顺带省掉每步的目录枚举。
   */
  private systemCache?: { round: number; text: string }

  private system(): string {
    if (this.options.system) return this.options.system(this)
    if (!this.systemCache || this.systemCache.round !== this.round) {
      const references = listReferences({ ...this.references, filmDir: this.workspace.home }, '').map(({ id, kind, title, description, source }) => ({ id, kind, title, description, source }))
      // 外部风格库装了多少个风格要说出来:它们默认不在常驻清单里,不说模型不会想到去检索
      const pack = lemoPackInfo(this.references)
      const externalStyles = pack ? { count: pack.styles, indexId: pack.indexId } : null
      const libraryStyles = styleLibInfo(this.references)
      this.systemCache = {
        round: this.round,
        text: `${systemPrompt({ references, externalStyles, libraryStyles })}\n\n可用能力(简表,全量原因与许可见 get_workspace):${JSON.stringify(compactCapabilitySummary(this.options.capabilities))}`,
      }
    }
    return this.systemCache.text
  }

  /**
   * 这一步实际暴露给模型的工具列表:
   * - 调用方显式传入 options.tools(写手/工作区/风格库/单测 mock)时完全透传,不做动态裁剪;
   * - 做片主对话按三层策略动态暴露,且同一轮内阶段只单调前进(plan → produce → deliver),守护前缀缓存。
   */
  private activeTools(): ToolDefinition[] | undefined {
    if (this.options.tools) return this.options.tools
    if ((this.options.scope ?? 'film') !== 'film') return undefined
    const detected = filmStageOf(this.workspace)
    const stage = this.roundStage ? maxFilmStage(this.roundStage, detected) : detected
    this.roundStage = stage
    return resolveFilmTools(this.workspace, this.options.capabilities, stage)
  }

  /**
   * 用户发来一条消息:开一轮,这一轮改的文件都记进变更集。
   * 改动直接落在片子里;做错了由用户撤销这一轮(文件按变更集回到开工前的样子)。
   */
  async send(userText: string, options: { displayText?: string; images?: string[] } = {}): Promise<AgentOutcome> {
    if (this.pending) return { status: 'paused', text: '还有一个问题在等用户答复', pause: this.pending.pause }
    const imagePaths = (options.images ?? []).filter((path) => existsSync(path))
    const imageUrls = imageDataUrls(imagePaths)
    this.messages.push(imageUrls.length > 0 ? visionMessage(userText, imageUrls) : { role: 'user', content: userText })
    this.workspace.appendDecision({ category: 'user', subject: '用户消息', choice: (options.displayText ?? userText).slice(0, 200) })
    // 新一轮按磁盘现状重算阶段(返修轮可反映最新状态;同一轮内后续步骤只单调前进)
    this.roundStage = null
    this.begin()
    const shown = options.displayText ?? plainUserText(userText)
    this.record(
      {
        type: 'user',
        payload: {
          text: userText,
          ...(options.displayText && options.displayText !== plainUserText(userText) ? { displayText: options.displayText } : {}),
          ...(imagePaths.length > 0 ? { images: imagePaths } : {}),
        },
      },
      { kind: 'user', text: shown },
    )
    try {
      return await this.loop()
    } catch (error) {
      this.emitUsage()
      const message = error instanceof Error ? error.message : String(error)
      // 这一轮到此为止:错误要留在对话里,刷新回来也知道为什么停的。
      // 循环里已经记过的那一条(带 step 与流进度)就是这一轮的失败记录,不再重复记
      if (!this.loopErrorRecorded) this.record({ type: 'error', payload: { message } }, { kind: 'error', message })
      this.commit()
      throw error
    }
  }

  /** 答复挂起的问题或批准申请;工具结果回喂后继续循环。choice 是界面上点中的选项 id */
  async answer(text: string, choice?: string): Promise<AgentOutcome> {
    const pending = this.pending
    if (!pending) return { status: 'done', text: '没有在等答复的问题' }
    this.pending = null
    // 答复属于同一次问答:续着这一轮写,不另开一轮
    if (!this.roundId) this.begin()
    this.step = 0
    this.record({ type: 'answer', payload: { text, choice: choice ?? null, pause: pending.pause } }, { kind: 'answer', text, ...(choice ? { choice } : {}) })
    const result = this.settle(pending, text, choice, false)
    this.inject({ role: 'tool', tool_call_id: pending.id, content: JSON.stringify(result) })
    // 挂起的那个调用结算完了:同一批里攒着的图片现在可以贴进对话
    this.flushImages()
    try {
      return await this.loop()
    } catch (error) {
      this.emitUsage()
      const message = error instanceof Error ? error.message : String(error)
      // 这一轮到此为止:错误要留在对话里,刷新回来也知道为什么停的。
      // 循环里已经记过的那一条(带 step 与流进度)就是这一轮的失败记录,不再重复记
      if (!this.loopErrorRecorded) this.record({ type: 'error', payload: { message } }, { kind: 'error', message })
      this.commit()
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
      if (approved) {
        // 文案确认记下确认那一刻每一拍的内容指纹:之后改哪一拍,只有那一拍过期
        // 分镜与关键帧确认同时记下每一拍与每个镜头的关键帧:文档或关键帧变了都要重新确认
        const decision = stage === 'script'
          ? approvalDecisionOf(readScriptDoc(this.workspace, modeOf(this.workspace)).doc.beats)
          : stage === 'look'
            ? lookDecisionOf(this.workspace)
            : undefined
        this.human().approve(stage, { summary: pending.pause.question, ...(decision ? { decision } : {}) })
      }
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

  /** 这一轮的用量与耗时:收尾前发一次(先于 done / pause,界面才能接在最后一段话后面);一段只发一次 */
  private emitUsage(): void {
    if (this.usageSent) return
    this.usageSent = true
    // 费用按「这一轮到目前为止」算:停在挂起后接着答的那几段也算同一次问答
    const total = this.roundTotal
    const cost = estimateCost(
      {
        promptTokens: total.promptTokens + this.roundUsage.promptTokens,
        completionTokens: total.completionTokens + this.roundUsage.completionTokens,
        cachedTokens: total.cachedTokens + this.roundUsage.cachedTokens,
      },
      this.modelName,
      pricesFromEnv(),
      currencyFromEnv(),
    )
    const usage: RoundUsage = { ...this.roundUsage, elapsedMs: Date.now() - this.roundStartedAt, cost: cost.cost, currency: cost.currency }
    this.record({ type: 'usage', payload: { ...usage } })
    // 这一次问答的合计:停在挂起后接着答的那几段也算进来
    total.requests += usage.requests
    total.promptTokens += usage.promptTokens
    total.completionTokens += usage.completionTokens
    total.cachedTokens += usage.cachedTokens
    total.totalTokens += usage.totalTokens
    total.elapsedMs += usage.elapsedMs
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
   * 同时记进分片:对话从事件重建,漏记一条恢复后就少一条。
   */
  private inject(message: LLMMessage): void {
    this.messages.push(message)
    this.record({ type: 'inject', payload: { ...(this.step >= 0 ? { step: this.step } : {}), message } })
  }

  /**
   * 还没有结果的工具调用 id。图片消息与注入的提醒都要等它们全部结算完才能进对话:
   * 模型接口要求一条带 tool_calls 的 assistant 后面紧跟它那批 tool 回执,中间夹一条 user 消息
   * 整次请求就会被拒(tool call result does not follow tool call)。
   */
  private openCallIds(): Set<string> {
    const open = new Set<string>()
    for (const message of this.messages) {
      if (message.role === 'assistant') for (const call of message.tool_calls ?? []) open.add(call.id)
      if (message.role === 'tool' && message.tool_call_id !== undefined) open.delete(message.tool_call_id)
    }
    return open
  }

  /**
   * 给还没有结果的工具调用补上"没做完":模型接口要求每个 tool_call 都有对应的 tool 消息,
   * 缺一条整次请求就会被拒。keepOpen 是正等用户答复的那个调用,它本来就还没有结果。
   */
  private closeOpenCalls(reason: string, keepOpen?: string): void {
    const open = this.openCallIds()
    if (keepOpen) open.delete(keepOpen)
    for (const id of open) {
      this.inject({ role: 'tool', tool_call_id: id, content: JSON.stringify({ ok: false, error: reason }) })
    }
    this.flushImages()
  }

  /**
   * 这一步工具产出的图片,攒到这批调用全部结算完再贴进对话。
   * 图片是一条 user 消息:一步有多个调用时,靠前的调用先把图贴进去,后面那些调用的回执就被夹在
   * 图片消息之后,接口会判「tool call result does not follow tool call」把整次请求拒掉。
   * 分片里的 images 事件当场就记(重启后恢复不丢图),只有进对话这一步延后。
   */
  private deferredImages: Array<{ step: number; paths: string[] }> = []

  /** 还有调用没结算就先攒着;全部结算完才贴,贴的顺序与调用完成的顺序一致 */
  private flushImages(): void {
    if (this.deferredImages.length === 0) return
    if (this.openCallIds().size > 0) return
    const queued = this.deferredImages
    this.deferredImages = []
    for (const item of queued) {
      const urls = imageDataUrls(item.paths)
      if (urls.length === 0) continue
      this.messages.push(visionMessage(IMAGE_CAPTION, urls))
    }
  }

  /** 写一条事件进这一轮的分片(自动带段标签);view 是这条给人看的裁剪结果,不给人看的就不给 */
  private record(entry: { type: EventType; payload: Record<string, unknown> }, view?: ConversationView | null): ShardLine {
    return this.shard.append(this.round, { ...entry, view: view ?? null, payload: { ...entry.payload, ...(this.label ? { label: this.label } : {}) } })
  }

  private async loop(): Promise<AgentOutcome> {
    // 上一轮被中止过:这一轮重新开始计数
    if (this.controller.signal.aborted) this.controller = new AbortController()
    const { signal } = this.controller
    // 视频附件每轮重新计次
    resetVideoReads(this.workspace)
    // 用量从零记起:answer() 续跑的那一段算这一轮
    this.roundUsage = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0 }
    this.roundStartedAt = Date.now()
    this.usageSent = false
    this.costWarned = false
    const maxSteps = this.options.maxSteps ?? qualityProfile().maxSteps
    const maxFixRounds = this.options.maxFixRounds ?? qualityProfile().maxFixRounds
    const maxToolCalls = this.options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS
    const traceId = this.spans.trace()
    const roundSpan = this.spans.begin(traceId, 'invoke_agent', { 'gen_ai.operation.name': 'invoke_agent', ...(this.modelName ? { 'gen_ai.request.model': this.modelName } : {}) })
    this.roundSpan = roundSpan
    this.loopErrorRecorded = false
    // 这一轮的护栏状态每轮清零
    this.signatures = new Map()
    this.invalidArgs = new Map()
    this.blockedTools = new Set()
    this.toolCalls = 0
    this.foldState = {}
    let lastFingerprint = this.fingerprint()
    let stalled = 0
    let fixes = 0
    let leaks = 0
    let autos = 0
    let timeouts = 0
    // 这一轮已经跑完的每步耗时:给界面做预期(这一步通常要多久)
    const stepMs: number[] = []
    for (let step = 0; step < maxSteps; step++) {
      this.step = step
      if (signal.aborted) return this.stopped()
      if (this.toolCalls >= maxToolCalls) return this.exhausted('tool_calls', `这一轮已经调了 ${this.toolCalls} 次工具(上限 ${maxToolCalls})`, roundSpan)
      if (countImageMessages(this.messages) > IMAGE_PRUNE_AT) this.messages = pruneImages(this.messages, IMAGE_KEEP_LOW)
      const activeTools = this.activeTools()
      // 只读工具不参与重复拦截:这一步实际给的是哪批工具就按哪批算(工作区/写手/动态阶段各自对齐)
      const readOnlyTools = readOnlyToolNames(activeTools)
      const system = this.system()
      const tools = toolDefinitionsOf(activeTools)
      // 固定开销:系统提示 + 工具定义每一步都原样重发,预算必须先扣掉它们,否则视图看着没超、整次请求早就超了
      const overheadChars = system.length + JSON.stringify(tools).length
      const startedAt = Date.now()
      // 发给模型的是摘要视图;this.messages 仍留着完整对话,对话框读的是它
      // 折叠占位符要带分片序号:没有地址的"全文在对话分片"模型取不回来,只会再调一次工具
      const { messages: modelMessages, stats: viewStats } = contextViewWithStats(this.messages, this.workspace, (id) => this.toolSeqs.get(id), overheadChars, this.foldState)
      // 请求写进分片:只记这次视图的规模。对话本体从事件重建——存一份完整 messages 会让分片按步数放大二十倍以上,
      // 而且恢复时会把压缩过的视图当成对话,丢掉被折叠的消息
      this.shard.request(this.round, {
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
      // 最近几步的中位耗时:至少两步才给数,免得第一步自己给自己当基准
      const typicalMs = stepMs.length >= 2 ? median(stepMs.slice(-5)) : undefined
      // 请求在途先说一声:结果要等模型回话才有,慢请求期间界面不至于一动不动。
      // typicalMs 给界面做预期:最近几步这一步通常要多久
      this.emit({ type: 'thinking', step, ...(typicalMs === undefined ? {} : { typicalMs }) })
      try {
        reply = await this.options.llm.chat({
          messages: [{ role: 'system', content: system }, ...modelMessages],
          tools,
          signal,
          onProgress: (progress) => this.emit({ type: 'model_progress', step, stream: progress }),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // 流进度要跟着错误一起记:是卡死(没有字节)还是太慢(一直在出字),只凭一句"超时"分不出来
        const stream = this.options.llm.lastStream
        this.spans.end(chatSpan, streamAttributes(stream, 'failed'), message)
        // 被中止打断的请求不算故障;其余先记进分片(这一条就是这一轮的失败记录,send/answer 不再重复记)
        this.loopErrorRecorded = true
        this.record({ type: 'error', payload: { step, ...(signal.aborted ? { aborted: true } : {}), message, ...(stream ? { stream } : {}) } }, signal.aborted ? null : { kind: 'error', message })
        if (signal.aborted) return this.stopped()
        // 超时不等于这一轮做不下去:告诉模型这一步没做成、让它把活拆小再继续。
        // 传输层已经会把被打断的内容续写回来,走到这里的都是续不上的硬失败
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
      stepMs.push(Date.now() - startedAt)
      // 流进度:首字节多久、收到多少字节、最长空档、中断后续写了几次——下次再慢,一眼看出慢在哪
      const stream = this.options.llm.lastStream
      if (usage) {
        // 两种网关口径的前缀缓存命中:OpenAI 兼容回 cached_tokens,Anthropic 回 cache_read_input_tokens
        const acc = this.roundUsage
        acc.requests++
        acc.promptTokens += usage.promptTokens
        acc.completionTokens += usage.completionTokens
        acc.cachedTokens += usage.cachedTokens ?? usage.cacheReadTokens ?? 0
        acc.totalTokens += usage.totalTokens || usage.promptTokens + usage.completionTokens
      }
      // 成本护栏:每一步按价格表估一次。observe 只记;warn 超了提醒一次继续;cap 超了停下等人。
      const budget = this.options.costBudget ?? costBudgetFromEnv()
      if (budget.mode !== 'observe') {
        const prices = pricesFromEnv()
        const currency = currencyFromEnv()
        const round = estimateCost(
          {
            promptTokens: this.roundTotal.promptTokens + this.roundUsage.promptTokens,
            completionTokens: this.roundTotal.completionTokens + this.roundUsage.completionTokens,
            cachedTokens: this.roundTotal.cachedTokens + this.roundUsage.cachedTokens,
          },
          this.modelName,
          prices,
          currency,
        )
        const film = estimateCost(this.filmUsage(), this.modelName, prices, currency)
        const roundVerdict = budgetVerdict(round.cost, budget.round, budget.mode)
        const filmVerdict = budgetVerdict(film.cost, budget.film, budget.mode)
        if (roundVerdict === 'stop' || filmVerdict === 'stop') {
          const why =
            roundVerdict === 'stop'
              ? `这一轮已花 ${formatCost(round.cost, currency)},单轮上限 ${formatCost(budget.round ?? null, currency)}`
              : `全片累计 ${formatCost(film.cost, currency)},上限 ${formatCost(budget.film ?? null, currency)}`
          return this.exhausted('budget', `成本上限用完(${why})`, roundSpan)
        }
        if ((roundVerdict === 'warn' || filmVerdict === 'warn') && !this.costWarned) {
          this.costWarned = true
          const why =
            roundVerdict === 'warn'
              ? `这一轮已花 ${formatCost(round.cost, currency)}(单轮上限 ${formatCost(budget.round ?? null, currency)})`
              : `全片累计 ${formatCost(film.cost, currency)}(上限 ${formatCost(budget.film ?? null, currency)})`
          this.inject({ role: 'user', content: `成本提醒:${why}。把剩下的活按重要性排一排:必要的先做完,可选的打磨(反复重渲、重复审片)先放下。` })
        }
      }
      this.spans.end(chatSpan, {
        'gen_ai.response.tool_calls': reply.tool_calls?.length ?? 0,
        ...streamAttributes(stream),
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
      const calls = (reply.tool_calls ?? []).slice(0, MAX_CALLS_PER_STEP)
      this.record(
        {
          type: 'response',
          payload: {
            step,
            ...(this.modelName ? { model: this.modelName } : {}),
            content: typeof reply.content === 'string' ? reply.content : null,
            toolCalls: reply.tool_calls ?? [],
            ms: Date.now() - startedAt,
            ...(usage ? { usage } : {}),
            ...(stream ? { stream } : {}),
          },
        },
        // 边调工具边说的话也是人看得到的;没有工具调用时,这句话就是交付,由下面的 done 记
        calls.length > 0 && typeof reply.content === 'string' && reply.content.trim() ? { kind: 'agent', text: reply.content } : null,
      )
      this.messages.push(reply)
      // 超出每步上限的调用当场回执:不留悬空的 tool_call(它们会一直挂到挂起时才被统一补成"没有执行",而且那句文案对不上)
      for (const call of (reply.tool_calls ?? []).slice(MAX_CALLS_PER_STEP)) {
        this.inject({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ ok: false, code: 'too_many_calls', error: `这一步最多执行 ${MAX_CALLS_PER_STEP} 个调用,这个没有执行;剩下的请在下一步分批发。` }) })
      }
      if (calls.length === 0) {
        const text = typeof reply.content === 'string' ? reply.content : ''
        // 有的模型会把工具调用当成正文吐出来(<tool_calls>… 标签):那不是给用户的答复,也没有被执行,让它重发
        if (leaks < MAX_TOOL_LEAKS && TOOL_MARKUP.test(text)) {
          leaks++
          this.inject({ role: 'user', content: '上一条回复把工具调用写成了正文:既不会执行,也不算交付。要调工具就用 tool_calls,要交付就直接写文字。' })
          continue
        }
        const errors = this.workspace.errors()
        if (errors.length > 0 && fixes < maxFixRounds) {
          // 片子不合规不能交付:把问题告诉模型,让它修完再交付
          fixes++
          this.inject({ role: 'user', content: `片子现在不合规,先修好再说交付:\n${errors.map((issue) => `- ${issue.message}`).join('\n')}` })
          continue
        }
        // 修到上限还不行:照实交付,改动已经在片子里,用户可以接着让模型修或撤销这一轮
        const note = errors.length > 0 ? `\n\n(片子还不合规,这一轮的改动已经落在片子里:可以继续让我修,或撤销这一轮。)\n${errors.map((issue) => `- ${issue.message}`).join('\n')}` : ''
        const shown = text + note
        this.emitUsage()
        this.spans.end(roundSpan, { 'motionshot.stop_reason': 'done', 'motionshot.steps': step + 1, 'motionshot.tool_calls': this.toolCalls })
        this.record({ type: 'done', payload: { step, status: 'done', text: shown } }, { kind: 'agent', text: shown, status: 'done' })
        this.commit()
        this.emit({ type: 'done', text: shown, status: 'done' })
        return { status: 'done', text: shown }
      }
      if (typeof reply.content === 'string' && reply.content) this.emit({ type: 'assistant', text: reply.content })
      // 一步里的只读调用互不依赖:并行执行,回执仍按调用顺序结算。
      // 会写片子的调用保持串行——它们的先后就是语义(先写页面再排剪辑单),不能并发。
      // 配了付费工具阈值时也不并行:那个闸门要在执行之前问,不能先跑了再问。
      const parallel =
        calls.length > 1 &&
        paidToolThresholdFromEnv() === null &&
        calls.every((call) => readOnlyTools.has(call.function.name) && !PAUSE_TOOLS.has(call.function.name) && !this.blockedTools.has(call.function.name))
      const precomputed = parallel
        ? await Promise.all(
            calls.map(async (call) => {
              const startedAt = Date.now()
              const parsed = parseArguments(call.function.arguments)
              if (parsed.ok) this.emit({ type: 'tool_start', name: call.function.name })
              const run = parsed.ok ? await executeTool(call.function.name, parsed.value, this.contextWith(call.function.name), activeTools) : null
              return { run, ms: Date.now() - startedAt }
            }),
          )
        : null
      for (const [index, call] of calls.entries()) {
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
        // 上一次同参数调用失败了:原样重试是正当的(渲染偶发失败、网络抖动),不该按重复处理
        const retry = tracked && history.lastOk === false
        const seen = changed || retry ? 1 : history.seen + 1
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
          if (parsed.ok && !precomputed) this.emit({ type: 'tool_start', name: call.function.name })
          const gate = this.paidGate(call.function.name)
          run = gate ?? precomputed?.[index]?.run ?? (parsed.ok
            ? await executeTool(call.function.name, parsed.value, this.contextWith(call.function.name), activeTools)
            : { result: { ok: false, code: 'invalid_args', error: parsed.error, retry_hint: '参数要写成合法 JSON。' }, images: [] })
          resultSig = digestOf(projectForModel(call.function.name, run.result, run.images).content)
          const same = history.lastResult === resultSig ? history.same + 1 : 0
          // settled:这次调用做完之后片子的指纹。下一次同参数调用拿它比:没变才算重复
          this.signatures.set(signature, { seen, lastResult: resultSig, same, settled: this.fingerprint(), lastOk: run.result.ok !== false })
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
          {
            'motionshot.tool.ok': run.result.ok !== false,
            // 失败必带一个可聚合的错误码:工具没给 code 的(校验不过、素材量不出时长)一律记 tool_error,
            // 不然 span 里只剩一句人话,统计「哪类失败最多」只能靠读文本
            ...(run.result.ok === false ? { 'motionshot.tool.error_code': typeof run.result.code === 'string' ? run.result.code : 'tool_error' } : {}),
          },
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
              this.record({ type: 'pause', payload: { step, toolCallId: call.id, pause: run.pause } }, { kind: 'tool', name: pauseTool(run.pause), args: run.pause, ok: true, note: null, images: [], pending: true })
              this.emitUsage()
              this.emit({ type: 'pause', pause: run.pause })
              return { status: 'paused', text: `托管已经替你答了 ${MAX_AUTO_REPLIES} 次,这一次停下来等你:${run.pause.question}`, pause: run.pause }
            }
            autos++
            const reply = autoReply(run.pause)
            const pending = { id: call.id, pause: run.pause }
            this.record({ type: 'pause', payload: { step, toolCallId: call.id, pause: run.pause } }, { kind: 'tool', name: pauseTool(run.pause), args: run.pause, ok: true, note: null, images: [], pending: true })
            this.record({ type: 'answer', payload: { text: reply.text, choice: reply.choice ?? null, pause: run.pause, auto: true } }, { kind: 'answer', text: reply.text, ...(reply.choice ? { choice: reply.choice } : {}), auto: true })
            const settled = this.settle(pending, reply.text, reply.choice, true)
            this.inject({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(settled) })
            this.flushImages()
            this.emit({ type: 'auto', pause: run.pause, text: reply.text, ...(reply.choice ? { choice: reply.choice } : {}) })
            continue
          }
          this.pending = { id: call.id, pause: run.pause }
          this.closeOpenCalls('同一批里前面的调用在等你答复,这次调用没有执行', call.id)
          this.spans.end(roundSpan, { 'motionshot.stop_reason': 'paused' })
          // 挂起的调用还没有工具结果:只记 pause,恢复时对话才和当时一致
          this.record({ type: 'pause', payload: { step, toolCallId: call.id, pause: run.pause } }, { kind: 'tool', name: pauseTool(run.pause), args: run.pause, ok: true, note: null, images: [], pending: true })
          this.emitUsage()
          this.emit({ type: 'pause', pause: run.pause })
          return { status: 'paused', text: run.pause.question, pause: run.pause }
        }
        const projected = projectForModel(call.function.name, run.result, run.images)
        const full = JSON.stringify(run.result)
        const tool = this.record(
          {
            type: 'tool',
            payload: {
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
              ms: precomputed?.[index]?.ms ?? Date.now() - toolStartedAt,
              images: [...run.images],
            },
          },
          // 人侧只留裁剪过的一行:工具名、参数形状、成没成、一句人话;完整结果在分片里
          toolLine(call.function.name, parsed.ok ? parsed.value : call.function.arguments, run.result, run.images),
        )
        // 折叠占位符要给出取回地址:这条回执在分片里的序号
        this.toolSeqs.set(call.id, tool.seq)
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: projected.content })
        if (projected.images.length > 0) {
          // 图片消息也要进分片(只记路径):不记的话重启后模型侧恢复会少掉这一步看到的图。
          // 分片当场记,进对话延后:一步里后面那些调用的回执不能被图片消息隔开(见 flushImages)
          this.record({ type: 'images', payload: { step, paths: [...projected.images] } })
          this.deferredImages.push({ step, paths: [...projected.images] })
        }
        this.flushImages()
      }
      // 这一步的调用都结算完了:攒着的图片贴进对话(中途挂起或中止时由 closeOpenCalls / answer 负责)
      this.flushImages()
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

  /** 预算用尽或停滞:统一收尾。状态沿用 max_steps(界面与调用方都认它),原因写进分片与 span */
  private exhausted(reason: 'max_steps' | 'tool_calls' | 'stalled' | 'budget', text: string, roundSpan?: SpanHandle): AgentOutcome {
    this.emitUsage()
    const shown = `${text},请继续或换一种做法`
    this.spans.end(roundSpan ?? { traceId: '', spanId: '', name: 'invoke_agent', startedAt: Date.now(), attributes: {} }, { 'motionshot.stop_reason': reason })
    this.record({ type: 'done', payload: { step: this.step, status: 'max_steps', reason, text: shown } }, { kind: 'agent', text: shown, status: 'max_steps' })
    this.commit()
    this.emit({ type: 'done', text: shown, status: 'max_steps' })
    return { status: 'max_steps', text: shown }
  }

  /**
   * 单次付费操作超阈值先问:配了 `MOTIONSHOT_TOOL_COSTS` 与 `MOTIONSHOT_PAID_TOOL_THRESHOLD` 才生效,
   * 且预算不是 observe。问过一次就不再问(用户答完接着用);托管时按「按你的判断来」自动放行。
   */
  private paidGate(name: string): ToolRun | null {
    const threshold = paidToolThresholdFromEnv()
    if (threshold === null) return null
    if ((this.options.costBudget ?? costBudgetFromEnv()).mode === 'observe') return null
    const price = toolCostsFromEnv()[name]
    if (price === undefined || price <= threshold || this.paidAsked.has(name)) return null
    this.paidAsked.add(name)
    const currency = currencyFromEnv()
    return {
      result: { ok: true, pending: true },
      images: [],
      pause: {
        kind: 'question',
        question: `${name} 每次调用约 ${formatCost(price, currency)},超过单次阈值 ${formatCost(threshold, currency)}。这一次要用吗?(答「用」就继续,答别的就换做法)`,
      },
    }
  }

  /** 全片累计用量:库里其它轮次(并行写镜头的写手也算)加这一轮到目前为止 */  private filmUsage(): { promptTokens: number; completionTokens: number; cachedTokens: number } {
    let promptTokens = this.roundTotal.promptTokens + this.roundUsage.promptTokens
    let completionTokens = this.roundTotal.completionTokens + this.roundUsage.completionTokens
    let cachedTokens = this.roundTotal.cachedTokens + this.roundUsage.cachedTokens
    for (const row of this.workspace.record.rounds()) {
      if (row.status === 'voided' || row.id === this.roundId) continue
      promptTokens += row.promptTokens
      completionTokens += row.completionTokens
      cachedTokens += row.cachedTokens
    }
    return { promptTokens, completionTokens, cachedTokens }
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
   * 也不会把被中止的那次调用当成做过了。已经做出来的改动留在片子里,撤销这一轮可以收回去。
   */
  private stopped(): AgentOutcome {
    this.emitUsage()
    this.closeOpenCalls('这一轮被用户中止,这次调用没有做完')
    // 中止也要把这一轮的根 span 收掉:不收的话这条 trace 的所有 span 都成了没有根的孤儿,事后排障拼不起来
    if (this.roundSpan) {
      this.spans.end(this.roundSpan, { 'motionshot.stop_reason': 'aborted', 'motionshot.steps': this.step + 1, 'motionshot.tool_calls': this.toolCalls })
      this.roundSpan = undefined
    }
    const text = '已停下。这一轮已经做出来的改动留在片子里:可以撤销这一轮,或再说一句接着做'
    this.record({ type: 'done', payload: { step: this.step, status: 'aborted', text } }, { kind: 'agent', text, status: 'aborted' })
    this.commit()
    this.emit({ type: 'done', text, status: 'aborted' })
    return { status: 'aborted', text }
  }
}

/** 从环境变量装配 LLM:模型名决定走哪家入口(见 providers.ts);一个入口都没配齐返回 null */
export function llmFromEnv(env: Record<string, string | undefined> = process.env): LLM | null {
  return llmFromProviders(env)
}

/** 从环境变量装配:LLM、能力、工作区。record 与 human 由调用方从库里取:片子在库里的那一行,以及写人的决定的那条通道 */
export function createAgent(options: { filmDir: string; record: LibraryRecord; human?: HumanDecisions; maxSteps?: number; autopilot?: boolean; onEvent?: (event: AgentEvent) => void }): Agent {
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
    ...(options.autopilot ? { autopilot: true } : {}),
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  })
}

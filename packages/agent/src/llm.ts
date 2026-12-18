// @motionshot/agent — LLM 接口。只依赖 OpenAI 兼容的 chat/completions 协议:
// 不绑定厂商;测试用 ScriptedLLM 重放固定响应,不联网。
import type { FetchLike } from '@motionshot/capabilities'

export interface LLMToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type LLMRole = 'system' | 'user' | 'assistant' | 'tool'

/** 多模态内容片段:文字或图片(data URL 或 http 地址) */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export interface LLMMessage {
  role: LLMRole
  /** 数组形式只用于 user 消息(文字 + 图片) */
  content: string | ContentPart[] | null
  /** assistant 发起工具调用时存在 */
  tool_calls?: LLMToolCall[]
  /** role=tool 时对应哪次调用 */
  tool_call_id?: string
}

export interface LLMToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface LLMRequest {
  messages: LLMMessage[]
  tools: LLMToolDefinition[]
  /** 用户中止一轮时传入:在途的请求跟着打断 */
  signal?: AbortSignal
  /** 在途进度:给界面看的,只推统计不推全文;回调出错不影响这一轮 */
  onProgress?: (progress: LLMProgress) => void
}

/**
 * 一次在途请求的进度:让界面说得出"现在在干什么",而不是干等。
 * 只带统计与工具名,不带正文:内容留在传输层,界面要的是阶段。
 */
export interface LLMProgress {
  /** 这次 chat() 已经跑了多久(含续写) */
  elapsedMs: number
  /** 收到响应头没有 */
  headers: boolean
  bytes: number
  frames: number
  /** 距上一段字节多久;一个字节都没来时就是距请求发出多久 */
  idleMs: number
  /** 已经写出的字符数:正文 + 工具调用参数 */
  chars: number
  /** 已经思考了多少字符(推理模型在正文之前先想):只统计长度,不给界面看内容 */
  thinkingChars: number
  /** 正在写哪个工具调用;参数里已经能读出名字与目标时才有 */
  tool?: { name: string; target?: string }
  /** 续写第几次(0 = 没续写) */
  continuations: number
}

export interface LLM {
  /** 模型名:执行时间线里用来区分这次请求用的是哪个模型 */
  readonly model?: string
  /**
   * 最近一次成功请求的用量;这次请求没回 usage 就是 undefined(不会留着上一次的数)。
   * 上下文预算靠它校准字符/token 系数:估算偏低会让上下文悄悄超预算,偏高会过早折叠。
   */
  readonly lastUsage?: LLMUsage
  /** 最近一次请求的流进度:首字节多久、收到多少字节、最长空档、中断后续写了几次 */
  readonly lastStream?: LLMStreamStats
  chat(request: LLMRequest): Promise<LLMMessage>
}

/** 一次成功请求的用量;只用于记账,不影响出片 */
export interface LLMUsage {
  model: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** 前缀缓存命中的输入 token(网关回 prompt_tokens_details.cached_tokens 时才有):命中多少、重算了多少全靠它 */
  cachedTokens?: number
  /** 写进缓存的输入 token(Anthropic 协议网关回 cache_creation_input_tokens 时才有) */
  cacheCreationTokens?: number
  /** 从缓存读的输入 token(Anthropic 协议网关回 cache_read_input_tokens 时才有) */
  cacheReadTokens?: number
}

/** 推理强度可取的档位;不填就不发,由网关定缺省 */
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

/** 思考强度(推理模型按它决定思考深度) */
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number]

/** 把外部输入规范成合法档位;写错/留空返回 undefined,调用方不发这个字段 */
export function normalizeReasoningEffort(value: string | undefined): ReasoningEffort | undefined {
  const normalized = value?.trim().toLowerCase()
  return normalized && (REASONING_EFFORTS as readonly string[]).includes(normalized) ? (normalized as ReasoningEffort) : undefined
}

export interface OpenAIOptions {
  apiKey: string
  model: string
  baseUrl?: string
  temperature?: number
  /**
   * 思考强度(可选)。MiniMax-M4 缺省是最高档 max,日常活填 low/medium 能明显降延迟与费用;
   * 不认这个字段的网关会 400,所以留空时一个字节都不发。
   */
  reasoningEffort?: ReasoningEffort
  fetchImpl?: FetchLike
  /**
   * 整次请求的总时限(毫秒,兜底用);缺省 30 分钟。
   * 长输出被总时限掐断时不再全损:已收到的部分会留下来续写,只有续不上才报错。
   */
  timeoutMs?: number
  /** 首字节时限(毫秒):模型排队或思考时一个字节都不来是正常的,缺省 10 分钟 */
  firstByteTimeoutMs?: number
  /** 空闲时限(毫秒):已经开始出字却这么久没有新字节,才算卡死;缺省 120 秒 */
  idleTimeoutMs?: number
  /** 中断后最多补发几次续写;缺省 3 次 */
  maxContinuations?: number
  /** 失败后的重试次数(不含第一次);缺省 2 次 */
  retries?: number
  /** 重试的起始等待(毫秒);缺省 500,指数退避并封顶 8 秒 */
  retryDelayMs?: number
  /** 每次成功请求回一次用量;写台账用,回调出错不影响请求 */
  onUsage?: (usage: LLMUsage) => void
  /**
   * 前缀缓存(可选):anthropic = 给 system 消息加 cache_control 断点,走 Anthropic 协议的网关据此复用前缀。
   * 缺省不发:多数 OpenAI 兼容接口会自动缓存前缀,多带一个字段反而可能被 400 拒掉。
   */
  promptCache?: 'off' | 'anthropic'
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null
      tool_calls?: LLMToolCall[]
    }
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    /** OpenAI 兼容网关的前缀缓存命中量 */
    prompt_tokens_details?: { cached_tokens?: number }
    /** Anthropic 协议网关的缓存写入量与读取量 */
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
  }
  error?: { message?: string }
}

/** 流式一包:delta 只有增量;工具调用按 index 分段发,参数要自己拼 */
interface ChatCompletionChunk {
  choices?: Array<{
    delta?: {
      content?: string | null | Array<{ text?: string }>
      /** 推理模型的思考增量(MiniMax-M4 等走这个字段):只统计长度,不进正文 */
      reasoning_content?: string | null
      reasoning?: string | null
      tool_calls?: Array<{ index?: number; id?: string; type?: 'function'; function?: { name?: string; arguments?: string } }>
    }
    finish_reason?: string | null
  }>
  usage?: ChatCompletionResponse['usage']
  error?: { message?: string }
}

/** 流里网关明确报的错(data: {"error":…}):不是网络抖动,不再重试 */
class LLMStreamError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LLMStreamError'
  }
}

/** 网关回的用量 → 记账用的形状;没回缓存字段就留 undefined,不把"没命中"和"没上报"混成同一件事 */
function usageOf(model: string, raw: ChatCompletionResponse['usage']): LLMUsage | undefined {
  if (!raw) return undefined
  const cached = raw.prompt_tokens_details?.cached_tokens
  return {
    model,
    promptTokens: raw.prompt_tokens ?? 0,
    completionTokens: raw.completion_tokens ?? 0,
    totalTokens: raw.total_tokens ?? 0,
    ...(typeof cached === 'number' ? { cachedTokens: cached } : {}),
    ...(typeof raw.cache_creation_input_tokens === 'number' ? { cacheCreationTokens: raw.cache_creation_input_tokens } : {}),
    ...(typeof raw.cache_read_input_tokens === 'number' ? { cacheReadTokens: raw.cache_read_input_tokens } : {}),
  }
}

/** 拼成 assistant 消息:没有正文就是 null,工具调用按出现顺序排 */
function messageOf(content: string, calls: Array<{ id: string; name: string; arguments: string }>): LLMMessage {
  return {
    role: 'assistant',
    content: content || null,
    ...(calls.length
      ? { tool_calls: calls.map((call, index) => ({ id: call.id || `call_${index}`, type: 'function' as const, function: { name: call.name, arguments: call.arguments } })) }
      : {}),
  }
}

/** 一次请求的流进度:用来区分"卡死"和"慢"——两者的处理完全不同 */
export interface LLMStreamStats {
  /** 从发出请求到收到响应头的毫秒 */
  headerMs: number
  /** 从发出请求到第一段字节的毫秒;一个字节都没来就没有 */
  firstByteMs?: number
  /** 这次 chat() 总共花了多久(含续写) */
  elapsedMs: number
  bytes: number
  frames: number
  /** 收到第一段字节之后,相邻两段字节之间最长的一次空档 */
  maxIdleMs: number
  /**
   * 这次 chat() 里模型思考了多少字符(reasoning_content / reasoning):只统计,不进正文也不进对话。
   * 和 chars 一起落进 span 与分片:一步花了多少输出、其中多少没变成可见内容,不用再靠 token 反推。
   */
  thinkingChars: number
  /** 这次 chat() 里落到正文与工具调用参数里的字符(可见输出) */
  chars: number
  /** 怎么收的场:正常读完、被中断后抢救回来,还是彻底失败 */
  outcome: 'done' | 'interrupted' | 'failed'
  /** 中断后补发了几次续写 */
  continuations: number
}

type WatchdogCause = 'first_byte' | 'idle' | 'deadline'

interface Watchdog {
  signal: AbortSignal
  readonly cause?: WatchdogCause
  /** 收到一段字节:重新按空闲窗口计时 */
  tick(): void
  stop(): void
}

/**
 * 看门狗:三种时限分开计时,不再用一把尺子量到底。
 * - 首字节:模型排队或思考时一个字节都不来是正常的,给得宽
 * - 空闲:已经开始出字却迟迟没有新字节,才是真卡死,给得紧
 * - 总时限:兜底,防跑飞
 * 每收到一段字节就重置空闲计时:慢而健康的生成永远不会被掐断。
 */
function createWatchdog(limits: { firstByteMs: number; idleMs: number; totalMs: number }): Watchdog {
  const controller = new AbortController()
  let cause: WatchdogCause | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const fire = (why: WatchdogCause): void => {
    if (cause) return
    cause = why
    controller.abort(new DOMException(why === 'deadline' ? 'deadline exceeded' : 'no bytes for too long', 'TimeoutError'))
  }
  const arm = (ms: number, why: WatchdogCause): void => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => fire(why), ms)
  }
  arm(limits.firstByteMs, 'first_byte')
  const totalTimer = setTimeout(() => fire('deadline'), limits.totalMs)
  return {
    signal: controller.signal,
    get cause() {
      return cause
    },
    tick() {
      if (!cause) arm(limits.idleMs, 'idle')
    },
    stop() {
      clearTimeout(idleTimer)
      clearTimeout(totalTimer)
    },
  }
}

interface StreamRead {
  message: LLMMessage
  usage?: ChatCompletionResponse['usage']
  /** 流正常收尾:读到 [DONE] 或连接自然结束 */
  complete: boolean
  /** 没读完时的原因(空闲超时、总时限、连接被重置…) */
  failure?: unknown
}

interface StreamHooks {
  /** 在途请求的信号:中止时不等底层连接反应,立刻收手 */
  signal?: AbortSignal
  /** 每收到一段字节(网关的心跳也算) */
  onBytes?: (byteLength: number) => void
  /** 每解析出一帧数据 */
  onFrame?: () => void
  /** 收到一段字节并处理完:把已经拼出来的正文与工具调用交出去(只读快照) */
  onSnapshot?: (snapshot: { content: string; reasoning: string; calls: Array<{ name: string; arguments: string }> }) => void
}

/** 进度回调的最小间隔:界面一秒刷新一次就够,别把事件流打爆 */
const PROGRESS_INTERVAL_MS = 500

/** 从还没写完的参数里尽早读出目标:只认 file / shot / src 这类短字段,读不到就不给 */
function targetOf(args: string): string | undefined {
  const matched = /"(?:file|shot|src)"\s*:\s*"([^"\\]{1,120})/.exec(args)
  return matched?.[1]
}

/**
 * 读一条流式回复:正文与工具调用都是增量,拼成整条消息;用量在最后一包(choices 为空)。
 * 用流式不是为了逐字显示:非流式请求要等整段生成完才回响应头,长输出会先被链路上的"空闲"超时掐掉。
 * 流被打断时把已经收到的部分原样带出去:上层靠它续写,几分钟的生成不能跟着连接一起丢。
 */
/**
 * 工具调用按 index 归位,不直接当下标用数组:网关会跳号(先给 1 再给 0、0 之后直接 2)、乱序,
 * 用数组存就成了稀疏数组——find 不跳过空槽,读空槽的 .name 会抛 TypeError,map 还会把跳号那格的调用悄悄丢掉。
 */
type CallSlot = { id: string; name: string; arguments: string }

/** 一帧里的工具调用增量:元素可能是 null、缺 function、index 不是非负整数,一律按运行时形状收 */
function slotOf(raw: unknown, slots: Map<number, CallSlot>): void {
  if (!raw || typeof raw !== 'object') return
  const call = raw as { index?: unknown; id?: unknown; function?: unknown }
  const index = typeof call.index === 'number' && Number.isInteger(call.index) && call.index >= 0 ? call.index : slots.size
  const slot = slots.get(index) ?? { id: '', name: '', arguments: '' }
  slots.set(index, slot)
  if (typeof call.id === 'string' && call.id) slot.id = call.id
  const fn = call.function
  if (!fn || typeof fn !== 'object') return
  const { name, arguments: args } = fn as { name?: unknown; arguments?: unknown }
  // 名字与参数都可能分几帧到:按到达顺序接起来
  if (typeof name === 'string' && name) slot.name += name
  if (typeof args === 'string' && args) slot.arguments += args
}

/** 按 index 升序压成紧凑数组:上层拿到的永远没有空槽、没有 undefined */
function orderedCalls(slots: Map<number, CallSlot>): CallSlot[] {
  return [...slots.entries()].sort((left, right) => left[0] - right[0]).map(([, slot]) => slot)
}

/** 整包 JSON 里的工具调用(非流式分支):和流式一样可能带 null、缺 function、缺 id,统一成能安全遍历的形状 */
function normalizeCalls(raw: unknown): LLMToolCall[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item, index) => {
    if (!item || typeof item !== 'object') return []
    const call = item as { id?: unknown; function?: unknown }
    const fn = call.function
    if (!fn || typeof fn !== 'object') return []
    const { name, arguments: args } = fn as { name?: unknown; arguments?: unknown }
    if (typeof name !== 'string' || !name) return []
    return [{ id: typeof call.id === 'string' && call.id ? call.id : `call_${index}`, type: 'function' as const, function: { name, arguments: typeof args === 'string' ? args : '' } }]
  })
}

async function readStream(response: Response, hooks: StreamHooks = {}): Promise<StreamRead> {
  if (!response.body) throw new Error('LLM 流式响应没有 body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  let reasoning = ''
  let usage: ChatCompletionResponse['usage']
  let complete = false
  let failure: unknown
  const slots = new Map<number, CallSlot>()
  /** 处理一帧;返回 true 表示这一条流到头了 */
  const take = (line: string): boolean => {
    const match = /^data:\s*(.*)$/.exec(line)
    if (!match) return false
    const payload = match[1]!.trim()
    if (!payload) return false
    if (payload === '[DONE]') return true
    let chunk: ChatCompletionChunk
    try {
      chunk = JSON.parse(payload) as ChatCompletionChunk
    } catch {
      return false // 半截或网关自己的心跳:跳过,不当成错误
    }
    if (chunk.error) throw new LLMStreamError(`LLM 流式响应报错:${chunk.error.message ?? 'unknown'}`)
    hooks.onFrame?.()
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta
      if (typeof delta?.content === 'string') content += delta.content
      else if (Array.isArray(delta?.content)) content += delta.content.map((part) => part.text ?? '').join('')
      // 思考增量只记长度:界面要能说"在思考、已经想了多少",正文里不能混进思考
      if (typeof delta?.reasoning_content === 'string') reasoning += delta.reasoning_content
      else if (typeof delta?.reasoning === 'string') reasoning += delta.reasoning
      const incoming: unknown = delta?.tool_calls
      if (Array.isArray(incoming)) for (const item of incoming) slotOf(item, slots)
    }
    if (chunk.usage) usage = chunk.usage
    return false
  }
  /** 读下一段:信号中止时不等底层连接反应,立刻收手(已经收到的部分照样带出去) */
  const readNext = async (): Promise<Awaited<ReturnType<typeof reader.read>>> => {
    const signal = hooks.signal
    if (!signal) return reader.read()
    if (signal.aborted) throw signal.reason ?? new Error('aborted')
    return await new Promise((resolve, reject) => {
      const onAbort = (): void => reject(signal.reason ?? new Error('aborted'))
      signal.addEventListener('abort', onAbort, { once: true })
      reader.read().then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }
  try {
    for (;;) {
      let step: Awaited<ReturnType<typeof reader.read>>
      try {
        step = await readNext()
      } catch (error) {
        // 空闲超时、总时限、连接被重置:已经收到的部分要留下,不能跟着一起丢
        failure = error
        break
      }
      if (step.done) {
        complete = true
        break
      }
      hooks.onBytes?.(step.value.byteLength)
      buffer += decoder.decode(step.value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      let finished = false
      for (const line of lines) {
        if (take(line.trimEnd())) {
          finished = true
          break
        }
      }
      hooks.onSnapshot?.({ content, reasoning, calls: orderedCalls(slots) })
      if (finished) {
        complete = true
        break
      }
    }
    if (!failure) {
      buffer += decoder.decode()
      if (buffer && take(buffer.trimEnd())) complete = true
    }
  } finally {
    // [DONE] 之后网关不一定立刻关连接:主动收掉,别把 socket 挂在那里
    void reader.cancel().catch(() => {})
  }
  return { message: messageOf(content, orderedCalls(slots)), usage, complete, ...(failure === undefined ? {} : { failure }) }
}

/** 网关可能忽略 stream 直接回整包 JSON(少数兼容层):按 content-type 分开读 */
async function readReply(response: Response, hooks: StreamHooks = {}): Promise<StreamRead> {
  const type = response.headers.get('content-type') ?? ''
  if (type.includes('application/json')) {
    let data: ChatCompletionResponse
    try {
      data = (await response.json()) as ChatCompletionResponse
    } catch (error) {
      throw new Error(`LLM 响应不是合法 JSON:${errorMessage(error)}`)
    }
    const message = data.choices?.[0]?.message
    if (!message) throw new Error(`LLM 响应缺少 choices[0].message:${data.error?.message ?? 'unknown'}`)
    // 整包 JSON 同样可能带 null、缺 function、缺 id 的调用:统一规范化,不让上层读到半截形状
    const toolCalls = normalizeCalls(message.tool_calls)
    return {
      message: { role: 'assistant', content: message.content ?? null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      usage: data.usage,
      complete: true,
    }
  }
  return readStream(response, hooks)
}

/** 已收到的部分值不值得续写:太短就从头重发,续写反而更贵 */
const MIN_SALVAGE_CHARS = 200

/** 续写时给模型看的提示:只补剩下的,别重写 */
export const CONTINUE_HINT =
  '上一条回复在生成途中被中断,没有写完;上面是已经写出的部分。请只接着它把剩下的写完:不要重复已经写出的部分,不要写开场白或解释。被打断的是工具调用的参数时,就继续输出同一段 JSON 的剩余部分。'

function parses(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** 参数还不是合法 JSON 的调用:被中断时它没写完 */
function brokenCalls(message: LLMMessage): LLMToolCall[] {
  return (message.tool_calls ?? []).filter((call) => !parses(call.function.arguments))
}

/** 已经写出的部分:正文与每个调用的参数原样带上,续写时当 assistant 前缀 */
function partialText(message: LLMMessage): string {
  const parts: string[] = []
  if (typeof message.content === 'string' && message.content) parts.push(message.content)
  for (const call of message.tool_calls ?? []) parts.push(`调用 ${call.function.name},参数:${call.function.arguments}`)
  return parts.join('\n')
}

/** 模型续写时可能裹一层代码围栏:去掉再接 */
function stripFence(text: string): string {
  return text.trim().replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```$/, '')
}

/**
 * 把续写回来的内容接到被打断的那一段后面。接不上(模型重写了、跑题了)就返回 null:
 * 宁可整步重发,也不能把半截参数当成合法调用去执行。
 */
function stitch(broken: LLMMessage, rest: LLMMessage): LLMMessage | null {
  const content = [broken.content, rest.content]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('')
  const restCalls = rest.tool_calls ?? []
  const candidates = [
    typeof rest.content === 'string' && rest.content.trim() ? stripFence(rest.content) : '',
    ...restCalls.map((call) => call.function.arguments),
  ].filter((candidate) => candidate.length > 0)
  const calls = (broken.tool_calls ?? []).map((call) => ({ id: call.id, name: call.function.name, arguments: call.function.arguments }))
  for (const call of calls) {
    if (parses(call.arguments)) continue
    // 先试"直接接上",再试"同一个调用整段重给"
    const joined = candidates.map((candidate) => call.arguments + candidate).find((text) => parses(text))
    const whole = restCalls.find((item) => item.function.name === call.name && parses(item.function.arguments))
    if (joined !== undefined) call.arguments = joined
    else if (whole) call.arguments = whole.function.arguments
    else return null
  }
  const known = new Set(calls.map((call) => call.id))
  const merged = [...calls, ...restCalls.filter((call) => !known.has(call.id)).map((call) => ({ id: call.id, name: call.function.name, arguments: call.function.arguments }))]
  return messageOf(content, merged)
}

/** 超时按哪种时限说的:写在报错里,一眼看出是卡死还是太慢 */
function timeoutError(cause: WatchdogCause | undefined, limitMs: number, failure: unknown): LLMTimeoutError {
  const why = cause === 'first_byte' ? '一直没等到第一个字节' : cause === 'idle' ? '出字后长时间没有新字节' : '到了总时限'
  return new LLMTimeoutError(`LLM 请求超时(${limitMs}ms,${why}):${errorMessage(failure)}`)
}

/** 这些状态码可以再试一次;401/403/404/400 这类配置或参数错误重试也没用 */
function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
}

/** Retry-After 支持秒数与 HTTP 日期;最多等 30 秒,免得一次重试把一轮拖死 */
function retryAfterMs(header: string | null): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000)
  const at = Date.parse(header)
  if (!Number.isNaN(at)) return Math.min(Math.max(0, at - Date.now()), 30_000)
  return null
}

/** 状态码补一句怎么办:正文常常是英文加一串错误码,用户只看得懂这一句 */
function statusHint(status: number): string {
  if (status === 401 || status === 403) return '密钥无效或没有权限,检查接口地址与密钥'
  if (status === 402) return '账户余额不足,充值,或在模型菜单里换一个入口'
  if (status === 404) return '接口或模型名不存在,检查接口地址与模型名'
  if (status === 429) return '请求太频繁,稍后再试'
  return ''
}

function backoffMs(attempt: number, base: number): number {
  if (base <= 0) return 0
  const wait = Math.min(base * 2 ** attempt, 8_000)
  // 加一点抖动:多个并发请求不要同时重试
  return wait + Math.floor(Math.random() * Math.max(1, Math.floor(wait * 0.2)))
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      done()
      reject(signal?.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      done()
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  // 超时与网络错误的名字比 stack 有用
  if (error.name === 'TimeoutError') return `请求超时(${error.message})`
  // fetch 只会说 "fetch failed";真正的原因(连接被重置、域名解析失败…)在 cause 里
  const cause = (error as Error & { cause?: unknown }).cause
  if (!(cause instanceof Error)) return error.message
  const code = (cause as { code?: unknown }).code
  const detail = `${cause.message}${typeof code === 'string' ? `(${code})` : ''}`
  return error.message.includes(detail) ? error.message : `${error.message}:${detail}`
}

/** 模型请求超时:agent 认得它,可以让这一轮接着做(把活拆小),而不是整轮作废 */
export class LLMTimeoutError extends Error {
  readonly code = 'llm_timeout'
  constructor(message: string) {
    super(message)
    this.name = 'LLMTimeoutError'
  }
}

/** OpenAI 兼容 chat/completions;tool_calls 原样回传,由 agent 循环执行 */
export function createOpenAILLM(options: OpenAIOptions): LLM {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const baseUrl = (options.baseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
  const temperature = options.temperature ?? 0.3
  const totalMs = Math.max(1, options.timeoutMs ?? 30 * 60_000)
  const firstByteMs = Math.max(1, options.firstByteTimeoutMs ?? 10 * 60_000)
  const idleMs = Math.max(1, options.idleTimeoutMs ?? 120_000)
  const maxContinuations = Math.max(0, Math.floor(options.maxContinuations ?? 3))
  const retries = Math.max(0, Math.floor(options.retries ?? 2))
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 500)
  const cacheSystem = options.promptCache === 'anthropic'
  const limitOf = (cause: WatchdogCause): number => (cause === 'first_byte' ? firstByteMs : cause === 'idle' ? idleMs : totalMs)
  /** 最近一次成功请求的用量;每次请求开始清空,失败或没回 usage 时保持 undefined */
  let last: LLMUsage | undefined
  /** 最近一次请求的流进度;写进执行时间线,下次一眼看出是卡死还是太慢 */
  let stream: LLMStreamStats | undefined

  return {
    model: options.model,
    get lastUsage(): LLMUsage | undefined {
      return last
    },
    get lastStream(): LLMStreamStats | undefined {
      return stream
    },
    async chat(request: LLMRequest): Promise<LLMMessage> {
      last = undefined
      const startedAt = Date.now()
      // 进度对象从请求发出那一刻就对外可见:失败时也要读得到——是卡死(一个字节都没有)还是太慢(一直在出字),
      // 只凭一句「超时」分不出来,而失败恰恰是最需要它的时候
      const stats: LLMStreamStats = { headerMs: 0, elapsedMs: 0, bytes: 0, frames: 0, maxIdleMs: 0, thinkingChars: 0, chars: 0, outcome: 'done', continuations: 0 }
      stream = stats
      const finish = (outcome: LLMStreamStats['outcome']): void => {
        stats.outcome = outcome
        stats.elapsedMs = Date.now() - startedAt
      }
      let attempt = 0
      // 网关不认 stream_options 时降一档:仍走流式,只是这一轮拿不到用量。只降一次
      let includeUsage = true
      /** 已经抢救出来的部分:下一次请求带着它续写,而不是从头重来 */
      let carried: LLMMessage | null = null
      let lastReportAt = 0
      /** 这次尝试里已经拼出来的内容:进度只报统计,不报全文 */
      let snapshot: { content: string; reasoning: string; calls: Array<{ name: string; arguments: string }> } = { content: '', reasoning: '', calls: [] }
      for (;;) {
        const messages = carried
          ? [...request.messages, { role: 'assistant' as const, content: partialText(carried) }, { role: 'user' as const, content: CONTINUE_HINT }]
          : request.messages
        const watchdog = createWatchdog({ firstByteMs, idleMs, totalMs })
        // 用户中止与超时合成一个信号;两者都打断在途请求
        const signal = request.signal ? AbortSignal.any([watchdog.signal, request.signal]) : watchdog.signal
        const sentAt = Date.now()
        let lastByteAt = sentAt
        let firstByte: number | undefined
        let sawHeaders = false
        let sawContent = false
        const report = (force: boolean): void => {
          if (!request.onProgress) return
          const now = Date.now()
          if (!force && now - lastReportAt < PROGRESS_INTERVAL_MS) return
          lastReportAt = now
          const chars = snapshot.content.length + snapshot.calls.reduce((sum, call) => sum + call.arguments.length, 0)
          const writing = snapshot.calls.find((call) => call.name)
          const target = writing ? targetOf(writing.arguments) : undefined
          try {
            request.onProgress({
              elapsedMs: now - startedAt,
              headers: sawHeaders,
              bytes: stats.bytes,
              frames: stats.frames,
              idleMs: now - lastByteAt,
              chars,
              thinkingChars: snapshot.reasoning.length,
              ...(writing ? { tool: { name: writing.name, ...(target ? { target } : {}) } } : {}),
              continuations: stats.continuations,
            })
          } catch {
            // 界面回调出错不影响这一轮
          }
        }
        snapshot = { content: '', reasoning: '', calls: [] }
        // 思考与可见输出按增量累计:快照是这一段流的累计值,同一段不能算两次;续写时各自从零开始
        let counted = { thinking: 0, chars: 0 }
        // 请求刚发出:界面先知道"等待模型响应",而不是干等
        report(true)
        const hooks: StreamHooks = {
          signal,
          onBytes: (byteLength) => {
            const now = Date.now()
            stats.bytes += byteLength
            if (firstByte === undefined) firstByte = now - sentAt
            else stats.maxIdleMs = Math.max(stats.maxIdleMs, now - lastByteAt)
            lastByteAt = now
            // 有字节就算活着:慢而健康的生成不该被任何时限掐掉
            watchdog.tick()
          },
          onFrame: () => {
            stats.frames++
          },
          onSnapshot: (next) => {
            const first = !sawContent
            sawContent = true
            snapshot = next
            // 统计进 stats:思考与可见输出分开记,这一步花了多少、其中多少没变成内容,落盘后直接看
            const visible = next.content.length + next.calls.reduce((sum, call) => sum + call.arguments.length, 0)
            stats.thinkingChars += Math.max(0, next.reasoning.length - counted.thinking)
            stats.chars += Math.max(0, visible - counted.chars)
            counted = { thinking: next.reasoning.length, chars: visible }
            // 第一段内容立刻报:界面从"等待响应"切到"在写什么",不用等节流窗口
            report(first)
          },
        }
        // 没有工具时不能带 tool_choice:部分网关会以「tools must be set」400 拒掉整个请求
        const tools = request.tools?.length ? request.tools : undefined
        let response: Response
        try {
          response = await fetchImpl(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${options.apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: options.model,
              temperature,
              // 流式:生成期间一直有字节回来,前面链路的"空闲/响应头"超时就不会掐断长输出
              stream: true,
              ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
              ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
              ...(tools ? { tools, tool_choice: 'auto' } : {}),
              messages: messages.map((message): Record<string, unknown> => {
                // 前缀缓存:system 与工具定义每一步都都一样,给 system 打上断点,网关就能复用这一段前缀
                if (cacheSystem && message.role === 'system' && typeof message.content === 'string') {
                  return { role: 'system', content: [{ type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }] }
                }
                if (Array.isArray(message.content)) {
                  return { role: message.role, content: message.content }
                }
                if (message.role === 'tool') {
                  return { role: 'tool', tool_call_id: message.tool_call_id, content: message.content ?? '' }
                }
                if (message.role === 'assistant') {
                  return {
                    role: 'assistant',
                    content: message.content,
                    ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
                  }
                }
                return { role: message.role, content: message.content ?? '' }
              }),
            }),
            signal,
          })
        } catch (error) {
          watchdog.stop()
          // 用户叫停:不再重试,交给 agent 收尾
          if (request.signal?.aborted) throw error
          // 超时不重发:一个字节都没收到,重发只会把这一轮再拖一遍
          if (watchdog.cause || (error instanceof Error && error.name === 'TimeoutError')) {
            throw timeoutError(watchdog.cause, watchdog.cause ? limitOf(watchdog.cause) : totalMs, error)
          }
          if (attempt >= retries) {
            throw new Error(`LLM 请求失败(网络错误${attempt > 0 ? `,已重试 ${attempt} 次` : ''}):${errorMessage(error)}`)
          }
          await sleep(backoffMs(attempt, retryDelayMs), request.signal)
          attempt++
          continue
        }
        stats.headerMs = Date.now() - sentAt
        if (firstByte !== undefined) stats.firstByteMs = firstByte
        sawHeaders = true
        report(true)

        if (response.ok) {
          let read: StreamRead
          try {
            read = await readReply(response, hooks)
          } catch (error) {
            watchdog.stop()
            // 用户叫停:原样抛
            if (request.signal?.aborted) throw error
            // 流里网关自己报的错(限流、参数…):状态码已经是 200,重发同一份请求也没用
            if (error instanceof LLMStreamError) throw error
            if (watchdog.cause) throw timeoutError(watchdog.cause, limitOf(watchdog.cause), error)
            if (attempt >= retries) {
              throw new Error(`LLM 请求失败(流式中断${attempt > 0 ? `,已重试 ${attempt} 次` : ''}):${errorMessage(error)}`)
            }
            await sleep(backoffMs(attempt, retryDelayMs), request.signal)
            attempt++
            continue
          }
          watchdog.stop()
          const usage = usageOf(options.model, read.usage)
          if (usage) {
            last = usage
            try {
              options.onUsage?.(usage)
            } catch {
              // 记账失败不影响这一轮
            }
          }

          if (read.complete) {
            const message = carried ? stitch(carried, read.message) : read.message
            if (!message) {
              // 续写接不上(模型重写了、跑题了):整步重发,内容丢了但不会把半截参数当合法调用执行
              carried = null
              if (attempt >= retries) throw new Error('LLM 续写接不上被打断的内容,重发也失败了')
              await sleep(backoffMs(attempt, retryDelayMs), request.signal)
              attempt++
              continue
            }
            finish(carried ? 'interrupted' : 'done')
            return message
          }

          // 流没读完:已经收到的部分不能跟着连接一起丢
          const partial = read.message
          if (partialText(partial).length < MIN_SALVAGE_CHARS) {
            // 没多少内容,续写反而更贵:照老办法来——超时报错,连接断了重发
            if (watchdog.cause || (read.failure instanceof Error && read.failure.name === 'TimeoutError')) {
              throw timeoutError(watchdog.cause, watchdog.cause ? limitOf(watchdog.cause) : totalMs, read.failure)
            }
            if (attempt >= retries) {
              throw new Error(`LLM 请求失败(流式中断${attempt > 0 ? `,已重试 ${attempt} 次` : ''}):${errorMessage(read.failure)}`)
            }
            await sleep(backoffMs(attempt, retryDelayMs), request.signal)
            attempt++
            continue
          }
          // 调用都写完了、只是连接没收尾:直接用
          if (brokenCalls(partial).length === 0 && (partial.tool_calls?.length ?? 0) > 0) {
            finish('interrupted')
            return partial
          }
          if (stats.continuations >= maxContinuations) {
            throw timeoutError(watchdog.cause, watchdog.cause ? limitOf(watchdog.cause) : totalMs, read.failure ?? new Error('续写次数用完'))
          }
          // 带着已经写出的部分续写:几分钟的生成不该从头再来
          carried = (carried ? stitch(carried, partial) : null) ?? partial
          stats.continuations++
          continue
        }

        const body = (await response.text()).slice(0, 500)
        // 有的网关不认 stream_options:去掉它再来一次,别为了记账把整轮弄挂
        if (response.status === 400 && includeUsage && /stream_options|include_usage/i.test(body)) {
          includeUsage = false
          continue
        }
        const retry = retryableStatus(response.status) && attempt < retries
        if (!retry) {
          const hint = statusHint(response.status)
          throw new Error(`LLM 请求失败(HTTP ${response.status}${hint ? `,${hint}` : ''}${attempt > 0 ? `,已重试 ${attempt} 次` : ''}):${body}`)
        }
        await sleep(retryAfterMs(response.headers.get('retry-after')) ?? backoffMs(attempt, retryDelayMs), request.signal)
        attempt++
      }
    },
  }
}

/** 测试/回放用:按顺序返回预设响应,并记录每次请求 */
export class ScriptedLLM implements LLM {
  readonly requests: LLMRequest[] = []
  private readonly responses: LLMMessage[]

  constructor(responses: LLMMessage[]) {
    this.responses = responses.map((message) => structuredClone(message))
  }

  async chat(request: LLMRequest): Promise<LLMMessage> {
    // 只留能序列化的部分:进度回调与中止信号克隆不了,记下来也没法回放
    this.requests.push(structuredClone({ messages: request.messages, tools: request.tools }))
    const next = this.responses.shift()
    if (!next) throw new Error('ScriptedLLM 响应已耗尽')
    return structuredClone(next)
  }
}

/** 构造一次工具调用(测试用) */
export function toolCall(id: string, name: string, args: unknown): LLMToolCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

/** 一条带图的用户消息:文字在前,图片在后 */
export function visionMessage(text: string, imageUrls: string[]): LLMMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }, ...imageUrls.map((url) => ({ type: 'image_url' as const, image_url: { url } }))],
  }
}

/** 工具产出的图片贴回对话时的那句说明 */
export const IMAGE_CAPTION = '上一步工具产出的图片(按顺序):'
/** 分片里只记图片路径,不记 base64:一张图几 MB,记进事件流会让分片放大几十倍 */
export const LOCAL_IMAGE_PREFIX = 'motionshot-local:'

/** 用户消息附带的参考图:文字是原话,图片先记本地路径,恢复时再读成 data URL */
export function userImageMessage(text: string, paths: string[]): LLMMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }, ...paths.map((path) => ({ type: 'image_url' as const, image_url: { url: `${LOCAL_IMAGE_PREFIX}${path}` } }))],
  }
}

/** 恢复出来的图片消息:先带本地路径,发请求前由 hydrateImages 读成 data URL */
export function localImageMessage(paths: string[]): LLMMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text: IMAGE_CAPTION }, ...paths.map((path) => ({ type: 'image_url' as const, image_url: { url: `${LOCAL_IMAGE_PREFIX}${path}` } }))],
  }
}

/**
 * 把本地路径的图片读成 data URL。读不到(那一轮被撤销、文件已删)就丢掉那张图;
 * 一张都不剩就丢掉整条消息——只留一句"上一步产出了图片"会误导模型以为自己看过了。
 */
export function hydrateImages(messages: LLMMessage[], read: (path: string) => string | null): LLMMessage[] {
  return messages.flatMap((message) => {
    if (!Array.isArray(message.content)) return [message]
    const local = message.content.some((part) => part.type === 'image_url' && part.image_url.url.startsWith(LOCAL_IMAGE_PREFIX))
    if (!local) return [message]
    const parts = message.content.flatMap((part) => {
      if (part.type !== 'image_url' || !part.image_url.url.startsWith(LOCAL_IMAGE_PREFIX)) return [part]
      const url = read(part.image_url.url.slice(LOCAL_IMAGE_PREFIX.length))
      return url ? [{ type: 'image_url' as const, image_url: { url } }] : []
    })
    if (parts.some((part) => part.type === 'image_url')) return [{ ...message, content: parts }]
    // 参考图读不到时仍留下用户原话。只剩「上一步产出了图片」这种说明时整条丢掉,免得模型以为自己看过
    const text = parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
    return text && text !== IMAGE_CAPTION ? [{ ...message, content: text }] : []
  })
}

/** 有多少条消息带图片:按水位裁剪时先数它 */
export function countImageMessages(messages: LLMMessage[]): number {
  let count = 0
  for (const message of messages) {
    if (Array.isArray(message.content) && message.content.some((part) => part.type === 'image_url')) count++
  }
  return count
}

/** 旧图片只保留最近 keep 条消息里的,控制上下文大小;文字一律保留 */
export function pruneImages(messages: LLMMessage[], keep = 2): LLMMessage[] {
  const out = structuredClone(messages)
  let seen = 0
  for (let index = out.length - 1; index >= 0; index--) {
    const message = out[index]!
    if (!Array.isArray(message.content)) continue
    const parts = message.content.filter((part) => part.type === 'image_url')
    if (parts.length === 0) continue
    seen++
    if (seen <= keep) continue
    message.content = message.content.filter((part) => part.type !== 'image_url')
    if (message.content.length === 0) message.content = null
  }
  return out
}

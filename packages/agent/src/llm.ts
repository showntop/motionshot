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
}

export interface LLM {
  /** 模型名:执行时间线里用来区分这次请求用的是哪个模型 */
  readonly model?: string
  /**
   * 最近一次成功请求的用量;这次请求没回 usage 就是 undefined(不会留着上一次的数)。
   * 上下文预算靠它校准字符/token 系数:估算偏低会让上下文悄悄超预算,偏高会过早折叠。
   */
  readonly lastUsage?: LLMUsage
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

/** 推理强度:推理模型按它决定思考深度;不填就不发,由网关定缺省 */
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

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
  /** 单次请求的超时(毫秒);缺省 180 秒 */
  timeoutMs?: number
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
  if (error instanceof Error) {
    // 超时与网络错误的名字比 stack 有用
    return error.name === 'TimeoutError' ? `请求超时(${error.message})` : error.message
  }
  return String(error)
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
  const timeoutMs = Math.max(1, options.timeoutMs ?? 180_000)
  const retries = Math.max(0, Math.floor(options.retries ?? 2))
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 500)
  const cacheSystem = options.promptCache === 'anthropic'
  /** 最近一次成功请求的用量;每次请求开始清空,失败或没回 usage 时保持 undefined */
  let last: LLMUsage | undefined

  return {
    model: options.model,
    get lastUsage(): LLMUsage | undefined {
      return last
    },
    async chat(request: LLMRequest): Promise<LLMMessage> {
      last = undefined
      let attempt = 0
      for (;;) {
        const timeout = AbortSignal.timeout(timeoutMs)
        // 用户中止与超时合成一个信号;两者都打断在途请求
        const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout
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
              ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
              ...(tools ? { tools, tool_choice: 'auto' } : {}),
              messages: request.messages.map((message): Record<string, unknown> => {
                // 前缀缓存:system 与工具定义每一步都一样,给 system 打上断点,网关就能复用这一段前缀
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
          // 用户叫停:不再重试,交给 agent 收尾
          if (request.signal?.aborted) throw error
          // 单次请求超时通常意味着这一轮上下文/模型就不适合再等:直接报,不把一轮拖成九分钟
          if (error instanceof Error && error.name === 'TimeoutError') {
            throw new LLMTimeoutError(`LLM 请求超时(${timeoutMs}ms):${errorMessage(error)}`)
          }
          if (attempt >= retries) {
            throw new Error(`LLM 请求失败(网络错误${attempt > 0 ? `,已重试 ${attempt} 次` : ''}):${errorMessage(error)}`)
          }
          await sleep(backoffMs(attempt, retryDelayMs), request.signal)
          attempt++
          continue
        }

        if (response.ok) {
          let data: ChatCompletionResponse
          try {
            data = (await response.json()) as ChatCompletionResponse
          } catch (error) {
            throw new Error(`LLM 响应不是合法 JSON:${errorMessage(error)}`)
          }
          const message = data.choices?.[0]?.message
          if (!message) throw new Error(`LLM 响应缺少 choices[0].message:${data.error?.message ?? 'unknown'}`)
          if (data.usage) {
            const cached = data.usage.prompt_tokens_details?.cached_tokens
            const usage: LLMUsage = {
              model: options.model,
              promptTokens: data.usage.prompt_tokens ?? 0,
              completionTokens: data.usage.completion_tokens ?? 0,
              totalTokens: data.usage.total_tokens ?? 0,
              // 网关不回缓存字段时保持 undefined:0 会把"没命中"和"没上报"混成同一件事
              ...(typeof cached === 'number' ? { cachedTokens: cached } : {}),
              ...(typeof data.usage.cache_creation_input_tokens === 'number' ? { cacheCreationTokens: data.usage.cache_creation_input_tokens } : {}),
              ...(typeof data.usage.cache_read_input_tokens === 'number' ? { cacheReadTokens: data.usage.cache_read_input_tokens } : {}),
            }
            last = usage
            try {
              options.onUsage?.(usage)
            } catch {
              // 记账失败不影响这一轮
            }
          }
          return {
            role: 'assistant',
            content: message.content ?? null,
            ...(message.tool_calls && message.tool_calls.length > 0 ? { tool_calls: message.tool_calls } : {}),
          }
        }

        const body = (await response.text()).slice(0, 500)
        const retry = retryableStatus(response.status) && attempt < retries
        if (!retry) {
          throw new Error(`LLM 请求失败(HTTP ${response.status}${attempt > 0 ? `,已重试 ${attempt} 次` : ''}):${body}`)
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
    this.requests.push(structuredClone(request))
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

// @motionshot/capabilities — 能力调用的失败分类。
// 工具层按 kind 决定怎么办,而不是靠读错误文本猜:
//   fatal     这家暂时用不了(额度耗尽、账号被停):再试只会再错一次,同批里后面的调用也不必发
//   config    密钥或参数配错了:重试没用,要人改配置
//   retryable 偶发(限流、5xx、网络):原样重试可能就成
export type CapabilityErrorKind = 'fatal' | 'config' | 'retryable'

export class CapabilityError extends Error {
  readonly kind: CapabilityErrorKind
  /** 稳定分类:quota / auth / rate_limit / server / http / provider */
  readonly code: string

  constructor(message: string, kind: CapabilityErrorKind, code: string) {
    super(message)
    this.name = 'CapabilityError'
    this.kind = kind
    this.code = code
  }
}

const QUOTA = /用量上限|Token Plan|额度|余额|quota|insufficient|credit/i
const RATE = /限流|频率|rate.?limit|too many/i

/** HTTP 状态 → 分类。body 里带额度字样的一律按 fatal,不管状态码是多少 */
export function httpCapabilityError(what: string, status: number, body: string): CapabilityError {
  const message = `${what}(HTTP ${status}):${body}`
  if (QUOTA.test(body)) return new CapabilityError(message, 'fatal', 'quota')
  if (status === 401 || status === 403) return new CapabilityError(message, 'config', 'auth')
  if (status === 429) return new CapabilityError(message, 'retryable', 'rate_limit')
  if (status >= 500) return new CapabilityError(message, 'retryable', 'server')
  return new CapabilityError(message, 'retryable', 'http')
}

/** 供应商自己的状态码(MiniMax 的 base_resp 之类) */
export function providerCapabilityError(what: string, provider: string, status: unknown, detail: string): CapabilityError {
  const code = String(status ?? '无状态')
  const message = `${what}(${provider} ${code}):${detail}`
  if (QUOTA.test(`${code} ${detail}`)) return new CapabilityError(message, 'fatal', 'quota')
  if (RATE.test(`${code} ${detail}`)) return new CapabilityError(message, 'retryable', 'rate_limit')
  return new CapabilityError(message, 'retryable', 'provider')
}

/** 是不是能力层的分类错误(跨包判断用) */
export function isCapabilityError(error: unknown): error is CapabilityError {
  return error instanceof CapabilityError
}

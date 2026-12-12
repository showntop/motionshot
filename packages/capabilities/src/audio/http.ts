// @motionshot/capabilities — 远程音频来源共用的 HTTP 小工具。
import type { AudioCredit, AudioRender } from '../types.js'

export const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value))

export function extOf(contentType: string): AudioRender['ext'] {
  if (/mpeg|mp3/.test(contentType)) return 'mp3'
  if (/flac/.test(contentType)) return 'flac'
  if (/mp4|m4a|aac/.test(contentType)) return 'm4a'
  return 'wav'
}

/** 读一段音频响应;非 2xx 或不是音频都明确报错,别把错误页写成 mp3 */
export async function audioBytes(response: Response, provider: string, credits: AudioCredit[]): Promise<AudioRender> {
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`${provider} 返回 ${response.status}${detail ? `:${detail.slice(0, 200)}` : ''}`)
  }
  const contentType = response.headers.get('content-type') ?? 'audio/mpeg'
  if (!/^audio\//.test(contentType)) throw new Error(`${provider} 返回的不是音频(${contentType})`)
  return { provider, bytes: new Uint8Array(await response.arrayBuffer()), ext: extOf(contentType), credits }
}

/** 读 JSON 响应;非 2xx 时把响应体前一段带进错误 */
export async function jsonOf<T>(response: Response, provider: string): Promise<T> {
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`${provider} 返回 ${response.status}${detail ? `:${detail.slice(0, 200)}` : ''}`)
  }
  return (await response.json()) as T
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 轮询一个返回 JSON 的任务地址,直到 done 成立;failed 命中或超时就报错 */
export async function pollJson<T>(url: string, options: {
  fetchImpl: typeof globalThis.fetch
  headers: Record<string, string>
  label: string
  done: (body: T) => boolean
  failed?: (body: T) => string | null
  intervalMs?: number
  timeoutMs?: number
}): Promise<T> {
  if (!url) throw new Error(`${options.label} 没有给轮询地址`)
  const deadline = Date.now() + (options.timeoutMs ?? 300_000)
  for (;;) {
    const body = await jsonOf<T>(await options.fetchImpl(url, { headers: options.headers }), options.label)
    const failure = options.failed?.(body)
    if (failure) throw new Error(failure)
    if (options.done(body)) return body
    if (Date.now() > deadline) throw new Error(`${options.label} 轮询超时`)
    await sleep(options.intervalMs ?? 2000)
  }
}

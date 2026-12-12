// @motionshot/capabilities — 语音回查(可选):把合成出的旁白再转写成文字,和原稿比对,
// 发现漏字、错读。走 OpenAI 兼容的 /audio/transcriptions;没有密钥 = 明确不可用。
import type { FetchLike, MediaBytes, SttCapability, SttResult, TtsWord } from './types.js'

const DEFAULT_BASE = 'https://api.openai.com/v1'
const DEFAULT_MODEL = 'whisper-1'
const TIMEOUT_MS = 120_000

export interface OpenAISttOptions {
  apiKey: string
  baseUrl?: string
  model?: string
  fetchImpl?: FetchLike
}

interface TranscriptionResponse {
  text?: string
  words?: Array<{ word?: string; start?: number; end?: number }>
}

export function createOpenAIStt(options: OpenAISttOptions): SttCapability {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const baseUrl = (options.baseUrl?.trim() || DEFAULT_BASE).replace(/\/+$/, '')
  const model = options.model?.trim() || DEFAULT_MODEL

  return {
    available: true,
    provider: 'openai',
    async transcribe(audio: MediaBytes, language?: string): Promise<SttResult> {
      const form = new FormData()
      form.append('file', new Blob([audio.bytes], { type: audio.mime }), 'voice.mp3')
      form.append('model', model)
      form.append('response_format', 'verbose_json')
      form.append('timestamp_granularities[]', 'word')
      if (language) form.append('language', language)
      const response = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${options.apiKey}` },
        body: form,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!response.ok) throw new Error(`语音回查失败(HTTP ${response.status}):${(await response.text()).slice(0, 300)}`)
      const data = (await response.json()) as TranscriptionResponse
      const words: TtsWord[] = (data.words ?? [])
        .filter((word) => typeof word.word === 'string' && typeof word.start === 'number')
        .map((word) => ({ text: word.word!, start: word.start!, end: word.end ?? word.start! }))
      return { text: data.text ?? '', ...(words.length > 0 ? { words } : {}) }
    },
  }
}

/** 去掉空白和标点后的相似度(按字符双片段统计),1 = 完全一致 */
export function textSimilarity(a: string, b: string): number {
  const pack = (text: string): string[] => {
    const chars = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
    const grams: string[] = []
    for (let index = 0; index < chars.length - 1; index++) grams.push(chars.slice(index, index + 2))
    return grams
  }
  const left = pack(a)
  const right = pack(b)
  if (left.length === 0 || right.length === 0) return 0
  const counts = new Map<string, number>()
  for (const gram of left) counts.set(gram, (counts.get(gram) ?? 0) + 1)
  let common = 0
  for (const gram of right) {
    const left2 = counts.get(gram) ?? 0
    if (left2 > 0) {
      common++
      counts.set(gram, left2 - 1)
    }
  }
  return (2 * common) / (left.length + right.length)
}

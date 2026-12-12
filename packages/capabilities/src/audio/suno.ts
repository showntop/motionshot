// @motionshot/capabilities — Suno:走第三方聚合线路(Suno 没有公开的官方 API)。
// 默认接 Kunavo($0.09/次、失败不计费、文档给了固定端点);base 与模型可换,换渠道只改环境变量。
import type { AudioSource, FetchLike } from '../types.js'
import { audioBytes, jsonOf } from './http.js'
import { audioPrompt } from './prompt.js'

const DEFAULT_BASE = 'https://api.kunavo.com/v1'
const DEFAULT_MODEL = 'suno-v5-5'

interface SunoTrack {
  url?: string
  audio_url?: string
}

export function sunoSource(options: {
  apiKey: string
  baseUrl?: string
  model?: string
  fetchImpl: FetchLike
}): AudioSource {
  const { apiKey, fetchImpl } = options
  const base = (options.baseUrl?.trim() || DEFAULT_BASE).replace(/\/+$/, '')
  const model = options.model?.trim() || DEFAULT_MODEL
  return {
    id: 'suno',
    name: 'Suno(第三方线路)',
    kinds: ['music'],
    modes: ['generate'],
    cost: 'paid',
    license: '第三方 Suno 线路,授权以渠道条款为准',
    available: Boolean(apiKey),
    ...(apiKey ? {} : { reason: '未配置 MOTIONSHOT_SUNO_KEY' }),
    maxSeconds: 300,
    async generate(request) {
      const response = await fetchImpl(`${base}/audio/music`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, prompt: audioPrompt(request), instrumental: true }),
        // 整首歌要几十秒到几分钟;给足 5 分钟
        signal: AbortSignal.timeout(300_000),
      })
      const body = await jsonOf<{ data?: SunoTrack[] }>(response, 'suno')
      const url = body.data?.[0]?.url ?? body.data?.[0]?.audio_url
      if (!url) throw new Error('suno 没有返回音频地址')
      return await audioBytes(await fetchImpl(url), 'suno', [
        { source: `Suno(${new URL(base).host})`, license: '第三方线路,授权以渠道条款为准', url: base },
      ])
    },
  }
}

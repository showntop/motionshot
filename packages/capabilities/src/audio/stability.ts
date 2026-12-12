// @motionshot/capabilities — Stability AI Stable Audio:一段提示词同时能出音乐与音效。
import type { AudioSource, FetchLike } from '../types.js'
import { audioBytes, clamp } from './http.js'
import { audioPrompt } from './prompt.js'

const BASE = 'https://api.stability.ai'
const TERMS = 'https://stability.ai/terms-of-service'

export function stabilitySource(options: { apiKey: string; fetchImpl: FetchLike }): AudioSource {
  const { apiKey, fetchImpl } = options
  return {
    id: 'stability',
    name: 'Stable Audio',
    kinds: ['music', 'sfx'],
    modes: ['generate'],
    cost: 'paid',
    license: 'Stability AI 服务条款',
    available: Boolean(apiKey),
    ...(apiKey ? {} : { reason: '未配置 MOTIONSHOT_STABILITY_KEY' }),
    maxSeconds: 180,
    async generate(request) {
      const seconds = clamp(request.seconds ?? 30, 1, 180)
      const form = new FormData()
      form.set('prompt', audioPrompt(request))
      form.set('output_format', 'mp3')
      form.set('duration', String(Math.round(seconds)))
      form.set('model', 'stable-audio-2.5')
      const response = await fetchImpl(`${BASE}/v2beta/audio/stable-audio-2/text-to-audio`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, accept: 'audio/*' },
        body: form,
      })
      const rendered = await audioBytes(response, 'stability', [
        { source: 'Stable Audio', license: 'Stability AI 服务条款', url: TERMS },
      ])
      return { ...rendered, seconds }
    },
  }
}

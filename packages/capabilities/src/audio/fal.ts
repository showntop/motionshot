// @motionshot/capabilities — fal:Stable Audio 3(音乐与音效),走队列提交 + 轮询 + 取结果。
// 模型 id 可换,MusicGen 之类同协议模型也能直接指过来。
import type { AudioSource, FetchLike } from '../types.js'
import { audioBytes, clamp, jsonOf, pollJson } from './http.js'
import { audioPrompt } from './prompt.js'

const QUEUE = 'https://queue.fal.run'
const DEFAULT_MUSIC = 'fal-ai/stable-audio-3/medium/base/text-to-audio'
const DEFAULT_SFX = 'fal-ai/stable-audio-3/small/sfx/text-to-audio'

interface FalSubmit {
  request_id: string
  status_url: string
  response_url: string
}

interface FalStatus {
  status: 'IN_QUEUE' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED'
}

interface FalResult {
  audio?: { url?: string }
}

export function falSource(options: {
  apiKey: string
  musicModel?: string
  sfxModel?: string
  fetchImpl: FetchLike
}): AudioSource {
  const { apiKey, fetchImpl } = options
  const headers = { authorization: `Key ${apiKey}`, 'content-type': 'application/json' }
  return {
    id: 'fal',
    name: 'fal · Stable Audio 3',
    kinds: ['music', 'sfx'],
    modes: ['generate'],
    cost: 'paid',
    license: '按 fal 与模型条款',
    available: Boolean(apiKey),
    ...(apiKey ? {} : { reason: '未配置 MOTIONSHOT_FAL_KEY' }),
    maxSeconds: 380,
    async generate(request) {
      const model = request.kind === 'sfx' ? options.sfxModel?.trim() || DEFAULT_SFX : options.musicModel?.trim() || DEFAULT_MUSIC
      const seconds = clamp(request.seconds ?? 30, 1, request.kind === 'sfx' ? 120 : 380)
      const submit = await jsonOf<FalSubmit>(await fetchImpl(`${QUEUE}/${model}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: audioPrompt(request),
          duration: Math.round(seconds),
          output_format: 'mp3',
        }),
      }), 'fal')
      await pollJson<FalStatus>(submit.status_url, {
        fetchImpl,
        headers,
        label: 'fal',
        done: (body) => body.status === 'COMPLETED',
        failed: (body) => (body.status === 'FAILED' ? 'fal 生成失败' : null),
      })
      const result = await jsonOf<FalResult>(await fetchImpl(submit.response_url, { headers }), 'fal')
      const url = result.audio?.url
      if (!url) throw new Error('fal 没有返回音频地址')
      const rendered = await audioBytes(await fetchImpl(url), 'fal', [
        { source: `fal · ${model}`, license: '按 fal 与模型条款', url: 'https://fal.ai' },
      ])
      return { ...rendered, seconds }
    },
  }
}

// @motionshot/capabilities — Replicate:MusicGen(meta/musicgen),提交预测、必要时轮询、取回音频。
import type { AudioSource, FetchLike } from '../types.js'
import { audioBytes, clamp, jsonOf, pollJson } from './http.js'
import { audioPrompt } from './prompt.js'

const API = 'https://api.replicate.com/v1'
const DEFAULT_MODEL = 'meta/musicgen'

interface Prediction {
  status: 'starting' | 'processing' | 'succeeded' | 'failed' | 'canceled'
  output?: string | string[]
  error?: string
  urls?: { get?: string }
}

export function replicateSource(options: {
  apiKey: string
  model?: string
  fetchImpl: FetchLike
}): AudioSource {
  const { apiKey, fetchImpl } = options
  const model = options.model?.trim() || DEFAULT_MODEL
  const headers = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }
  return {
    id: 'replicate',
    name: 'Replicate · MusicGen',
    kinds: ['music'],
    modes: ['generate'],
    cost: 'paid',
    license: '按 Replicate 与模型条款',
    available: Boolean(apiKey),
    ...(apiKey ? {} : { reason: '未配置 MOTIONSHOT_REPLICATE_KEY' }),
    maxSeconds: 120,
    async generate(request) {
      const seconds = clamp(request.seconds ?? 30, 1, 120)
      // owner/name 走官方模型接口;带 :版本 的走通用预测接口
      const [name = model, version] = model.split(':')
      const created = await jsonOf<Prediction>(await fetchImpl(
        version ? `${API}/predictions` : `${API}/models/${name}/predictions`,
        {
          method: 'POST',
          headers: { ...headers, prefer: 'wait=60' },
          body: JSON.stringify({
            ...(version ? { version } : {}),
            input: { prompt: audioPrompt(request), duration: Math.round(seconds), output_format: 'mp3' },
          }),
        },
      ), 'replicate')
      if (created.status === 'failed' || created.status === 'canceled') {
        throw new Error(`replicate 生成失败:${created.error ?? created.status}`)
      }
      const final = created.status === 'succeeded'
        ? created
        : await pollJson<Prediction>(created.urls?.get ?? '', {
            fetchImpl,
            headers,
            label: 'replicate',
            done: (body) => body.status === 'succeeded',
            failed: (body) => (body.status === 'failed' || body.status === 'canceled' ? `replicate 生成失败:${body.error ?? body.status}` : null),
          })
      const url = Array.isArray(final.output) ? final.output[0] : final.output
      if (!url) throw new Error('replicate 没有返回音频地址')
      const rendered = await audioBytes(await fetchImpl(url), 'replicate', [
        { source: `Replicate · ${name}`, license: '按 Replicate 与模型条款', url: `https://replicate.com/${name}` },
      ])
      return { ...rendered, seconds }
    },
  }
}

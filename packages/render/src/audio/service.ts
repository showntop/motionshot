// @motionshot/render — 外部配乐服务后端:把乐谱发给一个生成服务,拿回音频。
// 没配 MOTIONSHOT_MUSIC_URL 就明确报不可用,由注册表降级到采样或代码合成。
import type { Score } from './score.js'

export interface MusicService {
  url: string
  key: string | null
}

export function musicService(env: NodeJS.ProcessEnv = process.env): MusicService | null {
  const url = env.MOTIONSHOT_MUSIC_URL?.trim()
  return url ? { url, key: env.MOTIONSHOT_MUSIC_KEY?.trim() || null } : null
}

export async function renderService(
  score: Score,
  options: { env?: NodeJS.ProcessEnv; prompt?: string; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const env = options.env ?? process.env
  const service = musicService(env)
  if (!service) throw new Error('没有配置配乐服务:MOTIONSHOT_MUSIC_URL')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 180_000)
  try {
    const response = await (options.fetchImpl ?? globalThis.fetch)(service.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(service.key ? { authorization: `Bearer ${service.key}` } : {}) },
      body: JSON.stringify({
        mood: score.mood,
        bpm: score.bpm,
        key: score.key,
        seconds: score.seconds,
        sections: score.sections,
        notes: score.notes,
        ...(options.prompt ? { prompt: options.prompt } : {}),
      }),
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`配乐服务返回 ${response.status}`)
    const contentType = response.headers.get('content-type') ?? 'application/octet-stream'
    if (!/^audio\//.test(contentType)) throw new Error(`配乐服务返回的不是音频(${contentType})`)
    return { bytes: new Uint8Array(await response.arrayBuffer()), contentType }
  } finally {
    clearTimeout(timer)
  }
}

// @motionshot/capabilities — Jamendo:检索可商用的音乐,按 id 取回 MP3。
// 每首歌的许可以 license_ccurl 为准,作者与页面地址一起写进 credits。
import type { AudioCandidate, AudioSource, FetchLike } from '../types.js'
import { audioBytes, clamp, jsonOf } from './http.js'

const BASE = 'https://api.jamendo.com/v3.0'

interface JamendoTrack {
  id: string
  name: string
  duration?: number
  artist_name?: string
  audio?: string
  audiodownload?: string
  license_ccurl?: string
  shareurl?: string
}

interface JamendoBody {
  headers?: { status?: string; error_message?: string }
  results?: JamendoTrack[]
}

const candidateOf = (track: JamendoTrack): AudioCandidate => ({
  id: track.id,
  source: 'jamendo',
  kind: 'music',
  url: track.audio ?? track.audiodownload ?? '',
  ...(track.audio ? { previewUrl: track.audio } : {}),
  ...(track.duration ? { seconds: track.duration } : {}),
  ...(track.artist_name ? { author: track.artist_name } : {}),
  license: track.license_ccurl || '按曲目许可(CC)',
  ...(track.shareurl ? { pageUrl: track.shareurl } : {}),
})

export function jamendoSource(options: { clientId: string; fetchImpl: FetchLike }): AudioSource {
  const { clientId, fetchImpl } = options
  const params = (extra: Record<string, string>): URLSearchParams =>
    new URLSearchParams({ client_id: clientId, format: 'json', audioformat: 'mp32', include: 'licenses', ...extra })
  return {
    id: 'jamendo',
    name: 'Jamendo',
    kinds: ['music'],
    modes: ['search'],
    cost: 'free',
    license: '按曲目许可(CC)',
    available: Boolean(clientId),
    ...(clientId ? {} : { reason: '未配置 MOTIONSHOT_JAMENDO_KEY' }),
    async search(request) {
      const query = request.query?.trim()
      if (!query) throw new Error('Jamendo 检索要给出 query')
      const search = params({ search: query, limit: String(clamp(request.limit ?? 8, 1, 50)), order: 'popularity_total' })
      const body = await jsonOf<JamendoBody>(await fetchImpl(`${BASE}/tracks/?${search}`), 'jamendo')
      if (body.headers?.status !== 'success') throw new Error(`Jamendo 检索失败:${body.headers?.error_message ?? '未知原因'}`)
      return (body.results ?? []).map(candidateOf).filter((candidate) => candidate.url !== '')
    },
    async fetch(id) {
      const body = await jsonOf<JamendoBody>(await fetchImpl(`${BASE}/tracks/?${params({ id })}`), 'jamendo')
      const track = body.results?.[0]
      if (body.headers?.status !== 'success' || !track) throw new Error(`Jamendo 找不到曲目 ${id}`)
      const url = track.audio ?? track.audiodownload
      if (!url) throw new Error(`Jamendo 曲目 ${id} 没有可下载的音频`)
      const rendered = await audioBytes(await fetchImpl(url), 'jamendo', [
        { source: `Jamendo:${track.name} by ${track.artist_name ?? '未知作者'}`, license: track.license_ccurl || '按曲目许可(CC)', url: track.shareurl ?? url },
      ])
      return { ...rendered, ...(track.duration ? { seconds: track.duration } : {}) }
    },
  }
}

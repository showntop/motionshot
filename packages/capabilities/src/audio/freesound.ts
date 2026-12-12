// @motionshot/capabilities — Freesound:检索现成的音乐与音效,按 id 取回预览音频。
// 只下载 Freesound 提供的 MP3 预览,不碰需要 OAuth 的原始文件;许可与作者写进 credits。
import type { AudioCandidate, AudioSource, FetchLike } from '../types.js'
import { audioBytes, clamp, jsonOf } from './http.js'

const BASE = 'https://freesound.org/apiv2'
const FIELDS = 'id,name,duration,tags,license,previews,username,url'

interface FreesoundSound {
  id: number
  name: string
  duration: number
  tags?: string[]
  license?: string
  username: string
  url: string
  previews?: Record<string, string>
}

const previewOf = (sound: FreesoundSound): string =>
  sound.previews?.['preview-hq-mp3'] ?? sound.previews?.['preview-lq-mp3'] ?? ''

const candidateOf = (sound: FreesoundSound, kind: AudioCandidate['kind']): AudioCandidate => {
  const url = previewOf(sound)
  return {
    id: String(sound.id),
    source: 'freesound',
    kind,
    url,
    previewUrl: url,
    seconds: sound.duration,
    ...(sound.tags ? { tags: sound.tags } : {}),
    author: sound.username,
    license: sound.license || '见 Freesound 页面',
    pageUrl: sound.url,
  }
}

export function freesoundSource(options: { token: string; fetchImpl: FetchLike }): AudioSource {
  const { token, fetchImpl } = options
  return {
    id: 'freesound',
    name: 'Freesound',
    kinds: ['sfx', 'music'],
    modes: ['search'],
    cost: 'free',
    license: '按每个音效的许可(CC)',
    available: Boolean(token),
    ...(token ? {} : { reason: '未配置 MOTIONSHOT_FREESOUND_KEY' }),
    async search(request) {
      const query = request.query?.trim()
      if (!query) throw new Error('Freesound 检索要给出 query')
      const params = new URLSearchParams({
        query,
        token,
        fields: FIELDS,
        page_size: String(clamp(request.limit ?? 8, 1, 50)),
        sort: 'rating_desc',
      })
      const body = await jsonOf<{ results?: FreesoundSound[] }>(await fetchImpl(`${BASE}/search/text/?${params}`), 'freesound')
      return (body.results ?? []).map((sound) => candidateOf(sound, request.kind)).filter((candidate) => candidate.url !== '')
    },
    async fetch(id) {
      const params = new URLSearchParams({ token, fields: FIELDS })
      const sound = await jsonOf<FreesoundSound>(await fetchImpl(`${BASE}/sounds/${encodeURIComponent(id)}/?${params}`), 'freesound')
      const url = previewOf(sound)
      if (!url) throw new Error(`Freesound 音效 ${id} 没有可下载的 MP3 预览`)
      const rendered = await audioBytes(await fetchImpl(url), 'freesound', [
        { source: `Freesound:${sound.name} by ${sound.username}`, license: sound.license || '见 Freesound 页面', url: sound.url },
      ])
      return { ...rendered, seconds: sound.duration }
    },
  }
}

// @motionshot/capabilities — Pexels 素材检索(可选)。只做搜索与下载,不碰项目文件;
// 落盘/命名交给 agent 的 workspace,能力层保持无状态。
import type {
  FetchLike,
  MediaBytes,
  StockCandidate,
  StockCapability,
  StockSearchOptions,
} from './types.js'

const PEXELS_API = 'https://api.pexels.com'

interface PexelsVideoFile {
  file_type?: string
  width?: number
  height?: number
  link?: string
}

interface PexelsVideo {
  id: number
  width?: number
  height?: number
  duration?: number
  url?: string
  image?: string
  user?: { name?: string }
  video_files?: PexelsVideoFile[]
}

interface PexelsPhoto {
  id: number
  width?: number
  height?: number
  url?: string
  photographer?: string
  src?: { original?: string; large2x?: string; large?: string; medium?: string }
}

async function requestJson(url: string, apiKey: string, fetchImpl: FetchLike): Promise<unknown> {
  const response = await fetchImpl(url, {
    headers: { Authorization: apiKey, Accept: 'application/json' },
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) {
    const body = (await response.text()).slice(0, 300)
    throw new Error(`Pexels 请求失败(HTTP ${response.status}):${body}`)
  }
  return response.json()
}

function orientation(aspect: '9:16' | '16:9' | undefined): string {
  return aspect === '16:9' ? 'landscape' : 'portrait'
}

/** 选最接近目标高度的 mp4,避免为了 1080 竖屏拖一个 4K 原片 */
function bestVideoFile(video: PexelsVideo, targetHeight: number): PexelsVideoFile | undefined {
  const files = (video.video_files ?? []).filter((file) => file.file_type === 'video/mp4' && file.link)
  if (files.length === 0) return undefined
  return [...files].sort(
    (a, b) => Math.abs((a.height ?? 0) - targetHeight) - Math.abs((b.height ?? 0) - targetHeight),
  )[0]
}

export interface PexelsOptions {
  apiKey: string
  fetchImpl?: FetchLike
}

export function createPexelsStock(options: PexelsOptions): StockCapability {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const apiKey = options.apiKey

  return {
    available: true,

    async search(query: string, searchOptions: StockSearchOptions = {}): Promise<StockCandidate[]> {
      const count = Math.min(30, Math.max(1, searchOptions.count ?? 8))
      const kind = searchOptions.kind ?? 'video'
      const targetHeight = searchOptions.aspect === '16:9' ? 1080 : 1920
      if (kind === 'image') {
        const url = `${PEXELS_API}/v1/search?query=${encodeURIComponent(query)}&per_page=${count}&orientation=${orientation(searchOptions.aspect)}`
        const data = (await requestJson(url, apiKey, fetchImpl)) as { photos?: PexelsPhoto[] }
        return (data.photos ?? []).flatMap((photo) => {
          const src = photo.src ?? {}
          const mediaUrl = src.large2x ?? src.original ?? src.large ?? src.medium
          if (!mediaUrl) return []
          return [{
            id: String(photo.id),
            provider: 'pexels',
            kind: 'image' as const,
            width: photo.width ?? 0,
            height: photo.height ?? 0,
            url: mediaUrl,
            ...(src.medium ? { previewUrl: src.medium } : {}),
            ...(photo.photographer ? { author: photo.photographer } : {}),
            license: 'Pexels',
            ...(photo.url ? { pageUrl: photo.url } : {}),
          }]
        })
      }

      const url = `${PEXELS_API}/videos/search?query=${encodeURIComponent(query)}&per_page=${count}&orientation=${orientation(searchOptions.aspect)}`
      const data = (await requestJson(url, apiKey, fetchImpl)) as { videos?: PexelsVideo[] }
      return (data.videos ?? []).flatMap((video) => {
        const file = bestVideoFile(video, targetHeight)
        if (!file?.link) return []
        return [{
          id: String(video.id),
          provider: 'pexels',
          kind: 'video' as const,
          width: file.width ?? video.width ?? 0,
          height: file.height ?? video.height ?? 0,
          ...(video.duration !== undefined ? { duration: video.duration } : {}),
          url: file.link,
          ...(video.image ? { previewUrl: video.image } : {}),
          ...(video.user?.name ? { author: video.user.name } : {}),
          license: 'Pexels',
          ...(video.url ? { pageUrl: video.url } : {}),
        }]
      })
    },

    async fetch(candidate: StockCandidate): Promise<MediaBytes> {
      const response = await fetchImpl(candidate.url, { signal: AbortSignal.timeout(120_000) })
      if (!response.ok) throw new Error(`Pexels 素材下载失败(HTTP ${response.status}):${candidate.url}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      const contentType = response.headers.get('content-type')?.split(';')[0]?.trim()
      return { bytes, mime: contentType || (candidate.kind === 'video' ? 'video/mp4' : 'image/jpeg') }
    },
  }
}

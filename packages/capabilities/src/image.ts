// @motionshot/capabilities — 图片生成(可选,OpenAI Images 兼容接口)。
// 兼容 b64_json 与 url 两种返回;失败带 HTTP 状态与响应尾部,便于 agent 判断是否换路。
import type { FetchLike, ImageCapability, ImageOptions, MediaBytes } from './types.js'

const SIZE: Record<'9:16' | '16:9', string> = {
  '9:16': '1024x1536',
  '16:9': '1536x1024',
}

export interface OpenAIImageOptions {
  apiKey: string
  baseUrl?: string
  model?: string
  fetchImpl?: FetchLike
}

interface ImageResponse {
  data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>
}

export function createOpenAIImage(options: OpenAIImageOptions): ImageCapability {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const baseUrl = (options.baseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
  const model = options.model?.trim() || 'gpt-image-1'

  return {
    available: true,

    async generate(prompt: string, imageOptions: ImageOptions = {}): Promise<MediaBytes> {
      const response = await fetchImpl(`${baseUrl}/images/generations`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          prompt,
          n: 1,
          size: SIZE[imageOptions.aspect ?? '9:16'],
        }),
        signal: AbortSignal.timeout(180_000),
      })
      if (!response.ok) {
        const body = (await response.text()).slice(0, 300)
        throw new Error(`图片生成失败(HTTP ${response.status}):${body}`)
      }
      const data = (await response.json()) as ImageResponse
      const image = data.data?.[0]
      if (image?.b64_json) {
        return { bytes: new Uint8Array(Buffer.from(image.b64_json, 'base64')), mime: 'image/png' }
      }
      if (image?.url) {
        const download = await fetchImpl(image.url, { signal: AbortSignal.timeout(120_000) })
        if (!download.ok) throw new Error(`图片下载失败(HTTP ${download.status})`)
        return {
          bytes: new Uint8Array(await download.arrayBuffer()),
          mime: download.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png',
        }
      }
      throw new Error('图片生成接口未返回 b64_json 或 url')
    },
  }
}

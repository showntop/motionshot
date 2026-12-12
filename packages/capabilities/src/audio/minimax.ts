// @motionshot/capabilities — MiniMax 音乐:一次请求生成一首完整的纯音乐(无人声)。
// 官方接口 POST /music_generation,model 缺省 music-3.0(单次最长 5 分钟,时长不可控,由提示词与段落决定)。
// 音频用 output_format=url 拿 24 小时有效的地址;个别网关仍回 hex,两种都接。
import type { AudioSource, AudioRender, FetchLike } from '../types.js'
import { audioBytes } from './http.js'
import { audioPrompt } from './prompt.js'

const DEFAULT_BASE = 'https://api.minimax.io/v1'
const DEFAULT_MODEL = 'music-3.0'
const TERMS = 'https://platform.minimax.io/docs/api-reference/music-generation'
/** 官方 music-3.0 一次最长 5 分钟 */
const MAX_SECONDS = 300
/** prompt 上限 2000 字符(music-3.0 / 2.6) */
const MAX_PROMPT = 2000

interface MiniMaxMusicBody {
  data?: { audio?: string; status?: number }
  base_resp?: { status_code?: number; status_msg?: string }
  trace_id?: string
}

/** 十六进制音频;去掉可能出现的 data: 头与空白,非法字符直接忽略 */
function hexBytes(hex: string): Uint8Array {
  const pairs = hex.trim().replace(/^data:[^,]*,/, '').match(/[0-9a-f]{2}/gi)
  return pairs ? Uint8Array.from(pairs, (pair) => Number.parseInt(pair, 16)) : new Uint8Array()
}

/** 常见状态码补一句怎么办,省得只看到数字 */
function hintOf(code: number): string {
  if (code === 2153) return ';MiniMax 音乐已不向新账号开放,这个账号没有权限,可换 fal / replicate / suno'
  if (code === 1004 || code === 2049) return ';密钥无效,或与 BASE_URL 区域不匹配(国内账号用 https://api.minimax.cn/v1)'
  return ''
}

export function miniMaxMusicSource(options: {
  apiKey: string
  baseUrl?: string
  model?: string
  fetchImpl: FetchLike
}): AudioSource {
  const { apiKey, fetchImpl } = options
  const base = (options.baseUrl?.trim() || DEFAULT_BASE).replace(/\/+$/, '')
  const model = options.model?.trim() || DEFAULT_MODEL
  return {
    id: 'minimax',
    name: 'MiniMax 音乐',
    kinds: ['music'],
    modes: ['generate'],
    cost: 'paid',
    license: 'MiniMax 平台条款',
    available: Boolean(apiKey),
    ...(apiKey ? {} : { reason: '未配置 MOTIONSHOT_MINIMAX_MUSIC_KEY(或 MOTIONSHOT_MINIMAX_KEY)' }),
    maxSeconds: MAX_SECONDS,
    async generate(request) {
      const prompt = audioPrompt(request).slice(0, MAX_PROMPT).trim()
      const response = await fetchImpl(`${base}/music_generation`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          prompt,
          // 配乐要纯音乐:人声会盖住旁白。music-cover 系列不支持这个参数,别拿它当配乐来源
          is_instrumental: true,
          stream: false,
          output_format: 'url',
          aigc_watermark: false,
          audio_setting: { sample_rate: 44_100, bitrate: 256_000, format: 'mp3' },
        }),
        // 一次生成通常几十秒,留足 5 分钟
        signal: AbortSignal.timeout(300_000),
      })
      // 410/400 这类失败也在正文里带 base_resp:先读正文再判状态码,别把说明和 trace_id 丢掉
      const text = await response.text()
      let body: MiniMaxMusicBody
      try {
        body = JSON.parse(text) as MiniMaxMusicBody
      } catch {
        throw new Error(`minimax 音乐返回 ${response.status}${text ? `:${text.slice(0, 200)}` : ''}`)
      }
      const code = body.base_resp?.status_code ?? (response.ok ? 0 : response.status)
      if (code !== 0) {
        const message = body.base_resp?.status_msg?.trim() || (response.ok ? '没有说明' : `HTTP ${response.status}`)
        throw new Error(`minimax 音乐返回错误 ${code}:${message}${hintOf(code)}${body.trace_id ? `(trace ${body.trace_id})` : ''}`)
      }
      const audio = body.data?.audio?.trim()
      if (!audio) throw new Error('minimax 音乐没有返回音频')
      const credits = [{ source: 'MiniMax 音乐', license: 'MiniMax 平台条款', url: TERMS }]
      // url 的有效期只有 24 小时,拿到就立刻下载;hex 直接解码
      if (/^https?:\/\//i.test(audio)) {
        const rendered = await audioBytes(await fetchImpl(audio, { signal: AbortSignal.timeout(120_000) }), 'minimax', credits)
        return rendered
      }
      const bytes = hexBytes(audio)
      if (bytes.length === 0) throw new Error('minimax 音乐返回的音频解出来是空的')
      const rendered: AudioRender = { provider: 'minimax', bytes, ext: 'mp3', credits }
      return rendered
    },
  }
}

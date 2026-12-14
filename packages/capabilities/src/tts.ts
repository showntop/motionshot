// @motionshot/capabilities — 旁白合成(可选,六个适配器):
//   openai:     任意 OpenAI 兼容 /audio/speech,需要 MOTIONSHOT_TTS_KEY;
//   minimax:    MiniMax 同步语音合成 t2a_v2,十六进制音频;开启词级字幕后可拿到逐词时间;
//   mimo:       小米 MiMo 的 OpenAI 兼容 chat/completions,音频以 base64 放在 message.audio,没有词时间;
//   elevenlabs: ElevenLabs with-timestamps,一次返回音频与字符级时间;
//   volcengine: 火山豆包 TTS 3.0 单向流式 JSONL,音频与字词时间一起回来;
//   edge:       Microsoft Edge Read Aloud(免密钥,在线),带词级时间戳。
// 缺密钥不算失败:能力摘要里明确写出 provider / 不可用原因,agent 继续出默片。
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts'
import { httpCapabilityError, providerCapabilityError } from './errors.js'
import type { FetchLike, TtsCapability, TtsRequest, TtsResult, TtsVoice, TtsWord } from './types.js'

const OPENAI_DEFAULT_BASE = 'https://api.openai.com/v1'
const OPENAI_DEFAULT_MODEL = 'gpt-4o-mini-tts'
const OPENAI_DEFAULT_VOICE = 'alloy'
const MINIMAX_DEFAULT_ENDPOINT = 'https://api.minimax.io/v1/t2a_v2'
const MINIMAX_DEFAULT_MODEL = 'speech-2.8-hd'
const MINIMAX_DEFAULT_VOICE = 'female-tianmei'
const MINIMAX_MAX_CHARS = 10_000
const MIMO_DEFAULT_BASE = 'https://api.xiaomimimo.com/v1'
const MIMO_DEFAULT_MODEL = 'mimo-v2.5-tts'
const MIMO_DEFAULT_VOICE = 'mimo_default'
/** MiMo 用 user 消息里的自然语言控制语气;这里给一句适合旁白的默认指令 */
const MIMO_STYLE = '请用自然、清晰、适合旁白的语气朗读。'
const ELEVEN_DEFAULT_BASE = 'https://api.elevenlabs.io/v1'
const ELEVEN_DEFAULT_MODEL = 'eleven_multilingual_v2'
const VOLCENGINE_DEFAULT_BASE = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech'
const VOLCENGINE_DEFAULT_MODEL = 'doubao-seed-tts-3.0'
const VOLCENGINE_DEFAULT_VOICE = 'multi_female_tuanzi_v3_uranus_bigtts'
const EDGE_DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural'
const TTS_TIMEOUT_MS = 120_000

const edgeVoice = (id: string, name: string, gender: TtsVoice['gender'], language = 'zh-CN'): TtsVoice => ({ id, name, provider: 'edge', language, gender, words: 'native' })

/** edge 用的是一批常用音色;没有列出的 Azure 音色也可以直接填 ID */
const EDGE_VOICES: TtsVoice[] = [
  edgeVoice('zh-CN-XiaoxiaoNeural', '晓晓 · 温暖女声', 'female'),
  edgeVoice('zh-CN-XiaoyiNeural', '晓伊 · 活泼女声', 'female'),
  edgeVoice('zh-CN-YunxiNeural', '云希 · 青年男声', 'male'),
  edgeVoice('zh-CN-YunjianNeural', '云健 · 浑厚男声', 'male'),
  edgeVoice('zh-CN-YunyangNeural', '云扬 · 新闻男声', 'male'),
  edgeVoice('zh-CN-YunxiaNeural', '云夏 · 少年男声', 'male'),
  edgeVoice('zh-CN-liaoning-XiaobeiNeural', '晓北 · 东北女声', 'female'),
  edgeVoice('zh-CN-shaanxi-XiaoniNeural', '晓妮 · 陕西女声', 'female'),
  edgeVoice('zh-HK-HiuMaanNeural', '曉曼 · 粤语女声', 'female', 'zh-HK'),
  edgeVoice('zh-TW-HsiaoChenNeural', '曉臻 · 台湾女声', 'female', 'zh-TW'),
  edgeVoice('en-US-AriaNeural', 'Aria · 英文女声', 'female', 'en-US'),
  edgeVoice('en-US-GuyNeural', 'Guy · 英文男声', 'male', 'en-US'),
]

const mimoVoice = (id: string, name: string, gender: TtsVoice['gender'], language = 'zh-CN'): TtsVoice => ({ id, name, provider: 'mimo', language, gender, words: 'none' })

const MIMO_VOICES: TtsVoice[] = [
  mimoVoice('mimo_default', 'MiMo 默认', 'neutral'),
  mimoVoice('冰糖', '冰糖 · 清爽女声', 'female'),
  mimoVoice('茉莉', '茉莉 · 轻柔女声', 'female'),
  mimoVoice('苏打', '苏打 · 中性年轻声', 'neutral'),
  mimoVoice('白桦', '白桦 · 沉稳男声', 'male'),
  mimoVoice('Mia', 'Mia · 英文女声', 'female', 'en-US'),
  mimoVoice('Chloe', 'Chloe · 英文女声', 'female', 'en-US'),
  mimoVoice('Milo', 'Milo · 英文男声', 'male', 'en-US'),
  mimoVoice('Dean', 'Dean · 英文男声', 'male', 'en-US'),
]

const volcVoice = (id: string, name: string, gender: TtsVoice['gender'], language = 'zh-CN', tags?: string[]): TtsVoice => ({
  id,
  name,
  provider: 'volcengine',
  language,
  gender,
  words: 'native',
  ...(tags ? { tags } : {}),
})

/** 豆包 TTS 3.0 的常用音色(官方音色列表里的通用/有声阅读/视频配音) */
const VOLCENGINE_VOICES: TtsVoice[] = [
  volcVoice('multi_female_tuanzi_v3_uranus_bigtts', '团子 3.0 · 通用女声', 'female'),
  volcVoice('multi_male_taocheng_v3_uranus_bigtts', '小天 3.0 · 通用男声', 'male'),
  volcVoice('multi_male_m191_v3_uranus_bigtts', '云舟 3.0 · 通用男声', 'male'),
  volcVoice('multi_female_zhixingnv_v3_uranus_bigtts', '知性女声 3.0', 'female'),
  volcVoice('multi_female_xinlingjitang_v3_uranus_bigtts', '心灵鸡汤 3.0', 'female'),
  volcVoice('multi_female_wenrouxiaoya_v3_uranus_bigtts', '温柔小雅 3.0', 'female'),
  volcVoice('multi_male_youyoujunzi_v3_uranus_bigtts', '悠悠君子 3.0', 'male'),
  volcVoice('multi_female_wenroushunv_v3_uranus_bigtts', '温柔淑女 3.0', 'female'),
  volcVoice('multi_male_yangguangqingnian_v3_uranus_bigtts', '阳光青年 3.0', 'male'),
  volcVoice('multi_female_xiaoxue_v3_uranus_bigtts', '儿童绘本 3.0', 'female', 'zh-CN', ['有声阅读']),
  volcVoice('multi_male_xuanyijieshuo_v3_uranus_bigtts', '悬疑解说 3.0', 'male', 'zh-CN', ['有声阅读']),
  volcVoice('multi_female_shaoergushi_v3_uranus_bigtts', '少儿故事 3.0', 'female', 'zh-CN', ['有声阅读']),
  volcVoice('multi_male_shenyeboke_v3_uranus_bigtts', '深夜播客 3.0', 'male', 'zh-CN', ['有声阅读']),
  volcVoice('multi_male_qingcang_v3_uranus_bigtts', '擎苍 3.0', 'male', 'zh-CN', ['有声阅读']),
  volcVoice('multi_female_tvbnv_v3_uranus_bigtts', 'TVB女声 3.0', 'female', 'zh-CN', ['视频配音']),
  volcVoice('multi_male_yizhipiannan_v3_uranus_bigtts', '译制片男 3.0', 'male', 'zh-CN', ['视频配音']),
  volcVoice('multi_female_qiaopinv_v3_uranus_bigtts', '俏皮女声 3.0', 'female', 'zh-CN', ['视频配音']),
  volcVoice('multi_female_liuchangnv_v3_uranus_bigtts', '流畅女声 3.0', 'female', 'zh-CN', ['视频配音']),
  volcVoice('multi_male_jamie_v3_uranus_bigtts', 'Jamie 3.0 · 英文男声', 'male', 'en-US'),
  volcVoice('multi_female_sarah_v3_uranus_bigtts', 'Sarah 3.0 · 英文女声', 'female', 'en-US'),
  volcVoice('multi_female_changshadialectfemalevoicedb_1_v3_uranus_bigtts', '长沙小湘 3.0', 'female', 'zh-CN-x-changsha'),
  volcVoice('multi_male_cantonesemalevoicedb_3_v3_uranus_bigtts', '粤语小滨 3.0', 'male', 'zh-HK'),
  volcVoice('multi_female_sichuandialectfemalevoicedb_3_v3_uranus_bigtts', '安逸川妹 3.0', 'female', 'zh-CN-x-sichuan'),
]

export interface OpenAITtsOptions {
  apiKey: string
  baseUrl?: string
  model?: string
  voice?: string
  fetchImpl?: FetchLike
}

export function createOpenAITts(options: OpenAITtsOptions): TtsCapability {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const baseUrl = (options.baseUrl?.trim() || OPENAI_DEFAULT_BASE).replace(/\/+$/, '')
  const model = options.model?.trim() || OPENAI_DEFAULT_MODEL
  const defaultVoice = options.voice?.trim() || OPENAI_DEFAULT_VOICE

  return {
    available: true,
    provider: 'openai',
    protocol: 'openai',

    async voices(): Promise<TtsVoice[]> {
      return [{ id: defaultVoice, name: defaultVoice, provider: 'openai', words: 'none' }]
    },

    async synthesize(request: TtsRequest): Promise<TtsResult> {
      const voice = request.voice?.trim() || defaultVoice
      const response = await fetchImpl(`${baseUrl}/audio/speech`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          voice,
          input: request.text,
          response_format: 'mp3',
          speed: request.speed ?? 1,
        }),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      })
      if (!response.ok) {
        const body = (await response.text()).slice(0, 300)
        throw httpCapabilityError('旁白合成失败', response.status, body)
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength === 0) throw new Error('旁白合成返回空音频')
      return { bytes, mime: 'audio/mpeg', voice }
    },
  }
}

export interface MiniMaxTtsOptions {
  apiKey: string
  /** 缺省 https://api.minimax.io/v1/t2a_v2;国内可换成 https://api.minimax.cn/v1/t2a_v2 */
  baseUrl?: string
  model?: string
  voice?: string
  fetchImpl?: FetchLike
}

/** 给的是 /v1 就补上 /t2a_v2;给完整地址就照用(方便换国内域名或网关) */
function minimaxEndpoint(baseUrl?: string): string {
  const url = (baseUrl?.trim() || MINIMAX_DEFAULT_ENDPOINT).replace(/\/+$/, '')
  if (url.endsWith('/t2a_v2')) return url
  if (url.endsWith('/v1')) return `${url}/t2a_v2`
  return url
}

/** 音色列表和合成在同一个域名下:t2a_v2 → get_voice */
function minimaxVoiceEndpoint(endpoint: string): string {
  const base = endpoint.replace(/\/+$/, '')
  return base.endsWith('/t2a_v2') ? `${base.slice(0, -'/t2a_v2'.length)}/get_voice` : `${base}/get_voice`
}

/** MiniMax 返回的是 hex,不是 base64;长度或字符不对就当场报错,不把半截音频交给后面的探针 */
function hexBytes(hex: string): Uint8Array {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) throw new Error('旁白合成返回的音频不是完整的十六进制')
  return new Uint8Array(Buffer.from(hex, 'hex'))
}

interface MiniMaxSubtitleLine {
  timestamped_words?: Array<{ word?: unknown; time_begin?: unknown; time_end?: unknown }>
}

/**
 * 下载并解析 MiniMax 的词级字幕:subtitle_file 是预签名地址,不能带 Authorization。
 * 时间单位是毫秒。字幕只是增强信息:下载或解析失败就当作没有词时间,音频照常返回。
 */
async function minimaxWords(fetchImpl: FetchLike, file: string): Promise<TtsWord[]> {
  try {
    let body = file
    if (/^https?:\/\//i.test(file)) {
      const response = await fetchImpl(file, { signal: AbortSignal.timeout(30_000) })
      if (!response.ok) return []
      body = await response.text()
    }
    const parsed: unknown = JSON.parse(body)
    const lines = Array.isArray(parsed) ? parsed : (parsed as { subtitles?: unknown } | null)?.subtitles
    if (!Array.isArray(lines)) return []
    const words: TtsWord[] = []
    for (const line of lines) {
      const items = (line as MiniMaxSubtitleLine).timestamped_words
      if (!Array.isArray(items)) continue
      for (const item of items) {
        const text = typeof item.word === 'string' ? item.word.trim() : ''
        const start = typeof item.time_begin === 'number' ? item.time_begin : Number.NaN
        const end = typeof item.time_end === 'number' ? item.time_end : Number.NaN
        if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue
        words.push({ text, start: start / 1000, end: Math.max(start, end) / 1000 })
      }
    }
    return words
  } catch {
    return []
  }
}

export function createMiniMaxTts(options: MiniMaxTtsOptions): TtsCapability {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const endpoint = minimaxEndpoint(options.baseUrl)
  const model = options.model?.trim() || MINIMAX_DEFAULT_MODEL
  const defaultVoice = options.voice?.trim() || MINIMAX_DEFAULT_VOICE
  const voiceEndpoint = minimaxVoiceEndpoint(endpoint)
  let cachedVoices: { at: number; voices: TtsVoice[] } | null = null

  return {
    available: true,
    provider: 'minimax',
    protocol: 'minimax',

    async voices(): Promise<TtsVoice[]> {
      if (cachedVoices && Date.now() - cachedVoices.at < 10 * 60_000) return cachedVoices.voices
      const response = await fetchImpl(voiceEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ voice_type: 'all' }),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      })
      if (!response.ok) {
        const body = (await response.text()).slice(0, 300)
        throw httpCapabilityError('音色列表失败', response.status, body)
      }
      const body = (await response.json()) as {
        system_voice?: Array<{ voice_id?: unknown; voice_name?: unknown }>
        voice_cloning?: Array<{ voice_id?: unknown; voice_name?: unknown }>
        voice_generation?: Array<{ voice_id?: unknown; voice_name?: unknown }>
        base_resp?: { status_code?: unknown; status_msg?: unknown }
      }
      const status = body.base_resp?.status_code
      if (status !== 0 && status !== '0') {
        const message = typeof body.base_resp?.status_msg === 'string' ? body.base_resp.status_msg : '未知错误'
        throw providerCapabilityError('音色列表失败', 'MiniMax', status, message)
      }
      const voices: TtsVoice[] = []
      const groups: Array<[keyof typeof body, string]> = [
        ['system_voice', '系统音色'],
        ['voice_cloning', '复刻音色'],
        ['voice_generation', '设计音色'],
      ]
      for (const [group, tag] of groups) {
        const items = body[group]
        if (!Array.isArray(items)) continue
        for (const item of items) {
          const id = typeof item.voice_id === 'string' ? item.voice_id.trim() : ''
          if (!id || voices.some((voice) => voice.id === id)) continue
          const name = typeof item.voice_name === 'string' && item.voice_name.trim() ? item.voice_name.trim() : id
          voices.push({ id, name, provider: 'minimax', words: 'native', tags: [tag] })
        }
      }
      cachedVoices = { at: Date.now(), voices }
      return voices
    },

    async synthesize(request: TtsRequest): Promise<TtsResult> {
      if (request.text.length > MINIMAX_MAX_CHARS) {
        throw new Error(`旁白合成文本过长(MiniMax 单次最多 ${MINIMAX_MAX_CHARS} 字)`)
      }
      const speed = Math.min(2, Math.max(0.5, request.speed ?? 1))
      const spokenVoice = request.voice?.trim() || defaultVoice
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          text: request.text,
          stream: false,
          language_boost: 'auto',
          output_format: 'hex',
          subtitle_enable: true,
          subtitle_type: 'word',
          voice_setting: {
            voice_id: spokenVoice,
            speed,
            vol: 1,
            pitch: 0,
          },
          audio_setting: { sample_rate: 32_000, bitrate: 128_000, format: 'mp3', channel: 1 },
        }),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      })
      if (!response.ok) {
        const body = (await response.text()).slice(0, 300)
        throw httpCapabilityError('旁白合成失败', response.status, body)
      }
      const body = (await response.json()) as {
        data?: { audio?: unknown; status?: unknown; subtitle_file?: unknown }
        base_resp?: { status_code?: unknown; status_msg?: unknown }
      }
      const status = body.base_resp?.status_code
      if (status !== 0 && status !== '0') {
        const message = typeof body.base_resp?.status_msg === 'string' ? body.base_resp.status_msg : '未知错误'
        throw providerCapabilityError('旁白合成失败', 'MiniMax', status, message)
      }
      // status 2 = 合成完成;其它值说明只拿到一段不完整的音频
      if (body.data?.status !== 2) throw new Error('旁白合成失败(MiniMax):音频没有生成完整')
      const audio = body.data?.audio
      if (typeof audio !== 'string' || audio.length === 0) throw new Error('旁白合成返回空音频')
      const bytes = hexBytes(audio)
      const subtitle = body.data?.subtitle_file
      const words = typeof subtitle === 'string' && subtitle.length > 0 ? await minimaxWords(fetchImpl, subtitle) : []
      return { bytes, mime: 'audio/mpeg', voice: spokenVoice, ...(words.length > 0 ? { words } : {}) }
    },
  }
}

export interface MiMoTtsOptions {
  apiKey: string
  /** 缺省 https://api.xiaomimimo.com/v1 */
  baseUrl?: string
  model?: string
  voice?: string
  fetchImpl?: FetchLike
}

/** MiMo 的音频是 base64;内容不对就报错,不把截断的音频写进 assets/ */
function base64Bytes(data: string): Uint8Array {
  const clean = data.replace(/\s+/g, '')
  if (clean.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) throw new Error('旁白合成返回的音频不是完整的 base64')
  const bytes = new Uint8Array(Buffer.from(clean, 'base64'))
  if (bytes.byteLength === 0) throw new Error('旁白合成返回空音频')
  return bytes
}

export function createMiMoTts(options: MiMoTtsOptions): TtsCapability {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const baseUrl = (options.baseUrl?.trim() || MIMO_DEFAULT_BASE).replace(/\/+$/, '')
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`
  const model = options.model?.trim() || MIMO_DEFAULT_MODEL
  const defaultVoice = options.voice?.trim() || MIMO_DEFAULT_VOICE

  return {
    available: true,
    provider: 'mimo',
    protocol: 'mimo',

    async voices(): Promise<TtsVoice[]> {
      return MIMO_VOICES
    },

    async synthesize(request: TtsRequest): Promise<TtsResult> {
      // 待合成的文本必须放在 assistant 消息里;user 消息只描述语气,不会被读出来。
      // MiMo 没有数值语速参数,request.speed 在这里不生效(风格靠上面的指令控制)。
      const voice = request.voice?.trim() || defaultVoice
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'user', content: MIMO_STYLE },
            { role: 'assistant', content: request.text },
          ],
          audio: { format: 'mp3', voice },
          stream: false,
        }),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      })
      if (!response.ok) {
        const body = (await response.text()).slice(0, 300)
        throw httpCapabilityError('旁白合成失败', response.status, body)
      }
      const body = (await response.json()) as { choices?: Array<{ message?: { audio?: { data?: unknown } } }> }
      const audio = body.choices?.[0]?.message?.audio?.data
      if (typeof audio !== 'string' || audio.length === 0) throw new Error('旁白合成返回空音频')
      return { bytes: base64Bytes(audio), mime: 'audio/mpeg', voice }
    },
  }
}

export interface ElevenLabsTtsOptions {
  apiKey: string
  /** 缺省 https://api.elevenlabs.io/v1 */
  baseUrl?: string
  model?: string
  voice?: string
  fetchImpl?: FetchLike
}

interface ElevenLabsAlignment {
  characters?: unknown
  character_start_times_seconds?: unknown
  character_end_times_seconds?: unknown
}

/**
 * ElevenLabs 的时间是逐字符的:中文一个字就是一个词;英文按空白切成词。
 * 标点跳过(它不该驱动画面),但保留英文词间的空格合并。
 */
function alignmentWords(alignment: ElevenLabsAlignment | undefined): TtsWord[] {
  const characters = alignment?.characters
  const starts = alignment?.character_start_times_seconds
  const ends = alignment?.character_end_times_seconds
  if (!Array.isArray(characters) || !Array.isArray(starts) || !Array.isArray(ends)) return []
  const words: TtsWord[] = []
  let buffer = ''
  let start = 0
  let end = 0
  const flush = (): void => {
    if (buffer.length > 0) words.push({ text: buffer, start, end })
    buffer = ''
  }
  for (let index = 0; index < characters.length; index++) {
    const character = typeof characters[index] === 'string' ? characters[index] : ''
    const from = typeof starts[index] === 'number' ? starts[index] : Number.NaN
    const to = typeof ends[index] === 'number' ? ends[index] : Number.NaN
    if (!character || !Number.isFinite(from) || !Number.isFinite(to)) continue
    if (/\s/.test(character)) {
      flush()
      continue
    }
    if (/[\p{Script=Han}\p{P}]/u.test(character)) {
      flush()
      if (!/\p{P}/u.test(character)) words.push({ text: character, start: from, end: to })
      continue
    }
    if (buffer.length === 0) start = from
    buffer += character
    end = to
  }
  flush()
  return words
}

export function createElevenLabsTts(options: ElevenLabsTtsOptions): TtsCapability {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const baseUrl = (options.baseUrl?.trim() || ELEVEN_DEFAULT_BASE).replace(/\/+$/, '')
  const model = options.model?.trim() || ELEVEN_DEFAULT_MODEL
  const defaultVoice = options.voice?.trim()

  return {
    available: true,
    provider: 'elevenlabs',
    protocol: 'elevenlabs',

    async voices(): Promise<TtsVoice[]> {
      const response = await fetchImpl(`${baseUrl}/voices`, {
        headers: { 'xi-api-key': options.apiKey },
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      })
      if (!response.ok) {
        const body = (await response.text()).slice(0, 300)
        throw httpCapabilityError('音色列表失败', response.status, body)
      }
      const body = (await response.json()) as {
        voices?: Array<{ voice_id?: unknown; name?: unknown; preview_url?: unknown; labels?: Record<string, unknown> }>
      }
      return (body.voices ?? []).flatMap((voice): TtsVoice[] => {
        const id = typeof voice.voice_id === 'string' ? voice.voice_id : ''
        if (!id) return []
        const labels = voice.labels ?? {}
        const label = (key: string): string | undefined => (typeof labels[key] === 'string' ? (labels[key] as string) : undefined)
        const gender = label('gender')
        const tags = [label('accent'), label('description'), label('use_case')].filter((tag): tag is string => Boolean(tag))
        return [{
          id,
          name: typeof voice.name === 'string' && voice.name.trim() ? voice.name.trim() : id,
          provider: 'elevenlabs',
          ...(label('language') ? { language: label('language') } : {}),
          ...(gender === 'female' || gender === 'male' || gender === 'neutral' ? { gender } : {}),
          words: 'native',
          ...(tags.length > 0 ? { tags } : {}),
          ...(typeof voice.preview_url === 'string' ? { previewUrl: voice.preview_url } : {}),
        }]
      })
    },

    async synthesize(request: TtsRequest): Promise<TtsResult> {
      const voice = request.voice?.trim() || defaultVoice
      if (!voice) throw new Error('ElevenLabs 需要先选音色(voice_id)')
      // v2 系列只接受 0.7–1.2;超出就夹到边界,避免整段合成都被 422 拒掉
      const speed = Math.min(1.2, Math.max(0.7, request.speed ?? 1))
      const response = await fetchImpl(`${baseUrl}/text-to-speech/${encodeURIComponent(voice)}/with-timestamps?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: {
          'xi-api-key': options.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: request.text,
          model_id: model,
          voice_settings: {
            stability: 0.5,
            similarity_boost: 0.75,
            // v3 不支持数值语速;其它模型只在真的改了语速时才传
            ...(speed !== 1 && !model.startsWith('eleven_v3') ? { speed } : {}),
          },
        }),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      })
      if (!response.ok) {
        const body = (await response.text()).slice(0, 300)
        throw httpCapabilityError('旁白合成失败', response.status, body)
      }
      const body = (await response.json()) as {
        audio_base64?: unknown
        alignment?: ElevenLabsAlignment
      }
      if (typeof body.audio_base64 !== 'string' || body.audio_base64.length === 0) throw new Error('旁白合成返回空音频')
      const words = alignmentWords(body.alignment)
      return { bytes: base64Bytes(body.audio_base64), mime: 'audio/mpeg', voice, ...(words.length > 0 ? { words } : {}) }
    },
  }
}

export interface VolcengineTtsOptions {
  apiKey: string
  /** 缺省 https://voice.cn-beijing.volces.com/api/v3/text-to-speech */
  baseUrl?: string
  model?: string
  voice?: string
  fetchImpl?: FetchLike
}

interface VolcengineEvent {
  event?: unknown
  audio?: unknown
  text?: unknown
  words?: unknown
  error?: unknown
}

export function createVolcengineTts(options: VolcengineTtsOptions): TtsCapability {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const baseUrl = (options.baseUrl?.trim() || VOLCENGINE_DEFAULT_BASE).replace(/\/+$/, '')
  const model = options.model?.trim() || VOLCENGINE_DEFAULT_MODEL
  const defaultVoice = options.voice?.trim() || VOLCENGINE_DEFAULT_VOICE

  return {
    available: true,
    provider: 'volcengine',
    protocol: 'volcengine',

    async voices(): Promise<TtsVoice[]> {
      return VOLCENGINE_VOICES
    },

    async synthesize(request: TtsRequest): Promise<TtsResult> {
      if (request.text.length > 10_000) throw new Error('旁白合成文本过长(豆包单次最多 10000 字)')
      const voice = request.voice?.trim() || defaultVoice
      const response = await fetchImpl(`${baseUrl}/${encodeURIComponent(voice)}/streaming`, {
        method: 'POST',
        headers: {
          'X-Api-Key': options.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: request.text,
          model_id: model,
          language_code: 'auto',
          output_format: { format: 'mp3', sample_rate: 24_000, bit_rate: 64_000 },
          voice_settings: { speed: Math.min(2, Math.max(0.5, request.speed ?? 1)) },
          enable_subtitle: true,
        }),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      })
      if (!response.ok) {
        const body = (await response.text()).slice(0, 300)
        throw httpCapabilityError('旁白合成失败', response.status, body)
      }
      // 响应是 JSONL:一个数据块可能包含半行,先收完整份再按行解析;每句旁白都很短,内存不是问题
      const lines = (await response.text()).split('\n')
      const audio: Buffer[] = []
      const words: TtsWord[] = []
      for (const line of lines) {
        if (!line.trim()) continue
        let event: VolcengineEvent
        try {
          event = JSON.parse(line) as VolcengineEvent
        } catch {
          continue
        }
        if (event.event === 'error') {
          throw new Error(`旁白合成失败(豆包):${JSON.stringify(event.error ?? {})}`)
        }
        if (event.event === 'audio' && typeof event.audio === 'string') {
          audio.push(Buffer.from(event.audio, 'base64'))
          continue
        }
        if (event.event === 'alignment' && Array.isArray(event.words)) {
          for (const item of event.words as Array<{ word?: unknown; startTime?: unknown; endTime?: unknown }>) {
            const text = typeof item.word === 'string' ? item.word.trim() : ''
            const start = typeof item.startTime === 'number' ? item.startTime : Number.NaN
            const end = typeof item.endTime === 'number' ? item.endTime : Number.NaN
            if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue
            words.push({ text, start, end: Math.max(start, end) })
          }
        }
      }
      if (audio.length === 0) throw new Error('旁白合成返回空音频')
      return {
        bytes: new Uint8Array(Buffer.concat(audio)),
        mime: 'audio/mpeg',
        voice,
        ...(words.length > 0 ? { words } : {}),
      }
    },
  }
}

export interface EdgeTtsOptions {
  voice?: string
}

/** 语速 0.5-2 → SSML 的相对百分比;1 保持原速 */
function rateOf(speed: number | undefined): string {
  const value = Math.min(2, Math.max(0.5, speed ?? 1))
  const percent = Math.round((value - 1) * 100)
  return `${percent >= 0 ? '+' : ''}${percent}%`
}

/** Edge 的 metadata 是一条条拼接的 JSON 文档,按括号深度切开再解析 */
function jsonDocuments(text: string): unknown[] {
  const docs: unknown[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') {
      if (depth === 0) start = index
      depth += 1
    } else if (char === '}') {
      depth -= 1
      if (depth === 0 && start >= 0) {
        try {
          docs.push(JSON.parse(text.slice(start, index + 1)))
        } catch {
          // 不完整的块直接丢弃,词级时间戳本来只是增强信息
        }
        start = -1
      }
    }
  }
  return docs
}

/** Offset/Duration 是 100ns 单位 */
function wordsOf(metadata: string): TtsWord[] {
  const words: TtsWord[] = []
  for (const doc of jsonDocuments(metadata)) {
    const items = (doc as { Metadata?: Array<Record<string, unknown>> }).Metadata
    if (!Array.isArray(items)) continue
    for (const item of items) {
      if (item.Type !== 'WordBoundary') continue
      const data = item.Data as { Offset?: number; Duration?: number; text?: { Text?: string } } | undefined
      const word = data?.text?.Text
      if (!word || typeof data?.Offset !== 'number') continue
      words.push({
        text: word,
        start: data.Offset / 10_000_000,
        end: (data.Offset + (data.Duration ?? 0)) / 10_000_000,
      })
    }
  }
  return words
}

export function createEdgeTts(options: EdgeTtsOptions = {}): TtsCapability {
  const defaultVoice = options.voice?.trim() || EDGE_DEFAULT_VOICE

  return {
    available: true,
    provider: 'edge',
    protocol: 'edge',

    async voices(): Promise<TtsVoice[]> {
      return EDGE_VOICES
    },

    async synthesize(request: TtsRequest): Promise<TtsResult> {
      const voice = request.voice?.trim() || defaultVoice
      const tts = new MsEdgeTTS({ connectionTimeoutMs: 15_000, synthesisTimeoutMs: TTS_TIMEOUT_MS })
      try {
        await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, {
          wordBoundaryEnabled: true,
        })
        const { audioStream, metadataStream } = tts.toStream(request.text, { rate: rateOf(request.speed) })
        const chunks: Buffer[] = []
        let metadata = ''
        metadataStream?.on('data', (chunk: Buffer) => {
          metadata += chunk.toString('utf8')
        })

        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`旁白合成超时(${TTS_TIMEOUT_MS}ms)`)), TTS_TIMEOUT_MS)
          audioStream.on('data', (chunk: Buffer) => chunks.push(chunk))
          audioStream.once('end', () => {
            clearTimeout(timer)
            resolve()
          })
          audioStream.once('error', (error) => {
            clearTimeout(timer)
            reject(error)
          })
        })

        if (chunks.length === 0) throw new Error('旁白合成返回空音频')
        const words = wordsOf(metadata)
        return {
          bytes: new Uint8Array(Buffer.concat(chunks)),
          mime: 'audio/mpeg',
          voice,
          ...(words.length > 0 ? { words } : {}),
        }
      } finally {
        tts.close()
      }
    },
  }
}

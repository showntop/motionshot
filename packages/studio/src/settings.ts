// @motionshot/studio — 设置:在工作台里配模型密钥与可选能力,写进启动时读的那份 .env,不用手改文件。
// 这一层只做纯函数(改写 .env 文本、校验、脱敏视图);读写文件与生效在 server.ts。
import { parseEnv } from 'node:util'

export interface SettingField {
  key: string
  label: string
  /** 密钥:接口只报"配了没有",不回传原文 */
  secret?: boolean
  placeholder?: string
  /** 有限选项:界面渲染成下拉 */
  options?: Array<{ value: string; label: string }>
}

export interface SettingGroup {
  title: string
  note?: string
  fields: SettingField[]
}

/** 设置界面上的分组;键名就是 .env 里的环境变量 */
export const SETTING_GROUPS: SettingGroup[] = [
  {
    title: '模型',
    note: '任意 OpenAI 兼容的 chat/completions 接口。密钥与模型名一起填才生效;留空密钥表示不改动。要用多家入口,在 .env 里加 MOTIONSHOT_LLM_PROVIDER_<ID>_BASE_URL / _KEY / _MODELS(逗号分隔模型名),之后在输入框上方的菜单里只挑模型,路由自动走对应入口。',
    fields: [
      { key: 'MOTIONSHOT_LLM_BASE_URL', label: '接口地址', placeholder: 'https://api.openai.com/v1' },
      { key: 'MOTIONSHOT_LLM_KEY', label: '密钥', secret: true },
      { key: 'MOTIONSHOT_LLM_MODEL', label: '模型名', placeholder: 'gpt-4o' },
      {
        key: 'MOTIONSHOT_LLM_REASONING_EFFORT',
        label: '思考强度',
        options: [
          { value: '', label: '不指定(跟随网关,多数推理模型默认最高档)' },
          { value: 'low', label: 'low · 最快最省' },
          { value: 'medium', label: 'medium · 日常够用' },
          { value: 'high', label: 'high' },
          { value: 'xhigh', label: 'xhigh' },
          { value: 'max', label: 'max · 最充分最慢' },
        ],
      },
    ],
  },
  {
    title: '旁白(可选)',
    note: '不配也能出片,只是没有旁白。缺省用 edge(免密钥,需要网络);配了密钥的入口会同时出现在片子的音色选择里,每部片子自己挑供应商与音色。通用密钥跟着「默认供应商」走,同时用多家时再填各自的专用密钥;要挂两个同协议的入口(比如 MiniMax 国内外站),在 .env 里加一段 MOTIONSHOT_TTS_PROVIDER_<ID>_TYPE/_KEY/_BASE_URL,这里会按入口名列出来。',
    fields: [
      {
        key: 'MOTIONSHOT_TTS_PROVIDER',
        label: '默认供应商',
        options: [
          { value: '', label: '自动(有通用密钥用 openai,否则 edge)' },
          { value: 'edge', label: 'edge · 免密钥' },
          { value: 'openai', label: 'OpenAI 兼容 /audio/speech' },
          { value: 'minimax', label: 'MiniMax' },
          { value: 'mimo', label: '小米 MiMo' },
          { value: 'elevenlabs', label: 'ElevenLabs' },
          { value: 'volcengine', label: '火山豆包 3.0' },
        ],
      },
      { key: 'MOTIONSHOT_TTS_VOICE', label: '默认音色', placeholder: 'zh-CN-XiaoxiaoNeural / female-tianmei / 21m00Tcm4TlvDq8ikWAM' },
      { key: 'MOTIONSHOT_TTS_KEY', label: '默认供应商密钥', secret: true },
      { key: 'MOTIONSHOT_TTS_BASE_URL', label: '接口地址', placeholder: 'https://api.openai.com/v1' },
      { key: 'MOTIONSHOT_TTS_MODEL', label: '模型名', placeholder: 'tts-1 / speech-2.8-hd / eleven_multilingual_v2' },
      { key: 'MOTIONSHOT_OPENAI_TTS_KEY', label: 'OpenAI 密钥', secret: true },
      { key: 'MOTIONSHOT_MINIMAX_KEY', label: 'MiniMax 密钥', secret: true },
      { key: 'MOTIONSHOT_MIMO_KEY', label: '小米 MiMo 密钥', secret: true },
      { key: 'MOTIONSHOT_ELEVENLABS_KEY', label: 'ElevenLabs 密钥', secret: true },
      { key: 'MOTIONSHOT_VOLCENGINE_KEY', label: '火山豆包密钥', secret: true },
    ],
  },
  {
    title: '配乐 / 音效(可选)',
    note: '缺省用本地采样包或代码合成,不需要密钥。生成式来源按次计费,只在 agent 点名时用:ElevenLabs(复用旁白密钥)、MiniMax(复用旁白密钥,也可以单填音乐密钥)、Stable Audio、Suno(第三方线路,无官方 API)、fal、Replicate;Freesound、Jamendo 用来找现成素材,许可与作者会写进 credits。',
    fields: [
      { key: 'MOTIONSHOT_MINIMAX_MUSIC_KEY', label: 'MiniMax 音乐密钥', secret: true, placeholder: '留空则用上面的 MiniMax 旁白密钥' },
      { key: 'MOTIONSHOT_MINIMAX_MUSIC_BASE_URL', label: 'MiniMax 音乐地址', placeholder: '缺省 https://api.minimax.io/v1(国内密钥用 https://api.minimax.cn/v1)' },
      { key: 'MOTIONSHOT_MINIMAX_MUSIC_MODEL', label: 'MiniMax 音乐模型', placeholder: 'music-3.0' },
      { key: 'MOTIONSHOT_SUNO_KEY', label: 'Suno 密钥(第三方)', secret: true },
      { key: 'MOTIONSHOT_SUNO_BASE_URL', label: 'Suno 渠道地址', placeholder: 'https://api.kunavo.com/v1' },
      { key: 'MOTIONSHOT_SUNO_MODEL', label: 'Suno 模型', placeholder: 'suno-v5-5' },
      { key: 'MOTIONSHOT_FAL_KEY', label: 'fal 密钥', secret: true },
      { key: 'MOTIONSHOT_FAL_MUSIC_MODEL', label: 'fal 音乐模型', placeholder: 'fal-ai/stable-audio-3/medium/base/text-to-audio' },
      { key: 'MOTIONSHOT_FAL_SFX_MODEL', label: 'fal 音效模型', placeholder: 'fal-ai/stable-audio-3/small/sfx/text-to-audio' },
      { key: 'MOTIONSHOT_REPLICATE_KEY', label: 'Replicate 密钥', secret: true },
      { key: 'MOTIONSHOT_REPLICATE_MODEL', label: 'Replicate 模型', placeholder: 'meta/musicgen' },
      { key: 'MOTIONSHOT_STABILITY_KEY', label: 'Stable Audio 密钥', secret: true },
      { key: 'MOTIONSHOT_FREESOUND_KEY', label: 'Freesound token', secret: true },
      { key: 'MOTIONSHOT_JAMENDO_KEY', label: 'Jamendo client_id', secret: true },
      { key: 'MOTIONSHOT_MUSIC_URL', label: '自定义配乐服务地址', placeholder: 'https://…/render' },
      { key: 'MOTIONSHOT_MUSIC_KEY', label: '自定义配乐服务密钥', secret: true },
      { key: 'MOTIONSHOT_SAMPLE_PACK', label: '采样包目录', placeholder: '~/.motionshot/samples' },
    ],
  },
  {
    title: '外部风格库(可选)',
    note: '装了外部风格包,agent 就能用里面的风格与范例。缺省找 ~/lemo-opuscar;放在别处就填这里的目录(目录里要有 styles/ 或 AGENTS.md)。',
    fields: [{ key: 'LEMO_LIB', label: '风格包目录', placeholder: '~/lemo-opuscar' }],
  },
  {
    title: '图片生成(可选)',
    note: '不配也能出片:画面全由代码画,agent 不会去调图片接口。',
    fields: [
      { key: 'MOTIONSHOT_IMAGE_KEY', label: '密钥', secret: true },
      { key: 'MOTIONSHOT_IMAGE_BASE_URL', label: '接口地址', placeholder: 'https://api.openai.com/v1' },
      { key: 'MOTIONSHOT_IMAGE_MODEL', label: '模型名', placeholder: 'gpt-image-1' },
    ],
  },
  {
    title: '素材检索(可选)',
    note: '不配时 agent 不去搜素材,只用共享素材和代码画面。',
    fields: [{ key: 'PEXELS_API_KEY', label: 'Pexels 密钥', secret: true }],
  },
  {
    title: '语音回查(可选)',
    note: '旁白合成后转写一遍、和原稿比对,差太多就不采用这份音频。只支持 OpenAI 兼容的 /audio/transcriptions。',
    fields: [
      { key: 'MOTIONSHOT_STT_KEY', label: '密钥', secret: true },
      { key: 'MOTIONSHOT_STT_BASE_URL', label: '接口地址', placeholder: 'https://api.openai.com/v1' },
      { key: 'MOTIONSHOT_STT_MODEL', label: '模型名', placeholder: 'whisper-1' },
    ],
  },
]

export const SETTING_KEYS: string[] = SETTING_GROUPS.flatMap((group) => group.fields.map((field) => field.key))

const SECRET_KEYS = new Set(SETTING_GROUPS.flatMap((group) => group.fields.filter((field) => field.secret).map((field) => field.key)))

const URL_KEYS = new Set(SETTING_KEYS.filter((key) => key.endsWith('_BASE_URL')))

export class SettingsError extends Error {}

/** 设置项现在的样子:普通项给原文,密钥只给"配了没有";env 是生效中的环境变量 */
export interface SettingsView {
  /** 普通项的现值 */
  values: Record<string, string>
  /** 密钥:只给配了没有 */
  secrets: Record<string, boolean>
  fromShell: string[]
}

export function settingsView(env: Record<string, string | undefined>, fromShell: string[] = []): SettingsView {
  const values: Record<string, string> = {}
  const secrets: Record<string, boolean> = {}
  for (const key of SETTING_KEYS) {
    const value = env[key]?.trim() ?? ''
    if (SECRET_KEYS.has(key)) secrets[key] = value !== ''
    else values[key] = value
  }
  return { values, secrets, fromShell }
}

/** 一个值在 .env 里怎么写:含空井号空格的加双引号。解析器不认转义,带引号、反斜杠、换行的直接拒绝 */
export function formatEnvValue(key: string, value: string): string {
  const trimmed = value.trim()
  if (/[\\"'\r\n]/.test(trimmed)) throw new SettingsError(`${key} 里不能有引号、反斜杠或换行`)
  return /[\s#]/.test(trimmed) ? `"${trimmed}"` : trimmed
}

/**
 * 校验并整理表单提交的值:只认设置里的键,两端空白去掉,接口地址必须是 http(s) 地址。
 * 模型这一项按"提交的 + 现有的"合起来看:要么密钥与模型名都有,要么都没有(没有模型就只能浏览)。
 * 密钥也可以来自别的入口(MOTIONSHOT_LLM_PROVIDER_<ID>_KEY),所以把 env 一起传进来判断。
 * 返回可直接写进 .env 的键值。
 */
export function validateSettings(input: unknown, current: Record<string, string> = {}, env: Record<string, string | undefined> = {}): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SettingsError('需要 values 对象')
  const values: Record<string, string> = {}
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!SETTING_KEYS.includes(key)) throw new SettingsError(`不认识的设置项:${key}`)
    if (raw === undefined || raw === null) continue
    const value = String(raw).trim()
    formatEnvValue(key, value)
    if (value && URL_KEYS.has(key)) {
      let url: URL | null = null
      try {
        url = new URL(value)
      } catch {
        // 下面按不是地址处理
      }
      if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) throw new SettingsError(`${key} 要是完整的 http(s) 地址`)
    }
    values[key] = value
  }
  const key = values.MOTIONSHOT_LLM_KEY ?? current.MOTIONSHOT_LLM_KEY ?? ''
  const model = values.MOTIONSHOT_LLM_MODEL ?? current.MOTIONSHOT_LLM_MODEL ?? ''
  // 别的入口配了密钥时,模型名可以单独存在:它走那一家的地址与密钥
  const otherKey = Object.entries(env).some(([name, value]) => /^MOTIONSHOT_LLM_PROVIDER_[A-Z0-9]+_KEY$/.test(name) && Boolean(value?.trim()))
  if (model !== '' && key === '' && !otherKey) throw new SettingsError('模型的密钥与模型名要一起填')
  if (model === '' && key !== '') throw new SettingsError('模型的密钥与模型名要一起填')
  return values
}

/**
 * 改写 .env 文本:给出的键换成新值,文件里没有的键追加在末尾;其余的行(注释、别的键)原样保留。
 * text 为 null 表示还没有这个文件,先起一个带说明的头。
 */
export function updateEnv(text: string | null, values: Record<string, string>): string {
  const lines = text === null ? ['# Motionshot 配置:由工作台的「设置」写入,也可以手改;各项含义见 README 的环境配置', ''] : text.split('\n')
  let appended = false
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${formatEnvValue(key, value)}`
    const index = lines.findIndex((item) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(item))
    if (index >= 0) lines[index] = line
    else {
      lines.push(line)
      appended = true
    }
  }
  if (text === null || appended) lines.push('')
  return lines.join('\n')
}

/** 读 .env 文本(测试与别处用):只取设置里的键 */
export function readSettings(text: string): Record<string, string> {
  const parsed = parseEnv(text) as Record<string, string>
  return Object.fromEntries(SETTING_KEYS.filter((key) => key in parsed).map((key) => [key, parsed[key] ?? '']))
}

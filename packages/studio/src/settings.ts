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
    title: 'Model',
    note: 'Any OpenAI-compatible chat/completions endpoint. API key and model name must both be set; leave the key blank to keep it unchanged. To add multiple providers, set MOTIONSHOT_LLM_PROVIDER_<ID>_BASE_URL / _KEY / _MODELS (comma-separated) in .env, then switch models directly from the composer picker.',
    fields: [
      { key: 'MOTIONSHOT_LLM_BASE_URL', label: 'Base URL', placeholder: 'https://api.openai.com/v1' },
      { key: 'MOTIONSHOT_LLM_KEY', label: 'API key', secret: true },
      { key: 'MOTIONSHOT_LLM_MODEL', label: 'Model name', placeholder: 'gpt-4o' },
      {
        key: 'MOTIONSHOT_LLM_REASONING_EFFORT',
        label: 'Reasoning effort',
        options: [
          { value: '', label: 'Auto (follow gateway default — highest on most reasoning models)' },
          { value: 'low', label: 'low · fastest & lightest' },
          { value: 'medium', label: 'medium · balanced default' },
          { value: 'high', label: 'high' },
          { value: 'xhigh', label: 'xhigh' },
          { value: 'max', label: 'max · deepest & slowest' },
        ],
      },
    ],
  },
  {
    title: 'Narration (optional)',
    note: 'Films still render without TTS, just silent. Defaults to edge (no key required, needs network). Configured providers appear in each film’s voice picker. The shared key follows the default provider; set per-provider keys to use multiple at once. For multiple endpoints of the same protocol, add MOTIONSHOT_TTS_PROVIDER_<ID>_TYPE/_KEY/_BASE_URL in .env.',
    fields: [
      {
        key: 'MOTIONSHOT_TTS_PROVIDER',
        label: 'Default provider',
        options: [
          { value: '', label: 'Auto (openai when shared key is set, otherwise edge)' },
          { value: 'edge', label: 'edge · no key required' },
          { value: 'openai', label: 'OpenAI-compatible /audio/speech' },
          { value: 'minimax', label: 'MiniMax' },
          { value: 'mimo', label: 'Xiaomi MiMo' },
          { value: 'elevenlabs', label: 'ElevenLabs' },
          { value: 'volcengine', label: 'Volcengine Doubao 3.0' },
        ],
      },
      { key: 'MOTIONSHOT_TTS_VOICE', label: 'Default voice', placeholder: 'en-US-AriaNeural / zh-CN-XiaoxiaoNeural / 21m00Tcm4TlvDq8ikWAM' },
      { key: 'MOTIONSHOT_TTS_KEY', label: 'Default provider key', secret: true },
      { key: 'MOTIONSHOT_TTS_BASE_URL', label: 'Base URL', placeholder: 'https://api.openai.com/v1' },
      { key: 'MOTIONSHOT_TTS_MODEL', label: 'Model name', placeholder: 'tts-1 / speech-2.8-hd / eleven_multilingual_v2' },
      { key: 'MOTIONSHOT_OPENAI_TTS_KEY', label: 'OpenAI key', secret: true },
      { key: 'MOTIONSHOT_MINIMAX_KEY', label: 'MiniMax key', secret: true },
      { key: 'MOTIONSHOT_MIMO_KEY', label: 'Xiaomi MiMo key', secret: true },
      { key: 'MOTIONSHOT_ELEVENLABS_KEY', label: 'ElevenLabs key', secret: true },
      { key: 'MOTIONSHOT_VOLCENGINE_KEY', label: 'Volcengine key', secret: true },
    ],
  },
  {
    title: 'Music & SFX (optional)',
    note: 'Defaults to local sample packs or procedural synthesis with no key needed. Generative sources bill per call and are only used when requested: ElevenLabs (reuses TTS key), MiniMax (reuses TTS key or its own music key), Stable Audio, Suno (third-party gateway, no official API), fal, and Replicate. Freesound and Jamendo search ready-made tracks and record licenses in credits.',
    fields: [
      { key: 'MOTIONSHOT_MINIMAX_MUSIC_KEY', label: 'MiniMax music key', secret: true, placeholder: 'Leave blank to reuse the MiniMax TTS key above' },
      { key: 'MOTIONSHOT_MINIMAX_MUSIC_BASE_URL', label: 'MiniMax music URL', placeholder: 'Default https://api.minimax.io/v1 (China keys: https://api.minimax.cn/v1)' },
      { key: 'MOTIONSHOT_MINIMAX_MUSIC_MODEL', label: 'MiniMax music model', placeholder: 'music-3.0' },
      { key: 'MOTIONSHOT_SUNO_KEY', label: 'Suno key (third-party)', secret: true },
      { key: 'MOTIONSHOT_SUNO_BASE_URL', label: 'Suno gateway URL', placeholder: 'https://api.kunavo.com/v1' },
      { key: 'MOTIONSHOT_SUNO_MODEL', label: 'Suno model', placeholder: 'suno-v5-5' },
      { key: 'MOTIONSHOT_FAL_KEY', label: 'fal key', secret: true },
      { key: 'MOTIONSHOT_FAL_MUSIC_MODEL', label: 'fal music model', placeholder: 'fal-ai/stable-audio-3/medium/base/text-to-audio' },
      { key: 'MOTIONSHOT_FAL_SFX_MODEL', label: 'fal SFX model', placeholder: 'fal-ai/stable-audio-3/small/sfx/text-to-audio' },
      { key: 'MOTIONSHOT_REPLICATE_KEY', label: 'Replicate key', secret: true },
      { key: 'MOTIONSHOT_REPLICATE_MODEL', label: 'Replicate model', placeholder: 'meta/musicgen' },
      { key: 'MOTIONSHOT_STABILITY_KEY', label: 'Stable Audio key', secret: true },
      { key: 'MOTIONSHOT_FREESOUND_KEY', label: 'Freesound token', secret: true },
      { key: 'MOTIONSHOT_JAMENDO_KEY', label: 'Jamendo client_id', secret: true },
      { key: 'MOTIONSHOT_MUSIC_URL', label: 'Custom music service URL', placeholder: 'https://…/render' },
      { key: 'MOTIONSHOT_MUSIC_KEY', label: 'Custom music service key', secret: true },
      { key: 'MOTIONSHOT_SAMPLE_PACK', label: 'Sample pack directory', placeholder: '~/.motionshot/samples' },
    ],
  },
  {
    title: 'External style library (optional)',
    note: 'Install an external style pack so the agent can reference its styles and examples. Defaults to ~/lemo-opuscar; set a custom path here (must contain styles/ or AGENTS.md).',
    fields: [{ key: 'LEMO_LIB', label: 'Style pack directory', placeholder: '~/lemo-opuscar' }],
  },
  {
    title: 'Image generation (optional)',
    note: 'Films still render without this: scenes are drawn with code and no image API is called.',
    fields: [
      { key: 'MOTIONSHOT_IMAGE_KEY', label: 'API key', secret: true },
      { key: 'MOTIONSHOT_IMAGE_BASE_URL', label: 'Base URL', placeholder: 'https://api.openai.com/v1' },
      { key: 'MOTIONSHOT_IMAGE_MODEL', label: 'Model name', placeholder: 'gpt-image-1' },
    ],
  },
  {
    title: 'Stock media (optional)',
    note: 'Without a key, the agent skips stock search and relies on shared assets and code-rendered scenes.',
    fields: [{ key: 'PEXELS_API_KEY', label: 'Pexels API key', secret: true }],
  },
  {
    title: 'Speech check (optional)',
    note: 'Transcribes synthesized narration and compares it against the script, rejecting tracks that drift too far. Supports OpenAI-compatible /audio/transcriptions endpoints.',
    fields: [
      { key: 'MOTIONSHOT_STT_KEY', label: 'API key', secret: true },
      { key: 'MOTIONSHOT_STT_BASE_URL', label: 'Base URL', placeholder: 'https://api.openai.com/v1' },
      { key: 'MOTIONSHOT_STT_MODEL', label: 'Model name', placeholder: 'whisper-1' },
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
  if (/[\\"'\r\n]/.test(trimmed)) throw new SettingsError(`${key} cannot contain quotes, backslashes, or newlines`)
  return /[\s#]/.test(trimmed) ? `"${trimmed}"` : trimmed
}

/**
 * 校验并整理表单提交的值:只认设置里的键,两端空白去掉,接口地址必须是 http(s) 地址。
 * 模型这一项按"提交的 + 现有的"合起来看:要么密钥与模型名都有,要么都没有(没有模型就只能浏览)。
 * 密钥也可以来自别的入口(MOTIONSHOT_LLM_PROVIDER_<ID>_KEY),所以把 env 一起传进来判断。
 * 返回可直接写进 .env 的键值。
 */
export function validateSettings(input: unknown, current: Record<string, string> = {}, env: Record<string, string | undefined> = {}): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SettingsError('Expected a values object')
  const values: Record<string, string> = {}
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!SETTING_KEYS.includes(key)) throw new SettingsError(`Unknown setting: ${key}`)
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
      if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) throw new SettingsError(`${key} must be a valid http(s) URL`)
    }
    values[key] = value
  }
  const key = values.MOTIONSHOT_LLM_KEY ?? current.MOTIONSHOT_LLM_KEY ?? ''
  const model = values.MOTIONSHOT_LLM_MODEL ?? current.MOTIONSHOT_LLM_MODEL ?? ''
  // 别的入口配了密钥时,模型名可以单独存在:它走那一家的地址与密钥
  const otherKey = Object.entries(env).some(([name, value]) => /^MOTIONSHOT_LLM_PROVIDER_[A-Z0-9]+_KEY$/.test(name) && Boolean(value?.trim()))
  if (model !== '' && key === '' && !otherKey) throw new SettingsError('Model API key and model name must be set together')
  if (model === '' && key !== '') throw new SettingsError('Model API key and model name must be set together')
  return values
}

/**
 * 改写 .env 文本:给出的键换成新值,文件里没有的键追加在末尾;其余的行(注释、别的键)原样保留。
 * text 为 null 表示还没有这个文件,先起一个带说明的头。
 */
export function updateEnv(text: string | null, values: Record<string, string>): string {
  const lines = text === null ? ['# Motionshot config: written by Studio Settings (also safe to edit by hand); see README for environment variables', ''] : text.split('\n')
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

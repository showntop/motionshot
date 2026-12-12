// @motionshot/capabilities — 能力装配。缺密钥不是错误,而是 available=false + reason;
// agent 拿到这个结果后应继续用代码场景,而不是停下来要密钥。
import { createOpenAIImage } from './image.js'
import { createPexelsStock } from './pexels.js'
import { createEdgeTts, createElevenLabsTts, createMiMoTts, createMiniMaxTts, createOpenAITts, createVolcengineTts } from './tts.js'
import { createOpenAIStt } from './stt.js'
import { createAudioRegistry, createRemoteAudioSources, type AudioEnv } from './audio/index.js'
import type { AudioSource, AudioSourceInfo, Capabilities, CapabilityUnavailable, FetchLike, TtsCapability, TtsProvider, TtsRegistry } from './types.js'

export type {
  AudioCandidate,
  AudioCredit,
  AudioKind,
  AudioMode,
  AudioRender,
  AudioRequest,
  AudioRegistry,
  AudioSection,
  AudioSource,
  AudioSourceInfo,
  CapabilityUnavailable,
  Capabilities,
  FetchLike,
  ImageCapability,
  MediaBytes,
  StockCapability,
  StockCandidate,
  SttCapability,
  SttResult,
  StockSearchOptions,
  TtsCapability,
  TtsProvider,
  TtsRegistry,
  TtsRequest,
  TtsResult,
  TtsVoice,
  TtsWord,
} from './types.js'
export { createOpenAIImage } from './image.js'
export { createPexelsStock } from './pexels.js'
export { createEdgeTts, createElevenLabsTts, createMiMoTts, createMiniMaxTts, createOpenAITts, createVolcengineTts } from './tts.js'
export { createOpenAIStt, textSimilarity } from './stt.js'
export { createAudioRegistry, createRemoteAudioSources, audioPrompt, type AudioEnv } from './audio/index.js'

/** 支持的旁白供应商;设置页与摘要按这个顺序展示 */
export const TTS_PROVIDERS: TtsProvider[] = ['edge', 'openai', 'minimax', 'mimo', 'elevenlabs', 'volcengine']

export interface CapabilityEnv extends AudioEnv {
  PEXELS_API_KEY?: string
  MOTIONSHOT_IMAGE_KEY?: string
  MOTIONSHOT_IMAGE_BASE_URL?: string
  MOTIONSHOT_IMAGE_MODEL?: string
  /** 默认旁白供应商:edge | openai | minimax | mimo | elevenlabs | volcengine */
  MOTIONSHOT_TTS_PROVIDER?: string
  /** 默认供应商的密钥;同时用多家时给每家填专用密钥 */
  MOTIONSHOT_TTS_KEY?: string
  MOTIONSHOT_TTS_BASE_URL?: string
  MOTIONSHOT_TTS_MODEL?: string
  MOTIONSHOT_TTS_VOICE?: string
  MOTIONSHOT_OPENAI_TTS_KEY?: string
  MOTIONSHOT_MINIMAX_KEY?: string
  MOTIONSHOT_MIMO_KEY?: string
  MOTIONSHOT_VOLCENGINE_KEY?: string
  /** 语音回查(可选):OpenAI 兼容 /audio/transcriptions */
  MOTIONSHOT_STT_KEY?: string
  MOTIONSHOT_STT_BASE_URL?: string
  MOTIONSHOT_STT_MODEL?: string
}

function unavailable(reason: string): CapabilityUnavailable {
  return { available: false, reason }
}

/** 远程适配器共用的接口地址 / 模型 / 音色;空值不传,让适配器用自己的缺省 */
function remoteTtsOptions(env: CapabilityEnv, fetchImpl: FetchLike): {
  baseUrl?: string
  model?: string
  voice?: string
  fetchImpl: FetchLike
} {
  return {
    ...(env.MOTIONSHOT_TTS_BASE_URL?.trim() ? { baseUrl: env.MOTIONSHOT_TTS_BASE_URL.trim() } : {}),
    ...(env.MOTIONSHOT_TTS_MODEL?.trim() ? { model: env.MOTIONSHOT_TTS_MODEL.trim() } : {}),
    ...(env.MOTIONSHOT_TTS_VOICE?.trim() ? { voice: env.MOTIONSHOT_TTS_VOICE.trim() } : {}),
    fetchImpl,
  }
}

/**
 * 装配所有配好密钥的旁白供应商。MOTIONSHOT_TTS_PROVIDER 决定新片子的默认供应商;
 * MOTIONSHOT_TTS_KEY 跟着默认供应商走,另外四家可以用各自的专用密钥同时配置。
 */
function buildTts(env: CapabilityEnv, fetchImpl: FetchLike): TtsRegistry {
  const requested = env.MOTIONSHOT_TTS_PROVIDER?.trim().toLowerCase()
  const genericKey = env.MOTIONSHOT_TTS_KEY?.trim()
  const defaultProvider = (requested || (genericKey ? 'openai' : 'edge')) as TtsProvider
  const providers: TtsRegistry['providers'] = {}
  const reasons: TtsRegistry['unavailable'] = {}
  const voice = env.MOTIONSHOT_TTS_VOICE?.trim()

  providers.edge = createEdgeTts(voice && defaultProvider === 'edge' ? { voice } : {})

  if (requested && !(TTS_PROVIDERS as string[]).includes(requested)) {
    reasons[defaultProvider] = `不认识的 MOTIONSHOT_TTS_PROVIDER:${requested}(可选 ${TTS_PROVIDERS.join(' / ')})`
    return { default: defaultProvider, providers, unavailable: reasons }
  }

  const optionsOf = (provider: TtsProvider) => (provider === defaultProvider ? remoteTtsOptions(env, fetchImpl) : { fetchImpl })
  const keys: Partial<Record<TtsProvider, string>> = {
    openai: env.MOTIONSHOT_OPENAI_TTS_KEY?.trim(),
    minimax: env.MOTIONSHOT_MINIMAX_KEY?.trim(),
    mimo: env.MOTIONSHOT_MIMO_KEY?.trim(),
    elevenlabs: env.MOTIONSHOT_ELEVENLABS_KEY?.trim(),
    volcengine: env.MOTIONSHOT_VOLCENGINE_KEY?.trim(),
  }
  const keyOf = (provider: TtsProvider): string | undefined => keys[provider] || (provider === defaultProvider ? genericKey : undefined)
  const reasonOf = (provider: TtsProvider, envKey: string): string =>
    `未配置 ${envKey}${provider === defaultProvider ? '(或 MOTIONSHOT_TTS_KEY)' : ''}`

  const openaiKey = keyOf('openai')
  if (openaiKey) providers.openai = createOpenAITts({ apiKey: openaiKey, ...optionsOf('openai') })
  else reasons.openai = reasonOf('openai', 'MOTIONSHOT_OPENAI_TTS_KEY')

  const minimaxKey = keyOf('minimax')
  if (minimaxKey) providers.minimax = createMiniMaxTts({ apiKey: minimaxKey, ...optionsOf('minimax') })
  else reasons.minimax = reasonOf('minimax', 'MOTIONSHOT_MINIMAX_KEY')

  const mimoKey = keyOf('mimo')
  if (mimoKey) providers.mimo = createMiMoTts({ apiKey: mimoKey, ...optionsOf('mimo') })
  else reasons.mimo = reasonOf('mimo', 'MOTIONSHOT_MIMO_KEY')

  const elevenKey = keyOf('elevenlabs')
  if (elevenKey) providers.elevenlabs = createElevenLabsTts({ apiKey: elevenKey, ...optionsOf('elevenlabs') })
  else reasons.elevenlabs = reasonOf('elevenlabs', 'MOTIONSHOT_ELEVENLABS_KEY')

  const volcKey = keyOf('volcengine')
  if (volcKey) providers.volcengine = createVolcengineTts({ apiKey: volcKey, ...optionsOf('volcengine') })
  else reasons.volcengine = reasonOf('volcengine', 'MOTIONSHOT_VOLCENGINE_KEY')

  return { default: defaultProvider, providers, unavailable: reasons }
}

/** 按 id 取一家供应商;没配好时返回带原因的不可用 */
export function selectTts(registry: TtsRegistry, provider?: string): TtsCapability | CapabilityUnavailable {
  const id = (provider?.trim().toLowerCase() || registry.default) as TtsProvider
  const capability = registry.providers[id]
  if (capability) return capability
  return unavailable(registry.unavailable[id] ?? `没有配置旁白供应商:${id}`)
}

export function createCapabilities(
  options: { env?: CapabilityEnv; fetchImpl?: FetchLike; audioSources?: AudioSource[] } = {},
): Capabilities {
  const env = options.env ?? process.env
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const pexelsKey = env.PEXELS_API_KEY?.trim()
  const imageKey = env.MOTIONSHOT_IMAGE_KEY?.trim()
  const sttKey = env.MOTIONSHOT_STT_KEY?.trim()
  return {
    stock: pexelsKey ? createPexelsStock({ apiKey: pexelsKey, fetchImpl }) : unavailable('未配置 PEXELS_API_KEY'),
    image: imageKey
      ? createOpenAIImage({
          apiKey: imageKey,
          ...(env.MOTIONSHOT_IMAGE_BASE_URL ? { baseUrl: env.MOTIONSHOT_IMAGE_BASE_URL } : {}),
          ...(env.MOTIONSHOT_IMAGE_MODEL ? { model: env.MOTIONSHOT_IMAGE_MODEL } : {}),
          fetchImpl,
        })
      : unavailable('未配置 MOTIONSHOT_IMAGE_KEY'),
    tts: buildTts(env, fetchImpl),
    audio: createAudioRegistry([...(options.audioSources ?? []), ...createRemoteAudioSources(env, fetchImpl)]),
    ...(sttKey
      ? {
          stt: createOpenAIStt({
            apiKey: sttKey,
            ...(env.MOTIONSHOT_STT_BASE_URL ? { baseUrl: env.MOTIONSHOT_STT_BASE_URL } : {}),
            ...(env.MOTIONSHOT_STT_MODEL ? { model: env.MOTIONSHOT_STT_MODEL } : {}),
            fetchImpl,
          }),
        }
      : {}),
  }
}

export interface TtsSummaryProvider {
  id: TtsProvider
  available: boolean
  reason?: string
}

export interface TtsSummary {
  /** 默认供应商是否可用 */
  available: boolean
  default: TtsProvider
  reason?: string
  /** 已配置的供应商都列出来,没有密钥的带原因 */
  providers: TtsSummaryProvider[]
}

export interface AudioSummary {
  available: boolean
  reason?: string
  /** 自动模式下的来源顺序 */
  auto: string[]
  providers: AudioSourceInfo[]
}

/** 给 agent/UI 的可用性摘要(不含密钥) */
export function capabilitySummary(capabilities: Capabilities): {
  stock: { available: boolean; reason?: string }
  image: { available: boolean; reason?: string }
  tts: TtsSummary
  audio: AudioSummary
  stt: { available: boolean; reason?: string }
} {
  const tts = capabilities.tts
  const active = tts.providers[tts.default]
  const providers: TtsSummaryProvider[] = TTS_PROVIDERS.map((id) => {
    const ready = Boolean(tts.providers[id])
    return { id, available: ready, ...(ready ? {} : { reason: tts.unavailable[id] ?? '未配置' }) }
  })
  if (!(TTS_PROVIDERS as string[]).includes(tts.default)) {
    providers.unshift({ id: tts.default, available: false, reason: tts.unavailable[tts.default] ?? '不认识的供应商' })
  }
  return {
    stock: capabilities.stock.available
      ? { available: true }
      : { available: false, reason: capabilities.stock.reason },
    image: capabilities.image.available
      ? { available: true }
      : { available: false, reason: capabilities.image.reason },
    tts: {
      available: Boolean(active),
      default: tts.default,
      ...(active ? {} : { reason: tts.unavailable[tts.default] ?? `旁白供应商不可用:${tts.default}` }),
      providers,
    },
    audio: {
      available: capabilities.audio.available,
      ...(capabilities.audio.reason ? { reason: capabilities.audio.reason } : {}),
      auto: [...capabilities.audio.auto],
      providers: capabilities.audio.list(),
    },
    stt: capabilities.stt?.available ? { available: true } : { available: false, reason: '未配置 MOTIONSHOT_STT_KEY(语音回查可选)' },
  }
}

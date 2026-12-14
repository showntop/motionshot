// @motionshot/capabilities — 能力装配。缺密钥不是错误,而是 available=false + reason;
// agent 拿到这个结果后应继续用代码场景,而不是停下来要密钥。
import { createOpenAIImage } from './image.js'
import { createPexelsStock } from './pexels.js'
import { createEdgeTts, createElevenLabsTts, createMiMoTts, createMiniMaxTts, createOpenAITts, createVolcengineTts } from './tts.js'
import { createOpenAIStt } from './stt.js'
import { createAudioRegistry, createRemoteAudioSources, type AudioEnv } from './audio/index.js'
import type { AudioSource, AudioSourceInfo, Capabilities, CapabilityUnavailable, FetchLike, TtsCapability, TtsProtocol, TtsProvider, TtsRegistry } from './types.js'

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
  TtsProtocol,
  TtsProvider,
  TtsRegistry,
  TtsRequest,
  TtsResult,
  TtsVoice,
  TtsWord,
} from './types.js'
export { CapabilityError, httpCapabilityError, providerCapabilityError, isCapabilityError, type CapabilityErrorKind } from './errors.js'
export { createOpenAIImage } from './image.js'
export { createPexelsStock } from './pexels.js'
export { createEdgeTts, createElevenLabsTts, createMiMoTts, createMiniMaxTts, createOpenAITts, createVolcengineTts } from './tts.js'
export { createOpenAIStt, textSimilarity } from './stt.js'
export { createAudioRegistry, createRemoteAudioSources, audioPrompt, type AudioEnv } from './audio/index.js'

/** 内置的旁白协议:摘要与设置页按这个顺序展示 */
export const TTS_PROVIDERS: TtsProtocol[] = ['edge', 'openai', 'minimax', 'mimo', 'elevenlabs', 'volcengine']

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
  MOTIONSHOT_MIMO_KEY?: string
  MOTIONSHOT_VOLCENGINE_KEY?: string
  /** 另起的入口:MOTIONSHOT_TTS_PROVIDER_<ID>_{TYPE,KEY,BASE_URL,MODEL,VOICE,LABEL},ID 用大写字母与数字 */
  [key: `MOTIONSHOT_TTS_PROVIDER_${string}`]: string | undefined
  /** 语音回查(可选):OpenAI 兼容 /audio/transcriptions */
  MOTIONSHOT_STT_KEY?: string
  MOTIONSHOT_STT_BASE_URL?: string
  MOTIONSHOT_STT_MODEL?: string
}

function unavailable(reason: string): CapabilityUnavailable {
  return { available: false, reason }
}

/** 旧写法:每家一个专用密钥。这些键仍然有效,入口 id 就是协议名 */
const LEGACY_KEYS: Record<string, string> = {
  openai: 'MOTIONSHOT_OPENAI_TTS_KEY',
  minimax: 'MOTIONSHOT_MINIMAX_KEY',
  mimo: 'MOTIONSHOT_MIMO_KEY',
  elevenlabs: 'MOTIONSHOT_ELEVENLABS_KEY',
  volcengine: 'MOTIONSHOT_VOLCENGINE_KEY',
}

/** 动态入口:一个 id 一段,ID 只用大写字母与数字,免得下划线把名字切乱 */
const TTS_BLOCK_KEY = /^MOTIONSHOT_TTS_PROVIDER_([A-Z0-9]+)_(TYPE|KEY|BASE_URL|MODEL|VOICE|LABEL)$/

const isProtocol = (id: string): id is TtsProtocol => (TTS_PROVIDERS as string[]).includes(id)

/** 环境变量里的一段入口 */
interface TtsBlock {
  type?: string
  key?: string
  baseUrl?: string
  model?: string
  voice?: string
  label?: string
}

function ttsBlocks(env: CapabilityEnv): Map<string, TtsBlock> {
  const blocks = new Map<string, TtsBlock>()
  for (const [name, value] of Object.entries(env)) {
    const matched = TTS_BLOCK_KEY.exec(name)
    if (!matched) continue
    const raw = typeof value === 'string' ? value.trim() : ''
    if (!raw) continue
    const id = matched[1]!.toLowerCase()
    const block = blocks.get(id) ?? {}
    switch (matched[2]) {
      case 'TYPE': block.type = raw.toLowerCase(); break
      case 'KEY': block.key = raw; break
      case 'BASE_URL': block.baseUrl = raw; break
      case 'MODEL': block.model = raw; break
      case 'VOICE': block.voice = raw; break
      default: block.label = raw
    }
    blocks.set(id, block)
  }
  return blocks
}

/** 装配时的一个入口:id + 协议 + 这一份自己的参数 */
interface TtsEntry {
  id: string
  protocol: TtsProtocol
  key?: string
  baseUrl?: string
  model?: string
  voice?: string
  label: string
  /** 参数来自 MOTIONSHOT_TTS_PROVIDER_<ID>_* 段:缺密钥时提示这个键名 */
  fromBlock?: boolean
}

/** 按协议造适配器;入口 id 由 asEntry 换上 */
function createTts(entry: TtsEntry, fetchImpl: FetchLike): TtsCapability {
  if (entry.protocol === 'edge') return createEdgeTts(entry.voice ? { voice: entry.voice } : {})
  const options = {
    apiKey: entry.key!,
    ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.voice ? { voice: entry.voice } : {}),
    fetchImpl,
  }
  switch (entry.protocol) {
    case 'openai': return createOpenAITts(options)
    case 'minimax': return createMiniMaxTts(options)
    case 'mimo': return createMiMoTts(options)
    case 'elevenlabs': return createElevenLabsTts(options)
    default: return createVolcengineTts(options)
  }
}

/** 适配器按协议造出来、provider 是协议名;挂到入口上时改成入口 id,音色列表一起打标 */
function asEntry(capability: TtsCapability, id: string): TtsCapability {
  return {
    ...capability,
    provider: id,
    async voices() {
      const voices = await capability.voices()
      return voices.map((voice) => ({ ...voice, provider: id }))
    },
  }
}

/**
 * 装配所有配好的旁白入口。一个协议可以挂多份(比如 MiniMax 国际站与国内站),
 * 入口 id 由 MOTIONSHOT_TTS_PROVIDER_<ID>_* 决定;旧写法(通用键 + 各家专用键)照旧可用。
 * MOTIONSHOT_TTS_{KEY,BASE_URL,MODEL,VOICE} 只作用于默认入口:免得"默认"和"实际用的"打架。
 */
function buildTts(env: CapabilityEnv, fetchImpl: FetchLike): TtsRegistry {
  const read = (name: string): string | undefined => (env as Record<string, string | undefined>)[name]?.trim()
  const requested = read('MOTIONSHOT_TTS_PROVIDER')?.toLowerCase() ?? ''
  const genericKey = read('MOTIONSHOT_TTS_KEY')
  const defaultProvider = requested || (genericKey ? 'openai' : 'edge')
  const blocks = ttsBlocks(env)
  const entries = new Map<string, TtsEntry>()
  const errors = new Map<string, string>()

  // edge 免密钥:永远可用;通用音色对默认入口生效
  const edgeVoice = defaultProvider === 'edge' ? read('MOTIONSHOT_TTS_VOICE') : undefined
  entries.set('edge', { id: 'edge', protocol: 'edge', label: 'edge', ...(edgeVoice ? { voice: edgeVoice } : {}) })

  // 旧写法:有专用密钥、或就是默认入口的那几家
  for (const protocol of TTS_PROVIDERS) {
    if (protocol === 'edge') continue
    const key = read(LEGACY_KEYS[protocol]!)
    if (!key && defaultProvider !== protocol) continue
    entries.set(protocol, { id: protocol, protocol, label: protocol, ...(key ? { key } : {}) })
  }

  // 新写法:环境变量里另起的入口,同一协议可以挂多份
  for (const [id, block] of blocks) {
    const type = block.type ?? (isProtocol(id) ? id : '')
    if (!isProtocol(type)) {
      errors.set(id, block.type
        ? `不认识的 MOTIONSHOT_TTS_PROVIDER_${id.toUpperCase()}_TYPE:${block.type}(可选 ${TTS_PROVIDERS.join(' / ')})`
        : `缺少 MOTIONSHOT_TTS_PROVIDER_${id.toUpperCase()}_TYPE:入口 id 不是内置协议时,要写清用哪种适配器(${TTS_PROVIDERS.join(' / ')})`)
      continue
    }
    entries.set(id, {
      id,
      protocol: type,
      label: block.label ?? id,
      fromBlock: true,
      ...(block.key ? { key: block.key } : {}),
      ...(block.baseUrl ? { baseUrl: block.baseUrl } : {}),
      ...(block.model ? { model: block.model } : {}),
      ...(block.voice ? { voice: block.voice } : {}),
    })
  }

  // 默认入口吃通用参数(旧行为);自己那段里写了的优先
  const active = entries.get(defaultProvider)
  if (active) {
    if (active.protocol !== 'edge' && !active.key) active.key = genericKey
    const voice = read('MOTIONSHOT_TTS_VOICE')
    if (!active.voice && voice) active.voice = voice
    const model = read('MOTIONSHOT_TTS_MODEL')
    if (!active.model && model) active.model = model
    const baseUrl = read('MOTIONSHOT_TTS_BASE_URL')
    if (!active.baseUrl && baseUrl) active.baseUrl = baseUrl
  }

  // 指定的入口既不是内置协议、也没有配置段
  if (requested && !entries.has(requested) && !errors.has(requested)) {
    errors.set(requested, `不认识的 MOTIONSHOT_TTS_PROVIDER:${requested}(可选 ${TTS_PROVIDERS.join(' / ')};要用别的入口,加一段 MOTIONSHOT_TTS_PROVIDER_${requested.toUpperCase()}_TYPE)`)
  }

  const providers: Record<string, TtsCapability> = {}
  const unavailable: Record<string, string> = Object.fromEntries(errors)
  const labels: Record<string, string> = {}
  for (const entry of entries.values()) labels[entry.id] = entry.label
  for (const entry of entries.values()) {
    if (entry.protocol !== 'edge' && !entry.key) {
      const name = entry.fromBlock ? `MOTIONSHOT_TTS_PROVIDER_${entry.id.toUpperCase()}_KEY` : (LEGACY_KEYS[entry.protocol] ?? 'MOTIONSHOT_TTS_KEY')
      unavailable[entry.id] = `未配置 ${name}${entry.id === defaultProvider ? '(或 MOTIONSHOT_TTS_KEY)' : ''}`
      continue
    }
    providers[entry.id] = asEntry(createTts(entry, fetchImpl), entry.id)
  }
  // 没配的内置协议也给出原因:摘要与设置页按这份清单提示
  for (const protocol of TTS_PROVIDERS) {
    const name = LEGACY_KEYS[protocol]
    if (!name || providers[protocol] || unavailable[protocol]) continue
    unavailable[protocol] = `未配置 ${name}${protocol === defaultProvider ? '(或 MOTIONSHOT_TTS_KEY)' : ''}`
  }

  return { default: defaultProvider, providers, unavailable, labels }
}

/** 按 id 取一家旁白入口;没配好时返回带原因的不可用 */
export function selectTts(registry: TtsRegistry, provider?: string): TtsCapability | CapabilityUnavailable {
  const id = provider?.trim().toLowerCase() || registry.default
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
  /** 入口 id:内置的是协议名,环境变量里可以另起 */
  id: TtsProvider
  /** 给人看的名字;动态入口没起名就是 id */
  label: string
  /** 用的哪个适配器;同一协议可以挂多份 */
  protocol?: TtsProtocol
  available: boolean
  reason?: string
}

export interface TtsSummary {
  /** 默认入口是否可用 */
  available: boolean
  default: TtsProvider
  reason?: string
  /** 全部入口:内置协议按固定顺序在前,环境变量里另起的在后;没密钥的带原因 */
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
  const providers: TtsSummaryProvider[] = []
  const seen = new Set<string>()
  const push = (item: TtsSummaryProvider): void => {
    if (seen.has(item.id)) return
    seen.add(item.id)
    providers.push(item)
  }
  // 内置协议按固定顺序列(没配的也给原因);再列环境变量里另起的入口
  for (const protocol of TTS_PROVIDERS) {
    const ready = Boolean(tts.providers[protocol])
    push({
      id: protocol,
      label: tts.labels[protocol] ?? protocol,
      protocol,
      available: ready,
      ...(ready ? {} : { reason: tts.unavailable[protocol] ?? '未配置' }),
    })
  }
  for (const [id, capability] of Object.entries(tts.providers)) {
    push({ id, label: tts.labels[id] ?? id, protocol: capability.protocol, available: true })
  }
  for (const [id, reason] of Object.entries(tts.unavailable)) {
    push({ id, label: tts.labels[id] ?? id, available: false, reason })
  }
  if (!seen.has(tts.default)) {
    providers.unshift({ id: tts.default, label: tts.default, available: false, reason: tts.unavailable[tts.default] ?? '不认识的供应商' })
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

// @motionshot/capabilities — 可选能力契约。能力永远是可选的:
// 没有密钥 = 明确不可用(reason),agent 应继续用代码场景出片,而不是失败。

export interface CapabilityUnavailable {
  readonly available: false
  readonly reason: string
}

export interface MediaBytes {
  bytes: Uint8Array
  mime: string
}

export interface StockCandidate {
  id: string
  provider: string
  kind: 'video' | 'image'
  width: number
  height: number
  /** 视频时长(秒);图片缺省 */
  duration?: number
  /** 可直接下载的媒体地址 */
  url: string
  previewUrl?: string
  author?: string
  license: string
  pageUrl?: string
}

export interface StockSearchOptions {
  count?: number
  kind?: 'video' | 'image'
  aspect?: '9:16' | '16:9'
}

export interface StockCapability {
  readonly available: true
  search(query: string, options?: StockSearchOptions): Promise<StockCandidate[]>
  fetch(candidate: StockCandidate): Promise<MediaBytes>
}

export interface ImageOptions {
  aspect?: '9:16' | '16:9'
}

export interface ImageCapability {
  readonly available: true
  generate(prompt: string, options?: ImageOptions): Promise<MediaBytes>
}

export interface TtsRequest {
  text: string
  /** 供应商音色名;缺省用适配器默认音色 */
  voice?: string
  /** 语速 0.5-2,默认 1 */
  speed?: number
}

export interface TtsWord {
  text: string
  start: number
  end: number
}

export interface TtsResult extends MediaBytes {
  /** 词级时间戳(edge 与 MiniMax 提供;openai / mimo 需要语音回查兜底) */
  words?: TtsWord[]
  /** 实际使用的音色:供应商的默认音色也在这里返回,片子据此把音色固定下来 */
  voice?: string
}

export interface SttResult {
  text: string
  words?: TtsWord[]
}

/** 语音回查:把音频转成文字 */
export interface SttCapability {
  readonly available: true
  readonly provider: 'openai'
  transcribe(audio: MediaBytes, language?: string): Promise<SttResult>
}

/** 旁白适配器协议:一个协议一个实现,入口可以按协议挂多份(国内外站、两个网关) */
export type TtsProtocol = 'openai' | 'minimax' | 'mimo' | 'edge' | 'elevenlabs' | 'volcengine'

/** 一个旁白入口的 id:内置的是协议名,也可以在环境变量里另起(小写字母与数字) */
export type TtsProvider = string

export interface TtsVoice {
  /** 供应商的音色 ID(或自建的克隆音色) */
  id: string
  /** 给人看的名字 */
  name: string
  provider: TtsProvider
  /** BCP-47 或供应商的语种名,如 zh-CN、英语 */
  language?: string
  gender?: 'female' | 'male' | 'neutral'
  /** native = 合成时直接带词时间;none = 只能靠语音回查或估算 */
  words: 'native' | 'none'
  tags?: string[]
  /** 供应商提供的试听地址(没有就由工作台调 /api/tts/preview) */
  previewUrl?: string
}

export interface TtsCapability {
  readonly available: true
  /** 入口 id(film.json 记的是它) */
  readonly provider: TtsProvider
  /** 用哪个适配器;同一个协议可以挂多个入口 */
  readonly protocol: TtsProtocol
  synthesize(request: TtsRequest): Promise<TtsResult>
  /** 这个供应商可选的音色;远端列表失败时抛错 */
  voices(): Promise<TtsVoice[]>
}

/** 同时配置的旁白入口;新片子用 default,已有片子按 film.json 里记的 provider 取 */
export interface TtsRegistry {
  /** 没指定入口时用谁 */
  default: TtsProvider
  providers: Record<string, TtsCapability>
  /** 没配好或配错的原因,按入口 id 记 */
  unavailable: Record<string, string>
  /** 给人看的入口名(没配就用 id) */
  labels: Record<string, string>
}

export type AudioKind = 'music' | 'sfx'
export type AudioMode = 'generate' | 'search'

export interface AudioSection {
  /** 段落起点(秒) */
  at: number
  /** 这段的能量 0(最安静) 到 1(最满) */
  energy: number
}

export interface AudioRequest {
  kind: AudioKind
  /** 时长(秒);检索式可选 */
  seconds?: number
  /** 生成式:给模型的提示词;本地乐谱渲染忽略它 */
  prompt?: string
  /** 音乐:情绪(本地乐谱用) */
  mood?: string
  bpm?: number
  sections?: AudioSection[]
  seed?: number
  /** 音乐:编制,只让这些声部发声(pad / bass / pluck / lead / bell / kick / hat / clap / riser) */
  parts?: string[]
  /** 音乐:摇摆量 0–1;只推迟弱拍八分音符,正拍不动 */
  swing?: number
  /** 音乐:人性化强度 0–1;缺省 0.5,0 是完全机械 */
  humanize?: number
  /** 音乐:直接写乐谱,每个音符 { t, dur, pitch, vel?, pan?, instrument };给了就不再生成音符 */
  notes?: unknown[]
  /** 检索式:关键词 */
  query?: string
  /** 检索式:最多返回几条 */
  limit?: number
  /** 细分变体:音效种类(whoosh / pop …),或供应商自己的预设名 */
  variant?: string
}

export interface AudioCredit {
  source: string
  license: string
  url: string
}

/** 生成结果:一定是可直接落盘的音频 */
export interface AudioRender {
  provider: string
  bytes: Uint8Array
  ext: 'wav' | 'flac' | 'm4a' | 'mp3'
  /** 实际时长;生成式供应商可能和请求不同 */
  seconds?: number
  credits: AudioCredit[]
  /** 给 agent 看的乐谱信息(bpm / key / sections / notes / parts / swing / synthesized) */
  meta?: { bpm?: number; key?: string; sections?: AudioSection[]; notes?: number; parts?: string[]; swing?: number; synthesized?: string[] }
  /** 自动挑选时为什么没用更靠前的来源 */
  fallback?: string
}

/** 检索结果:只有元数据与试听地址,选定后再 fetch */
export interface AudioCandidate {
  id: string
  source: string
  kind: AudioKind
  url: string
  previewUrl?: string
  seconds?: number
  tags?: string[]
  author?: string
  license: string
  pageUrl?: string
}

/**
 * 一个音频来源。生成与检索是两条路:
 * 实现哪个方法就声明哪个 mode;调用方只按 mode 筛选,不判断供应商。
 */
export interface AudioSource {
  readonly id: string
  readonly name: string
  readonly kinds: AudioKind[]
  readonly modes: AudioMode[]
  readonly cost: 'free' | 'paid'
  readonly license: string
  readonly available: boolean
  readonly reason?: string
  /** 单段上限(秒);超过要按制作段落分段 */
  readonly maxSeconds?: number
  generate?(request: AudioRequest): Promise<AudioRender>
  search?(request: AudioRequest): Promise<AudioCandidate[]>
  /** 按候选 id 取回音频;重新查询一次,不接受调用方给的任意 URL */
  fetch?(id: string): Promise<AudioRender>
}

export interface AudioSourceInfo {
  id: string
  name: string
  kinds: AudioKind[]
  modes: AudioMode[]
  cost: 'free' | 'paid'
  license: string
  available: boolean
  reason?: string
  maxSeconds?: number
}

/**
 * 音频注册表:自动模式只走免费/本地来源,付费来源必须点名;
 * 点名但没配好时明确报错,不静默换源。
 */
export interface AudioRegistry {
  /** 有没有任何生成来源可用(含付费来源) */
  readonly available: boolean
  /** 自动模式用不了的原因;只有付费来源时也会有这一句 */
  readonly reason?: string
  /** 自动模式下的来源顺序 */
  readonly auto: string[]
  readonly sources: Record<string, AudioSource>
  generate(request: AudioRequest, provider?: string): Promise<AudioRender>
  /** 检索现成的音频;不点名时用第一个能检索的来源 */
  search(request: AudioRequest, provider?: string): Promise<AudioCandidate[]>
  /** 按候选 id 取回音频;必须点名来源 */
  fetch(id: string, provider?: string): Promise<AudioRender>
  /** 按能力筛来源(给 list 工具与设置页) */
  list(kind?: AudioKind, mode?: AudioMode): AudioSourceInfo[]
}

export interface Capabilities {
  stock: StockCapability | CapabilityUnavailable
  image: ImageCapability | CapabilityUnavailable
  tts: TtsRegistry
  audio: AudioRegistry
  /** 可选:没有装配时为 undefined */
  stt?: SttCapability | CapabilityUnavailable
}

export type FetchLike = typeof globalThis.fetch

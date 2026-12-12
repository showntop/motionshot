// @motionshot/capabilities — 音频来源注册表。供应商只负责生成/检索,这里负责:
// 自动顺序(免费/本地优先,付费只点名)、点名时的可用性检查、降级原因。
import type {
  AudioCandidate, AudioKind, AudioMode, AudioRender, AudioRequest, AudioRegistry, AudioSource, AudioSourceInfo,
} from '../types.js'

/** 来源数组的顺序就是自动模式的优先顺序;付费来源不会进入自动模式 */
export function createAudioRegistry(sources: AudioSource[] = []): AudioRegistry {
  const byId: Record<string, AudioSource> = {}
  for (const source of sources) byId[source.id] = source
  const generative = sources.filter((source) => source.generate)
  const auto = generative.filter((source) => source.cost === 'free').map((source) => source.id)
  /** 自动模式完全用不了时,给出一句能直接显示的原因 */
  const reason = (): string | undefined => {
    if (auto.some((id) => byId[id]!.available)) return undefined
    if (sources.length === 0) return '没有装配音频来源'
    if (auto.length > 0) return auto.map((id) => `${id}:${byId[id]!.reason ?? '不可用'}`).join(';')
    return generative.some((source) => source.available) ? '只有付费来源,需要点名使用' : '没有配置任何音频来源'
  }

  const list = (kind?: AudioKind, mode?: AudioMode): AudioSourceInfo[] =>
    sources
      .filter((source) => (!kind || source.kinds.includes(kind)) && (!mode || source.modes.includes(mode)))
      .map((source) => ({
        id: source.id,
        name: source.name,
        kinds: [...source.kinds],
        modes: [...source.modes],
        cost: source.cost,
        license: source.license,
        available: source.available,
        ...(source.reason ? { reason: source.reason } : {}),
        ...(source.maxSeconds ? { maxSeconds: source.maxSeconds } : {}),
      }))

  async function generate(request: AudioRequest, provider?: string): Promise<AudioRender> {
    const explicit = provider?.trim()
    if (explicit) {
      const source = byId[explicit]
      if (!source) throw new Error(`没有这个音频来源:${explicit}(可用:${sources.map((item) => item.id).join(' / ') || '无'})`)
      if (!source.available) throw new Error(`${explicit} 不可用:${source.reason ?? '未知原因'}`)
      if (!source.kinds.includes(request.kind)) throw new Error(`${explicit} 不做${request.kind === 'music' ? '音乐' : '音效'}`)
      if (!source.generate) throw new Error(`${explicit} 只支持检索,不能生成`)
      return await source.generate(request)
    }
    const missed: string[] = []
    for (const id of auto) {
      const source = byId[id]!
      if (!source.generate || !source.kinds.includes(request.kind)) continue
      if (!source.available) {
        missed.push(`${id} 不可用(${source.reason ?? '未知原因'})`)
        continue
      }
      const rendered = await source.generate(request)
      return missed.length > 0 ? { ...rendered, fallback: missed.join(';') } : rendered
    }
    throw new Error(`没有可用的${request.kind === 'music' ? '配乐' : '音效'}来源${missed.length > 0 ? `:${missed.join(';')}` : ''}`)
  }

  async function search(request: AudioRequest, provider?: string): Promise<AudioCandidate[]> {
    const explicit = provider?.trim()
    if (explicit) {
      const source = byId[explicit]
      if (!source) throw new Error(`没有这个音频来源:${explicit}(可用:${sources.map((item) => item.id).join(' / ') || '无'})`)
      if (!source.available) throw new Error(`${explicit} 不可用:${source.reason ?? '未知原因'}`)
      if (!source.kinds.includes(request.kind)) throw new Error(`${explicit} 不做${request.kind === 'music' ? '音乐' : '音效'}`)
      if (!source.search) throw new Error(`${explicit} 只支持生成,不能检索`)
      return await source.search(request)
    }
    const source = sources.find((item) => item.available && item.search && item.kinds.includes(request.kind))
    if (!source?.search) throw new Error(`没有可用的${request.kind === 'music' ? '音乐' : '音效'}检索来源`)
    return await source.search(request)
  }

  async function fetch(id: string, provider?: string): Promise<AudioRender> {
    const explicit = provider?.trim()
    if (!explicit) throw new Error('取回音频要给出 provider(用 find_audio 结果里的 source)')
    const source = byId[explicit]
    if (!source) throw new Error(`没有这个音频来源:${explicit}`)
    if (!source.available) throw new Error(`${explicit} 不可用:${source.reason ?? '未知原因'}`)
    if (!source.fetch) throw new Error(`${explicit} 只能生成,不能按 id 取回`)
    return await source.fetch(id)
  }

  const why = reason()
  return {
    available: generative.some((source) => source.available),
    ...(why ? { reason: why } : {}),
    auto,
    sources: byId,
    generate,
    search,
    fetch,
    list,
  }
}

// @motionshot/agent — 旁白锚点:把每个词换算成成片时间与所属镜头的页面本地时间,写进 voice.js 供页面按词取节点。
// 页面是 t 的函数,t 是页面本地时间;词时间在音频文件里。两者靠剪辑单换算:
//   词在成片上 = 旁白片段 at + (词时间 - 旁白片段 start) / 旁白 speed
//   词在页面上 = 画面片段 start + (成片时间 - 画面片段 at) * 画面 speed
// 页面用 <script src="../voice.js"></script> 读 window.VOICE.shots[<data-shot>].words。
import { existsSync, readFileSync } from 'node:fs'
import { isCapabilityError, selectTts } from '@motionshot/capabilities'
import { readFilmMeta, VOICE_FILE, type Clip, type FilmDoc } from '@motionshot/protocol'
import { shortHash, type FilmWorkspace } from '../film-workspace.js'
import { clearHealth, healthKey, noteHealth, readHealth } from '../health.js'
import { done, fail, num, schema, str, tryRead, type ToolDefinition } from './shared.js'
import { parseVtt } from './subtitles.js'

/** 锚点表:页面读它,工具生成它;不要手改。建片时已有一份空表(见 protocol 的 VOICE_STUB) */
export { VOICE_FILE }

const round3 = (value: number): number => Math.round(value * 1000) / 1000

export interface VoiceWord {
  text: string
  /** 成片时间轴上的起止秒 */
  film: [number, number]
  /** 所属镜头页面本地时间上的起止秒;这一镜没有配对的画面片段时为 null */
  page: [number, number] | null
}

export interface VoiceShot {
  shot: string
  audio: { clip: string; src: string; at: number; start: number; end: number | null; speed: number }
  page: { clip: string; src: string; at: number; start: number; end: number | null; speed: number } | null
  /** 这一句旁白在成片上的起止秒 */
  film: [number, number]
  /** 同一段在页面本地时间上的起止秒 */
  pageSpan: [number, number] | null
  words: VoiceWord[]
}

export interface VoiceAnchors {
  /** 剪辑单与全部旁白逐词时间的指纹:变了就说明锚点表过期 */
  fingerprint: string
  shots: VoiceShot[]
  missing: Array<{ clip: string; reason: string }>
}

/** 画面片段与旁白片段按 data-shot 配对 */
export function pairOf(clips: Clip[], audio: Clip): Clip | null {
  return clips.find((clip) => clip.kind !== 'audio' && clip.shot === audio.shot) ?? null
}

export function computeVoiceAnchors(workspace: FilmWorkspace, film: FilmDoc): VoiceAnchors {
  const clips = film.tracks.flatMap((track) => track.clips)
  const voice = clips.filter((clip) => clip.kind === 'audio' && clip.shot).sort((a, b) => a.at - b.at)
  const missing: VoiceAnchors['missing'] = []
  const shots: VoiceShot[] = []
  const parts: string[] = []
  for (const audio of voice) {
    const vtt = audio.src.replace(/\.mp3$/, '.vtt')
    const path = workspace.path(vtt)
    if (vtt === audio.src || !existsSync(path)) {
      missing.push({ clip: audio.id, reason: `没有逐词时间:${vtt}` })
      continue
    }
    const body = readFileSync(path, 'utf8')
    const words = parseVtt(body)
    if (words.length === 0) {
      missing.push({ clip: audio.id, reason: `${vtt} 里没有可读的 cue` })
      continue
    }
    parts.push(vtt, body)
    const speed = audio.speed ?? 1
    const from = audio.start ?? 0
    const until = audio.end ?? Number.POSITIVE_INFINITY
    const page = pairOf(clips, audio)
    const pageSpeed = page?.speed ?? 1
    const pageStart = page?.start ?? 0
    const toFilm = (time: number): number => {
      const at = audio.at + (time - from) / speed
      // 片段裁剪掉的部分听不到:词时间夹在片段真正播出的范围里
      const audibleUntil = until === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : audio.at + (until - from) / speed
      return Math.min(Math.max(at, audio.at), audibleUntil)
    }
    const toPage = (filmTime: number): number => (page ? pageStart + (filmTime - page.at) * pageSpeed : 0)
    const placed: VoiceWord[] = words
      .filter((word) => word.end > from && word.start < until)
      .map((word) => {
        const filmSpan: [number, number] = [round3(toFilm(word.start)), round3(toFilm(word.end))]
        return {
          text: word.text,
          film: filmSpan,
          page: page ? ([round3(toPage(filmSpan[0])), round3(toPage(filmSpan[1]))] as [number, number]) : null,
        }
      })
    const last = words.at(-1)!.end
    const filmSpan: [number, number] = [round3(toFilm(from)), round3(toFilm(Math.min(until, last)))]
    shots.push({
      shot: audio.shot!,
      audio: { clip: audio.id, src: audio.src, at: audio.at, start: from, end: audio.end, speed },
      page: page ? { clip: page.id, src: page.src, at: page.at, start: pageStart, end: page.end, speed: pageSpeed } : null,
      film: filmSpan,
      pageSpan: page ? [round3(toPage(filmSpan[0])), round3(toPage(filmSpan[1]))] : null,
      words: placed,
    })
  }
  // 指纹只看会改变词时间的东西:旁白与配对画面片段的起止/偏移、逐词表、缺词条目。
  // 不拿整份 film.html 算:配乐/音效的音量与让路曲线、其它轨道的改动不该把锚点表判成过期
  const timing = shots.map((shot) => ({
    shot: shot.shot,
    audio: shot.audio,
    page: shot.page,
    film: shot.film,
    pageSpan: shot.pageSpan,
  }))
  return {
    fingerprint: shortHash('voice', JSON.stringify(timing), JSON.stringify(missing), ...parts),
    shots,
    missing,
  }
}

export function renderVoiceFile(anchors: VoiceAnchors): string {
  // shots 按镜头 id 索引:页面照指南写 VOICE.shots[<data-shot>].words 就能取到,不用自己 find
  const byShot: Record<string, VoiceShot> = {}
  for (const shot of anchors.shots) byShot[shot.shot] = shot
  const file = { fingerprint: anchors.fingerprint, shots: byShot, missing: anchors.missing }
  return `// 由 voice_cues 生成,不要手改:旁白每个词在成片时间轴与所属镜头页面本地时间上的起止秒\nwindow.VOICE = ${JSON.stringify(file, null, 2)};\n`
}

export function parseVoiceFile(body: string): VoiceAnchors | null {
  const from = body.indexOf('{')
  const until = body.lastIndexOf('}')
  if (from < 0 || until <= from) return null
  try {
    const data = JSON.parse(body.slice(from, until + 1)) as { fingerprint?: unknown; shots?: unknown; missing?: VoiceAnchors['missing'] }
    if (typeof data.fingerprint !== 'string' || !data.shots || typeof data.shots !== 'object') return null
    // 旧文件里 shots 是数组;统一成数组给过期检测用,条目缺 shot / words 的当作被手改坏了
    const raw = Array.isArray(data.shots) ? (data.shots as VoiceShot[]) : Object.values(data.shots as Record<string, VoiceShot>)
    const shots = raw.filter((shot) => typeof shot?.shot === 'string' && Array.isArray(shot.words))
    if (shots.length !== raw.length || shots.length === 0) return null
    return { fingerprint: data.fingerprint, shots, missing: Array.isArray(data.missing) ? data.missing : [] }
  } catch {
    return null
  }
}

/** 过期锚点表与现在的词时间差多少毫秒(取最大的一处);配不上镜头时返回 null */
export function anchorDriftMs(saved: VoiceAnchors, now: VoiceAnchors): number | null {
  const fresh = new Map(now.shots.map((shot) => [shot.shot, shot]))
  let worst = 0
  for (const shot of saved.shots) {
    const target = fresh.get(shot.shot)
    if (!target) return null
    shot.words.forEach((word, index) => {
      const next = target.words[index]
      if (!next) return
      worst = Math.max(worst, Math.abs(word.film[0] - next.film[0]) * 1000, Math.abs(word.film[1] - next.film[1]) * 1000)
    })
  }
  return Math.round(worst)
}

export const voiceTools: ToolDefinition[] = [
  {
    name: 'list_voices',
    readOnly: true,
    description:
      '列出旁白供应商与可选音色:name 和 id 一起给用户看,words=native 表示这个供应商自带逐词时间。换音色/供应商或用户问有哪些声音时先查这里,不要自己编音色 ID。同一个供应商查一次就够,不要用相同参数重复调用——结果不会变。只在片子第一句用 generate_voice 的 provider / voice 落下选择。',
    parameters: schema({
      provider: str('供应商:内置的 edge / openai / minimax / mimo / elevenlabs / volcengine,或配置里另起的入口 id;缺省当前片子的供应商'),
      search: str('按名字、ID 或标签过滤'),
      language: str('按语种过滤,如 zh、en'),
      limit: num('最多返回多少个,缺省 40'),
    }),
    async run(args, ctx) {
      const registry = ctx.capabilities.tts
      const meta = readFilmMeta(ctx.workspace.home)
      const provider = ((typeof args.provider === 'string' && args.provider.trim()) || meta.voiceProvider || registry.default).toLowerCase()
      const tts = selectTts(registry, provider)
      if (!tts.available) return fail(`旁白供应商不可用(${provider}):${tts.reason}`, undefined, { code: 'provider_unavailable' })
      // 健康表:哪家已经确认用不了(额度耗尽、密钥失效)。问的那家不发了,回执里带上全部记录,免得模型一家家试过去
      const table = readHealth(ctx.workspace)
      const health = Object.fromEntries(
        Object.entries(table)
          .filter(([key]) => key.startsWith('tts:'))
          .map(([key, entry]) => [key.slice(4), { code: entry.code, message: entry.message }]),
      )
      const sick = health[provider]
      if (sick) {
        const others = Object.keys(registry.providers).filter((id) => !health[id])
        return fail(`旁白供应商 ${provider} 已知不可用(${sick.code}):${sick.message}`, undefined, {
          code: 'provider_unavailable',
          retry_hint: others.length > 0 ? `换一家再查:${others.join('、')}` : '没有别的入口可用:继续做默片。',
        })
      }
      let voices
      try {
        voices = await tts.voices()
      } catch (error) {
        const noted = noteHealth(ctx.workspace, healthKey('tts', provider), error)
        if (noted) return fail(`${noted.message}(已记进健康表)`, undefined, { code: noted.code, retry_hint: '换一家供应商再查。' })
        return fail(error, undefined, { code: isCapabilityError(error) ? error.code : 'tool_error' })
      }
      clearHealth(ctx.workspace, healthKey('tts', provider))
      const search = typeof args.search === 'string' ? args.search.trim().toLowerCase() : ''
      const language = typeof args.language === 'string' ? args.language.trim().toLowerCase() : ''
      const limit = Math.min(100, Math.max(1, typeof args.limit === 'number' ? Math.round(args.limit) : 40))
      const matched = voices.filter((voice) => {
        if (language && !(voice.language ?? '').toLowerCase().includes(language)) return false
        if (!search) return true
        return `${voice.id} ${voice.name} ${voice.language ?? ''} ${(voice.tags ?? []).join(' ')}`.toLowerCase().includes(search)
      })
      return done({
        provider,
        default: registry.default,
        ...(Object.keys(health).length > 0 ? { health, note: `这些入口上次确认不可用,别再试:${Object.keys(health).join('、')}` } : {}),
        // 有哪些入口能换:同一个协议可能挂了多份(国内外站),别让模型以为只能在内置那几家之间选
        providers: Object.entries(registry.providers).map(([id, capability]) => ({ id, protocol: capability.protocol, label: registry.labels[id] ?? id })),
        total: voices.length,
        voices: matched.slice(0, limit).map((voice) => ({
          id: voice.id,
          name: voice.name,
          ...(voice.language ? { language: voice.language } : {}),
          ...(voice.gender ? { gender: voice.gender } : {}),
          words: voice.words,
          ...(voice.tags ? { tags: voice.tags } : {}),
        })),
        ...(matched.length > limit ? { note: `还有 ${matched.length - limit} 个没列出,用 search / language 收窄` } : {}),
        ...(voices.length === 0 ? { note: '这家没有内置音色列表,直接把账号里的音色 ID 传给 generate_voice' } : {}),
      })
    },
  },
  {
    name: 'voice_cues',
    description:
      '把旁白的逐词时间换算成画面能直接用的锚点:每个词在成片时间轴上的起止秒,以及它在所属镜头页面本地时间上的起止秒(已扣掉旁白片段的裁剪与变速,算上画面片段的起点)。结果写进 voice.js;不要自己估秒数,也不要手改这个文件。',
    parameters: schema({ shot: str('只看某一镜的逐词时间(镜头 id,即 data-shot);不给就只回每镜的摘要') }),
    async run(args, ctx) {
      const read = tryRead(ctx.workspace)
      if (!read) return fail('还没有剪辑单(先 put_film)')
      const anchors = computeVoiceAnchors(ctx.workspace, read.project.film)
      if (anchors.shots.length === 0) {
        const why = anchors.missing.length > 0 ? `\n${anchors.missing.map((item) => `- ${item.clip}:${item.reason}`).join('\n')}` : ''
        return fail(`剪辑单里没有带逐词时间的旁白,没有锚点可算${why}`)
      }
      ctx.workspace.write(VOICE_FILE, renderVoiceFile(anchors))
      const asked = typeof args.shot === 'string' ? args.shot.trim() : ''
      const rows = anchors.shots.map((shot) => ({
        shot: shot.shot,
        audio: shot.audio.clip,
        film: shot.film,
        page: shot.pageSpan,
        words: shot.words.length,
        first: shot.words[0]?.text ?? null,
        last: shot.words.at(-1)?.text ?? null,
      }))
      const detail = asked ? anchors.shots.filter((shot) => shot.shot === asked).map((shot) => ({ shot: shot.shot, words: shot.words })) : []
      return done({
        file: VOICE_FILE,
        fingerprint: anchors.fingerprint,
        shots: rows,
        ...(detail.length > 0 ? { detail } : {}),
        ...(anchors.missing.length > 0 ? { missing: anchors.missing } : {}),
        ...(anchors.shots.some((shot) => !shot.page) ? { note: '有的旁白没有配对的画面片段(同一个 data-shot),这些词没有页面本地时间' } : {}),
      })
    },
  },
]

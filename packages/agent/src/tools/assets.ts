// @motionshot/agent — 素材类工具:旁白、图片、配乐、音效。素材一律由工具写进 assets/。
import { existsSync } from 'node:fs'
import { isCapabilityError, selectTts, textSimilarity, type AudioRender, type AudioRequest } from '@motionshot/capabilities'
import { FILM_META_FILE, readFilmMeta } from '@motionshot/protocol'
import { MUSIC_MAX_SECONDS, MUSIC_MOODS, SFX_KINDS, SFX_SECONDS, INSTRUMENTS as MUSIC_INSTRUMENTS, isMusicMood, isSfxKind } from '@motionshot/render'
import { probe } from '@motionshot/review'
import { shortHash, type FilmWorkspace } from '../film-workspace.js'
import { modeOf, readScriptDoc } from '../script.js'
import { rememberVoice } from '../context.js'
import { clearHealth, healthKey, healthOf, noteHealth } from '../health.js'
import { done, fail, num, schema, stamp, str, text, tryRead, type ToolDefinition } from './shared.js'

/** 配乐速度的合理范围:太慢一小节拖过整段,太快音符糊成一片 */
const MUSIC_BPM_MIN = 30
const MUSIC_BPM_MAX = 240

/** 配乐的生成记录:check_film(aspect="cues") 靠它核对时间线声明的速度,不用从音频里猜 */
export interface MusicRecord {
  mood: string
  seconds: number
  provider: string
  bpm?: number
  key?: string
  /** 摇摆量 0–1:弱拍八分音符被推迟,正拍不动;check_film(aspect="cues") 靠它解释弱拍上的切点 */
  swing?: number
  at: string
}

const MUSIC_STATE = 'music.json'

export function rememberMusic(workspace: FilmWorkspace, ref: string, record: Omit<MusicRecord, 'at'>): void {
  const all = workspace.readJson<Record<string, MusicRecord>>(MUSIC_STATE, {})
  all[ref] = { ...record, at: new Date().toISOString() }
  workspace.writeJson(MUSIC_STATE, all)
}

export function musicRecordOf(workspace: FilmWorkspace, ref: string): MusicRecord | null {
  return workspace.readJson<Record<string, MusicRecord>>(MUSIC_STATE, {})[ref] ?? null
}

/**
 * 片子的画幅:素材检索与图片生成都按它要横图或竖图,别把竖图塞进横屏片子。
 * 剪辑单还没写时按默认舞台 16:9(ensureFilm 建的就是 1920×1080)。
 */
function filmAspect(workspace: FilmWorkspace): '9:16' | '16:9' {
  const film = tryRead(workspace)?.project.film
  return film && film.height > film.width ? '9:16' : '16:9'
}

/**
 * 语音回查的语种:没指定时按文案判断——汉字占多数才固定 zh,否则不传,让接口自己听。
 * 早先写死 zh,英文与多语言片的回查会把英文听成中文,相似度过不了 0.85,整句被判不一致。
 */
export function sttLanguageOf(text: string): string | undefined {
  const letters = text.match(/\p{L}/gu) ?? []
  if (letters.length === 0) return undefined
  const han = letters.filter((char) => /\p{Script=Han}/u.test(char)).length
  return han / letters.length >= 0.2 ? 'zh' : undefined
}

export const assetTools: ToolDefinition[] = [
  {
    name: 'generate_voice',
    description:
      '合成旁白并返回真实时长与逐词时间:words 是每个词的 { text, start, end }(在这段音频里的秒),同样的时间也写进同名 .vtt。文案驱动(script.md)按拍合成:传 beat(拍编号),文本取自 script.md 这一拍的「口播」,不要另传 text——改了文案先用 patch_script 改 script.md,再只重配改过口的拍。画面驱动没有逐拍口播:传 text 给要念的话(只在用户确实要旁白时用)。画面节点要按这些词时间取,不要自己估。同样的话、音色与供应商会命中缓存。全片用同一个音色:第一句给了 provider / voice 就记下来,之后不用再给。可用音色先用 list_voices 查,不要自己编 ID。旁白不可用时如实返回,继续做默片,不要向用户索要密钥。',
    parameters: schema({
      beat: str('文案驱动必填:script.md 里的拍编号(如 03);文本取自这一拍的口播'),
      text: str('要念的话;画面驱动传它;文案驱动不传(用 beat)'),
      provider: str('旁白入口 id(内置协议名或配置里另起的入口),可空;只能在片子第一句换,之后沿用'),
      voice: str('音色 ID,可空;只能在片子第一句换,之后沿用'),
      speed: num('语速 0.5-2'),
      language: str('语音回查的语种(如 zh / en),可空;第一句给了就沿用,缺省按文案判断'),
    }),
    async run(args, ctx) {
      const mode = modeOf(ctx.workspace)
      const beatId = typeof args.beat === 'string' ? args.beat.trim() : ''
      const askedText = typeof args.text === 'string' ? args.text.trim() : ''
      let speech: string
      let beat: string | undefined
      if (mode === 'script') {
        if (!beatId) return fail('这部片子是文案驱动:用 generate_voice(beat="03") 按拍合成,文本取自 script.md 这一拍的口播,不要传 text')
        const view = readScriptDoc(ctx.workspace, mode)
        if (!view.exists) return fail('还没有 script.md:先把逐拍文案写出来(文案确认后再合成旁白)')
        const found = view.doc.beats.find((item) => item.id === beatId)
        if (!found) return fail(`script.md 里没有第 ${beatId} 拍:拍编号清单在【当前状态】里,不要猜`)
        const say = found.fields.say?.trim() ?? ''
        if (!say) return fail(`script.md 第 ${beatId} 拍没有「口播」:先在 patch_script 里补上这一拍要念的话`)
        if (askedText && askedText.replace(/\s+/g, '') !== say.replace(/\s+/g, '')) {
          return fail(`text 与 script.md 第 ${beatId} 拍的口播不一致:文案驱动按拍合成,不要另传 text;要改这句话先用 patch_script 改 script.md 这一拍`)
        }
        speech = say
        beat = beatId
      } else {
        if (beatId) return fail('这部片子是画面驱动,没有逐拍口播:generate_voice 用 text 直接给要念的话')
        if (!askedText) return fail('画面驱动没有逐拍文案:generate_voice 需要 text(要念的话)')
        speech = askedText
      }
      const registry = ctx.capabilities.tts
      const meta = readFilmMeta(ctx.workspace.home)
      const askedProvider = typeof args.provider === 'string' ? args.provider.trim().toLowerCase() : ''
      const provider = askedProvider || meta.voiceProvider || registry.default
      const tts = selectTts(registry, provider)
      if (!tts.available) return fail(`旁白不可用(${provider}):${tts.reason}(继续做默片)`, undefined, { code: 'provider_unavailable' })
      // 健康表:这家上次已经确认用不了(额度耗尽、密钥失效),同批里后面的句子不必再发一次请求
      const health = healthKey('tts', provider)
      const sick = healthOf(ctx.workspace, health)
      if (sick) {
        return fail(`旁白供应商 ${provider} 已知不可用(${sick.code}):${sick.message}`, undefined, {
          code: 'provider_unavailable',
          retry_hint: '换一家:list_voices 看还有哪些入口可用。额度或配置恢复后这条记录会在第一次成功时自动清掉。',
        })
      }
      // 音色全片一致:换了供应商就不能沿用上一家的音色 ID
      const asked = typeof args.voice === 'string' ? args.voice.trim() : ''
      const stored = meta.voiceProvider && meta.voiceProvider !== provider ? undefined : meta.voice
      const voice = asked || stored
      const speed = typeof args.speed === 'number' ? args.speed : 1
      const askedLanguage = typeof args.language === 'string' ? args.language.trim().toLowerCase() : ''
      const language = askedLanguage || meta.voiceLanguage || sttLanguageOf(speech)
      let out: Awaited<ReturnType<typeof tts.synthesize>>
      try {
        out = await tts.synthesize({ text: speech, ...(voice ? { voice } : {}), speed })
      } catch (error) {
        const noted = noteHealth(ctx.workspace, health, error)
        if (noted) {
          return fail(`${noted.message}(已记进健康表:同批里后面的句子不必再试这家)`, undefined, {
            code: noted.code,
            retry_hint: '换一家供应商:list_voices 看还有哪些入口可用;继续做默片也可以。',
          })
        }
        return fail(error, undefined, { code: isCapabilityError(error) ? error.code : 'tool_error', retry_hint: '偶发失败:可以原样重试一次。' })
      }
      clearHealth(ctx.workspace, health)
      // 供应商的默认音色也要落进片子:否则工作区默认音色一变,同一部片子的前后句就不是同一个声音了
      const spoken = out.voice ?? voice
      if (provider !== meta.voiceProvider || (spoken && spoken !== meta.voice) || (askedLanguage && askedLanguage !== meta.voiceLanguage)) {
        const next = { ...meta, voiceProvider: provider }
        if (spoken) next.voice = spoken
        else delete next.voice
        if (askedLanguage) next.voiceLanguage = askedLanguage
        ctx.workspace.write(FILM_META_FILE, `${JSON.stringify(next, null, 2)}\n`)
      }
      const key = shortHash('voice', tts.provider, spoken ?? '', String(speed), speech)
      const { ref, created } = ctx.workspace.writeAsset(out.bytes, 'mp3', key)
      const vtt = ref.replace(/\.mp3$/, '.vtt')
      const vttPath = ctx.workspace.path(vtt)
      const duration = (await probe(ctx.workspace.path(ref))).duration
      // 语音回查:核对文案;TTS 没给词时间(OpenAI 兼容的语音接口就不给)时,用回查听到的词时间兜底
      let check: Record<string, unknown> | null = null
      let heardWords: Array<{ text: string; start: number; end: number }> = []
      const needWords = !out.words?.length && !existsSync(vttPath)
      if ((created || needWords) && ctx.capabilities.stt?.available) {
        const heard = await ctx.capabilities.stt.transcribe(out, language)
        check = { ratio: Math.round(textSimilarity(speech, heard.text) * 1000) / 1000, heard: heard.text }
        if ((check.ratio as number) < 0.85) {
          // 回查不一致:不采用这份音频的结果,让 agent 改文案或重试
          return { result: { ok: false, error: `语音回查不一致(${check.ratio}):听到的是「${heard.text}」`, ref, duration, check }, images: [] }
        }
        heardWords = heard.words ?? []
      }
      const words = out.words?.length ? out.words : heardWords
      if (words.length > 0 && (created || !existsSync(vttPath))) {
        const lines = ['WEBVTT', '', ...words.map((word) => `${stamp(word.start)} --> ${stamp(word.end)}\n${word.text}\n`)]
        ctx.workspace.write(vtt, lines.join('\n'))
      }
      // 事实落盘:上下文被折叠后靠这份索引知道"这段旁白已经生成过、时长多少",不会整段重做
      rememberVoice(ctx.workspace, { ref, text: speech, duration: Math.round(duration * 1000) / 1000, ...(beat ? { beat } : {}), ...(spoken ? { voice: spoken } : {}), provider })
      return done({
        ...(beat ? { beat } : {}),
        ref,
        duration: Math.round(duration * 1000) / 1000,
        words: words.map((word) => ({ text: word.text, start: Math.round(word.start * 1000) / 1000, end: Math.round(word.end * 1000) / 1000 })),
        vtt: words.length > 0 ? vtt : null,
        cached: !created,
        provider,
        voice: spoken ?? null,
        ...(check ? { check } : {}),
      })
    },
  },
  {
    name: 'get_media',
    description:
      '取一份素材进 assets/:kind=image 时 query 用素材检索(带许可)、prompt 用图片生成;kind=video 时只能用 query 检索实拍视频,传 prompt 会明确报错(视频没有生成能力)。按片子的画幅找横屏或竖屏。返回片子内路径、尺寸与许可;视频还回素材时长(秒),在剪辑单里写成 kind="video" 的片段,只用其中一段就在 start / end 里写取用区间,不要超过素材时长。能力不可用时返回明确原因,继续用代码画面,不要卡住。',
    parameters: schema({
      kind: str('image / video', { enum: ['image', 'video'] }),
      query: str('素材检索词'),
      prompt: str('图片生成的提示词;只 kind=image 能用'),
    }, ['kind']),
    async run(args, ctx) {
      const { capabilities, workspace } = ctx
      const kind = args.kind === 'video' ? 'video' : 'image'
      const query = typeof args.query === 'string' ? args.query : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt : ''
      // 视频没有生成能力:静默忽略 prompt 会让模型以为拿到的是生成的视频
      if (kind === 'video' && prompt) return fail('get_media(kind=video) 只能检索实拍视频,没有生成能力:去掉 prompt,或改用 kind=image 生成图片')
      try {
        if (query) {
          const stock = capabilities.stock
          if (!stock.available) return fail(`素材检索不可用:${stock.reason}`)
          const [candidate] = await stock.search(query, { kind, count: 1, aspect: filmAspect(workspace) })
          if (!candidate) return fail(`素材检索没有结果:${query}`)
          const media = await stock.fetch(candidate)
          const ext = kind === 'video' ? (media.mime.includes('webm') ? 'webm' : 'mp4') : media.mime.includes('jpeg') ? 'jpg' : 'png'
          // 缓存键带 kind:图和视频在 Pexels 各有自己的 id,不带 kind 会把同一串数字串成同一条素材
          const { ref } = workspace.writeAsset(media.bytes, ext, kind === 'video' ? shortHash('stock', 'video', candidate.id) : shortHash('stock', candidate.id))
          workspace.addCredit({ file: ref, source: 'pexels', license: candidate.license, author: candidate.author, url: candidate.pageUrl })
          return done({
            ref,
            width: candidate.width,
            height: candidate.height,
            ...(kind === 'video' ? { duration: candidate.duration ?? null } : {}),
            license: candidate.license,
            author: candidate.author,
            pageUrl: candidate.pageUrl,
          })
        }
        if (prompt) {
          const image = capabilities.image
          if (!image.available) return fail(`图片生成不可用:${image.reason}`)
          const media = await image.generate(prompt, { aspect: filmAspect(workspace) })
          const { ref } = workspace.writeAsset(media.bytes, 'png')
          workspace.addCredit({ file: ref, source: 'image-generation', license: 'generated' })
          return done({ ref, license: 'generated' })
        }
      } catch (error) {
        return fail(error)
      }
      return fail(kind === 'video' ? 'get_media(kind=video) 需要 query(素材检索)' : '要么给 query(素材检索),要么给 prompt(图片生成)')
    },
  },
  {
    name: 'make_audio',
    description:
      `生成或取回音频并写进 assets/(自动登记许可):` +
      `kind=music 渲染配乐(必填 mood/seconds,最长 ${MUSIC_MAX_SECONDS}s,超 2 分钟压 flac;可用 bpm/sections/parts/swing/humanize/notes/prompt/provider/seed;外部来源需点名 provider);` +
      `kind=sfx 合成或生成音效(代码合成给 variant:${SFX_KINDS.map((k) => `${k}(${SFX_SECONDS[k]}s)`).join('/')},外部来源给 prompt,可带 provider/seed;选型细则见 guide:audio);` +
      `kind=fetch 按 find_audio 的候选取回现成音频(必填 provider/id)。按 kind 严格校验参数,混传会报 invalid_args。`,
    parameters: schema(
      {
        kind: str('music / sfx / fetch', { enum: ['music', 'sfx', 'fetch'] }),
        provider: str('音频来源 ID(fetch 必填,用 find_audio 的 source;music/sfx 可空,外部来源需点名)'),
        id: str('fetch 必填:find_audio 的候选 id'),
        mood: str('music 必填:情绪', { enum: MUSIC_MOODS.map((mood) => mood.id) }),
        seconds: num('music 必填:时长(秒)'),
        bpm: num(`music:速度(${MUSIC_BPM_MIN}–${MUSIC_BPM_MAX} BPM),卡拍时显式给`),
        sections: { type: 'array', items: { type: 'object' }, description: 'music:段落能量 [{ at, energy }],energy 0–1' },
        parts: { type: 'array', items: { type: 'string' }, description: `music:编制声部(${MUSIC_INSTRUMENTS.join('/')})` },
        swing: num('music:摇摆量 0–1(仅推迟弱拍八分音符,正拍不动)'),
        humanize: num('music:人性化强度 0–1(缺省 0.5,0 为机械)'),
        notes: { type: 'array', items: { type: 'object' }, description: 'music:直接写乐谱 [{ t, dur, pitch, vel?, pan?, instrument }]' },
        variant: str('sfx:代码合成音效种类', { enum: SFX_KINDS }),
        prompt: str('music/sfx:给外部生成式服务的提示词,本地合成忽略'),
        seed: num('music/sfx:随机种子(换种子得另一版变体)'),
      },
      ['kind'],
    ),
    async run(args, ctx) {
      const kind = typeof args.kind === 'string' ? args.kind : ''
      const ALLOWED: Record<string, readonly string[]> = {
        music: ['kind', 'mood', 'seconds', 'bpm', 'provider', 'prompt', 'sections', 'parts', 'swing', 'humanize', 'notes', 'seed'],
        sfx: ['kind', 'variant', 'prompt', 'provider', 'seed'],
        fetch: ['kind', 'provider', 'id'],
      }
      const allowed = ALLOWED[kind]
      if (!allowed) return fail('kind 只能是:music / sfx / fetch', undefined, { code: 'invalid_args' })
      const wrongKeys = Object.keys(args).filter((key) => args[key] !== undefined && args[key] !== null && !allowed.includes(key))
      if (wrongKeys.length > 0) {
        return fail(`make_audio(kind=${kind}) 不接受这些参数:${wrongKeys.join('、')}。可用参数:${allowed.join(' / ')}`, undefined, {
          code: 'invalid_args',
          retry_hint: `kind=${kind} 可用参数:${allowed.join(', ')}`,
        })
      }

      const audio = ctx.capabilities.audio
      if (kind === 'fetch') {
        const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        if (!provider || !id) return fail('make_audio(kind=fetch) 必须同时给 provider(find_audio 的 source) 与 id', undefined, { code: 'invalid_args' })
        let rendered: AudioRender
        try {
          rendered = await audio.fetch(id, provider)
        } catch (error) {
          return fail(error)
        }
        const key = shortHash('audio', provider, id, rendered.provider)
        const { ref } = ctx.workspace.writeAsset(rendered.bytes, rendered.ext, key)
        for (const credit of rendered.credits) ctx.workspace.addCredit({ file: ref, source: credit.source, license: credit.license, ...(credit.url ? { url: credit.url } : {}) })
        return done({ ref, provider: rendered.provider, ...(rendered.seconds !== undefined ? { seconds: rendered.seconds } : {}) })
      }

      if (kind === 'sfx') {
        if (!audio.available) return fail(`音效不可用:${audio.reason ?? '没有可用来源'}(继续用代码画面出片)`)
        const variant = typeof args.variant === 'string' ? args.variant : ''
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
        if (variant && !isSfxKind(variant)) return fail(`variant 只能是:${SFX_KINDS.join(' / ')}`, undefined, { code: 'invalid_args' })
        if (!variant && !prompt) return fail('make_audio(kind=sfx) 需要给 variant(代码合成)或 prompt(外部来源)', undefined, { code: 'invalid_args' })
        const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
        const seed = typeof args.seed === 'number' ? args.seed : 0
        let rendered: AudioRender
        try {
          rendered = await audio.generate({
            kind: 'sfx',
            ...(variant ? { variant } : {}),
            ...(prompt ? { prompt } : {}),
            seed,
          }, provider || undefined)
        } catch (error) {
          return fail(error)
        }
        const key = shortHash('sfx', variant || prompt, String(seed), rendered.provider)
        const { ref } = ctx.workspace.writeAsset(rendered.bytes, rendered.ext, key)
        for (const credit of rendered.credits) ctx.workspace.addCredit({ file: ref, source: credit.source, license: credit.license, ...(credit.url ? { url: credit.url } : {}) })
        const seconds = rendered.seconds ?? (variant && isSfxKind(variant) ? SFX_SECONDS[variant] : undefined)
        return done({
          ref,
          ...(seconds !== undefined ? { seconds } : {}),
          ...(rendered.fallback ? { fallback: rendered.fallback } : {}),
        })
      }

      // kind === 'music'
      if (!audio.available) return fail(`配乐不可用:${audio.reason ?? '没有可用来源'}(继续用代码画面出片,不要向用户要密钥)`)
      const mood = typeof args.mood === 'string' ? args.mood : ''
      if (!mood) return fail('make_audio(kind=music) 缺必填参数 mood', undefined, { code: 'invalid_args' })
      if (!isMusicMood(mood)) return fail(`mood 只能是:${MUSIC_MOODS.map((item) => item.id).join(' / ')}`, undefined, { code: 'invalid_args' })
      if (args.seconds === undefined || args.seconds === null) return fail('make_audio(kind=music) 缺必填参数 seconds', undefined, { code: 'invalid_args' })
      const seconds = Number(args.seconds)
      if (!(seconds > 0)) return fail('seconds 必须大于 0')
      if (seconds > MUSIC_MAX_SECONDS) return fail(`一段配乐最多 ${MUSIC_MAX_SECONDS} 秒:长片按制作段落生成,每段一段`)
      // 速度显式给才生效:给了就校验范围,不给就用情绪的固定速度
      const bpm = args.bpm === undefined || args.bpm === null ? null : Number(args.bpm)
      if (bpm !== null && !(Number.isFinite(bpm) && bpm >= MUSIC_BPM_MIN && bpm <= MUSIC_BPM_MAX)) {
        return fail(`bpm 要在 ${MUSIC_BPM_MIN}–${MUSIC_BPM_MAX} 之间(每分钟拍数)`)
      }
      const parts = Array.isArray(args.parts) ? (args.parts as unknown[]).filter((part): part is string => typeof part === 'string') : []
      const wrongParts = parts.filter((part) => !(MUSIC_INSTRUMENTS as string[]).includes(part))
      if (wrongParts.length > 0) return fail(`parts 里的声部不存在:${wrongParts.join(' / ')}(可用:${MUSIC_INSTRUMENTS.join(' / ')})`)
      const swing = args.swing === undefined || args.swing === null ? null : Number(args.swing)
      if (swing !== null && !(Number.isFinite(swing) && swing >= 0 && swing <= 1)) return fail('swing 要在 0–1 之间')
      const humanize = args.humanize === undefined || args.humanize === null ? null : Number(args.humanize)
      if (humanize !== null && !(Number.isFinite(humanize) && humanize >= 0 && humanize <= 1)) return fail('humanize 要在 0–1 之间')
      const sections = Array.isArray(args.sections)
        ? (args.sections as unknown[])
            .map((raw) => ({ at: Number((raw as { at?: unknown })?.at), energy: Number((raw as { energy?: unknown })?.energy) }))
            .filter((section) => Number.isFinite(section.at) && Number.isFinite(section.energy))
        : []
      const request: AudioRequest = {
        kind: 'music',
        mood,
        seconds,
        ...(bpm !== null ? { bpm } : {}),
        ...(typeof args.prompt === 'string' && args.prompt.trim() ? { prompt: args.prompt.trim() } : {}),
        ...(sections.length > 0 ? { sections } : {}),
        ...(parts.length > 0 ? { parts } : {}),
        ...(swing !== null ? { swing } : {}),
        ...(humanize !== null ? { humanize } : {}),
        ...(Array.isArray(args.notes) ? { notes: args.notes as unknown[] } : {}),
        ...(typeof args.seed === 'number' ? { seed: args.seed } : {}),
      }
      const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
      let rendered: AudioRender
      try {
        rendered = await audio.generate(request, provider || undefined)
      } catch (error) {
        return fail(error)
      }
      const key = shortHash('music', JSON.stringify(request), rendered.provider)
      const { ref } = ctx.workspace.writeAsset(rendered.bytes, rendered.ext, key)
      for (const credit of rendered.credits) ctx.workspace.addCredit({ file: ref, source: credit.source, license: credit.license, ...(credit.url ? { url: credit.url } : {}) })
      // 记下这段配乐实际的速度:check_film(aspect="cues") 用它核对时间线的拍点
      rememberMusic(ctx.workspace, ref, {
        mood,
        seconds,
        provider: rendered.provider,
        ...(rendered.meta?.bpm !== undefined ? { bpm: rendered.meta.bpm } : {}),
        ...(rendered.meta?.key ? { key: rendered.meta.key } : {}),
        ...(rendered.meta?.swing ? { swing: rendered.meta.swing } : {}),
      })
      return done({
        ref,
        provider: rendered.provider,
        ...(rendered.meta?.bpm !== undefined ? { bpm: rendered.meta.bpm } : {}),
        ...(rendered.meta?.key ? { key: rendered.meta.key } : {}),
        ...(rendered.meta?.sections ? { sections: rendered.meta.sections } : {}),
        ...(rendered.meta?.notes !== undefined ? { notes: rendered.meta.notes } : {}),
        ...(rendered.meta?.parts ? { parts: rendered.meta.parts } : {}),
        ...(rendered.meta?.swing ? { swing: rendered.meta.swing } : {}),
        ...(rendered.meta?.synthesized?.length ? { synthesized: rendered.meta.synthesized, note: `采样包里没有 ${rendered.meta.synthesized.join(' / ')},这些声部是代码合成的` } : {}),
        ...(rendered.fallback ? { fallback: rendered.fallback } : {}),
      })
    },
  },
  {
    name: 'find_audio',
    readOnly: true,
    description:
      '检索现成的音乐/音效(Freesound、Jamendo 等):返回时长、标签、许可与试听地址。选定后用 make_audio(kind="fetch", provider, id) 取回。生成式来源不在这里,直接用 make_audio(kind="music"|"sfx")。',
    parameters: schema({
      query: str('关键词:情绪、乐器、场景,如 "rain ambience"、"lofi piano"'),
      kind: str('music / sfx,缺省 sfx', { enum: ['music', 'sfx'] }),
      provider: str('来源 ID,可空;可用值见 get_workspace 的 capabilities.audio.providers'),
      limit: num('最多几条,缺省 8'),
    }, ['query']),
    async run(args, ctx) {
      const audio = ctx.capabilities.audio
      const kind = args.kind === 'music' ? 'music' : 'sfx'
      if (audio.list(kind, 'search').filter((source) => source.available).length === 0) {
        return fail(`没有可用的${kind === 'music' ? '音乐' : '音效'}检索来源(配 MOTIONSHOT_FREESOUND_KEY 或 MOTIONSHOT_JAMENDO_KEY)`)
      }
      const query = text(args, 'query')
      const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
      let candidates
      try {
        candidates = await audio.search({ kind, query, ...(typeof args.limit === 'number' ? { limit: args.limit } : {}) }, provider || undefined)
      } catch (error) {
        return fail(error)
      }
      return done({ kind, source: candidates[0]?.source ?? provider, candidates })
    },
  },
]

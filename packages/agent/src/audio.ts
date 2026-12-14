// @motionshot/agent — 音频来源适配器:把本地的合成/采样与外部服务包成统一的 AudioSource。
// 选择与降级在 capabilities 的注册表里,这里只负责"某一种来源怎么生成"。
import type { AudioRender, AudioRequest, AudioSource } from '@motionshot/capabilities'
import {
  INSTRUMENTS, MUSIC_MAX_SECONDS, MUSIC_MOODS, SFX_KINDS, SFX_SECONDS, buildScore, encodeAudio, isInstrument, isMusicMood, isSfxKind,
  musicService, parseNotes, readPack, renderSampler, renderService, renderSynth, scoreFromNotes, synthSfx,
  type Instrument, type Score, type SfxKind,
} from '@motionshot/render'

const scoreOf = (request: AudioRequest): Score => {
  if (!request.mood || !isMusicMood(request.mood)) throw new Error(`mood 只能是:${MUSIC_MOODS.map((mood) => mood.id).join(' / ')}`)
  const seconds = Number(request.seconds)
  if (!(seconds > 0)) throw new Error('seconds 必须大于 0')
  if (seconds > MUSIC_MAX_SECONDS) throw new Error(`一段配乐最多 ${MUSIC_MAX_SECONDS} 秒:更长的片子按制作段落生成`)
  const bpm = request.bpm && request.bpm > 0 ? request.bpm : MUSIC_MOODS.find((mood) => mood.id === request.mood)!.bpm
  // 直接写乐谱:只校验,不再生成任何音符
  if (request.notes !== undefined) {
    const parsed = parseNotes(request.notes, seconds)
    if (parsed.issues.length > 0) throw new Error(`乐谱不合规:${parsed.issues[0]}\n${parsed.issues.join('\n')}`)
    return scoreFromNotes({ notes: parsed.notes, seconds, bpm, mood: request.mood, ...(request.seed !== undefined ? { seed: request.seed } : {}) })
  }
  const parts = (request.parts ?? []).filter((part): part is Instrument => isInstrument(part))
  if (request.parts && parts.length !== request.parts.length) {
    const wrong = request.parts.filter((part) => !isInstrument(part))
    throw new Error(`parts 里的声部不存在:${wrong.join(' / ')}(可用:${INSTRUMENTS.join(' / ')})`)
  }
  return buildScore({
    mood: request.mood,
    seconds,
    bpm,
    ...(request.sections?.length ? { sections: request.sections } : {}),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
    ...(parts.length > 0 ? { parts } : {}),
    ...(request.swing !== undefined ? { swing: request.swing } : {}),
    ...(request.humanize !== undefined ? { humanize: request.humanize } : {}),
  })
}

const sfxOf = (request: AudioRequest): SfxKind => {
  const kind = request.variant
  if (!kind || !isSfxKind(kind)) throw new Error(`音效种类只能是:${SFX_KINDS.join(' / ')}`)
  return kind
}

const metaOf = (score: Score, extra: Partial<NonNullable<AudioRender['meta']>> = {}): AudioRender['meta'] => ({
  bpm: score.bpm,
  key: score.key,
  sections: score.sections,
  notes: score.notes.length,
  parts: score.parts,
  swing: score.swing,
  ...extra,
})

/** 长配乐压成 flac:无损,体积只有 wav 的三分之一左右 */
const finalize = (bytes: Uint8Array, score: Score): { bytes: Uint8Array; ext: AudioRender['ext'] } =>
  score.seconds >= 120 ? { bytes: encodeAudio(bytes, 'flac'), ext: 'flac' } : { bytes, ext: 'wav' }

const extOf = (contentType: string): AudioRender['ext'] =>
  /mpeg|mp3/.test(contentType) ? 'mp3' : /flac/.test(contentType) ? 'flac' : /mp4|m4a/.test(contentType) ? 'm4a' : 'wav'

/** 代码合成:音乐与音效都能出,永远可用 */
const synthSource: AudioSource = {
  id: 'synth',
  name: '代码合成',
  kinds: ['music', 'sfx'],
  modes: ['generate'],
  cost: 'free',
  license: '项目内合成,无第三方素材',
  available: true,
  maxSeconds: MUSIC_MAX_SECONDS,
  async generate(request) {
    if (request.kind === 'sfx') {
      const kind = sfxOf(request)
      return {
        provider: 'synth',
        bytes: synthSfx(kind, { seed: request.seed ?? 0 }),
        ext: 'wav',
        seconds: SFX_SECONDS[kind],
        credits: [],
      }
    }
    const score = scoreOf(request)
    const { bytes, ext } = finalize(renderSynth(score), score)
    return { provider: 'synth', bytes, ext, seconds: score.seconds, credits: [], meta: metaOf(score) }
  },
}

/** 采样音色库:用真实乐器采样演奏同一份乐谱;没有采样包就明确不可用 */
export function samplerSource(env: NodeJS.ProcessEnv = process.env): AudioSource {
  const pack = readPack(env)
  return {
    id: 'sampler',
    name: '采样音色库',
    kinds: ['music'],
    modes: ['generate'],
    cost: 'free',
    license: pack?.license ?? '未配置',
    available: pack !== null,
    ...(pack ? {} : { reason: '没有采样包(MOTIONSHOT_SAMPLE_PACK)' }),
    maxSeconds: MUSIC_MAX_SECONDS,
    async generate(request) {
      const score = scoreOf(request)
      const played = renderSampler(score, env)
      const { bytes, ext } = finalize(played.bytes, score)
      return {
        provider: 'sampler',
        bytes,
        ext,
        seconds: score.seconds,
        credits: [{ source: `采样包:${played.credits.name}`, license: played.credits.license, url: played.credits.url }],
        // 包里没有的声部是代码合成的:如实报出来,别让人以为全是采样
        meta: metaOf(score, played.synthesized.length > 0 ? { synthesized: played.synthesized } : {}),
      }
    },
  }
}

/** 外部配乐服务:按乐谱(可带 prompt)POST 过去,拿回音频;付费,只点名使用 */
export function serviceSource(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof globalThis.fetch): AudioSource {
  const service = musicService(env)
  return {
    id: 'service',
    name: '外部配乐服务',
    kinds: ['music'],
    modes: ['generate'],
    cost: 'paid',
    license: '按服务条款',
    available: service !== null,
    ...(service ? {} : { reason: '没有配置 MOTIONSHOT_MUSIC_URL' }),
    maxSeconds: MUSIC_MAX_SECONDS,
    async generate(request) {
      const score = scoreOf(request)
      const served = await renderService(score, {
        env,
        ...(request.prompt ? { prompt: request.prompt } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
      })
      return {
        provider: 'service',
        bytes: served.bytes,
        ext: extOf(served.contentType),
        seconds: score.seconds,
        credits: [{ source: '配乐服务', license: '按服务条款', url: service?.url ?? '' }],
        meta: metaOf(score),
      }
    },
  }
}

/** 装配所有来源;数组顺序就是自动模式的优先顺序(采样 → 合成),付费来源不自动参与 */
export function audioSources(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof globalThis.fetch): AudioSource[] {
  return [samplerSource(env), synthSource, serviceSource(env, fetchImpl)]
}

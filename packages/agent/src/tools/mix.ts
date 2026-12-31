// @motionshot/agent — 混音工具:按旁白给配乐让路,并报出旁白比画面长的镜头。
// 让路写进剪辑单的 volume 覆盖:手改可见可改,渲染时由 OpenFilm 按曲线调音量。
// 压低量按目标信噪比算:先量旁白与配乐的实际电平,再决定压多少,而不是固定压到 0.4 倍。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { clipLength, type Clip, type FilmDoc } from '@motionshot/protocol'
import { duckCurve, duckRegions } from '@motionshot/render'
import { measureSegmentLoudness, probe } from '@motionshot/review'
import { commitFilm, done, fail, num, schema, tryRead, type ToolDefinition } from './shared.js'

/** 旁白段内,人声至少要比配乐高这么多 dB(缺省目标) */
// 体检的下限是 12 dB:旁白段内逐段量、配乐起伏与片段音量都算进去,比整段中位数口径低 2–3 dB,留 4 dB 余量
export const DEFAULT_VOICE_OVER_MUSIC_DB = 16
/** 压低量有下限:再响的配乐也不能压到听不见,压到底还差得多就该重新生成配乐 */
const MIN_DEPTH = 0.02

/** 片段在成片时间轴上的起止与时长;start/end 为 null(整段素材)时量素材自己的时长 */
async function spanOf(dir: string, clip: Clip): Promise<{ from: number; until: number; length: number } | null> {
  const speed = clip.speed ?? 1
  if (!(speed > 0)) return null
  let length = clipLength(clip)
  if (length === null) {
    if (!existsSync(join(dir, clip.src))) return null
    try {
      const info = await probe(join(dir, clip.src))
      length = Math.max(0, (clip.end ?? info.duration) - (clip.start ?? 0))
    } catch {
      return null
    }
  }
  if (!(length > 0)) return null
  return { from: clip.at, until: clip.at + length / speed, length: length / speed }
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000
const round1 = (value: number): number => Math.round(value * 10) / 10
const toDb = (gain: number): number => 20 * Math.log10(Math.max(gain, 1e-6))

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

export const mixTools: ToolDefinition[] = [
  {
    name: 'mix_audio',
    description:
      '按旁白给配乐让路:先量旁白与配乐的实际电平,再按目标信噪比(缺省旁白段内人声比配乐高 16 dB)算出每段配乐要压到多少,写进剪辑单的 volume 覆盖(打开 film.html 就能看到,也能手改;用户手改过或锁定的片段不动)。配乐本身太响、压到底也够不着时会报出来,这时要重新生成配乐或给配乐片段加静态 volume。同时报出旁白比画面长的镜头。排好剪辑单、配好旁白之后调一次。',
    parameters: schema({
      clips: { type: 'array', items: { type: 'string' }, description: '要压低的配乐片段 id;缺省:所有没标 data-shot、时长超过 4 秒的音频片段(短的是音效,不压)' },
      targetDb: num(`旁白段内人声比配乐高多少 dB;缺省 ${DEFAULT_VOICE_OVER_MUSIC_DB}`),
      depth: num('不用目标信噪比,直接压到多少倍音量(0–1);一般别用,留给手调'),
      lead: num('比人声早多少秒开始压;缺省 0.15'),
      attack: num('压下去用多少秒;缺省 0.25'),
      release: num('人声结束后多少秒放回来;缺省 0.6'),
    }),
    async run(args, ctx) {
      const { workspace } = ctx
      const read = tryRead(workspace)
      if (!read) return fail('还没有剪辑单(先 put_film)')
      const targetDb = typeof args.targetDb === 'number' ? args.targetDb : DEFAULT_VOICE_OVER_MUSIC_DB
      const fixedDepth = typeof args.depth === 'number' ? args.depth : null
      const lead = typeof args.lead === 'number' ? args.lead : 0.15
      const attack = typeof args.attack === 'number' ? args.attack : 0.25
      const release = typeof args.release === 'number' ? args.release : 0.6
      if (fixedDepth !== null && !(fixedDepth > 0 && fixedDepth <= 1)) return fail('depth 要是 0–1 之间的音量倍数')
      if ([lead, attack, release].some((value) => value < 0)) return fail('lead、attack、release 不能是负数')

      const doc: FilmDoc = structuredClone(read.project.film)
      const clips = doc.tracks.flatMap((track) => track.clips)
      const audio = clips.filter((clip) => clip.kind === 'audio')
      const spans = new Map<string, { from: number; until: number; length: number }>()
      for (const clip of audio) {
        const span = await spanOf(workspace.home, clip)
        if (span) spans.set(clip.id, span)
      }
      const voiceSpans = audio
        .filter((clip) => clip.shot)
        .map((clip) => spans.get(clip.id))
        .filter((item): item is { from: number; until: number; length: number } => item !== undefined)
      if (voiceSpans.length === 0) return done({ ducked: [], skipped: [], voiceSpans: 0, narrationOverruns: [], note: '剪辑单里没有旁白,不用让路' })
      const regions = duckRegions(voiceSpans, lead, attack, release)

      // 量电平:旁白取中位数,配乐逐段看
      const levels = new Map<string, number>()
      for (const clip of audio) {
        const span = spans.get(clip.id)
        if (!span) continue
        const level = await measureSegmentLoudness(join(workspace.home, clip.src), clip.start ?? 0, span.length)
        if (level !== null) levels.set(clip.id, level + toDb(clip.volume ?? 1))
      }
      const voiceLevel = median(audio.filter((clip) => clip.shot && levels.has(clip.id)).map((clip) => levels.get(clip.id)!))

      const asked = Array.isArray(args.clips) ? (args.clips as unknown[]).filter((id): id is string => typeof id === 'string') : null
      const human = workspace.overrides()
      const ducked: Array<Record<string, unknown>> = []
      const skipped: Array<Record<string, unknown>> = []
      const tooLoud: Array<Record<string, unknown>> = []
      for (const clip of audio) {
        if (clip.shot) continue
        const span = spans.get(clip.id)
        const length = span?.length ?? null
        const isMusic = asked ? asked.includes(clip.id) : length !== null && length > 4
        if (!isMusic) continue
        if (human[clip.id]) {
          skipped.push({ clip: clip.id, reason: '用户手改过这个片段,让路不覆盖它' })
          continue
        }
        if (clip.overrides.some((entry) => entry.lock === true)) {
          skipped.push({ clip: clip.id, reason: '这个片段被锁定,让路不改它' })
          continue
        }
        // 静态 volume 不是障碍:渲染器把片段的 volume 与让路曲线相乘(OpenFilm 的 volume= 与 fadeFilter 的 levels),
        // 所以曲线照写,静态 volume 作为基准保留——不加区分地跳过,只会让 agent 白跑一轮去删它自己刚加的 volume
        const baseVolume = clip.volume ?? 1
        // 目标信噪比 → 这段配乐要压到多少倍
        let depth: number
        let gap: number | null = null
        if (fixedDepth !== null) depth = fixedDepth
        else {
          const musicLevel = levels.get(clip.id)
          if (musicLevel === undefined || voiceLevel === null) depth = 0.4
          else {
            gap = round1(voiceLevel - musicLevel)
            const need = targetDb - gap
            depth = Math.min(1, Math.max(MIN_DEPTH, 10 ** (-need / 20)))
            if (need > -toDb(MIN_DEPTH)) {
              tooLoud.push({ clip: clip.id, voiceOverMusicDb: gap, targetDb, note: '配乐本身太响,压到底也够不着:重新生成配乐(换 mood 或降低 sections 能量),或给它加静态 volume' })
            }
          }
        }
        const where = span
        if (!where) {
          skipped.push({ clip: clip.id, reason: '片段时长未知,算不出曲线' })
          continue
        }
        const points = duckCurve(clip, regions, depth, attack, release)
        if (points.length > 1000) return fail(`片段 ${clip.id} 的让路曲线有 ${points.length} 个点,超过 1000 个:把旁白并成更少的片段,或调小 lead、attack、release`)
        const entry = clip.overrides.find((item) => item.volume !== undefined) ?? clip.overrides[0]
        if (entry) entry.volume = points
        else clip.overrides.push({ volume: points })
        ducked.push({
          clip: clip.id,
          points: points.length,
          seconds: [round3(where.from), round3(where.until)],
          ...(gap !== null ? { voiceOverMusicDb: gap, targetDb } : {}),
          depth: round3(depth),
          ...(baseVolume !== 1 ? { baseVolume: round3(baseVolume), note: '片段上的静态 volume 作为基准保留,让路曲线在它之上再压' } : {}),
        })
      }

      // 旁白比画面长:这一镜的画面停不到旁白说完
      const narrationOverruns: Array<Record<string, unknown>> = []
      for (const clip of audio) {
        if (!clip.shot) continue
        const voiceLength = spans.get(clip.id)?.length ?? null
        const picture = clips.find((item) => item.shot === clip.shot && item.kind !== 'audio')
        const pictureLength = picture ? spans.get(picture.id)?.length ?? clipLength(picture) : null
        if (voiceLength === null || pictureLength === null) continue
        if (voiceLength + 0.3 > pictureLength) {
          narrationOverruns.push({ shot: clip.shot, voice: round3(voiceLength), picture: round3(pictureLength), need: round3(voiceLength + 0.3) })
        }
      }

      if (ducked.length > 0) {
        const written = await commitFilm(workspace, doc, 'mix_audio')
        if (!written.ok) return fail('让路曲线写不进去:剪辑单不合规', written.issues)
      }
      // 有旁白却没有可压的配乐:不是"没事可做",是这一轮忘了配乐,得让 agent 看见
      const notes: string[] = []
      if (ducked.length === 0 && skipped.length === 0) {
        notes.push('有旁白但没有可让路的配乐(没有时长超过 4 秒的音频片段):要配乐就先 make_audio(kind="music") 再排进剪辑单,然后重跑一次 mix_audio')
      }
      if (voiceLevel === null && ducked.length > 0) {
        notes.push('量不出旁白电平,让路深度按 0.4 倍兜底:压得不够或压过头都请听一遍,或给配乐片段加静态 volume 手调')
      }
      return done({
        ducked,
        skipped,
        tooLoud,
        voiceSpans: voiceSpans.length,
        ...(voiceLevel !== null ? { voiceLufs: round1(voiceLevel), targetDb } : {}),
        narrationOverruns,
        ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
        // 不回整份剪辑单:让路曲线已经写进去了,回整份 doc 只会白烧 20k 上下文
      })
    },
  },
]

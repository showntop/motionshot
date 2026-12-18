// @motionshot/agent — 计算器工具:模型不心算,把这些交给工具。
//   check_plan      策划里的时长相加、旁白字数按语速够不够说
//   check_subtitles 字幕每行字数与停留时长
//   check_cues      剪辑单的切点离时间线上的拍点差多少毫秒;配乐的实际速度与声明的拍点对不对得上
//   check_film      剪辑单与页面核对:画面密度 / 音画同步 / 字体子集 / 整片双绘(一个工具四个 aspect)
import { existsSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { createContext, runInNewContext } from 'node:vm'
import { clipLength, type Clip, type FilmDoc } from '@motionshot/protocol'
import { checkFilm } from '@motionshot/render'
import type { FilmWorkspace } from '../film-workspace.js'
import { materialsReport } from '../materials.js'
import { musicRecordOf } from './assets.js'
import { PART_FILM_SECONDS } from './parts.js'
import { fontSubsetReport } from './fonts.js'
import { done, fail, fileHash, num, schema, str, tryRead, type ToolDefinition, type ToolRun } from './shared.js'
import { musicClipOf, readBeats } from './beats.js'
import { VOICE_FILE, anchorDriftMs, computeVoiceAnchors, pairOf, parseVoiceFile } from './voice.js'

/** 单片上限:30 分钟 */
const MAX_FILM_SECONDS = 1800

const round2 = (value: number): number => Math.round(value * 100) / 100

/** 旁白的字数:只数要念出来的字符(汉字、字母、数字),标点和空白不算 */
function spokenChars(text: string): number {
  return (text.match(/[\p{L}\p{N}]/gu) ?? []).length
}

interface PlanSegment {
  id?: unknown
  seconds?: unknown
  narration?: unknown
}

function planSegments(value: unknown): Array<{ id: string; seconds: number; narration: string }> {
  if (!Array.isArray(value)) throw new Error('segments 要是数组:每段 { id, seconds, narration? }')
  return value.map((raw, index) => {
    const item = (raw ?? {}) as PlanSegment
    const seconds = Number(item.seconds)
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`第 ${index + 1} 段的 seconds 要是非负数字`)
    return { id: typeof item.id === 'string' ? item.id : `第 ${index + 1} 段`, seconds, narration: typeof item.narration === 'string' ? item.narration : '' }
  })
}

interface SubtitleLine {
  text?: unknown
  seconds?: unknown
}

function subtitleLines(value: unknown): Array<{ text: string; seconds: number }> {
  if (!Array.isArray(value)) throw new Error('lines 要是数组:每行 { text, seconds }')
  return value.map((raw, index) => {
    const item = (raw ?? {}) as SubtitleLine
    const seconds = Number(item.seconds)
    if (typeof item.text !== 'string' || !item.text.trim()) throw new Error(`第 ${index + 1} 行缺 text`)
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`第 ${index + 1} 行的 seconds 要是非负数字`)
    return { text: item.text.trim(), seconds }
  })
}

/** 画面片段的切点:每个画面片段的起点,去掉重叠处的重复 */
function cutPoints(clips: Clip[]): number[] {
  const starts = clips.filter((clip) => clip.kind !== 'audio').map((clip) => clip.at).sort((a, b) => a - b)
  return starts.filter((at, index) => index === 0 || at - starts[index - 1]! > 0.001)
}

/**
 * 读片子里的 timeline.js:拍点、速度与是否散板都在那里。
 * 时间线是浏览器脚本(window.TIMELINE = …),这里在一个只有 window 的沙箱里跑一遍把结果取出来,
 * 不让模型把几十个拍点手抄进参数——抄错一个,结论就是错的。
 */
interface Timeline {
  bpm?: unknown
  beats?: unknown
  free?: unknown
}
function readTimeline(workspace: FilmWorkspace): Timeline | null {
  const file = workspace.path('timeline.js')
  if (!existsSync(file)) return null
  try {
    const sandbox = { window: {} as Record<string, unknown> }
    runInNewContext(readFileSync(file, 'utf8'), createContext(sandbox), { timeout: 500 })
    const timeline = sandbox.window.TIMELINE
    return timeline && typeof timeline === 'object' ? (timeline as Timeline) : null
  } catch {
    return null
  }
}

/** 画面密度的默认门槛:单个镜头最长 10 秒、每分钟至少 8 个镜头 */
export const DEFAULT_MAX_SHOT_SECONDS = 10
export const DEFAULT_MIN_SHOTS_PER_MINUTE = 8

export interface DensityReport {
  ok: boolean
  problems: string[]
  shots: Array<{ id: string; shot: string; at: number; seconds: number; tooLong: boolean }>
  shotCount: number
  filmSeconds: number
  averageShotSeconds: number
  longestShotSeconds: number
  shotsPerMinute: number
  limits: { maxShotSeconds: number; minShotsPerMinute: number }
}

/**
 * 画面密度:镜头太长、每分钟镜头太少,观众会觉得画面空。
 * 纯数据(只读剪辑单),排好剪辑单后与整片渲染前都能算;review_film 的报告里也带一份。
 */
export function densityOf(film: FilmDoc | null | undefined, limits: { maxShotSeconds?: number; minShotsPerMinute?: number } = {}): DensityReport | null {
  if (!film) return null
  const maxShotSeconds = typeof limits.maxShotSeconds === 'number' && limits.maxShotSeconds > 0 ? limits.maxShotSeconds : DEFAULT_MAX_SHOT_SECONDS
  const minShotsPerMinute = typeof limits.minShotsPerMinute === 'number' && limits.minShotsPerMinute > 0 ? limits.minShotsPerMinute : DEFAULT_MIN_SHOTS_PER_MINUTE
  const shots = film.tracks.flatMap((track) => track.clips).filter((clip) => clip.kind !== 'audio')
  if (shots.length === 0) return null
  const rows: DensityReport['shots'] = []
  const raw: number[] = []
  let previous: Clip | null = null
  for (const clip of [...shots].sort((a, b) => a.at - b.at)) {
    // clipLength 已经把 speed 折算进去了,这里不能再除一次
    const length = clipLength(clip) ?? 0
    const last = rows.at(-1)
    // 同一页面上首尾相接的时间窗算一个镜头:一镜到底的片子把同一页按时间窗拆成几段,它们之间没有切点,
    // 按片段数算会把一条长镜头报成「每分钟十几个镜头」。
    // 页面本地时间也要接得上(上一段的止点 = 下一段的起点):同一个页面在两处重复使用是两次出现,不是一条长镜头。
    const contiguous =
      previous !== null &&
      last !== undefined &&
      previous.src === clip.src &&
      Math.abs(previous.at + (clipLength(previous) ?? 0) - clip.at) <= 0.001 &&
      previous.end !== null &&
      clip.start !== null &&
      Math.abs(previous.end - clip.start) <= 0.001
    if (contiguous && last) {
      raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) + length
      last.seconds = round2(raw[raw.length - 1]!)
      last.tooLong = raw[raw.length - 1]! > maxShotSeconds
    } else {
      raw.push(length)
      rows.push({ id: clip.id, shot: clip.shot ?? clip.id, at: round2(clip.at), seconds: round2(length), tooLong: length > maxShotSeconds })
    }
    previous = clip
  }
  const total = raw.reduce((sum, value) => sum + value, 0)
  const filmSeconds = Math.max(
    total,
    film.tracks.flatMap((track) => track.clips).reduce((end, clip) => Math.max(end, clip.at + (clipLength(clip) ?? 0)), 0),
  )
  const shotsPerMinute = filmSeconds > 0 ? round2((rows.length / filmSeconds) * 60) : 0
  const longShots = rows.filter((row) => row.tooLong)
  const problems: string[] = []
  if (longShots.length > 0) {
    problems.push(`${longShots.length} 个镜头超过 ${maxShotSeconds} 秒:${longShots.map((row) => `${row.shot}(${row.seconds} 秒)`).join('、')}——拆成两镜,或在镜内加新的画面变化`)
  }
  if (filmSeconds > 0 && shotsPerMinute < minShotsPerMinute) {
    problems.push(`每分钟 ${shotsPerMinute} 个镜头,低于 ${minShotsPerMinute}——画面会显得空:多切几镜,或把长镜头拆开`)
  }
  return {
    ok: problems.length === 0,
    problems,
    shots: rows,
    shotCount: rows.length,
    filmSeconds: round2(filmSeconds),
    averageShotSeconds: round2(total / rows.length),
    longestShotSeconds: round2(Math.max(...rows.map((row) => row.seconds))),
    shotsPerMinute,
    limits: { maxShotSeconds, minShotsPerMinute },
  }
}

export const checkTools: ToolDefinition[] = [
  {
    name: 'check_plan',
    readOnly: true,
    description:
      '核对策划:把各段的秒数(和要念的旁白)传进来,工具返回合计、与目标差多少、每段旁白按语速够不够说。写完 treatment.md 后调一次,不要自己心算。',
    parameters: schema({
      target: num('目标总秒数'),
      segments: { type: 'array', items: { type: 'object' }, description: '每段 { id, seconds, narration? };narration 是这段要念的话' },
      rate: num('语速:每秒念多少个字;缺省 4(中文)'),
    }, ['target', 'segments']),
    async run(args) {
      const target = Number(args.target)
      if (!Number.isFinite(target) || target <= 0) return fail('target 要大于 0')
      const rate = typeof args.rate === 'number' && args.rate > 0 ? args.rate : 4
      let segments: Array<{ id: string; seconds: number; narration: string }>
      try {
        segments = planSegments(args.segments)
      } catch (error) {
        return fail(error)
      }
      const total = round2(segments.reduce((sum, segment) => sum + segment.seconds, 0))
      const notes: string[] = []
      if (target > MAX_FILM_SECONDS) notes.push(`目标 ${target} 秒超过单片上限 ${MAX_FILM_SECONDS} 秒(30 分钟)`)
      if (target > PART_FILM_SECONDS && segments.length < 2) notes.push(`超过 ${PART_FILM_SECONDS} 秒的片子可以在内部拆段:每段 2–5 分钟,不需要请用户确认`)
      const rows = segments.map((segment) => {
        const chars = spokenChars(segment.narration)
        const needs = round2(chars / rate)
        return { id: segment.id, seconds: segment.seconds, chars, needsSeconds: needs, over: needs > segment.seconds }
      })
      const narrationSeconds = round2(rows.reduce((sum, row) => sum + row.needsSeconds, 0))
      return done({
        target,
        total,
        diff: round2(total - target),
        onTarget: Math.abs(total - target) <= Math.max(1, target * 0.05),
        narrationChars: rows.reduce((sum, row) => sum + row.chars, 0),
        narrationSeconds,
        // 旁白说完至少要占七成时间,不然画面只能干等
        narrationShare: total > 0 ? round2(narrationSeconds / total) : 0,
        overSegments: rows.filter((row) => row.over).map((row) => row.id),
        segments: rows,
        ...(notes.length > 0 ? { notes } : {}),
      })
    },
  },
  {
    name: 'check_film',
    readOnly: true,
    description:
      '核对剪辑单与页面:aspect=density 画面密度(单个镜头最长 10 秒、每分钟至少 8 个镜头,超标的镜头要拆开或在镜内加变化;讲解型长镜头可放宽两个门槛),' +
      'aspect=sync 音画是否对得上(同一镜头的画面与旁白起点、旁白有没有被裁剪或变速、旁白比画面长多少、锚点表 voice.js 在不在与是否过期、有旁白的页面有没有读锚点表),' +
      'aspect=fonts 文字有没有落在字体子集之外(use_font 传了 text 的中文字体只带用到的字形,改文案出现新字会悄悄换成别的字体)。' +
      'aspect=materials 用户附件的用途与入片情况(定成参考的附件被剪辑单或页面引用是 error,整片渲染会被拦;没定用途、声明要用却没进片是 warning)。' +
      'aspect=determinism 整片抽到的时刻各画两遍(两种乱序),同一个 t 必须是同一幅画面:页面只能按 t 推导,不跨帧留状态、不读时钟、随机数按 t 播种。整片渲染不做这项检查,交付前自己跑一次;它要起浏览器画整片,比另外三项慢。' +
      '只统计会渲染出来的字:标签之间的文字、alt / title / placeholder / value、脚本里的字符串;注释、代码符号与颜色、路径、选择器这类机器记号不算,运行时拼出来的文字看不到。' +
      '默认只回 problems 与计数:要看逐镜明细用 detail=true。排好剪辑单、写过页面后调一次;passes 为 false 时按 problems 修。',
    parameters: schema({
      aspect: str('核对哪一项:density / sync / fonts / materials / determinism', { enum: ['density', 'sync', 'fonts', 'materials', 'determinism'] }),
      detail: { type: 'boolean', description: '回逐镜明细(镜头清单、音画配对表、字体缺字明细);缺省只回 problems 与计数' },
      maxShotSeconds: num(`aspect=density:单个镜头最长多少秒;缺省 ${DEFAULT_MAX_SHOT_SECONDS}`),
      minShotsPerMinute: num(`aspect=density:每分钟至少多少个镜头;缺省 ${DEFAULT_MIN_SHOTS_PER_MINUTE}`),
    }, ['aspect']),
    async run(args, ctx) {
      const aspect = typeof args.aspect === 'string' ? args.aspect : ''
      const detail = args.detail === true
      if (aspect === 'density') return checkDensity(args, ctx, detail)
      if (aspect === 'sync') return checkSync(ctx, detail)
      if (aspect === 'fonts') return checkFonts(ctx, detail)
      if (aspect === 'materials') return checkMaterials(ctx, detail)
      if (aspect === 'determinism') return checkDeterminism(ctx)
      return fail('aspect 只能是:density / sync / fonts / materials / determinism')
    },
  },
  {
    name: 'check_subtitles',
    readOnly: true,
    description: '核对字幕:每行字数有没有超、停留够不够读完(中文约每秒 4 个字,读完再停半秒)。把每行字幕和它的停留秒数传进来。返回的 ok 只表示调用成功,达不达标看 passes;有坏行时 note 会说是哪几行。',
    parameters: schema({
      lines: { type: 'array', items: { type: 'object' }, description: '每行 { text, seconds }' },
      maxChars: num('每行最多字数;缺省 18'),
      rate: num('每秒读多少个字;缺省 4'),
      tail: num('读完后再停多少秒;缺省 0.5'),
    }, ['lines']),
    async run(args) {
      const maxChars = typeof args.maxChars === 'number' && args.maxChars > 0 ? args.maxChars : 18
      const rate = typeof args.rate === 'number' && args.rate > 0 ? args.rate : 4
      const tail = typeof args.tail === 'number' && args.tail >= 0 ? args.tail : 0.5
      let lines: Array<{ text: string; seconds: number }>
      try {
        lines = subtitleLines(args.lines)
      } catch (error) {
        return fail(error)
      }
      const rows = lines.map((line, index) => {
        const chars = spokenChars(line.text)
        const need = round2(chars / rate + tail)
        const problems: string[] = []
        if (chars > maxChars) problems.push(`字数 ${chars} 超过每行 ${maxChars} 字`)
        if (line.seconds < need) problems.push(`停留 ${line.seconds} 秒,读完要 ${need} 秒`)
        return { line: index + 1, text: line.text, chars, seconds: line.seconds, needSeconds: need, ok: problems.length === 0, ...(problems.length > 0 ? { problems } : {}) }
      })
      const badLines = rows.filter((row) => !row.ok).map((row) => row.line)
      return done({
        lines: rows,
        badLines,
        // 工具结果的 ok 只表示"调用成功";字幕达不达标用 passes 表达,别被覆盖掉
        passes: badLines.length === 0,
        maxChars,
        rate,
        tail,
        ...(badLines.length > 0 ? { note: `${badLines.length} 行字幕停留不够或字数超了(第 ${badLines.join('、')} 行)。要改就改旁白或剪辑单再重渲;不改就在交付说明里写明为什么可以不改` } : {}),
      })
    },
  },
  {
    name: 'check_cues',
    readOnly: true,
    description:
      '比对切点与拍点:把 timeline.js 里的拍点(秒)传进来,工具返回剪辑单里每个切点离最近拍点差多少毫秒;同时按配乐的生成记录(make_music 记下了每段配乐的实际速度)核对时间线的拍点与配乐对不对得上,不是照着 timeline.js 自证。' +
      'bpm 传时间线声明的速度,不给就按拍点间隔推。散板、氛围这类没有稳定拍点的片子传 free=true,只回切点。返回的 ok 只表示调用成功,对没对上拍看 passes;有偏离时 note 会说几个切点、最大偏多少、配乐实际是多少 BPM。配乐带摇摆(make_music 传了 swing)时,弱拍八分音符会晚一些,note 里会给出该往后挪多少毫秒;正拍不受影响。',
    parameters: schema({
      beats: { type: 'array', items: { type: 'number' }, description: '拍点(秒),从 timeline.js 里读出来;free=true 时可不给' },
      bpm: num('时间线声明的速度(每分钟拍数),可空;给了就按它核对配乐'),
      free: { type: 'boolean', description: '自由速度(散板、氛围音乐):声明后不比对拍点,只回切点' },
      clip: str('要核对的配乐片段 id;缺省取剪辑单里没标 data-shot、时长超过 4 秒的音频片段'),
      toleranceMs: num('可接受的偏差(毫秒);缺省 80'),
    }),
    async run(args, ctx) {
      const read = tryRead(ctx.workspace)
      if (!read) return fail('还没有剪辑单(先 put_film)')
      const clips = read.project.film.tracks.flatMap((track) => track.clips)
      const cuts = cutPoints(clips)
      const filmSeconds = clips.reduce((end, clip) => Math.max(end, clip.at + (clipLength(clip) ?? 0)), 0)
      const tolerance = typeof args.toleranceMs === 'number' && args.toleranceMs >= 0 ? args.toleranceMs : 80
      // 拍点与速度缺省从 timeline.js 读:模型不用手抄,抄错一个结论就是错的
      const timeline = readTimeline(ctx.workspace)
      const free = typeof args.free === 'boolean' ? args.free : timeline?.free === true
      // 自由速度:没有拍点可对,如实标成 skipped,别让 passes:true 被读成"对上了拍"
      if (free) {
        return done({
          skipped: true,
          passes: null,
          free: true,
          cuts: cuts.map((at) => round2(at)),
          filmSeconds: round2(filmSeconds),
          note: '声明为自由速度:不比对拍点,切点只跟着画面与旁白走。',
        })
      }
      const given = Array.isArray(args.beats) ? (args.beats as unknown[]).map(Number).filter((beat) => Number.isFinite(beat) && beat >= 0) : []
      const fromTimeline = Array.isArray(timeline?.beats) ? (timeline.beats as unknown[]).map(Number).filter((beat) => Number.isFinite(beat) && beat >= 0) : []
      const beats = [...(given.length > 0 ? given : fromTimeline)].sort((a, b) => a - b)
      // 时间线没写拍点:用 analyze_music 量出来并缓存的那一份;量不出稳定节拍就不给,按自由速度处理
      let analyzedFrom: string | null = null
      if (beats.length === 0) {
        const music = musicClipOf(clips, typeof args.clip === 'string' ? args.clip.trim() || undefined : undefined)
        const cached = music ? readBeats(ctx.workspace)[fileHash(ctx.workspace.path(music.src))] : undefined
        if (music && cached?.usable && cached.beats.length > 0) {
          beats.push(...cached.beats)
          analyzedFrom = music.src
        }
      }
      if (beats.length === 0) return fail('beats 至少给一个拍点(timeline.js 里也没有 window.TIMELINE.beats);外部生成的配乐先调 analyze_music 量拍点;自由速度的片子传 free=true 或在 timeline.js 里写 free: true', undefined, { code: 'invalid_args' })
      const declaredBpm = typeof args.bpm === 'number' && Number.isFinite(args.bpm) && args.bpm > 0 ? args.bpm : typeof timeline?.bpm === 'number' && Number.isFinite(timeline.bpm) && timeline.bpm > 0 ? timeline.bpm : null
      const rows = cuts.map((at) => {
        // 最近的拍点:二分查找前后两个候选
        let low = 0
        let high = beats.length - 1
        while (low < high) {
          const middle = Math.ceil((low + high) / 2)
          if (beats[middle]! <= at) low = middle
          else high = middle - 1
        }
        const candidates = [beats[low]!, beats[Math.min(low + 1, beats.length - 1)]!]
        const nearest = candidates.reduce((best, beat) => (Math.abs(beat - at) < Math.abs(best - at) ? beat : best), candidates[0]!)
        const offsetMs = Math.round((at - nearest) * 1000)
        return { at: round2(at), beat: round2(nearest), offsetMs, ok: Math.abs(offsetMs) <= tolerance }
      })
      const off = rows.filter((row) => !row.ok)
      const worst = off.reduce((most, row) => Math.max(most, Math.abs(row.offsetMs)), 0)
      // 时间线自己的拍点对上了,还要看配乐是不是真有这个速度
      const tempo = tempoCheck(args, ctx, clips, beats, declaredBpm)
      const notes: string[] = []
      if (off.length > 0) notes.push(`${off.length} 个切点偏离拍点超过 ${tolerance} 毫秒(最大 ${worst} 毫秒)。要改就改剪辑单里的切点再重渲;不改就在交付说明里写明为什么可以不改`)
      if (tempo.note) notes.push(tempo.note)
      return done({
        cuts: rows,
        offCues: off.length,
        // 工具结果的 ok 只表示"调用成功";切点对没对上拍用 passes 表达,别被覆盖掉
        passes: off.length === 0 && tempo.consistent !== false,
        toleranceMs: tolerance,
        filmSeconds: round2(filmSeconds),
        beats: beats.length,
        ...(given.length === 0 && fromTimeline.length > 0 ? { beatsFrom: 'timeline.js' } : {}),
        ...(analyzedFrom ? { beatsFrom: 'analyze_music', analyzed: analyzedFrom } : {}),
        ...(tempo.audio ? { audio: tempo.audio } : {}),
        ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
      })
    },
  },
]

/** 相邻拍点的间隔中位数:时间线拍点网格的周期 */
function medianDiff(values: number[]): number | null {
  if (values.length < 2) return null
  const diffs: number[] = []
  for (let index = 1; index < values.length; index++) diffs.push(values[index]! - values[index - 1]!)
  const sorted = [...diffs].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/**
 * 配乐的实际速度与声明的拍点对不对得上。
 * 速度取 make_music 落盘时记下的生成记录:乐谱就是按这份记录生成的,速度是确定的;
 * 从音频里估速度在铺底音与散板上不可靠(试过:合成配乐的自相关峰值只有 0.02–0.15,铺底音还会估出假拍点),
 * 宁可明说"没法核对",也不给一个可能错的结论。
 */
function tempoCheck(
  args: Record<string, unknown>,
  ctx: { workspace: FilmWorkspace },
  clips: Clip[],
  beats: number[],
  declaredBpm: number | null,
): { audio?: Record<string, unknown>; consistent?: boolean; note?: string } {
  const asked = typeof args.clip === 'string' ? args.clip.trim() : ''
  const audioClips = clips.filter((clip) => clip.kind === 'audio')
  const music = asked
    ? audioClips.find((clip) => clip.id === asked)
    : audioClips.filter((clip) => !clip.shot && (clipLength(clip) ?? 0) > 4).sort((a, b) => (clipLength(b) ?? 0) - (clipLength(a) ?? 0))[0]
  if (!music) {
    return {
      note: asked
        ? `剪辑单里没有音频片段 ${asked},没法核对速度:切点只核对了时间线自己的拍点`
        : '剪辑单里没有配乐片段(没标 data-shot、时长超过 4 秒的音频),没法核对速度:切点只核对了时间线自己的拍点',
    }
  }
  const record = musicRecordOf(ctx.workspace, music.src)
  if (!record || typeof record.bpm !== 'number') {
    return {
      audio: { clip: music.id, src: music.src, bpm: null },
      note: `配乐 ${music.id}(${music.src})没有速度记录(不是 make_music 生成的),没法核对:切点只核对了时间线自己的拍点`,
    }
  }
  const gridPeriod = medianDiff(beats)
  // 给了声明的速度就比速度(八度算对:半速与倍速是同一条网格);没给就按拍点间隔是不是拍长的整数倍或约数
  const consistent = declaredBpm !== null ? tempoAgrees(declaredBpm, record.bpm) : gridMatchesBeat(gridPeriod, record.bpm)
  // 摇摆只推迟弱拍八分音符,正拍不动:速度照样对得上,但落在弱拍上的切点要按摇摆量往后挪
  const swing = typeof record.swing === 'number' && record.swing > 0 ? record.swing : 0
  const swingShiftMs = swing > 0 ? Math.round(((swing * (60 / record.bpm)) / 6) * 1000) : 0
  const notes: string[] = []
  if (!consistent) {
    notes.push(
      `配乐 ${music.id} 的实际速度是 ${record.bpm} BPM(make_music 的记录),${declaredBpm !== null ? `时间线声明的是 ${declaredBpm} BPM` : `时间线拍点的间隔是 ${gridPeriod === null ? '?' : round2(gridPeriod)} 秒`}:对不上。要么让 make_music 按这个速度生成(传 bpm),要么把时间线的拍点改成配乐的实际速度;散板或氛围音乐传 free=true`,
    )
  }
  if (swingShiftMs > 0) {
    notes.push(`配乐 ${music.id} 带摇摆(swing ${swing}):弱拍八分音符比直拍晚 ${swingShiftMs} 毫秒,正拍不动。切点要落在弱拍上就按这个量往后挪,落在正拍上不用管`)
  }
  return {
    audio: {
      clip: music.id,
      src: music.src,
      bpm: record.bpm,
      mood: record.mood,
      provider: record.provider,
      ...(declaredBpm !== null ? { declaredBpm } : { gridPeriod: gridPeriod === null ? null : round2(gridPeriod) }),
      ...(swing > 0 ? { swing, swingShiftMs } : {}),
      consistent,
    },
    consistent,
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  }
}

/** 声明的速度与配乐的实际速度是否同一条网格:相等、慢一半或快一倍都算,差 3% 以内 */
function tempoAgrees(declaredBpm: number, actualBpm: number): boolean {
  const ratio = actualBpm / declaredBpm
  return [1, 2, 0.5].some((factor) => Math.abs(ratio / factor - 1) <= 0.03)
}

/**
 * 时间线的拍点间隔是不是配乐拍长的整数倍或约数:拍点常写成八分、十六分音符的网格。
 * 1/8–8 之间的常见倍数都算对上,差 4% 以内才算(声明的拍点本身可能取整)。
 */
function gridMatchesBeat(gridPeriod: number | null, bpm: number): boolean {
  if (gridPeriod === null || !(gridPeriod > 0) || !(bpm > 0)) return false
  const ratio = 60 / bpm / gridPeriod
  return [1, 2, 0.5, 3, 1 / 3, 4, 0.25, 6, 1 / 6, 8, 0.125, 1.5, 2 / 3].some((factor) => Math.abs(ratio / factor - 1) <= 0.04)
}

/** aspect=density:画面密度。passes 是结论,ok 只表示调用成功 */
async function checkDensity(args: Record<string, unknown>, ctx: { workspace: FilmWorkspace }, detail: boolean): Promise<ToolRun> {
  const read = tryRead(ctx.workspace)
  if (!read) return fail('还没有剪辑单(先 put_film)')
  const report = densityOf(read.project.film, {
    ...(typeof args.maxShotSeconds === 'number' ? { maxShotSeconds: args.maxShotSeconds } : {}),
    ...(typeof args.minShotsPerMinute === 'number' ? { minShotsPerMinute: args.minShotsPerMinute } : {}),
  })
  if (!report) {
    // 没有可核对的东西不等于"通过":给 skipped,别让 ok:true 被当成达标
    return done({ skipped: true, passes: null, note: '剪辑单里没有画面片段,这次没有可核对的密度:先 put_film 排好剪辑单再查。' })
  }
  const { ok: passes, shots, ...rest } = report
  return done({ ...rest, passes, ...(detail ? { shots } : {}) })
}

/** aspect=materials:用户附件的用途与入片情况。passes 是结论,ok 只表示调用成功 */
async function checkMaterials(ctx: { workspace: FilmWorkspace }, detail: boolean): Promise<ToolRun> {
  const report = materialsReport(ctx.workspace)
  if (report.items.length === 0) return done({ skipped: true, passes: null, total: 0, note: '这部片子没有用户附件:没有可核对的。' })
  const problems = [...report.errors, ...report.warnings].map((issue) => issue.message)
  return done({
    passes: report.errors.length === 0,
    total: report.items.length,
    errors: report.errors.length,
    warnings: report.warnings.length,
    problems,
    ...(detail
      ? {
          items: report.items.map((item) => ({
            file: item.file,
            name: item.name,
            usage: item.usage,
            used: item.used,
            ...(item.usedInClips.length > 0 ? { usedInClips: item.usedInClips } : {}),
            ...(item.usedInPages.length > 0 ? { usedInPages: item.usedInPages } : {}),
            ...(item.reason ? { reason: item.reason } : {}),
          })),
        }
      : {}),
    ...(problems.length > 0 ? { note: '参考附件被引用会让整片渲染失败;没定用途与声明要用却没进片的,定好用途或在交付说明里写清原因。' } : {}),
  })
}

/** 页面自己写的本地脚本(相对路径):锚点取法常写在共享的 assets 库里,只看页面会漏。第三方库在 assets/lib 下,不查 */export function localScripts(workspace: FilmWorkspace, src: string, body: string, depth = 0): string[] {
  if (depth >= 2) return []
  const dir = posix.dirname(src)
  const found: string[] = []
  for (const match of body.matchAll(/<script[^>]*\ssrc\s*=\s*["']([^"']+)["']/gi)) {
    const ref = match[1]!.split(/[?#]/)[0]!
    if (!ref || ref.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(ref)) continue
    const resolved = posix.normalize(posix.join(dir, ref))
    if (resolved.startsWith('..') || resolved.split('/').includes('lib')) continue
    if (!existsSync(workspace.path(resolved))) continue
    found.push(resolved, ...localScripts(workspace, resolved, readFileSync(workspace.path(resolved), 'utf8'), depth + 1))
  }
  return found
}

/** 把 VOICE.shots 当数组用的写法:这样取不到词时间 */
const SHOTS_AS_ARRAY = /VOICE\s*\.\s*shots\s*(?:\.\s*(?:find|findIndex|map|forEach|filter|some|every|reduce|flatMap|length)\b|\[\s*\d+\s*\])/
/** 按镜头 id 直接下标取:最直接的写法(先赋给变量再下标也合法,只是扫不到) */
const SHOTS_BY_ID = /VOICE\s*\.\s*shots\s*\[/
const SHOTS_ITERATED = /Object\s*\.\s*(?:keys|values|entries)\s*\(\s*(?:window\s*\.\s*)?VOICE\s*\.\s*shots/

/** aspect=sync:音画是否对得上。passes 是结论,ok 只表示调用成功 */
async function checkSync(ctx: { workspace: FilmWorkspace }, detail: boolean): Promise<ToolRun> {
  const read = tryRead(ctx.workspace)
  if (!read) return fail('还没有剪辑单(先 put_film)')
  const film = read.project.film
  const clips = film.tracks.flatMap((track) => track.clips)
  const problems: string[] = []
  const notes: string[] = []
  const rows: Array<Record<string, unknown>> = []
  for (const audio of clips.filter((clip) => clip.kind === 'audio' && clip.shot).sort((a, b) => a.at - b.at)) {
    const page = pairOf(clips, audio)
    const speed = audio.speed ?? 1
    const from = audio.start ?? 0
    const audioLength = clipLength(audio)
    const audioEnd = audioLength === null ? null : audio.at + audioLength
    const row: Record<string, unknown> = { shot: audio.shot, audio: audio.id, at: round2(audio.at), ...(audioEnd !== null ? { audioEnd: round2(audioEnd) } : {}) }
    if (!page) {
      problems.push(`旁白 ${audio.id}(镜头 ${audio.shot})没有配对的画面片段:画面与声音要标同一个 data-shot`)
    } else {
      const pageLength = clipLength(page)
      const pageEnd = pageLength === null ? null : page.at + pageLength
      row.page = page.id
      row.pageAt = round2(page.at)
      if (Math.abs(audio.at - page.at) > 0.001) {
        problems.push(`镜头 ${audio.shot}:画面片段 ${page.id} 从 ${round2(page.at)} 秒开始,旁白 ${audio.id} 从 ${round2(audio.at)} 秒开始,差 ${Math.round((audio.at - page.at) * 1000)} 毫秒`)
      }
      if (from !== 0) problems.push(`旁白 ${audio.id} 从音频的第 ${round2(from)} 秒开始播(被裁剪过):页面里的词时间要用 voice_cues 换算后的值,不能直接用 .vtt 里的秒`)
      if (speed !== 1) problems.push(`旁白 ${audio.id} 的语速是 ${speed}:页面里的词时间要用 voice_cues 换算后的值`)
      if (audioEnd !== null && pageEnd !== null) {
        if (audioEnd > pageEnd + 0.05) problems.push(`镜头 ${audio.shot}:旁白到 ${round2(audioEnd)} 秒才说完,画面 ${round2(pageEnd)} 秒就切走了`)
        else if (pageEnd - audioEnd > Math.max(1.5, (audioEnd - audio.at) * 0.5)) {
          notes.push(`镜头 ${audio.shot}:旁白 ${round2(audioEnd - audio.at)} 秒,画面 ${round2(pageEnd - page.at)} 秒——说完后画面还在干等 ${round2(pageEnd - audioEnd)} 秒`)
        }
      }
    }
    rows.push(row)
  }
  if (rows.length === 0) notes.push('剪辑单里没有旁白:没有音画同步可查')
  const anchors = computeVoiceAnchors(ctx.workspace, film)
  for (const item of anchors.missing) problems.push(`旁白 ${item.clip} ${item.reason}:没有逐词时间就没法按词对齐画面(重新合成,或换支持词级时间的语音接口)`)
  const file = ctx.workspace.path(VOICE_FILE)
  let driftMs: number | null = 0
  if (anchors.shots.length > 0) {
    if (!existsSync(file)) {
      problems.push(`还没有锚点表 ${VOICE_FILE}:跑 voice_cues 生成,页面按词时间取节点`)
    } else {
      const body = readFileSync(file, 'utf8')
      const saved = parseVoiceFile(body)
      if (!saved) {
        // 建片时落的那份空表是「还没生成」,不是被手改坏了
        if (/"shots"\s*:\s*\{\s*\}/.test(body)) problems.push(`锚点表 ${VOICE_FILE} 还是空的(建片时的占位):跑 voice_cues 生成,页面按词时间取节点`)
        else problems.push(`${VOICE_FILE} 读不出来(被手改坏了?):重新跑 voice_cues`)
      } else if (saved.fingerprint !== anchors.fingerprint) {
        driftMs = anchorDriftMs(saved, anchors)
        problems.push(`${VOICE_FILE} 过期了(剪辑单或旁白变过)${driftMs === null ? '' : `,和现在的词时间最多差 ${driftMs} 毫秒`}:重新跑 voice_cues,页面里的节点才会跟着新的词时间走`)
      }
      // 页面有没有真的按词取时间:读了锚点表但取法不对,和没读一样会漂开。
      // 当数组用是运行期必然失败,算问题;只是没直接下标取(先赋给变量再取)证明不了,只提醒
      const wrong: Map<string, { shots: string[]; reason: string }> = new Map()
      const suspect = new Map<string, string[]>()
      for (const shot of anchors.shots) {
        const src = shot.page?.src
        if (!src) continue
        const path = ctx.workspace.path(src)
        if (!existsSync(path)) continue
        const pageBody = readFileSync(path, 'utf8')
        const files = [src, ...localScripts(ctx.workspace, src, pageBody)]
        const bodies = files.map((item) => (item === src ? pageBody : readFileSync(ctx.workspace.path(item), 'utf8')))
        if (!bodies.some((body) => body.includes(VOICE_FILE))) {
          notes.push(`镜头 ${shot.shot} 的页面 ${src} 有旁白却没读 ${VOICE_FILE}:画面节点可能是写死的秒数,会和旁白漂开`)
          continue
        }
        bodies.forEach((body, index) => {
          if (!/VOICE\s*\.\s*shots/.test(body)) return
          const item = files[index]!
          const asArray = body.match(SHOTS_AS_ARRAY)
          if (asArray) {
            const reason = `把 ${VOICE_FILE} 里的 VOICE.shots 当数组用(${asArray[0].replace(/\s+/g, '')})`
            const seen = wrong.get(item) ?? { shots: [], reason }
            seen.shots.push(shot.shot)
            wrong.set(item, seen)
          } else if (!SHOTS_BY_ID.test(body) && !SHOTS_ITERATED.test(body)) {
            suspect.set(item, [...(suspect.get(item) ?? []), shot.shot])
          }
        })
      }
      for (const [item, { shots, reason }] of wrong) {
        const where = shots.length > 3 ? `${shots.slice(0, 3).join('、')} 等 ${shots.length} 镜` : shots.join('、')
        problems.push(`镜头 ${where} 的画面代码 ${item} ${reason}:取不到词时间,画面节点会退回写死的秒数;改成 VOICE.shots[<data-shot>].words,页面本地起点取 page[0]`)
      }
      for (const [item, shots] of suspect) {
        const where = shots.length > 3 ? `${shots.slice(0, 3).join('、')} 等 ${shots.length} 镜` : shots.join('、')
        notes.push(`镜头 ${where} 的画面代码 ${item} 取了 VOICE.shots 却没有按镜头 id 直接下标取:自己确认取到的是词时间(页面本地起点 page[0]),取不到就改成 VOICE.shots[<data-shot>].words`)
      }
    }
  }
  // 没有旁白就没有可查的同步:标成 skipped,别把"没东西可查"读成"对齐了"
  const skipped = rows.length === 0 && anchors.shots.length === 0
  return done({
    passes: problems.length === 0,
    ...(skipped ? { skipped: true } : {}),
    problems,
    notes,
    shotCount: rows.length,
    anchors: { file: VOICE_FILE, shots: anchors.shots.length, words: anchors.shots.reduce((sum, shot) => sum + shot.words.length, 0), driftMs },
    ...(detail ? { shots: rows } : {}),
  })
}

/** aspect=fonts:文字有没有落在字体子集之外。passes 是结论,ok 只表示调用成功 */
/**
 * aspect=determinism:整片抽帧各画两遍,同一个 t 必须是同一幅画面。整片渲染不做这项检查,
 * 所以交付前自己跑一次;只报告,不拦——页面真要按别的东西画,由 agent 与用户判断。
 */
async function checkDeterminism(ctx: { workspace: FilmWorkspace }): Promise<ToolRun> {
  if (!tryRead(ctx.workspace)) return fail('还没有剪辑单(先 put_film)')
  const look = await checkFilm(ctx.workspace.home)
  // ✗ 开头的是问题,它下面缩进的行是原因与对比图,跟着问题一起给出去
  const problems: string[] = []
  for (const line of look.log.split('\n')) {
    if (line.startsWith('✗')) problems.push(line.replace(/^✗\s*/, ''))
    else if (problems.length > 0 && /^\s{6,}\S/.test(line)) problems[problems.length - 1] += ` ${line.trim()}`
  }
  return done({
    passes: look.deterministic,
    ...(look.sheet ? { sheet: look.sheet } : {}),
    ...(problems.length > 0 ? { problems } : {}),
    ...(look.notes.length > 0 ? { notes: look.notes } : {}),
    note: look.deterministic
      ? '整片抽到的时刻各画了两遍(两种乱序),画面一致。'
      : '同一个 t 画出了两幅不同的画面:决定这一帧的不止 t。problems 里是渲染器报的问题与对比图;拿不准是哪儿就用 render_stills 取那一处自己看。',
  })
}

async function checkFonts(ctx: { workspace: FilmWorkspace }, detail: boolean): Promise<ToolRun> {
  const report = fontSubsetReport(ctx.workspace)
  if (report.families.length === 0) {
    return done({ passes: true, skipped: true, families: 0, checked: 0, note: '没有记录过字体子集(use_font 传了 text 才会记):这一轮不用核对。' })
  }
  const short = report.families.filter((item) => item.missing > 0)
  const notes: string[] = []
  if (short.length > 0) {
    notes.push(`有字不在子集里:${short.map((item) => `${item.family} 缺 ${item.missing} 个`).join('、')}。这些字如果真会显示成文字,就用 use_font(text=…) 把它们(连同原来的字)重新带上;核对只统计会渲染出来的文本(标签文字、可见属性、脚本字符串),注释与机器记号已排除,运行时拼出来的文字工具看不到——拿不准就渲一张原尺寸静帧看一眼。`)
  }
  const unknown = report.families.filter((item) => item.subset === null).map((item) => item.family)
  if (unknown.length > 0) notes.push(`${unknown.join('、')} 装的是整套字体,不用核对。`)
  return done({
    passes: short.length === 0,
    checked: report.checked,
    families: report.families.length,
    ...(detail ? { detail: report.families } : { missing: short.map((item) => ({ family: item.family, missing: item.missing })) }),
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  })
}

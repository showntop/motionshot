// @motionshot/agent — 计算器工具:模型不心算,把核对与分析交给 check_film(一个只读入口,按 aspect 分流)。
import { existsSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { createContext, runInNewContext } from 'node:vm'
import { clipLength, type Clip, type FilmDoc } from '@motionshot/protocol'
import { checkFilm } from '@motionshot/render'
import type { FilmWorkspace } from '../film-workspace.js'
import { materialsReport } from '../materials.js'
import { musicRecordOf } from './assets.js'
import { analyzeMusicFile, musicClipOf, readBeats, runAnalyzeBeats } from './beats.js'
import { fontSubsetReport } from './fonts.js'
import { runCheckFacts } from './research.js'
import { runCheckScript } from './script.js'
import { done, fail, fileHash, schema, str, tryRead, type ToolDefinition, type ToolRun } from './shared.js'
import { VOICE_FILE, anchorDriftMs, computeVoiceAnchors, pairOf, parseVoiceFile } from './voice.js'

const round2 = (value: number): number => Math.round(value * 100) / 100

/** 旁白的字数:只数要念出来的字符(汉字、字母、数字),标点和空白不算 */
function spokenChars(text: string): number {
  return (text.match(/[\p{L}\p{N}]/gu) ?? []).length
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

/** 每个 aspect 允许传入的 options 白名单键:传错键立刻报 invalid_args 并列出合法键,避免静默忽略 */
const CHECK_OPTION_KEYS: Record<string, readonly string[]> = {
  density: ['maxShotSeconds', 'minShotsPerMinute'],
  sync: [],
  fonts: [],
  materials: [],
  determinism: [],
  script: ['target', 'rate'],
  subtitles: ['lines', 'maxChars', 'rate', 'tail'],
  cues: ['beats', 'bpm', 'free', 'clip', 'toleranceMs'],
  facts: ['text'],
  beats: ['clip', 'bpmHint'],
}

const CHECK_ASPECTS = Object.keys(CHECK_OPTION_KEYS)

function validateCheckOptions(aspect: string, raw: unknown): { ok: true; options: Record<string, unknown> } | { ok: false; run: ToolRun } {
  if (raw === undefined || raw === null) return { ok: true, options: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, run: fail('options 必须是对象', undefined, { code: 'invalid_args' }) }
  }
  const options = raw as Record<string, unknown>
  const allowed = CHECK_OPTION_KEYS[aspect] ?? []
  const bad = Object.keys(options).filter((key) => !allowed.includes(key))
  if (bad.length > 0) {
    if (allowed.length === 0) {
      return { ok: false, run: fail(`aspect=${aspect} 不接受 options 参数(收到:${bad.join('、')})`, undefined, { code: 'invalid_args' }) }
    }
    return {
      ok: false,
      run: fail(`aspect=${aspect} 的 options 里有不认识的键:${bad.join('、')}。可用的键:${allowed.join(' / ')}`, undefined, {
        code: 'invalid_args',
        retry_hint: `可用键:options={ ${allowed.join(', ')} }`,
      }),
    }
  }
  return { ok: true, options }
}

export const checkTools: ToolDefinition[] = [
  {
    name: 'check_film',
    readOnly: true,
    description:
      '核对与计算器(只读,按 aspect 分流;返回的 ok 表示调用成功,达标看 passes):' +
      'density 画面密度(单镜默认最长 10s、每分钟至少 8 镜);' +
      'sync 音画同步(旁白与画面起点/时长、voice.js 锚点表是否过期及页面取词写法);' +
      'fonts 字体子集漏字(只查会渲染的文本);' +
      'materials 用户附件用途与入片情况(参考被引用为 error);' +
      'determinism 整片抽帧双绘确定性(起浏览器,交付前跑一次);' +
      'script 核对 script.md/storyboard.md 逐拍秒数与口播语速;' +
      'subtitles 核对每行字幕字数与停留时长;' +
      'cues 比对切点与 timeline.js 或配乐拍点偏差并核对配乐速度(缺拍点时自动测拍);' +
      'facts 核对稿子数字/金额/日期在事实台账里有没有对应条目及「截至某天」;' +
      'beats 量配乐 BPM 与拍点并缓存到 .state/beats.json。' +
      '默认只回 problems 与计数,需要逐项明细传 detail=true;各 aspect 专属参数放 options。',
    parameters: schema({
      aspect: str(`核对哪一项:${CHECK_ASPECTS.join(' / ')}`, { enum: CHECK_ASPECTS }),
      detail: { type: 'boolean', description: '回逐镜/逐项明细(density / sync / fonts / materials);缺省只回 problems 与计数' },
      options: {
        type: 'object',
        description:
          '按 aspect 传专属参数(键名错误会报错并列合法键):' +
          'density:{maxShotSeconds?,minShotsPerMinute?} | script:{target?,rate?} | ' +
          'subtitles:{lines:[{text,seconds}],maxChars?,rate?,tail?} | ' +
          'cues:{beats?,bpm?,free?,clip?,toleranceMs?} | facts:{text?} | beats:{clip?,bpmHint?}',
      },
    }, ['aspect']),
    async run(args, ctx) {
      const aspect = typeof args.aspect === 'string' ? args.aspect : ''
      if (!CHECK_ASPECTS.includes(aspect)) return fail(`aspect 只能是:${CHECK_ASPECTS.join(' / ')}`, undefined, { code: 'invalid_args' })
      const checked = validateCheckOptions(aspect, args.options)
      if (!checked.ok) return checked.run
      const opts = checked.options
      const detail = args.detail === true
      if (aspect === 'density') return checkDensity(opts, ctx, detail)
      if (aspect === 'sync') return checkSync(ctx, detail)
      if (aspect === 'fonts') return checkFonts(ctx, detail)
      if (aspect === 'materials') return checkMaterials(ctx, detail)
      if (aspect === 'determinism') return checkDeterminism(ctx)
      if (aspect === 'script') return runCheckScript(opts, ctx)
      if (aspect === 'subtitles') return checkSubtitles(opts)
      if (aspect === 'cues') return checkCues(opts, ctx)
      if (aspect === 'facts') return runCheckFacts(opts, ctx)
      if (aspect === 'beats') return runAnalyzeBeats(opts, ctx)
      return fail(`aspect 只能是:${CHECK_ASPECTS.join(' / ')}`, undefined, { code: 'invalid_args' })
    },
  },
]

/** aspect=subtitles:核对字幕每行字数与停留时长 */
function checkSubtitles(args: Record<string, unknown>): ToolRun {
  const maxChars = typeof args.maxChars === 'number' && args.maxChars > 0 ? args.maxChars : 18
  const rate = typeof args.rate === 'number' && args.rate > 0 ? args.rate : 4
  const tail = typeof args.tail === 'number' && args.tail >= 0 ? args.tail : 0.5
  let lines: Array<{ text: string; seconds: number }>
  try {
    lines = subtitleLines(args.lines)
  } catch (error) {
    return fail(error, undefined, { code: 'invalid_args' })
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
}

/** aspect=cues:比对切点与拍点;时间线缺拍点时自动分析并缓存配乐拍点 */
async function checkCues(args: Record<string, unknown>, ctx: { workspace: FilmWorkspace }): Promise<ToolRun> {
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
  // 时间线没写拍点:读缓存,没缓存则自动触发拍点分析并缓存到 .state/beats.json;量不出稳定节拍就不给,按自由速度处理
  let analyzedFrom: string | null = null
  if (beats.length === 0) {
    const music = musicClipOf(clips, typeof args.clip === 'string' ? args.clip.trim() || undefined : undefined)
    if (music && existsSync(ctx.workspace.path(music.src))) {
      let cached = readBeats(ctx.workspace)[fileHash(ctx.workspace.path(music.src))]
      if (!cached) {
        try {
          const hint = typeof args.bpm === 'number' && Number.isFinite(args.bpm) && args.bpm > 0 ? args.bpm : undefined
          cached = (await analyzeMusicFile(ctx.workspace, music.src, hint)).analysis
        } catch {
          // 解码失败(如损坏或占位文件)不掩盖缺拍点错误,交给下面统一报出
        }
      }
      if (cached?.usable && cached.beats.length > 0) {
        beats.push(...cached.beats)
        analyzedFrom = music.src
      }
    }
  }
  if (beats.length === 0) return fail('beats 至少给一个拍点(timeline.js 里也没有 window.TIMELINE.beats);外部生成的配乐可调 check_film(aspect="beats") 量拍点;自由速度的片子传 options={ free: true } 或在 timeline.js 里写 free: true', undefined, { code: 'invalid_args' })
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
    ...(analyzedFrom ? { beatsFrom: 'beats', analyzed: analyzedFrom } : {}),
    ...(tempo.audio ? { audio: tempo.audio } : {}),
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  })
}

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
 * 速度取 make_audio(kind="music") 落盘时记下的生成记录:乐谱就是按这份记录生成的,速度是确定的;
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
      note: `配乐 ${music.id}(${music.src})没有速度记录(不是 make_audio(kind="music") 生成的),没法核对:切点只核对了时间线自己的拍点`,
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
      `配乐 ${music.id} 的实际速度是 ${record.bpm} BPM(make_audio 的记录),${declaredBpm !== null ? `时间线声明的是 ${declaredBpm} BPM` : `时间线拍点的间隔是 ${gridPeriod === null ? '?' : round2(gridPeriod)} 秒`}:对不上。要么让 make_audio(kind="music") 按这个速度生成(传 bpm),要么把时间线的拍点改成配乐的实际速度;散板或氛围音乐传 free=true`,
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
/** 按词取时间时写死的下标:words[i]、words.at(i),以及常见的 at(V, i, fallback) 助手 */
const WORD_INDEX = /\bwords\s*\[\s*(\d+)\s*\]|\bwords\s*\.\s*at\s*\(\s*(\d+)\s*\)|\bat\s*\(\s*V\s*,\s*(\d+)/g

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
        problems.push(`${VOICE_FILE} 过期了(旁白或画面片段的时间变过)${driftMs === null ? '' : `,和现在的词时间最多差 ${driftMs} 毫秒`}:重新跑 voice_cues,页面里的节点才会跟着新的词时间走`)
      }
      // 页面有没有真的按词取时间:读了锚点表但取法不对,和没读一样会漂开。
      // 当数组用是运行期必然失败,算问题;只是没直接下标取(先赋给变量再取)证明不了,只提醒
      const wrong: Map<string, { shots: string[]; reason: string }> = new Map()
      const suspect = new Map<string, string[]>()
      /** 按词取时间时写死的下标超过了这一镜实际的词数:取不到就静默退回 fallback 秒数 */
      const outOfRange = new Map<string, string[]>()
      const wordCount = new Map((saved?.shots ?? anchors.shots).map((shot) => [shot.shot, shot.words.length]))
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
        const count = wordCount.get(shot.shot)
        bodies.forEach((body, index) => {
          const item = files[index]!
          if (count !== undefined) {
            const used = [...body.matchAll(WORD_INDEX)].map((hit) => Number(hit[1] ?? hit[2] ?? hit[3])).filter((value) => Number.isFinite(value))
            const bad = [...new Set(used.filter((value) => value >= count))].sort((a, b) => a - b)
            if (bad.length > 0) outOfRange.set(item, [...(outOfRange.get(item) ?? []), `镜头 ${shot.shot} 共 ${count} 词,用了 ${bad.join('、')}`])
          }
          if (!/VOICE\s*\.\s*shots/.test(body)) return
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
      for (const [item, rows] of outOfRange) {
        problems.push(`画面代码 ${item} 按词取时间的下标越界:${rows.join(';')}。下标超过这一镜的词数时取不到词时间,页面会静默退回写死的 fallback 秒数,画面节点就和旁白对不上;按实际的词数改下标`)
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
    notes.push(`有字不在子集里:${short.map((item) => `${item.family} 缺 ${item.missing} 个`).join('、')}。这些字如果真会显示成文字,就用 use_font(family=…, collect=true) 按片子现有文件重新取子集(不用自己把字一个个凑出来);核对只统计会渲染出来的文本(标签文字、可见属性、脚本字符串),注释与机器记号已排除,运行时拼出来的文字工具看不到——拿不准就渲一张原尺寸静帧看一眼。`)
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

// @motionshot/review — 成片体检:解码探测、黑帧、冻结、响度,以及给 agent 看的联系表。
// 只依赖 ffmpeg/ffprobe;结论是数字,不替 agent 做审美判断。
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'

export const LOUD_TARGET = -14
const LOUD_TOLERANCE = 2
/** 归一时给真峰值留的上限(dBFS) */
export const TRUE_PEAK_CEILING = -1
const BLACK_MIN_SECONDS = 0.2
/** 一帧里最亮像素的亮度超过它就不算黑帧(0–255):全黑帧的最亮像素只有 16–20,近黑底上的亮字远高于它 */
const BLACK_MAX_LUMA = 40
const FREEZE_MIN_SECONDS = 3
/** 冻结检测的窗口:固定从 2 秒起报,再按门槛过滤;门槛被调低时跟着调低 */
const FREEZE_DETECT_SECONDS = 2
/** 静音超过这个秒数报出来:旁白之间的空档、片尾的空白 */
const SILENCE_MIN_SECONDS = 2
const SILENCE_NOISE_DB = -50

/**
 * 体检阈值。这些都是"品味的代理指标":缺省值只是默认建议,不是硬规矩。
 * 调用方(agent)可以按这部片子覆盖;覆盖由调用方记进决策日志,工具本身不拦。
 */
export interface ReviewLimits {
  /** 整体响度目标(LUFS) */
  loudTarget?: number
  /** 响度允许偏离目标多少 */
  loudTolerance?: number
  /** 真峰值上限(dBFS) */
  truePeakCeiling?: number
  /** 黑帧至少多长才报(秒) */
  blackMinSeconds?: number
  /** 一帧里最亮像素的亮度(0–255)超过它就不算黑帧:近黑底上零星几个亮字是内容,不是黑场 */
  blackMaxLuma?: number
  /** 画面静止至少多长才报(秒) */
  freezeMinSeconds?: number
  /** 字幕与正文的字号下限,按画高的比例算(0.045 = 1080p 下的 48.6px);有意的小标注不受它约束 */
  minFontShare?: number
  /** 静音至少多长才报(秒) */
  silenceMinSeconds?: number
  /** 静音判定的噪声门(dB) */
  silenceNoiseDb?: number
  /** 没标镜头、时长超过这个秒数的声音算配乐,更短的是音效 */
  musicMinSeconds?: number
  /** 旁白段内人声比配乐高多少 dB 才算清楚(低于它报 warning) */
  voiceOverMusicOk?: number
  /** 低于这个值报 error:配乐明显盖过旁白 */
  voiceOverMusicBlocker?: number
  /** 音效落在旁白里时至少要比人声低多少 dB */
  sfxUnderVoiceMin?: number
  /** 配乐被让路压到这个倍数以下,短促音效落在里面就算裸露 */
  sfxDuckedGainMax?: number
  /** 同一份音效素材、同一个音量出现这么多次就算原样复用(听感机械) */
  sfxRepeatMax?: number
  /** 一镜里超过这个比例的时间不动就报出来 */
  stillShare?: number
  /** 且不少于这么多秒 */
  stillMinSeconds?: number
  /** 镜头平均帧差低于它就算「几乎没在动」(见 motion.ts) */
  motionMinEnergy?: number
}

/** 镜头平均帧差低于它就算「几乎没在动」:实测静止画面在 0.2–0.5,缓慢推拉在 1–3 */
export const MOTION_MIN_ENERGY = 0.8

export const DEFAULT_REVIEW_LIMITS: Required<ReviewLimits> = {
  loudTarget: LOUD_TARGET,
  loudTolerance: LOUD_TOLERANCE,
  truePeakCeiling: TRUE_PEAK_CEILING,
  blackMinSeconds: BLACK_MIN_SECONDS,
  blackMaxLuma: BLACK_MAX_LUMA,
  freezeMinSeconds: FREEZE_MIN_SECONDS,
  minFontShare: 0.045,
  silenceMinSeconds: SILENCE_MIN_SECONDS,
  silenceNoiseDb: SILENCE_NOISE_DB,
  musicMinSeconds: 4,
  voiceOverMusicOk: 12,
  voiceOverMusicBlocker: 6,
  sfxUnderVoiceMin: 6,
  sfxDuckedGainMax: 0.5,
  sfxRepeatMax: 3,
  stillShare: 0.6,
  stillMinSeconds: 3,
  motionMinEnergy: MOTION_MIN_ENERGY,
}

/** 阈值合并:给了有限数字就用它,否则用缺省 */
export function resolveLimits(limits: ReviewLimits = {}): Required<ReviewLimits> {
  const out: Required<ReviewLimits> = { ...DEFAULT_REVIEW_LIMITS }
  for (const [key, value] of Object.entries(limits)) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key as keyof ReviewLimits] = value
  }
  return out
}

export function ffmpegPath(): string {
  return process.env.MOTIONSHOT_FFMPEG?.trim() || 'ffmpeg'
}

export function ffprobePath(): string {
  const custom = process.env.MOTIONSHOT_FFMPEG?.trim()
  return custom ? join(dirname(custom), 'ffprobe') : 'ffprobe'
}

interface Execution {
  code: number
  out: string
  err: string
}

function run(command: string, args: string[]): Promise<Execution> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')))
    child.once('error', reject)
    child.once('close', (code) => resolvePromise({ code: code ?? -1, out, err }))
  })
}

export interface StreamInfo {
  codec: string
  width?: number
  height?: number
  fps?: number
}

export interface Probe {
  duration: number
  streams: { video?: StreamInfo; audio?: StreamInfo }
}

export async function probe(file: string): Promise<Probe> {
  const result = await run(ffprobePath(), ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file])
  if (result.code !== 0) throw new Error(`ffprobe 失败(${file}):${result.err.slice(-400)}`)
  const data = JSON.parse(result.out) as {
    format?: { duration?: string }
    streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number; r_frame_rate?: string }>
  }
  const info = (kind: string): StreamInfo | undefined => {
    const stream = data.streams?.find((item) => item.codec_type === kind)
    if (!stream) return undefined
    const [num, den] = (stream.r_frame_rate ?? '0/1').split('/').map(Number)
    return {
      codec: stream.codec_name ?? '?',
      ...(stream.width ? { width: stream.width, height: stream.height } : {}),
      ...(num && den ? { fps: Math.round((num / den) * 100) / 100 } : {}),
    }
  }
  const video = info('video')
  const audio = info('audio')
  return { duration: Number(data.format?.duration ?? 0), streams: { ...(video ? { video } : {}), ...(audio ? { audio } : {}) } }
}

export interface Finding {
  level: 'error' | 'warning' | 'info'
  message: string
}

export interface ReviewReport {
  duration: number
  streams: { video?: StreamInfo; audio?: StreamInfo }
  /** 整体响度(LUFS);没有音轨或测不出时为 null */
  loudness: number | null
  /** 真峰值(dBFS);没有音轨或测不出时为 null */
  truePeak: number | null
  /** 黑帧区间(秒) */
  blacks: Array<[number, number]>
  /** 冻结区间(秒) */
  freezes: Array<[number, number]>
  /** 静音区间(秒) */
  silences: Array<[number, number]>
  findings: Finding[]
}

/** 从 ffmpeg 的 blackdetect/freezedetect/silencedetect/ebur128 日志里解析区间、响度与真峰值 */
export function parseDetectLog(log: string): Pick<ReviewReport, 'loudness' | 'truePeak' | 'blacks' | 'freezes' | 'silences'> {
  const { integrated, truePeak } = parseLoudness(log)
  const blacks: Array<[number, number]> = []
  const freezes: Array<[number, number]> = []
  const silences: Array<[number, number]> = []
  let freezeStart: number | null = null
  let silenceStart: number | null = null
  for (const line of log.split('\n')) {
    const black = /black_start:(\d+(?:\.\d+)?)\s+black_end:(\d+(?:\.\d+)?|-inf|NaN)/.exec(line)
    if (black) blacks.push([Number(black[1]), Number.isFinite(Number(black[2])) ? Number(black[2]) : Number(black[1])])
    const start = /freeze_start:\s*(\d+(?:\.\d+)?)/.exec(line)
    if (start) freezeStart = Number(start[1])
    const end = /freeze_end:\s*(\d+(?:\.\d+)?)/.exec(line)
    if (end && freezeStart !== null) {
      freezes.push([freezeStart, Number(end[1])])
      freezeStart = null
    }
    const quiet = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line)
    if (quiet) silenceStart = Math.max(0, Number(quiet[1]))
    const loud = /silence_end:\s*(-?\d+(?:\.\d+)?)/.exec(line)
    if (loud && silenceStart !== null) {
      silences.push([silenceStart, Number(loud[1])])
      silenceStart = null
    }
  }
  return { loudness: integrated, truePeak, blacks, freezes, silences }
}

/** 一帧里最亮像素的亮度(0–255);量不到返回 null */
async function frameMaxLuma(file: string, at: number): Promise<number | null> {
  const result = await run(ffmpegPath(), [
    '-v', 'error', '-ss', String(Math.max(0, at)), '-i', file, '-frames:v', '1',
    '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YMAX:file=-', '-f', 'null', '-',
  ])
  const hit = /lavfi\.signalstats\.YMAX=(-?\d+(?:\.\d+)?)/.exec(`${result.out}\n${result.err}`)
  if (!hit) return null
  const value = Number(hit[1])
  return Number.isFinite(value) ? value : null
}

/**
 * blackdetect 只看"多少像素够暗":近黑底上零星几个亮字(深色风格的片子整屏都是这样)也会被判成黑帧。
 * 区间里按 0.25 秒一格量最亮像素,有亮像素的格子挖掉,只留真正全黑的那几段——
 * 整段丢掉会漏掉夹在中间的真黑场,整段保留又会把深色风格整屏误报成黑帧。
 */
async function dropBlacksWithContent(file: string, blacks: Array<[number, number]>, maxLuma: number, minSeconds: number): Promise<Array<[number, number]>> {
  const kept: Array<[number, number]> = []
  for (const [start, end] of blacks) {
    const span = end - start
    if (!(span > 0)) continue
    const steps = Math.min(12, Math.max(3, Math.ceil(span / 0.25)))
    const step = span / steps
    let runStart: number | null = null
    for (let index = 0; index < steps; index++) {
      const luma = await frameMaxLuma(file, start + (index + 0.5) * step)
      const dark = luma === null || luma <= maxLuma
      if (dark && runStart === null) runStart = start + index * step
      if (runStart !== null && (!dark || index === steps - 1)) {
        const until = dark ? start + (index + 1) * step : start + index * step
        if (until - runStart >= minSeconds) kept.push([runStart, until])
        runStart = null
      }
    }
  }
  return kept
}

/** 审查:探测 + 黑帧/冻结/静音检测 + 响度与真峰值。阈值可以按片子覆盖(见 ReviewLimits) */
export async function review(file: string, limits: ReviewLimits = {}): Promise<ReviewReport> {
  if (!existsSync(file)) throw new Error(`成片不存在:${file}`)
  const L = resolveLimits(limits)
  const info = await probe(file)
  const args = ['-nostats', '-i', file, '-vf', `blackdetect=d=${L.blackMinSeconds}:pix_th=0.10,freezedetect=n=0.003:d=${Math.min(FREEZE_DETECT_SECONDS, L.freezeMinSeconds)}`]
  if (info.streams.audio) args.push('-af', `ebur128=peak=true,silencedetect=noise=${L.silenceNoiseDb}dB:d=${L.silenceMinSeconds}`)
  args.push('-f', 'null', '-')
  const result = await run(ffmpegPath(), args)
  const parsed = parseDetectLog(`${result.out}\n${result.err}`)
  const blacks = await dropBlacksWithContent(file, parsed.blacks, L.blackMaxLuma, L.blackMinSeconds)
  const findings: Finding[] = []
  for (const [start, end] of blacks) {
    if (end - start >= L.blackMinSeconds) findings.push({ level: 'warning', message: `${start.toFixed(2)}–${end.toFixed(2)}s 是黑帧` })
  }
  for (const [start, end] of parsed.freezes) {
    if (end - start >= L.freezeMinSeconds) findings.push({ level: 'warning', message: `${start.toFixed(2)}–${end.toFixed(2)}s 画面静止超过 ${L.freezeMinSeconds} 秒` })
  }
  for (const [start, end] of parsed.silences) {
    if (end - start >= L.silenceMinSeconds) findings.push({ level: 'warning', message: `${start.toFixed(2)}–${end.toFixed(2)}s 没有声音(超过 ${L.silenceMinSeconds} 秒)` })
  }
  if (parsed.loudness !== null && Math.abs(parsed.loudness - L.loudTarget) > L.loudTolerance) {
    findings.push({ level: 'warning', message: `整体响度 ${parsed.loudness} LUFS,目标 ${L.loudTarget} ±${L.loudTolerance}` })
  }
  if (parsed.truePeak !== null && parsed.truePeak > L.truePeakCeiling) {
    findings.push({ level: 'warning', message: `真峰值 ${parsed.truePeak} dBFS 超过上限 ${L.truePeakCeiling}` })
  }
  if (!info.streams.audio) findings.push({ level: 'info', message: '成片没有音轨(默片)' })
  findings.push({
    level: 'info',
    message: `时长 ${info.duration.toFixed(2)}s,${info.streams.video?.width}×${info.streams.video?.height},${info.streams.video?.fps ?? '?'}fps`,
  })
  return { duration: info.duration, streams: info.streams, ...parsed, blacks, findings }
}

/**
 * 从成片取一帧写成图片(海报)。at 落在片长之外时取首帧或结尾帧。
 */
export async function grabFrame(file: string, at: number, out: string): Promise<void> {
  const info = await probe(file)
  const when = Math.min(Math.max(at, 0), Math.max(info.duration - 0.1, 0))
  const result = await run(ffmpegPath(), ['-v', 'error', '-y', '-ss', String(when), '-i', file, '-frames:v', '1', '-update', '1', out])
  if (result.code !== 0 || !existsSync(out)) throw new Error(`取帧失败(${at}s):${result.err.slice(-400)}`)
}

export interface Loudness {
  /** 整体响度(LUFS);没有音轨或测不出时为 null */
  integrated: number | null
  /** 真峰值(dBFS);没有音轨或测不出时为 null */
  truePeak: number | null
}

export interface LoudnessFix {
  /** 是否改写了音频 */
  applied: boolean
  gainDb: number | null
  before: number | null
  after: number | null
  /** 归一之后的真峰值(dBFS);限幅是否真的守住上限,看这个数 */
  truePeakAfter?: number | null
  /** 没有改写的原因(没有音轨、本来就在目标上、改写失败);撞到峰值上限只提到一半时,写明还差多少、怎么接着做 */
  reason?: string
  /** 真峰值顶到上限、没能提到目标 */
  capped?: boolean
  /** 峰值余量不够,靠限幅器把峰值压在上限里才提到目标 */
  limited?: boolean
  /** 峰值余量不够、限幅也补不齐,靠动态响度归一(增益随内容走)才提到目标 */
  dynamic?: boolean
}

/** 从 ebur128 的日志里取整体响度与真峰值:有结尾汇总取汇总,否则取最后一个读数 */
export function parseLoudness(log: string): Loudness {
  const at = log.lastIndexOf('Summary:')
  const summary = at < 0 ? '' : log.slice(at)
  const pick = (text: string, pattern: RegExp): number | null => {
    const hit = [...text.matchAll(pattern)].pop()
    return hit ? Number(hit[1]) : null
  }
  // 汇总被截断(只剩 Summary: 那一行)时退回整段日志,取最后一个逐帧读数
  return {
    integrated: pick(summary, /\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS/g) ?? pick(log, /\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS/g),
    truePeak: pick(summary, /\bPeak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/g) ?? pick(log, /\bPeak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/g),
  }
}

/** 整体响度与真峰值;只解码声音,所以长片也快。没有音轨时都是 null */
export async function measureLoudness(file: string): Promise<Loudness> {
  const info = await probe(file)
  if (!info.streams.audio) return { integrated: null, truePeak: null }
  const result = await run(ffmpegPath(), ['-nostats', '-vn', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'])
  return parseLoudness(`${result.out}\n${result.err}`)
}

/** 素材里一段的响度(LUFS):量某个片段实际用到的那一段;量不出来返回 null */
export async function measureSegmentLoudness(file: string, start: number, seconds: number): Promise<number | null> {
  if (!(seconds > 0)) return null
  const result = await run(ffmpegPath(), ['-nostats', '-vn', '-ss', String(Math.max(0, start)), '-t', String(seconds), '-i', file, '-af', 'ebur128', '-f', 'null', '-'])
  if (result.code !== 0) return null
  return parseLoudness(`${result.out}\n${result.err}`).integrated
}

/**
 * 素材里一段的采样峰值(dBFS):量某个片段实际用到的那一段;量不出来返回 null。
 * 短音效(< 0.4 秒)用 ebur128 量不出响度——它的积分窗要 400 毫秒,量不到就返回 -70 LUFS 的地板值,
 * 拿这个数去比"音效有没有压过人声"永远是"低 60 多 dB",检查等于没有。短促的声音用峰值比才对。
 */
export async function measureSegmentPeak(file: string, start: number, seconds: number): Promise<number | null> {
  if (!(seconds > 0)) return null
  const result = await run(ffmpegPath(), ['-nostats', '-vn', '-ss', String(Math.max(0, start)), '-t', String(seconds), '-i', file, '-af', 'volumedetect', '-f', 'null', '-'])
  if (result.code !== 0) return null
  const hit = /max_volume:\s*(-?\d+(?:\.\d+)?|-?inf)\s*dB/.exec(`${result.out}\n${result.err}`)
  if (!hit) return null
  const value = Number(hit[1])
  return Number.isFinite(value) ? value : null
}

/** ebur128 量得出积分响度的最短时长(秒):比它短的素材一律返回地板值,不能当真 */
export const LOUDNESS_MIN_SECONDS = 0.4

/**
 * 限幅最多替线性增益补多少 dB:再多就是在压动态了,那属于混音的问题,不是归一的问题。
 */
const MAX_LIMIT_DB = 6

/** 从 loudnorm 第一遍的 JSON 汇总里取整片参数;量不出来返回 null(动态归一就不做了) */
export function parseLoudnormMeasure(log: string): { integrated: number; truePeak: number; lra: number; threshold: number } | null {
  const hit = /\{[^{}]*"input_i"[^{}]*\}/.exec(log)
  if (!hit) return null
  try {
    const parsed = JSON.parse(hit[0]) as Record<string, string>
    const integrated = Number(parsed.input_i)
    const truePeak = Number(parsed.input_tp)
    const lra = Number(parsed.input_lra)
    const threshold = Number(parsed.input_thresh)
    if (![integrated, truePeak, lra, threshold].every((value) => Number.isFinite(value))) return null
    return { integrated, truePeak, lra, threshold }
  } catch {
    return null
  }
}

/**
 * 两遍 loudnorm 的动态响度归一:第一遍量整片参数,第二遍照着做(增益随内容走)。
 * 线性增益与限幅都够不着目标时才轮到它:m600 首跑那类「整体偏低、峰值顶满」的混音
 * (实测 -21.1 LUFS、真峰值顶上限,峰均差 20 dB)只有这条路能到目标——安静的段落提得多、
 * 顶格的瞬态压得住,不是整片加同一个增益。
 * loudnorm 只保证编码前的真峰值:AAC 编码后还会再涨,所以 TP 逐档留余量重做,量到守住上限为止;
 * 三档都守不住、或 loudnorm 量不出参数,就返回 null,由调用方退回线性增益。
 */
async function dynamicNormalize(file: string, apply: (filter: string) => Promise<Loudness | null>): Promise<Loudness | null> {
  const measured = await run(ffmpegPath(), ['-nostats', '-vn', '-i', file, '-af', 'loudnorm=print_format=json', '-f', 'null', '-'])
  const input = measured.code === 0 ? parseLoudnormMeasure(`${measured.out}\n${measured.err}`) : null
  if (!input) return null
  for (const margin of [2, 3, 4]) {
    const filter = `loudnorm=I=${LOUD_TARGET}:TP=${TRUE_PEAK_CEILING - margin}:LRA=${Math.max(1, Math.min(11, Math.round(input.lra * 10) / 10))}:measured_I=${input.integrated}:measured_TP=${input.truePeak}:measured_LRA=${input.lra}:measured_thresh=${input.threshold}:linear=false,aresample=48000`
    const after = await apply(filter)
    if (after && after.integrated !== null && after.integrated >= LOUD_TARGET - 1 && (after.truePeak === null || after.truePeak <= TRUE_PEAK_CEILING)) return after
  }
  return null
}

/**
 * 把成片的整体响度调到目标。
 * 峰值余量够时只加线性增益(不压限、不改变动态);余量不够时先用限幅器把峰值压在上限里;
 * 差距超过限幅能补的范围时退一步用动态响度归一,照样把整体响度提到目标——
 * m600 首跑实测 -21.1 LUFS:峰均差 20 dB,线性增益没有余量、限幅补不齐,
 * 只回一句「压到上限」等于归一没生效,成片差着 7 dB 交付。
 * 这三条路都走不通(动态归一也失败),才退回不超上限的线性增益——宁可响度不到目标,也不留一个顶穿上限的成片。
 * 本来就在目标上的原样不动。
 */
export async function normalizeLoudness(file: string): Promise<LoudnessFix> {
  const untouched = (reason: string, integrated: number | null, gainDb: number | null = null): LoudnessFix => ({ applied: false, gainDb, before: integrated, after: integrated, reason })
  const before = await measureLoudness(file)
  if (before.integrated === null || !Number.isFinite(before.integrated)) return untouched('没有音轨或测不出响度', null)
  const wanted = LOUD_TARGET - before.integrated
  const headroom = before.truePeak !== null && Number.isFinite(before.truePeak) ? TRUE_PEAK_CEILING - before.truePeak : Number.POSITIVE_INFINITY
  const gain = Math.min(wanted, headroom)
  if (Math.abs(wanted) < 0.1) return untouched('本来就在目标上', before.integrated, 0)
  // 线性增益够不着目标(峰值余量不够)且差得不多:限幅器把峰值压在上限里,响度照样到目标
  const limited = wanted > headroom + 0.1 && wanted - headroom <= MAX_LIMIT_DB
  const extension = extname(file).toLowerCase() || '.mp4'
  const temp = `${file}.loudnorm-${process.pid}${extension}`
  // 画面原样拷贝,只重新编码声音
  const audio = extension === '.webm' ? ['-c:a', 'libopus', '-b:a', '128k'] : ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart']
  // 每一遍都从原片重做:压完量一次真峰值,没守住上限就把限幅再压低一档,免得增益叠上去
  const apply = async (filter: string): Promise<Loudness | null> => {
    const result = await run(ffmpegPath(), ['-v', 'error', '-y', '-i', file, '-af', filter, '-c:v', 'copy', ...audio, temp])
    if (result.code !== 0 || !existsSync(temp)) {
      rmSync(temp, { force: true })
      return null
    }
    return measureLoudness(temp)
  }
  // alimiter 压的是采样峰值,编码成 AAC 后真峰值还会再涨:先留 2 dB 余量,没守住就一档一档往下压
  let after: Loudness | null = null
  let held = false
  if (limited) {
    for (const margin of [2, 3, 4]) {
      const limit = Math.pow(10, (TRUE_PEAK_CEILING - margin) / 20)
      after = await apply(`volume=${wanted.toFixed(2)}dB,alimiter=limit=${limit.toFixed(4)}:attack=5:release=60:level=false`)
      if (!after) return untouched('响度归一失败:限幅那一遍没跑成', before.integrated)
      if (after.truePeak === null || after.truePeak <= TRUE_PEAK_CEILING) {
        held = true
        break
      }
    }
  }
  // 线性增益到不了目标、限幅也没守住上限:动态响度归一,增益随内容走。
  // 线性本来够用的不进这条路:那是一遍干净的增益,不做动态处理。
  let dynamic = false
  if ((limited && !held) || (!limited && wanted > gain + 0.1)) {
    const moved = await dynamicNormalize(file, apply)
    if (moved) {
      after = moved
      dynamic = true
    }
  }
  // 动态归一也走不通:退回只加不超上限的线性增益,宁可响度不到目标也不让真峰值顶穿
  if (!after || (!held && !dynamic)) {
    after = await apply(`volume=${gain.toFixed(2)}dB`)
    if (!after) return untouched('响度归一失败:增益那一遍没跑成', before.integrated)
  }
  renameSync(temp, file)
  const limitedHeld = limited && held
  // 峰值余量不够、只提到一半:把差多少说清楚,并给一条能接着做的路——不然模型只会把"响度不达标"写进交付说明
  const capped = !limitedHeld && !dynamic && gain < wanted - 0.1
  return {
    applied: true,
    gainDb: Math.round((limitedHeld || dynamic ? (after.integrated ?? before.integrated) - before.integrated : gain) * 100) / 100,
    before: before.integrated,
    after: after.integrated,
    truePeakAfter: after.truePeak,
    ...(limitedHeld ? { limited: true } : {}),
    ...(dynamic ? { dynamic: true } : {}),
    ...(capped
      ? {
          capped: true,
          reason: `真峰值已到上限(${TRUE_PEAK_CEILING} dBFS),只提到 ${after.integrated ?? before.integrated} LUFS,离目标 ${LOUD_TARGET} 还差 ${Math.round((wanted - gain) * 10) / 10} dB,${limited ? `限幅压到 4 dB 余量仍没守住上限(${after.truePeak ?? '?'} dBFS),` : ''}超过限幅能补的 ${MAX_LIMIT_DB} dB:某一轨的峰值占满了峰值余量。峰值来自旁白(人声),就压低旁白片段的 volume(或重新生成旁白)再混音;来自配乐或音效,就给它们加静态 volume 让出峰值或重新生成配乐;改完重新渲染。`,
        }
      : {}),
  }
}

/** 联系表每格的宽度(像素)、每行格数与整张图的长边上限 */
export const SHEET_CELL_WIDTH = 320
export const SHEET_COLUMNS = 6
export const SHEET_MAX_EDGE = 4000
/** 联系表超过这个体积,给模型看图的那一侧会直接丢掉它(agent 与审片都是 6MB 上限) */
export const MAX_SHEET_BYTES = 6_000_000

/**
 * 联系表的排布:固定每行 6 格、末行补黑;格子太多时加大抽帧间隔,让长边不超过上限。
 * 早先按「能整除帧数的最大列数」选列,而 1 能整除任何数——帧数除不尽 2–6 时会退化成单列,
 * 5 分钟的片子因此拼出一条 320×54180 的竖条,模型与审片都读不了。
 */
export function sheetLayout(duration: number, step: number, aspect = 16 / 9): { step: number; columns: number; rows: number; frames: number } {
  const safeStep = Math.max(0.2, Number.isFinite(step) && step > 0 ? step : 1)
  const seconds = Number.isFinite(duration) && duration > 0 ? duration : 0
  const wanted = Math.max(1, Math.ceil(seconds / safeStep))
  const cellHeight = Math.max(2, Math.round(SHEET_CELL_WIDTH / (aspect > 0 ? aspect : 16 / 9) / 2) * 2)
  const maxRows = Math.max(1, Math.floor(SHEET_MAX_EDGE / cellHeight))
  const capacity = maxRows * SHEET_COLUMNS
  if (wanted <= capacity) {
    const columns = Math.min(SHEET_COLUMNS, wanted)
    return { step: safeStep, columns, rows: Math.ceil(wanted / columns), frames: wanted }
  }
  // 间隔略大一点:fps 滤镜按间隔取整,正好卡在边界上会多出一格,被 tile 挤进第二张图里
  return { step: (seconds / capacity) * 1.001, columns: SHEET_COLUMNS, rows: maxRows, frames: capacity }
}

/** 联系表:每 step 秒一帧,拼成一张图(每行 6 格;片子太长时自动加大间隔,长边不超过 4000) */
export async function contactSheet(file: string, options: { step?: number } = {}): Promise<string> {
  const info = await probe(file)
  const video = info.streams.video
  const aspect = video?.width && video?.height ? video.width / video.height : 16 / 9
  const layout = sheetLayout(info.duration, options.step ?? 1, aspect)
  const out = join(mkdtempSync(join(tmpdir(), 'motionshot-sheet-')), 'sheet.png')
  const result = await run(ffmpegPath(), [
    '-v', 'error', '-y', '-i', file, '-vf', `fps=1/${layout.step},scale=${SHEET_CELL_WIDTH}:-2,tile=${layout.columns}x${layout.rows}`, '-frames:v', '1', out,
  ])
  if (result.code !== 0) throw new Error(`联系表生成失败:${result.err.slice(-400)}`)
  return out
}

/** 跨段一致性抽查里的一段:成片时间轴上的起止秒 */
export interface ReviewSpan {
  id: string
  title?: string
  from: number
  until: number
}

/** 每段默认抽几帧:够看出配色、字号、字体有没有漂移,又不至于把图拼得读不出字 */
export const CONSISTENCY_PER_SPAN = 3

/**
 * 跨段一致性抽查的取帧时刻:每段 per 帧,均匀落在段内并避开首尾各一成
 * (段首尾常是转场、片头片尾,最容易例外,不代表这一段的常态)。
 * 段数多到一屏放不下时减少每段的帧数,总帧数不超过 capacity。
 */
export function spanSamples(spans: ReviewSpan[], duration: number, per = CONSISTENCY_PER_SPAN, capacity = Number.POSITIVE_INFINITY): Array<{ id: string; at: number }> {
  const usable = spans.filter((span) => span.until > span.from)
  const frames = Math.max(1, Math.min(per, Math.floor(capacity / Math.max(1, usable.length))))
  const samples: Array<{ id: string; at: number }> = []
  for (const span of usable) {
    const end = duration > 0 ? Math.min(span.until, duration) : span.until
    const length = end - span.from
    if (!(length > 0)) continue
    for (let index = 0; index < frames; index++) {
      const share = (index + 0.5) / frames
      samples.push({ id: span.id, at: Math.round((span.from + length * (0.1 + 0.8 * share)) * 1000) / 1000 })
    }
  }
  return samples
}

export interface ConsistencySheet {
  /** 拼好的抽查图 */
  image: string
  /** 取了哪些时刻(按图里从左到右、从上到下的顺序) */
  samples: Array<{ id: string; at: number }>
  columns: number
  rows: number
}

/**
 * 跨段一致性抽查图:每段抽几帧,按段顺序拼成一张小图。
 * 长片整片审片不拼整片联系表(每格 320 像素、1 fps,读不出东西还贵):数字体检照跑,画面只抽查跨段有没有漂移。
 * out 不给时图落在临时目录里,由调用方负责删掉。
 */
export async function consistencySheet(file: string, spans: ReviewSpan[], options: { per?: number; out?: string } = {}): Promise<ConsistencySheet> {
  const info = await probe(file)
  const video = info.streams.video
  const aspect = video?.width && video?.height ? video.width / video.height : 16 / 9
  const cellHeight = Math.max(2, Math.round(SHEET_CELL_WIDTH / aspect / 2) * 2)
  const capacity = Math.max(1, Math.floor(SHEET_MAX_EDGE / cellHeight)) * SHEET_COLUMNS
  const samples = spanSamples(spans, info.duration, options.per ?? CONSISTENCY_PER_SPAN, capacity)
  if (samples.length === 0) throw new Error('跨段一致性抽查:没有可取帧的段(段落的起止要在成片时长之内)')
  const frames = mkdtempSync(join(tmpdir(), 'motionshot-consistency-'))
  const out = options.out ?? join(frames, 'consistency.png')
  try {
    for (const [index, sample] of samples.entries()) {
      // 取帧时刻夹在片长之内;probe 只做一次,不必每帧都问一遍
      const when = Math.min(Math.max(sample.at, 0), Math.max(info.duration - 0.1, 0))
      const frame = join(frames, `f-${String(index + 1).padStart(4, '0')}.jpg`)
      const result = await run(ffmpegPath(), ['-v', 'error', '-y', '-ss', String(when), '-i', file, '-frames:v', '1', '-update', '1', frame])
      if (result.code !== 0 || !existsSync(frame)) throw new Error(`跨段一致性抽查取帧失败(${sample.id} @ ${sample.at}s):${result.err.slice(-400)}`)
    }
    const columns = Math.min(SHEET_COLUMNS, samples.length)
    const rows = Math.ceil(samples.length / columns)
    const tiled = await run(ffmpegPath(), [
      '-v', 'error', '-y', '-start_number', '1', '-i', join(frames, 'f-%04d.jpg'), '-vf', `scale=${SHEET_CELL_WIDTH}:-2,tile=${columns}x${rows}`, '-frames:v', '1', out,
    ])
    if (tiled.code !== 0 || !existsSync(out)) throw new Error(`跨段一致性抽查图生成失败:${tiled.err.slice(-400)}`)
    return { image: out, samples, columns, rows }
  } finally {
    // 帧是中间产物:图已经拼好,临时目录里只剩它们(out 不在临时目录里时一并清掉)
    if (options.out) rmSync(frames, { recursive: true, force: true })
  }
}

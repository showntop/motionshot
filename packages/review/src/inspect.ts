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
  /** 画面静止至少多长才报(秒) */
  freezeMinSeconds?: number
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
  /** 一镜里超过这个比例的时间不动就报出来 */
  stillShare?: number
  /** 且不少于这么多秒 */
  stillMinSeconds?: number
}

export const DEFAULT_REVIEW_LIMITS: Required<ReviewLimits> = {
  loudTarget: LOUD_TARGET,
  loudTolerance: LOUD_TOLERANCE,
  truePeakCeiling: TRUE_PEAK_CEILING,
  blackMinSeconds: BLACK_MIN_SECONDS,
  freezeMinSeconds: FREEZE_MIN_SECONDS,
  silenceMinSeconds: SILENCE_MIN_SECONDS,
  silenceNoiseDb: SILENCE_NOISE_DB,
  musicMinSeconds: 4,
  voiceOverMusicOk: 12,
  voiceOverMusicBlocker: 6,
  sfxUnderVoiceMin: 6,
  stillShare: 0.6,
  stillMinSeconds: 3,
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
  const findings: Finding[] = []
  for (const [start, end] of parsed.blacks) {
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
  return { duration: info.duration, streams: info.streams, ...parsed, findings }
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
  /** 没有改写的原因(没有音轨、本来就在目标上、改写失败);撞到峰值上限只提到一半时,写明还差多少、怎么接着做 */
  reason?: string
  /** 真峰值顶到上限、没能提到目标 */
  capped?: boolean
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
 * 把成片的整体响度调到目标:只加线性增益,不压限、不改变动态。
 * 峰值余量不够时少提一些(留给编码的上限);本来就在目标上的原样不动。
 */
export async function normalizeLoudness(file: string): Promise<LoudnessFix> {
  const untouched = (reason: string, integrated: number | null, gainDb: number | null = null): LoudnessFix => ({ applied: false, gainDb, before: integrated, after: integrated, reason })
  const before = await measureLoudness(file)
  if (before.integrated === null || !Number.isFinite(before.integrated)) return untouched('没有音轨或测不出响度', null)
  const wanted = LOUD_TARGET - before.integrated
  const headroom = before.truePeak !== null && Number.isFinite(before.truePeak) ? TRUE_PEAK_CEILING - before.truePeak : Number.POSITIVE_INFINITY
  const gain = Math.min(wanted, headroom)
  if (Math.abs(gain) < 0.1) return untouched('本来就在目标上', before.integrated, 0)
  const extension = extname(file).toLowerCase() || '.mp4'
  const temp = `${file}.loudnorm-${process.pid}${extension}`
  // 画面原样拷贝,只重新编码声音
  const audio = extension === '.webm' ? ['-c:a', 'libopus', '-b:a', '128k'] : ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart']
  const result = await run(ffmpegPath(), ['-v', 'error', '-y', '-i', file, '-af', `volume=${gain.toFixed(2)}dB`, '-c:v', 'copy', ...audio, temp])
  if (result.code !== 0 || !existsSync(temp)) {
    rmSync(temp, { force: true })
    return untouched(`响度归一失败:${result.err.slice(-300)}`, before.integrated)
  }
  renameSync(temp, file)
  const after = await measureLoudness(file)
  // 峰值余量不够、只提到一半:把差多少说清楚,并给一条能接着做的路——不然模型只会把"响度不达标"写进交付说明
  const capped = gain < wanted - 0.1
  return {
    applied: true,
    gainDb: Math.round(gain * 100) / 100,
    before: before.integrated,
    after: after.integrated,
    ...(capped
      ? {
          capped: true,
          reason: `真峰值已到上限(${TRUE_PEAK_CEILING} dBFS),只提到 ${after.integrated ?? before.integrated} LUFS,离目标 ${LOUD_TARGET} 还差 ${Math.round((wanted - gain) * 10) / 10} dB:用 mix_audio 提高人声电平,或给配乐与音效加静态 volume 让出峰值。`,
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

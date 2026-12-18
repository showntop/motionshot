// @motionshot/review — 运动质量:按镜的帧差能量与运动条。
//
// 体检原来只有「黑帧 / 冻结 / 镜头里长时间不动」,评不了「动作强不强」:
// 冻结检测的门槛是整段画面完全不动,而缓慢的推拉、元素轻微位移它一律放过。
// 这里量的是相邻取样帧的亮度差(0–255):它是「这一镜有多少像素在变」的粗略代理,不是审美判断。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { ffmpegPath, MOTION_MIN_ENERGY, type Finding } from './inspect.js'

/** 一镜在成片时间轴上的位置 */
export interface ShotSpan {
  shot: string
  at: number
  seconds: number
}

export interface MotionSample {
  /** 成片时间(秒) */
  at: number
  /** 与上一取样帧的亮度差(0–255) */
  energy: number
}

export interface ShotMotion extends ShotSpan {
  /** 这一镜的平均帧差 */
  energy: number
  /** 这一镜里取样到的最大帧差 */
  peak: number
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

/**
 * 整片一趟量出每 1/fps 秒的帧差。缺省每秒 5 次:再密对「这一镜有没有在动」没有额外信息,再疏会漏掉短促的动作。
 * 取样帧缩到 320 宽再比:全分辨率的编码噪声会把「不动」抬成「在动」。
 */
export async function motionProfile(file: string, options: { fps?: number; width?: number } = {}): Promise<MotionSample[]> {
  if (!existsSync(file)) throw new Error(`成片不存在:${file}`)
  const fps = options.fps && options.fps > 0 ? options.fps : 5
  const width = options.width && options.width > 0 ? Math.round(options.width) : 320
  const result = await run(ffmpegPath(), [
    '-v', 'error', '-i', file,
    '-vf', `fps=${fps},scale=${width}:-2,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-`,
    '-f', 'null', '-',
  ])
  if (result.code !== 0) throw new Error(`量运动能量失败:${result.err.slice(-400)}`)
  return parseMotionLog(result.out)
}

/** 从 metadata=print 的输出里读出「时间 → 帧差」 */
export function parseMotionLog(log: string): MotionSample[] {
  const samples: MotionSample[] = []
  let at: number | null = null
  for (const line of log.split('\n')) {
    const time = /pts_time:\s*(-?\d+(?:\.\d+)?)/.exec(line)
    if (time) {
      at = Number(time[1])
      continue
    }
    const energy = /lavfi\.signalstats\.YAVG=\s*(-?\d+(?:\.\d+)?)/.exec(line)
    if (energy && at !== null) {
      samples.push({ at, energy: Math.max(0, Number(energy[1])) })
      at = null
    }
  }
  return samples
}

/** 按镜汇总:落在这一镜时间里的取样帧算它的;一镜一个取样都没有就记 0(它太短,量不出来) */
export function shotMotion(samples: MotionSample[], shots: ShotSpan[]): ShotMotion[] {
  return shots.map((shot) => {
    const end = shot.at + Math.max(0, shot.seconds)
    const inside = samples.filter((sample) => sample.at >= shot.at - 0.001 && sample.at < end - 0.001)
    const energy = inside.length === 0 ? 0 : inside.reduce((sum, sample) => sum + sample.energy, 0) / inside.length
    const peak = inside.reduce((max, sample) => Math.max(max, sample.energy), 0)
    return { ...shot, energy: Math.round(energy * 100) / 100, peak: Math.round(peak * 100) / 100 }
  })
}

/** 运动条:从 at 起每隔 interval 秒取一帧,拼成一行。给审片看缓动、运镜与卡顿,单帧看不出来 */
export async function motionStrip(file: string, at: number, out: string, options: { frames?: number; interval?: number; width?: number } = {}): Promise<string> {
  if (!existsSync(file)) throw new Error(`成片不存在:${file}`)
  const frames = options.frames && options.frames >= 2 ? Math.min(Math.round(options.frames), 12) : 6
  const interval = options.interval && options.interval > 0 ? options.interval : 0.15
  const width = options.width && options.width > 0 ? Math.round(options.width) : 480
  const start = Math.max(0, at)
  const result = await run(ffmpegPath(), [
    '-v', 'error', '-y', '-ss', String(start), '-t', String(frames * interval + 0.05), '-i', file,
    '-vf', `fps=${Math.round((1 / interval) * 1000) / 1000},scale=${width}:-2,tile=${frames}x1`,
    '-frames:v', '1', '-update', '1', out,
  ])
  if (result.code !== 0 || !existsSync(out)) throw new Error(`运动条生成失败(${at}s):${result.err.slice(-400)}`)
  return out
}

/** 短于这个秒数的镜头不报:一镜本来就短,量不出运动 */
const MIN_SECONDS = 2

/** 运动能量进体检报告:只报「几乎没在动」的镜头,外加一条全片概览;数字是代理指标,不是审美结论 */
export function motionFindings(motions: ShotMotion[], minEnergy = MOTION_MIN_ENERGY): Finding[] {
  const findings: Finding[] = []
  const measured = motions.filter((item) => item.seconds >= MIN_SECONDS)
  for (const item of measured) {
    if (item.energy >= minEnergy) continue
    findings.push({
      level: 'warning',
      message: `镜头 ${item.shot} 几乎没有运动:平均帧差 ${item.energy}(下限 ${minEnergy},${item.seconds.toFixed(1)} 秒)。给它一个动作:推拉、位移、元素依次出场都行;确实要静场就在交付说明里写明`,
    })
  }
  if (measured.length > 0) {
    const average = measured.reduce((sum, item) => sum + item.energy, 0) / measured.length
    const quietest = measured.reduce((min, item) => (item.energy < min.energy ? item : min))
    findings.push({
      level: 'info',
      message: `运动能量:${measured.length} 镜平均帧差 ${average.toFixed(2)},最静的是镜头 ${quietest.shot}(${quietest.energy}),最活跃 ${Math.max(...measured.map((item) => item.peak)).toFixed(2)}`,
    })
  }
  return findings
}

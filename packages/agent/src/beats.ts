// @motionshot/agent — 拍点分析:从配乐里量出 BPM 与拍点。
//
// 外部生成的配乐不给拍点,切点对拍就无从谈起。这里用起音包络 + 自相关做节奏估计:纯计算、零依赖。
// 诚实优先:铺底音与散板量不出稳定节拍(合成配乐的自相关峰值只有 0.02–0.15),
// 这种情况下返回 usable=false,让调用方按自由速度处理,而不是给一串可能错的拍点。
import { spawn } from 'node:child_process'
import { ffmpegPath } from '@motionshot/review'

export interface BeatAnalysis {
  /** 量出来的速度(每分钟拍数);没量出来是 0 */
  bpm: number
  /** 拍点(秒);没量出来是空数组 */
  beats: number[]
  /** 0–1:自相关峰值占满分的比例,越高越像有稳定节拍 */
  confidence: number
  /** 能不能拿来对拍:置信度不够就别用 */
  usable: boolean
  /** 给人看的一句话 */
  note: string
}

/** 置信度低于它就不给拍点:宁可说「量不出」,也不给一串可能错的 */
export const MIN_BEAT_CONFIDENCE = 0.35
/** 起音包络的稀疏度上限(平均/峰值):超过它说明起音到处都在,像铺底音而不是鼓点 */
export const MAX_ONSET_DENSITY = 0.25
/** 取样率:够量节拍了,再高只是多花时间 */
const SAMPLE_RATE = 22_050
/** 包络的步长:10 毫秒一格,一分钟 6000 格 */
const HOP_SECONDS = 0.01

/** 把音频解码成单声道浮点样本 */
export async function decodeMono(file: string, sampleRate = SAMPLE_RATE): Promise<Float32Array> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(ffmpegPath(), ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', '-'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let err = ''
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')))
    child.once('error', reject)
    child.once('close', (code) => {
      if (code !== 0) return reject(new Error(`解码音频失败:${err.slice(-300)}`))
      const buffer = Buffer.concat(chunks)
      const samples = new Float32Array(Math.floor(buffer.length / 4))
      for (let index = 0; index < samples.length; index++) samples[index] = buffer.readFloatLE(index * 4)
      resolvePromise(samples)
    })
  })
}

/** 起音包络:每格一帧的能量,取相邻两格的正向差(声音突然变响才算起音) */
export function onsetEnvelope(samples: Float32Array, sampleRate: number): Float32Array {
  const hop = Math.max(1, Math.round(sampleRate * HOP_SECONDS))
  const frame = hop * 2
  const count = Math.max(0, Math.floor((samples.length - frame) / hop))
  const energy = new Float32Array(count)
  for (let index = 0; index < count; index++) {
    let sum = 0
    const start = index * hop
    for (let offset = 0; offset < frame; offset++) sum += samples[start + offset]! * samples[start + offset]!
    energy[index] = Math.sqrt(sum / frame)
  }
  const onset = new Float32Array(count)
  for (let index = 1; index < count; index++) onset[index] = Math.max(0, energy[index]! - energy[index - 1]!)
  // 去掉均值:直流分量会让所有延迟的自相关都一样高
  let mean = 0
  for (const value of onset) mean += value
  mean /= Math.max(1, count)
  for (let index = 0; index < count; index++) onset[index] = Math.max(0, onset[index]! - mean)
  return onset
}

/**
 * 从样本里量节拍。bpmHint 给了就只在它 ±15% 附近找(避免半速/倍速错判);
 * 没给就在 60–180 之间找,再用抛物线插值把速度定得更准。
 */
export function analyzeBeats(samples: Float32Array, sampleRate: number, options: { bpmHint?: number; minBpm?: number; maxBpm?: number } = {}): BeatAnalysis {
  const envelope = onsetEnvelope(samples, sampleRate)
  const framesPerSecond = 1 / HOP_SECONDS
  const duration = samples.length / sampleRate
  const empty = (note: string): BeatAnalysis => ({ bpm: 0, beats: [], confidence: 0, usable: false, note })
  if (envelope.length < framesPerSecond * 2) return empty('音频太短,量不出节拍')

  let total = 0
  for (const value of envelope) total += value * value
  if (!(total > 0)) return empty('整段没有起音(静音或纯铺底),量不出节拍')

  const hint = options.bpmHint && options.bpmHint > 0 ? options.bpmHint : null
  const minBpm = hint ? hint * 0.85 : (options.minBpm ?? 60)
  const maxBpm = hint ? hint * 1.15 : (options.maxBpm ?? 180)
  const minLag = Math.max(2, Math.floor((60 / maxBpm) * framesPerSecond))
  const maxLag = Math.min(envelope.length - 1, Math.ceil((60 / minBpm) * framesPerSecond))
  if (maxLag <= minLag) return empty('速度范围太窄,量不出节拍')

  const correlation = (lag: number): number => {
    let sum = 0
    for (let index = 0; index + lag < envelope.length; index++) sum += envelope[index]! * envelope[index + lag]!
    return sum
  }
  let bestLag = minLag
  let best = -1
  const scores = new Map<number, number>()
  for (let lag = minLag; lag <= maxLag; lag++) {
    const score = correlation(lag)
    scores.set(lag, score)
    if (score > best) {
      best = score
      bestLag = lag
    }
  }
  const confidence = Math.max(0, Math.min(1, best / total))

  // 稀疏度:真鼓点的起音集中在少数几格,铺底音的包络则到处都在微微起伏。
  // 恒定音高的铺底也能量出很高的自相关(它的起伏本身是周期的),不加这一道就会给出一串假拍点。
  let peak = 0
  let sum = 0
  for (const value of envelope) {
    peak = Math.max(peak, value)
    sum += value
  }
  const density = peak > 0 ? sum / envelope.length / peak : 1

  // 抛物线插值:整数延迟只能给到 10 毫秒一格,速度会差好几 BPM
  const left = scores.get(bestLag - 1) ?? best
  const right = scores.get(bestLag + 1) ?? best
  const shift = left + right - 2 * best !== 0 ? (0.5 * (left - right)) / (left + right - 2 * best) : 0
  const lag = bestLag + Math.max(-0.5, Math.min(0.5, shift))
  const period = lag * HOP_SECONDS
  const bpm = Math.round((60 / period) * 10) / 10

  // 相位:哪一格起拍得分最高
  let bestOffset = 0
  let bestPhase = -1
  for (let offset = 0; offset < bestLag; offset++) {
    let score = 0
    for (let at = offset; at < envelope.length; at += bestLag) score += envelope[Math.round(at)] ?? 0
    if (score > bestPhase) {
      bestPhase = score
      bestOffset = offset
    }
  }
  if (confidence < MIN_BEAT_CONFIDENCE || density > MAX_ONSET_DENSITY) {
    const why = confidence < MIN_BEAT_CONFIDENCE ? `置信度 ${confidence.toFixed(2)},下限 ${MIN_BEAT_CONFIDENCE}` : `起音太密(稀疏度 ${density.toFixed(2)},上限 ${MAX_ONSET_DENSITY}),像铺底音而不是鼓点`
    return {
      bpm,
      beats: [],
      confidence: Math.round(confidence * 1000) / 1000,
      usable: false,
      note: `没有稳定节拍(${why}):铺底音、散板或氛围音乐量不出拍点。按自由速度处理:check_film(aspect="cues", options={ free: true }),切点只跟着画面与旁白走`,
    }
  }

  // 起音格 i 的能量窗口是 [i*hop, i*hop+2*hop]:窗口第一次盖住鼓点的那一格,时间要加回一个窗口
  const first = bestOffset * HOP_SECONDS + HOP_SECONDS * 2
  // 拍点网格往回推到 0 秒:开头那一下常被窗口吃掉,不能因此少一排拍
  const beats: number[] = []
  for (let at = first - period * Math.floor(first / period); at < duration; at += period) beats.push(Math.round(Math.max(0, at) * 1000) / 1000)
  return {
    bpm,
    beats,
    confidence: Math.round(confidence * 1000) / 1000,
    usable: true,
    note: `量到 ${bpm} BPM(置信度 ${confidence.toFixed(2)}),第一拍在 ${beats[0]?.toFixed(2) ?? '0'} 秒。拍点是估出来的:对拍前先渲一小段听一下`,
  }
}

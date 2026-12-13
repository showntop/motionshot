// @motionshot/render — 代码合成后端:按乐谱逐音符合成,带包络、延迟、滤波扫频、简易混响与立体声。
// 零素材、零密钥;同一份乐谱恒定产出同一段波形。
import { SAMPLE_RATE, TWO_PI, adsr, decayAt, hashSeed, midiToHz, noiseSource, onePole, softClip, wavFromStereo } from './wav.js'
import type { Note, Score, Section } from './score.js'

/** 单段配乐的上限:更长的按制作段落生成(每段 2–5 分钟),不然内存与耗时都吃不住 */
export const MUSIC_MAX_SECONDS = 600

export type Add = (index: number, value: number, pan: number) => void

/** 进延迟发送的声部:旋律类才有回声,垫音、低音和鼓不加,免得糊成一片 */
const MELODIC = new Set(['pluck', 'lead', 'bell'])

/** 一个音符的波形:不同乐器用不同的谐波与包络 */
export function synthVoice(note: Note, rng: () => number, add: Add, send?: Add): void {
  const start = Math.round(note.t * SAMPLE_RATE)
  const length = Math.round(note.dur * SAMPLE_RATE)
  const frequency = midiToHz(note.pitch)
  const low = { value: 0 }
  const detune = 1 + (rng() * 0.002 - 0.001)
  const echo = send && MELODIC.has(note.instrument) ? send : null

  for (let offset = 0; offset < length; offset++) {
    const time = offset / SAMPLE_RATE
    const phase = TWO_PI * frequency * detune * time
    let sample = 0
    switch (note.instrument) {
      case 'pad': {
        // 三路轻微失谐的谐波,慢起慢收,再过一道低通
        let sum = 0
        for (let harmonic = 1; harmonic <= 5; harmonic++) sum += Math.sin(phase * harmonic * 1.0015) / harmonic ** 1.6
        sum += Math.sin(phase * 0.9985) * 0.6
        sample = onePole(sum, low, 1500 + 900 * note.vel) * adsr(time, note.dur, Math.min(0.8, note.dur * 0.3), Math.min(1.2, note.dur * 0.4))
        break
      }
      case 'bass': {
        sample = (Math.sin(phase) + 0.35 * Math.sin(phase * 2) + 0.15 * Math.sin(phase * 3)) * adsr(time, note.dur, 0.012, Math.min(0.1, note.dur * 0.3))
        break
      }
      case 'pluck': {
        let sum = 0
        for (let harmonic = 1; harmonic <= 4; harmonic++) sum += Math.sin(phase * harmonic) / harmonic ** 1.3
        sample = sum * decayAt(time, 7) * Math.min(1, time / 0.003)
        break
      }
      case 'lead': {
        const vibrato = 1 + 0.003 * Math.sin(TWO_PI * 5.2 * time)
        const p = phase * vibrato
        sample = (Math.sin(p) + Math.sin(p * 3) / 9 + Math.sin(p * 5) / 25) * adsr(time, note.dur, 0.02, Math.min(0.12, note.dur * 0.3))
        break
      }
      case 'bell': {
        // 调频:调制指数随时间衰减,听起来像敲击的金属
        const index = 2.2 * decayAt(time, 4)
        sample = Math.sin(phase + index * Math.sin(phase * 3.5)) * decayAt(time, 3.2) * Math.min(1, time / 0.002)
        break
      }
      case 'kick': {
        const sweep = 45 + 85 * decayAt(time, 28)
        sample = Math.sin(TWO_PI * sweep * time) * decayAt(time, 11) + rng() * decayAt(time, 220) * 0.2
        break
      }
      case 'hat': {
        const noise = rng()
        sample = (noise - onePole(noise, low, 6000)) * decayAt(time, 70)
        break
      }
      case 'clap': {
        const burst = [0, 0.011, 0.023].reduce((sum, at) => sum + (time >= at ? decayAt(time - at, 28) : 0), 0)
        sample = onePole(rng(), low, 2500) * burst
        break
      }
      case 'riser': {
        // 反向噪声:响度从无到有,收在最后一刻;低通截止跟着打开,听起来像把声音吸进去
        const progress = Math.min(1, time / Math.max(note.dur, 1e-6))
        const tail = Math.min(1, (note.dur - time) / 0.02)
        sample = onePole(rng(), low, 500 + 9000 * progress ** 2) * progress ** 2.5 * Math.max(0, tail)
        break
      }
    }
    const value = sample * note.vel
    add(start + offset, value, note.pan)
    // 回声左右对调,拉开宽度
    if (echo) echo(start + offset, value * 0.5, -note.pan)
  }
}

/** 段落能量(不排序,给逐样本的扫频用) */
function energyOf(sorted: Section[], time: number): number {
  if (sorted.length === 0) return 0.7
  if (time <= sorted[0]!.at) return sorted[0]!.energy
  for (let index = 1; index < sorted.length; index++) {
    const previous = sorted[index - 1]!
    const current = sorted[index]!
    if (time <= current.at) {
      const span = current.at - previous.at
      return span <= 0 ? current.energy : previous.energy + ((current.energy - previous.energy) * (time - previous.at)) / span
    }
  }
  return sorted.at(-1)!.energy
}

/** 滤波扫频:截止频率跟着段落能量走,安静的段落暗、推上去的段落亮 */
function sweepFilter(left: Float32Array, right: Float32Array, sections: Section[]): void {
  const sorted = [...sections].sort((a, b) => a.at - b.at)
  const frames = Math.min(left.length, right.length)
  const lowLeft = { value: 0 }
  const lowRight = { value: 0 }
  let cutoff = 2200 * 10 ** (energyOf(sorted, 0) * 0.75)
  for (let index = 0; index < frames; index++) {
    // 截止频率按控制率更新就够:每 32 个样本算一次能量
    if (index % 32 === 0) cutoff = 2200 * 10 ** (energyOf(sorted, index / SAMPLE_RATE) * 0.75)
    left[index] = onePole(left[index] ?? 0, lowLeft, cutoff)
    right[index] = onePole(right[index] ?? 0, lowRight, cutoff)
  }
}

/** 乒乓延迟:左右交替回声,反馈里带一道低通,回声一遍比一遍暗 */
function pingPong(left: Float32Array, right: Float32Array, seconds: number, feedback: number, mix: number): void {
  const span = Math.max(1, Math.round(seconds * SAMPLE_RATE))
  const tapLeft = new Float32Array(span)
  const tapRight = new Float32Array(span)
  const damp = { value: 0 }
  const frames = Math.min(left.length, right.length)
  let cursor = 0
  for (let index = 0; index < frames; index++) {
    const outLeft = tapLeft[cursor] ?? 0
    const outRight = tapRight[cursor] ?? 0
    const input = ((left[index] ?? 0) + (right[index] ?? 0)) * 0.5
    const fed = onePole(outLeft + outRight, damp, 3200) * feedback
    tapLeft[cursor] = input + fed
    tapRight[cursor] = fed
    left[index] = (left[index] ?? 0) + outLeft * mix
    right[index] = (right[index] ?? 0) + outRight * mix
    cursor = (cursor + 1) % span
  }
}

/** 四个梳状 + 两个全通的小混响:只给一点空间感,不吃掉清晰度 */
function reverb(left: Float32Array, right: Float32Array, mix: number): void {
  const combs = [1557, 1617, 1491, 1422].map((delay) => ({ buffer: new Float32Array(delay), index: 0, filter: 0 }))
  const allpasses = [225, 556].map((delay) => ({ buffer: new Float32Array(delay), index: 0 }))
  const frames = Math.min(left.length, right.length)
  for (let index = 0; index < frames; index++) {
    const input = ((left[index] ?? 0) + (right[index] ?? 0)) * 0.5
    let wet = 0
    for (const comb of combs) {
      const delayed = comb.buffer[comb.index] ?? 0
      comb.filter = delayed * 0.72 + comb.filter * 0.28
      comb.buffer[comb.index] = input + comb.filter * 0.78
      comb.index = (comb.index + 1) % comb.buffer.length
      wet += delayed
    }
    for (const allpass of allpasses) {
      const delayed = allpass.buffer[allpass.index] ?? 0
      const value = wet + delayed * 0.5
      allpass.buffer[allpass.index] = value
      allpass.index = (allpass.index + 1) % allpass.buffer.length
      wet = delayed - value * 0.5
    }
    left[index] = (left[index] ?? 0) + wet * mix
    right[index] = (right[index] ?? 0) + wet * mix * 0.92
  }
}

/** 按乐谱合成一段立体声 WAV */
export function renderSynth(score: Score): Uint8Array {
  if (score.seconds > MUSIC_MAX_SECONDS) throw new Error(`一段配乐最多 ${MUSIC_MAX_SECONDS} 秒:更长的片子按制作段落生成配乐`)
  const length = Math.round(score.seconds * SAMPLE_RATE)
  const left = new Float32Array(length)
  const right = new Float32Array(length)
  const sendLeft = new Float32Array(length)
  const sendRight = new Float32Array(length)
  const rng = noiseSource(hashSeed(`synth:${score.mood}:${score.bpm}:${score.seconds}:${score.seed}`))
  const adder = (targetLeft: Float32Array, targetRight: Float32Array): Add => (index, value, pan) => {
    if (index < 0 || index >= length) return
    const gainLeft = Math.cos(((pan + 1) / 2) * (Math.PI / 2))
    const gainRight = Math.sin(((pan + 1) / 2) * (Math.PI / 2))
    targetLeft[index] = (targetLeft[index] ?? 0) + value * gainLeft
    targetRight[index] = (targetRight[index] ?? 0) + value * gainRight
  }
  const add = adder(left, right)
  const send = adder(sendLeft, sendRight)
  for (const note of score.notes) synthVoice(note, rng, add, send)
  sweepFilter(left, right, score.sections)
  // 延迟按附点八分音符走,跟着配乐的速度
  pingPong(sendLeft, sendRight, (60 / score.bpm) * 0.75, 0.32, 0.55)
  for (let index = 0; index < length; index++) {
    left[index] = (left[index] ?? 0) + (sendLeft[index] ?? 0)
    right[index] = (right[index] ?? 0) + (sendRight[index] ?? 0)
  }
  reverb(left, right, 0.16)

  // 峰值归到 -1dB 上下,首尾淡入淡出,最后软限幅
  let peak = 0
  for (let index = 0; index < length; index++) peak = Math.max(peak, Math.abs(left[index] ?? 0), Math.abs(right[index] ?? 0))
  const gain = peak > 0 ? 0.89 / peak : 1
  const fadeIn = Math.min(0.4, score.seconds / 8) * SAMPLE_RATE
  const fadeOut = Math.min(1.6, score.seconds / 4) * SAMPLE_RATE
  for (let index = 0; index < length; index++) {
    const factor = Math.min(1, index / fadeIn, (length - index) / fadeOut)
    left[index] = softClip((left[index] ?? 0) * gain * factor)
    right[index] = softClip((right[index] ?? 0) * gain * factor)
  }
  return wavFromStereo(left, right)
}

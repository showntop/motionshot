// @motionshot/render — 音频的公共零件:采样率、确定性噪声、WAV 封装、几个 DSP 小工具。
// 同一组参数恒定产出同一段波形,所以合成结果可以直接内容寻址。
import { createHash } from 'node:crypto'

export const AUDIO_SAMPLE_RATE = 44_100
export const SAMPLE_RATE = AUDIO_SAMPLE_RATE
export const TWO_PI = Math.PI * 2

export function hashSeed(text: string): number {
  return createHash('sha256').update(text).digest().readUInt32LE(0) || 1
}

/** xorshift32 → [-1, 1],确定性噪声 */
export function noiseSource(seed: number): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return ((state >>> 0) / 0xffffffff) * 2 - 1
  }
}

export function midiToHz(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12)
}

export function softClip(value: number): number {
  return Math.tanh(value * 1.2)
}

/** 单声道 float → 16bit PCM WAV */
export function wavFromMono(samples: Float32Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const data = Buffer.alloc(samples.length * 2)
  for (let index = 0; index < samples.length; index++) {
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[index]!)) * 32767), index * 2)
  }
  return wavContainer(data, 1, sampleRate)
}

/** 立体声 float → 16bit PCM WAV */
export function wavFromStereo(left: Float32Array, right: Float32Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const frames = Math.min(left.length, right.length)
  const data = Buffer.alloc(frames * 4)
  let offset = 0
  for (let index = 0; index < frames; index++) {
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, left[index]!)) * 32767), offset)
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, right[index]!)) * 32767), offset + 2)
    offset += 4
  }
  return wavContainer(data, 2, sampleRate)
}

function wavContainer(data: Buffer, channels: number, sampleRate: number): Uint8Array {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return new Uint8Array(Buffer.concat([header, data]))
}

/** 一阶低通,cutoff 可逐样本变化 */
export function onePole(input: number, state: { value: number }, cutoff: number): number {
  const alpha = Math.min(1, Math.max(0.001, (TWO_PI * cutoff) / SAMPLE_RATE))
  state.value += alpha * (input - state.value)
  return state.value
}

/** 攻击-保持-释放包络:0 → 1 用 attack 秒,结尾用 release 秒收回 */
export function adsr(time: number, duration: number, attack: number, release: number): number {
  if (time < 0 || time > duration) return 0
  const a = Math.min(attack, duration * 0.5)
  const r = Math.min(release, duration * 0.5)
  if (time < a) return time / Math.max(a, 1e-6)
  if (time > duration - r) return Math.max(0, (duration - time) / Math.max(r, 1e-6))
  return 1
}

/** 指数衰减(拨弦、打击):decay 越大收得越快 */
export function decayAt(time: number, decay: number): number {
  return time < 0 ? 0 : Math.exp(-time * decay)
}

// @motionshot/render — 程序化音效:全部由代码生成,同 (kind, seed) 恒定产出同一段 WAV。
import { SAMPLE_RATE, TWO_PI, adsr, decayAt, hashSeed, noiseSource, onePole, softClip, wavFromMono } from './wav.js'

export const SFX_KINDS = ['whoosh', 'swish', 'pop', 'click', 'tick', 'typing', 'riser', 'impact', 'thud', 'ding', 'sparkle', 'glitch', 'camera', 'page'] as const

export type SfxKind = (typeof SFX_KINDS)[number]

export function isSfxKind(value: string): value is SfxKind {
  return (SFX_KINDS as readonly string[]).includes(value)
}

/** 每种音效的时长(秒) */
export const SFX_SECONDS: Record<SfxKind, number> = {
  whoosh: 0.7,
  swish: 0.35,
  pop: 0.18,
  click: 0.06,
  tick: 0.06,
  typing: 0.9,
  riser: 1.2,
  impact: 0.6,
  thud: 0.4,
  ding: 0.9,
  sparkle: 0.8,
  glitch: 0.3,
  camera: 0.35,
  page: 0.45,
}

export function synthSfx(kind: SfxKind, options: { seed?: number } = {}): Uint8Array {
  const rng = noiseSource(hashSeed(`sfx:${kind}:${options.seed ?? 0}`))
  const duration = SFX_SECONDS[kind]
  const length = Math.round(duration * SAMPLE_RATE)
  const samples = new Float32Array(length)
  const low = { value: 0 }
  const high = { value: 0 }

  for (let index = 0; index < length; index++) {
    const t = index / SAMPLE_RATE
    const progress = t / duration
    const noise = rng()
    let sample = 0
    switch (kind) {
      case 'whoosh': {
        const cutoff = 300 + 4200 * Math.sin(Math.PI * progress) ** 1.4
        sample = onePole(noise, low, cutoff) * Math.sin(Math.PI * progress) ** 1.2 * 0.9
        break
      }
      case 'swish': {
        // 比 whoosh 短、更高、更轻:适合文字滑入
        sample = (noise - onePole(noise, high, 2500)) * Math.sin(Math.PI * progress) ** 2 * 0.5
        break
      }
      case 'pop': {
        const frequency = 620 - 420 * progress
        sample = Math.sin(TWO_PI * frequency * t) * adsr(t, duration, 0.004, duration) * decayAt(t, 14) * 0.55 + noise * decayAt(t, 120) * 0.35
        break
      }
      case 'click': {
        sample = noise * decayAt(t, 90 / duration) * 0.7
        break
      }
      case 'tick': {
        sample = Math.sin(TWO_PI * 2400 * t) * decayAt(t, 220) * 0.5 + noise * decayAt(t, 300) * 0.2
        break
      }
      case 'typing': {
        // 一串不规则的按键声
        const slot = Math.floor(t / 0.09)
        const phase = t - slot * 0.09
        const hit = hashSeed(`key:${slot}:${options.seed ?? 0}`) % 5 !== 0 ? 1 : 0
        sample = hit * (noise * decayAt(phase, 160) * 0.5 + Math.sin(TWO_PI * (1800 + (slot % 4) * 220) * phase) * decayAt(phase, 240) * 0.2)
        break
      }
      case 'riser': {
        const frequency = 180 + 1500 * progress ** 2
        sample = (Math.sin(TWO_PI * frequency * t) * 0.25 + onePole(noise, low, 400 + 5200 * progress) * 0.5) * progress ** 1.2
        break
      }
      case 'impact': {
        const frequency = 95 - 45 * progress
        sample = Math.sin(TWO_PI * frequency * t) * decayAt(t, 7) * 0.8 + onePole(noise, low, 120) * decayAt(t, 18) * 0.5
        break
      }
      case 'thud': {
        // 闷的一下:低频为主,没有金属声
        sample = Math.sin(TWO_PI * (70 - 20 * progress) * t) * decayAt(t, 12) * 0.9
        break
      }
      case 'ding': {
        sample = (Math.sin(TWO_PI * 1320 * t) + 0.4 * Math.sin(TWO_PI * 2640 * t) + 0.2 * Math.sin(TWO_PI * 3960 * t)) * decayAt(t, 5) * 0.4
        break
      }
      case 'sparkle': {
        // 几颗高音依次亮起
        const notes = [1568, 2093, 2637, 3136]
        const slot = Math.min(notes.length - 1, Math.floor(progress * notes.length))
        const phase = t - (slot * duration) / notes.length
        sample = Math.sin(TWO_PI * notes[slot]! * t) * decayAt(phase, 18) * 0.35
        break
      }
      case 'glitch': {
        // 断续的数字噪声
        const gate = Math.floor(t / 0.03) % 2 === 0 ? 1 : 0
        sample = gate * (noise - onePole(noise, high, 3000)) * 0.5 * adsr(t, duration, 0.002, 0.05)
        break
      }
      case 'camera': {
        // 快门:两声短促的机械声
        const first = t < 0.06 ? decayAt(t, 90) : 0
        const second = t >= 0.12 ? decayAt(t - 0.12, 70) : 0
        sample = (noise - onePole(noise, high, 1800)) * (first + second * 0.8) * 0.6
        break
      }
      case 'page': {
        // 翻页:一段带通噪声,像纸被掀起来
        sample = onePole(noise, low, 900 + 2600 * progress) * Math.sin(Math.PI * progress) ** 0.8 * 0.55
        break
      }
    }
    samples[index] = softClip(sample) * 0.9
  }
  return wavFromMono(samples)
}

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ffmpegPath } from '@motionshot/review'
import { MIN_BEAT_CONFIDENCE, analyzeBeats, decodeMono, onsetEnvelope } from './beats.js'

const RATE = 22_050

/** 一段「每拍一个短促的鼓点」的样本:bpm 决定间隔 */
function clicks(bpm: number, seconds: number): Float32Array {
  const samples = new Float32Array(Math.round(RATE * seconds))
  const period = Math.round((60 / bpm) * RATE)
  const burst = Math.round(RATE * 0.02)
  for (let at = 0; at + burst < samples.length; at += period) {
    for (let offset = 0; offset < burst; offset++) samples[at + offset] = Math.sin((2 * Math.PI * 220 * offset) / RATE) * (1 - offset / burst)
  }
  return samples
}

/** 一段没有起音的铺底:恒定幅度的正弦 */
function pad(seconds: number): Float32Array {
  const samples = new Float32Array(Math.round(RATE * seconds))
  for (let index = 0; index < samples.length; index++) samples[index] = Math.sin((2 * Math.PI * 220 * index) / RATE) * 0.3
  return samples
}

let dir = ''
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

describe('起音包络', () => {
  it('静音全是 0;突然变响的地方才有一格起音', () => {
    expect([...onsetEnvelope(new Float32Array(RATE), RATE)].every((value) => value === 0)).toBe(true)
    const envelope = onsetEnvelope(clicks(120, 2), RATE)
    const peak = Math.max(...envelope)
    expect(peak).toBeGreaterThan(0)
    // 120 BPM 两秒四拍:起音集中在四个位置
    expect([...envelope].filter((value) => value > peak * 0.5).length).toBeLessThan(20)
  })
})

describe('节拍估计', () => {
  it('量出稳定的鼓点:速度与拍点都对得上', () => {
    const analysis = analyzeBeats(clicks(120, 8), RATE)
    expect(analysis.usable).toBe(true)
    expect(analysis.bpm).toBeGreaterThan(118)
    expect(analysis.bpm).toBeLessThan(122)
    expect(analysis.confidence).toBeGreaterThan(MIN_BEAT_CONFIDENCE)
    // 第一拍在 0 秒附近,拍点间隔是半秒
    expect(analysis.beats[0]!).toBeLessThan(0.05)
    expect(analysis.beats[1]! - analysis.beats[0]!).toBeCloseTo(0.5, 1)
    expect(analysis.beats.length).toBeGreaterThan(12)
  })

  it('给了大致速度就只在它附近找:不会把 120 判成 60 或 240', () => {
    const analysis = analyzeBeats(clicks(120, 8), RATE, { bpmHint: 115 })
    expect(analysis.usable).toBe(true)
    expect(analysis.bpm).toBeGreaterThan(118)
    expect(analysis.bpm).toBeLessThan(122)
  })

  it('没有起音的铺底量不出节拍:如实说量不出,不给拍点', () => {
    const analysis = analyzeBeats(pad(6), RATE)
    expect(analysis.usable).toBe(false)
    expect(analysis.beats).toEqual([])
    expect(analysis.note).toContain('没有稳定节拍')
  })

  it('太短或全静音的音频直接说量不出', () => {
    expect(analyzeBeats(new Float32Array(RATE), RATE).usable).toBe(false)
    expect(analyzeBeats(new Float32Array(100), RATE).note).toContain('太短')
  })
})

describe('解码(ffmpeg)', () => {
  it('把音频解成单声道浮点样本', async () => {
    dir = mkdtempSync(join(tmpdir(), 'motionshot-beats-'))
    const file = join(dir, 'tone.wav')
    const made = spawnSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=1', '-ac', '1', '-ar', String(RATE), file])
    expect(made.status, made.stderr.toString()).toBe(0)
    const samples = await decodeMono(file)
    expect(samples.length).toBeGreaterThan(RATE * 0.9)
    expect(Math.max(...samples.map(Math.abs))).toBeGreaterThan(0.1)
  }, 60_000)
})

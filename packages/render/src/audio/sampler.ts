// @motionshot/render — 采样音色库后端:用真实乐器采样演奏同一份乐谱。
// 采样包放在 MOTIONSHOT_SAMPLE_PACK 指向的目录(缺省 ~/.motionshot/samples),布局是「乐器名/MIDI 音高.wav」,
// 例如 piano/60.wav、bass/36.wav;包根可以放一份 pack.json 写明名称与许可。没有包就明确报不可用。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SAMPLE_RATE, adsr, hashSeed, midiToHz, noiseSource, wavFromStereo } from './wav.js'
import { synthVoice, type Add } from './synth.js'
import type { Instrument, Note, Score } from './score.js'

export interface SamplePackInfo {
  dir: string
  /** 包里有哪些乐器目录 */
  instruments: string[]
  name: string
  license: string
  url: string
}

/** 乐谱里的乐器先找同名目录,再找相近的乐器 */
const FALLBACKS: Record<Instrument, string[]> = {
  pad: ['pad', 'strings', 'piano'],
  bass: ['bass', 'cello'],
  pluck: ['pluck', 'piano', 'guitar'],
  lead: ['lead', 'piano', 'violin'],
  bell: ['bell', 'glockenspiel', 'piano'],
  kick: ['kick', 'drum'],
  hat: ['hat', 'drum'],
  clap: ['clap', 'drum'],
  riser: ['riser', 'fx'],
}

export function samplePackDir(env: NodeJS.ProcessEnv = process.env): string {
  const asked = env.MOTIONSHOT_SAMPLE_PACK?.trim()
  // ~ 要展开:配置里写 ~/.motionshot/samples 是最自然的写法,不展开就会被当成当前目录下的 "~"
  if (asked && (asked === '~' || asked.startsWith('~/') || asked.startsWith('~\\'))) return join(homedir(), asked.slice(1))
  return asked || join(homedir(), '.motionshot', 'samples')
}

export function readPack(env: NodeJS.ProcessEnv = process.env): SamplePackInfo | null {
  const dir = samplePackDir(env)
  if (!existsSync(dir)) return null
  const instruments = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  if (instruments.length === 0) return null
  let meta: { name?: string; license?: string; url?: string } = {}
  const manifest = join(dir, 'pack.json')
  if (existsSync(manifest)) {
    try {
      meta = JSON.parse(readFileSync(manifest, 'utf8')) as typeof meta
    } catch {
      // 清单坏了不影响演奏,只是许可信息缺失
    }
  }
  return { dir, instruments, name: meta.name ?? dir.split('/').pop() ?? 'samples', license: meta.license ?? '未知(请在 pack.json 里写明)', url: meta.url ?? '' }
}

interface Sample {
  data: Float32Array
  sampleRate: number
  midi: number
}

/** 只读 16bit PCM 的 WAV;别的格式(压缩、浮点)交给合成器 */
function readWav(file: string): { data: Float32Array; sampleRate: number } | null {
  let bytes: Buffer
  try {
    bytes = readFileSync(file)
  } catch {
    return null
  }
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') return null
  let offset = 12
  let channels = 1
  let sampleRate = SAMPLE_RATE
  let bits = 16
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    if (id === 'fmt ') {
      channels = Math.max(1, bytes.readUInt16LE(offset + 10))
      sampleRate = bytes.readUInt32LE(offset + 12) || SAMPLE_RATE
      bits = bytes.readUInt16LE(offset + 22)
    } else if (id === 'data') {
      if (bits !== 16) return null
      // 声明的长度可能超出文件(截断的包):按实际剩下的字节算,读越界会抛异常而不是跳过
      const available = Math.max(0, bytes.length - (offset + 8))
      const frames = Math.floor(Math.min(size, available) / (2 * channels))
      if (frames === 0) return null
      const data = new Float32Array(frames)
      for (let index = 0; index < frames; index++) {
        let sum = 0
        for (let channel = 0; channel < channels; channel++) sum += bytes.readInt16LE(offset + 8 + (index * channels + channel) * 2)
        data[index] = sum / channels / 32768
      }
      return { data, sampleRate }
    }
    offset += 8 + size + (size % 2)
  }
  return null
}

function loadSamples(pack: SamplePackInfo): Map<string, Sample[]> {
  const cache = new Map<string, Sample[]>()
  for (const instrument of pack.instruments) {
    const dir = join(pack.dir, instrument)
    const samples: Sample[] = []
    let names: string[] = []
    try {
      names = readdirSync(dir).filter((file) => file.toLowerCase().endsWith('.wav'))
    } catch {
      continue
    }
    for (const name of names) {
      const midi = Number(name.replace(/\.wav$/i, ''))
      if (!Number.isFinite(midi)) continue
      const wav = readWav(join(dir, name))
      if (wav) samples.push({ ...wav, midi })
    }
    if (samples.length > 0) cache.set(instrument, samples.sort((a, b) => a.midi - b.midi))
  }
  return cache
}

/**
 * 用采样包演奏一份乐谱;包里没有的声部用代码合成补上(鼓组常常不在包里,缺了就整片没有节奏),
 * 并在 synthesized 里报出哪些声部是合成的。
 */
export function renderSampler(score: Score, env: NodeJS.ProcessEnv = process.env): { bytes: Uint8Array; credits: SamplePackInfo; synthesized: Instrument[] } {
  const pack = readPack(env)
  if (!pack) throw new Error(`没有采样包:把音色库放到 ${samplePackDir(env)}(乐器名/MIDI 音高.wav)`)
  const library = loadSamples(pack)
  if (library.size === 0) throw new Error(`采样包 ${pack.dir} 里没有可用的 16bit WAV`)
  const length = Math.round(score.seconds * SAMPLE_RATE)
  const left = new Float32Array(length)
  const right = new Float32Array(length)
  const rng = noiseSource(hashSeed(`sampler:${score.mood}:${score.bpm}:${score.seconds}:${score.seed}`))
  const add: Add = (index, value, pan) => {
    if (index < 0 || index >= length) return
    const gainLeft = Math.cos(((pan + 1) / 2) * (Math.PI / 2))
    const gainRight = Math.sin(((pan + 1) / 2) * (Math.PI / 2))
    left[index] = (left[index] ?? 0) + value * gainLeft
    right[index] = (right[index] ?? 0) + value * gainRight
  }
  const synthesized = new Set<Instrument>()

  for (const note of score.notes) {
    const samples = FALLBACKS[note.instrument].map((name) => library.get(name)).find((entry) => entry && entry.length > 0)
    if (!samples) {
      synthesized.add(note.instrument)
      synthVoice(note, rng, add)
      continue
    }
    // 取最近的采样,靠重采样变调(线性插值)
    const sample = samples.reduce((best, item) => (Math.abs(item.midi - note.pitch) < Math.abs(best.midi - note.pitch) ? item : best), samples[0]!)
    // 播放速度 = 变调比 × 采样率比:采样率不同的包(48k 常见)不乘这一项会整体变调又变慢
    const ratio = (midiToHz(note.pitch) / midiToHz(sample.midi)) * (sample.sampleRate / SAMPLE_RATE)
    const start = Math.round(note.t * SAMPLE_RATE)
    const wanted = Math.round(note.dur * SAMPLE_RATE)
    const frames = Math.min(wanted, Math.floor((sample.data.length - 1) / ratio))
    if (!(frames > 0)) continue
    // 采样比音符短时提前收尾:不收尾就是硬切,会出爆音
    const cut = frames < wanted ? Math.min(frames, Math.round(0.03 * SAMPLE_RATE)) : 0
    const gainLeft = Math.cos(((note.pan + 1) / 2) * (Math.PI / 2))
    const gainRight = Math.sin(((note.pan + 1) / 2) * (Math.PI / 2))
    for (let offset = 0; offset < frames; offset++) {
      const position = offset * ratio
      const index = Math.floor(position)
      const fraction = position - index
      const envelope = adsr(offset / SAMPLE_RATE, note.dur, 0.005, Math.min(0.25, note.dur * 0.3))
      const tail = cut > 0 && offset >= frames - cut ? (frames - offset) / cut : 1
      const value = ((sample.data[index] ?? 0) * (1 - fraction) + (sample.data[index + 1] ?? 0) * fraction) * note.vel * envelope * tail
      const at = start + offset
      if (at < 0 || at >= length) continue
      left[at] = (left[at] ?? 0) + value * gainLeft
      right[at] = (right[at] ?? 0) + value * gainRight
    }
  }

  let peak = 0
  for (let index = 0; index < length; index++) peak = Math.max(peak, Math.abs(left[index] ?? 0), Math.abs(right[index] ?? 0))
  const gain = peak > 0 ? 0.89 / peak : 1
  const fade = Math.min(0.3, score.seconds / 8) * SAMPLE_RATE
  for (let index = 0; index < length; index++) {
    const factor = Math.min(1, index / fade, (length - index) / fade) * gain
    left[index] = (left[index] ?? 0) * factor
    right[index] = (right[index] ?? 0) * factor
  }
  return { bytes: wavFromStereo(left, right), credits: pack, synthesized: [...synthesized] }
}

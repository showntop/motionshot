// @motionshot/render — 乐谱:一份与渲染方式无关的音符表。合成器、采样器、外部服务都读它。
// 同样的参数恒定生成同一份乐谱;段落决定哪里安静、哪里推上去。
// 声部的进出按能量连续变化(音量与密度一起长),不是能量过线才"开";随机浮动全部来自种子。
import { hashSeed, noiseSource } from './wav.js'

export type Instrument = 'pad' | 'bass' | 'pluck' | 'lead' | 'bell' | 'kick' | 'hat' | 'clap' | 'riser'

/** 全部乐器;直接写乐谱时 instrument 只能是这里面的 */
export const INSTRUMENTS: Instrument[] = ['pad', 'bass', 'pluck', 'lead', 'bell', 'kick', 'hat', 'clap', 'riser']

export function isInstrument(value: unknown): value is Instrument {
  return typeof value === 'string' && (INSTRUMENTS as string[]).includes(value)
}

export interface Note {
  /** 起音(秒) */
  t: number
  /** 时值(秒) */
  dur: number
  /** MIDI 音高;打击乐固定 60 */
  pitch: number
  /** 力度 0–1 */
  vel: number
  instrument: Instrument
  /** 声像 -1(左) 到 1(右) */
  pan: number
}

export interface Section {
  /** 段落起点(秒) */
  at: number
  /** 这段的能量 0(最安静) 到 1(最满) */
  energy: number
}

export interface Score {
  mood: MusicMood
  bpm: number
  key: string
  seconds: number
  sections: Section[]
  notes: Note[]
  seed: number
  /** 编制:实际参与发声的声部 */
  parts: Instrument[]
  /** 摇摆量 0–1:只推迟弱拍八分音符,正拍不动 */
  swing: number
}

export type MusicMood = 'calm' | 'warm' | 'uplift' | 'bright' | 'tech' | 'focus' | 'tense' | 'epic' | 'playful'

export interface MusicMoodInfo {
  id: MusicMood
  name: string
  bpm: number
  key: string
  description: string
}

interface MoodSpec {
  /** 主音(MIDI) */
  root: number
  scale: 'major' | 'minor'
  /** 每小节一个和弦:根音相对主音的半音数 */
  progression: number[]
  /** 和弦音程(相对和弦根音) */
  chords: number[][]
  /** 琶音音程(相对和弦根音) */
  arp: number[]
  pad: number
  bass: number
  pluck: number
  perc: number
  lead: 'pluck' | 'bell' | 'lead'
}

const MAJOR = [0, 4, 7]
const MINOR = [0, 3, 7]
const MAJOR7 = [0, 4, 7, 11]
const MINOR7 = [0, 3, 7, 10]
const SUS = [0, 5, 7]

const SPECS: Record<MusicMood, MoodSpec> = {
  calm: { root: 48, scale: 'major', progression: [0, 9, 5, 7], chords: [MAJOR, MAJOR7, MAJOR, SUS], arp: [12, 16, 19, 24], pad: 0.5, bass: 0.35, pluck: 0.22, perc: 0, lead: 'bell' },
  warm: { root: 53, scale: 'major', progression: [0, 7, 9, 5], chords: [MAJOR7, MAJOR, MINOR7, MAJOR], arp: [12, 16, 19, 23], pad: 0.55, bass: 0.4, pluck: 0.2, perc: 0.15, lead: 'pluck' },
  uplift: { root: 50, scale: 'major', progression: [0, 5, 9, 7], chords: [MAJOR, MAJOR, MINOR7, MAJOR], arp: [12, 16, 19, 24], pad: 0.4, bass: 0.5, pluck: 0.34, perc: 0.45, lead: 'pluck' },
  bright: { root: 55, scale: 'major', progression: [0, 7, 9, 5], chords: [MAJOR, MAJOR, MINOR, MAJOR], arp: [12, 16, 19, 16], pad: 0.3, bass: 0.45, pluck: 0.4, perc: 0.6, lead: 'pluck' },
  tech: { root: 45, scale: 'minor', progression: [0, 8, 5, 7], chords: [MINOR, MINOR7, MINOR, MINOR], arp: [12, 15, 19, 22], pad: 0.3, bass: 0.6, pluck: 0.28, perc: 0.5, lead: 'pluck' },
  focus: { root: 52, scale: 'minor', progression: [0, 0, 8, 7], chords: [MINOR7, MINOR, MAJOR, MINOR], arp: [12, 19, 15, 19], pad: 0.35, bass: 0.5, pluck: 0.25, perc: 0.3, lead: 'pluck' },
  tense: { root: 41, scale: 'minor', progression: [0, 1, 5, 6], chords: [MINOR, MINOR, MAJOR, MINOR], arp: [12, 13, 18, 19], pad: 0.5, bass: 0.6, pluck: 0.12, perc: 0.1, lead: 'bell' },
  epic: { root: 48, scale: 'minor', progression: [0, 8, 3, 7], chords: [MINOR, MAJOR, MAJOR, MINOR], arp: [12, 15, 19, 24], pad: 0.6, bass: 0.65, pluck: 0.2, perc: 0.7, lead: 'lead' },
  playful: { root: 58, scale: 'major', progression: [0, 5, 7, 0], chords: [MAJOR, MAJOR, MAJOR, MAJOR7], arp: [12, 19, 16, 24], pad: 0.2, bass: 0.45, pluck: 0.42, perc: 0.55, lead: 'pluck' },
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

function keyName(root: number, scale: 'major' | 'minor'): string {
  return `${NOTE_NAMES[root % 12]} ${scale}`
}

export const MUSIC_MOODS: MusicMoodInfo[] = (Object.keys(SPECS) as MusicMood[]).map((id) => ({
  id,
  name: id,
  bpm: { calm: 66, warm: 72, uplift: 96, bright: 108, tech: 120, focus: 100, tense: 54, epic: 84, playful: 116 }[id],
  key: keyName(SPECS[id].root, SPECS[id].scale),
  description: {
    calm: '缓慢垫音 + 稀疏钟琴,适合叙述、讲解',
    warm: '暖色垫音 + 轻拨弦,适合品牌故事、人物',
    uplift: '大调琶音与推进的低音,适合发布、开场',
    bright: '明亮的拨弦与拍手,适合快节奏卖点',
    tech: '脉冲低音 + 轻打点,适合产品、技术',
    focus: '稳定的脉冲,适合教程、演示',
    tense: '低频持续音 + 半音紧张感,适合悬念、警示',
    epic: '厚垫音 + 低鼓,适合纪录、宏大叙事',
    playful: '断奏拨弦,适合轻松、儿童、科普',
  }[id],
}))

export function isMusicMood(value: string): value is MusicMood {
  return Object.prototype.hasOwnProperty.call(SPECS, value)
}

/** 没给段落时的缺省结构:轻起、推上、高点、收尾 */
export function defaultSections(seconds: number): Section[] {
  return [
    { at: 0, energy: 0.45 },
    { at: Math.round(seconds * 0.18 * 100) / 100, energy: 0.75 },
    { at: Math.round(seconds * 0.55 * 100) / 100, energy: 1 },
    { at: Math.round(seconds * 0.85 * 100) / 100, energy: 0.4 },
  ]
}

/** 某一时刻的能量:段落之间线性过渡 */
export function energyAt(sections: Section[], time: number): number {
  const sorted = [...sections].sort((a, b) => a.at - b.at)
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

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value))
/** 能量从 from 到 to 之间线性长到 0–1:声部靠它连续渐入,而不是过线才开 */
const ramp = (energy: number, from: number, to: number): number => clamp01((energy - from) / (to - from))

/** 情绪的缺省编制:垫音、低音、它的主奏乐器,带打击的情绪再加鼓组和过门用的反向噪声 */
function defaultParts(spec: MoodSpec): Instrument[] {
  const parts: Instrument[] = ['pad', 'bass', spec.lead]
  if (spec.perc > 0) parts.push('kick', 'hat', 'clap', 'riser')
  return parts
}

export interface ScoreOptions {
  mood: MusicMood
  seconds: number
  bpm?: number
  sections?: Section[]
  seed?: number
  /** 编制:只让这些声部发声;缺省按情绪的缺省编制 */
  parts?: Instrument[]
  /** 摇摆量 0–1:0 是平直的八分音符,1 把弱拍推到三连音位置;正拍不动 */
  swing?: number
  /** 人性化强度 0–1:起音、力度、时值的随机浮动;缺省 0.5,0 是完全机械 */
  humanize?: number
}

/**
 * 生成一份乐谱:四拍一小节,每小节一个和弦;声部的音量与密度都跟着段落的能量连续变化。
 * 四小节一句(前两小节问、后两小节答,句末留白),八小节一段,段末过门(鼓停一拍、十六分填充、反向噪声扫入)。
 * 结尾一小节回到主和弦、不打鼓,最后接一个长音,避免硬切。
 */
export function buildScore(options: ScoreOptions): Score {
  const spec = SPECS[options.mood]
  const seconds = Math.max(2, options.seconds)
  const bpm = options.bpm && options.bpm > 0 ? options.bpm : MUSIC_MOODS.find((mood) => mood.id === options.mood)!.bpm
  const seed = options.seed ?? 0
  const sections = (options.sections && options.sections.length > 0 ? options.sections : defaultSections(seconds))
    .map((section) => ({ at: Math.max(0, Math.min(seconds, section.at)), energy: Math.max(0, Math.min(1, section.energy)) }))
    .sort((a, b) => a.at - b.at)
  const parts = (options.parts ?? defaultParts(spec)).filter(isInstrument)
  const swing = clamp01(options.swing ?? 0)
  const humanize = clamp01(options.humanize ?? 0.5)
  const rng = noiseSource(hashSeed(`score:${options.mood}:${bpm}:${seconds}:${seed}:${swing}:${humanize}:${parts.join(',')}:${JSON.stringify(sections)}`))
  /** 0–1 的均匀随机数(noiseSource 给的是 -1 到 1) */
  const uniform = (): number => (rng() + 1) / 2
  const beat = 60 / bpm
  const bar = beat * 4
  const bars = Math.max(1, Math.ceil(seconds / bar))
  const on = (instrument: Instrument): boolean => parts.includes(instrument)
  const notes: Note[] = []
  const push = (note: Note): void => {
    // 人性化:起音、力度、时值各浮动一点;随机数来自种子,同一份参数恒定产出同一份乐谱
    const spread = note.instrument === 'pad' || note.instrument === 'riser' ? 0 : note.instrument === 'kick' ? 0.004 : 0.009
    const t = Math.max(0, note.t + rng() * spread * humanize)
    const vel = clamp01(note.vel * (1 + rng() * 0.15 * humanize))
    const dur = note.dur * (1 + rng() * 0.05 * humanize)
    if (t >= seconds || dur <= 0) return
    notes.push({ ...note, t, dur: Math.min(dur, seconds - t), vel })
  }
  /** 第 step 个八分音符的位置:弱拍(奇数)按摇摆量往后推,正拍不动 */
  const eighth = (start: number, step: number): number => start + step * (beat / 2) + (step % 2 === 1 ? (swing * beat) / 6 : 0)

  // 段落边界:乐谱自己八小节一段,加上 sections 给的段落起点
  const sectionBars = new Set<number>()
  for (let index = 8; index < bars; index += 8) sectionBars.add(index)
  for (const section of sections) {
    const at = Math.floor(section.at / bar + 1e-6)
    if (at > 0 && at < bars) sectionBars.add(at)
  }

  for (let index = 0; index < bars; index++) {
    const start = index * bar
    const last = index === bars - 1
    const energy = energyAt(sections, start + bar / 2)
    const chordIndex = last ? 0 : index % spec.progression.length
    const root = spec.root + (last ? 0 : spec.progression[chordIndex]!)
    const chord = last ? (spec.scale === 'major' ? MAJOR : MINOR) : spec.chords[chordIndex]!
    const barInPhrase = index % 4
    /** 前两小节问、后两小节答:问句上行,答句下行并回到和弦根音 */
    const question = barInPhrase < 2
    const phraseEnd = barInPhrase === 3
    /** 下一小节是新段落的起点:这一小节是过门 */
    const transition = !last && sectionBars.has(index + 1)

    // 垫音:和弦各音铺满一小节,左右分开
    if (on('pad')) {
      chord.forEach((interval, voice) => {
        push({ t: start, dur: bar * 1.02, pitch: root + interval + 12, vel: spec.pad * (0.6 + 0.4 * energy), instrument: 'pad', pan: chord.length > 1 ? -0.45 + (0.9 * voice) / (chord.length - 1) : 0 })
      })
    }
    // 低音:每小节一个根音;八分脉冲从弱拍开始按能量长出来,音量和密度一起涨
    if (on('bass')) {
      push({ t: start, dur: bar * 0.9, pitch: root - 12, vel: spec.bass * (0.7 + 0.3 * energy), instrument: 'bass', pan: 0 })
      const pulse = ramp(energy, 0.45, 0.85)
      if (pulse > 0.05 && !last) {
        for (let step = 1; step < 8; step++) {
          const weight = step % 2 === 1 ? 0.35 : 0.7
          if (pulse < weight) continue
          push({ t: eighth(start, step), dur: beat * 0.4, pitch: root - 12, vel: spec.bass * 0.55 * pulse, instrument: 'bass', pan: 0 })
        }
      }
    }
    // 旋律声部:八分音符网格,越满越密;句末后半小节留白,给下一句留气口
    if (on(spec.lead)) {
      const contour = question ? spec.arp : [...spec.arp].reverse()
      const density = last ? 0.3 : 0.35 + 0.65 * energy
      for (let step = 0; step < 8; step++) {
        if (phraseEnd && step >= 6 && !last) continue
        if (uniform() > density) continue
        const interval = phraseEnd && step === 0 ? 12 : contour[(step + barInPhrase * 2) % contour.length]!
        push({ t: eighth(start, step), dur: beat * 0.45, pitch: root + interval, vel: spec.pluck * (0.5 + 0.5 * energy), instrument: spec.lead, pan: step % 2 === 0 ? -0.35 : 0.35 })
      }
    }
    // 打击:每个声部按能量连续渐入,不是过线才进
    if (spec.perc > 0 && !last) {
      const perc = spec.perc * (0.5 + 0.5 * energy)
      const kickGain = ramp(energy, 0.3, 0.7)
      const four = ramp(energy, 0.75, 0.95)
      const clapGain = ramp(energy, 0.6, 0.9)
      const hatGain = ramp(energy, 0.35, 0.7)
      const sixteenth = ramp(energy, 0.85, 1)
      for (let beatIndex = 0; beatIndex < 4; beatIndex++) {
        const at = start + beatIndex * beat
        // 过门:最后一拍鼓停,换成一串十六分填充
        if (transition && beatIndex === 3) continue
        if (on('kick')) {
          if (beatIndex % 2 === 0 && kickGain > 0.05) push({ t: at, dur: 0.25, pitch: 60, vel: perc * kickGain, instrument: 'kick', pan: 0 })
          else if (beatIndex % 2 === 1 && four > 0.05) push({ t: at, dur: 0.25, pitch: 60, vel: perc * four, instrument: 'kick', pan: 0 })
        }
        if (on('clap') && beatIndex % 2 === 1 && clapGain > 0.05) push({ t: at, dur: 0.2, pitch: 60, vel: perc * 0.7 * clapGain, instrument: 'clap', pan: 0.1 })
        if (on('hat') && hatGain > 0.05) push({ t: at + beat / 2 + (swing * beat) / 6, dur: 0.08, pitch: 60, vel: perc * 0.45 * hatGain, instrument: 'hat', pan: 0.5 })
        if (on('hat') && sixteenth > 0.05) push({ t: at + beat / 4, dur: 0.06, pitch: 60, vel: perc * 0.3 * sixteenth, instrument: 'hat', pan: 0.3 })
      }
      if (transition && on('hat')) {
        const from = start + 3 * beat
        for (let hit = 0; hit < 4; hit++) {
          push({ t: from + (hit * beat) / 4, dur: 0.07, pitch: 60, vel: perc * (0.35 + 0.15 * hit), instrument: 'hat', pan: hit % 2 === 0 ? 0.3 : 0.6 })
        }
      }
    }
    // 过门:反向噪声从无到有,收在下一段的第一拍
    if (transition && on('riser')) {
      const length = Math.min(bar, beat * 2)
      push({ t: start + bar - length, dur: length, pitch: 60, vel: 0.5 + 0.3 * energy, instrument: 'riser', pan: 0 })
    }
  }
  // 收尾:主和弦长音,一直响到结尾
  const ending = (bars - 1) * bar
  if (ending < seconds && on('pad')) {
    ;(spec.scale === 'major' ? MAJOR : MINOR).forEach((interval, voice) => {
      push({ t: ending, dur: seconds - ending, pitch: spec.root + interval + 12, vel: spec.pad * 0.8, instrument: 'pad', pan: -0.3 + 0.3 * voice })
    })
  }
  notes.sort((a, b) => a.t - b.t)
  return { mood: options.mood, bpm, key: keyName(spec.root, spec.scale), seconds, sections, notes, seed, parts, swing }
}

/** 直接写乐谱时一条音符的输入:只校验,不生成 */
export const MAX_NOTES = 20_000

/**
 * 校验直接写的乐谱:每个音符都要有起音、时值、音高与乐器,越界、未知乐器都逐条报出来。
 * 时间用秒,不是拍:要按拍写就先换算成秒(60 / bpm × 拍数)。
 */
export function parseNotes(raw: unknown, seconds: number): { notes: Note[]; issues: string[] } {
  const issues: string[] = []
  const notes: Note[] = []
  if (!Array.isArray(raw)) return { notes, issues: ['notes 要是一个数组'] }
  if (raw.length > MAX_NOTES) return { notes, issues: [`notes 最多 ${MAX_NOTES} 个,给了 ${raw.length} 个`] }
  raw.forEach((item, index) => {
    const label = `第 ${index + 1} 个音符`
    if (!item || typeof item !== 'object') {
      issues.push(`${label}不是对象`)
      return
    }
    const entry = item as Record<string, unknown>
    const t = Number(entry.t)
    const dur = Number(entry.dur)
    const pitch = Number(entry.pitch)
    const vel = entry.vel === undefined || entry.vel === null ? 0.7 : Number(entry.vel)
    const pan = entry.pan === undefined || entry.pan === null ? 0 : Number(entry.pan)
    const before = issues.length
    if (!Number.isFinite(t) || t < 0) issues.push(`${label}的 t(起音秒)要是不小于 0 的数`)
    else if (t >= seconds) issues.push(`${label}的 t=${t} 超出片长 ${seconds} 秒`)
    if (!Number.isFinite(dur) || dur <= 0) issues.push(`${label}的 dur(时值秒)要大于 0`)
    if (!Number.isInteger(pitch) || pitch < 0 || pitch > 127) issues.push(`${label}的 pitch 要是 0–127 的整数(MIDI 音高,60 是中央 C)`)
    if (!Number.isFinite(vel) || vel < 0 || vel > 1) issues.push(`${label}的 vel(力度)要在 0–1 之间`)
    if (!Number.isFinite(pan) || pan < -1 || pan > 1) issues.push(`${label}的 pan(声像)要在 -1 到 1 之间`)
    if (!isInstrument(entry.instrument)) issues.push(`${label}的 instrument 只能是:${INSTRUMENTS.join(' / ')}`)
    if (issues.length === before) notes.push({ t, dur: Math.min(dur, seconds - t), pitch, vel, pan, instrument: entry.instrument as Instrument })
  })
  if (issues.length > 20) {
    const rest = issues.length - 20
    issues.length = 20
    issues.push(`…还有 ${rest} 处问题没列出来`)
  }
  return { notes, issues }
}

/** 用直接写的音符拼一份乐谱:不再生成任何音符,时间与力度原样保留 */
export function scoreFromNotes(options: { notes: Note[]; seconds: number; bpm: number; mood: MusicMood; seed?: number }): Score {
  const spec = SPECS[options.mood]
  const seconds = Math.max(2, options.seconds)
  const parts = INSTRUMENTS.filter((instrument) => options.notes.some((note) => note.instrument === instrument))
  const notes = options.notes
    .filter((note) => note.t >= 0 && note.t < seconds && note.dur > 0)
    .map((note) => ({ ...note, dur: Math.min(note.dur, seconds - note.t) }))
    .sort((a, b) => a.t - b.t)
  return {
    mood: options.mood,
    bpm: options.bpm > 0 ? options.bpm : MUSIC_MOODS.find((mood) => mood.id === options.mood)!.bpm,
    key: keyName(spec.root, spec.scale),
    seconds,
    sections: defaultSections(seconds),
    notes,
    seed: options.seed ?? 0,
    parts,
    swing: 0,
  }
}

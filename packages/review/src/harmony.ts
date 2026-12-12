// @motionshot/review — 轨道之间的和谐:人声与配乐的电平差、音效是否压过人声、镜头里长时间不动。
// 只给数字和结论,不替 agent 改片子;剪辑单只按结构读,不依赖 protocol。
// 阈值都是可覆盖的(见 ReviewLimits):缺省值是默认建议,不是硬规矩。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_REVIEW_LIMITS, measureSegmentLoudness, probe, resolveLimits, type Finding, type ReviewLimits } from './inspect.js'

/** 剪辑单里跟声音、镜头有关的字段;结构上兼容 FilmDoc */
export interface TrackClip {
  id: string
  kind: string
  src: string
  at: number
  start: number | null
  end: number | null
  speed?: number
  volume?: number
  shot?: string
  overrides: Array<{ lock?: boolean; volume?: Array<[number, number]> }>
}

export interface TrackFilm {
  tracks: Array<{ id?: string; clips: TrackClip[] }>
}

/** 旁白段内,人声至少要比配乐高这么多 dB;低于它就报 warning(听感上开始觉得配乐抢) */
export const VOICE_OVER_MUSIC_OK = DEFAULT_REVIEW_LIMITS.voiceOverMusicOk
/** 低于这个值就是 blocker:配乐明显盖过旁白,必须修 */
export const VOICE_OVER_MUSIC_BLOCKER = DEFAULT_REVIEW_LIMITS.voiceOverMusicBlocker

const round1 = (value: number): number => Math.round(value * 10) / 10
const toDb = (gain: number): number => 20 * Math.log10(Math.max(gain, 1e-6))

/**
 * 片段时长(成片时间轴上)。start/end 给了就用它们;为 null(用整段素材)时量素材自己的时长——
 * 之前这里直接返回 null,配乐常常写 start/end = null,于是根本没被测量过。
 */
async function lengthOf(clip: TrackClip, path: string): Promise<number | null> {
  const speed = clip.speed ?? 1
  if (!(speed > 0)) return null
  if (clip.end !== null && clip.start !== null) return (clip.end - clip.start) / speed
  if (!existsSync(path)) return null
  try {
    const info = await probe(path)
    if (!(info.duration > 0)) return null
    const from = clip.start ?? 0
    const until = clip.end ?? info.duration
    return Math.max(0, until - from) / speed
  } catch {
    return null
  }
}

/** 音量曲线在片段时长内的平均增益(按时间加权);曲线外按端点值算 */
function curveGain(points: Array<[number, number]>, length: number): number {
  if (points.length === 0 || length <= 0) return 1
  const sorted = [...points].sort((a, b) => a[0] - b[0])
  const gainAt = (time: number): number => {
    if (time <= sorted[0]![0]) return sorted[0]![1]
    for (let index = 1; index < sorted.length; index++) {
      const [t1, g1] = sorted[index]!
      const [t0, g0] = sorted[index - 1]!
      if (time <= t1) return t1 === t0 ? g1 : g0 + ((g1 - g0) * (time - t0)) / (t1 - t0)
    }
    return sorted.at(-1)![1]
  }
  // 每 0.1 秒取一个样再平均:足够精确,也够快
  const steps = Math.max(1, Math.round(length * 10))
  let sum = 0
  for (let index = 0; index < steps; index++) sum += gainAt(((index + 0.5) / steps) * length)
  return sum / steps
}

/** 片段在成片时间 [from, until] 内的实际增益:静态 volume × 曲线在这一段上的平均(曲线按素材时间写) */
function gainIn(clip: TrackClip, from: number, until: number): number {
  const base = clip.volume ?? 1
  const curve = clip.overrides.find((entry) => entry.volume !== undefined)?.volume
  if (!curve || curve.length === 0 || !(until > from)) return base
  const sorted = [...curve].sort((a, b) => a[0] - b[0])
  const gainAt = (time: number): number => {
    if (time <= sorted[0]![0]) return sorted[0]![1]
    for (let index = 1; index < sorted.length; index++) {
      const [t1, g1] = sorted[index]!
      const [t0, g0] = sorted[index - 1]!
      if (time <= t1) return t1 === t0 ? g1 : g0 + ((g1 - g0) * (time - t0)) / (t1 - t0)
    }
    return sorted.at(-1)![1]
  }
  const speed = clip.speed ?? 1
  const start = clip.start ?? 0
  const steps = Math.max(1, Math.round((until - from) * 10))
  let sum = 0
  for (let index = 0; index < steps; index++) {
    const filmTime = from + ((index + 0.5) / steps) * (until - from)
    sum += gainAt(start + (filmTime - clip.at) * speed)
  }
  return base * (sum / steps)
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

export interface TrackReport {
  /** 人声与配乐各自的有效响度(LUFS,已计入片段音量与让路曲线);缺一边就是 null */
  voice: number | null
  music: number | null
  /** 整段配乐的中位数口径:人声比配乐高多少 dB */
  voiceOverMusic: number | null
  /** 旁白段内最差的一处:人声比同一时刻的配乐高多少 dB(这才是听感) */
  voiceOverMusicInSpeech: number | null
  /** 落在旁白里、压到人声的音效 */
  sfxOverVoice: Array<{ clip: string; shot: string; over: number }>
  findings: Finding[]
}

/** 量各条声音轨道的实际电平,报出配乐盖过人声、音效压住旁白的地方。阈值可以按片子覆盖 */
export async function reviewTracks(filmDir: string, film: TrackFilm, limits: ReviewLimits = {}): Promise<TrackReport> {
  const L = resolveLimits(limits)
  const audio = film.tracks.flatMap((track) => track.clips).filter((clip) => clip.kind === 'audio')
  const levels = new Map<string, number>()
  /** 素材自身的基础电平(不含任何增益),给"旁白段内"的口径用 */
  const bases = new Map<string, number>()
  /** 片段在成片时间轴上的实际时长(含 start/end 为 null 的整段素材) */
  const lengths = new Map<string, number>()
  for (const clip of audio) {
    const path = join(filmDir, clip.src)
    const length = await lengthOf(clip, path)
    if (!existsSync(path) || length === null || length <= 0) continue
    const base = await measureSegmentLoudness(path, clip.start ?? 0, length)
    if (base === null) continue
    lengths.set(clip.id, length)
    bases.set(clip.id, base)
    const curve = clip.overrides.find((entry) => entry.volume !== undefined)?.volume
    levels.set(clip.id, base + toDb((clip.volume ?? 1) * (curve ? curveGain(curve, length) : 1)))
  }
  const levelOf = (clip: TrackClip): number | null => levels.get(clip.id) ?? null
  const baseOf = (clip: TrackClip): number | null => bases.get(clip.id) ?? null
  const lengthOfMeasured = (clip: TrackClip): number => lengths.get(clip.id) ?? 0
  const voiceClips = audio.filter((clip) => clip.shot && levels.has(clip.id))
  const musicClips = audio.filter((clip) => !clip.shot && levels.has(clip.id) && lengthOfMeasured(clip) > L.musicMinSeconds)
  const voice = median(voiceClips.map((clip) => levelOf(clip)!))
  const music = median(musicClips.map((clip) => levelOf(clip)!))
  const voiceOverMusic = voice !== null && music !== null ? round1(voice - music) : null

  // 旁白段内:配乐在每段旁白时间段上的实际电平,取人声高出最少的那一处
  let worst: { over: number; shot: string; music: string } | null = null
  for (const spoken of voiceClips) {
    const spokenLength = lengthOfMeasured(spoken)
    const spokenBase = baseOf(spoken)
    if (!(spokenLength > 0) || spokenBase === null) continue
    const spokenLevel = spokenBase + toDb(gainIn(spoken, spoken.at, spoken.at + spokenLength))
    for (const track of musicClips) {
      const trackLength = lengthOfMeasured(track)
      const trackBase = baseOf(track)
      if (!(trackLength > 0) || trackBase === null) continue
      const from = Math.max(track.at, spoken.at)
      const until = Math.min(track.at + trackLength, spoken.at + spokenLength)
      if (until - from <= 0.05) continue
      const level = trackBase + toDb(gainIn(track, from, until))
      const over = round1(spokenLevel - level)
      if (worst === null || over < worst.over) worst = { over, shot: spoken.shot ?? spoken.id, music: track.id }
    }
  }
  const voiceOverMusicInSpeech = worst?.over ?? null

  const sfxOverVoice: TrackReport['sfxOverVoice'] = []
  for (const sfx of audio.filter((clip) => !clip.shot && levels.has(clip.id) && lengthOfMeasured(clip) <= L.musicMinSeconds)) {
    const sfxLength = lengthOfMeasured(sfx)
    for (const spoken of voiceClips) {
      const spokenLength = lengthOfMeasured(spoken)
      const overlap = Math.min(sfx.at + sfxLength, spoken.at + spokenLength) - Math.max(sfx.at, spoken.at)
      if (overlap <= 0) continue
      const over = round1(levelOf(sfx)! - levelOf(spoken)!)
      if (over > -L.sfxUnderVoiceMin) sfxOverVoice.push({ clip: sfx.id, shot: spoken.shot!, over })
    }
  }

  const findings: Finding[] = []
  if (voiceOverMusic !== null) {
    findings.push({ level: 'info', message: `人声 ${round1(voice!)} LUFS · 配乐 ${round1(music!)} LUFS · 人声高 ${voiceOverMusic} dB` })
  }
  if (voiceOverMusicInSpeech !== null) {
    findings.push({ level: 'info', message: `旁白段内人声比配乐高 ${voiceOverMusicInSpeech} dB(最紧的一处:镜头 ${worst!.shot} 与配乐 ${worst!.music})` })
    if (voiceOverMusicInSpeech < L.voiceOverMusicBlocker) {
      findings.push({ level: 'error', message: `配乐盖过旁白:旁白段内人声只比配乐高 ${voiceOverMusicInSpeech} dB,低于 ${L.voiceOverMusicBlocker} dB 的下限——先降配乐整体电平,再用 mix_audio 让路(它会按目标信噪比算压低量)` })
    } else if (voiceOverMusicInSpeech < L.voiceOverMusicOk) {
      findings.push({ level: 'warning', message: `旁白段内人声只比配乐高 ${voiceOverMusicInSpeech} dB,建议 ${L.voiceOverMusicOk} dB 以上:把配乐压低,或用 mix_audio 让路` })
    }
  }
  for (const item of sfxOverVoice) {
    findings.push({ level: 'warning', message: `音效 ${item.clip} 落在旁白(镜头 ${item.shot})里,只比人声低 ${round1(-item.over)} dB,至少要低 ${L.sfxUnderVoiceMin} dB` })
  }
  return {
    voice: voice === null ? null : round1(voice),
    music: music === null ? null : round1(music),
    voiceOverMusic,
    voiceOverMusicInSpeech,
    sfxOverVoice,
    findings,
  }
}

/** 只看剪辑单写没写起止(不量素材):给"算不算配乐/音效"这种纯结构判断用 */
function lengthOfSync(clip: TrackClip): number | null {
  const speed = clip.speed ?? 1
  if (clip.end === null || clip.start === null || !(speed > 0)) return null
  return (clip.end - clip.start) / speed
}

/** 把冻结区间对照镜头:一镜里大部分时间都不动,报出来。阈值可以按片子覆盖 */
export function stillShots(film: TrackFilm, freezes: Array<[number, number]>, limits: ReviewLimits = {}): Finding[] {
  const L = resolveLimits(limits)
  const findings: Finding[] = []
  for (const clip of film.tracks.flatMap((track) => track.clips)) {
    if (clip.kind === 'audio') continue
    const length = lengthOfSync(clip)
    if (length === null || length <= 0) continue
    const from = clip.at
    const until = clip.at + length
    let still = 0
    for (const [start, end] of freezes) still += Math.max(0, Math.min(end, until) - Math.max(start, from))
    if (still >= L.stillMinSeconds && still / length >= L.stillShare) {
      findings.push({ level: 'warning', message: `镜头 ${clip.shot ?? clip.id} 有 ${round1(still)} 秒几乎不动(占这一镜 ${Math.round((still / length) * 100)}%)` })
    }
  }
  return findings
}

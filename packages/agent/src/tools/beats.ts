// @motionshot/agent — 拍点分析工具:量一段配乐的 BPM 与拍点,按文件内容缓存。
import { existsSync } from 'node:fs'
import { clipLength, type Clip, type FilmDoc } from '@motionshot/protocol'
import { analyzeBeats, decodeMono, type BeatAnalysis } from '../beats.js'
import type { FilmWorkspace } from '../film-workspace.js'
import { done, fail, fileHash, num, schema, str, tryRead, type ToolDefinition } from './shared.js'

const BEATS_FILE = 'beats.json'

export type BeatsCache = Record<string, BeatAnalysis & { src?: string; at?: string }>

export function readBeats(workspace: FilmWorkspace): BeatsCache {
  const raw = workspace.readJson<{ items?: unknown }>(BEATS_FILE, { items: {} })
  const items = raw.items
  return items && typeof items === 'object' && !Array.isArray(items) ? (items as BeatsCache) : {}
}

/** 剪辑单里的配乐片段:点名就按 id 找,否则取没标 data-shot、时长超过 4 秒的音频里最长的那条 */
export function musicClipOf(clips: Clip[], asked?: string): Clip | undefined {
  const audio = clips.filter((clip) => clip.kind === 'audio')
  if (asked) return audio.find((clip) => clip.id === asked)
  return audio.filter((clip) => !clip.shot && (clipLength(clip) ?? 0) > 4).sort((a, b) => (clipLength(b) ?? 0) - (clipLength(a) ?? 0))[0]
}

/**
 * 时间线上的拍点:把缓存的拍点(配乐文件自己的时间)换算到成片时间轴。
 * 没量过、量不出稳定节拍、剪辑单里没有配乐时返回 null——界面不画刻度,也不拿一串可能错的拍点去误导切点。
 */
export function beatsOnTimeline(
  workspace: FilmWorkspace,
  doc: FilmDoc | null,
): { clip: string; src: string; bpm: number; confidence: number; note: string; at: number[] } | null {
  if (!doc) return null
  const music = musicClipOf(doc.tracks.flatMap((track) => track.clips))
  if (!music) return null
  // 同一段配乐改过内容会留下几条缓存:取最近量的那一条
  const hit = Object.values(readBeats(workspace))
    .filter((item) => item.src === music.src)
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))[0]
  if (!hit || !hit.usable || hit.beats.length === 0) return null
  const speed = music.speed && music.speed > 0 ? music.speed : 1
  const start = music.start ?? 0
  const length = clipLength(music) ?? 0
  // 成片时间 = 片段在成片上的起点 + (拍点在素材里的时间 - 素材起点) / 速度;落在片段之外的不算
  const at = hit.beats
    .map((beat) => Math.round((music.at + (beat - start) / speed) * 1000) / 1000)
    .filter((time) => time >= music.at - 1e-6 && time <= music.at + length + 1e-6)
  return at.length > 0 ? { clip: music.id, src: music.src, bpm: hit.bpm, confidence: hit.confidence, note: hit.note, at } : null
}

export const beatTools: ToolDefinition[] = [
  {
    name: 'analyze_music',
    description:
      '量一段配乐的 BPM 与拍点并缓存:外部生成的配乐不给拍点,check_cues 就无从对拍。clip 缺省取剪辑单里的配乐(没标 data-shot、时长超过 4 秒的音频里最长的那条)。结果按文件内容缓存,同一段配乐只量一次;置信度不够(铺底音、散板、氛围音乐)时不给拍点,按自由速度处理。量出来的拍点写进 .state/beats.json,check_cues 会自己读,不用把拍点抄进 timeline.js。',
    parameters: schema({
      clip: str('配乐片段 id;缺省取剪辑单里的配乐'),
      bpmHint: num('已知的大致速度(每分钟拍数):给了就只在它附近找,避免半速/倍速错判'),
    }),
    async run(args, ctx) {
      const { workspace } = ctx
      const read = tryRead(workspace)
      if (!read) return fail('还没有剪辑单(先 put_film)')
      const asked = typeof args.clip === 'string' ? args.clip.trim() : ''
      const clips = read.project.film.tracks.flatMap((track) => track.clips)
      const music = musicClipOf(clips, asked || undefined)
      if (!music) return fail(asked ? `剪辑单里没有音频片段 ${asked}` : '剪辑单里没有配乐片段(没标 data-shot、时长超过 4 秒的音频)')
      const path = workspace.path(music.src)
      if (!existsSync(path)) return fail(`配乐文件不存在:${music.src}`)
      const key = fileHash(path)
      const cache = readBeats(workspace)
      const hit = cache[key]
      const hint = typeof args.bpmHint === 'number' && args.bpmHint > 0 ? args.bpmHint : undefined
      const analysis = hit ?? analyzeBeats(await decodeMono(path), 22_050, hint ? { bpmHint: hint } : {})
      if (!hit) {
        workspace.writeJson(BEATS_FILE, { items: { ...cache, [key]: { ...analysis, src: music.src, at: new Date().toISOString() } } })
      }
      return done({
        clip: music.id,
        src: music.src,
        cached: Boolean(hit),
        bpm: analysis.bpm,
        beats: analysis.beats.length,
        confidence: analysis.confidence,
        usable: analysis.usable,
        firstBeats: analysis.beats.slice(0, 8),
        note: analysis.note,
      })
    },
  },
]

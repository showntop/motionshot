// @motionshot/protocol — OpenFilm 剪辑单(film.html)的类型化模型。只描述数据,不做 IO。
// 约定(我们的子集,叠在 OpenFilm 协议之上):
//   - 项目内文件名全小写;镜头有稳定 id,画面片段与它的声音片段标同一个 data-shot
//   - 镜头页面自包含(不访问外网),片段结束时间不得超过页面 duration

import { parse, type HTMLElement } from 'node-html-parser'

export type ClipKind = 'page' | 'video' | 'image' | 'audio'

/** 手改:写在剪辑单里,和页面代码分开;agent 重写页面后仍然生效 */
export interface Override {
  /** CSS 选择器,定位页面里的元素 */
  at?: string
  text?: string
  style?: Record<string, string>
  /** 平移像素 [x, y] */
  t?: [number, number]
  s?: number
  r?: number
  n?: number
  lock?: boolean
  /** 片段自身的淡入/淡出秒数 */
  fade?: [number, number]
  /** 随时间变化的音量:[[秒, 音量], …]。秒是素材自己的时间(片段被 #t= 裁掉开头时,按素材时间算),时间严格递增;音量 1 是原样,0.5 约 -6dB。最多 1000 个点 */
  volume?: Array<[number, number]>
}

export interface Clip {
  /** 剪辑单内唯一 */
  id: string
  kind: ClipKind
  /** 相对项目根的路径,不含 #t= 片段 */
  src: string
  /** 成片时间轴上的起点(秒) */
  at: number
  /** 素材自身的起止秒;null = 不限(#t=in 到素材结尾,或整个素材) */
  start: number | null
  end: number | null
  speed?: number
  volume?: number
  className?: string
  style?: string
  /** 镜头 id:画面片段与它的声音片段共用 */
  shot?: string
  overrides: Override[]
  /** 协议允许但本模型不解释的属性(alt、title、lang、dir、aria 与 data 属性),原样保留 */
  extra: Record<string, string>
}

export interface Track {
  id?: string
  hidden?: boolean
  muted?: boolean
  locked?: boolean
  clips: Clip[]
}

export interface FilmDoc {
  width: number
  height: number
  lang: string
  /** head 里的样式,原样保留 */
  css: string
  /** 靠前的轨道在上面 */
  tracks: Track[]
}

export type IssueLevel = 'error' | 'warning'

export interface Issue {
  level: IssueLevel
  message: string
  /**
   * 稳定的分类:人和模型按它分流,不靠读文本猜。
   * missing_file / outside_project / bad_time / bad_fade / shot_mismatch / file_name / page_duration /
   * duplicate_id / bad_id / unfilled_clip / reference_material / media_range
   */
  code?: string
  /** 相对项目根的路径 */
  file?: string
  clipId?: string
}

export const DEFAULT_STAGE = { width: 1920, height: 1080 } as const

const CLIP_TAGS: Record<string, ClipKind> = { iframe: 'page', video: 'video', img: 'image', audio: 'audio' }
const ATTRIBUTE_KEYS = new Set(['id', 'src', 'at', 'speed', 'volume', 'class', 'style', 'data-shot', 'overrides'])

function isClipElement(node: { nodeType: number; tagName?: string }): boolean {
  return node.nodeType === 1 && Boolean(node.tagName && CLIP_TAGS[node.tagName.toLowerCase()])
}

/**
 * 数字或数字字符串 → 有限数,其余一律 null。
 * 模型写剪辑单时经常把数值写成字符串("0"、"6.452"),这和 film.html 里属性本来就是字符串一致;
 * 只认 number 会把这些值悄悄丢掉,后面报「起止定不下来」而它明明写过——工具不能替模型把写错变成没写。
 */
const finite = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function parseFragment(src: string): { path: string; start: number | null; end: number | null; malformed: boolean } {
  const index = src.indexOf('#t=')
  if (index < 0) return { path: src, start: null, end: null, malformed: false }
  const path = src.slice(0, index)
  const raw = src.slice(index + 3)
  const range = raw.split(',')
  const first = range[0] === '' ? null : Number(range[0])
  const second = range[1] === undefined ? null : range[1] === '' ? null : Number(range[1])
  const malformed = raw.includes('#t=') || range.length > 2 || (first !== null && !Number.isFinite(first)) || (second !== null && !Number.isFinite(second))
  return { path, start: finite(first), end: finite(second), malformed }
}

function formatFragment(src: string, start: unknown, end: unknown): string {
  // src 里自带的 #t= 不留着自己再拼(否则写成 #t=0,4#t=…);给了数字起止的以数字为准
  const own = parseFragment(src)
  const from = finite(start) ?? own.start
  const until = finite(end) ?? own.end
  if (from === null && until === null) return own.path
  return `${own.path}#t=${from ?? ''},${until ?? ''}`
}

const TAG_TO_KIND: Record<string, ClipKind> = { iframe: 'page', img: 'image' }

/**
 * 把外面给来的片段收成规范形:模型 JSON 里漏了 start/end 时它们是 undefined,
 * 不能让 undefined 拼进 #t=、也不能让校验拿它去比大小。数值写成字符串的按数字收;
 * 其余(不是数字、也不是数字字符串)一律按 null(= 不限),由工具层报出收到的原值。
 */
export function normalizeClip(clip: Clip): Clip {
  const own = parseFragment(clip.src)
  return {
    ...clip,
    // 模型常把 kind 写成标签名(iframe / img),按约定收成 page / image
    kind: TAG_TO_KIND[clip.kind] ?? clip.kind,
    src: own.path,
    at: finite(clip.at) ?? 0,
    start: finite(clip.start) ?? own.start,
    end: finite(clip.end) ?? own.end,
    overrides: Array.isArray(clip.overrides) ? clip.overrides : [],
    extra: clip.extra && typeof clip.extra === 'object' ? clip.extra : {},
  }
}

export function clipLength(clip: Clip): number | null {
  const span = clip.end !== null && clip.start !== null ? clip.end - clip.start : null
  if (span === null) return null
  const speed = clip.speed ?? 1
  return speed > 0 ? span / speed : null
}

/** 成片时长(秒):最后一个片段结束的时刻;任一片段时长未知时为 null */
export function filmDuration(film: FilmDoc): number | null {
  let end: number | null = 0
  for (const track of film.tracks) {
    for (const clip of track.clips) {
      const length = clipLength(clip)
      if (length === null) return null
      end = Math.max(end ?? 0, clip.at + length)
    }
  }
  return end
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function parseNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) ? value : fallback
}

function parseOverrides(raw: string | undefined): { value: Override[]; invalid: boolean } {
  if (raw === undefined || raw.trim() === '') return { value: [], invalid: false }
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'object' || entry === null)) {
      return { value: [], invalid: true }
    }
    return { value: value as Override[], invalid: false }
  } catch {
    return { value: [], invalid: true }
  }
}

/** 音量曲线写错的地方:[秒, 音量] 的点列,时间严格递增,最多 1000 个点 */
function volumeIssues(overrides: Override[], clipId: string): Issue[] {
  const issues: Issue[] = []
  for (const entry of overrides) {
    const points: unknown = entry.volume
    if (points === undefined) continue
    const wellFormed =
      Array.isArray(points) && points.every((point) => Array.isArray(point) && point.length === 2 && typeof point[0] === 'number' && typeof point[1] === 'number')
    if (!wellFormed) {
      issues.push({ level: 'error', clipId, message: `片段 ${clipId} 的 volume 覆盖要写成 [[秒, 音量], …]` })
      continue
    }
    const list = points as Array<[number, number]>
    if (list.length > 1000) issues.push({ level: 'error', clipId, message: `片段 ${clipId} 的 volume 覆盖有 ${list.length} 个点,最多 1000 个` })
    if (list.some((point, index) => index > 0 && point[0] <= list[index - 1]![0])) issues.push({ level: 'error', clipId, message: `片段 ${clipId} 的 volume 覆盖的时间要严格递增` })
  }
  return issues
}

function decodeAttributes(overrides: Override[]): string {
  // 单引号属性里不能出现 ' 和 <;JSON 的 \uXXXX 转义保持含义不变
  return JSON.stringify(overrides).replaceAll("'", '\\u0027').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
}

function serializeClip(clip: Clip): string {
  const attrs = new Map<string, string>()
  attrs.set('id', clip.id)
  attrs.set('src', formatFragment(clip.src, clip.start, clip.end))
  attrs.set('at', String(round3(finite(clip.at) ?? 0)))
  if (clip.speed !== undefined) attrs.set('speed', String(clip.speed))
  if (clip.volume !== undefined) attrs.set('volume', String(clip.volume))
  if (clip.className) attrs.set('class', clip.className)
  if (clip.style) attrs.set('style', clip.style)
  if (clip.shot) attrs.set('data-shot', clip.shot)
  for (const [key, value] of Object.entries(clip.extra)) attrs.set(key, value)
  if (clip.overrides.length > 0) attrs.set('overrides', decodeAttributes(clip.overrides))
  const text = [...attrs]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}="${value.replaceAll('"', '&quot;')}"`)
    .join(' ')
  const tag = clip.kind === 'page' ? 'iframe' : clip.kind
  return `<${tag} ${text}></${tag}>`
}

function serializeTrack(track: Track): string {
  const attrs: string[] = []
  if (track.id) attrs.push(`id="${track.id}"`)
  if (track.hidden) attrs.push('hidden')
  if (track.muted) attrs.push('muted')
  if (track.locked) attrs.push('locked')
  const open = attrs.length > 0 ? `<section ${attrs.join(' ')}>` : '<section>'
  return [open, ...track.clips.map((clip) => `  ${serializeClip(clip)}`), '</section>'].join('\n')
}

/** 解析 film.html。解析不了的片段(缺 id/src、overrides 不是 JSON)进 issues,不静默丢弃 */
export function parseFilm(html: string): { doc: FilmDoc; issues: Issue[] } {
  const issues: Issue[] = []
  const root = parse(html)
  const viewport = root.querySelector('head meta[name="viewport"]')
  const size = viewport?.getAttribute('content') ?? ''
  const width = /width\s*=\s*(\d+)/.exec(size)?.[1]
  const height = /height\s*=\s*(\d+)/.exec(size)?.[1]
  const style = root.querySelector('head style')
  const tracks: Track[] = []
  const seen = new Map<string, number>()
  for (const section of root.querySelectorAll('body > section')) {
    const track: Track = {
      id: section.getAttribute('id') ?? undefined,
      hidden: section.hasAttribute('hidden'),
      muted: section.hasAttribute('muted'),
      locked: section.hasAttribute('locked'),
      clips: [],
    }
    for (const node of section.childNodes) {
      if (!isClipElement(node as never)) continue
      const element = node as HTMLElement
      const kind = CLIP_TAGS[element.tagName.toLowerCase()]!
      const id = element.getAttribute('id')
      const rawSrc = element.getAttribute('src')
      if (!id || !rawSrc) {
        issues.push({ level: 'error', message: `片段缺少 id 或 src(<${element.tagName.toLowerCase()}>)`, clipId: id })
        continue
      }
      if (seen.has(id)) {
        issues.push({ level: 'error', message: `片段 id 重复:${id}`, clipId: id })
      }
      seen.set(id, (seen.get(id) ?? 0) + 1)
      const fragment = parseFragment(rawSrc)
      if (fragment.malformed) {
        issues.push({ level: 'error', message: `片段 ${id} 的 #t= 要写成 #t=起,止 或 #t=起,都是数字:${rawSrc}`, clipId: id })
      }
      const overrides = parseOverrides(element.getAttribute('overrides'))
      if (overrides.invalid) issues.push({ level: 'error', message: `overrides 不是合法的 JSON 数组:${id}`, clipId: id })
      else issues.push(...volumeIssues(overrides.value, id))
      const extra: Record<string, string> = {}
      for (const key of Object.keys(element.attributes)) {
        if (!ATTRIBUTE_KEYS.has(key)) extra[key] = element.attributes[key]!
      }
      track.clips.push(
        normalizeClip({
          id,
          kind,
          src: rawSrc,
          at: parseNumber(element.getAttribute('at'), 0),
          start: fragment.start,
          end: fragment.end,
          speed: element.hasAttribute('speed') ? parseNumber(element.getAttribute('speed'), 1) : undefined,
          volume: element.hasAttribute('volume') ? parseNumber(element.getAttribute('volume'), 1) : undefined,
          className: element.getAttribute('class') ?? undefined,
          style: element.getAttribute('style') ?? undefined,
          shot: element.getAttribute('data-shot') ?? undefined,
          overrides: overrides.value,
          extra,
        }),
      )
    }
    tracks.push(track)
  }
  const doc: FilmDoc = {
    width: width ? Number(width) : DEFAULT_STAGE.width,
    height: height ? Number(height) : DEFAULT_STAGE.height,
    lang: root.getAttribute('lang') ?? root.querySelector('html')?.getAttribute('lang') ?? 'zh',
    css: (style?.textContent ?? '').trim(),
    tracks,
  }
  return { doc, issues }
}

/** 序列化为 film.html。视图 canonical:属性按名字排序、时间保留三位小数 */
export function serializeFilm(doc: FilmDoc): string {
  const lines = [
    '<!doctype html>',
    `<html lang="${doc.lang}">`,
    '<head>',
    '<meta charset="utf-8">',
    `<meta name="viewport" content="width=${doc.width}, height=${doc.height}">`,
  ]
  if (doc.css.trim() !== '') lines.push('<style>', doc.css.trimEnd(), '</style>')
  lines.push('</head>', '<body>')
  for (const track of doc.tracks) lines.push(...serializeTrack(track).split('\n'))
  lines.push('</body>', '</html>', '')
  return lines.join('\n')
}

// @motionshot/render — 一段画面实际依赖哪些文件:分段缓存键按它收敛。
//
// 以前每一段的键都把片子里所有「不是片段、但页面可能加载」的脚本、样式、图片与字体全哈希一遍。
// 代价是:改一张只有第 12 镜用的图、重跑一次 voice_cues(全片每一页都引它),全片每一段都要重渲。
// 这里按页面真正加载的东西收敛;遇到读不出路径的动态加载就整段退回「整目录都进键」——宁可多渲,不可错渲。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** 页面可能加载的素材扩展名:出现在字符串字面量里就算一条引用 */
const ASSET_EXT = 'js|mjs|css|json|png|jpe?g|webp|svg|gif|woff2?|ttf|otf|vtt|srt|mp3|wav|m4a|flac|ogg|mp4|webm|mov'

/** HTML 属性里的引用 */
const HTML_ATTR = /\b(?:src|href|poster)\s*=\s*["']([^"']+)["']/gi
/** CSS 的 url() */
const CSS_URL = /url\(\s*["']?([^"')]+)["']?\s*\)/gi
/** 脚本里的路径字面量:new Image().src = 'assets/x.png'、fetch('assets/data.json')、import x from './lib.js' 都落在这里 */
const LITERAL_PATH = new RegExp(`["']([^"'\\n]*\\.(?:${ASSET_EXT}))["']`, 'gi')

/**
 * 读不出路径的动态加载:命中任何一条,这一段就整目录进键。
 * 判据是「加载的入口不是字符串字面量」——路径在运行时拼出来,静态读不出来,只能保守。
 */
const DYNAMIC_LOADS: RegExp[] = [
  /\bimport\s*\(\s*(?!["'`])/,
  /\bimportScripts\s*\(\s*(?!["'`])/,
  /\bnew\s+Worker\s*\(\s*(?!["'`])/,
  /\bXMLHttpRequest\b/,
  /\bfetch\s*\(\s*(?!["'`])/,
  /\.(?:src|href)\s*=\s*(?!["'`])/,
  /\bsetAttribute\s*\(\s*["'](?:src|href)["']\s*,\s*(?!["'`])/,
  /url\(\s*(?!["'])/,
  // 模板里插值出路径:`assets/${id}.png`
  new RegExp('`[^`]*\\.(?:' + ASSET_EXT + ')[^`]*\\$\\{'),
  // 字符串拼出路径:'assets/' + name + '.png'
  new RegExp(`["'][^"'\\n]*\\.(?:${ASSET_EXT})["']\\s*\\+`),
  new RegExp(`\\+\\s*["'][^"'\\n]*\\.(?:${ASSET_EXT})["']`),
]

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 这一镜怎么读旁白锚点表:只读自己那一镜时可以按镜切片 */
const scopedVoice = (shotId: string): RegExp => new RegExp(`VOICE\\.shots\\s*(?:\\[\\s*["']${escape(shotId)}["']\\s*\\]|\\.${escape(shotId)}\\b)`, 'g')
const ANY_VOICE_SHOTS = /VOICE\.shots/g

export interface VoiceSlice {
  shotId: string
  /** 页面读了 VOICE.fingerprint:它一变整份都要重算 */
  fingerprint: boolean
  /** 页面读了 VOICE.missing */
  missing: boolean
}

export interface Dependency {
  /** 相对项目根的路径 */
  file: string
  /** 旁白锚点表按镜头切片进键;给不出切片摘要时调用方退回整份摘要 */
  voiceSlice?: VoiceSlice
}

export interface Dependencies {
  entries: Dependency[]
  /** 读不出依赖:整目录都进键 */
  whole: boolean
}

/** 把一条引用解析成项目内的相对路径;外网、data:、blob: 与逃出项目根的路径都不算 */
function resolveRef(dir: string, from: string, ref: string): string | null {
  const clean = ref.split('#')[0]!.split('?')[0]!.trim()
  if (!clean || /^(?:https?:|data:|blob:|\/\/)/i.test(clean)) return null
  // 渲染器按项目根提供文件:以 / 开头的路径也按项目内相对路径算
  const abs = clean.startsWith('/') ? resolve(dir, `.${clean}`) : resolve(dirname(join(dir, from)), clean)
  const rel = relative(dir, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

/** 读成文本;不存在、是目录或含 NUL 字节(二进制素材)都返回 null */
function readText(dir: string, file: string): string | null {
  const abs = join(dir, file)
  try {
    if (!existsSync(abs) || !statSync(abs).isFile()) return null
    const buffer = readFileSync(abs)
    if (buffer.includes(0)) return null
    return buffer.toString('utf8')
  } catch {
    return null
  }
}

const isText = (file: string): boolean => /\.(?:html?|js|mjs|css|json)$/i.test(file)

/**
 * 一个页面(及其加载的脚本与样式)真正依赖哪些文件。
 * 引用了但还不存在的文件也进清单:它出现时键必须变,否则会拿旧段去拼。
 */
export function pageDependencies(dir: string, src: string, shotId = ''): Dependencies {
  const files = new Set<string>()
  const visited = new Set<string>()
  const queue: string[] = [src]
  let voiceMentions = 0
  let voiceScoped = 0
  let voiceFingerprint = false
  let voiceMissing = false

  while (queue.length > 0) {
    const file = queue.shift()!
    if (visited.has(file)) continue
    visited.add(file)
    const text = readText(dir, file)
    if (text === null) continue
    if (DYNAMIC_LOADS.some((pattern) => pattern.test(text))) return { entries: [], whole: true }

    // 旁白锚点表怎么读:决定能不能按镜切片。锚点表自己不算「谁在读它」
    if (file !== 'voice.js' && text.includes('VOICE')) {
      const scoped = shotId ? [...text.matchAll(scopedVoice(shotId))].length : 0
      const any = [...text.matchAll(ANY_VOICE_SHOTS)].length
      voiceMentions += Math.max(any, scoped, 1)
      voiceScoped += scoped
      if (/VOICE\.fingerprint/.test(text)) voiceFingerprint = true
      if (/VOICE\.missing/.test(text)) voiceMissing = true
    }

    for (const pattern of [HTML_ATTR, CSS_URL, LITERAL_PATH]) {
      for (const match of text.matchAll(pattern)) {
        const rel = resolveRef(dir, file, match[1]!)
        if (!rel) continue
        files.add(rel)
        if (isText(rel)) queue.push(rel)
      }
    }
  }

  const entries: Dependency[] = [...files].sort().map((file) => {
    if (file !== 'voice.js' || voiceMentions === 0) return { file }
    // 只有「每一处 VOICE.shots 都指向本镜」时才切片;读别的镜、读整个对象都退回整份
    if (voiceScoped === 0 || voiceScoped < voiceMentions) return { file }
    return { file, voiceSlice: { shotId, fingerprint: voiceFingerprint, missing: voiceMissing } }
  })
  return { entries, whole: false }
}

/**
 * 旁白锚点表里这一镜那一份的摘要;读不成 JSON 就返回 null(调用方退回整份摘要)。
 * 不带 fingerprint:它一变就等于全片重算,切片的意义就没了;页面真的读了它才会带上。
 */
export function voiceSliceDigest(dir: string, file: string, slice: VoiceSlice): string | null {
  const raw = readText(dir, file)
  if (raw === null) return null
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed: { shots?: unknown; fingerprint?: unknown; missing?: unknown }
  try {
    parsed = JSON.parse(raw.slice(start, end + 1)) as typeof parsed
  } catch {
    return null
  }
  const shots = parsed?.shots
  if (!shots || typeof shots !== 'object') return null
  const picked: Record<string, unknown> = { shot: (shots as Record<string, unknown>)[slice.shotId] ?? null }
  if (slice.fingerprint) picked.fingerprint = parsed.fingerprint ?? null
  if (slice.missing) picked.missing = parsed.missing ?? null
  return createHash('sha256').update(JSON.stringify(picked)).digest('hex').slice(0, 16)
}

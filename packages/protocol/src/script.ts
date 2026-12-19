// @motionshot/protocol — 方案之外的两份执行文档:文案(script.md)与分镜(storyboard.md)。
// 两者共用一套逐拍语法:一个标题行(编号 · 标题 · 秒数)加若干带标签的字段。
// 编号就是镜头编号,与 shots/<id>.html、data-shot、旁白片段对齐;编号一经确认不再变动。
import { createHash } from 'node:crypto'
import type { FilmMode } from './library.js'

export const SCRIPT_FILE = 'script.md'
export const STORYBOARD_FILE = 'storyboard.md'

export const scriptFileOf = (mode: FilmMode): string => (mode === 'script' ? SCRIPT_FILE : STORYBOARD_FILE)

/** 逐拍字段:两种文档共用同一组键;没有的字段就不写 */
export const BEAT_FIELDS = ['visual', 'screen', 'say', 'sound', 'keyframe', 'transition', 'beat', 'facts'] as const
export type BeatField = (typeof BEAT_FIELDS)[number]

/** 字段标签:写文件与给用户看都用它;解析时同义标签归到同一个键 */
export const BEAT_LABELS: Record<BeatField, string> = {
  visual: '画面',
  screen: '屏显',
  say: '口播',
  sound: '声音',
  keyframe: '关键帧',
  transition: '转场',
  beat: '拍点',
  facts: '事实',
}

const LABEL_OF: Record<string, BeatField> = {
  画面: 'visual',
  屏显: 'screen',
  短标题字: 'screen',
  标题字: 'screen',
  口播: 'say',
  旁白: 'say',
  声音: 'sound',
  音乐: 'sound',
  音效: 'sound',
  关键帧: 'keyframe',
  转场: 'transition',
  拍点: 'beat',
  事实: 'facts',
  出处: 'facts',
  ...Object.fromEntries(Object.entries(BEAT_LABELS).map(([key, label]) => [label, key as BeatField])),
}

export const BEAT_ID = /^[a-z0-9][a-z0-9-]*$/

/** 字段键:规范英文键或文档里的同义中文标签(画面 / 屏显 / 短标题字 / 口播 …)都认;不在表里返回 null */
export function beatFieldKey(key: string): BeatField | null {
  if ((BEAT_FIELDS as readonly string[]).includes(key)) return key as BeatField
  return LABEL_OF[key] ?? null
}

/** 新拍编号:插在 after 后面时用 03a、03b…,缺省接在最大数字编号后面;保证未占用、顺序不乱 */
export function autoBeatId(beats: readonly Beat[], after = ''): string {
  const used = new Set(beats.map((beat) => beat.id))
  if (after) {
    const numeric = /^(\d+)[a-z]?$/.exec(after)
    if (numeric) {
      for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
        const candidate = `${numeric[1]}${letter}`
        if (!used.has(candidate)) return candidate
      }
    }
    for (let index = 2; ; index++) {
      const candidate = `${after}-${index}`
      if (!used.has(candidate)) return candidate
    }
  }
  let max = 0
  for (const beat of beats) if (/^\d+$/.test(beat.id)) max = Math.max(max, Number(beat.id))
  for (let index = max + 1; ; index++) {
    const id = String(index).padStart(2, '0')
    if (!used.has(id)) return id
  }
}

export interface Beat {
  id: string
  title: string
  /** 预计或实测秒数;没写是 null */
  seconds: number | null
  fields: Partial<Record<BeatField, string>>
}

export interface ScriptDoc {
  /** 第一个标题行之前的文字(文档说明、口径、合计目标) */
  preamble: string
  beats: Beat[]
}

/** 标题行:## 03 · 标题 · 6s(标题可省、秒数可省;分隔符接受 · • | 与空格) */
const HEADING = /^##\s+(.+?)\s*$/
const SECONDS = /^(\d+(?:\.\d+)?)\s*(?:s|秒)$/i
const FIELD_LINE = /^(?:[-*]\s*)?(?:\*\*)?([^:*：]+?)(?:\*\*)?\s*[:：]\s*(.*)$/
const CONTINUATION_PREFIX = /^[-*]\s+|\s{2,}/

function parseHeading(text: string): Omit<Beat, 'fields'> | null {
  const parts = text
    .split(/\s*[·•｜|]\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) return null
  const first = parts[0]!
  const id = first.split(/\s+/)[0]!
  if (!BEAT_ID.test(id)) return null
  let title = parts[0]!.slice(id.length).trim()
  let seconds: number | null = null
  const last = parts.at(-1)!
  const matched = SECONDS.exec(last)
  if (matched) {
    seconds = Number(matched[1])
    if (parts.length > 1) {
      const rest = parts.slice(1, -1)
      title = [title, ...rest].filter(Boolean).join(' · ')
    }
  } else if (parts.length > 1) {
    title = [title, ...parts.slice(1)].filter(Boolean).join(' · ')
  }
  return { id, title, seconds }
}

function isHeading(line: string): boolean {
  if (!HEADING.test(line)) return false
  return parseHeading(HEADING.exec(line)![1]!) !== null
}

/** 解析一份逐拍文档。认不出的字段行当上一字段的续行;标题行之前的内容留在 preamble */
export function parseScriptDoc(source: string): ScriptDoc {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const preamble: string[] = []
  const beats: Beat[] = []
  let beat: Beat | null = null
  let field: BeatField = 'visual'
  let buffer: string[] = []

  const flush = (): void => {
    if (!beat) return
    const value = buffer.join('\n').trim()
    if (value) beat.fields[field] = value
    buffer = []
  }

  for (const line of lines) {
    const heading = HEADING.exec(line)
    const parsed = heading ? parseHeading(heading[1]!) : null
    if (heading && parsed) {
      flush()
      beat = { id: parsed.id, title: parsed.title, seconds: parsed.seconds, fields: {} }
      beats.push(beat)
      field = 'visual'
      continue
    }
    if (!beat) {
      preamble.push(line)
      continue
    }
    const cleaned = line.trim().replace(/^[-*]\s+/, '')
    const matched = FIELD_LINE.exec(cleaned)
    const label = matched ? LABEL_OF[matched[1]!.trim()] : undefined
    if (matched && label) {
      flush()
      field = label
      buffer = [matched[2]!.trim()]
      continue
    }
    if (!cleaned) {
      buffer.push('')
      continue
    }
    buffer.push(line.trim().replace(CONTINUATION_PREFIX, ''))
  }
  flush()
  return { preamble: preamble.join('\n').trim(), beats }
}

function renderBeat(beat: Beat): string {
  const title = beat.title.trim()
  const parts = [beat.id, title, beat.seconds === null ? '' : `${beat.seconds}s`].filter(Boolean)
  const head = `## ${parts.join(' · ')}`
  const fields: string[] = []
  for (const key of BEAT_FIELDS) {
    const value = beat.fields[key]?.trim()
    if (!value) continue
    fields.push(`${BEAT_LABELS[key]}:${value.includes('\n') ? `\n${value}` : ` ${value}`}`)
  }
  return [head, ...fields].join('\n')
}

/** 写回一份逐拍文档:前言行原样保留,逐拍按统一字段顺序重排 */
export function renderScriptDoc(doc: ScriptDoc): string {
  const head = doc.preamble.trim()
  const body = doc.beats.map(renderBeat).join('\n\n')
  return `${[head, body].filter(Boolean).join('\n\n')}\n`
}

/** 一拍的内容指纹:确认时按拍记录,改了这一拍它对不上就算过期 */
export function beatHash(beat: Beat): string {
  const fields = BEAT_FIELDS.flatMap((key) => {
    const value = beat.fields[key]?.trim()
    return value ? [[key, value]] : []
  })
  return createHash('sha256')
    .update(JSON.stringify([beat.id, beat.title.trim(), beat.seconds, fields]))
    .digest('hex')
    .slice(0, 16)
}

/** 全部拍的指纹表:确认记录里存的就是它 */
export function fingerprintBeats(beats: Beat[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const beat of beats) out[beat.id] = beatHash(beat)
  return out
}

/**
 * 文案指纹:只算要念出来的口播、秒数与标题。
 * 画面/屏显/声音/事实等属于分镜与关键帧(look)的确认范围,改了它们不该把文案确认打回过期。
 */
export function scriptBeatHash(beat: Beat): string {
  return createHash('sha256')
    .update(JSON.stringify([beat.id, beat.title.trim(), beat.seconds, beat.fields.say?.trim() ?? '']))
    .digest('hex')
    .slice(0, 16)
}

/** 全部拍的文案指纹表 */
export function scriptFingerprintBeats(beats: Beat[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const beat of beats) out[beat.id] = scriptBeatHash(beat)
  return out
}

/** 只数要念出来的字符(汉字、字母、数字):口播按语速算时长用 */
export function spokenChars(text: string): number {
  return (text.match(/[\p{L}\p{N}]/gu) ?? []).length
}

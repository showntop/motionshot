// @motionshot/agent — 字幕导出:把各句旁白的逐词时间按成片时间轴汇总成一份 .srt。
// 文本以旁白原文为准(voice-index 里记着,带标点),.vtt 只负责时间:
// 早先从 .vtt 的逐词 token 拼字,而 token 在对齐阶段就被去掉了标点,导出的字幕和画面里手写的字幕对不上。
import { existsSync, readFileSync } from 'node:fs'
import type { Clip } from '@motionshot/protocol'
import { readVoiceIndex } from '../context.js'
import { done, fail, guardedOut, num, schema, str, tryRead, type ToolDefinition } from './shared.js'

export interface Word {
  start: number
  end: number
  text: string
}

/** WebVTT 里的时间:00:00:01.500 或 00:01.500 */
function parseStamp(raw: string): number | null {
  const parts = raw.trim().split(':')
  if (parts.length < 2 || parts.length > 3) return null
  const seconds = Number(parts.at(-1))
  const minutes = Number(parts.at(-2))
  const hours = parts.length === 3 ? Number(parts[0]) : 0
  if (![seconds, minutes, hours].every(Number.isFinite)) return null
  return hours * 3600 + minutes * 60 + seconds
}

/** 只取 cue 的起止与文字;解析不了的 cue 丢掉 */
export function parseVtt(body: string): Word[] {
  const words: Word[] = []
  for (const block of body.split(/\r?\n\r?\n+/)) {
    const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    const arrow = lines.findIndex((line) => line.includes('-->'))
    if (arrow < 0) continue
    const [from, to] = lines[arrow]!.split('-->').map((part) => part.trim().split(/\s+/)[0] ?? '')
    const start = parseStamp(from ?? '')
    const end = parseStamp(to ?? '')
    const text = lines.slice(arrow + 1).join(' ').trim()
    if (start === null || end === null || !text) continue
    words.push({ start, end, text })
  }
  return words
}

/** 词与词之间要不要空格:两边都是拉丁字母或数字时加,中文不加 */
function joinWords(parts: string[]): string {
  return parts.reduce((text, part) => {
    if (!text) return part
    return /[A-Za-z0-9]$/.test(text) && /^[A-Za-z0-9]/.test(part) ? `${text} ${part}` : text + part
  }, '')
}

const spokenChars = (text: string): number => (text.match(/[\p{L}\p{N}]/gu) ?? []).length
const isSpoken = (char: string): boolean => /[\p{L}\p{N}]/u.test(char)

/** 行尾标点:逗号、句号这类去掉,问号和感叹号保留(见 guides/subtitle.md) */
function trimLineEnd(text: string): string {
  return text.replace(/[，,。.、；;：:]+$/u, '').trim()
}

/** SRT 的时间:00:00:01,500 */
function srtStamp(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000))
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`
}

interface Cue {
  start: number
  end: number
  text: string
}

/** 逐词时间换算到成片时间轴,并只留落在片段取用区间里的词 */
function placeWords(clip: Clip, words: Word[]): Array<{ start: number; end: number; text: string }> {
  const speed = clip.speed ?? 1
  const from = clip.start ?? 0
  const until = clip.end ?? Number.POSITIVE_INFINITY
  return words
    .map((word) => ({ start: clip.at + (word.start - from) / speed, end: clip.at + (word.end - from) / speed, text: word.text }))
    .filter((word) => word.end > clip.at && word.start < clip.at + (until - from) / speed)
}

/** 没给 maxChars 就是一条,给了就按字数拆:文本来自逐词 token(没有旁白原文时的兜底) */
function cuesOf(clip: Clip, words: Word[], maxChars: number | null): Cue[] {
  const placed = placeWords(clip, words)
  if (placed.length === 0) return []
  const groups: Array<typeof placed> = []
  for (const word of placed) {
    const group = groups.at(-1)
    const chars = group ? spokenChars(joinWords(group.map((item) => item.text))) : 0
    if (group && maxChars !== null && chars + spokenChars(word.text) > maxChars) groups.push([word])
    else if (group) group.push(word)
    else groups.push([word])
  }
  return groups.map((group) => ({ start: group[0]!.start, end: group.at(-1)!.end, text: joinWords(group.map((item) => item.text)) }))
}

/**
 * 用旁白原文出字幕:原文按字数切成几条,每条的时间取它第一个字与最后一个字所在的词。
 * 原文与逐词时间对不上(字数不等)时返回 null,退回逐词拼字——宁可少个标点,也不能错位。
 */
function cuesFromText(clip: Clip, words: Word[], original: string, maxChars: number | null): Cue[] | null {
  const placed = placeWords(clip, words)
  if (placed.length === 0) return []
  // 每个要念出来的字属于第几个词
  const owners: number[] = []
  placed.forEach((word, index) => {
    for (let count = spokenChars(word.text); count > 0; count--) owners.push(index)
  })
  const chars = [...original]
  if (owners.length === 0 || owners.length !== chars.filter(isSpoken).length) return null
  const cues: Cue[] = []
  let start = -1
  let spoken = 0
  let offset = 0
  for (let index = 0; index < chars.length; index++) {
    if (isSpoken(chars[index]!)) {
      if (start < 0) start = index
      spoken++
    }
    const last = index === chars.length - 1
    if (start < 0 || !((maxChars !== null && spoken >= maxChars) || last)) continue
    // 跟着的标点并进这一条,下一条从下一个要念的字开始
    let until = index + 1
    while (until < chars.length && !isSpoken(chars[until]!)) until++
    const first = owners[offset]
    const final = owners[offset + spoken - 1]
    if (first === undefined || final === undefined) return null
    const text = trimLineEnd(chars.slice(start, until).join(''))
    if (text) cues.push({ start: placed[first]!.start, end: placed[final]!.end, text })
    offset += spoken
    start = -1
    spoken = 0
    index = until - 1
  }
  return cues
}

export const subtitleTools: ToolDefinition[] = [
  {
    name: 'export_subtitles',
    description:
      '把各句旁白的逐词时间按成片时间轴汇总成一份 .srt 字幕文件(交付物之一;只有文案驱动、有旁白的片子才需要,画面驱动无旁白片跳过)。文字用旁白原文(带标点,行尾的逗号句号按字幕规范去掉),时间取自逐词对齐:画面里的字幕照着这份文案写,两边标点才一致。每句旁白一条;给了 maxChars 就把长句按字数拆成几条。旁白没有逐词时间(.vtt)的片段会报出来。',
    parameters: schema({ out: str('输出文件名,缺省 <片名>.srt'), maxChars: num('每条最多字数;不给就每句一条') }),
    async run(args, ctx) {
      const { workspace } = ctx
      const read = tryRead(workspace)
      if (!read) return fail('还没有剪辑单(先 put_film)')
      const maxChars = typeof args.maxChars === 'number' && args.maxChars > 0 ? args.maxChars : null
      const voice = read.project.film.tracks
        .flatMap((track) => track.clips)
        .filter((clip) => clip.kind === 'audio' && clip.shot)
        .sort((a, b) => a.at - b.at)
      if (voice.length === 0) return fail('剪辑单里没有旁白,没有字幕可导(画面驱动无旁白片不用导字幕,跳过即可)')
      const index = readVoiceIndex(workspace)
      const cues: Cue[] = []
      const skipped: Array<Record<string, unknown>> = []
      const fallback: string[] = []
      for (const clip of voice) {
        const vtt = clip.src.replace(/\.mp3$/, '.vtt')
        const path = workspace.path(vtt)
        if (vtt === clip.src || !existsSync(path)) {
          skipped.push({ clip: clip.id, reason: `没有逐词时间:${vtt}` })
          continue
        }
        const words = parseVtt(readFileSync(path, 'utf8'))
        if (words.length === 0) {
          skipped.push({ clip: clip.id, reason: `${vtt} 里没有可读的 cue` })
          continue
        }
        const original = index.find((entry) => entry.ref === clip.src)?.text
        const fromText = original ? cuesFromText(clip, words, original, maxChars) : null
        if (fromText) cues.push(...fromText)
        else {
          // 没有原文记录,或原文与逐词时间对不上:退回逐词拼字,但要说出来
          fallback.push(clip.id)
          cues.push(...cuesOf(clip, words, maxChars))
        }
      }
      cues.sort((a, b) => a.start - b.start)
      // 字幕不重叠:前一条的结束不晚于后一条的开始
      for (let index = 0; index < cues.length - 1; index++) {
        const cue = cues[index]!
        const next = cues[index + 1]!
        if (cue.end > next.start) cue.end = next.start
      }
      const usable = cues.filter((cue) => cue.end > cue.start)
      if (usable.length === 0) return fail(`没有可导出的字幕:旁白片段的时间都对不上\n${skipped.map((item) => `- ${String(item.clip)}:${String(item.reason)}`).join('\n')}`)
      const out = typeof args.out === 'string' && args.out.trim() ? args.out.trim() : workspace.outName().replace(/\.mp4$/, '') + '.srt'
      // 字幕不能写到剪辑单或锚点表上去:那两份只能由 put_film / voice_cues 维护
      const guarded = guardedOut(workspace, out)
      if (guarded) return fail(guarded)
      const body = usable.map((cue, index) => `${index + 1}\n${srtStamp(cue.start)} --> ${srtStamp(cue.end)}\n${cue.text}\n`).join('\n')
      workspace.write(out, body)
      return done({
        file: out,
        cues: usable.length,
        seconds: [srtStamp(usable[0]!.start), srtStamp(usable.at(-1)!.end)],
        ...(skipped.length > 0 ? { skipped } : {}),
        ...(fallback.length > 0
          ? { fallback, note: `这些片段没有旁白原文记录(或原文与逐词时间对不上),字幕是按逐词时间拼出来的,可能缺标点:${fallback.join('、')}` }
          : {}),
      })
    },
  },
]

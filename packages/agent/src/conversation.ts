// @motionshot/agent — 人侧对话日志:append-only,一行一条"人看得到的东西"。
// trace.jsonl 是 agent 的执行轨迹(模型怎么用);这里是对话(人怎么看):用户说的话、agent 对人说的整段话、
// 裁剪过的工具行、用户对挂起的答复,以及撤销与重置标记。
// 只追加不改写:撤销是追加一条标记,读时截断。每行带 round 与来源的 trace seq,坏了好从 trace 重放。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { STATE_DIR } from '@motionshot/protocol'
import { shrinkArgs } from './context.js'
import { toolNote, type Pause } from './tools/index.js'
import type { TraceEvent } from './trace.js'

export const CONVERSATION_FILE = `${STATE_DIR}/conversation.jsonl`

interface ConversationBase {
  v: 1
  /** 文件内自增序号:缺口说明文件被截断或手改过,该从 trace 重放 */
  seq: number
  at: string
  /** 属于哪一轮(用户发一句话起一轮) */
  round: number
  /** 这一行来自哪条 trace 事件;重放与对齐靠它 */
  traceSeq?: number
}

export type ConversationItem = ConversationBase &
  (
    | { kind: 'user'; text: string }
    | { kind: 'agent'; text: string; status?: 'done' | 'max_steps' | 'aborted'; draft?: 'committed' | 'kept' | null }
    | { kind: 'tool'; name: string; args: unknown; ok: boolean; note: string | null; images: string[]; pending?: boolean }
    | { kind: 'answer'; text: string; choice?: string | null; auto?: boolean }
    /** 撤销:读时丢掉 round >= target 的行;撤销前的记录仍在文件里 */
    | { kind: 'undo'; target: number }
    | { kind: 'reset' }
  )

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
export type ConversationEntry = DistributiveOmit<ConversationItem, 'v' | 'seq' | 'at'>
/** 追加时不用自己带轮次:缺省跟当前这一轮 */
export type ConversationAppend = DistributiveOmit<ConversationItem, 'v' | 'seq' | 'at' | 'round'> & { round?: number }

/** 用户自己写的那句:发给模型时前面会拼工作区描述与已有记忆,对话里只留人话 */
export function plainUserText(text: string): string {
  return text
    .replace(/^【已有记忆】[\s\S]*?【已有记忆完】\n\n/, '')
    .replace(/^【工作区描述】[\s\S]*?\n\n/, '')
    .replace(/\n\n【参考视频】[\s\S]*$/, '')
}

function parse(text: string): { items: ConversationItem[]; broken: boolean } {
  const items: ConversationItem[] = []
  let broken = false
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const item = JSON.parse(line) as ConversationItem
      if (item && item.v === 1 && typeof item.seq === 'number' && typeof item.kind === 'string') items.push(item)
      else broken = true
    } catch {
      // 写了一半的那一行:记成缺口,读的时候走重放
      broken = true
    }
  }
  return { items, broken }
}

/** 撤销与重置是标记而不是对话:读时按它们截断,标记行本身不进结果 */
export function applyMarkers(items: ConversationItem[]): ConversationItem[] {
  let out: ConversationItem[] = []
  for (const item of items) {
    if (item.kind === 'undo') out = out.filter((kept) => kept.round < item.target)
    else if (item.kind === 'reset') out = []
    else out.push(item)
  }
  return out
}

/** 读人侧对话。complete=false 表示文件缺失、有坏行或序号有缺口:该从 trace 重放 */
export function readConversation(file: string): { items: ConversationItem[]; complete: boolean } {
  if (!existsSync(file)) return { items: [], complete: false }
  const { items, broken } = parse(readFileSync(file, 'utf8'))
  const contiguous = items.every((item, index) => item.seq === index + 1)
  return { items: applyMarkers(items), complete: !broken && contiguous }
}

/** 修复用:整体重写(先写临时文件再改名,中途崩了不会留半截) */
export function rewriteConversation(file: string, items: ConversationItem[]): void {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, items.map((item) => JSON.stringify(item)).join('\n') + (items.length > 0 ? '\n' : ''))
  renameSync(temp, file)
}

/** 追加器:每条一行 JSON;写不进去不影响这一轮 */
export class ConversationLog {
  private seq: number

  constructor(readonly file: string) {
    this.seq = existsSync(file) ? (parse(readFileSync(file, 'utf8')).items.at(-1)?.seq ?? 0) : 0
  }

  append(entry: ConversationEntry): ConversationItem {
    const item = { v: 1, seq: ++this.seq, at: new Date().toISOString(), ...entry } as ConversationItem
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      appendFileSync(this.file, `${JSON.stringify(item)}\n`)
    } catch {
      // 对话日志写不进去不能打断这一轮;下次读会发现缺口并从 trace 重放
    }
    return item
  }
}

/** 给人看的工具参数:保留键与形状,长字符串与长数组收成标记(几千字正文不进对话) */
export function humanArgs(value: unknown): unknown {
  try {
    return JSON.parse(shrinkArgs(JSON.stringify(value ?? null))) as unknown
  } catch {
    return value
  }
}

function parseBody(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string') return null
  try {
    const body = JSON.parse(text) as unknown
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function pauseTool(pause: Pause): string {
  if (pause.kind === 'approval') return 'request_approval'
  if (pause.kind === 'options') return 'propose_options'
  return 'ask_user'
}

/**
 * 从执行轨迹重放人侧对话:兜底与修复用,正常路径只读 conversation.jsonl。
 * 系统注入的消息(纠偏、返修提醒、停滞提醒)不进对话:那是给模型看的,不是人说的。
 */
export function replayConversation(events: TraceEvent[]): ConversationItem[] {
  const items: ConversationItem[] = []
  let seq = 0
  let lastUserRound = 0
  /** 没有工具调用的那条回复:正常由这一轮的 done 记;崩在半路没 done 时,最后补一条 */
  let carry: { event: TraceEvent; round: number; text: string } | null = null
  const push = (event: TraceEvent, entry: ConversationAppend): void => {
    items.push({ v: 1, seq: ++seq, at: event.at, traceSeq: event.seq, round: event.round ?? 0, ...entry } as ConversationItem)
  }
  for (const event of events) {
    const round = event.round ?? 0
    if (event.type === 'user') {
      if (typeof event.text !== 'string') continue
      lastUserRound = round
      push(event, { kind: 'user', text: typeof event.displayText === 'string' ? event.displayText : plainUserText(event.text) })
    } else if (event.type === 'response') {
      const text = typeof event.content === 'string' ? event.content : ''
      const calls = Array.isArray(event.toolCalls) ? event.toolCalls : []
      // 边调工具边说的话记一行;没有工具调用的那句就是交付,由 done 记
      if (calls.length > 0 && text.trim()) push(event, { kind: 'agent', text })
      else if (calls.length === 0 && text.trim()) carry = { event, round, text }
    } else if (event.type === 'tool') {
      const name = String(event.name ?? 'tool')
      const body = parseBody(event.result)
      push(event, {
        kind: 'tool',
        name,
        args: humanArgs(event.args),
        ok: event.ok !== false,
        note: body ? toolNote(name, body) : null,
        images: Array.isArray(event.images) ? (event.images as string[]) : [],
      })
    } else if (event.type === 'pause') {
      const pause = (event.pause ?? { kind: 'question', question: '' }) as Pause
      push(event, { kind: 'tool', name: pauseTool(pause), args: pause, ok: true, note: null, images: [], pending: true })
    } else if (event.type === 'answer') {
      push(event, {
        kind: 'answer',
        text: String(event.text ?? ''),
        ...(typeof event.choice === 'string' ? { choice: event.choice } : {}),
        ...(event.auto === true ? { auto: true } : {}),
      })
    } else if (event.type === 'done') {
      if (carry && carry.round === round) carry = null
      const text = typeof event.text === 'string' ? event.text : ''
      if (!text.trim()) continue
      const status = event.status === 'max_steps' || event.status === 'aborted' ? event.status : 'done'
      push(event, { kind: 'agent', text, status, draft: (event.draft as 'committed' | 'kept' | null | undefined) ?? null })
    } else if (event.type === 'undo') {
      // 旧 trace 的 undo 带着完整对话快照(没有 target):按"丢掉最后一条用户消息起的那一轮"处理
      const target = Array.isArray(event.messages) ? lastUserRound : round
      if (target > 0) push(event, { kind: 'undo', target })
    } else if (event.type === 'reset') {
      push(event, { kind: 'reset' })
    }
  }
  if (carry) push(carry.event, { kind: 'agent', text: carry.text })
  return applyMarkers(items)
}

// @motionshot/agent — 对话分片:一轮一个文件(.state/conversation/<轮次>.jsonl),一行一条事件。
// 每行同时带完整原文 payload(模型怎么用的)与裁剪后的人侧内容 view(null = 这条不给人看);
// 同一行同源,不需要跨文件对齐,也不需要"坏了好重放"。
// 库里的 conversation 表是状态的权威(哪一轮还活着、用量多少、哪一轮被撤销了);分片是内容的权威。
// 撤销不改文件:库里的那一轮标成 voided,读的时候不读它。
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { alignToolResults, shrinkArgs } from './context.js'
import { localImageMessage, userImageMessage, type LLMMessage } from './llm.js'
import { CONVERSATION_DIR, SHARD_LINE_VERSION, readLine, shardFile, shardRounds, warnUnknownLine } from './shards.js'
import { toolNote, type Pause } from './tools/index.js'
import type { RoundUsage } from './agent.js'

export { CONVERSATION_DIR, shardFile, shardRounds } from './shards.js'

/** 系统提示按内容寻址存一次,事件里只留 hash:完整又不会每步重复几 KB */
const PROMPT_DIR = `${CONVERSATION_DIR}/prompts`

export type EventType = 'user' | 'answer' | 'request' | 'response' | 'tool' | 'images' | 'inject' | 'pause' | 'done' | 'usage' | 'error'

/** 给人看的裁剪结果 */
export type ConversationView =
  | { kind: 'user'; text: string }
  | { kind: 'agent'; text: string; status?: 'done' | 'max_steps' | 'aborted' }
  | { kind: 'tool'; name: string; args: unknown; ok: boolean; note: string | null; images: string[]; pending?: boolean }
  | { kind: 'answer'; text: string; choice?: string | null; auto?: boolean }
  /** 这一轮为什么停了:留在对话里,刷新回来也看得到 */
  | { kind: 'error'; message: string }

export interface ShardLine {
  /** 行版本:读得懂的旧版本照读,认不出的版本原样留着并告警(见 shards.ts) */
  v: typeof SHARD_LINE_VERSION
  /** 全片自增的序号:recall 与折叠占位符按它取回原文 */
  seq: number
  at: string
  type: EventType
  /** 完整原文:这一条事件的所有字段 */
  payload: Record<string, unknown>
  /** 给人看的裁剪结果;null 表示这条不给人看(模型请求、注入的消息、空文本的回复) */
  view: ConversationView | null
}

/** 读出来的事件,带上它属于哪一轮 */
export type ShardEvent = ShardLine & { round: number }

/** 对话栏里的一条:分片里的 view,加上轮次、序号与时间 */
export type ConversationItem = ConversationView & { round: number; seq: number; at: string }

/** 从事件重建出来的模型侧状态 */
export interface Restored {
  messages: LLMMessage[]
  /** 正等用户答复的问题:挂起的那个工具调用 id 与它的内容 */
  pending: { id: string; pause: Record<string, unknown> } | null
}

/** 用户自己写的那句:发给模型时前面会拼工作区描述与已有记忆,对话里只留人话 */
export function plainUserText(text: string): string {
  return text
    .replace(/^【已有记忆】[\s\S]*?【已有记忆完】\n\n/, '')
    .replace(/^【工作区描述】[\s\S]*?\n\n/, '')
    .replace(/\n\n【参考视频】[\s\S]*$/, '')
}

/** 给人看的工具参数:保留键与形状,长字符串与长数组收成标记(几千字正文不进对话) */
export function humanArgs(value: unknown): unknown {
  try {
    return JSON.parse(shrinkArgs(JSON.stringify(value ?? null))) as unknown
  } catch {
    return value
  }
}

export function pauseTool(pause: Pause): string {
  if (pause.kind === 'approval') return 'request_approval'
  if (pause.kind === 'options') return 'propose_options'
  return 'ask_user'
}

/**
 * 解析事件行;半截的最后一行(崩溃时写了一半)跳过,不让坏行毁掉前面全部记录。
 * 认不出的行版本不读它,原样留在文件里并告警:读不懂不等于可以丢。
 */
function parseLines(text: string, file: string): ShardLine[] {
  const lines: ShardLine[] = []
  for (const line of text.split('\n')) {
    const read = readLine(line)
    if (read.kind === 'known') lines.push(read.row as unknown as ShardLine)
    else if (read.kind === 'unknown') warnUnknownLine(file, read.row)
  }
  return lines
}

/** 某一轮分片里的全部事件;还没有这个文件就是空 */
export function readShard(home: string, round: number): ShardLine[] {
  const file = shardFile(home, round)
  return existsSync(file) ? parseLines(readFileSync(file, 'utf8'), file) : []
}

/** 这几轮的事件,按轮次从旧到新 */
export function readRounds(home: string, rounds: number[]): ShardEvent[] {
  return rounds.flatMap((round) => readShard(home, round).map((line) => ({ ...line, round })))
}

/** 文件末尾的完整事件行;第一行可能被截断,丢掉 */
function tailLines(file: string, bytes: number): ShardLine[] {
  const size = statSync(file).size
  const from = Math.max(0, size - bytes)
  const buffer = Buffer.alloc(size - from)
  const handle = openSync(file, 'r')
  try {
    readSync(handle, buffer, 0, buffer.length, from)
  } finally {
    closeSync(handle)
  }
  let text = buffer.toString('utf8')
  if (from > 0) {
    const newline = text.indexOf('\n')
    text = newline === -1 ? '' : text.slice(newline + 1)
  }
  return parseLines(text, file)
}

/** 全片最大的事件序号:分片里的序号接着它往下走,新一轮不会与旧轮撞号 */
export function maxSeq(home: string): number {
  let max = 0
  for (const round of shardRounds(home)) {
    const file = shardFile(home, round)
    if (!existsSync(file)) continue
    const tail = tailLines(file, 64 * 1024)
    max = Math.max(max, tail.at(-1)?.seq ?? 0)
  }
  return max
}

/**
 * 补齐没有回执的工具调用:那一轮被中止、进程被杀,或分片只记了调用没记回执。
 * 模型接口要求每个 tool_call 都有对应的 tool 消息,缺一条整次请求就会被拒;
 * 对话里留着"这次调用没做完",模型也不会把它当成做过了。
 * keepOpen 是正等用户答复的那个调用:它本来就还没有结果,不能补。
 */
function closeOpenCalls(messages: LLMMessage[], keepOpen?: string): LLMMessage[] {
  const out: LLMMessage[] = []
  let open: string[] = []
  const close = (): void => {
    for (const id of open) {
      if (id === keepOpen) continue
      out.push({ role: 'tool', tool_call_id: id, content: JSON.stringify({ ok: false, error: '这次调用没有留下结果(那一轮被中止或没跑完)' }) })
    }
    open = []
  }
  for (const message of messages) {
    if (message.role === 'tool') {
      open = open.filter((id) => id !== message.tool_call_id)
      out.push(message)
      continue
    }
    // 新的 assistant / user / 注入消息:上一批调用到此为止,没回执的补上
    close()
    out.push(message)
    if (message.role === 'assistant') open = (message.tool_calls ?? []).map((call) => call.id)
  }
  close()
  return out
}

/**
 * 从事件重建模型侧的对话与挂起的问题。事实源是分片里的事件,不是"当时发给模型的视图":
 * - user / response / tool / images / inject 逐条拼回对话;inject 是系统注入的消息(纠偏、返修提醒、结算结果);
 * - pause 之后没有 answer / tool / response 的,说明正等用户答复。
 */
export function rebuild(events: ShardEvent[]): Restored {
  const messages: LLMMessage[] = []
  let pending: Restored['pending'] = null
  for (const event of events) {
    const { payload } = event
    if (event.type === 'user') {
      if (typeof payload.text !== 'string') continue
      const paths = Array.isArray(payload.images) ? (payload.images as unknown[]).filter((path): path is string => typeof path === 'string') : []
      messages.push(paths.length > 0 ? userImageMessage(payload.text, paths) : { role: 'user', content: payload.text })
    } else if (event.type === 'response') {
      messages.push({
        role: 'assistant',
        content: typeof payload.content === 'string' ? payload.content : null,
        ...(Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0 ? { tool_calls: payload.toolCalls as LLMMessage['tool_calls'] } : {}),
      })
      pending = null
    } else if (event.type === 'tool') {
      messages.push({ role: 'tool', tool_call_id: String(payload.toolCallId ?? ''), content: typeof payload.result === 'string' ? payload.result : JSON.stringify(payload.result ?? {}) })
      pending = null
    } else if (event.type === 'images') {
      // 工具产出的图片贴回对话:分片只记路径,发请求前再读成 data URL(读不到就整条丢掉)
      const paths = Array.isArray(payload.paths) ? (payload.paths as unknown[]).filter((path): path is string => typeof path === 'string') : []
      if (paths.length > 0) messages.push(localImageMessage(paths))
      pending = null
    } else if (event.type === 'inject') {
      const message = payload.message as LLMMessage | undefined
      if (message && typeof message === 'object' && typeof message.role === 'string') messages.push(message)
    } else if (event.type === 'pause') {
      pending = { id: String(payload.toolCallId ?? ''), pause: (payload.pause ?? {}) as Record<string, unknown> }
    } else if (event.type === 'request' || event.type === 'answer' || event.type === 'done' || event.type === 'error') {
      pending = null
    }
  }
  // 回执必须紧跟在发起它的 assistant 后面:旧分片里工具产出的图片(一条 user 消息)可能夹在
  // 同一批调用的回执中间,那样整次请求会被接口拒掉(tool call result does not follow tool call)
  const aligned = alignToolResults(messages)
  // 调用与回执必须成对:中止、崩溃留下的缺口在这里补上,恢复出来的对话直接能发给模型
  return { messages: closeOpenCalls(aligned, pending?.id), pending }
}

/**
 * 决定挂起状态的事件:pause 置位,其余清空。取值与 `rebuild` 逐条对应,
 * 改一处必须改另一处——`readPending` 只看尾部,靠的就是这张表。
 */
const DECISIVE_EVENTS: ReadonlySet<EventType> = new Set(['pause', 'response', 'tool', 'images', 'request', 'answer', 'done', 'error'])

/** 只读尾部时一次最多读多少字节:决定性事件几乎总是最后一行,64 KiB 足够覆盖一条超长工具回执之外的常见情况 */
const TAIL_BYTES = 64 * 1024

/**
 * 正等用户答复的问题:只看最后一轮分片的尾部,不重放全部事件。
 * 挂起由**最后一条**决定性事件决定,从末尾往回找到第一条就够了;尾部一段里一条都没有时
 * (文件很小或全是注入/用量)退回全量重放,结论与 `rebuild` 完全一致。
 */
export function readPending(home: string, rounds: number[]): Restored['pending'] {
  const last = rounds.at(-1)
  if (last !== undefined) {
    const file = shardFile(home, last)
    if (existsSync(file)) {
      const tail = tailLines(file, TAIL_BYTES)
      for (let index = tail.length - 1; index >= 0; index--) {
        const line = tail[index]!
        if (!DECISIVE_EVENTS.has(line.type)) continue
        return line.type === 'pause' ? { id: String(line.payload.toolCallId ?? ''), pause: (line.payload.pause ?? {}) as Record<string, unknown> } : null
      }
    }
  }
  return rebuild(readRounds(home, rounds)).pending
}

/** 给人看的对话:这几轮里 view 不为空的事件,按先后 */
export function readViews(home: string, rounds: number[]): ConversationItem[] {
  const items: ConversationItem[] = []
  for (const round of rounds) {
    for (const line of readShard(home, round)) {
      if (line.view) items.push({ ...line.view, round, seq: line.seq, at: line.at })
    }
  }
  return items
}

/** 这一轮用户说的第一句话(撤销说明里用);这一轮还没有人说过话就是 null */
export function roundLabel(home: string, round: number): string | null {
  const first = readShard(home, round).find((line) => line.view?.kind === 'user')
  return first?.view?.kind === 'user' ? first.view.text : null
}

/** 每轮的用量:分片里的 usage 事件;一轮里续跑的几段加在一起 */
export function readUsage(home: string, rounds: number[]): Map<number, RoundUsage> {
  const byRound = new Map<number, RoundUsage>()
  for (const event of readRounds(home, rounds)) {
    if (event.type !== 'usage') continue
    const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
    const before = byRound.get(event.round)
    const usage: RoundUsage = {
      requests: (before?.requests ?? 0) + num(event.payload.requests),
      promptTokens: (before?.promptTokens ?? 0) + num(event.payload.promptTokens),
      completionTokens: (before?.completionTokens ?? 0) + num(event.payload.completionTokens),
      cachedTokens: (before?.cachedTokens ?? 0) + num(event.payload.cachedTokens),
      totalTokens: (before?.totalTokens ?? 0) + num(event.payload.totalTokens),
      elapsedMs: (before?.elapsedMs ?? 0) + num(event.payload.elapsedMs),
      // 费用是这一段自己的估算,不能相加:同一轮分几段收尾时以最后一段为准
      ...(typeof event.payload.cost === 'number' || event.payload.cost === null ? { cost: event.payload.cost as number | null } : {}),
      ...(typeof event.payload.currency === 'string' ? { currency: event.payload.currency } : {}),
    }
    byRound.set(event.round, usage)
  }
  return byRound
}

/**
 * 追加器:每条事件一行 JSON,写进它所属那一轮的分片;写不进去不影响这一轮。
 *
 * 序号是**全片**的:同一部片子的几个写手(并行写镜头)在同一个进程里各有一个追加器,
 * 序号必须从同一个计数器往下走,否则并行轮次会撞号——recall 按 seq 取回原文,撞号就取错。
 * 跨进程同时写同一部片子不在支持范围内(库与分片都按「一个进程拥有一部片子」设计)。
 */
const sequencers = new Map<string, number>()

/** 这个进程里这部片子下一个事件序号 */
function nextSeq(home: string): number {
  const known = sequencers.get(home)
  // 第一次见这部片子:从分片文件里读出已有的最大序号;之后同一个进程里的写手共用这个计数器
  const next = (known ?? maxSeq(home)) + 1
  sequencers.set(home, next)
  return next
}

export class ConversationShard {
  constructor(readonly home: string) {}

  append(round: number, entry: { type: EventType; payload: Record<string, unknown>; view?: ConversationView | null }): ShardLine {
    const line: ShardLine = { v: SHARD_LINE_VERSION, seq: nextSeq(this.home), at: new Date().toISOString(), type: entry.type, payload: { pid: process.pid, ...entry.payload }, view: entry.view ?? null }
    try {
      const file = shardFile(this.home, round)
      mkdirSync(dirname(file), { recursive: true })
      appendFileSync(file, `${JSON.stringify(line)}\n`)
    } catch {
      // 分片写不进去不能打断这一轮;库里那一行才是状态的权威
    }
    return line
  }

  /**
   * 记一次模型请求:system 按内容寻址存一次;消息本体不存——对话从事件重建,
   * 存一份完整的 messages 会让分片按步数线性放大二十倍以上。只记这次视图的规模,排障够用。
   */
  request(round: number, input: { step: number; model?: string; label?: string; system: string; tools: string[]; view: { chars: number; messages: number; folded: number; dropped: number; tokens?: number } }): void {
    this.append(round, {
      type: 'request',
      payload: {
        step: input.step,
        ...(input.model ? { model: input.model } : {}),
        ...(input.label ? { label: input.label } : {}),
        system: putPrompt(this.home, input.system),
        tools: input.tools,
        view: input.view,
      },
    })
  }
}

function putPrompt(home: string, text: string): string {
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 16)
  const file = join(home, PROMPT_DIR, `${hash}.txt`)
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  return `sha256:${hash}`
}

/** 工具回执里给人看的一句人话:工具名 + 结果 */
export function toolLine(name: string, args: unknown, result: Record<string, unknown>, images: string[]): ConversationView {
  return {
    kind: 'tool',
    name,
    args: humanArgs(args),
    ok: result.ok !== false,
    // 失败回执的 error 契约上就是一行、自带诊断:直接显示,不再自己切第一行
    note: result.ok !== false ? toolNote(name, result) : String(result.error ?? ''),
    images: [...images],
  }
}

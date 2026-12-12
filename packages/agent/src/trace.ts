// @motionshot/agent — 执行 trace:本地 append-only 的完整记录,是这一轮对话与执行的事实源。
// 每行一个事件:用户消息、模型请求(只记视图的规模,不记消息本体)、模型响应、工具调用与结果、
// 系统注入的消息、挂起、交付与异常。对话从事件流重建;发给模型的压缩视图是派生品,不是事实源。
// conversation.json 只是从这里投影出来的缓存,给对话框和模型上下文快速读取。
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { STATE_DIR } from '@motionshot/protocol'
import { stripStateMessages } from './context.js'
import { localImageMessage, userImageMessage, type LLMMessage } from './llm.js'

export interface TraceEvent {
  v: 1
  /** 文件内自增序号,断点与投影用它对齐 */
  seq: number
  at: string
  pid: number
  round: number
  step?: number
  type: 'user' | 'answer' | 'request' | 'response' | 'tool' | 'images' | 'inject' | 'pause' | 'done' | 'usage' | 'error' | 'undo' | 'reset'
  [key: string]: unknown
}

export interface TraceState {
  messages: LLMMessage[]
  pending: { id: string; pause: Record<string, unknown> } | null
  /** 事件流里出现过的最大轮次:单调递增,新事件接着往下编号(撤销掉的轮次也不复用) */
  round: number
  /** 最后一条还活着的用户消息在哪一轮:撤销就是丢掉这一轮起的一切;没有则 0 */
  undoTarget: number
  /** 这份 trace 里有多少条事件(归档 + 当前文件) */
  events: number
}

const TRACE_FILE = `${STATE_DIR}/trace.jsonl`
const PROMPT_DIR = `${STATE_DIR}/trace/prompts`
const ARCHIVE_DIR = `${STATE_DIR}/trace/archive`

/** 把系统提示按内容寻址存一次,事件里只留 hash:完整又不会每步重复几 KB */
function putPrompt(home: string, text: string): string {
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 16)
  const file = join(home, PROMPT_DIR, `${hash}.txt`)
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  return `sha256:${hash}`
}

/** 解析事件行;半截的最后一行(崩溃时写了一半)跳过,不让坏行毁掉前面全部记录 */
function parseEvents(text: string): TraceEvent[] {
  const events: TraceEvent[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line) as TraceEvent
      if (event && event.v === 1 && typeof event.seq === 'number') events.push(event)
    } catch {
      // 写了一半的那一行:跳过
    }
  }
  return events
}

/** 当前 trace 文件里的事件(归档出去的旧轮次不在其中) */
export function readTrace(home: string): TraceEvent[] {
  const file = join(home, TRACE_FILE)
  return existsSync(file) ? parseEvents(readFileSync(file, 'utf8')) : []
}

/**
 * 决定挂起状态的事件:pause 置位,其余清空。取值与 `rebuild` 逐条对应,
 * 改一处必须改另一处——`readPending` 只看尾部,靠的就是这张表。
 */
const DECISIVE_EVENTS: ReadonlySet<TraceEvent['type']> = new Set(['pause', 'response', 'tool', 'images', 'request', 'answer', 'done', 'error', 'undo', 'reset'])

/** 只读尾部时一次最多读多少字节:决定性事件几乎总是最后一行,64 KiB 足够覆盖一条超长工具回执之外的常见情况 */
const TAIL_BYTES = 64 * 1024

/** 文件末尾的完整事件行;第一行可能被截断,丢掉 */
function tailEvents(file: string, bytes: number): TraceEvent[] {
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
  return parseEvents(text)
}

/**
 * 正等用户答复的问题:只读 trace 尾部,不重放整条事件流。
 * 挂起由**最后一条**决定性事件决定,而它一定在当前文件里(归档只搬旧轮次),
 * 所以从末尾往回找到第一条决定性事件就够了;尾部一段里一条都没有时(文件很小或全是注入/用量)
 * 退回全量重放,结论与 `rebuild` 完全一致。
 */
export function readPending(home: string): TraceState['pending'] {
  const file = join(home, TRACE_FILE)
  if (existsSync(file)) {
    const tail = tailEvents(file, TAIL_BYTES)
    for (let index = tail.length - 1; index >= 0; index--) {
      const event = tail[index]!
      if (!DECISIVE_EVENTS.has(event.type)) continue
      return event.type === 'pause' ? { id: String(event.toolCallId ?? ''), pause: (event.pause ?? {}) as Record<string, unknown> } : null
    }
  }
  return rebuild(readFullTrace(home)).pending
}

/**
 * 完整事件流 = 归档里的旧轮次 + 当前文件。归档只是把旧轮次搬走,不是删除;
 * 恢复必须看全,否则重启后会把归档之前的那段对话整段丢掉。
 */
export function readFullTrace(home: string): TraceEvent[] {
  const dir = join(home, ARCHIVE_DIR)
  const archives = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => parseEvents(readFileSync(join(dir, name), 'utf8')))
        .filter((events) => events.length > 0)
    : []
  // 归档按轮次从旧到新;同一份归档里保持落盘顺序
  archives.sort((a, b) => (a[0]!.round ?? 0) - (b[0]!.round ?? 0) || a[0]!.seq - b[0]!.seq)
  return [...archives.flat(), ...readTrace(home)]
}

/**
 * 补齐没有回执的工具调用:那一轮被中止、进程被杀,或旧 trace 只记了调用没记回执。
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
 * 从 trace 重建模型侧的对话与挂起的问题。事实源是事件流,不是"当时发给模型的视图":
 * - user / response / tool / inject 逐条拼回对话;inject 是系统注入的消息(纠偏、返修提醒、结算结果);
 * - request 只记视图的规模(旧 trace 里带 messages,那是压缩后的视图,不能当对话用,只在没有逐条事件时兜底);
 * - pause 之后没有 answer / tool / response 的,说明正等用户答复;
 * - undo 只记"丢掉哪一轮起"(轮次号),撤销前的记录仍在 trace 里;reset 清空。
 */
export function rebuild(events: TraceEvent[]): TraceState {
  let entries: Array<{ round: number; message: LLMMessage; fromUser: boolean }> = []
  let pending: TraceState['pending'] = null
  let round = 0
  let fromEvents = 0
  let lastView: LLMMessage[] | null = null
  const push = (eventRound: number, message: LLMMessage, fromUser = false): void => {
    entries.push({ round: eventRound, message, fromUser })
    fromEvents++
  }
  for (const event of events) {
    const eventRound = event.round ?? 0
    round = Math.max(round, eventRound)
    if (event.type === 'user') {
      if (typeof event.text === 'string') {
        const paths = Array.isArray(event.images) ? (event.images as unknown[]).filter((path): path is string => typeof path === 'string') : []
        push(eventRound, paths.length > 0 ? userImageMessage(event.text, paths) : { role: 'user', content: event.text }, true)
      }
    } else if (event.type === 'response') {
      push(eventRound, {
        role: 'assistant',
        content: typeof event.content === 'string' ? event.content : null,
        ...(Array.isArray(event.toolCalls) && event.toolCalls.length > 0 ? { tool_calls: event.toolCalls as LLMMessage['tool_calls'] } : {}),
      })
      pending = null
    } else if (event.type === 'tool') {
      push(eventRound, { role: 'tool', tool_call_id: String(event.toolCallId ?? ''), content: typeof event.result === 'string' ? event.result : JSON.stringify(event.result ?? {}) })
      pending = null
    } else if (event.type === 'images') {
      // 工具产出的图片贴回对话:trace 只记路径,发请求前再读成 data URL(读不到就整条丢掉)
      const paths = Array.isArray(event.paths) ? (event.paths as unknown[]).filter((path): path is string => typeof path === 'string') : []
      if (paths.length > 0) push(eventRound, localImageMessage(paths))
      pending = null
    } else if (event.type === 'inject') {
      const message = event.message as LLMMessage | undefined
      if (message && typeof message === 'object' && typeof message.role === 'string') push(eventRound, message)
    } else if (event.type === 'request') {
      // 旧 trace 的 request 带着压缩视图:留着兜底,不要当对话
      if (Array.isArray(event.messages)) lastView = stripStateMessages(event.messages as LLMMessage[])
      pending = null
    } else if (event.type === 'pause') {
      pending = { id: String(event.toolCallId ?? ''), pause: (event.pause ?? {}) as Record<string, unknown> }
    } else if (event.type === 'undo') {
      if (Array.isArray(event.messages)) {
        // 旧写法:undo 带着完整对话快照。快照里没有轮次,记成第 0 轮,后面的撤销不会误伤它
        entries = stripStateMessages(event.messages as LLMMessage[]).map((message) => ({ round: 0, message, fromUser: message.role === 'user' && typeof message.content === 'string' }))
        fromEvents = Math.max(fromEvents, entries.length)
      } else {
        // 撤销最近一轮:丢掉最后一条用户消息所在那一轮起的一切(答复、工具回执都跟着走)
        entries = entries.filter((entry) => entry.round < eventRound)
      }
      pending = null
    } else if (event.type === 'reset') {
      entries = []
      pending = null
    } else if (event.type === 'answer' || event.type === 'done' || event.type === 'error') {
      pending = null
    }
  }
  let messages = entries.map((entry) => entry.message)
  // 只有视图、没有逐条事件的旧 trace:退回用视图(会缺被折叠的部分,但比空对话好)
  if (fromEvents === 0 && lastView) messages = lastView
  // 撤销的目标是"最后一条用户自己说的话"所在的那一轮:注入的纠偏、返修提醒与图片消息都不算
  const lastUser = entries.findLast((entry) => entry.fromUser)
  return {
    // 调用与回执必须成对:中止、崩溃或旧 trace 留下的缺口在这里补上,恢复出来的对话直接能发给模型
    messages: closeOpenCalls(messages, pending?.id),
    pending,
    round,
    undoTarget: lastUser?.round ?? 0,
    events: events.length,
  }
}

/** 追加器:每条事件一行 JSON;写不进去不影响这一轮,读不出也只会丢最后一行 */
export class TraceLog {
  readonly file: string
  private seq: number

  constructor(readonly home: string) {
    this.file = join(home, TRACE_FILE)
    // 序号接着归档里的最大序号往下走:归档把当前文件清空后也不会从头编号
    this.seq = readFullTrace(home).reduce((max, event) => Math.max(max, event.seq), 0)
  }

  append(entry: Omit<TraceEvent, 'v' | 'seq' | 'at' | 'pid'>): TraceEvent {
    const event = { v: 1, seq: ++this.seq, at: new Date().toISOString(), pid: process.pid, ...entry } as TraceEvent
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      appendFileSync(this.file, `${JSON.stringify(event)}\n`)
    } catch {
      // trace 是排障用的,不能成为新的失败点
    }
    return event
  }

  /**
   * 记录模型请求:system 按内容寻址存一次;消息本体不存——对话从事件流重建,
   * 存一份完整的 messages 会让 trace 按步数线性放大二十倍以上。只记这次视图的规模,排障够用。
   */
  request(input: { round: number; step: number; model?: string; system: string; tools: string[]; view: { chars: number; messages: number; folded: number; dropped: number; tokens?: number } }): void {
    this.append({
      type: 'request',
      round: input.round,
      step: input.step,
      ...(input.model ? { model: input.model } : {}),
      system: putPrompt(this.home, input.system),
      tools: input.tools,
      view: input.view,
    })
  }

  /** 最近一次恢复所需的状态:读完整事件流(归档 + 当前文件) */
  state(): TraceState {
    return rebuild(readFullTrace(this.home))
  }

  /** trace 现在的字节数 */
  size(): number {
    return existsSync(this.file) ? statSync(this.file).size : 0
  }

  /**
   * 归档:把 keepRounds 之前的轮次搬到 .state/trace/archive/,当前文件只留最近的轮次。
   * 归档不是删除——旧轮次的原文还在,删由用户决定;恢复读的是完整事件流(归档 + 当前文件),不受影响。
   */
  archive(keepRounds: number): { moved: number; file: string | null } {
    if (!existsSync(this.file)) return { moved: 0, file: null }
    const events = readTrace(this.home)
    const old = events.filter((event) => (event.round ?? 0) < keepRounds)
    if (old.length === 0) return { moved: 0, file: null }
    const rounds = old.map((event) => event.round ?? 0)
    const first = rounds.reduce((min, round) => Math.min(min, round), rounds[0]!)
    const last = rounds.reduce((max, round) => Math.max(max, round), rounds[0]!)
    const target = join(this.home, ARCHIVE_DIR, `round-${first}-to-${last}.jsonl`)
    mkdirSync(dirname(target), { recursive: true })
    const body = `${old.map((event) => JSON.stringify(event)).join('\n')}\n`
    // 同名归档只追加不覆盖:文件名按轮次范围取,重复归档不会把之前的原文冲掉
    if (existsSync(target)) appendFileSync(target, body)
    else writeFileSync(target, body)
    // 当前文件先写临时文件再改名:中途崩了也不会把还在用的 trace 写成半截
    const kept = events.filter((event) => (event.round ?? 0) >= keepRounds)
    const temp = `${this.file}.tmp`
    writeFileSync(temp, kept.length > 0 ? `${kept.map((event) => JSON.stringify(event)).join('\n')}\n` : '')
    renameSync(temp, this.file)
    return { moved: old.length, file: target }
  }
}

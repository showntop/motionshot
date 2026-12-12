// @motionshot/agent — recall:从对话分片里取回原文。
// 上下文里被折叠或截断的回执靠它取回,不让"全文在分片"变成一句指不到路的提示。
import { readRounds } from '../conversation.js'
import { done, fail, num, schema, str, type ToolDefinition } from './shared.js'

/** 一次最多给回多少字:再多就又会把上下文撑满 */
const MAX_CHARS = 12_000
const DEFAULT_LIMIT = 5

interface RawEvent {
  seq?: number
  at?: string
  type?: string
  step?: number
  name?: string
  args?: unknown
  ok?: boolean
  result?: unknown
  full?: unknown
  ms?: number
  text?: string
  [key: string]: unknown
}

/** 模型请求里的 messages / tools / system 不给:那是它自己发出去的东西,取回只会把上下文撑爆 */
function slim(event: RawEvent): RawEvent {
  const { messages: _messages, tools: _tools, system: _system, ...rest } = event
  return rest
}

export const recallTools: ToolDefinition[] = [
  {
    name: 'recall',
    readOnly: true,
    description:
      '从对话分片里取回原文:上下文里被折叠或截断的工具回执、被收起的工具参数(只算还活着的轮次)。折叠占位符里带着 seq,照它给 seq 取单条;或给 tool(工具名)、step(第几步)、from、to 取一段。回执按当时落盘的样子给,不改写;一次最多 12000 字,超了截断并说明总长。',
    parameters: schema({
      seq: num('事件序号(分片里的 seq,折叠占位符里会给);可空'),
      tool: str('只取这个工具的调用;可空'),
      step: num('只取这一步(第几步)里的调用;可空'),
      from: num('起始序号;可空'),
      to: num('结束序号;可空'),
      limit: num('最多取几条;缺省 5'),
    }),
    async run(args, ctx) {
      const rounds = ctx.workspace.record.rounds().filter((row) => row.status !== 'voided').map((row) => row.round)
      const events: RawEvent[] = readRounds(ctx.workspace.home, rounds).map(({ seq, at, type, payload }) => ({ seq, at, type, ...payload }))
      if (events.length === 0) return fail('对话分片里还没有事件', undefined, { code: 'not_found' })
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : DEFAULT_LIMIT
      const seq = typeof args.seq === 'number' ? args.seq : null
      const step = typeof args.step === 'number' ? args.step : null
      const from = typeof args.from === 'number' ? args.from : null
      const to = typeof args.to === 'number' ? args.to : null
      const tool = typeof args.tool === 'string' ? args.tool.trim() : ''
      const picked = events.filter((event) => {
        if (seq !== null) return event.seq === seq
        if (typeof event.seq !== 'number') return false
        if (step !== null && event.step !== step) return false
        if (from !== null && event.seq < from) return false
        if (to !== null && event.seq > to) return false
        if (tool) return event.type === 'tool' && event.name === tool
        return event.type === 'tool' || event.type === 'response'
      })
      if (picked.length === 0) return fail('对话分片里没有匹配的事件', undefined, { code: 'not_found', retry_hint: 'seq 照折叠占位符里给的那个填;分片只记对话的执行过程,要看现在的文件用 list_files 与 read_file。' })
      const rows = picked.slice(-limit).map(slim)
      const full = JSON.stringify(rows)
      const truncated = full.length > MAX_CHARS
      return done({
        events: rows.length,
        total: picked.length,
        chars: Math.min(full.length, MAX_CHARS),
        truncated,
        ...(truncated ? { totalChars: full.length } : {}),
        text: truncated ? full.slice(0, MAX_CHARS) : full,
      })
    },
  },
]

// @motionshot/agent — 短记忆:跨章要记住的称呼、风格锚、手法和承诺。事实出处仍走 research.json。
import { addMemory, readMemory } from '../context.js'
import { done, fail, schema, str, type ToolDefinition } from './shared.js'

export const memoryTools: ToolDefinition[] = [
  {
    name: 'add_memory',
    description:
      '记一条短记忆:term 是已定的称呼或说法,style 是定下来的风格锚(全片沿用的调性),technique 是已经用过的画面手法,promise 是还没兑现的承诺。一句话,不超过 80 字。给 id 且 status=kept 时,把那条承诺标成已兑现。术语、风格锚和手法不能改措辞,要改就另写一条并带 supersedes。按章做的长片在章末记下新定的内容;短片不必记。这是提示不是门禁。',
    parameters: schema({
      kind: str('term | style | technique | promise;把承诺标成已兑现时可空'),
      text: str('一句话,不超过 80 字'),
      chapter: str('章 id,可空'),
      status: str('kept:把 id 指向的承诺标成已兑现'),
      supersedes: str('被这条取代的旧记忆 id,可空'),
      id: str('要标成已兑现的承诺 id'),
    }),
    async run(args, ctx) {
      const outcome = addMemory(ctx.workspace, {
        ...(typeof args.kind === 'string' ? { kind: args.kind } : {}),
        ...(typeof args.text === 'string' ? { text: args.text } : {}),
        ...(typeof args.chapter === 'string' ? { chapter: args.chapter } : {}),
        ...(typeof args.status === 'string' ? { status: args.status } : {}),
        ...(typeof args.supersedes === 'string' ? { supersedes: args.supersedes } : {}),
        ...(typeof args.id === 'string' ? { id: args.id } : {}),
      })
      if ('error' in outcome) return fail(outcome.error)
      return done(outcome)
    },
  },
  {
    name: 'read_memory',
    readOnly: true,
    description: '读这部片子的短记忆。kind 可限定 term、style、technique 或 promise;query 按原文过滤。开工消息里已经有摘要,只有要核对全文时才调。',
    parameters: schema({ kind: str('term | style | technique | promise,可空'), query: str('关键词,可空') }),
    async run(args, ctx) {
      const kind = typeof args.kind === 'string' ? args.kind.trim() : ''
      const query = typeof args.query === 'string' ? args.query : ''
      const { entries } = readMemory(ctx.workspace, { ...(kind ? { kind } : {}), ...(query ? { query } : {}) })
      if (entries.length === 0) return done({ entries: [], total: 0, note: '还没有短记忆。' })
      return done({
        total: entries.length,
        entries: entries.map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          text: entry.text,
          ...(entry.status ? { status: entry.status } : {}),
          ...(entry.chapter ? { chapter: entry.chapter } : {}),
          ...(entry.supersedes ? { supersedes: entry.supersedes } : {}),
        })),
      })
    },
  },
]

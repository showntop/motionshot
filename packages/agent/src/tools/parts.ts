// @motionshot/agent — 长片的内部制作段落:拆段、记进度。
// 段只是进度表里的一行,不建文件夹、不是用户确认单位:镜头仍在 shots/,剪辑单仍是一份,成片仍一次渲染。
import type { Part } from '../film-workspace.js'
import { done, fail, schema, str, text, type ToolDefinition } from './shared.js'

/** 单片上限:30 分钟 */
export const MAX_FILM_SECONDS = 1800
/** 超过这个秒数可以在内部拆段(只是制作进度,不是用户门禁) */
export const PART_FILM_SECONDS = 300
const PART_ID = /^[a-z0-9][a-z0-9-]*$/

/** 一段在成片时间轴上的起止秒:按段落顺序首尾相接 */
export function partSpan(parts: Part[], id: string): { from: number; until: number } | null {
  let from = 0
  for (const part of parts) {
    const until = from + part.seconds
    if (part.id === id) return { from, until }
    from = until
  }
  return null
}

export const partTools: ToolDefinition[] = [
  {
    name: 'plan_parts',
    description:
      `把长片拆成内部制作段落:写进 .state/parts.json。超过 ${PART_FILM_SECONDS / 60} 分钟可以拆(每段 2–5 分钟,合计不超过 30 分钟)。段落只是你自己的进度表,不要向用户提分段,也不要逐段请用户确认;整片渲染不要求段落确认。`,
    parameters: schema({ parts: { type: 'array', items: { type: 'object' }, description: '每段 { id, title, seconds };id 用小写字母、数字、连字符' } }, ['parts']),
    async run(args, ctx) {
      if (!Array.isArray(args.parts) || args.parts.length === 0) return fail('parts 至少给一段:每段 { id, title, seconds }')
      const before = new Map(ctx.workspace.parts().map((part) => [part.id, part]))
      const parts: Part[] = []
      const notes: string[] = []
      for (const [index, raw] of (args.parts as unknown[]).entries()) {
        const item = (raw ?? {}) as { id?: unknown; title?: unknown; seconds?: unknown }
        const id = typeof item.id === 'string' ? item.id.trim() : ''
        const seconds = Number(item.seconds)
        if (!PART_ID.test(id)) return fail(`第 ${index + 1} 段的 id 只能用小写字母、数字和连字符:${String(item.id)}`)
        if (parts.some((part) => part.id === id)) return fail(`段 id 重复:${id}`)
        if (!Number.isFinite(seconds) || seconds <= 0) return fail(`第 ${index + 1} 段的 seconds 要大于 0`)
        if (seconds < 120 || seconds > 300) notes.push(`第 ${index + 1} 段 ${id} 是 ${Math.round(seconds)} 秒:建议每段 2–5 分钟`)
        // 已经渲过的段,重新拆段时保留它的进度
        const old = before.get(id)
        parts.push({ id, title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : id, seconds, status: old?.status ?? 'todo' })
      }
      const total = parts.reduce((sum, part) => sum + part.seconds, 0)
      if (total > MAX_FILM_SECONDS) return fail(`各段合计 ${Math.round(total)} 秒,超过单片上限 ${MAX_FILM_SECONDS} 秒(30 分钟)`)
      ctx.workspace.setParts(parts)
      return done({ parts, total, ...(notes.length > 0 ? { notes } : {}) })
    },
  },
  {
    name: 'mark_part',
    description: '更新一段的内部进度:making(正在做这一段)或 rendered(这一段的镜头已经渲过)。只给自己跟踪,不要向用户展示或请用户确认。',
    parameters: schema({ id: str('段 id'), status: str('making | rendered', { enum: ['making', 'rendered'] }) }, ['id', 'status']),
    async run(args, ctx) {
      const id = text(args, 'id')
      const status = text(args, 'status')
      if (status !== 'making' && status !== 'rendered') return fail('status 只能是 making 或 rendered')
      const parts = ctx.workspace.parts()
      const part = parts.find((item) => item.id === id)
      if (!part) return fail(`没有这一段:${id}(先 plan_parts)`)
      part.status = status
      ctx.workspace.setParts(parts)
      return done({ part })
    },
  },
]

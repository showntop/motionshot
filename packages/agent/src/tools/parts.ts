// @motionshot/agent — 长片的内部制作段落:拆段、记进度。
// 段只是进度表里的一行,不建文件夹、不是用户确认单位:镜头仍在 shots/,剪辑单仍是一份,成片仍一次渲染。
import type { FilmDoc } from '@motionshot/protocol'
import type { Part } from '../film-workspace.js'
import { done, fail, schema, tryRead, type ToolDefinition } from './shared.js'

/** 单片上限:30 分钟 */
export const MAX_FILM_SECONDS = 1800
/** 超过这个秒数可以在内部拆段(只是制作进度,不是用户门禁) */
export const PART_FILM_SECONDS = 300
/**
 * 一段 20–40 镜。窗口不是约束(5 分钟 53 镜实测 775 KB,装得下),固定开销才是:
 * 段越小,读策划与台账、渲小样、审片这些与镜头数无关的开销付得越多;段越大,单段失败要重做的量越大。
 */
export const PART_MIN_SHOTS = 20
export const PART_MAX_SHOTS = 40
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

/**
 * 每段现在有多少镜头:按片段落在成片时间轴上的位置归段,同一镜(同一个 data-shot)只算一次。
 * 拆段时剪辑单可能还没有(分镜刚定),那时没有数可算,返回 null。
 */
export function partShotCounts(film: FilmDoc, parts: Part[]): Record<string, number> {
  const pages = film.tracks.flatMap((track) => track.clips).filter((clip) => clip.kind === 'page')
  const counts: Record<string, number> = {}
  let from = 0
  for (const part of parts) {
    const until = from + part.seconds
    const ids = new Set<string>()
    for (const clip of pages) {
      if (clip.at >= from && clip.at < until) ids.add(clip.shot ?? clip.id)
    }
    counts[part.id] = ids.size
    from = until
  }
  return counts
}

export const partTools: ToolDefinition[] = [
  {
    name: 'plan_parts',
    description:
      `管理长片的内部制作段落(.state/parts.json),parts 与 mark 二选一:` +
      `传 parts 拆段(超过 ${PART_FILM_SECONDS / 60} 分钟可拆,每段 2–5 分钟、${PART_MIN_SHOTS}–${PART_MAX_SHOTS} 镜,合计不超过 30 分钟;重拆时保留已渲段进度);` +
      `传 mark 更新某段进度({ id, status: "making" | "rendered" })。` +
      '段落只是你自己的进度表,不要向用户提分段,也不要逐段请用户确认;整片渲染不要求段落确认。',
    parameters: schema({
      parts: { type: 'array', items: { type: 'object' }, description: '拆段:每段 { id, title, seconds };id 用小写字母、数字、连字符(与 mark 互斥)' },
      mark: { type: 'object', description: '更新某段进度:{ id, status: "making" | "rendered" }(与 parts 互斥)' },
    }),
    async run(args, ctx) {
      const hasParts = args.parts !== undefined && args.parts !== null
      const hasMark = args.mark !== undefined && args.mark !== null
      if (hasParts && hasMark) return fail('parts 与 mark 不能同时传:拆段传 parts,更新进度传 mark', undefined, { code: 'invalid_args' })
      if (!hasParts && !hasMark) return fail('parts 与 mark 必须二选一:拆段传 parts,更新进度传 mark', undefined, { code: 'invalid_args' })

      if (hasMark) {
        if (typeof args.mark !== 'object' || Array.isArray(args.mark)) return fail('mark 要是对象:{ id, status: "making" | "rendered" }', undefined, { code: 'invalid_args' })
        const raw = args.mark as Record<string, unknown>
        const bad = Object.keys(raw).filter((key) => key !== 'id' && key !== 'status')
        if (bad.length > 0) return fail(`mark 里有不认识的键:${bad.join('、')}(可用:id / status)`, undefined, { code: 'invalid_args' })
        const id = typeof raw.id === 'string' ? raw.id.trim() : ''
        const status = typeof raw.status === 'string' ? raw.status.trim() : ''
        if (!id) return fail('mark 缺 id', undefined, { code: 'invalid_args' })
        if (status !== 'making' && status !== 'rendered') return fail('mark.status 只能是 making 或 rendered', undefined, { code: 'invalid_args' })
        const parts = ctx.workspace.parts()
        const part = parts.find((item) => item.id === id)
        if (!part) return fail(`没有这一段:${id}(先 plan_parts 拆段)`)
        part.status = status
        ctx.workspace.setParts(parts)
        return done({ part })
      }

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
      // 剪辑单已经排过就按实际镜头数复核一遍:段不是按秒平均分的,镜头有多有少
      const read = tryRead(ctx.workspace)
      const shots = read ? partShotCounts(read.project.film, parts) : null
      if (shots) {
        for (const [index, part] of parts.entries()) {
          const count = shots[part.id] ?? 0
          if (count > PART_MAX_SHOTS) {
            notes.push(`第 ${index + 1} 段 ${part.id} 现有 ${count} 镜,超过 ${PART_MAX_SHOTS} 镜:把它拆成两段再 plan_parts(每段 ${PART_MIN_SHOTS}–${PART_MAX_SHOTS} 镜,已渲过的段保留进度)`)
          }
        }
      }
      return done({ parts, total, ...(shots ? { shots } : {}), ...(notes.length > 0 ? { notes } : {}) })
    },
  },
]

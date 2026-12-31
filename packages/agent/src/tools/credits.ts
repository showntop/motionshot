// @motionshot/agent — 交付产物工具:海报(poster.png)、字幕(.srt)与素材许可表(credits.md)由单一工具 deliver_assets 生成。
// credits.md 由登记生成,不由模型手写:手写会漂,配乐换了一条或素材加了一张就与成片对不上。
import { existsSync } from 'node:fs'
import type { FilmWorkspace } from '../film-workspace.js'
import { materialsReport, usageLabel } from '../materials.js'
import { runMakePoster } from './film.js'
import { hasVoiceClips, runExportSubtitles } from './subtitles.js'
import { done, fail, guardedOut, num, POSTER, schema, str, type ToolDefinition, type ToolRun } from './shared.js'

const DELIVER_KINDS = ['all', 'poster', 'subtitles', 'credits'] as const

const ALLOWED_KEYS: Record<string, readonly string[]> = {
  all: ['kind', 'at', 'posterOut', 'subtitlesOut', 'maxChars'],
  poster: ['kind', 'at', 'posterOut'],
  subtitles: ['kind', 'subtitlesOut', 'maxChars'],
  credits: ['kind'],
}

export async function runWriteCredits(ctx: { workspace: FilmWorkspace }): Promise<ToolRun> {
  const { workspace } = ctx
  const report = materialsReport(workspace)
  const byFile = new Map(report.items.map((item) => [item.file, item]))
  const rows = workspace.credits().filter((credit) => {
    if (!existsSync(workspace.path(credit.file))) return false
    const item = byFile.get(credit.file)
    return !item || item.usage === 'material'
  })
  const lines = ['# 素材与许可', '', '| 素材 | 来源 | 作者 | 许可 |', '|---|---|---|---|']
  for (const credit of rows) {
    const author = credit.author ?? '—'
    const license = credit.url ? `${credit.license} · ${credit.url}` : credit.license
    lines.push(`| \`${credit.file}\` | ${credit.source} | ${author} | ${license} |`)
  }
  const unused = report.items.filter((item) => item.usage !== 'material' || !item.used)
  if (unused.length > 0) {
    lines.push('', '## 未入片的附件', '')
    for (const item of unused) {
      const why = item.reason ? `:${item.reason}` : item.usage === 'undecided' ? ':还没定用途' : ':声明要用,但成片里没有'
      lines.push(`- \`${item.file}\`(${item.name})· ${usageLabel(item.usage)}${why}`)
    }
  }
  workspace.write('credits.md', `${lines.join('\n')}\n`)
  return done({
    file: 'credits.md',
    listed: rows.length,
    ...(unused.length > 0 ? { unused: unused.length, note: `有 ${unused.length} 个附件没进片,已单列一节;交付说明里也要写一句原因。` } : {}),
  })
}

export const creditTools: ToolDefinition[] = [
  {
    name: 'deliver_assets',
    description:
      `生成交付产物(海报 ${POSTER}、字幕 .srt、许可表 credits.md):` +
      'kind=all(缺省)一次出齐三件,无旁白片自动跳过字幕不报错;' +
      'kind=poster 从最近成片取一帧做海报(支持缓存);' +
      'kind=subtitles 按旁白原文与逐词时间汇总导出 .srt;' +
      'kind=credits 按登记生成 credits.md(含未入片附件说明;不要手写 credits.md)。',
    parameters: schema({
      kind: str('all(缺省) / poster / subtitles / credits', { enum: [...DELIVER_KINDS] }),
      at: num('poster/all:取成片第几秒作海报,缺省取中间时刻'),
      posterOut: str(`poster/all:海报输出路径,缺省 ${POSTER}`),
      subtitlesOut: str('subtitles/all:字幕输出路径,缺省 <片名>.srt'),
      maxChars: num('subtitles/all:每条字幕最多字数,缺省每句一条'),
    }),
    async run(args, ctx) {
      const kind = typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim() : 'all'
      const allowed = ALLOWED_KEYS[kind]
      if (!allowed) return fail(`kind 只能是:${DELIVER_KINDS.join(' / ')}`, undefined, { code: 'invalid_args' })
      const wrongKeys = Object.keys(args).filter((key) => args[key] !== undefined && args[key] !== null && !allowed.includes(key))
      if (wrongKeys.length > 0) {
        return fail(`deliver_assets(kind=${kind}) 不接受这些参数:${wrongKeys.join('、')}。可用参数:${allowed.join(' / ')}`, undefined, {
          code: 'invalid_args',
          retry_hint: `kind=${kind} 可用参数:${allowed.join(', ')}`,
        })
      }

      if (kind === 'poster') return runMakePoster({ at: args.at, out: args.posterOut }, ctx)
      if (kind === 'subtitles') return runExportSubtitles({ out: args.subtitlesOut, maxChars: args.maxChars }, ctx)
      if (kind === 'credits') return runWriteCredits(ctx)

      // kind === 'all':先做路径守卫,再分项执行收集 { poster, subtitles, credits, skipped, errors }
      const posterOut = typeof args.posterOut === 'string' && args.posterOut.trim() ? args.posterOut.trim() : POSTER
      const posterGuarded = guardedOut(ctx.workspace, posterOut)
      if (posterGuarded) return fail(posterGuarded)
      if (typeof args.subtitlesOut === 'string' && args.subtitlesOut.trim()) {
        const subGuarded = guardedOut(ctx.workspace, args.subtitlesOut.trim())
        if (subGuarded) return fail(subGuarded)
      }

      const skipped: Array<{ kind: string; reason: string }> = []
      const errors: Array<{ kind: string; error: string }> = []

      const creditsRun = await runWriteCredits(ctx)
      const credits = creditsRun.result

      const posterRun = await runMakePoster({ at: args.at, out: args.posterOut }, ctx)
      const poster = posterRun.result.ok ? posterRun.result : undefined
      if (!posterRun.result.ok) errors.push({ kind: 'poster', error: String(posterRun.result.error ?? '海报生成失败') })

      let subtitles: Record<string, unknown> | undefined
      if (!hasVoiceClips(ctx.workspace)) {
        skipped.push({ kind: 'subtitles', reason: '剪辑单里没有旁白,跳过字幕导出' })
      } else {
        const subRun = await runExportSubtitles({ out: args.subtitlesOut, maxChars: args.maxChars }, ctx)
        if (subRun.result.ok) subtitles = subRun.result
        else errors.push({ kind: 'subtitles', error: String(subRun.result.error ?? '字幕导出失败') })
      }

      const payload: Record<string, unknown> = {
        kind: 'all',
        ...(poster ? { poster } : {}),
        ...(subtitles ? { subtitles } : {}),
        credits,
        ...(skipped.length > 0 ? { skipped } : {}),
        ...(errors.length > 0 ? { errors } : {}),
      }
      if (errors.length > 0) {
        return {
          result: {
            ...payload,
            ok: false,
            code: 'tool_error',
            error: errors.map((item) => `${item.kind}: ${item.error}`).join(';'),
          },
          images: [],
        }
      }
      return done(payload)
    },
  },
]

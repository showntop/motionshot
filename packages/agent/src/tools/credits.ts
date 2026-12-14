// @motionshot/agent — credits.md 由登记生成,不由模型手写。
// 手写会漂:配乐换了一条、素材加了一张,交付说明里的许可表就与成片对不上。
import { existsSync } from 'node:fs'
import { materialsReport, usageLabel } from '../materials.js'
import { done, schema, type ToolDefinition } from './shared.js'

export const creditTools: ToolDefinition[] = [
  {
    name: 'write_credits',
    description:
      '生成 credits.md:第三方素材与许可照登记列全;用户附件只列定成素材并已入片的,没进片的附件单列一节写明用途与原因。交付前调它,不要手写 credits.md(手写会被拒)。',
    parameters: schema({}),
    async run(_args, ctx) {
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
    },
  },
]

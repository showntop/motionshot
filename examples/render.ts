// 示例入口:渲染 examples/hello 并体检,产出 out/hello.mp4。
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { readProject } from '@motionshot/protocol'
import { renderFilm } from '@motionshot/render'
import { contactSheet, review } from '@motionshot/review'

async function main(): Promise<void> {
  const dir = join(import.meta.dirname, 'hello')
  const { issues } = readProject(dir)
  const errors = issues.filter((issue) => issue.level === 'error')
  if (errors.length > 0) throw new Error(`示例项目不合规:\n${errors.map((issue) => issue.message).join('\n')}`)
  mkdirSync('out', { recursive: true })
  const film = await renderFilm(dir, { out: '../../out/hello.mp4' })
  if (film.code !== 0) throw new Error(`渲染失败:\n${film.log}`)
  const report = await review(film.out)
  const sheet = await contactSheet(film.out, { step: 0.5 })
  console.log(`成片:${film.out}`)
  console.log(`时长 ${report.duration.toFixed(2)}s · 响度 ${report.loudness ?? '无音轨'} LUFS · 联系表 ${sheet}`)
  for (const finding of report.findings) console.log(`  [${finding.level}] ${finding.message}`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})

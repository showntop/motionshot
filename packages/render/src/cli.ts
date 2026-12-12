// @motionshot/render — 命令行:一键重建一个项目,项目的 build.sh 调的就是它。
//   pnpm render --dir films/demo                 成片 + 体检 + 海报
//   pnpm render --dir films/demo --no-poster     只渲成片
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { FILM_FILE, readProject } from '@motionshot/protocol'
import { grabFrame, review } from '@motionshot/review'
import { defaultOut, renderFilm } from './render.js'
import { pruneSegmentCache, renderFilmSmart } from './partial.js'

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string' },
      out: { type: 'string' },
      'no-poster': { type: 'boolean' },
      'poster-at': { type: 'string' },
    },
  })
  const dir = resolve(values.dir ?? '.')
  if (!existsSync(join(dir, FILM_FILE))) throw new Error(`不是项目(没有 ${FILM_FILE}):${dir}`)
  const errors = readProject(dir).issues.filter((issue) => issue.level === 'error')
  if (errors.length > 0) throw new Error(`项目不合规:\n${errors.map((issue) => issue.message).join('\n')}`)
  const out = values.out ?? defaultOut(dir)
  const film = await renderFilmSmart(dir, { out })
  if (film.code !== 0) throw new Error(`渲染失败:\n${film.log}`)
  const report = await review(film.out)
  pruneSegmentCache(dir, readProject(dir).project.film)
  console.log(`成片:${film.out}`)
  if (film.mode === 'segments') console.log(`分段渲染:${film.segments} 段,复用 ${film.reused},重渲 ${film.rendered}`)
  for (const finding of report.findings) console.log(`  [${finding.level}] ${finding.message}`)
  if (!values['no-poster']) {
    const asked = values['poster-at'] ? Number(values['poster-at']) : NaN
    const at = Number.isFinite(asked) && asked >= 0 ? asked : Math.round((report.duration / 2) * 100) / 100
    const poster = join(dir, 'poster.png')
    await grabFrame(film.out, at, poster)
    console.log(`海报:${poster}(取自 ${at}s)`)
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})

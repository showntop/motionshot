import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { renderFilm } from '../packages/render/src/render.ts'

const ids = process.argv.slice(2).length ? process.argv.slice(2) : ['kick', 'clamps', 'lamp', 'plane', 'middle']
const outDir = join(import.meta.dirname, 'out')
mkdirSync(outDir, { recursive: true })

const started = Date.now()
await Promise.all(ids.map(async (id) => {
  const dir = join(import.meta.dirname, id)
  const out = join(outDir, `${id}.mp4`)
  const result = await renderFilm(dir, { out, fps: 30, workers: 4, timeoutMs: 20 * 60_000 })
  if (result.code !== 0) {
    console.error(id, 'FAILED')
    console.error(result.log.slice(-1500))
    throw new Error(id)
  }
  console.log(id, 'ok', `${((Date.now() - started) / 1000).toFixed(1)}s`, out)
}))

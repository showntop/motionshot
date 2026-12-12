// 实测:片段被 #t= 裁掉开头时,volume 覆盖的时间是从片段开头算,还是从素材开头算。
// 用法:pnpm tsx bench/spikes/volume-trim.ts
// 做法:20 秒正弦,片段取素材的 5–15 秒放在成片 0 秒处,曲线 [0,0.1] → [10,1]。
// 若时间从片段开头算:成片前 2 秒最轻、最后 2 秒最响;若从素材开头算:成片前 2 秒就已经接近原样。
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderFilm } from '@motionshot/render'

const main = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'motionshot-spike-trim-'))
  mkdirSync(join(dir, 'shots'), { recursive: true })
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'shots/01.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=640, height=360"></head><body style="margin:0;background:#101c33"><script>window.film = { duration: 10, ready: Promise.resolve(), frame(t) { document.title = String(t) } };</script></body></html>')
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20', join(dir, 'assets/tone.wav')])
  const overrides = JSON.stringify([{ volume: [[0, 0.1], [10, 1]] }]).replaceAll("'", '\\u0027')
  writeFileSync(join(dir, 'film.html'), `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="shot-01" src="shots/01.html#t=0,10" at="0" data-shot="01"></iframe></section>
<section id="sound"><audio id="tone" src="assets/tone.wav#t=5,15" at="0" overrides='${overrides}'></audio></section>
</body></html>`)
  const result = await renderFilm(dir, { out: 'trim.mp4' })
  const mean = (from: number, seconds: number): number => {
    const { stdout, stderr } = spawnSync('ffmpeg', ['-nostats', '-ss', String(from), '-t', String(seconds), '-i', join(dir, 'trim.mp4'), '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' })
    return Number(/mean_volume:\s*(-?[\d.]+) dB/.exec(`${stdout}${stderr}`)?.[1] ?? NaN)
  }
  console.log(JSON.stringify({ spike: 'volume-trim', code: result.code, head: mean(0, 2), middle: mean(4, 2), tail: mean(8, 2), ...(result.code !== 0 ? { log: result.log.slice(-500) } : {}) }, null, 2))
  rmSync(dir, { recursive: true, force: true })
}
void main()

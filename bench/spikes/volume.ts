// 实测:OpenFilm 0.5.3 的 overrides volume(随时间变化的音量)是否生效。
// 用法:pnpm tsx bench/spikes/volume.ts
// 做法:一段 20 秒的 440Hz 正弦 + 一张 20 秒的页面,配乐片段写音量曲线
// [0,1] → [10,0.1] → [20,1];渲染后量 0–5s 与 10–15s 的平均音量,看是否被压低约 20dB。
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderFilm } from '@motionshot/render'

const dir = mkdtempSync(join(tmpdir(), 'motionshot-spike-volume-'))
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=640, height=360"></head>
<body style="margin:0;background:#101c33"><script>
window.film = { duration: 20, ready: Promise.resolve(), frame(t) { document.title = String(t) } };
</script></body></html>`
const film = (overrides: string): string => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="shot-01" src="shots/01.html#t=0,20" at="0" data-shot="01"></iframe></section>
<section id="sound"><audio id="tone" src="assets/tone.wav#t=0,20" at="0"${overrides}></audio></section>
</body></html>`

/** 一段时间里的平均音量(dB);volumedetect 把结果打到 stderr */
function meanVolume(file: string, from: number, seconds: number): number {
  const { stdout, stderr } = spawnSync('ffmpeg', ['-nostats', '-ss', String(from), '-t', String(seconds), '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' })
  return Number(/mean_volume:\s*(-?[\d.]+) dB/.exec(`${stdout}${stderr}`)?.[1] ?? NaN)
}

mkdirSync(join(dir, 'shots'), { recursive: true })
mkdirSync(join(dir, 'assets'), { recursive: true })
writeFileSync(join(dir, 'shots/01.html'), page)
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20', join(dir, 'assets/tone.wav')])

const results: Record<string, unknown> = {}
const curve = (points: Array<[number, number]>): string => ` overrides='${JSON.stringify([{ volume: points }]).replaceAll("'", '\\u0027')}'`
for (const [name, overrides] of [
  ['control', ''],
  // 标定:整段常量音量,看是不是线性幅度(0.5 → -6dB,0.25 → -12dB)
  ['half', curve([[0, 0.5], [20, 0.5]])],
  ['quarter', curve([[0, 0.25], [20, 0.25]])],
  // 让路曲线:10 秒处压到 0.1,20 秒回到 1
  ['duck', curve([[0, 1], [10, 0.1], [20, 1]])],
] as const) {
  writeFileSync(join(dir, 'film.html'), film(overrides))
  const started = Date.now()
  const filmResult = await renderFilm(dir, { out: `${name}.mp4` })
  const out = join(dir, `${name}.mp4`)
  results[name] = {
    code: filmResult.code,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    head: meanVolume(out, 0, 5),
    middle: meanVolume(out, 10, 5),
    tail: meanVolume(out, 15, 5),
    ...(filmResult.code !== 0 ? { log: filmResult.log.slice(-800) } : {}),
  }
}
console.log(JSON.stringify({ spike: 'volume', dir, results }, null, 2))
rmSync(dir, { recursive: true, force: true })

// 实测:长片的分段数、渲染耗时、磁盘占用,以及体检在长文件上的耗时。
// 用法:pnpm tsx bench/spikes/long-film.ts [--shots 180] [--seconds 10] [--render] [--review] [--keep]
// 默认只生成剪辑单并报告分段数;--render 才真的渲染(--review 再量一次体检耗时)。
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseFilm, serializeFilm, type FilmDoc } from '@motionshot/protocol'
import { planSegments, renderFilmSmart } from '@motionshot/render'
import { measureLoudness, probe, review } from '@motionshot/review'

const args = process.argv.slice(2)
const flag = (name: string): boolean => args.includes(`--${name}`)
const value = (name: string, fallback: number): number => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? Number(args[index + 1]) : fallback
}
const shots = value('shots', 180)
const seconds = value('seconds', 10)
const width = 1920
const height = 1080
const dir = mkdtempSync(join(tmpdir(), 'motionshot-spike-long-'))

const page = (id: string): string => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=${width}, height=${height}"></head>
<body style="margin:0;background:#0b1020"><canvas id="c"></canvas><script>
window.film = {
  duration: ${seconds},
  ready: Promise.resolve(),
  frame(t) {
    const c = document.getElementById('c');
    c.width = innerWidth; c.height = innerHeight;
    const g = c.getContext('2d');
    g.fillStyle = '#0b1020'; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#f0c96b';
    g.fillRect((t / ${seconds}) * (c.width - 240), c.height / 2 - 120, 240, 240);
    g.fillStyle = '#eaffff'; g.font = Math.round(c.height * 0.08) + 'px sans-serif';
    g.fillText('shot ${id}  t=' + t.toFixed(2), c.width * 0.05, c.height * 0.2);
  }
};
</script></body></html>`

mkdirSync(join(dir, 'shots'), { recursive: true })
const clips = []
for (let index = 0; index < shots; index++) {
  const id = String(index + 1).padStart(3, '0')
  writeFileSync(join(dir, 'shots', `${id}.html`), page(id))
  clips.push({ id: `shot-${id}`, kind: 'page' as const, src: `shots/${id}.html`, at: index * seconds, start: 0, end: seconds, shot: id, overrides: [], extra: {} })
}
const film: FilmDoc = { width, height, lang: 'zh', css: '', tracks: [{ id: 'picture', clips }] }
// --audio:铺一条贯穿全片的正弦,让响度归一与体检走真实的音轨路径
if (flag('audio')) {
  mkdirSync(join(dir, 'assets'), { recursive: true })
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=220:duration=${shots * seconds}`, join(dir, 'assets', 'tone.wav')])
  film.tracks.push({ id: 'sound', clips: [{ id: 'tone', kind: 'audio', src: 'assets/tone.wav', at: 0, start: 0, end: shots * seconds, overrides: [], extra: {} }] })
}
writeFileSync(join(dir, 'film.html'), serializeFilm(film))

const parsed = parseFilm(readFileSync(join(dir, 'film.html'), 'utf8'))
const segments = planSegments(parsed.doc)
const result: Record<string, unknown> = {
  spike: 'long-film',
  dir,
  shots,
  secondsEach: seconds,
  totalSeconds: shots * seconds,
  issues: parsed.issues.length,
  segments: segments.length,
  segmentSeconds: segments.slice(0, 3).map((segment) => Math.round((segment.end - segment.start) * 100) / 100),
}

if (flag('render')) {
  const started = Date.now()
  const rendered = await renderFilmSmart(dir)
  result.render = {
    code: rendered.code,
    mode: rendered.mode,
    segments: rendered.segments,
    reused: rendered.reused,
    rendered: rendered.rendered,
    minutes: Math.round((Date.now() - started) / 6000) / 10,
    megabytes: Math.round((statSync(rendered.out).size / 1024 / 1024) * 10) / 10,
    loudness: rendered.loudness,
    ...(rendered.code !== 0 ? { log: rendered.log.slice(-800) } : {}),
  }
  if (rendered.code === 0) {
    const info = await probe(rendered.out)
    result.output = { duration: info.duration, fps: info.streams.video?.fps, size: `${info.streams.video?.width}x${info.streams.video?.height}` }
    if (flag('review')) {
      const reviewStarted = Date.now()
      const report = await review(rendered.out)
      const loudnessStarted = Date.now()
      const loudness = await measureLoudness(rendered.out)
      result.review = {
        minutes: Math.round((Date.now() - reviewStarted) / 6000) / 10,
        findings: report.findings.length,
        loudnessMinutes: Math.round((Date.now() - loudnessStarted) / 6000) / 10,
        loudness,
      }
    }
  }
}

console.log(JSON.stringify(result, null, 2))
if (!flag('keep')) rmSync(dir, { recursive: true, force: true })
else console.log(`保留:${dirname(join(dir, 'film.html'))}`)

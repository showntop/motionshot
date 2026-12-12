// 实测:渲染用的无头浏览器有没有 WebGL2(决定 Three.js / 着色器能不能用)。
// 用法:pnpm tsx bench/spikes/webgl.ts
// 做法:页面拿到 WebGL2 就画纯绿、拿不到就画纯红;出一张静帧,读中间一个像素。
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderStills } from '@motionshot/render'

const dir = mkdtempSync(join(tmpdir(), 'motionshot-spike-webgl-'))
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=640, height=360"></head>
<body style="margin:0"><canvas id="c" width="640" height="360"></canvas><script>
const probe = { webgl2: false, webgl: false, renderer: null };
try {
  const c = document.getElementById('c');
  const gl = c.getContext('webgl2') || c.getContext('webgl');
  probe.webgl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
  probe.webgl = Boolean(gl);
  if (gl) {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    probe.renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    gl.clearColor(0, 1, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
} catch (error) { probe.renderer = String(error) }
window.__probe = probe;
window.film = { duration: 4, ready: Promise.resolve(), frame(t) { document.title = JSON.stringify(probe) } };
</script></body></html>`

mkdirSync(join(dir, 'shots'), { recursive: true })
writeFileSync(join(dir, 'shots/01.html'), page)
writeFileSync(join(dir, 'film.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=640, height=360"></head><body></body></html>')

const started = Date.now()
const stills = await renderStills(dir, { src: 'shots/01.html', ts: [1] })
const seconds = Math.round((Date.now() - started) / 100) / 10
const image = join(dir, stills.image)
const pixel = execFileSync('ffmpeg', ['-v', 'error', '-i', image, '-vf', 'crop=1:1:320:180', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 20 })
const [red, green] = [pixel[0] ?? 0, pixel[1] ?? 0]
console.log(JSON.stringify({ spike: 'webgl', seconds, pixel: [...pixel], webgl2: green > 200 && red < 60, log: stills.log.slice(-600) }, null, 2))
rmSync(dir, { recursive: true, force: true })

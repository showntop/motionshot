import { describe, expect, it } from 'vitest'
import { artifactFromLog, checkFilm, filmKey, openfilmBin, renderArgs, renderFilm, renderStills, withProjectLock } from './index.js'
import { writeFileInProject } from '@motionshot/protocol'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script type="module">window.film = { duration: 2, ready: Promise.resolve(), frame(t) { document.body.dataset.t = String(t) } };</script>
</body></html>`
const FILM = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="one" src="shots/one.html#t=0,2" data-shot="one"></iframe></section>
</body></html>`

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'motionshot-render-'))
  writeFileInProject(dir, 'shots/one.html', PAGE)
  writeFileInProject(dir, 'film.html', FILM)
  return dir
}

describe('命令行边界', () => {
  it('找到已安装的 openfilm bin', () => {
    expect(openfilmBin().endsWith(join('bin', 'openfilm.mjs'))).toBe(true)
    expect(existsSync(openfilmBin())).toBe(true)
  })

  it('渲染参数', () => {
    expect(renderArgs()).toEqual(['film', 'render'])
    expect(renderArgs({ out: 'x.mp4', fps: 24, range: [1, 2.5] })).toEqual(['film', 'render', '1-2.5', '--out', 'x.mp4', '--fps', '24'])
    expect(renderArgs({ workers: 4 })).toEqual(['film', 'render', '--workers', '4'])
    // 无补丁的 openfilm CLI 不接受 --silent:静音由 renderFilm 用 ffmpeg 无损剥离音轨实现
    expect(renderArgs({ out: 'x.mp4', silent: true })).toEqual(['film', 'render', '--out', 'x.mp4'])
    process.env.MOTIONSHOT_RENDER_WORKERS = '6'
    try {
      expect(renderArgs()).toEqual(['film', 'render', '--workers', '6'])
    } finally {
      delete process.env.MOTIONSHOT_RENDER_WORKERS
    }
  })

  it('从 look 日志里取出图片路径', () => {
    expect(artifactFromLog('✎ shot  changed\n→ .openfilm/cache/look/0-3.6s.png\n')).toBe('.openfilm/cache/look/0-3.6s.png')
    expect(artifactFromLog('nothing here')).toBeNull()
  })
})

describe('渲染键', () => {
  it('页面内容变了键就变;产物与状态目录不参与', () => {
    const dir = project()
    try {
      const before = filmKey(dir)
      expect(filmKey(dir)).toBe(before)
      writeFileSync(join(dir, 'out.mp4'), 'video')
      writeFileInProject(dir, '.state/credits.json', '[]')
      expect(filmKey(dir)).toBe(before)
      // 交付物(海报、致谢、重建脚本)不影响画面:交付完一次之后缓存还要能命中
      writeFileSync(join(dir, 'poster.png'), 'png')
      writeFileInProject(dir, 'credits.md', '# 素材与许可')
      writeFileInProject(dir, 'build.sh', 'pnpm render --dir .')
      expect(filmKey(dir)).toBe(before)
      writeFileInProject(dir, 'shots/one.html', PAGE.replace('duration: 2', 'duration: 3'))
      expect(filmKey(dir)).not.toBe(before)
      expect(readFileSync(join(dir, 'film.html'), 'utf8')).toBe(FILM)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.env.MOTIONSHOT_NET !== '1')('真实渲染(需要 MOTIONSHOT_NET=1)', () => {
  it('渲出成片、静帧并通过确定性检查', async () => {
    const dir = project()
    try {
      const film = await renderFilm(dir, { out: 'out.mp4', fps: 30 })
      expect(film.code, film.log).toBe(0)
      expect(existsSync(film.out)).toBe(true)
      const still = await renderStills(dir, { src: 'shots/one.html', ts: [0.5, 1.5] })
      expect(existsSync(join(dir, still.image))).toBe(true)
      const look = await checkFilm(dir)
      expect(look.deterministic, look.log).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 240_000)

  it('同一个项目里的调用排成一队:两个页面取同一时刻的静帧各拿各的那张', async () => {
    const dir = project()
    try {
      const colored = (color: string): string => `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
<script type="module">window.film = { duration: 2, ready: Promise.resolve(), frame(t) { document.body.style.background = '${color}' } };</script>
</body></html>`
      writeFileInProject(dir, 'shots/red.html', colored('#ff0000'))
      writeFileInProject(dir, 'shots/blue.html', colored('#0000ff'))
      // 渲染与收产物在同一个锁里:第二个调用不启动,第一个的产物就不会被盖掉
      const shoot = async (src: string): Promise<Buffer> =>
        withProjectLock(dir, async () => {
          const still = await renderStills(dir, { src, ts: [0.5] })
          return readFileSync(join(dir, still.image))
        })
      const [red, blue] = await Promise.all([shoot('shots/red.html'), shoot('shots/blue.html')])
      expect(red.length).toBeGreaterThan(0)
      expect(blue.length).toBeGreaterThan(0)
      // 两张不是同一张:OpenFilm 按时刻命名静帧,不排队的话后一个会盖掉前一个
      expect(red.equals(blue)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 240_000)

  it('页面没在 ready 里加载字体、画字时才要,openfilm 0.6+ 原生等它加载完再画一遍', async () => {
    const dir = project()
    try {
      // openfilm 自带的一款字体:页面只在 canvas 上用它,DOM 里没有,ready 也不等它。
      // openfilm 0.6+ 已经在宿主内置迟到资源重画:同一个 t 两遍必须同画面。
      const fonts = join(dirname(dirname(openfilmBin())), 'library', 'text', 'text', 'files', 'fonts')
      mkdirSync(join(dir, 'assets'), { recursive: true })
      copyFileSync(join(fonts, 'SmileySans.woff2'), join(dir, 'assets', 'smiley.woff2'))
      writeFileInProject(dir, 'assets/fonts.css', `@font-face{font-family:'Smiley';src:url(smiley.woff2) format('woff2')}`)
      writeFileInProject(dir, 'shots/font.html', `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="../assets/fonts.css"></head><body style="margin:0;background:#000">
<canvas id="c" width="1920" height="1080"></canvas><script>
const ctx = document.getElementById('c').getContext('2d');
window.film = { duration: 2, ready: Promise.resolve(), frame(t) {
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 1920, 1080);
  ctx.fillStyle = '#fff'; ctx.font = '120px Smiley, monospace'; ctx.fillText('同 t 同画面 ' + t.toFixed(1), 100, 400);
} };
</script></body></html>`)
      const still = await renderStills(dir, { src: 'shots/font.html', ts: [0.5, 1.5] })
      expect(still.log, still.log).toMatch(/same t, same picture/i)
      expect(existsSync(join(dir, still.image))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 240_000)
})

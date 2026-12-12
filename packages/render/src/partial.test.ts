import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseFilm, writeFileInProject, writeFilm, type FilmDoc } from '@motionshot/protocol'
import { probe } from '@motionshot/review'
import { mergeSegments, planSegments, pruneSegmentCache, renderFilmSmart, segmentKey } from './index.js'

const clip = (id: string, src: string, at: number, end: number) => ({ id, kind: 'page' as const, src, at, start: 0, end, overrides: [], extra: {} })
const two = (secondAt = 2): FilmDoc => ({ width: 640, height: 360, lang: 'zh', css: '', tracks: [{ clips: [clip('one', 'shots/one.html', 0, 2), clip('two', 'shots/two.html', secondAt, 2)] }] })

describe('切点', () => {
  it('太短的段并成一段:每段都要另起浏览器,长片按镜头切开销比画面还贵', () => {
    const six = [0, 10, 20, 30, 40, 50].map((start) => ({ start, end: start + 10 }))
    expect(mergeSegments(six, 0)).toEqual(six)
    expect(mergeSegments(six, 25)).toEqual([{ start: 0, end: 30 }, { start: 30, end: 60 }])
    expect(mergeSegments(six, 60)).toEqual([{ start: 0, end: 60 }])
    expect(mergeSegments([{ start: 0, end: 60 }], 60)).toEqual([{ start: 0, end: 60 }])
  })

  it('干净切点分段;交叉淡化把两镜连成一段', () => {
    expect(planSegments(two())).toEqual([{ start: 0, end: 2 }, { start: 2, end: 4 }])
    // 第二镜从 1.6s 起淡入,和第一镜重叠:整片一段
    expect(planSegments(two(1.6))).toEqual([{ start: 0, end: 3.6 }])
  })

  it('切点向前对齐到帧;时长未知时整片一段', () => {
    expect(planSegments(two(2.43))).toEqual([{ start: 0, end: Number((Math.floor(2.43 * 30 + 1e-6) / 30).toFixed(10)) }, { start: Math.floor(2.43 * 30 + 1e-6) / 30, end: 4.43 }])
    const open: FilmDoc = { width: 1, height: 1, lang: 'zh', css: '', tracks: [{ clips: [clip('a', 'a.html', 0, 2)] }, { clips: [{ ...clip('m', 'm.mp3', 0, 0), kind: 'audio' as const, start: null, end: null }] }] }
    expect(planSegments(open)).toEqual([{ start: 0, end: 0 }])
  })
})

describe('分段缓存键', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'motionshot-partial-'))
    writeFileInProject(dir, 'shots/one.html', 'one v1')
    writeFileInProject(dir, 'shots/two.html', 'two v1')
    writeFileInProject(dir, 'timeline.js', 'beat 1')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('这一轮已经被中止:不开渲染,缓存目录里也不留半截的段', async () => {
    writeFilm(dir, two())
    await expect(renderFilmSmart(dir, { minSeconds: 0, signal: AbortSignal.abort() })).rejects.toThrow('已被中止')
    expect(existsSync(join(dir, '.motionshot/cache/render')) ? readdirSync(join(dir, '.motionshot/cache/render')) : []).toEqual([])
  })

  it('别的镜头、文档变了不影响这一段;这一镜的内容或手改变了才换键', () => {
    const [first, second] = planSegments(two())
    const key = segmentKey(dir, two(), first!)
    writeFileInProject(dir, 'shots/two.html', 'two v2')
    writeFileInProject(dir, 'credits.md', '# credits')
    expect(segmentKey(dir, two(), first!)).toBe(key)
    writeFileInProject(dir, 'shots/one.html', 'one v2')
    expect(segmentKey(dir, two(), first!)).not.toBe(key)
    expect(segmentKey(dir, two(), second!)).toBe(segmentKey(dir, two(), second!))
    const overridden: FilmDoc = two()
    overridden.tracks[0]!.clips[0]!.overrides = [{ fade: [0.3, 0] }]
    expect(segmentKey(dir, overridden, first!)).not.toBe(segmentKey(dir, two(), first!))
    // 页面会读的时间线变了,每一段都要重渲
    const before = segmentKey(dir, two(), second!)
    writeFileInProject(dir, 'timeline.js', 'beat 2')
    expect(segmentKey(dir, two(), second!)).not.toBe(before)
    // 不是片段、但页面会加载的图片与字体也要进键:换图换字体不能复用旧段
    const withAssets = segmentKey(dir, two(), first!)
    writeFileInProject(dir, 'assets/backdrop.png', 'png')
    expect(segmentKey(dir, two(), first!)).not.toBe(withAssets)
    const withFont = segmentKey(dir, two(), first!)
    writeFileInProject(dir, 'assets/lib/katex/fonts/katex-main.woff2', 'font')
    expect(segmentKey(dir, two(), first!)).not.toBe(withFont)
  })
})

describe.skipIf(!process.env.MOTIONSHOT_NET)('真实分段渲染', () => {
  it('改一镜只重渲一段;只改文档一段都不重渲;帧数与整片一致', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-partial-real-'))
    const page = (color: string) =>
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:${color}"><script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) { document.body.textContent = '${color} ' + t.toFixed(2) } };</script></body></html>`
    writeFileInProject(dir, 'shots/one.html', page('#c33'))
    writeFileInProject(dir, 'shots/two.html', page('#36c'))
    writeFileInProject(dir, 'timeline.js', 'const beat = 1')
    writeFileInProject(dir, 'credits.md', '# 素材与许可')
    const serialise = (film: FilmDoc) => writeFilm(dir, film)
    try {
      serialise(two())
      const first = await renderFilmSmart(dir, { minSeconds: 0 })
      expect(first, first.log).toMatchObject({ code: 0, mode: 'segments', segments: 2, reused: 0, rendered: 2 })
      expect((await probe(first.out)).streams.video?.width).toBe(640)
      const whole = await renderFilmSmart(dir, { minSeconds: 999 })
      expect(whole).toMatchObject({ code: 0, mode: 'whole' })
      const frames = async (file: string) => Math.round((await probe(file)).duration * 30)
      expect(await frames(first.out)).toBe(await frames(whole.out))

      writeFileInProject(dir, 'shots/two.html', page('#3c6'))
      const second = await renderFilmSmart(dir, { minSeconds: 0 })
      expect(second, second.log).toMatchObject({ code: 0, reused: 1, rendered: 1 })

      writeFileInProject(dir, 'credits.md', '# 素材与许可(更新)')
      const third = await renderFilmSmart(dir, { minSeconds: 0 })
      expect(third).toMatchObject({ code: 0, reused: 2, rendered: 0 })

      const film = parseFilm(readFileSync(join(dir, 'film.html'), 'utf8')).doc
      pruneSegmentCache(dir, film)
      const kept = [0, 2].map((start) => segmentKey(dir, film, { start, end: start + 2 }))
      const files = (await import('node:fs')).readdirSync(join(dir, '.motionshot/cache/render')).sort()
      expect(files).toEqual(kept.map((key) => `${key}.mp4`).sort())
      expect(existsSync(whole.out)).toBe(true)
      expect(statSync(whole.out).size).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 240_000)
})

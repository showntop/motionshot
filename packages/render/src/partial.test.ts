import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseFilm, writeFileInProject, writeFilm, type FilmDoc } from '@motionshot/protocol'
import { probe } from '@motionshot/review'
import { concurrencyFromEnv, keepDaysFromEnv, maxBytesFromEnv, mergeSecondsFromEnv, mergeSegments, planSegments, pruneSegmentCache, renderFilmSmart, segmentKey, tuneRender, wavFromMono } from './index.js'

const clip = (id: string, src: string, at: number, end: number) => ({ id, kind: 'page' as const, src, at, start: 0, end, overrides: [], extra: {} })
const two = (secondAt = 2): FilmDoc => ({ width: 640, height: 360, lang: 'zh', css: '', tracks: [{ clips: [clip('one', 'shots/one.html', 0, 2), clip('two', 'shots/two.html', secondAt, 2)] }] })
/** 引用了 timeline.js 的页面:共享脚本变了必须重渲 */
const page = (body: string) => `<!doctype html><html><head><script src="../timeline.js"></script></head><body>${body}</body></html>`

describe('切点', () => {
  it('太短的段并成一段:每段都要另起浏览器,长片按镜头切开销比画面还贵', () => {
    const six = [0, 10, 20, 30, 40, 50].map((start) => ({ start, end: start + 10 }))
    expect(mergeSegments(six, 0)).toEqual(six)
    expect(mergeSegments(six, 25)).toEqual([{ start: 0, end: 30 }, { start: 30, end: 60 }])
    expect(mergeSegments(six, 60)).toEqual([{ start: 0, end: 60 }])
    expect(mergeSegments([{ start: 0, end: 60 }], 60)).toEqual([{ start: 0, end: 60 }])
  })

  it('并发与并段从环境变量读:缺省 4 核以上并发 2、不并段(保住「改一镜只重渲一镜」的粒度)', () => {
    expect(concurrencyFromEnv({ MOTIONSHOT_RENDER_CONCURRENCY: '3' })).toBe(3)
    expect(concurrencyFromEnv({ MOTIONSHOT_RENDER_CONCURRENCY: '0' })).toBeGreaterThanOrEqual(1)
    expect(concurrencyFromEnv({})).toBeGreaterThanOrEqual(1)
    expect(concurrencyFromEnv({})).toBeLessThanOrEqual(2)
    expect(mergeSecondsFromEnv({})).toBe(0)
    expect(mergeSecondsFromEnv({ MOTIONSHOT_SEGMENT_MERGE_SECONDS: '60' })).toBe(60)
  })

  it('长片按片长自适应:短片不并段,两分钟起并段,五分钟以上并到 60 秒;环境变量写了就按环境变量', () => {
    expect(tuneRender(60, {}).mergeSeconds).toBe(0)
    expect(tuneRender(150, {}).mergeSeconds).toBe(30)
    expect(tuneRender(600, {}).mergeSeconds).toBe(60)
    expect(tuneRender(null, {}).mergeSeconds).toBe(0)
    // 显式写 0 也是「不并」,不能被当成没配
    expect(tuneRender(600, { MOTIONSHOT_SEGMENT_MERGE_SECONDS: '0' }).mergeSeconds).toBe(0)
    expect(tuneRender(60, { MOTIONSHOT_SEGMENT_MERGE_SECONDS: '45' }).mergeSeconds).toBe(45)
    expect(tuneRender(600, { MOTIONSHOT_RENDER_WORKERS: '3' }).workers).toBe(3)
    expect(tuneRender(60, {}).workers).toBeUndefined()
  })

  it('干净切点分段;交叉淡化把两镜连成一段', () => {
    expect(planSegments(two())).toEqual([{ start: 0, end: 2 }, { start: 2, end: 4 }])
    // 第二镜从 1.6s 起淡入,和第一镜重叠:整片一段
    expect(planSegments(two(1.6))).toEqual([{ start: 0, end: 3.6 }])
  })

  it('切点向前对齐到帧;时长未知时整片一段', () => {
    expect(planSegments(two(2.43))).toEqual([{ start: 0, end: Number((Math.floor(2.43 * 30 + 1e-6) / 30).toFixed(10)) }, { start: Math.floor(2.43 * 30 + 1e-6) / 30, end: 4.43 }])
    const open: FilmDoc = { width: 1, height: 1, lang: 'zh', css: '', tracks: [{ clips: [{ ...clip('a', 'a.html', 0, 2) }] }, { clips: [{ ...clip('m', 'm.mp3', 0, 0), kind: 'audio' as const, start: null, end: null }] }] }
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
    expect(existsSync(join(dir, '.state/cache/render')) ? readdirSync(join(dir, '.state/cache/render')) : []).toEqual([])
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
  })

  it('页面加载的东西才进键:引用了的共享脚本与图片换键,没引用的不影响这一段', () => {
    // late.png 开头并不存在:引用了但缺失的文件也必须进键
    writeFileInProject(dir, 'shots/one.html', page('<img src="../assets/backdrop.png"><img src="../assets/late.png">'))
    const [first] = planSegments(two())
    const key = segmentKey(dir, two(), first!)
    // 页面引用的图片:换图必须重渲这一段
    writeFileInProject(dir, 'assets/backdrop.png', 'png v2')
    expect(segmentKey(dir, two(), first!)).not.toBe(key)
    // 页面引用的共享脚本:改了要重渲
    const withScript = segmentKey(dir, two(), first!)
    writeFileInProject(dir, 'timeline.js', 'beat 2')
    expect(segmentKey(dir, two(), first!)).not.toBe(withScript)
    // 引用了但还不存在的文件:它出现时这一段必须重渲,不能拿旧段去拼
    const missing = segmentKey(dir, two(), first!)
    writeFileInProject(dir, 'assets/late.png', 'png')
    expect(segmentKey(dir, two(), first!)).not.toBe(missing)
    // 别的镜头才用的图:这一段不用重渲(以前整目录进键,改一张图全片重渲)
    const scoped = segmentKey(dir, two(), first!)
    writeFileInProject(dir, 'assets/only-two.png', 'png')
    expect(segmentKey(dir, two(), first!)).toBe(scoped)
  })

  it('库与字体永远进键:换版本必须整片重渲,不按引用收敛', () => {
    const [first] = planSegments(two())
    const key = segmentKey(dir, two(), first!)
    writeFileInProject(dir, 'assets/lib/katex/fonts/katex-main.woff2', 'font')
    expect(segmentKey(dir, two(), first!)).not.toBe(key)
  })

  it('旁白锚点表按镜切片:别的镜的词时间变了不重渲这一段,本镜的变了才重渲', () => {
    const voice = (one: number, two: number, fingerprint: string) =>
      `window.VOICE = { "fingerprint": "${fingerprint}", "shots": { "one": { "words": [${one}] }, "two": { "words": [${two}] } }, "missing": [] };`
    writeFileInProject(dir, 'voice.js', voice(1, 2, 'a'))
    writeFileInProject(dir, 'shots/one.html', '<script src="../voice.js"></script><script>const w = window.VOICE.shots["one"].words</script>')
    writeFileInProject(dir, 'shots/two.html', '<script src="../voice.js"></script><script>const w = window.VOICE.shots["two"].words</script>')
    const [first] = planSegments(two())
    const key = segmentKey(dir, two(), first!)
    // 另一镜的词时间与整份指纹都变了:这一段的画面不变
    writeFileInProject(dir, 'voice.js', voice(1, 9, 'b'))
    expect(segmentKey(dir, two(), first!)).toBe(key)
    // 本镜的词时间变了:必须重渲
    writeFileInProject(dir, 'voice.js', voice(7, 9, 'c'))
    expect(segmentKey(dir, two(), first!)).not.toBe(key)
  })

  it('页面读了整张锚点表或用了读不出路径的动态加载:退回整目录进键', () => {
    const [first] = planSegments(two())
    // 读了别的镜:不能切片,整份进键
    writeFileInProject(dir, 'voice.js', 'window.VOICE = { "fingerprint": "a", "shots": { "one": { "words": [1] }, "two": { "words": [2] } }, "missing": [] };')
    writeFileInProject(dir, 'shots/one.html', '<script src="../voice.js"></script><script>const all = window.VOICE.shots; const w = all["one"].words</script>')
    const scoped = segmentKey(dir, two(), first!)
    writeFileInProject(dir, 'voice.js', 'window.VOICE = { "fingerprint": "b", "shots": { "one": { "words": [1] }, "two": { "words": [9] } }, "missing": [] };')
    expect(segmentKey(dir, two(), first!)).not.toBe(scoped)
    // 路径在运行时拼出来:静态读不出,整目录进键
    writeFileInProject(dir, 'shots/one.html', '<script>const img = new Image(); img.src = "assets/" + name + ".png";</script>')
    const whole = segmentKey(dir, two(), first!)
    writeFileInProject(dir, 'assets/unrelated.png', 'png')
    expect(segmentKey(dir, two(), first!)).not.toBe(whole)
  })

  it('声音不进画面键:改音量、换音效文件、静音一条轨都不重画;画面变了才换键', () => {
    writeFileInProject(dir, 'assets/tone.wav', 'tone v1')
    const withSound = (volume: number, muted = false): FilmDoc => {
      const doc = two()
      doc.tracks.push({ muted, clips: [{ id: 'm', kind: 'audio' as const, src: 'assets/tone.wav', at: 0, start: 0, end: 4, volume, overrides: [], extra: {} }] })
      return doc
    }
    const key = segmentKey(dir, withSound(0.6), planSegments(withSound(0.6))[0]!)
    // 音量、静音:只影响音轨,段文件是无声的
    expect(segmentKey(dir, withSound(0.25), planSegments(withSound(0.25))[0]!)).toBe(key)
    expect(segmentKey(dir, withSound(0.6, true), planSegments(withSound(0.6, true))[0]!)).toBe(key)
    // 换声音素材本身也不重画
    writeFileInProject(dir, 'assets/tone.wav', 'tone v2')
    expect(segmentKey(dir, withSound(0.6), planSegments(withSound(0.6))[0]!)).toBe(key)
    // 画面变了才换键
    writeFileInProject(dir, 'shots/one.html', 'one v2')
    expect(segmentKey(dir, withSound(0.6), planSegments(withSound(0.6))[0]!)).not.toBe(key)
    // 隐藏一条画面轨是画面变化,换键
    const hidden = withSound(0.6)
    const before = segmentKey(dir, hidden, planSegments(hidden)[0]!)
    hidden.tracks[0]!.hidden = true
    expect(segmentKey(dir, hidden, planSegments(hidden)[0]!)).not.toBe(before)
  })
})

describe('分段缓存淘汰', () => {
  let dir = ''
  const cache = (): string => join(dir, '.state/cache/render')

  /** 放一个分段文件,把它最后使用的时间挪到 daysAgo 天前 */
  const put = (name: string, daysAgo: number): void => {
    mkdirSync(cache(), { recursive: true })
    const file = join(cache(), name)
    writeFileSync(file, 'segment')
    const at = new Date(Date.now() - daysAgo * 86_400_000)
    utimesSync(file, at, at)
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'motionshot-prune-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('删掉早于保留期没再用过的分段;最近用过的留着;不是分段的文件不动', () => {
    put('old.mp4', 30)
    put('fresh.mp4', 1)
    put('notes.txt', 30)
    expect(pruneSegmentCache(dir, { keepDays: 14 })).toEqual(['old.mp4'])
    expect(readdirSync(cache()).sort()).toEqual(['fresh.mp4', 'notes.txt'])
  })

  it('保留期从环境变量读;没配或配错按缺省的 14 天', () => {
    expect(keepDaysFromEnv({})).toBe(14)
    expect(keepDaysFromEnv({ MOTIONSHOT_SEGMENT_KEEP_DAYS: '' })).toBe(14)
    expect(keepDaysFromEnv({ MOTIONSHOT_SEGMENT_KEEP_DAYS: '两周' })).toBe(14)
    expect(keepDaysFromEnv({ MOTIONSHOT_SEGMENT_KEEP_DAYS: '3' })).toBe(3)
    expect(keepDaysFromEnv({ MOTIONSHOT_SEGMENT_KEEP_DAYS: '0' })).toBe(0)

    put('old.mp4', 30)
    put('mid.mp4', 5)
    // 缺省 14 天:5 天前用过的还留着
    expect(pruneSegmentCache(dir, { keepDays: keepDaysFromEnv({}) })).toEqual(['old.mp4'])
    process.env.MOTIONSHOT_SEGMENT_KEEP_DAYS = '3'
    try {
      // 配成 3 天:5 天前用过的也删
      expect(pruneSegmentCache(dir)).toEqual(['mid.mp4'])
    } finally {
      delete process.env.MOTIONSHOT_SEGMENT_KEEP_DAYS
    }
    expect(existsSync(join(cache(), 'mid.mp4'))).toBe(false)
  })

  it('没有缓存目录时什么都不做', () => {
    expect(pruneSegmentCache(dir)).toEqual([])
  })

  it('体积超上限:从最久没用的删起直到回到上限以内;0 是不限', () => {
    const big = (name: string, daysAgo: number, size: number): void => {
      mkdirSync(cache(), { recursive: true })
      const file = join(cache(), name)
      writeFileSync(file, Buffer.alloc(size, 1))
      const at = new Date(Date.now() - daysAgo * 86_400_000)
      utimesSync(file, at, at)
    }
    big('oldest.mp4', 3, 600)
    big('middle.mp4', 2, 600)
    big('newest.mp4', 1, 600)
    expect(maxBytesFromEnv({})).toBe(2 * 1024 * 1024 * 1024)
    expect(maxBytesFromEnv({ MOTIONSHOT_SEGMENT_CACHE_MAX_MB: '1' })).toBe(1024 * 1024)
    expect(maxBytesFromEnv({ MOTIONSHOT_SEGMENT_CACHE_MAX_MB: '0' })).toBe(0)
    // 不限:三段都留着
    expect(pruneSegmentCache(dir, { keepDays: 14, maxBytes: 0 })).toEqual([])
    // 上限 1000 字节:三段各 600,删掉最久用的两段才回到上限以内
    expect(pruneSegmentCache(dir, { keepDays: 14, maxBytes: 1000 }).sort()).toEqual(['middle.mp4', 'oldest.mp4'])
    expect(readdirSync(cache())).toEqual(['newest.mp4'])
  })
})

describe('渲染进度', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'motionshot-partial-progress-'))
    writeFileInProject(dir, 'shots/one.html', 'one')
    writeFileInProject(dir, 'shots/two.html', 'two')
    writeFilm(dir, two())
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('开工先报一次总段数:界面不用等第一段渲完才知道这一趟要做多少', async () => {
    const updates: Array<{ done: number; total: number; reused: number }> = []
    // 中止的轮次不开渲染,但进度先报:整片重渲要一小时,「要做几段」本身就该立刻可见
    await expect(renderFilmSmart(dir, { minSeconds: 0, signal: AbortSignal.abort(), progress: (update) => updates.push(update) })).rejects.toThrow('已被中止')
    expect(updates).toEqual([{ done: 0, total: 2, reused: 0 }])
  })

  it('进度回调自己出错不能把渲染带崩', async () => {
    await expect(
      renderFilmSmart(dir, {
        minSeconds: 0,
        signal: AbortSignal.abort(),
        progress: () => {
          throw new Error('界面已经关了')
        },
      }),
    ).rejects.toThrow('已被中止')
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

      // 换版本、改剪辑单留下的旧分段不误删:淘汰只看最后使用时间,不看当前剪辑单
      const film = parseFilm(readFileSync(join(dir, 'film.html'), 'utf8')).doc
      expect(pruneSegmentCache(dir)).toEqual([])
      const kept = [0, 2].map((start) => segmentKey(dir, film, { start, end: start + 2 }))
      const files = readdirSync(join(dir, '.state/cache/render')).sort()
      expect(files).toEqual(expect.arrayContaining(kept.map((key) => `${key}.mp4`)))
      // 保留期设成 0:渲完即清空
      expect(pruneSegmentCache(dir, { keepDays: 0, now: Date.now() + 1_000 })).toHaveLength(files.length)
      expect(readdirSync(join(dir, '.state/cache/render'))).toEqual([])
      expect(existsSync(whole.out)).toBe(true)
      expect(statSync(whole.out).size).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 240_000)

  it('段里没有音轨;只改音量一段都不重渲,成片照样有声音', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-partial-sound-'))
    const page = (color: string) =>
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:${color}"><script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) { document.body.textContent = '${color} ' + t.toFixed(2) } };</script></body></html>`
    writeFileInProject(dir, 'shots/one.html', page('#c33'))
    writeFileInProject(dir, 'shots/two.html', page('#36c'))
    const samples = new Float32Array(4 * 44_100)
    for (let i = 0; i < samples.length; i++) samples[i] = Math.sin((2 * Math.PI * 440 * i) / 44_100) * 0.5
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'assets/tone.wav'), wavFromMono(samples))
    const doc = (volume: number): FilmDoc => ({
      width: 640,
      height: 360,
      lang: 'zh',
      css: '',
      tracks: [
        { clips: [clip('one', 'shots/one.html', 0, 2), clip('two', 'shots/two.html', 2, 2)] },
        { clips: [{ id: 'm', kind: 'audio' as const, src: 'assets/tone.wav', at: 0, start: 0, end: 4, volume, overrides: [], extra: {} }] },
      ],
    })
    try {
      writeFilm(dir, doc(0.6))
      const first = await renderFilmSmart(dir, { minSeconds: 0 })
      expect(first, first.log).toMatchObject({ code: 0, mode: 'segments', segments: 2, reused: 0, rendered: 2 })
      expect(first.log).toContain('音轨单独混了一次')
      expect((await probe(first.out)).streams.audio).toBeTruthy()
      // 段是无声的:声音只在成片里混一次
      for (const file of readdirSync(join(dir, '.state/cache/render')).filter((name) => name.endsWith('.mp4'))) {
        expect((await probe(join(dir, '.state/cache/render', file))).streams.audio, `${file} 不该有音轨`).toBeFalsy()
      }

      // 只改音量:画面一段都不重渲,声音重混一次,成片照样有声音
      writeFilm(dir, doc(0.25))
      const second = await renderFilmSmart(dir, { minSeconds: 0 })
      expect(second, second.log).toMatchObject({ code: 0, mode: 'segments', reused: 2, rendered: 0 })
      expect(second.log).toContain('音轨单独混了一次')
      expect((await probe(second.out)).streams.audio).toBeTruthy()
      expect(statSync(second.out).size).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 240_000)
})

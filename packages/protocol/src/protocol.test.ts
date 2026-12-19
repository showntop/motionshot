import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clipLength,
  createFilm,
  filmDuration,
  normalizeClip,
  parseFilm,
  readProject,
  serializeFilm,
  writeFileInProject,
  writeFilm,
  type FilmDoc,
  type Issue,
} from './index.js'

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"></head><body>
<script type="module">
window.film = { duration: 2, ready: Promise.resolve(), frame(t) { draw(t) } };
</script></body></html>`

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'motionshot-protocol-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function messages(issues: Issue[]): string[] {
  return issues.map((issue) => issue.message)
}

function makeProject(filmHtml: string, files: Record<string, string> = {}): string {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  writeFileSync(join(dir, 'film.html'), filmHtml)
  return dir
}

const TWO_SHOTS = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=640, height=360">
<style>.panel { border-radius: 16px; }</style>
</head>
<body>
<section>
  <iframe id="shot-one" src="shots/one.html#t=0,2" data-shot="one"></iframe>
</section>
<section>
  <iframe id="shot-two" src="shots/two.html#t=0,2" at="1.6" data-shot="two"
          overrides='[{"fade":[0.4,0]}]'></iframe>
</section>
<section id="sound">
  <audio id="vo-two" src="assets/two.wav#t=0,1.5" at="1.6" volume="0.9" data-shot="two"></audio>
</section>
</body>
</html>
`

describe('film.html 解析', () => {
  it('轨道、片段、#t= 片段、overrides 与视口都读出来', () => {
    const { doc, issues } = parseFilm(TWO_SHOTS)
    expect(issues).toEqual([])
    expect(doc).toMatchObject({ width: 640, height: 360, lang: 'zh', css: '.panel { border-radius: 16px; }' })
    expect(doc.tracks).toHaveLength(3)
    expect(doc.tracks[2]).toMatchObject({ id: 'sound', clips: [{ id: 'vo-two', kind: 'audio', shot: 'two', volume: 0.9 }] })
    const two = doc.tracks[1]!.clips[0]!
    expect(two).toMatchObject({
      kind: 'page',
      src: 'shots/two.html',
      at: 1.6,
      start: 0,
      end: 2,
      shot: 'two',
      overrides: [{ fade: [0.4, 0] }],
    })
  })

  it('缺少 id/src 的片段、坏 JSON 的 overrides 进 issues,不静默丢弃', () => {
    const html = `<html><body><section><iframe src="a.html"></iframe><iframe id="b" src="b.html" overrides="not json"></iframe></section></body></html>`
    const { doc, issues } = parseFilm(html)
    expect(doc.tracks[0]!.clips.map((clip) => clip.id)).toEqual(['b'])
    expect(messages(issues)).toEqual([
      '片段缺少 id 或 src(<iframe>)',
      'overrides 不是合法的 JSON 数组:b',
    ])
  })

  it('没有视口时默认 1920×1080', () => {
    const { doc } = parseFilm('<html><body></body></html>')
    expect(doc).toMatchObject({ width: 1920, height: 1080 })
  })

  it('speed 计入片段长度', () => {
    const { doc } = parseFilm('<html><body><section><video id="v" src="a.mp4#t=0,4" speed="2"></video></section></body></html>')
    expect(clipLength(doc.tracks[0]!.clips[0]!)).toBe(2)
  })

  it('成片时长取结束最晚的片段;时长未知时为 null', () => {
    const { doc } = parseFilm(TWO_SHOTS)
    expect(filmDuration(doc)).toBeCloseTo(3.6)
    const open = parseFilm('<html><body><section><audio id="a" src="x.mp3" at="1"></audio></section></body></html>').doc
    expect(filmDuration(open)).toBeNull()
    expect(filmDuration(createFilm())).toBe(0)
  })
})

describe('film.html 写回', () => {
  it('序列化 → 再解析得到同一份文档', () => {
    const { doc } = parseFilm(TWO_SHOTS)
    const again = parseFilm(serializeFilm(doc))
    expect(again.issues).toEqual([])
    expect(again.doc).toEqual(doc)
  })

  it("overrides 里的 ' < > 用 JSON 转义,经双引号属性原样往返", () => {
    const doc: FilmDoc = {
      ...createFilm(),
      tracks: [{ clips: [{ id: 'p', kind: 'page', src: 'p.html', at: 0, start: null, end: null, shot: undefined, overrides: [{ at: '#t', text: "don't <b>" }], extra: {} }] }],
    }
    const html = serializeFilm(doc)
    const { doc: parsed } = parseFilm(html)
    expect(parsed.tracks[0]!.clips[0]!.overrides).toEqual([{ at: '#t', text: "don't <b>" }])
    expect(html).toContain('overrides="[{&quot;at&quot;:&quot;#t&quot;,&quot;text&quot;:&quot;don\\u0027t \\u003cb\\u003e&quot;}]"')
  })

  it('volume 覆盖原样往返;写错的音量曲线进 issues', () => {
    const doc: FilmDoc = {
      ...createFilm(),
      tracks: [{ id: 'sound', clips: [{ id: 'music', kind: 'audio', src: 'assets/m.wav', at: 0, start: 0, end: 10, overrides: [{ volume: [[0, 1], [4, 0.4], [10, 1]] }], extra: {} }] }],
    }
    const html = serializeFilm(doc)
    const parsed = parseFilm(html)
    expect(parsed.issues).toEqual([])
    expect(parsed.doc.tracks[0]!.clips[0]!.overrides).toEqual([{ volume: [[0, 1], [4, 0.4], [10, 1]] }])

    const withVolume = (volume: unknown): string =>
      html.replace(/overrides="[^"]*"/, `overrides="${JSON.stringify([{ volume }]).replaceAll('"', '&quot;')}"`)
    const messages = (volume: unknown): string[] => parseFilm(withVolume(volume)).issues.map((issue) => issue.message)
    // 时间不递增、点不是 [秒, 音量]、超过 1000 个点
    expect(messages([[0, 1], [0, 0.5]]).join()).toContain('严格递增')
    expect(messages([[0, 1], [4, 0.4], [4, 1]]).join()).toContain('严格递增')
    expect(messages([[0, 'x']]).join()).toContain('[[秒, 音量]')
    expect(messages([[0, 1, 2]]).join()).toContain('[[秒, 音量]')
    expect(messages(Array.from({ length: 1001 }, (_, index) => [index / 10, 1])).join()).toContain('最多 1000 个')
  })

  it('时间保留三位小数,其余属性原样保留', () => {
    const { doc } = parseFilm(TWO_SHOTS)
    doc.tracks[1]!.clips[0]!.at = 1.23456
    expect(serializeFilm(doc)).toContain('at="1.235"')
    expect(serializeFilm(doc)).toContain('.panel { border-radius: 16px; }')
  })

  it('原子写入项目', () => {
    const doc = createFilm()
    writeFilm(dir, doc)
    expect(readFileSync(join(dir, 'film.html'), 'utf8')).toBe(serializeFilm(doc))
  })

  it('模型漏了 start/end 或 at:不把 undefined 写进文件,按不限;src 自带的 #t= 只留一个', () => {
    const doc: FilmDoc = {
      ...createFilm(),
      tracks: [
        {
          clips: [
            { id: 'a', kind: 'page', src: 'a.html', at: undefined as never, start: undefined as never, end: undefined as never, overrides: [], extra: {} },
            { id: 'b', kind: 'page', src: 'b.html#t=0,4.55', at: 1, start: undefined as never, end: undefined as never, overrides: [], extra: {} },
            { id: 'c', kind: 'iframe' as never, src: 'c.html', at: 0, start: 0, end: 2, overrides: [], extra: {} },
          ],
        },
      ],
    }
    const html = serializeFilm(doc)
    expect(html).not.toContain('undefined')
    expect(html).toContain('<iframe at="0" id="a" src="a.html"></iframe>')
    expect(html).toContain('src="b.html#t=0,4.55"')
    expect(parseFilm(html).doc.tracks[0]!.clips[1]).toMatchObject({ src: 'b.html', start: 0, end: 4.55 })
    // kind 写成标签名也按约定收好,序列化出来的仍是 <iframe>
    expect(html).toContain('<iframe at="0" id="c" src="c.html#t=0,2"></iframe>')
    expect(normalizeClip({ id: 'c', kind: 'img' as never, src: 'c.png', at: 0, start: null, end: null, overrides: [], extra: {} }).kind).toBe('image')
  })

  it('写坏的 #t=(不止一个、不是数字)报成错误,读出来不带 NaN', () => {
    const twice = parseFilm(TWO_SHOTS.replace('shots/one.html#t=0,2', 'shots/one.html#t=0,2#t=undefined,undefined'))
    expect(messages(twice.issues)).toEqual([expect.stringContaining('#t= 要写成')])
    expect(twice.doc.tracks[0]!.clips[0]).toMatchObject({ src: 'shots/one.html', start: 0, end: null })
    const words = parseFilm(TWO_SHOTS.replace('shots/one.html#t=0,2', 'shots/one.html#t=undefined,undefined'))
    expect(words.issues).toHaveLength(1)
    expect(words.doc.tracks[0]!.clips[0]).toMatchObject({ start: null, end: null })
  })
})

describe('项目约定校验', () => {
  it('合规项目没有 error', () => {
    const project = makeProject(TWO_SHOTS, { 'shots/one.html': PAGE, 'shots/two.html': PAGE, 'assets/two.wav': 'x' })
    const { issues } = readProject(project)
    expect(issues.filter((issue) => issue.level === 'error')).toEqual([])
  })

  it('引用的文件不存在', () => {
    const project = makeProject(TWO_SHOTS, { 'shots/one.html': PAGE, 'shots/two.html': PAGE })
    expect(messages(readProject(project).issues)).toContainEqual(expect.stringContaining('找不到文件:assets/two.wav'))
  })

  it('页面契约与外链不在写入处判:能不能画、引用了什么由渲染器加载过才算数', () => {
    const project = makeProject(TWO_SHOTS, {
      // 合法的属性写法,旧的静态正则会误拒;以及一个真的没有 window.film 的页面
      'shots/one.html': '<html><body><script>window.film = { duration: 2, frame: function (t) { draw(t) } };</script></body></html>',
      'shots/two.html': '<html><body>hi</body></html>',
      'assets/two.wav': 'x',
    })
    expect(readProject(project).issues.filter((issue) => issue.level === 'error')).toEqual([])
  })

  it('页面里的 // 注释不会被当成外部地址', () => {
    const page = PAGE.replace('draw(t)', 'draw(t) //没有空格的注释\n')
    const project = makeProject(TWO_SHOTS, { 'shots/one.html': page, 'shots/two.html': PAGE, 'assets/two.wav': 'x' })
    expect(readProject(project).issues.filter((issue) => issue.level === 'error')).toEqual([])
  })

  it('片段用到的时间超过页面 duration:只提醒,不拦写入', () => {
    const html = TWO_SHOTS.replace('src="shots/one.html#t=0,2"', 'src="shots/one.html#t=0,3"')
    const project = makeProject(html, { 'shots/one.html': PAGE, 'shots/two.html': PAGE, 'assets/two.wav': 'x' })
    const issues = readProject(project).issues
    expect(messages(issues)).toContain('片段 shot-one 用到 3s,超过页面时长 2s:shots/one.html')
    expect(issues.filter((issue) => issue.level === 'error')).toEqual([])
  })

  it('文件名必须全小写;状态目录不检查', () => {
    const project = makeProject(TWO_SHOTS, {
      'shots/one.html': PAGE,
      'shots/two.html': PAGE,
      'assets/two.wav': 'x',
      'assets/Photo.PNG': 'x',
      '.openfilm/cache/Look.png': 'x',
    })
    expect(messages(readProject(project).issues)).toEqual(['文件名必须全小写:assets/Photo.PNG'])
  })

  it('片子根上的成片与导出字幕不受全小写约束:产物名跟着片名走,中文与大小写都可以', () => {
    const project = makeProject(TWO_SHOTS, {
      'shots/one.html': PAGE,
      'shots/two.html': PAGE,
      'assets/two.wav': 'x',
      '41个sorry-AI数学暗战.mp4': 'x',
      'Trailer.MP4': 'x',
      '字幕.SRT': 'x',
      '字幕.vtt': 'x',
    })
    expect(readProject(project).issues.filter((issue) => issue.level === 'error')).toEqual([])
  })

  it('assets 下的素材仍要全小写:它们参与缓存键与跨平台路径,不是交付给用户看的产物', () => {
    const project = makeProject(TWO_SHOTS, {
      'shots/one.html': PAGE,
      'shots/two.html': PAGE,
      'assets/two.wav': 'x',
      'assets/VO.MP3': 'x',
      'assets/Sub.srt': 'x',
    })
    expect(messages(readProject(project).issues).sort()).toEqual(['文件名必须全小写:assets/Sub.srt', '文件名必须全小写:assets/VO.MP3'])
  })

  it('第三方库目录豁免全小写:包自带的 LICENSE 与字体不是项目文件', () => {
    const project = makeProject(TWO_SHOTS, {
      'shots/one.html': PAGE,
      'shots/two.html': PAGE,
      'assets/two.wav': 'x',
      'assets/lib/three/LICENSE': 'MIT',
      'assets/lib/katex/fonts/KaTeX_Main-Regular.woff2': 'font',
    })
    expect(readProject(project).issues.filter((issue) => issue.level === 'error')).toEqual([])
  })

  it('CSS 的 transition-duration 不算页面时长', () => {
    const page = `<!doctype html><html><head><style>.a{transition-duration:0.6s}.b{animation-duration:1.2s}</style></head><body>
<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script></body></html>`
    const project = makeProject(TWO_SHOTS, { 'shots/one.html': page, 'shots/two.html': PAGE, 'assets/two.wav': 'x' })
    expect(messages(readProject(project).issues)).not.toContainEqual(expect.stringContaining('超过页面时长'))
  })

  it('声音片段标了镜头但没有同 id 的画面片段', () => {
    const html = TWO_SHOTS.replace('data-shot="two"></audio>', 'data-shot="three"></audio>')
    const project = makeProject(html, { 'shots/one.html': PAGE, 'shots/two.html': PAGE, 'assets/two.wav': 'x' })
    expect(messages(readProject(project).issues)).toContainEqual(
      expect.stringContaining('声音片段 vo-two 标了镜头 three,但没有同 id 的画面片段'),
    )
  })

  it('不标镜头的声音和画面混在同一条轨道 → warning;单独放在音频轨道(如 sfx)不报', () => {
    // 和页面片段共用一条轨道:提醒
    const mixed = TWO_SHOTS.replace(
      '<iframe id="shot-one" src="shots/one.html#t=0,2" data-shot="one"></iframe>',
      '<iframe id="shot-one" src="shots/one.html#t=0,2" data-shot="one"></iframe>\n  <audio id="hit" src="assets/hit.wav#t=0,0.5" at="1"></audio>',
    )
    const mixedProject = makeProject(mixed, { 'shots/one.html': PAGE, 'shots/two.html': PAGE, 'assets/two.wav': 'x', 'assets/hit.wav': 'x' })
    const issues = readProject(mixedProject).issues
    expect(issues.map((issue) => issue.level)).toEqual(['warning'])
    // 配乐与音效各占一条音频轨道(避免同一轨道重叠):不报
    const separate = TWO_SHOTS.replace(
      '<section id="sound">\n  <audio id="vo-two" src="assets/two.wav#t=0,1.5" at="1.6" volume="0.9" data-shot="two"></audio>\n</section>',
      '<section id="sound">\n  <audio id="music" src="assets/music.wav#t=0,4" at="0"></audio>\n</section>\n<section id="sfx">\n  <audio id="hit" src="assets/hit.wav#t=0,0.5" at="1.6"></audio>\n</section>',
    )
    const separateProject = makeProject(separate, { 'shots/one.html': PAGE, 'shots/two.html': PAGE, 'assets/music.wav': 'x', 'assets/hit.wav': 'x' })
    expect(readProject(separateProject).issues).toEqual([])
  })

  it('淡入淡出超过片段长度、#t= 倒置、at 为负', () => {
    const html = TWO_SHOTS.replace('"fade":[0.4,0]', '"fade":[1.5,1.5]').replace('assets/two.wav#t=0,1.5', 'assets/two.wav#t=1.5,0').replace('at="1.6" volume', 'at="-1" volume')
    const project = makeProject(html, { 'shots/one.html': PAGE, 'shots/two.html': PAGE, 'assets/two.wav': 'x' })
    const issues = readProject(project).issues
    expect(issues.map((issue) => issue.message)).toEqual(
      expect.arrayContaining([
        '片段 vo-two 的 #t= 结束时间不大于开始时间',
        '片段 vo-two 的 at 不能为负',
        '片段 shot-two 的淡入淡出总长超过片段长度',
      ]),
    )
  })

  it('项目没有 film.html 时给出明确错误', () => {
    expect(() => readProject(dir)).toThrow('项目没有 film.html')
  })
})

describe('项目内写文件', () => {
  it('落在项目外或非小写路径被拒绝', () => {
    expect(() => writeFileInProject(dir, '../escape.html', 'x')).toThrow('路径落在项目外')
    expect(() => writeFileInProject(dir, 'Shots/One.html', 'x')).toThrow('全小写')
  })

  it('只查小写不够:怪字符与空格也在写入前拒掉,免得落下一个谁也不读的文件', () => {
    expect(() => writeFileInProject(dir, 'shot>01.html', 'x')).toThrow('不能用的字符')
    expect(() => writeFileInProject(dir, 'shots/my file.html', 'x')).toThrow('不能用的字符')
    // 片子根上的成片与字幕跟着片名走,不受这套字符约束
    expect(() => writeFileInProject(dir, '片名.srt', 'x')).not.toThrow()
    expect(() => writeFileInProject(dir, 'assets/lib/katex/KaTeX_Main.woff2', 'x')).not.toThrow()
  })

  it('自动建目录并写入', () => {
    const path = writeFileInProject(dir, 'shots/one.html', PAGE)
    expect(readFileSync(path, 'utf8')).toBe(PAGE)
  })
})

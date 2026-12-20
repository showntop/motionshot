import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { lemoStyleFrame, listReferences, readReference, styleCatalog, styleFrame, styleLibEntries, styleLibInfo } from './index.js'

let home = ''
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'motionshot-refs-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('参考注册表', () => {
  it('内置的方法与风格都在,能读出全文', () => {
    const refs = listReferences({ home, lemoLib: null })
    expect(refs.map((ref) => ref.id)).toEqual([
      'guide:director', 'guide:script', 'guide:storyboard', 'guide:technique', 'guide:audio', 'guide:pacing', 'guide:subtitle',
      'guide:style-keynote', 'guide:style-paper-notes', 'guide:style-blueprint-diagram', 'guide:style-chalkboard', 'guide:style-printmaking', 'guide:style-big-caption', 'guide:style-numbers', 'guide:style-documentary',
    ])
    expect(refs.filter((ref) => ref.kind === 'style')).toHaveLength(8)
    expect(readReference(refs, 'guide:technique').text).toContain('window.film')
    expect(readReference(refs, 'guide:audio').text).toContain('mix_audio')
    expect(() => readReference(refs, 'guide:nope')).toThrow('没有这份参考')
  })

  it('检索按 id、标题、描述与标签匹配', () => {
    const refs = (query: string) => listReferences({ home, lemoLib: null }, query).map((ref) => ref.id)
    expect(refs('手绘')).toEqual(['guide:style-paper-notes'])
    expect(refs('架构')).toEqual(['guide:style-blueprint-diagram'])
    expect(refs('字幕')).toEqual(['guide:subtitle', 'guide:style-big-caption'])
  })

  it('Lemo 只在本机存在时才提供;风格、范例讲解与范例源码只在检索时出现', () => {
    expect(listReferences({ home }).some((ref) => ref.source === 'pack:lemo')).toBe(false)
    const lib = join(home, 'lemo-opuscar')
    mkdirSync(join(lib, 'styles', 'neon-tubes', 'demo', 'tools'), { recursive: true })
    writeFileSync(join(lib, 'AGENTS.md'), '# agents')
    writeFileSync(join(lib, 'DIRECTOR.md'), '# director')
    writeFileSync(join(lib, 'styles', 'neon-tubes', 'STYLE.md'), '# neon')
    writeFileSync(join(lib, 'styles', 'neon-tubes', 'DEMO.md'), '# demo 讲解')
    writeFileSync(join(lib, 'styles', 'neon-tubes', 'style.json'), JSON.stringify({ cn: '霓虹灯管', en: 'Neon Tubes', uses: ['Developer tools'], aka: ['霓虹'] }))
    writeFileSync(join(lib, 'styles', 'neon-tubes', 'demo', 'main.js'), 'const a = 1')
    writeFileSync(join(lib, 'styles', 'neon-tubes', 'demo', 'poster.jpg'), 'binary')
    writeFileSync(join(lib, 'styles', 'neon-tubes', 'demo', '.hidden'), 'x')

    // 不带检索词:只有常驻的方法文档
    expect(listReferences({ home }).filter((ref) => ref.source === 'pack:lemo').map((ref) => ref.id)).toEqual(['guide:lemo-agents', 'guide:lemo-director'])
    // 带上检索词:风格、范例讲解、范例源码都出现
    const found = listReferences({ home }, 'neon')
    expect(found.map((ref) => ref.id)).toEqual(['guide:lemo-style-neon-tubes', 'guide:lemo-demo-neon-tubes', 'example:lemo-neon-tubes'])
    // 标签也能命中:用途与别名来自 style.json
    expect(listReferences({ home }, 'Developer tools').map((ref) => ref.id)).toContain('guide:lemo-style-neon-tubes')
    expect(listReferences({ home }, '霓虹').map((ref) => ref.id)).toContain('example:lemo-neon-tubes')

    expect(readReference(found, 'guide:lemo-style-neon-tubes').text).toBe('# neon')
    expect(readReference(found, 'guide:lemo-demo-neon-tubes').text).toBe('# demo 讲解')

    // 范例源码:先列文件(只列文本、不列隐藏与二进制),再读单个文件,并带上契约差异说明
    const listed = readReference(found, 'example:lemo-neon-tubes')
    expect(listed.files).toEqual(['main.js'])
    expect(listed.note).toContain('window.render(t)')
    const file = readReference(found, 'example:lemo-neon-tubes', 'main.js')
    expect(file.text).toBe('const a = 1')
    expect(file.note).toContain('window.film')
    expect(() => readReference(found, 'example:lemo-neon-tubes', '../STYLE.md')).toThrow('之外')
    expect(() => readReference(found, 'example:lemo-neon-tubes', '.hidden')).toThrow('隐藏')
    expect(() => readReference(found, 'example:lemo-neon-tubes', 'poster.jpg')).toThrow('二进制')
    expect(() => readReference(found, 'example:lemo-neon-tubes', 'nope.js')).toThrow('没有')
  })

  it('脚手架目录与超限文件不进参考:检索不到、列表里也不列', () => {
    const lib = join(home, 'lemo-opuscar')
    mkdirSync(join(lib, 'styles', '_template', 'demo'), { recursive: true })
    mkdirSync(join(lib, 'styles', 'neon-tubes', 'demo'), { recursive: true })
    writeFileSync(join(lib, 'AGENTS.md'), '# agents')
    // 脚手架:占位的 style.json 与模板文案,标签也是占位的
    writeFileSync(join(lib, 'styles', '_template', 'STYLE.md'), '# 模板')
    writeFileSync(join(lib, 'styles', '_template', 'DEMO.md'), '# 模板讲解')
    writeFileSync(join(lib, 'styles', '_template', 'style.json'), JSON.stringify({ cn: '我的风格', en: 'My Style', uses: ['Use one', 'Use two'] }))
    writeFileSync(join(lib, 'styles', '_template', 'demo', 'main.js'), 'x')
    writeFileSync(join(lib, 'styles', 'neon-tubes', 'STYLE.md'), '# neon')
    writeFileSync(join(lib, 'styles', 'neon-tubes', 'style.json'), JSON.stringify({ cn: '霓虹灯管', en: 'Neon Tubes', uses: ['Developer tools'] }))
    writeFileSync(join(lib, 'styles', 'neon-tubes', 'demo', 'main.js'), 'const a = 1')
    // 超限文件:列出来也读不了,不该让模型白试一次
    writeFileSync(join(lib, 'styles', 'neon-tubes', 'demo', 'huge.json'), 'x'.repeat(200_001))

    // 占位标签检索不到脚手架
    expect(listReferences({ home }, 'Use one')).toEqual([])
    expect(listReferences({ home }, '_template')).toEqual([])
    expect(listReferences({ home }, 'neon').map((ref) => ref.id)).toEqual(['guide:lemo-style-neon-tubes', 'example:lemo-neon-tubes'])

    const found = listReferences({ home }, 'neon')
    expect(readReference(found, 'example:lemo-neon-tubes').files).toEqual(['main.js'])
    expect(() => readReference(found, 'example:lemo-neon-tubes', 'huge.json')).toThrow('太大')
  })

  it('外部风格的成片画面:优先干净帧,其次封面;编出来的 id 与包外的文件都取不到', () => {
    const lib = join(home, 'lemo-opuscar')
    const dir = join(lib, 'styles', 'neon-tubes')
    mkdirSync(join(dir, 'demo', 'stills'), { recursive: true })
    writeFileSync(join(dir, 'STYLE.md'), '# neon')
    writeFileSync(join(dir, 'poster.jpg'), 'cover')
    // 包根上放一张同名文件:只能取 styles/<slug>/ 里的
    writeFileSync(join(lib, 'styleframe.jpg'), 'outside')

    expect(lemoStyleFrame('guide:lemo-style-neon-tubes', { home })).toMatchObject({ slug: 'neon-tubes', path: join(dir, 'poster.jpg') })
    writeFileSync(join(dir, 'demo', 'stills', 'styleframe.jpg'), 'frame')
    expect(lemoStyleFrame('guide:lemo-style-neon-tubes', { home })?.path).toBe(join(dir, 'demo/stills/styleframe.jpg'))

    // 不是包里的风格 id、没有这份风格、没装包:都当作没有图
    expect(lemoStyleFrame('guide:style-keynote', { home })).toBeNull()
    expect(lemoStyleFrame('guide:lemo-style-nope', { home })).toBeNull()
    expect(lemoStyleFrame('guide:lemo-style-../neon-tubes', { home })).toBeNull()
    expect(lemoStyleFrame('guide:lemo-style-neon-tubes', { home, lemoLib: null })).toBeNull()
  })

  it('参考风格目录:内置 8 套带文档色板,Lemo 风格带中文说明、分类与真实画面', () => {
    const none = styleCatalog({ home, lemoLib: null })
    expect(none).toHaveLength(8)
    expect(none.every((item) => item.source === 'builtin' && !item.frame)).toBe(true)
    expect(none.find((item) => item.id === 'guide:style-keynote')).toMatchObject({ title: '暗色科技发布', palette: expect.arrayContaining(['#05070d', '#f0c96b']), tags: expect.arrayContaining(['暗色']) })
    // 文档里没写底色色值的,补一个中性深底,别让强调色被当成底色
    expect(none.find((item) => item.id === 'guide:style-big-caption')?.palette[0]).toBe('#141412')

    const lib = join(home, 'lemo-opuscar')
    const dir = join(lib, 'styles', 'neon-tubes')
    mkdirSync(join(dir, 'demo', 'stills'), { recursive: true })
    writeFileSync(join(dir, 'style.json'), JSON.stringify({ cn: '霓虹管', en: 'Neon Tubes', category_cn: '都市夜景', line_cn: '霓虹下的城市切片。', uses: ['City', 'Night'], aka: ['霓虹'] }))
    writeFileSync(join(dir, 'STYLE.md'), '# neon\n颜色: `#0b1020` `#ff2e88`')
    writeFileSync(join(dir, 'demo', 'stills', 'styleframe.jpg'), 'frame')
    // 脚手架与没有 STYLE.md 的目录都不是风格
    mkdirSync(join(lib, 'styles', '_template'), { recursive: true })
    writeFileSync(join(lib, 'styles', '_template', 'STYLE.md'), '# template')
    mkdirSync(join(lib, 'styles', 'empty'), { recursive: true })

    const catalog = styleCatalog({ home })
    const lemo = catalog.filter((item) => item.source === 'lemo')
    expect(lemo).toHaveLength(1)
    expect(lemo[0]).toMatchObject({ id: 'guide:lemo-style-neon-tubes', title: '霓虹管', subtitle: 'Neon Tubes', summary: '霓虹下的城市切片。', category: '都市夜景', palette: ['#0b1020', '#ff2e88'], frame: true })
    expect(lemo[0]?.tags).toEqual(expect.arrayContaining(['霓虹']))
  })

  it('案例是范例工程;有策划的案例还带一份范例讲解', () => {
    const cases = join(home, 'cases')
    mkdirSync(join(cases, 'demo-case', 'film'), { recursive: true })
    writeFileSync(join(cases, 'demo-case', 'case.json'), JSON.stringify({ title: '示例案例', description: '一句话', say: '做一支…', tags: ['知识'], style: '蓝图' }))
    writeFileSync(join(cases, 'demo-case', 'film', 'treatment.md'), '# 策划')
    const refs = listReferences({ home, lemoLib: null, casesDir: cases }, '示例案例')
    expect(refs.map((ref) => ref.id)).toEqual(['example:case-demo-case', 'guide:case-demo-case'])
    expect(readReference(refs, 'guide:case-demo-case').text).toBe('# 策划')
    expect(readReference(refs, 'example:case-demo-case').files).toEqual(['case.json', 'film/treatment.md'])
  })

  it('片子自带指南按文件名列出', () => {
    const film = join(home, 'film')
    mkdirSync(join(film, '.state', 'guides'), { recursive: true })
    writeFileSync(join(film, '.state', 'guides', 'my-style.md'), '# mine')
    const refs = listReferences({ home, lemoLib: null, filmDir: film })
    expect(refs.at(-1)).toMatchObject({ id: 'guide:film-my-style', source: 'film', kind: 'method' })
    expect(readReference(refs, 'guide:film-my-style').text).toBe('# mine')
  })
})

describe('库级风格库', () => {
  it('定稿条目以 guide:style-<id> 与 example:style-<id> 注册:默认隐藏,检索得到;草稿与归档不列', () => {
    const stylesDir = join(home, 'styles')
    const entry = join(stylesDir, 'ink-night')
    mkdirSync(entry, { recursive: true })
    writeFileSync(join(entry, 'style.json'), JSON.stringify({ id: 'ink-night', title: '墨夜', summary: '近黑底、暖白衬线、极慢推近', version: 1, palette: ['#0b0d12', '#e8e2d4'], motion: '极慢推近', keywords: ['暗色', '衬线'] }))
    writeFileSync(join(entry, 'guide.md'), '# 墨夜\n近黑底。')
    writeFileSync(join(entry, 'preview.png'), 'png')
    writeFileSync(join(entry, 'example.html'), '<script>window.film={duration:1,ready:Promise.resolve(),frame(){}}</script>')
    // 草稿与归档:不是参考
    mkdirSync(join(stylesDir, 'wip'), { recursive: true })
    writeFileSync(join(stylesDir, 'wip', 'example.html'), 'wip')
    mkdirSync(join(stylesDir, 'old'), { recursive: true })
    writeFileSync(join(stylesDir, 'old', 'style.json'), JSON.stringify({ id: 'old', title: '旧风格', version: 1, archived: { at: '2026-01-01', reason: '过时' } }))
    writeFileSync(join(stylesDir, 'old', 'guide.md'), 'old')

    const options = { home, lemoLib: null, stylesDir }
    // 不带检索词不列(数量会多)
    expect(listReferences(options).some((ref) => ref.source === 'style-lib')).toBe(false)
    expect(listReferences(options, '墨夜').map((ref) => ref.id)).toEqual(['guide:style-ink-night', 'example:style-ink-night'])
    expect(listReferences(options, '暗色').filter((ref) => ref.source === 'style-lib').map((ref) => ref.id)).toEqual(['guide:style-ink-night', 'example:style-ink-night'])
    expect(listReferences(options, 'wip')).toEqual([])
    expect(listReferences(options, '旧风格')).toEqual([])

    const found = listReferences(options, '墨夜')
    expect(readReference(found, 'guide:style-ink-night').text).toContain('# 墨夜')
    expect(readReference(found, 'example:style-ink-night').files).toEqual(expect.arrayContaining(['example.html', 'style.json', 'guide.md']))
    expect(styleLibInfo(options)).toEqual({ count: 1 })
    expect(styleLibEntries(stylesDir).map((item) => [item.id, item.draft, item.preview])).toEqual([
      ['ink-night', false, true],
      ['old', false, false],
      ['wip', true, false],
    ])
  })

  it('styleFrame 优先给风格库条目的 preview.png;不存在的 id 与越界路径取不到', () => {
    const stylesDir = join(home, 'styles')
    mkdirSync(join(stylesDir, 'ink-night'), { recursive: true })
    writeFileSync(join(stylesDir, 'ink-night', 'preview.png'), 'png')
    writeFileSync(join(stylesDir, 'ink-night', 'style.json'), JSON.stringify({ title: '墨夜' }))
    const found = styleFrame('guide:style-ink-night', { home, lemoLib: null, stylesDir })
    expect(found?.slug).toBe('ink-night')
    expect(found?.path).toBe(join(stylesDir, 'ink-night', 'preview.png'))
    expect(styleFrame('guide:style-nope', { home, lemoLib: null, stylesDir })).toBeNull()
    expect(styleFrame('guide:style-..%2Fetc', { home, lemoLib: null, stylesDir })).toBeNull()
    expect(styleFrame('guide:lemo-style-nope', { home, lemoLib: null, stylesDir })).toBeNull()
  })
})

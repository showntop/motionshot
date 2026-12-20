import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCapabilities } from '@motionshot/capabilities'
import { FilmWorkspace } from './film-workspace.js'
import { executeTool, styleScopeTools, toolNames, type ToolDefinition } from './tools/index.js'
import { libraryStore, openDatabase, openSqlite, workspaceRecord } from '@motionshot/store'

const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
const PAGE = '<!doctype html><script>window.film={duration:4,ready:Promise.resolve(),frame(t){}}</script>'

let base = ''
let root = ''
let stylesDir = ''
let workspace: FilmWorkspace
const ctx = () => ({
  workspace,
  scope: 'styles' as const,
  capabilities: createCapabilities({ env: {}, fetchImpl }),
  references: { lemoLib: null, stylesDir, filmDir: stylesDir },
})
const run = (name: string, args: unknown = {}) => executeTool(name, args, ctx(), styleScopeTools)

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'motionshot-styles-'))
  root = join(base, '.motionshot')
  stylesDir = join(root, 'styles')
  mkdirSync(stylesDir, { recursive: true })
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const row = library.createWorkspace({ slug: 'styles' })
  workspace = new FilmWorkspace(stylesDir, workspaceRecord(database.driver, row.id))
})
afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('风格库层的工具', () => {
  it('只给风格库层用的工具:普通片子的全部工具里没有风格库的写工具', async () => {
    expect(styleScopeTools.map((tool) => tool.name).sort()).toEqual([
      'ask_user', 'list_references', 'list_styles', 'log_decision', 'read_reference', 'read_style', 'render_style_preview', 'save_style', 'write_style_file',
    ])
    expect(toolNames).not.toContain('save_style')
    expect(toolNames).not.toContain('write_style_file')
    expect((await run('render_film')).result.ok).toBe(false)
  })

  it('从零写一条并定稿:字段校验、默认风格板、真实预览保留、检索立刻找得到、再保存发新版本并快照旧版', async () => {
    expect((await run('list_styles')).result.styles).toEqual([])
    // 路径护栏:不能直接写管理的文件、隐藏路径与保留目录
    expect((await run('write_style_file', { file: 'ink-night/style.json', content: '{}' })).result.ok).toBe(false)
    expect((await run('write_style_file', { file: 'ink-night/.hidden.js', content: 'x' })).result.ok).toBe(false)
    expect((await run('write_style_file', { file: 'ink-night/history/a.js', content: 'x' })).result.ok).toBe(false)
    expect((await run('write_style_file', { file: '../escape.html', content: 'x' })).result.ok).toBe(false)

    const written = await run('write_style_file', { file: 'ink-night/example.html', content: PAGE })
    expect(written.result.ok, JSON.stringify(written.result)).toBe(true)
    expect(readFileSync(join(stylesDir, 'ink-night/example.html'), 'utf8')).toBe(PAGE)

    // 预置一张比页面新的预览图:定稿时不重新起浏览器渲染(真实渲染另走 render_style_preview)
    const preview = join(stylesDir, 'ink-night/preview.png')
    writeFileSync(preview, 'png')
    const later = new Date(Date.now() + 5000)
    utimesSync(preview, later, later)

    const bad = await run('save_style', { title: '墨夜', summary: '近黑底、暖白衬线', palette: ['nope', '#fff'], type: { display: 'Noto Serif SC', body: 'Noto Sans SC' }, motion: '极慢推近' })
    expect(bad.result.ok).toBe(false)
    expect(existsSync(join(stylesDir, 'ink-night/style.json'))).toBe(false)

    const saved = await run('save_style', {
      id: 'ink-night',
      title: '墨夜',
      summary: '近黑底、暖白衬线、一束侧光、极慢推近',
      palette: ['#0b0d12', '#e8e2d4', '#c2472d'],
      type: { display: 'Noto Serif SC', body: 'Noto Sans SC', mono: 'JetBrains Mono' },
      motion: '极慢推近;转场只用叠化',
      keywords: ['暗色', '衬线', '慢'],
      guide: '# 墨夜\n\n近黑底、暖白衬线、极慢推近。',
      voice: { tone: '冷静、句子短' },
    })
    expect(saved.result.ok, JSON.stringify(saved.result)).toBe(true)
    expect(saved.result).toMatchObject({ id: 'ink-night', version: 1, previous: null, rendered: false })
    const meta = JSON.parse(readFileSync(join(stylesDir, 'ink-night/style.json'), 'utf8')) as Record<string, any>
    expect(meta).toMatchObject({ id: 'ink-night', title: '墨夜', version: 1, archived: null, palette: ['#0b0d12', '#e8e2d4', '#c2472d'] })
    expect(meta.revisions).toHaveLength(1)
    expect(readFileSync(join(stylesDir, 'ink-night/guide.md'), 'utf8')).toContain('# 墨夜')
    expect(JSON.parse(readFileSync(join(stylesDir, 'ink-night/credits.json'), 'utf8'))).toEqual([])

    // 落盘即注册:别的片子检索得到、读得到
    const refs = await run('list_references', { query: '墨夜' })
    expect((refs.result.references as Array<{ id: string }>).map((ref) => ref.id)).toEqual(['guide:style-ink-night', 'example:style-ink-night'])
    expect((await run('read_reference', { ref: 'guide:style-ink-night' })).result.text).toContain('近黑底')
    const read = await run('read_style', { id: 'ink-night' })
    expect(read.result.style).toMatchObject({ title: '墨夜', version: 1, motion: '极慢推近;转场只用叠化' })
    expect((read.result.files as string[])).toContain('example.html')

    // 再保存:版本 +1,旧版硬链接进 history/1/,revisions 只追加
    const second = await run('save_style', {
      id: 'ink-night',
      title: '墨夜',
      summary: '近黑底、暖白衬线、一束侧光、极慢推近(改)',
      palette: ['#0b0d12', '#e8e2d4', '#c2472d'],
      type: { display: 'Noto Serif SC', body: 'Noto Sans SC' },
      motion: '极慢推近;转场只用叠化',
      note: '调暗了一点',
    })
    expect(second.result.ok, JSON.stringify(second.result)).toBe(true)
    expect(second.result).toMatchObject({ id: 'ink-night', version: 2, previous: 1, rendered: false })
    const listed = await run('list_styles')
    expect((listed.result.styles as Array<Record<string, unknown>>)[0]).toMatchObject({ id: 'ink-night', version: 2, draft: false })
    const first = JSON.parse(readFileSync(join(stylesDir, 'ink-night/history/1/style.json'), 'utf8')) as Record<string, any>
    expect(first.version).toBe(1)
    expect(existsSync(join(stylesDir, 'ink-night/history/1/example.html'))).toBe(true)
    const latest = JSON.parse(readFileSync(join(stylesDir, 'ink-night/style.json'), 'utf8')) as Record<string, any>
    expect(latest.revisions.map((item: { version: number }) => item.version)).toEqual([1, 2])
    expect(latest.revisions[1].note).toBe('调暗了一点')
  })

  it('render_style_preview 真实渲染条目里的 example.html 并写回 preview.png', async () => {
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#0b0d12}</style></head><body><canvas id="c"></canvas><script>
var c=document.getElementById('c'),x=c.getContext('2d')
window.film={duration:4,ready:Promise.resolve(),frame:function(t){c.width=innerWidth;c.height=innerHeight;x.fillStyle='#0b0d12';x.fillRect(0,0,c.width,c.height);x.fillStyle='#e8e2d4';x.fillRect(60+t*20,80,300,40);x.font='48px serif';x.fillText('墨夜',60,180)}}
</script></body></html>`
    expect((await run('write_style_file', { file: 'board/example.html', content: html })).result.ok).toBe(true)
    const rendered = await run('render_style_preview', { id: 'board', ts: [1] })
    expect(rendered.result.ok, JSON.stringify(rendered.result)).toBe(true)
    expect(rendered.result.preview).toBe('board/preview.png')
    expect(rendered.images).toHaveLength(1)
    expect(statSync(join(stylesDir, 'board/preview.png')).size).toBeGreaterThan(100)
  }, 120_000)

  it('缺 example.html 时定稿自动写一张默认风格板并真实渲染;重名新建自动换名', async () => {
    // 没有 example.html 与 preview:定稿会生成默认风格板并尝试真实渲染;用无浏览器的临时环境里这里只验证默认页与重名规则
    const dir = join(stylesDir, 'aurora')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'example.html'), PAGE)
    const preview = join(dir, 'preview.png')
    writeFileSync(preview, 'png')
    const later = new Date(Date.now() + 5000)
    utimesSync(preview, later, later)
    const saved = await run('save_style', { id: 'aurora', title: 'Aurora', summary: '冷色极简', palette: ['#07101f', '#eaf4ff'], type: { display: 'Inter', body: 'Inter' }, motion: '慢推' })
    expect(saved.result.ok).toBe(true)
    expect(saved.result.id).toBe('aurora')
    // 同名再新建不带 id:换名,不覆盖已有条目
    const again = await run('save_style', { title: 'Aurora', summary: '另一套', palette: ['#000', '#fff'], type: { display: 'A', body: 'B' }, motion: '快切' })
    expect(again.result.ok).toBe(true)
    expect(again.result.id).toBe('aurora-2')
    // aurora-2 没有 example.html:自动生成默认风格板,并真实渲染出 preview.png
    expect(existsSync(join(stylesDir, 'aurora-2/example.html'))).toBe(true)
    expect(readFileSync(join(stylesDir, 'aurora-2/example.html'), 'utf8')).toContain('window.film')
    expect(again.result.rendered).toBe(true)
    expect(statSync(join(stylesDir, 'aurora-2/preview.png')).size).toBeGreaterThan(100)
  })
})

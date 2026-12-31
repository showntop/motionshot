import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCapabilities } from '@motionshot/capabilities'
import { libraryRoot, writeFilmMeta } from '@motionshot/protocol'
import { ScriptedLLM, toolCall, FilmWorkspace, type LLM, type LLMMessage, type LLMRequest } from '@motionshot/agent'
import { filmRecord, libraryService, openLibraryDatabase } from '@motionshot/store'
import { ffmpegPath } from '@motionshot/review'
import { SETTING_KEYS } from './settings.js'
import { slug, startStudioServer, trustedHost, trustedOrigin, uniqueName } from './server.js'

/**
 * 测试的临时目录基址:MOTIONSHOT_TEST_TMP 优先;缺省建在仓库目录下。
 * 基线里有 5 条测试写 `/tmp/…/.motionshot/.env` 被沙箱拦下——库根要落 `.env`,
 * 而项目目录总是可写的,所以不依赖系统 /tmp。仓库建不了(只读挂载之类)再退回 tmpdir()。
 */
function testTempBase(): string {
  const asked = process.env.MOTIONSHOT_TEST_TMP?.trim()
  if (asked) return asked
  try {
    const base = join(process.cwd(), '.test-tmp')
    mkdirSync(base, { recursive: true })
    return base
  } catch {
    return tmpdir()
  }
}

const FILM = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="shot-one" src="shots/one.html#t=0,2" data-shot="one"></iframe></section>
</body></html>`
const PAGE = '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>'
const VOICE_FILM = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="shot-one" src="shots/one.html#t=0,2" data-shot="one"></iframe></section>
<section id="voice"><audio at="0.5" data-shot="one" id="voice-01" src="assets/a.mp3#t=0,1.2"></audio></section>
</body></html>`
const TWO_VOICE_FILM = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=640, height=360"></head><body>
<section>
<iframe id="shot-one" src="shots/one.html#t=0,4" data-shot="one"></iframe>
<iframe at="4" id="shot-two" src="shots/one.html#t=0,4" data-shot="two"></iframe>
</section>
<section id="voice">
<audio at="0" data-shot="one" id="voice-01" src="assets/a.mp3#t=0,2"></audio>
<audio at="4" data-shot="two" id="voice-02" src="assets/b.mp3#t=0,2"></audio>
</section>
</body></html>`
/** 画面写了起止,两段旁白没写:整片时长算不出来 */
const OPEN_CLIP_FILM = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="shot-one" src="shots/one.html#t=0,4" data-shot="one"></iframe></section>
<section id="voice">
<audio at="0" data-shot="one" id="voice-01" src="assets/a.mp3"></audio>
<audio at="1" data-shot="one" id="voice-02" src="assets/b.mp3"></audio>
</section>
</body></html>`

const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
type Studio = Awaited<ReturnType<typeof startStudioServer>>
/** 用户给的库根目录;库在它之下的 .motionshot/ */
let rootDir = ''
/** 库根:下面断言里的路径都相对它 */
let root = ''
let studio: Studio
let base = ''
const open = (options: Record<string, unknown> = {}) => startStudioServer({ rootDir, port: 0, capabilities: createCapabilities({ env: {}, fetchImpl }), ...options })

beforeEach(async () => {
  rootDir = mkdtempSync(join(testTempBase(), 'motionshot-studio-'))
  root = libraryRoot(rootDir)
  studio = await open()
  base = `http://127.0.0.1:${studio.url.split(':').pop()}`
})
afterEach(async () => {
  await studio.close()
  rmSync(rootDir, { recursive: true, force: true })
})

const get = (path: string): Promise<Record<string, any>> => fetch(base + path).then((res) => res.json() as Promise<Record<string, any>>)
const post = (path: string, body: unknown): Promise<Record<string, any>> =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((res) => res.json() as Promise<Record<string, any>>)
const patch = (path: string, body: unknown): Promise<Record<string, any>> =>
  fetch(base + path, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((res) => res.json() as Promise<Record<string, any>>)

/** 发一轮并读完事件流,返回每一条事件 */
async function round(path: string, body: unknown): Promise<Array<Record<string, any>>> {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  expect(res.headers.get('content-type')).toContain('text/event-stream')
  const text = await res.text()
  return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
}

function makeFilm(dir: string): void {
  mkdirSync(join(dir, 'shots'), { recursive: true })
  writeFileSync(join(dir, 'film.html'), FILM)
  writeFileSync(join(dir, 'shots/one.html'), PAGE)
}

/**
 * 往服务端自己的库里给这部片子记东西:素材索引与渲染记录都在库里,不在片子里的文件。
 * 用完就关掉这条连接,不留一个占着库文件的句柄。
 */
function withFilmRecord<T>(workspace: string, film: string, dir: string, run: (ws: FilmWorkspace) => T): T {
  const database = openLibraryDatabase(root)
  try {
    const found = libraryService(root, database.driver).findFilm(workspace, film)
    if (!found) throw new Error(`库里没有这部片子:${workspace}/${film}`)
    return run(new FilmWorkspace(dir, filmRecord(database.driver, found.film.id)))
  } finally {
    database.close()
  }
}

describe('工作台:两级库', () => {
  it('文件夹名从标题取,重名顺延', () => {
    expect(slug('Brand X', 'x')).toBe('brand-x')
    // 中文标题转成无声调拼音,不再一律退回 untitled
    expect(slug('品牌', 'untitled')).toBe('pin-pai')
    expect(slug('世界是一行代码', 'film')).toBe('shi-jie-shi-yi-hang-dai-ma')
    // 取不出名字的仍然退回 fallback
    expect(slug('!!!', 'untitled')).toBe('untitled')
    expect(slug('', 'untitled')).toBe('untitled')
    expect(uniqueName(new Set(['main']), 'main')).toBe('main-2')
    expect(uniqueName(new Set(['teaser', 'teaser-2']), 'teaser')).toBe('teaser-3')
  })

  it('建工作区默认不带片子;要片子就显式加;页面、列表、状态都从磁盘读', async () => {
    const page = await fetch(base).then((res) => res.text())
    expect(page).toContain('Motionshot Studio')
    // 默认只建工作区:先聊清楚共同约束,再加片子
    expect(await post('/api/workspaces', { title: 'Demo', description: '一份描述' })).toEqual({ name: 'demo' })
    expect(await post('/api/workspaces', { title: 'DEMO' })).toEqual({ error: '已经有这个名字的工作区:demo' })
    expect(existsSync(join(root, 'demo/main/film.html'))).toBe(false)
    expect((await get('/api/workspaces/demo')).films).toEqual([])
    // 显式要一部片子(或之后用 /films 加)才带 main
    expect(await post('/api/workspaces', { title: 'WithFilm', film: true })).toEqual({ name: 'withfilm', film: 'main' })
    expect(existsSync(join(root, 'withfilm/main/film.html'))).toBe(true)
    const library = await get('/api/library')
    expect(library.workspaces.map((workspace: Record<string, any>) => [workspace.name, workspace.title, workspace.description, workspace.films.length])).toEqual([
      ['demo', 'Demo', '一份描述', 0],
      ['withfilm', 'WithFilm', null, 1],
    ])
    expect(library.llm).toBe(false)
    const state = await get('/api/workspaces/withfilm/films/main')
    expect(state.film.tracks).toEqual([])
    expect(state.title).toBe('WithFilm')
    expect(state.out).toBeNull()
    expect(state.steps.treatment).toBe(false)
    expect((await fetch(`${base}/api/workspaces/nope/films/main`)).status).toBe(404)
  })

  it('从本机目录导入影片:普通文件夹只导内容;带 state.json 的导出包连门禁一起导', async () => {
    // 普通片子文件夹(没有 state.json):按目录名新建工作区,片子叫 main
    const src = join(rootDir, 'import-src', 'my-film')
    makeFilm(src)
    expect(await post('/api/import', { path: src })).toEqual({ workspace: 'my-film', film: 'main', withState: false })
    expect(existsSync(join(root, 'my-film/main/film.html'))).toBe(true)
    expect((await get('/api/library')).workspaces.find((workspace: Record<string, any>) => workspace.name === 'my-film')).toMatchObject({
      title: 'my-film',
      films: [{ name: 'main', title: 'my-film', status: 'empty' }],
    })
    expect((await get('/api/workspaces/my-film/films/main')).title).toBe('my-film')
    // 导不进去的目录:400 带说明,库里不多东西
    expect(await post('/api/import', { path: join(rootDir, 'nope') })).toEqual({ error: expect.stringContaining('不存在') })
    expect(await post('/api/import', { path: rootDir })).toEqual({ error: expect.stringContaining('film.html') })
    // 放进已有工作区、指定片名:重名顺延,不覆盖
    await post('/api/workspaces', { title: 'brand', film: true })
    expect(await post('/api/import', { path: src, workspace: 'brand', name: 'main' })).toEqual({ workspace: 'brand', film: 'main-2', withState: false })

    // 带 state.json 的导出包:门禁跟着过来
    const pack = join(rootDir, 'pack')
    const database = openLibraryDatabase(root)
    try {
      const service = libraryService(root, database.driver)
      const found = service.findFilm('brand', 'main')
      if (!found) throw new Error('库里没有 brand/main')
      service.decisions.approve(found.film.id, 'look', { summary: '关键帧确认' })
      service.exportFilm({ workspace: 'brand', film: 'main', target: pack })
    } finally {
      database.close()
    }
    expect(await post('/api/import', { path: pack })).toEqual({ workspace: 'brand', film: 'main-3', withState: true })
    expect((await get('/api/workspaces/brand/films/main-3')).checkpoints.look).toMatchObject({ approved: true, summary: '关键帧确认' })
  })

  it('导入选目录:列子目录,像片子的排前面;打不开的目录报错', async () => {
    const pick = join(rootDir, 'pick')
    mkdirSync(join(pick, 'zeta'), { recursive: true })
    mkdirSync(join(pick, 'alpha'), { recursive: true })
    makeFilm(join(pick, 'my-film'))
    writeFileSync(join(pick, 'loose.txt'), 'x')
    const listing = await get(`/api/fs?path=${encodeURIComponent(pick)}`)
    expect(listing.path).toBe(pick)
    expect(listing.parent).toBe(rootDir)
    expect(listing.film).toBe(false)
    expect(listing.total).toBe(3)
    expect(listing.dirs.map((item: Record<string, any>) => [item.name, item.film])).toEqual([
      ['my-film', true],
      ['alpha', false],
      ['zeta', false],
    ])
    expect(listing.dirs[0].path).toBe(join(pick, 'my-film'))
    expect((await get(`/api/fs?path=${encodeURIComponent(join(pick, 'my-film'))}`)).film).toBe(true)
    expect(await get(`/api/fs?path=${encodeURIComponent(join(pick, 'nope'))}`)).toEqual({ error: expect.stringContaining('打不开') })
  })

  it('状态里带按实物算的制作进度:方案、镜头页、时间线、成片与交付件', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    makeFilm(dir)
    writeFileSync(join(dir, 'treatment.md'), '风格与叙事')
    writeFileSync(join(dir, 'shots/two.html'), PAGE)
    writeFileSync(join(dir, 'poster.png'), 'png')
    writeFileSync(join(dir, '成片.srt'), '1')
    writeFileSync(join(dir, 'credits.md'), '音乐')
    writeFileSync(join(dir, 'sample.mp4'), 'mp4')
    writeFileSync(join(dir, 'main.mp4'), 'mp4')
    // 画面与旁白各一段,起止都写清:剪辑已经排好
    writeFileSync(join(dir, 'film.html'), VOICE_FILM)
    const state = await get('/api/workspaces/demo/films/main')
    expect(state.progress).toEqual({
      treatment: true,
      mode: 'visual',
      scriptDoc: false,
      script: false,
      stills: 0,
      shotPages: 2,
      pages: 1,
      voices: 1,
      sound: 0,
      cut: true,
      out: true,
      poster: true,
      subtitles: true,
      credits: true,
      sampleMade: true,
      seconds: 2,
      look: false,
      sample: false,
    })
  })

  it('没有 LLM 时创作端点返回 503', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const res = await fetch(`${base}/api/workspaces/demo/films/main/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '做个短片' }) })
    expect(res.status).toBe(503)
  })

  it('直接新建工作区:不给名字也能开,之后加片子', async () => {
    expect(await post('/api/workspaces', {})).toEqual({ name: 'untitled' })
    expect((await post('/api/workspaces', {})).name).toBe('untitled-2')
    const library = await get('/api/library')
    expect(library.workspaces.map((workspace: Record<string, any>) => [workspace.name, workspace.title])).toEqual([
      ['untitled', '未命名工作区'],
      ['untitled-2', '未命名工作区 2'],
    ])
    // 加一部片子:不给名字就是 main
    expect((await post('/api/workspaces/untitled/films', {})).name).toBe('film')
    const state = await get('/api/workspaces/untitled/films/film')
    expect(state.title).toBe('新片子')
    expect(state.film.tracks).toEqual([])
    expect(state.workspace.films).toHaveLength(1)
  })

  it('同一工作区里新建片子与变体;片子可以改名字', async () => {
    await post('/api/workspaces', { title: 'brand', film: true })
    makeFilm(join(root, 'brand/main'))
    writeFileSync(join(root, 'brand/main/treatment.md'), '# 策划')
    expect(await post('/api/workspaces/brand/films', { variantOf: 'nope' })).toEqual({ error: '这个工作区里没有片子:nope' })
    // 不给名字也能建:全新一部顺延成 film、film-2,变体顺延成 <来源>-variant
    const blank = await post('/api/workspaces/brand/films', {})
    expect(blank.name).toBe('film')
    expect(blank.state.title).toBe('新片子')
    expect((await post('/api/workspaces/brand/films', {})).state.title).toBe('新片子 2')
    const variant = await post('/api/workspaces/brand/films', { variantOf: 'main' })
    expect(variant.name).toBe('main-variant')
    expect(variant.state.variantOf).toBe('main')
    expect(variant.state.title).toBe('《brand》的变体')
    expect(readFileSync(join(root, 'brand/main-variant/treatment.md'), 'utf8')).toBe('# 策划')
    // 中文标题转成无声调拼音当文件夹名;中英混排的,英文部分原样留着
    expect((await post('/api/workspaces/brand/films', { title: '竖版', variantOf: 'main' })).name).toBe('shu-ban')
    expect((await post('/api/workspaces/brand/films', { title: '预告' })).name).toBe('yu-gao')
    const fresh = await post('/api/workspaces/brand/films', { title: 'Trailer 花絮' })
    expect(fresh.name).toBe('trailer-hua-xu')
    expect(existsSync(join(root, 'brand/trailer-hua-xu/treatment.md'))).toBe(false)
    const state = await get('/api/workspaces/brand/films/main')
    const titles = state.workspace.films.map((film: { title: string }) => film.title).sort()
    expect(titles).toEqual(['Trailer 花絮', 'brand', '《brand》的变体', '新片子', '新片子 2', '竖版', '预告'].sort())
    expect(state.siblings.map((film: { name: string }) => film.name).sort()).toEqual(['film', 'film-2', 'main-variant', 'shu-ban', 'trailer-hua-xu', 'yu-gao'])
    expect((await post('/api/workspaces/brand/films/main/rename', { title: '正片' })).state.title).toBe('正片')
  })

  it('删掉一部片子:文件夹一起走,列表里不再有它', async () => {
    await post('/api/workspaces', { film: true, title: 'brand' })
    makeFilm(join(root, 'brand/main'))
    const kept = await post('/api/workspaces/brand/films', { title: '花絮' })
    const res = await fetch(`${base}/api/workspaces/brand/films/main`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(existsSync(join(root, 'brand/main'))).toBe(false)
    const library = await get('/api/library')
    expect(library.workspaces[0].films.map((film: { name: string }) => film.name)).toEqual([kept.name])
    // 再删一次:已经没有这部片子了
    expect((await fetch(`${base}/api/workspaces/brand/films/main`, { method: 'DELETE' })).status).toBe(404)
  })

  it('工作区层信息:新建时写入,PATCH 修改,封面上传后可读取', async () => {
    await post('/api/workspaces', { film: true, title: 'brand', description: '一个工作区', background: '频道做给独立开发者', intent: '发布前预热', goals: ['3 秒内出现名字', '  '], audience: '老用户', platform: '竖屏 9:16' })
    // 列表只带标题与描述(库里的派生列);其余字段打开工作区才读文件
    expect((await get('/api/library')).workspaces[0]).toMatchObject({ name: 'brand', title: 'brand', description: '一个工作区' })
    expect(await get('/api/workspaces/brand')).toMatchObject({ name: 'brand', description: '一个工作区', background: '频道做给独立开发者', intent: '发布前预热', goals: ['3 秒内出现名字'], audience: '老用户', platform: '竖屏 9:16', cover: null, coverUrl: null })
    await get('/api/workspaces/brand/films/main')
    const patch = (body: unknown): Promise<Response> => fetch(`${base}/api/workspaces/brand`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    // 没提到的字段不动;给了空串的清掉
    const patched = (await (await patch({ title: '品牌', intent: '', goals: ['拉新'], platform: '横屏 16:9' })).json()) as { workspace: Record<string, unknown> }
    expect(patched.workspace).toMatchObject({ title: '品牌', description: '一个工作区', background: '频道做给独立开发者', intent: null, goals: ['拉新'], platform: '横屏 16:9' })
    // 改了工作区信息,列表页下一回直接读到新标题
    expect((await get('/api/library')).workspaces[0].title).toBe('品牌')
    // 用户手改过的字段上锁(和值在同一个文件里),agent 的 update_workspace 不再覆盖
    expect((JSON.parse(readFileSync(join(root, 'brand/.state/workspace.json'), 'utf8')) as { human_locks?: string[] }).human_locks).toEqual(['title', 'intent', 'platform', 'goals'])
    expect((await patch({})).status).toBe(200)
    expect((await fetch(`${base}/api/workspaces/nope`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404)
    expect(await post('/api/workspaces/brand/cover', { name: 'a.txt', data: 'eA==' })).toEqual({ error: '需要图片名(带扩展名)和 base64 的 data' })
    const uploaded = await post('/api/workspaces/brand/cover', { name: 'Cover.PNG', data: Buffer.from('png').toString('base64') })
    expect(uploaded.workspace).toMatchObject({ cover: 'cover.png', coverUrl: '/api/workspaces/brand/cover' })
    expect(await (await fetch(`${base}/api/workspaces/brand/cover`)).text()).toBe('png')
    expect((await fetch(`${base}/api/workspaces/nope/cover`)).status).toBe(404)
  })

  it('工作区风格:能存能读能清;给了但类型不对的字段既不写也不留锁', async () => {
    await post('/api/workspaces', { film: true, title: 'brand', style: '深色底、衬线大字' })
    expect(await get('/api/workspaces/brand')).toMatchObject({ style: '深色底、衬线大字' })
    const patch = (body: unknown): Promise<Response> => fetch(`${base}/api/workspaces/brand`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const patched = (await (await patch({ style: '暖色、慢推' })).json()) as { workspace: Record<string, unknown> }
    expect(patched.workspace).toMatchObject({ style: '暖色、慢推' })
    // 类型不对的字段:值不写,锁也不加——锁只跟着真的落进 workspace.json 的值
    await patch({ style: 123 })
    const saved = JSON.parse(readFileSync(join(root, 'brand/.state/workspace.json'), 'utf8')) as { style?: string; human_locks?: string[] }
    expect(saved.style).toBe('暖色、慢推')
    expect(saved.human_locks).toEqual(['style'])
    // 给了空串就是清掉
    const cleared = (await (await patch({ style: '' })).json()) as { workspace: Record<string, unknown> }
    expect(cleared.workspace.style).toBeNull()
  })

  it('风格库:条目列表、真实预览与文件路由、指南面板注册、风格画面;库级对话能用风格库层工具', async () => {
    const stylesDir = join(root, 'styles/ink-night')
    mkdirSync(stylesDir, { recursive: true })
    writeFileSync(join(stylesDir, 'style.json'), JSON.stringify({ id: 'ink-night', title: '墨夜', summary: '近黑底、暖白衬线', version: 1, palette: ['#0b0d12', '#e8e2d4'], type: { display: 'Noto Serif SC', body: 'Noto Sans SC' }, motion: '极慢推近', keywords: ['暗色', '衬线'] }))
    writeFileSync(join(stylesDir, 'guide.md'), '# 墨夜\n近黑底、暖白衬线。')
    writeFileSync(join(stylesDir, 'preview.png'), 'png')
    writeFileSync(join(stylesDir, 'example.html'), PAGE)

    const state = await get('/api/styles')
    expect(state.entries).toEqual([expect.objectContaining({ id: 'ink-night', title: '墨夜', summary: '近黑底、暖白衬线', version: 1, draft: false, archived: false })])
    expect(state.entries[0].previewUrl).toContain('/api/styles/ink-night/preview')
    // 参考风格:内置的 8 套风格带色板与说明,风格库页直接能翻到
    const builtin = (state.catalog as Array<Record<string, any>>).filter((item) => item.source === 'builtin')
    expect(builtin).toHaveLength(8)
    expect(builtin[0]).toMatchObject({ id: 'guide:style-keynote', title: '暗色科技发布', frame: false })
    expect(builtin[0]?.palette).toEqual(expect.arrayContaining(['#05070d', '#f0c96b']))
    const image = await fetch(`${base}/api/styles/ink-night/preview`)
    expect(await image.text()).toBe('png')
    expect(await fetch(`${base}/api/styles/file?path=ink-night/guide.md`).then((res) => res.text())).toContain('# 墨夜')
    // 越界路径取不到
    expect((await fetch(`${base}/api/styles/file?path=${encodeURIComponent('../brand/.state/workspace.json')}`)).status).toBe(404)
    // 指南面板补上库级条目;风格确认页的图直接用它自己的 preview.png
    const refs = await get('/api/references')
    expect(refs.references).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'guide:style-ink-night', kind: 'style', source: 'style-lib' }), expect.objectContaining({ id: 'example:style-ink-night', kind: 'example-src', source: 'style-lib' })]))
    expect(await fetch(`${base}/api/style-frame/${encodeURIComponent('guide:style-ink-night')}`).then((res) => res.text())).toBe('png')
    // 工作区列表里不会多出一个叫 styles 的工作区
    expect((await get('/api/library')).workspaces.some((workspace: { name: string }) => workspace.name === 'styles')).toBe(false)

    // 库级对话:脚本模型调用 read_style(),回执成功;对话落在 styles/.state/ 下
    const llm = new ScriptedLLM([
      { role: 'assistant', content: null, tool_calls: [toolCall('t1', 'read_style', {})] },
      { role: 'assistant', content: '看到了一套墨夜。' },
    ])
    const talking = await open({ llm })
    try {
      const at = `http://127.0.0.1:${talking.url.split(':').pop()}`
      const res = await fetch(`${at}/api/styles/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '看看风格库' }) })
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      const events = (await res.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
      const tool = events.find((event) => event.type === 'tool')
      expect(tool).toMatchObject({ name: 'read_style', ok: true })
      expect(tool?.note).toContain('ink-night')
      // 系统提示是风格库层的,工具清单也只用风格库层的
      const request = llm.requests[0]!
      expect(request.messages[0]!.role).toBe('system')
      expect(String(request.messages[0]!.content)).toContain('风格库')
      expect((request as unknown as { tools?: Array<{ function: { name: string } }> }).tools?.map((item) => item.function.name).sort()).toEqual([
        'ask_user', 'log_decision', 'read_reference', 'read_style', 'render_stills', 'save_style', 'write_file',
      ])
      expect(existsSync(join(root, 'styles/.state'))).toBe(true)
      const after = (await (await fetch(`${at}/api/styles`)).json()) as { conversation: Array<{ kind: string; text?: string }> }
      expect(after.conversation.map((item) => item.kind)).toEqual(['user', 'agent', 'agent'])
      expect(after.conversation[2]!.text).toContain('看到了一套墨夜')
    } finally {
      await talking.close()
    }
  })

  it('风格库参考目录:本机 Lemo 风格包里的风格能列出来,并有真实封面画面', async () => {
    const lemo = join(rootDir, 'lemo-opuscar')
    const dir = join(lemo, 'styles', 'neon-tubes', 'demo', 'stills')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(lemo, 'styles', 'neon-tubes', 'STYLE.md'), '# neon\n`#0b1020` `#ff2e88`')
    writeFileSync(join(lemo, 'styles', 'neon-tubes', 'style.json'), JSON.stringify({ cn: '霓虹管', en: 'Neon Tubes', category_cn: '都市夜景', line_cn: '霓虹下的城市切片。' }))
    writeFileSync(join(dir, 'styleframe.jpg'), 'frame')
    const withLemo = await open({ references: { home: rootDir, lemoLib: lemo } })
    const at = `http://127.0.0.1:${withLemo.url.split(':').pop()}`
    try {
      const state = (await (await fetch(`${at}/api/styles`)).json()) as { catalog: Array<Record<string, any>> }
      const lemoItems = state.catalog.filter((item) => item.source === 'lemo')
      expect(lemoItems).toEqual([expect.objectContaining({ id: 'guide:lemo-style-neon-tubes', title: '霓虹管', subtitle: 'Neon Tubes', summary: '霓虹下的城市切片。', category: '都市夜景', frame: true })])
      expect(lemoItems[0]?.palette).toEqual(['#0b1020', '#ff2e88'])
      expect(await fetch(`${at}/api/style-frame/${encodeURIComponent('guide:lemo-style-neon-tubes')}`).then((res) => res.text())).toBe('frame')
    } finally {
      await withLemo.close()
    }
  })

  it('长片的制作段落只在内部:状态里不暴露,也没有确认接口;没有模型不能按段推进', async () => {
    await post('/api/workspaces', { title: 'brand', film: true })
    await get('/api/workspaces/brand/films/main')
    mkdirSync(join(root, 'brand/main/.state'), { recursive: true })
    writeFileSync(join(root, 'brand/main/.state/parts.json'), JSON.stringify([{ id: 'p-01', title: '一', seconds: 120, status: 'todo' }, { id: 'p-02', title: '二', seconds: 120, status: 'making' }]))
    const state = await get('/api/workspaces/brand/films/main')
    expect(state.chapters).toBeUndefined()
    // 段落不是用户确认项:读进度与确认一段的接口都已经没有了
    expect((await get('/api/workspaces/brand/films/main/chapters')).error).toContain('没有这个地址')
    expect((await post('/api/workspaces/brand/films/main/chapters', { id: 'p-01' })).error).toContain('没有这个地址')
    // 按段推进要有模型
    expect((await post('/api/workspaces/brand/films/main/direct', {})).error).toContain('没有配置模型')
  })

  it('案例:列表、封面与示例片、用它开工', async () => {
    const cases = mkdtempSync(join(testTempBase(), 'motionshot-studio-cases-'))
    const film = join(cases, 'logo-sting/film')
    mkdirSync(join(film, 'shots'), { recursive: true })
    writeFileSync(join(film, 'film.html'), FILM)
    writeFileSync(join(film, 'shots/one.html'), PAGE)
    writeFileSync(join(film, 'treatment.md'), '# 策划')
    writeFileSync(join(cases, 'logo-sting/poster.png'), 'png')
    writeFileSync(join(cases, 'logo-sting/film.mp4'), 'mp4')
    writeFileSync(join(cases, 'logo-sting/case.json'), JSON.stringify({ title: '片头', description: '一个片头', say: '做一支 8 秒片头', tags: ['品牌'], seconds: 8, poster: 'poster.png', film: 'film.mp4' }))
    const withCases = await open({ casesDir: cases })
    const at = `http://127.0.0.1:${withCases.url.split(':').pop()}`
    try {
      const list = (await (await fetch(`${at}/api/cases`)).json()) as { cases: Array<Record<string, unknown>> }
      expect(list.cases).toEqual([expect.objectContaining({ id: 'logo-sting', title: '片头', say: '做一支 8 秒片头', posterUrl: '/api/cases/logo-sting/poster', filmUrl: '/api/cases/logo-sting/film' })])
      expect(await (await fetch(`${at}/api/cases/logo-sting/poster`)).text()).toBe('png')
      expect((await fetch(`${at}/api/cases/nope/poster`)).status).toBe(404)
      const forked = (await (await fetch(`${at}/api/cases/logo-sting/fork`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as Record<string, unknown>
      expect(forked).toMatchObject({ name: 'logo-sting', film: 'main' })
      expect(existsSync(join(root, 'logo-sting/main/treatment.md'))).toBe(true)
      expect(existsSync(join(root, 'logo-sting/main/film.html'))).toBe(true)
      expect((await fetch(`${at}/api/cases/nope/fork`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404)
    } finally {
      await withCases.close()
      rmSync(cases, { recursive: true, force: true })
    }
  })

  it('全网热点:接口返回当天的选题与封面图,抓不到时退回离线精选', async () => {
    const hotFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('hn.algolia.com')) {
        return new Response(JSON.stringify({ hits: [{ objectID: '1', title: 'A tiny open-source model in the browser', points: 320, url: 'https://example.com/model' }] }), { status: 200 })
      }
      if (url === 'https://example.com/model') {
        return new Response('<meta property="og:image" content="https://cdn.test/cover.png">', { status: 200, headers: { 'content-type': 'text/html' } })
      }
      if (url === 'https://cdn.test/cover.png') {
        return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch
    const withHot = await open({ hotFetch })
    const at = `http://127.0.0.1:${withHot.url.split(':').pop()}`
    try {
      const data = (await (await fetch(`${at}/api/hot`)).json()) as { topics: Array<Record<string, unknown>> }
      expect(data.topics).toEqual([expect.objectContaining({ id: 'hn-1', title: 'A tiny open-source model in the browser', cat: 'HN 热榜', image: '/api/hot/image/hn-1' })])
      const image = await fetch(`${at}/api/hot/image/hn-1`)
      expect(image.status).toBe(200)
      expect(image.headers.get('content-type')).toBe('image/png')
      expect(Buffer.from(await image.arrayBuffer())).toEqual(Buffer.from([137, 80, 78, 71]))
      expect((await fetch(`${at}/api/hot/image/nope`)).status).toBe(404)
      const offlineFetch = (async () => new Response('offline', { status: 502 })) as unknown as typeof fetch
      const offline = await open({ hotFetch: offlineFetch, hotCacheMs: 0 })
      const offlineAt = `http://127.0.0.1:${offline.url.split(':').pop()}`
      try {
        const result = (await (await fetch(`${offlineAt}/api/hot`)).json()) as { topics: Array<Record<string, unknown>> }
        expect(result.topics.length).toBeGreaterThanOrEqual(4)
        expect(result.topics[0]).toMatchObject({ cat: '热点精选' })
      } finally {
        await offline.close()
      }
    } finally {
      await withHot.close()
    }
  })

  it('共享素材:上传后每部片子都带一份(硬链接)', async () => {
    await post('/api/workspaces', { title: 'brand', film: true })
    await post('/api/workspaces/brand/films', { title: 'teaser' })
    expect(await post('/api/workspaces/brand/assets', { name: 'Bad Name', data: Buffer.from('png').toString('base64') })).toEqual({ error: '需要素材名(小写,带扩展名)和 base64 的 data' })
    await post('/api/workspaces/brand/assets', { name: 'Logo.PNG', data: Buffer.from('<svg/>').toString('base64') })
    expect((await get('/api/workspaces/brand/assets')).files).toEqual(['logo.png'])
    expect(statSync(join(root, 'brand/main/assets/logo.png')).ino).toBe(statSync(join(root, 'brand/assets/logo.png')).ino)
    expect(existsSync(join(root, 'brand/teaser/assets/logo.png'))).toBe(true)
    expect(await (await fetch(`${base}/files/brand/logo.png`)).text()).toBe('<svg/>')
  })
})

describe('工作台:文件服务', () => {
  it('文件服务支持 Range,拒绝工作区外路径与片子外的文件', async () => {
    await post('/api/workspaces', { title: 'brand', film: true })
    makeFilm(join(root, 'brand', 'main'))
    // 剪辑单是在工作台之外落盘的:列表读库里的派生列,打开这部片子时才重算
    const stale = await get('/api/library')
    expect(stale.workspaces[0].films.map((film: { name: string; status: string }) => [film.name, film.status])).toEqual([['main', 'empty']])
    const state = await get('/api/workspaces/brand/films/main')
    expect(state.film.tracks).toHaveLength(1)
    const library = await get('/api/library')
    expect(library.workspaces[0].films.map((film: { name: string; status: string }) => [film.name, film.status])).toEqual([['main', 'cut']])
    const full = await fetch(`${base}/files/brand/main/film.html`)
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    const part = await fetch(`${base}/files/brand/main/film.html`, { headers: { range: 'bytes=0-9' } })
    expect(part.status).toBe(206)
    expect((await part.text()).length).toBe(10)
    expect((await fetch(`${base}/files/brand/..%2F..%2Fetc%2Fpasswd`)).status).toBe(400)
    expect((await fetch(`${base}/files/brand/main/..%2Ffilm.html`)).status).toBe(400)
    // 片子之外的文件只有工作区层 assets/ 可达
    expect((await fetch(`${base}/files/brand/film.html`)).status).toBe(404)
    expect((await fetch(`${base}/api/workspaces/none`)).status).toBe(404)
    expect((await fetch(`${base}/nope`)).status).toBe(404)
  })

  it('外部风格包的成片画面:按参考 id 取图,包里没有的或编出来的 id 都 404', async () => {
    const lib = join(rootDir, 'lemo')
    mkdirSync(join(lib, 'styles/ascii-crt/demo/stills'), { recursive: true })
    writeFileSync(join(lib, 'styles/ascii-crt/STYLE.md'), '# ascii')
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    writeFileSync(join(lib, 'styles/ascii-crt/demo/stills/styleframe.jpg'), jpeg)
    // 包外的同名文件不算数:只认 styles/<slug>/ 里的帧
    writeFileSync(join(lib, 'styleframe.jpg'), Buffer.from([0, 1, 2]))
    const talking = await open({ references: { lemoLib: lib } })
    try {
      const url = `http://127.0.0.1:${talking.url.split(':').pop()}`
      const shot = await fetch(`${url}/api/style-frame/${encodeURIComponent('guide:lemo-style-ascii-crt')}`)
      expect(shot.status).toBe(200)
      expect(shot.headers.get('content-type')).toContain('image/jpeg')
      expect(Buffer.from(await shot.arrayBuffer())).toEqual(jpeg)
      expect((await fetch(`${url}/api/style-frame/${encodeURIComponent('guide:lemo-style-nope')}`)).status).toBe(404)
      expect((await fetch(`${url}/api/style-frame/${encodeURIComponent('guide:style-keynote')}`)).status).toBe(404)
      expect((await fetch(`${url}/api/style-frame/${encodeURIComponent('guide:lemo-style-..%2F..%2Fetc')}`)).status).toBe(404)
    } finally {
      await talking.close()
    }
  })
})

describe('工作台:状态', () => {
  it('列出留存的静帧与海报,并能取到图;字幕由旁白的 vtt 并句', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    mkdirSync(join(dir, '.state/stills'), { recursive: true })
    writeFileSync(join(dir, '.state/stills/a.png'), 'png-a')
    writeFileSync(join(dir, 'poster.png'), 'png-poster')
    mkdirSync(join(dir, 'assets'))
    writeFileSync(join(dir, 'assets/a.mp3'), 'mp3')
    writeFileSync(join(dir, 'assets/a.vtt'), 'WEBVTT\n\n00:00:00.100 --> 00:00:00.400\n一条\n\n00:00:00.420 --> 00:00:00.900\n片子\n\n00:00:01.400 --> 00:00:01.900\n就是\n\n00:00:01.920 --> 00:00:02.400\n一个\n\n00:00:02.420 --> 00:00:02.900\n文件夹\n')
    writeFileSync(join(dir, 'film.html'), VOICE_FILM)
    mkdirSync(join(dir, 'shots'))
    writeFileSync(join(dir, 'shots/one.html'), PAGE)
    const state = await get('/api/workspaces/demo/films/main')
    expect([...state.stills].sort()).toEqual(['.state/stills/a.png', 'poster.png'])
    expect(state.posterUrl).toBe('/files/demo/main/poster.png')
    expect(state.cues.map((cue: { text: string }) => cue.text)).toEqual(['一条片子', '就是一个文件夹'])
    const served = await Promise.all(state.stills.map((ref: string) => fetch(`${base}/files/demo/main/${ref}`).then((res) => res.text())))
    expect(served.sort()).toEqual(['png-a', 'png-poster'])
    expect(await post('/api/workspaces/demo/films/main/undo', {})).toEqual({ error: '没有可撤销的一轮' })
  })

  it('多段旁白的字幕都留在时间线上:以前每段都筛整个数组,最后只剩最后一镜的', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    mkdirSync(join(dir, 'assets'), { recursive: true })
    mkdirSync(join(dir, 'shots'), { recursive: true })
    writeFileSync(join(dir, 'shots/one.html'), PAGE.replace('duration: 2', 'duration: 8'))
    writeFileSync(join(dir, 'assets/a.mp3'), 'mp3')
    writeFileSync(join(dir, 'assets/a.vtt'), 'WEBVTT\n\n00:00:00.100 --> 00:00:00.900\n第一段\n')
    writeFileSync(join(dir, 'assets/b.mp3'), 'mp3')
    writeFileSync(join(dir, 'assets/b.vtt'), 'WEBVTT\n\n00:00:00.100 --> 00:00:00.900\n第二段\n')
    writeFileSync(join(dir, 'film.html'), TWO_VOICE_FILM)
    const state = await get('/api/workspaces/demo/films/main')
    const cues = state.cues as Array<{ clipId: string; at: number; until: number; text: string }>
    expect(cues.map((cue) => cue.text)).toEqual(['第一段', '第二段'])
    expect(cues.map((cue) => cue.clipId)).toEqual(['voice-01', 'voice-02'])
    expect(cues.map((cue) => Math.round(cue.at * 10) / 10)).toEqual([0.1, 4.1])
  })

  it('有片段没写起止(#t=)时:整片时长算不出来,但给出已知部分与没写起止的片段', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    mkdirSync(join(dir, 'assets'), { recursive: true })
    mkdirSync(join(dir, 'shots'), { recursive: true })
    writeFileSync(join(dir, 'shots/one.html'), PAGE.replace('duration: 2', 'duration: 8'))
    writeFileSync(join(dir, 'assets/a.mp3'), 'mp3')
    writeFileSync(join(dir, 'assets/b.mp3'), 'mp3')
    writeFileSync(join(dir, 'film.html'), OPEN_CLIP_FILM)
    const state = await get('/api/workspaces/demo/films/main')
    // 有片段没写起止:filmDuration 整体返回 null,以前时间线因此整块不画
    expect(state.seconds).toBeNull()
    // 已知部分:画面片段写到 4 秒
    expect(state.knownSeconds).toBeCloseTo(4)
    expect(state.diagnostics.filmHtml).toBe(true)
    expect(state.diagnostics.clips).toBe(3)
    expect(state.diagnostics.openClips).toEqual(['voice-01', 'voice-02'])
  })

  it('fix-clips:没写起止的片段按素材时长补全并落盘,时长从此是确切值', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    mkdirSync(join(dir, 'assets'), { recursive: true })
    mkdirSync(join(dir, 'shots'), { recursive: true })
    writeFileSync(join(dir, 'shots/one.html'), PAGE.replace('duration: 2', 'duration: 8'))
    // 补全要量素材:得是真的音频,假的量不出时长(那就该报错,不该悄悄留个未知)
    for (const name of ['a.mp3', 'b.mp3']) {
      execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5', join(dir, 'assets', name)])
    }
    writeFileSync(join(dir, 'film.html'), OPEN_CLIP_FILM)
    const before = await get('/api/workspaces/demo/films/main')
    expect(before.seconds).toBeNull()
    expect(before.diagnostics.openClips).toEqual(['voice-01', 'voice-02'])

    const fixed = await post('/api/workspaces/demo/films/main/fix-clips', {})
    expect(fixed.ok, JSON.stringify(fixed)).toBe(true)
    expect(fixed.filled).toEqual(['voice-01', 'voice-02'])
    // 补完之后:时长算得出来,没有"时长未知"的片段了
    expect(fixed.state.seconds).toBeCloseTo(4)
    expect(fixed.state.diagnostics.openClips).toEqual([])
    // 真的落盘了:两段旁白各补成素材自己的 1.5 秒
    const html = readFileSync(join(dir, 'film.html'), 'utf8')
    expect(html).toContain('#t=0,1.5')
  })

  it('fix-clips:素材量不出时长就报错,不悄悄留一个"时长未知"的片段', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    mkdirSync(join(dir, 'assets'), { recursive: true })
    mkdirSync(join(dir, 'shots'), { recursive: true })
    writeFileSync(join(dir, 'shots/one.html'), PAGE.replace('duration: 2', 'duration: 8'))
    writeFileSync(join(dir, 'assets/a.mp3'), 'mp3')
    writeFileSync(join(dir, 'assets/b.mp3'), 'mp3')
    writeFileSync(join(dir, 'film.html'), OPEN_CLIP_FILM)
    const blocked = await post('/api/workspaces/demo/films/main/fix-clips', {})
    expect(blocked.ok).toBeUndefined()
    expect(blocked.error).toContain('起止定不下来')
    // 剪辑单没被动过
    expect((await get('/api/workspaces/demo/films/main')).diagnostics.openClips).toEqual(['voice-01', 'voice-02'])
  })

  it('手改进 overrides 并立刻写回剪辑单;片段不存在则 404', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    makeFilm(join(root, 'demo/main'))
    const saved = await post('/api/workspaces/demo/films/main/overrides', { clipId: 'shot-one', overrides: [{ fade: [0, 0.3] }] })
    expect(saved.ok).toBe(true)
    expect(saved.state.humanOverrides['shot-one']).toEqual([{ fade: [0, 0.3] }])
    expect(await fetch(`${base}/files/demo/main/film.html`).then((res) => res.text())).toContain('overrides="[{&quot;fade&quot;:[0,0.3]}]"')
    expect(await post('/api/workspaces/demo/films/main/overrides', { clipId: 'nope', overrides: [] })).toEqual({ error: '没有片段 nope' })
  })
})

describe('工作台:对话与撤销', () => {
  it('附的图片缩图随这句话进模型,视频只把路径写进消息', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const llm = new ScriptedLLM([{ role: 'assistant', content: '看到了' }])
    const talking = await open({ llm })
    try {
      const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
      const clip = join(rootDir, 'spot.mp4')
      execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x36:r=10:d=0.3', '-pix_fmt', 'yuv420p', clip])
      const res = await fetch(`${talk}/api/workspaces/demo/films/main/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: '照这个气质',
          attachments: [
            { name: 'cover.png', data: png },
            { name: 'spot.mp4', data: readFileSync(clip).toString('base64') },
          ],
        }),
      })
      expect(res.status).toBe(200)
      await res.text()
      const request = llm.requests[0]!
      const user = request.messages.find((message) => message.role === 'user' && Array.isArray(message.content))
      const parts = user!.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
      expect(parts.some((part) => part.type === 'text' && part.text?.includes('list_materials'))).toBe(true)
      expect(parts.some((part) => part.type === 'text' && part.text?.includes('assets/spot.mp4'))).toBe(true)
      // 图片给的是本机缩图(data url),视频没有进模型
      expect(parts.some((part) => part.image_url?.url.startsWith('data:image/jpeg;base64,'))).toBe(true)
      expect(parts.filter((part) => part.type === 'image_url')).toHaveLength(1)
      expect(existsSync(join(root, 'demo/main/assets/spot.mp4'))).toBe(true)
      const state = (await (await fetch(`${talk}/api/workspaces/demo/films/main`)).json()) as { conversation: Array<{ kind: string; text?: string }> }
      expect(state.conversation[0]).toMatchObject({ kind: 'user', text: '照这个气质\n附件：cover.png、spot.mp4' })
    } finally {
      await talking.close()
    }
  })

  it('正在跑这一轮或没配模型时，拒掉的请求不会把已有的附件覆盖掉', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const assets = join(root, 'demo/main/assets')
    mkdirSync(assets, { recursive: true })
    writeFileSync(join(assets, 'spot.mp4'), 'original-ref')
    // 没配模型 -> 503，但已有文件原封不动
    const noLlm = await fetch(`${base}/api/workspaces/demo/films/main/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: '新附件',
        attachments: [{ name: 'spot.mp4', data: Buffer.from('overwritten').toString('base64') }],
      }),
    })
    expect(noLlm.status).toBe(503)
    expect(readFileSync(join(assets, 'spot.mp4')).toString()).toBe('original-ref')

    // 这一轮进行中 -> 409，同样不覆盖
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const slowLlm: LLM = {
      async chat() {
        await held
        return { role: 'assistant', content: '好了' }
      },
    }
    const talking = await open({ llm: slowLlm })
    try {
      const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
      const first = fetch(`${talk}/api/workspaces/demo/films/main/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '先跑一轮' }),
      })
      for (let i = 0; i < 40; i++) {
        const state = (await (await fetch(`${talk}/api/workspaces/demo/films/main`)).json()) as { busy: boolean }
        if (state.busy) break
        await new Promise((r) => setTimeout(r, 10))
      }
      const conflict = await fetch(`${talk}/api/workspaces/demo/films/main/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: '插队带附件',
          attachments: [{ name: 'spot.mp4', data: Buffer.from('overwritten').toString('base64') }],
        }),
      })
      expect(conflict.status).toBe(409)
      expect(readFileSync(join(assets, 'spot.mp4')).toString()).toBe('original-ref')
      release()
      await (await first).text()
    } finally {
      await talking.close()
    }
  })

  const ask = (id: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'ask_user', { question: '要竖屏吗?' })] })
  const write = (content: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content })] })
  const final = (text: string): LLMMessage => ({ role: 'assistant', content: text })

  it('没有活跃 agent 时对话从分片读:库里的行说哪些轮次还活着,用量也按轮从库里给', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    // 库里先有两行:一轮活着,一轮被撤销;分片文件两轮都在
    const database = openLibraryDatabase(root)
    const record = filmRecord(database.driver, libraryService(root, database.driver).findFilm('demo', 'main')!.film.id)
    const alive = record.beginRound()
    record.commitRound(alive.id, { requests: 1, promptTokens: 100, completionTokens: 10, cachedTokens: 40, elapsedMs: 5 })
    const undone = record.beginRound()
    record.voidRound(undone.id)
    database.close()
    const line = (seq: number, type: string, payload: Record<string, unknown>, view: unknown = null): string =>
      JSON.stringify({ v: 1, seq, at: '2026-01-01T00:00:00.000Z', type, payload: { pid: 1, ...payload }, view })
    mkdirSync(join(dir, '.state/conversation'), { recursive: true })
    writeFileSync(
      join(dir, `.state/conversation/${String(alive.round).padStart(4, '0')}.jsonl`),
      [
        line(1, 'user', { text: '做个短片' }, { kind: 'user', text: '做个短片' }),
        line(2, 'request', { step: 0, system: 'sha256:x', tools: [], view: { chars: 12, messages: 1, folded: 0, dropped: 0 } }),
        line(3, 'response', { step: 0, content: null, toolCalls: [{ id: 'w', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ file: 'shots/one.html', content: PAGE }) } }] }),
        line(4, 'tool', { step: 0, toolCallId: 'w', name: 'write_file', ok: true, result: JSON.stringify({ ok: true, file: 'shots/one.html' }) }, { kind: 'tool', name: 'write_file', args: { file: 'shots/one.html', content: PAGE }, ok: true, note: null, images: [] }),
        line(5, 'response', { step: 1, content: '做好了' }),
        line(6, 'done', { step: 1, status: 'done', text: '做好了' }, { kind: 'agent', text: '做好了', status: 'done' }),
      ].join('\n') + '\n',
    )
    writeFileSync(join(dir, `.state/conversation/${String(undone.round).padStart(4, '0')}.jsonl`), `${line(7, 'user', { text: '撤掉的那一句' }, { kind: 'user', text: '撤掉的那一句' })}\n`)
    const state = await get('/api/workspaces/demo/films/main')
    expect(state.conversation.map((item: { kind: string }) => item.kind)).toEqual(['user', 'agent', 'agent'])
    expect(state.conversation[0].text).toBe('做个短片')
    expect(state.conversation[1].tools[0]).toMatchObject({ name: 'write_file', ok: true })
    expect(state.conversation.at(-1).text).toBe('做好了')
    // 被撤销的那一轮不在界面上:撤销只改库里的状态,分片文件不动
    expect(JSON.stringify(state.conversation)).not.toContain('撤掉的那一句')
    // 每轮用量来自库里那一行;表里不存合计,按输入 + 输出算
    expect(state.roundUsage).toEqual([{ round: alive.round, usage: { requests: 1, promptTokens: 100, completionTokens: 10, cachedTokens: 40, totalTokens: 110, elapsedMs: 5 } }])
  })

  it('这一轮停下的原因落盘:刷新后是对话里的一条错误,不是只看到「停止了」', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    const database = openLibraryDatabase(root)
    const record = filmRecord(database.driver, libraryService(root, database.driver).findFilm('demo', 'main')!.film.id)
    const round = record.beginRound()
    record.commitRound(round.id, { requests: 1, promptTokens: 10, completionTokens: 0, cachedTokens: 0, elapsedMs: 5 })
    database.close()
    mkdirSync(join(dir, '.state/conversation'), { recursive: true })
    const message = 'LLM 请求失败(网络错误,已重试 2 次):fetch failed:other side closed(ECONNRESET)'
    const line = (seq: number, type: string, payload: Record<string, unknown>, view: unknown = null): string =>
      JSON.stringify({ v: 1, seq, at: '2026-01-01T00:00:00.000Z', type, payload: { pid: 1, ...payload }, view })
    writeFileSync(
      join(dir, `.state/conversation/${String(round.round).padStart(4, '0')}.jsonl`),
      [
        line(1, 'user', { text: '做个短片' }, { kind: 'user', text: '做个短片' }),
        line(2, 'request', { step: 0, system: 'sha256:x', tools: [], view: { chars: 12, messages: 1, folded: 0, dropped: 0 } }),
        // 循环里那次失败只给排障看;这一轮收尾时补的那条才有 view
        line(3, 'error', { step: 0, message }),
        line(4, 'error', { message }, { kind: 'error', message }),
      ].join('\n') + '\n',
    )
    const state = await get('/api/workspaces/demo/films/main')
    expect(state.conversation.map((item: { kind: string }) => item.kind)).toEqual(['user', 'error'])
    expect(state.conversation[1].text).toBe(message)
  })

  it('每轮用量:事件自带累计,状态与事件一致;重连补发同一轮不会算两次', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    // 模型每次请求都回一份用量:输入 100、输出 10、缓存命中 40
    const llm: LLM = {
      get lastUsage() {
        return { model: 'm', promptTokens: 100, completionTokens: 10, totalTokens: 110, cachedTokens: 40 }
      },
      chat: async () => final('做好了'),
    }
    const talking = await open({ llm })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    const types = (res: Response) => res.text().then((text) => text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>))
    const say = async (message: string): Promise<Array<Record<string, any>>> =>
      types(await fetch(`${talk}/api/workspaces/demo/films/main/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) }))

    // 第一轮:事件里就带着这一轮与累计(界面不用自己加)
    const first = (await say('做个短片')).find((event) => event.type === 'usage')!
    expect(first).toMatchObject({ rounds: 1, usage: { requests: 1, promptTokens: 100, completionTokens: 10, cachedTokens: 40, totalTokens: 110 }, total: { promptTokens: 100, completionTokens: 10, cachedTokens: 40, totalTokens: 110 } })
    // 状态接口给的是同一份
    const state1 = (await (await fetch(`${talk}/api/workspaces/demo/films/main`)).json()) as Record<string, any>
    expect(state1.usage).toMatchObject({ rounds: 1, last: { totalTokens: 110 }, total: { totalTokens: 110 } })

    // 第二轮:累计按轮相加
    const second = (await say('再改一下')).find((event) => event.type === 'usage')!
    expect(second).toMatchObject({ rounds: 2, usage: { totalTokens: 110 }, total: { promptTokens: 200, completionTokens: 20, cachedTokens: 80, totalTokens: 220 } })

    // 重连把这一轮的事件从头补发一遍:累计只在这里算,补发不会让轮数或总数翻倍
    const controller = new AbortController()
    const stream = await fetch(`${talk}/api/workspaces/demo/films/main/events?after=0`, { signal: controller.signal })
    const reader = stream.body!.getReader()
    const decoder = new TextDecoder()
    const replayed: Array<Record<string, any>> = []
    let buffer = ''
    try {
      while (!replayed.some((event) => event.type === 'done')) {
        const next = await reader.read()
        if (next.done) break
        buffer += decoder.decode(next.value, { stream: true })
        let index
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const data = buffer.slice(0, index).split('\n').find((line) => line.startsWith('data: '))
          buffer = buffer.slice(index + 2)
          if (data) replayed.push(JSON.parse(data.slice(6)) as Record<string, any>)
        }
      }
    } finally {
      controller.abort()
    }
    expect(replayed.filter((event) => event.type === 'usage')).toHaveLength(1)
    const state2 = (await (await fetch(`${talk}/api/workspaces/demo/films/main`)).json()) as Record<string, any>
    expect(state2.usage).toMatchObject({ rounds: 2, total: { totalTokens: 220 } })
    await talking.close()
  })

  it('每轮用量接在那一轮最后一条气泡上,并按轮给出:跟着对话走,不占顶栏', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const llm: LLM = {
      get lastUsage() {
        return { model: 'm', promptTokens: 100, completionTokens: 10, totalTokens: 110, cachedTokens: 40 }
      },
      chat: async () => final('做好了'),
    }
    const talking = await open({ llm })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    const say = (message: string): Promise<string> =>
      fetch(`${talk}/api/workspaces/demo/films/main/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) }).then((res) => res.text())
    await say('做个短片')
    await say('再改一下')

    const state = (await (await fetch(`${talk}/api/workspaces/demo/films/main`)).json()) as Record<string, any>
    // 两轮各一条交付气泡,用量各自接在自己那一轮的最后一条上;用户气泡不接
    expect(state.conversation.map((item: { kind: string; usage?: unknown }) => (item.usage ? `${item.kind}+用量` : item.kind))).toEqual(['user', 'agent+用量', 'user', 'agent+用量'])
    expect(state.conversation[1].usage).toMatchObject({ requests: 1, promptTokens: 100, completionTokens: 10, cachedTokens: 40, totalTokens: 110 })
    expect(state.conversation[3].usage).toMatchObject({ requests: 1, totalTokens: 110 })
    // 概览页的用量区块按轮拿同一份:从旧到新,轮次号跟着 trace 走
    expect(state.roundUsage.map((entry: { round: number }) => entry.round)).toEqual([1, 2])
    expect(state.roundUsage[1].usage).toMatchObject({ requests: 1, cachedTokens: 40, totalTokens: 110 })
    await talking.close()
  })

  it('首轮提问挂起、答复后交付;返修轮的改动落在片子里;撤销回到这一轮之前', async () => {
    await post('/api/workspaces', { title: 'demo', description: '一份描述', film: true })
    const llm = new ScriptedLLM([ask('q'), final('做好了'), write(PAGE.replace('2', '3')), final('改好了')])
    const talking = await open({ llm })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`

    const first = await fetch(`${talk}/api/workspaces/demo/films/main/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '做个短片' }) })
    const types = (res: Response) => res.text().then((text) => text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>))
    const firstEvents = await types(first)
    expect(first.status).toBe(200)
    // 先说"模型请求在途"和"工具开工",提问本身是一条工具事件;收尾前先报这一轮的用量,再是"等你答复"
    expect(firstEvents.map((event) => event.type)).toEqual(['user', 'thinking', 'tool_start', 'tool', 'usage', 'pause'])
    // 工具事件带着按实物算的制作进度(这一刻还没有镜头与成片)
    expect(firstEvents.find((event) => event.type === 'tool')!.progress).toMatchObject({ treatment: false, shotPages: 0, pages: 0, cut: false, out: false })
    // 首句自动带上工作区描述
    const description = llm.requests[0]!.messages.find((message) => message.role === 'user')!.content as string
    expect(description).toContain('【工作区描述】一份描述')
    const answered = await fetch(`${talk}/api/workspaces/demo/films/main/answer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '竖屏' }) })
    expect((await types(answered)).map((event) => event.type)).toEqual(['user', 'thinking', 'usage', 'done'])
    const after = await get('/api/workspaces/demo/films/main')
    expect(after.conversation.map((item: { kind: string }) => item.kind)).toEqual(['user', 'agent', 'user', 'agent'])
    expect(after.conversation[1].tools[0]).toMatchObject({ name: 'ask_user', ok: true, note: null })
    await talking.close()

    // 返修轮:改动直接落在片子里,记进这一轮的变更集
    const revising = await open({ llm: new ScriptedLLM([write(PAGE.replace('2', '3')), final('改好了')]) })
    const revise = `http://127.0.0.1:${revising.url.split(':').pop()}`
    const stream = await fetch(`${revise}/api/workspaces/demo/films/main/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '换时长' }) })
    const events = await types(stream)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(events.find((event) => event.type === 'tool')).toMatchObject({ name: 'write_file', ok: true, note: null })
    expect(readFileSync(join(root, 'demo/main/shots/one.html'), 'utf8')).toContain('duration: 3')
    const committed = await get('/api/workspaces/demo/films/main')
    // 现在撤销会撤掉返修这一轮:界面上确认时看到的就是这一轮与用户当时说的话
    expect(committed.undo).toEqual({ round: 2, rounds: [2], label: '换时长' })
    // 首轮:提问、答复、交付;返修轮:改文件、交付
    expect(committed.conversation.map((item: { kind: string }) => item.kind)).toEqual(['user', 'agent', 'user', 'agent', 'user', 'agent', 'agent'])
    expect(committed.conversation[5].tools[0]).toMatchObject({ name: 'write_file', ok: true, args: { file: 'shots/one.html', content: PAGE.replace('2', '3') } })
    expect(committed.conversation.at(-1).text).toBe('改好了')

    // 再来一轮但停在问题上:撤销把这一轮撤掉,对话回到它之前
    const paused = await open({ llm: new ScriptedLLM([ask('q2'), final('好')]) })
    const pause = `http://127.0.0.1:${paused.url.split(':').pop()}`
    const pending = await fetch(`${pause}/api/workspaces/demo/films/main/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '再改' }) })
    await pending.text()
    const waiting = await get('/api/workspaces/demo/films/main')
    expect(waiting.pending.question).toBe('要竖屏吗?')
    expect(waiting.undo).toEqual({ round: 3, rounds: [3], label: '再改' })
    const undone = await post('/api/workspaces/demo/films/main/undo', {})
    expect(undone.undone).toEqual({ round: 3, rounds: [3], restored: 0, kept: [] })
    expect(undone.state.pending).toBeNull()
    expect(undone.state.conversation).toHaveLength(committed.conversation.length)
    // 再撤:返修那一轮新建的页面一并撤掉(这个片子的首轮只问过问题,还没有镜头页面)
    expect(await post('/api/workspaces/demo/films/main/undo', {})).toMatchObject({ undone: { round: 2, restored: 1, kept: [] } })
    expect(existsSync(join(root, 'demo/main/shots/one.html'))).toBe(false)
    await paused.close()
    await revising.close()
  })

  it('提案里选定一版:决定落盘,state 能读到;不用再单独批 treatment', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const plans = [
      { id: 'plan-a', title: '方案一', summary: '纵深扫描', recommended: true, shots: [{ title: '开场', seconds: 2 }] },
      { id: 'plan-b', title: '方案二', summary: '三点特写', shots: [{ title: '锅炉', seconds: 2 }] },
    ]
    const talking = await open({
      llm: new ScriptedLLM([
        { role: 'assistant', content: null, tool_calls: [toolCall('p1', 'propose_options', { question: '挑一个', plans })] },
        final('按方案二做'),
      ]),
    })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    const types = (res: Response) => res.text().then((text) => text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>))
    const first = await fetch(`${talk}/api/workspaces/demo/films/main/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '做片' }) })
    const events = await types(first)
    expect(events.at(-1)).toMatchObject({ type: 'pause', pause: { kind: 'options', subject: 'structure' } })
    const answered = await fetch(`${talk}/api/workspaces/demo/films/main/answer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '方案二', choice: 'plan-b' }) })
    expect((await types(answered)).map((event) => event.type)).toEqual(['user', 'thinking', 'usage', 'done'])
    const state = await get('/api/workspaces/demo/films/main')
    expect(state.decision).toMatchObject({ structure: { id: 'plan-b', title: '方案二' } })
    expect(state.checkpoints.treatment).toMatchObject({ approved: true })
    // 关键帧按镜头记在库里的素材索引;分镜墙读这份映射
    mkdirSync(join(root, 'demo/main/.state/stills'), { recursive: true })
    writeFileSync(join(root, 'demo/main/.state/stills/a.png'), 'png')
    withFilmRecord('demo', 'main', join(root, 'demo/main'), (ws) => ws.attachStill('01', '.state/stills/a.png'))
    expect((await get('/api/workspaces/demo/films/main')).stillsByShot).toEqual({ '01': ['.state/stills/a.png'] })
    await talking.close()
  })

  it('并行写镜头:写手各开一轮只写自己的镜头页,主对话不混进写手的轮次;撤销时整批一起撤', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const shots = [
      { id: 's1', title: '开场', seconds: 2 },
      { id: 's2', title: '转折', seconds: 2 },
      { id: 's3', title: '收尾', seconds: 2 },
    ]
    // 没有模型:不能并行写镜头
    expect((await post('/api/workspaces/demo/films/main/shots', { shots })).error).toContain('没有配置模型')
    // 写手的模型:第一条消息里读出分到哪几镜,一次写出来,看到工具回执后收工
    const llm: LLM = {
      chat: async (request: LLMRequest): Promise<LLMMessage> => {
        const first = request.messages.find((message) => message.role === 'user')
        const text = typeof first?.content === 'string' ? first.content : ''
        const ids = [...text.matchAll(/id=([a-z0-9-]+)/g)].map((match) => match[1]!)
        if (request.messages.some((message) => message.role === 'tool')) return { role: 'assistant', content: `写完了:${ids.join('、')}` }
        return { role: 'assistant', content: null, tool_calls: ids.map((id) => toolCall(`w-${id}`, 'write_file', { file: `shots/${id}.html`, content: PAGE })) }
      },
    }
    const writing = await open({ llm })
    const at = `http://127.0.0.1:${writing.url.split(':').pop()}`
    const getAt = (path: string): Promise<Record<string, any>> => fetch(at + path).then((res) => res.json() as Promise<Record<string, any>>)
    const postAt = (path: string, body: unknown): Promise<Record<string, any>> =>
      fetch(at + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((res) => res.json() as Promise<Record<string, any>>)
    try {
      // 没给镜头清单、片子也没选定分镜:说清楚原因
      expect((await postAt('/api/workspaces/demo/films/main/shots', {})).error).toContain('还没有选定的分镜结构')
      expect(await postAt('/api/workspaces/demo/films/main/shots', { shots, workers: 3 })).toEqual({ started: true, shots: 3 })
      // 后台跑:按状态等到收工
      let state = await getAt('/api/workspaces/demo/films/main')
      for (let index = 0; index < 200 && state.busy; index++) {
        await new Promise((done) => setTimeout(done, 25))
        state = await getAt('/api/workspaces/demo/films/main')
      }
      expect(state.busy).toBe(false)
      expect(state.directNote).toContain('3 个写手写完 3 镜')
      for (const id of ['s1', 's2', 's3']) expect(readFileSync(join(root, `demo/main/shots/${id}.html`), 'utf8')).toBe(PAGE)
      // 写手的轮次不进主对话,也没有挂起
      expect(state.conversation).toEqual([])
      expect(state.pending).toBeNull()
      // 用户撤销「这一轮」:整批一起撤
      expect(state.undo).toEqual({ round: 3, rounds: [1, 2, 3], label: '并行写镜头,3 个写手' })
      const undone = await postAt('/api/workspaces/demo/films/main/undo', {})
      expect(undone.undone).toEqual({ round: 3, rounds: [1, 2, 3], restored: 3, kept: [] })
      for (const id of ['s1', 's2', 's3']) expect(existsSync(join(root, `demo/main/shots/${id}.html`))).toBe(false)
    } finally {
      await writing.close()
    }
  })

  it('挂起后接着答:进行中的快照不含这一轮,刷新不会看到两条一样的消息', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    let release!: () => void
    const gate = new Promise<void>((done) => {
      release = done
    })
    let calls = 0
    const llm: LLM = {
      model: 'test',
      async chat() {
        if (calls++ === 0) return ask('q1')
        await gate
        return final('开始渲染')
      },
    }
    const talking = await open({ llm })
    const url = `http://127.0.0.1:${talking.url.split(':').pop()}`
    try {
      // 第一轮先挂起:这一轮的气泡此时该正常出现在快照里
      await (await fetch(`${url}/api/workspaces/demo/films/main/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '做片' }) })).text()
      const paused = (await (await fetch(`${url}/api/workspaces/demo/films/main`)).json()) as { busy: boolean; conversation: Array<{ kind: string; text?: string }> }
      expect(paused.busy).toBe(false)
      expect(paused.conversation.length).toBeGreaterThan(0)

      // 接着答:还在跑的时候看快照——这一轮的进展只走事件,不能从分片再给一遍
      const answering = fetch(`${url}/api/workspaces/demo/films/main/answer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '要' }) })
      let during: { busy: boolean; conversation: Array<{ kind: string; text?: string }> } = { busy: false, conversation: [] }
      for (let tries = 0; tries < 40; tries++) {
        during = (await (await fetch(`${url}/api/workspaces/demo/films/main`)).json()) as typeof during
        if (during.busy) break
        await new Promise((done) => setTimeout(done, 25))
      }
      expect(during.busy).toBe(true)
      expect(during.conversation).toEqual([])
      release()
      await (await answering).text()
      const after = (await (await fetch(`${url}/api/workspaces/demo/films/main`)).json()) as { busy: boolean; conversation: Array<{ kind: string; text?: string }> }
      expect(after.busy).toBe(false)
      expect(after.conversation.some((item) => item.text?.includes('开始渲染'))).toBe(true)
    } finally {
      await talking.close()
    }
  })


  it('托管:提问与门禁都由 agent 自己答复,这一轮不停;状态里记着开关,关掉就回到手动', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    // 分镜确认要求执行文档与每一镜的关键帧都已落盘
    const seeded = join(root, 'demo/main')
    writeFileSync(join(seeded, 'storyboard.md'), '## 01 · 开场 · 2s\n画面: 黑底出一行字\n短标题字: 开场\n关键帧: 1s 出字\n')
    mkdirSync(join(seeded, '.state/stills'), { recursive: true })
    writeFileSync(join(seeded, '.state/stills/01.png'), 'png')
    withFilmRecord('demo', 'main', seeded, (ws) => ws.attachStill('01', '.state/stills/01.png'))
    const types = (res: Response) => res.text().then((text) => text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>))
    const approval = (id: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'request_approval', { stage: 'look', summary: '分镜与关键帧好了' })] })

    const talking = await open({
      llm: new ScriptedLLM([ask('q'), approval('a'), final('做好了'), ask('q2'), final('又做好了')]),
    })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    const say = async (path: string, body: unknown): Promise<Array<Record<string, any>>> =>
      types(await fetch(`${talk}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))

    // 开了托管:提问与门禁都自动答复,事件流里是 auto 而不是 pause,整轮自己跑完
    const events = await say('/api/workspaces/demo/films/main/agent', { message: '做个短片', autopilot: true })
    // 在途的通知(模型请求在途、工具开工)也在流里:每一步都是"在途 → 结果",整轮自己跑完
    expect(events.map((event) => event.type)).toEqual(['user', 'thinking', 'tool_start', 'tool', 'auto', 'thinking', 'tool_start', 'tool', 'auto', 'thinking', 'usage', 'done'])
    expect(events.find((event) => event.type === 'auto')).toMatchObject({ text: '按你的判断来,事实只用策划里给的' })
    expect(events.filter((event) => event.type === 'auto').at(-1)).toMatchObject({ text: '可以', choice: 'approve' })
    const state = await (await fetch(`${talk}/api/workspaces/demo/films/main`)).json() as Record<string, any>
    expect(state.pending).toBeNull()
    expect(state.autopilot).toBe(true)
    expect(state.checkpoints.look).toMatchObject({ approved: true })

    // 关掉托管:下一轮又停下来等用户
    const paused = await say('/api/workspaces/demo/films/main/agent', { message: '再改', autopilot: false })
    expect(paused.at(-1)).toMatchObject({ type: 'pause', pause: { kind: 'question' } })
    const afterOff = (await (await fetch(`${talk}/api/workspaces/demo/films/main`)).json()) as Record<string, any>
    expect(afterOff.autopilot).toBe(false)
    await talking.close()
  })

  it('加新片子后第一句话就是它的片名;用户自己起过名的片子不动', async () => {
    await post('/api/workspaces', { title: 'brand', film: true })
    const blank = await post('/api/workspaces/brand/films', {})
    expect(blank.state.title).toBe('新片子')
    const named = await post('/api/workspaces/brand/films', { title: '竖版' })
    const talking = await open({ llm: new ScriptedLLM([final('好'), final('好')]) })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    const say = async (film: string, message: string): Promise<Array<Record<string, any>>> => {
      const res = await fetch(`${talk}/api/workspaces/brand/films/${film}/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) })
      const text = await res.text()
      return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
    }

    // 占位名的新片子:第一句话里去掉指挥语后的短句就是片名,事件里立刻报出来
    const events = await say(blank.name, '做一支 20 秒的咖啡机讲解,竖屏')
    expect(events).toContainEqual({ type: 'title', title: '20 秒的咖啡机讲解' })
    const renamed = await get(`/api/workspaces/brand/films/${blank.name}`)
    expect(renamed.title).toBe('20 秒的咖啡机讲解')
    expect(renamed.brief).toBe('做一支 20 秒的咖啡机讲解,竖屏')

    // 用户自己起过名的片子:第一句话不改它的名字
    await say(named.name, '再快一点')
    expect((await get(`/api/workspaces/brand/films/${named.name}`)).title).toBe('竖版')
    await talking.close()
  })

  it('已交付的成片在状态里,文件也能取到', async () => {
    await post('/api/workspaces', { title: 'chat', film: true })
    const film = await post('/api/workspaces/chat/films', {})
    const dir = join(root, 'chat', film.name)
    makeFilm(dir)
    const out = withFilmRecord('chat', film.name, dir, (ws) => {
      const name = ws.outName()
      writeFileSync(join(dir, name), 'mp4')
      ws.rememberRender('k', name)
      return name
    })
    const state = await get(`/api/workspaces/chat/films/${film.name}`)
    expect(state.out).toMatchObject({ name: out })
    expect(state.diagnostics.out).toBe(out)
    expect(state.steps.now).toBeNull()
    const file = await fetch(`${base}/files/chat/${film.name}/${out}`)
    expect(file.status).toBe(200)
    expect(await file.text()).toBe('mp4')
  })

  it('整片渲染失败后旧成片不算已交付,但还能回看', async () => {
    await post('/api/workspaces', { title: 'chat', film: true })
    const film = await post('/api/workspaces/chat/films', {})
    const dir = join(root, 'chat', film.name)
    makeFilm(dir)
    // 旧成片还在,但库里的渲染记录记着上一次整片渲染失败
    const out = withFilmRecord('chat', film.name, dir, (ws) => {
      const name = ws.outName()
      writeFileSync(join(dir, name), 'old')
      ws.rememberRender('k', name)
      ws.rememberRenderFailure({ out: name, message: '渲染器退出码 1' })
      return name
    })
    const state = await get(`/api/workspaces/chat/films/${film.name}`)
    expect(state.out).toMatchObject({ name: out })
    expect(state.renderFailed).toMatchObject({ message: '渲染器退出码 1' })
    // 还在做:不能因为旧成片在就显示成已交付
    expect(state.steps.now).toBe('making')
  })

  it('先打一句招呼不算需求:不改片名、不写 brief;后面第一句正经需求才定名', async () => {
    await post('/api/workspaces', { title: 'chat', film: true })
    const blank = await post('/api/workspaces/chat/films', {})
    const talking = await open({ llm: new ScriptedLLM([final('你好'), final('我能做片子'), final('好')]) })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    const say = async (message: string): Promise<Array<Record<string, any>>> => {
      const res = await fetch(`${talk}/api/workspaces/chat/films/${blank.name}/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) })
      const text = await res.text()
      return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
    }

    // 一句 hi:不是需求,也不是片名
    expect((await say('hi')).some((event) => event.type === 'title')).toBe(false)
    const greeted = await get(`/api/workspaces/chat/films/${blank.name}`)
    expect(greeted.title).toBe('新片子')
    expect(greeted.brief).toBeNull()

    // 问助手能做什么,也不是这部片子的需求
    expect((await say('你能做什么')).some((event) => event.type === 'title')).toBe(false)
    expect((await get(`/api/workspaces/chat/films/${blank.name}`)).brief).toBeNull()

    // 后面这句才是需求:片名(去掉"做一支…的短片"这类指挥语)与 brief 一起落下
    const events = await say('做一支小猫在雨里等主人的短片')
    expect(events).toContainEqual({ type: 'title', title: '小猫在雨里等主人' })
    const named = await get(`/api/workspaces/chat/films/${blank.name}`)
    expect(named.title).toBe('小猫在雨里等主人')
    expect(named.brief).toBe('做一支小猫在雨里等主人的短片')
    await talking.close()
  })

  it('问句不拿来当片名,但需求照样落盘;下一句是返修,不会反被当成需求', async () => {
    await post('/api/workspaces', { title: 'chat', film: true })
    const blank = await post('/api/workspaces/chat/films', {})
    const talking = await open({ llm: new ScriptedLLM([final('好'), final('好')]) })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    const say = async (message: string): Promise<Array<Record<string, any>>> => {
      const res = await fetch(`${talk}/api/workspaces/chat/films/${blank.name}/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) })
      return (await res.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
    }
    try {
      const asked = await say('能不能做一个关于黑洞的视频？')
      expect(asked.some((event) => event.type === 'title')).toBe(false)
      const first = await get(`/api/workspaces/chat/films/${blank.name}`)
      expect(first.title).toBe('新片子')
      // 取不出片名不等于没有需求:问号不能被切掉后当成名字,但这句话要记下来
      expect(first.brief).toBe('能不能做一个关于黑洞的视频？')

      // 第二句是返修:需求已经记着,不再改需求,也不再改片名
      await say('把开头改慢一点')
      const second = await get(`/api/workspaces/chat/films/${blank.name}`)
      expect(second.brief).toBe('能不能做一个关于黑洞的视频？')
      expect(second.title).toBe('新片子')
    } finally {
      await talking.close()
    }
  })

  it('「你好，做一个…」跳过问候子句取名,需求记整句', async () => {
    await post('/api/workspaces', { title: 'chat', film: true })
    const blank = await post('/api/workspaces/chat/films', {})
    const talking = await open({ llm: new ScriptedLLM([final('好')]) })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    try {
      const res = await fetch(`${talk}/api/workspaces/chat/films/${blank.name}/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '你好，做一个宇宙视频' }) })
      const events = (await res.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
      expect(events.some((event) => event.type === 'title' && event.title === '宇宙')).toBe(true)
      const state = await get(`/api/workspaces/chat/films/${blank.name}`)
      expect(state.title).toBe('宇宙')
      expect(state.brief).toBe('你好，做一个宇宙视频')
    } finally {
      await talking.close()
    }
  })

  it('空片子里只打招呼:不跑模型,只回一句短话,并记进对话', async () => {
    await post('/api/workspaces', { title: 'chat', film: true })
    const blank = await post('/api/workspaces/chat/films', {})
    const llm = new ScriptedLLM([final('好')])
    const talking = await open({ llm })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    const say = async (message: string): Promise<Array<Record<string, any>>> => {
      const res = await fetch(`${talk}/api/workspaces/chat/films/${blank.name}/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) })
      const text = await res.text()
      return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
    }
    try {
      const events = await say('hi')
      expect(events.map((event) => event.type)).toEqual(['user', 'assistant', 'done'])
      expect(events.find((event) => event.type === 'assistant')?.text).toContain('想做点什么')
      // 一句招呼不值得跑一轮模型,也就不会列出一串确认问题
      expect(llm.requests.length).toBe(0)
      // 这句与回复都进了对话,刷新回来还在
      const state = await get(`/api/workspaces/chat/films/${blank.name}`)
      expect(state.conversation.map((item: { text: string }) => item.text)).toEqual(['hi', expect.stringContaining('想做点什么')])
      // 后面一句正经需求照常跑模型
      const next = await say('做一支关于猫的短片')
      expect(llm.requests.length).toBe(1)
      expect(next.at(-1)).toMatchObject({ type: 'done', status: 'done' })
    } finally {
      await talking.close()
    }
  })

  it('空片子里问产品能力:不写需求、不定名,但照常交给模型回答', async () => {
    await post('/api/workspaces', { title: 'chat', film: true })
    const blank = await post('/api/workspaces/chat/films', {})
    const llm = new ScriptedLLM([final('画面是每镜一个网页,用代码逐帧画出来;也能接 p5、Three.js 这些库。')])
    const talking = await open({ llm })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    try {
      const res = await fetch(`${talk}/api/workspaces/chat/films/${blank.name}/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '你有哪些渲染引擎' }) })
      const events = (await res.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
      // 能力提问不是打招呼:仍然跑一轮模型,由它如实回答
      expect(events.some((event) => event.type === 'done')).toBe(true)
      expect(llm.requests.length).toBe(1)
      const state = await get(`/api/workspaces/chat/films/${blank.name}`)
      // 不把这句当成需求或片名
      expect(state.brief ?? null).toBeNull()
      expect(state.title).toBe('新片子')
      expect(events.some((event) => event.type === 'title')).toBe(false)
    } finally {
      await talking.close()
    }
  })

  it('以前被误写成需求的问候:下一句正经需求直接覆盖', async () => {
    await post('/api/workspaces', { title: 'chat', film: true })
    const blank = await post('/api/workspaces/chat/films', {})
    // 老数据:片名与需求都是一句试探(旧逻辑把它当成了需求)
    mkdirSync(join(root, 'chat', blank.name, '.state'), { recursive: true })
    writeFileSync(join(root, 'chat', blank.name, '.state', 'film.json'), JSON.stringify({ label: '你能做什么', brief: '你能做什么' }))
    const talking = await open({ llm: new ScriptedLLM([final('好')]) })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    try {
      await fetch(`${talk}/api/workspaces/chat/films/${blank.name}/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '做一支关于猫的短片' }) })
      expect((await get(`/api/workspaces/chat/films/${blank.name}`)).brief).toBe('做一支关于猫的短片')
    } finally {
      await talking.close()
    }
  })

  it('片子层:空片子里描述需求不另开一部,用 update_film 改这一部的名与需求', async () => {
    await post('/api/workspaces', { title: 'brand', film: true })
    const blank = await post('/api/workspaces/brand/films', {})
    const talking = await open({
      llm: new ScriptedLLM([
        { role: 'assistant', content: null, tool_calls: [toolCall('a', 'create_film', { title: '小狗啃骨头', brief: '做一只狗啃骨头的视频' })] },
        { role: 'assistant', content: null, tool_calls: [toolCall('b', 'update_film', { title: '小狗啃骨头', brief: '做一只狗啃骨头的视频' })] },
        final('这一部就做小狗啃骨头'),
      ]),
    })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    try {
      const res = await fetch(`${talk}/api/workspaces/brand/films/${blank.name}/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '我想做一只狗啃骨头的视频' }) })
      const text = await res.text()
      const events = text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
      // 空片子里开新片会被拒;改成改这一部
      expect(events.filter((event) => event.type === 'tool').map((event) => [event.name, event.ok])).toEqual([['create_film', false], ['update_film', true]])
      // 改名立刻报到界面,不用等这一轮结束
      expect(events).toContainEqual({ type: 'title', title: '小狗啃骨头' })
    } finally {
      await talking.close()
    }
    // 工作区里没有多出一部;当前这一部的名字与需求都改成了这次说的
    const workspace = await get('/api/workspaces/brand')
    expect(workspace.films.map((film: { name: string }) => film.name).sort()).toEqual(['film', 'main'])
    const state = await get(`/api/workspaces/brand/films/${blank.name}`)
    expect(state.title).toBe('小狗啃骨头')
    expect(state.brief).toBe('做一只狗啃骨头的视频')
  })

  it('直接新建的工作区:第一句话成为工作区名字与这部片子的需求', async () => {
    await post('/api/workspaces', { film: true })
    const talking = await open({ llm: new ScriptedLLM([final('好')]) })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    const started = await fetch(`${talk}/api/workspaces/untitled/films/main/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '做一支关于猫的三十秒短片' }) })
    expect((await started.text()).trim().length).toBeGreaterThan(0)
    const state = await get('/api/workspaces/untitled/films/main')
    // 名字取"去掉指挥语"的那一段,不是照抄这句话
    expect(state.workspace.title).toBe('关于猫的三十秒')
    // 第一句话是这部片子的需求,记在 film.json;它不冒充工作区描述
    expect(state.brief).toBe('做一支关于猫的三十秒短片')
    expect(state.workspace.description).toBeNull()
    // 片名也跟着取:还是「未命名」的那部片子用同一个名字
    expect(state.title).toBe('关于猫的三十秒')
    await talking.close()
  })

  it('只剩指挥语的那句话不当片名:等 agent 或下一句正经需求再定名', async () => {
    await post('/api/workspaces', { title: 'brand', film: true })
    const blank = await post('/api/workspaces/brand/films', {})
    const talking = await open({ llm: new ScriptedLLM([final('好')]) })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    try {
      const res = await fetch(`${talk}/api/workspaces/brand/films/${blank.name}/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '做一支' }) })
      const events = (await res.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
      expect(events.some((event) => event.type === 'title')).toBe(false)
      expect((await get(`/api/workspaces/brand/films/${blank.name}`)).title).toBe('新片子')
    } finally {
      await talking.close()
    }
  })
})

describe('工作台:中止、重连与接口防护', () => {
  const PATH = '/api/workspaces/demo/films/main'
  const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
  const write = (content: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content })] })
  const ask = (id: string, question: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'ask_user', { question })] })
  const final = (text: string): LLMMessage => ({ role: 'assistant', content: text })
  const JSON_HEADERS = { 'content-type': 'application/json' }

  /** 逐条读 SSE:等到 count 条事件,或超时。等待期间复用同一个挂起的读取,免得数据被丢掉的读取吞掉 */
  function sse(res: Response, timeoutMs = 5_000) {
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let pending: ReturnType<typeof reader.read> | null = null
    return async (count: number): Promise<Array<{ id: number; event: Record<string, any> }>> => {
      const got: Array<{ id: number; event: Record<string, any> }> = []
      const deadline = Date.now() + timeoutMs
      while (got.length < count) {
        const left = deadline - Date.now()
        if (left <= 0) throw new Error(`只收到 ${got.length}/${count} 条事件`)
        const next = await Promise.race([(pending ??= reader.read()), sleep(Math.min(left, 100)).then(() => null)])
        if (next === null) continue
        pending = null
        if (next.done) break
        buffer += decoder.decode(next.value, { stream: true })
        let index
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          const lines = frame.split('\n')
          const data = lines.find((line) => line.startsWith('data: '))
          if (data) got.push({ id: Number(lines.find((line) => line.startsWith('id: '))?.slice(4)), event: JSON.parse(data.slice(6)) })
        }
      }
      return got
    }
  }

  /** 建一个工作区并开一台带模型的工作台:返回这台工作台上的常用地址。calls 是模型被请求到的次数 */
  async function studioWith(llm: LLM) {
    await post('/api/workspaces', { title: 'demo', film: true })
    let calls = 0
    const talking = await open({ llm: { chat: (request: LLMRequest) => (calls++, llm.chat(request)) } })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    const send = (action: string, body: unknown): Promise<Record<string, any>> =>
      fetch(`${talk}${PATH}/${action}`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }).then((res) => res.json() as Promise<Record<string, any>>)
    return {
      talk,
      events: `${talk}${PATH}/events`,
      state: (): Promise<Record<string, any>> => fetch(`${talk}${PATH}`).then((res) => res.json() as Promise<Record<string, any>>),
      start: (): Promise<Record<string, any>> => send('agent', { message: '做个短片', stream: false }),
      stop: (): Promise<Record<string, any>> => send('stop', {}),
      close: (): Promise<void> => talking.close(),
      calls: (): number => calls,
    }
  }

  /** 等到模型来要第二次回复:这时第一件事已经做完,结果也记进了这一轮的事件 */
  async function untilSecondCall(room: { calls: () => number }): Promise<void> {
    for (let tries = 0; room.calls() < 2; tries++) {
      if (tries > 500) throw new Error('第一件事一直没有做完')
      await sleep(10)
    }
  }

  /** 模型的第二次请求悬着不答,直到被中止 */
  const held = (responses: LLMMessage[]): LLM => {
    const scripted = new ScriptedLLM(responses)
    let calls = 0
    return {
      chat: (request) => {
        calls++
        return calls === 2
          ? new Promise((_done, reject) => request.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }))
          : scripted.chat(request)
      },
    }
  }

  it('叫停进行中的一轮:在途的模型请求被打断,做完的改动留在片子里', async () => {
    const room = await studioWith(held([write(PAGE), final('做好了')]))
    try {
      expect(await room.start()).toEqual({ ok: true, started: true })
      await untilSecondCall(room)
      // 一轮进行中:状态只给这一轮之前的对话,这一轮的进展在事件里
      const mid = await room.state()
      expect(mid.busy).toBe(true)
      // 用户说的话、模型请求在途、工具开工、工具结果,以及此刻又有一个模型请求在途
      expect(mid.seq).toBe(5)
      expect(mid.conversation).toEqual([])
      const watching = sse(await fetch(room.events))
      // 订阅时一轮已在进行:从头补发这一轮(第一句是用户说的话,在途的通知也在里面)
      expect((await watching(5)).map((item) => item.event.type)).toEqual(['user', 'thinking', 'tool_start', 'tool', 'thinking'])
      expect(await room.stop()).toEqual({ ok: true })
      // 叫停也要收尾:先报这一轮已经花掉的用量,再给"已中止"
      const ending = await watching(2)
      expect(ending.map((item) => item.event.type)).toEqual(['usage', 'done'])
      expect(ending.at(-1)!.event).toMatchObject({ type: 'done', status: 'aborted' })
      const after = await room.state()
      expect(after.busy).toBe(false)
      expect(after.undo).toEqual({ round: 1, rounds: [1], label: '做个短片' })
      expect(after.pending).toBeNull()
      // 做完的改动留在片子里:撤销这一轮能收回去
      expect(existsSync(join(root, 'demo/main/shots/one.html'))).toBe(true)
      expect(await room.stop()).toEqual({ error: '现在没有在进行的一轮' })
    } finally {
      await room.close()
    }
  })

  it('订阅:进行中从头补发这一轮;重连时只补没看过的;全看过就只等新事件', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((done) => (release = done))
    const scripted = new ScriptedLLM([write(PAGE), ask('q', '要竖屏吗?')])
    let calls = 0
    const room = await studioWith({ chat: (request) => (++calls === 1 ? scripted.chat(request) : gate.then(() => scripted.chat(request))) })
    try {
      expect(await room.start()).toEqual({ ok: true, started: true })
      await untilSecondCall(room)
      const live = sse(await fetch(room.events))
      // 从头补发这一轮:用户说的话、在途的通知、做完的第一件事,以及此刻在途的模型请求
      const replayed = await live(5)
      expect(replayed.map((item) => [item.id, item.event.type])).toEqual([[1, 'user'], [2, 'thinking'], [3, 'tool_start'], [4, 'tool'], [5, 'thinking']])
      expect(replayed[3]!.event).toMatchObject({ type: 'tool', name: 'write_file' })
      // 放行后从订阅里实时收到后面的事:第二件事是提问(先说开工,再给结果),然后报用量,最后是暂停
      release()
      const rest = await live(4)
      expect(rest.map((item) => [item.id, item.event.type, item.event.name])).toEqual([
        [6, 'tool_start', 'ask_user'],
        [7, 'tool', 'ask_user'],
        [8, 'usage', undefined],
        [9, 'pause', undefined],
      ])

      // 重连时说"第 4 条看过了":只补第 5 条起
      const caughtUp = sse(await fetch(room.events, { headers: { 'last-event-id': '4' } }))
      expect((await caughtUp(5)).map((item) => item.id)).toEqual([5, 6, 7, 8, 9])
      // 全都看过:什么都不补
      const nothing = sse(await fetch(room.events, { headers: { 'last-event-id': '9' } }), 300)
      await expect(nothing(1)).rejects.toThrow('只收到 0/1')
    } finally {
      release()
      await room.close()
    }
  })

  it('拒绝域名重绑定和别的网页发起的请求;本机地址照常', async () => {
    expect(trustedHost('127.0.0.1:8787', '127.0.0.1')).toBe(true)
    expect(trustedHost('localhost:8787', '127.0.0.1')).toBe(true)
    expect(trustedHost('[::1]:8787', '::1')).toBe(true)
    expect(trustedHost('evil.example:8787', '127.0.0.1')).toBe(false)
    expect(trustedHost(undefined, '127.0.0.1')).toBe(false)
    // 绑到所有网卡(局域网里一起用):认 IP,不认域名
    expect(trustedHost('192.168.1.9:8787', '0.0.0.0')).toBe(true)
    expect(trustedHost('evil.example:8787', '0.0.0.0')).toBe(false)
    expect(trustedOrigin('http://127.0.0.1:54321', '127.0.0.1:54321')).toBe(true)
    expect(trustedOrigin('https://evil.example', '127.0.0.1:54321')).toBe(false)
    expect(trustedOrigin(undefined, '127.0.0.1:54321')).toBe(true)
    expect(trustedOrigin('not a url', '127.0.0.1:54321')).toBe(false)

    const port = Number(base.split(':').pop())
    const raw = (method: string, path: string, headers: Record<string, string>, body = ''): Promise<number> =>
      new Promise((done, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), ...headers } }, (res) => {
          res.resume()
          res.on('end', () => done(res.statusCode ?? 0))
        })
        req.on('error', reject)
        req.end(body)
      })
    // Host 是别人的域名(域名重绑定):GET 也拒绝,读不到任何文件
    expect(await raw('GET', '/api/library', { host: `evil.example:${port}` })).toBe(403)
    // POST 带别的 Origin:拒绝;不带或带自己的地址:放行
    expect(await raw('POST', '/api/workspaces', { origin: 'https://evil.example' }, '{}')).toBe(403)
    expect(await raw('POST', '/api/workspaces', { origin: `http://127.0.0.1:${port}` }, '{}')).toBe(200)
    expect(await raw('POST', '/api/workspaces', {}, '{}')).toBe(200)
  })

  it('请求体超过上限:413,不落任何东西', async () => {
    const small = await open({ maxBodyBytes: 1024 })
    try {
      const res = await fetch(`${small.url}/api/workspaces`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ title: 'big', description: 'x'.repeat(3000) }) })
      expect(res.status).toBe(413)
      expect(((await res.json()) as { error: string }).error).toContain('超过')
      expect(existsSync(join(root, 'big'))).toBe(false)
    } finally {
      await small.close()
    }
  })
})

describe('工作台:设置里配模型与可选项', () => {
  const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
  const JSON_HEADERS = { 'content-type': 'application/json' }
  // 保存设置会动本进程的环境变量:测完还原
  const saved = Object.fromEntries(SETTING_KEYS.map((key) => [key, process.env[key]]))
  // 外面的 get/post 指向 beforeEach 那台工作台;这里带的 .env 的要按它自己的地址请求
  const on = (studio: { url: string }) => {
    const base = studio.url
    const get = (path: string): Promise<Record<string, any>> => fetch(base + path).then((res) => res.json() as Promise<Record<string, any>>)
    const post = (path: string, body: unknown): Promise<Record<string, any>> =>
      fetch(base + path, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }).then((res) => res.json() as Promise<Record<string, any>>)
    return { get, post }
  }
  afterEach(() => {
    for (const key of SETTING_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('读不回传密钥原文;保存写进 .env 并立刻生效,不用重启;原有的行保留', async () => {
    const envFile = join(root, '.env')
    writeFileSync(envFile, '# 我自己的注释\nKEEP_ME=1\nMOTIONSHOT_LLM_MODEL=old\n')
    // 界面读的是生效中的环境变量(启动器从 .env 载入的那一份),不是每次去读文件
    process.env.MOTIONSHOT_LLM_MODEL = 'old'
    const server = await open({ envFile })
    const room = on(server)
    try {
      const before = await room.get('/api/settings')
      expect(before.editable).toBe(true)
      expect(before.envFile).toBe(envFile)
      expect(before.secrets.MOTIONSHOT_LLM_KEY).toBe(false)
      expect(before.values.MOTIONSHOT_LLM_MODEL).toBe('old')
      expect(before.groups.flatMap((group: { fields: Array<{ key: string }> }) => group.fields.map((field) => field.key))).toContain('PEXELS_API_KEY')
      expect((await room.get('/api/library')).llm).toBe(false)

      const saved = await room.post('/api/settings', {
        values: { MOTIONSHOT_LLM_KEY: 'sk-test-1', MOTIONSHOT_LLM_BASE_URL: 'http://127.0.0.1:9/v1', MOTIONSHOT_LLM_MODEL: 'fake-model', PEXELS_API_KEY: 'px-1', MOTIONSHOT_TTS_VOICE: 'zh-CN Yoyo' },
      })
      expect(saved.ok).toBe(true)
      expect(saved.secrets).toMatchObject({ MOTIONSHOT_LLM_KEY: true, PEXELS_API_KEY: true, MOTIONSHOT_TTS_KEY: false })
      expect(JSON.stringify(saved)).not.toContain('sk-test-1')
      // 文件:注释、别的键、没有提交的键都还在;提交的换了值,缺的补上
      const text = readFileSync(envFile, 'utf8')
      expect(text).toContain('# 我自己的注释\nKEEP_ME=1\n')
      expect(text).toContain('MOTIONSHOT_LLM_MODEL=fake-model')
      expect(text).toContain('MOTIONSHOT_LLM_KEY=sk-test-1')
      expect(text).toContain('MOTIONSHOT_TTS_VOICE="zh-CN Yoyo"')
      // 立刻生效:模型接上了,素材检索也可用了
      const library = await room.get('/api/library')
      expect(library.llm).toBe(true)
      expect(library.capabilities.stock.available).toBe(true)
      await room.post('/api/workspaces', { title: 'demo', film: true })
      expect((await room.get('/api/workspaces/demo/films/main')).llm).toBe(true)

      // 没提交的项不动(密钥原文不会回到界面,所以提交时带上它就是"清掉");清掉可选项
      const cleared = await room.post('/api/settings', { values: { PEXELS_API_KEY: '' } })
      expect(cleared.secrets).toMatchObject({ MOTIONSHOT_LLM_KEY: true, PEXELS_API_KEY: false })
      expect(readFileSync(envFile, 'utf8')).toContain('MOTIONSHOT_LLM_KEY=sk-test-1')
      expect((await room.get('/api/library')).capabilities.stock.available).toBe(false)
      // 密钥与模型名一起清掉 = 不配模型,回到只能浏览
      await room.post('/api/settings', { values: { MOTIONSHOT_LLM_KEY: '', MOTIONSHOT_LLM_MODEL: '' } })
      const off = await room.get('/api/settings')
      expect(off.secrets.MOTIONSHOT_LLM_KEY).toBe(false)
      expect(off.values.MOTIONSHOT_LLM_MODEL).toBe('')
      expect((await room.get('/api/library')).llm).toBe(false)
    } finally {
      await server.close()
    }
  })

  it('不合法的提交:400、说清楚原因,文件不动', async () => {
    const envFile = join(root, '.env')
    writeFileSync(envFile, 'KEEP=1\n')
    const server = await open({ envFile })
    const room = on(server)
    try {
      const send = async (values: unknown) => {
        const res = await fetch(`${server.url}/api/settings`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ values }) })
        return { status: res.status, body: (await res.json()) as { error?: string } }
      }
      expect(await send({ MOTIONSHOT_LLM_KEY: 'k' })).toMatchObject({ status: 400, body: { error: 'Model API key and model name must be set together' } })
      expect(await send({ MOTIONSHOT_LLM_BASE_URL: 'nope' })).toMatchObject({ status: 400, body: { error: 'MOTIONSHOT_LLM_BASE_URL must be a valid http(s) URL' } })
      expect(await send({ NOT_A_KEY: 'x' })).toMatchObject({ status: 400, body: { error: 'Unknown setting: NOT_A_KEY' } })
      expect((await send({ MOTIONSHOT_LLM_KEY: 'a"b' })).body.error).toContain('cannot contain quotes')
      expect(readFileSync(envFile, 'utf8')).toBe('KEEP=1\n')
      expect((await room.get('/api/settings')).editable).toBe(true)
    } finally {
      await server.close()
    }
  })

  it('没指定 .env 的工作台只能看不能改;一轮进行中不让改', async () => {
    const plain = await open()
    try {
      expect((await on(plain).get('/api/settings')).editable).toBe(false)
      const res = await fetch(`${plain.url}/api/settings`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ values: { MOTIONSHOT_LLM_KEY: 'k', MOTIONSHOT_LLM_MODEL: 'm' } }) })
      expect(res.status).toBe(405)
    } finally {
      await plain.close()
    }
    await post('/api/workspaces', { title: 'demo', film: true })
    const PAGE = '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>'
    let calls = 0
    const scripted = new ScriptedLLM([{ role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content: PAGE })] }])
    const talking = await open({ llm: { chat: (request: LLMRequest) =>
          ++calls === 1 ? scripted.chat(request) : new Promise<LLMMessage>((_done, reject) => request.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })) }, envFile: join(root, '.env') })
    const room = on(talking)
    const state = (): Promise<Record<string, any>> => room.get('/api/workspaces/demo/films/main')
    try {
      expect(await room.post('/api/workspaces/demo/films/main/agent', { message: '做个短片', stream: false })).toEqual({ ok: true, started: true })
      for (let tries = 0; calls < 2 && tries < 500; tries++) await sleep(10)
      expect(await room.post('/api/settings', { values: { MOTIONSHOT_LLM_KEY: 'k', MOTIONSHOT_LLM_MODEL: 'm' } })).toEqual({ error: 'A round is still running — wait for it to finish before changing settings' })
      expect(existsSync(join(root, '.env'))).toBe(false)
      await room.post('/api/workspaces/demo/films/main/stop', {})
      for (let tries = 0; (await state()).busy && tries < 500; tries++) await sleep(10)
      expect(await room.post('/api/settings', { values: { MOTIONSHOT_LLM_KEY: 'k', MOTIONSHOT_LLM_MODEL: 'm' } })).toMatchObject({ ok: true })
    } finally {
      await talking.close()
    }
  })

  it('启动前就在环境变量里的项:.env 覆盖不了,读的时候标出来', async () => {
    process.env.PEXELS_API_KEY = 'from-shell'
    const envFile = join(root, '.env')
    const server = await open({ envFile, envFromShell: ['PEXELS_API_KEY'] })
    const room = on(server)
    try {
      const view = await room.get('/api/settings')
      expect(view.fromShell).toEqual(['PEXELS_API_KEY'])
      expect(view.secrets.PEXELS_API_KEY).toBe(true)
    } finally {
      await server.close()
    }
  })
})

// 真实出图(本机 Chromium + ffmpeg);默认跳过,MOTIONSHOT_NET=1 时运行
describe.skipIf(!process.env.MOTIONSHOT_NET)('真实渲染', () => {
  it('缩略图按片段取;重新渲染出成片并体检', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    makeFilm(join(root, 'demo/main'))
    // 跳转后拿到的是图片本身
    const image = await fetch(`${base}/api/workspaces/demo/films/main/thumb?clip=shot-one`)
    expect(image.headers.get('content-type')).toBe('image/png')
    expect((await image.arrayBuffer()).byteLength).toBeGreaterThan(1000)
    const render = await post('/api/workspaces/demo/films/main/render', {})
    expect(render).toMatchObject({ ok: true, mode: 'whole' })
    expect(render.report.duration).toBeCloseTo(2, 0)
    expect(render.state.out.name).toBe('main.mp4')
    expect(existsSync(join(root, 'demo/main/main.mp4'))).toBe(true)
  }, 60_000)
})

describe('工作台:工作区层的对话', () => {
  it('只聊共同约束并开新片子:事件里报出片子名,状态与对话都在工作区上', async () => {
    await post('/api/workspaces', { title: 'brand', description: '一个工作区' })
    const before = await get('/api/workspaces/brand')
    expect(before.films).toEqual([])
    expect(before.conversation).toEqual([])
    expect(before.busy).toBe(false)

    const talking = await open({
      llm: new ScriptedLLM([
        { role: 'assistant', content: null, tool_calls: [toolCall('a', 'update_workspace', { background: '频道做给独立开发者', audience: '独立开发者' })] },
        { role: 'assistant', content: null, tool_calls: [toolCall('b', 'create_film', { title: '预告', brief: '做一支 20 秒预告' })] },
        { role: 'assistant', content: '片子开好了,到那边接着做' },
      ]),
    })
    const talk = `http://127.0.0.1:${talking.url.split(':').pop()}`
    try {
      const res = await fetch(`${talk}/api/workspaces/brand/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '给独立开发者做片子,先来一支 20 秒预告' }) })
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      const text = await res.text()
      const events = text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, any>)
      expect(events.find((event) => event.type === 'tool')).toMatchObject({ name: 'update_workspace', ok: true })
      expect(events).toContainEqual({ type: 'film', film: 'yu-gao' })
      expect(events.at(-1)).toMatchObject({ type: 'done', status: 'done' })
    } finally {
      await talking.close()
    }
    // 工作区层的信息写回了工作区根;片子真的开出来了
    expect(JSON.parse(readFileSync(join(root, 'brand/.state/workspace.json'), 'utf8'))).toMatchObject({ background: '频道做给独立开发者', audience: '独立开发者' })
    expect(existsSync(join(root, 'brand/yu-gao/film.html'))).toBe(true)
    // 工作区层的对话落在工作区目录,不在任何片子里
    expect(existsSync(join(root, 'brand/.state/conversation/0001.jsonl'))).toBe(true)
    const after = await get('/api/workspaces/brand')
    expect(after.films.map((film: { name: string }) => film.name)).toEqual(['yu-gao'])
    expect(after.conversation.length).toBeGreaterThan(0)
  })

  it('没有模型时工作区层的创作端点也是 503', async () => {
    await post('/api/workspaces', { title: 'brand' })
    const res = await fetch(`${base}/api/workspaces/brand/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '聊聊' }) })
    expect(res.status).toBe(503)
  })
})

describe('工作台:整体规划', () => {
  it('规划整份保存,改过的行与总述记成用户手改;工作区页与片子页都读得到', async () => {
    await post('/api/workspaces', { title: 'Series' })
    const saved = await patch('/api/workspaces/series', { plan: { note: '先做前三部', films: [{ title: '开场', say: '为什么做这件事', seconds: 60 }, { title: '核心概念', say: '代码即画面' }] } })
    expect(saved.workspace.plan).toMatchObject({
      note: '先做前三部',
      films: [
        { id: 'p-01', title: '开场', say: '为什么做这件事', seconds: 60 },
        { id: 'p-02', title: '核心概念', say: '代码即画面' },
      ],
    })
    // 锁跟着规划一起带出来(同一个文件里的 human_locks),界面上可以标出哪些是用户手改的
    expect([...saved.workspace.plan.humanLocks].sort()).toEqual(['note', 'row:p-01', 'row:p-02'])
    const locksOf = (): string[] => ((JSON.parse(readFileSync(join(root, 'series/.state/series.json'), 'utf8')) as { human_locks?: string[] }).human_locks ?? []).sort()
    expect(locksOf()).toEqual(['note', 'row:p-01', 'row:p-02'])
    // 只改第二行:不再多记别的
    const again = await patch('/api/workspaces/series', { plan: { films: [{ id: 'p-01', title: '开场', say: '为什么做这件事', seconds: 60 }, { id: 'p-02', title: '核心概念', say: '代码即画面,配三个例子' }] } })
    expect(again.workspace.plan.films[1].say).toBe('代码即画面,配三个例子')
    expect(locksOf()).toEqual(['note', 'row:p-01', 'row:p-02'])
    expect((await get('/api/workspaces/series')).plan).toEqual(again.workspace.plan)
    // 行 id 重复直接拒绝
    const bad = await patch('/api/workspaces/series', { plan: { films: [{ id: 'p-01', title: 'a' }, { id: 'p-01', title: 'b' }] } })
    expect(bad.error).toContain('重复')
    // 片子页把它当只读参考带回来
    await post('/api/workspaces/series/films', {})
    const film = await get('/api/workspaces/series/films/film')
    expect(film.workspace.plan.films).toHaveLength(2)
    expect(film.topic).toBeNull()
  })
})

describe('工作台:旁白音色与试听', () => {
  it('保存片子音色;列出音色;试听返回音频字节', async () => {
    const sample = join(root, 'sample.wav')
    execFileSync(ffmpegPath(), ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', sample], { stdio: 'ignore' })
    const audio = readFileSync(sample)
    await studio.close()
    const ttsCaps = createCapabilities({
      env: {
        MOTIONSHOT_TTS_PROVIDER: 'openai', MOTIONSHOT_TTS_KEY: 'k', MOTIONSHOT_TTS_VOICE: 'nova',
        // 同一协议另起的入口:音色弹窗要按入口名列出来,而不是只认协议名
        MOTIONSHOT_TTS_PROVIDER_MIMO2_TYPE: 'mimo', MOTIONSHOT_TTS_PROVIDER_MIMO2_KEY: 'k', MOTIONSHOT_TTS_PROVIDER_MIMO2_LABEL: 'MiMo 备用',
      },
      fetchImpl: (async () => new Response(audio, { status: 200 })) as typeof globalThis.fetch,
    })
    studio = await open({ capabilities: ttsCaps })
    base = `http://127.0.0.1:${studio.url.split(':').pop()}`

    await post('/api/workspaces', { title: 'Voice', film: true })
    const saved = await post('/api/workspaces/voice/films/main/voice', { provider: 'openai', voice: 'nova' })
    expect(saved.ok).toBe(true)
    expect(saved.state).toMatchObject({ voiceProvider: 'openai', voice: 'nova' })

    const listed = await get('/api/tts/voices?provider=openai')
    expect(listed.provider).toBe('openai')
    expect(listed.voices).toEqual([{ id: 'nova', name: 'nova', provider: 'openai', words: 'none' }])

    const preview = await fetch(`${base}/api/tts/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'openai', voice: 'nova' }),
    })
    expect(preview.status).toBe(200)
    expect(preview.headers.get('content-type')).toBe('audio/mpeg')
    expect((await preview.arrayBuffer()).byteLength).toBe(audio.byteLength)

    // 没配置的供应商不能保存,也不能试听
    expect((await post('/api/workspaces/voice/films/main/voice', { provider: 'elevenlabs', voice: 'v1' })).error).toContain('MOTIONSHOT_ELEVENLABS_KEY')
    const missing = await fetch(`${base}/api/tts/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'elevenlabs', voice: 'v1' }),
    })
    expect(missing.status).toBe(400)

    // 另起的入口:在工作台里和内置的一样能选、能列音色、能存进片子
    const capabilities = (await get('/api/library')).capabilities
    expect(capabilities.tts.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'mimo2', protocol: 'mimo', label: 'MiMo 备用', available: true }),
    ]))
    const dynamic = await get('/api/tts/voices?provider=mimo2')
    expect(dynamic.provider).toBe('mimo2')
    expect(dynamic.voices).toHaveLength(9)
    expect(dynamic.voices[0].provider).toBe('mimo2')
    const chosen = await post('/api/workspaces/voice/films/main/voice', { provider: 'mimo2', voice: '冰糖' })
    expect(chosen.state).toMatchObject({ voiceProvider: 'mimo2', voice: '冰糖' })
  })
})

describe('模型选择', () => {
  const JSON_HEADERS = { 'content-type': 'application/json' }
  const LLM_KEYS = ['MOTIONSHOT_LLM_KEY', 'MOTIONSHOT_LLM_BASE_URL', 'MOTIONSHOT_LLM_MODEL', 'MOTIONSHOT_LLM_PROVIDER', 'MOTIONSHOT_LLM_REASONING_EFFORT', 'MOTIONSHOT_LLM_PROVIDER_GLM_BASE_URL', 'MOTIONSHOT_LLM_PROVIDER_GLM_KEY', 'MOTIONSHOT_LLM_PROVIDER_GLM_MODELS']
  const saved = Object.fromEntries(LLM_KEYS.map((key) => [key, process.env[key]]))
  const realFetch = globalThis.fetch
  afterEach(() => {
    vi.unstubAllGlobals()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const room = (server: { url: string }) => ({
    get: (path: string): Promise<Record<string, any>> => fetch(server.url + path).then((res) => res.json() as Promise<Record<string, any>>),
    post: (path: string, body: unknown): Promise<Record<string, any>> =>
      fetch(server.url + path, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }).then((res) => res.json() as Promise<Record<string, any>>),
  })
  /** 只拦模型接口那台主机,工作台自己的请求照常走 */
  const stubProvider = (handler: () => Response): void => {
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = String(input?.url ?? input)
      if (url.startsWith('http://provider.test')) return handler()
      return realFetch(input, init)
    })
  }

  it('没配模型:列表为空并说明原因', async () => {
    for (const key of LLM_KEYS) delete process.env[key]
    const server = await open()
    try {
      const data = await room(server).get('/api/models')
      expect(data).toMatchObject({ models: [], current: '' })
      expect(data.reason).toContain('No model configured yet')
    } finally {
      await server.close()
    }
  })

  it('列出接口的模型:现在用的排第一,其余按名字排;接口列不出来时只留现在用的', async () => {
    process.env.MOTIONSHOT_LLM_KEY = 'sk-test'
    process.env.MOTIONSHOT_LLM_BASE_URL = 'http://provider.test/v1'
    process.env.MOTIONSHOT_LLM_MODEL = 'my-model'
    stubProvider(() => new Response(JSON.stringify({ data: [{ id: 'zeta' }, { id: 'alpha' }, { id: '  ' }, { id: 3 }] }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const server = await open()
    try {
      const listed = await room(server).get('/api/models')
      expect(listed).toMatchObject({ current: 'my-model', models: ['my-model', 'alpha', 'zeta'] })
      expect(listed.reason).toBeUndefined()
    } finally {
      await server.close()
    }
    // 接口列不出来:只留现在用的,并说明可以直接输入(缓存按进程里的每台工作台各算一份)
    stubProvider(() => new Response('nope', { status: 500 }))
    const other = await open()
    try {
      const failed = await room(other).get('/api/models')
      expect(failed.models).toEqual(['my-model'])
      expect(failed.reason).toContain('you can type a model name directly')
    } finally {
      await other.close()
    }
  })

  it('换模型:写进 .env 并立刻生效;空名字、带引号与没密钥都被拒绝', async () => {
    const envFile = join(root, '.env')
    writeFileSync(envFile, '# 我自己的注释\nMOTIONSHOT_LLM_KEY=sk-test\nMOTIONSHOT_LLM_MODEL=old\n')
    process.env.MOTIONSHOT_LLM_KEY = 'sk-test'
    process.env.MOTIONSHOT_LLM_MODEL = 'old'
    delete process.env.MOTIONSHOT_LLM_BASE_URL
    const server = await open({ envFile })
    const api = room(server)
    try {
      expect((await api.post('/api/model', { model: '  ' })).error).toContain('cannot be empty')
      expect((await api.post('/api/model', { model: 'a"b' })).error).toContain('cannot contain quotes')

      const switched = await api.post('/api/model', { model: 'new-model' })
      expect(switched).toMatchObject({ ok: true, model: 'new-model', persisted: true })
      expect(process.env.MOTIONSHOT_LLM_MODEL).toBe('new-model')
      const text = readFileSync(envFile, 'utf8')
      expect(text).toContain('MOTIONSHOT_LLM_MODEL=new-model')
      expect(text).toContain('# 我自己的注释')

      delete process.env.MOTIONSHOT_LLM_KEY
      expect((await api.post('/api/model', { model: 'x' })).error).toContain('API key')
    } finally {
      await server.close()
    }
  })

  it('思考强度:模型列表带出当前档位;改档位写进 .env 并立刻生效;非法值不落盘', async () => {
    const envFile = join(root, '.env')
    writeFileSync(envFile, '# 我自己的注释\nMOTIONSHOT_LLM_KEY=sk-test\nMOTIONSHOT_LLM_BASE_URL=http://provider.test/v1\nMOTIONSHOT_LLM_MODEL=my-model\n')
    process.env.MOTIONSHOT_LLM_KEY = 'sk-test'
    process.env.MOTIONSHOT_LLM_BASE_URL = 'http://provider.test/v1'
    process.env.MOTIONSHOT_LLM_MODEL = 'my-model'
    delete process.env.MOTIONSHOT_LLM_REASONING_EFFORT
    stubProvider(() => new Response(JSON.stringify({ data: [{ id: 'my-model' }] }), { status: 200, headers: JSON_HEADERS }))
    const server = await open({ envFile })
    const api = room(server)
    try {
      expect(await api.get('/api/models')).toMatchObject({ reasoningEffort: '', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] })

      expect(await api.post('/api/reasoning', { effort: ' Max ' })).toEqual({ ok: true, reasoningEffort: 'max', persisted: true })
      expect(process.env.MOTIONSHOT_LLM_REASONING_EFFORT).toBe('max')
      expect((await api.get('/api/models')).reasoningEffort).toBe('max')
      let text = readFileSync(envFile, 'utf8')
      expect(text).toContain('MOTIONSHOT_LLM_REASONING_EFFORT=max')
      expect(text).toContain('# 我自己的注释')

      expect((await api.post('/api/reasoning', { effort: 'none' })).error).toContain('Reasoning effort must be one of')
      expect(process.env.MOTIONSHOT_LLM_REASONING_EFFORT).toBe('max')
      expect(readFileSync(envFile, 'utf8')).toContain('MOTIONSHOT_LLM_REASONING_EFFORT=max')

      expect(await api.post('/api/reasoning', { effort: '' })).toEqual({ ok: true, reasoningEffort: '', persisted: true })
      expect(process.env.MOTIONSHOT_LLM_REASONING_EFFORT).toBeUndefined()
      expect((await api.get('/api/models')).reasoningEffort).toBe('')
      text = readFileSync(envFile, 'utf8')
      expect(text).toContain('MOTIONSHOT_LLM_REASONING_EFFORT=')
    } finally {
      await server.close()
    }
  })

  it('另一部片子正在进行时也能换模型与思考强度:旧轮次跑完,下一轮按新配置重建', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const envFile = join(root, '.env')
    writeFileSync(envFile, 'MOTIONSHOT_LLM_KEY=sk-a\nMOTIONSHOT_LLM_MODEL=alpha\n')
    process.env.MOTIONSHOT_LLM_KEY = 'sk-a'
    process.env.MOTIONSHOT_LLM_MODEL = 'alpha'
    delete process.env.MOTIONSHOT_LLM_BASE_URL
    delete process.env.MOTIONSHOT_LLM_REASONING_EFFORT
    const PAGE = '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>'
    let calls = 0
    const scripted = new ScriptedLLM([{ role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content: PAGE })] }])
    const held: LLM = {
      model: 'alpha',
      chat: (request) =>
        ++calls === 1
          ? scripted.chat(request)
          : new Promise<LLMMessage>((_done, reject) => request.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })),
    }
    const busy = await open({ llm: held, envFile })
    const api = room(busy)
    const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
    try {
      expect(await api.post('/api/workspaces/demo/films/main/agent', { message: '做个短片', stream: false })).toEqual({ ok: true, started: true })
      let state = await api.get('/api/workspaces/demo/films/main')
      for (let tries = 0; (state.busy !== true || calls < 2) && tries < 500; tries++) {
        await sleep(10)
        state = await api.get('/api/workspaces/demo/films/main')
      }
      expect(state.busy).toBe(true)

      expect(await api.post('/api/model', { model: 'beta' })).toMatchObject({ ok: true, model: 'beta', persisted: true })
      expect(process.env.MOTIONSHOT_LLM_MODEL).toBe('beta')
      expect(await api.post('/api/reasoning', { effort: 'high' })).toEqual({ ok: true, reasoningEffort: 'high', persisted: true })
      expect(process.env.MOTIONSHOT_LLM_REASONING_EFFORT).toBe('high')

      expect(await api.post('/api/workspaces/demo/films/main/stop', {})).toEqual({ ok: true })
      for (let tries = 0; (await api.get('/api/workspaces/demo/films/main')).busy && tries < 500; tries++) await sleep(10)
      expect((await api.get('/api/workspaces/demo/films/main')).busy).toBe(false)
    } finally {
      await busy.close()
    }
  })

  it('多家入口:模型表合并两家;切模型同时换地址与密钥', async () => {
    const envFile = join(root, '.env')
    writeFileSync(envFile, [
      'MOTIONSHOT_LLM_KEY=sk-a',
      'MOTIONSHOT_LLM_BASE_URL=http://provider.test/v1',
      'MOTIONSHOT_LLM_MODEL=alpha',
      'MOTIONSHOT_LLM_PROVIDER_GLM_BASE_URL=http://provider.test/glm',
      'MOTIONSHOT_LLM_PROVIDER_GLM_KEY=sk-b',
      'MOTIONSHOT_LLM_PROVIDER_GLM_MODELS=glm-5.4',
      '',
    ].join('\n'))
    process.env.MOTIONSHOT_LLM_KEY = 'sk-a'
    process.env.MOTIONSHOT_LLM_BASE_URL = 'http://provider.test/v1'
    process.env.MOTIONSHOT_LLM_MODEL = 'alpha'
    process.env.MOTIONSHOT_LLM_PROVIDER_GLM_BASE_URL = 'http://provider.test/glm'
    process.env.MOTIONSHOT_LLM_PROVIDER_GLM_KEY = 'sk-b'
    process.env.MOTIONSHOT_LLM_PROVIDER_GLM_MODELS = 'glm-5.4'
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = String(input?.url ?? input)
      if (url === 'http://provider.test/v1/models') return new Response(JSON.stringify({ data: [{ id: 'alpha' }, { id: 'beta' }] }), { status: 200, headers: JSON_HEADERS })
      if (url === 'http://provider.test/glm/models') return new Response(JSON.stringify({ data: [{ id: 'glm-5.4' }, { id: 'glm-4.6' }] }), { status: 200, headers: JSON_HEADERS })
      return realFetch(input, init)
    })
    const server = await open({ envFile })
    const api = room(server)
    try {
      const listed = await api.get('/api/models')
      expect(listed.models).toEqual(['alpha', 'beta', 'glm-5.4', 'glm-4.6'])
      expect(listed.providers.map((provider: { id: string }) => provider.id)).toEqual(['default', 'glm'])
      expect(listed.provider).toBe('default')

      const switched = await api.post('/api/model', { model: 'glm-4.6', provider: 'glm' })
      expect(switched).toMatchObject({ ok: true, model: 'glm-4.6', provider: 'glm', persisted: true })
      expect(process.env.MOTIONSHOT_LLM_PROVIDER).toBe('glm')
      const text = readFileSync(envFile, 'utf8')
      expect(text).toContain('MOTIONSHOT_LLM_MODEL=glm-4.6')
      expect(text).toContain('MOTIONSHOT_LLM_PROVIDER=glm')
    } finally {
      await server.close()
    }
  })
})

describe('工作台:文案页接口', () => {
  const setup = async (): Promise<string> => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    writeFilmMeta(dir, { mode: 'script' })
    writeFileSync(
      join(dir, 'script.md'),
      ['## 01 · 钩子 · 6s', '口播:一句话说清它是什么', '画面:光标自己动', '', '## 02 · 拆解 · 10s', '口播:第一，看见屏幕。', ''].join('\n'),
    )
    return dir
  }

  it('状态带文案视图;手改一拍上锁、冲突返回原因、增删拍与逐拍退回', async () => {
    const dir = await setup()
    const initial = await get('/api/workspaces/demo/films/main')
    expect(initial.mode).toBe('script')
    expect(initial.script).toMatchObject({ file: 'script.md', exists: true, approved: false, stale: false, totalSeconds: 16 })
    expect(initial.script.beats.map((beat: Record<string, any>) => [beat.id, beat.state, beat.locked])).toEqual([['01', 'draft', false], ['02', 'draft', false]])
    expect(initial.steps.script).toBe(false)
    expect(initial.progress).toMatchObject({ mode: 'script', scriptDoc: true, script: false })

    const beat01 = initial.script.beats[0]
    const saved = await post('/api/workspaces/demo/films/main/script-beat', {
      op: 'save',
      id: '01',
      baseHash: beat01.hash,
      title: '钩子(改)',
      seconds: 7,
      fields: { say: '改过的口播', visual: '光标自己动', screen: '屏显' },
    })
    expect(saved).toMatchObject({ ok: true, changed: true })
    expect(saved.state.script.beats[0]).toMatchObject({ title: '钩子(改)', seconds: 7, locked: true, state: 'draft' })
    expect(saved.state.script.beats[0].fields).toMatchObject({ say: '改过的口播', screen: '屏显' })
    expect(readFileSync(join(dir, 'script.md'), 'utf8')).toContain('## 01 · 钩子(改) · 7s')
    // 只改标题/秒数时不传 fields:已有的字段原样保留
    const titleOnly = await post('/api/workspaces/demo/films/main/script-beat', { op: 'save', id: '01', baseHash: saved.state.script.beats[0].hash, title: '钩子(再改)' })
    expect(titleOnly.state.script.beats[0].fields).toMatchObject({ say: '改过的口播', visual: '光标自己动', screen: '屏显' })
    // 拿旧指纹保存会撞上 agent 的改动:说清楚要刷新
    const stale = await post('/api/workspaces/demo/films/main/script-beat', { op: 'save', id: '01', baseHash: beat01.hash, title: '拿旧指纹覆盖', fields: { say: 'x' } })
    expect(stale.error).toContain('刷新后再保存')

    const added = await post('/api/workspaces/demo/films/main/script-beat', { op: 'add', after: '01', id: '01a', title: '过渡', seconds: 2, fields: { say: '过渡一句' } })
    expect(added.state.script.beats.map((beat: Record<string, any>) => beat.id)).toEqual(['01', '01a', '02'])
    // 不给 id 插在 01 后:自动用 01b,接在末尾用下一个数字编号
    const autoAfter = await post('/api/workspaces/demo/films/main/script-beat', { op: 'add', after: '01', title: '插拍', seconds: 2, fields: { say: '插一句' } })
    expect(autoAfter.state.script.beats.map((beat: Record<string, any>) => beat.id)).toEqual(['01', '01b', '01a', '02'])
    const autoEnd = await post('/api/workspaces/demo/films/main/script-beat', { op: 'add', title: '尾拍', seconds: 2, fields: { say: '收尾一句' } })
    expect(autoEnd.state.script.beats.at(-1).id).toBe('03')
    await post('/api/workspaces/demo/films/main/script-beat', { op: 'remove', id: '01b' })
    await post('/api/workspaces/demo/films/main/script-beat', { op: 'remove', id: '03' })
    // 逐拍退回:回到 agent 这一轮改之前的样子
    writeFileSync(
      join(dir, '.state/script-agent.json'),
      JSON.stringify({ before: { round: '1', at: new Date().toISOString(), beats: { '01': { id: '01', title: '钩子', seconds: 6, fields: { say: '一句话说清它是什么', visual: '光标自己动' } } } } }),
    )
    const reverted = await post('/api/workspaces/demo/films/main/script-revert', { id: '01' })
    expect(reverted.state.script.beats[0]).toMatchObject({ title: '钩子', seconds: 6, revertable: false })
    const removed = await post('/api/workspaces/demo/films/main/script-beat', { op: 'remove', id: '01a' })
    expect(removed.state.script.beats.map((beat: Record<string, any>) => beat.id)).toEqual(['01', '02'])
  })

  it('批注增删改与已解决;确认文案记指纹,改一拍只有那一拍过期', async () => {
    await setup()
    const added = await post('/api/workspaces/demo/films/main/notes', { op: 'add', beat: '02', quote: '看见屏幕', note: '改短' })
    expect(added.notes[0]).toMatchObject({ id: 'n1', beat: '02', quote: '看见屏幕', note: '改短', status: 'open' })
    expect(added.state.script.beats[1].notes).toEqual(['n1'])
    const updated = await post('/api/workspaces/demo/films/main/notes', { op: 'update', id: 'n1', note: '再短一点' })
    expect(updated.notes[0].note).toBe('再短一点')
    const resolved = await post('/api/workspaces/demo/films/main/notes', { op: 'resolve', id: 'n1' })
    expect(resolved.notes[0]).toMatchObject({ status: 'resolved', outcome: 'kept' })
    const reopened = await post('/api/workspaces/demo/films/main/notes', { op: 'reopen', id: 'n1' })
    expect(reopened.notes[0].status).toBe('open')

    const approved = await post('/api/workspaces/demo/films/main/script-approve', {})
    expect(approved.ok).toBe(true)
    expect(approved.state.script).toMatchObject({ approved: true, stale: false, changed: [] })
    expect(approved.state.steps.script).toBe(true)
    expect(approved.state.progress.script).toBe(true)
    const beat02 = approved.state.script.beats[1]
    const edited = await post('/api/workspaces/demo/films/main/script-beat', { op: 'save', id: '02', baseHash: beat02.hash, fields: { say: '换了一句，再看。' } })
    expect(edited.state.script).toMatchObject({ approved: false, stale: true, changed: ['02'] })
    expect(edited.state.script.beats[1].state).toBe('edited')
    expect(edited.state.steps.script).toBe(false)
    const deleted = await post('/api/workspaces/demo/films/main/notes', { op: 'delete', id: 'n1' })
    expect(deleted.notes).toEqual([])
  })

  it('模式切换:写出执行文档后不能再切;缺口播不能确认;划词快改走小调用', async () => {
    const dir = await setup()
    const blocked = await post('/api/workspaces/demo/films/main/mode', { mode: 'visual' })
    expect(blocked.error).toContain('不能再切')
    const added = await post('/api/workspaces/demo/films/main/script-beat', { op: 'add', id: '03', title: '没有口播', seconds: 2, fields: { visual: '黑底' } })
    expect(added.ok).toBe(true)
    const missing = await post('/api/workspaces/demo/films/main/script-approve', {})
    expect(missing.error).toContain('还没有口播')
    await post('/api/workspaces/demo/films/main/script-beat', { op: 'remove', id: '03' })
    rmSync(join(dir, 'script.md'))
    const switched = await post('/api/workspaces/demo/films/main/mode', { mode: 'visual' })
    expect(switched.state.mode).toBe('visual')
    expect(switched.state.script).toMatchObject({ file: 'storyboard.md', exists: false })

    const quick = await open({ llm: new ScriptedLLM([{ role: 'assistant', content: '["更短的一句","更口语的一句","更有力的一句"]' }]) })
    try {
      const qbase = `http://127.0.0.1:${quick.url.split(':').pop()}`
      const reply = await fetch(`${qbase}/api/workspaces/demo/films/main/script-quick`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '一句话说清它是什么', action: 'shorter', context: '口播:一句话说清它是什么' }),
      }).then((res) => res.json() as Promise<Record<string, any>>)
      expect(reply.candidates).toEqual(['更短的一句', '更口语的一句', '更有力的一句'])
    } finally {
      await quick.close()
    }
  })

  it('随消息发出去的批注标成已发出', async () => {
    await setup()
    await post('/api/workspaces/demo/films/main/notes', { op: 'add', beat: '01', quote: '一句话', note: '更短' })
    const talking = await open({ llm: new ScriptedLLM([{ role: 'assistant', content: '改好了' }]) })
    try {
      const tbase = `http://127.0.0.1:${talking.url.split(':').pop()}`
      const response = await fetch(`${tbase}/api/workspaces/demo/films/main/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '请按批注改文案', noteIds: ['n1'] }),
      })
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      await response.text()
      const state = (await fetch(`${tbase}/api/workspaces/demo/films/main`).then((res) => res.json())) as Record<string, any>
      expect(state.script.notes[0]).toMatchObject({ id: 'n1', status: 'sent' })
    } finally {
      await talking.close()
    }
  })
  it('画面驱动:分镜页状态读 look;确认绑定文档与关键帧,改拍或重出关键帧就过期', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    writeFilmMeta(dir, { mode: 'visual' })
    writeFileSync(
      join(dir, 'storyboard.md'),
      [
        '## 01 · 开场 · 3s',
        '画面: 黑底出一行字',
        '短标题字: 开场',
        '关键帧: 2s 出字',
        '',
        '## 02 · 收尾 · 3s',
        '画面: 白底收束',
        '短标题字: 收尾',
        '关键帧: 1s 收束',
        '',
      ].join('\n'),
    )
    mkdirSync(join(dir, '.state/stills'), { recursive: true })
    writeFileSync(join(dir, '.state/stills/01.png'), 'png')
    writeFileSync(join(dir, '.state/stills/02.png'), 'png')
    withFilmRecord('demo', 'main', dir, (ws) => {
      ws.attachStill('01', '.state/stills/01.png')
      ws.attachStill('02', '.state/stills/02.png')
    })
    const initial = await get('/api/workspaces/demo/films/main')
    expect(initial.mode).toBe('visual')
    expect(initial.look).toMatchObject({ approved: false, stale: false, missingStills: [], changed: [], changedStills: [] })
    expect(initial.script).toMatchObject({ file: 'storyboard.md', approved: false, stale: false, missingStills: [] })
    expect(initial.script.beats[0]).toMatchObject({ id: '01', stills: ['.state/stills/01.png'], stillChanged: false })
    expect(initial.progress).toMatchObject({ look: false })
    expect(initial.steps.look).toBe(false)

    const approved = await post('/api/workspaces/demo/films/main/look-approve', {})
    expect(approved.ok).toBe(true)
    expect(approved.state.look).toMatchObject({ approved: true, stale: false, stills: { '01': ['.state/stills/01.png'], '02': ['.state/stills/02.png'] } })
    expect(approved.state.script).toMatchObject({ approved: true, stale: false })
    expect(approved.state.progress.look).toBe(true)
    expect(approved.state.steps.look).toBe(true)

    // 手改一拍分镜:look 过期,只有这一拍被标出
    const beat01 = approved.state.script.beats[0]
    const edited = await post('/api/workspaces/demo/films/main/script-beat', {
      op: 'save',
      id: '01',
      baseHash: beat01.hash,
      fields: { visual: '改成暖色底', screen: '开场', keyframe: '2s 出字' },
    })
    expect(edited.state.look).toMatchObject({ approved: false, stale: true, changed: ['01'], changedStills: [] })
    expect(edited.state.script).toMatchObject({ approved: false, stale: true, changed: ['01'] })
    expect(edited.state.script.beats[0]).toMatchObject({ state: 'edited', stillChanged: false })

    // 重出 01 的关键帧:关键帧变化也标在这一拍上
    writeFileSync(join(dir, '.state/stills/01-v2.png'), 'png')
    withFilmRecord('demo', 'main', dir, (ws) => ws.attachStill('01', '.state/stills/01-v2.png'))
    const stilled = await get('/api/workspaces/demo/films/main')
    expect(stilled.look).toMatchObject({ approved: false, stale: true, changedStills: ['01'] })
    expect(stilled.script.beats[0]).toMatchObject({ stills: ['.state/stills/01-v2.png'], stillChanged: true })

    // 重新确认当前版本后恢复有效
    const again = await post('/api/workspaces/demo/films/main/look-approve', {})
    expect(again.ok).toBe(true)
    expect(again.state.look).toMatchObject({ approved: true, stale: false, changed: [], changedStills: [] })
    expect(again.state.script).toMatchObject({ approved: true, stale: false })
    expect(again.state.script.beats[0]).toMatchObject({ stills: ['.state/stills/01-v2.png'], stillChanged: false })
  })

  it('文案驱动:文案没确认不能直接确认 look;缺关键帧不能确认;确认后改文案同样让 look 过期', async () => {
    const dir = await setup()
    const blocked = await post('/api/workspaces/demo/films/main/look-approve', {})
    expect(blocked.error).toContain('文案还没确认')
    const scripted = await post('/api/workspaces/demo/films/main/script-approve', {})
    expect(scripted.ok).toBe(true)
    const missing = await post('/api/workspaces/demo/films/main/look-approve', {})
    expect(missing.error).toContain('01、02')
    mkdirSync(join(dir, '.state/stills'), { recursive: true })
    writeFileSync(join(dir, '.state/stills/01.png'), 'png')
    writeFileSync(join(dir, '.state/stills/02.png'), 'png')
    withFilmRecord('demo', 'main', dir, (ws) => {
      ws.attachStill('01', '.state/stills/01.png')
      ws.attachStill('02', '.state/stills/02.png')
    })
    const state = await get('/api/workspaces/demo/films/main')
    expect(state.look.missingStills).toEqual([])
    expect(state.script.beats[0].stills).toEqual(['.state/stills/01.png'])
    const approved = await post('/api/workspaces/demo/films/main/look-approve', {})
    expect(approved.ok).toBe(true)
    expect(approved.state.look).toMatchObject({ approved: true, stale: false })
    expect(approved.state.script).toMatchObject({ approved: true, stale: false })
    expect(approved.state.steps.look).toBe(true)
    expect(approved.state.progress.look).toBe(true)
    // 只改画面/屏显等分镜字段:文案确认保持有效,只有 look 过期
    const beat01 = approved.state.script.beats[0]
    const visualEdit = await post('/api/workspaces/demo/films/main/script-beat', { op: 'save', id: '01', baseHash: beat01.hash, fields: { say: '一句话说清它是什么', visual: '改成暖色底', screen: '改编后的开场' } })
    expect(visualEdit.state.script).toMatchObject({ approved: true, stale: false })
    expect(visualEdit.state.look).toMatchObject({ approved: false, stale: true, changed: ['01'] })
    expect(visualEdit.state.progress.look).toBe(false)
    const reapproved = await post('/api/workspaces/demo/films/main/look-approve', {})
    expect(reapproved.ok).toBe(true)
    // 改口播:文案与 look 都过期(脚本页显示文案改动,确认页显示 look 改动)
    const beat02 = reapproved.state.script.beats[1]
    const edited = await post('/api/workspaces/demo/films/main/script-beat', { op: 'save', id: '02', baseHash: beat02.hash, fields: { say: '换一句再看。' } })
    expect(edited.state.script).toMatchObject({ approved: false, stale: true, changed: ['02'] })
    expect(edited.state.look).toMatchObject({ approved: false, stale: true, changed: ['02'] })
    expect(edited.state.progress.look).toBe(false)
  })
})

describe('工作台:后台任务失败不拖垮服务', () => {
  const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
  it('波形生成失败:记一笔、当作没有这张图,服务照常响应', async () => {
    await post('/api/workspaces', { title: 'demo', film: true })
    const dir = join(root, 'demo/main')
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'assets/bad.mp3'), '这不是音频')
    writeFileSync(join(dir, 'film.html'), '<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=640, height=360"></head><body><section id="sound"><audio at="0" id="bad" src="assets/bad.mp3"></audio></section></body></html>')
    const url = `${base}/api/workspaces/demo/films/main/thumb?clip=bad`
    // 第一次:图还没有,后台去生成
    expect((await fetch(url)).status).toBe(202)
    // 后台任务失败(量不出时长)之后:失败过的图一分钟内不再重试,直接回"没有画面"
    let status = 202
    for (let tries = 0; tries < 50 && status !== 404; tries++) {
      await sleep(100)
      status = (await fetch(url)).status
    }
    expect(status).toBe(404)
    // 服务还活着:状态接口照常(没人接的 Promise 拒绝会让 Node 直接退出,正在跑的那一轮也跟着没了)
    expect((await get('/api/workspaces/demo/films/main')).film).toBeTruthy()
  })
})

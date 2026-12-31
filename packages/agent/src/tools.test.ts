import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAudioRegistry, createCapabilities, type AudioSource, type Capabilities } from '@motionshot/capabilities'
import { BRIEF_MAX, FILM_FILE, addFilm, createWorkspace, libraryRoot, readFilmMeta, readPlan, readProject, readWorkspaceInfo, serializeFilm, writeFilm, writePlan, writeWorkspaceInfo, type FilmDoc } from '@motionshot/protocol'
import { defaultOut, filmKey } from '@motionshot/render'
import { ffmpegPath } from '@motionshot/review'
import { filmRecord, humanDecisions, libraryStore, openDatabase, openSqlite, workspaceRecord, type HumanDecisions } from '@motionshot/store'
import { audioSources } from './audio.js'
import { rememberVoice } from './context.js'
import { FilmWorkspace } from './film-workspace.js'
import { readMaterials, recordVideoRead, resetVideoReads, videoReadsUsed, writeMaterials, type MaterialItem, type MaterialKind } from './materials.js'
import type { LLM } from './llm.js'
import { LLMTimeoutError } from './llm.js'
import { buildCommand, executeTool, qualityProfile, readOnlyToolNames, toolDefinitions, workspaceScopeTools } from './tools/index.js'
import { lookDecisionOf, lookStatus } from './script.js'
import { MAX_BATCH_STILLS, limitsFrom, sampleOut, sampleRangeOf, fontFindings } from './tools/film.js'
import { beatsOnTimeline } from './tools/beats.js'
import { densityOf } from './tools/checks.js'
import { partSpan } from './tools/parts.js'

const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
/** 明确指向一个不存在的包目录:测试不读开发机自己的采样包 */
const NO_PACK = { MOTIONSHOT_SAMPLE_PACK: join(tmpdir(), 'motionshot-no-sample-pack') }
const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script type="module">window.film = { duration: 4, ready: Promise.resolve(), frame(t) { document.title = String(t) } };</script>
</body></html>`

/** 一镜的合规剪辑单;end 用来构造"片段超过页面时长"的坏例子 */
function film(end = 4): FilmDoc {
  return {
    width: 1280,
    height: 720,
    lang: 'zh',
    css: '',
    tracks: [
      {
        clips: [
          { id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end, shot: 'one', overrides: [], extra: {} },
        ],
      },
      { id: 'sound', clips: [] },
    ],
  }
}

let dir = ''
let workspace: FilmWorkspace
let human: HumanDecisions
let capabilities: Capabilities
const ctx = () => ({ workspace, capabilities, references: { lemoLib: null, filmDir: dir } })

/** 测试里的「用户」:这部片子在库里的记录,以及写人的决定的那条通道(内存库,不落盘) */
function filmOf(filmDir: string): { workspace: FilmWorkspace; human: HumanDecisions } {
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const ws = library.createWorkspace({ slug: 'test' })
  const film = library.createFilm({ workspaceId: ws.id, slug: 'film' })
  return { workspace: new FilmWorkspace(filmDir, filmRecord(database.driver, film.id)), human: humanDecisions(database.driver, film.id) }
}

/** 工作区层的记录:工作区目录当 home 时用(只有决策审计) */
function workspaceOf(home: string): FilmWorkspace {
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const ws = library.createWorkspace({ slug: 'test' })
  return new FilmWorkspace(home, workspaceRecord(database.driver, ws.id))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'motionshot-agent-'))
  const film = filmOf(dir)
  workspace = film.workspace
  human = film.human
  workspace.ensureFilm()
  capabilities = createCapabilities({ env: {}, fetchImpl, audioSources: audioSources(NO_PACK) })
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const run = (name: string, args: unknown = {}) => executeTool(name, args, ctx())

/** 开工一轮:之后 workspace 的写入记进变更集;delete_file 也只认这一轮新建的文件 */
function openRound(): void {
  workspace.beginChanges(workspace.record.beginRound().id)
}

/** 收工:这一轮标成 committed,之后的写入不再记账 */
function closeRound(): void {
  workspace.endChanges()
  workspace.record.commitRound(workspace.record.rounds().at(-1)!.id)
}

/** 写好逐拍文档并给每一拍挂上关键帧:分镜确认要求文档有拍、关键帧出齐 */
async function seedLookDoc(): Promise<void> {
  const saved = await run('patch_script', { add: [{ title: '开场', seconds: 4, fields: { visual: '黑底出一行字', screen: '开场', keyframe: '2s 出字' } }] })
  expect(saved.result.ok, JSON.stringify(saved.result)).toBe(true)
  mkdirSync(join(dir, '.state/stills'), { recursive: true })
  writeFileSync(join(dir, '.state/stills/01.png'), 'png')
  workspace.attachStill('01', '.state/stills/01.png')
}

/** 走一遍文档 + 关键帧并批准 look:确认记录绑定当前文档与每一镜的关键帧 */
async function approveLook(): Promise<void> {
  await seedLookDoc()
  human.approve('look', { summary: '分镜与关键帧已确认', decision: lookDecisionOf(workspace) })
}

/** 外部写手(渲染器)落成片:先写进缓存目录,再按内容记账搬进片子 */
function adoptFile(file: string, content: string): void {
  const staged = join(dir, '.state/cache/staged', file.split('/').pop()!)
  mkdirSync(join(dir, '.state/cache/staged'), { recursive: true })
  writeFileSync(staged, content)
  workspace.adopt(file, staged)
}

describe('删除文件', () => {
  it('删这一轮自己产出的文件:页面、多余的成片、自制的文本素材', async () => {
    openRound()
    // 这一轮新写的页面:变更集里记着「改前不存在」
    await run('write_file', { file: 'shots/extra.html', content: PAGE })
    expect(existsSync(join(dir, 'shots/extra.html'))).toBe(true)
    const page = await run('delete_file', { file: 'shots/extra.html' })
    expect(page.result).toMatchObject({ ok: true, deleted: true, file: 'shots/extra.html' })
    expect(existsSync(join(dir, 'shots/extra.html'))).toBe(false)

    // 多余的成片:名字带中文也没关系
    adoptFile('41个sorry-AI数学暗战.mp4', 'x')
    expect((await run('delete_file', { file: '41个sorry-AI数学暗战.mp4' })).result.ok).toBe(true)
    expect(existsSync(join(dir, '41个sorry-AI数学暗战.mp4'))).toBe(false)

    // 自己写的文本素材(登记为自制)可以删
    await run('write_file', { file: 'assets/logo.svg', content: '<svg/>', credit: { source: '自制', license: '项目自有' } })
    expect((await run('delete_file', { file: 'assets/logo.svg' })).result.ok).toBe(true)
    expect(existsSync(join(dir, 'assets/logo.svg'))).toBe(false)
  })

  it('剪辑单还引用着它时删掉:回一句说明,让模型去改剪辑单', async () => {
    openRound()
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const deleted = await run('delete_file', { file: 'shots/one.html' })
    expect(deleted.result.ok).toBe(true)
    expect(String(deleted.result.note)).toContain('剪辑单还引用着它')
    expect((deleted.result.issues as unknown[]).length).toBeGreaterThan(0)
  })

  it('开工前就有的东西一律不删:已交付的成片、用户自己的文件、上一轮做的页面', async () => {
    // 上一轮做的页面与用户自己的文件:开工前就有,变更集里没有「新建」这一笔
    writeFileSync(join(dir, 'film.mp4'), 'delivered')
    writeFileSync(join(dir, 'old.mp4'), 'users')
    await run('write_file', { file: 'shots/old.html', content: PAGE })
    openRound()

    for (const file of ['film.mp4', 'old.mp4', 'shots/old.html']) {
      const refused = await run('delete_file', { file })
      expect(refused.result.ok).toBe(false)
      expect(String(refused.result.error)).toContain('在这一轮开工前就有了')
      expect(existsSync(join(dir, file))).toBe(true)
    }
    expect(readFileSync(join(dir, 'film.mp4'), 'utf8')).toBe('delivered')

    // 这一轮新产出的照样能删
    await run('write_file', { file: 'shots/new.html', content: PAGE })
    expect((await run('delete_file', { file: 'shots/new.html' })).result.ok).toBe(true)
    expect(existsSync(join(dir, 'shots/new.html'))).toBe(false)
  })

  it('没有开着的一轮:删除只能在一次问答里做', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const refused = await run('delete_file', { file: 'shots/one.html' })
    expect(refused.result.ok).toBe(false)
    expect(String(refused.result.error)).toContain('没有开着的一轮')
    expect(existsSync(join(dir, 'shots/one.html'))).toBe(true)
  })

  it('工具落的素材、剪辑单、状态目录、第三方库都删不了', async () => {
    openRound()
    // 这一轮新建、但没登记为自制:工具落的素材
    workspace.write('assets/vo.mp3', 'x')
    const tool = await run('delete_file', { file: 'assets/vo.mp3' })
    expect(tool.result.ok).toBe(false)
    expect(String(tool.result.error)).toContain('没有登记为自制')
    expect(existsSync(join(dir, 'assets/vo.mp3'))).toBe(true)

    const cut = await run('delete_file', { file: 'film.html' })
    expect(cut.result.ok).toBe(false)
    expect(String(cut.result.error)).toContain('put_film')
    expect(existsSync(join(dir, 'film.html'))).toBe(true)

    mkdirSync(join(dir, '.state'), { recursive: true })
    writeFileSync(join(dir, '.state/checkpoints.json'), '{}')
    const state = await run('delete_file', { file: '.state/checkpoints.json' })
    expect(state.result.ok).toBe(false)
    expect(String(state.result.error)).toContain('隐藏路径')

    mkdirSync(join(dir, 'assets/lib/p5'), { recursive: true })
    writeFileSync(join(dir, 'assets/lib/p5/p5.min.js'), 'x')
    const lib = await run('delete_file', { file: 'assets/lib/p5/p5.min.js' })
    expect(lib.result.ok).toBe(false)
    expect(String(lib.result.error)).toContain('use_lib')
  })

  it('路径落在片子外与不存在的文件:说清原因,不删任何东西', async () => {
    const outside = await run('delete_file', { file: '../elsewhere.mp4' })
    expect(outside.result.ok).toBe(false)
    expect(String(outside.result.error)).toContain('片子外')
    const missing = await run('delete_file', { file: 'shots/nope.html' })
    expect(missing.result.ok).toBe(false)
    expect(String(missing.result.error)).toContain('文件不存在')
  })
})

describe('约束可退化', () => {
  it('体检阈值只认已知的键与有限数字', () => {
    expect(limitsFrom({ freezeMinSeconds: 5, voiceOverMusicBlocker: 0, junk: 3, silenceMinSeconds: 'x' })).toEqual({ freezeMinSeconds: 5, voiceOverMusicBlocker: 0 })
    expect(limitsFrom(null)).toEqual({})
  })

  it('步数不分档:统一 600;精品模式只放开修与查的轮数', () => {
    const before = process.env.MOTIONSHOT_QUALITY
    try {
      delete process.env.MOTIONSHOT_QUALITY
      expect(qualityProfile()).toEqual({ maxSteps: 600, maxFixRounds: 2, maxReviewRounds: 2 })
      process.env.MOTIONSHOT_QUALITY = 'premium'
      expect(qualityProfile()).toEqual({ maxSteps: 600, maxFixRounds: 4, maxReviewRounds: 5 })
    } finally {
      if (before === undefined) delete process.env.MOTIONSHOT_QUALITY
      else process.env.MOTIONSHOT_QUALITY = before
    }
  })

  it('写 assets/ 的文本素材要登记来源与许可;自己写的可以改,工具落的不能覆盖;assets/lib 仍由工具维护', async () => {
    const missing = await run('write_file', { file: 'assets/logo.svg', content: '<svg/>' })
    expect(missing.result.ok).toBe(false)
    expect(String(missing.result.error)).toContain('credit')

    const written = await run('write_file', { file: 'assets/logo.svg', content: '<svg/>', credit: { source: '自制', license: '项目自有' } })
    expect(written.result.ok).toBe(true)
    expect(existsSync(join(dir, 'assets/logo.svg'))).toBe(true)
    expect(workspace.credits()).toEqual([expect.objectContaining({ file: 'assets/logo.svg', source: '自制', license: '项目自有' })])

    // 自己写过的(登记为自制)可以直接改:否则改一行就得换文件名,连带所有引用它的页面整轮重写
    const revised = await run('write_file', { file: 'assets/logo.svg', content: '<svg id="v2"/>', credit: { source: '自制', license: '项目自有' } })
    expect(revised.result.ok).toBe(true)
    expect(readFileSync(join(dir, 'assets/logo.svg'), 'utf8')).toContain('v2')
    expect(workspace.credits()).toHaveLength(1)

    // 工具落的素材不能覆盖:没登记过的文件按工具素材对待(generate_voice / make_music 等不登记 credits)
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'assets/note.txt'), 'tool')
    const tool = await run('write_file', { file: 'assets/note.txt', content: 'mine', credit: { source: '自制', license: '项目自有' } })
    expect(tool.result.ok).toBe(false)
    expect(String(tool.result.error)).toContain('不能覆盖')
    expect(readFileSync(join(dir, 'assets/note.txt'), 'utf8')).toBe('tool')

    // 登记为第三方来源的同样不能覆盖
    workspace.addCredit({ file: 'assets/third.json', source: 'pexels', license: 'CC-BY' })
    writeFileSync(join(dir, 'assets/third.json'), '{}')
    const third = await run('write_file', { file: 'assets/third.json', content: '{"mine":1}', credit: { source: '自制', license: '项目自有' } })
    expect(third.result.ok).toBe(false)
    expect(String(third.result.error)).toContain('pexels')

    const lib = await run('write_file', { file: 'assets/lib/p5/p5.min.js', content: 'x', credit: { source: 'npm:p5', license: 'LGPL-2.1' } })
    expect(lib.result.ok).toBe(false)
  })
})

describe('局部改文件', () => {
  const edit = (file: string, edits: unknown[], extra: Record<string, unknown> = {}) => run('edit_file', { file, edits, ...extra })

  it('只换那几段:多段按顺序应用,回执给段数与替换次数', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const result = await edit('shots/one.html', [
      { old: 'duration: 4', new: 'duration: 6' },
      { old: 'String(t)', new: 'String(t * 2)' },
    ])
    expect(result.result).toMatchObject({ ok: true, file: 'shots/one.html', edits: 2, replaced: 2 })
    const text = readFileSync(join(dir, 'shots/one.html'), 'utf8')
    expect(text).toContain('duration: 6')
    expect(text).toContain('String(t * 2)')
  })

  it('old 找不到、出现多次、参数不合法:都说清原因,文件一个字节都不动', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const missing = await edit('shots/one.html', [{ old: '文件里没有这句话', new: 'x' }])
    expect(missing.result).toMatchObject({ ok: false, code: 'no_match' })
    expect(String(missing.result.retry_hint)).toContain('一字不差')

    await run('write_file', { file: 'notes.md', content: '镜头\n镜头\n' })
    const twice = await edit('notes.md', [{ old: '镜头', new: '画面' }])
    expect(twice.result).toMatchObject({ ok: false, code: 'ambiguous_match' })
    expect(String(twice.result.error)).toContain('第 1、2 行')
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('镜头\n镜头\n')

    const all = await edit('notes.md', [{ old: '镜头', new: '画面', replaceAll: true }])
    expect(all.result).toMatchObject({ ok: true, edits: 1, replaced: 2 })
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('画面\n画面\n')

    expect((await edit('notes.md', [])).result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect((await edit('notes.md', [{ old: '', new: 'x' }])).result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect((await edit('notes.md', [{ old: '画面' }])).result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('画面\n画面\n')
  })

  it('任一段失败整体不写:文件停在改之前的样子', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const failed = await edit('shots/one.html', [
      { old: 'duration: 4', new: 'duration: 6' },
      { old: '这句话文件里没有', new: 'x' },
    ])
    expect(failed.result).toMatchObject({ ok: false, code: 'no_match' })
    expect(String(failed.result.error)).toContain('第 2 段')
    expect(readFileSync(join(dir, 'shots/one.html'), 'utf8')).toBe(PAGE)
  })

  it('什么都不改不算成功:old 和 new 一样时说明白,文件没动', async () => {
    await run('write_file', { file: 'notes.md', content: '镜头\n' })
    const same = await edit('notes.md', [{ old: '镜头', new: '镜头' }])
    expect(same.result).toMatchObject({ ok: false, code: 'no_change' })
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('镜头\n')
  })

  it('只改已有的文件:没有的文件、剪辑单、隐藏路径、第三方库、写手白名单外一律拒绝', async () => {
    const missing = await edit('shots/nope.html', [{ old: 'a', new: 'b' }])
    expect(missing.result).toMatchObject({ ok: false, code: 'not_found' })
    expect(String(missing.result.retry_hint)).toContain('write_file')

    const cut = await edit(FILM_FILE, [{ old: 'a', new: 'b' }])
    expect(cut.result.ok).toBe(false)
    expect(String(cut.result.error)).toContain('put_film')

    mkdirSync(join(dir, '.state'), { recursive: true })
    writeFileSync(join(dir, '.state/checkpoints.json'), '{}')
    const state = await edit('.state/checkpoints.json', [{ old: '{}', new: '{"x":1}' }])
    expect(state.result.ok).toBe(false)
    expect(String(state.result.error)).toContain('隐藏路径')

    mkdirSync(join(dir, 'assets/lib/p5'), { recursive: true })
    writeFileSync(join(dir, 'assets/lib/p5/p5.min.js'), 'x')
    const lib = await edit('assets/lib/p5/p5.min.js', [{ old: 'x', new: 'y' }])
    expect(lib.result.ok).toBe(false)
    expect(String(lib.result.error)).toContain('use_lib')

    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const denied = await executeTool('edit_file', { file: 'shots/one.html', edits: [{ old: 'duration: 4', new: 'duration: 6' }] }, { ...ctx(), writeGuard: () => '只能写自己分到的镜头页' })
    expect(denied.result.ok).toBe(false)
    expect(String(denied.result.error)).toContain('只能写自己分到的镜头页')
    expect(readFileSync(join(dir, 'shots/one.html'), 'utf8')).toBe(PAGE)
  })

  it('改 assets/ 的文本素材:自制的可以改(要 credit),工具落的不能改', async () => {
    await run('write_file', { file: 'assets/kit.js', content: 'window.K = 1;\n', credit: { source: '自制', license: '项目自有' } })
    const noCredit = await edit('assets/kit.js', [{ old: 'window.K = 1', new: 'window.K = 2' }])
    expect(noCredit.result.ok).toBe(false)
    expect(String(noCredit.result.error)).toContain('credit')

    const mine = await edit('assets/kit.js', [{ old: 'window.K = 1', new: 'window.K = 2' }], { credit: { source: '自制', license: '项目自有' } })
    expect(mine.result).toMatchObject({ ok: true, replaced: 1 })
    expect(readFileSync(join(dir, 'assets/kit.js'), 'utf8')).toContain('window.K = 2')
    expect(workspace.credits()).toHaveLength(1)

    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'assets/note.txt'), 'tool')
    const tool = await edit('assets/note.txt', [{ old: 'tool', new: 'mine' }], { credit: { source: '自制', license: '项目自有' } })
    expect(tool.result.ok).toBe(false)
    expect(String(tool.result.error)).toContain('不能改')
    expect(readFileSync(join(dir, 'assets/note.txt'), 'utf8')).toBe('tool')
  })

  it('改坏页面不回退:能不能画出画面由渲染器说了算,改完的内容留在文件里', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const broken = await edit('shots/one.html', [{ old: 'window.film', new: 'window.nothing' }])
    expect(broken.result.ok).toBe(true)
    expect(readFileSync(join(dir, 'shots/one.html'), 'utf8')).toContain('window.nothing')
  })

  it('改完就把不可复现的写法报出来(不拦写入)', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const risky = await edit('shots/one.html', [{ old: 'document.title = String(t)', new: 'document.title = String(t) + Math.random()' }])
    expect(risky.result.ok).toBe(true)
    expect(risky.result.frameIssues).toEqual([expect.objectContaining({ why: expect.stringContaining('Math.random') })])
  })
})

describe('片子文件', () => {
  it('写页面、读片子;不能用的大小写与中文路径自动规范化并告知', async () => {
    expect((await run('write_file', { file: 'shots/one.html', content: PAGE })).result.ok).toBe(true)
    expect(existsSync(join(dir, 'shots/one.html'))).toBe(true)
    // 大写与中文不硬拒:改成能用的名字落盘,回执里说清改成了什么
    const upper = await run('write_file', { file: 'Shots/Two.HTML', content: PAGE })
    expect(upper.result.ok).toBe(true)
    expect(upper.result.renamedTo).toBe('shots/two.html')
    expect(String(upper.result.note)).toContain('shots/two.html')
    expect(existsSync(join(dir, 'shots/two.html'))).toBe(true)
    const cjk = await run('write_file', { file: 'shots/镜头三.html', content: PAGE })
    expect(cjk.result.ok).toBe(true)
    expect(cjk.result.renamedTo).toMatch(/^shots\/[a-z0-9-]+\.html$/)
    expect(existsSync(join(dir, cjk.result.renamedTo as string))).toBe(true)
    const state = await run('get_workspace')
    expect(state.result.files).toContain('shots/one.html')
    // 一键重建命令给出仓库与片子的绝对路径,build.sh 照抄即可(不依赖仓库目录叫什么)
    const build = state.result.build as string
    expect(build).toBe(buildCommand(dir))
    expect(build).toMatch(/^cd \S+ && pnpm render --dir /)
    expect(build.endsWith(`pnpm render --dir ${dir}`)).toBe(true)
    // 装成 npm 包时没有仓库可 cd:用 motionshot 自己的命令
    expect(buildCommand(dir, { installed: true })).toBe(`npx motionshot render --dir ${dir}`)
    expect((await run('read_file', { file: 'shots/one.html' })).result.text).toBe(PAGE)
  })

  it('get_workspace 读得到工作区层的共同约束与本片的需求', async () => {
    const base = mkdtempSync(join(tmpdir(), 'motionshot-agent-root-'))
    const root = libraryRoot(base)
    try {
      createWorkspace(root, 'brand', { title: '品牌', description: '一个工作区', intent: '发布前预热', goals: ['拉新'], audience: '老用户', platform: '竖屏 9:16' })
      const film = addFilm(root, 'brand', 'intro', { brief: '做一支 20 秒预告' })
      const inFilm = filmOf(film.dir).workspace
      const result = await executeTool('get_workspace', {}, { workspace: inFilm, capabilities, references: { lemoLib: null, filmDir: film.dir } })
      expect(result.result.workspace).toMatchObject({
        name: 'brand', title: '品牌', intent: '发布前预热', goals: ['拉新'], audience: '老用户', platform: '竖屏 9:16',
      })
      expect(result.result.self).toMatchObject({ name: 'intro', brief: '做一支 20 秒预告', voice: null, variantOf: null })
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('get_workspace 只回剪辑单摘要:180 镜的片子,回执里没有整份剪辑单', async () => {
    mkdirSync(join(dir, 'shots'), { recursive: true })
    const clips = Array.from({ length: 180 }, (_, index) => {
      const id = String(index + 1).padStart(3, '0')
      writeFileSync(join(dir, 'shots', `${id}.html`), PAGE)
      return { id: `shot-${id}`, kind: 'page' as const, src: `shots/${id}.html`, at: index * 4, start: 0, end: 4, shot: id, overrides: [], extra: {} }
    })
    const long: FilmDoc = { width: 1280, height: 720, lang: 'zh', css: '', tracks: [{ clips }, { id: 'sound', clips: [] }] }
    writeFileSync(join(dir, FILM_FILE), serializeFilm(long))

    const result = await run('get_workspace')
    expect(result.result.ok).toBe(true)
    const outline = result.result.film as Record<string, unknown>
    expect(outline).toMatchObject({ clips: 180, trackCount: 2, seconds: 720 })
    // 整份剪辑单不进来:片段字段一个都没有,轨道也只给条数
    expect(outline.tracks).toBeUndefined()
    expect(JSON.stringify(result.result)).not.toContain('"overrides"')
    expect(JSON.stringify(outline).length).toBeLessThan(400)
    // 整份剪辑单约 2.2 万字符;回执留在分片里的那一份也只剩摘要(实测 7.1k)
    expect(JSON.stringify(result.result).length).toBeLessThan(8_000)
  })

  it('mix_audio:按旁白给配乐让路,不动手改过的片段,报出旁白比画面长的镜头', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    mkdirSync(join(dir, 'assets'), { recursive: true })
    for (const name of ['vo.mp3', 'm.wav', 'c.wav']) writeFileSync(join(dir, 'assets', name), 'x')
    const base = film(4)
    const withSound: FilmDoc = {
      ...base,
      tracks: [
        base.tracks[0]!,
        { id: 'voice', clips: [{ id: 'vo-one', kind: 'audio', src: 'assets/vo.mp3', at: 0.5, start: 0, end: 3.9, shot: 'one', overrides: [], extra: {} }] },
        {
          id: 'sound',
          clips: [
            // 配乐从素材第 2 秒开始用:让路曲线的时间按素材时间算
            { id: 'music', kind: 'audio', src: 'assets/m.wav', at: 0, start: 2, end: 8, overrides: [], extra: {} },
            { id: 'click', kind: 'audio', src: 'assets/c.wav', at: 1, start: 0, end: 0.5, overrides: [], extra: {} },
          ],
        },
      ],
    }
    expect((await run('put_film', { film: withSound })).result.ok).toBe(true)
    const mixed = await run('mix_audio', { depth: 0.4 })
    expect(mixed.result.ok).toBe(true)
    // 配乐被压;半秒的音效不当配乐,不压
    expect((mixed.result.ducked as Array<{ clip: string }>).map((item) => item.clip)).toEqual(['music'])
    const music = readProject(dir).project.film.tracks.flatMap((track) => track.clips).find((clip) => clip.id === 'music')!
    const curve = music.overrides[0]!.volume!
    // 曲线从素材的第 2 秒起;旁白在成片 0.5–4.4 秒,提前 0.15 秒压,压到素材的 6.4 秒
    expect(curve[0]).toEqual([2, 1])
    expect(curve).toContainEqual([6.4, 0.4])
    expect(curve.filter(([, gain]) => gain === 0.4).length).toBeGreaterThan(0)
    expect(curve.every(([time], index) => index === 0 || time > curve[index - 1]![0])).toBe(true)
    // 旁白 3.9 秒加 0.3 秒的余量超过画面 4 秒
    expect(mixed.result.narrationOverruns).toEqual([expect.objectContaining({ shot: 'one', voice: 3.9, picture: 4 })])
    // 用户手改过的片段不动
    human.setOverrides('music', [{ lock: true, volume: [[0, 0.8]] }])
    const again = await run('mix_audio')
    expect(again.result.ducked).toEqual([])
    expect(again.result.skipped).toEqual([expect.objectContaining({ clip: 'music' })])
  })

  it('mix_audio:按目标信噪比算压低量(不是固定压到 0.4);配乐太响压不到时报出来', async () => {
    const tone = (name: string, seconds: number, db: number): void => {
      execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-af', `volume=${db}dB`, join(dir, 'assets', name)])
    }
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    mkdirSync(join(dir, 'assets'), { recursive: true })
    tone('vo.wav', 3, -20)
    tone('quiet.wav', 3, -40)
    tone('music.wav', 10, -12)
    tone('loud.wav', 10, 0)
    const picture = film(4).tracks[0]!
    const withMusic = (voiceSrc: string, musicSrc: string): FilmDoc => ({
      ...film(4),
      tracks: [
        picture,
        { id: 'voice', clips: [{ id: 'vo-one', kind: 'audio', src: voiceSrc, at: 0.5, start: 0, end: 3, shot: 'one', overrides: [], extra: {} }] },
        { id: 'sound', clips: [{ id: 'music', kind: 'audio', src: musicSrc, at: 0, start: 0, end: 10, overrides: [], extra: {} }] },
      ],
    })

    // 人声比配乐低 8 dB 左右:要拉到高 16 dB,得再压 24 dB(约 0.06 倍),不是固定的 0.4
    expect((await run('put_film', { film: withMusic('assets/vo.wav', 'assets/music.wav') })).result.ok).toBe(true)
    const mixed = await run('mix_audio')
    expect(mixed.result.ok, JSON.stringify(mixed.result)).toBe(true)
    const ducked = mixed.result.ducked as Array<{ clip: string; depth: number; voiceOverMusicDb: number; targetDb: number }>
    expect(ducked).toHaveLength(1)
    expect(ducked[0]!.targetDb).toBe(16)
    const gap = ducked[0]!.voiceOverMusicDb
    expect(gap).toBeLessThan(0)
    expect(ducked[0]!.depth).toBeCloseTo(Math.min(1, Math.max(0.02, 10 ** (-(16 - gap) / 20))), 2)
    expect(ducked[0]!.depth).toBeLessThan(0.2)
    expect(mixed.result.tooLoud).toEqual([])
    // 压低量真的写进了剪辑单
    const curve = readProject(dir).project.film.tracks.flatMap((track) => track.clips).find((clip) => clip.id === 'music')!.overrides[0]!.volume!
    expect(curve.some(([, gain]) => Math.abs(gain - ducked[0]!.depth) < 0.001)).toBe(true)

    // 配乐本身太响:压到底也够不着,要在 tooLoud 里报出来
    expect((await run('put_film', { film: withMusic('assets/quiet.wav', 'assets/loud.wav') })).result.ok).toBe(true)
    const loud = await run('mix_audio')
    expect(loud.result.ok, JSON.stringify(loud.result)).toBe(true)
    expect((loud.result.tooLoud as Array<{ clip: string }>).map((item) => item.clip)).toEqual(['music'])
    expect((loud.result.ducked as Array<{ depth: number }>)[0]!.depth).toBe(0.02)
  })

  it('mix_audio:片段上有静态 volume 时照常让路,静态值作为基准保留(渲染器把两者相乘)', async () => {
    const tone = (name: string, seconds: number, db: number): void => {
      execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-af', `volume=${db}dB`, join(dir, 'assets', name)])
    }
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    mkdirSync(join(dir, 'assets'), { recursive: true })
    tone('vo.wav', 3, -20)
    tone('music.wav', 10, -12)
    const withStatic: FilmDoc = {
      ...film(4),
      tracks: [
        film(4).tracks[0]!,
        { id: 'voice', clips: [{ id: 'vo-one', kind: 'audio', src: 'assets/vo.wav', at: 0.5, start: 0, end: 3, shot: 'one', overrides: [], extra: {} }] },
        { id: 'sound', clips: [{ id: 'music', kind: 'audio', src: 'assets/music.wav', at: 0, start: 0, end: 10, volume: 0.5, overrides: [], extra: {} }] },
      ],
    }
    expect((await run('put_film', { film: withStatic })).result.ok).toBe(true)
    const mixed = await run('mix_audio')
    expect(mixed.result.ok, JSON.stringify(mixed.result)).toBe(true)
    // 不再跳过:agent 不用先删掉自己加的 volume 再跑一轮
    expect(mixed.result.skipped).toEqual([])
    const ducked = mixed.result.ducked as Array<{ clip: string; depth: number; baseVolume?: number; voiceOverMusicDb: number }>
    expect(ducked).toHaveLength(1)
    expect(ducked[0]!.baseVolume).toBe(0.5)
    // 压低量按「静态 volume 之上再压」算:量电平时已计入 0.5,所以 gap 比没有静态 volume 时大 6 dB
    expect(ducked[0]!.voiceOverMusicDb).toBeCloseTo(-2, 0)
    const clip = readProject(dir).project.film.tracks.flatMap((track) => track.clips).find((item) => item.id === 'music')!
    expect(clip.volume).toBe(0.5)
    expect(clip.overrides[0]!.volume!.some(([, gain]) => Math.abs(gain - ducked[0]!.depth) < 0.001)).toBe(true)
  })

  it('check_film(aspect=script):逐拍核对口播字数与秒数、合计与目标、上限与拆段提示', async () => {
    writeFileSync(join(dir, 'script.md'), [
      '## 01 · 钩子 · 5s',
      `口播:${'字'.repeat(20)}`,
      '',
      '## 02 · 正文 · 10s',
      `口播:${'字'.repeat(40)}`,
      '',
      '## 03 · 落版 · 5s',
      `口播:${'字'.repeat(20)}`,
    ].join('\n'))
    const clean = await run('check_film', { aspect: 'script', options: { target: 20 } })
    expect(clean.result).toMatchObject({
      file: 'script.md',
      mode: 'script',
      beats: 3,
      total: 20,
      target: 20,
      diff: 0,
      onTarget: true,
      narrationChars: 80,
      narrationSeconds: 20,
      overBeats: [],
      badBeats: [],
      passes: true,
    })
    // 口播超出这一拍的长度:报 over 与 bad，但不拦
    writeFileSync(join(dir, 'script.md'), `## 01 · 钩子 · 5s\n口播:${'字'.repeat(40)}\n`)
    const over = await run('check_film', { aspect: 'script', options: { target: 30 } })
    expect(over.result).toMatchObject({ total: 5, diff: -25, onTarget: false, overBeats: ['01'], badBeats: ['01'], passes: false })
    expect(String(over.result.note)).toContain('口播 40 字')
    // 文案驱动缺口播
    writeFileSync(join(dir, 'script.md'), '## 01 · 钩子 · 5s\n画面:黑底\n')
    const missing = await run('check_film', { aspect: 'script' })
    expect(missing.result).toMatchObject({ badBeats: ['01'], passes: false })
    expect(String(missing.result.note)).toContain('缺口播')
    // 超过 30 分钟上限与 5 分钟拆段
    const tooLong = await run('check_film', { aspect: 'script', options: { target: 2000 } })
    expect(String(tooLong.result.note)).toContain('30 分钟')
    expect(String(tooLong.result.note)).toContain('拆段')
    expect((await run('check_film', { aspect: 'script', options: { target: 0 } })).result.ok).toBe(false)
    // 非法 options 键返回 invalid_args 并列出合法键
    const badOpt = await run('check_film', { aspect: 'script', options: { bogus: 1 } })
    expect(badOpt.result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect(String(badOpt.result.error)).toContain('target')
    expect(String(badOpt.result.error)).toContain('rate')
    // 不收 options 的 aspect 传了 options 明确拒掉
    const badSyncOpt = await run('check_film', { aspect: 'sync', options: { target: 10 } })
    expect(badSyncOpt.result).toMatchObject({ ok: false, code: 'invalid_args' })
    // 还没有执行文档:直接说清楚
    rmSync(join(dir, 'script.md'))
    expect((await run('check_film', { aspect: 'script' })).result.error).toContain('还没有')
  })

  it('check_film(aspect=subtitles):每行字数与停留时长', async () => {
    const checked = await run('check_film', {
      aspect: 'subtitles',
      options: {
        lines: [{ text: '短句', seconds: 1.2 }, { text: '字'.repeat(12), seconds: 2 }],
        maxChars: 10,
      },
    })
    expect(checked.result.badLines).toEqual([2])
    const rows = checked.result.lines as Array<{ line: number; chars: number; needSeconds: number; ok: boolean; problems?: string[] }>
    expect(rows[0]).toMatchObject({ line: 1, chars: 2, needSeconds: 1, ok: true })
    expect(rows[1]!.problems!.join()).toContain('超过每行 10 字')
    // 读完要 3.5 秒(12 字 / 每秒 4 字 + 半秒),只停 2 秒
    expect(rows[1]).toMatchObject({ chars: 12, needSeconds: 3.5, ok: false })
    // ok 只表示调用成功;达不达标看 passes,有坏行时 note 点名是哪几行
    expect(checked.result.passes).toBe(false)
    expect(String(checked.result.note)).toContain('第 2 行')
    const clean = await run('check_film', { aspect: 'subtitles', options: { lines: [{ text: '短句', seconds: 3 }] } })
    expect(clean.result.passes).toBe(true)
    expect(clean.result.note).toBeUndefined()
    expect((await run('check_film', { aspect: 'subtitles', options: { lines: [{ text: '', seconds: 1 }] } })).result.ok).toBe(false)
  })

  it('check_film(aspect=cues):切点离最近拍点差多少毫秒', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('write_file', { file: 'shots/two.html', content: PAGE })
    const two: FilmDoc = {
      ...film(4),
      tracks: [
        {
          clips: [
            { id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 4, shot: 'one', overrides: [], extra: {} },
            { id: 'shot-two', kind: 'page', src: 'shots/two.html', at: 4, start: 0, end: 4, shot: 'two', overrides: [], extra: {} },
          ],
        },
        { id: 'sound', clips: [] },
      ],
    }
    expect((await run('put_film', { film: two })).result.ok).toBe(true)
    const cues = await run('check_film', { aspect: 'cues', options: { beats: [0, 4.1, 8] } })
    expect(cues.result.cuts).toEqual([
      { at: 0, beat: 0, offsetMs: 0, ok: true },
      { at: 4, beat: 4.1, offsetMs: -100, ok: false },
    ])
    expect(cues.result).toMatchObject({ offCues: 1, toleranceMs: 80, filmSeconds: 8 })
    // ok 只表示调用成功;对没对上拍看 passes,有偏离时 note 说几个、最大偏多少
    expect(cues.result.passes).toBe(false)
    expect(String(cues.result.note)).toContain('1 个切点')
    expect(String(cues.result.note)).toContain('100 毫秒')
    const onBeat = await run('check_film', { aspect: 'cues', options: { beats: [0, 4, 8] } })
    expect(onBeat.result.passes).toBe(true)
    // 剪辑单里没有配乐:没法核对速度,note 里如实说,不能把"没核对"读成"核对过没问题"
    expect(String(onBeat.result.note)).toContain('没法核对速度')
    expect(onBeat.result.audio).toBeUndefined()
    expect((await run('check_film', { aspect: 'cues', options: { beats: [] } })).result.ok).toBe(false)
  })

  it('check_film(aspect=cues):拍点与速度缺省从 timeline.js 读,不用手抄', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('write_file', { file: 'shots/two.html', content: PAGE })
    const two: FilmDoc = {
      ...film(4),
      tracks: [
        {
          clips: [
            { id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 4, shot: 'one', overrides: [], extra: {} },
            { id: 'shot-two', kind: 'page', src: 'shots/two.html', at: 4, start: 0, end: 4, shot: 'two', overrides: [], extra: {} },
          ],
        },
        { id: 'sound', clips: [] },
      ],
    }
    expect((await run('put_film', { film: two })).result.ok).toBe(true)
    // 没有 timeline.js、也没给 beats:说清缺什么
    expect((await run('check_film', { aspect: 'cues' })).result.ok).toBe(false)
    await run('write_file', { file: 'timeline.js', content: 'window.TIMELINE = { bpm: 120, beats: [0, 4, 8] };' })
    const cues = await run('check_film', { aspect: 'cues' })
    expect(cues.result.ok).toBe(true)
    expect(cues.result.beatsFrom).toBe('timeline.js')
    expect(cues.result).toMatchObject({ offCues: 0, passes: true })
    // 时间线声明散板:不用传 free 也跳过比对
    await run('write_file', { file: 'timeline.js', content: 'window.TIMELINE = { free: true };' })
    expect((await run('check_film', { aspect: 'cues' })).result).toMatchObject({ skipped: true, free: true })
  })

  it('画面密度:同一页面上首尾相接的时间窗算一个镜头(一镜到底)', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE.replace('duration: 4', 'duration: 40') })
    const oneTake: FilmDoc = {
      ...film(4),
      tracks: [
        {
          clips: [
            { id: 'w1', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 10, shot: 'one', overrides: [], extra: {} },
            { id: 'w2', kind: 'page', src: 'shots/one.html', at: 10, start: 10, end: 20, shot: 'two', overrides: [], extra: {} },
            { id: 'w3', kind: 'page', src: 'shots/one.html', at: 20, start: 20, end: 30, shot: 'three', overrides: [], extra: {} },
          ],
        },
        { id: 'sound', clips: [] },
      ],
    }
    expect((await run('put_film', { film: oneTake })).result.ok).toBe(true)
    const report = await run('check_film', { aspect: 'density', detail: true })
    expect(report.result).toMatchObject({ shotCount: 1, filmSeconds: 30, longestShotSeconds: 30 })
    expect((report.result.shots as Array<{ id: string }>).map((row) => row.id)).toEqual(['w1'])
  })

  it('check_film(aspect=cues):按配乐的生成记录核对速度,和声明的拍点对不上就报出来;自由速度声明后跳过', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    // 配乐:bright 的固定速度是 108 BPM,make_audio 会把实际速度记进 .state/music.json
    const music = await run('make_audio', { kind: 'music', mood: 'bright', seconds: 8 })
    expect(music.result.bpm).toBe(108)
    const withMusic: FilmDoc = {
      ...film(4),
      tracks: [
        { clips: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 4, shot: 'one', overrides: [], extra: {} }] },
        { id: 'sound', clips: [{ id: 'music', kind: 'audio', src: music.result.ref as string, at: 0, start: 0, end: 7.5, overrides: [], extra: {} }] },
      ],
    }
    expect((await run('put_film', { film: withMusic })).result.ok).toBe(true)
    // 时间线声明 120 BPM、拍点是 120 的十六分网格:配乐实际 108,对不上
    const wrong = await run('check_film', { aspect: 'cues', options: { beats: Array.from({ length: 65 }, (_, index) => index * 0.125), bpm: 120 } })
    expect(wrong.result.audio).toMatchObject({ clip: 'music', bpm: 108, consistent: false })
    expect(wrong.result.passes).toBe(false)
    expect(String(wrong.result.note)).toContain('对不上')
    // 按配乐实际速度声明:通过
    const right = await run('check_film', { aspect: 'cues', options: { beats: Array.from({ length: 57 }, (_, index) => Math.round(index * (60 / 108 / 4) * 1000) / 1000), bpm: 108 } })
    expect(right.result.audio).toMatchObject({ bpm: 108, consistent: true })
    expect(right.result.passes).toBe(true)
    // 不给 bpm:按拍点间隔推,120 的十六分网格与 108 的拍长对不上
    const guessed = await run('check_film', { aspect: 'cues', options: { beats: Array.from({ length: 65 }, (_, index) => index * 0.125) } })
    expect((guessed.result.audio as { consistent: boolean }).consistent).toBe(false)
    // 不是 make_audio(kind=music) 生成的音频:没有速度记录,如实说没法核对,不给结论
    const sfx = await run('make_audio', { kind: 'sfx', variant: 'whoosh' })
    const foreign: FilmDoc = {
      ...withMusic,
      tracks: [withMusic.tracks[0]!, { id: 'sound', clips: [{ id: 'music', kind: 'audio', src: sfx.result.ref as string, at: 0, start: 0, end: null, overrides: [], extra: {} }] }],
    }
    expect((await run('put_film', { film: foreign })).result.ok).toBe(true)
    const unknown = await run('check_film', { aspect: 'cues', options: { beats: [0, 4, 8], bpm: 120, clip: 'music' } })
    expect(unknown.result.audio).toMatchObject({ bpm: null })
    expect(unknown.result.passes).toBe(true)
    expect(String(unknown.result.note)).toContain('没有速度记录')
    // 自由速度:不比对,标成 skipped,别让 passes:true 被读成"对上了拍"
    const free = await run('check_film', { aspect: 'cues', options: { free: true } })
    expect(free.result).toMatchObject({ skipped: true, passes: null, free: true })
    expect((await run('check_film', { aspect: 'cues' })).result.ok).toBe(false)
  })

  it('check_film(aspect=density):镜头太长、每分钟镜头太少会报出来;放宽门槛后通过', async () => {
    // 剪辑单里还没有画面片段:没有可核对的东西,给 skipped,别把"没东西可查"读成达标或失败
    expect((await run('check_film', { aspect: 'density' })).result).toMatchObject({ ok: true, skipped: true, passes: null })
    // aspect 只能是三项之一
    expect((await run('check_film', { aspect: 'nope' })).result.ok).toBe(false)
    await run('write_file', { file: 'shots/one.html', content: PAGE.replace('duration: 4', 'duration: 40') })
    const sparse: FilmDoc = {
      ...film(4),
      tracks: [
        {
          clips: [
            { id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 30, shot: 'one', overrides: [], extra: {} },
            { id: 'shot-two', kind: 'page', src: 'shots/one.html', at: 30, start: 0, end: 30, shot: 'two', overrides: [], extra: {} },
          ],
        },
        { id: 'sound', clips: [] },
      ],
    }
    expect((await run('put_film', { film: sparse })).result.ok).toBe(true)
    const report = await run('check_film', { aspect: 'density' })
    expect(report.result.ok).toBe(true)
    // 工具调成功不代表密度达标:passes 才是结论
    expect(report.result.passes).toBe(false)
    expect(report.result).toMatchObject({ shotCount: 2, filmSeconds: 60, longestShotSeconds: 30, shotsPerMinute: 2, limits: { maxShotSeconds: 10, minShotsPerMinute: 8 } })
    expect((report.result.problems as string[]).join()).toContain('超过 10 秒')
    expect((report.result.problems as string[]).join()).toContain('低于 8')
    // 默认只回 problems 与计数:逐镜明细要 detail=true
    expect(report.result.shots).toBeUndefined()
    const detailed = await run('check_film', { aspect: 'density', detail: true })
    expect((detailed.result.shots as Array<{ id: string }>).map((row) => row.id)).toEqual(['shot-one', 'shot-two'])
    // 讲解型长镜头:放宽两个门槛
    const relaxed = await run('check_film', { aspect: 'density', options: { maxShotSeconds: 40, minShotsPerMinute: 2 } })
    expect(relaxed.result.passes).toBe(true)
    expect(relaxed.result.problems).toEqual([])
    // 达标的剪辑单
    const dense: FilmDoc = {
      ...film(4),
      tracks: [
        {
          clips: [0, 5, 10, 15, 20, 25].map((at, index) => ({
            id: `shot-${index}`,
            kind: 'page' as const,
            src: 'shots/one.html',
            at,
            start: 0,
            end: 5,
            shot: `s${index}`,
            overrides: [],
            extra: {},
          })),
        },
        { id: 'sound', clips: [] },
      ],
    }
    expect((await run('put_film', { film: dense })).result.ok).toBe(true)
    const ok = await run('check_film', { aspect: 'density' })
    expect(ok.result.passes).toBe(true)
    expect(ok.result).toMatchObject({ shotCount: 6, filmSeconds: 30, shotsPerMinute: 12 })
  })

  it('deliver_assets(kind=subtitles|all):按成片时间轴汇总旁白的逐词时间;无旁白片 all 自动跳过字幕不报错', async () => {
    // 片名按文件夹取,文件夹必须全小写,所以这一条用独立的 lowercase 片名
    const root = mkdtempSync(join(tmpdir(), 'motionshot-agent-sub-'))
    const home = join(root, 'main')
    mkdirSync(join(home, 'shots'), { recursive: true })
    mkdirSync(join(home, 'assets'), { recursive: true })
    try {
      const filmWorkspace = filmOf(home).workspace
      filmWorkspace.ensureFilm()
      const inFilm = (name: string, args: unknown = {}): ReturnType<typeof executeTool> =>
        executeTool(name, args, { workspace: filmWorkspace, capabilities, references: { lemoLib: null, filmDir: home } })
      await inFilm('write_file', { file: 'shots/one.html', content: PAGE })
      writeFileSync(join(home, 'assets/vo.mp3'), 'x')
      writeFileSync(join(home, 'assets/vo.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:00.500\n你好\n\n00:00:00.500 --> 00:00:01.200\n世界\n')
      const picture = film(4).tracks[0]!
      const voice = { id: 'voice', clips: [{ id: 'vo-one', kind: 'audio' as const, src: 'assets/vo.mp3', at: 1, start: 0, end: 2, shot: 'one', overrides: [], extra: {} }] }
      expect((await inFilm('put_film', { film: { ...film(4), tracks: [picture, voice] } })).result.ok).toBe(true)
      const exported = await inFilm('deliver_assets', { kind: 'subtitles' })
      expect(exported.result).toMatchObject({ file: 'main.srt', cues: 1 })
      const srt = readFileSync(join(home, 'main.srt'), 'utf8')
      expect(srt).toContain('00:00:01,000 --> 00:00:02,200')
      expect(srt).toContain('你好世界')
      // 按字数拆条
      expect((await inFilm('deliver_assets', { kind: 'subtitles', maxChars: 2 })).result.cues).toBe(2)
      // 没有逐词时间的旁白报出来
      writeFileSync(join(home, 'assets/vo2.mp3'), 'x')
      const second = { ...voice, clips: [...voice.clips, { id: 'vo-two', kind: 'audio' as const, src: 'assets/vo2.mp3', at: 2.5, start: 0, end: 1, shot: 'one', overrides: [], extra: {} }] }
      expect((await inFilm('put_film', { film: { ...film(4), tracks: [picture, second] } })).result.ok).toBe(true)
      const partial = await inFilm('deliver_assets', { kind: 'subtitles' })
      expect(partial.result.cues).toBe(1)
      expect(partial.result.skipped).toEqual([expect.objectContaining({ clip: 'vo-two' })])
      // 有旁白原文记录时,字幕文字用原文(带标点),时间仍取逐词对齐;行尾的逗号句号去掉
      rememberVoice(filmWorkspace, { ref: 'assets/vo.mp3', text: '你好,世界。', duration: 2 })
      const withText = await inFilm('deliver_assets', { kind: 'subtitles' })
      expect(withText.result.fallback).toBeUndefined()
      expect(readFileSync(join(home, 'main.srt'), 'utf8')).toContain('你好,世界')
      // 按字数拆条时,每条的时间跟着原文的字走;行尾的逗号按字幕规范去掉,句中的标点保留
      const split = await inFilm('deliver_assets', { kind: 'subtitles', maxChars: 2 })
      expect(split.result.cues).toBe(2)
      const body = readFileSync(join(home, 'main.srt'), 'utf8')
      expect(body).toContain('00:00:01,000 --> 00:00:01,500\n你好\n')
      expect(body).toContain('00:00:01,500 --> 00:00:02,200\n世界\n')
      expect(body).not.toContain('你好,')
      // 原文与逐词时间对不上:退回逐词拼字,并如实报出来
      rememberVoice(filmWorkspace, { ref: 'assets/vo.mp3', text: '完全对不上的一段话', duration: 2 })
      const mismatch = await inFilm('deliver_assets', { kind: 'subtitles' })
      expect(mismatch.result.fallback).toEqual(['vo-one'])
      expect(readFileSync(join(home, 'main.srt'), 'utf8')).toContain('你好世界')
      // guardedOut 仍拦截把交付物写到 film.html 或 voice.js
      expect((await inFilm('deliver_assets', { kind: 'subtitles', subtitlesOut: 'film.html' })).result.ok).toBe(false)
      expect((await inFilm('deliver_assets', { kind: 'poster', posterOut: 'voice.js' })).result.ok).toBe(false)
      // 参数不匹配 kind 时报 invalid_args
      expect((await inFilm('deliver_assets', { kind: 'credits', at: 1 })).result).toMatchObject({ ok: false, code: 'invalid_args' })
      // 无旁白片 + 成片存在时,kind="all" 自动跳过字幕不报错并生成 poster + credits.md
      expect((await inFilm('put_film', { film: { ...film(4), tracks: [picture, { id: 'sound', clips: [] }] } })).result.ok).toBe(true)
      const mp4 = filmWorkspace.outName()
      execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x36:d=1', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(home, mp4)], { stdio: 'ignore' })
      const all = await inFilm('deliver_assets', { kind: 'all' })
      expect(all.result.ok, JSON.stringify(all.result)).toBe(true)
      expect(all.result.poster).toMatchObject({ poster: 'poster.png' })
      expect(all.result.credits).toMatchObject({ file: 'credits.md' })
      expect(all.result.skipped).toEqual([expect.objectContaining({ kind: 'subtitles' })])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('voice_cues:把逐词时间换算成成片时间与页面本地时间,写进 voice.js', async () => {
    const root = mkdtempSync(join(tmpdir(), 'motionshot-agent-voice-'))
    const home = join(root, 'main')
    mkdirSync(join(home, 'shots'), { recursive: true })
    mkdirSync(join(home, 'assets'), { recursive: true })
    try {
      const filmWorkspace = filmOf(home).workspace
      filmWorkspace.ensureFilm()
      const inFilm = (name: string, args: unknown = {}): ReturnType<typeof executeTool> =>
        executeTool(name, args, { workspace: filmWorkspace, capabilities, references: { lemoLib: null, filmDir: home } })
      await inFilm('write_file', { file: 'shots/one.html', content: PAGE })
      writeFileSync(join(home, 'assets/vo.mp3'), 'x')
      writeFileSync(join(home, 'assets/vo.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:00.500\n你好\n\n00:00:00.500 --> 00:00:01.200\n世界\n')
      // 画面片段从成片 1 秒开始、页面本地从 0.5 秒开始;旁白同一个 at,但从音频第 0.2 秒开始播
      const picture = { id: 'shots', clips: [{ id: 'shot-one', kind: 'page' as const, src: 'shots/one.html', at: 1, start: 0.5, end: 4, shot: 'one', overrides: [], extra: {} }] }
      const voice = { id: 'voice', clips: [{ id: 'vo-one', kind: 'audio' as const, src: 'assets/vo.mp3', at: 1, start: 0.2, end: 2, shot: 'one', overrides: [], extra: {} }] }
      expect((await inFilm('put_film', { film: { ...film(4), tracks: [picture, voice] } })).result.ok).toBe(true)
      const cues = await inFilm('voice_cues')
      expect(cues.result.ok, JSON.stringify(cues.result)).toBe(true)
      expect(cues.result.shots).toEqual([
        { shot: 'one', audio: 'vo-one', film: [1, 2], page: [0.5, 1.5], words: 2, first: '你好', last: '世界' },
      ])
      // 逐词时间:成片上 1–1.3 与 1.3–2.0(裁剪掉的部分听不到,夹在片段起点);页面本地 0.5–0.8 与 0.8–1.5
      const detail = (await inFilm('voice_cues', { shot: 'one' })).result.detail as Array<{ words: Array<{ text: string; film: [number, number]; page: [number, number] | null }> }>
      expect(detail[0]!.words).toEqual([
        { text: '你好', film: [1, 1.3], page: [0.5, 0.8] },
        { text: '世界', film: [1.3, 2], page: [0.8, 1.5] },
      ])
      const written = readFileSync(join(home, 'voice.js'), 'utf8')
      expect(written).toContain('window.VOICE')
      expect(written).toContain('"page"')
      // shots 按镜头 id 索引:页面照指南写 VOICE.shots[<data-shot>].words 就能取到,不用自己 find
      const loaded: { VOICE?: { shots: Record<string, { words: Array<{ text: string }> }> } } = {}
      new Function('window', written)(loaded)
      expect(loaded.VOICE?.shots.one?.words.map((word) => word.text)).toEqual(['你好', '世界'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('check_film(aspect=sync):画面与旁白对不上、锚点表过期、页面没读锚点表都会报出来', async () => {
    const root = mkdtempSync(join(tmpdir(), 'motionshot-agent-sync-'))
    const home = join(root, 'main')
    mkdirSync(join(home, 'shots'), { recursive: true })
    mkdirSync(join(home, 'assets'), { recursive: true })
    try {
      const filmWorkspace = filmOf(home).workspace
      filmWorkspace.ensureFilm()
      const inFilm = (name: string, args: unknown = {}): ReturnType<typeof executeTool> =>
        executeTool(name, args, { workspace: filmWorkspace, capabilities, references: { lemoLib: null, filmDir: home } })
      await inFilm('write_file', { file: 'shots/one.html', content: `${PAGE}\n<script src="../voice.js"></script>` })
      writeFileSync(join(home, 'assets/vo.mp3'), 'x')
      writeFileSync(join(home, 'assets/vo.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:00.500\n你好\n\n00:00:00.500 --> 00:00:01.200\n世界\n')
      const picture = { id: 'shots', clips: [{ id: 'shot-one', kind: 'page' as const, src: 'shots/one.html', at: 0, start: 0, end: 4, shot: 'one', overrides: [], extra: {} }] }
      const voiceAt = (at: number) => ({ id: 'voice', clips: [{ id: 'vo-one', kind: 'audio' as const, src: 'assets/vo.mp3', at, start: 0, end: 2, shot: 'one', overrides: [], extra: {} }] })
      expect((await inFilm('put_film', { film: { ...film(4), tracks: [picture, voiceAt(0)] } })).result.ok).toBe(true)
      // 锚点表还是建片时那份空表:没跑过 voice_cues
      const before = await inFilm('check_film', { aspect: 'sync' })
      expect(before.result.passes).toBe(false)
      expect(before.result.problems).toEqual([expect.stringContaining('还是空的')])
      // 生成锚点表之后:对齐、页面也读了锚点表
      expect((await inFilm('voice_cues')).result.ok).toBe(true)
      const aligned = await inFilm('check_film', { aspect: 'sync' })
      expect(aligned.result.problems).toEqual([])
      expect(aligned.result.passes).toBe(true)
      // 只改配乐音效(音量/让路曲线、加音轨)不该把锚点表判成过期:词时间没变
      writeFileSync(join(home, 'assets/bg.wav'), 'x')
      expect((await inFilm('patch_film', { upsert: [{ id: 'bg', kind: 'audio', src: 'assets/bg.wav', at: 0, start: 0, end: 4, volume: 0.3, track: 'sound' }] })).result.ok).toBe(true)
      expect((await inFilm('check_film', { aspect: 'sync' })).result.passes).toBe(true)
      // 旁白往后挪了半秒:起点不一致 + 锚点表过期
      expect((await inFilm('put_film', { film: { ...film(4), tracks: [picture, voiceAt(0.5)] } })).result.ok).toBe(true)
      const moved = await inFilm('check_film', { aspect: 'sync' })
      expect(moved.result.passes).toBe(false)
      expect(moved.result.problems).toEqual([expect.stringContaining('差 500 毫秒'), expect.stringContaining('过期')])
      expect(moved.result.anchors).toMatchObject({ driftMs: 500 })
      // 默认只回 problems 与计数:配对表要 detail=true
      expect(moved.result.shots).toBeUndefined()
      const detailed = await inFilm('check_film', { aspect: 'sync', detail: true })
      expect((detailed.result.shots as Array<{ audio: string; page?: string }>)[0]).toMatchObject({ audio: 'vo-one', page: 'shot-one' })
      // 页面不读锚点表:提醒
      expect((await inFilm('voice_cues')).result.ok).toBe(true)
      writeFileSync(join(home, 'shots/one.html'), PAGE)
      const blind = await inFilm('check_film', { aspect: 'sync' })
      expect(blind.result.notes).toEqual([expect.stringContaining('没读 voice.js')])
      // 读了锚点表但取法不对:取不到词时间,算问题(不是提醒)
      expect((await inFilm('put_film', { film: { ...film(4), tracks: [picture, voiceAt(0)] } })).result.ok).toBe(true)
      expect((await inFilm('voice_cues')).result.ok).toBe(true)
      await inFilm('write_file', { file: 'shots/one.html', content: `${PAGE}\n<script src="../voice.js"></script>\n<script>const hit = window.VOICE.shots.find((item) => item.shot === 'one');</script>` })
      const asArray = await inFilm('check_film', { aspect: 'sync' })
      expect(asArray.result.passes).toBe(false)
      expect(asArray.result.problems).toEqual([expect.stringContaining('当数组用')])
      // 取法写在共享的 assets 库里:只看页面会漏,跟着页面的 script 一起查
      await inFilm('write_file', { file: 'assets/kit.js', content: 'window.K = { wt(shot) { const s = (window.VOICE && window.VOICE.shots || {})[shot]; return s ? s.words[0].page[0] : null } };', credit: { source: '自制', license: '项目自有' } })
      await inFilm('write_file', { file: 'shots/one.html', content: `${PAGE}\n<script src="../assets/kit.js"></script>\n<script src="../voice.js"></script>` })
      // 先赋给变量再下标也合法,证明不了它取不到:只提醒,不拦
      const inAsset = await inFilm('check_film', { aspect: 'sync' })
      expect(inAsset.result.problems).toEqual([])
      expect(inAsset.result.passes).toBe(true)
      expect(inAsset.result.notes).toEqual(expect.arrayContaining([expect.stringContaining('assets/kit.js')]))
      // 按镜头 id 直接下标取:通过,连提醒都没有
      await inFilm('write_file', { file: 'assets/kit.js', content: 'window.K = { wt(shot) { const s = window.VOICE.shots[shot]; return s ? s.words[0].page[0] : null } };', credit: { source: '自制', license: '项目自有' } })
      const byId = await inFilm('check_film', { aspect: 'sync' })
      expect(byId.result.problems).toEqual([])
      expect(JSON.stringify(byId.result.notes)).not.toContain('VOICE.shots')
      expect(byId.result.passes).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('use_lib:把库复制进 assets/lib,记下版本与许可;换版本要明确同意', async () => {
    const katex = await run('use_lib', { name: 'katex' })
    expect(katex.result.ok).toBe(true)
    const files = katex.result.files as string[]
    // 样式、脚本、字体在一起,字体路径与 katex.min.css 里的相对引用对得上
    expect(files).toEqual(expect.arrayContaining(['assets/lib/katex/katex.min.js', 'assets/lib/katex/katex.min.css', 'assets/lib/katex/fonts/KaTeX_Main-Regular.woff2']))
    expect(files.some((file) => file.startsWith('assets/lib/katex/dist/'))).toBe(false)
    expect(existsSync(join(dir, 'assets/lib/katex/VERSION'))).toBe(true)
    expect(workspace.credits()).toEqual([expect.objectContaining({ file: 'assets/lib/katex', source: expect.stringMatching(/^npm:katex@/), license: 'MIT' })])
    // 同一个版本再放一次:内容不变,分段缓存不受影响
    expect((await run('use_lib', { name: 'katex' })).result.ok).toBe(true)
    // 片子里是旧版本:默认拒绝,说清后果;同意后才换
    writeFileSync(join(dir, 'assets/lib/katex/VERSION'), '0.1.0\n')
    const refused = await run('use_lib', { name: 'katex' })
    expect(refused.result.ok).toBe(false)
    expect(String(refused.result.error)).toContain('整片重渲')
    const upgraded = await run('use_lib', { name: 'katex', upgrade: true })
    expect(upgraded.result.ok).toBe(true)
    expect(upgraded.result.note).toContain('整片要重渲')
    expect((await run('use_lib', { name: 'nope' })).result.ok).toBe(false)
  })

  it('use_font:下载字体、写 fonts.css、记许可;同一款字体再放一次会替换旧的块', async () => {
    const css = `@font-face{font-family:'Noto Sans SC';font-style:normal;font-weight:400;src:url(https://fonts.gstatic.com/a.woff2) format('woff2')}
@font-face{font-family:'Noto Sans SC';font-style:normal;font-weight:700;src:url(https://fonts.gstatic.com/b.woff2) format('woff2')}`
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.startsWith('https://fonts.googleapis.com/css2')) {
        expect(url).toContain('family=Noto+Sans+SC:wght@400;700')
        // 查询串里去重:重复的字不再占长度
        expect(url).toContain(encodeURIComponent('片头尾'))
        expect(url).not.toContain(encodeURIComponent('片头片尾'))
        return new Response(css, { status: 200 })
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const first = await run('use_font', { family: 'Noto Sans SC', text: '片头片尾' })
      expect(first.result.ok).toBe(true)
      expect(first.result).toMatchObject({ family: 'Noto Sans SC', subset: 3, css: 'assets/fonts/fonts.css' })
      const files = first.result.files as string[]
      expect(files).toEqual(['assets/fonts/noto-sans-sc-400-1.woff2', 'assets/fonts/noto-sans-sc-700-2.woff2'])
      expect(existsSync(join(dir, files[0]!))).toBe(true)
      const sheet = readFileSync(join(dir, 'assets/fonts/fonts.css'), 'utf8')
      expect(sheet).toContain("font-family:'Noto Sans SC';font-style:normal;font-weight:400")
      expect(sheet).toContain('src:url(noto-sans-sc-400-1.woff2) format(\'woff2\')')
      expect(workspace.credits().map((credit) => credit.license)).toEqual(['OFL-1.1', 'OFL-1.1'])
      // 再放一次:块不翻倍
      expect((await run('use_font', { family: 'Noto Sans SC', text: '片头片尾' })).result.ok).toBe(true)
      expect(readFileSync(join(dir, 'assets/fonts/fonts.css'), 'utf8').match(/@font-face/g)).toHaveLength(2)
      // 子集落盘:check_film(aspect=fonts) 靠它核对(去重后的字)
      const recorded = JSON.parse(readFileSync(join(dir, '.state/fonts.json'), 'utf8')) as Record<string, { subset: string | null }>
      expect(recorded['Noto Sans SC']?.subset).toBe([...new Set('片头片尾')].join(''))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('use_font:整段旁白贴进 text 也能装下——去重之后还超长就分片,每片带 unicode-range', async () => {
    // 800 个不重复的汉字:去重后查询串约 7200 字节,超过单次上限,必须分片
    const many = Array.from({ length: 800 }, (_, index) => String.fromCodePoint(0x4e00 + index)).join('')
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.startsWith('https://fonts.googleapis.com/css2')) {
        requests.push(url)
        const id = requests.length
        return new Response(`@font-face{font-family:'Noto Sans SC';font-style:normal;font-weight:700;src:url(https://fonts.gstatic.com/part${id}.woff2) format('woff2')}`, { status: 200 })
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
    }))
    try {
      const result = await run('use_font', { family: 'Noto Sans SC', weights: [700], text: `${many}${many}` })
      expect(result.result.ok, JSON.stringify(result.result)).toBe(true)
      // 重复的整段不占长度:800 个字而不是 1600 个
      expect(result.result.subset).toBe(800)
      expect(requests.length).toBeGreaterThan(1)
      expect(result.result.parts).toBe(requests.length)
      for (const request of requests) expect(request.length).toBeLessThanOrEqual(6_400)
      // 每片一个 @font-face,各自管一段码点;少了 unicode-range 后面的片会盖掉前面的
      const sheet = readFileSync(join(dir, 'assets/fonts/fonts.css'), 'utf8')
      const faces = sheet.match(/@font-face/g) ?? []
      expect(faces.length).toBe(requests.length)
      expect(sheet.match(/unicode-range:U\+[0-9A-F]/g)?.length).toBe(requests.length)
      expect(result.result.files).toHaveLength(requests.length)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('use_font:整套中文字体的 unicode-range 原样留着,不然同字重的几十个块互相覆盖', async () => {
    const css = `@font-face{font-family:'Noto Sans SC';font-style:normal;font-weight:700;src:url(https://fonts.gstatic.com/a.woff2) format('woff2');unicode-range:U+4E00-4E5F}
@font-face{font-family:'Noto Sans SC';font-style:normal;font-weight:700;src:url(https://fonts.gstatic.com/b.woff2) format('woff2');unicode-range:U+4E60-4E9F}`
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => (String(input).startsWith('https://fonts.googleapis.com') ? new Response(css, { status: 200 }) : new Response(new Uint8Array([1]), { status: 200 }))))
    try {
      expect((await run('use_font', { family: 'Noto Sans SC', weights: [700] })).result.ok).toBe(true)
      const sheet = readFileSync(join(dir, 'assets/fonts/fonts.css'), 'utf8')
      expect(sheet).toContain('unicode-range:U+4E00-4E5F')
      expect(sheet).toContain('unicode-range:U+4E60-4E9F')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('use_font:被 400 拒绝时说清是字重还是 text 太长,不再只说「没有这款字体」', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('bad', { status: 400 })))
    try {
      const rejected = await run('use_font', { family: 'Noto Sans SC', weights: [700], text: '片头片尾' })
      expect(rejected.result.ok).toBe(false)
      const error = String(rejected.result.error)
      expect(error).not.toContain('没有这款字体')
      expect(error).toContain('Noto Sans SC')
      expect(error).toContain('700')
      expect(error).toContain('text')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('check_film(aspect=fonts):改文案出现子集之外的字会被查出来,补上之后不再报', async () => {
    const css = `@font-face{font-family:'Noto Sans SC';font-style:normal;font-weight:400;src:url(https://fonts.gstatic.com/a.woff2) format('woff2')}`
    vi.stubGlobal('fetch', vi.fn(async () => new Response(css, { status: 200 })))
    try {
      // 没装过字体:没有子集可核对,如实说明
      const empty = await run('check_film', { aspect: 'fonts' })
      expect(empty.result).toMatchObject({ ok: true, passes: true, skipped: true, families: 0, checked: 0 })
      expect(empty.result.note).toContain('没有记录过字体子集')

      expect((await run('use_font', { family: 'Noto Sans SC', text: '片头片尾' })).result.ok).toBe(true)
      mkdirSync(join(dir, 'shots'), { recursive: true })
      writeFileSync(join(dir, 'shots/one.html'), '<body>片头<span>你好</span><script>const label = "世界"</script></body>')
      const before = await run('check_film', { aspect: 'fonts' })
      expect(before.result.ok).toBe(true)
      // 默认只回计数与缺字的字体:缺哪些字、出现在哪些文件要看 detail=true
      expect(before.result.passes).toBe(false)
      expect(before.result.missing).toEqual([{ family: 'Noto Sans SC', missing: 4 }])
      expect(before.result.detail).toBeUndefined()
      const detailed = await run('check_film', { aspect: 'fonts', detail: true })
      const families = detailed.result.detail as Array<{ family: string; subset: number; missing: number; chars: string; files: string[] }>
      expect(families[0]).toMatchObject({ family: 'Noto Sans SC', subset: 3 })
      // 缺的字:你好(标签之间)与世界(脚本字符串);脚本里的标识符 label 不算文字
      expect(families[0]!.chars).toContain('你')
      expect(families[0]!.chars).toContain('世')
      expect(families[0]!.chars).not.toContain('l')
      expect(families[0]!.files).toContain('shots/one.html')
      expect(before.result.note).toContain('use_font')

      // 重新带上这些字:不再报
      expect((await run('use_font', { family: 'Noto Sans SC', text: '片头片尾你好世界' })).result.ok).toBe(true)
      const after = await run('check_film', { aspect: 'fonts', detail: true })
      expect(after.result.passes).toBe(true)
      expect((after.result.detail as Array<{ missing: number }>)[0]!.missing).toBe(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('check_film(aspect=fonts):旁白逐词文件与导出字幕也核对;整套字体不核对', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const family = String(input).includes('family=Inter') ? 'Inter' : 'Noto Sans SC'
      return new Response(`@font-face{font-family:'${family}';font-style:normal;font-weight:400;src:url(https://fonts.gstatic.com/a.woff2) format('woff2')}`, { status: 200 })
    }))
    try {
      expect((await run('use_font', { family: 'Noto Sans SC', text: '片头' })).result.ok).toBe(true)
      expect((await run('use_font', { family: 'Inter' })).result.ok).toBe(true)
      mkdirSync(join(dir, 'assets'), { recursive: true })
      writeFileSync(join(dir, 'assets/voice.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n片尾\n')
      writeFileSync(join(dir, 'out.srt'), '1\n00:00:00,000 --> 00:00:01,000\n片尾\n')
      const checked = await run('check_film', { aspect: 'fonts', detail: true })
      const families = checked.result.detail as Array<{ family: string; subset: number | null; missing: number; chars: string; files: string[] }>
      const noto = families.find((item) => item.family === 'Noto Sans SC')!
      expect(noto.chars).toContain('尾')
      expect(noto.files).toEqual(expect.arrayContaining(['assets/voice.vtt', 'out.srt']))
      // 时间码里的数字与冒号不是字幕文字
      expect(noto.chars).not.toContain('0')
      const inter = families.find((item) => item.family === 'Inter')!
      expect(inter).toMatchObject({ subset: null, missing: 0 })
      expect(checked.result.note).toContain('整套字体')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('check_film(aspect=fonts):注释、代码符号与机器记号不算缺字,真正显示出来的字照样查得出', async () => {
    const css = `@font-face{font-family:'Noto Sans SC';font-style:normal;font-weight:400;src:url(https://fonts.gstatic.com/a.woff2) format('woff2')}`
    vi.stubGlobal('fetch', vi.fn(async () => new Response(css, { status: 200 })))
    try {
      expect((await run('use_font', { family: 'Noto Sans SC', text: '片头' })).result.ok).toBe(true)
      mkdirSync(join(dir, 'shots'), { recursive: true })
      // 注释里的字、颜色、选择器、文件名、地址、字体简写、正则与标识符都不是给人看的字
      writeFileSync(join(dir, 'shots/one.js'), [
        '// 注释里的字:墨晕远山',
        '/* 块注释:朱印 */',
        "const paper = '#F2ECDE'",
        "const seal = 'rgb(176, 46, 34)'",
        'const sel = \'[data-shot="01"]\'',
        "const cls = '.card'",
        "const src = 'assets/photo.png'",
        "const url = 'https://example.com/a'",
        'const font = \'700 48px "Noto Sans SC"\'',
        'const ratio = width / height',
        "const re = /['\"]/g",
        'const label = `标题${n}片头`',
      ].join('\n'))
      // 页面:注释不算,alt / title 会显示出来
      writeFileSync(join(dir, 'shots/two.html'), '<body><!-- 注释里的字:留白 --><img alt="猫照片" title="提示"><script>const t = `片头`</script></body>')
      const checked = await run('check_film', { aspect: 'fonts', detail: true })
      const families = checked.result.detail as Array<{ family: string; missing: number; chars: string }>
      // 真缺的只有:模板里的"标题"、alt 的"猫照"、title 的"提示"("片头"在子集里)
      expect(families[0]).toMatchObject({ family: 'Noto Sans SC', missing: 6 })
      for (const char of '标题猫照提示') expect(families[0]!.chars).toContain(char)
      for (const char of '墨晕远山朱印留白') expect(families[0]!.chars).not.toContain(char)
      for (const char of 'F2ECDEcardpnghttp') expect(families[0]!.chars).not.toContain(char)
      expect(checked.result.passes).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('事实台账:只追加;更正用 supersedes 新增一条,旧记录留着但默认不返回', async () => {
    // 空台账:如实说明
    const empty = await run('read_research')
    expect(empty.result).toMatchObject({ total: 0, entries: [] })
    expect(empty.result.note).toContain('台账是空的')

    const first = await run('add_research', { claim: '某模型把推理成本降到 1.2 美元一次', source: 'https://example.com/a', publishedAt: '2026-12-01' })
    expect(first.result).toMatchObject({ id: 'r1', status: 'sourced', total: 1 })

    // 没来源:照实记,不许编
    const second = await run('add_research', { claim: '上线三个月日活超过 2000 万' })
    expect(second.result).toMatchObject({ id: 'r2', status: 'unsourced', total: 2 })
    expect(second.result.note).toContain('没有来源')

    // 有来源但没日期:提醒补
    const third = await run('add_research', { claim: '装机量 500 台', source: 'https://example.com/b' })
    expect(third.result).toMatchObject({ id: 'r3', status: 'sourced' })
    expect(third.result.note).toContain('publishedAt')

    const all = await run('read_research')
    expect(all.result).toMatchObject({ total: 3, unsourced: 1, oldest: '2026-12-01', newest: '2026-12-01' })
    expect(all.result.note).toContain('1 条没有来源')
    const entries = all.result.entries as Array<{ id: string; claim: string; status: string; source?: string; publishedAt?: string }>
    expect(entries[0]).toMatchObject({ id: 'r1', status: 'sourced', source: 'https://example.com/a', publishedAt: '2026-12-01' })

    // 关键词过滤
    const picked = await run('read_research', { query: '日活' })
    expect(picked.result).toMatchObject({ total: 3, matched: 1 })
    expect((picked.result.entries as Array<{ id: string }>)[0]!.id).toBe('r2')
    const missing = await run('read_research', { query: '不存在的词' })
    expect(missing.result).toMatchObject({ matched: 0 })
    expect(missing.result.note).toContain('没有匹配')

    // 更正:新增一条并指明更正哪一条;旧条目留着,读的时候默认不返回
    const fixed = await run('add_research', { claim: '上线三个月日活超过 3000 万', source: 'https://example.com/c', publishedAt: '2026-12-05', supersedes: 'r2' })
    expect(fixed.result).toMatchObject({ id: 'r4', status: 'sourced', total: 4, supersedes: 'r2' })
    expect(fixed.result.note).toContain('r2')
    const after = await run('read_research', { query: '日活' })
    expect(after.result).toMatchObject({ total: 3, matched: 1, unsourced: 0, superseded: 1 })
    expect((after.result.entries as Array<{ claim: string; source?: string }>)[0]).toMatchObject({ claim: '上线三个月日活超过 3000 万', source: 'https://example.com/c' })
    // 旧记录查得到
    const withOld = await run('read_research', { query: '日活', includeSuperseded: true })
    expect(withOld.result).toMatchObject({ total: 4, matched: 2 })

    // 同一条不能被更正两次;不存在的 id 说清楚
    expect((await run('add_research', { claim: '再改一次', supersedes: 'r2' })).result.ok).toBe(false)
    expect((await run('add_research', { claim: 'x', supersedes: 'r9' })).result.ok).toBe(false)
  })

  it('check_film(aspect=facts):稿子里的数字与日期在台账里找不到时列出来,制作数字不算事实', async () => {
    // 没有 treatment.md 也没给 text:不知道核对哪份稿子
    expect((await run('check_film', { aspect: 'facts' })).result.ok).toBe(false)

    const script = '第一段 12 秒,讲三家模型同一天发布。\n推理成本降到 1.2 美元一次,日活超过 3000 万,报告发布于 2026-12-05,今天 2026-12-09。\n结尾 8 秒。'
    // 台账是空的:全部数字都没有出处
    const empty = await run('check_film', { aspect: 'facts', options: { text: script } })
    expect(empty.result).toMatchObject({ source: 'text', ledger: 0, total: 4, matched: 0 })
    expect(empty.result.note).toContain('台账是空的')
    const tokens = (empty.result.unmatched as Array<{ token: string; context: string }>).map((item) => item.token)
    expect(tokens).toEqual(expect.arrayContaining(['1.2美元', '3000万', '2026-12-05', '2026-12-09']))
    // 12 秒、8 秒、三家是制作与叙述数字,不抽
    expect(tokens).not.toContain('12')
    expect(tokens).not.toContain('8')

    // 补上两条台账:结论里的数与来源日期都算对应,剩下没记的仍然报出来
    await run('add_research', { claim: '推理成本 1.2 美元一次', source: 'https://example.com/a' })
    await run('add_research', { claim: '日活超过 3000 万', source: 'https://example.com/b', publishedAt: '2026-12-05' })
    const partial = await run('check_film', { aspect: 'facts', options: { text: script } })
    expect(partial.result).toMatchObject({ total: 4, matched: 3, ledger: 2 })
    expect((partial.result.unmatched as Array<{ token: string }>).map((item) => item.token)).toEqual(['2026-12-09'])
    expect(partial.result.note).toContain('找不到对应条目')

    // 缺省读 treatment.md
    writeFileSync(join(dir, 'treatment.md'), '全片 30 秒,装机量 500 台。')
    const fromFile = await run('check_film', { aspect: 'facts' })
    expect(fromFile.result).toMatchObject({ source: 'treatment.md', total: 1, matched: 0 })
    await run('add_research', { claim: '装机量 500 台', source: 'https://example.com/c' })
    const covered = await run('check_film', { aspect: 'facts' })
    expect(covered.result).toMatchObject({ total: 1, matched: 1, unmatched: [] })
    expect(covered.result.note).toContain('核实过')

    // 没写「截至某天」:报出来提醒(只报告,不拦)
    expect(covered.result.asOf).toBe(false)
    expect(covered.result.note).toContain('没有「截至')
    // 写了就不提醒
    const dated = await run('check_film', { aspect: 'facts', options: { text: '装机量 500 台,数据截至 2026-12-09。' } })
    expect(dated.result.asOf).toBe(true)
    expect(dated.result.note ?? '').not.toContain('没有「截至')
    // 口径日期不是事实:交付说明里的「截至 2026-12-11」不该被当成没出处的数
    const asOf = await run('check_film', { aspect: 'facts', options: { text: '装机量 500 台。交付说明标注「截至 2026-12-11」,口径以简报为准。' } })
    expect((asOf.result.unmatched as Array<{ token: string }>).map((item) => item.token)).not.toContain('2026-12-11')
    expect(asOf.result.asOf).toBe(true)
  })

  it('plan_parts(parts | mark):内部拆段、记进度与互斥校验;超过 30 分钟被拒绝,重新拆段保留进度', async () => {
    // parts 与 mark 互斥:都不给或同时给报 invalid_args
    expect((await run('plan_parts', {})).result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect((await run('plan_parts', { parts: [{ id: 'p-01', title: '一', seconds: 150 }], mark: { id: 'p-01', status: 'making' } })).result).toMatchObject({ ok: false, code: 'invalid_args' })
    const planned = await run('plan_parts', { parts: [{ id: 'p-01', title: '开头', seconds: 150 }, { id: 'p-02', title: '正文', seconds: 300 }, { id: 'p-03', title: '结尾', seconds: 60 }] })
    expect(planned.result).toMatchObject({ total: 510 })
    expect((planned.result.notes as string[]).join()).toContain('p-03')
    expect(workspace.parts().map((part) => part.status)).toEqual(['todo', 'todo', 'todo'])
    expect((await run('plan_parts', { mark: { id: 'p-01', status: 'making' } })).result.part).toMatchObject({ id: 'p-01', status: 'making' })
    // 进度只有 making / rendered:approved 只能由用户给
    expect((await run('plan_parts', { mark: { id: 'p-01', status: 'approved' } })).result.ok).toBe(false)
    expect((await run('plan_parts', { mark: { id: 'nope', status: 'making' } })).result.ok).toBe(false)
    expect((await run('plan_parts', { parts: [{ id: 'a', seconds: 1000 }, { id: 'b', seconds: 1000 }] })).result.ok).toBe(false)
    expect((await run('plan_parts', { parts: [{ id: 'Bad Id', seconds: 100 }] })).result.ok).toBe(false)
    expect((await run('plan_parts', { parts: [{ id: 'a', seconds: 100 }, { id: 'a', seconds: 100 }] })).result.ok).toBe(false)
    // 已渲过的一段:重新拆段时它的进度留着
    await run('plan_parts', { mark: { id: 'p-02', status: 'rendered' } })
    await run('plan_parts', { parts: [{ id: 'p-01', title: '开头', seconds: 150 }, { id: 'p-02', title: '正文', seconds: 300 }] })
    expect(workspace.parts().map((part) => [part.id, part.status])).toEqual([['p-01', 'making'], ['p-02', 'rendered']])
  })

  it('plan_parts 按现有剪辑单复核镜头数:每段 20–40 镜,超过 40 镜点名要拆', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    // 50 镜,每镜 3 秒;另有一个片段与第 1 镜共用同一个 data-shot:同一镜只算一次,跨段也不重复计
    const clips = Array.from({ length: 50 }, (_, index) => ({
      id: `clip-${index + 1}`,
      kind: 'page',
      src: 'shots/one.html',
      at: index * 3,
      start: 0,
      end: 3,
      shot: `s${String(index + 1).padStart(2, '0')}`,
    }))
    clips.push({ id: 'clip-extra', kind: 'page', src: 'shots/one.html', at: 150, start: 0, end: 3, shot: 's01' })
    await run('put_film', { film: { width: 1280, height: 720, lang: 'zh', css: '', tracks: [{ clips }, { id: 'sound', clips: [] }] } })
    const planned = await run('plan_parts', { parts: [{ id: 'p-01', title: '开头', seconds: 150 }, { id: 'p-02', title: '正文', seconds: 150 }] })
    expect(planned.result.ok, JSON.stringify(planned.result)).toBe(true)
    expect(planned.result.shots).toEqual({ 'p-01': 50, 'p-02': 1 })
    expect((planned.result.notes as string[]).join()).toContain('超过 40 镜')
    // 拆开之后不再点名
    const split = await run('plan_parts', { parts: [{ id: 'p-01a', title: '开头一', seconds: 75 }, { id: 'p-01b', title: '开头二', seconds: 75 }, { id: 'p-02', title: '正文', seconds: 150 }] })
    expect(split.result.shots).toEqual({ 'p-01a': 25, 'p-01b': 25, 'p-02': 1 })
    expect((split.result.notes as string[] | undefined)?.join() ?? '').not.toContain('超过 40 镜')
  })

  it('段落时间轴与按段样片:段落只用于内部进度,不再作为渲染门禁', async () => {
    await run('plan_parts', { parts: [{ id: 'p-01', title: '一', seconds: 120 }, { id: 'p-02', title: '二', seconds: 120 }] })
    expect(partSpan(workspace.parts(), 'p-02')).toEqual({ from: 120, until: 240 })
    expect(partSpan(workspace.parts(), 'nope')).toBeNull()
    // 只渲内部某一段做样片:段不存在就报错
    expect((await run('render_film', { part: 'nope' })).result.error).toContain('没有这一段')
    // 批准只保留创作阶段,制作段落不再是用户确认项
    expect((await run('request_approval', { stage: 'part:p-01', summary: '第一段好了' })).result.ok).toBe(false)
    await seedLookDoc()
    const look = await run('request_approval', { stage: 'look', summary: '分镜与关键帧' })
    expect(look.result.ok).toBe(true)
    expect(look.pause).toMatchObject({ kind: 'approval', stage: 'look', look: { mode: 'visual', file: 'storyboard.md', stills: { '01': ['.state/stills/01.png'] } } })
  })

  it('update_workspace:把讨论出来的工作区层信息写回;用户手改过的字段不覆盖', async () => {
    const base = mkdtempSync(join(tmpdir(), 'motionshot-agent-root-'))
    const root = libraryRoot(base)
    try {
      createWorkspace(root, 'brand', { title: '品牌' })
      const film = addFilm(root, 'brand', 'intro')
      const inFilm = filmOf(film.dir).workspace
      const inBrand = (name: string, args: unknown = {}): ReturnType<typeof executeTool> =>
        executeTool(name, args, { workspace: inFilm, capabilities, references: { lemoLib: null, filmDir: film.dir } })
      const written = await inBrand('update_workspace', { background: '频道做给独立开发者', intent: '拉新', goals: ['3 秒内说清', ' '], audience: '独立开发者', style: '深色底、衬线大字、慢推' })
      expect(written.result.written).toEqual(['background', 'intent', 'audience', 'style', 'goals'])
      expect(readWorkspaceInfo(join(root, 'brand'))).toMatchObject({ background: '频道做给独立开发者', intent: '拉新', goals: ['3 秒内说清'], audience: '独立开发者', style: '深色底、衬线大字、慢推' })
      // 开工时读得到
      expect((await inBrand('get_workspace')).result.workspace).toMatchObject({ background: '频道做给独立开发者', intent: '拉新', style: '深色底、衬线大字、慢推' })
      // 用户在工作台改过受众:agent 不再覆盖(锁在 workspace.json 的 human_locks 里)
      writeWorkspaceInfo(join(root, 'brand'), { ...readWorkspaceInfo(join(root, 'brand'))!, humanLocks: ['audience'] })
      const blocked = await inBrand('update_workspace', { audience: '改成别人', intent: '换意图' })
      expect(blocked.result).toMatchObject({ written: ['intent'], skipped: [{ field: 'audience', reason: '用户在工作台改过这一项' }] })
      expect(readWorkspaceInfo(join(root, 'brand'))?.audience).toBe('独立开发者')
      // 用户明确要求才覆盖
      expect((await inBrand('update_workspace', { audience: '改成别人', force: true })).result.written).toEqual(['audience'])
      expect(readWorkspaceInfo(join(root, 'brand'))?.audience).toBe('改成别人')
      // 空串不清空:清空是用户的操作
      expect((await inBrand('update_workspace', { intent: '  ' })).result.note).toContain('没有给出可写的字段')
      expect(readWorkspaceInfo(join(root, 'brand'))?.intent).toBe('换意图')
      // 不在工作区里的片子没有工作区层可写
      expect((await run('update_workspace', { intent: 'x' })).result.ok).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('写坏片子的页面不回退:内容留在文件里,渲染器会报出确切原因', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    expect((await run('put_film', { film: film() })).result.ok).toBe(true)
    const broken = await run('write_file', { file: 'shots/one.html', content: '<html><body>没有 window.film</body></html>' })
    expect(broken.result.ok).toBe(true)
    expect(readFileSync(join(dir, 'shots/one.html'), 'utf8')).toContain('没有 window.film')
  })

  it('写页面时提醒引用的本地文件还不存在;锚点表永远在,不会被提醒', async () => {
    const page = PAGE.replace('<body>', '<body><script src="../common.js"></script><script src="../voice.js"></script>')
    const written = await run('write_file', { file: 'shots/one.html', content: page })
    expect(written.result.ok).toBe(true)
    expect(written.result.missingRefs).toEqual(['common.js'])
    expect(String(written.result.note)).toContain('common.js')
    // 共享脚本写出来之后就不再提醒
    await run('write_file', { file: 'common.js', content: 'window.C = 1' })
    const again = await run('write_file', { file: 'shots/one.html', content: page })
    expect(again.result.missingRefs).toBeUndefined()
  })

  it('工具清单里的每个工具都能被找到', () => {
    const names = toolDefinitions.map((tool) => tool.function.name)
    expect(names).toEqual(expect.arrayContaining(['get_workspace', 'put_film', 'render_film', 'ask_user', 'request_approval']))
    expect(new Set(names).size).toBe(names.length)
  })

  it('写与改各有一个入口:write_file 的说明指向 edit_file,改之前先读', () => {
    const description = (name: string): string => String(toolDefinitions.find((tool) => tool.function.name === name)?.function.description)
    // 模型按各自的说明挑工具:write_file 不提 edit_file,它就还是那个默认选项
    expect(description('write_file')).toContain('edit_file')
    expect(description('edit_file')).toContain('read_file')
  })

  it('只读名单:读文件、查清单、算一算在里面;会写片子的一个都不在', () => {
    const readOnly = readOnlyToolNames()
    for (const name of ['get_workspace', 'read_file', 'list_files', 'read_reference', 'list_materials', 'read_research', 'read_memory', 'recall', 'check_film', 'list_voices', 'find_audio']) {
      expect(readOnly.has(name), name).toBe(true)
    }
    // 落盘、生成、渲染、合成、申请门禁:重发同一个调用有副作用,必须按次数熔断
    for (const name of ['write_file', 'edit_file', 'delete_file', 'patch_script', 'put_film', 'patch_film', 'generate_voice', 'voice_cues', 'get_media', 'make_audio', 'use_lib', 'use_font', 'mix_audio', 'render_stills', 'render_film', 'review_film', 'deliver_assets', 'add_memory', 'add_research', 'log_decision', 'request_approval']) {
      expect(readOnly.has(name), name).toBe(false)
    }
  })
})

describe('用户附件', () => {
  /** 登记一个附件:文件落进 assets/(content 传 null 表示文件已经在那儿了),清单里记一条(用途缺省未定) */
  function attach(file: string, kind: MaterialKind, extra: Partial<MaterialItem> = {}, content: string | null = 'x'): MaterialItem {
    const abs = join(dir, file)
    mkdirSync(dirname(abs), { recursive: true })
    if (content !== null) writeFileSync(abs, content)
    const item: MaterialItem = { file, sha256: `sha-${file}`, name: file.split('/').pop()!, kind, usage: 'undecided', decidedBy: null, reason: null, at: new Date().toISOString(), ...extra }
    writeMaterials(workspace, { items: [...readMaterials(workspace).items, item] })
    return item
  }

  it('按时刻把视频附件的帧贴回来，一轮超过 6 次就拒绝', async () => {
    mkdirSync(join(dir, 'assets'), { recursive: true })
    const file = join(dir, 'assets/spot.mp4')
    execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x36:d=1', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file], { stdio: 'ignore' })
    attach('assets/spot.mp4', 'video', { duration: 1 }, null)
    resetVideoReads(workspace)
    const seen = await run('list_materials', { ts: [0.2] })
    expect(seen.result.ok, JSON.stringify(seen.result)).toBe(true)
    expect(seen.images).toHaveLength(1)
    expect(existsSync(seen.images[0]!)).toBe(true)
    expect(videoReadsUsed(workspace)).toBe(1)
    // 指定 file 也认;清单里没有的路径说清楚;只传 file 没传 ts 报 invalid_args
    expect((await run('list_materials', { ts: [0.2], file: 'assets/spot.mp4' })).result.ok).toBe(true)
    expect((await run('list_materials', { ts: [0.2], file: 'assets/nope.mp4' })).result.ok).toBe(false)
    expect((await run('list_materials', { file: 'assets/spot.mp4' })).result).toMatchObject({ ok: false, code: 'invalid_args' })
    for (let i = videoReadsUsed(workspace); i < 6; i += 1) recordVideoRead(workspace)
    const blocked = await run('list_materials', { ts: [0.2] })
    expect(blocked.result.ok).toBe(false)
    expect(String(blocked.result.error)).toContain('6')
  })

  it('视频损坏取帧失败时，不白扣视频取帧次数', async () => {
    attach('assets/broken.mp4', 'video')
    resetVideoReads(workspace)
    const failed = await run('list_materials', { ts: [0.2] })
    expect(failed.result.ok).toBe(false)
    expect(videoReadsUsed(workspace)).toBe(0)
  })

  it('没有视频附件时让模型去看消息里的图片', async () => {
    const result = await run('list_materials', { ts: [0.5] })
    expect(result.result.ok).toBe(false)
    expect(String(result.result.error)).toContain('图片')
  })

  it('附件只能引用：读不成文本，也改写不了', async () => {
    attach('assets/spot.mp4', 'video')
    attach('assets/shot.png', 'image')
    const read = await run('read_file', { file: 'assets/spot.mp4' })
    expect(read.result.ok).toBe(false)
    expect(String(read.result.error)).toContain('list_materials')
    expect(String((await run('read_file', { file: 'assets/shot.png' })).result.error)).toContain('缩图')
    const written = await run('write_file', { file: 'assets/shot.png', content: 'x', credit: { source: '自制', license: '自制' } })
    expect(written.result.ok).toBe(false)
    expect(String(written.result.error)).toContain('用户附件')
    // 路径绕一下也不行
    const around = await run('write_file', { file: 'shots/../assets/shot.png', content: 'x', credit: { source: '自制', license: '自制' } })
    expect(around.result.ok).toBe(false)
  })

  it('定成参考的附件进不了剪辑单；改成素材后可以', async () => {
    attach('assets/spot.mp4', 'video', { usage: 'reference', decidedBy: 'model', reason: '第三方成片，只学节奏' })
    const cut = await run('put_film', {
      film: {
        ...film(),
        tracks: [{ clips: [{ id: 'stolen', kind: 'video', src: 'assets/spot.mp4#t=0,1', at: 0, start: 0, end: 1, overrides: [], extra: {} }] }],
      },
    })
    expect(cut.result.ok).toBe(false)
    expect(JSON.stringify(cut.result)).toContain('参考')
    // 路径绕一下、写成 ../ 也照样拦
    const around = await run('put_film', {
      film: {
        ...film(),
        tracks: [{ clips: [{ id: 'stolen', kind: 'video', src: './assets/../assets/spot.mp4', at: 0, start: 0, end: 1, overrides: [], extra: {} }] }],
      },
    })
    expect(around.result.ok).toBe(false)

    const decided = await run('set_material_usage', { file: 'assets/spot.mp4', usage: 'material' })
    expect(decided.result).toMatchObject({ ok: true, usage: 'material', decidedBy: 'model' })
    const allowed = await run('put_film', {
      film: {
        ...film(),
        tracks: [{ clips: [{ id: 'used', kind: 'video', src: 'assets/spot.mp4', at: 0, start: 0, end: 1, overrides: [], extra: {} }] }],
      },
    })
    expect(allowed.result.ok, JSON.stringify(allowed.result)).toBe(true)
  })

  it('list_materials 报出每个附件的用途与入片情况；set_material_usage 定用途', async () => {
    attach('assets/shot.png', 'image', { width: 800, height: 600 })
    const listed = await run('list_materials')
    expect(listed.result).toMatchObject({ total: 1 })
    expect((listed.result.items as Array<Record<string, unknown>>)[0]).toMatchObject({ file: 'assets/shot.png', kind: 'image', width: 800, height: 600, usage: 'undecided', used: false })
    expect(String(listed.result.note)).toContain('set_material_usage')

    // 定成参考必须写原因;清单里没有的路径说清楚
    expect((await run('set_material_usage', { file: 'assets/shot.png', usage: 'reference' })).result.ok).toBe(false)
    expect((await run('set_material_usage', { file: 'assets/nope.png', usage: 'material' })).result.ok).toBe(false)
    const reference = await run('set_material_usage', { file: 'assets/shot.png', usage: 'reference', reason: '只是配色参考', decidedBy: 'user' })
    expect(reference.result).toMatchObject({ ok: true, usage: 'reference', decidedBy: 'user', reason: '只是配色参考' })
    expect((await run('list_materials')).result.warnings).toBeUndefined()
  })

  it('check_film(aspect=materials) 报出用途与入片情况;deliver_assets(kind=credits) 把没进片的附件单列一节', async () => {
    // 没有附件:说清没有可核对的
    expect((await run('check_film', { aspect: 'materials' })).result).toMatchObject({ skipped: true, passes: null })

    attach('assets/shot.png', 'image')
    const undecided = await run('check_film', { aspect: 'materials' })
    expect(undecided.result).toMatchObject({ passes: true, total: 1, errors: 0, warnings: 1 })
    expect((undecided.result.problems as string[])[0]).toContain('还没定用途')

    // 定成参考又被页面引用:error,整片渲染会被拦
    await run('set_material_usage', { file: 'assets/shot.png', usage: 'reference', reason: '只学配色' })
    await run('write_file', { file: 'shots/one.html', content: `${PAGE}\n<img src="../assets/shot.png">` })
    const blocked = await run('check_film', { aspect: 'materials' })
    expect(blocked.result).toMatchObject({ passes: false, errors: 1 })

    // credits.md 由登记生成:没进片的附件单列一节;手写被拒
    const credits = await run('deliver_assets', { kind: 'credits' })
    expect(credits.result).toMatchObject({ ok: true, file: 'credits.md', unused: 1 })
    const text = readFileSync(join(dir, 'credits.md'), 'utf8')
    expect(text).toContain('## 未入片的附件')
    expect(text).toContain('assets/shot.png')
    expect(text).toContain('只学配色')
    expect((await run('write_file', { file: 'credits.md', content: 'x' })).result.ok).toBe(false)
  })
})

describe('剪辑单与门禁', () => {
  it('合规剪辑单写入;结构不合规的回退并给出 issues,页面时长超出只提醒', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const good = await run('put_film', { film: film() })
    expect(good.result.ok, JSON.stringify(good.result)).toBe(true)
    // 片段用到 9 秒、页面声明 4 秒:只提醒,剪辑单照样落盘——页面时长是读字面量得来的,渲染器才是真值
    const long = await run('put_film', { film: film(9) })
    expect(long.result.ok).toBe(true)
    expect(long.result.warnings).toEqual([expect.objectContaining({ message: expect.stringContaining('超过页面时长') })])
    expect(readProject(dir).project.film.tracks[0]!.clips[0]!.end).toBe(9)
    // 结构不对才回退:片段引用的文件不存在
    const missing = await run('put_film', { film: { ...film(), tracks: [{ clips: [{ id: 'shot-one', kind: 'page', src: 'shots/nope.html', at: 0, start: 0, end: 4, shot: 'one' }] }] } })
    expect(missing.result.ok).toBe(false)
    expect(missing.result.issues).toEqual([expect.objectContaining({ message: expect.stringContaining('找不到文件') })])
    expect(readProject(dir).project.film.tracks[0]!.clips[0]!.end).toBe(9)
  })

  it('数值写成字符串也认:模型写 "start":"0"、"end":"6.452" 时按数字收,不再报「给它写上 start 和 end」', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const written = await run('put_film', {
      film: {
        ...film(),
        width: '1280',
        height: '720',
        tracks: [{ clips: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: '0', start: '0', end: '4', shot: 'one' }] }],
      },
    })
    expect(written.result.ok, JSON.stringify(written.result)).toBe(true)
    // 起止是模型自己写的:工具不该再"补全"一遍
    expect(written.result.filled).toBeUndefined()
    const clip = readProject(dir).project.film.tracks[0]!.clips[0]!
    expect(clip.at).toBe(0)
    expect(clip.start).toBe(0)
    expect(clip.end).toBe(4)
  })

  it('数值不是数字时说清收到的是什么:不静默丢掉,也不让它去写已经写过的字段', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const bad = await run('put_film', {
      film: { ...film(), tracks: [{ clips: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: '六秒', shot: 'one' }] }] },
    })
    expect(bad.result.ok).toBe(false)
    expect(bad.result.code).toBe('invalid_args')
    expect(String(bad.result.error)).toContain('end')
    expect(String(bad.result.error)).toContain('六秒')
    expect(String(bad.result.retry_hint)).toBeTruthy()
  })

  it('轨道形状不对时给结构化参数错误,不是一句没头没尾的 TypeError', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const clips = await run('put_film', { film: { ...film(), tracks: [{ id: 'sound', clips: '' }] } })
    expect(clips.result.ok).toBe(false)
    expect(clips.result.code).toBe('invalid_args')
    expect(String(clips.result.error)).toContain('clips')
    expect(String(clips.result.error)).not.toContain('is not a function')

    const track = await run('put_film', { film: { ...film(), tracks: ['video'] } })
    expect(track.result.code).toBe('invalid_args')

    const clip = await run('put_film', { film: { ...film(), tracks: [{ clips: ['shot-one'] }] } })
    expect(clip.result.code).toBe('invalid_args')
    expect(String(clip.result.error)).toContain('要是一个对象')
    expect(String(clip.result.error)).toContain('shot-one')
  })

  it('patch_film 同样按数字字符串收数值,报错指向 patch_film 自己', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('write_file', { file: 'shots/two.html', content: PAGE })
    await run('put_film', { film: film() })
    const patched = await run('patch_film', {
      upsert: [{ id: 'shot-two', kind: 'page', src: 'shots/two.html', at: '4', start: '0', end: '4', shot: 'two', track: 'video' }],
    })
    expect(patched.result.ok, JSON.stringify(patched.result)).toBe(true)
    expect(patched.result.filled).toBeUndefined()

    // 起止没写、素材也量不出时长时,建议要指向调用方在用的工具,而不是一律说 put_film
    const missing = await run('patch_film', { upsert: [{ id: 'shot-three', kind: 'page', src: 'shots/nope.html', at: 8, shot: 'three' }] })
    expect(missing.result.ok).toBe(false)
    const issues = JSON.stringify(missing.result.issues)
    expect(issues).toContain('patch_film')
    expect(issues).toContain('素材文件不存在')
    expect(issues).not.toContain('在 put_film 里')
  })

  it('patch_film:只动给的那一批,别的片段原样不动;新增、替换、删除都记在回执里', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('write_file', { file: 'shots/two.html', content: PAGE })
    await run('put_film', {
      film: {
        ...film(),
        tracks: [
          {
            clips: [
              { id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 4, shot: 'one', overrides: [], extra: {} },
              { id: 'shot-two', kind: 'page', src: 'shots/two.html', at: 4, start: 0, end: 4, shot: 'two', overrides: [], extra: {} },
            ],
          },
          { id: 'sound', clips: [] },
        ],
      },
    })
    const before = readProject(dir).project.film.tracks[0]!.clips.map((clip) => clip.id)
    expect(before).toEqual(['shot-one', 'shot-two'])

    // 新增第三镜 + 替换第二镜的时长;第一镜不该被动到
    const patched = await run('patch_film', {
      upsert: [
        { id: 'shot-two', kind: 'page', src: 'shots/two.html', at: 4, start: 0, end: 2, shot: 'two' },
        { id: 'shot-three', kind: 'page', src: 'shots/two.html', at: 6, start: 0, end: 3, shot: 'three' },
      ],
    })
    expect(patched.result.ok, JSON.stringify(patched.result)).toBe(true)
    expect(patched.result.added).toEqual(['shot-three'])
    expect(patched.result.replaced).toEqual(['shot-two'])
    const clips = readProject(dir).project.film.tracks[0]!.clips
    // 第一镜原样:起点、时长、镜头 id 都没变
    expect(clips.find((clip) => clip.id === 'shot-one')).toMatchObject({ at: 0, start: 0, end: 4, shot: 'one' })
    // 替换是整条换:时长按新的
    expect(clips.find((clip) => clip.id === 'shot-two')).toMatchObject({ at: 4, end: 2 })
    expect(clips.find((clip) => clip.id === 'shot-three')).toMatchObject({ at: 6, end: 3 })

    // 删掉一镜
    const removed = await run('patch_film', { remove: ['shot-three'] })
    expect(removed.result.ok).toBe(true)
    expect(removed.result.removed).toEqual(['shot-three'])
    expect(readProject(dir).project.film.tracks[0]!.clips.map((clip) => clip.id)).toEqual(['shot-one', 'shot-two'])
  })

  it('patch_film:删不存在的 id 不报错,回执里点名;upsert 与 remove 都为空才拒绝', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const missing = await run('patch_film', { remove: ['nope'] })
    expect(missing.result.ok).toBe(true)
    expect(missing.result.missing).toEqual(['nope'])
    expect(String(missing.result.note)).toContain('nope')
    expect((await run('patch_film', {})).result.ok).toBe(false)
    expect((await run('patch_film', { upsert: [{ kind: 'page', src: 'shots/one.html', at: 0 }] })).result.ok).toBe(false)
  })

  it('patch_film:结构不合规才回退,现有剪辑单一个字节都不动', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const before = readFileSync(join(dir, 'film.html'), 'utf8')
    // 片段引用的文件不存在:回退
    const bad = await run('patch_film', { upsert: [{ id: 'shot-one', kind: 'page', src: 'shots/nope.html', at: 0, start: 0, end: 4, shot: 'one' }] })
    expect(bad.result.ok).toBe(false)
    expect(String(bad.result.error)).toContain('已回退')
    expect(readFileSync(join(dir, 'film.html'), 'utf8')).toBe(before)
    // 片段用到 9 秒、页面只有 4 秒:只提醒,照样改
    const long = await run('patch_film', { upsert: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 9, shot: 'one' }] })
    expect(long.result.ok).toBe(true)
    expect(readProject(dir).project.film.tracks[0]!.clips[0]!.end).toBe(9)
  })

  it('patch_film:用户的手改 overrides 不被覆盖;track 只是放哪条轨道,不落进剪辑单', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const clip = readProject(dir).project.film.tracks[0]!.clips[0]!
    human.setOverrides(clip.id, [{ at: '#title', text: '用户改过的标题' }])
    const patched = await run('patch_film', {
      upsert: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 3, shot: 'one', track: 'sound' }],
    })
    expect(patched.result.ok, JSON.stringify(patched.result)).toBe(true)
    const html = readFileSync(join(dir, 'film.html'), 'utf8')
    // 手改还在
    expect(html).toContain('用户改过的标题')
    // track 不该被写进片段属性
    expect(html).not.toContain('track=')
  })

  it('patch_film:还没有剪辑单时拒绝,提示先用 put_film 排一份', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const result = await run('patch_film', { upsert: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 4 }] })
    expect(result.result.ok).toBe(false)
    expect(String(result.result.error)).toContain('put_film')
  })

  it('patch_film:180 镜的片子里改一镜,回执不到 1k 字——局部改的卖点就是省,回整份剪辑单等于每次小改都烧 20k', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const big = film()
    big.tracks[0]!.clips = Array.from({ length: 180 }, (_, index) => ({
      id: `shot-${index}`,
      kind: 'page' as const,
      src: 'shots/one.html',
      at: index * 4,
      start: 0,
      end: 4,
      shot: `s${index}`,
      overrides: [],
      extra: {},
    }))
    expect((await run('put_film', { film: big })).result.ok).toBe(true)
    expect(readProject(dir).project.film.tracks[0]!.clips).toHaveLength(180)

    const patched = await run('patch_film', { upsert: [{ id: 'shot-90', kind: 'page', src: 'shots/one.html', at: 360, start: 0, end: 3, shot: 's90' }] })
    expect(patched.result.ok, JSON.stringify(patched.result)).toBe(true)
    // 回执里没有整份剪辑单,也没有别的大字段
    expect(patched.result).not.toHaveProperty('film')
    expect(JSON.stringify(patched.result).length).toBeLessThan(1000)
    // 改的确实只有那一镜
    expect(patched.result.replaced).toEqual(['shot-90'])
    const clips = readProject(dir).project.film.tracks[0]!.clips
    expect(clips).toHaveLength(180)
    expect(clips.find((clip) => clip.id === 'shot-90')).toMatchObject({ at: 360, end: 3 })
    expect(clips.find((clip) => clip.id === 'shot-91')).toMatchObject({ at: 364, end: 4 })
  })

  it('模型给 put_film 的片段漏了 start/end、src 里自带 #t=:照样写出能渲染的剪辑单,不出现 undefined', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const loose = film()
    const clip = loose.tracks[0]!.clips[0]! as unknown as Record<string, unknown>
    delete clip.start
    delete clip.end
    clip.src = 'shots/one.html#t=0,2'
    const result = await run('put_film', { film: loose })
    expect(result.result.ok, JSON.stringify(result.result)).toBe(true)
    const html = readFileSync(join(dir, 'film.html'), 'utf8')
    expect(html).not.toContain('undefined')
    expect(html).toContain('src="shots/one.html#t=0,2"')
  })

  it('put_film:片段没写起止时按素材时长补全并落盘,回执里列出补了哪些;补不了的报错', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    // 画面片段完全不写起止:页面 duration 是 4 秒,补成 0~4
    const loose = film()
    loose.tracks[0]!.clips[0]!.start = null
    loose.tracks[0]!.clips[0]!.end = null
    const filled = await run('put_film', { film: loose })
    expect(filled.result.ok, JSON.stringify(filled.result)).toBe(true)
    expect(filled.result.filled).toEqual(['shot-one'])
    expect(readProject(dir).project.film.tracks[0]!.clips[0]!).toMatchObject({ start: 0, end: 4 })
    expect(readFileSync(join(dir, 'film.html'), 'utf8')).toContain('#t=0,4')

    // 素材不在:补不了,报错让它自己写明起止(不是悄悄留个"时长未知")
    const missing = film()
    missing.tracks[0]!.clips[0]!.src = 'shots/gone.html'
    missing.tracks[0]!.clips[0]!.start = null
    missing.tracks[0]!.clips[0]!.end = null
    const blocked = await run('put_film', { film: missing })
    expect(blocked.result.ok).toBe(false)
    expect(JSON.stringify(blocked.result.issues)).toContain('起止定不下来')
    // 上一份合规的剪辑单还在
    expect(readProject(dir).project.film.tracks[0]!.clips[0]!.src).toBe('shots/one.html')
  })

  it('render_film:片段起止定不下来就拒绝整片渲染,不因为时长是 null 跳过门禁', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    // 绕过 put_film 直接落一份没写起止、素材也不存在的剪辑单(存量片子或用户手改)
    writeFileSync(join(dir, 'film.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=1280, height=720"></head><body><section><iframe id="shot-one" data-shot="one" src="shots/gone.html"></iframe></section></body></html>')
    await approveLook()
    human.approve('sample')
    const blocked = await run('render_film')
    expect(blocked.result.ok).toBe(false)
    expect(blocked.result.error).toContain('起止定不下来')
  })

  it('声音片段的 #t= 超过素材自身长度,写剪辑单时就被拦下', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const sfx = await run('make_audio', { kind: 'sfx', variant: 'whoosh' })
    const tooLong = film()
    tooLong.tracks[1]!.clips = [{ id: 'sfx-1', kind: 'audio', src: sfx.result.ref as string, at: 0.3, start: 0, end: 1.5, overrides: [], extra: {} }]
    const blocked = await run('put_film', { film: tooLong })
    expect(blocked.result.ok).toBe(false)
    expect(blocked.result.issues).toEqual([expect.objectContaining({ message: expect.stringContaining('超过素材长度'), clipId: 'sfx-1' })])
    tooLong.tracks[1]!.clips[0]!.end = 0.6
    expect((await run('put_film', { film: tooLong })).result.ok).toBe(true)
  })

  it('render_film:绕过 put_film 写进来的越界片段,渲染前预检就拦下', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const sfx = await run('make_audio', { kind: 'sfx', variant: 'whoosh' })
    // 存量或手改的剪辑单:直接落盘,没走 put_film 的校验
    const hand: FilmDoc = film()
    hand.tracks[1]!.clips = [{ id: 'sfx-1', kind: 'audio', src: sfx.result.ref as string, at: 0.3, start: 0, end: 30, overrides: [], extra: {} }]
    writeFilm(dir, hand)
    await approveLook()
    human.approve('sample')
    const blocked = await run('render_film')
    expect(blocked.result.ok).toBe(false)
    expect(String(blocked.result.error)).toContain('超出素材长度')
  })

  it('字号量化:写死的像素字号按画幅归一化,低于下限的报出来', async () => {
    // 1280×720:下限是 720 × 4.5% = 32.4px
    await run('write_file', { file: 'shots/one.html', content: `${PAGE}<script>const g = c.getContext('2d'); g.font = '600 14px sans-serif'; g.fillText('x', 0, 0);</script>` })
    const small = fontFindings(workspace, film())
    expect(small).toHaveLength(1)
    expect(small[0]!.level).toBe('warning')
    expect(small[0]!.message).toContain('14px')
    expect(small[0]!.message).toContain('32.4px')
    // 够大的字号不报;运行时算出来的字号扫不到,也不该误报
    await run('write_file', { file: 'shots/one.html', content: `${PAGE}<script>g.font = \`600 \${H * 0.045}px sans-serif\`;</script>` })
    expect(fontFindings(workspace, film())).toEqual([])
  })

  it('look 未批准时整片渲染被拒绝;批准绑定文档与关键帧,之后改了关键帧就过期', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const blocked = await run('render_film')
    expect(blocked.result.ok).toBe(false)
    expect(blocked.result.error).toContain('look')
    // 没有确认记录里的文档与关键帧指纹的旧批准不算数
    human.approve('look')
    expect(lookStatus(workspace).approved).toBe(false)
    await approveLook()
    expect(lookStatus(workspace).approved).toBe(true)
    // 重出这一镜的关键帧:确认过期,整片渲染要重新确认
    writeFileSync(join(dir, '.state/stills/01-v2.png'), 'png')
    workspace.attachStill('01', '.state/stills/01-v2.png')
    expect(lookStatus(workspace)).toMatchObject({ approved: false, stale: true, changedStills: ['01'] })
    const stale = await run('render_film')
    expect(stale.result.ok).toBe(false)
    expect(stale.result.error).toContain('关键帧')
  })

  it('range 盖住整片时按整片处理:look 门禁照样生效', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const blocked = await run('render_film', { range: [0, 4] })
    expect(blocked.result.ok).toBe(false)
    expect(blocked.result.error).toContain('look')
  })

  it('range 只是样片:有自己的输出名,不占用交付成片', async () => {
    expect(sampleOut([10, 20])).toBe('.state/samples/sample-10-20.mp4')
    expect(sampleOut([0, 4.5])).toBe('.state/samples/sample-0-4.5.mp4')
  })

  it('审样片时从输出名读回样片盖住的区间:取帧要减掉这段起点,不然越界全被钳到最后一帧', () => {
    expect(sampleRangeOf('.state/samples/sample-4.2-9.6.mp4')).toEqual([4.2, 9.6])
    expect(sampleRangeOf('.state/samples/sample-0-13.1.mp4')).toEqual([0, 13.1])
    // 整片与不是样片的名字读不出区间:按整片时间轴取帧
    expect(sampleRangeOf('film.mp4')).toBeNull()
    expect(sampleRangeOf('.state/samples/sample-9.6-4.2.mp4')).toBeNull()
  })

  it('长片不再强制样片:look 批准后没有 sample 也能整片渲染', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE.replace('duration: 4', 'duration: 40') })
    await run('put_film', { film: film(35) })
    await approveLook()
    expect(workspace.approved('sample')).toBe(false)
    // 命中缓存,不真的渲:门禁这一层只看到"没有被样片拦住"
    const out = defaultOut(dir)
    writeFileSync(join(dir, out), '')
    workspace.rememberRender(filmKey(dir), out)
    const rendered = await run('render_film')
    expect(rendered.result.ok, JSON.stringify(rendered.result)).toBe(true)
    expect(rendered.result.cached).toBe(true)
  })

  it('画面密度只报告不拦:不达标照样渲,数字进 warnings,并记一条决策', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE.replace('duration: 4', 'duration: 40') })
    // 两个 20 秒的镜头:每分钟 3 个、最长 20 秒,都不达标
    const sparse: FilmDoc = {
      ...film(4),
      tracks: [
        {
          clips: [
            { id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 20, shot: 'one', overrides: [], extra: {} },
            { id: 'shot-two', kind: 'page', src: 'shots/one.html', at: 20, start: 0, end: 20, shot: 'two', overrides: [], extra: {} },
          ],
        },
        { id: 'sound', clips: [] },
      ],
    }
    expect((await run('put_film', { film: sparse })).result.ok).toBe(true)
    await approveLook()
    const out = defaultOut(dir)
    writeFileSync(join(dir, out), '')
    workspace.rememberRender(filmKey(dir), out)
    const rendered = await run('render_film')
    expect(rendered.result.ok, JSON.stringify(rendered.result)).toBe(true)
    expect(rendered.result.cached).toBe(true)
    expect(JSON.stringify(rendered.result.warnings)).toContain('画面密度')
    // 阈值可改:放宽后不再报
    const relaxed = await run('render_film', { maxShotSeconds: 30, minShotsPerMinute: 2 })
    expect(relaxed.result.warnings).toBeUndefined()
    // 不达标仍渲染留痕:以后判断这条规则该不该退役
    expect(workspace.decisions().some((decision) => decision.subject.includes('画面密度'))).toBe(true)
  }, 240_000)

  it('画面密度按 speed 折算后的时长算,不除两次', () => {
    const doc = film(8)
    doc.tracks[0]!.clips[0]!.speed = 2
    // 8 秒素材 2 倍速是 4 秒;旧实现会算成 2 秒,把长镜头放过去
    expect(densityOf(doc, { maxShotSeconds: 10 })?.longestShotSeconds).toBe(4)
  })

  it('没有成片时做海报明确报错', async () => {
    const result = await run('deliver_assets', { kind: 'poster', at: 1 })
    expect(result.result.ok).toBe(false)
    expect(result.result.error).toContain('先 render_film')
  })

  it('use_lib 之后片子仍合规:库自带的 LICENSE 与字体名不算项目文件', async () => {
    const lib = await run('use_lib', { name: 'katex' })
    expect(lib.result.ok, JSON.stringify(lib.result)).toBe(true)
    expect(existsSync(join(dir, 'assets/lib/katex/LICENSE'))).toBe(true)
    expect(readProject(dir).issues.filter((issue) => issue.level === 'error')).toEqual([])
  })

  it('整片渲染失败后不再当成已交付:review_film 缺省拒绝审旧片', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const out = defaultOut(dir)
    // 旧成片还在,但库里的渲染记录记着上一次整片渲染失败
    writeFileSync(join(dir, out), 'old')
    workspace.rememberRender(filmKey(dir), out)
    workspace.rememberRenderFailure({ out, message: '渲染器退出码 1' })
    const result = await run('review_film', { critique: false })
    expect(result.result.ok).toBe(false)
    expect(String(result.result.error)).toContain('上一次渲染失败')
  })

  it('独立审片失败不丢数字体检:重试一次,仍失败就带 critiqueError 回,不让模型改用 critique=false 蒙过去', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const out = 'film.mp4'
    execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=2', '-pix_fmt', 'yuv420p', join(dir, out)])
    const withLlm = (llm: LLM) => executeTool('review_film', { out }, { ...ctx(), llm })

    // 两次都失败:数字体检照样回,审片失败写进 critiqueError 与 note
    let calls = 0
    const dead: LLM = { chat: async () => { calls++; throw new Error('LLM 请求超时(180000ms)') } }
    const failed = await withLlm(dead)
    expect(failed.result.ok).toBe(true)
    expect(calls).toBe(2)
    expect(failed.result.critique).toBeNull()
    expect(String(failed.result.critiqueError)).toContain('超时')
    expect(String(failed.result.note)).toContain('独立审片没有跑成')
    expect(failed.result.report).toBeTruthy()

    // 第一次失败、第二次成功:重试拿到审片结论
    let tries = 0
    const flaky: LLM = {
      chat: async () => {
        tries++
        if (tries === 1) throw new Error('LLM 请求超时(180000ms)')
        return { role: 'assistant', content: '{"verdict":"pass","issues":[],"summary":"可以"}' }
      },
    }
    const retried = await withLlm(flaky)
    expect(retried.result.ok).toBe(true)
    expect(tries).toBe(2)
    expect(retried.result.critique).toMatchObject({ verdict: 'pass', parsed: true })
    expect(retried.result.critiqueError).toBeUndefined()
  }, 120_000)

  it('独立审片超时:不重试,这一轮降级成只有数字体检', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const out = 'film.mp4'
    execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=2', '-pix_fmt', 'yuv420p', join(dir, out)])
    let calls = 0
    const slow: LLM = {
      chat: async () => {
        calls++
        throw new LLMTimeoutError('LLM 请求超时(180000ms,idle)')
      },
    }
    const result = await executeTool('review_film', { out }, { ...ctx(), llm: slow })
    expect(result.result.ok).toBe(true)
    // 超时只发一次:重发同一个请求只会把这一轮再拖一遍
    expect(calls).toBe(1)
    expect(result.result.critique).toBeNull()
    expect(String(result.result.critiqueError)).toContain('超时')
    expect(String(result.result.note)).toContain('超时后没有重试')
    expect(result.result.report).toBeTruthy()
  }, 120_000)

  it('长片整片:只跑数字体检 + 跨段一致性抽查,不拼整片联系表', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    await run('plan_parts', { parts: [{ id: 'p-01', title: '一', seconds: 2 }, { id: 'p-02', title: '二', seconds: 2 }] })
    const out = 'film.mp4'
    execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=4', '-pix_fmt', 'yuv420p', join(dir, out)])
    let seen = ''
    const llm: LLM = {
      chat: async (request) => {
        seen = JSON.stringify(request.messages)
        return { role: 'assistant', content: '{"verdict":"pass","issues":[],"summary":"一致"}' }
      },
    }
    const result = await executeTool('review_film', { out }, { ...ctx(), llm })
    expect(result.result.ok, JSON.stringify(result.result)).toBe(true)
    expect(result.result.scope).toBe('film')
    const consistency = result.result.consistency as { image: string; columns: number; parts: Array<{ id: string; frames: number }> }
    expect(consistency.parts.map((part) => [part.id, part.frames])).toEqual([['p-01', 3], ['p-02', 3]])
    expect(String(result.result.sheet)).toContain('-consistency')
    // 原尺寸单帧、运动条与开头三秒是各段自审的事:整片这一轮不抽
    expect(result.result.stills).toBeUndefined()
    expect(result.result.hook).toBeUndefined()
    expect(seen).toContain('只看跨段一致性')
    expect(seen).not.toContain('开头三秒')
    expect(String(result.result.note)).toContain('各段自审')
    // 明确按段自审时仍然走分镜级审片包
    const part = await executeTool('review_film', { out, scope: 'part' }, { ...ctx(), llm })
    expect(part.result.scope).toBe('part')
    expect(part.result.consistency).toBeUndefined()
  }, 120_000)

  it('整片审片要求拆过段:没拆段时说清原因,不去抽查不存在的东西', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const out = 'film.mp4'
    execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=2', '-pix_fmt', 'yuv420p', join(dir, out)])
    const result = await executeTool('review_film', { out, scope: 'film' }, ctx())
    expect(result.result.ok).toBe(false)
    expect(String(result.result.error)).toContain('没有拆段')
  }, 120_000)

  it('撤销一轮:这一轮新建的文件与出的成片一并撤掉;之前就有的素材留着', async () => {
    openRound()
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('make_audio', { kind: 'sfx', variant: 'whoosh' })
    closeRound()
    openRound()
    await run('write_file', { file: 'shots/two.html', content: PAGE })
    adoptFile('film.mp4', 'mp4')
    closeRound()
    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [2], restored: 2, kept: [] })
    expect(existsSync(join(dir, 'shots/two.html'))).toBe(false)
    expect(existsSync(join(dir, 'film.mp4'))).toBe(false)
    expect(workspace.images()).toEqual([])
    // 素材不在"源文件"清单里(它不算片子写了什么),但撤销不能删掉它
    expect(readdirSync(join(dir, 'assets')).length).toBeGreaterThan(0)
    expect(existsSync(join(dir, 'shots/one.html'))).toBe(true)
  })

  it('agent 写不了剪辑单、素材与状态目录:门禁、人工手改、决策日志只属于用户', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    human.setOverrides('shot-one', [{ at: '#title', text: '用户改的标题' }])
    human.approve('treatment')
    const guarded = [
      'film.html',
      '.state/checkpoints.json',
      '.state/overrides.json',
      '.state/decisions.jsonl',
      '.state/draft.json',
      '.state/../film.html',
      'shots/../.state/checkpoints.json',
      'assets/fake.png',
      'shots/.hidden.html',
    ]
    for (const file of guarded) {
      const result = await run('write_file', { file, content: '{}' })
      expect(result.result.ok, file).toBe(false)
    }
    expect(workspace.approved('look')).toBe(false)
    expect(workspace.approved('treatment')).toBe(true)
    expect(workspace.overrides()).toEqual({ 'shot-one': [{ at: '#title', text: '用户改的标题' }] })
    expect(readProject(dir).project.film.tracks[0]!.clips[0]!.end).toBe(4)
    expect(existsSync(join(dir, 'assets/fake.png'))).toBe(false)
    // 常规路径不受影响:解析后落在 shots/ 下的照常写入
    expect((await run('write_file', { file: 'shots/./two.html', content: PAGE })).result.ok).toBe(true)
  })

  it('agent 没有"批准"和"撤销"工具:撤销只属于用户', async () => {
    expect(toolDefinitions.map((tool) => tool.function.name)).not.toContain('undo_last')
    openRound()
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const result = await run('undo_last')
    expect(result.result.ok).toBe(false)
    expect(result.result.error).toContain('没有这个工具')
    expect(existsSync(join(dir, 'shots/one.html'))).toBe(true)
  })

  it('人工手改优先于 agent 写入的 overrides', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    human.setOverrides('shot-one', [{ at: '#title', text: '用户改的标题' }])
    await run('put_film', { film: film() })
    const read = readProject(dir)
    expect(read.project.film.tracks[0]!.clips[0]!.overrides).toEqual([{ at: '#title', text: '用户改的标题' }])
  })

  it('手改补丁按时间合并:比 agent 上一次写新就盖回去;更旧时文件里这一格没人动过才盖', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const overridesOf = (id: string) => readProject(dir).project.film.tracks.flatMap((track) => track.clips).find((clip) => clip.id === id)!.overrides

    // 第一轮:agent 写了 film.html
    openRound()
    await run('put_film', { film: film() })
    closeRound()
    // 用户在工作台手改:补丁比 agent 上一次写新,盖回去
    human.setOverrides('shot-one', [{ at: '#title', text: '界面里改的标题' }])
    openRound()
    await run('put_film', { film: film() })
    closeRound()
    expect(overridesOf('shot-one')).toEqual([{ at: '#title', text: '界面里改的标题' }])

    // 再一轮:补丁已经比 agent 上一次写旧了,但文件里这一格还是它的值(没人动过)→ 照样盖回去,agent 覆盖不掉
    openRound()
    await run('put_film', { film: film() })
    closeRound()
    expect(overridesOf('shot-one')).toEqual([{ at: '#title', text: '界面里改的标题' }])
  })

  it('手改补丁按时间合并:用户后来直接在 film.html 里改了同一格,旧补丁不再盖回去', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('write_file', { file: 'shots/two.html', content: PAGE })
    const overridesOf = (id: string) => readProject(dir).project.film.tracks.flatMap((track) => track.clips).find((clip) => clip.id === id)!.overrides

    human.setOverrides('shot-one', [{ at: '#title', text: '界面里改的标题' }])
    openRound()
    await run('put_film', { film: film() })
    closeRound()
    expect(overridesOf('shot-one')).toEqual([{ at: '#title', text: '界面里改的标题' }])

    // 用户自己在编辑器里把同一格改成了新值:人写的,不记变更集
    const edited = readProject(dir).project.film
    edited.tracks[0]!.clips[0]!.overrides = [{ at: '#title', text: '编辑器里改的标题' }]
    workspace.writeHuman(FILM_FILE, serializeFilm(edited))

    // 下一轮 agent 只动别的片段:这一格保持用户在编辑器里的新值,旧补丁不复活
    openRound()
    const patched = await run('patch_film', { upsert: [{ id: 'shot-two', kind: 'page', src: 'shots/two.html', at: 4, start: 0, end: 4, shot: 'two' }] })
    closeRound()
    expect(patched.result.ok, JSON.stringify(patched.result)).toBe(true)
    expect(overridesOf('shot-one')).toEqual([{ at: '#title', text: '编辑器里改的标题' }])

    // agent 整份重写(片段上没写手改):旧补丁同样不盖回去
    openRound()
    await run('put_film', { film: film() })
    closeRound()
    expect(overridesOf('shot-one')).toEqual([])
  })

  it('决策日志只追加', async () => {
    await run('log_decision', { category: 'style', subject: '全片', choice: 'keynote' })
    await run('log_decision', { category: 'style', subject: '全片', choice: 'paper' })
    expect(workspace.decisions().map((decision) => decision.choice)).toEqual(['keynote', 'paper'])
    // 决策审计在库里,只追加:两条都在,旧的没被改
    expect(workspace.decisions()).toHaveLength(2)
    expect(workspace.decisions()[0]).toMatchObject({ category: 'style', subject: '全片', choice: 'keynote' })
  })

  it('撤销一轮:这一轮改过的文件回到开工前的样子', async () => {
    openRound()
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    closeRound()
    openRound()
    await run('write_file', { file: 'shots/one.html', content: PAGE.replace('duration: 4', 'duration: 5') })
    closeRound()
    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [2], restored: 1, kept: [] })
    expect(readFileSync(join(dir, 'shots/one.html'), 'utf8')).toBe(PAGE)
  })

  it('没有成片时 review_film 明确报错', async () => {
    const result = await run('review_film')
    expect(result.result.ok).toBe(false)
    expect(result.result.error).toContain('先 render_film')
  })

  it('make_audio(kind=sfx) 落盘并可命中缓存;跨 kind 混传参数报 invalid_args', async () => {
    const first = await run('make_audio', { kind: 'sfx', variant: 'whoosh' })
    const second = await run('make_audio', { kind: 'sfx', variant: 'whoosh' })
    expect(first.result.ref).toMatch(/^assets\/[0-9a-f]{16}\.wav$/)
    expect(second.result.ref).toBe(first.result.ref)
    expect((await run('make_audio', { kind: 'sfx', mood: 'calm', seconds: 2 })).result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect((await run('make_audio', { kind: 'music', variant: 'whoosh' })).result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect((await run('make_audio', { kind: 'fetch', prompt: 'rain' })).result).toMatchObject({ ok: false, code: 'invalid_args' })
  })

  it('make_audio(kind=music) 走音频注册表落盘,并带回乐谱信息', async () => {
    const result = await run('make_audio', { kind: 'music', mood: 'calm', seconds: 2 })
    expect(result.result).toMatchObject({ ok: true, provider: 'synth' })
    expect(result.result.bpm).toBeGreaterThan(30)
    expect(result.result.key).toMatch(/^[A-G]#? (major|minor)$/)
    expect(result.result.ref).toMatch(/^assets\/[0-9a-f]{16}\.wav$/)
  })

  it('make_audio(kind=music) 显式给 bpm 就按它生成,越界或非法值明确报错', async () => {
    // 缺省:情绪自带的固定速度(calm 是 66)
    expect((await run('make_audio', { kind: 'music', mood: 'calm', seconds: 2 })).result.bpm).toBe(66)
    // 显式给:按给的速度生成,时间线的拍点才和它对得上
    const fast = await run('make_audio', { kind: 'music', mood: 'calm', seconds: 2, bpm: 120 })
    expect(fast.result).toMatchObject({ ok: true, bpm: 120 })
    // 缓存键带上 bpm:同样的参数命中同一份,换个速度就是另一份
    expect((await run('make_audio', { kind: 'music', mood: 'calm', seconds: 2, bpm: 120 })).result.ref).toBe(fast.result.ref)
    expect((await run('make_audio', { kind: 'music', mood: 'calm', seconds: 2, bpm: 90 })).result.ref).not.toBe(fast.result.ref)
    for (const bpm of [0, -60, 500, Number.NaN, 'fast']) {
      const bad = await run('make_audio', { kind: 'music', mood: 'calm', seconds: 2, bpm })
      expect(bad.result.ok).toBe(false)
      expect(String(bad.result.error)).toContain('bpm')
    }
  })

  it('make_audio(kind=music) 点名没配好的来源就明确报错', async () => {
    const result = await run('make_audio', { kind: 'music', mood: 'calm', seconds: 2, provider: 'service' })
    expect(result.result.ok).toBe(false)
    expect(result.result.error).toContain('MOTIONSHOT_MUSIC_URL')
  })

  it('make_audio(kind=music) 定制编制、摇摆量与人性化;不合法的值明确报错', async () => {
    const thin = await run('make_audio', { kind: 'music', mood: 'tech', seconds: 4, parts: ['pad', 'bass'], humanize: 0 })
    expect(thin.result).toMatchObject({ ok: true, parts: ['pad', 'bass'] })
    const swung = await run('make_audio', { kind: 'music', mood: 'tech', seconds: 4, swing: 0.5 })
    expect(swung.result).toMatchObject({ ok: true, swing: 0.5 })
    // 摇摆量进缓存键:换个摇摆量就是另一份音频
    expect((await run('make_audio', { kind: 'music', mood: 'tech', seconds: 4, swing: 0.2 })).result.ref).not.toBe(swung.result.ref)
    expect((await run('make_audio', { kind: 'music', mood: 'tech', seconds: 4, parts: ['pad'] })).result.parts).toEqual(['pad'])
    for (const bad of [{ parts: ['piano'] }, { swing: 2 }, { swing: -1 }, { humanize: 5 }]) {
      const failed = await run('make_audio', { kind: 'music', mood: 'tech', seconds: 4, ...bad })
      expect(failed.result.ok).toBe(false)
    }
  })

  it('make_audio(kind=music) 直接写乐谱:按给的时间与力度演奏,不合规的音符逐条报出来', async () => {
    const written = await run('make_audio', {
      kind: 'music',
      mood: 'calm',
      seconds: 4,
      bpm: 120,
      notes: [
        { t: 0, dur: 0.5, pitch: 60, instrument: 'lead', vel: 0.8 },
        { t: 0.5, dur: 0.5, pitch: 64, instrument: 'bell', pan: -0.4 },
      ],
    })
    expect(written.result).toMatchObject({ ok: true, notes: 2, bpm: 120 })
    expect(written.result.parts).toEqual(['lead', 'bell'])
    const bad = await run('make_audio', { kind: 'music', mood: 'calm', seconds: 4, notes: [{ t: 0, dur: 0.5, pitch: 60, instrument: 'piano' }, { t: 9, dur: 0.5, pitch: 60, instrument: 'lead' }] })
    expect(bad.result.ok).toBe(false)
    // 首行自带第一条问题;全部问题在 details 里
    expect(String(bad.result.error)).toContain('instrument 只能是')
    expect(String(bad.result.details)).toContain('超出片长')
  })

  it('check_film(aspect=cues):配乐带摇摆时说明弱拍要往后挪多少毫秒,正拍不受影响', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const music = await run('make_audio', { kind: 'music', mood: 'bright', seconds: 8, bpm: 120, swing: 0.6 })
    expect(music.result).toMatchObject({ ok: true, bpm: 120, swing: 0.6 })
    const withMusic: FilmDoc = {
      ...film(4),
      tracks: [
        { clips: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 4, shot: 'one', overrides: [], extra: {} }] },
        { id: 'sound', clips: [{ id: 'music', kind: 'audio', src: music.result.ref as string, at: 0, start: 0, end: 7.5, overrides: [], extra: {} }] },
      ],
    }
    expect((await run('put_film', { film: withMusic })).result.ok).toBe(true)
    const cues = await run('check_film', { aspect: 'cues', options: { beats: [0, 2, 4, 6], bpm: 120 } })
    // 速度照样对得上:摇摆不动正拍
    expect(cues.result.audio).toMatchObject({ bpm: 120, consistent: true, swing: 0.6, swingShiftMs: 50 })
    expect(String(cues.result.note)).toContain('弱拍')
  })

  it('check_film(aspect=beats) 与 cues 缺拍点自动触发测拍并缓存到 .state/beats.json', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const music = await run('make_audio', { kind: 'music', mood: 'tech', seconds: 8, bpm: 120 })
    expect(music.result.ok).toBe(true)
    const withMusic: FilmDoc = {
      ...film(4),
      tracks: [
        { clips: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 4, shot: 'one', overrides: [], extra: {} }] },
        { id: 'sound', clips: [{ id: 'music', kind: 'audio', src: music.result.ref as string, at: 0, start: 0, end: 7.5, overrides: [], extra: {} }] },
      ],
    }
    expect((await run('put_film', { film: withMusic })).result.ok).toBe(true)
    // 第一次直接调 aspect=beats:解码并缓存
    const measured = await run('check_film', { aspect: 'beats', options: { bpmHint: 120 } })
    expect(measured.result.ok, JSON.stringify(measured.result)).toBe(true)
    expect(measured.result.cached).toBe(false)
    expect(typeof measured.result.bpm).toBe('number')
    // 第二次命中缓存
    const cached = await run('check_film', { aspect: 'beats' })
    expect(cached.result.cached).toBe(true)
    // 清空 beats.json 后直接调 aspect=cues(既没给 beats 也没 timeline.js):自动触发测拍并写缓存
    workspace.writeJson('beats.json', { items: {} })
    const autoCues = await run('check_film', { aspect: 'cues', options: { bpm: 120 } })
    const afterCache = workspace.readJson<{ items?: Record<string, unknown> }>('beats.json', { items: {} })
    expect(Object.keys(afterCache.items ?? {}).length).toBe(1)
    if (measured.result.usable) {
      expect(autoCues.result.ok).toBe(true)
      expect(autoCues.result.beatsFrom).toBe('beats')
    }
  })

  it('音频来源从 get_workspace 的 capabilities 里读得到:自动顺序、可用性与每项能做什么', async () => {
    const result = await run('get_workspace')
    const caps = result.result.capabilities as { audio: { available: boolean; auto: string[]; providers: Array<{ id: string; kinds: string[]; cost: string; available: boolean }> } }
    const audio = caps.audio
    expect(audio).toMatchObject({ available: true, auto: ['sampler', 'synth'] })
    expect(audio.providers.map((source) => source.id)).toEqual(['sampler', 'synth', 'service', 'elevenlabs-music', 'elevenlabs-sfx', 'stability', 'minimax', 'suno', 'fal', 'replicate', 'freesound', 'jamendo'])
    // 原来的 list_audio_sources 只多一个 kind 过滤:每项自带 kinds,模型自己就能挑
    expect(audio.providers.every((source) => Array.isArray(source.kinds) && source.kinds.length > 0)).toBe(true)
    expect(audio.providers.find((source) => source.id === 'sampler')).toMatchObject({ cost: expect.any(String), available: expect.any(Boolean) })
    // 工具清单里已经没有 list_audio_sources
    expect(toolDefinitions.map((tool) => tool.function.name)).not.toContain('list_audio_sources')
  })

  it('find_audio / make_audio(kind=fetch):检索候选并按 id 取回', async () => {
    const library: AudioSource = {
      id: 'lib',
      name: '素材库',
      kinds: ['sfx', 'music'],
      modes: ['search'],
      cost: 'free',
      license: 'CC0',
      available: true,
      async search(request) {
        return [{ id: 'a1', source: 'lib', kind: request.kind, url: 'https://example.invalid/a.mp3', seconds: 2, license: 'CC0' }]
      },
      async fetch() {
        return {
          provider: 'lib',
          bytes: new Uint8Array([1, 2]),
          ext: 'mp3',
          seconds: 2,
          credits: [{ source: '素材库:测试', license: 'CC0', url: 'https://example.invalid/a' }],
        }
      },
    }
    const caps: Capabilities = { ...capabilities, audio: createAudioRegistry([library]) }
    const custom = (name: string, args: unknown) => executeTool(name, args, { ...ctx(), capabilities: caps })

    const found = await custom('find_audio', { query: 'rain' })
    expect(found.result).toMatchObject({ ok: true, source: 'lib' })
    const candidates = found.result.candidates as Array<{ id: string }>
    expect(candidates[0]?.id).toBe('a1')

    const used = await custom('make_audio', { kind: 'fetch', provider: 'lib', id: 'a1' })
    expect(used.result).toMatchObject({ ok: true, provider: 'lib', seconds: 2 })
    expect(used.result.ref).toMatch(/^assets\/[0-9a-f]{16}\.mp3$/)
  })

  it('find_audio 没有检索来源时明确报错', async () => {
    const result = await run('find_audio', { query: 'rain' })
    expect(result.result.ok).toBe(false)
    expect(result.result.error).toContain('没有可用的音效检索来源')
  })

  it('参数错误给出可读错误', async () => {
    const result = await run('render_stills', { src: 'shots/none.html', ts: [1] })
    expect(result.result.ok).toBe(false)
    expect(result.result.error).toContain('页面不存在')
  })

  it('静帧批量:参数不合规时先说清,不去启动渲染器', async () => {
    // 一页也没给
    expect((await run('render_stills', {})).result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect(String((await run('render_stills', {})).result.retry_hint)).toContain('batch')
    // 一页与一批同时给
    expect((await run('render_stills', { src: 'shots/one.html', ts: [1], batch: [{ src: 'shots/one.html', ts: [1] }] })).result.error).toContain('二选一')
    // 一批里缺 src 或缺时刻
    expect((await run('render_stills', { batch: [{ ts: [1] }] })).result.error).toContain('缺 src')
    expect((await run('render_stills', { batch: [{ src: 'shots/one.html' }] })).result.error).toContain('至少给一个时刻')
    // 一批里页面不存在:整批不启动
    expect((await run('render_stills', { batch: [{ src: 'shots/none.html', ts: [1] }] })).result.error).toContain('页面不存在')
    // 超过上限:分几批
    const many = Array.from({ length: MAX_BATCH_STILLS + 1 }, (_, index) => ({ src: `shots/s${index + 1}.html`, ts: [1] }))
    const over = await run('render_stills', { batch: many })
    expect(over.result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect(String(over.result.error)).toContain(`一次最多出 ${MAX_BATCH_STILLS} 页`)
  })
})

describe('实拍素材检索', () => {
  it('get_media(kind=image) 按片子的画幅检索:横屏取 16:9,竖屏取 9:16', async () => {
    const search = vi.fn(async () => [
      { id: '1', provider: 'pexels', kind: 'image' as const, width: 1920, height: 1080, url: 'https://cdn/a.jpg', license: 'Pexels' },
    ])
    const stock = { available: true as const, search, fetch: async () => ({ bytes: new Uint8Array([1, 2, 3]), mime: 'image/jpeg' }) }
    const caps: Capabilities = { ...capabilities, stock }
    expect((await executeTool('get_media', { kind: 'image', query: 'city' }, { ...ctx(), capabilities: caps })).result.ok).toBe(true)
    expect(search).toHaveBeenLastCalledWith('city', { kind: 'image', count: 1, aspect: '16:9' })

    writeFilm(dir, { ...film(), width: 1080, height: 1920 })
    expect((await executeTool('get_media', { kind: 'image', query: 'city' }, { ...ctx(), capabilities: caps })).result.ok).toBe(true)
    expect(search).toHaveBeenLastCalledWith('city', { kind: 'image', count: 1, aspect: '9:16' })
  })

  it('get_media(kind=video) 取回实拍视频:按画幅检索、落进 assets、记许可、返回素材时长', async () => {
    writeFilm(dir, { ...film(), width: 1080, height: 1920 })
    const search = vi.fn(async () => [
      {
        id: '7', provider: 'pexels', kind: 'video' as const, width: 1080, height: 1920, duration: 7,
        url: 'https://cdn/a.mp4', license: 'Pexels', author: 'Ann', pageUrl: 'https://www.pexels.com/video/7',
      },
    ])
    const fetch = vi.fn(async () => ({ bytes: new Uint8Array([9, 9, 9]), mime: 'video/mp4' }))
    const caps: Capabilities = { ...capabilities, stock: { available: true as const, search, fetch } }

    const result = await executeTool('get_media', { kind: 'video', query: 'ocean' }, { ...ctx(), capabilities: caps })
    expect(search).toHaveBeenCalledWith('ocean', { kind: 'video', count: 1, aspect: '9:16' })
    expect(result.result).toMatchObject({ ok: true, width: 1080, height: 1920, duration: 7, license: 'Pexels', author: 'Ann' })
    const ref = result.result.ref as string
    expect(ref).toMatch(/^assets\/[0-9a-f]{16}\.mp4$/)
    expect(existsSync(workspace.path(ref))).toBe(true)
    expect(workspace.credits()).toEqual([expect.objectContaining({ file: ref, source: 'pexels', license: 'Pexels', author: 'Ann' })])
  })

  it('get_media(kind=video) 传 prompt 明确报错:视频没有生成能力,不能静默忽略', async () => {
    const result = await executeTool('get_media', { kind: 'video', prompt: '一只猫' }, ctx())
    expect(result.result.ok).toBe(false)
    expect(String(result.result.error)).toContain('没有生成能力')
  })

  it('没有 Pexels 密钥时 get_media(kind=video) 说明原因,不报错', async () => {
    const result = await executeTool('get_media', { kind: 'video', query: 'ocean' }, ctx())
    expect(result.result.ok).toBe(false)
    expect(String(result.result.error)).toContain('PEXELS_API_KEY')
  })
})

describe('参考', () => {
  it('检索并读取内置参考;不存在的 id 给出明确错误;只传 file 不给 ref 报 invalid_args', async () => {
    const list = await run('read_reference')
    expect((list.result.references as Array<{ id: string }>).map((ref) => ref.id)).toEqual(
      expect.arrayContaining(['guide:director', 'guide:technique', 'guide:style-keynote']),
    )
    const guide = await run('read_reference', { ref: 'guide:technique' })
    expect(guide.result.text).toContain('window.film')
    expect((await run('read_reference', { ref: 'guide:nope' })).result.ok).toBe(false)
    expect((await run('read_reference', { file: 'main.js' })).result).toMatchObject({ ok: false, code: 'invalid_args' })
  })

  it('范例源码不设门禁:没写策划也读得到,只提一句;读到了带契约说明,并留痕', async () => {
    const lib = join(dir, 'lemo')
    mkdirSync(join(lib, 'styles', 'neon', 'demo'), { recursive: true })
    writeFileSync(join(lib, 'AGENTS.md'), '# agents')
    writeFileSync(join(lib, 'styles', 'neon', 'STYLE.md'), '# neon')
    writeFileSync(join(lib, 'styles', 'neon', 'demo', 'main.js'), 'const a = 1')
    const refCtx = () => ({ workspace, capabilities, references: { lemoLib: lib, filmDir: dir } })
    const read = (args: unknown) => executeTool('read_reference', args, refCtx())

    // 没写策划也读得到:只提一句,读不读由模型自己判断
    const early = await read({ ref: 'example:lemo-neon' })
    expect(early.result.ok).toBe(true)
    expect(String(early.result.note)).toContain('策划')

    writeFileSync(join(dir, 'treatment.md'), '# 策划')
    expect((await read({ ref: 'example:lemo-neon' })).result.files).toEqual(['main.js'])
    const file = await read({ ref: 'example:lemo-neon', file: 'main.js' })
    expect(file.result.text).toBe('const a = 1')
    expect(String(file.result.note)).toContain('window.film')
    expect(workspace.decisions().some((decision) => decision.subject === '读参考')).toBe(true)
  })

  it('ask_user 与 request_approval 不改片子,只挂起', async () => {
    const question = await run('ask_user', { question: '要竖屏吗?', options: '竖屏\n横屏' })
    expect(question.pause).toEqual({ kind: 'question', question: '要竖屏吗?', options: ['竖屏', '横屏'] })
    await seedLookDoc()
    const approval = await run('request_approval', { stage: 'look', summary: '两个镜头的静帧' })
    expect(approval.pause).toMatchObject({ kind: 'approval', stage: 'look' })
  })

  it('ask_user 的候选兼容 <item> 标记、列表符号与重复项', async () => {
    const question = await run('ask_user', {
      question: '确认哪几项?',
      options: '<item>按建议全部确认</item><item>目标选 A</item>\n- 风格换蓝图\n<item>目标选 A</item>',
    })
    expect(question.pause?.options).toEqual(['按建议全部确认', '目标选 A', '风格换蓝图'])
  })

  it('propose_options:2–3 个分镜版本挂起等用户挑;数量、镜头、id 与推荐数都校验', async () => {
    const plans = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `plan-${index + 1}`,
        title: `方案${index + 1}`,
        summary: `讲法 ${index + 1}`,
        shots: [{ title: '开场', seconds: 2 }, { title: '收尾', say: '一句话' }],
        subtitles: ['一行字幕'],
        voice: ['一句旁白'],
        music: '铺底',
        ...(index === 0 ? { recommended: true } : {}),
      }))
    const ok = await run('propose_options', { question: '挑一个', plans: plans(2) })
    expect(ok.pause).toMatchObject({ kind: 'options', subject: 'structure', stage: 'treatment', question: '挑一个' })
    expect(ok.pause?.plans).toHaveLength(2)
    // 提案时没有 id 的镜头按顺序补 01、02:分镜墙与页面文件靠它对齐
    expect(ok.pause?.plans?.[0]?.shots.map((shot) => shot.id)).toEqual(['01', '02'])
    expect(ok.pause?.plans?.[0]).toMatchObject({
      id: 'plan-1',
      title: '方案1',
      recommended: true,
      shots: [{ title: '开场', seconds: 2 }, { title: '收尾', say: '一句话' }],
      subtitles: ['一行字幕'],
      voice: ['一句旁白'],
      music: '铺底',
    })
    // 不上字幕、不配旁白的方案:这两个字段就不出现
    const bare = plans(2)
    bare[1] = { ...bare[1]!, subtitles: [], voice: [], music: '' }
    const lean = await run('propose_options', { question: '挑', plans: bare })
    expect(lean.pause?.plans?.[1]).not.toHaveProperty('subtitles')
    expect(lean.pause?.plans?.[1]).not.toHaveProperty('music')
    // 字幕、旁白、参考图是「每行一条」的文本:按换行拆成数组,空行不算
    const text = plans(2) as Array<Record<string, unknown>>
    text[0] = { ...text[0]!, subtitles: '第一行\n\n第二行', voice: '一句旁白' }
    const lines = await run('propose_options', { question: '挑', plans: text })
    expect(lines.pause?.plans?.[0]).toMatchObject({ subtitles: ['第一行', '第二行'], voice: ['一句旁白'] })
    // 校验
    expect((await run('propose_options', { question: '挑', plans: plans(1) })).result.ok).toBe(false)
    expect((await run('propose_options', { question: '挑', plans: plans(4) })).result.ok).toBe(false)
    const dup = plans(2)
    dup[1] = { ...dup[1]!, id: dup[0]!.id }
    expect((await run('propose_options', { question: '挑', plans: dup })).result.ok).toBe(false)
    const noShots = plans(2)
    noShots[0] = { ...noShots[0]!, shots: [] }
    expect((await run('propose_options', { question: '挑', plans: noShots })).result.ok).toBe(false)
    const twoRec = plans(2)
    twoRec[1] = { ...twoRec[1]!, recommended: true }
    expect((await run('propose_options', { question: '挑', plans: twoRec })).result.ok).toBe(false)
    const noTitle = plans(2)
    noTitle[1] = { ...noTitle[1]!, title: '  ' }
    expect((await run('propose_options', { question: '挑', plans: noTitle })).result.ok).toBe(false)
  })

  it('propose_options:kind=style 给风格候选;色板、字体与运动都校验', async () => {
    const styles = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `style-${index + 1}`,
        name: `风格${index + 1}`,
        summary: `气质 ${index + 1}`,
        palette: ['#070b12', '#ffb648', '#eaf5ff'],
        type: { display: '思源宋体', body: '思源黑体' },
        motion: '极慢推近',
        ...(index === 0 ? { recommended: true } : {}),
      }))
    const ok = await run('propose_options', { question: '挑个风格', kind: 'style', styles: styles(2) })
    expect(ok.pause).toMatchObject({ kind: 'options', subject: 'style', stage: 'treatment', question: '挑个风格' })
    expect(ok.pause?.styles?.[0]).toMatchObject({ id: 'style-1', name: '风格1', recommended: true, palette: ['#070b12', '#ffb648', '#eaf5ff'] })
    expect(ok.pause?.plans).toBeUndefined()
    // 校验:数量、颜色格式、运动说明
    expect((await run('propose_options', { question: '挑', kind: 'style', styles: styles(1) })).result.ok).toBe(false)
    const badColor = styles(2)
    badColor[0] = { ...badColor[0]!, palette: ['near-black', '#ffffff'] }
    expect((await run('propose_options', { question: '挑', kind: 'style', styles: badColor })).result.ok).toBe(false)
    const noMotion = styles(2)
    noMotion[0] = { ...noMotion[0]!, motion: ' ' }
    expect((await run('propose_options', { question: '挑', kind: 'style', styles: noMotion })).result.ok).toBe(false)
  })

  it('propose_options:取自外部包就带上 from;包里没有的 id 丢掉并说明', async () => {
    const lib = join(dir, 'lemo')
    mkdirSync(join(lib, 'styles', 'ascii-crt', 'demo', 'stills'), { recursive: true })
    writeFileSync(join(lib, 'styles', 'ascii-crt', 'STYLE.md'), '# ascii')
    writeFileSync(join(lib, 'styles', 'ascii-crt', 'demo', 'stills', 'styleframe.jpg'), 'jpg')
    const refs = { lemoLib: lib, filmDir: dir }
    const pick = (from?: string) => ({
      id: from ? 'style-pack' : 'style-own',
      name: from ? 'CRT 终端' : '自拟',
      palette: ['#0b0d0c', '#6fd08c', '#d7e0d4'],
      type: { display: 'VT323', body: 'Noto Sans SC' },
      motion: '只有光标在闪',
      ...(from ? { from } : {}),
    })
    const propose = (body: Record<string, unknown>) => executeTool('propose_options', body, { ...ctx(), references: refs })

    const packed = await propose({ question: '挑', kind: 'style', styles: [pick('guide:lemo-style-ascii-crt'), pick()] })
    // 对得上的保留来源,界面就能换成包里的成片画面;自拟的没有 from
    expect(packed.pause?.styles?.[0]).toMatchObject({ from: 'guide:lemo-style-ascii-crt' })
    expect(packed.pause?.styles?.[1]?.from).toBeUndefined()

    // 包里没有这个 id:提案照常能提,只是退回画出来的示意,并在回执里说清楚
    const stale = await propose({ question: '挑', kind: 'style', styles: [pick('guide:lemo-style-nope'), pick()] })
    expect(stale.result.ok).toBe(true)
    expect(stale.pause?.styles?.[0]?.from).toBeUndefined()
    expect(String(stale.result.note)).toContain('找不到')
  })
})

// 真实出图(本机 Chromium);默认跳过,MOTIONSHOT_NET=1 时运行
describe.skipIf(!process.env.MOTIONSHOT_NET)('真实出图', () => {
  // 本机浏览器出图慢(SwiftShader 软件渲染)
  it('全新片子(还没有剪辑单)也能出静帧', async () => {
    rmSync(join(dir, 'film.html'))
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const still = await run('render_stills', { src: 'shots/one.html', ts: [1] })
    expect(still.result.ok, JSON.stringify(still.result)).toBe(true)
    expect(existsSync(join(dir, 'film.html'))).toBe(true)
  }, 240_000)
  it('两个页面取同一时刻的静帧互不覆盖,各自命中缓存', async () => {
    const red =PAGE.replace('document.title = String(t)', "document.body.style.background = 'red'")
    const blue = PAGE.replace('document.title = String(t)', "document.body.style.background = 'blue'")
    await run('write_file', { file: 'shots/red.html', content: red })
    await run('write_file', { file: 'shots/blue.html', content: blue })
    const first = await run('render_stills', { src: 'shots/red.html', ts: [1] })
    const second = await run('render_stills', { src: 'shots/blue.html', ts: [1] })
    expect(first.result.ok, JSON.stringify(first.result)).toBe(true)
    expect(second.result.ok, JSON.stringify(second.result)).toBe(true)
    expect(first.result.image).toMatch(/^\.state\/stills\/[0-9a-f]{16}\.jpe?g$/)
    expect(second.result.image).not.toBe(first.result.image)
    expect(readFileSync(workspace.path(first.result.image as string)).equals(readFileSync(workspace.path(second.result.image as string)))).toBe(false)
    expect(first.images[0]).toContain('.state/stills/')
    expect((await run('render_stills', { src: 'shots/red.html', ts: [1] })).result.cached).toBe(true)
    expect(workspace.images().map((image) => image.ref)).toEqual(expect.arrayContaining([first.result.image, second.result.image]))
  }, 240_000)

  it('一次出多页:回执按顺序给多张图,第二次整批命中缓存', async () => {
    const red = PAGE.replace('document.title = String(t)', "document.body.style.background = 'red'")
    const blue = PAGE.replace('document.title = String(t)', "document.body.style.background = 'blue'")
    await run('write_file', { file: 'shots/red.html', content: red })
    await run('write_file', { file: 'shots/blue.html', content: blue })
    const batch = await run('render_stills', { batch: [{ src: 'shots/red.html', ts: [1] }, { src: 'shots/blue.html', ts: [1] }] })
    expect(batch.result.ok, JSON.stringify(batch.result)).toBe(true)
    const images = batch.result.images as Array<{ src: string; shot: string; image: string; cached: boolean }>
    expect(images.map((item) => [item.src, item.shot, item.cached])).toEqual([
      ['shots/red.html', 'red', false],
      ['shots/blue.html', 'blue', false],
    ])
    expect(images[0]!.image).not.toBe(images[1]!.image)
    expect(batch.images).toHaveLength(2)
    // 两页的图不互相覆盖
    expect(readFileSync(workspace.path(images[0]!.image)).equals(readFileSync(workspace.path(images[1]!.image)))).toBe(false)
    // 第二次整批命中缓存
    const again = await run('render_stills', { batch: [{ src: 'shots/red.html', ts: [1] }, { src: 'shots/blue.html', ts: [1] }] })
    expect((again.result.images as Array<{ cached: boolean }>).map((item) => item.cached)).toEqual([true, true])
  }, 240_000)

  it('引擎范例页单独能渲:装上引擎脚本后出图', async () => {
    const base = mkdtempSync(join(tmpdir(), 'motionshot-agent-engine-render-'))
    try {
      const filmDir = join(base, 'film')
      mkdirSync(filmDir, { recursive: true })
      const { workspace: ws } = filmOf(filmDir)
      ws.ensureFilm()
      const call = (name: string, args: unknown = {}): ReturnType<typeof executeTool> =>
        executeTool(name, args, { workspace: ws, capabilities, references: { lemoLib: null, filmDir } })
      await call('write_file', { file: 'common.js', content: 'window.PALETTE = { ink: "#111" };\n' })
      const saved = await call('save_engine', { name: 'demo-kit', summary: '最小引擎' })
      expect(saved.result.ok, JSON.stringify(saved.result)).toBe(true)
      // 新片子带上工作区素材:这里直接把引擎目录搬进片子,等同于工作区素材的硬链接
      mkdirSync(join(filmDir, 'assets/engine'), { recursive: true })
      cpSync(join(base, 'assets/engine/demo-kit'), join(filmDir, 'assets/engine/demo-kit'), { recursive: true })
      const still = await call('render_stills', { src: 'assets/engine/demo-kit/example.html', ts: [1] })
      expect(still.result.ok, JSON.stringify(still.result)).toBe(true)
      expect(still.images).toHaveLength(1)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, 240_000)

  it('长片的两个门禁都批准后整片渲染放行(命中缓存,不真的渲)', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE.replace('duration: 4', 'duration: 40') })
    await run('put_film', { film: film(35) })
    await approveLook()
    human.approve('sample')
    const out = defaultOut(dir)
    writeFileSync(join(dir, out), '')
    workspace.rememberRender(filmKey(dir), out)
    // 单个 35 秒的讲解镜头:密度门禁要放宽才放行
    const full = await run('render_film', { maxShotSeconds: 40, minShotsPerMinute: 1 })
    expect(full.result.ok, JSON.stringify(full.result)).toBe(true)
    expect(full.result.cached).toBe(true)
  }, 240_000)

  it('check_film(determinism):整片抽帧各画两遍;跨帧留状态的页面不通过,按 t 推导的通过', async () => {
    // 每画一帧就换一次底色:同一个 t 画两遍不是同一幅画面
    const stateful = PAGE.replace('document.title = String(t)', 'document.body.style.background = (window.n = (window.n ?? 0) + 1) % 2 ? "red" : "blue"')
    await run('write_file', { file: 'shots/one.html', content: stateful })
    await run('put_film', { film: film(4) })
    const bad = await run('check_film', { aspect: 'determinism' })
    expect(bad.result.ok, JSON.stringify(bad.result)).toBe(true)
    expect(bad.result.passes).toBe(false)
    expect((bad.result.problems as string[]).join(' ')).toContain('two different pictures')
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    const good = await run('check_film', { aspect: 'determinism' })
    expect(good.result.ok, JSON.stringify(good.result)).toBe(true)
    expect(good.result.passes).toBe(true)
  }, 240_000)
})

describe('工作区层的对话', () => {
  /** 用户给的库根目录;库在它之下的 .motionshot/ */
  let base = ''
  let root = ''
  let wsDir = ''
  let ws: FilmWorkspace
  const wsCtx = () => ({ workspace: ws, scope: 'workspace' as const, capabilities, references: { lemoLib: null, filmDir: wsDir } })
  const wsRun = (name: string, args: unknown = {}) => executeTool(name, args, wsCtx(), workspaceScopeTools)

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'motionshot-agent-ws-'))
    root = libraryRoot(base)
    createWorkspace(root, 'brand', { title: '品牌' })
    wsDir = join(root, 'brand')
    ws = workspaceOf(wsDir)
  })
  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('只给工作区层的工具', async () => {
    expect(workspaceScopeTools.map((tool) => tool.name).sort()).toEqual(['ask_user', 'create_film', 'get_workspace', 'log_decision', 'read_reference', 'update_workspace'])
    expect((await wsRun('render_film')).result.ok).toBe(false)
    // 主对话 TOOLS 的 update_workspace 不暴露 plan 字段(保持零增量)
    const filmUpdate = toolDefinitions.find((tool) => tool.function.name === 'update_workspace')
    expect((filmUpdate?.function.parameters as { properties?: Record<string, unknown> })?.properties).not.toHaveProperty('plan')
  })

  it('get_workspace 只回工作区层与已有的片子,不碰片子里的文件', async () => {
    const got = await wsRun('get_workspace')
    expect(got.result.workspace).toMatchObject({ name: 'brand', title: '品牌', films: [] })
    expect(got.result.humanFields).toEqual([])
    expect(got.result).not.toHaveProperty('files')
    expect(got.result.note).toContain('还没有片子')
    // 开了片子之后列出来
    await wsRun('create_film', { brief: '做一支 20 秒预告' })
    expect((await wsRun('get_workspace')).result.workspace).toMatchObject({ films: [{ name: 'film' }] })
  })

  it('update_workspace 写回工作区根,认工作区根上的手改记录', async () => {
    const written = await wsRun('update_workspace', { background: '频道做给独立开发者', goals: ['拉新', ' '] })
    expect(written.result.written).toEqual(['background', 'goals'])
    expect(readWorkspaceInfo(wsDir)).toMatchObject({ background: '频道做给独立开发者', goals: ['拉新'] })
    writeWorkspaceInfo(wsDir, { ...readWorkspaceInfo(wsDir)!, humanLocks: ['audience'] })
    const blocked = await wsRun('update_workspace', { audience: '别人', intent: '预热' })
    expect(blocked.result).toMatchObject({ written: ['intent'], skipped: [{ field: 'audience', reason: '用户在工作台改过这一项' }] })
    expect(readWorkspaceInfo(wsDir)?.humanLocks).toEqual(['audience'])
    // force 覆盖之后锁摘掉:这一项从此跟着 agent 走
    await wsRun('update_workspace', { audience: '别人', force: true })
    expect(readWorkspaceInfo(wsDir)).toMatchObject({ audience: '别人' })
    expect(readWorkspaceInfo(wsDir)?.humanLocks).toBeUndefined()
  })

  it('update_workspace(plan) 写回整体规划:手改过的行不覆盖也删不掉,force 才覆盖;片子层不能改', async () => {
    const wrote = await wsRun('update_workspace', { plan: { note: '先做前三部', films: [{ id: 'p-01', title: '开场', say: '为什么做这件事', seconds: 60 }, { id: 'p-02', title: '核心概念', say: '代码即画面' }] } })
    expect(wrote.result.plan).toMatchObject({ note: '先做前三部', films: [{ id: 'p-01', title: '开场', say: '为什么做这件事', seconds: 60 }, { id: 'p-02', title: '核心概念', say: '代码即画面' }] })
    expect((await wsRun('get_workspace')).result.workspace).toMatchObject({ plan: { films: [{ id: 'p-01' }, { id: 'p-02' }] } })
    // 用户在工作台改过第二行:agent 改不动(锁在 series.json 的 human_locks 里)
    writePlan(wsDir, { ...readPlan(wsDir), humanLocks: ['row:p-02'] })
    const blocked = await wsRun('update_workspace', { plan: { films: [{ id: 'p-01', title: '开场', say: '换个说法' }, { id: 'p-02', title: '核心概念', say: 'agent 想改' }] } })
    expect(blocked.result.skipped).toEqual([{ row: 'p-02', reason: '用户在工作台改过这一行' }])
    expect(readPlan(wsDir).films).toMatchObject([{ say: '换个说法' }, { say: '代码即画面' }])
    // 漏掉手改过的行:它还在,位置跟着原来的前一行
    const dropped = await wsRun('update_workspace', { plan: { films: [{ id: 'p-03', title: '结尾' }] } })
    expect(dropped.result.kept).toEqual(['p-02'])
    expect(readPlan(wsDir).films.map((row) => row.id)).toEqual(['p-02', 'p-03'])
    // force 才覆盖;覆盖之后那一行的锁摘掉
    await wsRun('update_workspace', { plan: { films: [{ id: 'p-02', title: '核心概念', say: '按我说的改' }] }, force: true })
    expect(readPlan(wsDir).films[0]).toMatchObject({ say: '按我说的改' })
    expect(readPlan(wsDir).humanLocks).toBeUndefined()
    // 规划只在工作区层改
    const asFilm = await executeTool('update_workspace', { plan: { films: [] } }, { ...wsCtx(), scope: 'film' }, workspaceScopeTools)
    expect(asFilm.result.ok).toBe(false)
  })

  it('create_film 把主题与叙事写进片子自己的信息里;片子层的 get_workspace 读得到', async () => {
    const made = await wsRun('create_film', { title: '核心概念', brief: '做一支 60 秒的', topic: '代码即画面', narrative: '先抛出问题,再给三个例子' })
    // 中文片名转成无声调拼音当文件夹名
    expect(made.result.film).toBe('he-xin-gai-nian')
    expect(readFilmMeta(join(wsDir, 'he-xin-gai-nian'))).toMatchObject({ label: '核心概念', topic: '代码即画面', narrative: '先抛出问题,再给三个例子' })
    const film = filmOf(join(wsDir, 'he-xin-gai-nian')).workspace
    const seen = await executeTool('get_workspace', {}, { workspace: film, capabilities, references: { lemoLib: null, filmDir: film.home } })
    expect(seen.result.self).toMatchObject({ topic: '代码即画面', narrative: '先抛出问题,再给三个例子' })
    expect(seen.result.workspace).toMatchObject({ plan: { films: [] } })
  })

  it('create_film 开一部片子并报出名字;片子层也能给同一工作区开下一部', async () => {
    expect(toolDefinitions.map((tool) => tool.function.name)).toContain('create_film')
    const made = await wsRun('create_film', { title: '预告', brief: '做一支 20 秒预告' })
    expect(made.result.film).toBe('yu-gao')
    expect(made.film).toBe('yu-gao')
    expect(existsSync(join(wsDir, 'yu-gao', 'film.html'))).toBe(true)
    expect(readFilmMeta(join(wsDir, 'yu-gao'))).toMatchObject({ label: '预告', brief: '做一支 20 秒预告' })
    // 第二部不给片名:还是 film;变体带上来源
    expect((await wsRun('create_film', { brief: '再来一条' })).result.film).toBe('film')
    expect((await wsRun('create_film', { variantOf: 'yu-gao', brief: '竖版' })).result.film).toBe('yu-gao-variant')
    expect(readFilmMeta(join(wsDir, 'yu-gao-variant'))).toMatchObject({ variantOf: 'yu-gao' })
    // 在第一部的对话里继续做系列下一部:落到同一个工作区,返回新片名(用户明确要另开,传 force)
    const firstFilm = filmOf(join(wsDir, 'yu-gao')).workspace
    const next = await executeTool('create_film', { title: '第二部', brief: '继续做系列第二部', topic: '下一站', force: true }, { workspace: firstFilm, scope: 'film', capabilities, references: { lemoLib: null, filmDir: firstFilm.home } })
    expect(next.result.ok).toBe(true)
    const nextName = String(next.result.film)
    expect(existsSync(join(wsDir, nextName))).toBe(true)
    expect(readFilmMeta(join(wsDir, nextName))).toMatchObject({ label: '第二部', topic: '下一站' })
  })

  it('空片子里不另开:create_film 被拒,update_film 改这一部的名与需求', async () => {
    await wsRun('create_film', { title: '第一部', brief: '先有一部' })
    await wsRun('create_film', { title: '第二部', brief: '再来一部' })
    const blank = filmOf(join(wsDir, 'di-er-bu')).workspace
    const ctx = { workspace: blank, scope: 'film' as const, capabilities, references: { lemoLib: null, filmDir: blank.home } }
    // 空片子:用户想做的就是这一部
    const refused = await executeTool('create_film', { title: '小狗啃骨头', brief: '做一只狗啃骨头的视频' }, ctx)
    expect(refused.result.ok).toBe(false)
    expect(String(refused.result.error)).toContain('update_film')
    // 改这一部,而不是多开一部
    const changed = await executeTool('update_film', { title: '小狗啃骨头', brief: '做一只狗啃骨头的视频' }, ctx)
    expect(changed.result.ok).toBe(true)
    expect(readFilmMeta(join(wsDir, 'di-er-bu'))).toMatchObject({ label: '小狗啃骨头', brief: '做一只狗啃骨头的视频' })
    expect(readdirSync(wsDir).filter((name) => name.startsWith('di-')).sort()).toEqual(['di-er-bu', 'di-yi-bu'])
    // 用户明确要另开时,传 force 才开
    const forced = await executeTool('create_film', { title: '第三部', brief: '再开一部', force: true }, ctx)
    expect(forced.result.ok).toBe(true)
    expect(forced.result.film).toBe('di-san-bu')
  })

  it('坏片名不写进片子:create_film 略过,update_film 保留原名并说明', async () => {
    const made = await wsRun('create_film', { title: '做一支 8 秒横屏短片（1920×1080，30fps）', brief: '做一支 8 秒横屏短片' })
    expect(made.result.film).toBe('film')
    expect(String(made.result.titleSkipped)).toContain('时长')
    expect(readFilmMeta(join(wsDir, 'film')).label).toBeUndefined()

    const film = filmOf(join(wsDir, 'film')).workspace
    const ctx = { workspace: film, scope: 'film' as const, capabilities, references: { lemoLib: null, filmDir: film.home } }
    // 还有 brief 可写:只跳过片名,不把这一轮整个拒掉
    const changed = await executeTool('update_film', { title: '你有哪些渲染引擎', brief: '做一支关于渲染引擎的片子' }, ctx)
    expect(changed.result.ok).toBe(true)
    expect(String(changed.result.titleSkipped)).toContain('能力')
    const changedMeta = readFilmMeta(join(wsDir, 'film'))
    expect(changedMeta.label).toBeUndefined()
    expect(changedMeta.brief).toBe('做一支关于渲染引擎的片子')

    // 只有坏片名:明确拒绝,让模型重起一个
    const onlyBad = await executeTool('update_film', { title: '下一步做什么' }, ctx)
    expect(onlyBad.result.ok).toBe(false)
    expect(String(onlyBad.result.error)).toContain('片名')
  })

  it('update_film:brief 存全文,超过上限才截断并说明截了多少', async () => {
    await wsRun('create_film', { title: '长简报', brief: '一句话' })
    const film = filmOf(join(wsDir, 'film')).workspace
    const ctx = { workspace: film, scope: 'film' as const, capabilities, references: { lemoLib: null, filmDir: film.home } }
    // 用户原文里的硬约束(配色、数字怎么滚)不能被悄悄截掉:两千字的简报要整份留下
    const mid = '全片只用一种强调色。'.repeat(200)
    const kept = await executeTool('update_film', { brief: mid }, ctx)
    expect(kept.result.ok).toBe(true)
    expect(kept.result.note).toBeUndefined()
    expect(readFilmMeta(join(wsDir, 'film')).brief).toBe(mid)
    // 超过上限(BRIEF_MAX):截断并明说截了多少,让模型把剩下的写进 topic / narrative
    const long = '数字不要四舍五入。'.repeat(3000)
    const cut = await executeTool('update_film', { brief: long }, ctx)
    expect(String(cut.result.note)).toContain(`只存了前 ${BRIEF_MAX} 字符`)
    expect(readFilmMeta(join(wsDir, 'film')).brief).toHaveLength(BRIEF_MAX)
  })
})

describe('旁白供应商与音色', () => {
  it('list_voices 按供应商列音色;edge 带逐词时间,MiMo 九个音色', async () => {
    const seen = await run('list_voices', {})
    expect(seen.result.ok).toBe(true)
    expect(seen.result.provider).toBe('edge')
    const edgeVoices = seen.result.voices as Array<{ id: string; words: string }>
    expect(edgeVoices.some((voice) => voice.id === 'zh-CN-XiaoxiaoNeural' && voice.words === 'native')).toBe(true)

    const withMimo = createCapabilities({ env: { MOTIONSHOT_MIMO_KEY: 'k' }, fetchImpl })
    const mimo = await executeTool('list_voices', { provider: 'mimo' }, { workspace, capabilities: withMimo, references: { lemoLib: null, filmDir: dir } })
    expect(mimo.result.ok).toBe(true)
    expect((mimo.result.voices as unknown[]).length).toBe(9)
  })

  it('list_voices 把另起的入口一起列出来,带自己的 id 与标签', async () => {
    const caps = createCapabilities({
      env: {
        MOTIONSHOT_TTS_PROVIDER_MIMO2_TYPE: 'mimo',
        MOTIONSHOT_TTS_PROVIDER_MIMO2_KEY: 'k',
        MOTIONSHOT_TTS_PROVIDER_MIMO2_LABEL: 'MiMo 备用',
      },
      fetchImpl,
    })
    const seen = await executeTool('list_voices', { provider: 'mimo2' }, { workspace, capabilities: caps, references: { lemoLib: null, filmDir: dir } })
    expect(seen.result.ok).toBe(true)
    // 查的是入口 id,不是协议名:同一个协议可以挂多份
    expect(seen.result.provider).toBe('mimo2')
    expect((seen.result.voices as unknown[]).length).toBe(9)
    expect(seen.result.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'edge', protocol: 'edge' }),
      expect.objectContaining({ id: 'mimo2', protocol: 'mimo', label: 'MiMo 备用' }),
    ]))
  })

  it('generate_voice 记下片子的供应商与音色,之后沿用', async () => {
    const sample = join(dir, 'sample.wav')
    execFileSync(ffmpegPath(), ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', sample], { stdio: 'ignore' })
    const audio = readFileSync(sample)
    const bodies: Array<Record<string, unknown>> = []
    const voiceCaps = createCapabilities({
      env: { MOTIONSHOT_TTS_PROVIDER: 'openai', MOTIONSHOT_TTS_KEY: 'k' },
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(audio, { status: 200 })
      }) as typeof globalThis.fetch,
    })
    const voiceCtx = () => ({ workspace, capabilities: voiceCaps, references: { lemoLib: null, filmDir: dir } })

    const first = await executeTool('generate_voice', { text: '你好', voice: 'nova' }, voiceCtx())
    expect(first.result.ok).toBe(true)
    expect(first.result.provider).toBe('openai')
    expect(readFilmMeta(dir)).toMatchObject({ voiceProvider: 'openai', voice: 'nova' })

    // 第二句不给音色:沿用第一句,请求里带 nova
    const second = await executeTool('generate_voice', { text: '世界' }, voiceCtx())
    expect(second.result.ok).toBe(true)
    expect(bodies[1]!.voice).toBe('nova')
    expect(readFilmMeta(dir)).toMatchObject({ voiceProvider: 'openai', voice: 'nova' })

    // 明确换一个音色:写回片子,之后的合成用新音色
    const third = await executeTool('generate_voice', { text: '换一个', voice: 'echo' }, voiceCtx())
    expect(third.result.ok).toBe(true)
    expect(readFilmMeta(dir)).toMatchObject({ voiceProvider: 'openai', voice: 'echo' })
    expect(bodies[2]!.voice).toBe('echo')
  })

  it('旁白额度耗尽:记进健康表,同一家后面的句子不再发请求', async () => {
    let calls = 0
    const voiceCaps = createCapabilities({
      env: { MOTIONSHOT_TTS_PROVIDER: 'minimax', MOTIONSHOT_MINIMAX_KEY: 'k' },
      fetchImpl: (async () => {
        calls++
        return new Response(JSON.stringify({ base_resp: { status_code: 2056, status_msg: '已达到 Token Plan 用量上限' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof globalThis.fetch,
    })
    const voiceCtx = () => ({ workspace, capabilities: voiceCaps, references: { lemoLib: null, filmDir: dir } })

    const first = await executeTool('generate_voice', { text: '第一句' }, voiceCtx())
    expect(first.result.ok).toBe(false)
    expect(first.result.code).toBe('quota')
    expect(String(first.result.error)).toContain('Token Plan')
    expect(calls).toBe(1)

    // 同一家后面的句子:不再发请求,直接说这家已知不可用
    const second = await executeTool('generate_voice', { text: '第二句' }, voiceCtx())
    expect(second.result.ok).toBe(false)
    expect(second.result.code).toBe('provider_unavailable')
    expect(calls).toBe(1)

    // 查音色也认这张表,并把记录回给模型
    const listed = await executeTool('list_voices', {}, voiceCtx())
    expect(listed.result.ok).toBe(false)
    expect(listed.result.code).toBe('provider_unavailable')
    expect(calls).toBe(1)
    expect(existsSync(join(dir, '.state/health.json'))).toBe(true)
  })

  it('语音回查的语种:按文案判断,第一句指定后沿用', async () => {
    const sample = join(dir, 'sample.wav')
    execFileSync(ffmpegPath(), ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', sample], { stdio: 'ignore' })
    const audio = readFileSync(sample)
    const said = ['你好', 'hello world', 'good morning', 'good evening']
    const languages: Array<string | null> = []
    const voiceCaps = createCapabilities({
      env: { MOTIONSHOT_TTS_PROVIDER: 'openai', MOTIONSHOT_TTS_KEY: 'k', MOTIONSHOT_STT_KEY: 'k' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes('/audio/transcriptions')) {
          const form = init?.body as FormData
          const index = languages.length
          languages.push(form.get('language') as string | null)
          const heard = said[index] ?? 'x'
          return new Response(JSON.stringify({ text: heard, words: [{ word: heard, start: 0, end: 0.2 }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(audio, { status: 200 })
      }) as typeof globalThis.fetch,
    })
    const voiceCtx = () => ({ workspace, capabilities: voiceCaps, references: { lemoLib: null, filmDir: dir } })

    // 中文文案:回查固定 zh
    expect((await executeTool('generate_voice', { text: '你好' }, voiceCtx())).result.ok).toBe(true)
    expect(languages[0]).toBe('zh')

    // 英文文案:不传语种,让接口自己听(早先写死 zh,英文会被听成中文而判不一致)
    expect((await executeTool('generate_voice', { text: 'hello world' }, voiceCtx())).result.ok).toBe(true)
    expect(languages[1]).toBeNull()

    // 第一句指定语种:写进片子
    expect((await executeTool('generate_voice', { text: 'good morning', language: 'EN' }, voiceCtx())).result.ok).toBe(true)
    expect(languages[2]).toBe('en')
    expect(readFilmMeta(dir)).toMatchObject({ voiceLanguage: 'en' })

    // 之后不给也沿用
    expect((await executeTool('generate_voice', { text: 'good evening' }, voiceCtx())).result.ok).toBe(true)
    expect(languages[3]).toBe('en')
  })
})

describe('工具契约', () => {
  it('参数先按声明的形状校验:缺必填、类型不对、多余的键都说清,并给一个正确示例', async () => {
    const missing = await run('read_file', {})
    expect(missing.result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect(String(missing.result.error)).toContain('file')
    expect(String(missing.result.retry_hint)).toContain('read_file')
    expect((await run('read_file', { file: 1 })).result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect((await run('read_file', { file: 'shots/one.html', bogus: 1 })).result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect((await run('no_such_tool', {})).result).toMatchObject({ ok: false, code: 'unknown_tool' })
  })

  it('read_file(clip=…):按片段 id 一次取回精确字段,不用把整份 film.html 读回来', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('put_film', { film: film() })
    const hit = await run('read_file', { clip: 'shot-one' })
    expect(hit.result).toMatchObject({ ok: true, clip: { id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 4, shot: 'one' } })
    // 所在的轨道要说清:patch_film 的 upsert 要靠它决定放哪条
    expect(hit.result.clip).toHaveProperty('track')
    // 精确值原样给,不做四舍五入也不做省略
    expect(String(hit.result.note)).toContain('patch_film')
    const miss = await run('read_file', { clip: '没有这个片段' })
    expect(miss.result).toMatchObject({ ok: false, code: 'not_found' })
    expect(String(miss.result.retry_hint)).toContain('不要猜 id')
    // 没有剪辑单时说清先后顺序:空片子(有 film.html 但没片段)则照常报"没有这个片段"
    const empty = mkdtempSync(join(tmpdir(), 'motionshot-agent-clip-'))
    try {
      const blank = filmOf(empty).workspace
      const none = await executeTool('read_file', { clip: 'shot-one' }, { workspace: blank, capabilities, references: { lemoLib: null, filmDir: empty } })
      expect(none.result).toMatchObject({ ok: false, code: 'not_found' })
      expect(String(none.result.error)).toContain('put_film')
      blank.ensureFilm()
      const noClips = await executeTool('read_file', { clip: 'shot-one' }, { workspace: blank, capabilities, references: { lemoLib: null, filmDir: empty } })
      expect(String(noClips.result.error)).toContain('剪辑单里没有片段')
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  it('read_file 的 file 与 clip 都不给:按参数错误处理,不是去读一个空路径', async () => {
    const neither = await run('read_file', {})
    expect(neither.result).toMatchObject({ ok: false, code: 'invalid_args' })
    expect(String(neither.result.error)).toContain('file')
    expect(String(neither.result.retry_hint)).toContain('read_file')
  })

  it('read_file 分页:缺省 12000 字,回执给 total 与 nextOffset,offset 接着读', async () => {
    await run('write_file', { file: 'assets/long.txt', content: 'a'.repeat(30_000), credit: { source: '自制', license: '项目自有', author: 'Motionshot' } })
    const first = await run('read_file', { file: 'assets/long.txt' })
    expect(first.result).toMatchObject({ ok: true, offset: 0, chars: 12_000, total: 30_000, truncated: true, nextOffset: 12_000 })
    const second = await run('read_file', { file: 'assets/long.txt', offset: 12_000, maxChars: 100 })
    expect(second.result).toMatchObject({ offset: 12_000, chars: 100, truncated: true })
    expect(String(second.result.text)).toBe('a'.repeat(100))
    const tail = await run('read_file', { file: 'assets/long.txt', offset: 29_900 })
    expect(tail.result).toMatchObject({ chars: 100, truncated: false })
    expect(tail.result.nextOffset).toBeUndefined()
  })

  it('list_files:列出镜头页与 assets 下的素材,支持前缀与关键字;隐藏的状态目录不列', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    mkdirSync(join(dir, 'assets/voice'), { recursive: true })
    writeFileSync(join(dir, 'assets/voice/01.mp3'), 'x')
    const all = await run('list_files')
    expect(all.result.ok).toBe(true)
    expect(all.result.files).toEqual(expect.arrayContaining(['shots/one.html', 'assets/voice/01.mp3']))
    expect(JSON.stringify(all.result.files)).not.toContain('.state')
    expect((await run('list_files', { path: 'assets/' })).result.files).toEqual(['assets/voice/01.mp3'])
    expect((await run('list_files', { query: 'one' })).result.files).toEqual(['shots/one.html'])
    const none = await run('list_files', { query: '没有这个' })
    expect(none.result).toMatchObject({ files: [], total: 0 })
    expect(String(none.result.note)).toContain('没有匹配')
  })

  it('recall:从对话分片里取回被折叠或截断的回执原文;模型请求里的 messages 不给回;撤销掉的轮次不算', async () => {
    const lines = [
      { v: 1, seq: 1, at: '2026-01-01T00:00:00.000Z', type: 'tool', payload: { pid: 1, step: 0, toolCallId: 'c1', name: 'read_file', args: { file: 'a.js' }, ok: true, result: JSON.stringify({ text: 'x'.repeat(100) }) }, view: null },
      { v: 1, seq: 2, at: '2026-01-01T00:00:01.000Z', type: 'request', payload: { pid: 1, step: 1, messages: [{ role: 'user', content: '不该出现' }], tools: [], system: 'sha256:x' }, view: null },
      { v: 1, seq: 3, at: '2026-01-01T00:00:02.000Z', type: 'tool', payload: { pid: 1, step: 1, toolCallId: 'c2', name: 'write_file', args: { file: 'b.js' }, ok: true, result: JSON.stringify({ bytes: 3 }) }, view: null },
    ]
    const alive = workspace.record.beginRound()
    workspace.record.commitRound(alive.id)
    const undone = workspace.record.beginRound()
    workspace.record.voidRound(undone.id)
    mkdirSync(join(dir, '.state/conversation'), { recursive: true })
    writeFileSync(join(dir, `.state/conversation/${String(alive.round).padStart(4, '0')}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
    // 被撤销的那一轮也在磁盘上:recall 只算还活着的轮次
    const gone = { ...lines[0]!, seq: 4, payload: { ...lines[0]!.payload, name: 'render_film' } }
    writeFileSync(join(dir, `.state/conversation/${String(undone.round).padStart(4, '0')}.jsonl`), `${JSON.stringify(gone)}\n`)
    const byTool = await run('recall', { tool: 'read_file' })
    expect(byTool.result).toMatchObject({ ok: true, events: 1 })
    expect(String(byTool.result.text)).toContain('x'.repeat(100))
    expect(String(byTool.result.text)).not.toContain('不该出现')
    expect((await run('recall', { seq: 1 })).result).toMatchObject({ events: 1 })
    expect((await run('recall', { tool: 'render_film' })).result).toMatchObject({ ok: false, code: 'not_found' })
    // 按步取:占位符没给 seq 时,模型还知道这一步是第几步
    expect((await run('recall', { step: 1 })).result).toMatchObject({ ok: true, events: 1, total: 1 })
    expect(String((await run('recall', { step: 1 })).result.text)).toContain('b.js')
    expect((await run('recall', { step: 9 })).result).toMatchObject({ ok: false, code: 'not_found' })
  })
})

describe('镜头页的静态扫描', () => {
  it('让画面不可复现的写法当场报出来:只报告,不拦写入', async () => {
    const bad = `<script>
window.film = { duration: 4, ready: Promise.resolve(), frame(t) {
  // 注释里提到 Math.random 不算
  const r = Math.random();
  ctx.fillRect(r * 100, t * 10, 10, 10);
} };
</script>`
    const written = await run('write_file', { file: 'shots/bad.html', content: bad })
    expect(written.result.ok).toBe(true)
    const issues = written.result.frameIssues as Array<{ line: number; why: string }>
    expect(issues).toHaveLength(1)
    expect(issues[0]!.line).toBe(4)
    expect(issues[0]!.why).toContain('Math.random')
    expect(String(written.result.note)).toContain('同一个 t 画出不同的画')
    // 合规的页面不报
    expect((await run('write_file', { file: 'shots/good.html', content: PAGE })).result.frameIssues).toBeUndefined()
    // 不是镜头页不报
    expect((await run('write_file', { file: 'treatment.md', content: '画面不要用 Math.random。' })).result.frameIssues).toBeUndefined()
  })
})

describe('引擎沉淀', () => {
  /** 片子放在工作区目录下(save_engine 往上一级写 assets/engine 与 .state/guides) */
  function filmInWorkspace(): { base: string; filmDir: string; workspace: FilmWorkspace; call: (name: string, args?: unknown) => ReturnType<typeof executeTool> } {
    const base = mkdtempSync(join(tmpdir(), 'motionshot-agent-engine-'))
    const filmDir = join(base, 'film')
    mkdirSync(filmDir, { recursive: true })
    const { workspace: ws } = filmOf(filmDir)
    ws.ensureFilm()
    const call = (name: string, args: unknown = {}): ReturnType<typeof executeTool> =>
      executeTool(name, args, { workspace: ws, capabilities, references: { lemoLib: null, filmDir } })
    return { base, filmDir, workspace: ws, call }
  }

  it('把共享脚本与自写的绘图库收进工作区,写一份做法;同名不覆盖,只收脚本与样式', async () => {
    const { base, filmDir, call } = filmInWorkspace()
    try {
      await call('write_file', { file: 'common.js', content: 'window.PALETTE = { ink: "#111" };\n' })
      await call('write_file', { file: 'assets/draw.js', content: 'window.DRAW = () => {};\n', credit: { source: '自制', license: '项目自有' } })
      // 工具落的图片素材不是引擎:点名要收它会被拒绝
      writeFileSync(join(filmDir, 'assets/photo.png'), 'png')

      const saved = await call('save_engine', { name: 'paper-kit', summary: '纸感色板、缓动与绘制原语' })
      expect(saved.result.ok, JSON.stringify(saved.result)).toBe(true)
      expect(saved.result.files).toEqual(['assets/draw.js', 'common.js'])
      expect(existsSync(join(base, 'assets/engine/paper-kit/common.js'))).toBe(true)
      expect(existsSync(join(base, 'assets/engine/paper-kit/assets/draw.js'))).toBe(true)
      const guide = join(base, '.state/guides/engine-paper-kit.md')
      expect(existsSync(guide)).toBe(true)
      expect(readFileSync(guide, 'utf8')).toContain('纸感色板、缓动与绘制原语')
      // 自带一个能单独渲的最小范例页:引擎里的脚本与样式都装上,画面是确定性的
      expect(saved.result.example).toBe('assets/engine/paper-kit/example.html')
      const example = readFileSync(join(base, 'assets/engine/paper-kit/example.html'), 'utf8')
      expect(example).toContain('<script src="./common.js"></script>')
      expect(example).toContain('<script src="./assets/draw.js"></script>')
      expect(example).toContain('window.film')
      expect(example).not.toContain('Math.random')
      expect(readFileSync(guide, 'utf8')).toContain('example.html')

      // 同名引擎不覆盖;名字不合规、文件不在片子里、不是脚本样式都说清原因
      expect((await call('save_engine', { name: 'paper-kit', summary: 'x' })).result.error).toContain('已经有引擎')
      expect((await call('save_engine', { name: 'Paper Kit', summary: 'x' })).result.ok).toBe(false)
      expect((await call('save_engine', { name: 'ok-name', summary: 'x', files: ['../outside.js'] })).result.error).toContain('没有这个文件')
      expect((await call('save_engine', { name: 'ok-name', summary: 'x', files: ['assets/photo.png'] })).result.error).toContain('只收脚本与样式')
      // 覆盖要明确同意
      expect((await call('save_engine', { name: 'paper-kit', summary: '第二版', overwrite: true })).result.ok).toBe(true)
      expect(readFileSync(guide, 'utf8')).toContain('第二版')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('不把第三方库与字体收进引擎:自动收集跳过,点名收被拒绝,依赖与许可写进做法', async () => {
    const { base, filmDir, call } = filmInWorkspace()
    try {
      await call('write_file', { file: 'common.js', content: 'window.PALETTE = { ink: "#111" };\n' })
      const lib = await call('use_lib', { name: 'katex' })
      expect(lib.result.ok, JSON.stringify(lib.result)).toBe(true)
      mkdirSync(join(filmDir, 'assets/fonts/noto'), { recursive: true })
      writeFileSync(join(filmDir, 'assets/fonts/noto/font.woff2'), 'font')
      mkdirSync(join(filmDir, 'assets/engine/old'), { recursive: true })
      writeFileSync(join(filmDir, 'assets/engine/old/old.js'), 'old')

      const saved = await call('save_engine', { name: 'clean-kit', summary: '只收自写代码' })
      expect(saved.result.ok, JSON.stringify(saved.result)).toBe(true)
      expect(saved.result.files).toEqual(['common.js'])
      expect(existsSync(join(base, 'assets/engine/clean-kit/assets/lib'))).toBe(false)
      expect(existsSync(join(base, 'assets/engine/clean-kit/assets/fonts'))).toBe(false)
      const guide = readFileSync(join(base, '.state/guides/engine-clean-kit.md'), 'utf8')
      expect(guide).toContain('assets/lib/katex')
      expect(guide).toContain('MIT')
      expect(guide).toContain('https://katex.org')

      // 点名收第三方库、字体或工作区已有引擎的文件都说清原因
      expect((await call('save_engine', { name: 'bad-lib', summary: 'x', files: ['assets/lib/katex/katex.min.js'] })).result.error).toContain('第三方库与字体不进引擎')
      expect((await call('save_engine', { name: 'bad-font', summary: 'x', files: ['assets/fonts/noto/font.woff2'] })).result.error).toContain('第三方库与字体不进引擎')
      expect((await call('save_engine', { name: 'bad-old', summary: 'x', files: ['assets/engine/old/old.js'] })).result.error).toContain('已有引擎')

      // 带 ../ 的写法只能落在引擎目录内,不能写到引擎目录外面
      expect((await call('save_engine', { name: 'traversal', summary: 'x', files: ['assets/../common.js'] })).result.ok).toBe(true)
      expect(existsSync(join(base, 'assets/engine/traversal/common.js'))).toBe(true)
      expect(existsSync(join(base, 'assets/engine/common.js'))).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('没有可沉淀的画面代码时不假装收成功', async () => {
    const { base, call } = filmInWorkspace()
    try {
      const empty = await call('save_engine', { name: 'nothing', summary: 'x' })
      expect(empty.result.ok).toBe(false)
      expect(String(empty.result.error)).toContain('没有可沉淀的画面代码')
      expect(existsSync(join(base, 'assets/engine/nothing'))).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('并行写镜头的委派', () => {
  it('参数不合规与没有模型时先说清,不启动写手', async () => {
    expect((await run('write_shots', { shots: [] })).result.error).toContain('至少给一个镜头')
    expect((await run('write_shots', { shots: [{ id: 's1' }] })).result.error).toContain('title')
    expect((await run('write_shots', { shots: [{ id: 'Bad Id', title: '一' }] })).result.error).toContain('小写字母')
    // 没有模型:退回自己一页一页写,而不是报错卡住
    const noLlm = await executeTool('write_shots', { shots: [{ id: 's1', title: '一' }] }, ctx())
    expect(noLlm.result.ok).toBe(false)
    expect(String(noLlm.result.error)).toContain('没有可用的模型')
  })
})

describe('本轮改动镜头的审片包', () => {
  it('只审本轮改动过的镜头:原尺寸帧从改动镜头里抽,提示词点名范围', async () => {
    await run('write_file', { file: 'shots/one.html', content: PAGE })
    await run('write_file', { file: 'shots/two.html', content: PAGE })
    const two = { id: 'shot-two', kind: 'page', src: 'shots/two.html', at: 4, start: 0, end: 4, shot: 'two', overrides: [], extra: {} }
    await run('put_film', { film: { width: 1280, height: 720, lang: 'zh', css: '', tracks: [{ clips: [{ ...film().tracks[0]!.clips[0]!, end: 4 }, two] }, { id: 'sound', clips: [] }] } })
    // 新开一轮,只改第二镜
    openRound()
    await run('write_file', { file: 'shots/two.html', content: PAGE.replace('String(t)', "'改过的'") })
    const out = 'film.mp4'
    execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=8', '-pix_fmt', 'yuv420p', join(dir, out)])
    let seen = ''
    const llm: LLM = {
      chat: async (request) => {
        seen = JSON.stringify(request.messages)
        return { role: 'assistant', content: '{"verdict":"pass","issues":[],"summary":"可以"}' }
      },
    }
    const result = await executeTool('review_film', { out }, { ...ctx(), llm })
    expect(result.result.ok, JSON.stringify(result.result)).toBe(true)
    expect(result.result.changedShots).toEqual(['two'])
    // 原尺寸帧与运动条都从改动的那一镜取,没改的那一镜不抽
    expect(result.result.stillShots).toEqual(['two'])
    expect(seen).toContain('这一轮只审这些镜头')
    expect(seen).toContain('two')
    // 没改过的镜头只有联系表:看不清不算片子的毛病
    expect(seen).toContain('只有联系表的镜头')
  }, 120_000)
})

describe('拍点上时间线', () => {
  it('把缓存的拍点换算到成片时间轴:按片段起点、素材起点与速度;没量过或量不出稳定节拍的不给', () => {
    const doc: FilmDoc = {
      width: 1280,
      height: 720,
      lang: 'zh',
      css: '',
      tracks: [
        { clips: [] },
        { id: 'sound', clips: [{ id: 'music', kind: 'audio', src: 'assets/music.m4a', at: 10, start: 2, end: 12, speed: 2, overrides: [], extra: {} }] },
      ],
    }
    // 没量过:不给刻度
    expect(beatsOnTimeline(workspace, doc)).toBeNull()
    workspace.writeJson('beats.json', {
      items: { k: { bpm: 120, beats: [2, 2.5, 3, 20], confidence: 0.8, usable: true, note: '量到 120 BPM', src: 'assets/music.m4a', at: '2026-12-16T00:00:00.000Z' } },
    })
    const hit = beatsOnTimeline(workspace, doc)
    // 成片时间 = 10 + (拍点 - 2) / 2;落在片段之外的那一拍(20 秒)不算
    expect(hit?.at).toEqual([10, 10.25, 10.5])
    expect(hit?.bpm).toBe(120)
    // 量不出稳定节拍(铺底音、散板):不给刻度,免得拿假拍点误导切点
    workspace.writeJson('beats.json', {
      items: { k: { bpm: 0, beats: [], confidence: 0.1, usable: false, note: '没有稳定节拍', src: 'assets/music.m4a', at: '2026-12-16T00:00:00.000Z' } },
    })
    expect(beatsOnTimeline(workspace, doc)).toBeNull()
    // 剪辑单里没有配乐、没有剪辑单:都不给
    expect(beatsOnTimeline(workspace, { ...doc, tracks: [{ clips: [] }] })).toBeNull()
    expect(beatsOnTimeline(workspace, null)).toBeNull()
  })
})

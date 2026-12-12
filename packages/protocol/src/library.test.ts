import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readProject } from './project.js'
import { LIBRARY_DIR, libraryRoot } from './paths.js'
import { addFilm, createWorkspace, findFilm, listWorkspaces, workspaceOf, normalizePlan, readFilmMeta, readPlan, renameFilm, validName, writePlan } from './library.js'

const FILM = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="shot-one" src="shots/one.html#t=0,2" data-shot="one"></iframe></section>
</body></html>`
const PAGE = '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>'

/** 用户给的库根目录;库在它之下的 .motionshot/ */
let base = ''
/** 库根:下面这些函数收的就是它 */
let root = ''
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'motionshot-library-'))
  root = libraryRoot(base)
})
afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function makeFilm(dir: string): void {
  mkdirSync(join(dir, 'shots'), { recursive: true })
  writeFileSync(join(dir, 'film.html'), FILM)
  writeFileSync(join(dir, 'shots/one.html'), PAGE)
}

const inode = (path: string): number => statSync(path).ino

describe('库:工作区与片子的两级结构', () => {
  it('库在用户给的目录之下的 .motionshot/', () => {
    expect(root).toBe(join(base, LIBRARY_DIR))
    expect(libraryRoot(join(base, 'films'))).toBe(join(base, 'films', LIBRARY_DIR))
  })

  it('列出两级工作区,忽略无关文件夹', () => {
    createWorkspace(root, 'brand', { title: '品牌片', description: '一份描述' })
    makeFilm(join(root, 'brand', 'intro'))
    mkdirSync(join(root, 'notes'))
    mkdirSync(join(root, 'Empty'))
    expect(listWorkspaces(root).map((workspace) => [workspace.name, workspace.films.map((film) => film.name)])).toEqual([['brand', ['intro']]])
    expect(findFilm(root, 'brand', 'intro')?.dir).toBe(join(root, 'brand', 'intro'))
    expect(findFilm(root, 'brand', 'nope')).toBeNull()
    expect(findFilm(root, '../x', 'intro')).toBeNull()
    const workspace = workspaceOf(join(root, 'brand', 'intro'))
    expect(workspace?.name).toBe('brand')
    expect(workspace?.dir).toBe(join(root, 'brand'))
  })

  it('片子按创建时间排:新开的排在最后,不按文件夹名字典序', () => {
    createWorkspace(root, 'brand')
    // 名字按字典序是 film、film-10、film-2;按创建时间应该是 film、film-2、film-10
    addFilm(root, 'brand', 'film')
    addFilm(root, 'brand', 'film-2')
    addFilm(root, 'brand', 'film-10')
    expect(listWorkspaces(root)[0]!.films.map((film) => film.name)).toEqual(['film', 'film-2', 'film-10'])
    expect(workspaceOf(join(root, 'brand', 'film-2'))?.films.map((film) => film.name)).toEqual(['film', 'film-2', 'film-10'])

    // 读不到创建时间的老片子:按文件夹名兜底,数字按大小比
    for (const name of ['old-2', 'old-10']) makeFilm(join(root, 'brand', name))
    expect(listWorkspaces(root)[0]!.films.map((film) => film.name)).toEqual(['old-2', 'old-10', 'film', 'film-2', 'film-10'])
  })

  it('建工作区时写入工作区层信息;片子记下自己的需求;重名与非法定名字被拒绝', () => {
    const workspace = createWorkspace(root, 'brand', { title: 'Brand X', description: '描述', intent: '发布前预热', goals: ['拉新'], audience: '老用户', platform: '竖屏 9:16', style: '暗色科技' })
    expect(workspace.name).toBe('brand')
    expect(JSON.parse(readFileSync(join(workspace.dir, '.state/workspace.json'), 'utf8'))).toMatchObject({
      name: 'brand', title: 'Brand X', description: '描述', intent: '发布前预热', goals: ['拉新'], audience: '老用户', platform: '竖屏 9:16', style: '暗色科技',
    })
    const film = addFilm(root, 'brand', 'intro', { brief: '做一支 20 秒预告' })
    expect(readFilmMeta(film.dir).brief).toBe('做一支 20 秒预告')
    expect(() => createWorkspace(root, 'brand')).toThrow(/已经有这个名字/)
    expect(() => createWorkspace(root, 'Brand X')).toThrow(/小写字母/)
    for (const bad of ['Upper', 'a b', '', '-x']) expect(validName(bad)).toBe(false)
  })

  it('新片子带上一份工作区层的共享素材(硬链接,不占空间)', () => {
    const workspace = createWorkspace(root, 'brand')
    mkdirSync(join(workspace.dir, 'assets/lib/three'), { recursive: true })
    writeFileSync(join(workspace.dir, 'assets', 'logo.svg'), '<svg/>')
    writeFileSync(join(workspace.dir, 'assets/lib/three/three.module.js'), 'js')
    const film = addFilm(root, 'brand', 'intro')
    expect(readProject(film.dir)).toMatchObject({ issues: [] })
    expect(inode(join(film.dir, 'assets/logo.svg'))).toBe(inode(join(workspace.dir, 'assets/logo.svg')))
    // 子目录(assets/lib、assets/fonts)也要带上:只链根文件会让用库的片子渲染失败
    expect(inode(join(film.dir, 'assets/lib/three/three.module.js'))).toBe(inode(join(workspace.dir, 'assets/lib/three/three.module.js')))
    expect(readFilmMeta(film.dir).variantOf).toBeUndefined()
    expect(() => addFilm(root, 'brand', 'intro')).toThrow(/已经有这个名字/)
    expect(() => addFilm(root, 'nope', 'x')).toThrow(/工作区不存在/)
  })

  it('变体复制剪辑单、页面与文档,硬链接素材与分段缓存', () => {
    const workspace = createWorkspace(root, 'brand')
    const source = addFilm(root, 'brand', 'intro')
    makeFilm(source.dir)
    writeFileSync(join(source.dir, 'treatment.md'), '# 策划')
    mkdirSync(join(source.dir, 'assets'), { recursive: true })
    mkdirSync(join(source.dir, 'assets/lib/gsap'), { recursive: true })
    mkdirSync(join(source.dir, '.state/cache/render'), { recursive: true })
    writeFileSync(join(source.dir, 'assets/a.wav'), 'wav')
    writeFileSync(join(source.dir, 'assets/lib/gsap/gsap.min.js'), 'js')
    writeFileSync(join(source.dir, '.state/cache/render/k.mp4'), 'segment')
    writeFileSync(join(source.dir, 'out.mp4'), 'film')
    const variant = addFilm(root, 'brand', 'vertical', { variantOf: 'intro', label: '竖版' })
    expect(readFileSync(join(variant.dir, 'treatment.md'), 'utf8')).toBe('# 策划')
    expect(readFileSync(join(variant.dir, 'shots/one.html'), 'utf8')).toBe(PAGE)
    expect(inode(join(variant.dir, 'assets/a.wav'))).toBe(inode(join(source.dir, 'assets/a.wav')))
    expect(inode(join(variant.dir, 'assets/lib/gsap/gsap.min.js'))).toBe(inode(join(source.dir, 'assets/lib/gsap/gsap.min.js')))
    expect(inode(join(variant.dir, '.state/cache/render/k.mp4'))).toBe(inode(join(source.dir, '.state/cache/render/k.mp4')))
    // 成片、对话不带走
    expect(existsSync(join(variant.dir, 'out.mp4'))).toBe(false)
    expect(readFilmMeta(variant.dir)).toMatchObject({ variantOf: 'intro', label: '竖版' })
    expect(() => addFilm(root, 'brand', 'x', { variantOf: 'nope' })).toThrow(/找不到要复用的片子/)
  })

  it('片子可以改名', () => {
    const workspace = createWorkspace(root, 'brand')
    const film = addFilm(root, 'brand', 'intro')
    const renamed = renameFilm(root, 'brand', 'intro', 'teaser')
    expect(renamed.dir).toBe(join(workspace.dir, 'teaser'))
    expect(findFilm(root, 'brand', 'teaser')?.dir).toBe(renamed.dir)
    expect(() => renameFilm(root, 'brand', 'nope', 'x')).toThrow(/找不到片子/)
  })

  it('整体规划:顺序就是制作顺序;行 id 重复被拒绝;手改的行与总述记下来', () => {
    const workspace = createWorkspace(root, 'brand')
    expect(readPlan(workspace.dir)).toEqual({ films: [] })
    const plan = normalizePlan({ note: '  先做前三部  ', films: [{ title: '开场', say: '为什么做这件事', seconds: 60 }, { id: 'p-07', title: '核心概念' }, { title: '' }] })
    expect(plan).toEqual({
      note: '先做前三部',
      films: [
        { id: 'p-01', title: '开场', say: '为什么做这件事', seconds: 60 },
        { id: 'p-07', title: '核心概念' },
        { id: 'p-02', title: 'p-02' },
      ],
    })
    expect(() => normalizePlan({ films: [{ id: 'a' }, { id: 'a' }] })).toThrow(/重复/)
    writePlan(workspace.dir, plan)
    expect(readPlan(workspace.dir)).toEqual(plan)
    expect(existsSync(join(workspace.dir, '.state/series.json'))).toBe(true)
    // 手改过的部分上锁:锁和内容在同一个文件里,一次写落盘
    writePlan(workspace.dir, { ...plan, humanLocks: ['row:p-07'] })
    expect(readPlan(workspace.dir).humanLocks).toEqual(['row:p-07'])
    writePlan(workspace.dir, { ...plan, humanLocks: ['note', 'row:p-07', 'row:p-01'] })
    expect(readPlan(workspace.dir).humanLocks).toEqual(['note', 'row:p-07', 'row:p-01'])
    expect((JSON.parse(readFileSync(join(workspace.dir, '.state/series.json'), 'utf8')) as { human_locks?: string[] }).human_locks).toEqual(['note', 'row:p-07', 'row:p-01'])
    // 片子的主题与叙事记在片子自己的信息里
    const film = addFilm(root, 'brand', 'intro', { topic: '代码即画面', narrative: '先抛出问题' })
    expect(readFilmMeta(film.dir)).toMatchObject({ topic: '代码即画面', narrative: '先抛出问题' })
  })
})

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openLibraryDatabase, type Database } from './database.js'
import { libraryService, type LibraryService } from './library.js'

const FILM = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="shot-one" src="shots/one.html#t=0,2" data-shot="one"></iframe></section>
</body></html>`
const PAGE = '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>'

let root = ''
let cases = ''
let database: Database
let service: LibraryService
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'motionshot-library-'))
  cases = mkdtempSync(join(tmpdir(), 'motionshot-library-cases-'))
  database = openLibraryDatabase(root)
  service = libraryService(root, database.driver)
})
afterEach(() => {
  database.close()
  rmSync(root, { recursive: true, force: true })
  rmSync(cases, { recursive: true, force: true })
})

/** 一个最小的案例:case.json + film(剪辑单、页面、素材、成片、状态) */
function makeCase(id: string, extra: Record<string, unknown> = {}): void {
  const film = join(cases, id, 'film')
  mkdirSync(join(film, 'shots'), { recursive: true })
  mkdirSync(join(film, 'assets'), { recursive: true })
  mkdirSync(join(film, '.state'), { recursive: true })
  writeFileSync(join(film, 'film.html'), FILM)
  writeFileSync(join(film, 'shots/one.html'), PAGE)
  writeFileSync(join(film, 'treatment.md'), '# 策划')
  writeFileSync(join(film, 'assets/tone.wav'), 'wav')
  writeFileSync(join(film, 'main.mp4'), 'film')
  writeFileSync(join(film, '.state/checkpoints.json'), '{"look":{"approved":true}}')
  writeFileSync(join(cases, id, 'case.json'), JSON.stringify({ title: '片头', description: '一个片头', say: '做一支 8 秒片头', tags: ['品牌'], seconds: 8, orientation: 'landscape', ...extra }))
}

describe('库的业务操作', () => {
  it('建工作区与片子:内容先落、状态后写,行与文件夹都在', () => {
    const workspace = service.createWorkspace({ name: 'brand', info: { title: '品牌', description: '一个工作区' } })
    expect(workspace).toMatchObject({ slug: 'brand', idxTitle: null, idxDescription: null })
    expect(JSON.parse(readFileSync(join(root, 'brand/.state/workspace.json'), 'utf8'))).toMatchObject({ name: 'brand', title: '品牌', description: '一个工作区' })

    const film = service.createFilm({ workspace: 'brand', name: 'intro', options: { label: '预告', brief: '做一支 20 秒预告' } })
    expect(film).toMatchObject({ workspaceId: workspace.id, slug: 'intro', variantOf: null, reviewRounds: 0, idxStatus: 'empty' })
    expect(existsSync(join(root, 'brand/intro/film.html'))).toBe(true)
    expect(JSON.parse(readFileSync(join(root, 'brand/intro/.state/film.json'), 'utf8'))).toMatchObject({ label: '预告', brief: '做一支 20 秒预告' })

    expect(service.list()).toEqual([{ workspace, films: [film] }])
    expect(service.findWorkspace('brand')).toEqual(workspace)
    expect(service.findWorkspace('nope')).toBeNull()
    expect(service.findFilm('brand', 'intro')).toEqual({ workspace, film })
    expect(service.findFilm('brand', 'nope')).toBeNull()

    expect(() => service.createWorkspace({ name: 'brand' })).toThrow(/已经有这个名字/)
    expect(() => service.createFilm({ workspace: 'brand', name: 'intro' })).toThrow(/已经有这个名字/)
    expect(() => service.createFilm({ workspace: 'nope', name: 'x' })).toThrow(/工作区不存在/)
    // 重名失败的那次不留半个文件夹
    expect(existsSync(join(root, 'nope'))).toBe(false)
  })

  it('行写不进去:刚落的内容撤掉,不留一个没有行认的文件夹', () => {
    const workspace = service.createWorkspace({ name: 'brand' })
    // 库里已经有这一行,磁盘上没有这个文件夹
    service.library.createFilm({ workspaceId: workspace.id, slug: 'ghost' })
    expect(() => service.createFilm({ workspace: 'brand', name: 'ghost' })).toThrow()
    expect(existsSync(join(root, 'brand/ghost'))).toBe(false)
    expect(service.findFilm('brand', 'ghost')?.film.slug).toBe('ghost')

    service.library.createWorkspace({ slug: 'ghost-ws' })
    expect(() => service.createWorkspace({ name: 'ghost-ws' })).toThrow()
    expect(existsSync(join(root, 'ghost-ws'))).toBe(false)
  })

  it('变体:源文件与人工决定一起带过去,决策审计不带', () => {
    service.createWorkspace({ name: 'brand' })
    const source = service.createFilm({ workspace: 'brand', name: 'intro' })
    mkdirSync(join(root, 'brand/intro/shots'), { recursive: true })
    writeFileSync(join(root, 'brand/intro/shots/one.html'), PAGE)
    service.decisions.approve(source.id, 'look', { summary: '分镜确认', decision: { name: '暗色科技' } })
    service.decisions.setOverride(source.id, 's1', 'volume', [[0, 0.5]])
    service.decisions.appendDecision({ filmId: source.id }, { category: 'style', choice: '暗色科技' })
    service.library.addReviewRound(source.id)
    service.library.addReviewRound(source.id)

    const variant = service.createFilm({ workspace: 'brand', name: 'vertical', options: { variantOf: 'intro', label: '竖版' } })
    expect(variant).toMatchObject({ slug: 'vertical', variantOf: source.id, reviewRounds: 2 })
    expect(readFileSync(join(root, 'brand/vertical/shots/one.html'), 'utf8')).toBe(PAGE)
    expect(JSON.parse(readFileSync(join(root, 'brand/vertical/.state/film.json'), 'utf8'))).toMatchObject({ variantOf: 'intro', label: '竖版' })
    expect(service.decisions.checkpoints(variant.id)).toEqual([expect.objectContaining({ stage: 'look', approved: true, summary: '分镜确认', decision: { name: '暗色科技' } })])
    expect(service.decisions.overrides(variant.id).map((row) => [row.clipId, row.field, row.value])).toEqual([['s1', 'volume', [[0, 0.5]]]])
    expect(service.decisions.decisions({ filmId: variant.id })).toEqual([])
    // 来源片子自己的决定原样还在
    expect(service.decisions.checkpoints(source.id)).toHaveLength(1)
    expect(service.decisions.decisions({ filmId: source.id })).toHaveLength(1)

    expect(() => service.createFilm({ workspace: 'brand', name: 'x', options: { variantOf: 'nope' } })).toThrow(/找不到要复用的片子/)
  })

  it('改名:目录与行一起改,id 不变;行改不成就把目录改回来', () => {
    service.createWorkspace({ name: 'brand' })
    const film = service.createFilm({ workspace: 'brand', name: 'intro' })
    const renamed = service.renameFilm('brand', 'intro', 'teaser')
    expect(renamed).toMatchObject({ id: film.id, slug: 'teaser' })
    expect(existsSync(join(root, 'brand/teaser/film.html'))).toBe(true)
    expect(existsSync(join(root, 'brand/intro'))).toBe(false)
    expect(service.findFilm('brand', 'intro')).toBeNull()

    // 目标名字库里已经被另一行占了:目录改回去,行不动
    const workspace = service.findWorkspace('brand')!
    service.library.createFilm({ workspaceId: workspace.id, slug: 'taken' })
    expect(() => service.renameFilm('brand', 'teaser', 'taken')).toThrow()
    expect(existsSync(join(root, 'brand/teaser/film.html'))).toBe(true)
    expect(existsSync(join(root, 'brand/taken'))).toBe(false)
    expect(service.findFilm('brand', 'teaser')?.film.id).toBe(film.id)
    expect(() => service.renameFilm('brand', 'nope', 'x')).toThrow(/找不到片子/)
  })

  it('删:先撤行再删文件夹,门禁跟着没;删工作区连片子一起', () => {
    service.createWorkspace({ name: 'brand' })
    const film = service.createFilm({ workspace: 'brand', name: 'intro' })
    service.createFilm({ workspace: 'brand', name: 'teaser' })
    service.decisions.approve(film.id, 'look', { summary: '分镜确认' })
    service.deleteFilm('brand', 'intro')
    expect(service.findFilm('brand', 'intro')).toBeNull()
    expect(existsSync(join(root, 'brand/intro'))).toBe(false)
    expect(service.decisions.checkpoints(film.id)).toEqual([])
    expect(service.list()[0]!.films.map((row) => row.slug)).toEqual(['teaser'])

    service.deleteWorkspace('brand')
    expect(service.list()).toEqual([])
    expect(existsSync(join(root, 'brand'))).toBe(false)
    expect(() => service.deleteWorkspace('brand')).toThrow(/工作区不存在/)
    expect(() => service.deleteFilm('brand', 'teaser')).toThrow(/找不到片子/)
  })

  it('sync:磁盘上有、库里没有的补上行;只补不删;返回磁盘上有的那些', () => {
    // 用户自己拷进来的工作区与片子,库里没有行
    mkdirSync(join(root, 'hand/film/.state'), { recursive: true })
    writeFileSync(join(root, 'hand/film/film.html'), FILM)
    writeFileSync(join(root, 'hand/film/.state/film.json'), JSON.stringify({ createdAt: '2026-01-02T03:04:05.000Z' }))
    expect(service.list()).toEqual([])
    service.sync()
    const found = service.findFilm('hand', 'film')
    expect(found?.workspace.slug).toBe('hand')
    expect(found?.film).toMatchObject({ slug: 'film', createdAt: '2026-01-02T03:04:05.000Z' })
    // 再同步一次不重复建行
    service.sync()
    expect(service.list()).toHaveLength(1)
    expect(service.list()[0]!.films).toHaveLength(1)
    expect(service.sync()).toEqual([{ workspace: expect.objectContaining({ slug: 'hand' }), films: [expect.objectContaining({ slug: 'film' })] }])

    // 文件夹被手工删掉:行留着(门禁与手改是纯库数据,不能因为磁盘上一时读不到就没了),但列表不再给出来
    rmSync(join(root, 'hand'), { recursive: true, force: true })
    expect(service.sync()).toEqual([])
    expect(service.findFilm('hand', 'film')).not.toBeNull()
  })

  it('删来源片子:变体还在,只是不再是谁的变体', () => {
    service.createWorkspace({ name: 'brand' })
    service.createFilm({ workspace: 'brand', name: 'intro' })
    service.createFilm({ workspace: 'brand', name: 'vertical', options: { variantOf: 'intro' } })
    service.deleteFilm('brand', 'intro')
    expect(service.findFilm('brand', 'vertical')?.film.variantOf).toBeNull()
    expect(JSON.parse(readFileSync(join(root, 'brand/vertical/.state/film.json'), 'utf8')).variantOf).toBeUndefined()
  })

  it('照案例开工:源文件与素材带过去,成片、状态、门禁不带;工作区信息取案例的', () => {
    makeCase('logo-sting', { background: '频道每支片子前面都用', intent: '频道开场', platform: '横屏 16:9', style: '暗色科技' })
    const forked = service.forkCase(cases, 'logo-sting')
    expect(forked.workspace.slug).toBe('logo-sting')
    expect(forked.film.slug).toBe('main')
    const dir = join(root, 'logo-sting/main')
    expect(readFileSync(join(dir, 'film.html'), 'utf8')).toBe(FILM)
    expect(readFileSync(join(dir, 'shots/one.html'), 'utf8')).toBe(PAGE)
    expect(readFileSync(join(dir, 'treatment.md'), 'utf8')).toBe('# 策划')
    // 素材硬链接过来,不占空间
    expect(statSync(join(dir, 'assets/tone.wav')).ino).toBe(statSync(join(cases, 'logo-sting/film/assets/tone.wav')).ino)
    // 成片与案例的状态不带:新工作区从零开始
    expect(existsSync(join(dir, 'main.mp4'))).toBe(false)
    expect(existsSync(join(dir, '.state/checkpoints.json'))).toBe(false)
    expect(JSON.parse(readFileSync(join(dir, '.state/film.json'), 'utf8'))).toMatchObject({ label: '片头', brief: '做一支 8 秒片头' })
    expect(JSON.parse(readFileSync(join(root, 'logo-sting/.state/workspace.json'), 'utf8'))).toMatchObject({
      title: '片头',
      description: '一个片头',
      background: '频道每支片子前面都用',
      intent: '频道开场',
      platform: '横屏 16:9',
      style: '暗色科技',
    })
    expect(service.decisions.checkpoints(forked.film.id)).toEqual([])
  })

  it('照案例开工:重名顺延;不存在的案例或缺片子文件夹的案例报错', () => {
    makeCase('logo-sting')
    expect(service.forkCase(cases, 'logo-sting').workspace.slug).toBe('logo-sting')
    expect(service.forkCase(cases, 'logo-sting').workspace.slug).toBe('logo-sting-2')
    expect(service.forkCase(cases, 'logo-sting', 'my-sting').workspace.slug).toBe('my-sting')
    expect(service.list().map((entry) => entry.workspace.slug)).toEqual(['logo-sting', 'logo-sting-2', 'my-sting'])
    expect(() => service.forkCase(cases, 'nope')).toThrow(/没有这个案例/)
    // 名字已经被磁盘上一个没有行的文件夹占了:也顺延
    mkdirSync(join(root, 'logo-sting-3'), { recursive: true })
    expect(service.forkCase(cases, 'logo-sting').workspace.slug).toBe('logo-sting-4')

    mkdirSync(join(cases, 'empty/film'), { recursive: true })
    writeFileSync(join(cases, 'empty/case.json'), JSON.stringify({ title: '空的', say: '什么都没有' }))
    expect(() => service.forkCase(cases, 'empty')).toThrow(/缺片子文件夹/)
  })
})

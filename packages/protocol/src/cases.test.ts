import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { forkCase, listCases, readCase } from './cases.js'
import { listWorkspaces, readFilmMeta, readWorkspaceInfo } from './library.js'
import { libraryRoot } from './paths.js'

const FILM = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="shot-one" src="shots/one.html#t=0,2" data-shot="one"></iframe></section>
</body></html>`
const PAGE = '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>'

let cases = ''
/** 用户给的库根目录 */
let base = ''
/** 库根 */
let root = ''
beforeEach(() => {
  cases = mkdtempSync(join(tmpdir(), 'motionshot-cases-'))
  base = mkdtempSync(join(tmpdir(), 'motionshot-cases-root-'))
  root = libraryRoot(base)
})
afterEach(() => {
  rmSync(cases, { recursive: true, force: true })
  rmSync(base, { recursive: true, force: true })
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

describe('案例', () => {
  it('列出案例;目录不存在或 case.json 坏了就不算', () => {
    expect(listCases(join(cases, 'nope'))).toEqual([])
    makeCase('logo-sting')
    makeCase('broken', { title: 42 })
    mkdirSync(join(cases, 'empty'))
    expect(listCases(cases).map((info) => info.id)).toEqual(['logo-sting'])
    expect(readCase(cases, 'logo-sting')).toMatchObject({ id: 'logo-sting', title: '片头', say: '做一支 8 秒片头', tags: ['品牌'], seconds: 8, orientation: 'landscape' })
    expect(readCase(cases, 'broken')).toBeNull()
    expect(readCase(cases, 'empty')).toBeNull()
    expect(readCase(cases, '../x')).toBeNull()
  })

  it('fork:源文件与素材带过去,成片、状态、门禁不带;工作区信息取案例的', () => {
    makeCase('logo-sting', { background: '频道每支片子前面都用', intent: '频道开场', platform: '横屏 16:9', style: '暗色科技' })
    const forked = forkCase(cases, 'logo-sting', root)
    expect(forked.workspace.name).toBe('logo-sting')
    expect(forked.film.name).toBe('main')
    expect(readFileSync(join(forked.film.dir, 'film.html'), 'utf8')).toBe(FILM)
    expect(readFileSync(join(forked.film.dir, 'shots/one.html'), 'utf8')).toBe(PAGE)
    expect(readFileSync(join(forked.film.dir, 'treatment.md'), 'utf8')).toBe('# 策划')
    // 素材硬链接过来,不占空间
    expect(statSync(join(forked.film.dir, 'assets/tone.wav')).ino).toBe(statSync(join(cases, 'logo-sting/film/assets/tone.wav')).ino)
    // 成片与案例的状态不带:新工作区从零开始
    expect(existsSync(join(forked.film.dir, 'main.mp4'))).toBe(false)
    expect(existsSync(join(forked.film.dir, '.state/checkpoints.json'))).toBe(false)
    expect(readFilmMeta(forked.film.dir)).toMatchObject({ label: '片头', brief: '做一支 8 秒片头' })
    expect(readWorkspaceInfo(forked.workspace.dir)).toMatchObject({ title: '片头', description: '一个片头', background: '频道每支片子前面都用', intent: '频道开场', platform: '横屏 16:9', style: '暗色科技' })
  })

  it('重名顺延;不存在的案例报错', () => {
    makeCase('logo-sting')
    forkCase(cases, 'logo-sting', root)
    expect(forkCase(cases, 'logo-sting', root).workspace.name).toBe('logo-sting-2')
    expect(forkCase(cases, 'logo-sting', root, 'my-sting').workspace.name).toBe('my-sting')
    expect(listWorkspaces(root).map((workspace) => workspace.name)).toEqual(['logo-sting', 'logo-sting-2', 'my-sting'])
    expect(() => forkCase(cases, 'nope', root)).toThrow(/没有这个案例/)
  })
})

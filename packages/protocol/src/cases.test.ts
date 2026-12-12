import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { caseFilmDir, listCases, readCase } from './cases.js'

let cases = ''
beforeEach(() => {
  cases = mkdtempSync(join(tmpdir(), 'motionshot-cases-'))
})
afterEach(() => {
  rmSync(cases, { recursive: true, force: true })
})

/** 一个最小的案例:case.json + film(片子文件夹里有没有东西都无所谓,这里只读 case.json) */
function makeCase(id: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(join(cases, id, 'film'), { recursive: true })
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

  it('可选字段:缺省的不出现,给了的才带上;标签只留字符串', () => {
    makeCase('plain')
    makeCase('rich', { background: '频道每支片子前面都用', intent: '频道开场', platform: '横屏 16:9', style: '暗色科技', poster: 'poster.png', film: 'film.mp4', tags: ['品牌', 7] })
    expect(readCase(cases, 'plain')).toEqual({ id: 'plain', title: '片头', description: '一个片头', say: '做一支 8 秒片头', tags: ['品牌'], seconds: 8, orientation: 'landscape' })
    expect(readCase(cases, 'rich')).toMatchObject({ background: '频道每支片子前面都用', intent: '频道开场', platform: '横屏 16:9', style: '暗色科技', poster: 'poster.png', film: 'film.mp4', tags: ['品牌'] })
  })

  it('案例里片子文件夹的位置', () => {
    expect(caseFilmDir(cases, 'logo-sting')).toBe(join(cases, 'logo-sting', 'film'))
  })
})

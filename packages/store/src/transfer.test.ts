import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openLibraryDatabase, type Database } from './database.js'
import type { SqlDriver } from './driver.js'
import { libraryService, type LibraryService } from './library.js'
import { exportFilmState, importFilmState } from './transfer.js'

const PAGE = '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>'

let dirs: string[] = []
let source: { database: Database; service: LibraryService }
let target: { database: Database; service: LibraryService }

function open(): { database: Database; service: LibraryService } {
  const root = mkdtempSync(join(tmpdir(), 'motionshot-transfer-'))
  dirs.push(root)
  const database = openLibraryDatabase(root)
  return { database, service: libraryService(root, database.driver) }
}

beforeEach(() => {
  dirs = []
  source = open()
  target = open()
})
afterEach(() => {
  source.database.close()
  target.database.close()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** 一部什么都有的片子:门禁、手改、审查轮次、一轮对话、决策、素材索引、变更集 */
function seed(service: LibraryService, driver: SqlDriver) {
  const workspace = service.createWorkspace({ name: 'brand', info: { title: '品牌' } })
  const film = service.createFilm({ workspace: 'brand', name: 'intro', options: { label: '预告' } })
  const dir = join(service.root, 'brand/intro')
  mkdirSync(join(dir, 'shots'), { recursive: true })
  writeFileSync(join(dir, 'shots/one.html'), PAGE)
  writeFileSync(join(dir, '.state/credits.json'), '[]')
  service.decisions.approve(film.id, 'look', { summary: '分镜确认', decision: { name: '暗色科技' } })
  service.decisions.setOverride(film.id, 's1', '#title', { text: '用户改过的标题' })
  service.library.addReviewRound(film.id)
  driver.run('INSERT INTO conversation (id, film_id, round, status, model, requests, prompt_tokens, completion_tokens, cached_tokens, elapsed_ms, started_at, committed_at) VALUES (?, ?, 1, ?, ?, 3, 100, 20, 5, 1234, ?, ?)', [
    'c-1',
    film.id,
    'committed',
    'gpt',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:01:00.000Z',
  ])
  service.decisions.appendDecision({ filmId: film.id }, { category: 'user', choice: '做片头' }, 'c-1')
  driver.run('INSERT INTO asset (id, film_id, call_key, ref, sha256, bytes, hits, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
    'a-1',
    film.id,
    'tts:1',
    'assets/x.mp3',
    'abc',
    12,
    2,
    '2026-01-01T00:00:00.000Z',
  ])
  driver.run('INSERT INTO journal (film_id, conversation_id, path, before_hash, after_hash, at) VALUES (?, ?, ?, ?, ?, ?)', [film.id, 'c-1', 'film.html', null, 'h1', '2026-01-01T00:00:30.000Z'])
  // 渲染记录:成功过一次,之后又失败了一次(旧成片还在,但不是这一版的产物)
  service.library.rememberRender(film.id, { key: 'k1', out: 'intro.mp4' })
  service.library.rememberRenderFailure(film.id, { out: 'intro.mp4', message: '渲染器退出码 1' })
  return { workspace, film }
}

describe('导出与导入', () => {
  it('状态行:UUID 保持不变,导进去再导出来一模一样', () => {
    const { film } = seed(source.service, source.database.driver)
    const state = exportFilmState(source.database.driver, film.id)
    expect(state.schemaVersion).toBe(4)
    expect(state.film).toMatchObject({
      id: film.id,
      slug: 'intro',
      reviewRounds: 1,
      idxRenderKey: 'k1',
      idxRenderOut: 'intro.mp4',
      renderFailed: { out: 'intro.mp4', message: '渲染器退出码 1' },
    })
    expect(state.checkpoints).toHaveLength(1)
    expect(state.overrides).toHaveLength(1)
    expect(state.decisions).toHaveLength(1)
    expect(state.conversations).toHaveLength(1)
    expect(state.assets).toHaveLength(1)
    expect(state.journal).toHaveLength(1)

    const imported = importFilmState(target.database.driver, state)
    expect(imported.copied).toBe(false)
    expect(imported.film.id).toBe(film.id)
    expect(imported.workspace.id).toBe(state.workspace.id)
    expect(exportFilmState(target.database.driver, imported.film.id)).toEqual(state)
  })

  it('冲突:库里已经有同 id 或同名的片子时按副本导入,不覆盖', () => {
    const { film } = seed(source.service, source.database.driver)
    const state = exportFilmState(source.database.driver, film.id)
    const first = importFilmState(target.database.driver, state)
    const second = importFilmState(target.database.driver, state)
    expect(second.copied).toBe(true)
    expect(second.film.id).not.toBe(first.film.id)
    expect(second.film.slug).toBe('intro-2')
    // 同一部片子、同一个工作区:两边的行各自完整
    expect(second.workspace.id).toBe(first.workspace.id)
    const again = exportFilmState(target.database.driver, second.film.id)
    expect(again.film).toMatchObject({ id: second.film.id, slug: 'intro-2', reviewRounds: 1 })
    expect(again.checkpoints.map((row) => row.stage)).toEqual(['look'])
    expect(again.overrides.map((row) => row.value)).toEqual([{ text: '用户改过的标题' }])
    // 对话换了新 id,决策与变更集跟着指过去
    expect(again.conversations[0]?.id).not.toBe('c-1')
    expect(again.decisions[0]?.conversationId).toBe(again.conversations[0]?.id)
    expect(again.journal[0]?.conversationId).toBe(again.conversations[0]?.id)
    // 先导入的那部原样没动
    expect(exportFilmState(target.database.driver, first.film.id)).toEqual(state)
  })

  it('结构版本对不上:拒绝导入,不写半行', () => {
    const { film } = seed(source.service, source.database.driver)
    const state = exportFilmState(source.database.driver, film.id)
    expect(() => importFilmState(target.database.driver, { ...state, schemaVersion: 99 })).toThrow(/v99/)
    expect(target.service.list()).toEqual([])
  })

  it('导出包自包含:片子目录连同自己的状态一起拷出去,导入后行为一致', () => {
    seed(source.service, source.database.driver)
    const pack = mkdtempSync(join(tmpdir(), 'motionshot-pack-'))
    dirs.push(pack)
    const state = source.service.exportFilm({ workspace: 'brand', film: 'intro', target: pack })
    expect(readFileSync(join(pack, 'film/shots/one.html'), 'utf8')).toBe(PAGE)
    expect(existsSync(join(pack, 'film/.state/credits.json'))).toBe(true)
    expect(JSON.parse(readFileSync(join(pack, 'state.json'), 'utf8'))).toEqual(state)

    const imported = target.service.importFilm({ source: pack })
    expect(imported.copied).toBe(false)
    expect(imported.film.id).toBe(state.film.id)
    const dir = join(target.service.root, 'brand/intro')
    expect(readFileSync(join(dir, 'shots/one.html'), 'utf8')).toBe(PAGE)
    expect(existsSync(join(dir, '.state/credits.json'))).toBe(true)
    // 导入的片子读得到原来的门禁、手改与审查轮次
    expect(target.service.decisions.checkpoints(imported.film.id).map((row) => row.summary)).toEqual(['分镜确认'])
    expect(target.service.decisions.overrides(imported.film.id).map((row) => row.value)).toEqual([{ text: '用户改过的标题' }])
    expect(target.service.library.findFilmById(imported.film.id)?.reviewRounds).toBe(1)

    // 再导一次:按副本落在 intro-2,原来的文件夹不动
    const again = target.service.importFilm({ source: pack })
    expect(again).toMatchObject({ copied: true })
    expect(again.film.slug).toBe('intro-2')
    expect(existsSync(join(target.service.root, 'brand/intro-2/shots/one.html'))).toBe(true)
    expect(readFileSync(join(dir, 'shots/one.html'), 'utf8')).toBe(PAGE)
  })
})

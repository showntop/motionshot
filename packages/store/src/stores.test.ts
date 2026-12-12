import { describe, expect, it } from 'vitest'
import { decisionStore } from './decision-store.js'
import { json } from './driver.js'
import { libraryStore } from './library-store.js'
import { migrate } from './migrate.js'
import { openSqlite } from './sqlite.js'

function setup() {
  const driver = openSqlite(':memory:')
  migrate(driver)
  const library = libraryStore(driver)
  const decisions = decisionStore(driver)
  const workspace = library.createWorkspace({ slug: 'brand' })
  const film = library.createFilm({ workspaceId: workspace.id, slug: 'intro' })
  return { driver, library, decisions, workspace, film }
}

describe('工作区与片子', () => {
  it('UUID 主键;slug 在库里唯一;列表按创建时间', () => {
    const { library, workspace, film } = setup()
    expect(workspace.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(film).toMatchObject({ workspaceId: workspace.id, slug: 'intro', variantOf: null, reviewRounds: 0, idxStatus: 'empty', idxLabel: null, idxSeconds: null, idxThumb: null })
    expect(library.findWorkspace('brand')).toEqual(workspace)
    expect(library.findWorkspace('nope')).toBeNull()
    expect(library.listWorkspaces()).toEqual([workspace])
    expect(library.findFilm(workspace.id, 'intro')).toEqual(film)
    expect(library.findFilm(workspace.id, 'nope')).toBeNull()
    expect(() => library.createWorkspace({ slug: 'brand' })).toThrow()
    expect(() => library.createFilm({ workspaceId: workspace.id, slug: 'intro' })).toThrow()
    // 另一个工作区里可以用同一个 slug
    const other = library.createWorkspace({ slug: 'other' })
    expect(library.createFilm({ workspaceId: other.id, slug: 'intro' }).id).not.toBe(film.id)
  })

  it('片子按创建时间排,新开的在最后', () => {
    const { library, workspace } = setup()
    library.createFilm({ workspaceId: workspace.id, slug: 'film-10' })
    library.createFilm({ workspaceId: workspace.id, slug: 'film-2' })
    expect(library.listFilms(workspace.id).map((film) => film.slug)).toEqual(['intro', 'film-10', 'film-2'])
  })

  it('改名:slug 变,id 不变;变体关系指向来源片子的 id', () => {
    const { library, workspace, film } = setup()
    const renamed = library.renameFilm(film.id, 'teaser')
    expect(renamed).toMatchObject({ id: film.id, slug: 'teaser' })
    expect(library.findFilm(workspace.id, 'intro')).toBeNull()
    const variant = library.createFilm({ workspaceId: workspace.id, slug: 'vertical', variantOf: film.id })
    expect(variant.variantOf).toBe(film.id)
  })

  it('派生列重算;审查轮次 + 1', () => {
    const { library, workspace, film } = setup()
    library.refreshWorkspace(workspace.id, { title: '品牌片', description: '一份描述' })
    expect(library.findWorkspace('brand')).toMatchObject({ idxTitle: '品牌片', idxDescription: '一份描述' })
    library.refreshFilm(film.id, { label: '预告', status: 'ready', seconds: 20.5, thumb: '.state/stills/a.png' })
    expect(library.findFilm(workspace.id, 'intro')).toMatchObject({ idxLabel: '预告', idxStatus: 'ready', idxSeconds: 20.5, idxThumb: '.state/stills/a.png' })
    expect(library.addReviewRound(film.id)).toBe(1)
    expect(library.addReviewRound(film.id)).toBe(2)
  })

  it('删片子:门禁、手改、决策跟着没;删工作区:片子跟着没', () => {
    const { driver, library, decisions, workspace, film } = setup()
    decisions.approve(film.id, 'look', { summary: '分镜确认' })
    decisions.setOverride(film.id, 's1', 'volume', 0.5)
    decisions.appendDecision({ filmId: film.id }, { category: 'style', choice: '暗色科技' })
    decisions.appendDecision({ workspaceId: workspace.id }, { category: 'user', choice: '新开片子' })
    library.deleteFilm(film.id)
    expect(decisions.checkpoints(film.id)).toEqual([])
    expect(decisions.overrides(film.id)).toEqual([])
    expect(decisions.decisions({ filmId: film.id })).toEqual([])
    expect(decisions.decisions({ workspaceId: workspace.id })).toHaveLength(1)
    library.deleteFilm(film.id)
    library.createFilm({ workspaceId: workspace.id, slug: 'again' })
    driver.run('DELETE FROM workspace WHERE id = ?', [workspace.id])
    expect(library.listFilms(workspace.id)).toEqual([])
  })
})

describe('门禁、手改与决策审计', () => {
  it('门禁:批准落地;再批准保留之前的决定;作废的阶段被清掉', () => {
    const { decisions, film } = setup()
    expect(decisions.checkpoints(film.id)).toEqual([])
    const chosen = { kind: 'style', name: '暗色科技' }
    const first = decisions.approve(film.id, 'treatment', { summary: '选了风格', decision: chosen })
    expect(first).toMatchObject({ filmId: film.id, stage: 'treatment', approved: true, summary: '选了风格', decision: chosen })
    expect(first.at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    // 只补一句说明:之前选的那一版还在
    const again = decisions.approve(film.id, 'treatment', { summary: '再确认一次' })
    expect(again).toMatchObject({ summary: '再确认一次', decision: chosen })
    expect(decisions.checkpoints(film.id)).toEqual([again])
    decisions.approve(film.id, 'look', { summary: '分镜确认' })
    decisions.invalidate(film.id, ['look', 'sample'])
    expect(decisions.checkpoints(film.id).map((row) => row.stage)).toEqual(['treatment'])
    expect(decisions.approve(film.id, 'look', {}).decision).toBeNull()
  })

  it('手改补丁:按片段与字段存,能改值也能清掉', () => {
    const { decisions, film } = setup()
    expect(decisions.overrides(film.id)).toEqual([])
    decisions.setOverride(film.id, 's1', 'volume', [[0, 0.5], [2, 1]])
    decisions.setOverride(film.id, 's1', 'fade', [0.2, 0.2])
    const changed = decisions.setOverride(film.id, 's1', 'volume', [[0, 0.2]])
    expect(changed.value).toEqual([[0, 0.2]])
    expect(decisions.overrides(film.id)).toEqual([
      { filmId: film.id, clipId: 's1', field: 'fade', value: [0.2, 0.2], updatedAt: expect.any(String) },
      { filmId: film.id, clipId: 's1', field: 'volume', value: [[0, 0.2]], updatedAt: changed.updatedAt },
    ])
    decisions.clearOverride(film.id, 's1', 'fade')
    expect(decisions.overrides(film.id).map((row) => row.field)).toEqual(['volume'])
  })

  it('决策审计:只追加;片子与工作区二选一,哪边都不写就报错', () => {
    const { driver, decisions, workspace, film } = setup()
    driver.run('INSERT INTO conversation (id, film_id, round, started_at) VALUES (?, ?, ?, ?)', ['c-1', film.id, 1, new Date().toISOString()])
    const one = decisions.appendDecision({ filmId: film.id }, { category: 'style', subject: '风格', choice: '暗色科技' })
    const two = decisions.appendDecision({ filmId: film.id }, { category: 'pacing', choice: '慢' }, 'c-1')
    expect(decisions.decisions({ filmId: film.id })).toEqual([
      { id: one.id, filmId: film.id, workspaceId: null, conversationId: null, at: one.at, payload: { category: 'style', subject: '风格', choice: '暗色科技' } },
      { id: two.id, filmId: film.id, workspaceId: null, conversationId: 'c-1', at: two.at, payload: { category: 'pacing', choice: '慢' } },
    ])
    const shared = decisions.appendDecision({ workspaceId: workspace.id }, { category: 'user', choice: '新开片子 intro' })
    expect(decisions.decisions({ workspaceId: workspace.id })).toEqual([
      { id: shared.id, filmId: null, workspaceId: workspace.id, conversationId: null, at: shared.at, payload: { category: 'user', choice: '新开片子 intro' } },
    ])
    expect(() =>
      driver.run('INSERT INTO decision (id, film_id, workspace_id, at, payload) VALUES (?, NULL, NULL, ?, ?)', ['x', 'now', json({})]),
    ).toThrow()
  })
})

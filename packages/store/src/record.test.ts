import { describe, expect, it } from 'vitest'
import { openDatabase } from './database.js'
import { libraryStore } from './library-store.js'
import { filmRecord, humanDecisions, workspaceRecord } from './record.js'
import { openSqlite } from './sqlite.js'

function setup() {
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const workspace = library.createWorkspace({ slug: 'brand' })
  const film = library.createFilm({ workspaceId: workspace.id, slug: 'intro' })
  const other = library.createFilm({ workspaceId: workspace.id, slug: 'teaser' })
  return { driver: database.driver, workspace, film, other }
}

describe('库里的记录', () => {
  it('门禁:人批准之后才读得到;批准保留之前选中的那一版与说明', () => {
    const { driver, film } = setup()
    const record = filmRecord(driver, film.id)
    const human = humanDecisions(driver, film.id)
    expect(record.checkpoints()).toEqual([])

    const chosen = { at: '2026-01-01T00:00:00.000Z', style: { id: 'style-b', name: '纸面' } }
    human.choose('treatment', chosen, { summary: '选了风格', invalidate: ['look', 'sample'] })
    human.approve('look', { summary: '分镜确认' })
    expect(record.checkpoints().map((row) => [row.stage, row.approved, row.summary, row.decision])).toEqual([
      ['look', true, '分镜确认', null],
      ['treatment', true, '选了风格', chosen],
    ])
    // 只补一句说明:之前选的那一版还在
    human.approve('treatment', { summary: '再确认一次' })
    expect(record.checkpoints().find((row) => row.stage === 'treatment')).toMatchObject({ summary: '再确认一次', decision: chosen })
    // 只给批准、不给说明:说明留着
    human.approve('treatment')
    expect(record.checkpoints().find((row) => row.stage === 'treatment')?.summary).toBe('再确认一次')
  })

  it('提案里的选择:结构或风格变了,之前确认过的分镜与样片不再作数', () => {
    const { driver, film } = setup()
    const record = filmRecord(driver, film.id)
    const human = humanDecisions(driver, film.id)
    human.approve('look', { summary: '分镜确认' })
    human.approve('sample', { summary: '样片确认' })
    const structure = { id: 'plan-b', title: '方案二' }
    human.choose('treatment', { at: '2026-01-01T00:00:00.000Z', structure }, { summary: '方案二', invalidate: ['look', 'sample'] })
    expect(record.checkpoints().map((row) => row.stage)).toEqual(['treatment'])
    expect(record.checkpoints()[0]?.decision).toEqual({ at: '2026-01-01T00:00:00.000Z', structure })
  })

  it('手改:按片段与定位元素存,整份替换,空数组就是清掉', () => {
    const { driver, film, other } = setup()
    const record = filmRecord(driver, film.id)
    const human = humanDecisions(driver, film.id)
    expect(record.overrides()).toEqual({})

    human.setOverrides('s1', [
      { at: '#title', text: '用户改过的标题' },
      { lock: true, volume: [[0, 0.5]] },
    ])
    human.setOverrides('s2', [{ fade: [0.2, 0.2] }])
    expect(record.overrides()).toEqual({
      // 片段自身的手改(没有 at)排在前面,其余按选择器
      s1: [{ lock: true, volume: [[0, 0.5]] }, { at: '#title', text: '用户改过的标题' }],
      s2: [{ fade: [0.2, 0.2] }],
    })
    // 另一部片子看不到这部的手改
    expect(filmRecord(driver, other.id).overrides()).toEqual({})

    // 整份替换:换了内容、少了的条目一起清掉
    human.setOverrides('s1', [{ at: '#title', text: '又改了一次' }])
    expect(record.overrides().s1).toEqual([{ at: '#title', text: '又改了一次' }])
    // 同一个元素给两次:后一次生效
    human.setOverrides('s1', [
      { at: '#title', text: '第一次' },
      { at: '#title', text: '第二次' },
    ])
    expect(record.overrides().s1).toEqual([{ at: '#title', text: '第二次' }])
    human.setOverrides('s1', [])
    expect(record.overrides()).toEqual({ s2: [{ fade: [0.2, 0.2] }] })
  })

  it('手改补丁按时间合并要用的两样:每一行的写入时间,agent 上一次写文件的时间', () => {
    const { driver, workspace, film, other } = setup()
    const record = filmRecord(driver, film.id)
    const human = humanDecisions(driver, film.id)
    expect(record.overrideRows()).toEqual([])
    expect(record.lastAgentWriteAt('film.html')).toBeNull()

    human.setOverrides('s1', [{ at: '#title', text: '界面里改的' }])
    const [row] = record.overrideRows()
    expect(row).toMatchObject({ clipId: 's1', field: '#title', value: { text: '界面里改的' } })
    expect(row!.updatedAt).toEqual(expect.any(String))

    const round = record.beginRound()
    const change = record.recordChange({ conversationId: round.id, path: 'film.html', beforeHash: 'b', afterHash: 'a' })
    expect(record.lastAgentWriteAt('film.html')).toBe(change.at)
    expect(record.lastAgentWriteAt('shots/one.html')).toBeNull()
    // 手改先写、agent 后写:这一行比 agent 上一次写旧
    expect(row!.updatedAt < change.at).toBe(true)

    // 另一部片子与工作区层没有手改,也没有变更集
    expect(filmRecord(driver, other.id).overrideRows()).toEqual([])
    expect(filmRecord(driver, other.id).lastAgentWriteAt('film.html')).toBeNull()
    expect(workspaceRecord(driver, workspace.id).overrideRows()).toEqual([])
    expect(workspaceRecord(driver, workspace.id).lastAgentWriteAt('film.html')).toBeNull()
  })

  it('决策审计只追加,从旧到新;审查轮次由 agent 记', () => {
    const { driver, film } = setup()
    const record = filmRecord(driver, film.id)
    record.appendDecision({ category: 'user', subject: '用户消息', choice: '做一支片头' })
    record.appendDecision({ category: 'approval', subject: 'look', choice: '批准', auto: true })
    expect(record.decisions().map((row) => row.payload)).toEqual([
      { category: 'user', subject: '用户消息', choice: '做一支片头' },
      { category: 'approval', subject: 'look', choice: '批准', auto: true },
    ])
    expect(record.decisions().every((row) => row.filmId === film.id && row.workspaceId === null)).toBe(true)

    expect(record.reviewRounds()).toBe(0)
    expect(record.addReviewRound()).toBe(1)
    expect(record.addReviewRound()).toBe(2)
    expect(record.reviewRounds()).toBe(2)
  })

  it('工作区层的记录:只有决策审计,门禁、手改与审查轮次都属于片子', () => {
    const { driver, workspace } = setup()
    const record = workspaceRecord(driver, workspace.id)
    expect(record.checkpoints()).toEqual([])
    expect(record.overrides()).toEqual({})
    expect(record.reviewRounds()).toBe(0)
    expect(() => record.addReviewRound()).toThrow(/只属于片子/)
    record.appendDecision({ category: 'user', subject: '新开片子', choice: 'intro' })
    expect(record.decisions().map((row) => [row.filmId, row.workspaceId, row.payload])).toEqual([
      [null, workspace.id, { category: 'user', subject: '新开片子', choice: 'intro' }],
    ])
  })
})

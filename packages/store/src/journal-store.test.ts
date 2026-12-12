import { describe, expect, it } from 'vitest'
import { conversationStore } from './conversation-store.js'
import { journalStore } from './journal-store.js'
import { libraryStore } from './library-store.js'
import { migrate } from './migrate.js'
import { filmRecord, workspaceRecord } from './record.js'
import { openSqlite } from './sqlite.js'

function setup() {
  const driver = openSqlite(':memory:')
  migrate(driver)
  const library = libraryStore(driver)
  const conversations = conversationStore(driver)
  const journal = journalStore(driver)
  const workspace = library.createWorkspace({ slug: 'brand' })
  const film = library.createFilm({ workspaceId: workspace.id, slug: 'intro' })
  return { driver, library, conversations, journal, workspace, film }
}

describe('变更集', () => {
  it('改一个文件记一笔,按写入顺序读回来;销掉一条就少一条', () => {
    const { conversations, journal, film } = setup()
    const round = conversations.begin({ filmId: film.id })
    const first = journal.record({ filmId: film.id, conversationId: round.id, path: 'shots/one.html', beforeHash: null, afterHash: 'a1' })
    const second = journal.record({ filmId: film.id, conversationId: round.id, path: 'shots/one.html', beforeHash: 'a1', afterHash: 'a2' })
    const third = journal.record({ filmId: film.id, conversationId: round.id, path: 'film.mp4', beforeHash: null, afterHash: null })
    expect(first.id).toBeLessThan(second.id)
    expect(journal.entries(round.id)).toEqual([
      { id: first.id, filmId: film.id, conversationId: round.id, path: 'shots/one.html', beforeHash: null, afterHash: 'a1', at: expect.any(String) },
      { id: second.id, filmId: film.id, conversationId: round.id, path: 'shots/one.html', beforeHash: 'a1', afterHash: 'a2', at: expect.any(String) },
      { id: third.id, filmId: film.id, conversationId: round.id, path: 'film.mp4', beforeHash: null, afterHash: null, at: expect.any(String) },
    ])

    journal.resolve(second.id)
    expect(journal.entries(round.id).map((row) => row.id)).toEqual([first.id, third.id])
    // 别的轮次不受影响
    const next = conversations.begin({ filmId: film.id })
    expect(journal.entries(next.id)).toEqual([])
  })

  it('撤销的一轮还留着变更就是没回滚完;回滚完(销掉)或作废之后就不算了', () => {
    const { conversations, journal, film } = setup()
    const done = conversations.begin({ filmId: film.id })
    conversations.commit(done.id)
    journal.record({ filmId: film.id, conversationId: done.id, path: 'a', beforeHash: null, afterHash: 'x' })
    // 还活着的轮次不算
    expect(journal.pendingRollbacks(film.id)).toEqual([])

    const undone = conversations.begin({ filmId: film.id })
    journal.record({ filmId: film.id, conversationId: undone.id, path: 'b', beforeHash: null, afterHash: 'y' })
    conversations.void(undone.id)
    expect(journal.pendingRollbacks(film.id)).toEqual([{ conversationId: undone.id, round: 2 }])

    // 回滚完一条销一条:销完就不欠了
    journal.resolve(journal.entries(undone.id)[0]!.id)
    expect(journal.pendingRollbacks(film.id)).toEqual([])

    // 整轮作废(不打算回滚):变更集清掉
    const abandoned = conversations.begin({ filmId: film.id })
    journal.record({ filmId: film.id, conversationId: abandoned.id, path: 'c', beforeHash: null, afterHash: 'z' })
    conversations.void(abandoned.id)
    journal.discard(abandoned.id)
    expect(journal.pendingRollbacks(film.id)).toEqual([])
    expect(journal.entries(abandoned.id)).toEqual([])
  })

  it('删片子:变更集跟着没', () => {
    const { conversations, journal, library, film } = setup()
    const round = conversations.begin({ filmId: film.id })
    journal.record({ filmId: film.id, conversationId: round.id, path: 'a', beforeHash: null, afterHash: 'x' })
    library.deleteFilm(film.id)
    expect(journal.entries(round.id)).toEqual([])
  })
})

describe('记录上的撤销', () => {
  it('undoRound:标成撤销并取出这一轮的变更,同一个事务', () => {
    const { driver, conversations, journal, film } = setup()
    const record = filmRecord(driver, film.id)
    const round = record.beginRound()
    record.recordChange({ conversationId: round.id, path: 'shots/one.html', beforeHash: null, afterHash: 'a1' })
    const undone = record.undoRound(round.id)
    expect(undone.round).toMatchObject({ id: round.id, status: 'voided' })
    expect(undone.changes.map((row) => [row.path, row.beforeHash, row.afterHash])).toEqual([['shots/one.html', null, 'a1']])
    // 变更集留着:文件还没回滚
    expect(record.pendingRollbacks()).toEqual([{ conversationId: round.id, round: 1 }])
    expect(conversations.find({ filmId: film.id }, 1)?.status).toBe('voided')

    for (const change of undone.changes) record.resolveChange(change.id)
    expect(record.pendingRollbacks()).toEqual([])
    expect(journal.entries(round.id)).toEqual([])
  })

  it('abandonRound:标成撤销并作废变更集,文件不回滚', () => {
    const { driver, film } = setup()
    const record = filmRecord(driver, film.id)
    const round = record.beginRound()
    record.recordChange({ conversationId: round.id, path: 'film.html', beforeHash: 'b', afterHash: 'a' })
    expect(record.abandonRound(round.id)).toMatchObject({ status: 'voided' })
    expect(record.changesOf(round.id)).toEqual([])
    expect(record.pendingRollbacks()).toEqual([])
  })

  it('工作区层的记录没有变更集:读是空的,写报错', () => {
    const { driver, workspace } = setup()
    const record = workspaceRecord(driver, workspace.id)
    const round = record.beginRound()
    expect(record.changesOf(round.id)).toEqual([])
    expect(record.pendingRollbacks()).toEqual([])
    expect(() => record.recordChange({ conversationId: round.id, path: 'a', beforeHash: null, afterHash: 'b' })).toThrow(/只属于片子/)
    expect(() => record.resolveChange(1)).toThrow(/只属于片子/)
    // 工作区层的会话也能撤销:只是没有文件要回滚
    expect(record.undoRound(round.id)).toEqual({ round: expect.objectContaining({ status: 'voided' }), changes: [] })
  })
})

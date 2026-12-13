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

  it('agent 上一次写这个文件的时间:最新那一行;销掉或作废之后往回退', () => {
    const { conversations, journal, film } = setup()
    expect(journal.lastWriteAt(film.id, 'film.html')).toBeNull()
    const round = conversations.begin({ filmId: film.id })
    const first = journal.record({ filmId: film.id, conversationId: round.id, path: 'film.html', beforeHash: 'b', afterHash: 'a1' })
    const second = journal.record({ filmId: film.id, conversationId: round.id, path: 'film.html', beforeHash: 'a1', afterHash: 'a2' })
    journal.record({ filmId: film.id, conversationId: round.id, path: 'shots/one.html', beforeHash: null, afterHash: 'x' })
    expect(journal.lastWriteAt(film.id, 'film.html')).toBe(second.at)
    // 没写过的文件没有时间
    expect(journal.lastWriteAt(film.id, 'shots/two.html')).toBeNull()
    // 回滚销掉最新那一行:上一次写入就是更早的那一行;整轮作废:没写过了
    journal.resolve(second.id)
    expect(journal.lastWriteAt(film.id, 'film.html')).toBe(first.at)
    journal.discard(round.id)
    expect(journal.lastWriteAt(film.id, 'film.html')).toBeNull()
  })

  it('删片子:变更集跟着没', () => {
    const { conversations, journal, library, film } = setup()
    const round = conversations.begin({ filmId: film.id })
    journal.record({ filmId: film.id, conversationId: round.id, path: 'a', beforeHash: null, afterHash: 'x' })
    library.deleteFilm(film.id)
    expect(journal.entries(round.id)).toEqual([])
  })

  it('还在引用的改前内容去重列出,只算这部片子;销掉或作废之后不再引用', () => {
    const { driver, conversations, journal, library, workspace, film } = setup()
    const record = filmRecord(driver, film.id)
    const round = conversations.begin({ filmId: film.id })
    const first = journal.record({ filmId: film.id, conversationId: round.id, path: 'a', beforeHash: 'h1', afterHash: 'h2' })
    // 同一个改前内容被两次改动引用:只算一个
    journal.record({ filmId: film.id, conversationId: round.id, path: 'b', beforeHash: 'h1', afterHash: 'h3' })
    // 这一轮新建的文件没有改前内容
    journal.record({ filmId: film.id, conversationId: round.id, path: 'c', beforeHash: null, afterHash: 'h4' })
    // 另一部片子的变更集不算进来
    const other = library.createFilm({ workspaceId: workspace.id, slug: 'teaser' })
    const otherRound = conversations.begin({ filmId: other.id })
    journal.record({ filmId: other.id, conversationId: otherRound.id, path: 'a', beforeHash: 'other', afterHash: 'x' })
    expect(journal.referencedHashes(film.id)).toEqual(['h1'])
    expect(record.referencedObjects()).toEqual(['h1'])

    // 销掉一条,另一条还在引用它
    journal.resolve(first.id)
    expect(record.referencedObjects()).toEqual(['h1'])
    // 整轮作废:没人引用了
    journal.discard(round.id)
    expect(record.referencedObjects()).toEqual([])
    // 工作区层的记录没有变更集
    expect(workspaceRecord(driver, workspace.id).referencedObjects()).toEqual([])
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

  it('undoRounds:一批轮次一起标成撤销,变更按全局从新到旧取出(同一个文件被几轮改过时必须倒着放回去)', () => {
    const { driver, film } = setup()
    const record = filmRecord(driver, film.id)
    const first = record.beginRound({ agentKey: 'shots:b1:1', batchId: 'b1' })
    const second = record.beginRound({ agentKey: 'shots:b1:2', batchId: 'b1' })
    // 两个写手先后改了同一个文件:后写的先回滚,才放得回最初的样子
    record.recordChange({ conversationId: first.id, path: 'shots/one.html', beforeHash: null, afterHash: 'a1' })
    record.recordChange({ conversationId: second.id, path: 'shots/one.html', beforeHash: 'a1', afterHash: 'a2' })
    record.recordChange({ conversationId: second.id, path: 'shots/two.html', beforeHash: null, afterHash: 'b1' })

    const undone = record.undoRounds([first.id, second.id])
    expect(undone.rounds.map((row) => [row.id, row.status])).toEqual([
      [first.id, 'voided'],
      [second.id, 'voided'],
    ])
    expect(undone.changes.map((row) => [row.path, row.beforeHash, row.afterHash])).toEqual([
      ['shots/two.html', null, 'b1'],
      ['shots/one.html', 'a1', 'a2'],
      ['shots/one.html', null, 'a1'],
    ])
    // 两轮都还欠着回滚:崩在半路下次接着做
    expect(record.pendingRollbacks()).toEqual([
      { conversationId: first.id, round: 1 },
      { conversationId: second.id, round: 2 },
    ])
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

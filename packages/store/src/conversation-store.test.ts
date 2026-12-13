import { describe, expect, it } from 'vitest'
import { conversationStore } from './conversation-store.js'
import { libraryStore } from './library-store.js'
import { migrate } from './migrate.js'
import { openSqlite } from './sqlite.js'

function setup() {
  const driver = openSqlite(':memory:')
  migrate(driver)
  const library = libraryStore(driver)
  const conversations = conversationStore(driver)
  const workspace = library.createWorkspace({ slug: 'brand' })
  const film = library.createFilm({ workspaceId: workspace.id, slug: 'intro' })
  return { driver, library, conversations, workspace, film }
}

describe('对话', () => {
  it('一轮一行:开始、收尾记用量;撤销只改状态,编号不复用', () => {
    const { conversations, film } = setup()
    const first = conversations.begin({ filmId: film.id }, { model: 'm' })
    expect(first).toMatchObject({ filmId: film.id, workspaceId: null, round: 1, status: 'running', model: 'm', committedAt: null, voidedAt: null })
    const committed = conversations.commit(first.id, { requests: 3, promptTokens: 100, completionTokens: 20, cachedTokens: 80, elapsedMs: 1500 })
    expect(committed).toMatchObject({ status: 'committed', requests: 3, promptTokens: 100, completionTokens: 20, cachedTokens: 80, elapsedMs: 1500 })
    expect(committed.committedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    const second = conversations.begin({ filmId: film.id })
    expect(conversations.void(second.id)).toMatchObject({ round: 2, status: 'voided' })
    // 撤销掉的轮次不复用编号:分片文件与库里的行一一对应
    expect(conversations.begin({ filmId: film.id }).round).toBe(3)

    expect(conversations.list({ filmId: film.id }).map((row) => [row.round, row.status])).toEqual([
      [1, 'committed'],
      [2, 'voided'],
      [3, 'running'],
    ])
    expect(conversations.find({ filmId: film.id }, 2)?.status).toBe('voided')
    expect(conversations.find({ filmId: film.id }, 9)).toBeNull()
    // 用量只算还活着的轮次
    expect(conversations.usage({ filmId: film.id })).toEqual({ requests: 3, promptTokens: 100, completionTokens: 20, cachedTokens: 80, elapsedMs: 1500 })
    expect(() => conversations.commit('nope')).toThrow(/没有这一轮/)
  })

  it('并行轮次:每一行记下是谁开的与属于哪一批;编号照样接在最后一轮后面', () => {
    const { conversations, film } = setup()
    const main = conversations.begin({ filmId: film.id })
    const first = conversations.begin({ filmId: film.id }, { agentKey: 'shots:b1:1', batchId: 'b1' })
    const second = conversations.begin({ filmId: film.id }, { agentKey: 'shots:b1:2', batchId: 'b1' })
    expect([main.round, first.round, second.round]).toEqual([1, 2, 3])
    // 不给键就是主对话
    expect(main).toMatchObject({ agentKey: 'main', batchId: null })
    expect(first).toMatchObject({ agentKey: 'shots:b1:1', batchId: 'b1' })
    expect(second).toMatchObject({ agentKey: 'shots:b1:2', batchId: 'b1' })
    // 读回来的行带着这两个字段:恢复对话与按批撤销都靠它们
    expect(conversations.list({ filmId: film.id }).map((row) => [row.round, row.agentKey, row.batchId])).toEqual([
      [1, 'main', null],
      [2, 'shots:b1:1', 'b1'],
      [3, 'shots:b1:2', 'b1'],
    ])
  })

  it('工作区层的会话有自己的一套轮次;删工作区时跟着没', () => {
    const { driver, library, conversations, workspace, film } = setup()
    expect(conversations.begin({ workspaceId: workspace.id }).round).toBe(1)
    expect(conversations.begin({ filmId: film.id }).round).toBe(1)
    expect(conversations.list({ workspaceId: workspace.id })).toHaveLength(1)
    expect(conversations.usage({ workspaceId: workspace.id })).toEqual({ requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, elapsedMs: 0 })
    // 两边都空着的一行不成立
    expect(() => driver.run('INSERT INTO conversation (id, round, started_at) VALUES (?, ?, ?)', ['x', 1, 'now'])).toThrow()

    library.deleteWorkspace(workspace.id)
    expect(conversations.list({ workspaceId: workspace.id })).toEqual([])
    expect(conversations.list({ filmId: film.id })).toEqual([])
  })
})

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

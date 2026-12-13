// @motionshot/store — 对话:一次问答一行。分片文件是内容的权威,这里是状态的权威:
// 哪一轮还活着、用量多少、哪一轮被撤销了。撤销只改状态,分片文件不动。
import { randomUUID } from 'node:crypto'
import type { SqlDriver } from './driver.js'
import { stamp } from './stamp.js'
import type { ConversationOwner, ConversationStore } from './store.js'
import type { ConversationRow, ConversationUsage } from './types.js'

const CONVERSATION_COLUMNS = `id, film_id AS "filmId", workspace_id AS "workspaceId", round, status, model, agent_key AS "agentKey", batch_id AS "batchId", requests, prompt_tokens AS "promptTokens", completion_tokens AS "completionTokens", cached_tokens AS "cachedTokens", elapsed_ms AS "elapsedMs", started_at AS "startedAt", committed_at AS "committedAt", voided_at AS "voidedAt"`

const ownerColumns = (owner: ConversationOwner): { filmId: string | null; workspaceId: string | null; where: string; value: string } =>
  'filmId' in owner
    ? { filmId: owner.filmId, workspaceId: null, where: 'film_id = ?', value: owner.filmId }
    : { filmId: null, workspaceId: owner.workspaceId, where: 'workspace_id = ?', value: owner.workspaceId }

const EMPTY_USAGE: ConversationUsage = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, elapsedMs: 0 }

export function conversationStore(driver: SqlDriver): ConversationStore {
  const byId = (id: string): ConversationRow => {
    const row = driver.get<ConversationRow>(`SELECT ${CONVERSATION_COLUMNS} FROM conversation WHERE id = ?`, [id])
    if (!row) throw new Error(`库里没有这一轮对话:${id}`)
    return row
  }

  return {
    list: (owner) => {
      const { where, value } = ownerColumns(owner)
      return driver.all<ConversationRow>(`SELECT ${CONVERSATION_COLUMNS} FROM conversation WHERE ${where} ORDER BY round`, [value])
    },

    find: (owner, round) => {
      const { where, value } = ownerColumns(owner)
      return driver.get<ConversationRow>(`SELECT ${CONVERSATION_COLUMNS} FROM conversation WHERE ${where} AND round = ?`, [value, round]) ?? null
    },

    begin: (owner, input = {}) => {
      const { filmId, workspaceId, where, value } = ownerColumns(owner)
      const id = randomUUID()
      const startedAt = stamp()
      // 编号接在最后一轮后面:撤销掉的轮次不复用编号,分片文件与库里的行一一对应
      const last = driver.get<{ round: number | null }>(`SELECT MAX(round) AS round FROM conversation WHERE ${where}`, [value])?.round ?? 0
      driver.run('INSERT INTO conversation (id, film_id, workspace_id, round, status, model, agent_key, batch_id, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        id,
        filmId,
        workspaceId,
        last + 1,
        'running',
        input.model ?? null,
        input.agentKey ?? 'main',
        input.batchId ?? null,
        startedAt,
      ])
      return byId(id)
    },

    commit: (id, usage) => {
      const at = stamp()
      const u = usage ?? EMPTY_USAGE
      driver.run(
        'UPDATE conversation SET status = ?, committed_at = ?, requests = ?, prompt_tokens = ?, completion_tokens = ?, cached_tokens = ?, elapsed_ms = ? WHERE id = ?',
        ['committed', at, u.requests, u.promptTokens, u.completionTokens, u.cachedTokens, u.elapsedMs, id],
      )
      return byId(id)
    },

    void: (id) => {
      driver.run('UPDATE conversation SET status = ?, voided_at = ? WHERE id = ?', ['voided', stamp(), id])
      return byId(id)
    },

    usage: (owner) => {
      const { where, value } = ownerColumns(owner)
      const row = driver.get<ConversationUsage>(
        `SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(prompt_tokens), 0) AS promptTokens, COALESCE(SUM(completion_tokens), 0) AS completionTokens,
                COALESCE(SUM(cached_tokens), 0) AS cachedTokens, COALESCE(SUM(elapsed_ms), 0) AS elapsedMs
  FROM conversation WHERE ${where} AND status <> 'voided'`,
        [value],
      )
      return row ?? EMPTY_USAGE
    },
  }
}

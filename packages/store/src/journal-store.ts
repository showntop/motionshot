// @motionshot/store — 变更集:写前日志。改一个文件之前先记一笔(改前内容的 hash、改后内容的 hash),
// 撤销一轮时按相反的顺序把文件放回改前的样子。
// 回滚完一条就销掉一条:崩在半路时剩下的那些就是"还没回滚完的",下次打开片子接着做。
// 变更集丢了(行没了)最多退化成"这一轮没提交过",不会把文件改坏。
import type { SqlDriver } from './driver.js'
import { stamp } from './stamp.js'
import type { JournalStore } from './store.js'
import type { JournalRow } from './types.js'

const JOURNAL_COLUMNS = `id, film_id AS "filmId", conversation_id AS "conversationId", path, before_hash AS "beforeHash", after_hash AS "afterHash", at`

export function journalStore(driver: SqlDriver): JournalStore {
  return {
    record: ({ filmId, conversationId, path, beforeHash, afterHash }) => {
      const at = stamp()
      const { insertId } = driver.run('INSERT INTO journal (film_id, conversation_id, path, before_hash, after_hash, at) VALUES (?, ?, ?, ?, ?, ?)', [
        filmId,
        conversationId,
        path,
        beforeHash,
        afterHash,
        at,
      ])
      return { id: insertId, filmId, conversationId, path, beforeHash, afterHash, at }
    },

    entries: (conversationId) => driver.all<JournalRow>(`SELECT ${JOURNAL_COLUMNS} FROM journal WHERE conversation_id = ? ORDER BY id`, [conversationId]),

    resolve: (id) => {
      driver.run('DELETE FROM journal WHERE id = ?', [id])
    },

    discard: (conversationId) => {
      driver.run('DELETE FROM journal WHERE conversation_id = ?', [conversationId])
    },

    lastWriteAt: (filmId, path) => driver.get<{ at: string | null }>('SELECT MAX(at) AS "at" FROM journal WHERE film_id = ? AND path = ?', [filmId, path])?.at ?? null,

    pendingRollbacks: (filmId) =>
      driver.all<{ conversationId: string; round: number }>(
        `SELECT j.conversation_id AS "conversationId", c.round
   FROM journal j JOIN conversation c ON c.id = j.conversation_id
  WHERE j.film_id = ? AND c.status = 'voided'
  GROUP BY j.conversation_id, c.round
  ORDER BY c.round`,
        [filmId],
      ),

    referencedHashes: (filmId) =>
      driver
        .all<{ hash: string }>('SELECT DISTINCT before_hash AS "hash" FROM journal WHERE film_id = ? AND before_hash IS NOT NULL ORDER BY before_hash', [filmId])
        .map((row) => row.hash),
  }
}

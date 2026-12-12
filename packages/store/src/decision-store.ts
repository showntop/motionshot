// @motionshot/store — 门禁、手改补丁、决策审计:只能由人写的走这里,agent 拿不到这个 Store。
import { randomUUID } from 'node:crypto'
import { json, type SqlDriver } from './driver.js'
import { stamp } from './stamp.js'
import type { DecisionOwner, DecisionStore } from './store.js'
import type { CheckpointRow, DecisionRow, OverrideRow } from './types.js'

const CHECKPOINT_COLUMNS = `film_id AS "filmId", stage, approved, summary, decision, at`
const OVERRIDE_COLUMNS = `film_id AS "filmId", clip_id AS "clipId", field, value, updated_at AS "updatedAt"`
const DECISION_COLUMNS = `id, film_id AS "filmId", workspace_id AS "workspaceId", conversation_id AS "conversationId", at, payload`

/** 库里的原样:布尔存 0/1,JSON 列存文本(两种适配读出来都是文本) */
interface RawCheckpoint {
  filmId: string
  stage: string
  approved: number
  summary: string | null
  decision: string | null
  at: string
}
interface RawOverride {
  filmId: string
  clipId: string
  field: string
  value: string
  updatedAt: string
}
interface RawDecision {
  id: string
  filmId: string | null
  workspaceId: string | null
  conversationId: string | null
  at: string
  payload: string
}

const parseJson = (value: unknown): unknown => (typeof value === 'string' ? (JSON.parse(value) as unknown) : value)
const toCheckpoint = (row: RawCheckpoint): CheckpointRow => ({ ...row, approved: row.approved === 1, decision: parseJson(row.decision) })
const toOverride = (row: RawOverride): OverrideRow => ({ ...row, value: parseJson(row.value) })
const toDecision = (row: RawDecision): DecisionRow => ({ ...row, payload: parseJson(row.payload) })

const ownerColumns = (owner: DecisionOwner): { filmId: string | null; workspaceId: string | null } =>
  'filmId' in owner ? { filmId: owner.filmId, workspaceId: null } : { filmId: null, workspaceId: owner.workspaceId }

export function decisionStore(driver: SqlDriver): DecisionStore {
  const checkpoint = (filmId: string, stage: string): CheckpointRow => {
    const row = driver.get<RawCheckpoint>(`SELECT ${CHECKPOINT_COLUMNS} FROM checkpoint WHERE film_id = ? AND stage = ?`, [filmId, stage])
    if (!row) throw new Error(`库里没有这条门禁:${filmId}/${stage}`)
    return toCheckpoint(row)
  }

  return {
    checkpoints: (filmId) =>
      driver.all<RawCheckpoint>(`SELECT ${CHECKPOINT_COLUMNS} FROM checkpoint WHERE film_id = ? ORDER BY stage`, [filmId]).map(toCheckpoint),

    approve: (filmId, stage, input) =>
      driver.transaction(() => {
        const before = driver.get<{ summary: string | null; decision: string | null }>(
          'SELECT summary, decision FROM checkpoint WHERE film_id = ? AND stage = ?',
          [filmId, stage],
        )
        const at = stamp()
        const summary = input.summary ?? before?.summary ?? null
        const decision = input.decision !== undefined ? input.decision : parseJson(before?.decision ?? null)
        const stored = decision === null ? null : json(decision)
        if (before) {
          driver.run('UPDATE checkpoint SET approved = 1, summary = ?, decision = ?, at = ? WHERE film_id = ? AND stage = ?', [summary, stored, at, filmId, stage])
        } else {
          driver.run('INSERT INTO checkpoint (film_id, stage, approved, summary, decision, at) VALUES (?, ?, 1, ?, ?, ?)', [filmId, stage, summary, stored, at])
        }
        return { filmId, stage, approved: true, summary, decision, at }
      }),

    invalidate: (filmId, stages) => {
      for (const stage of stages) driver.run('DELETE FROM checkpoint WHERE film_id = ? AND stage = ?', [filmId, stage])
    },

    overrides: (filmId) => driver.all<RawOverride>(`SELECT ${OVERRIDE_COLUMNS} FROM override WHERE film_id = ? ORDER BY clip_id, field`, [filmId]).map(toOverride),

    setOverride: (filmId, clipId, field, value) => {
      const updatedAt = stamp()
      const existing = driver.get('SELECT 1 AS ok FROM override WHERE film_id = ? AND clip_id = ? AND field = ?', [filmId, clipId, field])
      if (existing) {
        driver.run('UPDATE override SET value = ?, updated_at = ? WHERE film_id = ? AND clip_id = ? AND field = ?', [json(value), updatedAt, filmId, clipId, field])
      } else {
        driver.run('INSERT INTO override (film_id, clip_id, field, value, updated_at) VALUES (?, ?, ?, ?, ?)', [filmId, clipId, field, json(value), updatedAt])
      }
      return { filmId, clipId, field, value, updatedAt }
    },

    clearOverride: (filmId, clipId, field) => {
      driver.run('DELETE FROM override WHERE film_id = ? AND clip_id = ? AND field = ?', [filmId, clipId, field])
    },

    decisions: (owner) => {
      const { filmId, workspaceId } = ownerColumns(owner)
      const where = filmId !== null ? 'film_id = ?' : 'workspace_id = ?'
      return driver.all<RawDecision>(`SELECT ${DECISION_COLUMNS} FROM decision WHERE ${where} ORDER BY at, id`, [filmId ?? workspaceId]).map(toDecision)
    },

    appendDecision: (owner, payload, conversationId) => {
      const { filmId, workspaceId } = ownerColumns(owner)
      const id = randomUUID()
      const at = stamp()
      driver.run('INSERT INTO decision (id, film_id, workspace_id, conversation_id, at, payload) VALUES (?, ?, ?, ?, ?, ?)', [
        id,
        filmId,
        workspaceId,
        conversationId ?? null,
        at,
        json(payload),
      ])
      return { id, filmId, workspaceId, conversationId: conversationId ?? null, at, payload }
    },

    copy: (sourceFilmId, targetFilmId) => {
      driver.transaction(() => {
        driver.run(
          `INSERT INTO checkpoint (film_id, stage, approved, summary, decision, at)
  SELECT ?, stage, approved, summary, decision, at FROM checkpoint WHERE film_id = ?`,
          [targetFilmId, sourceFilmId],
        )
        driver.run(
          `INSERT INTO override (film_id, clip_id, field, value, updated_at)
  SELECT ?, clip_id, field, value, updated_at FROM override WHERE film_id = ?`,
          [targetFilmId, sourceFilmId],
        )
      })
    },
  }
}

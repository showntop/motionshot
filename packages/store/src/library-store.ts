// @motionshot/store — 工作区与片子:列表、权威列与派生摘要。
import { randomUUID } from 'node:crypto'
import type { SqlDriver } from './driver.js'
import type { LibraryStore } from './store.js'
import type { FilmRow, WorkspaceRow } from './types.js'

const WORKSPACE_COLUMNS = `id, slug, created_at AS "createdAt", updated_at AS "updatedAt", idx_title AS "idxTitle", idx_description AS "idxDescription"`
const FILM_COLUMNS = `id, workspace_id AS "workspaceId", slug, variant_of AS "variantOf", review_rounds AS "reviewRounds", created_at AS "createdAt", updated_at AS "updatedAt", idx_label AS "idxLabel", idx_status AS "idxStatus", idx_seconds AS "idxSeconds", idx_thumb AS "idxThumb"`

const now = (): string => new Date().toISOString()

/**
 * 行的时间戳:同一毫秒里建的两行,后建的那行往后挪 1 毫秒。
 * 片子按创建时间排,批量建片(案例、测试)时两行同毫秒就分不出先后了。
 */
let lastStamp = ''
const stamp = (): string => {
  const current = now()
  lastStamp = current > lastStamp ? current : new Date(Date.parse(lastStamp) + 1).toISOString()
  return lastStamp
}

export function libraryStore(driver: SqlDriver): LibraryStore {
  const workspaceById = (id: string): WorkspaceRow => {
    const row = driver.get<WorkspaceRow>(`SELECT ${WORKSPACE_COLUMNS} FROM workspace WHERE id = ?`, [id])
    if (!row) throw new Error(`库里没有这个工作区:${id}`)
    return row
  }
  const filmById = (id: string): FilmRow => {
    const row = driver.get<FilmRow>(`SELECT ${FILM_COLUMNS} FROM film WHERE id = ?`, [id])
    if (!row) throw new Error(`库里没有这部片子:${id}`)
    return row
  }

  return {
    listWorkspaces: () => driver.all<WorkspaceRow>(`SELECT ${WORKSPACE_COLUMNS} FROM workspace ORDER BY slug`),
    findWorkspace: (slug) => driver.get<WorkspaceRow>(`SELECT ${WORKSPACE_COLUMNS} FROM workspace WHERE slug = ?`, [slug]) ?? null,
    listFilms: (workspaceId) => driver.all<FilmRow>(`SELECT ${FILM_COLUMNS} FROM film WHERE workspace_id = ? ORDER BY created_at, slug`, [workspaceId]),
    findFilm: (workspaceId, slug) => driver.get<FilmRow>(`SELECT ${FILM_COLUMNS} FROM film WHERE workspace_id = ? AND slug = ?`, [workspaceId, slug]) ?? null,

    createWorkspace: ({ slug }) => {
      const id = randomUUID()
      const at = stamp()
      driver.run('INSERT INTO workspace (id, slug, created_at, updated_at) VALUES (?, ?, ?, ?)', [id, slug, at, at])
      return workspaceById(id)
    },
    createFilm: ({ workspaceId, slug, variantOf }) => {
      const id = randomUUID()
      const at = stamp()
      driver.run(
        'INSERT INTO film (id, workspace_id, slug, variant_of, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, workspaceId, slug, variantOf ?? null, at, at],
      )
      return filmById(id)
    },
    renameFilm: (filmId, slug) => {
      driver.run('UPDATE film SET slug = ?, updated_at = ? WHERE id = ?', [slug, now(), filmId])
      return filmById(filmId)
    },
    deleteFilm: (filmId) => {
      driver.run('DELETE FROM film WHERE id = ?', [filmId])
    },
    addReviewRound: (filmId) => {
      driver.run('UPDATE film SET review_rounds = review_rounds + 1, updated_at = ? WHERE id = ?', [now(), filmId])
      return filmById(filmId).reviewRounds
    },
    refreshWorkspace: (workspaceId, derived) => {
      driver.run('UPDATE workspace SET idx_title = ?, idx_description = ?, updated_at = ? WHERE id = ?', [
        derived.title,
        derived.description,
        now(),
        workspaceId,
      ])
    },
    refreshFilm: (filmId, derived) => {
      driver.run('UPDATE film SET idx_label = ?, idx_status = ?, idx_seconds = ?, idx_thumb = ?, updated_at = ? WHERE id = ?', [
        derived.label,
        derived.status,
        derived.seconds,
        derived.thumb,
        now(),
        filmId,
      ])
    },
  }
}

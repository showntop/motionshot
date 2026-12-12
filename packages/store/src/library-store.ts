// @motionshot/store — 工作区与片子:列表、权威列与派生摘要。
import { randomUUID } from 'node:crypto'
import { json, parseJson, type SqlDriver } from './driver.js'
import { stamp } from './stamp.js'
import type { LibraryStore } from './store.js'
import type { FilmRow, RenderFailure, WorkspaceRow } from './types.js'

const WORKSPACE_COLUMNS = `id, slug, created_at AS "createdAt", updated_at AS "updatedAt", idx_title AS "idxTitle", idx_description AS "idxDescription"`
const FILM_COLUMNS = `id, workspace_id AS "workspaceId", slug, variant_of AS "variantOf", review_rounds AS "reviewRounds", created_at AS "createdAt", updated_at AS "updatedAt", idx_label AS "idxLabel", idx_status AS "idxStatus", idx_seconds AS "idxSeconds", idx_thumb AS "idxThumb", idx_render_key AS "idxRenderKey", idx_render_out AS "idxRenderOut", render_failed AS "renderFailed"`

/** 库里的原样:JSON 列存文本,读出来再解析 */
interface RawFilm extends Omit<FilmRow, 'renderFailed'> {
  renderFailed: string | null
}

const toFilm = (row: RawFilm): FilmRow => ({ ...row, renderFailed: parseJson(row.renderFailed) as RenderFailure | null })

export function libraryStore(driver: SqlDriver): LibraryStore {
  const workspaceById = (id: string): WorkspaceRow => {
    const row = driver.get<WorkspaceRow>(`SELECT ${WORKSPACE_COLUMNS} FROM workspace WHERE id = ?`, [id])
    if (!row) throw new Error(`库里没有这个工作区:${id}`)
    return row
  }
  const filmById = (id: string): FilmRow => {
    const row = driver.get<RawFilm>(`SELECT ${FILM_COLUMNS} FROM film WHERE id = ?`, [id])
    if (!row) throw new Error(`库里没有这部片子:${id}`)
    return toFilm(row)
  }

  return {
    listWorkspaces: () => driver.all<WorkspaceRow>(`SELECT ${WORKSPACE_COLUMNS} FROM workspace ORDER BY slug`),
    findWorkspace: (slug) => driver.get<WorkspaceRow>(`SELECT ${WORKSPACE_COLUMNS} FROM workspace WHERE slug = ?`, [slug]) ?? null,
    listFilms: (workspaceId) => driver.all<RawFilm>(`SELECT ${FILM_COLUMNS} FROM film WHERE workspace_id = ? ORDER BY created_at, slug`, [workspaceId]).map(toFilm),
    findFilm: (workspaceId, slug) => {
      const row = driver.get<RawFilm>(`SELECT ${FILM_COLUMNS} FROM film WHERE workspace_id = ? AND slug = ?`, [workspaceId, slug])
      return row ? toFilm(row) : null
    },
    findFilmById: (filmId) => {
      const row = driver.get<RawFilm>(`SELECT ${FILM_COLUMNS} FROM film WHERE id = ?`, [filmId])
      return row ? toFilm(row) : null
    },

    createWorkspace: ({ slug, createdAt }) => {
      const id = randomUUID()
      const at = createdAt ?? stamp()
      driver.run('INSERT INTO workspace (id, slug, created_at, updated_at) VALUES (?, ?, ?, ?)', [id, slug, at, at])
      return workspaceById(id)
    },
    createFilm: ({ workspaceId, slug, variantOf, reviewRounds, createdAt }) => {
      const id = randomUUID()
      const at = createdAt ?? stamp()
      driver.run(
        'INSERT INTO film (id, workspace_id, slug, variant_of, review_rounds, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, workspaceId, slug, variantOf ?? null, reviewRounds ?? 0, at, at],
      )
      return filmById(id)
    },
    renameFilm: (filmId, slug) => {
      driver.run('UPDATE film SET slug = ?, updated_at = ? WHERE id = ?', [slug, stamp(), filmId])
      return filmById(filmId)
    },
    deleteFilm: (filmId) => {
      driver.transaction(() => {
        // 变体是独立的片子:来源没了它们还在,只是不再是谁的变体
        driver.run('UPDATE film SET variant_of = NULL WHERE variant_of = ?', [filmId])
        driver.run('DELETE FROM film WHERE id = ?', [filmId])
      })
    },
    deleteWorkspace: (workspaceId) => {
      driver.transaction(() => {
        // 别的库位置上不会有变体指向这里的片子;有也先摘掉,不让外键挡住删除
        driver.run('UPDATE film SET variant_of = NULL WHERE variant_of IN (SELECT id FROM film WHERE workspace_id = ?)', [workspaceId])
        driver.run('DELETE FROM workspace WHERE id = ?', [workspaceId])
      })
    },
    addReviewRound: (filmId) => {
      driver.run('UPDATE film SET review_rounds = review_rounds + 1, updated_at = ? WHERE id = ?', [stamp(), filmId])
      return filmById(filmId).reviewRounds
    },
    refreshWorkspace: (workspaceId, derived) => {
      driver.run('UPDATE workspace SET idx_title = ?, idx_description = ?, updated_at = ? WHERE id = ?', [
        derived.title,
        derived.description,
        stamp(),
        workspaceId,
      ])
    },
    refreshFilm: (filmId, derived) => {
      driver.run('UPDATE film SET idx_label = ?, idx_status = ?, idx_seconds = ?, idx_thumb = ?, updated_at = ? WHERE id = ?', [
        derived.label,
        derived.status,
        derived.seconds,
        derived.thumb,
        stamp(),
        filmId,
      ])
    },

    rememberRender: (filmId, { key, out }) => {
      driver.run('UPDATE film SET idx_render_key = ?, idx_render_out = ?, render_failed = NULL, updated_at = ? WHERE id = ?', [key, out, stamp(), filmId])
    },
    rememberRenderFailure: (filmId, { out, message }) => {
      const at = stamp()
      driver.run('UPDATE film SET render_failed = ?, updated_at = ? WHERE id = ?', [json({ at, out, message }), at, filmId])
    },
    forgetRender: (filmId) => {
      driver.run('UPDATE film SET idx_render_key = NULL, idx_render_out = NULL, render_failed = NULL, updated_at = ? WHERE id = ?', [stamp(), filmId])
    },
  }
}

// @motionshot/store — 导出与导入:一部片子在库里的状态行。
// 导出包 = 片子目录(含它自己的 .state/,自包含)+ 这份状态行 JSON(带 schema 版本)。
// 导入时 UUID 保持不变;与库里的行冲突时按「新建副本」处理:换新 UUID、目录名顺延,绝不覆盖已有的东西。
import { randomUUID } from 'node:crypto'
import { uniqueName } from '@motionshot/protocol'
import { decisionStore } from './decision-store.js'
import { json, type SqlDriver } from './driver.js'
import { libraryStore } from './library-store.js'
import type { AssetRow, CheckpointRow, ConversationRow, DecisionRow, FilmRow, JournalRow, OverrideRow, WorkspaceRow } from './types.js'

const CONVERSATION_COLUMNS = `id, film_id AS "filmId", workspace_id AS "workspaceId", round, status, model, agent_key AS "agentKey", batch_id AS "batchId", requests, prompt_tokens AS "promptTokens", completion_tokens AS "completionTokens", cached_tokens AS "cachedTokens", elapsed_ms AS "elapsedMs", started_at AS "startedAt", committed_at AS "committedAt", voided_at AS "voidedAt"`
const ASSET_COLUMNS = `id, film_id AS "filmId", call_key AS "callKey", ref, sha256, bytes, hits, last_used_at AS "lastUsedAt"`
const JOURNAL_COLUMNS = `id, film_id AS "filmId", conversation_id AS "conversationId", path, before_hash AS "beforeHash", after_hash AS "afterHash", at`

/** 一部片子在库里的全部状态行;片子的内容(剪辑单、页面、素材、对话分片)在导出包的 film/ 目录里 */
export interface FilmState {
  /** 导出时库的结构版本;导入到不同版本的库里会被拒绝 */
  schemaVersion: number
  workspace: Pick<WorkspaceRow, 'id' | 'slug' | 'createdAt' | 'updatedAt'>
  film: FilmRow
  checkpoints: CheckpointRow[]
  overrides: OverrideRow[]
  decisions: DecisionRow[]
  conversations: ConversationRow[]
  assets: AssetRow[]
  journal: JournalRow[]
}

export interface ImportedFilm {
  workspace: WorkspaceRow
  film: FilmRow
  /** 与库里已有的片子冲突(同 id 或同名):按副本导入 */
  copied: boolean
  /** 源目录带 state.json:门禁、手改、对话、渲染记录一起导进来;false 表示只导了内容 */
  withState: boolean
}

const schemaVersionOf = (driver: SqlDriver): number => driver.get<{ version: number }>('SELECT MAX(version) AS version FROM schema_version')?.version ?? 0
const exists = (driver: SqlDriver, table: 'workspace' | 'film' | 'conversation' | 'decision' | 'asset', id: string): boolean =>
  driver.get(`SELECT 1 AS ok FROM ${table} WHERE id = ?`, [id]) !== undefined

export function exportFilmState(driver: SqlDriver, filmId: string): FilmState {
  const library = libraryStore(driver)
  const decisions = decisionStore(driver)
  const film = library.findFilmById(filmId)
  if (!film) throw new Error(`库里没有这部片子:${filmId}`)
  const workspace = driver.get<WorkspaceRow>(`SELECT id, slug, created_at AS "createdAt", updated_at AS "updatedAt" FROM workspace WHERE id = ?`, [film.workspaceId])
  if (!workspace) throw new Error(`库里没有这个工作区:${film.workspaceId}`)
  return {
    schemaVersion: schemaVersionOf(driver),
    workspace,
    film,
    checkpoints: decisions.checkpoints(filmId),
    overrides: decisions.overrides(filmId),
    decisions: decisions.decisions({ filmId }),
    conversations: driver.all<ConversationRow>(`SELECT ${CONVERSATION_COLUMNS} FROM conversation WHERE film_id = ? ORDER BY round`, [filmId]),
    assets: driver.all<AssetRow>(`SELECT ${ASSET_COLUMNS} FROM asset WHERE film_id = ? ORDER BY call_key`, [filmId]),
    journal: driver.all<JournalRow>(`SELECT ${JOURNAL_COLUMNS} FROM journal WHERE film_id = ? ORDER BY id`, [filmId]),
  }
}

/** 把一份状态行导入库:工作区按 slug 接上(没有就建),片子与它的行尽量保持原来的 UUID */
export function importFilmState(driver: SqlDriver, state: FilmState): ImportedFilm {
  const current = schemaVersionOf(driver)
  if (state.schemaVersion !== current) {
    throw new Error(`导出包的库结构是 v${state.schemaVersion},这个库是 v${current}:用同一个版本的程序导入`)
  }
  const library = libraryStore(driver)
  return driver.transaction(() => {
    const workspaceRow = library.findWorkspace(state.workspace.slug)
    const workspaceId = workspaceRow?.id ?? (exists(driver, 'workspace', state.workspace.id) ? randomUUID() : state.workspace.id)
    if (!workspaceRow) {
      driver.run('INSERT INTO workspace (id, slug, created_at, updated_at) VALUES (?, ?, ?, ?)', [workspaceId, state.workspace.slug, state.workspace.createdAt, state.workspace.updatedAt])
    }

    const taken = new Set(library.listFilms(workspaceId).map((row) => row.slug))
    const filmId = exists(driver, 'film', state.film.id) ? randomUUID() : state.film.id
    const slug = taken.has(state.film.slug) ? uniqueName(taken, state.film.slug) : state.film.slug
    const source = state.film.variantOf !== null && exists(driver, 'film', state.film.variantOf) ? state.film.variantOf : null
    // 渲染记录跟着片子走:导出包里有成片,导入后照样认得它是哪一版渲染出来的
    driver.run(
      'INSERT INTO film (id, workspace_id, slug, variant_of, review_rounds, created_at, updated_at, idx_render_key, idx_render_out, render_failed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        filmId,
        workspaceId,
        slug,
        source,
        state.film.reviewRounds,
        state.film.createdAt,
        state.film.updatedAt,
        state.film.idxRenderKey,
        state.film.idxRenderOut,
        state.film.renderFailed === null ? null : json(state.film.renderFailed),
      ],
    )

    const conversationIds = new Map<string, string>()
    for (const row of state.conversations) {
      const id = exists(driver, 'conversation', row.id) ? randomUUID() : row.id
      conversationIds.set(row.id, id)
      driver.run(
        'INSERT INTO conversation (id, film_id, workspace_id, round, status, model, agent_key, batch_id, requests, prompt_tokens, completion_tokens, cached_tokens, elapsed_ms, started_at, committed_at, voided_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, filmId, row.round, row.status, row.model, row.agentKey ?? 'main', row.batchId ?? null, row.requests, row.promptTokens, row.completionTokens, row.cachedTokens, row.elapsedMs, row.startedAt, row.committedAt, row.voidedAt],
      )
    }
    for (const row of state.checkpoints) {
      driver.run('INSERT INTO checkpoint (film_id, stage, approved, summary, decision, at) VALUES (?, ?, ?, ?, ?, ?)', [
        filmId,
        row.stage,
        row.approved ? 1 : 0,
        row.summary,
        row.decision === null ? null : json(row.decision),
        row.at,
      ])
    }
    for (const row of state.overrides) {
      driver.run('INSERT INTO override (film_id, clip_id, field, value, updated_at) VALUES (?, ?, ?, ?, ?)', [filmId, row.clipId, row.field, json(row.value), row.updatedAt])
    }
    for (const row of state.decisions) {
      const id = exists(driver, 'decision', row.id) ? randomUUID() : row.id
      driver.run('INSERT INTO decision (id, film_id, workspace_id, conversation_id, at, payload) VALUES (?, ?, NULL, ?, ?, ?)', [
        id,
        filmId,
        row.conversationId === null ? null : (conversationIds.get(row.conversationId) ?? null),
        row.at,
        json(row.payload),
      ])
    }
    for (const row of state.assets) {
      const id = exists(driver, 'asset', row.id) ? randomUUID() : row.id
      driver.run('INSERT INTO asset (id, film_id, call_key, ref, sha256, bytes, hits, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
        id,
        filmId,
        row.callKey,
        row.ref,
        row.sha256,
        row.bytes,
        row.hits,
        row.lastUsedAt,
      ])
    }
    for (const row of state.journal) {
      const conversationId = conversationIds.get(row.conversationId)
      if (!conversationId) continue
      driver.run('INSERT INTO journal (film_id, conversation_id, path, before_hash, after_hash, at) VALUES (?, ?, ?, ?, ?, ?)', [
        filmId,
        conversationId,
        row.path,
        row.beforeHash,
        row.afterHash,
        row.at,
      ])
    }

    const workspace = library.findWorkspace(state.workspace.slug)
    const film = library.findFilmById(filmId)
    if (!workspace || !film) throw new Error('导入失败:片子或工作区没有落库')
    return { workspace, film, copied: filmId !== state.film.id || slug !== state.film.slug, withState: true }
  })
}

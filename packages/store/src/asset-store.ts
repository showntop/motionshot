// @motionshot/store — 素材与联系表索引:调用键 → 片子里的文件。内容在文件里,这里只记映射。
// 目录扫描推不出「同一句话、同一音色」这样的调用键,所以这张表是索引而不是缓存:
// 命中一次记一次(hits、last_used_at),以后要按使用情况淘汰时靠它排。
// 没有调用键的素材(按内容命名的图片)不进表:文件名本身就是它的索引。
import { randomUUID } from 'node:crypto'
import type { SqlDriver } from './driver.js'
import { stamp } from './stamp.js'
import type { AssetStore } from './store.js'
import type { AssetRow } from './types.js'

const ASSET_COLUMNS = `id, film_id AS "filmId", call_key AS "callKey", ref, sha256, bytes, hits, last_used_at AS "lastUsedAt"`

export function assetStore(driver: SqlDriver): AssetStore {
  const find = (filmId: string, callKey: string): AssetRow | null =>
    driver.get<AssetRow>(`SELECT ${ASSET_COLUMNS} FROM asset WHERE film_id = ? AND call_key = ?`, [filmId, callKey]) ?? null

  const byId = (id: string): AssetRow => {
    const row = driver.get<AssetRow>(`SELECT ${ASSET_COLUMNS} FROM asset WHERE id = ?`, [id])
    if (!row) throw new Error(`库里没有这条素材索引:${id}`)
    return row
  }

  return {
    find,

    remember: ({ filmId, callKey, ref, sha256, bytes }) =>
      driver.transaction(() => {
        const at = stamp()
        const existing = find(filmId, callKey)
        if (!existing) {
          const id = randomUUID()
          driver.run('INSERT INTO asset (id, film_id, call_key, ref, sha256, bytes, hits, last_used_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)', [
            id,
            filmId,
            callKey,
            ref,
            sha256 ?? null,
            bytes ?? null,
            at,
          ])
          return byId(id)
        }
        // 同一个调用键:产物没变只更新最后使用时间;换了产物,命中次数从头记
        const unchanged = existing.ref === ref && existing.sha256 === (sha256 ?? null) && existing.bytes === (bytes ?? null)
        if (unchanged) {
          driver.run('UPDATE asset SET last_used_at = ? WHERE id = ?', [at, existing.id])
        } else {
          driver.run('UPDATE asset SET ref = ?, sha256 = ?, bytes = ?, hits = 0, last_used_at = ? WHERE id = ?', [
            ref,
            sha256 ?? null,
            bytes ?? null,
            at,
            existing.id,
          ])
        }
        return byId(existing.id)
      }),

    touch: (id) => {
      driver.run('UPDATE asset SET hits = hits + 1, last_used_at = ? WHERE id = ?', [stamp(), id])
    },

    list: (filmId) => driver.all<AssetRow>(`SELECT ${ASSET_COLUMNS} FROM asset WHERE film_id = ? ORDER BY call_key`, [filmId]),

    forget: (id) => {
      driver.run('DELETE FROM asset WHERE id = ?', [id])
    },
  }
}

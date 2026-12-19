import { describe, expect, it } from 'vitest'
import { assetStore } from './asset-store.js'
import { libraryStore } from './library-store.js'
import { migrate } from './migrate.js'
import { filmRecord, workspaceRecord } from './record.js'
import { openSqlite } from './sqlite.js'

function setup() {
  const driver = openSqlite(':memory:')
  migrate(driver)
  const library = libraryStore(driver)
  const assets = assetStore(driver)
  const workspace = library.createWorkspace({ slug: 'brand' })
  const film = library.createFilm({ workspaceId: workspace.id, slug: 'intro' })
  const other = library.createFilm({ workspaceId: workspace.id, slug: 'teaser' })
  return { driver, library, assets, workspace, film, other }
}

describe('素材索引', () => {
  it('调用键 → 文件:同一个键只记一行,命中记次数与最后使用时间', () => {
    const { assets, film } = setup()
    expect(assets.find(film.id, 'voice:1')).toBeNull()

    const first = assets.remember({ filmId: film.id, callKey: 'voice:1', ref: 'assets/a.mp3', sha256: 'abc', bytes: 12 })
    expect(first).toMatchObject({ filmId: film.id, callKey: 'voice:1', ref: 'assets/a.mp3', sha256: 'abc', bytes: 12, hits: 0 })
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(first.lastUsedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    assets.touch(first.id)
    assets.touch(first.id)
    expect(assets.find(film.id, 'voice:1')).toMatchObject({ id: first.id, hits: 2 })

    // 再记一次同一个键、同一个产物:还是那一行,命中次数不清零
    expect(assets.remember({ filmId: film.id, callKey: 'voice:1', ref: 'assets/a.mp3', sha256: 'abc', bytes: 12 })).toMatchObject({ id: first.id, hits: 2 })
    // 换了产物:还是那一行,命中次数从头记
    expect(assets.remember({ filmId: film.id, callKey: 'voice:1', ref: 'assets/b.mp3', sha256: 'def', bytes: 20 })).toMatchObject({ id: first.id, ref: 'assets/b.mp3', hits: 0 })
    expect(assets.list(film.id)).toHaveLength(1)

    assets.forget(first.id)
    expect(assets.find(film.id, 'voice:1')).toBeNull()
  })

  it('按调用键排;别的片子看不到这部的索引;删片子跟着没', () => {
    const { library, assets, film, other } = setup()
    assets.remember({ filmId: film.id, callKey: 'shot:02:000', ref: '.state/stills/b.png' })
    assets.remember({ filmId: film.id, callKey: 'shot:01:000', ref: '.state/stills/a.png' })
    assets.remember({ filmId: other.id, callKey: 'shot:01:000', ref: '.state/stills/c.png' })
    expect(assets.list(film.id).map((row) => row.callKey)).toEqual(['shot:01:000', 'shot:02:000'])
    expect(assets.list(other.id).map((row) => row.ref)).toEqual(['.state/stills/c.png'])

    library.deleteFilm(film.id)
    expect(assets.list(film.id)).toEqual([])
  })
})

describe('记录上的素材索引与渲染记录', () => {
  it('素材索引跟着片子走:记一次、命中一次、销掉', () => {
    const { driver, film } = setup()
    const record = filmRecord(driver, film.id)
    expect(record.assets()).toEqual([])

    const row = record.rememberAsset({ callKey: 'voice:1', ref: 'assets/a.mp3', sha256: 'abc', bytes: 12 })
    expect(record.findAsset('voice:1')).toEqual(row)
    record.touchAsset(row.id)
    expect(record.findAsset('voice:1')?.hits).toBe(1)
    record.forgetAsset(row.id)
    expect(record.findAsset('voice:1')).toBeNull()
  })

  it('渲染记录:成功记下整片键与输出并清掉失败;失败记原因;作废清空', () => {
    const { driver, film } = setup()
    const record = filmRecord(driver, film.id)
    expect(record.render()).toEqual({ key: null, out: null, failed: null })

    record.rememberRender({ key: 'k1', out: 'intro.mp4' })
    expect(record.render()).toEqual({ key: 'k1', out: 'intro.mp4', failed: null })

    record.rememberRenderFailure({ out: 'intro.mp4', message: '渲染器退出码 1' })
    const failed = record.render()
    expect(failed).toMatchObject({ key: 'k1', out: 'intro.mp4', failed: { out: 'intro.mp4', message: '渲染器退出码 1' } })
    expect(failed.failed?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    // 再渲成一次:失败记录作废
    record.rememberRender({ key: 'k2', out: 'intro.mp4' })
    expect(record.render()).toEqual({ key: 'k2', out: 'intro.mp4', failed: null })

    record.forgetRender()
    expect(record.render()).toEqual({ key: null, out: null, failed: null })
  })

  it('工作区层的记录没有素材索引与渲染记录:读是空的,写报错', () => {
    const { driver, workspace } = setup()
    const record = workspaceRecord(driver, workspace.id)
    expect(record.assets()).toEqual([])
    expect(record.findAsset('voice:1')).toBeNull()
    expect(record.render()).toEqual({ key: null, out: null, failed: null })
    expect(() => record.rememberAsset({ callKey: 'voice:1', ref: 'assets/a.mp3' })).toThrow(/素材索引只属于片子/)
    expect(() => record.touchAsset('x')).toThrow(/素材索引只属于片子/)
    expect(() => record.forgetAsset('x')).toThrow(/素材索引只属于片子/)
    expect(() => record.rememberRender({ key: 'k', out: 'o' })).toThrow(/渲染记录只属于片子/)
    expect(() => record.rememberRenderFailure({ out: 'o', message: 'm' })).toThrow(/渲染记录只属于片子/)
    expect(() => record.forgetRender()).toThrow(/渲染记录只属于片子/)
  })
})

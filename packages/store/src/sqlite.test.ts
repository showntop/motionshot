import { describe, expect, it } from 'vitest'
import { json } from './driver.js'
import { openSqlite } from './sqlite.js'

const TABLE = `CREATE TABLE t (
  id TEXT PRIMARY KEY,
  n INTEGER,
  note TEXT,
  payload TEXT
)`

describe('SQLite 驱动', () => {
  it('写入、取一行、取全部;行是普通对象', () => {
    const driver = openSqlite(':memory:')
    driver.exec(TABLE)
    const written = driver.run('INSERT INTO t (id, n, note) VALUES (?, ?, ?)', ['a', 1, null])
    expect(written.changes).toBe(1)
    expect(driver.get<{ id: string; n: number; note: string | null }>('SELECT id, n, note FROM t WHERE id = ?', ['a'])).toEqual({ id: 'a', n: 1, note: null })
    expect(Object.getPrototypeOf(driver.get('SELECT id FROM t WHERE id = ?', ['a']))).toBe(Object.prototype)
    expect(driver.get('SELECT id FROM t WHERE id = ?', ['nope'])).toBeUndefined()
    expect(driver.all<{ id: string }>('SELECT id FROM t')).toEqual([{ id: 'a' }])
    driver.close()
  })

  it('JSON 列按文本落库,读回来再解析', () => {
    const driver = openSqlite(':memory:')
    driver.exec(TABLE)
    driver.run('INSERT INTO t (id, payload) VALUES (?, ?)', ['a', json({ style: '暗色科技', shots: [1, 2] })])
    expect(driver.get<{ payload: string }>('SELECT payload FROM t WHERE id = ?', ['a'])?.payload).toBe('{"style":"暗色科技","shots":[1,2]}')
    driver.close()
  })

  it('自增主键:insertId 拿得到', () => {
    const driver = openSqlite(':memory:')
    driver.exec('CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL)')
    expect(driver.run('INSERT INTO log (at) VALUES (?)', ['now']).insertId).toBe(1)
    expect(driver.run('INSERT INTO log (at) VALUES (?)', ['later']).insertId).toBe(2)
    driver.close()
  })

  it('事务:成功一起落,抛错全回滚', () => {
    const driver = openSqlite(':memory:')
    driver.exec(TABLE)
    driver.transaction(() => {
      driver.run('INSERT INTO t (id) VALUES (?)', ['a'])
      driver.run('INSERT INTO t (id) VALUES (?)', ['b'])
    })
    expect(driver.all('SELECT id FROM t')).toHaveLength(2)
    expect(() =>
      driver.transaction(() => {
        driver.run('INSERT INTO t (id) VALUES (?)', ['c'])
        throw new Error('这一轮没做成')
      }),
    ).toThrow('这一轮没做成')
    expect(driver.all<{ id: string }>('SELECT id FROM t').map((row) => row.id)).toEqual(['a', 'b'])
    // 回滚之后还能正常开事务
    driver.transaction(() => driver.run('INSERT INTO t (id) VALUES (?)', ['d']))
    expect(driver.all('SELECT id FROM t')).toHaveLength(3)
    driver.close()
  })

  it('嵌套事务复用外层:里层抛错,外层一起回滚', () => {
    const driver = openSqlite(':memory:')
    driver.exec(TABLE)
    expect(() =>
      driver.transaction(() => {
        driver.run('INSERT INTO t (id) VALUES (?)', ['a'])
        driver.transaction(() => driver.run('INSERT INTO t (id) VALUES (?)', ['b']))
        throw new Error('外层失败')
      }),
    ).toThrow('外层失败')
    expect(driver.all('SELECT id FROM t')).toEqual([])
    driver.close()
  })

  it('外键约束开着:删掉上级,下级跟着没', () => {
    const driver = openSqlite(':memory:')
    driver.exec('CREATE TABLE parent (id TEXT PRIMARY KEY)')
    driver.exec('CREATE TABLE child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parent(id) ON DELETE CASCADE)')
    driver.run('INSERT INTO parent (id) VALUES (?)', ['p'])
    driver.run('INSERT INTO child (id, parent_id) VALUES (?, ?)', ['c', 'p'])
    expect(() => driver.run('INSERT INTO child (id, parent_id) VALUES (?, ?)', ['x', 'nope'])).toThrow()
    driver.run('DELETE FROM parent WHERE id = ?', ['p'])
    expect(driver.all('SELECT id FROM child')).toEqual([])
    driver.close()
  })
})

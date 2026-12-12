import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { usageLogger } from './usage.js'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'motionshot-usage-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('token 台账', () => {
  it('每次成功请求追加一行 JSON', () => {
    const log = usageLogger(dir)
    log({ model: 'm', promptTokens: 10, completionTokens: 5, totalTokens: 15 })
    log({ model: 'm', promptTokens: 3, completionTokens: 1, totalTokens: 4 })
    const lines = readFileSync(join(dir, '.motionshot', 'usage.jsonl'), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toMatchObject({ model: 'm', promptTokens: 10, completionTokens: 5, totalTokens: 15 })
    expect(JSON.parse(lines[0]!).at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('写不进去也不抛错,不影响出片', () => {
    const file = join(dir, 'not-a-dir')
    writeFileSync(file, 'x')
    expect(() => usageLogger(file)({ model: 'm', promptTokens: 1, completionTokens: 1, totalTokens: 2 })).not.toThrow()
  })
})

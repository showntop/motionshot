import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { STATE_DIR } from '@motionshot/protocol'
import { maxSeq, readShard, readViews, roundLabel, shardFile } from './conversation.js'
import { compactShards, keepRoundsFromEnv, pruneObjects } from './retention.js'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'motionshot-retention-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const line = (seq: number, type: string, view: unknown = null): string => JSON.stringify({ v: 1, seq, at: '2026-01-01T00:00:00.000Z', type, payload: {}, view })

/** 一轮分片:用户问一句、跑一次工具、最后答一句;序号从 round * 10 起。tail 追加在最后(用来模拟写了一半的行) */
function writeRound(round: number, tail = ''): void {
  const file = shardFile(dir, round)
  mkdirSync(dirname(file), { recursive: true })
  const lines = [
    line(round * 10, 'user', { kind: 'user', text: `第 ${round} 轮的问题` }),
    line(round * 10 + 1, 'request'),
    line(round * 10 + 2, 'tool', { kind: 'tool', name: 'read_file', args: {}, ok: true, note: null, images: [] }),
    line(round * 10 + 3, 'response'),
    line(round * 10 + 4, 'done', { kind: 'agent', text: `第 ${round} 轮的答复`, status: 'done' }),
  ]
  writeFileSync(file, `${lines.join('\n')}\n${tail}`)
}

describe('分片保留策略', () => {
  it('最近几轮留着完整过程;更早的与已撤销的压成首末两行,还看得到问了什么、答了什么', () => {
    for (const round of [1, 2, 3, 4]) writeRound(round)
    // 库里活着的轮次:1、2、4(第 3 轮被撤销了)
    expect(compactShards(dir, [1, 2, 4], { keepRounds: 2 })).toEqual([1, 3])
    expect(readShard(dir, 1).map((event) => event.type)).toEqual(['user', 'done'])
    expect(readShard(dir, 3).map((event) => event.type)).toEqual(['user', 'done'])
    expect(readShard(dir, 2)).toHaveLength(5)
    expect(readShard(dir, 4)).toHaveLength(5)

    expect(roundLabel(dir, 1)).toBe('第 1 轮的问题')
    expect(readViews(dir, [1]).map((item) => item.kind)).toEqual(['user', 'agent'])
    // 序号接着往下走:每一轮的最后一行留着
    expect(maxSeq(dir)).toBe(44)
    // 已经只有两行:再压一次不动
    expect(compactShards(dir, [1, 2, 4], { keepRounds: 2 })).toEqual([])
  })

  it('崩在半路写了一半的最后一行不算:压的时候丢掉它', () => {
    writeRound(1, '{"v":1,"seq":15,"at":"2026-01-01T00:00:00.000Z","type":"too')
    expect(compactShards(dir, [2], { keepRounds: 1 })).toEqual([1])
    expect(readShard(dir, 1).map((event) => event.seq)).toEqual([10, 14])
  })

  it('保留轮数从环境变量读;没配或配错按缺省的 20 轮', () => {
    expect(keepRoundsFromEnv({})).toBe(20)
    expect(keepRoundsFromEnv({ MOTIONSHOT_CONVERSATION_KEEP_ROUNDS: '' })).toBe(20)
    expect(keepRoundsFromEnv({ MOTIONSHOT_CONVERSATION_KEEP_ROUNDS: '两轮' })).toBe(20)
    expect(keepRoundsFromEnv({ MOTIONSHOT_CONVERSATION_KEEP_ROUNDS: '0' })).toBe(20)
    expect(keepRoundsFromEnv({ MOTIONSHOT_CONVERSATION_KEEP_ROUNDS: '2.5' })).toBe(20)
    expect(keepRoundsFromEnv({ MOTIONSHOT_CONVERSATION_KEEP_ROUNDS: '3' })).toBe(3)

    for (const round of [1, 2, 3]) writeRound(round)
    process.env.MOTIONSHOT_CONVERSATION_KEEP_ROUNDS = '1'
    try {
      expect(compactShards(dir, [1, 2, 3])).toEqual([1, 2])
    } finally {
      delete process.env.MOTIONSHOT_CONVERSATION_KEEP_ROUNDS
    }
    expect(readShard(dir, 3)).toHaveLength(5)
  })

  it('没有分片目录时什么都不做', () => {
    expect(compactShards(dir, [])).toEqual([])
  })
})

describe('改前内容的保留策略', () => {
  const objects = (): string => join(dir, STATE_DIR, 'objects')

  /** 放一份改前内容,把它最后使用的时间挪到 minutesAgo 分钟前 */
  const put = (name: string, minutesAgo: number): void => {
    mkdirSync(objects(), { recursive: true })
    const file = join(objects(), name)
    writeFileSync(file, name)
    const at = new Date(Date.now() - minutesAgo * 60_000)
    utimesSync(file, at, at)
  }

  it('没人引用的删掉;还在引用的留着', () => {
    put('keep', 5)
    put('drop', 5)
    expect(pruneObjects(dir, ['keep'])).toEqual(['drop'])
    expect(readdirSync(objects()).sort()).toEqual(['keep'])
  })

  it('刚写下的先留着:另一个进程可能刚存完内容、还没记进变更集', () => {
    put('fresh', 0)
    expect(pruneObjects(dir, [])).toEqual([])
    // 给了保留窗口与现在的时间就按给的算
    expect(pruneObjects(dir, [], { graceMs: 0, now: Date.now() + 1_000 })).toEqual(['fresh'])
    expect(readdirSync(objects())).toEqual([])
  })

  it('没有 objects/ 目录时什么都不做', () => {
    expect(pruneObjects(dir, [])).toEqual([])
  })
})

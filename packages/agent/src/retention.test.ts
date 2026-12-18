import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STATE_DIR } from '@motionshot/protocol'
import { maxSeq, readShard, readViews, roundLabel, shardFile } from './conversation.js'
import { compactShards, keepLargeFromEnv, keepRoundsFromEnv, largeObjectBytesFromEnv, pruneObjects, pruneSpans, spanKeepDaysFromEnv } from './retention.js'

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

  it('正在写的轮次不压:并行写镜头时它可能比最近几轮都老', () => {
    for (const round of [1, 2, 3]) writeRound(round)
    // 第 1 轮还在写(别的写手开着),第 2、3 轮已经收工
    expect(compactShards(dir, [1, 2, 3], { keepRounds: 1, running: [1] })).toEqual([2])
    expect(readShard(dir, 1)).toHaveLength(5)
    expect(readShard(dir, 2).map((event) => event.type)).toEqual(['user', 'done'])
    expect(readShard(dir, 3)).toHaveLength(5)
  })

  it('崩在半路写了一半的最后一行不算:压的时候丢掉它', () => {
    writeRound(1, '{"v":1,"seq":15,"at":"2026-01-01T00:00:00.000Z","type":"too')
    expect(compactShards(dir, [2], { keepRounds: 1 })).toEqual([1])
    expect(readShard(dir, 1).map((event) => event.seq)).toEqual([10, 14])
  })

  it('压成首末两行时认不出的行版本原样留着并告警一次', () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      writeRound(1)
      const future = JSON.stringify({ v: 2, seq: 15, at: '2026-01-01T00:00:00.000Z', type: 'tool', payload: {}, view: null })
      appendFileSync(shardFile(dir, 1), `${future}\n`)
      expect(compactShards(dir, [2], { keepRounds: 1 })).toEqual([1])
      expect(readShard(dir, 1).map((event) => event.type)).toEqual(['user', 'done'])
      expect(readFileSync(shardFile(dir, 1), 'utf8')).toContain(future)
      expect(warn).toHaveBeenCalledTimes(1)
      // 读得懂的只剩两行了:再压一次不动,那一行还在
      expect(compactShards(dir, [2], { keepRounds: 1 })).toEqual([])
      expect(readFileSync(shardFile(dir, 1), 'utf8')).toContain(future)
    } finally {
      warn.mockRestore()
    }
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

  it('大对象只留最近几份:成片这类几百 MB 的改前副本不能每轮存一份;小文件不动', () => {
    const big = (name: string, minutesAgo: number): void => {
      mkdirSync(objects(), { recursive: true })
      const file = join(objects(), name)
      writeFileSync(file, 'x'.repeat(64))
      const at = new Date(Date.now() - minutesAgo * 60_000)
      utimesSync(file, at, at)
    }
    big('oldest', 30)
    big('middle', 20)
    big('newest', 10)
    put('small', 30)
    // 都还被变更集引用:按体积裁,留最近两份;小文件不参与
    expect(pruneObjects(dir, ['oldest', 'middle', 'newest', 'small'], { largeBytes: 32, keepLarge: 2 })).toEqual(['oldest'])
    expect(readdirSync(objects()).sort()).toEqual(['middle', 'newest', 'small'])
    expect(pruneObjects(dir, ['middle', 'newest', 'small'], { largeBytes: 32, keepLarge: 1 })).toEqual(['middle'])
    // 不按体积裁:全部留着
    expect(pruneObjects(dir, ['newest', 'small'], { largeBytes: 0 })).toEqual([])
    // 阈值与份数从环境变量读
    expect(largeObjectBytesFromEnv({})).toBe(32 * 1024 * 1024)
    expect(largeObjectBytesFromEnv({ MOTIONSHOT_OBJECT_LARGE_MB: '8' })).toBe(8 * 1024 * 1024)
    expect(keepLargeFromEnv({})).toBe(2)
    expect(keepLargeFromEnv({ MOTIONSHOT_OBJECT_KEEP_LARGE: '5' })).toBe(5)
  })
})

describe('执行 span 的保留策略', () => {
  const state = (): string => join(dir, STATE_DIR)

  /** 放一个状态文件,把它最后写的时间挪到 daysAgo 天前 */
  const put = (name: string, daysAgo: number): void => {
    mkdirSync(state(), { recursive: true })
    const file = join(state(), name)
    writeFileSync(file, '{}\n')
    const at = new Date(Date.now() - daysAgo * 86_400_000)
    utimesSync(file, at, at)
  }

  it('mtime 早于保留天数的 span 删掉(正在写的那份与归档一样算);别的状态文件不动', () => {
    put('spans.jsonl', 20)
    put('spans.1.jsonl', 20)
    put('spans.2.jsonl', 1)
    put('memory.json', 20)
    put('spans.jsonl.bak', 20)
    expect(pruneSpans(dir).sort()).toEqual(['spans.1.jsonl', 'spans.jsonl'])
    expect(readdirSync(state()).sort()).toEqual(['memory.json', 'spans.2.jsonl', 'spans.jsonl.bak'])
  })

  it('保留天数从环境变量读;没配或配错按缺省的 14 天;给了天数就按给的算', () => {
    expect(spanKeepDaysFromEnv({})).toBe(14)
    expect(spanKeepDaysFromEnv({ MOTIONSHOT_SPAN_KEEP_DAYS: '' })).toBe(14)
    expect(spanKeepDaysFromEnv({ MOTIONSHOT_SPAN_KEEP_DAYS: '两周' })).toBe(14)
    expect(spanKeepDaysFromEnv({ MOTIONSHOT_SPAN_KEEP_DAYS: '-1' })).toBe(14)
    expect(spanKeepDaysFromEnv({ MOTIONSHOT_SPAN_KEEP_DAYS: '3' })).toBe(3)
    expect(spanKeepDaysFromEnv({ MOTIONSHOT_SPAN_KEEP_DAYS: '0' })).toBe(0)

    put('spans.jsonl', 5)
    expect(pruneSpans(dir, { keepDays: 7 })).toEqual([])
    expect(pruneSpans(dir, { keepDays: 3 })).toEqual(['spans.jsonl'])
  })

  it('没有状态目录时什么都不做', () => {
    expect(pruneSpans(dir)).toEqual([])
  })
})

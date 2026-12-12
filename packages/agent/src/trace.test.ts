import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFullTrace, readPending, rebuild } from './trace.js'

let home = ''

const event = (seq: number, type: string, extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ v: 1, seq, at: '2026-01-01T00:00:00.000Z', pid: 1, round: 1, type, ...extra })}\n`

/** 写当前 trace 文件;归档另写 */
const writeTrace = (lines: string[]): void => {
  mkdirSync(join(home, '.motionshot'), { recursive: true })
  writeFileSync(join(home, '.motionshot/trace.jsonl'), lines.join(''))
}
const writeArchive = (name: string, lines: string[]): void => {
  mkdirSync(join(home, '.motionshot/trace/archive'), { recursive: true })
  writeFileSync(join(home, '.motionshot/trace/archive', name), lines.join(''))
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'motionshot-trace-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('readPending:只看 trace 尾部就能判断挂起', () => {
  it('没有 trace 文件就没有挂起', () => {
    expect(readPending(home)).toBeNull()
  })

  it('最后一条决定性事件是 pause:正等用户答复', () => {
    writeTrace([event(1, 'user', { text: '做一支片' }), event(2, 'response', { content: '好' }), event(3, 'tool', { toolCallId: 'c1', result: '{}' }), event(4, 'pause', { toolCallId: 'c2', pause: { question: '用哪种风格?' } })])
    expect(readPending(home)).toEqual({ id: 'c2', pause: { question: '用哪种风格?' } })
  })

  it('pause 之后有答复或工具回执:挂起已经结束', () => {
    writeTrace([event(1, 'pause', { toolCallId: 'c2', pause: { question: '用哪种风格?' } }), event(2, 'answer', { text: '暗色' })])
    expect(readPending(home)).toBeNull()
    writeTrace([event(1, 'pause', { toolCallId: 'c2', pause: {} }), event(2, 'tool', { toolCallId: 'c2', result: '{}' })])
    expect(readPending(home)).toBeNull()
  })

  it('注入与用量不算决定性事件:结论与全量重放一致', () => {
    const lines = [event(1, 'pause', { toolCallId: 'c1', pause: { question: '?' } }), event(2, 'inject', { message: { role: 'user', content: '提醒' } }), event(3, 'usage', { requests: 2 })]
    writeTrace(lines)
    expect(readPending(home)).toEqual(rebuild(readFullTrace(home)).pending)
    expect(readPending(home)).toEqual({ id: 'c1', pause: { question: '?' } })
  })

  it('决定性事件被超长的一行挤出尾部窗口:退回全量重放,结论不变', () => {
    // pause 之后只有一条超长的注入消息(不是决定性事件):尾部窗口里一条决定性事件都没有
    const huge = event(2, 'inject', { message: { role: 'user', content: 'x'.repeat(200_000) } })
    writeTrace([event(1, 'pause', { toolCallId: 'c9', pause: { question: '还在等' } }), huge, event(3, 'usage', { requests: 1 })])
    expect(readPending(home)).toEqual({ id: 'c9', pause: { question: '还在等' } })
    expect(readPending(home)).toEqual(rebuild(readFullTrace(home)).pending)
  })

  it('尾部窗口里最后一条决定性事件说了算,归档里的旧挂起不算', () => {
    writeArchive('round-1-to-1.jsonl', [event(1, 'pause', { toolCallId: 'old', pause: { question: '旧问题' } })])
    writeTrace([event(2, 'done', { text: '交付了' })])
    expect(readPending(home)).toBeNull()
    expect(readPending(home)).toEqual(rebuild(readFullTrace(home)).pending)
  })

  it('当前文件一条决定性事件都没有:退回全量,归档里的挂起仍然算数', () => {
    writeArchive('round-1-to-1.jsonl', [event(1, 'pause', { toolCallId: 'old', pause: { question: '旧问题' } })])
    writeTrace([event(2, 'usage', { requests: 1 })])
    expect(readPending(home)).toEqual({ id: 'old', pause: { question: '旧问题' } })
    expect(readPending(home)).toEqual(rebuild(readFullTrace(home)).pending)
  })

  it('写了一半的最后一行不影响判断', () => {
    writeTrace([event(1, 'pause', { toolCallId: 'c1', pause: { question: '?' } }), '{"v":1,"seq":2,"at":"2026'])
    expect(readPending(home)).toEqual({ id: 'c1', pause: { question: '?' } })
  })
})

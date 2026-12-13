import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationShard, maxSeq, readPending, readRounds, readShard, readUsage, readViews, rebuild, shardFile, shardRounds } from './conversation.js'

let home = ''

/** 一条分片行:seq 全片自增,这条事件的全部字段在 payload 里,给人看的那一半在 view 里 */
const line = (seq: number, type: string, payload: Record<string, unknown> = {}, view: unknown = null): string =>
  `${JSON.stringify({ v: 1, seq, at: '2026-01-01T00:00:00.000Z', type, payload: { pid: 1, ...payload }, view })}\n`

const writeShard = (round: number, lines: string[]): void => {
  mkdirSync(join(home, '.state/conversation'), { recursive: true })
  writeFileSync(shardFile(home, round), lines.join(''))
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'motionshot-conversation-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('分片:一轮一个文件', () => {
  it('目录里现存的轮次从旧到新;没有目录就是空', () => {
    expect(shardRounds(home)).toEqual([])
    writeShard(2, [line(3, 'done', { text: '第二轮' })])
    writeShard(10, [line(4, 'done', { text: '第十轮' })])
    writeShard(1, [line(1, 'user', { text: '第一轮' })])
    expect(shardRounds(home)).toEqual([1, 2, 10])
  })

  it('只读给的那几轮:撤销掉的轮次由调用方按库里的行排除,文件本身不动', () => {
    writeShard(1, [line(1, 'user', { text: '第一句' }, { kind: 'user', text: '第一句' })])
    writeShard(2, [line(2, 'user', { text: '第二句' }, { kind: 'user', text: '第二句' })])
    expect(readRounds(home, [1, 2]).map((event) => event.round)).toEqual([1, 2])
    expect(readViews(home, [1])).toMatchObject([{ kind: 'user', text: '第一句', round: 1, seq: 1 }])
    // 序号全片自增:第二轮接着第一轮往下走,新一轮不会与旧轮撞号
    expect(maxSeq(home)).toBe(2)
  })

  it('同一部片子的两个追加器共用一个序号:并行轮次不撞号(recall 按 seq 取原文)', () => {
    writeShard(1, [line(7, 'user', { text: '第一句' })])
    const first = new ConversationShard(home)
    const second = new ConversationShard(home)
    expect(first.append(2, { type: 'user', payload: { text: '写手甲' } }).seq).toBe(8)
    expect(second.append(3, { type: 'user', payload: { text: '写手乙' } }).seq).toBe(9)
    expect(first.append(2, { type: 'done', payload: {} }).seq).toBe(10)
    expect(maxSeq(home)).toBe(10)
  })

  it('写了一半的最后一行跳过:不让坏行毁掉前面全部记录', () => {
    writeShard(1, [line(1, 'user', { text: '做一支片' }), '{"v":1,"seq":2,"at":"2026'])
    expect(readShard(home, 1).map((event) => event.seq)).toEqual([1])
  })

  it('认不出的行版本不读它,但原样留着并告警一次', () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const future = JSON.stringify({ v: 2, seq: 2, at: '2026-01-01T00:00:00.000Z', type: 'done', payload: { text: '以后才有的写法' }, view: null })
      writeShard(1, [line(1, 'user', { text: '做一支片' }), `${future}\n`, line(3, 'done', { text: '好' })])
      expect(readShard(home, 1).map((event) => event.seq)).toEqual([1, 3])
      // 读一遍不该刷屏:同一个文件、同一个版本只告警一次
      expect(readShard(home, 1).map((event) => event.seq)).toEqual([1, 3])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]![0])).toContain('v=2')
      // 那一行还在文件里:读不懂不等于可以丢
      expect(readFileSync(shardFile(home, 1), 'utf8')).toContain(future)
    } finally {
      warn.mockRestore()
    }
  })

  it('追加器接着现有分片往下编号:换一轮、换个进程都不从头来', () => {
    const first = new ConversationShard(home)
    expect(first.append(1, { type: 'user', payload: { text: '第一句' } }).seq).toBe(1)
    expect(first.append(1, { type: 'done', payload: { text: '好' } }).seq).toBe(2)
    const next = new ConversationShard(home)
    expect(next.append(2, { type: 'user', payload: { text: '第二句' } }).seq).toBe(3)
    // 每一行都带着完整原文与给人看的那一半(没给 view 就是不给人看)
    const [user, done, second] = readRounds(home, [1, 2])
    expect(user).toMatchObject({ seq: 1, type: 'user', payload: { text: '第一句', pid: process.pid }, view: null })
    expect(done).toMatchObject({ seq: 2, round: 1, type: 'done', payload: { text: '好' } })
    expect(second).toMatchObject({ seq: 3, round: 2, type: 'user' })
  })

  it('每轮的用量:一轮里续跑的几段加在一起', () => {
    writeShard(1, [line(1, 'usage', { requests: 1, promptTokens: 100, completionTokens: 10, cachedTokens: 40, totalTokens: 110, elapsedMs: 5 })])
    writeShard(2, [
      line(2, 'usage', { requests: 1, promptTokens: 200, completionTokens: 20, cachedTokens: 80, totalTokens: 220, elapsedMs: 7 }),
      line(3, 'usage', { requests: 1, promptTokens: 300, completionTokens: 30, cachedTokens: 90, totalTokens: 330, elapsedMs: 9 }),
    ])
    const usage = readUsage(home, [1, 2])
    expect(usage.get(1)).toMatchObject({ requests: 1, promptTokens: 100, totalTokens: 110 })
    expect(usage.get(2)).toMatchObject({ requests: 2, promptTokens: 500, completionTokens: 50, cachedTokens: 170, totalTokens: 550, elapsedMs: 16 })
  })
})

describe('readPending:只看最后一轮的尾部就能判断挂起', () => {
  it('没有分片就没有挂起', () => {
    expect(readPending(home, [])).toBeNull()
    expect(readPending(home, [1])).toBeNull()
  })

  it('最后一条决定性事件是 pause:正等用户答复', () => {
    writeShard(1, [
      line(1, 'user', { text: '做一支片' }),
      line(2, 'response', { content: '好' }),
      line(3, 'tool', { toolCallId: 'c1', result: '{}' }),
      line(4, 'pause', { toolCallId: 'c2', pause: { question: '用哪种风格?' } }),
    ])
    expect(readPending(home, [1])).toEqual({ id: 'c2', pause: { question: '用哪种风格?' } })
  })

  it('pause 之后有答复或工具回执:挂起已经结束', () => {
    writeShard(1, [line(1, 'pause', { toolCallId: 'c2', pause: { question: '用哪种风格?' } }), line(2, 'answer', { text: '暗色' })])
    expect(readPending(home, [1])).toBeNull()
    writeShard(1, [line(1, 'pause', { toolCallId: 'c2', pause: {} }), line(2, 'tool', { toolCallId: 'c2', result: '{}' })])
    expect(readPending(home, [1])).toBeNull()
  })

  it('注入与用量不算决定性事件:结论与全量重放一致', () => {
    writeShard(1, [
      line(1, 'pause', { toolCallId: 'c1', pause: { question: '?' } }),
      line(2, 'inject', { message: { role: 'user', content: '提醒' } }),
      line(3, 'usage', { requests: 2 }),
    ])
    expect(readPending(home, [1])).toEqual(rebuild(readRounds(home, [1])).pending)
    expect(readPending(home, [1])).toEqual({ id: 'c1', pause: { question: '?' } })
  })

  it('决定性事件被超长的一行挤出尾部窗口:退回全量重放,结论不变', () => {
    // pause 之后只有一条超长的注入消息(不是决定性事件):尾部窗口里一条决定性事件都没有
    const huge = line(2, 'inject', { message: { role: 'user', content: 'x'.repeat(200_000) } })
    writeShard(1, [line(1, 'pause', { toolCallId: 'c9', pause: { question: '还在等' } }), huge, line(3, 'usage', { requests: 1 })])
    expect(readPending(home, [1])).toEqual({ id: 'c9', pause: { question: '还在等' } })
    expect(readPending(home, [1])).toEqual(rebuild(readRounds(home, [1])).pending)
  })

  it('尾部窗口里最后一条决定性事件说了算:更早的轮次里的旧挂起不算', () => {
    writeShard(1, [line(1, 'pause', { toolCallId: 'old', pause: { question: '旧问题' } })])
    writeShard(2, [line(2, 'done', { text: '交付了' })])
    expect(readPending(home, [1, 2])).toBeNull()
    expect(readPending(home, [1, 2])).toEqual(rebuild(readRounds(home, [1, 2])).pending)
  })

  it('最后一轮一条决定性事件都没有:退回全量,更早轮次里的挂起仍然算数', () => {
    writeShard(1, [line(1, 'pause', { toolCallId: 'old', pause: { question: '旧问题' } })])
    writeShard(2, [line(2, 'usage', { requests: 1 })])
    expect(readPending(home, [1, 2])).toEqual({ id: 'old', pause: { question: '旧问题' } })
    expect(readPending(home, [1, 2])).toEqual(rebuild(readRounds(home, [1, 2])).pending)
  })

  it('写了一半的最后一行不影响判断', () => {
    writeShard(1, [line(1, 'pause', { toolCallId: 'c1', pause: { question: '?' } }), '{"v":1,"seq":2,"at":"2026'])
    expect(readPending(home, [1])).toEqual({ id: 'c1', pause: { question: '?' } })
  })
})

describe('rebuild:从事件重建模型侧的对话', () => {
  it('调用与回执必须成对:中止、崩溃留下的缺口在这里补上', () => {
    writeShard(1, [
      line(1, 'user', { text: '做一支片' }),
      line(2, 'response', {
        content: null,
        toolCalls: [
          { id: 'c0', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          { id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{}' } },
        ],
      }),
      line(3, 'tool', { toolCallId: 'c0', name: 'read_file', ok: true, result: '{"ok":true}' }),
      line(4, 'done', { status: 'aborted', text: '已停下' }),
    ])
    const restored = rebuild(readRounds(home, [1]))
    expect(restored.messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual(['c0', 'c1'])
    expect(String(restored.messages.at(-1)!.content)).toContain('没有留下结果')
    expect(restored.pending).toBeNull()
  })

  it('正等答复的那次调用不补:恢复出来还是挂起', () => {
    writeShard(1, [
      line(1, 'user', { text: '做一支片' }),
      line(2, 'response', { content: null, toolCalls: [{ id: 'q', type: 'function', function: { name: 'ask_user', arguments: '{}' } }] }),
      line(3, 'pause', { toolCallId: 'q', pause: { kind: 'question', question: '用什么色调?' } }),
    ])
    const restored = rebuild(readRounds(home, [1]))
    expect(restored.pending?.id).toBe('q')
    expect(restored.messages.filter((message) => message.role === 'tool')).toHaveLength(0)
  })

  it('旧分片里图片事件夹在回执中间:重建时把回执提回调用后面,恢复出来的对话能直接发给模型', () => {
    writeShard(1, [
      line(1, 'user', { text: '做一支片' }),
      line(2, 'response', {
        content: null,
        toolCalls: [
          { id: 'c0', type: 'function', function: { name: 'render_stills', arguments: '{}' } },
          { id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{}' } },
        ],
      }),
      line(3, 'tool', { toolCallId: 'c0', name: 'render_stills', ok: true, result: '{"ok":true}', images: ['/tmp/a.png'] }),
      line(4, 'images', { step: 0, paths: ['/tmp/a.png'] }),
      line(5, 'tool', { toolCallId: 'c1', name: 'write_file', ok: true, result: '{"ok":true}' }),
    ])
    const restored = rebuild(readRounds(home, [1]))
    const assistant = restored.messages.findIndex((message) => message.role === 'assistant')
    expect(restored.messages.slice(assistant + 1, assistant + 3).map((message) => message.role)).toEqual(['tool', 'tool'])
    expect(restored.messages.slice(assistant + 1, assistant + 3).map((message) => message.tool_call_id)).toEqual(['c0', 'c1'])
    // 图片消息还在,只是排到了这批回执之后
    expect(restored.messages.some((message) => Array.isArray(message.content))).toBe(true)
  })

  it('模型请求不参与重建:存下来的压缩视图不会被当成对话', () => {
    writeShard(1, [
      line(1, 'user', { text: '做一支片' }),
      line(2, 'request', { step: 0, system: 'sha256:x', tools: [], messages: [{ role: 'tool', tool_call_id: 'c0', content: '{"ok":true,"note":"较早的回执已从对话里收起,全文在对话分片"}' }] }),
      line(3, 'response', { content: null, toolCalls: [{ id: 'c0', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }),
      line(4, 'tool', { toolCallId: 'c0', name: 'read_file', ok: true, result: '{"ok":true,"text":"真实内容"}' }),
    ])
    const restored = rebuild(readRounds(home, [1]))
    expect(restored.messages[0]).toMatchObject({ role: 'user', content: '做一支片' })
    expect(restored.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c0', content: '{"ok":true,"text":"真实内容"}' })
    expect(JSON.stringify(restored.messages)).not.toContain('已从对话里收起')
  })
})

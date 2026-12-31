import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { capabilitySummary, createCapabilities } from '@motionshot/capabilities'
import { createWorkspace, libraryRoot } from '@motionshot/protocol'
import { filmRecord, humanDecisions, libraryStore, openDatabase, openSqlite, workspaceRecord, type HumanDecisions } from '@motionshot/store'
import { Agent, compactCapabilitySummary, isApproval } from './agent.js'
import { audioSources } from './audio.js'
import { addMemory, rememberVoice } from './context.js'
import { plainUserText, readPending, readRounds, readShard, readViews, rebuild } from './conversation.js'
import { FilmWorkspace } from './film-workspace.js'
import { LLMTimeoutError, ScriptedLLM, toolCall, type LLM, type LLMMessage, type LLMRequest, type LLMUsage } from './llm.js'
import { writeMaterials } from './materials.js'
import { shotWorkerPrompt, systemPrompt } from './prompt.js'
import { executeTool, filmStageOf, resolveFilmTools, workspaceScopeTools, type ToolDefinition } from './tools/index.js'

const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
const final = (text: string): LLMMessage => ({ role: 'assistant', content: text })

let dir = ''
let workspace: FilmWorkspace
let human: HumanDecisions

/** 测试里的「用户」:这部片子在库里的记录,以及写人的决定的那条通道(内存库,不落盘) */
function filmOf(filmDir: string): { workspace: FilmWorkspace; human: HumanDecisions } {
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const ws = library.createWorkspace({ slug: 'test' })
  const film = library.createFilm({ workspaceId: ws.id, slug: 'film' })
  return { workspace: new FilmWorkspace(filmDir, filmRecord(database.driver, film.id)), human: humanDecisions(database.driver, film.id) }
}

/** 工作区层的记录:工作区目录当 home 时用(只有决策审计) */
function workspaceOf(home: string): FilmWorkspace {
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const ws = library.createWorkspace({ slug: 'test' })
  return new FilmWorkspace(home, workspaceRecord(database.driver, ws.id))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'motionshot-loop-'))
  const film = filmOf(dir)
  workspace = film.workspace
  human = film.human
  workspace.ensureFilm()
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function agent(responses: LLMMessage[], options: { events?: unknown[]; maxSteps?: number } = {}): Agent {
  return new Agent({
    llm: new ScriptedLLM(responses),
    capabilities: createCapabilities({ env: {}, fetchImpl }),
    workspace,
    human,
    ...(options.events ? { onEvent: (event) => options.events!.push(event) } : {}),
    ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
  })
}

/** 还活着的轮次:库里的行说了算 */
const aliveRounds = (): number[] =>
  workspace.record
    .rounds()
    .filter((row) => row.status !== 'voided')
    .map((row) => row.round)

/** 分镜确认的前置:执行文档有拍,且每一拍都出好了关键帧(确认会绑定文档与关键帧) */
function seedLook(): void {
  writeFileSync(join(dir, 'storyboard.md'), '## 01 · 开场 · 2s\n画面: 黑底出一行字\n短标题字: 开场\n关键帧: 1s 出字\n')
  mkdirSync(join(dir, '.state/stills'), { recursive: true })
  writeFileSync(join(dir, '.state/stills/01.png'), 'png')
  workspace.attachStill('01', '.state/stills/01.png')
}

/** 这几轮分片里的全部事件行(按轮次从旧到新) */
const shardLines = (rounds: number[] = aliveRounds()): Array<Record<string, any>> => rounds.flatMap((round) => readShard(dir, round) as unknown as Array<Record<string, any>>)

/** 手写一轮:库里先有一行,再把事件写进那一轮的分片(测试里扮演"磁盘上已有的对话") */
function seedRound(lines: Array<Record<string, unknown>>, options: { running?: boolean } = {}): number {
  const row = workspace.record.beginRound()
  if (!options.running) workspace.record.commitRound(row.id)
  mkdirSync(join(dir, '.state/conversation'), { recursive: true })
  writeFileSync(join(dir, '.state/conversation', `${String(row.round).padStart(4, '0')}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
  return row.round
}

/** 一条分片行 */
const line = (seq: number, type: string, payload: Record<string, unknown> = {}, view: unknown = null): Record<string, unknown> => ({
  v: 1,
  seq,
  at: '2026-01-01T00:00:00.000Z',
  type,
  payload: { pid: 1, ...payload },
  view,
})

const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

describe('参考图随用户消息进模型', () => {
  it('图片贴在这句话上，对话气泡仍是用户原话', async () => {
    const png = join(dir, 'ref.png')
    writeFileSync(png, TINY_PNG)
    const llm = new ScriptedLLM([final('看到了')])
    const loop = new Agent({ llm, capabilities: createCapabilities({ env: {}, fetchImpl }), workspace })
    await loop.send('照这个气质做\n\n【参考视频】.state/reference/source.mp4。用 read_video 看。', {
      displayText: '照这个气质做\n参考：cover.png',
      images: [png],
    })
    const request = llm.requests[0]!
    const user = request.messages.find((message) => message.role === 'user' && Array.isArray(message.content))
    const parts = user!.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
    expect(parts[0]).toMatchObject({ type: 'text', text: expect.stringContaining('read_video') })
    expect(parts.some((part) => part.type === 'image_url' && part.image_url!.url.startsWith('data:image/png;base64,'))).toBe(true)
    const shown = readViews(dir, aliveRounds())[0]
    expect(shown).toMatchObject({ kind: 'user', text: '照这个气质做\n参考：cover.png' })
    expect(plainUserText('照这个气质做\n\n【参考视频】.state/reference/source.mp4。用 read_video 看。')).toBe('照这个气质做')
    const again = new Agent({ llm: new ScriptedLLM([final('还在')]), capabilities: createCapabilities({ env: {}, fetchImpl }), workspace })
    const restored = again.history.find((message) => message.role === 'user' && Array.isArray(message.content))
    const restoredParts = restored!.content as Array<{ type: string; image_url?: { url: string } }>
    expect(restoredParts.some((part) => part.image_url?.url.startsWith('data:image/png;base64,'))).toBe(true)
    // 新实例从分片里读回来的也是这句:给人看的那一半跟着事件一起落盘
    const replayed = readViews(dir, aliveRounds())
    expect(replayed[0]).toMatchObject({ kind: 'user', text: '照这个气质做\n参考：cover.png' })
  })
})

describe('工具循环', () => {
  it('分片是内容的权威:请求、响应、工具与交付都完整落下,同一行带着给人看的那一半', async () => {
    const loop = agent([
      { role: 'assistant', content: null, tool_calls: [toolCall('a', 'log_decision', { category: 'c', subject: 's', choice: 'x' })] },
      final('完成'),
    ])
    await loop.send('做一个短片')
    expect(existsSync(join(dir, '.state/conversation/0001.jsonl'))).toBe(true)
    const lines = shardLines()
    expect(lines.map((event) => event.type)).toEqual(['user', 'request', 'response', 'tool', 'request', 'response', 'usage', 'done'])
    // 请求只记这次视图的规模,不存消息本体(对话从事件重建);system 按内容寻址单独存
    // 末尾恒有一条状态消息(门禁状态每步都要告诉模型),所以视图是「用户这句 + 状态」两条
    expect(lines[1]!.payload).toMatchObject({ step: 0, view: { messages: 2, folded: 0, dropped: 0, pinned: true } })
    expect(lines[1]!.payload.messages).toBeUndefined()
    expect(String(lines[1]!.payload.system)).toMatch(/^sha256:/)
    expect(existsSync(join(dir, '.state/conversation/prompts', `${String(lines[1]!.payload.system).replace('sha256:', '')}.txt`))).toBe(true)
    // 响应与工具结果都是完整的,不是摘要
    expect(lines[2]!.payload).toMatchObject({ step: 0 })
    expect((lines[2]!.payload.toolCalls as Array<Record<string, any>>)[0]).toMatchObject({ function: { name: 'log_decision' } })
    expect(lines[3]!.payload).toMatchObject({ name: 'log_decision', ok: true, step: 0 })
    expect(lines[3]!.payload.args).toMatchObject({ category: 'c', subject: 's', choice: 'x' })
    expect(lines[7]!.payload).toMatchObject({ status: 'done', text: '完成' })
    // 给人看的那一半在同一行:用户说的话、裁剪过的工具行、agent 的交付
    const items = readViews(dir, aliveRounds())
    expect(items.map((item) => item.kind)).toEqual(['user', 'tool', 'agent'])
    expect(items[0]).toMatchObject({ kind: 'user', text: '做一个短片' })
    expect(items[1]).toMatchObject({ kind: 'tool', name: 'log_decision', ok: true })
    expect(items[2]).toMatchObject({ kind: 'agent', text: '完成' })
  })

  it('模型请求失败也进分片:错误与停在哪个模型步都在', async () => {
    const failing: LLM = {
      chat: async () => {
        throw new Error('boom')
      },
    }
    const loop = new Agent({ llm: failing, capabilities: createCapabilities({ env: {}, fetchImpl }), workspace })
    await expect(loop.send('做一个短片')).rejects.toThrow('boom')
    const lines = shardLines()
    expect(lines.find((event) => event.type === 'request')!.payload).toMatchObject({ step: 0 })
    expect(lines.find((event) => event.type === 'error')!.payload).toMatchObject({ step: 0, message: expect.stringContaining('boom') })
    // 错误也留一条给人看的:刷新回来知道这一轮为什么停的,不会只剩一句「停止了」
    const views = readViews(dir, aliveRounds())
    expect(views.map((item) => item.kind)).toEqual(['user', 'error'])
    expect(views[1]).toMatchObject({ kind: 'error', message: expect.stringContaining('boom') })
    // 出错也算这一轮收了尾:库里那一行是 committed,不会一直挂在 running
    expect(workspace.record.rounds().at(-1)).toMatchObject({ round: 1, status: 'committed' })
  })

  it('重启后从分片恢复对话与挂起的问题', async () => {
    const ask = { role: 'assistant' as const, content: null, tool_calls: [toolCall('q', 'ask_user', { question: '用什么色调?' })] }
    const first = agent([ask])
    const paused = await first.send('做一个短片')
    expect(paused.status).toBe('paused')
    // 新实例 = 工作台重启 / 命令行接手
    const again = agent([final('好')])
    expect(again.history).toEqual(first.history)
    expect(again.pending?.pause.question).toBe('用什么色调?')
    expect((await again.answer('暖色')).status).toBe('done')
  })

  it('get_workspace 进对话的是摘要,分片里也不再留整份剪辑单', async () => {
    const loop = agent([
      { role: 'assistant', content: null, tool_calls: [toolCall('b', 'get_workspace', {})] },
      final('完成'),
    ])
    await loop.send('做一个短片')
    const tool = loop.history.find((message) => message.role === 'tool')
    expect(String(tool?.content)).not.toContain('"tracks"')
    expect(JSON.parse(String(tool?.content)).film).toMatchObject({ clips: 0 })
    // 工具自己就只回摘要:分片里的原文也没有整份剪辑单,recall 取回它不会带出 2.6 万字符
    const recorded = shardLines().find((event) => event.payload.name === 'get_workspace')!
    expect(String(recorded.payload.full)).not.toContain('"tracks"')
    expect(String(recorded.payload.result)).not.toContain('"tracks"')
  })

  it('工具顺序执行,结果回喂,最后给出文字答复', async () => {
    const events: unknown[] = []
    const loop = agent(
      [
        { role: 'assistant', content: null, tool_calls: [toolCall('a', 'log_decision', { category: 'c', subject: 's', choice: 'x' }), toolCall('b', 'get_workspace', {})] },
        final('完成'),
      ],
      { events },
    )
    const outcome = await loop.send('做一个短片')
    expect(outcome).toEqual({ status: 'done', text: '完成' })
    const last = (loop as unknown as { messages: LLMMessage[] }).messages
    const toolMessages = last.filter((message) => message.role === 'tool')
    expect(toolMessages.map((message) => message.tool_call_id)).toEqual(['a', 'b'])
    // 在途的两条通知也在事件流里:模型请求在途、工具开工。慢请求与长工具期间界面靠它们说清在做什么
    expect(events.map((event) => (event as { type: string }).type)).toEqual(['thinking', 'tool_start', 'tool', 'tool_start', 'tool', 'thinking', 'usage', 'done'])
    expect(workspace.decisions()).toHaveLength(2)
    // 第一次制作的那一轮也可以撤销:库里那一轮标成撤销,对话回到开工前的空片子
    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 0, kept: [] })
    loop.reload()
    expect(loop.history).toEqual([])
  })

  it('长工具报的段进度进事件流:整片重渲一小时,界面不能只有一个在涨的秒数', async () => {
    const events: Array<{ type: string }> = []
    const long: ToolDefinition = {
      name: 'render_film',
      description: '假渲染:只报进度',
      parameters: { type: 'object', properties: {} },
      readOnly: true,
      async run(_args, ctx) {
        ctx.progress?.({ done: 0, total: 4, reused: 0 })
        ctx.progress?.({ done: 3, total: 4, reused: 1 })
        return { result: { ok: true }, images: [] }
      },
    }
    const loop = new Agent({
      llm: new ScriptedLLM([{ role: 'assistant', content: null, tool_calls: [toolCall('r', 'render_film', {})] }, final('完成')]),
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      workspace,
      human,
      tools: [long],
      onEvent: (event) => events.push(event),
    })
    await loop.send('做一个短片')
    expect(events.filter((event) => event.type === 'tool_progress')).toEqual([
      { type: 'tool_progress', name: 'render_film', done: 0, total: 4, reused: 0 },
      { type: 'tool_progress', name: 'render_film', done: 3, total: 4, reused: 1 },
    ])
    // 进度夹在开工与结果之间,收尾照常
    expect(events.map((event) => event.type)).toEqual(['thinking', 'tool_start', 'tool_progress', 'tool_progress', 'tool', 'thinking', 'usage', 'done'])
  })

  it('第一次制作做到一半停下:半成品留在片子里,撤销这一轮能收回去', async () => {
    const change = { role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content: '<b>x</b>' })] } as LLMMessage
    const loop = agent([change], { maxSteps: 1 })
    const outcome = await loop.send('做一个短片')
    expect(outcome.status).toBe('max_steps')
    expect(existsSync(join(dir, 'shots/one.html'))).toBe(true)
    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 1, kept: [] })
    expect(existsSync(join(dir, 'shots/one.html'))).toBe(false)
    expect(workspace.undoLastRound()).toBeNull()
  })

  it('用户中止:做完手头的工具就停,剩下的调用不执行;改动留在片子里,下一句接着做', async () => {
    const both = {
      role: 'assistant',
      content: null,
      tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content: '<b>x</b>' }), toolCall('w2', 'write_file', { file: 'shots/two.html', content: '<b>y</b>' })],
    } as LLMMessage
    const events: unknown[] = []
    const loop = agent([both, final('做好了')], { events })
    // 第一个工具做完时叫停
    loop.options.onEvent = (event) => {
      events.push(event)
      if (event.type === 'tool') loop.abort()
    }
    const stopped = await loop.send('做一个短片')
    expect(stopped.status).toBe('aborted')
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'aborted' })
    expect(existsSync(workspace.path('shots/one.html'))).toBe(true)
    expect(existsSync(workspace.path('shots/two.html'))).toBe(false)
    // 对话是完整的:没执行的那次调用有一条说明被中止的结果,模型不会以为它做过了
    const results = loop.history.filter((message) => message.role === 'tool')
    expect(results.map((message) => message.tool_call_id)).toEqual(['w', 'w2'])
    expect(JSON.parse(String(results[1]!.content))).toEqual({ ok: false, error: '这一轮被用户中止,这次调用没有做完' })
    // 再说一句:做到一半的改动还在片子里,照常接着做完
    const next = await loop.send('继续')
    expect(next).toEqual({ status: 'done', text: '做好了' })
    expect(existsSync(workspace.path('shots/one.html'))).toBe(true)
  })

  it('用户中止:模型请求还在途时立刻停下,这一轮没有留下任何工具调用', async () => {
    const waiting: LLM = {
      chat: (request) => new Promise((_resolve, reject) => request.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })),
    }
    const events: unknown[] = []
    const loop = new Agent({ llm: waiting, capabilities: createCapabilities({ env: {}, fetchImpl }), workspace, onEvent: (event) => events.push(event) })
    const running = loop.send('做一个短片')
    loop.abort()
    expect((await running).status).toBe('aborted')
    // 只来得及说一声"模型请求在途"就停下了:没有任何工具开工,收尾是 aborted
    expect(events.map((event) => (event as { type: string }).type)).toEqual(['thinking', 'usage', 'done'])
    expect(events.at(-1)).toMatchObject({ status: 'aborted' })
    expect(loop.history.map((message) => message.role)).toEqual(['user'])
    // 停下的这一轮也收了尾:库里那一行是 committed,之后的写入不再记账
    expect(workspace.record.rounds().at(-1)).toMatchObject({ status: 'committed' })
    expect(workspace.inRound).toBe(false)
  })

  it('ask_user 挂起;答复后回喂并继续,答复记入决策日志', async () => {
    const loop = agent([
      { role: 'assistant', content: null, tool_calls: [toolCall('q1', 'ask_user', { question: '要竖屏吗?' }) ] },
      final('好,做竖屏'),
    ])
    const paused = await loop.send('做个短片')
    expect(paused.status).toBe('paused')
    expect(loop.pending?.pause.question).toBe('要竖屏吗?')
    // 挂起期间再发消息不会被悄悄吞掉
    expect((await loop.send('随便')).status).toBe('paused')
    const done = await loop.answer('竖屏')
    expect(done.text).toBe('好,做竖屏')
    expect(loop.pending).toBeNull()
    // 挂起只有分片记着:答复之后不再有等待中的问题;对话里多一条用户的答复
    expect(readPending(dir, aliveRounds())).toBeNull()
    expect(readViews(dir, aliveRounds()).map((item) => item.kind)).toContain('answer')
    expect(workspace.decisions().at(-1)?.choice).toBe('竖屏')
  })

  it('挂起时同一批里排在后面的调用没有执行:补上"没有执行",答复后每个调用都有结果', async () => {
    const loop = agent([
      {
        role: 'assistant',
        content: null,
        tool_calls: [toolCall('q1', 'ask_user', { question: '要竖屏吗?' }), toolCall('w1', 'write_file', { file: 'shots/one.html', content: '<b>1</b>' })],
      },
      final('好,做竖屏'),
    ])
    expect((await loop.send('做个短片')).status).toBe('paused')
    // 挂起的那次调用还没有结果;排在它后面的调用补上"没有执行",不能悬着
    expect(loop.history.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual(['w1'])
    expect(String(loop.history.at(-1)!.content)).toContain('没有执行')
    expect(existsSync(workspace.path('shots/one.html'))).toBe(false)
    await loop.answer('竖屏')
    const called = loop.history.flatMap((message) => (message.role === 'assistant' ? (message.tool_calls ?? []).map((call) => call.id) : []))
    const answered = loop.history.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)
    expect([...answered].sort()).toEqual([...called].sort())
  })

  it('propose_options 挂起;选定后回喂里带上选中的那一版,决策日志记下选了哪个', async () => {
    const plans = [
      { id: 'plan-a', title: '方案一', summary: '纵深扫描', recommended: true, shots: [{ title: '开场', seconds: 2 }] },
      { id: 'plan-b', title: '方案二', summary: '三点特写', shots: [{ title: '锅炉', seconds: 1.5 }, { title: '落版' }] },
    ]
    const loop = agent([
      { role: 'assistant', content: null, tool_calls: [toolCall('p1', 'propose_options', { question: '挑一个分镜版本', plans })] },
      final('好,按方案二做'),
    ])
    expect((await loop.send('做片')).status).toBe('paused')
    expect(loop.pending?.pause.kind).toBe('options')
    expect(loop.pending?.pause.plans?.map((plan) => plan.title)).toEqual(['方案一', '方案二'])
    const done = await loop.answer('方案二')
    expect(done.text).toBe('好,按方案二做')
    const fed = JSON.parse(String(loop.history.at(-2)!.content)) as { ok: boolean; answer: string; chosen?: { id: string; title: string; shots: unknown[] } }
    expect(fed.answer).toBe('方案二')
    expect(fed.chosen).toMatchObject({ id: 'plan-b', title: '方案二', shots: [{ title: '锅炉', seconds: 1.5 }, { title: '落版' }] })
    expect(workspace.decisions().at(-1)).toMatchObject({ category: 'user', choice: '方案二', reason: '选定结构:方案二' })
    // 用户选定即 treatment 的决定:主区/进度/门禁读它,不再从暂停里猜
    expect(workspace.decision('treatment')).toMatchObject({ structure: { id: 'plan-b' } })
    expect(workspace.approved('treatment')).toBe(true)
    // 再批准一次也不要把选中的那版冲掉
    human.approve('treatment', { summary: '确认' })
    expect(workspace.decision('treatment')).toMatchObject({ structure: { id: 'plan-b' } })
  })

  it('结构决定变了,之前确认过的 look/sample 作废', async () => {
    const plans = [
      { id: 'plan-a', title: '方案一', summary: '纵深扫描', shots: [{ title: '开场', seconds: 2 }] },
      { id: 'plan-b', title: '方案二', summary: '三点特写', shots: [{ title: '锅炉', seconds: 1.5 }] },
    ]
    const loop = agent([
      { role: 'assistant', content: null, tool_calls: [toolCall('p1', 'propose_options', { question: '挑一个', plans })] },
      final('按方案一做'),
    ])
    await loop.send('做片')
    await loop.answer('方案一')
    human.approve('look', { summary: '分镜确认' })
    expect(workspace.approved('look')).toBe(true)
    // 用户在提案里换了结构:合并旧决定后整份交给人的决定通道
    const previous = workspace.decision('treatment')
    human.choose(
      'treatment',
      {
        at: new Date().toISOString(),
        ...(previous?.style ? { style: previous.style } : {}),
        ...(previous?.structure ? { structure: previous.structure } : {}),
        structure: plans[1]!,
      },
      { summary: '方案二', invalidate: ['look', 'sample'] },
    )
    expect(workspace.approved('look')).toBe(false)
    expect(workspace.approved('treatment')).toBe(true)
    expect(workspace.decision('treatment')).toMatchObject({ structure: { id: 'plan-b' } })
  })

  it('门禁只能由用户批准:拒绝后未通过,批准后才通过', async () => {
    seedLook()
    const ask = { role: 'assistant', content: null, tool_calls: [toolCall('g1', 'request_approval', { stage: 'look', summary: '静帧' }) ] } as LLMMessage
    const loop = agent([ask, final('继续改'), ask, final('开渲')])
    expect((await loop.send('做片')).status).toBe('paused')
    const rejected = await loop.answer('不批准,我要改')
    expect(rejected.text).toBe('继续改')
    expect(workspace.approved('look')).toBe(false)
    expect((await loop.send('改好了')).status).toBe('paused')
    expect(loop.pending?.pause.stage).toBe('look')
    expect((await loop.answer('批准')).text).toBe('开渲')
    expect(workspace.approved('look')).toBe(true)
    expect(workspace.checkpoints().look?.summary).toBe('静帧')
  })

  it('批准的判定:纯肯定与"交给你定"算批准,带修改意见或否定不算', () => {
    const yes = ['批准', '批准,开始渲染吧', '可以', '同意。', '好的,就这样', '嗯，可以', 'OK!', '你定', '都可以', '按你的建议来,不要旁白,尽快交付']
    const no = ['', '不批准,我要改', '不可以', '同意吗?', '可以,但标题改小一点', '先不批准', '再想想', '好的 不过结尾加一行']
    for (const text of yes) expect(isApproval(text), text).toBe(true)
    for (const text of no) expect(isApproval(text), text).toBe(false)
  })

  it('"按你的建议来"也算批准:不会让模型反复请求批准', async () => {
    seedLook()
    const ask = { role: 'assistant', content: null, tool_calls: [toolCall('g2', 'request_approval', { stage: 'look', summary: '静帧' }) ] } as LLMMessage
    const loop = agent([ask, final('开渲')])
    await loop.send('做片')
    expect((await loop.answer('按你的建议来,不要旁白')).text).toBe('开渲')
    expect(workspace.approved('look')).toBe(true)
  })

  it('轮次用尽不算成功', async () => {
    const loop = agent([{ role: 'assistant', content: null, tool_calls: [toolCall('x', 'get_workspace', {})] }], { maxSteps: 1 })
    const outcome = await loop.send('做片')
    expect(outcome.status).toBe('max_steps')
  })
})

describe('工作区层的对话', () => {
  it('只给工作区层的工具;create_film 之后报出片子', async () => {
    const base = mkdtempSync(join(tmpdir(), 'motionshot-loop-ws-'))
    const root = libraryRoot(base)
    try {
      createWorkspace(root, 'brand', { title: '品牌' })
      const wsDir = join(root, 'brand')
      const ws = workspaceOf(wsDir)
      const events: unknown[] = []
      const loop = new Agent({
        llm: new ScriptedLLM([
          { role: 'assistant', content: null, tool_calls: [toolCall('a', 'create_film', { brief: '做一支 20 秒预告' })] },
          final('片子开好了,到那边接着做'),
        ]),
        capabilities: createCapabilities({ env: {}, fetchImpl }),
        workspace: ws,
        scope: 'workspace',
        tools: workspaceScopeTools,
        onEvent: (event) => events.push(event),
      })
      const outcome = await loop.send('做一支 20 秒预告')
      expect(outcome).toEqual({ status: 'done', text: '片子开好了,到那边接着做' })
      expect(existsSync(join(wsDir, 'film', 'film.html'))).toBe(true)
      expect(events).toContainEqual({ type: 'film', film: 'film' })
      // 对话落在工作区目录,不在任何片子里
      expect(existsSync(join(wsDir, '.state/conversation/0001.jsonl'))).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('托管', () => {
  const autoAgent = (responses: LLMMessage[], events: unknown[] = []): Agent =>
    new Agent({
      llm: new ScriptedLLM(responses),
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      workspace,
      human,
      autopilot: true,
      onEvent: (event) => events.push(event),
    })

  it('门禁自动批准:这一轮不停下来,检查点写上,决策日志写明是托管批的', async () => {
    seedLook()
    const events: unknown[] = []
    const loop = autoAgent(
      [
        { role: 'assistant', content: null, tool_calls: [toolCall('a', 'request_approval', { stage: 'look', summary: '分镜与关键帧好了' })] },
        final('做完了'),
      ],
      events,
    )
    const outcome = await loop.send('做一个短片')
    // 不返回 paused:整轮自己跑完
    expect(outcome).toEqual({ status: 'done', text: '做完了' })
    expect(loop.pending).toBeNull()
    expect(workspace.approved('look')).toBe(true)
    expect(events).toContainEqual({ type: 'auto', pause: expect.objectContaining({ kind: 'approval', stage: 'look' }), text: '可以', choice: 'approve' })
    // 留痕:批准是托管替用户给的,不是用户点的
    const approval = workspace.decisions().find((decision) => decision.category === 'approval')
    expect(approval).toMatchObject({ subject: 'look', choice: '托管自动批准', auto: true })
    // 模型看到的工具结果也说明了这一点
    const result = JSON.parse(String(loop.history.filter((message) => message.role === 'tool').at(-1)!.content)) as Record<string, unknown>
    expect(result).toMatchObject({ ok: true, approved: true, stage: 'look' })
    expect(String(result.note)).toContain('托管自动批准')
  })

  it('候选方案自动挑推荐的那一版,并记成 treatment 的决定', async () => {
    const loop = autoAgent([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          toolCall('o', 'propose_options', {
            question: '挑一个风格',
            kind: 'style',
            styles: [
              { id: 'style-a', name: '暗色', palette: ['#000000', '#ffffff'], type: { display: 'A', body: 'B' }, motion: '慢' },
              { id: 'style-b', name: '纸面', palette: ['#ffffff', '#000000'], type: { display: 'A', body: 'B' }, motion: '快', recommended: true },
            ],
          }),
        ],
      },
      final('按纸面做完了'),
    ])
    expect((await loop.send('做一个短片')).status).toBe('done')
    expect(workspace.decision('treatment')?.style).toMatchObject({ id: 'style-b', name: '纸面' })
    const picked = workspace.decisions().find((decision) => decision.category === 'user' && decision.auto === true)
    expect(picked?.reason).toContain('托管自动选定风格:纸面')
  })

  it('提问自动回「按你的判断来」,并提醒模型不要编事实', async () => {
    const loop = autoAgent([
      { role: 'assistant', content: null, tool_calls: [toolCall('q', 'ask_user', { question: '用什么色调?' })] },
      final('做完了'),
    ])
    expect((await loop.send('做一个短片')).status).toBe('done')
    const result = JSON.parse(String(loop.history.filter((message) => message.role === 'tool').at(-1)!.content)) as Record<string, unknown>
    expect(result).toMatchObject({ ok: true, answer: '按你的判断来,事实只用策划里给的' })
    expect(String(result.note)).toContain('不要编')
  })

  it('托管时分片里仍然成对落下 pause 与 answer:重启后不会误判成还在等答复', async () => {
    const loop = autoAgent([
      { role: 'assistant', content: null, tool_calls: [toolCall('a', 'request_approval', { stage: 'treatment', summary: '风格定了' })] },
      final('做完了'),
    ])
    await loop.send('做一个短片')
    const lines = shardLines()
    expect(lines.find((event) => event.type === 'pause')!.payload).toMatchObject({ toolCallId: 'a' })
    expect(lines.find((event) => event.type === 'answer')!.payload).toMatchObject({ text: '可以', choice: 'approve', auto: true })
    // 新实例接手:没有挂起的问题,历史是完整的
    const again = agent([final('好')])
    expect(again.pending).toBeNull()
    expect(again.history.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
  })

  it('托管连续答复有上限:超过就停下来交回用户,不会无限自己批准下去', async () => {
    seedLook()
    const ask = (id: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'request_approval', { stage: 'look', summary: '再确认一次' })] })
    const responses = Array.from({ length: 20 }, (_, index) => ask(`a${index}`))
    const loop = autoAgent(responses)
    const outcome = await loop.send('做一个短片')
    expect(outcome.status).toBe('paused')
    expect(String(outcome.text)).toContain('托管已经替你答了 12 次')
    expect(loop.pending?.pause).toMatchObject({ kind: 'approval', stage: 'look' })
  })

  it('关掉托管就回到手动:每个挂起都停下来等用户', async () => {
    seedLook()
    const loop = autoAgent([
      { role: 'assistant', content: null, tool_calls: [toolCall('a', 'request_approval', { stage: 'look', summary: '分镜好了' })] },
      final('做完了'),
    ])
    loop.setAutopilot(false)
    expect(loop.onAutopilot).toBe(false)
    const outcome = await loop.send('做一个短片')
    expect(outcome.status).toBe('paused')
    expect(workspace.approved('look')).toBe(false)
    expect(loop.pending?.pause).toMatchObject({ kind: 'approval', stage: 'look' })
  })
})

describe('护栏:重复调用、参数错误、停滞与预算', () => {
  it('同一个工具 + 完全相同的参数:第 2 次提醒,第 3 次在执行之前就拦下', async () => {
    const call = (id: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'log_decision', { category: 'c', subject: 's', choice: 'x' })] })
    const loop = agent([call('a'), call('b'), call('c'), final('完成')])
    await loop.send('做一个短片')
    const results = loop.history.filter((message) => message.role === 'tool').map((message) => JSON.parse(String(message.content)) as Record<string, unknown>)
    expect(results).toHaveLength(3)
    expect(results[0]!.ok).toBe(true)
    expect(String(results[1]!.note)).toContain('发过')
    expect(results[2]).toMatchObject({ ok: false, code: 'repeated_call' })
    // 副作用只发生两次:第三次没有执行
    expect(workspace.decisions().filter((decision) => decision.category === 'c')).toHaveLength(2)
  })

  it('两次同参数调用之间片子变过:不算重复,照常执行', async () => {
    const same = (id: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'write_file', { file: 'treatment.md', content: '同一份内容' })] })
    const other = (id: string): LLMMessage => ({
      role: 'assistant',
      content: null,
      tool_calls: [toolCall(id, 'write_file', { file: 'assets/kit.js', content: `window.K = '${id}';`, credit: { source: '自制', license: '项目自有' } })],
    })
    const loop = agent([same('a'), other('b'), same('c'), same('d'), final('完成')])
    await loop.send('做一个短片')
    const results = loop.history.filter((message) => message.role === 'tool').map((message) => JSON.parse(String(message.content)) as Record<string, unknown>)
    expect(results).toHaveLength(4)
    // 中间改过 assets/kit.js:同一个 write_file 的结果本来就会不同,不该被当成重复
    expect(results[2]!.ok).toBe(true)
    expect(results[2]!.note).toBeUndefined()
    // 紧接着再发一次、片子没变:回到第 2 次提醒
    expect(results[3]!.ok).toBe(true)
    expect(String(results[3]!.note)).toContain('发过')
  })

  it('只读工具重读不拦:结果没变只如实提醒,结果变了连提醒都没有', async () => {
    const read = (id: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'read_file', { file: 'treatment.md' })] })
    const write = (id: string, content: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'write_file', { file: 'treatment.md', content })] })
    const loop = agent([write('w1', '第一版'), read('r1'), read('r2'), read('r3'), write('w2', '第二版'), read('r4'), final('完成')])
    await loop.send('做一个短片')
    const results = loop.history.filter((message) => message.role === 'tool').map((message) => JSON.parse(String(message.content)) as Record<string, unknown>)
    const [w1, r1, r2, r3, w2, r4] = results
    expect(w1!.ok).toBe(true)
    // 同一个读连发三次:一次都没被拦(只读没有副作用,拦它只会逼模型换假参数)
    for (const row of [r1, r2, r3]) expect(row!.ok).toBe(true)
    // 第一次读没有提醒;读到的东西和上一次一模一样时才如实说
    expect(r1!.note).toBeUndefined()
    expect(String(r2!.note)).toContain('一模一样')
    expect(String(r3!.note)).toContain('一模一样')
    // 文件变了:同一个参数读回来是新内容,不该被当成白读
    expect(w2!.ok).toBe(true)
    expect(r4!.ok).toBe(true)
    expect(String(r4!.text)).toBe('第二版')
    expect(r4!.note).toBeUndefined()
  })

  it('参数不合法:回执带 code 与 retry_hint;连续三次后这个工具这一轮被熔断', async () => {
    const bad = (id: string, args: unknown): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'read_file', args)] })
    const loop = agent([bad('a', {}), bad('b', { file: 1 }), bad('c', { file: 'x', bogus: 1 }), bad('d', { file: 'assets/ok.js' }), final('完成')])
    await loop.send('做一个短片')
    const results = loop.history.filter((message) => message.role === 'tool').map((message) => JSON.parse(String(message.content)) as Record<string, unknown>)
    expect(results[0]).toMatchObject({ ok: false, code: 'invalid_args' })
    expect(String(results[0]!.retry_hint)).toContain('read_file')
    expect(results[1]).toMatchObject({ ok: false, code: 'invalid_args' })
    expect(results[2]).toMatchObject({ ok: false, code: 'invalid_args' })
    // 第四次参数合法也不再执行:这一轮已经熔断
    expect(results[3]).toMatchObject({ ok: false, code: 'tool_blocked' })
  })

  it('停滞:连续多步片子没有变化,先提醒再多就停下来交回用户', async () => {
    const probe = (index: number): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(`p${index}`, 'read_file', { file: `assets/missing-${index}.js` })] })
    const loop = agent(Array.from({ length: 60 }, (_, index) => probe(index)))
    const outcome = await loop.send('做一个短片')
    expect(outcome.status).toBe('max_steps')
    expect(outcome.text).toContain('没有变化')
  })

  it('写 assets/ 下的绘图库算推进:不会被停滞熔断当成原地踏步', async () => {
    // 画面代码整套放在 assets/ 里(scenes.js、base.js、base.css):每步都改它,片子确实在往前走
    const paint = (index: number): LLMMessage => ({
      role: 'assistant',
      content: null,
      tool_calls: [toolCall(`w${index}`, 'write_file', { file: 'assets/scenes.js', content: `window.SCENES = { v: ${index} };\n`, credit: { source: '自制', license: '项目自有' } })],
    })
    // 超过 STALL_STOP_STEPS(40) 就够证明:指纹认得这次写入的话,一步都不会被判成原地踏步
    const loop = agent(Array.from({ length: 42 }, (_, index) => paint(index)), { maxSteps: 42 })
    const outcome = await loop.send('做一个短片')
    expect(outcome.status).toBe('max_steps')
    expect(outcome.text).not.toContain('没有变化')
    // 每步写入都要校验整份片子,42 步在并发跑全量时偶尔超过默认 5 秒
  }, 20_000)

  it('可观测性:中止的轮次也把根 span 收掉;失败的工具与请求都带可聚合的错误码与流进度', async () => {
    const spansOf = (): Array<Record<string, any>> => readFileSync(join(dir, '.state/spans.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)

    // 1) 中止:根 span 要落盘,这条 trace 才拼得起来
    const both = {
      role: 'assistant',
      content: null,
      tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content: '<b>x</b>' }), toolCall('w2', 'write_file', { file: 'shots/two.html', content: '<b>y</b>' })],
    } as LLMMessage
    const loop = agent([both, final('做好了')])
    loop.options.onEvent = (event) => {
      if (event.type === 'tool') loop.abort()
    }
    expect((await loop.send('做一个短片')).status).toBe('aborted')
    const aborted = spansOf()
    const root = aborted.find((span) => span.name === 'invoke_agent')
    expect(root?.attributes['motionshot.stop_reason']).toBe('aborted')
    const ids = new Set(aborted.map((span) => span.span_id))
    expect(aborted.filter((span) => span.parent_span_id).every((span) => ids.has(span.parent_span_id))).toBe(true)

    // 2) 工具失败没有 code 的也要记一个:不然 span 里只剩一句人话,统计不了哪类失败最多
    const guarded = agent([{ role: 'assistant', content: null, tool_calls: [toolCall('g', 'write_file', { file: 'film.html', content: 'x' })] }, final('完成')])
    await guarded.send('写剪辑单')
    const failedTool = spansOf().find((span) => span.name === 'execute_tool' && span.attributes['gen_ai.tool.name'] === 'write_file' && span.status.code === 'ERROR')
    expect(failedTool?.attributes['motionshot.tool.error_code']).toBe('tool_error')

    // 3) 请求失败要带流进度:一个字节都没收到(卡死)和收到一半断掉(太慢)是两回事
    const failing: LLM = {
      chat: async () => {
        throw new Error('LLM 请求超时(600000ms)')
      },
      lastStream: { headerMs: 0, elapsedMs: 600_000, bytes: 0, frames: 0, maxIdleMs: 0, thinkingChars: 0, chars: 0, outcome: 'done', continuations: 0 },
    }
    const broken = new Agent({ llm: failing, capabilities: createCapabilities({ env: {}, fetchImpl }), workspace, human })
    await expect(broken.send('做一个短片')).rejects.toThrow('超时')
    const chat = spansOf().filter((span) => span.name === 'chat').at(-1)
    expect(chat?.status.code).toBe('ERROR')
    expect(chat?.attributes['motionshot.stream.outcome']).toBe('failed')
    expect(chat?.attributes['motionshot.stream.bytes']).toBe(0)
    // 思考与可见输出分开落盘:一步花了多少、其中多少没变成内容,直接看这两个数
    expect(chat?.attributes['motionshot.stream.thinking_chars']).toBe(0)
    expect(chat?.attributes['motionshot.stream.chars']).toBe(0)

    // 4) 一次失败只记一条:循环里记过的那条带 step 与流进度,兜底不再重复
    const errors = shardLines().filter((event) => event.type === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]!.payload.step).toBe(0)
    expect(errors[0]!.view).toMatchObject({ kind: 'error' })
    // 流进度原样进分片:思考与可见输出也在里面,事后不用靠 token 反推
    expect(errors[0]!.payload.stream).toMatchObject({ thinkingChars: 0, chars: 0 })
  })

  it('分片带结构化字段(sig / repeat / resultSig / chars),span 单独落盘且不带正文', async () => {
    const loop = agent([
      { role: 'assistant', content: null, tool_calls: [toolCall('a', 'log_decision', { category: 'c', subject: 's', choice: 'x' })] },
      final('完成'),
    ])
    await loop.send('做一个短片')
    const lines = shardLines()
    const tool = lines.find((event) => event.type === 'tool')!.payload
    expect(tool.sig).toMatch(/^[0-9a-f]{16}$/)
    expect(tool.repeat).toBe(1)
    expect(tool.resultSig).toMatch(/^[0-9a-f]{16}$/)
    expect(typeof lines.find((event) => event.type === 'request')!.payload.view.chars).toBe('number')

    const spans = readFileSync(join(dir, '.state/spans.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    expect(spans.map((span) => span.name)).toEqual(expect.arrayContaining(['invoke_agent', 'chat', 'execute_tool']))
    expect(spans.find((span) => span.name === 'execute_tool')!.attributes['gen_ai.tool.name']).toBe('log_decision')
    // 内容不进 span:提示、回复、回执正文都不写
    expect(JSON.stringify(spans)).not.toContain('做一个短片')
  })
})

describe('轮次:库里的行是状态的权威', () => {
  it('一轮一行,编号接在最后一轮后面;撤销掉的轮次不复用编号,分片文件留着', async () => {
    const loop = agent([final('第一轮'), final('第二轮'), final('第三轮')])
    await loop.send('第一句')
    await loop.send('第二句')
    expect(workspace.record.rounds().map((row) => [row.round, row.status])).toEqual([
      [1, 'committed'],
      [2, 'committed'],
    ])
    // 撤销最后一轮:库里那一行标成撤销,分片文件不动;对话按库里的行重读
    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [2], restored: 0, kept: [] })
    loop.reload()
    expect(workspace.record.rounds().map((row) => row.status)).toEqual(['committed', 'voided'])
    expect(existsSync(join(dir, '.state/conversation/0002.jsonl'))).toBe(true)
    expect(loop.history.map((message) => message.content)).toEqual(['第一句', '第一轮'])
    // 再发一轮:编号接着往下走,新一轮不会与被撤销的那一轮撞号
    await loop.send('第三句')
    expect(workspace.record.rounds().map((row) => [row.round, row.status])).toEqual([
      [1, 'committed'],
      [2, 'voided'],
      [3, 'committed'],
    ])
    expect(existsSync(join(dir, '.state/conversation/0003.jsonl'))).toBe(true)
    // 序号全片自增:第三轮接着前两轮往下走
    expect(readShard(dir, 3)[0]!.seq).toBeGreaterThan(readShard(dir, 2).at(-1)!.seq)
  })

  it('重开对话:所有轮次标成撤销,历史清空;片子文件与状态不动', async () => {
    const loop = agent([final('第一轮'), final('第二轮')])
    await loop.send('第一句')
    await loop.send('第二句')
    expect(loop.hasHistory).toBe(true)
    loop.reset()
    expect(loop.history).toEqual([])
    expect(loop.pending).toBeNull()
    expect(workspace.record.rounds().every((row) => row.status === 'voided')).toBe(true)
    // 分片留着:撤销只改状态,内容不去碰它
    expect(existsSync(join(dir, '.state/conversation/0001.jsonl'))).toBe(true)
    expect(existsSync(join(dir, '.state/conversation/0002.jsonl'))).toBe(true)
  })

  it('并行写手各开各的轮:互不进对方的对话,也不替对方收尾或作废', async () => {
    // 主对话跑完一轮;两个写手各开一轮(同一批)
    const main = agent([final('第一轮')])
    await main.send('做一支片')
    const worker = (key: string, reply: string): Agent =>
      new Agent({
        llm: new ScriptedLLM([final(reply)]),
        capabilities: createCapabilities({ env: {}, fetchImpl }),
        workspace,
        agentKey: key,
        batchId: 'b1',
      })
    const first = worker('shots:b1:1', '写手一写完了')
    const second = worker('shots:b1:2', '写手二写完了')
    // 写手是干净的上下文:主对话不在里面
    expect(first.history).toEqual([])
    await first.send('写 shots/01.html')
    await second.send('写 shots/02.html')

    expect(workspace.record.rounds().map((row) => [row.round, row.agentKey, row.batchId, row.status])).toEqual([
      [1, 'main', null, 'committed'],
      [2, 'shots:b1:1', 'b1', 'committed'],
      [3, 'shots:b1:2', 'b1', 'committed'],
    ])
    // 各自的对话只有自己那一轮
    expect(first.history.map((message) => message.content)).toEqual(['写 shots/01.html', '写手一写完了'])
    expect(second.history.map((message) => message.content)).toEqual(['写 shots/02.html', '写手二写完了'])
    // 写手重开对话只作废自己那一轮:别的写手与主对话原样
    first.reset()
    expect(workspace.record.rounds().map((row) => [row.round, row.status])).toEqual([
      [1, 'committed'],
      [2, 'voided'],
      [3, 'committed'],
    ])
    // 写手还没收工的一轮,别的写手重读对话时不会替它收尾
    const third = worker('shots:b1:3', '写手三写完了')
    workspace.record.beginRound({ agentKey: 'shots:b1:4', batchId: 'b1' })
    second.reload()
    expect(workspace.record.rounds().filter((row) => row.agentKey === 'shots:b1:4')[0]?.status).toBe('running')
    expect(second.history.map((message) => message.content)).toEqual(['写 shots/02.html', '写手二写完了'])
    await third.send('写 shots/03.html')
    // 序号全片自增:并行的几轮不撞号(recall 按 seq 取原文)
    const seqs = workspace.record
      .rounds()
      .flatMap((row) => readShard(dir, row.round).map((event) => event.seq))
    expect(new Set(seqs).size).toBe(seqs.length)
  })

  it('上一轮停在半路(进程崩过):重启后由分片补上状态,用量从分片重算', () => {
    const round = seedRound(
      [
        line(1, 'user', { text: '做一个短片' }),
        line(2, 'response', { content: '做好了', toolCalls: [] }),
        line(3, 'usage', { requests: 2, promptTokens: 2200, completionTokens: 150, cachedTokens: 1700, totalTokens: 2350, elapsedMs: 12 }),
        line(4, 'done', { status: 'done', text: '做好了' }),
      ],
      { running: true },
    )
    expect(workspace.record.rounds().at(-1)).toMatchObject({ round, status: 'running' })
    const loop = agent([final('继续')])
    expect(loop.history.map((message) => message.content)).toEqual(['做一个短片', '做好了'])
    expect(workspace.record.rounds().at(-1)).toMatchObject({ status: 'committed', requests: 2, promptTokens: 2200, completionTokens: 150, cachedTokens: 1700, elapsedMs: 12 })
    // 没在等答复:这一轮已经收尾,下一句会另开一轮
    expect(loop.currentRound).toBe(round)
    expect(loop.pending).toBeNull()
  })

  it('停在挂起的那一轮重启后接着答:答复属于同一次问答,不另开一轮', async () => {
    const ask = { role: 'assistant' as const, content: null, tool_calls: [toolCall('q', 'ask_user', { question: '用什么色调?' })] }
    const first = agent([ask])
    expect((await first.send('做一个短片')).status).toBe('paused')
    expect(workspace.record.rounds().map((row) => [row.round, row.status])).toEqual([[1, 'running']])
    // 进程重启:那一行还停在 running,挂起的问题从分片里找回来
    const again = agent([final('好')])
    expect(again.pending?.pause.question).toBe('用什么色调?')
    expect((await again.answer('暖色')).status).toBe('done')
    expect(workspace.record.rounds().map((row) => [row.round, row.status])).toEqual([[1, 'committed']])
  })
})

describe('对话从事件流重建:恢复不丢消息', () => {
  it('重启后拿回完整对话:用户消息、每一步的调用与回执都在,不被压缩视图覆盖', async () => {
    const steps: LLMMessage[] = []
    for (let index = 0; index < 6; index++) {
      steps.push({ role: 'assistant', content: null, tool_calls: [toolCall(`c${index}`, 'write_file', { file: `shots/p${index}.html`, content: `<b>${index}</b>` })] })
    }
    steps.push(final('做好了'))
    const first = agent(steps)
    await first.send('做一个短片')
    const before = first.history
    // 新实例 = 工作台重启 / 命令行接手:从分片重建
    const again = agent([final('继续')])
    expect(again.history).toEqual(before)
    expect(again.history[0]).toMatchObject({ role: 'user', content: '做一个短片' })
    expect(again.history.filter((message) => message.role === 'tool')).toHaveLength(6)
  })

  it('系统注入的消息也进分片:纠偏、返修提醒与挂起的结算结果恢复后还在', async () => {
    const ask = { role: 'assistant' as const, content: null, tool_calls: [toolCall('q', 'ask_user', { question: '用什么色调?' })] }
    const first = agent([ask])
    expect((await first.send('做一个短片')).status).toBe('paused')
    const again = agent([final('好')])
    expect((await again.answer('暖色')).status).toBe('done')
    const again2 = agent([final('好')])
    // 挂起的结算结果是一条注入的 tool 消息:恢复后还在,模型不会以为那次调用没结果
    expect(again2.history.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual(['q'])
  })

  it('工具产出的图片也进分片:重启后模型侧还看得到那一步的图,文件没了就整条丢掉', async () => {
    const png = join(dir, 'shot.png')
    writeFileSync(png, Buffer.from('89504e470d0a1a0a', 'hex'))
    const round = seedRound([
      line(1, 'user', { text: '做一个短片' }),
      line(2, 'response', { content: null, toolCalls: [{ id: 'c0', type: 'function', function: { name: 'render_stills', arguments: '{}' } }] }),
      line(3, 'tool', { toolCallId: 'c0', name: 'render_stills', ok: true, result: '{"ok":true}', images: [png] }),
      line(4, 'images', { step: 0, paths: [png] }),
    ])
    // 分片只记路径,不记 base64:事件流不会因为几张图放大几十倍
    expect(readFileSync(join(dir, '.state/conversation', `${String(round).padStart(4, '0')}.jsonl`), 'utf8')).not.toContain('base64')
    const again = agent([final('继续')])
    const image = again.history.at(-1)!
    expect(image.role).toBe('user')
    const parts = image.content as Array<{ type: string; image_url?: { url: string } }>
    expect(parts[0]).toMatchObject({ type: 'text' })
    expect(parts[1]!.image_url!.url.startsWith('data:image/png;base64,')).toBe(true)
    // 图不在了(草稿已合并、文件被删):整条丢掉,不留一句"上一步产出了图片"骗模型
    rmSync(png)
    const gone = agent([final('继续')])
    expect(gone.history.some((message) => Array.isArray(message.content))).toBe(false)
  })
})

describe('每轮用量与耗时', () => {
  it('收尾前发一次用量:多次请求相加,含缓存命中与耗时,并写进分片与库', async () => {
    // 两种网关口径的前缀缓存:OpenAI 兼容回 cached_tokens,Anthropic 回 cache_read_input_tokens
    const usages: LLMUsage[] = [
      { model: 'm', promptTokens: 1000, completionTokens: 100, totalTokens: 1100, cachedTokens: 800 },
      { model: 'm', promptTokens: 1200, completionTokens: 50, totalTokens: 1250, cacheReadTokens: 900 },
    ]
    let calls = 0
    let last: LLMUsage | undefined
    const llm: LLM = {
      get lastUsage() {
        return last
      },
      chat: async () => {
        const reply = calls++ === 0 ? { role: 'assistant' as const, content: null, tool_calls: [toolCall('a', 'log_decision', { category: 'c', subject: 's', choice: 'x' })] } : final('完成')
        last = usages[Math.min(calls - 1, usages.length - 1)]
        return reply
      },
    }
    const events: Array<{ type: string; usage?: { requests: number; promptTokens: number; completionTokens: number; cachedTokens: number; totalTokens: number; elapsedMs: number } }> = []
    const loop = new Agent({ llm, capabilities: createCapabilities({ env: {}, fetchImpl }), workspace, onEvent: (event) => events.push(event as never) })
    await loop.send('做一个短片')
    const usage = events.find((event) => event.type === 'usage')
    expect(usage?.usage).toMatchObject({ requests: 2, promptTokens: 2200, completionTokens: 150, cachedTokens: 1700, totalTokens: 2350 })
    expect(usage!.usage!.elapsedMs).toBeGreaterThanOrEqual(0)
    // 用量先于 done 到:界面才能把它接在这一轮最后一段话后面
    expect(events.findIndex((event) => event.type === 'usage')).toBeLessThan(events.findIndex((event) => event.type === 'done'))
    // 分片里也留一条:这一轮花掉多少跟着对话走
    expect(shardLines().find((event) => event.type === 'usage')!.payload).toMatchObject({ requests: 2, totalTokens: 2350, cachedTokens: 1700 })
    // 库里那一行是权威:工作台按轮取用量读它,重启后也在
    expect(workspace.record.rounds().at(-1)).toMatchObject({ status: 'committed', requests: 2, promptTokens: 2200, completionTokens: 150, cachedTokens: 1700 })
  })

  it('接口没回 usage 也不炸:用量记成 0,一轮只发一次', async () => {
    const events: Array<{ type: string; usage?: { requests: number; totalTokens: number } }> = []
    const loop = agent([final('完成')], { events })
    await loop.send('做一个短片')
    expect(events.filter((event) => event.type === 'usage')).toHaveLength(1)
    expect(events.find((event) => event.type === 'usage')?.usage).toMatchObject({ requests: 0, totalTokens: 0 })
  })
})

describe('一步里的调用上限与请求超时', () => {
  it('一步超过 8 个调用:超出的当场回执,不留下悬空的 tool_call', async () => {
    const calls = Array.from({ length: 10 }, (_, i) => toolCall(`c${i}`, 'log_decision', { category: 'c', subject: `s${i}`, choice: 'x' }))
    const loop = agent([{ role: 'assistant', content: null, tool_calls: calls }, final('完成')])
    await loop.send('做一个短片')
    const lines = shardLines()
    // 只执行了前 8 个
    expect(lines.filter((event) => event.type === 'tool')).toHaveLength(8)
    // 第 9、10 个当场就有回执:说清楚是超出每步上限,不是"同批在等答复"
    const receipts = lines.filter((event) => event.type === 'inject' && String(event.payload.message?.content).includes('too_many_calls'))
    expect(receipts.map((event) => event.payload.message.tool_call_id)).toEqual(['c8', 'c9'])
    expect(String(receipts[0]!.payload.message.content)).toContain('这一步最多执行 8 个调用')
    // 每个 tool_call 都有结果:恢复出来的对话不会缺一半
    const answered = new Set(lines.filter((event) => event.type === 'tool').map((event) => event.payload.toolCallId))
    for (const call of calls) expect(answered.has(call.id) || receipts.some((event) => event.payload.message.tool_call_id === call.id), call.id).toBe(true)
  })

  it('模型请求超时:这一步没做成,告诉模型把活拆小,这一轮接着做', async () => {
    let calls = 0
    const llm: LLM = {
      chat: async () => {
        if (calls++ === 0) throw new LLMTimeoutError('LLM 请求超时(180000ms):请求超时')
        return final('完成')
      },
    }
    const loop = new Agent({ llm, capabilities: createCapabilities({ env: {}, fetchImpl }), workspace })
    await expect(loop.send('做一个短片')).resolves.toMatchObject({ status: 'done' })
    const lines = shardLines()
    // 超时照样记进分片;模型侧收到一句"拆小再继续"
    expect(lines.some((event) => event.type === 'error' && String(event.payload.message).includes('超时'))).toBe(true)
    const nudge = lines.find((event) => event.type === 'inject' && String(event.payload.message?.content).includes('拆小再继续'))
    expect(String(nudge!.payload.message.content)).toContain('一次回复最多写 3–5 个镜头页')
  })

  it('一直超时:容许两次,第三次就停下来,不会无限重试', async () => {
    const llm: LLM = { chat: async () => { throw new LLMTimeoutError('LLM 请求超时(180000ms):请求超时') } }
    const loop = new Agent({ llm, capabilities: createCapabilities({ env: {}, fetchImpl }), workspace })
    await expect(loop.send('做一个短片')).rejects.toThrow('超时')
    const lines = shardLines()
    expect(lines.filter((event) => event.type === 'request')).toHaveLength(3)
    // 三次请求各自记一条;send() 收尾时还会再记一条不带 step 的
    expect(lines.filter((event) => event.type === 'error' && event.payload.step !== undefined)).toHaveLength(3)
  })
})

describe('系统提示', () => {
  it('单步体量写进常驻提示:一次最多 3–5 页,单页有行数上限,写下一页先读上一页', () => {
    // 以前这条只写在 technique.md 里:不读指南就不知道,单步一口气吐两万多 token 才被链路掐断
    const prompt = systemPrompt({ references: [], externalStyles: null })
    expect(prompt).toContain('一次回复最多写 3–5 个镜头页')
    expect(prompt).toContain('不要在一段回复里铺开全片')
  })

  it('整份重写的三个高发处都指向 edit_file:共享文件、返修轮、改前先读', () => {
    const prompt = systemPrompt({ references: [], externalStyles: null })
    // 共享文件与返修轮最容易整份重写:实测 common.js 被整份重写 6 次、镜头页各 10–12 次
    expect(prompt).toContain('要动的地方用 edit_file 只换那几段')
    expect(prompt).toContain('要改的地方用 edit_file 局部改')
    // old 要一字不差:不先读就凭记忆写,只会撞 no_match
    expect(prompt).toContain('改之前先用 read_file 读出要改的那一段')
    const worker = shotWorkerPrompt({ references: [], externalStyles: null })
    expect(worker).toContain('先 read_file 读出要改的那一段')
  })
})

describe('回执必须紧跟调用:图片消息不能夹在一步的调用与回执之间', () => {
  /** 一个只回图片的工具与一个什么都不回的工具:一步里靠前的调用产出图片,后面的回执不能被它隔开 */
  const tool = (name: string, images: string[]): ToolDefinition => ({
    name,
    description: '测试用',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    run: async () => ({ result: { ok: true }, images }),
  })

  /** 发给模型的消息里,带 tool_calls 的 assistant 后面必须紧跟它那批回执 */
  const expectReceiptsAdjacent = (messages: LLMMessage[]): void => {
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index]!
      if (message.role !== 'assistant' || !message.tool_calls?.length) continue
      const ids = message.tool_calls.map((call) => call.id)
      const following = messages.slice(index + 1, index + 1 + ids.length)
      expect(following.map((item) => item.role)).toEqual(ids.map(() => 'tool'))
      expect(following.map((item) => item.tool_call_id)).toEqual(ids)
    }
  }

  it('一步里靠前的调用产出图片:图片等这批调用全部结算完才进对话', async () => {
    const png = join(dir, 'still.png')
    writeFileSync(png, TINY_PNG)
    const llm = new ScriptedLLM([
      { role: 'assistant', content: null, tool_calls: [toolCall('a', 'with_image', {}), toolCall('b', 'plain', {})] },
      final('完成'),
    ])
    const loop = new Agent({
      llm,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      workspace,
      human,
      tools: [tool('with_image', [png]), tool('plain', [])],
    })
    await loop.send('做一个短片')
    // 对话本体:两条回执紧跟在调用后面,图片消息排在它们之后
    expect(loop.history.map((message) => (message.role === 'tool' ? `tool:${message.tool_call_id}` : message.role))).toEqual([
      'user',
      'assistant',
      'tool:a',
      'tool:b',
      'user',
      'assistant',
    ])
    expect(loop.history[4]!.role).toBe('user')
    expect(Array.isArray(loop.history[4]!.content)).toBe(true)
    // 发给模型的那次请求同样成对相邻
    expectReceiptsAdjacent(llm.requests[1]!.messages)
  })

  it('同一批里后面的调用在等答复:图片等答复回来、那个调用结算完再进对话', async () => {
    const png = join(dir, 'still.png')
    writeFileSync(png, TINY_PNG)
    const asking: ToolDefinition = {
      name: 'ask_user',
      description: '测试用',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      run: async () => ({ result: { ok: true }, images: [], pause: { kind: 'question', question: '用哪种色调?' } }),
    }
    const llm = new ScriptedLLM([
      { role: 'assistant', content: null, tool_calls: [toolCall('a', 'with_image', {}), toolCall('q', 'ask_user', {})] },
      final('好'),
    ])
    const loop = new Agent({
      llm,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      workspace,
      human,
      tools: [tool('with_image', [png]), asking],
    })
    expect((await loop.send('做一个短片')).status).toBe('paused')
    // 挂起期间:图片还没进对话(挂起的那个调用还没有回执)
    expect(loop.history.map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
    await loop.answer('暖色')
    expect(loop.history.map((message) => (message.role === 'tool' ? `tool:${message.tool_call_id}` : message.role))).toEqual([
      'user',
      'assistant',
      'tool:a',
      'tool:q',
      'user',
      'assistant',
    ])
    expectReceiptsAdjacent(llm.requests[1]!.messages)
  })
})

describe('在途进度', () => {
  it('模型在途的进度转成事件;第三步起带上「通常要多久」;进度不写进分片', async () => {
    const events: Array<Record<string, any>> = []
    let calls = 0
    const llm: LLM = {
      chat: async (request) => {
        calls++
        request.onProgress?.({ elapsedMs: 12, headers: true, bytes: 120, frames: 2, idleMs: 1, chars: 40, thinkingChars: 0, tool: { name: 'write_file', target: 'shots/01.html' }, continuations: 0 })
        return calls < 3
          ? { role: 'assistant', content: null, tool_calls: [toolCall(`c${calls}`, 'log_decision', { category: 'c', subject: `s${calls}`, choice: 'x' })] }
          : final('完成')
      },
    }
    const loop = new Agent({ llm, capabilities: createCapabilities({ env: {}, fetchImpl }), workspace, human, onEvent: (event) => events.push(event as never) })
    await loop.send('做一个短片')

    const progress = events.filter((event) => event.type === 'model_progress')
    expect(progress).toHaveLength(3)
    expect(progress[0]!.stream).toMatchObject({ tool: { name: 'write_file', target: 'shots/01.html' }, chars: 40 })
    // 每一步开工都先说一声;前两步没有历史可参考,第三步才有"通常要多久"
    const thinking = events.filter((event) => event.type === 'thinking')
    expect(thinking).toHaveLength(3)
    expect(thinking[0]!.typicalMs).toBeUndefined()
    expect(thinking[1]!.typicalMs).toBeUndefined()
    expect(typeof thinking[2]!.typicalMs).toBe('number')
    // 进度是心跳,不是对话:不写进分片,免得刷新回来满屏都是
    expect(shardLines().some((line) => line.type === 'model_progress')).toBe(false)
  })
})

describe('一步里的并行与付费闸门', () => {
  /** 这两组测试都依赖环境变量:跑之前先存后改,跑完原样放回去 */
  function withEnv(vars: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
    const saved = new Map(Object.keys(vars).map((key) => [key, process.env[key]]))
    for (const [key, value] of Object.entries(vars)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    return run().finally(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
  }

  it('一步里的只读调用并行执行,回执仍按调用顺序结算', async () => {
    await withEnv({ MOTIONSHOT_PAID_TOOL_THRESHOLD: undefined, MOTIONSHOT_TOOL_COSTS: undefined }, async () => {
      const order: string[] = []
      const slow = (name: string, ms: number): ToolDefinition => ({
        name,
        description: '假只读工具',
        parameters: { type: 'object', properties: {} },
        readOnly: true,
        async run() {
          order.push(`${name}:start`)
          await new Promise((resolve) => setTimeout(resolve, ms))
          order.push(`${name}:end`)
          return { result: { ok: true, name }, images: [] }
        },
      })
      const loop = new Agent({
        llm: new ScriptedLLM([
          { role: 'assistant', content: null, tool_calls: [toolCall('a', 'slow_a', {}), toolCall('b', 'slow_b', {})] },
          final('完成'),
        ]),
        capabilities: createCapabilities({ env: {}, fetchImpl }),
        workspace,
        human,
        tools: [slow('slow_a', 60), slow('slow_b', 5)],
      })
      await loop.send('做一个短片')
      // 两个调用都开工之后才收工:慢的那个没有把快的那个堵在后面
      expect(order).toEqual(['slow_a:start', 'slow_b:start', 'slow_b:end', 'slow_a:end'])
      // 回执顺序跟着调用顺序走:模型看到的仍是「先 a 后 b」
      const toolMessages = loop.history.filter((message) => message.role === 'tool')
      expect(toolMessages.map((message) => message.tool_call_id)).toEqual(['a', 'b'])
      expect(JSON.parse(String(toolMessages[0]!.content))).toMatchObject({ ok: true, name: 'slow_a' })
    })
  })

  it('会写片子的调用不并行:同一步里先写再读,读到的是写完之后的', async () => {
    const order: string[] = []
    const writer: ToolDefinition = {
      name: 'fake_write',
      description: '假写工具',
      parameters: { type: 'object', properties: {} },
      async run() {
        order.push('write:start')
        await new Promise((resolve) => setTimeout(resolve, 20))
        order.push('write:end')
        return { result: { ok: true }, images: [] }
      },
    }
    const reader: ToolDefinition = {
      name: 'fake_read',
      description: '假读工具',
      parameters: { type: 'object', properties: {} },
      readOnly: true,
      async run() {
        order.push('read:start')
        order.push('read:end')
        return { result: { ok: true }, images: [] }
      },
    }
    const loop = new Agent({
      llm: new ScriptedLLM([
        { role: 'assistant', content: null, tool_calls: [toolCall('w', 'fake_write', {}), toolCall('r', 'fake_read', {})] },
        final('完成'),
      ]),
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      workspace,
      human,
      tools: [writer, reader],
    })
    await loop.send('做一个短片')
    // 写完才读:一步里会写片子的调用保持串行,它们的先后就是语义
    expect(order).toEqual(['write:start', 'write:end', 'read:start', 'read:end'])
  })

  it('单次付费操作超过阈值先问:问之前不执行,问过一次之后同一个工具不再问', async () => {
    await withEnv(
      { MOTIONSHOT_TOOL_COSTS: '{"expensive":0.5}', MOTIONSHOT_PAID_TOOL_THRESHOLD: '0.1', MOTIONSHOT_BUDGET_MODE: 'warn' },
      async () => {
        let runs = 0
        const expensive: ToolDefinition = {
          name: 'expensive',
          description: '假付费工具',
          parameters: { type: 'object', properties: {} },
          async run() {
            runs++
            return { result: { ok: true }, images: [] }
          },
        }
        const call = (id: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'expensive', {})] })
        const loop = new Agent({
          llm: new ScriptedLLM([call('p1'), call('p2'), final('完成')]),
          capabilities: createCapabilities({ env: {}, fetchImpl }),
          workspace,
          human,
          tools: [expensive],
        })
        const first = await loop.send('做一个短片')
        expect(first.status).toBe('paused')
        expect(first.text).toContain('expensive')
        expect(first.text).toContain('超过单次阈值')
        // 闸门在执行之前问:这次调用没有真的跑
        expect(runs).toBe(0)
        const second = await loop.answer('用')
        expect(second).toEqual({ status: 'done', text: '完成' })
        // 答完接着用:同一个工具这一轮不再问,这次真的执行
        expect(runs).toBe(1)
      },
    )
  })

  it('没配价目或预算是 observe 时不拦:付费工具照常执行', async () => {
    await withEnv({ MOTIONSHOT_TOOL_COSTS: '{"expensive":0.5}', MOTIONSHOT_PAID_TOOL_THRESHOLD: '0.1', MOTIONSHOT_BUDGET_MODE: 'observe' }, async () => {
      let runs = 0
      const expensive: ToolDefinition = {
        name: 'expensive',
        description: '假付费工具',
        parameters: { type: 'object', properties: {} },
        async run() {
          runs++
          return { result: { ok: true }, images: [] }
        },
      }
      const loop = new Agent({
        llm: new ScriptedLLM([{ role: 'assistant', content: null, tool_calls: [toolCall('p1', 'expensive', {})] }, final('完成')]),
        capabilities: createCapabilities({ env: {}, fetchImpl }),
        workspace,
        human,
        tools: [expensive],
      })
      expect(await loop.send('做一个短片')).toEqual({ status: 'done', text: '完成' })
      expect(runs).toBe(1)
    })
  })
})

describe('三层单调动态暴露与系统提示瘦身', () => {
  const namesOf = (tools: ToolDefinition[]): string[] => tools.map((tool) => tool.name)
  const reqToolNames = (request: LLMRequest): string[] => (request.tools ?? []).map((tool) => tool.function.name)

  it('1) 三阶段典型与满载可见工具数上限、宪法工具永不隐藏、deliver 返修工具保留与能力简表瘦身', () => {
    const typicalCaps = createCapabilities({ env: {}, fetchImpl, audioSources: audioSources({}) })
    const fullCaps = createCapabilities({
      env: { PEXELS_API_KEY: 'k', MOTIONSHOT_IMAGE_KEY: 'k', MOTIONSHOT_FREESOUND_KEY: 'k' },
      fetchImpl,
      audioSources: audioSources({}),
    })
    const emptyCaps = createCapabilities({ env: { MOTIONSHOT_TTS_PROVIDER: 'openai' }, fetchImpl })

    // 典型短片(文案驱动):plan ≤ 20, produce ≤ 25, deliver ≤ 27
    workspace.writeJson('film.json', { mode: 'script' })
    const planTypical = namesOf(resolveFilmTools(workspace, typicalCaps, 'plan'))
    const produceTypicalScript = namesOf(resolveFilmTools(workspace, typicalCaps, 'produce'))
    const deliverTypicalScript = namesOf(resolveFilmTools(workspace, typicalCaps, 'deliver'))
    expect(planTypical.length).toBeLessThanOrEqual(20)
    expect(produceTypicalScript.length).toBeLessThanOrEqual(25)
    expect(deliverTypicalScript.length).toBeLessThanOrEqual(27)

    // 典型短片(画面驱动):produce ≤ 24, deliver ≤ 26(隐藏 voice_cues)
    workspace.writeJson('film.json', { mode: 'visual' })
    const produceTypicalVisual = namesOf(resolveFilmTools(workspace, typicalCaps, 'produce'))
    const deliverTypicalVisual = namesOf(resolveFilmTools(workspace, typicalCaps, 'deliver'))
    expect(produceTypicalVisual.length).toBeLessThanOrEqual(24)
    expect(deliverTypicalVisual.length).toBeLessThanOrEqual(26)
    expect(produceTypicalVisual).not.toContain('voice_cues')

    // 满载(全能力 + 附件 + 长片分段/记忆 + 事实台账):仍明显低于全量 41 具
    workspace.writeJson('film.json', { mode: 'script' })
    writeMaterials(workspace, {
      items: [{ file: 'assets/ref.png', sha256: 'a', name: 'ref.png', kind: 'image', usage: 'material', decidedBy: 'user', reason: null, at: '2026-01-01T00:00:00.000Z' }],
    })
    workspace.setParts([{ id: 'p-01', title: '第一段', seconds: 120, status: 'todo' }])
    addMemory(workspace, { kind: 'term', text: '统一称呼' })
    workspace.writeJson('research.json', { entries: [{ id: 'r1', claim: '事实', status: 'unsourced', at: '2026-01-01T00:00:00.000Z' }] })
    const planFull = namesOf(resolveFilmTools(workspace, fullCaps, 'plan'))
    const produceFull = namesOf(resolveFilmTools(workspace, fullCaps, 'produce'))
    const deliverFull = namesOf(resolveFilmTools(workspace, fullCaps, 'deliver'))
    expect(planFull.length).toBeLessThanOrEqual(24)
    expect(produceFull.length).toBeLessThanOrEqual(34)
    expect(deliverFull.length).toBeLessThanOrEqual(36)

    // 宪法红线:任何阶段、即使全能力不可用,ask_user 与 request_approval 永不隐藏
    for (const caps of [typicalCaps, fullCaps, emptyCaps]) {
      for (const stage of ['plan', 'produce', 'deliver'] as const) {
        const list = namesOf(resolveFilmTools(workspace, caps, stage))
        expect(list).toContain('ask_user')
        expect(list).toContain('request_approval')
      }
    }

    // deliver 阶段保留返修关键工具,同时隐藏策划/批量写镜/查音色
    for (const keep of ['patch_script', 'generate_voice', 'use_lib', 'use_font', 'create_film', 'review_film', 'deliver_assets', 'save_engine']) {
      expect(deliverTypicalScript).toContain(keep)
    }
    for (const hide of ['propose_options', 'update_workspace', 'update_film', 'write_shots', 'list_voices']) {
      expect(deliverTypicalScript).not.toContain(hide)
    }

    // 系统提示瘦身:主提示含自动解锁说明,能力简表较全量节省 ≥ 1500 字
    const prompt = systemPrompt({ references: [], externalStyles: null })
    expect(prompt).toContain('自动解锁')
    const fullCapLen = JSON.stringify(capabilitySummary(typicalCaps)).length
    const compactCapLen = JSON.stringify(compactCapabilitySummary(typicalCaps)).length
    expect(fullCapLen - compactCapLen).toBeGreaterThanOrEqual(1500)
    expect(compactCapabilitySummary(typicalCaps)).toMatchObject({
      stock: false,
      image: false,
      tts: { available: true, default: 'edge', ready: ['edge'] },
      audio: { available: true },
    })
  })

  it('2) 轮内单调跃迁与同阶段前缀逐字节稳定:同阶段 tools/system 零抖动,轮内不回退,新轮按现状重算', async () => {
    const llm = new ScriptedLLM([
      // Step 0 (plan):写 treatment.md → 仍在 plan
      { role: 'assistant', content: null, tool_calls: [toolCall('s0', 'write_file', { file: 'treatment.md', content: '# 方案\n' })] },
      // Step 1 (仍在 plan):写镜头页 shots/01.html → 触发 plan → produce
      { role: 'assistant', content: null, tool_calls: [toolCall('s1', 'write_file', { file: 'shots/01.html', content: '<script>window.film={duration:2,ready:Promise.resolve(),frame(){}}</script>' })] },
      // Step 2 (produce):删掉刚建的 shots/01.html → 磁盘状态退回 plan,但同一轮内阶段必须保持 produce 单调不回退
      { role: 'assistant', content: null, tool_calls: [toolCall('s2', 'delete_file', { file: 'shots/01.html' })] },
      // Step 3 (仍单调维持 produce):交付结束第一轮
      final('第一轮结束'),
      // 第二轮 Step 0:send() 重算 roundStage,因 shots/01.html 已删回退到 plan
      final('第二轮结束'),
    ])
    const loop = new Agent({ llm, capabilities: createCapabilities({ env: {}, fetchImpl, audioSources: audioSources({}) }), workspace, human })
    await loop.send('开始策划')

    // 同阶段(Step 0 与 Step 1 同为 plan)tools JSON 与 system 逐字节稳定
    expect(JSON.stringify(llm.requests[0]!.tools)).toBe(JSON.stringify(llm.requests[1]!.tools))
    expect(llm.requests[0]!.messages[0]!.content).toBe(llm.requests[1]!.messages[0]!.content)
    expect(reqToolNames(llm.requests[0]!)).toContain('propose_options')
    expect(reqToolNames(llm.requests[0]!)).not.toContain('render_film')

    // Step 2 跃迁到 produce:解锁 render_film,隐藏 propose_options
    expect(reqToolNames(llm.requests[2]!)).toContain('render_film')
    expect(reqToolNames(llm.requests[2]!)).not.toContain('propose_options')

    // Step 3 即使删掉了 shots/01.html(filmStageOf 变回 plan),同一轮内单调维持 produce 且 tools 逐字节稳定
    expect(filmStageOf(workspace)).toBe('plan')
    expect(JSON.stringify(llm.requests[3]!.tools)).toBe(JSON.stringify(llm.requests[2]!.tools))
    expect(reqToolNames(llm.requests[3]!)).toContain('render_film')

    // 新一轮 send():重算 roundStage,重新回到 plan
    await loop.send('重新开始策划')
    expect(reqToolNames(llm.requests[4]!)).toContain('propose_options')
    expect(reqToolNames(llm.requests[4]!)).not.toContain('render_film')
  })

  it('3) 第 1 层能力裁剪与第 2 层上下文裁剪精确生效', () => {
    // 能力裁剪:!stock && !image 隐藏 get_media;无检索音频源隐藏 find_audio;!tts 隐藏配音三具;!audio 隐藏 make_audio
    const noCaps = createCapabilities({ env: { MOTIONSHOT_TTS_PROVIDER: 'openai' }, fetchImpl })
    const producedNoCaps = namesOf(resolveFilmTools(workspace, noCaps, 'produce'))
    for (const hidden of ['get_media', 'find_audio', 'list_voices', 'generate_voice', 'voice_cues', 'make_audio']) {
      expect(producedNoCaps).not.toContain(hidden)
    }

    const mediaCaps = createCapabilities({ env: { PEXELS_API_KEY: 'p', MOTIONSHOT_FREESOUND_KEY: 'f' }, fetchImpl, audioSources: audioSources({}) })
    workspace.writeJson('film.json', { mode: 'script' })
    const producedWithCaps = namesOf(resolveFilmTools(workspace, mediaCaps, 'produce'))
    for (const shown of ['get_media', 'find_audio', 'list_voices', 'generate_voice', 'voice_cues', 'make_audio']) {
      expect(producedWithCaps).toContain(shown)
    }

    // 上下文裁剪:无附件隐藏 list_materials / set_material_usage
    expect(producedWithCaps).not.toContain('list_materials')
    expect(producedWithCaps).not.toContain('set_material_usage')
    writeMaterials(workspace, {
      items: [{ file: 'assets/logo.png', sha256: 'b', name: 'logo.png', kind: 'image', usage: 'undecided', decidedBy: null, reason: null, at: '2026-01-01T00:00:00.000Z' }],
    })
    const withAttach = namesOf(resolveFilmTools(workspace, mediaCaps, 'produce'))
    expect(withAttach).toContain('list_materials')
    expect(withAttach).toContain('set_material_usage')

    // 上下文裁剪:parts === 0 && memory === 0 隐藏 add_memory / read_memory
    expect(withAttach).not.toContain('add_memory')
    expect(withAttach).not.toContain('read_memory')
    workspace.setParts([{ id: 'p-01', title: '第一段', seconds: 120, status: 'todo' }])
    const withParts = namesOf(resolveFilmTools(workspace, mediaCaps, 'produce'))
    expect(withParts).toContain('add_memory')
    expect(withParts).toContain('read_memory')

    // 上下文裁剪:mode === 'visual' && voices === 0 隐藏 voice_cues;有旁白后自动暴露
    workspace.writeJson('film.json', { mode: 'visual' })
    expect(namesOf(resolveFilmTools(workspace, mediaCaps, 'produce'))).not.toContain('voice_cues')
    rememberVoice(workspace, { ref: 'assets/v1.mp3', text: '一句旁白', duration: 2.1, provider: 'edge' })
    expect(namesOf(resolveFilmTools(workspace, mediaCaps, 'produce'))).toContain('voice_cues')
  })

  it('4) stage_unavailable 友好报错:存在但未解锁的工具给清晰解锁指引,真正不存在的工具仍报 unknown_tool', async () => {
    const caps = createCapabilities({ env: {}, fetchImpl, audioSources: audioSources({}) })
    const planTools = resolveFilmTools(workspace, caps, 'plan')
    const ctx = { workspace, scope: 'film' as const, capabilities: caps, references: { lemoLib: null, filmDir: dir } }

    const reviewBlocked = await executeTool('review_film', {}, ctx, planTools)
    expect(reviewBlocked.result).toMatchObject({ ok: false, code: 'stage_unavailable' })
    expect(String(reviewBlocked.result.error)).toContain('render_film')
    expect(String(reviewBlocked.result.retry_hint)).toContain('deliver')

    const mediaBlocked = await executeTool('get_media', { kind: 'image', query: 'sky' }, ctx, planTools)
    expect(mediaBlocked.result).toMatchObject({ ok: false, code: 'stage_unavailable' })
    expect(String(mediaBlocked.result.error)).toContain('PEXELS_API_KEY')

    const missing = await executeTool('no_such_tool', {}, ctx, planTools)
    expect(missing.result).toMatchObject({ ok: false, code: 'unknown_tool' })

    // 通过 Agent 循环调用未解锁工具同样回传 stage_unavailable,且能继续完成对话
    const loop = agent([
      { role: 'assistant', content: null, tool_calls: [toolCall('u1', 'review_film', {})] },
      final('明白,先推进制作再审片'),
    ])
    const outcome = await loop.send('直接审片')
    expect(outcome).toEqual({ status: 'done', text: '明白,先推进制作再审片' })
    const receipt = JSON.parse(String(loop.history.find((message) => message.role === 'tool')!.content)) as Record<string, unknown>
    expect(receipt).toMatchObject({ ok: false, code: 'stage_unavailable' })
    expect(String(receipt.error)).toContain('render_film')
  })

  it('5) 托管模式单轮跨三阶段端到端流转:plan → produce → deliver 全自动解锁与交付', async () => {
    const seenStages: Array<{ step: number; tools: string[] }> = []
    let stepIndex = 0
    const llm: LLM = {
      chat: async (request: LLMRequest): Promise<LLMMessage> => {
        const names = reqToolNames(request)
        seenStages.push({ step: stepIndex, tools: names })
        if (stepIndex === 0) {
          stepIndex++
          // Stage 1 (plan):设文案模式、写 script.md、申请文案确认(托管自动批准)
          return {
            role: 'assistant',
            content: null,
            tool_calls: [
              toolCall('m1', 'update_film', { title: '三阶段测试片', mode: 'script' }),
              toolCall('s1', 'patch_script', { add: [{ id: '01', title: '开场', seconds: 3, fields: { say: '欢迎来到新世界', visual: '黑底居中标题' } }] }),
              toolCall('a1', 'request_approval', { stage: 'script', summary: '请确认文案' }),
            ],
          }
        }
        if (stepIndex === 1) {
          stepIndex++
          // Stage 2 (produce):写镜头页,并模拟 render_film 产出样片进入 deliver
          mkdirSync(join(dir, '.state/samples'), { recursive: true })
          writeFileSync(join(dir, '.state/samples/sample-0-3.mp4'), 'mp4')
          return {
            role: 'assistant',
            content: null,
            tool_calls: [toolCall('w1', 'write_file', { file: 'shots/01.html', content: '<script>window.film={duration:3,ready:Promise.resolve(),frame(){}}</script>' })],
          }
        }
        if (stepIndex === 2) {
          stepIndex++
          // Stage 3 (deliver):调用交付工具 deliver_assets(kind='credits')
          return {
            role: 'assistant',
            content: null,
            tool_calls: [toolCall('d1', 'deliver_assets', { kind: 'credits' })],
          }
        }
        return final('三阶段端到端流转完成')
      },
    }

    const loop = new Agent({
      llm,
      capabilities: createCapabilities({ env: {}, fetchImpl, audioSources: audioSources({}) }),
      workspace,
      human,
      autopilot: true,
    })
    const outcome = await loop.send('托管制作一条 3 秒短片')
    expect(outcome).toEqual({ status: 'done', text: '三阶段端到端流转完成' })
    expect(seenStages).toHaveLength(4)

    // Step 0: plan
    expect(seenStages[0]!.tools).toContain('propose_options')
    expect(seenStages[0]!.tools).not.toContain('render_film')
    expect(seenStages[0]!.tools).not.toContain('deliver_assets')

    // Step 1: produce(script 自动批准后立即跃迁)
    expect(seenStages[1]!.tools).toContain('render_film')
    expect(seenStages[1]!.tools).toContain('list_voices')
    expect(seenStages[1]!.tools).not.toContain('propose_options')
    expect(seenStages[1]!.tools).not.toContain('deliver_assets')

    // Step 2 & 3: deliver(样片落盘后立即跃迁,deliver_assets 执行成功)
    expect(seenStages[2]!.tools).toContain('deliver_assets')
    expect(seenStages[2]!.tools).toContain('review_film')
    expect(seenStages[2]!.tools).not.toContain('list_voices')
    expect(existsSync(join(dir, 'credits.md'))).toBe(true)
  })

  it('6) 显式传入 options.tools 时完全透传,不触发动态裁剪', async () => {
    const customTool: ToolDefinition = {
      name: 'custom_probe',
      description: '单测自定义工具',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      readOnly: true,
      async run() {
        return { result: { ok: true, custom: true }, images: [] }
      },
    }
    const llm = new ScriptedLLM([
      { role: 'assistant', content: null, tool_calls: [toolCall('c1', 'custom_probe', {})] },
      final('透传完成'),
    ])
    const loop = new Agent({
      llm,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      workspace,
      human,
      tools: [customTool],
    })
    const outcome = await loop.send('测透传')
    expect(outcome).toEqual({ status: 'done', text: '透传完成' })
    expect(reqToolNames(llm.requests[0]!)).toEqual(['custom_probe'])
    expect(reqToolNames(llm.requests[1]!)).toEqual(['custom_probe'])
  })
})

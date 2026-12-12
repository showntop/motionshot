import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCapabilities } from '@motionshot/capabilities'
import { createWorkspace, libraryRoot } from '@motionshot/protocol'
import { filmRecord, humanDecisions, libraryStore, openDatabase, openSqlite, workspaceRecord, type HumanDecisions } from '@motionshot/store'
import { Agent, isApproval } from './agent.js'
import { plainUserText, readConversation, replayConversation } from './conversation.js'
import { TraceLog, readFullTrace } from './trace.js'
import { FilmWorkspace } from './film-workspace.js'
import { LLMTimeoutError, ScriptedLLM, toolCall, type LLM, type LLMMessage, type LLMUsage } from './llm.js'
import { workspaceScopeTools } from './tools/index.js'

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
      snapshotLabel: '照这个气质做',
    })
    const request = llm.requests[0]!
    const user = request.messages.find((message) => message.role === 'user' && Array.isArray(message.content))
    const parts = user!.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
    expect(parts[0]).toMatchObject({ type: 'text', text: expect.stringContaining('read_video') })
    expect(parts.some((part) => part.type === 'image_url' && part.image_url!.url.startsWith('data:image/png;base64,'))).toBe(true)
    const shown = readConversation(join(dir, '.state/conversation.jsonl')).items[0]
    expect(shown).toMatchObject({ kind: 'user', text: '照这个气质做\n参考：cover.png' })
    expect(plainUserText('照这个气质做\n\n【参考视频】.state/reference/source.mp4。用 read_video 看。')).toBe('照这个气质做')
    const again = new Agent({ llm: new ScriptedLLM([final('还在')]), capabilities: createCapabilities({ env: {}, fetchImpl }), workspace })
    const restored = again.history.find((message) => message.role === 'user' && Array.isArray(message.content))
    const restoredParts = restored!.content as Array<{ type: string; image_url?: { url: string } }>
    expect(restoredParts.some((part) => part.image_url?.url.startsWith('data:image/png;base64,'))).toBe(true)
    const replayed = replayConversation(readFullTrace(dir))
    expect(replayed[0]).toMatchObject({ kind: 'user', text: '照这个气质做\n参考：cover.png' })
  })
})

describe('工具循环', () => {
  it('执行 trace 是事实源:请求、响应、工具与交付都完整落下,conversation 只是投影', async () => {
    const loop = agent([
      { role: 'assistant', content: null, tool_calls: [toolCall('a', 'log_decision', { category: 'c', subject: 's', choice: 'x' })] },
      final('完成'),
    ])
    await loop.send('做一个短片')
    const file = join(dir, '.state/trace.jsonl')
    expect(existsSync(file)).toBe(true)
    const events = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    expect(events.map((event) => event.type)).toEqual(['user', 'request', 'response', 'tool', 'request', 'response', 'usage', 'done'])
    // 请求只记这次视图的规模,不存消息本体(对话从事件流重建);system 按内容寻址单独存
    // 末尾恒有一条状态消息(门禁状态每步都要告诉模型),所以视图是「用户这句 + 状态」两条
    expect(events[1]).toMatchObject({ type: 'request', round: 1, step: 0, view: { messages: 2, folded: 0, dropped: 0, pinned: true } })
    expect(events[1]!.messages).toBeUndefined()
    expect(String(events[1]!.system)).toMatch(/^sha256:/)
    expect(existsSync(join(dir, '.state/trace/prompts', `${String(events[1]!.system).replace('sha256:', '')}.txt`))).toBe(true)
    // 响应与工具结果都是完整的,不是摘要
    expect(events[2]).toMatchObject({ type: 'response', step: 0 })
    expect((events[2]!.toolCalls as Array<Record<string, any>>)[0]).toMatchObject({ function: { name: 'log_decision' } })
    expect(events[3]).toMatchObject({ type: 'tool', name: 'log_decision', ok: true, step: 0 })
    expect(events[3]!.args).toMatchObject({ category: 'c', subject: 's', choice: 'x' })
    expect(events[7]).toMatchObject({ type: 'done', status: 'done', draft: 'committed', text: '完成' })
    // 人侧对话是另一本只追加的账:用户说的话、裁剪过的工具行、agent 的交付
    const items = readConversation(join(dir, '.state/conversation.jsonl')).items
    expect(items.map((item) => item.kind)).toEqual(['user', 'tool', 'agent'])
    expect(items[0]).toMatchObject({ kind: 'user', text: '做一个短片' })
    expect(items[1]).toMatchObject({ kind: 'tool', name: 'log_decision', ok: true })
    expect(items[2]).toMatchObject({ kind: 'agent', text: '完成' })
  })

  it('模型请求失败也进 trace:错误与停在哪个模型步都在', async () => {
    const failing: LLM = {
      chat: async () => {
        throw new Error('boom')
      },
    }
    const loop = new Agent({ llm: failing, capabilities: createCapabilities({ env: {}, fetchImpl }), workspace })
    await expect(loop.send('做一个短片')).rejects.toThrow('boom')
    const events = readFileSync(join(dir, '.state/trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    expect(events.find((event) => event.type === 'request')).toMatchObject({ step: 0 })
    expect(events.find((event) => event.type === 'error')).toMatchObject({ step: 0, message: expect.stringContaining('boom') })
  })

  it('重启后从 trace 恢复对话与挂起的问题', async () => {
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

  it('get_workspace 进对话的是摘要,trace 里留着整份剪辑单', async () => {
    const loop = agent([
      { role: 'assistant', content: null, tool_calls: [toolCall('b', 'get_workspace', {})] },
      final('完成'),
    ])
    await loop.send('做一个短片')
    const tool = loop.history.find((message) => message.role === 'tool')
    expect(String(tool?.content)).not.toContain('"tracks"')
    expect(JSON.parse(String(tool?.content)).film).toMatchObject({ clips: 0, issues: 0 })
    const events = readFileSync(join(dir, '.state/trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    const recorded = events.find((event) => event.name === 'get_workspace')
    expect(String(recorded?.full)).toContain('"tracks"')
    expect(String(recorded?.result)).not.toContain('"tracks"')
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
    // 第一次制作也走草稿:交付且合规后合并
    expect(outcome).toEqual({ status: 'done', text: '完成', draft: 'committed' })
    expect(workspace.inDraft).toBe(false)
    expect(workspace.snapshots().map((item) => item.label)).toEqual(['做一个短片'])
    const last = (loop as unknown as { messages: LLMMessage[] }).messages
    const toolMessages = last.filter((message) => message.role === 'tool')
    expect(toolMessages.map((message) => message.tool_call_id)).toEqual(['a', 'b'])
    // 在途的两条通知也在事件流里:模型请求在途、工具开工。慢请求与长工具期间界面靠它们说清在做什么
    expect(events.map((event) => (event as { type: string }).type)).toEqual(['thinking', 'tool_start', 'tool', 'tool_start', 'tool', 'thinking', 'usage', 'done'])
    expect(workspace.decisions()).toHaveLength(2)
    // 第一次制作的那一轮也可以撤销:文件和对话回到开工前的空片子
    expect(loop.undo()).toEqual({ kind: 'snapshot', id: 1, label: '做一个短片' })
    expect(loop.history).toEqual([])
    expect(workspace.snapshots()).toEqual([])
  })

  it('第一次制作做到一半停下:半成品留在草稿里,真正的文件夹没变', async () => {
    const change = { role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content: '<b>x</b>' })] } as LLMMessage
    const loop = agent([change], { maxSteps: 1 })
    const outcome = await loop.send('做一个短片')
    expect(outcome.status).toBe('max_steps')
    expect(workspace.inDraft).toBe(true)
    expect(workspace.draft()?.label).toBe('做一个短片')
    expect(existsSync(join(dir, 'shots'))).toBe(false)
    expect(existsSync(join(dir, '.state/drafts/1/shots/one.html'))).toBe(true)
    // 丢掉草稿:接着撤销就是没有可撤销的
    expect(loop.undo()).toEqual({ kind: 'draft', label: '做一个短片' })
    expect(workspace.snapshots()).toEqual([])
    expect(loop.undo()).toBeNull()
  })

  it('用户中止:做完手头的工具就停,剩下的调用不执行;改动留在草稿里,下一句接着做', async () => {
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
    expect(workspace.inDraft).toBe(true)
    expect(existsSync(workspace.path('shots/one.html'))).toBe(true)
    expect(existsSync(workspace.path('shots/two.html'))).toBe(false)
    // 对话是完整的:没执行的那次调用有一条说明被中止的结果,模型不会以为它做过了
    const results = loop.history.filter((message) => message.role === 'tool')
    expect(results.map((message) => message.tool_call_id)).toEqual(['w', 'w2'])
    expect(JSON.parse(String(results[1]!.content))).toEqual({ ok: false, error: '这一轮被用户中止,这次调用没有做完' })
    // 再说一句:接着用同一份草稿(不丢做到一半的改动),照常做完并合并
    const next = await loop.send('继续')
    expect(next).toEqual({ status: 'done', text: '做好了', draft: 'committed' })
    expect(workspace.snapshots().map((item) => item.label)).toEqual(['做一个短片'])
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
    expect(workspace.inDraft).toBe(true)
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
    // 挂起只有执行轨迹记着:答复之后不再有等待中的问题;对话里多一条用户的答复
    expect(new TraceLog(dir).state().pending).toBeNull()
    expect(readConversation(join(dir, '.state/conversation.jsonl')).items.map((item) => item.kind)).toContain('answer')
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
  it('只给工作区层的工具,不开草稿;create_film 之后报出片子', async () => {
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
        draft: false,
        onEvent: (event) => events.push(event),
      })
      const outcome = await loop.send('做一支 20 秒预告')
      expect(outcome).toEqual({ status: 'done', text: '片子开好了,到那边接着做' })
      // 工作区层不开草稿、不拍快照:不该把整个工作区复制一份
      expect(ws.inDraft).toBe(false)
      expect(ws.snapshots()).toEqual([])
      expect(existsSync(join(wsDir, 'film', 'film.html'))).toBe(true)
      expect(events).toContainEqual({ type: 'film', film: 'film' })
      // 对话落在工作区目录,不在任何片子里
      expect(existsSync(join(wsDir, '.state/conversation.jsonl'))).toBe(true)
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
    expect(outcome).toEqual({ status: 'done', text: '做完了', draft: 'committed' })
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

  it('托管时 trace 仍然成对落下 pause 与 answer:重启后不会误判成还在等答复', async () => {
    const loop = autoAgent([
      { role: 'assistant', content: null, tool_calls: [toolCall('a', 'request_approval', { stage: 'treatment', summary: '风格定了' })] },
      final('做完了'),
    ])
    await loop.send('做一个短片')
    const events = readFileSync(join(dir, '.state/trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    const pause = events.find((event) => event.type === 'pause')
    const answer = events.find((event) => event.type === 'answer')
    expect(pause).toMatchObject({ toolCallId: 'a' })
    expect(answer).toMatchObject({ text: '可以', choice: 'approve', auto: true })
    // 新实例接手:没有挂起的问题,历史是完整的
    const again = agent([final('好')])
    expect(again.pending).toBeNull()
    expect(again.history.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
  })

  it('托管连续答复有上限:超过就停下来交回用户,不会无限自己批准下去', async () => {
    const ask = (id: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall(id, 'request_approval', { stage: 'look', summary: '再确认一次' })] })
    const responses = Array.from({ length: 20 }, (_, index) => ask(`a${index}`))
    const loop = autoAgent(responses)
    const outcome = await loop.send('做一个短片')
    expect(outcome.status).toBe('paused')
    expect(String(outcome.text)).toContain('托管已经替你答了 12 次')
    expect(loop.pending?.pause).toMatchObject({ kind: 'approval', stage: 'look' })
  })

  it('关掉托管就回到手动:每个挂起都停下来等用户', async () => {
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

  it('trace 带结构化字段(sig / repeat / resultSig / chars),span 单独落盘且不带正文', async () => {
    const loop = agent([
      { role: 'assistant', content: null, tool_calls: [toolCall('a', 'log_decision', { category: 'c', subject: 's', choice: 'x' })] },
      final('完成'),
    ])
    await loop.send('做一个短片')
    const events = readFileSync(join(dir, '.state/trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    const tool = events.find((event) => event.type === 'tool')!
    expect(tool.sig).toMatch(/^[0-9a-f]{16}$/)
    expect(tool.repeat).toBe(1)
    expect(tool.resultSig).toMatch(/^[0-9a-f]{16}$/)
    expect(typeof events.find((event) => event.type === 'request')!.view.chars).toBe('number')

    const spans = readFileSync(join(dir, '.state/spans.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    expect(spans.map((span) => span.name)).toEqual(expect.arrayContaining(['invoke_agent', 'chat', 'execute_tool']))
    expect(spans.find((span) => span.name === 'execute_tool')!.attributes['gen_ai.tool.name']).toBe('log_decision')
    // 内容不进 span:提示、回复、回执正文都不写
    expect(JSON.stringify(spans)).not.toContain('做一个短片')
  })

  it('trace 归档:旧轮次搬进 archive,当前文件只留这一轮,恢复不受影响', async () => {
    const loop = agent([final('第一轮'), final('第二轮')])
    await loop.send('第一句')
    await loop.send('第二句')
    const file = join(dir, '.state/trace.jsonl')
    const before = readFileSync(file, 'utf8').trim().split('\n').length
    const log = new TraceLog(dir)
    const archived = log.archive(2)
    expect(archived.moved).toBeGreaterThan(0)
    expect(String(archived.file)).toContain('archive')
    const after = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    expect(after.every((event) => event.round >= 2)).toBe(true)
    expect(before).toBeGreaterThan(after.length)
    // 归档不是删除:旧轮次的原文还在
    expect(existsSync(String(archived.file))).toBe(true)
    // 恢复读完整事件流(归档 + 当前文件):归档之前的对话也回得来
    const restored = log.state()
    expect(restored.messages.at(-1)).toMatchObject({ role: 'assistant', content: '第二轮' })
    expect(restored.messages[0]).toMatchObject({ role: 'user', content: '第一句' })
    // 序号接着归档里的最大序号往下走,不会从头编号
    const next = new TraceLog(dir)
    next.append({ type: 'user', round: 3, text: '第三句' })
    expect(readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>).at(-1)!.seq).toBeGreaterThan(after.at(-1)!.seq)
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
    // 新实例 = 工作台重启 / 命令行接手:从 trace 重建
    const again = agent([final('继续')])
    expect(again.history).toEqual(before)
    expect(again.history[0]).toMatchObject({ role: 'user', content: '做一个短片' })
    expect(again.history.filter((message) => message.role === 'tool')).toHaveLength(6)
  })

  it('旧 trace 的 request 带着压缩视图:有逐条事件时不用它,不会把被折叠的对话当成事实', async () => {
    // 模拟一支被压缩视图污染过的 trace:request 里的 messages 缺首条用户消息、回执是占位符
    const file = join(dir, '.state/trace.jsonl')
    mkdirSync(join(dir, '.state'), { recursive: true })
    const event = (seq: number, body: Record<string, unknown>): string => JSON.stringify({ v: 1, seq, at: '2026-01-01T00:00:00.000Z', pid: 1, round: 1, ...body })
    writeFileSync(
      file,
      [
        event(1, { type: 'user', text: '做一个短片' }),
        event(2, { type: 'request', step: 0, system: 'sha256:x', tools: [], messages: [{ role: 'tool', tool_call_id: 'c0', content: '{"ok":true,"note":"较早的回执已从对话里收起,全文在 trace"}' }] }),
        event(3, { type: 'response', step: 0, content: null, toolCalls: [{ id: 'c0', type: 'function', function: { name: 'read_file', arguments: '{"file":"a.js"}' } }] }),
        event(4, { type: 'tool', step: 0, toolCallId: 'c0', name: 'read_file', ok: true, result: '{"ok":true,"text":"真实内容"}' }),
      ].join('\n') + '\n',
    )
    const restored = new TraceLog(dir).state()
    expect(restored.messages[0]).toMatchObject({ role: 'user', content: '做一个短片' })
    expect(restored.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c0', content: '{"ok":true,"text":"真实内容"}' })
    // 视图里的占位符没有被当成对话
    expect(JSON.stringify(restored.messages)).not.toContain('已从对话里收起')
  })

  it('系统注入的消息也进 trace:纠偏、返修提醒与挂起的结算结果恢复后还在', async () => {
    const ask = { role: 'assistant' as const, content: null, tool_calls: [toolCall('q', 'ask_user', { question: '用什么色调?' })] }
    const first = agent([ask])
    expect((await first.send('做一个短片')).status).toBe('paused')
    const again = agent([final('好')])
    expect((await again.answer('暖色')).status).toBe('done')
    const again2 = agent([final('好')])
    // 挂起的结算结果是一条注入的 tool 消息:恢复后还在,模型不会以为那次调用没结果
    expect(again2.history.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual(['q'])
  })

  it('最后一批调用没跑完就中止:恢复时补上"没做完",每个调用都有结果,请求不会被接口拒掉', async () => {
    const file = join(dir, '.state/trace.jsonl')
    mkdirSync(join(dir, '.state'), { recursive: true })
    const event = (seq: number, body: Record<string, unknown>): string => JSON.stringify({ v: 1, seq, at: '2026-01-01T00:00:00.000Z', pid: 1, round: 1, ...body })
    writeFileSync(
      file,
      [
        event(1, { type: 'user', text: '做一个短片' }),
        event(2, {
          type: 'response',
          step: 0,
          content: null,
          toolCalls: [
            { id: 'c0', type: 'function', function: { name: 'read_file', arguments: '{"file":"a.js"}' } },
            { id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"file":"b.js","content":"x"}' } },
          ],
        }),
        event(3, { type: 'tool', step: 0, toolCallId: 'c0', name: 'read_file', ok: true, result: '{"ok":true,"text":"真实内容"}' }),
        event(4, { type: 'done', step: 0, status: 'aborted', text: '已停下' }),
      ].join('\n') + '\n',
    )
    const restored = new TraceLog(dir).state()
    expect(restored.messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual(['c0', 'c1'])
    expect(String(restored.messages.at(-1)!.content)).toContain('没有留下结果')
  })

  it('正等答复的调用不补:恢复出来还是挂起,答复后才有结果', async () => {
    const file = join(dir, '.state/trace.jsonl')
    mkdirSync(join(dir, '.state'), { recursive: true })
    const event = (seq: number, body: Record<string, unknown>): string => JSON.stringify({ v: 1, seq, at: '2026-01-01T00:00:00.000Z', pid: 1, round: 1, ...body })
    writeFileSync(
      file,
      [
        event(1, { type: 'user', text: '做一个短片' }),
        event(2, { type: 'response', step: 0, content: null, toolCalls: [{ id: 'q', type: 'function', function: { name: 'ask_user', arguments: '{"question":"用什么色调?"}' } }] }),
        event(3, { type: 'pause', step: 0, toolCallId: 'q', pause: { kind: 'question', question: '用什么色调?' } }),
      ].join('\n') + '\n',
    )
    const restored = new TraceLog(dir).state()
    expect(restored.pending?.id).toBe('q')
    expect(restored.messages.filter((message) => message.role === 'tool')).toHaveLength(0)
  })

  it('工具产出的图片也进 trace:重启后模型侧还看得到那一步的图,文件没了就整条丢掉', async () => {
    const file = join(dir, '.state/trace.jsonl')
    mkdirSync(join(dir, '.state'), { recursive: true })
    const png = join(dir, 'shot.png')
    writeFileSync(png, Buffer.from('89504e470d0a1a0a', 'hex'))
    const event = (seq: number, body: Record<string, unknown>): string => JSON.stringify({ v: 1, seq, at: '2026-01-01T00:00:00.000Z', pid: 1, round: 1, ...body })
    writeFileSync(
      file,
      [
        event(1, { type: 'user', text: '做一个短片' }),
        event(2, { type: 'response', step: 0, content: null, toolCalls: [{ id: 'c0', type: 'function', function: { name: 'render_stills', arguments: '{}' } }] }),
        event(3, { type: 'tool', step: 0, toolCallId: 'c0', name: 'render_stills', ok: true, result: '{"ok":true}', images: [png] }),
        event(4, { type: 'images', step: 0, paths: [png] }),
      ].join('\n') + '\n',
    )
    // trace 只记路径,不记 base64:事件流不会因为几张图放大几十倍
    expect(readFileSync(file, 'utf8')).not.toContain('base64')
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

  it('撤销的目标是最后一句用户说的话:注入的提醒与图片消息都不算', () => {
    const file = join(dir, '.state/trace.jsonl')
    mkdirSync(join(dir, '.state'), { recursive: true })
    const event = (seq: number, round: number, body: Record<string, unknown>): string => JSON.stringify({ v: 1, seq, at: '2026-01-01T00:00:00.000Z', pid: 1, round, ...body })
    writeFileSync(
      file,
      [
        event(1, 1, { type: 'user', text: '第一句' }),
        event(2, 1, { type: 'done', step: 0, status: 'done', text: '好' }),
        event(3, 2, { type: 'user', text: '第二句' }),
        // 这一轮里注入的纠偏与图片消息都是 user 角色,但不是用户说的话
        event(4, 2, { type: 'inject', message: { role: 'user', content: '已经连续多步片子没有变化' } }),
        event(5, 2, { type: 'images', step: 0, paths: [join(dir, 'missing.png')] }),
      ].join('\n') + '\n',
    )
    expect(new TraceLog(dir).state().undoTarget).toBe(2)
  })

  it('只有旧对话投影的片子:迁进 trace 时按用户消息分轮,带图的回喂不占轮次也不丢', () => {
    mkdirSync(join(dir, '.state'), { recursive: true })
    writeFileSync(
      join(dir, '.state/conversation.json'),
      JSON.stringify({
        messages: [
          { role: 'user', content: '第一句' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'c0', type: 'function', function: { name: 'render_stills', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'c0', content: '{"ok":true}' },
          { role: 'user', content: [{ type: 'text', text: '上一步工具产出的图片(按顺序):' }] },
          { role: 'assistant', content: '做好了' },
          { role: 'user', content: '第二句' },
          { role: 'assistant', content: '改好了' },
        ],
      }),
    )
    const loop = agent([final('继续')])
    // 两句用户说的话各占一轮:撤销才知道该丢掉哪一轮起
    expect(loop.currentRound).toBe(2)
    expect(new TraceLog(dir).state().undoTarget).toBe(2)
    // 带图的回喂消息留着(不占轮次),调用与回执仍然成对
    expect(loop.history.filter((message) => message.role === 'user')).toHaveLength(3)
    expect(loop.history.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual(['c0'])
    expect(loop.history.at(-1)).toMatchObject({ role: 'assistant', content: '改好了' })
  })
})

describe('每轮用量与耗时', () => {
  it('收尾前发一次用量:多次请求相加,含缓存命中与耗时,并写进 trace', async () => {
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
    // trace 里也留一条:工作台重启后还查得到这一轮花了多少
    const traced = readFileSync(join(dir, '.state/trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(traced.find((event) => event.type === 'usage')).toMatchObject({ requests: 2, totalTokens: 2350, cachedTokens: 1700 })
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
    const traced = readFileSync(join(dir, '.state/trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    // 只执行了前 8 个
    expect(traced.filter((event) => event.type === 'tool')).toHaveLength(8)
    // 第 9、10 个当场就有回执:说清楚是超出每步上限,不是"同批在等答复"
    const receipts = traced.filter((event) => event.type === 'inject' && String(event.message?.content).includes('too_many_calls'))
    expect(receipts.map((event) => event.message.tool_call_id)).toEqual(['c8', 'c9'])
    expect(String(receipts[0]?.message.content)).toContain('这一步最多执行 8 个调用')
    // 每个 tool_call 都有结果:恢复出来的对话不会缺一半
    const answered = new Set(traced.filter((event) => event.type === 'tool').map((event) => event.toolCallId))
    for (const call of calls) expect(answered.has(call.id) || receipts.some((event) => event.message.tool_call_id === call.id), call.id).toBe(true)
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
    const traced = readFileSync(join(dir, '.state/trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    // 超时照样记进 trace;模型侧收到一句"拆小再继续"
    expect(traced.some((event) => event.type === 'error' && String(event.message).includes('超时'))).toBe(true)
    const nudge = traced.find((event) => event.type === 'inject' && String(event.message?.content).includes('拆小再继续'))
    expect(String(nudge?.message.content)).toContain('一次回复最多写 3–5 个镜头页')
  })

  it('一直超时:容许两次,第三次就停下来,不会无限重试', async () => {
    const llm: LLM = { chat: async () => { throw new LLMTimeoutError('LLM 请求超时(180000ms):请求超时') } }
    const loop = new Agent({ llm, capabilities: createCapabilities({ env: {}, fetchImpl }), workspace })
    await expect(loop.send('做一个短片')).rejects.toThrow('超时')
    const traced = readFileSync(join(dir, '.state/trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>)
    expect(traced.filter((event) => event.type === 'request')).toHaveLength(3)
    // 三次请求各自记一条;send() 收尾时还会再记一条不带 step 的
    expect(traced.filter((event) => event.type === 'error' && event.step !== undefined)).toHaveLength(3)
  })
})

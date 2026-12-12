import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCapabilities } from '@motionshot/capabilities'
import { filmRecord, humanDecisions, libraryStore, openDatabase, openSqlite, type HumanDecisions } from '@motionshot/store'
import { Agent } from './agent.js'
import { ScriptedLLM, toolCall, type LLMMessage } from './llm.js'
import { FilmWorkspace } from './film-workspace.js'

const FILM = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="shot-one" src="shots/one.html#t=0,2" data-shot="one"></iframe></section>
</body></html>`
const PAGE = '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>'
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'motionshot-draft-'))
  const film = filmOf(dir)
  workspace = film.workspace
  human = film.human
  mkdirSync(join(dir, 'shots'))
  writeFileSync(join(dir, 'film.html'), FILM)
  writeFileSync(join(dir, 'shots/one.html'), PAGE)
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'assets/a.wav'), 'wav')
  mkdirSync(join(dir, '.state/cache/render'), { recursive: true })
  writeFileSync(join(dir, '.state/cache/render/old.mp4'), 'old-segment')
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const inode = (path: string): number => statSync(path).ino
const text = (path: string): string => readFileSync(join(dir, path), 'utf8')
const state = (name: string): unknown => JSON.parse(text(`.state/${name}`))

describe('镜头关键帧索引', () => {
  it('stills.json 记住镜头 → 关键帧;草稿里写,合并后回到片子', () => {
    workspace.attachStill('01', '.state/stills/a.png')
    expect(workspace.stillsByShot()).toEqual({ '01': '.state/stills/a.png' })
    const draft = workspace.beginDraft('返修', 0)
    workspace.attachStill('02', '.state/stills/b.png')
    expect(workspace.stillsByShot()).toEqual({ '01': '.state/stills/a.png', '02': '.state/stills/b.png' })
    expect(existsSync(join(dir, `.state/drafts/${draft.id}/.state/stills.json`))).toBe(true)
    expect(workspace.commitDraft()).toBe(true)
    expect(workspace.stillsByShot()).toEqual({ '01': '.state/stills/a.png', '02': '.state/stills/b.png' })
  })
})

describe('返修草稿', () => {
  it('草稿里的改动不碰真正的文件夹;合并后文件、素材、成片、状态都回去', () => {
    const snapshot = workspace.snapshot('换个标题')
    const draft = workspace.beginDraft('换个标题', snapshot)
    expect(workspace.inDraft).toBe(true)
    expect(workspace.dir).toBe(join(dir, '.state', 'drafts', String(draft.id)))
    expect(workspace.draft()).toMatchObject({ id: draft.id, label: '换个标题', snapshot })

    writeFileSync(workspace.path('shots/one.html'), PAGE.replace('2', '3'))
    writeFileSync(workspace.path('assets/b.wav'), 'new')
    writeFileSync(workspace.path('film.mp4'), 'rendered')
    // 门禁不在文件里了;草稿里写的是仍然随草稿走的工具状态
    writeFileSync(workspace.path('.state/credits.json'), '[{"file":"assets/b.wav","source":"自制","license":"项目自有"}]')
    workspace.appendDecision({ category: 'style', subject: 'x', choice: 'y' })
    workspace.remember('k', '.state/stills/k.png')

    // 真正的文件夹还是开工前的样子;素材与分段缓存是硬链接
    expect(text('shots/one.html')).toBe(PAGE)
    expect(existsSync(join(dir, 'film.mp4'))).toBe(false)
    expect(existsSync(join(dir, '.state/credits.json'))).toBe(false)
    expect(inode(join(workspace.dir, 'assets/a.wav'))).toBe(inode(join(dir, 'assets/a.wav')))
    expect(inode(join(workspace.dir, '.state/cache/render/old.mp4'))).toBe(inode(join(dir, '.state/cache/render/old.mp4')))
    rmSync(workspace.path('assets/a.wav'))

    expect(workspace.commitDraft()).toBe(true)
    expect(workspace.inDraft).toBe(false)
    expect(text('shots/one.html')).toContain('duration: 3')
    expect(existsSync(join(dir, 'film.mp4'))).toBe(true)
    expect(state('credits.json')).toEqual([{ file: 'assets/b.wav', source: '自制', license: '项目自有' }])
    // 草稿里删掉的文件合并后也没有;素材按内容寻址,只增不减(旧快照还要用)
    expect(existsSync(join(dir, 'assets/a.wav'))).toBe(true)
    expect(existsSync(join(dir, 'assets/b.wav'))).toBe(true)
    expect(workspace.decisions().map((decision) => decision.choice)).toEqual(['y'])
    expect(existsSync(join(dir, '.state', 'drafts', String(draft.id)))).toBe(false)
    expect(existsSync(join(dir, '.state/draft.json'))).toBe(false)
    expect(workspace.outName()).toBe(`${dir.split('/').pop()}.mp4`)
  })

  it('成片写到子目录也照样合并回真正的文件夹', () => {
    workspace.beginDraft('子目录成片', workspace.snapshot('子目录成片'))
    mkdirSync(join(workspace.dir, 'build'), { recursive: true })
    writeFileSync(join(workspace.dir, 'build', 'cut.mp4'), 'film')
    expect(workspace.commitDraft()).toBe(true)
    expect(existsSync(join(dir, 'build', 'cut.mp4'))).toBe(true)
  })

  it('源文件清单不含 assets:工作区共享来的素材不算这部片子写了什么', () => {
    expect(workspace.sourceFiles()).toEqual(['film.html', 'shots/one.html'])
    expect(workspace.sourceFiles()).not.toContain('assets/a.wav')
  })

  it('丢掉草稿:真正的文件夹没被动过,对应的快照一并清掉', () => {
    const before = readdirSync(dir).sort()
    const snapshot = workspace.snapshot('改坏')
    workspace.beginDraft('改坏', snapshot)
    writeFileSync(workspace.path('shots/one.html'), 'broken')
    expect(workspace.outName()).toBe(`${dir.split('/').pop()}.mp4`)
    expect(workspace.discardDraft()).toBe(true)
    expect(workspace.dir).toBe(dir)
    expect(text('shots/one.html')).toBe(PAGE)
    expect(readdirSync(dir).sort()).toEqual(before)
    expect(workspace.snapshots()).toEqual([])
    expect(workspace.discardDraft()).toBe(false)
  })

  it('批准不随草稿丢:门禁在库里,草稿的生死不影响它', () => {
    human.approve('look', { summary: '分镜与关键帧' })
    expect(workspace.approved('look'), '刚批准').toBe(true)

    // 这一轮没交付:草稿被丢掉(轮次用尽、用户中止、下一句重新开工都会走到这里)
    workspace.beginDraft('第一轮', workspace.snapshot('第一轮'))
    expect(workspace.approved('look'), '草稿里').toBe(true)
    workspace.discardDraft()
    expect(workspace.approved('look'), '草稿丢掉之后').toBe(true)

    // 下一轮的新草稿继承这份批准,不用重新申请
    workspace.beginDraft('第二轮', workspace.snapshot('第二轮'))
    expect(workspace.approved('look'), '新草稿里').toBe(true)
    workspace.commitDraft()
    expect(workspace.approved('look'), '合并之后').toBe(true)
  })

  it('撤销:草稿进行中丢草稿,否则回到最近一份快照', () => {
    const snapshot = workspace.snapshot('第一轮')
    workspace.beginDraft('第一轮', snapshot)
    expect(workspace.undo()).toEqual({ kind: 'draft', label: '第一轮' })
    expect(workspace.inDraft).toBe(false)
    expect(workspace.snapshots()).toEqual([])

    workspace.snapshot('第二轮')
    writeFileSync(join(dir, 'shots/one.html'), 'changed')
    expect(workspace.undo()).toEqual({ kind: 'snapshot', id: 1, label: '第二轮' })
    expect(text('shots/one.html')).toBe(PAGE)
    expect(workspace.undo()).toBeNull()
  })

  it('没有草稿标记时工作目录就是真正的文件夹;成片名不跟草稿走', () => {
    expect(workspace.dir).toBe(dir)
    workspace.snapshot('x')
    workspace.beginDraft('x', 1)
    // 中途进程重启:从 draft.json 认回草稿
    const again = new FilmWorkspace(dir, workspace.record)
    expect(again.inDraft).toBe(true)
    expect(again.draft()?.label).toBe('x')
  })
})

/** 先有一轮"首次制作"的对话,下一条才算返修:库里一行,加一份分片 */
function seedRound(): void {
  const row = workspace.record.beginRound()
  workspace.record.commitRound(row.id)
  mkdirSync(join(dir, '.state/conversation'), { recursive: true })
  const lines = [
    { v: 1, seq: 1, at: '2026-01-01T00:00:00.000Z', type: 'user', payload: { text: '第一次做' }, view: { kind: 'user', text: '第一次做' } },
    { v: 1, seq: 2, at: '2026-01-01T00:00:00.000Z', type: 'response', payload: { content: '做好了', toolCalls: [] }, view: null },
    { v: 1, seq: 3, at: '2026-01-01T00:00:00.000Z', type: 'done', payload: { status: 'done', text: '做好了' }, view: { kind: 'agent', text: '做好了', status: 'done', draft: null } },
  ]
  writeFileSync(join(dir, '.state/conversation', `${String(row.round).padStart(4, '0')}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
}

function loop(responses: LLMMessage[], events: unknown[] = []): Agent {
  seedRound()
  return new Agent({
    llm: new ScriptedLLM(responses),
    capabilities: createCapabilities({ env: {}, fetchImpl }),
    workspace,
    onEvent: (event) => events.push(event),
  })
}

describe('agent 循环里的草稿', () => {
  it('返修轮:模型交付且合规,草稿合并;成片名按真正的文件夹', async () => {
    const events: unknown[] = []
    const agent = loop(
      [
        { role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content: PAGE.replace('2', '3') })] },
        final('改好了'),
      ],
      events,
    )
    const outcome = await agent.send('换个时长', { snapshotLabel: '换个时长' })
    expect(outcome).toEqual({ status: 'done', text: '改好了', draft: 'committed' })
    expect(events.at(-1)).toMatchObject({ type: 'done', draft: 'committed' })
    expect(text('shots/one.html')).toContain('duration: 3')
    expect(workspace.snapshots()).toHaveLength(1)
    // 对话分片只住在真正的文件夹里:草稿合并、撤销都不搬它
    expect(existsSync(join(dir, '.state/conversation/0002.jsonl'))).toBe(true)
    expect(existsSync(join(dir, '.state/drafts/1/.state/conversation'))).toBe(false)

    // 撤销已合并的一轮:文件和对话都回到这一轮之前,模型不会以为改过
    expect(agent.history.map((message) => message.content)).toEqual(['第一次做', '做好了', '换个时长', null, expect.any(String), '改好了'])
    expect(agent.undo()).toEqual({ kind: 'snapshot', id: 1, label: '换个时长' })
    expect(text('shots/one.html')).toBe(PAGE)
    expect(agent.history.map((message) => message.content)).toEqual(['第一次做', '做好了'])
    // 撤销只改库里的状态:那一轮标成 voided,分片文件留着
    expect(workspace.record.rounds().map((row) => row.status)).toEqual(['committed', 'voided'])
    expect(existsSync(join(dir, '.state/conversation/0002.jsonl'))).toBe(true)
    expect(agent.undo()).toBeNull()
  })

  it('提问卡还挂着时撤销:丢掉草稿,对话回到提问之前', async () => {
    const agent = loop([{ role: 'assistant', content: null, tool_calls: [toolCall('q', 'ask_user', { question: '要多久?' })] }])
    await agent.send('返修', { snapshotLabel: '返修' })
    expect(agent.pending).not.toBeNull()
    expect(agent.undo()).toEqual({ kind: 'draft', label: '返修' })
    expect(agent.pending).toBeNull()
    expect(agent.history.map((message) => message.content)).toEqual(['第一次做', '做好了'])
  })

  it('撤销已合并的一轮:这一轮新出的成片一并撤掉,之前就有的留着;交付说明里的草稿路径换成真实路径', async () => {
    writeFileSync(join(dir, 'old.mp4'), '旧成片')
    writeFileSync(join(dir, 'kept.mp4'), '没动过的成片')
    const change = { role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content: PAGE.replace('2', '3') })] } as LLMMessage
    const agent = new Agent({
      llm: new ScriptedLLM([change, final(`成片:${join(dir, '.state/drafts/1/main.mp4')}`)]),
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      workspace,
      onEvent: (event) => {
        if (event.type === 'tool') {
          writeFileSync(join(workspace.dir, 'main.mp4'), '新成片')
          writeFileSync(join(workspace.dir, 'old.mp4'), '重写的旧成片')
        }
      },
    })
    const outcome = await agent.send('换个做法', { snapshotLabel: '换个做法' })
    expect(outcome.text).toBe(`成片:${join(dir, 'main.mp4')}`)
    expect(agent.history.at(-1)?.content).toBe(outcome.text)
    expect(existsSync(join(dir, 'main.mp4'))).toBe(true)
    expect(workspace.undo()?.kind).toBe('snapshot')
    // 新出的、被这一轮重写的成片都撤掉(它们对不上回退后的源文件);没动过的留着
    expect(existsSync(join(dir, 'main.mp4'))).toBe(false)
    expect(existsSync(join(dir, 'old.mp4'))).toBe(false)
    expect(readFileSync(join(dir, 'kept.mp4'), 'utf8')).toBe('没动过的成片')
  })

  it('模型把工具调用写成了正文:不算交付,让它重发', async () => {
    const agent = loop([final('<tool_calls:1><tool_call:1>log_decision</tool_call:1></tool_calls:1>'), final('做好了')])
    expect((await agent.send('返修', { snapshotLabel: '返修' })).text).toBe('做好了')
  })

  it('返修轮中途提问:改动留在草稿里,答复并交付后才合并', async () => {
    const agent = loop([
      { role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content: PAGE.replace('2', '3') }), toolCall('q', 'ask_user', { question: '要多久?' })] },
      final('好'),
    ])
    expect((await agent.send('返修', { snapshotLabel: '返修' })).status).toBe('paused')
    expect(workspace.inDraft).toBe(true)
    expect(text('shots/one.html')).toBe(PAGE)
    expect((await agent.answer('3 秒')).draft).toBe('committed')
    expect(text('shots/one.html')).toContain('duration: 3')
  })

  it('轮次用尽:草稿保留,真正的文件夹没变;再发一句接着用同一份草稿', async () => {
    const change = (content: string) => ({ role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content })] }) as LLMMessage
    const agent = loop([change(PAGE.replace('2', '5')), change(PAGE.replace('2', '5')), change(PAGE.replace('2', '5')), final('好了')])
    agent.options.maxSteps = 1
    const outcome = await agent.send('改一版', { snapshotLabel: '改一版' })
    expect(outcome.status).toBe('max_steps')
    expect(workspace.inDraft).toBe(true)
    expect(text('shots/one.html')).toBe(PAGE)
    agent.options.maxSteps = 60
    await agent.send('接着做', { snapshotLabel: '接着做' })
    expect(text('shots/one.html')).toContain('duration: 5')
    // 没有重新开工:快照还是第一轮那份,草稿里的改动一路带到交付
    expect(workspace.snapshots().map((item) => item.label)).toEqual(['改一版'])
  })

  it('交付时项目不合规:先让模型修(最多两次),修不好就不合并', async () => {
    const events: unknown[] = []
    const agent = loop([{ role: 'assistant', content: null, tool_calls: [toolCall('g', 'get_workspace', {})] }, final('交付'), final('修好了'), final('还是没修好')], events)
    // 第一个工具跑完后绕过工具把剪辑单改成引用不存在的页面,模拟交付时不合规
    agent.options.onEvent = (event) => {
      events.push(event)
      if (event.type === 'tool') writeFileSync(join(workspace.dir, 'film.html'), FILM.replace('shots/one.html', 'shots/gone.html'))
    }
    const outcome = await agent.send('返修', { snapshotLabel: '返修' })
    expect(outcome.draft).toBe('kept')
    expect(outcome.text).toContain('还没有合并')
    // 三次"交付"各查一次:前两次让模型修,第三次不再拦
    expect(events.filter((event) => (event as { type: string }).type === 'done')).toHaveLength(1)
    expect(workspace.inDraft).toBe(true)
    expect(text('film.html')).toBe(FILM)
  })

  it('修复次数可以收紧:maxFixRounds=0 时不合规直接不合并', async () => {
    const events: unknown[] = []
    const agent = loop([{ role: 'assistant', content: null, tool_calls: [toolCall('g', 'get_workspace', {})] }, final('交付')], events)
    agent.options.maxFixRounds = 0
    agent.options.onEvent = (event) => {
      events.push(event)
      if (event.type === 'tool') writeFileSync(join(workspace.dir, 'film.html'), FILM.replace('shots/one.html', 'shots/gone.html'))
    }
    const outcome = await agent.send('返修', { snapshotLabel: '返修' })
    expect(outcome.draft).toBe('kept')
    expect(events.filter((event) => (event as { type: string }).type === 'done')).toHaveLength(1)
  })
})

describe('assets/ 下自己写的文件', () => {
  it('绘图库、样式与数据算;工具落的素材与 lib/fonts 不算', () => {
    writeFileSync(join(dir, 'assets/scenes.js'), 'window.SCENES = {}')
    writeFileSync(join(dir, 'assets/base.css'), 'body{}')
    writeFileSync(join(dir, 'assets/data.json'), '{}')
    writeFileSync(join(dir, 'assets/voice.mp3'), 'mp3')
    writeFileSync(join(dir, 'assets/one.vtt'), 'WEBVTT')
    mkdirSync(join(dir, 'assets/lib'), { recursive: true })
    writeFileSync(join(dir, 'assets/lib/p5.min.js'), 'p5')
    mkdirSync(join(dir, 'assets/fonts'), { recursive: true })
    writeFileSync(join(dir, 'assets/fonts/fonts.css'), '@font-face{}')

    const refs = workspace.authoredAssetStats().map((file) => file.ref)
    expect(refs).toEqual(expect.arrayContaining(['assets/scenes.js', 'assets/base.css', 'assets/data.json']))
    // 工具落的旁白、逐词时间、第三方库与字体不是这一轮写的画面代码
    for (const ref of ['assets/voice.mp3', 'assets/one.vtt', 'assets/lib/p5.min.js', 'assets/fonts/fonts.css']) expect(refs).not.toContain(ref)
  })

  it('没有 assets/ 时是空的,不抛', () => {
    rmSync(join(dir, 'assets'), { recursive: true, force: true })
    expect(workspace.authoredAssetStats()).toEqual([])
  })

  it('源文件清单仍然不含 assets:空片判断不能把素材算成内容', () => {
    writeFileSync(join(dir, 'assets/scenes.js'), 'window.SCENES = {}')
    expect(workspace.sourceFiles()).not.toContain('assets/scenes.js')
    expect(workspace.authoredAssetStats().map((file) => file.ref)).toContain('assets/scenes.js')
  })
})

describe('草稿合并带走工具状态', () => {
  it('事实台账、配音索引、长片记忆与字体记录:入草稿、合并回去都在', () => {
    for (const name of ['research.json', 'voice-index.json', 'memory.json', 'fonts.json']) {
      writeFileSync(join(dir, '.state', name), JSON.stringify({ from: 'home' }))
    }
    const snapshot = workspace.snapshot('开工前')
    workspace.beginDraft('记台账', snapshot)
    // 这一轮在草稿里写了台账
    writeFileSync(join(workspace.stateDir, 'research.json'), JSON.stringify({ entries: [{ id: 'r1', claim: '装机量 500 台' }] }))
    expect(workspace.commitDraft()).toBe(true)
    expect(state('research.json')).toEqual({ entries: [{ id: 'r1', claim: '装机量 500 台' }] })
    for (const name of ['voice-index.json', 'memory.json', 'fonts.json']) {
      expect(existsSync(join(dir, '.state', name)), name).toBe(true)
    }
  })

  it('真目录里已有状态文件时开草稿不报错:草稿的状态目录要先建好', () => {
    writeFileSync(join(dir, '.state', 'credits.json'), JSON.stringify([{ file: 'assets/a.wav', source: '自制', license: '项目自有' }]))
    expect(() => workspace.beginDraft('第二轮', workspace.snapshot('开工前'))).not.toThrow()
    expect(existsSync(join(workspace.stateDir, 'credits.json'))).toBe(true)
  })
})

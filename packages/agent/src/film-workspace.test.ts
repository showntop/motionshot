import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCapabilities } from '@motionshot/capabilities'
import { filmRecord, humanDecisions, libraryStore, openDatabase, openSqlite, type HumanDecisions } from '@motionshot/store'
import { Agent } from './agent.js'
import { ScriptedLLM, toolCall, type LLMMessage } from './llm.js'
import { FilmWorkspace } from './film-workspace.js'
import { readShard } from './conversation.js'

const FILM = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=640, height=360"></head><body>
<section><iframe id="shot-one" src="shots/one.html#t=0,2" data-shot="one"></iframe></section>
</body></html>`
const PAGE = '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>'
const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
const final = (text: string): LLMMessage => ({ role: 'assistant', content: text })
const hashOf = (value: string): string => createHash('sha256').update(value).digest('hex')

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
  dir = mkdtempSync(join(tmpdir(), 'motionshot-journal-'))
  const film = filmOf(dir)
  workspace = film.workspace
  human = film.human
  mkdirSync(join(dir, 'shots'))
  writeFileSync(join(dir, 'film.html'), FILM)
  writeFileSync(join(dir, 'shots/one.html'), PAGE)
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'assets/a.wav'), 'wav')
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const text = (path: string): string => readFileSync(join(dir, path), 'utf8')
const state = (name: string): unknown => JSON.parse(text(`.state/${name}`))

/** 开工:库里开一轮,之后 workspace 的写入都记进这一轮的变更集 */
function openRound(): string {
  const row = workspace.record.beginRound()
  workspace.beginChanges(row.id)
  return row.id
}

/** 收工:这一轮标成 committed,之后的写入不再记账 */
function closeRound(id: string): void {
  workspace.record.commitRound(id)
  workspace.endChanges()
}

describe('素材索引与渲染记录', () => {
  it('联系表:镜头 id → 关键帧列表,记在库里的素材索引中;换一张就覆盖,多张整组替换', () => {
    workspace.write('.state/stills/a.png', 'png')
    workspace.attachStill('01', '.state/stills/a.png')
    expect(workspace.stillsByShot()).toEqual({ '01': ['.state/stills/a.png'] })
    workspace.write('.state/stills/b.png', 'png')
    workspace.attachStill('01', '.state/stills/b.png')
    expect(workspace.stillsByShot()).toEqual({ '01': ['.state/stills/b.png'] })
    workspace.write('.state/stills/c.png', 'png')
    workspace.write('.state/stills/d.png', 'png')
    workspace.attachStills('01', ['.state/stills/c.png', '.state/stills/d.png'])
    expect(workspace.stillsByShot()).toEqual({ '01': ['.state/stills/c.png', '.state/stills/d.png'] })
    workspace.attachStills('01', [])
    expect(workspace.stillsByShot()).toEqual({})
  })

  it('调用级缓存:同一个键不重复产出;命中记次数;文件没了就当没有', () => {
    const first = workspace.writeAsset(Buffer.from('mp3'), 'mp3', 'voice:1')
    expect(first.created).toBe(true)
    // 同一句话、同一音色:直接用上次那份,不再合成
    expect(workspace.writeAsset(Buffer.from('换一句话'), 'mp3', 'voice:1')).toEqual({ ref: first.ref, created: false })
    expect(workspace.record.findAsset('voice:1')).toMatchObject({ ref: first.ref, hits: 1 })
    // 文件不在了(被删、被撤销回滚):索引跟着作废,下次重新产出
    rmSync(join(dir, first.ref))
    expect(workspace.cached('voice:1')).toBeNull()
    expect(workspace.record.findAsset('voice:1')).toBeNull()
    expect(workspace.writeAsset(Buffer.from('mp3'), 'mp3', 'voice:1').created).toBe(true)
  })

  it('渲染记录:成功记整片键与输出;失败记原因;成片不在了整条作废', () => {
    expect(workspace.rendered()).toBeNull()
    expect(workspace.renderFailure()).toBeNull()
    workspace.write('main.mp4', '成片')
    workspace.rememberRender('k1', 'main.mp4')
    expect(workspace.rendered()).toEqual({ key: 'k1', out: 'main.mp4' })
    workspace.rememberRenderFailure({ out: 'main.mp4', message: '渲染器退出码 1' })
    expect(workspace.renderFailure()).toMatchObject({ out: 'main.mp4', message: '渲染器退出码 1' })
    workspace.remove('main.mp4')
    expect(workspace.rendered()).toBeNull()
    expect(workspace.record.render()).toEqual({ key: null, out: null, failed: null })
  })

  it('成片名按文件夹名取;源文件清单不含 assets', () => {
    expect(workspace.outName()).toBe(`${dir.split('/').pop()}.mp4`)
    expect(workspace.sourceFiles()).toEqual(['film.html', 'shots/one.html'])
  })
})

describe('记账的写入', () => {
  it('没有开着的一轮:写入不记账', () => {
    workspace.write('shots/two.html', PAGE)
    expect(text('shots/two.html')).toBe(PAGE)
    expect(workspace.record.pendingRollbacks()).toEqual([])
    expect(workspace.record.rounds().flatMap((row) => workspace.record.changesOf(row.id))).toEqual([])
  })

  it('开着的一轮:先记一行(改前 hash、改后 hash)再动文件;改前内容进对象库', () => {
    const id = openRound()
    workspace.write('shots/one.html', 'new page')
    const [change] = workspace.record.changesOf(id)
    expect(change).toMatchObject({ path: 'shots/one.html', beforeHash: hashOf(PAGE), afterHash: hashOf('new page') })
    expect(existsSync(join(dir, '.state/objects', hashOf(PAGE)))).toBe(true)
    expect(text('shots/one.html')).toBe('new page')
  })

  it('新建记「改前不存在」,删除记「改后不存在」', () => {
    const id = openRound()
    workspace.write('shots/two.html', PAGE)
    workspace.remove('assets/a.wav')
    expect(workspace.record.changesOf(id).map((change) => [change.path, change.beforeHash, change.afterHash])).toEqual([
      ['shots/two.html', null, hashOf(PAGE)],
      ['assets/a.wav', hashOf('wav'), null],
    ])
  })

  it('内容没变:不记也不写', () => {
    const id = openRound()
    workspace.write('shots/one.html', PAGE)
    expect(workspace.record.changesOf(id)).toEqual([])
  })

  it('缓存、静帧、样片、对话分片、参考与渲染器目录不进变更集', () => {
    const id = openRound()
    for (const file of ['.state/cache/x.json', '.state/stills/a.png', '.state/samples/s.mp4', '.state/conversation/0001.jsonl', '.state/reference/r.png', '.state/spans.jsonl', '.openfilm/cache/x.json']) {
      workspace.write(file, 'x')
    }
    expect(workspace.record.changesOf(id)).toEqual([])
    expect(text('.state/cache/x.json')).toBe('x')
  })

  it('文件名必须全小写;第三方库目录豁免(包自带的 LICENSE 与字体不能改名)', () => {
    expect(() => workspace.write('Shots/One.html', PAGE)).toThrow('文件名必须全小写')
    // 报错要顺手说清正确写法:中文标题写进正文,不要当文件名
    expect(() => workspace.write('Shots/One.html', PAGE)).toThrow(/小写字母.*treatment\.md/)
    expect(() => workspace.path('../escape.html')).toThrow('路径落在片子外')
    workspace.writeVendored('assets/lib/katex/KaTeX_Main-Regular.woff2', 'font')
    expect(text('assets/lib/katex/KaTeX_Main-Regular.woff2')).toBe('font')
    expect(() => workspace.writeVendored('assets/other/LICENSE', 'x')).toThrow('assets/lib/')
  })

  it('小写但有怪字符的名字同样拒掉:shot>01.html 落盘后谁也不会去读它', () => {
    expect(() => workspace.write('shot>01.html', PAGE)).toThrow('不能用的字符')
    expect(() => workspace.write('shots/my file.html', PAGE)).toThrow('不能用的字符')
    expect(existsSync(join(dir, 'shot>01.html'))).toBe(false)
    // 片子根上的成片与导出字幕跟着片名走,中文与大小写都可以
    expect(() => workspace.write('片名.srt', 'x')).not.toThrow()
  })

  it('adopt:把外部写手落在缓存目录的文件搬进片子,搬完记账', () => {
    const id = openRound()
    const staged = join(dir, '.state/cache/staged/render.mp4')
    mkdirSync(dirname(staged), { recursive: true })
    writeFileSync(staged, '成片')
    workspace.adopt('main.mp4', staged)
    expect(existsSync(staged)).toBe(false)
    expect(text('main.mp4')).toBe('成片')
    expect(workspace.record.changesOf(id)).toHaveLength(1)
    // 内容与片子里的完全一样:不记也不搬,暂存文件清掉
    writeFileSync(staged, '成片')
    workspace.adopt('main.mp4', staged)
    expect(existsSync(staged)).toBe(false)
    expect(workspace.record.changesOf(id)).toHaveLength(1)
  })

  it('删掉文件后留下的空目录一并清掉', () => {
    workspace.write('build/cut.mp4', 'film')
    workspace.remove('build/cut.mp4')
    expect(existsSync(join(dir, 'build'))).toBe(false)
  })

  it('人自己写的文件不记账', () => {
    const id = openRound()
    workspace.writeHuman('film.html', '人手改的剪辑单')
    expect(workspace.record.changesOf(id)).toEqual([])
    expect(text('film.html')).toBe('人手改的剪辑单')
  })

  it('createdInRound:只认这一轮新建的;收工之后什么都不算', () => {
    openRound()
    workspace.write('shots/two.html', PAGE)
    expect(workspace.createdInRound('shots/two.html')).toBe(true)
    expect(workspace.createdInRound('shots/one.html')).toBe(false)
    workspace.endChanges()
    expect(workspace.createdInRound('shots/two.html')).toBe(false)
  })
})

describe('撤销一轮', () => {
  it('新建的删掉、改过的还原、没动过的留着;每次只撤最近一轮', () => {
    const first = openRound()
    workspace.write('shots/one.html', 'v2')
    closeRound(first)
    const second = openRound()
    workspace.write('shots/one.html', 'v3')
    workspace.write('shots/two.html', PAGE)
    workspace.remove('assets/a.wav')
    closeRound(second)

    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [2], restored: 3, kept: [] })
    expect(text('shots/one.html')).toBe('v2')
    expect(existsSync(join(dir, 'shots/two.html'))).toBe(false)
    expect(text('assets/a.wav')).toBe('wav')

    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 1, kept: [] })
    expect(text('shots/one.html')).toBe(PAGE)
    expect(workspace.undoLastRound()).toBeNull()
  })

  it('并行的一批轮次一起撤:同一个文件被两个写手先后改过,按写入的相反顺序放回去', () => {
    const first = workspace.record.beginRound({ agentKey: 'shots:b1:1', batchId: 'b1' })
    workspace.beginChanges(first.id)
    workspace.write('shots/one.html', '写手一改的')
    workspace.endChanges()
    const second = workspace.record.beginRound({ agentKey: 'shots:b1:2', batchId: 'b1' })
    workspace.beginChanges(second.id)
    workspace.write('shots/one.html', '写手二改的')
    workspace.write('shots/two.html', PAGE)
    workspace.endChanges()
    workspace.record.commitRound(first.id)
    workspace.record.commitRound(second.id)

    // 用户看到的是「最近一轮」,撤掉的是那一次并行写镜头的整批
    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [1, 2], restored: 3, kept: [] })
    expect(text('shots/one.html')).toBe(PAGE)
    expect(existsSync(join(dir, 'shots/two.html'))).toBe(false)
    // 整批都撤掉了:没有剩下可撤的
    expect(workspace.undoLastRound()).toBeNull()
  })

  it('回滚完的变更从变更集里销掉:再打开片子不会重复回滚', () => {
    const id = openRound()
    workspace.write('shots/two.html', PAGE)
    closeRound(id)
    workspace.undoLastRound()
    expect(workspace.record.changesOf(id)).toEqual([])
    expect(new FilmWorkspace(dir, workspace.record).record.pendingRollbacks()).toEqual([])
    expect(existsSync(join(dir, 'shots/two.html'))).toBe(false)
  })

  it('撤掉的正是开着的那一轮:之后的写入不再记账', () => {
    const id = openRound()
    workspace.write('shots/two.html', PAGE)
    expect(workspace.inRound).toBe(true)
    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 1, kept: [] })
    expect(workspace.inRound).toBe(false)
    workspace.write('shots/three.html', PAGE)
    expect(workspace.record.changesOf(id)).toEqual([])
  })

  it('adopt 搬进来的成片与写出来的素材一起撤掉', () => {
    const id = openRound()
    const staged = join(dir, '.state/cache/staged/render.mp4')
    mkdirSync(dirname(staged), { recursive: true })
    writeFileSync(staged, '成片')
    workspace.adopt('main.mp4', staged)
    workspace.writeAsset(Buffer.from('mp3'), 'mp3')
    closeRound(id)
    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 2, kept: [] })
    expect(existsSync(join(dir, 'main.mp4'))).toBe(false)
    expect(workspace.sourceFiles()).toEqual(['film.html', 'shots/one.html'])
  })
})

describe('人改保护', () => {
  it('这一轮里用户改过的文件保留,这个文件更早的改动也不再回滚', () => {
    openRound()
    workspace.write('shots/one.html', 'v2')
    workspace.write('shots/one.html', 'v3')
    workspace.write('shots/two.html', PAGE)
    // 用户在这一轮里自己改了它
    writeFileSync(join(dir, 'shots/one.html'), '用户手改')
    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 1, kept: ['shots/one.html'] })
    expect(text('shots/one.html')).toBe('用户手改')
    expect(existsSync(join(dir, 'shots/two.html'))).toBe(false)
  })

  it('这一轮里用户删掉的文件不还原', () => {
    openRound()
    workspace.write('shots/one.html', 'v2')
    rmSync(join(dir, 'shots/one.html'))
    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 0, kept: ['shots/one.html'] })
    expect(existsSync(join(dir, 'shots/one.html'))).toBe(false)
  })

  it('人自己写的文件(不记账)算手改:撤销时留着', () => {
    openRound()
    workspace.write('film.html', 'agent 写的剪辑单')
    workspace.writeHuman('film.html', '人手改的剪辑单')
    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 0, kept: ['film.html'] })
    expect(text('film.html')).toBe('人手改的剪辑单')
  })

  it('改前内容找不回来时保留现在这一版', () => {
    openRound()
    workspace.write('shots/one.html', 'v2')
    rmSync(join(dir, '.state/objects', hashOf(PAGE)))
    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 0, kept: ['shots/one.html'] })
    expect(text('shots/one.html')).toBe('v2')
  })
})

describe('崩溃后恢复', () => {
  it('撤销崩在半路:下次打开片子接着回滚没做完的那些', () => {
    const id = openRound()
    workspace.write('shots/one.html', 'v2')
    workspace.write('shots/two.html', PAGE)
    const [first] = workspace.record.changesOf(id)
    workspace.record.undoRound(id)
    // 假设回滚完第一条就崩了:文件已经还原,那一行也销掉了
    writeFileSync(join(dir, 'shots/one.html'), PAGE)
    workspace.record.resolveChange(first!.id)
    expect(workspace.record.pendingRollbacks()).toEqual([{ conversationId: id, round: 1 }])

    const again = new FilmWorkspace(dir, workspace.record)
    expect(again.record.changesOf(id)).toEqual([])
    expect(again.record.pendingRollbacks()).toEqual([])
    expect(text('shots/one.html')).toBe(PAGE)
    expect(existsSync(join(dir, 'shots/two.html'))).toBe(false)
  })

  it('两轮都欠着回滚:按全局从新到旧一起放回去,不会把后写的版本当成用户手改', () => {
    const first = openRound()
    workspace.write('shots/one.html', '写手一')
    workspace.endChanges()
    const second = openRound()
    workspace.write('shots/one.html', '写手二')
    workspace.endChanges()
    // 两轮都标成了撤销,文件却都还没回滚(崩在中间)
    workspace.record.undoRound(first)
    workspace.record.undoRound(second)
    expect(workspace.record.pendingRollbacks()).toHaveLength(2)

    const again = new FilmWorkspace(dir, workspace.record)
    expect(text('shots/one.html')).toBe(PAGE)
    expect(again.record.pendingRollbacks()).toEqual([])
  })

  it('记了行、文件却没落盘(崩在记完与写入之间):不当成人改,也不动它', () => {
    const { id } = workspace.record.beginRound()
    workspace.record.recordChange({ conversationId: id, path: 'shots/one.html', beforeHash: hashOf(PAGE), afterHash: hashOf('没落盘') })
    workspace.record.undoRound(id)
    const again = new FilmWorkspace(dir, workspace.record)
    expect(text('shots/one.html')).toBe(PAGE)
    expect(again.record.changesOf(id)).toEqual([])
  })

  it('变更集丢了:退化成这一轮没提交,文件不动', () => {
    const id = openRound()
    workspace.write('shots/one.html', 'v2')
    workspace.endChanges()
    workspace.record.abandonRound(id)
    const again = new FilmWorkspace(dir, workspace.record)
    expect(again.record.pendingRollbacks()).toEqual([])
    expect(text('shots/one.html')).toBe('v2')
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
    { v: 1, seq: 3, at: '2026-01-01T00:00:00.000Z', type: 'done', payload: { status: 'done', text: '做好了' }, view: { kind: 'agent', text: '做好了', status: 'done' } },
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

const writePage = (content: string): LLMMessage => ({ role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content })] })

describe('agent 循环里的记账与撤销', () => {
  it('返修轮:改动直接落在片子里;撤销后文件与对话都回到这一轮之前', async () => {
    const events: unknown[] = []
    const agent = loop([writePage(PAGE.replace('2', '3')), final('改好了')], events)
    expect(await agent.send('换个时长')).toEqual({ status: 'done', text: '改好了' })
    expect(text('shots/one.html')).toContain('duration: 3')
    expect(workspace.record.rounds().map((row) => row.status)).toEqual(['committed', 'committed'])

    // 撤销:库里那一轮标成撤销,文件按变更集还原;分片文件留着不动
    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [2], restored: 1, kept: [] })
    agent.reload()
    expect(text('shots/one.html')).toBe(PAGE)
    expect(agent.history.map((message) => message.content)).toEqual(['第一次做', '做好了'])
    expect(workspace.record.rounds().map((row) => row.status)).toEqual(['committed', 'voided'])
    expect(existsSync(join(dir, '.state/conversation/0002.jsonl'))).toBe(true)
    // 第一次制作那一轮没改文件:撤掉它只是清掉对话
    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 0, kept: [] })
  })

  it('提问卡还挂着时撤销:对话回到提问之前', async () => {
    const agent = loop([{ role: 'assistant', content: null, tool_calls: [toolCall('q', 'ask_user', { question: '要多久?' })] }])
    expect((await agent.send('返修')).status).toBe('paused')
    expect(agent.pending).not.toBeNull()
    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [2], restored: 0, kept: [] })
    agent.reload()
    expect(agent.pending).toBeNull()
    expect(agent.history.map((message) => message.content)).toEqual(['第一次做', '做好了'])
  })

  it('模型把工具调用写成了正文:不算交付,让它重发', async () => {
    const agent = loop([final('<tool_calls:1><tool_call:1>log_decision</tool_call:1></tool_calls:1>'), final('做好了')])
    expect((await agent.send('返修')).text).toBe('做好了')
  })

  it('返修轮中途提问:改动已经在片子里;答复并交付后这一轮才收尾', async () => {
    const agent = loop([
      { role: 'assistant', content: null, tool_calls: [toolCall('w', 'write_file', { file: 'shots/one.html', content: PAGE.replace('2', '3') }), toolCall('q', 'ask_user', { question: '要多久?' })] },
      final('好'),
    ])
    expect((await agent.send('返修')).status).toBe('paused')
    expect(text('shots/one.html')).toContain('duration: 3')
    expect(workspace.inRound).toBe(true)
    expect((await agent.answer('3 秒')).status).toBe('done')
    expect(workspace.inRound).toBe(false)
    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [2], restored: 1, kept: [] })
    expect(text('shots/one.html')).toBe(PAGE)
  })

  it('轮次用尽:改动留在片子里,撤销能收回去', async () => {
    const agent = loop([writePage(PAGE.replace('2', '5')), writePage(PAGE.replace('2', '5')), writePage(PAGE.replace('2', '5')), final('好了')])
    agent.options.maxSteps = 1
    expect((await agent.send('改一版')).status).toBe('max_steps')
    expect(text('shots/one.html')).toContain('duration: 5')
    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [2], restored: 1, kept: [] })
    expect(text('shots/one.html')).toBe(PAGE)
  })

  it('交付时片子不合规:先让模型修(最多两次),修不好照实交付并说明', async () => {
    const events: unknown[] = []
    const agent = loop([{ role: 'assistant', content: null, tool_calls: [toolCall('g', 'get_workspace', {})] }, final('交付'), final('修好了'), final('还是没修好')], events)
    // 第一个工具跑完后把剪辑单改成引用不存在的页面,模拟交付时不合规
    agent.options.onEvent = (event) => {
      events.push(event)
      if (event.type === 'tool') workspace.write('film.html', FILM.replace('shots/one.html', 'shots/gone.html'))
    }
    const outcome = await agent.send('返修')
    expect(outcome.status).toBe('done')
    expect(outcome.text).toContain('片子还不合规')
    // 三次"交付"各查一次:前两次让模型修,第三次不再拦
    expect(events.filter((event) => (event as { type: string }).type === 'done')).toHaveLength(1)
    // 改动留在片子里:撤销这一轮能收回去
    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [2], restored: 1, kept: [] })
    expect(text('film.html')).toBe(FILM)
  })

  it('修复次数可以收紧:maxFixRounds=0 时不合规直接照实交付', async () => {
    const events: unknown[] = []
    const agent = loop([{ role: 'assistant', content: null, tool_calls: [toolCall('g', 'get_workspace', {})] }, final('交付')], events)
    agent.options.maxFixRounds = 0
    agent.options.onEvent = (event) => {
      events.push(event)
      if (event.type === 'tool') workspace.write('film.html', FILM.replace('shots/one.html', 'shots/gone.html'))
    }
    const outcome = await agent.send('返修')
    expect(outcome.text).toContain('片子还不合规')
    expect(events.filter((event) => (event as { type: string }).type === 'done')).toHaveLength(1)
  })

  it('重开对话:库里的轮次全部标成撤销,文件不动', async () => {
    const agent = loop([writePage(PAGE.replace('2', '3')), final('改好了')])
    await agent.send('返修')
    agent.reset()
    expect(workspace.record.rounds().map((row) => row.status)).toEqual(['voided', 'voided'])
    expect(text('shots/one.html')).toContain('duration: 3')
    expect(agent.history).toEqual([])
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

describe('状态文件跟着变更集走', () => {
  it('台账、记忆与字体记录:这一轮写的,撤销后回到开工前', () => {
    mkdirSync(join(dir, '.state'), { recursive: true })
    writeFileSync(join(dir, '.state/research.json'), JSON.stringify({ from: '开工前' }))
    const id = openRound()
    workspace.writeJson('research.json', { entries: [{ id: 'r1', claim: '装机量 500 台' }] })
    workspace.writeJson('memory.json', { items: [] })
    closeRound(id)
    expect(state('research.json')).toEqual({ entries: [{ id: 'r1', claim: '装机量 500 台' }] })

    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 2, kept: [] })
    expect(state('research.json')).toEqual({ from: '开工前' })
    expect(existsSync(join(dir, '.state/memory.json'))).toBe(false)
  })

  it('门禁在库里:撤销一轮不影响它', () => {
    human.approve('look', { summary: '分镜与关键帧' })
    const id = openRound()
    workspace.write('shots/two.html', PAGE)
    closeRound(id)
    workspace.undoLastRound()
    expect(workspace.approved('look')).toBe(true)
  })
})

describe('保留策略', () => {
  /** 给某一轮写一份分片:用户问一句、模型答一句、收尾 */
  const writeShard = (round: number): void => {
    mkdirSync(join(dir, '.state/conversation'), { recursive: true })
    const lines = [
      { v: 1, seq: round * 10, at: '2026-01-01T00:00:00.000Z', type: 'user', payload: {}, view: { kind: 'user', text: `第 ${round} 轮` } },
      { v: 1, seq: round * 10 + 1, at: '2026-01-01T00:00:00.000Z', type: 'response', payload: {}, view: null },
      { v: 1, seq: round * 10 + 2, at: '2026-01-01T00:00:00.000Z', type: 'done', payload: {}, view: { kind: 'agent', text: '好了', status: 'done' } },
    ]
    writeFileSync(join(dir, `.state/conversation/${String(round).padStart(4, '0')}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
  }

  it('早于最近几轮的分片压成首末两行;还可能被撤销的改前内容留着', () => {
    const first = openRound()
    workspace.write('shots/one.html', PAGE.replace('2', '3'))
    closeRound(first)
    const second = openRound()
    workspace.write('shots/two.html', PAGE)
    closeRound(second)
    for (const round of [1, 2]) writeShard(round)

    expect(workspace.applyRetention({ keepRounds: 1 })).toMatchObject({ shards: [1] })
    expect(readShard(dir, 1).map((event) => event.type)).toEqual(['user', 'done'])
    expect(readShard(dir, 2)).toHaveLength(3)
    // 两轮的变更集都还在:改前内容留着,两轮都撤得回去
    expect(readdirSync(join(dir, '.state/objects'))).toHaveLength(1)
    expect(workspace.undoLastRound()).toEqual({ round: 2, rounds: [2], restored: 1, kept: [] })
    expect(workspace.undoLastRound()).toEqual({ round: 1, rounds: [1], restored: 1, kept: [] })
    expect(text('shots/one.html')).toBe(PAGE)
    expect(existsSync(join(dir, 'shots/two.html'))).toBe(false)
  })

  it('正在写的轮次不压:并行写镜头时它可能比最近几轮都老,压掉就把还在写的对话丢了', () => {
    const first = openRound()
    workspace.write('shots/two.html', PAGE)
    closeRound(first)
    // 第二个写手开着一轮还没收工
    const running = workspace.record.beginRound({ agentKey: 'shots:b1:1', batchId: 'b1' })
    workspace.beginChanges(running.id)
    workspace.write('shots/three.html', PAGE)
    for (const round of [1, 2]) writeShard(round)

    expect(workspace.applyRetention({ keepRounds: 1 })).toMatchObject({ shards: [1] })
    expect(readShard(dir, 1).map((event) => event.type)).toEqual(['user', 'done'])
    expect(readShard(dir, 2)).toHaveLength(3)
  })

  it('每轮收尾顺手做保留策略:旧轮的分片压成首末两行,这一轮的完整过程留着', async () => {
    const agent = loop([final('改好了')])
    process.env.MOTIONSHOT_CONVERSATION_KEEP_ROUNDS = '1'
    try {
      expect(await agent.send('返修')).toEqual({ status: 'done', text: '改好了' })
    } finally {
      delete process.env.MOTIONSHOT_CONVERSATION_KEEP_ROUNDS
    }
    expect(readShard(dir, 1).map((event) => event.type)).toEqual(['user', 'done'])
    expect(readShard(dir, 2).length).toBeGreaterThan(2)
  })
})

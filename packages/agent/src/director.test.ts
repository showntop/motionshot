import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createCapabilities } from '@motionshot/capabilities'
import { writeFilm, type FilmDoc } from '@motionshot/protocol'
import { filmRecord, humanDecisions, libraryStore, openDatabase, openSqlite, type HumanDecisions, type LibraryRecord } from '@motionshot/store'
import { addMemory } from './context.js'
import { budgetFromEnv, runParts } from './director.js'
import { ScriptedLLM, toolCall } from './llm.js'
import { FilmWorkspace } from './film-workspace.js'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

/** 测试里的「用户」:这部片子在库里的记录,以及写人的决定的那条通道(内存库,不落盘) */
function library(): { record: LibraryRecord; human: HumanDecisions } {
  const database = openDatabase(openSqlite(':memory:'))
  const store = libraryStore(database.driver)
  const ws = store.createWorkspace({ slug: 'test' })
  const film = store.createFilm({ workspaceId: ws.id, slug: 'film' })
  return { record: filmRecord(database.driver, film.id), human: humanDecisions(database.driver, film.id) }
}

function filmWithParts(count: number): { dir: string; workspace: FilmWorkspace; record: LibraryRecord; human: HumanDecisions } {
  const dir = mkdtempSync(join(tmpdir(), 'motionshot-director-'))
  dirs.push(dir)
  const { record, human } = library()
  const workspace = new FilmWorkspace(dir, record)
  workspace.ensureFilm()
  workspace.setParts(Array.from({ length: count }, (_, index) => ({ id: `p-0${index + 1}`, title: `第 ${index + 1} 段`, seconds: 120, status: 'todo' as const })))
  return { dir, workspace, record, human }
}

const askApproval = (stage: string) => ({ role: 'assistant' as const, content: null, tool_calls: [toolCall('a', 'request_approval', { stage, summary: '请确认' })] })
const final = (text: string) => ({ role: 'assistant' as const, content: text })

/** 排一份每镜 2 秒的剪辑单:count 个镜头首尾相接,页面文件也建出来 */
function filmWithShots(dir: string, count: number): void {
  mkdirSync(join(dir, 'shots'), { recursive: true })
  writeFileSync(join(dir, 'shots/one.html'), '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>')
  const doc: FilmDoc = {
    width: 1280,
    height: 720,
    lang: 'zh',
    css: '',
    tracks: [
      {
        clips: Array.from({ length: count }, (_, index) => ({
          id: `c-${index + 1}`,
          kind: 'page' as const,
          src: 'shots/one.html',
          at: index * 2,
          start: 0,
          end: 2,
          shot: `s${index + 1}`,
          overrides: [],
          extra: {},
        })),
      },
      { id: 'sound', clips: [] },
    ],
  }
  writeFilm(dir, doc)
}

describe('长片内部拆段', () => {
  it('每段一个干净上下文;不再逐段等用户确认,一段做完接着下一段', async () => {
    const { dir, workspace, record } = filmWithParts(2)
    const capabilities = createCapabilities({ env: {} })

    const llm = new ScriptedLLM([final('第一段做完了'), final('第二段做完了')])
    const result = await runParts({ filmDir: dir, record, llm, capabilities })
    expect(result.stopped).toBeUndefined()
    expect(result.parts.map((run) => [run.id, run.status])).toEqual([['p-01', 'making'], ['p-02', 'making']])
    expect(workspace.parts().map((part) => part.status)).toEqual(['making', 'making'])
    // 第二段的上下文是干净的:第一句话就是"第 2 段"
    const secondUser = llm.requests.at(-1)!.messages.find((message) => message.role === 'user')!.content as string
    expect(secondUser).toContain('第 2 段')
    expect(secondUser).toContain('p-02')
    expect(secondUser).not.toContain('request_approval')
  })

  it('某段做完后片子不合规就停下:不会带着坏片子进入下一段', async () => {
    const { dir, workspace, record } = filmWithParts(2)
    const capabilities = createCapabilities({ env: {} })
    // 模拟上一轮留下的不合规(大写文件名)
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'assets/Photo.PNG'), 'png')

    const result = await runParts({ filmDir: dir, record, llm: new ScriptedLLM([final('一'), final('一'), final('一'), final('一')]), capabilities })
    expect(result.stopped).toContain('不合规')
    expect(result.parts).toHaveLength(1)
    expect(workspace.parts().map((part) => part.status)).toEqual(['making', 'todo'])
    // 改动留在片子里:修好或撤销这一轮再继续
    expect(existsSync(join(dir, 'assets/Photo.PNG'))).toBe(true)

    const again = await runParts({ filmDir: dir, record, llm: new ScriptedLLM([final('一'), final('一'), final('一'), final('一')]), capabilities })
    expect(again.stopped).toContain('不合规')
    expect(again.parts).toHaveLength(1)
  })

  it('提问时默认停下等用户;autoAnswer 才替用户回', async () => {
    const { dir, record, human } = filmWithParts(1)
    const capabilities = createCapabilities({ env: {} })
    const ask = { role: 'assistant' as const, content: null, tool_calls: [toolCall('q', 'ask_user', { question: '用什么色调?' })] }
    const stopped = await runParts({ filmDir: dir, record, llm: new ScriptedLLM([ask]), capabilities })
    expect(stopped.stopped).toContain('在等用户答复')

    const answered = await runParts({ filmDir: dir, record, human, llm: new ScriptedLLM([ask, final('好了')]), capabilities, autoAnswer: true })
    expect(answered.stopped).toBeUndefined()
    expect(answered.parts[0]!.answer).toContain('按你的判断来')
  })

  it('创作阶段确认会停下等用户;autoApprove 才自动批准', async () => {
    const { dir, workspace, record, human } = filmWithParts(1)
    // look 确认绑定执行文档与每一镜的关键帧:先写好分镜并挂上关键帧
    writeFileSync(join(dir, 'storyboard.md'), '## 01 · 开场 · 2s\n画面: 黑底出一行字\n短标题字: 开场\n关键帧: 1s 出字\n')
    mkdirSync(join(dir, '.state/stills'), { recursive: true })
    writeFileSync(join(dir, '.state/stills/01.png'), 'png')
    workspace.attachStill('01', '.state/stills/01.png')
    const stopped = await runParts({ filmDir: dir, record, llm: new ScriptedLLM([askApproval('look')]), capabilities: createCapabilities({ env: {} }) })
    expect(stopped.stopped).toContain('等用户确认')
    expect(workspace.approved('look')).toBe(false)

    const approved = await runParts({ filmDir: dir, record, human, llm: new ScriptedLLM([askApproval('look'), final('交付')]), capabilities: createCapabilities({ env: {} }), autoApprove: true })
    expect(approved.parts[0]!.answer).toBe('可以')
    expect(workspace.approved('look')).toBe(true)
  })

  it('预算用完就停,一段都不多做', async () => {
    const { dir, record } = filmWithParts(2)
    const result = await runParts({ filmDir: dir, record, llm: new ScriptedLLM([final('好')]), capabilities: createCapabilities({ env: {} }), budget: 0 })
    expect(result.parts).toEqual([])
    expect(result.stopped).toContain('预算用完')
    expect(budgetFromEnv({})).toBe(400)
    expect(budgetFromEnv({ MOTIONSHOT_BUDGET: '50' })).toBe(50)
    expect(budgetFromEnv({ MOTIONSHOT_BUDGET: 'x' })).toBe(400)
  })

  it('没有内部拆段的片子:什么都不做', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-director-'))
    dirs.push(dir)
    const { record } = library()
    new FilmWorkspace(dir, record).ensureFilm()
    const result = await runParts({ filmDir: dir, record, llm: new ScriptedLLM([]), capabilities: createCapabilities({ env: {} }) })
    expect(result).toMatchObject({ parts: [], used: 0 })
  })

  it('开工消息带上这一段现有的镜头数:超过 40 镜先拆段', async () => {
    const { dir, record } = filmWithParts(2)
    // 45 镜都落在第 1 段(120 秒)里
    filmWithShots(dir, 45)
    const llm = new ScriptedLLM([final('一'), final('二')])
    await runParts({ filmDir: dir, record, llm, capabilities: createCapabilities({ env: {} }) })
    const first = llm.requests[0]!.messages.find((message) => message.role === 'user')!.content as string
    expect(first).toContain('45 镜')
    expect(first).toContain('plan_parts')
    // 第 2 段没有镜头:照实说,别让它以为已经排好了
    const second = llm.requests.at(-1)!.messages.find((message) => message.role === 'user')!.content as string
    expect(second).toContain('0 镜')
  })

  it('每段开工注入连续性台账;这一段没记新东西就留一条决策记录(只提醒,不拦)', async () => {
    const { dir, workspace, record } = filmWithParts(2)
    const capabilities = createCapabilities({ env: {} })
    addMemory(workspace, { kind: 'term', text: '把「模型」叫「引擎」,全片不改口' })
    addMemory(workspace, { kind: 'technique', text: '字符落位成地平线(第 1 段用过,别再用)' })
    const llm = new ScriptedLLM([final('一'), final('二')])
    const result = await runParts({ filmDir: dir, record, llm, capabilities })
    expect(result.stopped).toBeUndefined()
    const first = llm.requests[0]!.messages.find((message) => message.role === 'user')!.content as string
    expect(first).toContain('[term] 把「模型」叫「引擎」')
    expect(first).toContain('[technique] 字符落位成地平线')
    // 两段都没往台账里记东西:各留一条决策记录,下一段照样开工
    const notes = workspace.decisions().filter((decision) => decision.subject === '连续性台账')
    expect(notes).toHaveLength(2)
    expect(notes[0]!.choice).toContain('没有新增记忆')
  })

  it('段里重新拆了段:后面的段按新的段落表接着做', async () => {
    const { dir, record } = filmWithParts(2)
    const replan = {
      role: 'assistant' as const,
      content: null,
      tool_calls: [
        toolCall('p', 'plan_parts', {
          parts: [
            { id: 'p-01', title: '第 1 段', seconds: 120 },
            { id: 'p-02a', title: '二上', seconds: 60 },
            { id: 'p-02b', title: '二下', seconds: 60 },
          ],
        }),
      ],
    }
    const llm = new ScriptedLLM([replan, final('拆好了'), final('二上做完'), final('二下做完')])
    const result = await runParts({ filmDir: dir, record, llm, capabilities: createCapabilities({ env: {} }) })
    expect(result.stopped).toBeUndefined()
    expect(result.parts.map((run) => run.id)).toEqual(['p-01', 'p-02a', 'p-02b'])
    // 每段只做一次:第 1 段没有记 rendered 也不会被回头重做
    expect(new FilmWorkspace(dir, record).parts().map((part) => part.status)).toEqual(['making', 'making', 'making'])
  })
})

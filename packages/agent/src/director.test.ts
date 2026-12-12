import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createCapabilities } from '@motionshot/capabilities'
import { filmRecord, humanDecisions, libraryStore, openDatabase, openSqlite, type HumanDecisions, type LibraryRecord } from '@motionshot/store'
import { budgetFromEnv, runChapters } from './director.js'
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

function filmWithChapters(count: number): { dir: string; workspace: FilmWorkspace; record: LibraryRecord; human: HumanDecisions } {
  const dir = mkdtempSync(join(tmpdir(), 'motionshot-director-'))
  dirs.push(dir)
  const { record, human } = library()
  const workspace = new FilmWorkspace(dir, record)
  workspace.ensureFilm()
  workspace.setChapters(Array.from({ length: count }, (_, index) => ({ id: `ch-0${index + 1}`, title: `第 ${index + 1} 章`, seconds: 120, status: 'todo' as const })))
  return { dir, workspace, record, human }
}

const askApproval = (stage: string) => ({ role: 'assistant' as const, content: null, tool_calls: [toolCall('a', 'request_approval', { stage, summary: '请确认' })] })
const final = (text: string) => ({ role: 'assistant' as const, content: text })

describe('长片内部拆段', () => {
  it('每段一个干净上下文;不再逐段等用户确认,一段做完接着下一段', async () => {
    const { dir, workspace, record } = filmWithChapters(2)
    const capabilities = createCapabilities({ env: {} })

    const llm = new ScriptedLLM([final('第一段做完了'), final('第二段做完了')])
    const result = await runChapters({ filmDir: dir, record, llm, capabilities })
    expect(result.stopped).toBeUndefined()
    expect(result.chapters.map((run) => [run.id, run.status])).toEqual([['ch-01', 'making'], ['ch-02', 'making']])
    expect(workspace.chapters().map((chapter) => chapter.status)).toEqual(['making', 'making'])
    // 第二段的上下文是干净的:第一句话就是"第 2 段"
    const secondUser = llm.requests.at(-1)!.messages.find((message) => message.role === 'user')!.content as string
    expect(secondUser).toContain('第 2 段')
    expect(secondUser).toContain('ch-02')
    expect(secondUser).not.toContain('request_approval')
  })

  it('某章做完后片子不合规就停下:不会带着坏片子进入下一章', async () => {
    const { dir, workspace, record } = filmWithChapters(2)
    const capabilities = createCapabilities({ env: {} })
    // 模拟上一轮留下的不合规(大写文件名)
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'assets/Photo.PNG'), 'png')

    const result = await runChapters({ filmDir: dir, record, llm: new ScriptedLLM([final('一'), final('一'), final('一'), final('一')]), capabilities })
    expect(result.stopped).toContain('不合规')
    expect(result.chapters).toHaveLength(1)
    expect(workspace.chapters().map((chapter) => chapter.status)).toEqual(['making', 'todo'])
    // 改动留在片子里:修好或撤销这一轮再继续
    expect(existsSync(join(dir, 'assets/Photo.PNG'))).toBe(true)

    const again = await runChapters({ filmDir: dir, record, llm: new ScriptedLLM([final('一'), final('一'), final('一'), final('一')]), capabilities })
    expect(again.stopped).toContain('不合规')
    expect(again.chapters).toHaveLength(1)
  })

  it('提问时默认停下等用户;autoAnswer 才替用户回', async () => {
    const { dir, record, human } = filmWithChapters(1)
    const capabilities = createCapabilities({ env: {} })
    const ask = { role: 'assistant' as const, content: null, tool_calls: [toolCall('q', 'ask_user', { question: '用什么色调?' })] }
    const stopped = await runChapters({ filmDir: dir, record, llm: new ScriptedLLM([ask]), capabilities })
    expect(stopped.stopped).toContain('在等用户答复')

    const answered = await runChapters({ filmDir: dir, record, human, llm: new ScriptedLLM([ask, final('好了')]), capabilities, autoAnswer: true })
    expect(answered.stopped).toBeUndefined()
    expect(answered.chapters[0]!.answer).toContain('按你的判断来')
  })

  it('创作阶段确认会停下等用户;autoApprove 才自动批准', async () => {
    const { dir, workspace, record, human } = filmWithChapters(1)
    const stopped = await runChapters({ filmDir: dir, record, llm: new ScriptedLLM([askApproval('look')]), capabilities: createCapabilities({ env: {} }) })
    expect(stopped.stopped).toContain('等用户确认')
    expect(workspace.approved('look')).toBe(false)

    const approved = await runChapters({ filmDir: dir, record, human, llm: new ScriptedLLM([askApproval('look'), final('交付')]), capabilities: createCapabilities({ env: {} }), autoApprove: true })
    expect(approved.chapters[0]!.answer).toBe('可以')
    expect(workspace.approved('look')).toBe(true)
  })

  it('预算用完就停,一段都不多做', async () => {
    const { dir, record } = filmWithChapters(2)
    const result = await runChapters({ filmDir: dir, record, llm: new ScriptedLLM([final('好')]), capabilities: createCapabilities({ env: {} }), budget: 0 })
    expect(result.chapters).toEqual([])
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
    const result = await runChapters({ filmDir: dir, record, llm: new ScriptedLLM([]), capabilities: createCapabilities({ env: {} }) })
    expect(result).toMatchObject({ chapters: [], used: 0 })
  })
})

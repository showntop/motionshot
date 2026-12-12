import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createCapabilities } from '@motionshot/capabilities'
import { budgetFromEnv, runChapters } from './director.js'
import { ScriptedLLM, toolCall } from './llm.js'
import { FilmWorkspace } from './film-workspace.js'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function filmWithChapters(count: number): { dir: string; workspace: FilmWorkspace } {
  const dir = mkdtempSync(join(tmpdir(), 'motionshot-director-'))
  dirs.push(dir)
  const workspace = new FilmWorkspace(dir)
  workspace.ensureFilm()
  workspace.setChapters(Array.from({ length: count }, (_, index) => ({ id: `ch-0${index + 1}`, title: `第 ${index + 1} 章`, seconds: 120, status: 'todo' as const })))
  return { dir, workspace }
}

const askApproval = (stage: string) => ({ role: 'assistant' as const, content: null, tool_calls: [toolCall('a', 'request_approval', { stage, summary: '请确认' })] })
const final = (text: string) => ({ role: 'assistant' as const, content: text })

describe('长片内部拆段', () => {
  it('每段一个干净上下文;不再逐段等用户确认,一段做完接着下一段', async () => {
    const { dir, workspace } = filmWithChapters(2)
    const capabilities = createCapabilities({ env: {} })

    const llm = new ScriptedLLM([final('第一段做完了'), final('第二段做完了')])
    const result = await runChapters({ filmDir: dir, llm, capabilities })
    expect(result.stopped).toBeUndefined()
    expect(result.chapters.map((run) => [run.id, run.status])).toEqual([['ch-01', 'making'], ['ch-02', 'making']])
    expect(workspace.chapters().map((chapter) => chapter.status)).toEqual(['making', 'making'])
    // 第二段的上下文是干净的:第一句话就是"第 2 段"
    const secondUser = llm.requests.at(-1)!.messages.find((message) => message.role === 'user')!.content as string
    expect(secondUser).toContain('第 2 段')
    expect(secondUser).toContain('ch-02')
    expect(secondUser).not.toContain('request_approval')
  })

  it('某章不合规就停下并保留草稿:不会带着未合并的改动进入下一章(那会把这一章静默丢掉)', async () => {
    const { dir, workspace } = filmWithChapters(2)
    const capabilities = createCapabilities({ env: {} })
    // 模拟上一轮停在半路:草稿里有一处不合规(大写文件名)
    workspace.beginDraft('上一轮', workspace.snapshot('上一轮'))
    mkdirSync(join(workspace.dir, 'assets'), { recursive: true })
    writeFileSync(join(workspace.dir, 'assets/Photo.PNG'), 'png')
    const draftId = workspace.draft()!.id

    const result = await runChapters({ filmDir: dir, llm: new ScriptedLLM([final('一'), final('一'), final('一'), final('一')]), capabilities })
    expect(result.stopped).toContain('没有合并')
    expect(result.chapters).toHaveLength(1)
    expect(workspace.inDraft).toBe(true)
    // 草稿没被丢:下一轮接着修的是同一份
    expect(workspace.draft()!.id).toBe(draftId)
    expect(existsSync(join(workspace.draftDir, 'assets/Photo.PNG'))).toBe(true)
    expect(workspace.chapters().map((chapter) => chapter.status)).toEqual(['making', 'todo'])

    const again = await runChapters({ filmDir: dir, llm: new ScriptedLLM([final('一'), final('一'), final('一'), final('一')]), capabilities })
    expect(again.stopped).toContain('没有合并')
    expect(workspace.draft()!.id).toBe(draftId)
  })

  it('提问时默认停下等用户;autoAnswer 才替用户回', async () => {
    const { dir } = filmWithChapters(1)
    const capabilities = createCapabilities({ env: {} })
    const ask = { role: 'assistant' as const, content: null, tool_calls: [toolCall('q', 'ask_user', { question: '用什么色调?' })] }
    const stopped = await runChapters({ filmDir: dir, llm: new ScriptedLLM([ask]), capabilities })
    expect(stopped.stopped).toContain('在等用户答复')

    const answered = await runChapters({ filmDir: dir, llm: new ScriptedLLM([ask, final('好了')]), capabilities, autoAnswer: true })
    expect(answered.stopped).toBeUndefined()
    expect(answered.chapters[0]!.answer).toContain('按你的判断来')
  })

  it('创作阶段确认会停下等用户;autoApprove 才自动批准', async () => {
    const { dir, workspace } = filmWithChapters(1)
    const stopped = await runChapters({ filmDir: dir, llm: new ScriptedLLM([askApproval('look')]), capabilities: createCapabilities({ env: {} }) })
    expect(stopped.stopped).toContain('等用户确认')
    expect(workspace.approved('look')).toBe(false)

    const approved = await runChapters({ filmDir: dir, llm: new ScriptedLLM([askApproval('look'), final('交付')]), capabilities: createCapabilities({ env: {} }), autoApprove: true })
    expect(approved.chapters[0]!.answer).toBe('可以')
    expect(workspace.approved('look')).toBe(true)
  })

  it('预算用完就停,一段都不多做', async () => {
    const { dir } = filmWithChapters(2)
    const result = await runChapters({ filmDir: dir, llm: new ScriptedLLM([final('好')]), capabilities: createCapabilities({ env: {} }), budget: 0 })
    expect(result.chapters).toEqual([])
    expect(result.stopped).toContain('预算用完')
    expect(budgetFromEnv({})).toBe(400)
    expect(budgetFromEnv({ MOTIONSHOT_BUDGET: '50' })).toBe(50)
    expect(budgetFromEnv({ MOTIONSHOT_BUDGET: 'x' })).toBe(400)
  })

  it('没有内部拆段的片子:什么都不做', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-director-'))
    dirs.push(dir)
    new FilmWorkspace(dir).ensureFilm()
    const result = await runChapters({ filmDir: dir, llm: new ScriptedLLM([]), capabilities: createCapabilities({ env: {} }) })
    expect(result).toMatchObject({ chapters: [], used: 0 })
  })
})

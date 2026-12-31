import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCapabilities } from '@motionshot/capabilities'
import { filmRecord, libraryStore, openDatabase, openSqlite, type LibraryRecord } from '@motionshot/store'
import { toolCall, type LLM, type LLMMessage, type LLMRequest } from './llm.js'
import { readShard } from './conversation.js'
import { FilmWorkspace } from './film-workspace.js'
import { writeMaterials } from './materials.js'
import { runShots, shotWorkersFromEnv } from './shots.js'
import { shotWorkerTools } from './tools/index.js'

const PAGE = '<script>window.film = { duration: 2, ready: Promise.resolve(), frame(t) {} };</script>'
const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch

let dir = ''
let record: LibraryRecord

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'motionshot-shots-'))
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const ws = library.createWorkspace({ slug: 'test' })
  const film = library.createFilm({ workspaceId: ws.id, slug: 'film' })
  record = filmRecord(database.driver, film.id)
  new FilmWorkspace(dir, record).ensureFilm()
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/**
 * 扮演写手的模型:第一条消息里读出分到哪几镜,一次把它们写出来,并故意越界写一个共享文件;
 * 看到工具回执后收尾。
 */
function writerLLM(): LLM {
  return {
    chat: async (request: LLMRequest): Promise<LLMMessage> => {
      const first = request.messages.find((message) => message.role === 'user')
      const text = typeof first?.content === 'string' ? first.content : ''
      const ids = [...text.matchAll(/id=([a-z0-9-]+)/g)].map((match) => match[1]!)
      if (request.messages.some((message) => message.role === 'tool')) return { role: 'assistant', content: `写完了:${ids.join('、')}` }
      return {
        role: 'assistant',
        content: null,
        tool_calls: [
          ...ids.map((id) => toolCall(`w-${id}`, 'write_file', { file: `shots/${id}.html`, content: PAGE })),
          toolCall('bad', 'write_file', { file: 'common.js', content: '// 越界' }),
        ],
      }
    },
  }
}

const shots = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `s${index + 1}`, title: `第 ${index + 1} 镜`, seconds: 2 }))

describe('写手的工具与写路径白名单', () => {
  it('只给写页、读文件、出静帧与查参考这几样;剪辑单、旁白、素材、门禁与成片渲染都不给', () => {
    const names = shotWorkerTools().map((tool) => tool.name).sort()
    expect(names).toEqual(['edit_file', 'get_workspace', 'list_files', 'list_materials', 'read_file', 'read_reference', 'recall', 'render_stills', 'write_file'])
    for (const forbidden of ['put_film', 'patch_film', 'generate_voice', 'voice_cues', 'make_audio', 'get_media', 'use_lib', 'render_film', 'review_film', 'request_approval', 'ask_user', 'delete_file']) {
      expect(names).not.toContain(forbidden)
    }
  })

  it('写手动态裁剪:传入工作区且无用户附件时隐藏 list_materials(9 具 → 8 具),有附件时自动暴露', () => {
    const workspace = new FilmWorkspace(dir, record)
    const withoutAttach = shotWorkerTools(workspace).map((tool) => tool.name).sort()
    expect(withoutAttach).toHaveLength(8)
    expect(withoutAttach).not.toContain('list_materials')

    writeMaterials(workspace, {
      items: [{ file: 'assets/ref.png', sha256: 'a', name: 'ref.png', kind: 'image', usage: 'material', decidedBy: 'user', reason: null, at: '2026-01-01T00:00:00.000Z' }],
    })
    const withAttach = shotWorkerTools(workspace).map((tool) => tool.name).sort()
    expect(withAttach).toHaveLength(9)
    expect(withAttach).toContain('list_materials')
  })

  it('几个写手同时写:缺省 3 个,环境变量可改,封顶 8 个', () => {
    expect(shotWorkersFromEnv({})).toBe(3)
    expect(shotWorkersFromEnv({ MOTIONSHOT_SHOT_WORKERS: '5' })).toBe(5)
    expect(shotWorkersFromEnv({ MOTIONSHOT_SHOT_WORKERS: '99' })).toBe(8)
    expect(shotWorkersFromEnv({ MOTIONSHOT_SHOT_WORKERS: 'abc' })).toBe(3)
  })
})

describe('并行写镜头', () => {
  it('镜头分给几个写手同时写;每人只写自己那几页,越界写入被拒;同一批的轮次撤销时一起撤', async () => {
    const result = await runShots({
      filmDir: dir,
      shots: shots(4),
      record,
      llm: writerLLM(),
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      workers: 2,
      budget: 100,
    })

    expect(result.workers.map((worker) => worker.status)).toEqual(['done', 'done'])
    expect(result.workers.map((worker) => worker.shots)).toEqual([
      ['s1', 's2'],
      ['s3', 's4'],
    ])
    expect(result.missing).toEqual([])
    // 四页都写出来了,越界的共享文件一个字节都没落
    for (const id of ['s1', 's2', 's3', 's4']) expect(readFileSync(join(dir, 'shots', `${id}.html`), 'utf8')).toBe(PAGE)
    expect(existsSync(join(dir, 'common.js'))).toBe(false)

    // 库里的两轮:同一个批次、各有各的键,都已收工
    const rounds = record.rounds()
    expect(rounds.map((row) => [row.agentKey, row.batchId, row.status])).toEqual([
      ['shots:' + result.batchId + ':1', result.batchId, 'committed'],
      ['shots:' + result.batchId + ':2', result.batchId, 'committed'],
    ])
    // 越界那一次调用记在分片里,回执是失败
    const denied = rounds.flatMap((row) => readShard(dir, row.round)).filter((event) => event.type === 'tool' && event.payload.name === 'write_file' && event.payload.ok === false)
    expect(denied).toHaveLength(2)
    expect(String(denied[0]!.payload.result)).toContain('只能写自己分到的镜头页')

    // 用户撤销「这一轮」:整批一起撤,四页都没了
    const workspace = new FilmWorkspace(dir, record)
    expect(workspace.undoLastRound()).toMatchObject({ rounds: [1, 2], kept: [] })
    for (const id of ['s1', 's2', 's3', 's4']) expect(existsSync(join(dir, 'shots', `${id}.html`))).toBe(false)
  })

  it('镜头 id 不合法或重复:开跑之前就拒绝', async () => {
    const base = { filmDir: dir, record, llm: writerLLM(), capabilities: createCapabilities({ env: {}, fetchImpl }) }
    await expect(runShots({ ...base, shots: [{ id: 'Shot One', title: '大写与空格' }] })).rejects.toThrow(/小写字母/)
    await expect(
      runShots({
        ...base,
        shots: [
          { id: 's1', title: '一' },
          { id: 's1', title: '又一' },
        ],
      }),
    ).rejects.toThrow(/不能重复/)
    await expect(runShots({ ...base, shots: [] })).rejects.toThrow(/没有要写的镜头/)
  })

  it('一个写手出错不影响别的写手;没写出来的镜头在 missing 里点名', async () => {
    let calls = 0
    const llm: LLM = {
      chat: async (request: LLMRequest): Promise<LLMMessage> => {
        calls++
        const first = request.messages.find((message) => message.role === 'user')
        const text = typeof first?.content === 'string' ? first.content : ''
        // 第二个写手一开工就炸
        if (text.includes('id=s3')) throw new Error('模型接口挂了')
        const ids = [...text.matchAll(/id=([a-z0-9-]+)/g)].map((match) => match[1]!)
        if (request.messages.some((message) => message.role === 'tool')) return { role: 'assistant', content: '写完了' }
        return { role: 'assistant', content: null, tool_calls: ids.map((id) => toolCall(`w-${id}`, 'write_file', { file: `shots/${id}.html`, content: PAGE })) }
      },
    }
    const result = await runShots({ filmDir: dir, shots: shots(4), record, llm, capabilities: createCapabilities({ env: {}, fetchImpl }), workers: 2, budget: 100 })
    expect(result.workers.map((worker) => worker.status)).toEqual(['done', 'error'])
    expect(result.workers[1]!.error).toContain('模型接口挂了')
    expect(result.missing).toEqual(['s3', 's4'])
    expect(existsSync(join(dir, 'shots/s1.html'))).toBe(true)
    expect(calls).toBeGreaterThan(0)
  })

  it('预算用完:还在跑的写手停下,已经写出来的页面留着', async () => {
    mkdirSync(join(dir, 'shots'), { recursive: true })
    const llm: LLM = {
      chat: async (request: LLMRequest): Promise<LLMMessage> => {
        const first = request.messages.find((message) => message.role === 'user')
        const text = typeof first?.content === 'string' ? first.content : ''
        const ids = [...text.matchAll(/id=([a-z0-9-]+)/g)].map((match) => match[1]!)
        // 每一页都单独发一次调用:预算只有 1,第二个写手在第一次调用之后就被叫停
        return { role: 'assistant', content: null, tool_calls: [toolCall(`w-${ids[0]}`, 'write_file', { file: `shots/${ids[0]}.html`, content: PAGE })] }
      },
    }
    const result = await runShots({ filmDir: dir, shots: shots(2), record, llm, capabilities: createCapabilities({ env: {}, fetchImpl }), workers: 2, budget: 1 })
    expect(result.used).toBeGreaterThan(1)
    expect(result.workers.some((worker) => worker.status === 'aborted')).toBe(true)
  })
})

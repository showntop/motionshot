// @motionshot/agent — 并行写镜头:把一批镜头分给几个写手同时写。
// 每个写手一轮、上下文干净、只写自己那几页(工具白名单 + 写路径白名单);剪辑单、旁白、配乐、素材与门禁
// 仍由主对话在写手收工之后统一做。同一批的轮次带同一个批次号:用户撤销「这一轮」时整批一起撤。
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Capabilities } from '@motionshot/capabilities'
import { lemoPackInfo, listReferences, type ReferenceOptions } from '@motionshot/guides'
import type { PlanShot } from '@motionshot/protocol'
import type { LibraryRecord } from '@motionshot/store'
import { Agent, type AgentEvent } from './agent.js'
import { budgetFromEnv } from './director.js'
import { FilmWorkspace } from './film-workspace.js'
import type { LLM } from './llm.js'
import { shotWorkerPrompt } from './prompt.js'
import { shotWorkerTools } from './tools/index.js'
import { qualityProfile, type WriteGuard } from './tools/shared.js'

/** 一个要写的镜头:与分镜表里的镜头同形,id 已经补齐 */
export interface ShotSpec extends PlanShot {
  /** 镜头 id:页面写在 shots/<id>.html;分镜表里没给就按顺序补 01、02… */
  id: string
}

export interface RunShotsOptions {
  filmDir: string
  /** 要写的镜头:分镜表里的那一批;每个写手分到其中连续的一段 */
  shots: PlanShot[]
  /** 这部片子在库里的记录:每个写手各开一轮,变更集按轮记 */
  record: LibraryRecord
  llm: LLM
  capabilities: Capabilities
  references?: ReferenceOptions
  /** 几个写手同时写;缺省读 MOTIONSHOT_SHOT_WORKERS,再缺省 3 */
  workers?: number
  /** 整批的工具调用预算;缺省读 MOTIONSHOT_BUDGET,再缺省 400。用完就让还在跑的写手停下 */
  budget?: number
  /** 每个写手最多的工具轮次 */
  maxSteps?: number
  /** 这一批的批次号;缺省随机生成。同一批的轮次撤销时一起撤 */
  batchId?: string
  /** 用户中止这一轮时传入:还在跑的写手跟着停下,已经写好的页面留着 */
  signal?: AbortSignal
  onEvent?: (worker: { key: string; shots: string[] }, event: AgentEvent) => void
}

export interface ShotWorkerRun {
  /** 这个写手在库里的键(agent_key) */
  key: string
  shots: string[]
  status: 'done' | 'max_steps' | 'aborted' | 'paused' | 'error'
  /** 写手收尾时说的话 */
  text?: string
  /** 这个写手用掉的工具调用数 */
  used: number
  /** 出错时的原因 */
  error?: string
}

export interface RunShotsResult {
  batchId: string
  workers: ShotWorkerRun[]
  /** 这一批一共用掉的工具调用数 */
  used: number
  budget: number
  /** 收工时页面还不存在的镜头 id:主对话要补写或重跑这一批 */
  missing: string[]
}

/** 几个写手同时写:每次调用时读环境变量;没配或配错按缺省的 3 个 */
export function shotWorkersFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOTIONSHOT_SHOT_WORKERS?.trim()
  const asked = raw ? Number(raw) : Number.NaN
  return Number.isInteger(asked) && asked >= 1 ? Math.min(asked, 8) : 3
}

/** 镜头 id 只能是小写字母、数字与连字符:它要当文件名用,也要进剪辑单 */
const SHOT_ID = /^[a-z0-9][a-z0-9-]*$/

/** 分镜表里的镜头补齐 id:没给的按顺序补 01、02…(与提案里「没给就按顺序补」的约定一致) */
export function normalizeShots(shots: PlanShot[]): ShotSpec[] {
  return shots.map((shot, index) => ({ ...shot, id: (shot.id ?? '').trim() || String(index + 1).padStart(2, '0') }))
}

/** 把镜头按顺序切成几份,每份镜头数尽量相等 */
function chunk<T>(items: T[], parts: number): T[][] {
  const out: T[][] = []
  const size = Math.ceil(items.length / parts)
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size))
  return out
}

/** 给写手的第一条消息:分到哪几镜、每一镜讲什么、页面写在哪 */
function brief(shots: ShotSpec[]): string {
  const lines = shots.map((shot, index) => {
    const seconds = typeof shot.seconds === 'number' && shot.seconds > 0 ? `,约 ${Math.round(shot.seconds * 10) / 10} 秒(window.film.duration 用它)` : ''
    return `${index + 1}. id=${shot.id} 《${shot.title}》${seconds}${shot.say ? ` —— ${shot.say}` : ''}`
  })
  return `这是并行写镜头:你负责其中 ${shots.length} 个镜头页,别的不归你管。页面写在 shots/<id>.html,只写这几个 id。
片子目录里已有 treatment.md(方案)与执行文档(文案驱动是 script.md,画面驱动是 storyboard.md),可能还有别的镜头页与共享文件:先读这两份和你分到的拍,再读一个已有的镜头页,沿用配色、字体、版式与节奏;共享文件只读不写。

你分到的镜头:
${lines.join('\n')}

写完每一页都用 render_stills 自己看一眼(风格、文字、构图),有问题就改。全部写完后用三五句说明:每页写了什么、看过静帧没有、还缺什么。`
}

/**
 * 并行写一批镜头页。返回每个写手的结果与还没写出来的镜头;写手出错不影响别的写手。
 * 调用方(命令行、工作台)负责在这之后排剪辑单、合成旁白与渲染——写手不碰那些。
 */
export async function runShots(options: RunShotsOptions): Promise<RunShotsResult> {
  if (!Array.isArray(options.shots) || options.shots.length === 0) throw new Error('没有要写的镜头:先给出镜头清单')
  const shots = normalizeShots(options.shots)
  const ids = shots.map((shot) => shot.id)
  const bad = ids.filter((id) => !SHOT_ID.test(id))
  if (bad.length > 0) throw new Error(`镜头 id 只能用小写字母、数字和连字符:${bad.join('、')}`)
  if (new Set(ids).size !== ids.length) throw new Error(`镜头 id 不能重复:${ids.filter((id, index) => ids.indexOf(id) !== index).join('、')}`)

  const batchId = options.batchId ?? `shots-${randomUUID().slice(0, 8)}`
  const budget = options.budget ?? budgetFromEnv()
  const groups = chunk(shots, Math.min(options.workers ?? shotWorkersFromEnv(), shots.length))
  // 决策审计:这一批怎么分的,事后查得到
  options.record.appendDecision({
    category: 'agent',
    subject: '并行写镜头',
    choice: `${groups.length} 个写手写 ${ids.length} 个镜头`,
    reason: groups.map((group) => group.map((shot) => shot.id).join('+')).join(' | '),
  })
  const references = { ...options.references, workspaceDir: options.references?.workspaceDir ?? resolve(options.filmDir, '..') }
  const prompt = (): string => {
    const listed = listReferences({ ...references, filmDir: options.filmDir }, '').map(({ id, kind, title, description, source }) => ({ id, kind, title, description, source }))
    const pack = lemoPackInfo(references)
    return shotWorkerPrompt({ references: listed, externalStyles: pack ? { count: pack.styles, indexId: pack.indexId } : null })
  }
  let used = 0

  const runs = await Promise.all(
    groups.map(async (group, index): Promise<ShotWorkerRun> => {
      const key = `shots:${batchId}:${index + 1}`
      const shotsOf = group.map((shot) => shot.id)
      const allowed = new Set(shotsOf.map((id) => `shots/${id}.html`))
      const writeGuard: WriteGuard = (rel) =>
        allowed.has(rel) ? null : `这个写手只能写自己分到的镜头页:${[...allowed].join('、')}。别的文件由主对话或别的写手负责。`
      // 每个写手一份自己的工作区实例:开着哪一轮是实例自己的状态,变更集按轮记在库里
      const workspace = new FilmWorkspace(options.filmDir, options.record)
      const tools = shotWorkerTools(workspace)
      let mine = 0
      const agent = new Agent({
        llm: options.llm,
        capabilities: options.capabilities,
        workspace,
        tools,
        system: () => prompt(),
        agentKey: key,
        batchId,
        writeGuard,
        timelineLabel: key,
        maxSteps: options.maxSteps ?? qualityProfile().maxSteps,
        onEvent: (event) => {
          if (event.type === 'tool') {
            used++
            mine++
          }
          options.onEvent?.({ key, shots: shotsOf }, event)
          // 预算用完:还在跑的写手停下,已经做完的改动留在片子里
          if (used > budget) agent.abort()
        },
      })
      // 用户中止这一轮:写手跟着停(已经写好的页面留着,撤销整批一起撤)
      const onAbort = (): void => agent.abort()
      options.signal?.addEventListener('abort', onAbort)
      try {
        const outcome = await agent.send(brief(group))
        return { key, shots: shotsOf, status: outcome.status, text: outcome.text, used: mine }
      } catch (error) {
        // 一个写手出错不影响别的:这一轮已经记进分片,改动留在片子里
        return { key, shots: shotsOf, status: 'error', used: mine, error: error instanceof Error ? error.message : String(error) }
      } finally {
        options.signal?.removeEventListener('abort', onAbort)
      }
    }),
  )

  const missing = ids.filter((id) => !existsSync(join(options.filmDir, 'shots', `${id}.html`)))
  return { batchId, workers: runs, used, budget, missing }
}

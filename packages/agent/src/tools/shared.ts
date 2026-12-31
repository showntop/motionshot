// @motionshot/agent — 工具共用的小工具:类型、参数 schema、结果包装、路径守卫与工作区读取。
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type { Capabilities } from '@motionshot/capabilities'
import { listReferences, type Reference, type ReferenceOptions } from '@motionshot/guides'
import { FILM_FILE, SCRIPT_FILE, STORYBOARD_FILE, parseFilm, workspaceOf, readFilmMeta, readPage, readPlan, readProject, readWorkspaceInfo, serializeFilm, validName, VOICE_FILE, type Clip, type FilmDoc, type Issue, type Override, type PlanOption, type StyleOption } from '@motionshot/protocol'
import { modeOf, scriptStatus, type LookApproval } from '../script.js'
import { probe } from '@motionshot/review'
import { overrideEntry, overrideField } from '@motionshot/store'
import { FilmWorkspace, type Stage } from '../film-workspace.js'
import { usageOf } from '../materials.js'
import type { LLM } from '../llm.js'

/** 提案里的方案与风格类型放在 protocol:studio 的界面也要读 */
export type { PlanOption, PlanShot, StyleOption, CheckpointDecision } from '@motionshot/protocol'

export interface Pause {
  kind: 'question' | 'approval' | 'options'
  question: string
  options?: string[]
  stage?: Stage
  /** kind='options' 时这一问在选什么 */
  subject?: 'structure' | 'style'
  /** kind='options' 时的候选分镜版本 */
  plans?: PlanOption[]
  /** kind='options' 时的候选风格 */
  styles?: StyleOption[]
  /** kind='approval' 且 stage='look' 时:发起确认那一刻的分镜文档与关键帧快照(界面据此标出等待期间被改过的镜头) */
  look?: LookApproval
}

export interface ToolResult {
  ok: boolean
  [key: string]: unknown
}

/** 托管时替用户回的那一句:提问按自己的判断办,候选挑推荐的那一版,门禁批准 */
export const AUTO_ANSWER = '按你的判断来,事实只用策划里给的'

/**
 * 托管(无人值守)时替用户答复一个挂起:返回要回给模型的话与结构化选项 id。
 * 事实只用策划里给过的:模型自己编事实是托管最大的风险,这句话是给它划的线。
 * 候选里没有推荐项就挑第一个(工具保证至少两个候选)。
 */
export function autoReply(pause: Pause): { text: string; choice?: string } {
  if (pause.kind === 'approval') return { text: '可以', choice: 'approve' }
  if (pause.kind === 'options') {
    const candidates = [...(pause.plans ?? []), ...(pause.styles ?? [])]
    const picked = candidates.find((item) => item.recommended) ?? candidates[0]
    if (!picked) return { text: AUTO_ANSWER }
    return { text: `选「${'title' in picked ? picked.title : picked.name}」`, choice: picked.id }
  }
  return { text: AUTO_ANSWER }
}

export interface ToolRun {
  result: ToolResult
  /** 给模型看的图片(绝对路径) */
  images: string[]
  pause?: Pause
  /** 这个工具新开了一部片子:agent 据此在对话里留一张「去《片名》」的卡片 */
  film?: string
}

/**
 * 写路径白名单:并行写镜头的写手只能写自己那几个镜头页。
 * 传入片子内相对路径,返回 null 表示可以写,返回一句话就是拒绝的理由(原样回给模型)。
 */
export type WriteGuard = (rel: string) => string | null

/** 长工具自己的进度:做完几段、共几段,其中几段是命中缓存直接复用的。
 *  界面据此显示「渲染画面 12/71」;算剩余时间只能按真正渲出来的段算,复用是瞬间的事,算进速率会给出「快好了」的假象 */
export interface ToolProgress {
  done: number
  total: number
  reused: number
}

export interface ToolContext {
  workspace: FilmWorkspace
  /** 这一轮在讨论哪一层:工作区层(聊共同约束、开新片子)还是某部片子;缺省是片子 */
  scope?: 'film' | 'workspace' | 'styles'
  capabilities: Capabilities
  /** 参考从哪来:片子自带的指南、案例目录、外部风格包 */
  references: ReferenceOptions
  /** 用户中止一轮后为 aborted:耗时的工具(渲染)据此打断在途的子进程 */
  signal?: AbortSignal
  /** 审片用:换一个干净上下文看片时需要的模型 */
  llm?: LLM
  /** 写路径白名单:给了就只放行它允许的路径(并行写镜头的写手只写自己那几页) */
  writeGuard?: WriteGuard
  /** 长工具报进度用的口子;没给就不报(后台任务、命令行不需要) */
  progress?: (update: ToolProgress) => void
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  /**
   * 只读:不写片子里的任何东西(读文件、查清单、算一算)。
   * 只读工具永远不会被"同一个调用重复发"拦下——重读一遍没有副作用,拦它只会把模型逼去换假参数。
   * 留痕(决策日志)不算写:它不改变模型读得到的东西。
   */
  readOnly?: boolean
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolRun>
}

/** 一次读进来的参考最多多少字符;超了截断并说明 */
export const MAX_REFERENCE_CHARS = 60_000
/** read_file 一次最多读多少字符:低于单条回执进对话的上限,免得读回来又被截掉 */
export const READ_FILE_DEFAULT_CHARS = 12_000
/** list_files 一次最多列多少条 */
export const LIST_FILES_LIMIT = 200
export const POSTER = 'poster.png'

export function stamp(seconds: number): string {
  const ms = Math.round(seconds * 1000)
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`
}

type Properties = Record<string, Record<string, unknown>>

export function schema(properties: Properties, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false }
}

export const str = (description: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'string',
  description,
  ...extra,
})
export const num = (description: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'number',
  description,
  ...extra,
})
export const arr = (description: string, items: Record<string, unknown>): Record<string, unknown> => ({
  type: 'array',
  description,
  items,
})

/**
 * 失败回执:{ ok:false, code, error, details? }。
 * error 永远是一行,而且必须自带诊断(哪个对象 + 什么问题)——界面只显示这一行,模型也先读这一行;
 * 多行的日志、清单、issues 放 details,不要把原因藏在第二行以后。
 * code 是稳定分类:人和模型按它分流,不靠读文本猜;没给就沿用第一条 issue 的 code。
 */
export function fail(error: unknown, issues?: Issue[], extra: { code?: string; retry_hint?: string } = {}): ToolRun {
  const text = error instanceof Error ? error.message : String(error)
  const lines = text.split('\n')
  const head = (lines[0] ?? '').trim()
  const detail = lines.slice(1).join('\n').trim()
  return {
    result: {
      ok: false,
      code: extra.code ?? issues?.[0]?.code ?? 'tool_error',
      error: head.trim(),
      ...(detail ? { details: detail } : {}),
      ...(extra.retry_hint ? { retry_hint: extra.retry_hint } : {}),
      ...(issues ? { issues } : {}),
    },
    images: [],
  }
}

/** 参数不合法:说清哪里不对、正确的调用长什么样。参数错误永远不该靠重试同样的参数解决 */
export function invalidArgs(tool: ToolDefinition, problems: string[]): ToolRun {
  return fail(`参数不合法:${problems.join(';')}`, undefined, { code: 'invalid_args', retry_hint: `按这个形状重发:${exampleCall(tool)}` })
}

/** 工具参数的形状检查:必填缺没缺、类型对不对、有没有多余的键。返回问题清单,空数组表示没问题 */
export function validateArgs(tool: ToolDefinition, args: Record<string, unknown>): string[] {
  const parameters = tool.parameters as { properties?: Record<string, Record<string, unknown>>; required?: string[] }
  const properties = parameters.properties ?? {}
  const required = parameters.required ?? []
  const problems: string[] = []
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) problems.push(`缺必填参数 ${key}`)
  }
  for (const [key, value] of Object.entries(args)) {
    const property = properties[key]
    if (!property) {
      problems.push(`不认识的参数 ${key}(可用:${Object.keys(properties).join('、') || '无'})`)
      continue
    }
    if (value === undefined || value === null) continue
    const type = property.type
    const actual = Array.isArray(value) ? 'array' : typeof value
    if (type === 'integer' && !Number.isInteger(value)) problems.push(`${key} 要整数`)
    else if (type && type !== actual && !(type === 'number' && actual === 'number')) problems.push(`${key} 要 ${String(type)},收到 ${actual}`)
    else if (Array.isArray(property.enum) && !property.enum.includes(value)) problems.push(`${key} 只能是 ${property.enum.join(' / ')}`)
  }
  return problems
}

/** 一个合法的最小调用示例:模型照着改比读文字说明快 */
export function exampleCall(tool: ToolDefinition): string {
  const parameters = tool.parameters as { properties?: Record<string, Record<string, unknown>>; required?: string[] }
  const properties = parameters.properties ?? {}
  const keys = [...new Set([...(parameters.required ?? []), ...Object.keys(properties).slice(0, 2)])]
  const example: Record<string, unknown> = {}
  for (const key of keys) {
    const type = properties[key]?.type
    example[key] = type === 'number' || type === 'integer' ? 0 : type === 'boolean' ? true : type === 'array' ? [] : type === 'object' ? {} : `<${key}>`
  }
  return JSON.stringify({ tool: tool.name, arguments: example })
}

const rounded = (value: number): string => String(Math.round(value * 100) / 100)

/** 把工具结果整理成一句人话(工作台的对话里用);整理不了返回 null */
export function toolNote(name: string, result: Record<string, unknown>): string | null {
  switch (name) {
    case 'render_film':
      if (result.cached) return '成片没变,用缓存'
      if (Array.isArray(result.range)) return `样片 ${rounded(Number(result.range[0]))}–${rounded(Number(result.range[1]))} 秒`
      return typeof result.segments === 'number' ? `复用 ${String(result.reused)} 段 · 重渲 ${String(result.rendered)} 段` : null
    case 'review_film': {
      const report = result.report as { loudness: number | null; blacks: unknown[]; freezes: unknown[]; duration: number } | undefined
      if (!report) return null
      const parts = [`${rounded(report.duration)} 秒`, report.blacks.length === 0 ? '无黑帧' : `黑帧 ${report.blacks.length} 处`]
      if (report.freezes.length > 0) parts.push(`静止 ${report.freezes.length} 处`)
      if (report.loudness !== null) parts.push(`${report.loudness.toFixed(1)} LUFS`)
      return parts.join(' · ')
    }
    case 'generate_voice':
      return typeof result.duration === 'number' ? `${rounded(result.duration)} 秒` : null
    case 'list_styles': {
      const styles = Array.isArray(result.styles) ? (result.styles as Array<{ id: string; title: string; draft?: boolean }>) : []
      if (styles.length === 0) return '风格库还是空的'
      const names = styles.slice(0, 3).map((item) => `${item.title}(${item.id})${item.draft ? ' 草稿' : ''}`)
      return `风格库 ${styles.length} 套:${names.join('、')}${styles.length > 3 ? ' 等' : ''}`
    }
    case 'read_style': {
      if (Array.isArray(result.styles)) {
        const styles = result.styles as Array<{ id: string; title: string; draft?: boolean }>
        if (styles.length === 0) return '风格库还是空的'
        const names = styles.slice(0, 3).map((item) => `${item.title}(${item.id})${item.draft ? ' 草稿' : ''}`)
        return `风格库 ${styles.length} 套:${names.join('、')}${styles.length > 3 ? ' 等' : ''}`
      }
      return typeof result.id === 'string' ? `读了 ${result.id}` : null
    }
    case 'write_style_file':
      return typeof result.file === 'string' ? `写了 ${result.file}` : null
    case 'render_style_preview':
      return typeof result.preview === 'string' ? `渲出了 ${result.preview}` : null
    case 'render_stills':
      return typeof result.preview === 'string' ? `渲出了 ${result.preview}` : null
    case 'save_style':
      return typeof result.id === 'string' ? `定稿 ${result.id} v${String(result.version ?? 1)}${result.rendered ? ' · 已渲预览' : ''}` : null
    default:
      return null
  }
}

export function done(result: Record<string, unknown>, images: string[] = [], pause?: Pause, film?: string): ToolRun {
  return { result: { ...result, ok: true }, images, ...(pause ? { pause } : {}), ...(film ? { film } : {}) }
}

export function text(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string') throw new Error(`参数 ${key} 必须是字符串`)
  return value
}

export function numbers(args: Record<string, unknown>, key: string): number[] {
  const value = args[key]
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'number')) throw new Error(`参数 ${key} 必须是数字数组`)
  return value as number[]
}

/**
 * 候选清单:约定是一行一个,模型实际会用 <item> 把整段候选包在一个参数里,也会带列表符号。
 * 统一按换行与 <item>/</item> 拆开,去掉标记、列表符号、空项和重复项。没有候选返回 undefined。
 */
export function optionList(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value.map((item) => String(item)).join('\n') : typeof value === 'string' ? value : ''
  const items = raw
    .split(/<\/?item[^>]*>|\r?\n/i)
    .map((item) => item.trim().replace(/^[-*•]\s+/, '').trim())
    .filter(Boolean)
  const unique = [...new Set(items)]
  return unique.length > 0 ? unique : undefined
}

export function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * 片子里的全部文件(相对路径,含 assets/ 下的素材):给模型查路径用。
 * 隐藏目录(.state/ 等状态目录)与 node_modules 不列:它们不是片子内容。
 */
export function listFilmFiles(dir: string, limit = 5_000): string[] {
  const out: string[] = []
  const walk = (folder: string, relDir: string): void => {
    let names: string[]
    try {
      names = readdirSync(folder).sort()
    } catch {
      return
    }
    for (const name of names) {
      if (name.startsWith('.') || name === 'node_modules') continue
      const full = join(folder, name)
      let info
      try {
        info = statSync(full)
      } catch {
        continue
      }
      if (info.isDirectory()) {
        walk(full, `${relDir}${name}/`)
        if (out.length >= limit) return
        continue
      }
      out.push(`${relDir}${name}`)
      if (out.length >= limit) return
    }
  }
  walk(dir, '')
  return out
}

export function fileHash(path: string): string {
  const content = readText(path)
  return content === null ? 'missing' : createHash('sha256').update(content).digest('hex').slice(0, 16)
}

/**
 * 与一次写入相关的 error。写剪辑单时整个片子必须合规(它引用的页面坏了也不能写入);
 * 写页面时只看这个页面名下的问题,别处的坏不拦这一次写入。
 */
export function errorsFor(issues: Issue[], file: string): Issue[] {
  return issues.filter((issue) => issue.level === 'error' && (file === FILM_FILE || issue.file === file))
}

export function tryRead(workspace: FilmWorkspace): ReturnType<typeof readProject> | null {
  return existsSync(workspace.path(FILM_FILE)) ? readProject(workspace.home) : null
}

/** 声音与视频片段的 #t= 不能超出素材自身长度:写剪辑单时就报出来,省一次整片渲染 */
export async function mediaIssues(dir: string, film: FilmDoc): Promise<Issue[]> {
  const issues: Issue[] = []
  for (const track of film.tracks) {
    for (const clip of track.clips) {
      if ((clip.kind !== 'audio' && clip.kind !== 'video') || clip.end === null) continue
      const path = join(dir, clip.src)
      if (!existsSync(path)) continue
      try {
        const { duration } = await probe(path)
        if (clip.end > duration + 0.01) {
          issues.push({
            level: 'error',
            code: 'media_range',
            clipId: clip.id,
            file: clip.src,
            message: `片段 ${clip.id} 的 #t= 用到 ${clip.end}s,超过素材长度 ${Math.round(duration * 1000) / 1000}s:${clip.src}`,
          })
        }
      } catch {
        // 探测不了(没有 ffprobe 或文件损坏)不在这里拦,交给渲染器
      }
    }
  }
  return issues
}

export function buildReferences(ctx: ToolContext, query = ''): Reference[] {
  return listReferences({ ...ctx.references, filmDir: ctx.workspace.home }, query)
}

/**
 * 素材自己的时长(秒)与量不出的原因:页面读 duration 字面量,媒体量文件,图片没有时长概念。
 * 量不出要说清是哪一种:「文件不在」和「页面没写 duration」要模型做的事完全不同。
 */
async function sourceSeconds(dir: string, clip: Clip): Promise<{ seconds: number | null; reason: string | null }> {
  const path = join(dir, clip.src)
  if (!existsSync(path)) return { seconds: null, reason: '素材文件不存在' }
  if (clip.kind === 'image') return { seconds: null, reason: '图片没有时长,起止要自己写明' }
  if (clip.kind === 'page') {
    const { duration } = readPage(path)
    return duration === null ? { seconds: null, reason: '页面里读不到 window.film.duration(页面没写 duration,或顶层代码执行出错)' } : { seconds: duration, reason: null }
  }
  try {
    const { duration } = await probe(path)
    return duration > 0 ? { seconds: duration, reason: null } : { seconds: null, reason: '量出的时长是 0(文件是空的或已损坏)' }
  } catch (error) {
    return { seconds: null, reason: `量不出时长:${error instanceof Error ? error.message : String(error)}` }
  }
}

export interface OpenClipResult {
  /** 按素材时长补全了的片段 */
  filled: string[]
  /** 补不了的片段与原因 */
  unfilled: Array<{ id: string; src: string; reason: string }>
}

/**
 * 片段没写起止(#t=)时,按素材自己的时长补全。
 * 落盘的剪辑单从此没有"时长未知"的片段:成片时长、逐镜分段、门禁与时间线都拿得到确切值,不用估。
 * 补不了的(文件不在、量不出时长、图片没有时长)列出来,由调用方报错让 agent 写明起止。
 */
export async function fillOpenClips(dir: string, doc: FilmDoc): Promise<OpenClipResult> {
  const filled: string[] = []
  const unfilled: OpenClipResult['unfilled'] = []
  for (const track of doc.tracks) {
    for (const clip of track.clips) {
      if (clip.start !== null && clip.end !== null) continue
      const { seconds: total, reason } = await sourceSeconds(dir, clip)
      if (total === null) {
        unfilled.push({ id: clip.id, src: clip.src, reason: reason ?? '量不出时长' })
        continue
      }
      const from = clip.start ?? 0
      const until = clip.end ?? total
      if (!(until > from) || until > total + 0.001) {
        // 给了起止但超出素材:不替它悄悄裁短,报出来让它自己修
        unfilled.push({ id: clip.id, src: clip.src, reason: `起止 ${from}~${until} 秒不在素材时长 ${Math.round(total * 1000) / 1000} 秒之内` })
        continue
      }
      clip.start = from
      clip.end = until
      filled.push(clip.id)
    }
  }
  return { filled, unfilled }
}

/** 片段里该是数字的字段:模型给了但既不是数字也不是数字字符串,要说清是哪个字段、收到的原值是什么 */
const CLIP_NUMERIC_FIELDS = ['at', 'start', 'end', 'speed', 'volume'] as const

function show(value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined) return String(value)
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

/** 能不能当数字用:数字本身,或内容是数字的字符串("0"、"6.452") */
export function numericish(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
}

/**
 * 模型给来的一条片段有哪些问题:不是对象、缺 id/src、数值字段不是数字。
 * 形状不对要在这里说清:不让 normalizeClip 拿着字符串去取 .src,也不让后面抛一句没头没尾的 TypeError。
 */
export function clipProblems(raw: unknown, where: string): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [`${where}要是一个对象,收到 ${show(raw)}`]
  const clip = raw as Record<string, unknown>
  const problems: string[] = []
  if (typeof clip.id !== 'string' || clip.id.trim() === '') problems.push(`${where}缺 id(片段 id 是字符串)`)
  if (typeof clip.src !== 'string' || clip.src.trim() === '') problems.push(`${where}缺 src(素材路径是字符串)`)
  for (const field of CLIP_NUMERIC_FIELDS) {
    const value = clip[field]
    if (value === undefined || value === null || numericish(value)) continue
    problems.push(`${where}的 ${field} 要数字(写成 "6.452" 这样的数字字符串也行),收到 ${show(value)}`)
  }
  return problems
}

/** 一条轨道有哪些问题:clips 必须是数组;空轨道写 [],写成空字符串或对象会让后面的 map 抛 TypeError */
export function trackProblems(raw: unknown, index: number): string[] {
  const where = `第 ${index + 1} 条轨道`
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [`${where}要是一个对象,收到 ${show(raw)}`]
  const clips = (raw as Record<string, unknown>).clips
  if (clips === undefined || clips === null) return []
  if (!Array.isArray(clips)) return [`${where}的 clips 要是数组,收到 ${show(clips)}(没有片段的空轨道写 "clips": [])`]
  return clips.flatMap((clip, at) => clipProblems(clip, `${where}的第 ${at + 1} 个片段`))
}

/** 整份剪辑单的形状:舞台尺寸、轨道、片段逐层查一遍,返回问题清单(空数组表示没问题) */
export function filmProblems(film: unknown): string[] {
  if (!film || typeof film !== 'object' || Array.isArray(film)) return [`film 要是一个对象,收到 ${show(film)}`]
  const doc = film as Record<string, unknown>
  const problems: string[] = []
  for (const field of ['width', 'height'] as const) {
    const value = doc[field]
    if (value === undefined || value === null || numericish(value)) continue
    problems.push(`${field} 要数字,收到 ${show(value)}`)
  }
  for (const field of ['lang', 'css'] as const) {
    const value = doc[field]
    if (value === undefined || value === null || typeof value === 'string') continue
    problems.push(`${field} 要字符串,收到 ${show(value)}`)
  }
  if (!Array.isArray(doc.tracks)) return [...problems, `tracks 要是数组,收到 ${show(doc.tracks)}`]
  return [...problems, ...doc.tracks.flatMap((track, index) => trackProblems(track, index))]
}

/** 两个 JSON 值是不是同一个:键的顺序不算 */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => sameJson(item, right[index]))
  }
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && sameJson(a[key], b[key]))
}

/**
 * 把手改补丁盖回 agent 写出的剪辑单,按「谁的意图更新」逐格判断。
 * 补丁记的是当时的值,不一定是最近的意图:用户后来直接在 film.html 里把同一格改成了新值,旧补丁不该在下次合并时盖回去。
 * - 补丁比 agent 上一次写 film.html 新:它就是最新的意图,盖回去;
 * - 更旧:只有文件里这一格还是补丁那个值时才盖(没人动过它);文件里已经不是那个值,说明用户后来自己改过,旧补丁不复活。
 * before 是落盘前文件里的内容;没有文件(第一次写)时每一行都按「文件里没有这一格」算。
 */
function mergeHumanOverrides(workspace: FilmWorkspace, doc: FilmDoc, before: string | null): void {
  const rows = workspace.overrideRows()
  if (rows.length === 0) return
  const lastAgentWrite = workspace.lastAgentWriteAt(FILM_FILE)
  const onDisk = new Map<string, Map<string, Override>>()
  for (const clip of before === null ? [] : parseFilm(before).doc.tracks.flatMap((track) => track.clips)) {
    onDisk.set(clip.id, new Map(clip.overrides.map((entry) => [overrideField(entry), entry])))
  }
  const byClip = new Map<string, typeof rows>()
  for (const row of rows) {
    const list = byClip.get(row.clipId)
    if (list) list.push(row)
    else byClip.set(row.clipId, [row])
  }
  for (const clip of doc.tracks.flatMap((track) => track.clips)) {
    const patch = byClip.get(clip.id)
    if (!patch) continue
    const disk = onDisk.get(clip.id)
    for (const row of patch) {
      const entry = overrideEntry(row)
      const newest = lastAgentWrite === null || row.updatedAt > lastAgentWrite
      if (!newest && !sameJson(disk?.get(row.field), entry)) continue
      const at = clip.overrides.findIndex((item) => overrideField(item) === row.field)
      if (at >= 0) clip.overrides[at] = entry
      else clip.overrides.push(entry)
    }
  }
}

/**
 * 写入剪辑单:人工手改按片段 id 合并回来(agent 覆盖不掉),写完校验,不合规就回退到写入前的样子。
 * 写剪辑单的工具(put_film、patch_film、mix_audio)都走这里。
 * via 是发起写入的工具名:报错里的建议要指向调用方真正在用的那个工具,写死 put_film 会把 patch_film 的调用者引到别的工具上。
 */
export async function commitFilm(workspace: FilmWorkspace, doc: FilmDoc, via = 'put_film'): Promise<{ ok: true; warnings: Issue[]; filled: string[] } | { ok: false; issues: Issue[] }> {
  const before = readText(workspace.path(FILM_FILE))
  mergeHumanOverrides(workspace, doc, before)
  const stolen = doc.tracks.flatMap((track) => track.clips).find((clip) => usageOf(workspace, clip.src) === 'reference')
  if (stolen) return { ok: false, issues: [{ level: 'error', code: 'reference_material', file: stolen.src, message: `参考附件不能放进剪辑单：${stolen.src}。要入片先用 set_material_usage 把它定成 material；不当素材就换一条素材。` }] }
  const ids = doc.tracks.flatMap((track) => track.clips.map((clip) => clip.id))
  if (new Set(ids).size !== ids.length) return { ok: false, issues: [{ level: 'error', code: 'duplicate_id', message: '片段 id 不能重复' }] }
  if (ids.some((id) => !/^[a-z0-9][a-z0-9-]*$/.test(id))) return { ok: false, issues: [{ level: 'error', code: 'bad_id', message: '片段 id 只能用小写字母、数字和连字符' }] }
  // 写入前把没写起止的片段补全:落盘的剪辑单不留"时长未知"
  const { filled, unfilled } = await fillOpenClips(workspace.home, doc)
  if (unfilled.length > 0) {
    return {
      ok: false,
      issues: unfilled.map((item) => ({ level: 'error' as const, code: 'unfilled_clip', clipId: item.id, file: item.src, message: `片段 ${item.id} 的起止定不下来:${item.reason}(${item.src})——在 ${via} 里给它写上 start 和 end(要数字,例如 "start": 0, "end": 6.452)` })),
    }
  }
  workspace.write(FILM_FILE, serializeFilm(doc))
  const issues = [...errorsFor(readProject(workspace.home).issues, FILM_FILE), ...(await mediaIssues(workspace.home, doc))]
  if (issues.length > 0) {
    // 回退也是一次记账的写入:撤销这一轮时两步一起还原,不会留下写坏的那一版
    if (before === null) workspace.remove(FILM_FILE)
    else workspace.write(FILM_FILE, before)
    return { ok: false, issues }
  }
  return { ok: true, warnings: readProject(workspace.home).issues.filter((issue) => issue.level === 'warning'), filled }
}

/** 一键重建命令:片子在哪个仓库里由这里给出,agent 自己无从知道。指向片子自己的文件夹 */
export function buildCommand(filmDir: string, options: { installed?: boolean } = {}): string {
  const root = resolve(import.meta.dirname, '..', '..', '..', '..')
  // 装成 npm 包时(npx motionshot …)这里落在 node_modules 里,没有仓库可 cd:用 motionshot 自己的命令
  const installed = options.installed ?? root.split(sep).includes('node_modules')
  return installed ? `npx motionshot render --dir ${resolve(filmDir)}` : `cd ${root} && pnpm render --dir ${resolve(filmDir)}`
}

/** 执行文档的一句话现状:哪份文件、几拍、合多少秒、确认没有(或确认之后改过没有) */
function scriptBrief(workspace: FilmWorkspace): { file: string; exists: boolean; beats: number; seconds: number; approved: boolean; stale: boolean } {
  const status = scriptStatus(workspace)
  return { file: status.file, exists: status.exists, beats: status.beats.length, seconds: status.totalSeconds, approved: status.approved, stale: status.stale }
}

/** 这部片子所属的工作区(工作区层的共同约束、同工作区的其它片子)与本片自己的信息(需求、音色、变体来源) */
export function workspaceSummary(workspace: FilmWorkspace) {
  const entry = workspaceOf(workspace.home)
  if (!entry) return null
  const meta = readFilmMeta(workspace.home)
  const info = readWorkspaceInfo(entry.dir)
  return {
    /** 工作区层:所有片子共同的约束 */
    workspace: {
      name: entry.name,
      dir: entry.dir,
      title: info?.title ?? entry.name,
      background: info?.background ?? null,
      intent: info?.intent ?? null,
      goals: info?.goals ?? [],
      audience: info?.audience ?? null,
      platform: info?.platform ?? null,
      style: info?.style ?? null,
      /** 工作区层的整体规划:打算做哪些片子、每部表达什么。只是参考,不与片子绑定 */
      plan: readPlan(entry.dir),
      films: entry.films.map((film) => ({ name: film.name, dir: film.dir, ...(film.dir === workspace.home ? { self: true } : {}) })),
    },
    /** 本片:一句话需求、主题与叙事、旁白供应商与音色、是不是别的片子的变体 */
    self: {
      name: workspace.home.split('/').filter(Boolean).pop() ?? '',
      brief: meta.brief ?? null,
      topic: meta.topic ?? null,
      narrative: meta.narrative ?? null,
      mode: modeOf(workspace),
      script: scriptBrief(workspace),
      voiceProvider: meta.voiceProvider ?? null,
      voice: meta.voice ?? null,
      variantOf: meta.variantOf ?? null,
    },
  }
}

/** 同工作区里另一部片子的目录(新片子沿用已有片子的风格);没有这部片子返回 null */
export function siblingDir(workspace: FilmWorkspace, film: string): string | null {
  const entry = workspaceOf(workspace.home)
  const sibling = entry?.films.find((item) => item.name === film && item.dir !== workspace.home)
  return sibling?.dir ?? null
}

/** 读同工作区另一部片子里的文件(新片子沿用已有片子的风格);路径必须落在那部片子内 */
export function siblingFile(workspace: FilmWorkspace, film: string, file: string): string | null {
  const dir = siblingDir(workspace, film)
  if (!dir) return null
  const target = resolve(dir, file)
  if (!target.startsWith(dir + '/')) throw new Error('路径落在那部片子之外')
  return target
}

/** 工作区层自己的现状:共同约束与已有的片子。工作区层的对话用它,不碰任何一部片子里的文件 */
export function workspaceOverview(workspaceDir: string) {
  const info = readWorkspaceInfo(workspaceDir)
  if (!info) return null
  const films = readdirSync(workspaceDir)
    .filter((name) => validName(name) && existsSync(join(workspaceDir, name, FILM_FILE)))
    .sort()
    .map((name) => ({ name, dir: join(workspaceDir, name) }))
  return {
    name: info.name,
    dir: workspaceDir,
    title: info.title ?? info.name,
    description: info.description ?? null,
    background: info.background ?? null,
    intent: info.intent ?? null,
    goals: info.goals ?? [],
    audience: info.audience ?? null,
    platform: info.platform ?? null,
    style: info.style ?? null,
    /** 工作区层的整体规划:打算做哪些片子、每部表达什么 */
    plan: readPlan(workspaceDir),
    films,
  }
}

/**
 * write_file 不得触碰的路径:剪辑单只能经 put_film(它把人工手改合并回去);
 * 锚点表 voice.js 只能由 voice_cues 生成(手写一份空的,页面按词取节点就取不到,音画必然漂开);
 * assets/lib 与 assets/fonts 由 use_lib / use_font 维护(版本与许可登记在它们那里);
 * 隐藏目录(.state/ 里的门禁、手改、决策日志;.openfilm/;.git)只属于用户与工作区。
 * assets/ 下其它路径可以写,但必须登记来源与许可(见 write_file 的 credit)。按解析后的路径判断,绕不出去。
 */
export function guardedFile(workspace: FilmWorkspace, file: string): string | null {
  const rel = workspace.rel(workspace.path(file))
  const parts = rel.split('/')
  if (rel === FILM_FILE) return '剪辑单 film.html 只能用 put_film 写入(它会把人工手改合并回剪辑单)'
  if (rel === VOICE_FILE) return '锚点表 voice.js 只能由 voice_cues 生成(建片时已有一份空表,合成旁白后跑一次它就会写入逐词时间);手写的表页面读不到,音画会漂开'
  if (rel === 'credits.md') return 'credits.md 由 deliver_assets 按登记生成(素材、许可与未入片的附件),不要手写'
  if (rel === SCRIPT_FILE || rel === STORYBOARD_FILE) return `${rel} 只能用 patch_script 按拍写和改(它尊重用户手改过的拍与批注,并记下逐拍改动);write_file / edit_file 整体重写会覆盖用户的手改`
  if (usageOf(workspace, rel) !== null) return `${rel} 是用户附件:只能引用,不能改写或覆盖。要换内容就让用户重新附一份。`
  if (parts[0] === 'assets' && (parts[1] === 'lib' || parts[1] === 'fonts')) {
    return 'assets/lib 与 assets/fonts 由 use_lib / use_font 维护(版本与许可登记在它们那里),不要手写'
  }
  if (parts.some((part) => part.startsWith('.'))) return `不能写隐藏路径 ${file}:.state/ 等状态目录里的门禁、人工手改、决策日志只属于用户,agent 只能读`
  return null
}

/**
 * 工具自己的输出路径不得覆盖别人维护的文件:剪辑单只能由 put_film/patch_film 写,
 * 锚点表只能由 voice_cues 生成。render_film / deliver_assets 的输出路径都走这里。
 * 不拦隐藏路径:样片本来就写在 .state/samples/ 下(sampleOut),那不是越权。
 */
export function guardedOut(workspace: FilmWorkspace, out: string): string | null {
  const rel = workspace.rel(workspace.path(out))
  if (rel === FILM_FILE) return `不能把 ${FILM_FILE} 当输出:它是剪辑单,只能由 put_film / patch_film 写`
  if (rel === VOICE_FILE) return '不能把 voice.js 当输出:它是旁白锚点表,只能由 voice_cues 生成'
  return null
}

/** 步数与轮数的缺省值 */
export interface QualityProfile {
  /** 一轮最多多少个工具轮次 */
  maxSteps: number
  /** 交付时片子不合规,最多让模型修几次 */
  maxFixRounds: number
  /** 一轮返修里最多查几轮体检 */
  maxReviewRounds: number
}

/**
 * 步数不分档:长片 50 多镜,光是每镜写页面加配旁白就上百步,分档只会让它半途断掉、等人打一句「继续」。
 * 失控靠别的机制防:托管时反复申请同一个批准有上限,片子不合规有 maxFixRounds,按段推进有 MOTIONSHOT_BUDGET。
 */
export function qualityProfile(): QualityProfile {
  const premium = /^(?:premium|high|精品)$/i.test((process.env.MOTIONSHOT_QUALITY ?? '').trim())
  return { maxSteps: 600, maxFixRounds: premium ? 4 : 2, maxReviewRounds: premium ? 5 : 2 }
}


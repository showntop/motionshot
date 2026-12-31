// @motionshot/studio — 工作台。零构建:Node HTTP + 三份静态文件(index.html / styles.css / app.js)。
// 结构是两级的:工作区(简报、风格、共享素材)下面有多部片子,每部片子就是一个 OpenFilm 项目文件夹。
// 状态全部从磁盘派生(film.html 与 .state/),不做内存里的第二份真相;
// 工作台只是 agent 的一个前端:它不替 agent 做创作决定。
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { copyFileSync, createReadStream, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { Agent, FilmWorkspace, MAX_ATTACHMENTS, NOTES_FILE, REASONING_EFFORTS, SCRIPT_STATE_FILE, approvalDecisionOf, audioSources, beatsOnTimeline, fillOpenClips, llmFromEnv, llmProviders, lookDecisionOf, lookStatus, materialsReport, modeOf, normalizeReasoningEffort, providerBaseUrl, readAgentBefore, readPending, readScriptDoc, readScriptLocks, readScriptNotes, readViews, resolveLLMProvider, roundLabel, runParts, runShots, scriptStatus, shardFile, shotLlmFromEnv, storeAttachments, styleScopeTools, styleSystemPrompt, usageLabel, voicesByBeat, workspaceScopeTools, workspaceSystemPrompt, type AgentEvent, type AgentOutcome, type ConversationItem, type LLM, type Pause, type RoundUsage, type ScriptNote, type StoredAttachment } from '@motionshot/agent'
import { capabilitySummary, createCapabilities, selectTts, type Capabilities } from '@motionshot/capabilities'
import { lemoPackInfo, listReferences, styleCatalog, styleFrame, styleLibEntries, styleLibInfo, styleLibRefs, type ReferenceOptions } from '@motionshot/guides'
import { filmKey, pruneSegmentCache, renderFilmSmart, renderStills } from '@motionshot/render'
import { SETTING_GROUPS, SETTING_KEYS, SettingsError, formatEnvValue, settingsView, updateEnv, validateSettings } from './settings.js'
import { createHotFeed, listShowcase } from './inspiration.js'
import { filmRecord, humanDecisions, libraryService, openLibraryDatabase, workspaceRecord, type FilmRow, type FilmStatus, type HumanDecisions, type WorkspaceRow } from '@motionshot/store'
import { ffmpegPath, grabFrame, probe, review } from '@motionshot/review'
import {
  BEAT_FIELDS, BEAT_ID, BRIEF_MAX, FILM_FILE, PLAN_NOTE_LOCK, STATE_DIR, STYLES_DIR, autoBeatId, beatHash, cleanFilmTitle, clipLength, filmDuration, findFilm, isCapabilityQuestion, isChitchat, isPureDirective, libraryRoot, listCases, listWorkspaces, normalizePlan, parseFilm, planRowLock, prunePlanLocks, readCase, readFilmMeta, readPlan, readProject, readWorkspaceInfo, renderScriptDoc, serializeFilm, slug, uniqueName, validName, writeFilmMeta, writePlan, writeWorkspaceInfo,
  type Beat, type BeatField, type Clip, type FilmDoc, type FilmMode, type Override, type PlanShot, type WorkspaceEntry, type WorkspaceInfo, type WorkspacePlan,
} from '@motionshot/protocol'

export interface StudioOptions {
  /** 用户给的库根目录(缺省当前目录);库在它的 .motionshot/ 之下 */
  rootDir: string
  host?: string
  port?: number
  maxSteps?: number
  capabilities: Capabilities
  references?: ReferenceOptions
  /** 没有 LLM 时只能浏览 */
  llm?: LLM
  /** 请求体上限(字节);缺省 256 MiB */
  maxBodyBytes?: number
  /** 设置界面写入的 .env(启动时读的那一份);不给就只能看、不能改 */
  envFile?: string
  /** 启动前就在环境变量里的设置项:.env 覆盖不了它们,界面上要说明 */
  envFromShell?: string[]
  /** 案例目录;缺省取仓库根下的 cases/(装成 npm 包时没有案例,列表为空) */
  casesDir?: string
  /** 热点抓取用的 fetch(测试注入用);缺省用全局 fetch */
  hotFetch?: typeof fetch
  /** 热点结果缓存毫秒数;缺省 20 分钟 */
  hotCacheMs?: number
}



export interface Studio {
  url: string
  close(): Promise<void>
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.vtt': 'text/vtt',
  '.json': 'application/json',
  '.md': 'text/markdown; charset=utf-8',
}
const STILLS = `${STATE_DIR}/stills`
/** 时间线缩略图(片段画面、波形):按内容缓存,不进静帧相册 */
const THUMBS = `${STATE_DIR}/cache/thumbs`
const ASSET_FILE = /^[a-z0-9][a-z0-9.-]*\.(png|jpe?g|webp|gif|svg|mp4|webm|mov|mp3|wav|ogg|vtt|srt)$/

/** 这一句附上的文件。格式不对就抛错,由调用方回 400;能不能落盘由 storeAttachments 再验一遍 */
function incomingAttachments(raw: unknown): Array<{ name: string; data: Buffer }> {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('attachments 要是数组')
  if (raw.length > MAX_ATTACHMENTS) throw new Error(`一次最多附 ${MAX_ATTACHMENTS} 个文件`)
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`第 ${index + 1} 个附件格式不对`)
    const record = item as { name?: unknown; data?: unknown }
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    const data = typeof record.data === 'string' ? record.data : ''
    if (!name || !data) throw new Error(`第 ${index + 1} 个附件缺少名字或内容`)
    return { name, data: Buffer.from(data, 'base64') }
  })
}

const KIND_LABEL: Record<string, string> = { image: '图片', video: '视频', audio: '音频' }

/** 写进用户消息、只给模型看的那一段:这次附了哪些文件、怎么看到它们 */
function attachmentsNote(attached: StoredAttachment[]): string {
  const rows = attached.map((item) => {
    const size = item.item.width && item.item.height ? `${item.item.width}×${item.item.height}` : item.item.duration ? `${item.item.duration} 秒` : ''
    return `- ${item.file}(${KIND_LABEL[item.kind] ?? item.kind}${size ? `,${size}` : ''})`
  })
  return `【这次附上的文件】\n${rows.join('\n')}\n图片的缩图就在这条消息里,直接看;视频用 list_materials(ts=…) 按时刻取帧,不调用就看不见画面;音频听不了,只能按文件名和时长判断。用途在真正决定的那一刻用 set_material_usage 写,尺寸与入片情况用 list_materials 看。`
}

/** 界面上只读展示用的附件清单:用途由模型定,前端不给开关 */
function attachmentsView(ws: string, film: string, workspace: FilmWorkspace): Array<Record<string, unknown>> {
  return materialsReport(workspace).items.map((item) => ({
    file: item.file,
    name: item.name,
    kind: item.kind,
    ...(item.width && item.height ? { width: item.width, height: item.height } : {}),
    ...(item.duration ? { duration: item.duration } : {}),
    usage: item.usage,
    usageLabel: usageLabel(item.usage),
    ...(item.decidedBy ? { decidedBy: item.decidedBy } : {}),
    ...(item.reason ? { reason: item.reason } : {}),
    used: item.used,
    url: `/files/${ws}/${film}/${item.file}`,
  }))
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

/** 请求体里的工作区层字段:只取有内容的,空的不写进 workspace.json */
type WorkspaceFields = Partial<Pick<WorkspaceInfo, 'description' | 'background' | 'intent' | 'audience' | 'platform' | 'style' | 'goals'>>
function workspaceFields(body: Record<string, unknown>): WorkspaceFields {
  const fields: WorkspaceFields = {}
  for (const key of ['description', 'background', 'intent', 'audience', 'platform', 'style'] as const) {
    const value = typeof body[key] === 'string' ? (body[key] as string).trim() : ''
    if (value) fields[key] = value
  }
  if (Array.isArray(body.goals)) {
    const goals = (body.goals as unknown[]).filter((goal): goal is string => typeof goal === 'string' && goal.trim() !== '').map((goal) => goal.trim())
    if (goals.length > 0) fields.goals = goals
  }
  return fields
}

/**
 * 服务文件,支持 Range(成片拖动)。
 * 缩略图与波形按内容哈希命名:同一个地址永远是同一张图,交给浏览器长期缓存,切换片子时不用重新拉。
 */
export function serveFile(path: string, req: IncomingMessage, res: ServerResponse): void {
  if (!existsSync(path) || !statSync(path).isFile()) {
    json(res, 404, { error: '文件不存在' })
    return
  }
  const size = statSync(path).size
  const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'
  const cache = path.includes(`/${THUMBS}/`) ? 'public, max-age=31536000, immutable' : 'no-cache'
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
  if (range) {
    const start = Number(range[1])
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    if (start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` })
      res.end()
      return
    }
    res.writeHead(206, {
      'content-type': type,
      'content-range': `bytes ${start}-${end}/${size}`,
      'accept-ranges': 'bytes',
      'content-length': end - start + 1,
      'cache-control': cache,
    })
    createReadStream(path, { start, end }).pipe(res)
    return
  }
  res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes', 'cache-control': cache })
  createReadStream(path).pipe(res)
}

function shortHash(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
}

function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)
}

/**
 * 素材的缓存键:小的文本文件按内容算;大的媒体只按大小与修改时间(读全部字节太贵,
 * 一屏几十张缩略图都去读几十兆的成片会把整个服务卡住)。
 */
function sourceKey(path: string): string {
  const info = statSync(path)
  if (info.size <= 2_000_000 && /\.(html?|js|css|json|md)$/i.test(path)) return fileHash(path)
  return `${info.size}:${info.mtimeMs}`
}

/** 解析 vtt 的字幕条(起点、终点、文字),时间线上用 */
export function parseCues(text: string): Array<{ at: number; until: number; text: string }> {
  const stamp = (value: string): number => {
    const [hms = '0', ms = '0'] = value.trim().split('.')
    const parts = hms.split(':').map(Number)
    return parts[0]! * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0) + Number(`0.${ms}`)
  }
  const cues: Array<{ at: number; until: number; text: string }> = []
  for (const block of text.replace(/\r/g, '').split('\n\n')) {
    const times = /(\d[\d:.]*)\s*-->\s*([\d:.]+)/.exec(block)
    if (!times) continue
    const body = block.slice(times.index + times[0].length).split('\n').map((line) => line.trim()).filter(Boolean).join(' ')
    if (body) cues.push({ at: stamp(times[1]!), until: stamp(times[2]!), text: body })
  }
  return cues
}

interface Viewer {
  res: ServerResponse
  /** 这一轮结束就关掉连接:发起这一轮的 POST;纯订阅的连接留着等下一轮 */
  closeAtEnd: boolean
}

interface Session {
  key: string
  /** 所属工作区的目录名;工作区层的会话没有片子 */
  workspaceSlug: string
  filmSlug: string | null
  /**
   * 构造 agent 要读回对话分片,首屏与列表不该付这个钱:会话先建着,agent 等真的要发消息时再造。
   * 没有配模型时返回 null。
   */
  makeAgent: () => Agent | null
  agent: Agent | null
  workspace: FilmWorkspace
  /** 人的决定通道:门禁批准、提案里的选择与手改都走它;工作区层没有门禁,为 null */
  human: HumanDecisions | null
  busy: boolean
  /** 按段推进在后台跑:这一轮不走事件流,前端按状态轮询 */
  directing: boolean
  /** 按段推进为什么停下:等用户确认、等用户答复、预算用完 */
  directNote: string | null
  /** 这一轮之前的最后一轮是第几轮;进行中给界面的对话只到这一轮,这一轮的进展走事件 */
  roundBefore: number
  /** 这一轮(或刚结束的那一轮)的事件与序号:断线重连时按序号补发 */
  events: Array<{ seq: number; event: StudioEvent }>
  seq: number
  viewers: Set<Viewer>
  /** 一轮进行中的事件出口:agent 发来的用量事件还没带累计,在这里补上再发出去 */
  emit: ((event: AgentEvent | StudioEvent) => void) | null
  /** 模型配置换过:进行中的这一轮先用旧 LLM 跑完,收尾后丢掉旧 agent,下一轮按新配置重建 */
  stale: boolean
  /** 托管开关:界面上每轮可切,发消息时带上;下一轮生效 */
  autopilot: boolean
  /** 每轮收尾前发一次的用量与耗时:上一轮与累计,状态接口读它(对话里那一行小字的悬停说明);还没有任何一轮时为 null */
  usage: UsageView | null
}

/** 用量视图:上一轮原样给出,累计按轮相加 */
interface UsageView {
  last: RoundUsage
  /** 已经收尾的轮数 */
  rounds: number
  total: RoundUsage
}

/** 两轮用量相加;费用只有两轮都估得出来才相加,有一轮没价格就不给累计费用(不拿半截数字充数) */
const plusUsage = (a: RoundUsage, b: RoundUsage): RoundUsage => {
  const cost = typeof a.cost === 'number' && typeof b.cost === 'number' ? a.cost + b.cost : null
  const currency = b.currency ?? a.currency
  return {
    requests: a.requests + b.requests,
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    elapsedMs: a.elapsedMs + b.elapsedMs,
    cost,
    ...(currency === undefined ? {} : { currency }),
  }
}

/**
 * 制作进度:按片子里的实物算(文件与剪辑单),不看工具调用的名字。
 * 每个工具事件都带一份,界面不用等这一轮结束就能看到真实进展。
 */
export interface MakeProgress {
  /** treatment.md 已写 */
  treatment: boolean
  /** 这部片子的叙事模式 */
  mode: FilmMode
  /** 执行文档(script.md / storyboard.md)已写 */
  scriptDoc: boolean
  /** 文案驱动的文案已确认且没改过;画面驱动没有文案门禁,恒为 false(分镜表与关键帧一起在 look 确认) */
  script: boolean
  /** 关键帧张数(不含海报) */
  stills: number
  /** 已写好的镜头页 */
  shotPages: number
  /** 时间线上排好的镜头片段 */
  pages: number
  /** 与某个镜头同 id 的旁白片段 */
  voices: number
  /** 音乐、音效、混音这类不属于某一镜的声音 */
  sound: number
  /** 镜头片段都写清了起止 */
  cut: boolean
  /** 成片文件在 */
  out: boolean
  poster: boolean
  subtitles: boolean
  credits: boolean
  /** 样片渲过一次 */
  sampleMade: boolean
  /** 成片时长:还没排完剪辑时为 null */
  seconds: number | null
  /** 分镜与关键帧、样片是否已经用户确认 */
  look: boolean
  sample: boolean
}

/** 一轮里发生的事:用户说的话、agent 的进展、这一轮出的错,或第一句话定下的名字 */
export type StudioEvent = (Exclude<AgentEvent, { type: 'usage' }> | { type: 'usage'; usage: RoundUsage; rounds: number; total: RoundUsage } | { type: 'user'; text: string } | { type: 'error'; message: string } | { type: 'title'; title: string; workspaceTitle?: string }) & { progress?: MakeProgress }

/** 带状态码的请求错误:处理器里抛出,按这个状态码回 */
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

/** 请求体上限:素材上传是 base64 进 JSON,留够一段短视频的余量 */
const MAX_BODY_BYTES = 256 * 1024 * 1024

async function readBody(req: IncomingMessage, limit: number = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new HttpError(413, `请求体超过 ${Math.round(limit / 1024 / 1024)} MB`)
    chunks.push(chunk as Buffer)
  }
  try {
    return chunks.length === 0 ? {} : (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
  } catch {
    return {}
  }
}

/** Host 头里的主机名:去掉端口;带方括号的 IPv6 取括号里的 */
function hostName(header: string): string {
  const trimmed = header.trim().toLowerCase()
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(trimmed)
  if (bracket) return bracket[1]!
  const colon = trimmed.lastIndexOf(':')
  return colon > 0 && !trimmed.slice(0, colon).includes(':') ? trimmed.slice(0, colon) : trimmed
}

/**
 * 这个请求是不是发到工作台自己的地址。域名重绑定(别的域名解析到 127.0.0.1)时 Host 是那个域名,
 * 一律拒绝;只认 localhost、回环地址、绑定的地址,绑到所有网卡时再认 IP 字面量。
 */
export function trustedHost(header: string | undefined, bound: string): boolean {
  if (!header) return false
  const name = hostName(header)
  const boundName = hostName(bound)
  if (name === 'localhost' || name.endsWith('.localhost') || name === '127.0.0.1' || name === '::1' || name === '::ffff:127.0.0.1') return true
  if (name === boundName) return true
  const anyInterface = boundName === '0.0.0.0' || boundName === '::' || boundName === ''
  return anyInterface && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(name)
}

/** 改状态的请求:带了 Origin 就必须是本机工作台自己的(别的网页发起的跨站请求挡在外面) */
export function trustedOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true
  try {
    return new URL(origin).host.toLowerCase() === (host ?? '').toLowerCase()
  } catch {
    return false
  }
}

export interface ToolLine {
  name: string
  /** 参数(能解析就是对象,不能就是原文) */
  args: unknown
  ok: boolean
  /** 由结果补的一句话(重渲复用了几段、体检结论、旁白时长…);失败时是错误的首行 */
  note: string | null
  /** 这一步产出的图片(静帧、联系表) */
  images: string[]
}

export interface ChatItem {
  /** error = 这一轮停下来的原因;text 是错误本身 */
  kind: 'user' | 'agent' | 'error'
  text: string
  tools?: ToolLine[]
  /** 这一轮的 token 用量与耗时:只接在这一轮最后一条消息上,界面在它下面补一行小字 */
  usage?: RoundUsage
}

const clipsOf = (doc: FilmDoc | null): Clip[] => (doc?.tracks ?? []).flatMap((track) => track.clips)

/** 文件状态指纹:大小与修改时间;内容没变就可以复用上一份解析结果 */
const statKey = (file: string): string => {
  try {
    const stat = statSync(file)
    return `${stat.size}:${stat.mtimeMs}`
  } catch {
    return '-'
  }
}

/**
 * 只解析剪辑单本身,不读页面也不做校验:列表与缩略图只需要「有哪些片段」,
 * 全量校验(读每个页面、比对契约)留给真正要看片子的时候。
 * 结果按文件状态缓存:首页要把几十部片子的 film.html 都解析一遍,这是首屏最大的一笔开销。
 * 调用方只读不改,所以缓存的是同一个对象。
 */
const filmDocCache = new Map<string, { key: string; doc: FilmDoc | null }>()
function readFilmDoc(dir: string): FilmDoc | null {
  const file = join(dir, FILM_FILE)
  if (!existsSync(file)) return null
  const key = statKey(file)
  const cached = filmDocCache.get(file)
  if (cached && cached.key === key) return cached.doc
  let doc: FilmDoc | null = null
  try {
    doc = parseFilm(readFileSync(file, 'utf8')).doc
  } catch {
    doc = null
  }
  filmDocCache.set(file, { key, doc })
  return doc
}

/**
 * 时长已知的片段能撑到哪一秒。
 * filmDuration 只要有一个片段没写起止(#t=)就整体返回 null;时间线不能因此整块不画,退回到这个值。
 */
const knownSecondsOf = (doc: FilmDoc | null): number => {
  let end = 0
  for (const clip of clipsOf(doc)) {
    const length = clipLength(clip)
    if (length !== null) end = Math.max(end, clip.at + length)
  }
  return end
}

/** 没写起止(#t=)的片段:按整段素材播,时长要量素材才知道 */
const openClipsOf = (doc: FilmDoc | null): string[] => clipsOf(doc).filter((clip) => clipLength(clip) === null).map((clip) => clip.id)

/** 镜头页的文件名:shots/<id>.html(id 可以是数字,也可以是 one / intro 这种) */
const SHOT_PAGE = /^shots\/[^/]+\.html$/i
/** 状态里给出的关键帧不含海报(海报是交付件),也不含自查截出来的 review 帧 */
const POSTER_REF = /^poster\.(png|jpe?g|webp)$/
const REVIEW_REF = /(^|\/)review-\d+\.png$/

/** 一个目录像不像能导入的片子:普通片子文件夹(film.html),或者导出包(state.json 与 film/) */
export const looksLikeFilmDir = (dir: string): boolean =>
  existsSync(join(dir, 'film.html')) || existsSync(join(dir, 'film', 'film.html')) || (existsSync(join(dir, 'state.json')) && existsSync(join(dir, 'film')))

/**
 * 一部片子的制作进度:每一项都对应一件落盘的实物。
 */
const progressOf = (workspace: FilmWorkspace): MakeProgress => {
  const doc = readFilmDoc(workspace.home)
  const clips = clipsOf(doc)
  // 画面片段与它的旁白片段标同一个 data-shot;音乐音效没有 shot
  const pages = clips.filter((clip) => clip.kind === 'page' && clip.shot)
  const voices = clips.filter((clip) => clip.kind === 'audio' && clip.shot)
  const sound = clips.filter((clip) => clip.kind === 'audio' && !clip.shot)
  const files = workspace.sourceFileStats().map((file) => file.ref)
  const checkpoints = workspace.checkpoints()
  const outName = workspace.rendered()?.out ?? workspace.outName()
  const script = scriptStatus(workspace)
  return {
    treatment: files.includes('treatment.md') || Boolean(checkpoints.treatment?.decision),
    mode: script.mode,
    scriptDoc: script.exists,
    script: script.mode === 'script' && script.approved,
    stills: workspace.images().filter((image) => !POSTER_REF.test(image.ref) && !REVIEW_REF.test(image.ref)).length,
    shotPages: files.filter((file) => SHOT_PAGE.test(file)).length,
    pages: pages.length,
    voices: voices.length,
    sound: sound.length,
    cut: pages.length > 0 && pages.every((clip) => clip.end !== null),
    out: existsSync(workspace.path(outName)),
    poster: files.some((file) => POSTER_REF.test(file)),
    subtitles: files.some((file) => file.toLowerCase().endsWith('.srt')),
    credits: files.includes('credits.md'),
    sampleMade: files.includes('sample.mp4'),
    seconds: doc ? filmDuration(doc) : null,
    look: lookStatus(workspace).approved,
    sample: checkpoints.sample?.approved === true,
  }
}

/** 旁白片段旁边的 vtt 就是字幕;换算到成片时间轴上,并成一句一句 */
function cuesOf(dir: string, doc: FilmDoc | null): Array<{ clipId: string; at: number; until: number; text: string }> {
  const cues: Array<{ clipId: string; at: number; until: number; text: string }> = []
  for (const clip of clipsOf(doc)) {
    if (clip.kind !== 'audio' || !clip.shot) continue
    const vtt = join(dir, clip.src.replace(/\.[a-z0-9]+$/i, '.vtt'))
    if (!existsSync(vtt)) continue
    const offset = clip.at - (clip.start ?? 0)
    const length = clip.end === null || clip.start === null ? Number.POSITIVE_INFINITY : (clip.end - clip.start) / (clip.speed ?? 1)
    // 这一段旁白自己的字幕:先收进局部数组,别去动别的片段已经收好的
    const own: Array<{ clipId: string; at: number; until: number; text: string }> = []
    // 落在成片时间轴上的一句
    const push = (line: { at: number; until: number; text: string } | null) => {
      if (line) own.push({ clipId: clip.id, at: line.at + offset, until: Math.min(line.until + offset, clip.at + length), text: line.text })
    }
    // vtt 往往是逐词的:并成一句一句,每句最多 14 个字,中间停顿超过 0.45 秒就另起一句
    let line: { at: number; until: number; text: string } | null = null
    for (const cue of parseCues(readFileSync(vtt, 'utf8'))) {
      if (line && (line.text.length + cue.text.length > 14 || cue.at - line.until > 0.45 || cue.at < line.until - 0.05)) {
        push(line)
        line = null
      }
      if (!line) line = { ...cue }
      else {
        line.text += cue.text
        line.until = cue.until
      }
    }
    push(line)
    // 只留落在这一段旁白里的句子(以前在这里筛整个数组,每轮都把前面片段的字幕删掉,最后只剩最后一镜)
    cues.push(...own.filter((cue) => cue.at >= clip.at - 0.01 && cue.until <= clip.at + length + 0.01))
  }
  return cues
}

/** 文案 / 分镜页要的全部东西:逐拍内容、确认指纹、人工锁、批注、旁白与逐拍退回的可用性 */
function scriptViewOf(workspace: FilmWorkspace) {
  const mode = modeOf(workspace)
  const view = readScriptDoc(workspace, mode)
  const status = scriptStatus(workspace, mode)
  const look = lookStatus(workspace, mode)
  const locks = new Set(readScriptLocks(workspace))
  const notes = readScriptNotes(workspace)
  const voices = voicesByBeat(workspace)
  const before = readAgentBefore(workspace)
  // 画面驱动没有文案门禁:分镜页的确认状态读分镜与关键帧确认(look),逐拍状态同样按 look 的指纹算
  const approval = mode === 'script'
    ? status.approval
    : look.approval
      ? { at: look.approval.at, beats: look.approval.beats }
      : null
  const changed = mode === 'script' ? status.changed : look.changed
  const removed = mode === 'script' ? status.removed : look.removed
  const approved = mode === 'script' ? status.approved : look.approved
  const stale = mode === 'script' ? status.stale : look.stale
  const approvedAt = mode === 'script' ? status.approvedAt : look.approvedAt
  const sameSay = (left: string, right: string): boolean => left.replace(/\s+/g, '') === right.replace(/\s+/g, '')
  const beats = view.doc.beats.map((beat) => {
    const hash = beatHash(beat)
    const say = beat.fields.say?.trim() ?? ''
    const voice = voices.get(beat.id) ?? null
    const state = !approval ? 'draft' : changed.includes(beat.id) ? (approval.beats[beat.id] ? 'edited' : 'added') : 'approved'
    return {
      id: beat.id,
      title: beat.title,
      seconds: beat.seconds,
      fields: beat.fields,
      hash,
      state,
      locked: locks.has(beat.id),
      revertable: Boolean(before && beat.id in before.beats),
      notes: notes.filter((note) => note.beat === beat.id).map((note) => note.id),
      voice: voice ? { ref: voice.ref, duration: voice.duration, text: voice.text, matches: sameSay(voice.text, say) } : null,
      /** 关键帧:这一镜的图片相对路径列表(按挂接顺序),没有就是空数组;确认之后变过 / 缺失都标出来给确认页用 */
      stills: look.stills[beat.id] ?? [],
      stillChanged: look.stale && look.changedStills.includes(beat.id),
    }
  })
  return {
    mode,
    file: view.file,
    exists: view.exists,
    preamble: view.doc.preamble,
    beats,
    totalSeconds: status.totalSeconds,
    approved,
    stale,
    approvedAt,
    changed,
    removed,
    changedStills: look.changedStills,
    missingStills: look.missingStills,
    notes,
    locks: [...locks],
    agentBeforeRound: before?.round ?? null,
    quick: true,
  }
}

type BeatEditResult = { ok: true; changed: boolean } | { ok: false; code: number; error: string }

/** 工作台手改一拍:保存 / 新增 / 删除。人改过就上锁(agent 不再覆盖),并以人为准直接写文件 */
function editScriptBeat(workspace: FilmWorkspace, body: Record<string, unknown>): BeatEditResult {
  const mode = modeOf(workspace)
  const view = readScriptDoc(workspace, mode)
  const beats: Beat[] = view.doc.beats.map((beat) => ({ ...beat, fields: { ...beat.fields } }))
  const locks = new Set(readScriptLocks(workspace))
  const op = typeof body.op === 'string' && body.op ? body.op : 'save'
  const pickFields = (): Partial<Record<BeatField, string>> | { error: string } => {
    const raw = body.fields
    if (raw === undefined || raw === null) return {}
    if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'fields 要是对象' }
    const out: Partial<Record<BeatField, string>> = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!(BEAT_FIELDS as readonly string[]).includes(key)) return { error: `未知字段:${key}` }
      if (typeof value !== 'string') return { error: `字段 ${key} 要是字符串` }
      if (value.trim()) out[key as BeatField] = value.trim()
    }
    return out
  }
  const hasFields = body.fields !== undefined && body.fields !== null
  const fields = pickFields()
  if ('error' in fields) return { ok: false, code: 400, error: fields.error }
  const secondsOf = (value: unknown): number | null | string => {
    if (value === undefined || value === null || value === '') return null
    const seconds = Number(value)
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 100) / 100 : '秒数要大于 0'
  }
  const write = (): void => {
    workspace.writeHuman(view.file, renderScriptDoc({ preamble: view.doc.preamble, beats }))
    workspace.writeHumanState(SCRIPT_STATE_FILE, { locks: [...locks] })
  }
  if (op === 'save') {
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    const index = beats.findIndex((beat) => beat.id === id)
    if (index < 0) return { ok: false, code: 404, error: `没有这一拍:${id}` }
    const current = beats[index]!
    const base = typeof body.baseHash === 'string' ? body.baseHash : ''
    if (base && base !== beatHash(current)) return { ok: false, code: 409, error: `第 ${id} 拍刚被改过(可能 agent 正在改):刷新后再保存` }
    const next: Beat = { ...current, fields: { ...current.fields } }
    if (typeof body.title === 'string' && body.title.trim()) next.title = body.title.trim()
    if (body.seconds !== undefined) {
      const seconds = secondsOf(body.seconds)
      if (typeof seconds === 'string') return { ok: false, code: 400, error: seconds }
      next.seconds = seconds
    }
    for (const key of BEAT_FIELDS) next.fields[key] = hasFields ? fields[key] : current.fields[key]
    for (const key of BEAT_FIELDS) if (!next.fields[key]?.trim()) delete next.fields[key]
    if (beatHash(next) === beatHash(current)) return { ok: true, changed: false }
    beats[index] = next
    locks.add(id)
    write()
    return { ok: true, changed: true }
  }
  if (op === 'add') {
    const used = new Set(beats.map((beat) => beat.id))
    const after = typeof body.after === 'string' ? body.after.trim() : ''
    let at = beats.length
    if (after) {
      const found = beats.findIndex((beat) => beat.id === after)
      if (found < 0) return { ok: false, code: 404, error: `after 指向的拍不存在:${after}` }
      at = found + 1
    }
    const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : autoBeatId(beats, after)
    if (!BEAT_ID.test(id)) return { ok: false, code: 400, error: '编号只能用小写字母、数字和连字符' }
    if (used.has(id)) return { ok: false, code: 409, error: `拍 ${id} 已经存在` }
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    if (!title) return { ok: false, code: 400, error: '新拍要给标题' }
    const seconds = secondsOf(body.seconds)
    if (typeof seconds === 'string') return { ok: false, code: 400, error: seconds }
    beats.splice(at, 0, { id, title, seconds, fields })
    locks.add(id)
    write()
    return { ok: true, changed: true }
  }
  if (op === 'remove') {
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    const index = beats.findIndex((beat) => beat.id === id)
    if (index < 0) return { ok: false, code: 404, error: `没有这一拍:${id}` }
    beats.splice(index, 1)
    locks.delete(id)
    write()
    return { ok: true, changed: true }
  }
  return { ok: false, code: 400, error: 'op 只能是 save / add / remove' }
}

/** 逐拍退回:把这一拍恢复到 agent 这一轮第一次改它之前的样子(新加的拍就是删掉) */
function revertScriptBeat(workspace: FilmWorkspace, id: string): BeatEditResult {
  const mode = modeOf(workspace)
  const view = readScriptDoc(workspace, mode)
  const before = readAgentBefore(workspace)
  if (!before || !(id in before.beats)) return { ok: false, code: 404, error: `第 ${id} 拍没有可以退回的改动` }
  const beats: Beat[] = view.doc.beats.map((beat) => ({ ...beat, fields: { ...beat.fields } }))
  const locks = new Set(readScriptLocks(workspace))
  const original = before.beats[id]!
  const index = beats.findIndex((beat) => beat.id === id)
  if (original === null) {
    if (index >= 0) beats.splice(index, 1)
    locks.delete(id)
  } else {
    const restored: Beat = { ...original, fields: { ...original.fields } }
    if (index >= 0) beats[index] = restored
    else beats.push(restored)
    locks.add(id)
  }
  const remaining = { ...before.beats }
  delete remaining[id]
  workspace.writeHuman(view.file, renderScriptDoc({ preamble: view.doc.preamble, beats }))
  workspace.writeHumanState(SCRIPT_STATE_FILE, { locks: [...locks] })
  workspace.writeHumanState('script-agent.json', { before: { ...before, beats: remaining } })
  return { ok: true, changed: true }
}

/** 批注的增删改与状态:用户写的批注由人这一侧直接落盘(不进变更集) */
function editNotes(workspace: FilmWorkspace, body: Record<string, unknown>): { ok: true; notes: ScriptNote[] } | { ok: false; code: number; error: string } {
  const items = readScriptNotes(workspace)
  const view = readScriptDoc(workspace)
  const op = typeof body.op === 'string' ? body.op : 'add'
  const write = (next: ScriptNote[]): { ok: true; notes: ScriptNote[] } => {
    workspace.writeHumanState(NOTES_FILE, { items: next })
    return { ok: true, notes: next }
  }
  if (op === 'add') {
    const beat = typeof body.beat === 'string' ? body.beat.trim() : ''
    const note = typeof body.note === 'string' ? body.note.trim() : ''
    const quote = typeof body.quote === 'string' ? body.quote.trim() : ''
    if (!beat || !note) return { ok: false, code: 400, error: '批注要给拍编号与意见' }
    if (!view.doc.beats.some((item) => item.id === beat)) return { ok: false, code: 404, error: `没有这一拍:${beat}` }
    const max = items.reduce((acc, item) => Math.max(acc, Number(/^n(\d+)$/.exec(item.id)?.[1] ?? 0)), 0)
    const entry: ScriptNote = { id: `n${max + 1}`, beat, quote: quote.slice(0, 200), note: note.slice(0, 500), at: new Date().toISOString(), status: 'open' }
    return write([...items, entry])
  }
  const id = typeof body.id === 'string' ? body.id.trim() : ''
  const index = items.findIndex((item) => item.id === id)
  if (index < 0) return { ok: false, code: 404, error: `没有这条批注:${id}` }
  if (op === 'delete') return write(items.filter((item) => item.id !== id))
  if (op === 'update') {
    const note = typeof body.note === 'string' ? body.note.trim() : ''
    if (!note) return { ok: false, code: 400, error: '批注不能为空' }
    const next = [...items]
    next[index] = { ...items[index]!, note: note.slice(0, 500) }
    return write(next)
  }
  if (op === 'resolve') {
    const next = [...items]
    next[index] = { ...items[index]!, status: 'resolved', outcome: 'kept', reply: '用户标记已解决' }
    return write(next)
  }
  if (op === 'reopen') {
    const next = [...items]
    next[index] = { ...items[index]!, status: 'open' }
    return write(next)
  }
  return { ok: false, code: 400, error: 'op 只能是 add / update / delete / resolve / reopen' }
}

/** 划词快改的候选:优先按 JSON 字符串数组解析,读不出来就按行拆 */
function quickCandidates(reply: string): string[] {
  const start = reply.indexOf('[')
  const end = reply.lastIndexOf(']')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(reply.slice(start, end + 1)) as unknown
      if (Array.isArray(parsed)) {
        const list = parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()).slice(0, 3)
        if (list.length > 0) return list
      }
    } catch {
      // 落到按行拆
    }
  }
  return reply
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)、])\s*/, '').replace(/^["'“”]+|["'“”]+$/g, '').trim())
    .filter(Boolean)
    .slice(0, 3)
}

/** 从用户第一句话里取一个像名字的短句(去掉指挥语与体裁词,最多 24 字) */
function titleFrom(message: string): string {
  const flat = message.replace(/\s+/g, ' ').trim()
  // 整句是问句就不当片名:先切子句会把问号吃掉,cleanFilmTitle 的问句检查就失效了
  if (/[?？]\s*$/.test(flat) || isCapabilityQuestion(flat)) return ''
  // "你好，做一个…" 的前一个子句是招呼,不是片名:跳过它,取真正说内容的那个
  const clause = flat.split(/[，,。.！!？?；;\n]/).map((part) => part.trim()).filter(Boolean).find((part) => !isChitchat(part)) ?? ''
  if (!clause) return ''
  const cleaned = cleanFilmTitle(clause, { maxLength: 24 })
  return cleaned.ok ? cleaned.title : ''
}

/** 既不是在说这一部要做什么,也不该写成需求/片名:招呼、应答与能力提问 */
function isNotRequirement(message: string): boolean {
  return isChitchat(message) || isCapabilityQuestion(message)
}

/** 这一部还空着:没有正经需求、没有主题,源文件只有 film.html,剪辑单里也没有片段(以前被写成「hi」「你能做什么」的 brief 不算需求) */
function isBlankFilm(workspace: FilmWorkspace): boolean {
  const meta = readFilmMeta(workspace.home)
  const realBrief = meta.brief && !isNotRequirement(meta.brief) ? meta.brief : ''
  if (realBrief || meta.topic) return false
  if (!workspace.sourceFiles().every((ref) => ref === 'film.html')) return false
  if (!existsSync(join(workspace.home, FILM_FILE))) return true
  try {
    return readProject(workspace.home).project.film.tracks.every((track) => track.clips.length === 0)
  } catch {
    return true
  }
}

/** 空片子里只收到一句招呼:一句短回复就够,不跑模型 */
const GREETING_REPLY = '你好!这一部想做点什么?说一下主题就行。'

/**
 * 这个片名是不是系统自动起的占位名(还没人给它起过名字)。
 * 只有占位名才会被第一句话改掉:用户自己改过的名字、变体沿用来源的名字,一律不动。
 */
function isPlaceholderFilmLabel(label: string | undefined): boolean {
  return !label || label === '未命名' || /^新片子( \d+)?$/.test(label)
}

export async function startStudioServer(options: StudioOptions): Promise<Studio> {
  const root = libraryRoot(options.rootDir)
  const casesDir = resolve(options.casesDir ?? join(import.meta.dirname, '..', '..', '..', 'cases'))
  const hotFeed = createHotFeed({
    ...(options.hotFetch ? { fetchImpl: options.hotFetch } : {}),
    ...(options.hotCacheMs !== undefined ? { cacheMs: options.hotCacheMs } : {}),
  })
  const maxBody = options.maxBodyBytes ?? MAX_BODY_BYTES
  mkdirSync(root, { recursive: true })
  // 库:结构升级失败就拒绝启动,不带着半新半旧的结构跑
  const database = openLibraryDatabase(root)
  const library = libraryService(root, database.driver)
  // 库级风格库:与工作区同级,<库根>/.motionshot/styles/;它不是工作区(listWorkspaces 会按没有 workspace.json 过滤掉)
  const stylesDir = join(root, STYLES_DIR)
  mkdirSync(stylesDir, { recursive: true })
  /** 参考从哪来:统一带上案例目录、库级风格库目录与调用方给的覆盖项 */
  const refOptions = (extra: ReferenceOptions = {}): ReferenceOptions => ({ casesDir, stylesDir, ...(options.references ?? {}), ...extra })
  // 磁盘上已有的工作区与片子先补上行:用户自己拷进来的文件夹、agent 开的片子
  library.sync()
  /** 片子在库里的那一行;库里没有就先把磁盘上有的补上(agent 刚开的片子、用户拷进来的文件夹) */
  const filmRowOf = (ws: string, film: string): FilmRow | null => {
    const found = library.findFilm(ws, film)
    if (found) return found.film
    library.sync()
    return library.findFilm(ws, film)?.film ?? null
  }
  const workspaceRowOf = (workspace: string): WorkspaceRow | null => {
    const found = library.findWorkspace(workspace)
    if (found) return found
    library.sync()
    return library.findWorkspace(workspace)
  }
  const web = join(import.meta.dirname, '..', 'web')
  const sessions = new Map<string, Session>()
  /**
   * 淘汰会话不能丢的进程内状态:托管开关与每轮用量累计。
   * 会话本身可以随时按磁盘重建,这两样不行,所以单独留着。
   */
  const sticky = new Map<string, { autopilot: boolean; usage: UsageView | null }>()
  /** 同时保留的会话数;超出时按最久未用淘汰空闲的 */
  const MAX_SESSIONS = 32
  /** 参考图在调 ffmpeg 转码期间防重入，避免并发请求在 session.busy 置位前踩掉参考视频 */
  const preparing = new WeakSet<Session>()
  /** 没人看着、也没有一轮在跑的会话:可以随时丢掉,下次按磁盘重建 */
  const isIdle = (session: Session): boolean => !session.busy && !session.directing && session.viewers.size === 0 && session.emit === null && !preparing.has(session)
  const remember = (session: Session): void => {
    sticky.set(session.key, { autopilot: session.autopilot, usage: session.usage })
  }
  /** 会话表按最近使用排序:取用时挪到队尾,超限时从队头淘汰 */
  const touch = (key: string, session: Session): Session => {
    sessions.delete(key)
    sessions.set(key, session)
    return session
  }
  const evictSessions = (): void => {
    for (const [key, session] of sessions) {
      if (sessions.size <= MAX_SESSIONS) break
      if (!isIdle(session)) continue
      remember(session)
      sessions.delete(key)
    }
  }
  /** 会话里的 agent:第一次真要用时才造 */
  const agentOf = (session: Session): Agent | null => {
    session.agent ??= session.makeAgent()
    return session.agent
  }
  // 模型与能力是"现在生效的":在设置里改了就换新的(见 /api/settings)
  let llm: LLM | null = options.llm ?? null
  // 模型列表问一次接口就缓存一分钟:切换模型、清设置时作废
  let modelsCache: { at: number; models: string[]; providers: Array<{ id: string; label: string; models: string[]; reason?: string }>; reason: string } | null = null
  let capabilities: Capabilities = options.capabilities
  const settings = { envFile: options.envFile ?? null, fromShell: options.envFromShell ?? [] }

  /**
   * 换模型、思考强度或改设置后重建会话(状态都在磁盘上,重建不丢东西);页面会重新订阅。
   * 空闲会话直接丢掉;正在进行的一轮不打断:标记 stale,让它用旧 LLM 跑完,收尾后下一轮再按新配置重建。
   */
  const resetSessions = (): void => {
    for (const [key, session] of [...sessions.entries()]) {
      if (session.busy) {
        session.stale = true
        continue
      }
      for (const viewer of session.viewers) viewer.res.end()
      session.viewers.clear()
      sessions.delete(key)
    }
  }

  /** 每部片子一个会话:同一个 FilmWorkspace 实例,这一轮的记账状态才对得上 */
  const sessionOf = (ws: string, film: string): Session | null => {
    const entry = findFilm(root, ws, film)
    return entry ? sessionFor(ws, film, entry.dir) : null
  }

  /** 调用方已经知道片子目录时走这里:`findFilm` 每次都要整扫一遍全库,列表里不能这么用 */
  const sessionFor = (ws: string, film: string, dir: string): Session => {
    const key = `${ws}/${film}`
    const existing = sessions.get(key)
    if (existing) return touch(key, existing)
    const row = filmRowOf(ws, film)
    if (!row) throw new Error(`库里没有这部片子:${ws}/${film}`)
    const workspace = new FilmWorkspace(dir, filmRecord(database.driver, row.id))
    const human = humanDecisions(database.driver, row.id)
    const kept = sticky.get(key)
    const session: Session = {
      key,
      workspaceSlug: ws,
      filmSlug: film,
      makeAgent: () =>
        llm
          ? new Agent({
              llm,
              capabilities,
              workspace,
              human,
              references: refOptions(),
              ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
              onEvent: (event) => session.emit?.(decorate(ws, film, workspace)(event)),
            })
          : null,
      agent: null,
      workspace,
      human,
      busy: false,
      directing: false,
      directNote: null,
      roundBefore: 0,
      events: [],
      seq: 0,
      viewers: new Set(),
      emit: null,
      stale: false,
      autopilot: kept?.autopilot ?? false,
      usage: kept?.usage ?? null,
    }
    sessions.set(key, session)
    evictSessions()
    return session
  }

  /** 风格库在库里的记录:用一个隐藏的工作区行(叫 styles)装对话与决策日志,不在磁盘建工作区 */
  const stylesRecord = (): ReturnType<typeof workspaceRecord> => {
    const row = library.findWorkspace('styles') ?? library.library.createWorkspace({ slug: 'styles' })
    return workspaceRecord(database.driver, row.id)
  }

  /** 风格库层的事件:工具图片换成风格库文件地址 */
  const decorateStyle = (workspace: FilmWorkspace) => (event: AgentEvent | StudioEvent): AgentEvent | StudioEvent =>
    event.type === 'tool' ? { ...event, images: event.images.flatMap((path) => styleImageUrl(workspace, path) ?? []) } : event

  /** 风格库文件的地址:路径落在风格库内直接给地址,落在外面(临时文件)先拷进 .state/stills */
  const styleImageUrl = (workspace: FilmWorkspace, path: string): string | null => {
    if (!existsSync(path)) return null
    let ref = workspace.rel(path)
    if (ref.startsWith('..')) {
      ref = `${STILLS}/tool-${shortHash(path)}${extname(path) || '.png'}`
      mkdirSync(dirname(workspace.path(ref)), { recursive: true })
      copyFileSync(path, workspace.path(ref))
    }
    return `/api/styles/file?path=${encodeURIComponent(ref)}`
  }

  /**
   * 风格库层的会话:单例,不属于任何工作区;对话与决策日志落在 <库根>/.motionshot/styles/.state/。
   * 只给风格库层的工具:看已有条目、写条目里的页面、真实渲预览、定稿、查参考。
   */
  const styleSessionOf = (): Session => {
    const key = 'styles'
    const existing = sessions.get(key)
    if (existing) return touch(key, existing)
    mkdirSync(join(stylesDir, STATE_DIR), { recursive: true })
    const space = new FilmWorkspace(stylesDir, stylesRecord())
    const kept = sticky.get(key)
    const session: Session = {
      key,
      workspaceSlug: 'styles',
      filmSlug: null,
      makeAgent: () =>
        llm
          ? new Agent({
              llm,
              capabilities,
              workspace: space,
              references: refOptions(),
              ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
              scope: 'styles',
              tools: styleScopeTools,
              system: () => {
                const pack = lemoPackInfo(refOptions())
                return (
                  styleSystemPrompt({
                    references: listReferences(refOptions({ filmDir: stylesDir }), '').map(({ id, kind, title, description, source }) => ({ id, kind, title, description, source })),
                    externalStyles: pack ? { count: pack.styles, indexId: pack.indexId } : null,
                    libraryStyles: styleLibInfo(refOptions()),
                  }) + `\n\n可用能力:${JSON.stringify(capabilitySummary(capabilities))}`
                )
              },
              onEvent: (event) => session.emit?.(decorateStyle(space)(event)),
            })
          : null,
      agent: null,
      workspace: space,
      human: null,
      busy: false,
      directing: false,
      directNote: null,
      roundBefore: 0,
      events: [],
      seq: 0,
      viewers: new Set(),
      emit: null,
      stale: false,
      autopilot: kept?.autopilot ?? false,
      usage: kept?.usage ?? null,
    }
    sessions.set(key, session)
    evictSessions()
    return session
  }

  /**
   * 工作区层的会话:只聊共同约束、开新片子。对话落在工作区目录。
   * (写工作区层的信息风险低,更不该把整个工作区复制一份。)
   */
  const workspaceSessionOf = (workspace: string): Session | null => {
    const entry = listWorkspaces(root).find((item) => item.name === workspace)
    if (!entry) return null
    const row = workspaceRowOf(workspace)
    if (!row) return null
    const key = `workspace:${workspace}`
    const existing = sessions.get(key)
    if (existing) return touch(key, existing)
    const space = new FilmWorkspace(entry.dir, workspaceRecord(database.driver, row.id))
    const kept = sticky.get(key)
    const session: Session = {
      key,
      workspaceSlug: workspace,
      filmSlug: null,
      makeAgent: () =>
        llm
          ? new Agent({
              llm,
              capabilities,
              workspace: space,
              references: refOptions(),
              ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
              scope: 'workspace',
              tools: workspaceScopeTools,
              system: () => {
                const pack = lemoPackInfo(refOptions())
                return (
                  workspaceSystemPrompt({
                    references: listReferences(refOptions({ filmDir: entry.dir }), '').map(({ id, kind, title, description, source }) => ({ id, kind, title, description, source })),
                    externalStyles: pack ? { count: pack.styles, indexId: pack.indexId } : null,
                    libraryStyles: styleLibInfo(refOptions()),
                  }) + `\n\n可用能力:${JSON.stringify(capabilitySummary(capabilities))}`
                )
              },
              onEvent: (event) => session.emit?.(decorate(workspace, '', space)(event)),
            })
          : null,
      agent: null,
      workspace: space,
      human: null,
      busy: false,
      directing: false,
      directNote: null,
      roundBefore: 0,
      events: [],
      seq: 0,
      viewers: new Set(),
      emit: null,
      stale: false,
      autopilot: kept?.autopilot ?? false,
      usage: kept?.usage ?? null,
    }
    sessions.set(key, session)
    evictSessions()
    return session
  }

  const fileUrl = (ws: string, film: string, ref: string): string => `/files/${ws}/${film}/${ref.split('\\').join('/')}`

  /** 工作区层的信息:列表、片子状态、改工作区信息都用它。意图、目标、受众、平台、风格是所有片子共同的约束 */
  const workspaceView = (name: string, dir: string): Record<string, unknown> => {
    const info = readWorkspaceInfo(dir)
    return {
      name,
      title: info?.title ?? name,
      description: info?.description ?? null,
      background: info?.background ?? null,
      intent: info?.intent ?? null,
      goals: info?.goals ?? [],
      audience: info?.audience ?? null,
      platform: info?.platform ?? null,
      style: info?.style ?? null,
      cover: info?.cover ?? null,
      coverUrl: info?.cover ? `/api/workspaces/${name}/cover` : null,
      /** 工作区层的整体规划:打算做哪些片子、每部表达什么。只是参考,不与片子绑定。humanLocks 跟着带出来:哪些是用户手改的 */
      plan: readPlan(dir),
      /** 用户在工作台手改过的工作区字段:agent 不再覆盖,界面上标出来(锁在 workspace.json 的 human_locks 里) */
      humanFields: info?.humanLocks ?? [],
    }
  }

  /** 事件里的图片是绝对路径,交给前端之前换成本片子的地址;工具事件顺手带上最新的制作进度 */
  const decorate = (ws: string, film: string, workspace: FilmWorkspace) => (event: AgentEvent | StudioEvent): AgentEvent | StudioEvent =>
    event.type === 'tool'
      ? { ...event, images: event.images.flatMap((path) => imageUrl(ws, film, workspace, path) ?? []), ...(film ? { progress: progressOf(workspace) } : {}) }
      : event

  /** 把片子里的文件换成交给前端的地址;落在片子之外的(临时文件)先拷进 stills */
  const imageUrl = (ws: string, film: string, workspace: FilmWorkspace, path: string): string | null => {
    if (!existsSync(path)) return null
    let ref = workspace.rel(path)
    if (ref.startsWith('..')) {
      ref = `${STILLS}/tool-${shortHash(path)}.${extname(path) || '.png'}`
      mkdirSync(dirname(workspace.path(ref)), { recursive: true })
      copyFileSync(path, workspace.path(ref))
    }
    return fileUrl(ws, film, ref)
  }

  /**
   * 一部片子到哪一步了:按磁盘上的实物算(挂起的问题、成片、剪辑单)。
   * 「这一轮在跑」是进程内的事,列表读库时再叠加,不落库。
   */
  const statusOf = (workspace: FilmWorkspace, doc: FilmDoc | null, outExists: boolean, pending: Pause | null): FilmStatus =>
    pending ? 'waiting' : outExists ? 'ready' : doc && clipsOf(doc).length > 0 ? 'cut' : 'empty'

  /** 库里的一行 → 列表里的一部片子:只读派生列,不碰文件 */
  const filmView = (ws: string, row: FilmRow): Record<string, unknown> => ({
    name: row.slug,
    title: row.idxLabel ?? row.slug,
    variantOf: row.variantOf ? (library.library.findFilmById(row.variantOf)?.slug ?? null) : null,
    status: sessions.get(`${ws}/${row.slug}`)?.busy ? 'busy' : row.idxStatus,
    seconds: row.idxSeconds,
    thumb: row.idxThumb ? fileUrl(ws, row.slug, row.idxThumb) : null,
  })

  /** 这个工作区里磁盘上有的片子在库里的行(顺带把缺行的补上) */
  const filmRowsOf = (ws: string): FilmRow[] => library.sync().find((entry) => entry.workspace.slug === ws)?.films ?? []

  /** 片子现在算出来的摘要写回库里(派生列):列表页下一回直接读库,不用再读文件 */
  const indexFilm = (row: FilmRow, workspace: FilmWorkspace): void => {
    const doc = readFilmDoc(workspace.home)
    const outName = workspace.rendered()?.out ?? workspace.outName()
    library.library.refreshFilm(row.id, {
      label: readFilmMeta(workspace.home).label ?? null,
      status: statusOf(workspace, doc, existsSync(workspace.path(outName)), pendingOf(workspace.home, aliveRounds(workspace))),
      seconds: doc ? filmDuration(doc) : null,
      thumb: workspace.images()[0]?.ref ?? null,
    })
  }

  /** 工作区的标题与描述写回库里(派生列):workspace.json 变了之后调用 */
  const indexWorkspace = (ws: string): void => {
    const row = workspaceRowOf(ws)
    if (!row) return
    const info = readWorkspaceInfo(join(root, ws))
    library.library.refreshWorkspace(row.id, { title: info?.title ?? null, description: info?.description ?? null })
  }

  /** 一轮收尾:片子与工作区现在的摘要写回库里 */
  const reindex = (session: Session): void => {
    if (session.workspaceSlug !== 'styles') indexWorkspace(session.workspaceSlug)
    const row = session.filmSlug ? filmRowOf(session.workspaceSlug, session.filmSlug) : null
    if (row) indexFilm(row, session.workspace)
  }

  /**
   * 没写起止的片段按素材时长补全并落盘。
   * 存量片子与用户手改的剪辑单走这里:补完之后成片时长、逐镜分段、时间线都是确切值,不用估。
   * 这是人自己动剪辑单:不记进变更集,撤销某一轮时它算用户的手改,留着不动。
   */
  const fillOpen = async (session: Session): Promise<{ filled: string[]; unfilled: Array<{ id: string; src: string; reason: string }> }> => {
    const read = readProject(session.workspace.home)
    const result = await fillOpenClips(session.workspace.home, read.project.film)
    if (result.filled.length > 0) session.workspace.writeHuman(FILM_FILE, serializeFilm(read.project.film))
    return result
  }

  /**
   * 还活着的轮次:库里的行说了算,分片文件只按这几轮读。
   * 只算主对话:并行写镜头的写手各有各的轮次,它们不进主对话,也不该被当成主对话的挂起。
   */
  const aliveRounds = (workspace: FilmWorkspace): number[] =>
    workspace.record
      .rounds()
      .filter((row) => row.status !== 'voided' && row.agentKey === 'main')
      .map((row) => row.round)

  /**
   * 现在撤销会撤掉哪一轮:第几轮、用户当时说的第一句话(界面上确认时用);没有可撤的一轮返回 null。
   * rounds 是会一起撤掉的轮次:最近一轮属于某一批并行写镜头时,整批一起撤。
   */
  const undoable = (workspace: FilmWorkspace): { round: number; rounds: number[]; label: string | null } | null => {
    const rows = workspace.record.rounds().filter((row) => row.status !== 'voided')
    const target = rows.at(-1)
    if (!target) return null
    const batch = target.batchId === null ? [target] : rows.filter((row) => row.batchId === target.batchId)
    // 写手那一轮的第一句话是分镜简报,又长又不像人话:整批撤时只说这是什么
    const label = target.batchId === null ? roundLabel(workspace.home, target.round) : `并行写镜头,${batch.length} 个写手`
    return { round: target.round, rounds: batch.map((row) => row.round), label }
  }

  /**
   * 人侧对话:每轮一个分片文件,只读还活着的那几轮;每行里给人看的 view 就是气泡的内容。
   * 分片只追加,旧轮的文件不会再变:按文件各自缓存,轮询时只重新解析正在写的那一轮。
   */
  const MAX_VIEW_CACHE = 2_000
  const viewCache = new Map<string, { key: string; items: ConversationItem[] }>()
  const conversationItemsOf = (home: string, rounds: number[]): ConversationItem[] =>
    rounds.flatMap((round) => {
      const file = shardFile(home, round)
      const key = statKey(file)
      const cached = viewCache.get(file)
      if (cached && cached.key === key) return cached.items
      const items = readViews(home, [round])
      // 分片只追加:缓存清掉之后下次读到的还是同样的内容,淘汰不丢东西
      if (viewCache.size >= MAX_VIEW_CACHE) viewCache.clear()
      viewCache.set(file, { key, items })
      return items
    })

  /** 正等用户答复的问题:挂起只有分片记着,从最后一轮的尾部读,不重放全部事件 */
  const pendingCache = new Map<string, { key: string; pending: Pause | null }>()
  const pendingOf = (home: string, rounds: number[]): Pause | null => {
    // 旧轮次的分片不会再变:轮次没变、最后一轮的文件没变,答案就不会变
    const last = rounds.at(-1)
    const key = `${rounds.join(',')}|${last === undefined ? '-' : statKey(shardFile(home, last))}`
    const cached = pendingCache.get(home)
    if (cached && cached.key === key) return cached.pending
    const restored = readPending(home, rounds)
    const pending: Pause | null = restored ? (restored.pause as unknown as Pause) : null
    pendingCache.set(home, { key, pending })
    return pending
  }

  /**
   * 每轮的 token 用量与耗时:库里那一行是权威(撤销掉的不算),工作台重启后也在。
   * 表里不存合计,按输入 + 输出算。概览页的用量区块与对话小字的累计都读它。
   */
  const usageByRound = (workspace: FilmWorkspace): Map<number, RoundUsage> => {
    const byRound = new Map<number, RoundUsage>()
    for (const row of workspace.record.rounds()) {
      if (row.status === 'voided') continue
      byRound.set(row.round, {
        requests: row.requests,
        promptTokens: row.promptTokens,
        completionTokens: row.completionTokens,
        cachedTokens: row.cachedTokens,
        totalTokens: row.promptTokens + row.completionTokens,
        elapsedMs: row.elapsedMs,
      })
    }
    return byRound
  }

  /** 每轮用量按轮次从旧到新 */
  const usageRounds = (usages: Map<number, RoundUsage>): Array<{ round: number; usage: RoundUsage }> => [...usages].map(([round, usage]) => ({ round, usage }))

  const stateOf = (ws: string, film: string): Record<string, unknown> | null => {
    const session = sessionOf(ws, film)
    if (!session) return null
    const { workspace } = session
    const row = filmRowOf(ws, film)
    // 打开这部片子:它现在算出来的摘要写回库里,列表页下一回直接读库
    if (row) indexFilm(row, workspace)
    const siblings = filmRowsOf(ws)
    const dir = workspace.home
    const read = existsSync(join(dir, FILM_FILE)) ? readProject(dir) : null
    const checkpoints = workspace.checkpoints()
    const outName = workspace.rendered()?.out ?? workspace.outName()
    const outFile = existsSync(workspace.path(outName)) ? workspace.path(outName) : null
    const outExists = outFile !== null
    const failed = workspace.renderFailure()
    const files = workspace.sourceFileStats()
    const savedAt = files.length ? Math.max(...files.map((file) => file.mtimeMs)) : null
    const agent = session.agent
    // 对话读分片里给人看的那一半;一轮进行中只给这一轮之前的(这一轮的进展走事件,免得重复)
    const rounds = aliveRounds(workspace)
    const items = conversationItemsOf(workspace.home, rounds)
    const shown = session.busy ? items.filter((item) => item.round <= session.roundBefore) : items
    const pending = agent?.pending?.pause ?? pendingOf(workspace.home, rounds)
    const usages = usageByRound(workspace)
    const delivered = outExists && !failed && (read?.issues ?? []).every((issue) => issue.level !== 'error')
    const meta = readFilmMeta(workspace.home)
    const images = workspace.images()
    const fileRefs = files.map((file) => file.ref)
    const script = scriptViewOf(workspace)
    const look = lookStatus(workspace)
    return {
      name: film,
      title: meta.label ?? film,
      /** 叙事模式与文案/分镜表全文:文案页读它 */
      mode: script.mode,
      script,
      variantOf: row?.variantOf ? (library.library.findFilmById(row.variantOf)?.slug ?? null) : null,
      /** 这部片子的一句话需求、主题与叙事、旁白音色 */
      brief: meta.brief ?? null,
      topic: meta.topic ?? null,
      narrative: meta.narrative ?? null,
      voiceProvider: meta.voiceProvider ?? null,
      voice: meta.voice ?? null,
      workspace: {
        ...workspaceView(ws, join(root, ws)),
        films: siblings.map((item) => filmView(ws, item)),
      },
      /** 同工作区里的其它片子:新建变体时选来源 */
      siblings: siblings.filter((item) => item.slug !== film).map((item) => ({ name: item.slug, title: item.idxLabel ?? item.slug })),
      /** 可以撤销的最近一轮:第几轮、用户当时说的第一句话;没有可撤的一轮是 null */
      undo: undoable(workspace),
      dir: workspace.home,
      busy: session.busy,
      /** 按段推进在后台跑:前端按状态轮询,不走事件流 */
      directing: session.directing,
      directNote: session.directNote,
      llm: Boolean(llm),
      film: read?.project.film ?? null,
      issues: read?.issues ?? [],
      seconds: read ? filmDuration(read.project.film) : null,
      /** seconds 为 null(有片段没写起止)时退回到这个值,时间线照样画 */
      knownSeconds: knownSecondsOf(read?.project.film ?? null),
      checkpoints,
      reviewRounds: workspace.reviewRounds(),
      credits: workspace.credits(),
      /** 用户附件:路径、用途(未定 / 素材 / 参考)与有没有进片;用途由模型定,界面只读 */
      attachments: attachmentsView(ws, film, workspace),
      files: fileRefs,
      savedAt,
      /** 步骤条:定方案、文案确认(文案驱动)、看画面是否已过,做片子与交付哪一步在进行 */
      steps: { treatment: checkpoints.treatment?.approved === true || Boolean(checkpoints.treatment?.decision) || fileRefs.includes('treatment.md'), script: script.mode === 'script' ? script.approved : null, look: look.approved, now: delivered ? null : 'making' },
      /** 分镜与关键帧确认状态:是否有效、是否因文档/关键帧改动而过期、哪些拍/关键帧变了 */
      look,
      /** 用户在提案里选中的风格/结构:主区与进度读它,不再回头猜 */
      decision: workspace.decision('treatment'),
      /** 制作进度卡:每一步都按落盘的实物算 */
      progress: progressOf(workspace),
      stills: images.map((image) => image.ref),
      /** 镜头 id → 关键帧联系表:已选方案页按它拼分镜墙 */
      stillsByShot: workspace.stillsByShot(),
      posterUrl: images.some((image) => image.ref === 'poster.png') ? fileUrl(ws, film, 'poster.png') : null,
      out: outFile ? { name: outName, url: `${fileUrl(ws, film, outName)}?m=${statSync(outFile).mtimeMs}` } : null,
      /** 上一次整片渲染失败的原因:旧成片还在,但不算已交付 */
      renderFailed: failed ? { at: failed.at, message: failed.message } : null,
      pending,
      /** 托管开关:界面上每轮可切,关掉就回到每个挂起都停下来等用户 */
      autopilot: session.autopilot,
      /** 每轮的 token 用量与耗时:上一轮与累计(进程内累计);界面按轮从库里取,这里留作状态接口的原始值 */
      usage: session.usage,
      /** 每轮用量按轮次从旧到新:概览页的用量区块与对话小字的累计读它 */
      roundUsage: usageRounds(usages),
      /** 最近一条事件的序号:订阅方断线后对不上号(比如工作台重启过),就知道这一轮不会再有下文 */
      seq: session.seq,
      humanOverrides: workspace.overrides(),
      cues: cuesOf(dir, read?.project.film ?? null),
      /** 配乐量出稳定节拍时的拍点(已换算到成片时间轴);没量过、量不出稳定节拍或没有配乐时为 null,时间线不画拍点刻度 */
      beats: beatsOnTimeline(workspace, read?.project.film ?? null),
      /** 时间线为什么是空的:界面上自查用(成片在却画不出轨道时把这些列出来) */
      diagnostics: {
        filmHtml: existsSync(join(dir, FILM_FILE)),
        clips: clipsOf(read?.project.film ?? null).length,
        issues: (read?.issues ?? []).length,
        out: outExists ? outName : null,
        dir: workspace.home,
        /** 没写起止(#t=)的片段:按整段素材播,时长要量素材才知道,整片时长因此算不出来 */
        openClips: openClipsOf(read?.project.film ?? null),
      },
      conversation: chatOfItems(ws, film, workspace, shown, usages),
    }
  }

  /** 工作区层的状态:设定、已有的片子、工作区层的对话与等待中的问题 */
  const workspaceStateOf = (workspace: string): Record<string, unknown> | null => {
    const session = workspaceSessionOf(workspace)
    const entry = listWorkspaces(root).find((item) => item.name === workspace)
    if (!session || !entry) return null
    const agent = session.agent
    // 对话读分片里给人看的那一半;一轮进行中只给这一轮之前的
    const rounds = aliveRounds(session.workspace)
    const items = conversationItemsOf(session.workspace.home, rounds)
    const shown = session.busy ? items.filter((item) => item.round <= session.roundBefore) : items
    const pending = agent?.pending?.pause ?? pendingOf(session.workspace.home, rounds)
    const usages = usageByRound(session.workspace)
    // 打开工作区:它现在算出来的标题与描述写回库里
    indexWorkspace(workspace)
    return {
      ...workspaceView(workspace, entry.dir),
      films: filmRowsOf(workspace).map((row) => filmView(workspace, row)),
      busy: session.busy,
      llm: Boolean(llm),
      conversation: chatOfItems(workspace, '', session.workspace, shown, usages),
      pending,
      autopilot: session.autopilot,
      /** 每轮的 token 用量与耗时:上一轮与累计(进程内累计);界面按轮从库里取,这里留作状态接口的原始值 */
      usage: session.usage,
      /** 每轮用量按轮次从旧到新:对话小字的累计读它 */
      roundUsage: usageRounds(usages),
      seq: session.seq,
    }
  }

  /** 风格库条目的展示视图:列表、预览与对话页都读它 */
  const styleEntriesView = (): Array<Record<string, unknown>> =>
    styleLibEntries(stylesDir).map((entry) => ({
      id: entry.id,
      title: entry.title,
      summary: entry.summary,
      version: entry.version,
      palette: entry.palette,
      type: entry.type,
      motion: entry.motion,
      keywords: entry.keywords,
      archived: entry.archived,
      draft: entry.draft,
      previewUrl: entry.preview ? `/api/styles/${entry.id}/preview?v=${Math.round(entry.updatedAt)}` : null,
      updatedAt: entry.updatedAt,
      style: entry.meta,
    }))

  /** 参考风格(内置 + 本机 Lemo 风格包):只读,供风格库页翻看与「照着做一套」 */
  const styleCatalogView = (): Array<Record<string, unknown>> =>
    styleCatalog(refOptions()).map((entry) => ({
      id: entry.id,
      source: entry.source,
      title: entry.title,
      subtitle: entry.subtitle ?? '',
      summary: entry.summary,
      palette: entry.palette,
      tags: entry.tags,
      category: entry.category ?? '',
      frame: entry.frame,
    }))

  /** 风格库层的状态:条目、参考风格、对话与等待中的问题 */
  const styleStateOf = (): Record<string, unknown> => {
    const session = styleSessionOf()
    const agent = session.agent
    const rounds = aliveRounds(session.workspace)
    const items = conversationItemsOf(session.workspace.home, rounds)
    const shown = session.busy ? items.filter((item) => item.round <= session.roundBefore) : items
    const pending = agent?.pending?.pause ?? pendingOf(session.workspace.home, rounds)
    const usages = usageByRound(session.workspace)
    return {
      entries: styleEntriesView(),
      catalog: styleCatalogView(),
      busy: session.busy,
      llm: Boolean(llm),
      conversation: chatOfItems('styles', '', session.workspace, shown, usages, (path) => styleImageUrl(session.workspace, path)),
      pending,
      autopilot: session.autopilot,
      usage: session.usage,
      roundUsage: usageRounds(usages),
      seq: session.seq,
    }
  }

  /**
   * 分片里给人看的那一半 → 聊天气泡:用户气泡、agent 的文字,工具行挂在最近一条 agent 气泡下。
   * 工具行的参数与结果在落盘时已经裁剪过,这里只负责把图片路径换成可访问的地址。
   * 每轮的用量接在这一轮最后一条气泡上:它属于这一轮,不该占顶栏。
   */
  const chatOfItems = (
    ws: string,
    film: string,
    workspace: FilmWorkspace,
    items: ConversationItem[],
    usages: Map<number, RoundUsage>,
    imageOf?: (path: string) => string | null,
  ): ChatItem[] => {
    const out: ChatItem[] = []
    /** 这一轮在 out 里从哪一条开始:只有这一轮真留下了气泡,才把用量接上去 */
    let roundStart = 0
    for (const [index, item] of items.entries()) {
      if (index === 0 || items[index - 1]!.round !== item.round) roundStart = out.length
      if (item.kind === 'user' || item.kind === 'answer') {
        if (item.text.trim()) out.push({ kind: 'user', text: item.text })
      } else if (item.kind === 'agent') {
        if (item.text.trim()) out.push({ kind: 'agent', text: item.text, tools: [] })
      } else if (item.kind === 'error') {
        if (item.message.trim()) out.push({ kind: 'error', text: item.message })
      } else if (item.kind === 'tool') {
        // 挂起时落下的那一行没有结果;后面有用户的答复就算已答,不再显示"等你答复"
        const waiting = item.pending === true && !items.slice(index + 1).some((later) => later.kind === 'answer')
        const note = waiting ? '等你答复' : item.ok || item.name === 'request_approval' ? item.note : item.note ? `出错:${item.note}` : null
        const tool: ToolLine = {
          name: item.name,
          args: item.args,
          ok: item.ok,
          note,
          images: item.images.map((path) => (imageOf ? imageOf(workspace.path(path)) : imageUrl(ws, film, workspace, workspace.path(path)))).filter((url): url is string => url !== null),
        }
        const last = out.at(-1)
        if (last && last.kind === 'agent') last.tools!.push(tool)
        else out.push({ kind: 'agent', text: '', tools: [tool] })
      }
      // 一轮到这里结束:用量接在这一轮最后一条气泡上
      if (items[index + 1]?.round !== item.round && out.length > roundStart) {
        const usage = usages.get(item.round)
        if (usage) out[out.length - 1]!.usage = usage
      }
    }
    return out
  }

  const SSE_HEADERS = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' }

  /** 发一条事件给这部片子所有在看的人;记进本轮的流水,断线重连时按序号补发 */
  const publish = (session: Session, event: StudioEvent): void => {
    const seq = ++session.seq
    session.events.push({ seq, event })
    const frame = `id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`
    for (const viewer of session.viewers) viewer.res.write(frame)
  }

  /**
   * 订阅一部片子的事件。after(含)之前的都算看过,只补发之后的;
   * 没给可用的 after 时:一轮进行中就从头补这一轮(刷新页面回来仍能看到全过程),空闲就只等新事件。
   */
  const subscribe = (res: ServerResponse, session: Session, after: number | null, closeAtEnd: boolean): void => {
    res.writeHead(200, SSE_HEADERS)
    // 没有可补发的事件时也要立刻把头发出去:浏览器收到头才算订阅建立,页面才敢开始这一轮
    res.flushHeaders()
    // 按段推进那一轮没有事件可补:events 里是上一轮对话的,补发出去会被当成这一轮的进展
    const from = after !== null && after <= session.seq ? after : session.busy && !session.directing ? 0 : session.seq
    for (const { seq, event } of session.events) if (seq > from) res.write(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`)
    const viewer: Viewer = { res, closeAtEnd }
    session.viewers.add(viewer)
    res.on('close', () => session.viewers.delete(viewer))
  }

  /**
   * 开一轮;同一部片子同时只跑一轮。这一轮的事件发给所有订阅者;
   * res 给出时:streamResponse 的连接自己收完这一轮的全部事件再关,否则立刻回一句"已开始"。
   */
  const startRound = (session: Session | null, res: ServerResponse | null, streamResponse: boolean, message: string, task: (session: Session) => Promise<AgentOutcome>, autopilot?: boolean): void => {
    const agent = session ? agentOf(session) : null
    if (!session || !agent) {
      if (res) json(res, 503, { error: '没有配置 LLM:只能浏览,不能创作' })
      return
    }
    if (session.busy) {
      if (res) json(res, 409, { error: '这部片子正有一轮在进行,请等它结束' })
      return
    }
    // 托管开关每轮可切:这一轮开始时按界面上传来的设一次,轮内不再改
    if (autopilot !== undefined) session.autopilot = autopilot
    agent.setAutopilot(session.autopilot)
    remember(session)
    session.busy = true
    session.events = []
    // 这一轮的第一条事件是用户说的话:订阅的人(刷新回来的页面、另一个标签页)重放时对话是完整的
    publish(session, { type: 'user', text: message })
    if (res && streamResponse) subscribe(res, session, 0, true)
    else if (res) json(res, 200, { ok: true, started: true })
    // agent 循环自己会发 done;只有它没发(比如没进循环就返回)时才由这里补一条
    let reported = false
    session.emit = (event: AgentEvent | StudioEvent): void => {
      if (event.type === 'done') reported = true
      // 每轮的用量在这里累计:事件里直接带上累计,界面只赋值——重连补发同一轮也不会算两次
      if (event.type === 'usage') {
        const prev = session.usage
        const total = prev ? plusUsage(prev.total, event.usage) : { ...event.usage }
        session.usage = { last: event.usage, rounds: (prev?.rounds ?? 0) + 1, total }
        remember(session)
        publish(session, { type: 'usage', usage: event.usage, rounds: session.usage.rounds, total })
        return
      }
      publish(session, event)
      // update_film 改了片名:立刻告诉界面,不用等这一轮结束才看到新名字
      if (event.type === 'tool' && event.ok && event.name === 'update_film') {
        const label = readFilmMeta(session.workspace.home).label
        if (label) publish(session, { type: 'title', title: label })
      }
    }
    // 这一轮之前的最后一轮是第几轮:进行中给界面的对话只到这一轮,这一轮的进展走事件。
    // 挂起后接着答时这一轮在库里已经存在(running),基线要退到它前面:
    // 否则快照已经含这一轮的气泡,重放事件再加一遍,刷新后就会看到两条一样的消息
    const roundBefore = agent.pending ? agent.currentRound - 1 : agent.currentRound
    let running: Promise<AgentOutcome>
    try {
      running = task(session)
    } catch (error) {
      running = Promise.reject(error)
    }
    session.roundBefore = roundBefore
    running
      .then((outcome) => {
        if (outcome.status !== 'paused' && !reported) publish(session, { type: 'done', text: outcome.text, status: outcome.status })
      })
      .catch((error: unknown) => publish(session, { type: 'error', message: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        session.busy = false
        session.emit = null
        // 这一轮跑的时候换过模型:旧 agent 攥着旧 LLM,丢掉它,下一句再按新配置造
        if (session.stale) {
          session.stale = false
          session.agent = null
        }
        for (const viewer of session.viewers) {
          if (viewer.closeAtEnd) {
            session.viewers.delete(viewer)
            viewer.res.end()
          }
        }
        reindex(session)
      })
  }

  /** 订阅连接空闲时定期发个注释,免得中间的代理把长连接掐掉 */
  const heartbeat = setInterval(() => {
    for (const session of sessions.values()) for (const viewer of session.viewers) if (!viewer.closeAtEnd) viewer.res.write(': ping\n\n')
  }, 20_000)
  heartbeat.unref()

  /**
   * 缩略图与波形的生成要起浏览器/ffmpeg,一张冷启动就要几秒。
   * 浏览器对同一个地址只有几条连接:让这些请求占着连接等,切换片子时的状态请求就排不上,
   * 界面会卡着不动。所以没缓存的图立刻回 202(后台生成),前端隔一会儿再来要。
   */
  const MAX_THUMB_JOBS = 2
  const thumbJobs = new Map<string, Promise<string | null>>()
  /** 生成失败过的图:这段时间内不再重试(前端每秒都来要,坏页面会被反复起浏览器或 ffmpeg) */
  const THUMB_RETRY_MS = 60_000
  const thumbFailures = new Map<string, number>()
  const recentlyFailed = (key: string): boolean => {
    const at = thumbFailures.get(key)
    return at !== undefined && Date.now() - at < THUMB_RETRY_MS
  }
  let thumbRunning = 0
  const thumbQueue: Array<() => void> = []
  const withThumbSlot = async <T>(job: () => Promise<T>): Promise<T> => {
    if (thumbRunning >= MAX_THUMB_JOBS) await new Promise<void>((done) => thumbQueue.push(done))
    thumbRunning++
    try {
      return await job()
    } finally {
      thumbRunning--
      thumbQueue.shift()?.()
    }
  }
  /** 同一张图只生成一次:后来的请求复用正在进行的那次 */
  const oncePerThumb = (key: string, job: () => Promise<string | null>): Promise<string | null> => {
    const running = thumbJobs.get(key)
    if (running) return running
    // 后台任务失败(页面不合规、浏览器或 ffmpeg 起不来)不能拖垮整个工作台:
    // 没人接的 Promise 拒绝会让 Node 直接退出,正在跑的那一轮也跟着没了。记一笔,当作"这张图没有"。
    const started = withThumbSlot(job)
      .catch((error: unknown) => {
        thumbFailures.set(key, Date.now())
        console.error(`缩略图生成失败(${key}):${error instanceof Error ? error.message : String(error)}`)
        return null
      })
      .finally(() => thumbJobs.delete(key))
    thumbJobs.set(key, started)
    return started
  }

  /**
   * 一段素材里的一个画面:页面片段用 OpenFilm 取,视频片段用 ffmpeg 取,图片直接用;按内容缓存。
   * p 是片段内的相对位置(0–1):胶片条按它给同一段素材取不同时刻的帧;不给就取开头那一帧。
   * 返回 undefined 表示这张图还没有、已经在后台生成(前端稍后重试)。
   */
  const thumbOf = (ws: string, film: string, session: Session, clip: Clip, p?: number): string | null | undefined => {
    const { workspace } = session
    const source = workspace.path(clip.src)
    if (!existsSync(source)) return null
    if (clip.kind === 'image') return fileUrl(ws, film, clip.src)
    const start = clip.start ?? 0
    const span = clip.end === null || clip.end === undefined ? null : Math.max(0, clip.end - start)
    const head = clip.kind === 'video' ? 0.05 : 0
    const ratio = p !== undefined && Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 0
    // 没写起止的片段量不出素材有多长:只给开头那一帧,不去猜后面的时刻
    const at = span === null ? start + head : Math.max(start, Math.min(start + span * ratio, start + span - head))
    const target = workspace.path(`${THUMBS}/${shortHash('thumb', clip.kind, clip.src, sourceKey(source), at.toFixed(3))}.png`)
    if (existsSync(target)) return fileUrl(ws, film, workspace.rel(target))
    if (recentlyFailed(target)) return null
    void oncePerThumb(target, async () => {
      if (existsSync(target)) return fileUrl(ws, film, workspace.rel(target))
      mkdirSync(dirname(target), { recursive: true })
      if (clip.kind === 'page') {
        const still = await renderStills(workspace.home, { src: clip.src, ts: [at] })
        copyFileSync(workspace.path(still.image), target)
      } else if (clip.kind === 'video') await grabFrame(source, at, target)
      else return null
      return fileUrl(ws, film, workspace.rel(target))
    })
    return undefined
  }

  /** 把一条声音片段画成波形,按内容缓存;undefined 表示还在后台生成 */
  const waveOf = (ws: string, film: string, session: Session, clip: Clip): string | null | undefined => {
    const { workspace } = session
    const source = workspace.path(clip.src)
    if (!existsSync(source)) return null
    const target = workspace.path(`${THUMBS}/${shortHash('wave', clip.src, sourceKey(source), clip.start, clip.end)}.png`)
    if (existsSync(target)) return fileUrl(ws, film, workspace.rel(target))
    if (recentlyFailed(target)) return null
    void oncePerThumb(target, async () => {
      if (existsSync(target)) return fileUrl(ws, film, workspace.rel(target))
      const start = clip.start ?? 0
      const seconds = (clip.end ?? (await probe(source)).duration) - start
      mkdirSync(dirname(target), { recursive: true })
      const code = await new Promise<number | null>((done) => {
        const args = ['-v', 'error', '-y', '-ss', String(start), '-t', String(seconds), '-i', source, '-filter_complex', 'aformat=channel_layouts=mono,showwavespic=s=1400x64:colors=0xffffff', '-frames:v', '1', target]
        const child = spawn(ffmpegPath(), args, { stdio: 'ignore' })
        child.once('error', () => done(null))
        child.once('close', (value) => done(value ?? -1))
      })
      return code === 0 && existsSync(target) ? fileUrl(ws, film, workspace.rel(target)) : null
    })
    return undefined
  }

  /** 手改:登记后立刻合并进剪辑单;agent 之后写剪辑单也覆盖不掉 */
  const setOverrides = (ws: string, film: string, session: Session, clipId: string, overrides: Override[]): { code: number; body: unknown } => {
    if (!Array.isArray(overrides) || typeof clipId !== 'string') return { code: 400, body: { error: '需要 clipId 与 overrides 数组' } }
    const read = readProject(session.workspace.home)
    const clip = clipsOf(read.project.film).find((item) => item.id === clipId)
    if (!clip) return { code: 404, body: { error: `没有片段 ${clipId}` } }
    if (!session.human) return { code: 400, body: { error: '工作区层没有手改:手改属于某一部片子' } }
    session.human.setOverrides(clipId, overrides)
    clip.overrides = overrides
    // 人自己动剪辑单:不记进变更集,撤销某一轮时它算用户的手改,留着不动
    session.workspace.writeHuman(FILM_FILE, serializeFilm(read.project.film))
    return { code: 200, body: { ok: true, state: stateOf(ws, film) } }
  }

  /** 左侧工作区列表:每个工作区下有哪些片子、各自到哪一步了。一条查询的事,不建会话也不读文件 */
  const libraryView = () => ({
    workspaces: library.sync().map(({ workspace, films }) => ({
      name: workspace.slug,
      title: workspace.idxTitle ?? workspace.slug,
      description: workspace.idxDescription,
      films: films.map((film) => filmView(workspace.slug, film)),
    })),
    llm: Boolean(llm),
    capabilities: capabilitySummary(capabilities),
    root,
  })

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://local')
    const path = url.pathname
    try {
      // 只应答发给工作台自己地址的请求:域名重绑定时 Host 是别人的域名;别的网页发起的请求带别的 Origin
      if (!trustedHost(req.headers.host, options.host ?? '127.0.0.1')) return json(res, 403, { error: '拒绝:Host 不是工作台的地址' })
      if (req.method !== 'GET' && req.method !== 'HEAD' && !trustedOrigin(req.headers.origin, req.headers.host)) return json(res, 403, { error: '拒绝:请求来自别的网页' })
      if (req.method === 'GET' && path === '/') {
        res.writeHead(200, { 'content-type': MIME['.html']!, 'cache-control': 'no-cache' })
        res.end(readFileSync(join(web, 'index.html')))
        return
      }
      const asset = /^\/(styles\.css|app\.js|preview\.html)$/.exec(path)
      if (asset && req.method === 'GET') {
        res.writeHead(200, { 'content-type': MIME[extname(path)]!, 'cache-control': 'no-cache' })
        res.end(readFileSync(join(web, asset[1]!)))
        return
      }
      const assetsList = /^\/api\/workspaces\/([a-z0-9-]+)\/assets$/.exec(path)
      if (assetsList && req.method === 'GET') {
        const dir = join(listWorkspaces(root).find((item) => item.name === assetsList[1])?.dir ?? '', 'assets')
        return json(res, 200, { files: existsSync(dir) ? readdirSync(dir).filter((name) => statSync(join(dir, name)).isFile()).sort() : [] })
      }
      if (path === '/api/references' && req.method === 'GET') {
        // 库级风格库条目默认隐藏(数量会多),指南面板单独把它们列出来
        const all = [...listReferences(refOptions(), ''), ...styleLibRefs(refOptions())]
        return json(res, 200, { references: all.map(({ id, kind, title, description, source }) => ({ id, kind, title, description, source })) })
      }
      // 风格参考的真实画面:风格库条目用 preview.png,外部风格包用成片里的帧;模型编的 id 与越界路径都取不到
      const styleFramePath = /^\/api\/style-frame\/(.+)$/.exec(path)
      if (styleFramePath && req.method === 'GET') {
        const found = styleFrame(decodeURIComponent(styleFramePath[1]!), refOptions())
        if (!found) return json(res, 404, { error: '没有这张风格示意' })
        return serveFile(found.path, req, res)
      }
      // 风格库:条目预览图与条目里的文件(预览渲染产物、范例页等)
      const stylePreview = /^\/api\/styles\/([a-z0-9][a-z0-9-]*)\/preview$/.exec(path)
      if (stylePreview && req.method === 'GET') {
        const file = join(stylesDir, stylePreview[1]!, 'preview.png')
        if (!existsSync(file)) return json(res, 404, { error: '这套风格还没有预览图' })
        return serveFile(file, req, res)
      }
      if (path === '/api/styles/file' && req.method === 'GET') {
        const rel = url.searchParams.get('path') ?? ''
        const target = resolve(stylesDir, rel)
        if (!target.startsWith(resolve(stylesDir) + '/') || !existsSync(target) || !statSync(target).isFile()) return json(res, 404, { error: '没有这个文件' })
        return serveFile(target, req, res)
      }
      // 风格库层的对话:单例会话,和片子的对话一样有状态、事件流与叫停
      const stylesApi = /^\/api\/styles(?:\/(agent|answer|events|stop))?$/.exec(path)
      if (stylesApi) {
        const [, action] = stylesApi as unknown as [string, string | undefined]
        const session = styleSessionOf()
        if (!action) {
          if (req.method !== 'GET') return json(res, 405, { error: '不支持的方法' })
          return json(res, 200, styleStateOf())
        }
        if (action === 'events') {
          if (req.method !== 'GET') return json(res, 405, { error: '不支持的方法' })
          const asked = req.headers['last-event-id'] ?? url.searchParams.get('after')
          const after = asked === undefined ? Number.NaN : Number(asked)
          return subscribe(res, session, Number.isFinite(after) ? after : null, false)
        }
        if (req.method !== 'POST') return json(res, 405, { error: '不支持的方法' })
        const body = await readBody(req, maxBody)
        if (action === 'stop') {
          if (!session.busy || !session.agent) return json(res, 409, { error: '现在没有在进行的一轮' })
          session.agent.abort()
          return json(res, 200, { ok: true })
        }
        const message = String(body.message ?? body.text ?? '').trim()
        if (!message) return json(res, 400, { error: '内容不能为空' })
        startRound(session, res, body.stream !== false, message, (active) => {
          const agent = active.agent!
          return agent.pending ? agent.answer(message, typeof body.choice === 'string' ? body.choice : undefined) : agent.send(message)
        }, typeof body.autopilot === 'boolean' ? body.autopilot : undefined)
        return
      }
      if (path === '/api/library' && req.method === 'GET') return json(res, 200, libraryView())
      // 导入时选目录:列服务端本机的子目录(只列目录,不读文件内容)。
      // 像片子的目录排在前面并标出来;不给 path 就从主目录开始
      if (path === '/api/fs' && req.method === 'GET') {
        const asked = url.searchParams.get('path')?.trim() || homedir()
        const dir = resolve(asked)
        try {
          if (!statSync(dir).isDirectory()) return json(res, 400, { error: `不是目录:${dir}` })
          const dirs = readdirSync(dir, { withFileTypes: true })
            .flatMap((entry) => {
              const target = join(dir, entry.name)
              try {
                return statSync(target).isDirectory() ? [{ name: entry.name, path: target, film: looksLikeFilmDir(target) }] : []
              } catch {
                return []
              }
            })
            .sort((a, b) => Number(b.film) - Number(a.film) || a.name.localeCompare(b.name, 'en', { numeric: true }))
          const parent = dirname(dir)
          return json(res, 200, { path: dir, parent: parent === dir ? null : parent, dirs: dirs.slice(0, 500), total: dirs.length, film: looksLikeFilmDir(dir) })
        } catch {
          return json(res, 400, { error: `打不开这个目录:${dir}` })
        }
      }
      // 从本机目录导入一部片子:带 state.json 的导出包整份导入(UUID 与库状态不变),
      // 普通片子文件夹(没有 state.json)只导内容,按目录名或片名新建工作区与片子
      if (path === '/api/import' && req.method === 'POST') {
        const body = await readBody(req, maxBody)
        const source = typeof body.path === 'string' ? body.path.trim() : ''
        if (!source) return json(res, 400, { error: '需要要导入的目录路径:path' })
        try {
          const imported = library.importFilm({
            source,
            ...(typeof body.workspace === 'string' && body.workspace.trim() ? { workspace: body.workspace.trim() } : {}),
            ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}),
          })
          return json(res, 200, { workspace: imported.workspace.slug, film: imported.film.slug, withState: imported.withState })
        } catch (error) {
          return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      }
      // 案例:可以照着开工的灵感。fork 把案例的片子带进一个新的工作区
      if (path === '/api/cases' && req.method === 'GET') {
        return json(res, 200, {
          cases: listCases(casesDir).map((info) => ({
            ...info,
            posterUrl: info.poster ? `/api/cases/${info.id}/poster` : null,
            filmUrl: info.film ? `/api/cases/${info.id}/film` : null,
          })),
        })
      }
      // 全网热点:起手页灵感的实时来源;抓不到时退回离线精选,不让页面空着
      if (path === '/api/hot' && req.method === 'GET') {
        return json(res, 200, { topics: await hotFeed.list() })
      }
      // 热点封面图:只转发缓存里登记的来源图片,不接受任意 URL
      const hotImage = /^\/api\/hot\/image\/([^/]+)$/.exec(path)
      if (hotImage && req.method === 'GET') {
        const image = await hotFeed.image(decodeURIComponent(hotImage[1]!))
        if (!image) return json(res, 404, { error: '没有这张热点图' })
        res.writeHead(200, { 'content-type': image.type, 'content-length': image.data.length, 'cache-control': 'public, max-age=3600' })
        res.end(image.data)
        return
      }
      // 本地优秀案例(已安装的外部风格包样片):有真画面、片名与故事钩子;没装包时为空
      if (path === '/api/showcase' && req.method === 'GET') {
        return json(res, 200, { items: listShowcase(options.references ?? {}) })
      }
      const caseFile = /^\/api\/cases\/([a-z0-9-]+)\/(poster|film)$/.exec(path)
      if (caseFile && req.method === 'GET') {
        const info = readCase(casesDir, caseFile[1]!)
        const file = info ? (caseFile[2] === 'poster' ? info.poster : info.film) : undefined
        if (!info || !file) return json(res, 404, { error: '这个案例没有这张图或示例片' })
        return serveFile(join(casesDir, info.id, file), req, res)
      }
      const caseFork = /^\/api\/cases\/([a-z0-9-]+)\/fork$/.exec(path)
      if (caseFork && req.method === 'POST') {
        const body = await readBody(req, maxBody)
        const name = typeof body.name === 'string' ? body.name.trim() : undefined
        try {
          const forked = library.forkCase(casesDir, caseFork[1]!, name || undefined)
          return json(res, 200, { name: forked.workspace.slug, film: forked.film.slug, state: stateOf(forked.workspace.slug, forked.film.slug) })
        } catch (error) {
          return json(res, error instanceof HttpError ? error.status : 404, { error: error instanceof Error ? error.message : String(error) })
        }
      }

      // 设置:配模型密钥与可选能力。读不回传密钥原文;写进 .env 后立刻生效,不用重启
      if (path === '/api/settings' && req.method === 'GET') {
        return json(res, 200, { editable: settings.envFile !== null, envFile: settings.envFile, groups: SETTING_GROUPS, ...settingsView(process.env, settings.fromShell) })
      }
      if (path === '/api/settings' && req.method === 'POST') {
        if (!settings.envFile) return json(res, 405, { error: 'Settings are read-only on this Studio instance: start with --env to specify a .env file' })
        const body = await readBody(req, maxBody)
        const current = Object.fromEntries(SETTING_KEYS.map((key) => [key, process.env[key]?.trim() ?? '']))
        const values = validateSettings(body.values, current, process.env)
        if ([...sessions.values()].some((session) => session.busy)) return json(res, 409, { error: 'A round is still running — wait for it to finish before changing settings' })
        writeFileSync(settings.envFile, updateEnv(existsSync(settings.envFile) ? readFileSync(settings.envFile, 'utf8') : null, values), { mode: 0o600 })
        for (const [key, value] of Object.entries(values)) {
          if (value) process.env[key] = value
          else delete process.env[key]
        }
        // 换上新的模型与能力。已有的会话还攥着旧的模型:全部重建(状态都在磁盘上,重建不丢东西);
        // 它们的事件连接一并收掉,页面会重新订阅
        resetSessions()
        llm = llmFromEnv(process.env)
        capabilities = createCapabilities({ audioSources: audioSources() })
        modelsCache = null
        return json(res, 200, { ok: true, envFile: settings.envFile, ...settingsView(process.env, settings.fromShell) })
      }
      // 模型选择:把每家入口的模型并成一张表;用户只挑模型,走哪家由入口决定
      if (path === '/api/models' && req.method === 'GET') {
        const providers = llmProviders(process.env)
        const current = process.env.MOTIONSHOT_LLM_MODEL?.trim() ?? ''
        const active = resolveLLMProvider(process.env)?.provider.id ?? ''
        const reasoningEffort = normalizeReasoningEffort(process.env.MOTIONSHOT_LLM_REASONING_EFFORT) ?? ''
        const reasoningEfforts = [...REASONING_EFFORTS]
        if (providers.length === 0) return json(res, 200, { models: [], current, provider: active, providers: [], reasoningEffort, reasoningEfforts, reason: 'No model configured yet — open Settings to add your base URL, API key, and model name' })
        const cached = modelsCache && Date.now() - modelsCache.at < 60_000 ? modelsCache : null
        if (cached) return json(res, 200, { models: cached.models, current, provider: active, providers: cached.providers, reasoningEffort, reasoningEfforts, ...(cached.reason ? { reason: cached.reason } : {}) })
        // 每家自己探 /models;探不到就用配置里写的 MODELS,都没有就留空靠手输(别让一家拖住整张表)
        const listed = await Promise.all(providers.map(async (provider) => {
          let models = provider.models.slice()
          let reason = ''
          try {
            const response = await fetch(`${providerBaseUrl(provider)}/models`, { headers: { Authorization: `Bearer ${provider.apiKey}` }, signal: AbortSignal.timeout(8_000) })
            if (!response.ok) reason = `HTTP ${response.status}`
            else {
              const data = (await response.json()) as { data?: Array<{ id?: unknown }> }
              const ids = [...new Set((data.data ?? []).map((item) => item?.id).filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim()))].sort()
              models = [...new Set([...models, ...ids])]
            }
          } catch (error) {
            reason = error instanceof Error ? error.message : String(error)
          }
          return { id: provider.id, label: provider.label, models, ...(reason ? { reason } : {}) }
        }))
        const models = [...new Set(listed.flatMap((item) => item.models))]
        // 现在用的模型也要在列表里,否则菜单里看不到「当前」那一项
        if (current && !models.includes(current)) models.unshift(current)
        const failed = listed.filter((item) => item.reason)
        const reason = failed.length ? `${failed.map((item) => `${item.label}: ${item.reason}`).join('; ')} (you can type a model name directly)` : ''
        modelsCache = { at: Date.now(), models, providers: listed, reason }
        return json(res, 200, { models, current, provider: active, providers: listed, reasoningEffort, reasoningEfforts, ...(reason ? { reason } : {}) })
      }
      if (path === '/api/model' && req.method === 'POST') {
        const body = (await readBody(req, maxBody)) as { model?: unknown; provider?: unknown }
        const model = typeof body.model === 'string' ? body.model.trim() : ''
        const named = typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : ''
        if (!model) return json(res, 400, { error: 'Model name cannot be empty' })
        try {
          formatEnvValue('MOTIONSHOT_LLM_MODEL', model)
        } catch (error) {
          return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
        if (named && !llmProviders(process.env).some((provider) => provider.id === named)) return json(res, 400, { error: `Unknown provider: ${named}` })
        // 点名入口就认它;没点名按模型名找,找不到再退默认,和 llmFromEnv 的规则保持一致
        const resolved = resolveLLMProvider(named ? { ...process.env, MOTIONSHOT_LLM_PROVIDER: named } : process.env, model)
        if (!resolved) return json(res, 400, { error: 'No available provider for this model — add an API key in Settings, or configure MOTIONSHOT_LLM_PROVIDER_<ID>_* in .env' })
        const patch = { MOTIONSHOT_LLM_MODEL: model, MOTIONSHOT_LLM_PROVIDER: resolved.provider.id === 'default' ? '' : resolved.provider.id }
        if (settings.envFile) writeFileSync(settings.envFile, updateEnv(existsSync(settings.envFile) ? readFileSync(settings.envFile, 'utf8') : null, patch), { mode: 0o600 })
        for (const [key, value] of Object.entries(patch)) {
          if (value) process.env[key] = value
          else delete process.env[key]
        }
        // 换模型和改设置一样:已有的会话还攥着旧模型,全部重建(状态都在磁盘上),页面会重新订阅
        resetSessions()
        llm = llmFromEnv(process.env)
        modelsCache = null
        return json(res, 200, { ok: true, model, provider: resolved.provider.id, persisted: settings.envFile !== null })
      }
      // 思考强度:写进 .env 并立刻生效;留空表示跟随网关默认,不发这个字段
      if (path === '/api/reasoning' && req.method === 'POST') {
        const body = (await readBody(req, maxBody)) as { effort?: unknown }
        const raw = typeof body.effort === 'string' ? body.effort.trim().toLowerCase() : ''
        const effort = normalizeReasoningEffort(raw) ?? ''
        if (raw && !effort) return json(res, 400, { error: `Reasoning effort must be one of ${REASONING_EFFORTS.join(' / ')} (leave blank to use gateway default)` })
        const patch = { MOTIONSHOT_LLM_REASONING_EFFORT: effort }
        if (settings.envFile) writeFileSync(settings.envFile, updateEnv(existsSync(settings.envFile) ? readFileSync(settings.envFile, 'utf8') : null, patch), { mode: 0o600 })
        if (effort) process.env.MOTIONSHOT_LLM_REASONING_EFFORT = effort
        else delete process.env.MOTIONSHOT_LLM_REASONING_EFFORT
        // 会话里的 agent 还攥着旧 LLM:全部重建,页面会重新订阅
        resetSessions()
        llm = llmFromEnv(process.env)
        modelsCache = null
        return json(res, 200, { ok: true, reasoningEffort: effort, persisted: settings.envFile !== null })
      }
      // 旁白音色:列出某家供应商的音色;试听一句(返回音频字节,不落盘)
      if (path === '/api/tts/voices' && req.method === 'GET') {
        const tts = selectTts(capabilities.tts, url.searchParams.get('provider') ?? undefined)
        if (!tts.available) return json(res, 400, { error: tts.reason })
        try {
          const voices = await tts.voices()
          const search = (url.searchParams.get('search') ?? '').trim().toLowerCase()
          const language = (url.searchParams.get('language') ?? '').trim().toLowerCase()
          const asked = Number(url.searchParams.get('limit') ?? 40)
          const limit = Math.min(200, Math.max(1, Number.isFinite(asked) ? Math.round(asked) : 40))
          const matched = voices.filter((voice) => {
            if (language && !(voice.language ?? '').toLowerCase().includes(language)) return false
            if (!search) return true
            return `${voice.id} ${voice.name} ${voice.language ?? ''} ${(voice.tags ?? []).join(' ')}`.toLowerCase().includes(search)
          })
          return json(res, 200, { provider: tts.provider, default: capabilities.tts.default, total: voices.length, voices: matched.slice(0, limit) })
        } catch (error) {
          return json(res, 502, { error: error instanceof Error ? error.message : String(error) })
        }
      }
      if (path === '/api/tts/preview' && req.method === 'POST') {
        const body = await readBody(req, 64 * 1024)
        const tts = selectTts(capabilities.tts, typeof body.provider === 'string' ? body.provider : undefined)
        if (!tts.available) return json(res, 400, { error: tts.reason })
        const voice = typeof body.voice === 'string' ? body.voice.trim() : ''
        const asked = typeof body.text === 'string' ? body.text.trim() : ''
        const text = asked || 'This narration sample lets you preview how this voice sounds for your film.'
        if (text.length > 120) return json(res, 400, { error: 'Preview text must be 120 characters or fewer' })
        try {
          const out = await tts.synthesize({ text, ...(voice ? { voice } : {}), speed: 1 })
          res.writeHead(200, { 'content-type': out.mime, 'content-length': out.bytes.byteLength, 'cache-control': 'no-store' })
          res.end(Buffer.from(out.bytes))
        } catch (error) {
          return json(res, 502, { error: error instanceof Error ? error.message : String(error) })
        }
        return
      }

      if (path === '/api/workspaces' && req.method === 'POST') {
        const body = await readBody(req, maxBody)
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        const taken = new Set(listWorkspaces(root).map((workspace) => workspace.name))
        // 没给名字就直接建:文件夹顺延成 untitled、untitled-2;第一次说话时按那句话说把名字改掉
        const name = title ? slug(title, 'untitled') : uniqueName(taken, 'untitled')
        if (title && taken.has(name)) return json(res, 400, { error: `已经有这个名字的工作区:${name}` })
        const label = title || `未命名工作区${name === 'untitled' ? '' : ` ${name.split('-').pop()}`}`
        const workspace = library.createWorkspace({ name, info: { title: label, ...workspaceFields(body) } })
        indexWorkspace(workspace.slug)
        // 默认只建工作区:先聊清楚共同约束,再显式加片子(body.film 给出时才顺手带一部 main)
        if (body.film !== true) return json(res, 200, { name: workspace.slug })
        const film = library.createFilm({ workspace: workspace.slug, name: 'main', options: { label: title || '未命名' } })
        const session = sessionOf(workspace.slug, film.slug)
        if (session) reindex(session)
        return json(res, 200, { name: workspace.slug, film: film.slug })
      }
      // 改工作区层的信息:名称、描述、意图、目标、受众、平台、风格。给空串就是清掉那一项
      const patchWorkspace = /^\/api\/workspaces\/([a-z0-9-]+)$/.exec(path)
      if (patchWorkspace && req.method === 'PATCH') {
        const entry = listWorkspaces(root).find((item) => item.name === patchWorkspace[1])
        if (!entry) return json(res, 404, { error: `工作区不存在:${patchWorkspace[1]}` })
        const body = await readBody(req, maxBody)
        const info = readWorkspaceInfo(entry.dir) ?? { name: entry.name, createdAt: new Date().toISOString() }
        const next: WorkspaceInfo = { ...info, ...workspaceFields(body) }
        /** 这次真的落进 workspace.json 的字段:只有它们才上锁——给了但类型不对的字段不该留一把没有值的锁 */
        const applied = new Set<string>()
        // 没提到的字段不动;给了空串的清掉
        for (const key of ['title', 'description', 'background', 'intent', 'audience', 'platform', 'style'] as const) {
          if (typeof body[key] !== 'string') continue
          const value = (body[key] as string).trim()
          if (value) next[key] = value
          else delete next[key]
          applied.add(key)
        }
        if (Array.isArray(body.goals)) {
          const goals = (body.goals as unknown[]).filter((goal): goal is string => typeof goal === 'string' && goal.trim() !== '').map((goal) => goal.trim())
          if (goals.length > 0) next.goals = goals
          else delete next.goals
          applied.add('goals')
        }
        if (!next.title) next.title = entry.name
        // 手改过的字段上锁:agent 的 update_workspace 不再覆盖它们。锁和值在同一次原子写里落盘
        const locks = new Set(info.humanLocks ?? [])
        for (const key of applied) locks.add(key)
        next.humanLocks = [...locks]
        writeWorkspaceInfo(entry.dir, next)
        indexWorkspace(entry.name)
        // 整体规划:整份替换。改过的行与总述上锁:agent 的 update_workspace(plan=…) 不再覆盖它们
        if (body.plan !== undefined) {
          const before = readPlan(entry.dir)
          let plan: WorkspacePlan
          try {
            plan = normalizePlan(body.plan)
          } catch (error) {
            return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          const planLocks = new Set(before.humanLocks ?? [])
          const beforeRows = new Map(before.films.map((row) => [row.id, row]))
          for (const row of plan.films) {
            if (JSON.stringify(beforeRows.get(row.id) ?? null) !== JSON.stringify(row)) planLocks.add(planRowLock(row.id))
          }
          if ((plan.note ?? '') !== (before.note ?? '')) planLocks.add(PLAN_NOTE_LOCK)
          writePlan(entry.dir, { ...plan, humanLocks: prunePlanLocks([...planLocks], plan.films) })
        }
        return json(res, 200, { workspace: workspaceView(entry.name, entry.dir) })
      }
      // 工作区层的对话:只聊共同约束、开新片子;它自己也有状态、事件流与叫停
      const workspaceApi = /^\/api\/workspaces\/([a-z0-9-]+)(?:\/(agent|answer|events|stop))?$/.exec(path)
      if (workspaceApi) {
        const [, workspace, action] = workspaceApi as unknown as [string, string, string | undefined]
        const session = workspaceSessionOf(workspace)
        if (!session) return json(res, 404, { error: `工作区不存在:${workspace}` })
        if (!action) {
          if (req.method !== 'GET') return json(res, 405, { error: '不支持的方法' })
          return json(res, 200, workspaceStateOf(workspace))
        }
        if (action === 'events') {
          if (req.method !== 'GET') return json(res, 405, { error: '不支持的方法' })
          const asked = req.headers['last-event-id'] ?? url.searchParams.get('after')
          const after = asked === undefined ? Number.NaN : Number(asked)
          return subscribe(res, session, Number.isFinite(after) ? after : null, false)
        }
        if (req.method !== 'POST') return json(res, 405, { error: '不支持的方法' })
        const body = await readBody(req, maxBody)
        if (action === 'stop') {
          if (!session.busy || !session.agent) return json(res, 409, { error: '现在没有在进行的一轮' })
          session.agent.abort()
          return json(res, 200, { ok: true })
        }
        const message = String(body.message ?? body.text ?? '').trim()
        if (!message) return json(res, 400, { error: '内容不能为空' })
        // 工作区层不做"第一句话改名":名字与设定由 agent 的 update_workspace 写回
        startRound(session, res, body.stream !== false, message, (active) => {
          const agent = active.agent!
          return agent.pending ? agent.answer(message, typeof body.choice === 'string' ? body.choice : undefined) : agent.send(message)
        }, typeof body.autopilot === 'boolean' ? body.autopilot : undefined)
        return
      }
      // 工作区封面:上传一张图到工作区根,或把它读出来
      const cover = /^\/api\/workspaces\/([a-z0-9-]+)\/cover$/.exec(path)
      if (cover && req.method === 'POST') {
        const entry = listWorkspaces(root).find((item) => item.name === cover[1])
        if (!entry) return json(res, 404, { error: `工作区不存在:${cover[1]}` })
        const body = await readBody(req, maxBody)
        const data = typeof body.data === 'string' ? Buffer.from(body.data, 'base64') : null
        const extension = typeof body.name === 'string' ? extname(body.name.toLowerCase()) : '.png'
        if (!data?.length || !/^\.(png|jpe?g|webp|gif)$/.test(extension)) return json(res, 400, { error: '需要图片名(带扩展名)和 base64 的 data' })
        const info = readWorkspaceInfo(entry.dir)
        if (!info) return json(res, 404, { error: `工作区不存在:${cover[1]}` })
        // 换了扩展名就把旧的删掉,工作区根只留一张封面
        if (info.cover && info.cover !== `cover${extension}`) rmSync(join(entry.dir, info.cover), { force: true })
        writeFileSync(join(entry.dir, `cover${extension}`), data)
        writeWorkspaceInfo(entry.dir, { ...info, cover: `cover${extension}` })
        return json(res, 200, { workspace: workspaceView(entry.name, entry.dir) })
      }
      if (cover && req.method === 'GET') {
        const entry = listWorkspaces(root).find((item) => item.name === cover[1])
        const file = entry ? readWorkspaceInfo(entry.dir)?.cover : undefined
        if (!entry || !file) return json(res, 404, { error: '这个工作区还没有封面' })
        return serveFile(join(entry.dir, file), req, res)
      }
      const newFilm = /^\/api\/workspaces\/([a-z0-9-]+)\/films$/.exec(path)
      if (newFilm && req.method === 'POST') {
        const ws = newFilm[1]!
        const body = await readBody(req, maxBody)
        const entry = listWorkspaces(root).find((item) => item.name === ws)
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        const variantOf = typeof body.variantOf === 'string' ? body.variantOf : undefined
        if (!entry) return json(res, 404, { error: `工作区不存在:${ws}` })
        if (variantOf !== undefined && !entry.films.some((film) => film.name === variantOf)) return json(res, 400, { error: `这个工作区里没有片子:${variantOf}` })
        // 不给名字也能建:全新一部顺延成 film、film-2,变体顺延成 <来源>-variant
        const source = variantOf ? entry.films.find((film) => film.name === variantOf) : undefined
        const wanted = title ? slug(title, 'film') : source ? `${source.name}-variant` : 'film'
        const name = uniqueName(new Set(readdirSync(entry.dir)), wanted)
        const number = /^film-(\d+)$/.exec(name)?.[1] ?? /^.+variant-(\d+)$/.exec(name)?.[1]
        const base = source ? `《${readFilmMeta(source.dir).label ?? source.name}》的变体` : '新片子'
        const label = title || `${base}${number ? ` ${number}` : ''}`
        const film = library.createFilm({ workspace: ws, name, options: { label, ...(variantOf ? { variantOf } : {}) } })
        return json(res, 200, { name: film.slug, state: stateOf(ws, film.slug) })
      }
      // 删掉一部片子:整个文件夹一起删(画面、素材、成片、对话都在里面),删了就回不来
      const dropFilm = /^\/api\/workspaces\/([a-z0-9-]+)\/films\/([a-z0-9-]+)$/.exec(path)
      if (dropFilm && req.method === 'DELETE') {
        const ws = dropFilm[1]!
        const film = dropFilm[2]!
        const entry = findFilm(root, ws, film)
        if (!entry) return json(res, 404, { error: `片子不存在:${ws}/${film}` })
        const session = sessions.get(`${ws}/${film}`)
        if (session?.busy) return json(res, 409, { error: '这一轮还在进行:等它结束再删' })
        // 先断开还开着的订阅,再删:留着的事件流会去读一个已经不在的目录
        for (const viewer of session?.viewers ?? []) viewer.res.end()
        sessions.delete(`${ws}/${film}`)
        sticky.delete(`${ws}/${film}`)
        library.deleteFilm(ws, film)
        return json(res, 200, { ok: true })
      }
      const upload = /^\/api\/workspaces\/([a-z0-9-]+)\/assets$/.exec(path)
      if (upload && req.method === 'POST') {
        const ws = upload[1]!
        const body = await readBody(req, maxBody)
        const entry = listWorkspaces(root).find((item) => item.name === ws)
        const name = typeof body.name === 'string' ? body.name.toLowerCase().replace(/[^a-z0-9.-]/g, '-').split('/').pop()! : ''
        const data = typeof body.data === 'string' ? Buffer.from(body.data, 'base64') : null
        if (!entry) return json(res, 404, { error: `工作区不存在:${ws}` })
        if (!ASSET_FILE.test(name) || !data?.length) return json(res, 400, { error: '需要素材名(小写,带扩展名)和 base64 的 data' })
        const target = join(entry.dir, 'assets', name)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, data)
        // 每部片子都带一份(硬链接),覆盖旧的
        for (const film of entry.films) {
          const link = join(film.dir, 'assets', name)
          if (link === target) continue
          mkdirSync(dirname(link), { recursive: true })
          rmSync(link, { force: true })
          linkSync(target, link)
        }
        return json(res, 200, { name })
      }
      const api = /^\/api\/workspaces\/([a-z0-9-]+)\/films\/([a-z0-9-]+)(?:\/(agent|answer|attachments|events|stop|overrides|undo|render|rename|voice|thumb|direct|shots|fix-clips|mode|notes|script-beat|script-revert|script-approve|script-quick|look-approve))?$/.exec(path)
      if (api) {
        const [, ws, film, action] = api as unknown as [string, string, string, string | undefined]
        const session = sessionOf(ws, film)
        if (!session) return json(res, 404, { error: `片子不存在:${ws}/${film}` })
        if (!action) {
          if (req.method !== 'GET') return json(res, 405, { error: '不支持的方法' })
          return json(res, 200, stateOf(ws, film))
        }
        // 事件订阅:浏览器断线重连时带 Last-Event-ID,只补发它没收到的那一段
        if (action === 'events') {
          if (req.method !== 'GET') return json(res, 405, { error: '不支持的方法' })
          const asked = req.headers['last-event-id'] ?? url.searchParams.get('after')
          const after = asked === undefined ? Number.NaN : Number(asked)
          return subscribe(res, session, Number.isFinite(after) ? after : null, false)
        }
        if (action === 'thumb' && req.method === 'GET') {
          const doc = readFilmDoc(session.workspace.home)
          const clip = clipsOf(doc).find((item) => item.id === url.searchParams.get('clip'))
          if (!clip) return json(res, 404, { error: '没有这个片段' })
          // p:片段内的相对位置(0–1),胶片条按它取同一段素材的不同时刻
          const asked = url.searchParams.get('p')
          const p = asked === null ? undefined : Number(asked)
          const target = clip.kind === 'audio' ? waveOf(ws, film, session, clip) : thumbOf(ws, film, session, clip, p)
          // 还没有这张图:后台正在生成,立刻放掉这条连接,前端隔一会儿再来要
          if (target === undefined) {
            res.writeHead(202, { 'retry-after': '1', 'cache-control': 'no-store' })
            res.end()
            return
          }
          if (!target) return json(res, 404, { error: '没有画面' })
          // 跳转每次都重新算:剪辑单或页面改了以后同一个 clip + p 会指向新图。真正长期缓存的是按内容命名的图片文件
          res.writeHead(302, { location: target, 'cache-control': 'no-cache' })
          res.end()
          return
        }
        if (action === 'attachments' && req.method === 'GET') {
          // 界面上只读展示:每个附件的路径、用途与有没有进片;用途由模型定,这里不给开关
          return json(res, 200, { attachments: attachmentsView(ws, film, session.workspace) })
        }
        if (req.method !== 'POST') return json(res, 405, { error: '不支持的方法' })
        const body = await readBody(req, maxBody)
        if (action === 'attachments') {
          // 只落附件、不开一轮:文件进 assets/、清单登记用途待定,模型下一轮用 list_materials 看得到
          if (session.busy || preparing.has(session)) return json(res, 409, { error: '这一轮还在进行,等它结束再附文件' })
          let files: Array<{ name: string; data: Buffer }> = []
          try {
            files = incomingAttachments(body.attachments)
          } catch (error) {
            return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          if (files.length === 0) return json(res, 400, { error: '没有附件' })
          preparing.add(session)
          try {
            const stored = await storeAttachments(session.workspace, files)
            return json(res, 200, { stored: stored.map((item) => item.file), attachments: attachmentsView(ws, film, session.workspace) })
          } catch (error) {
            return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
          } finally {
            preparing.delete(session)
          }
        }
        if (action === 'agent' || action === 'answer') {
          const message = String(body.message ?? body.text ?? '').trim()
          let files: Array<{ name: string; data: Buffer }> = []
          try {
            files = incomingAttachments(body.attachments)
          } catch (error) {
            return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          if (!message && files.length === 0) return json(res, 400, { error: '内容不能为空' })
          const agent = agentOf(session)
          if (!agent) return json(res, 503, { error: '没有配置 LLM:只能浏览,不能创作' })
          if (session.busy || preparing.has(session)) return json(res, 409, { error: '这部片子正有一轮在进行,请等它结束' })
          if (agent.pending && files.length > 0) return json(res, 400, { error: '先回答当前的问题,附件等下一句再附' })
          let attached: StoredAttachment[] = []
          if (files.length > 0) {
            preparing.add(session)
            try {
              attached = await storeAttachments(session.workspace, files)
            } catch (error) {
              return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
            } finally {
              preparing.delete(session)
            }
          }
          const text = message || '看看这些附件'
          const attachmentNames = attached.map((item) => item.name)
          const shown = attachmentNames.length > 0 ? `${text}\n附件：${attachmentNames.join('、')}` : text
          // 随消息发出去的是文案批注:标成已发出,agent 在 patch_script 里逐条回执
          const noteIds = Array.isArray(body.noteIds) ? body.noteIds.filter((id): id is string => typeof id === 'string' && id !== '') : []
          if (noteIds.length > 0) {
            const items = readScriptNotes(session.workspace).map((note) => (noteIds.includes(note.id) && note.status !== 'resolved' ? { ...note, status: 'sent' as const } : note))
            session.workspace.writeHumanState(NOTES_FILE, { items })
          }
          // 工作区交接过来的第一句:片名与需求已经在 create_film 里定过,别拿交接语再做一次取名/需求
          const handoff = body.handoff === true
          // stream:false 时立刻回"已开始",事件走订阅接口(前端用能自动重连的 EventSource)
          startRound(session, res, body.stream !== false, shown, (active) => {
            const agent = active.agent!
            if (agent.pending) return agent.answer(text, typeof body.choice === 'string' ? body.choice : undefined)
            const dir = dirname(active.workspace.home)
            const info = readWorkspaceInfo(dir)
            const first = !agent.hasHistory
            const meta = readFilmMeta(active.workspace.home)
            const smallTalk = isChitchat(text)
            // 空片子里只打了句招呼:没有内容可做。直接回一句短话,不跑模型——
            // 空上下文里模型很容易把工作区主题当成需求,列出一大串确认问题
            if (smallTalk && attached.length === 0 && isBlankFilm(active.workspace)) {
              active.emit?.({ type: 'assistant', text: GREETING_REPLY })
              return Promise.resolve(agent.recordGreeting(text, GREETING_REPLY))
            }
            const nextMeta = { ...meta }
            // 这部片子的需求还没记下、而这句不是打招呼:这句就是它的需求,记进 film.json,换一轮、换个会话都还在。
            // 先说了句"hi"也不算数:后面的第一句正经需求才是,片名也等那一句再定。
            // 以前留下的问候或能力提问被写进过 brief 的,同样不算需求:第一句正经需求直接覆盖
            const staleBrief = Boolean(meta.brief && isNotRequirement(meta.brief))
            // 能力提问不是需求:照常交给模型回答,但不定片名、不写 brief、不开工
            const askingCapability = isCapabilityQuestion(text)
            const describing = (!meta.brief || staleBrief) && !handoff && !smallTalk && !askingCapability
            const named = describing ? titleFrom(text) : ''
            // 需求与片名脱钩:取不出片名(问句、只说了做什么)也要把需求记下来;
            // 只有"做个视频""再来一部"这种没说内容的句子不记,免得下一句正经需求被当成返修
            if (describing && !isPureDirective(text)) nextMeta.brief = text.slice(0, BRIEF_MAX)
            // 直接新建的工作区还没有名字:第一句正经需求的前一个短句就是它的名字(只改显示名,文件夹名不动)
            const renamedWorkspace = Boolean(named && info && (!info.title || info.title.startsWith('未命名工作区')))
            if (renamedWorkspace) writeWorkspaceInfo(dir, { ...info!, title: named })
            // 新加的片子只有占位名:第一句话里去掉指挥语后的短句就是它的片名(只改显示名,文件夹名不动);
            // 用户自己改过名、变体沿用来源名的,一律不动
            if (named && isPlaceholderFilmLabel(meta.label)) nextMeta.label = named
            if (JSON.stringify(nextMeta) !== JSON.stringify(meta)) writeFilmMeta(active.workspace.home, nextMeta)
            // 名字变了立刻告诉界面:不用等这一轮结束才看到新片名
            if (nextMeta.label !== meta.label || renamedWorkspace) active.emit?.({ type: 'title', title: nextMeta.label ?? meta.label ?? '', ...(renamedWorkspace ? { workspaceTitle: named } : {}) })
            // 这部片子的第一句话前面带上工作区描述,agent 一上来就知道背景;只是打招呼时不必带,免得它把工作区主题当成本片的需求
            const description = info?.description
            // 图片给缩图(原图可能很大,也不该让模型读到原尺寸);视频与音频没有缩图
            const images = attached.flatMap((item) => (item.view ? [active.workspace.path(item.view)] : []))
            const spoken = attached.length > 0 ? `${text}\n\n${attachmentsNote(attached)}` : text
            const withWorkspace = first && description && !smallTalk && !text.includes(description) ? `【工作区描述】${description}\n\n${spoken}` : spoken
            return agent.send(withWorkspace, {
              ...(attachmentNames.length > 0 ? { displayText: shown } : {}),
              ...(images.length > 0 ? { images } : {}),
            })
          }, typeof body.autopilot === 'boolean' ? body.autopilot : undefined)
          return
        }
        if (action === 'stop') {
          // 叫停这一轮:在途的模型请求与渲染被打断,做完的改动留在片子里;结束时会照常发一条 done
          if (!session.busy || !session.agent) return json(res, 409, { error: '现在没有在进行的一轮' })
          session.agent.abort()
          return json(res, 200, { ok: true })
        }
        if (action === 'direct') {
          // 按制作段落推进:每段一个干净上下文,后台跑;批准仍要用户给,跑到等确认的段就停
          if (!llm) return json(res, 409, { error: '没有配置模型,不能按段推进' })
          if (session.busy) return json(res, 409, { error: '这一轮还在进行,等它结束再操作' })
          const parts = session.workspace.parts()
          if (parts.length === 0) return json(res, 400, { error: '这部片子还没有拆制作段落' })
          session.busy = true
          session.directing = true
          session.directNote = null
          if (typeof body.autopilot === 'boolean') session.autopilot = body.autopilot
          remember(session)
          void runParts({
            filmDir: session.workspace.home,
            record: session.workspace.record,
            ...(session.human ? { human: session.human } : {}),
            llm,
            capabilities,
            references: refOptions(),
            autoAnswer: body.autoAnswer === true,
            ...(session.autopilot ? { autopilot: true, autoApprove: true, autoAnswer: true } : {}),
          })
            .then((result) => {
              session.directNote = result.stopped ?? null
            })
            .catch(() => {
              session.directNote = '按段推进出错了:看看对话与文件,再接着推进'
            })
            .finally(() => {
              session.busy = false
              session.directing = false
              // 挂起的问题与这一段的对话都在磁盘上:会话里的 agent 重读一遍,对话栏才接得上
              if (session.stale) {
                session.stale = false
                session.agent = null
              } else session.agent?.reload()
              reindex(session)
            })
          return json(res, 202, { started: true })
        }
        if (action === 'shots') {
          // 并行写镜头:把选定的分镜分给几个写手同时写,后台跑;剪辑单、旁白与渲染仍由主对话在收工之后做
          if (!llm) return json(res, 409, { error: '没有配置模型,不能并行写镜头' })
          if (session.busy) return json(res, 409, { error: '这一轮还在进行,等它结束再操作' })
          const structure = session.workspace.decision('treatment')?.structure
          const shots = (Array.isArray(body.shots) ? body.shots : (structure?.shots ?? [])) as PlanShot[]
          if (shots.length === 0) return json(res, 400, { error: '这部片子还没有选定的分镜结构:先让 agent 出分镜并选定一版' })
          session.busy = true
          session.directing = true
          session.directNote = null
          // 写手各开各的轮次,主对话这期间没有新轮次:已有的对话照常显示
          session.roundBefore = aliveRounds(session.workspace).at(-1) ?? 0
          remember(session)
          void runShots({
            filmDir: session.workspace.home,
            shots,
            record: session.workspace.record,
            // 写手可以换模型:配了 MOTIONSHOT_LLM_SHOT_MODEL 就用它,没配还是导演这个
            llm: shotLlmFromEnv(process.env) ?? llm,
            capabilities,
            references: refOptions({ workspaceDir: resolve(session.workspace.home, '..') }),
            ...(typeof body.workers === 'number' ? { workers: body.workers } : {}),
          })
            .then((result) => {
              const failed = result.workers.filter((worker) => worker.status === 'error').length
              session.directNote =
                result.missing.length > 0
                  ? `并行写镜头收工:还有 ${result.missing.length} 镜没写出页面(${result.missing.join('、')}),让 agent 补写或再跑一次`
                  : failed > 0
                    ? `并行写镜头收工:${failed} 个写手出错,已经写好的镜头留在片子里`
                    : `并行写镜头收工:${result.workers.length} 个写手写完 ${shots.length} 镜,接着让 agent 排剪辑单、合成旁白并渲染`
            })
            .catch((error) => {
              session.directNote = `并行写镜头出错了:${error instanceof Error ? error.message : String(error)}`
            })
            .finally(() => {
              session.busy = false
              session.directing = false
              // 写手的轮次与改动都在磁盘上:会话里的 agent 重读一遍,列表里的状态也重算
              if (session.stale) {
                session.stale = false
                session.agent = null
              } else session.agent?.reload()
              reindex(session)
            })
          return json(res, 202, { started: true, shots: shots.length })
        }
        if (action === 'notes') {
          // 批注是人的意见:agent 跑着时也能继续写、改、删、标记已解决;发出去时才标成已发出
          const result = editNotes(session.workspace, body)
          if (!result.ok) return json(res, result.code, { error: result.error })
          return json(res, 200, { ok: true, notes: result.notes, state: stateOf(ws, film) })
        }
        if (session.busy) return json(res, 409, { error: '这一轮还在进行,等它结束再操作' })
        if (action === 'mode') {
          const mode = body.mode === 'script' ? 'script' : body.mode === 'visual' ? 'visual' : ''
          if (!mode) return json(res, 400, { error: 'mode 只能是 script 或 visual' })
          const meta = readFilmMeta(session.workspace.home)
          if (mode !== modeOf(session.workspace) && (existsSync(session.workspace.path('script.md')) || existsSync(session.workspace.path('storyboard.md')))) {
            return json(res, 409, { error: '执行文档已经写出来了:叙事模式不能再切。要换模式得先把已经写出的文档删掉重来' })
          }
          writeFilmMeta(session.workspace.home, { ...meta, mode })
          return json(res, 200, { ok: true, state: stateOf(ws, film) })
        }
        if (action === 'script-beat') {
          const result = editScriptBeat(session.workspace, body)
          if (!result.ok) return json(res, result.code, { error: result.error })
          return json(res, 200, { ok: true, changed: result.changed, state: stateOf(ws, film) })
        }
        if (action === 'script-revert') {
          const result = revertScriptBeat(session.workspace, String(body.id ?? '').trim())
          if (!result.ok) return json(res, result.code, { error: result.error })
          return json(res, 200, { ok: true, state: stateOf(ws, film) })
        }
        if (action === 'script-approve') {
          const mode = modeOf(session.workspace)
          if (mode !== 'script') return json(res, 400, { error: '画面驱动没有逐句文案:分镜表与关键帧在「确认」页一起确认' })
          if (session.agent?.pending?.pause.kind === 'approval' && session.agent.pending.pause.stage === 'script') {
            return json(res, 409, { error: 'agent 正在等你确认文案:请在对话里点「批准」,它会接着往下做' })
          }
          const view = readScriptDoc(session.workspace, mode)
          if (!view.exists || view.doc.beats.length === 0) return json(res, 400, { error: '还没有文案:先让 agent 把逐拍文案写出来' })
          const missing = view.doc.beats.filter((beat) => !beat.fields.say?.trim()).map((beat) => beat.id)
          if (missing.length > 0) return json(res, 400, { error: `这些拍还没有口播,补齐再确认:${missing.join('、')}` })
          if (!session.human) return json(res, 500, { error: '没有接上人的决定通道:文案确认只能由人来做' })
          session.human.approve('script', { summary: typeof body.summary === 'string' && body.summary.trim() ? body.summary.trim() : '文案已确认', decision: approvalDecisionOf(view.doc.beats) })
          session.workspace.appendDecision({ category: 'approval', subject: 'script', choice: '批准', reason: '工作台文案页确认' })
          return json(res, 200, { ok: true, state: stateOf(ws, film) })
        }
        if (action === 'look-approve') {
          // 没有待确认请求时,也可以直接在确认页批准当前分镜与关键帧(与文案页的直接确认一致)
          const mode = modeOf(session.workspace)
          const view = readScriptDoc(session.workspace, mode)
          if (!view.exists || view.doc.beats.length === 0) return json(res, 400, { error: '还没有执行文档:先让 agent 把逐拍内容写出来' })
          if (mode === 'script' && !scriptStatus(session.workspace, mode).approved) {
            return json(res, 400, { error: '文案还没确认:先确认文案,再确认分镜与关键帧' })
          }
          if (session.agent?.pending?.pause.kind === 'approval' && session.agent.pending.pause.stage === 'look') {
            return json(res, 409, { error: 'agent 正在等你确认分镜与关键帧:请在确认页点「批准并继续」,它会接着往下做' })
          }
          const look = lookStatus(session.workspace, mode)
          if (look.missingStills.length > 0) return json(res, 400, { error: `这些拍还没有关键帧,出齐再确认:${look.missingStills.join('、')}` })
          if (!session.human) return json(res, 500, { error: '没有接上人的决定通道:分镜与关键帧确认只能由人来做' })
          session.human.approve('look', { summary: typeof body.summary === 'string' && body.summary.trim() ? body.summary.trim() : '分镜与关键帧已确认', decision: lookDecisionOf(session.workspace) })
          session.workspace.appendDecision({ category: 'approval', subject: 'look', choice: '批准', reason: '工作台确认页确认' })
          return json(res, 200, { ok: true, state: stateOf(ws, film) })
        }
        if (action === 'script-quick') {
          // 划词快改:只改一段话,不走 agent 循环;不看事实台账,替换后界面标「待核事实」
          if (!llm) return json(res, 409, { error: '没有配置模型,不能快改' })
          const selected = String(body.text ?? '').trim()
          if (!selected) return json(res, 400, { error: '要先选中一段文字' })
          if (selected.length > 600) return json(res, 400, { error: '一次最多改 600 字' })
          const actionKind = String(body.action ?? 'rephrase')
          const presets: Record<string, string> = {
            shorter: '改得更短、更利落,不丢信息',
            spoken: '改得更口语、更像对人说话,短句,一口气说得完',
            stronger: '改得更有力、更有记忆点,不夸张、不喊口号',
            rephrase: '换一种说法,意思不变',
          }
          const instruction = actionKind === 'custom' ? String(body.instruction ?? '').trim().slice(0, 200) : presets[actionKind]
          if (!instruction) return json(res, 400, { error: '快改要给一个动作或要求' })
          const context = String(body.context ?? '').trim().slice(0, 400)
          const reply = await llm.chat({
            messages: [
              { role: 'system', content: '你是文案编辑。只输出一个 JSON 字符串数组,给 3 个候选,不要编号,不要解释。保持原意,数字、人名、专有名词与事实一个都不能改;用原文的语言。' },
              { role: 'user', content: `${context ? `所在段落(只作语境,不要一起改):\n${context}\n\n` : ''}要改的文字:\n${selected}\n\n要求:${instruction}` },
            ],
            tools: [],
          })
          const raw = typeof reply.content === 'string' ? reply.content : ''
          const candidates = quickCandidates(raw)
          if (candidates.length === 0) return json(res, 502, { error: '模型没有给出可用的候选,再试一次' })
          return json(res, 200, { ok: true, candidates })
        }
        if (action === 'overrides') {
          const saved = setOverrides(ws, film, session, String(body.clipId ?? ''), body.overrides as Override[])
          return json(res, saved.code, saved.body)
        }
        if (action === 'rename') {
          const title = String(body.title ?? '').trim()
          if (!title) return json(res, 400, { error: '名字不能为空' })
          writeFilmMeta(session.workspace.home, { ...readFilmMeta(session.workspace.home), label: title.slice(0, 40) })
          return json(res, 200, { ok: true, state: stateOf(ws, film) })
        }
        if (action === 'voice') {
          // 换供应商/音色只改片子自己的信息;已经合成好的旁白不会跟着变,下次合成才用新声音
          const provider = String(body.provider ?? '').trim().toLowerCase()
          const voice = String(body.voice ?? '').trim()
          if (!provider || !voice) return json(res, 400, { error: '需要 provider 与 voice' })
          const tts = selectTts(capabilities.tts, provider)
          if (!tts.available) return json(res, 400, { error: tts.reason })
          writeFilmMeta(session.workspace.home, { ...readFilmMeta(session.workspace.home), voiceProvider: tts.provider, voice: voice.slice(0, 200) })
          return json(res, 200, { ok: true, state: stateOf(ws, film) })
        }
        if (action === 'undo') {
          // 撤销最近一轮:库里那一轮标成撤销,文件按变更集逆序回到开工前的样子;
          // 用户在这一轮里手改过的文件保留。对话按库里的行重读,撤掉的那一轮不再出现
          const undone = session.workspace.undoLastRound()
          if (!undone) return json(res, 404, { error: '没有可撤销的一轮' })
          // 这一轮的变更集销掉了:顺手做一次保留策略,没人再要的改前内容与旧轮分片清掉
          session.workspace.applyRetention()
          session.agent?.reload()
          return json(res, 200, { ok: true, undone, state: stateOf(ws, film) })
        }
        if (action === 'fix-clips') {
          // 存量片子的片段没写起止:按素材时长补全并落盘,时长与时间线从此是确切值
          const open = await fillOpen(session)
          if (open.unfilled.length > 0) {
            return json(res, 400, { error: `有片段的起止定不下来:\n${open.unfilled.map((item) => `- ${item.id}(${item.src}):${item.reason}`).join('\n')}` })
          }
          return json(res, 200, { ok: true, filled: open.filled, state: stateOf(ws, film) })
        }
        if (action === 'render') {
          // 没有剪辑单或剪辑单是空的:别渲一个空片出来,直接说清楚
          if (!existsSync(join(session.workspace.home, FILM_FILE))) return json(res, 400, { error: '这部片子还没有剪辑单(film.html):让 agent 先排剪辑单,再重新渲染' })
          // 存量或手改的剪辑单可能有片段没写起止:先按素材时长补全并落盘,成片时长与逐镜分段才算得准
          const open = await fillOpen(session)
          if (open.unfilled.length > 0) {
            return json(res, 400, { error: `有片段的起止定不下来,先修再渲:\n${open.unfilled.map((item) => `- ${item.id}(${item.src}):${item.reason}`).join('\n')}` })
          }
          const read = readProject(session.workspace.home)
          const errors = read.issues.filter((issue) => issue.level === 'error')
          if (errors.length > 0) return json(res, 400, { error: `片子不合规,先修好再渲:\n${errors.map((issue) => issue.message).join('\n')}` })
          if (clipsOf(read.project.film).length === 0) return json(res, 400, { error: '剪辑单里一个片段都没有:让 agent 重新排剪辑单(put_film),再渲染' })
          const out = session.workspace.rendered()?.out ?? session.workspace.outName()
          const result = await renderFilmSmart(session.workspace.home, { out })
          if (result.code !== 0) {
            // 失败时旧成片还在,但它已经不是这一版的产物:记下来,状态页别再说"已交付"
            session.workspace.rememberRenderFailure({ out, message: result.log.slice(-2_000) })
            return json(res, 500, { error: `渲染失败:\n${result.log.slice(-2_000)}` })
          }
          session.workspace.rememberRender(filmKey(session.workspace.home), out)
          pruneSegmentCache(session.workspace.home)
          return json(res, 200, { ok: true, mode: result.mode, segments: result.segments, reused: result.reused, rendered: result.rendered, loudness: result.loudness, report: await review(result.out), state: stateOf(ws, film) })
        }
      }
      const files = /^\/files\/([a-z0-9-]+)\/(.+)$/.exec(path)
      if (files && req.method === 'GET') {
        const [, ws, raw] = files
        const rest = decodeURIComponent(raw!)
        // 两级:/files/<工作区>/<片子>/<文件>。片子之外的只开放工作区层的共享素材
        const [film, ...tail] = rest.split('/')
        const session = tail.length > 0 ? sessionOf(ws!, film!) : null
        if (session) {
          const rel = tail.join('/')
          const dir = session.workspace.home
          const target = resolve(dir, rel)
          if (!target.startsWith(dir + '/')) return json(res, 400, { error: '路径落在片子外' })
          return serveFile(target, req, res)
        }
        const entry = listWorkspaces(root).find((item) => item.name === ws)
        const target = resolve(join(entry?.dir ?? root, 'assets'), rest)
        if (!entry || !target.startsWith(join(entry.dir, 'assets') + '/')) return json(res, 400, { error: '路径落在工作区外' })
        return serveFile(target, req, res)
      }
      json(res, 404, { error: '没有这个地址' })
    } catch (error) {
      // 设置校验不通过是 400;带状态码的请求错误按它自己的码
      json(res, error instanceof SettingsError ? 400 : error instanceof HttpError ? error.status : 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  const server: Server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((done) => server.listen(options.port ?? 8787, options.host ?? '127.0.0.1', done))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : options.port ?? 8787
  return {
    url: `http://${options.host ?? '127.0.0.1'}:${port}`,
    close: async () => {
      clearInterval(heartbeat)
      // 长连接(事件订阅)自己关掉,否则 server.close 会一直等它们
      for (const session of sessions.values()) {
        for (const viewer of session.viewers) viewer.res.end()
        session.viewers.clear()
      }
      await new Promise<void>((done) => server.close(() => done()))
      database.close()
    },
  }
}

/** 从标题取文件夹名;给测试与外面用 */
export { slug, uniqueName }

// @motionshot/studio — 工作台。零构建:Node HTTP + 三份静态文件(index.html / styles.css / app.js)。
// 结构是两级的:工作区(简报、风格、共享素材)下面有多部片子,每部片子就是一个 OpenFilm 项目文件夹。
// 状态全部从磁盘派生(film.html 与 .state/),不做内存里的第二份真相;
// 工作台只是 agent 的一个前端:它不替 agent 做创作决定。
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { copyFileSync, createReadStream, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, extname, join, resolve } from 'node:path'
import { Agent, FilmWorkspace, audioSources, fillOpenClips, llmFromEnv, readConversation, readFullTrace, readPending, referenceNote, replayConversation, runChapters, storeReferences, toolNote, undoWithoutAgent, workspaceScopeTools, workspaceSystemPrompt, type AgentEvent, type AgentOutcome, type ConversationItem, type LLM, type LLMMessage, type Pause, type RoundUsage, type StoredReference } from '@motionshot/agent'
import { capabilitySummary, createCapabilities, selectTts, type Capabilities } from '@motionshot/capabilities'
import { lemoPackInfo, listReferences, type ReferenceOptions } from '@motionshot/guides'
import { filmKey, pruneSegmentCache, renderFilmSmart, renderStills } from '@motionshot/render'
import { SETTING_GROUPS, SETTING_KEYS, SettingsError, formatEnvValue, settingsView, updateEnv, validateSettings } from './settings.js'
import { usageLogger } from './usage.js'
import { filmRecord, humanDecisions, libraryService, openLibraryDatabase, workspaceRecord, type FilmRow, type FilmStatus, type HumanDecisions, type WorkspaceRow } from '@motionshot/store'
import { ffmpegPath, grabFrame, probe, review } from '@motionshot/review'
import {
  FILM_FILE, STATE_DIR, cleanFilmTitle, clipLength, filmDuration, findFilm, isCapabilityQuestion, isChitchat, isPureDirective, libraryRoot, listCases, listWorkspaces, markHumanPlan, markHumanWorkspaceFields, normalizePlan, parseFilm, readCase, readFilmMeta, readHumanWorkspaceFields, readPlan, readProject, readWorkspaceInfo, slug, uniqueName, validName, writeFilm, writeFilmMeta, writePlan, writeWorkspaceInfo,
  type Clip, type FilmDoc, type Override, type WorkspaceEntry, type WorkspaceInfo, type WorkspacePlan,
} from '@motionshot/protocol'

export interface StudioOptions {
  /** 用户给的库根目录(缺省 ./films);库在它的 .motionshot/ 之下 */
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

/** 这一句附上的参考。格式不对就抛错,由调用方回 400 */
function incomingReferences(raw: unknown): Array<{ name: string; data: Buffer }> {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('references 要是数组')
  if (raw.length > 5) throw new Error('一次最多一条参考视频和四张参考图')
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`第 ${index + 1} 个参考文件格式不对`)
    const record = item as { name?: unknown; data?: unknown }
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    const data = typeof record.data === 'string' ? record.data : ''
    if (!name || !data) throw new Error(`第 ${index + 1} 个参考文件缺少名字或内容`)
    return { name, data: Buffer.from(data, 'base64') }
  })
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
   * 构造 agent 要重放整条 trace,首屏与列表不该付这个钱:会话先建着,agent 等真的要发消息时再造。
   * 没有配模型时返回 null。
   */
  makeAgent: () => Agent | null
  agent: Agent | null
  workspace: FilmWorkspace
  /** 人的决定通道:门禁批准、提案里的选择与手改都走它;工作区层没有门禁,为 null */
  human: HumanDecisions | null
  busy: boolean
  /** 按章推进在后台跑:这一轮不走事件流,前端按状态轮询 */
  directing: boolean
  /** 按章推进为什么停下:等用户确认、等用户答复、预算用完 */
  directNote: string | null
  /** 这一轮之前的最后一轮是第几轮;进行中给界面的对话只到这一轮,这一轮的进展走事件 */
  roundBefore: number
  /** 这一轮(或刚结束的那一轮)的事件与序号:断线重连时按序号补发 */
  events: Array<{ seq: number; event: StudioEvent }>
  seq: number
  viewers: Set<Viewer>
  /** 一轮进行中的事件出口:agent 发来的用量事件还没带累计,在这里补上再发出去 */
  emit: ((event: AgentEvent | StudioEvent) => void) | null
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

/** 两轮用量相加 */
const plusUsage = (a: RoundUsage, b: RoundUsage): RoundUsage => ({
  requests: a.requests + b.requests,
  promptTokens: a.promptTokens + b.promptTokens,
  completionTokens: a.completionTokens + b.completionTokens,
  cachedTokens: a.cachedTokens + b.cachedTokens,
  totalTokens: a.totalTokens + b.totalTokens,
  elapsedMs: a.elapsedMs + b.elapsedMs,
})

/**
 * 制作进度:按片子里的实物算(文件与剪辑单),不看工具调用的名字。
 * 每个工具事件都带一份,界面不用等这一轮结束就能看到真实进展。
 */
export interface MakeProgress {
  /** treatment.md 已写 */
  treatment: boolean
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
  kind: 'user' | 'agent'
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

/**
 * 一部片子的制作进度:每一项都对应一件落盘的实物。
 * 草稿里也照这个读——这一轮写进草稿的东西立刻算数,不用等合并。
 */
const progressOf = (workspace: FilmWorkspace): MakeProgress => {
  const doc = readFilmDoc(workspace.dir)
  const clips = clipsOf(doc)
  // 画面片段与它的旁白片段标同一个 data-shot;音乐音效没有 shot
  const pages = clips.filter((clip) => clip.kind === 'page' && clip.shot)
  const voices = clips.filter((clip) => clip.kind === 'audio' && clip.shot)
  const sound = clips.filter((clip) => clip.kind === 'audio' && !clip.shot)
  const files = workspace.sourceFileStats().map((file) => file.ref)
  const checkpoints = workspace.checkpoints()
  const outName = workspace.cache().film?.out ?? workspace.outName()
  return {
    treatment: files.includes('treatment.md') || Boolean(checkpoints.treatment?.decision),
    stills: workspace.images().filter((image) => !POSTER_REF.test(image.ref) && !REVIEW_REF.test(image.ref)).length,
    shotPages: files.filter((file) => SHOT_PAGE.test(file)).length,
    pages: pages.length,
    voices: voices.length,
    sound: sound.length,
    cut: pages.length > 0 && pages.every((clip) => clip.end !== null),
    // 返修轮在草稿里做,草稿不带成片(大文件不拷):片子已经出过片就算出过
    out: existsSync(workspace.path(outName)) || existsSync(join(workspace.home, outName)),
    poster: files.some((file) => POSTER_REF.test(file)),
    subtitles: files.some((file) => file.toLowerCase().endsWith('.srt')),
    credits: files.includes('credits.md'),
    sampleMade: files.includes('sample.mp4'),
    seconds: doc ? filmDuration(doc) : null,
    look: checkpoints.look?.approved === true,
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
  if (!existsSync(join(workspace.dir, FILM_FILE))) return true
  try {
    return readProject(workspace.dir).project.film.tracks.every((track) => track.clips.length === 0)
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
  const maxBody = options.maxBodyBytes ?? MAX_BODY_BYTES
  mkdirSync(root, { recursive: true })
  // 库:结构升级失败就拒绝启动,不带着半新半旧的结构跑
  const database = openLibraryDatabase(root)
  const library = libraryService(root, database.driver)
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
  const recordUsage = usageLogger(root)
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
  let modelsCache: { at: number; models: string[]; reason: string } | null = null
  let capabilities: Capabilities = options.capabilities
  const settings = { envFile: options.envFile ?? null, fromShell: options.envFromShell ?? [] }

  /** 每部片子一个会话:同一个 FilmWorkspace 实例,草稿状态才对得上 */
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
              references: { casesDir, ...(options.references ?? {}) },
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
      autopilot: kept?.autopilot ?? false,
      usage: kept?.usage ?? null,
    }
    sessions.set(key, session)
    evictSessions()
    return session
  }

  /**
   * 工作区层的会话:只聊共同约束、开新片子。对话落在工作区目录,不开草稿也不拍快照
   * (写工作区层的信息风险低,更不该把整个工作区复制一份)。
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
              references: { casesDir, ...(options.references ?? {}) },
              ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
              scope: 'workspace',
              tools: workspaceScopeTools,
              draft: false,
              system: () => {
                const pack = lemoPackInfo({ casesDir, ...(options.references ?? {}) })
                return (
                  workspaceSystemPrompt({
                    references: listReferences({ casesDir, ...(options.references ?? {}), filmDir: entry.dir }, '').map(({ id, kind, title, description, source }) => ({ id, kind, title, description, source })),
                    externalStyles: pack ? { count: pack.styles, indexId: pack.indexId } : null,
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
      /** 工作区层的整体规划:打算做哪些片子、每部表达什么。只是参考,不与片子绑定 */
      plan: readPlan(dir),
      /** 用户在工作台手改过的工作区字段:agent 不再覆盖,界面上标出来 */
      humanFields: readHumanWorkspaceFields(dir),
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
   * 一部片子到哪一步了:按磁盘上的实物算(挂起的问题、草稿标记、成片、剪辑单)。
   * 「这一轮在跑」是进程内的事,列表读库时再叠加,不落库。
   */
  const statusOf = (workspace: FilmWorkspace, doc: FilmDoc | null, outExists: boolean, pending: Pause | null): FilmStatus =>
    pending ? 'waiting' : workspace.inDraft ? 'draft' : outExists ? 'ready' : doc && clipsOf(doc).length > 0 ? 'cut' : 'empty'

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
    const doc = readFilmDoc(workspace.dir)
    const outName = workspace.cache().film?.out ?? workspace.outName()
    library.library.refreshFilm(row.id, {
      label: readFilmMeta(workspace.home).label ?? null,
      status: statusOf(workspace, doc, existsSync(workspace.path(outName)), pendingOf(workspace.home)),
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
    indexWorkspace(session.workspaceSlug)
    const row = session.filmSlug ? filmRowOf(session.workspaceSlug, session.filmSlug) : null
    if (row) indexFilm(row, session.workspace)
  }

  /** 长片的章:进度与是否已被用户确认 */
  const chaptersOf = (session: Session): Array<Record<string, unknown>> => {
    const checkpoints = session.workspace.checkpoints()
    return session.workspace.chapters().map((chapter) => ({ ...chapter, approved: checkpoints[`chapter:${chapter.id}`]?.approved === true }))
  }

  /**
   * 没写起止的片段按素材时长补全并落盘。
   * 存量片子与用户手改的剪辑单走这里:补完之后成片时长、逐镜分段、时间线都是确切值,不用估。
   */
  const fillOpen = async (session: Session): Promise<{ filled: string[]; unfilled: Array<{ id: string; src: string; reason: string }> }> => {
    const read = readProject(session.workspace.dir)
    const result = await fillOpenClips(session.workspace.dir, read.project.film)
    if (result.filled.length > 0) writeFilm(session.workspace.dir, read.project.film)
    return result
  }

  /**
   * 人侧对话:读 conversation.jsonl(只追加:人话 + 裁剪过的工具行)。
   * 文件缺失、有坏行或序号有缺口才从 trace 重放(trace 是修复源);同一份文件只读一次,轮询不反复解析。
   */
  const conversationCache = new Map<string, { key: string; items: ConversationItem[] }>()
  const conversationItemsOf = (home: string, file: string): ConversationItem[] => {
    const key = statKey(file)
    const cached = conversationCache.get(file)
    if (cached && cached.key === key) return cached.items
    const read = readConversation(file)
    let items = read.items
    if (!read.complete) {
      const events = readFullTrace(home)
      if (events.length > 0) items = replayConversation(events)
    }
    conversationCache.set(file, { key, items })
    return items
  }

  /** 执行轨迹变了没有:当前文件与归档一起看,读出来的结果按它缓存 */
  const traceKey = (home: string): string => {
    const archive = join(home, `${STATE_DIR}/trace/archive`)
    const names = existsSync(archive) ? readdirSync(archive).sort() : []
    return [statKey(join(home, `${STATE_DIR}/trace.jsonl`)), ...names.map((name) => `${name}:${statKey(join(archive, name))}`)].join('|')
  }

  /** 正等用户答复的问题:挂起只有执行轨迹记着,从那里读;只看尾部,不重放整条轨迹 */
  const pendingCache = new Map<string, { key: string; pending: Pause | null }>()
  const pendingOf = (home: string): Pause | null => {
    const key = traceKey(home)
    const cached = pendingCache.get(home)
    if (cached && cached.key === key) return cached.pending
    const restored = readPending(home)
    const pending: Pause | null = restored ? (restored.pause as unknown as Pause) : null
    pendingCache.set(home, { key, pending })
    return pending
  }

  /**
   * 每轮的 token 用量与耗时:trace 里每轮收尾前记一条 usage,按轮给出。
   * 顶栏不再摆这一串——它属于某一轮对话,界面接在那一轮最后一条消息下面。
   */
  const usageCache = new Map<string, { key: string; byRound: Map<number, RoundUsage> }>()
  const usageByRound = (home: string): Map<number, RoundUsage> => {
    const key = traceKey(home)
    const cached = usageCache.get(home)
    if (cached && cached.key === key) return cached.byRound
    const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
    const byRound = new Map<number, RoundUsage>()
    for (const event of readFullTrace(home)) {
      if (event.type !== 'usage') continue
      byRound.set(event.round ?? 0, {
        requests: num(event.requests),
        promptTokens: num(event.promptTokens),
        completionTokens: num(event.completionTokens),
        cachedTokens: num(event.cachedTokens),
        totalTokens: num(event.totalTokens),
        elapsedMs: num(event.elapsedMs),
      })
    }
    usageCache.set(home, { key, byRound })
    return byRound
  }

  /**
   * 每轮用量按轮次从旧到新,只算对话里还在的轮次(撤销掉的不计)。
   * 概览页的用量区块与对话小字的累计都读它:trace 是事实源,工作台重启后也在。
   */
  const usageRounds = (home: string, items: ConversationItem[]): Array<{ round: number; usage: RoundUsage }> => {
    const alive = new Set(items.map((item) => item.round))
    return [...usageByRound(home)]
      .filter(([round]) => alive.has(round))
      .map(([round, usage]) => ({ round, usage }))
      .sort((a, b) => a.round - b.round)
  }

  /** 旧片子只有对话投影(conversation.json)没有 trace:只读兜底,新写入一律走 conversation.jsonl */
  const legacyMessages = (file: string): LLMMessage[] => {
    if (!existsSync(file)) return []
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { messages?: LLMMessage[] }
      return Array.isArray(saved.messages) ? saved.messages : []
    } catch {
      return []
    }
  }

  const stateOf = (ws: string, film: string): Record<string, unknown> | null => {
    const session = sessionOf(ws, film)
    if (!session) return null
    const { workspace } = session
    const row = filmRowOf(ws, film)
    // 打开这部片子:它现在算出来的摘要写回库里,列表页下一回直接读库
    if (row) indexFilm(row, workspace)
    const siblings = filmRowsOf(ws)
    const dir = workspace.dir
    const read = existsSync(join(dir, FILM_FILE)) ? readProject(dir) : null
    const checkpoints = workspace.checkpoints()
    const cache = workspace.cache()
    const outName = cache.film?.out ?? workspace.outName()
    // 草稿期返回的是片子真正文件夹里的上一版成片:草稿不拷成片,但用户仍要看已交付的那一版
    const fileIn = (base: string, ref: string): string | null => {
      const full = resolve(base, ref)
      return full.startsWith(base + '/') ? full : null
    }
    const outFile = [fileIn(workspace.dir, outName), fileIn(workspace.home, outName)].find((file) => file !== null && existsSync(file)) ?? null
    const outExists = outFile !== null
    const failed = cache.failed ?? null
    const files = workspace.sourceFileStats()
    const savedAt = files.length ? Math.max(...files.map((file) => file.mtimeMs)) : null
    const agent = session.agent
    // 对话读人侧日志;一轮进行中只给这一轮之前的(这一轮的进展走事件,免得重复)
    const conversationFile = join(dir, `${STATE_DIR}/conversation.jsonl`)
    const items = conversationItemsOf(workspace.home, conversationFile)
    const shown = session.busy ? items.filter((item) => item.round <= session.roundBefore) : items
    const pending = agent?.pending?.pause ?? pendingOf(workspace.home)
    const legacy = !existsSync(conversationFile) && !existsSync(join(workspace.home, `${STATE_DIR}/trace.jsonl`))
    const delivered = outExists && !failed && (read?.issues ?? []).every((issue) => issue.level !== 'error')
    const meta = readFilmMeta(workspace.home)
    const images = workspace.images()
    const fileRefs = files.map((file) => file.ref)
    return {
      name: film,
      title: meta.label ?? film,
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
      /** 这一轮在草稿里做(第一次制作也一样):交付且合规才合并;停在半路就留着这份草稿 */
      draft: workspace.draft(),
      dir: workspace.home,
      busy: session.busy,
      /** 按章推进在后台跑:前端按状态轮询,不走事件流 */
      directing: session.directing,
      directNote: session.directNote,
      llm: Boolean(llm),
      film: read?.project.film ?? null,
      issues: read?.issues ?? [],
      seconds: read ? filmDuration(read.project.film) : null,
      /** seconds 为 null(有片段没写起止)时退回到这个值,时间线照样画 */
      knownSeconds: knownSecondsOf(read?.project.film ?? null),
      checkpoints,
      /** 长片的章:进度与是否已被用户确认 */
      chapters: chaptersOf(session),
      reviewRounds: workspace.reviewRounds(),
      snapshots: workspace.snapshots(),
      credits: workspace.credits(),
      files: fileRefs,
      savedAt,
      /** 步骤条:定方案、看画面是否已过,做片子与交付哪一步在进行 */
      steps: { treatment: checkpoints.treatment?.approved === true || Boolean(checkpoints.treatment?.decision) || fileRefs.includes('treatment.md'), look: checkpoints.look?.approved === true, now: delivered ? null : 'making' },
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
      /** 每轮的 token 用量与耗时:上一轮与累计(进程内累计);界面按轮从 trace 取,这里留作状态接口的原始值 */
      usage: session.usage,
      /** 每轮用量按轮次从旧到新:概览页的用量区块与对话小字的累计读它 */
      roundUsage: usageRounds(workspace.home, items),
      /** 最近一条事件的序号:订阅方断线后对不上号(比如工作台重启过),就知道这一轮不会再有下文 */
      seq: session.seq,
      humanOverrides: workspace.overrides(),
      cues: cuesOf(dir, read?.project.film ?? null),
      /** 时间线为什么是空的:界面上自查用(成片在却画不出轨道时把这些列出来) */
      diagnostics: {
        filmHtml: existsSync(join(dir, FILM_FILE)),
        clips: clipsOf(read?.project.film ?? null).length,
        issues: (read?.issues ?? []).length,
        inDraft: workspace.inDraft,
        out: outExists ? outName : null,
        dir: workspace.dir,
        /** 没写起止(#t=)的片段:按整段素材播,时长要量素材才知道,整片时长因此算不出来 */
        openClips: openClipsOf(read?.project.film ?? null),
      },
      conversation: legacy ? chatOf(ws, film, workspace, legacyMessages(join(dir, `${STATE_DIR}/conversation.json`))) : chatOfItems(ws, film, workspace, shown),
    }
  }

  /** 工作区层的状态:设定、已有的片子、工作区层的对话与等待中的问题 */
  const workspaceStateOf = (workspace: string): Record<string, unknown> | null => {
    const session = workspaceSessionOf(workspace)
    const entry = listWorkspaces(root).find((item) => item.name === workspace)
    if (!session || !entry) return null
    const agent = session.agent
    // 对话读人侧日志;一轮进行中只给这一轮之前的
    const conversationFile = join(entry.dir, `${STATE_DIR}/conversation.jsonl`)
    const items = conversationItemsOf(entry.dir, conversationFile)
    const shown = session.busy ? items.filter((item) => item.round <= session.roundBefore) : items
    const pending = agent?.pending?.pause ?? pendingOf(entry.dir)
    const legacy = !existsSync(conversationFile) && !existsSync(join(entry.dir, `${STATE_DIR}/trace.jsonl`))
    // 打开工作区:它现在算出来的标题与描述写回库里
    indexWorkspace(workspace)
    return {
      ...workspaceView(workspace, entry.dir),
      films: filmRowsOf(workspace).map((row) => filmView(workspace, row)),
      busy: session.busy,
      llm: Boolean(llm),
      conversation: legacy ? chatOf(workspace, '', session.workspace, legacyMessages(join(entry.dir, `${STATE_DIR}/conversation.json`))) : chatOfItems(workspace, '', session.workspace, shown),
      pending,
      autopilot: session.autopilot,
      /** 每轮的 token 用量与耗时:上一轮与累计(进程内累计);界面按轮从 trace 取,这里留作状态接口的原始值 */
      usage: session.usage,
      /** 每轮用量按轮次从旧到新:对话小字的累计读它 */
      roundUsage: usageRounds(entry.dir, items),
      seq: session.seq,
    }
  }

  /**
   * 人侧对话日志 → 聊天气泡:用户气泡、agent 的文字,工具行挂在最近一条 agent 气泡下。
   * 工具行的参数与结果在落盘时已经裁剪过,这里只负责把图片路径换成可访问的地址。
   * 每轮的用量接在这一轮最后一条气泡上:它属于这一轮,不该占顶栏。
   */
  const chatOfItems = (ws: string, film: string, workspace: FilmWorkspace, items: ConversationItem[]): ChatItem[] => {
    const out: ChatItem[] = []
    const usages = usageByRound(workspace.home)
    /** 这一轮在 out 里从哪一条开始:只有这一轮真留下了气泡,才把用量接上去 */
    let roundStart = 0
    for (const [index, item] of items.entries()) {
      if (index === 0 || items[index - 1]!.round !== item.round) roundStart = out.length
      if (item.kind === 'user' || item.kind === 'answer') {
        if (item.text.trim()) out.push({ kind: 'user', text: item.text })
      } else if (item.kind === 'agent') {
        if (item.text.trim()) out.push({ kind: 'agent', text: item.text, tools: [] })
      } else if (item.kind === 'tool') {
        // 挂起时落下的那一行没有结果;后面有用户的答复就算已答,不再显示"等你答复"
        const waiting = item.pending === true && !items.slice(index + 1).some((later) => later.kind === 'answer')
        const note = waiting ? '等你答复' : item.ok || item.name === 'request_approval' ? item.note : item.note ? `出错:${item.note}` : null
        const tool: ToolLine = {
          name: item.name,
          args: item.args,
          ok: item.ok,
          note,
          images: item.images.map((path) => imageUrl(ws, film, workspace, workspace.path(path))).filter((url): url is string => url !== null),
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

  /** 聊天记录:用户气泡、agent 的文字与工具行(旧投影 conversation.json 的只读兜底) */
  const chatOf = (ws: string, film: string, workspace: FilmWorkspace, messages: LLMMessage[]): ChatItem[] => {
    const items: ChatItem[] = []
    for (const [index, message] of messages.entries()) {
      if (message.role === 'user') {
        // 带图片的 user 消息是工具产出回喂给模型看的,不是用户说的话
        if (typeof message.content !== 'string' || !message.content.trim()) continue
        // 发给模型的第一条前面会拼工作区描述和已有记忆;对话栏里只显示用户自己写的那句
        const text = message.content.replace(/^【已有记忆】[\s\S]*?【已有记忆完】\n\n/, '').replace(/^【工作区描述】[\s\S]*?\n\n/, '')
        if (!text.trim()) continue
        items.push({ kind: 'user', text })
      } else if (message.role === 'assistant') {
        const item: ChatItem = { kind: 'agent', text: typeof message.content === 'string' ? message.content : '', tools: [] }
        const replies: string[] = []
        for (const call of message.tool_calls ?? []) {
          // 对应的结果在后面的 tool 消息里;挂起的那一次还没有结果
          const reply = messages.slice(index + 1).find((candidate) => candidate.role === 'tool' && candidate.tool_call_id === call.id)
          let args: unknown
          try {
            args = JSON.parse(call.function.arguments)
          } catch {
            args = call.function.arguments
          }
          let result: Record<string, unknown> = {}
          try {
            result = reply ? (JSON.parse(String(reply.content)) as Record<string, unknown>) : {}
          } catch {
            // 结果不是 JSON 时只显示调用本身
          }
          const images = [result.image, result.sheet].flatMap((path) => (typeof path === 'string' ? [imageUrl(ws, film, workspace, workspace.path(path))] : []))
          item.tools!.push({
            name: call.function.name,
            args,
            ok: !reply || result.ok !== false,
            note: !reply ? '等你答复' : result.ok === false && call.function.name !== 'request_approval' ? `出错:${String(result.error ?? '').split('\n')[0]}` : toolNote(call.function.name, result),
            images: images.filter((url): url is string => url !== null),
          })
          // 用户对提问、批准申请的答复在记录里只是工具结果;对话里还原成用户说的话
          if (call.function.name === 'ask_user' && typeof result.answer === 'string') replies.push(result.answer)
          if (call.function.name === 'request_approval' && reply) replies.push(result.approved === true ? '批准' : `不批准:${String(result.error ?? '').replace(/^用户没有批准:/, '').replace(/\(无说明\)$/, '') || ''}`)
        }
        if (item.text || item.tools!.length) items.push(item)
        for (const text of replies) items.push({ kind: 'user', text })
      }
    }
    return items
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
    // 按章推进那一轮没有事件可补:events 里是上一轮对话的,补发出去会被当成这一轮的进展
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
    // 这一轮之前的最后一轮是第几轮:进行中给界面的对话只到这一轮,这一轮的进展走事件
    const roundBefore = agent.currentRound
    const running = task(session)
    session.roundBefore = roundBefore
    running
      .then((outcome) => {
        if (outcome.status !== 'paused' && !reported) publish(session, { type: 'done', text: outcome.text, status: outcome.status, ...(outcome.draft ? { draft: outcome.draft } : {}) })
      })
      .catch((error: unknown) => publish(session, { type: 'error', message: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        session.busy = false
        session.emit = null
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
        const still = await renderStills(workspace.dir, { src: clip.src, ts: [at] })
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
    const read = readProject(session.workspace.dir)
    const clip = clipsOf(read.project.film).find((item) => item.id === clipId)
    if (!clip) return { code: 404, body: { error: `没有片段 ${clipId}` } }
    if (!session.human) return { code: 400, body: { error: '工作区层没有手改:手改属于某一部片子' } }
    session.human.setOverrides(clipId, overrides)
    clip.overrides = overrides
    writeFilm(session.workspace.dir, read.project.film)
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
        return json(res, 200, { references: listReferences({ casesDir, ...(options.references ?? {}) }, '').map(({ id, kind, title, description, source }) => ({ id, kind, title, description, source })) })
      }
      if (path === '/api/library' && req.method === 'GET') return json(res, 200, libraryView())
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
        if (!settings.envFile) return json(res, 405, { error: '这台工作台没有开放设置写入:启动时用 --env 指定 .env' })
        const body = await readBody(req, maxBody)
        const current = Object.fromEntries(SETTING_KEYS.map((key) => [key, process.env[key]?.trim() ?? '']))
        const values = validateSettings(body.values, current)
        if ([...sessions.values()].some((session) => session.busy)) return json(res, 409, { error: '有一轮还在进行,等它结束再改设置' })
        writeFileSync(settings.envFile, updateEnv(existsSync(settings.envFile) ? readFileSync(settings.envFile, 'utf8') : null, values), { mode: 0o600 })
        for (const [key, value] of Object.entries(values)) {
          if (value) process.env[key] = value
          else delete process.env[key]
        }
        // 换上新的模型与能力。已有的会话还攥着旧的模型:全部重建(状态都在磁盘上,重建不丢东西);
        // 它们的事件连接一并收掉,页面会重新订阅
        for (const session of sessions.values()) for (const viewer of session.viewers) viewer.res.end()
        sessions.clear()
        llm = llmFromEnv(process.env, recordUsage)
        capabilities = createCapabilities({ audioSources: audioSources() })
        modelsCache = null
        return json(res, 200, { ok: true, envFile: settings.envFile, ...settingsView(process.env, settings.fromShell) })
      }
      // 模型选择:列出接口有的模型(OpenAI 兼容的 /models),并换一个模型
      if (path === '/api/models' && req.method === 'GET') {
        const key = process.env.MOTIONSHOT_LLM_KEY?.trim() ?? ''
        const current = process.env.MOTIONSHOT_LLM_MODEL?.trim() ?? ''
        if (!key || !current) return json(res, 200, { models: [], current, reason: '还没有配置模型:先在「设置」里填接口地址、密钥与模型名' })
        const cached = modelsCache && Date.now() - modelsCache.at < 60_000 ? modelsCache : null
        if (cached) return json(res, 200, { models: cached.models, current, ...(cached.reason ? { reason: cached.reason } : {}) })
        const baseUrl = (process.env.MOTIONSHOT_LLM_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
        let models: string[] = [current]
        let reason = ''
        try {
          const response = await fetch(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) })
          if (!response.ok) reason = `接口没有列出模型(HTTP ${response.status}):可以直接输入模型名`
          else {
            const data = (await response.json()) as { data?: Array<{ id?: unknown }> }
            const ids = [...new Set((data.data ?? []).map((item) => item?.id).filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim()))].sort()
            models = ids.includes(current) ? ids : [current, ...ids]
          }
        } catch (error) {
          reason = `连不上接口的模型列表(${error instanceof Error ? error.message : String(error)}):可以直接输入模型名`
        }
        modelsCache = { at: Date.now(), models, reason }
        return json(res, 200, { models, current, ...(reason ? { reason } : {}) })
      }
      if (path === '/api/model' && req.method === 'POST') {
        const body = (await readBody(req, maxBody)) as { model?: unknown }
        const model = typeof body.model === 'string' ? body.model.trim() : ''
        if (!model) return json(res, 400, { error: '模型名不能为空' })
        try {
          formatEnvValue('MOTIONSHOT_LLM_MODEL', model)
        } catch (error) {
          return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
        if (!process.env.MOTIONSHOT_LLM_KEY?.trim()) return json(res, 400, { error: '还没有配置模型密钥:先在「设置」里配好接口与密钥' })
        if ([...sessions.values()].some((session) => session.busy)) return json(res, 409, { error: '有一轮还在进行,等它结束再换模型' })
        if (settings.envFile) writeFileSync(settings.envFile, updateEnv(existsSync(settings.envFile) ? readFileSync(settings.envFile, 'utf8') : null, { MOTIONSHOT_LLM_MODEL: model }), { mode: 0o600 })
        process.env.MOTIONSHOT_LLM_MODEL = model
        // 换模型和改设置一样:已有的会话还攥着旧模型,全部重建(状态都在磁盘上),页面会重新订阅
        for (const session of sessions.values()) for (const viewer of session.viewers) viewer.res.end()
        sessions.clear()
        llm = llmFromEnv(process.env, recordUsage)
        modelsCache = null
        return json(res, 200, { ok: true, model, persisted: settings.envFile !== null })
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
        const text = asked || '这段旁白用来试听音色,听一听它是否适合你的片子。'
        if (text.length > 120) return json(res, 400, { error: '试听文本最多 120 字' })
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
        // 没提到的字段不动;给了空串的清掉
        for (const key of ['title', 'description', 'background', 'intent', 'audience', 'platform', 'style'] as const) {
          if (typeof body[key] !== 'string') continue
          const value = (body[key] as string).trim()
          if (value) next[key] = value
          else delete next[key]
        }
        if (Array.isArray(body.goals)) {
          const goals = (body.goals as unknown[]).filter((goal): goal is string => typeof goal === 'string' && goal.trim() !== '').map((goal) => goal.trim())
          if (goals.length > 0) next.goals = goals
          else delete next.goals
        }
        if (!next.title) next.title = entry.name
        writeWorkspaceInfo(entry.dir, next)
        indexWorkspace(entry.name)
        // 用户手改过的字段记在工作区根:agent 的 update_workspace 不再覆盖它们(每部片子都读得到)
        const touched = ['title', 'description', 'background', 'intent', 'audience', 'platform', 'style', 'goals'].filter((key) => body[key] !== undefined)
        if (touched.length > 0) markHumanWorkspaceFields(entry.dir, touched)
        // 整体规划:整份替换。改过的行与总述记在工作区根:agent 的 update_plan 不再覆盖它们
        if (body.plan !== undefined) {
          const before = readPlan(entry.dir)
          let plan: WorkspacePlan
          try {
            plan = normalizePlan(body.plan)
          } catch (error) {
            return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          const beforeRows = new Map(before.films.map((row) => [row.id, row]))
          const rows = plan.films.filter((row) => JSON.stringify(beforeRows.get(row.id) ?? null) !== JSON.stringify(row)).map((row) => row.id)
          const note = (plan.note ?? '') !== (before.note ?? '')
          writePlan(entry.dir, plan)
          if (rows.length > 0 || note) markHumanPlan(entry.dir, { ...(note ? { note: true } : {}), rows })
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
      const api = /^\/api\/workspaces\/([a-z0-9-]+)\/films\/([a-z0-9-]+)(?:\/(agent|answer|events|stop|overrides|undo|render|rename|voice|thumb|chapters|direct|fix-clips))?$/.exec(path)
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
          const doc = readFilmDoc(session.workspace.dir)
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
        if (action === 'chapters' && req.method === 'GET') return json(res, 200, { chapters: chaptersOf(session) })
        if (req.method !== 'POST') return json(res, 405, { error: '不支持的方法' })
        const body = await readBody(req, maxBody)
        if (action === 'agent' || action === 'answer') {
          const message = String(body.message ?? body.text ?? '').trim()
          let files: Array<{ name: string; data: Buffer }> = []
          try {
            files = incomingReferences(body.references)
          } catch (error) {
            return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          if (!message && files.length === 0) return json(res, 400, { error: '内容不能为空' })
          const agent = agentOf(session)
          if (!agent) return json(res, 503, { error: '没有配置 LLM:只能浏览,不能创作' })
          if (session.busy || preparing.has(session)) return json(res, 409, { error: '这部片子正有一轮在进行,请等它结束' })
          if (agent.pending && files.length > 0) return json(res, 400, { error: '先回答当前的问题,参考等下一句再附' })
          let attached: StoredReference[] = []
          if (files.length > 0) {
            preparing.add(session)
            try {
              attached = await storeReferences(session.workspace.home, files)
            } catch (error) {
              return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
            } finally {
              preparing.delete(session)
            }
          }
          const text = message || '照这个参考做'
          const referenceNames = attached.map((item) => item.name)
          const shown = referenceNames.length > 0 ? `${text}\n参考：${referenceNames.join('、')}` : text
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
            if (describing && !isPureDirective(text)) nextMeta.brief = text.slice(0, 500)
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
            const video = attached.find((item) => item.kind === 'video')
            const images = attached.flatMap((item) => (item.image ? [item.image] : []))
            const spoken = video ? `${text}\n\n${referenceNote(video.rel)}` : text
            const withWorkspace = first && description && !smallTalk && !text.includes(description) ? `【工作区描述】${description}\n\n${spoken}` : spoken
            return agent.send(withWorkspace, {
              snapshotLabel: text.slice(0, 60),
              ...(referenceNames.length > 0 ? { displayText: shown } : {}),
              ...(images.length > 0 ? { images } : {}),
            })
          }, typeof body.autopilot === 'boolean' ? body.autopilot : undefined)
          return
        }
        if (action === 'stop') {
          // 叫停这一轮:在途的模型请求与渲染被打断,做完的改动留在草稿里;结束时会照常发一条 done
          if (!session.busy || !session.agent) return json(res, 409, { error: '现在没有在进行的一轮' })
          session.agent.abort()
          return json(res, 200, { ok: true })
        }
        if (action === 'chapters') {
          // POST 带 id:用户直接确认这一章(门禁只能由用户给)
          const id = String(body.id ?? '').trim()
          if (!session.workspace.chapters().some((chapter) => chapter.id === id)) return json(res, 404, { error: `没有这一章:${id}` })
          if (!session.human) return json(res, 400, { error: '工作区层没有门禁' })
          const approved = session.human.approve(`chapter:${id}`, { summary: '用户在工作台确认了这一章' })
          session.workspace.confirmChapter(id, approved.at)
          return json(res, 200, { ok: true, state: stateOf(ws, film) })
        }
        if (action === 'direct') {
          // 按章推进:每章一个干净上下文,后台跑;批准仍要用户给,跑到等确认的章就停
          if (!llm) return json(res, 409, { error: '没有配置模型,不能按章推进' })
          if (session.busy) return json(res, 409, { error: '这一轮还在进行,等它结束再操作' })
          const chapters = session.workspace.chapters()
          if (chapters.length === 0) return json(res, 400, { error: '这部片子还没有分章' })
          session.busy = true
          session.directing = true
          session.directNote = null
          if (typeof body.autopilot === 'boolean') session.autopilot = body.autopilot
          remember(session)
          void runChapters({
            filmDir: session.workspace.home,
            record: session.workspace.record,
            ...(session.human ? { human: session.human } : {}),
            llm,
            capabilities,
            references: { casesDir, ...(options.references ?? {}) },
            autoAnswer: body.autoAnswer === true,
            ...(session.autopilot ? { autopilot: true, autoApprove: true, autoAnswer: true } : {}),
          })
            .then((result) => {
              session.directNote = result.stopped ?? null
            })
            .catch(() => {
              session.directNote = '按章推进出错了:看看对话与文件,再接着推进'
            })
            .finally(() => {
              session.busy = false
              session.directing = false
              // 挂起的问题与这一章的对话都在磁盘上:会话里的 agent 重读一遍,对话栏才接得上
              session.agent?.reload()
              reindex(session)
            })
          return json(res, 202, { started: true, chapters: chaptersOf(session) })
        }
        if (session.busy) return json(res, 409, { error: '这一轮还在进行,等它结束再操作' })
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
          // 草稿没合并:对话以落盘的为准;已合并的一轮:文件和对话一起回到之前。
          // 没有活跃 agent 时也要把回滚点记进 trace,不然从事件流重建会把撤掉的那一轮找回来
          const agent = agentOf(session)
          const undone = agent ? agent.undo() : undoWithoutAgent(session.workspace)
          if (!undone) return json(res, 404, { error: '没有可撤销的一轮' })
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
          if (!existsSync(join(session.workspace.dir, FILM_FILE))) return json(res, 400, { error: '这部片子还没有剪辑单(film.html):让 agent 先排剪辑单,再重新渲染' })
          // 存量或手改的剪辑单可能有片段没写起止:先按素材时长补全并落盘,成片时长与逐镜分段才算得准
          const open = await fillOpen(session)
          if (open.unfilled.length > 0) {
            return json(res, 400, { error: `有片段的起止定不下来,先修再渲:\n${open.unfilled.map((item) => `- ${item.id}(${item.src}):${item.reason}`).join('\n')}` })
          }
          const read = readProject(session.workspace.dir)
          const errors = read.issues.filter((issue) => issue.level === 'error')
          if (errors.length > 0) return json(res, 400, { error: `片子不合规,先修好再渲:\n${errors.map((issue) => issue.message).join('\n')}` })
          if (clipsOf(read.project.film).length === 0) return json(res, 400, { error: '剪辑单里一个片段都没有:让 agent 重新排剪辑单(put_film),再渲染' })
          const cache = session.workspace.cache()
          const out = cache.film?.out ?? session.workspace.outName()
          const result = await renderFilmSmart(session.workspace.dir, { out })
          if (result.code !== 0) {
            // 失败时旧成片还在,但它已经不是这一版的产物:记下来,状态页别再说"已交付"
            session.workspace.writeJson('cache.json', { ...cache, failed: { at: new Date().toISOString(), out, message: result.log.slice(-2_000) } })
            return json(res, 500, { error: `渲染失败:\n${result.log.slice(-2_000)}` })
          }
          session.workspace.writeJson('cache.json', { ...cache, film: { key: filmKey(session.workspace.dir), out }, failed: null })
          pruneSegmentCache(session.workspace.dir, read.project.film)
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
          const dir = session.workspace.dir
          let target = resolve(dir, rel)
          if (!target.startsWith(dir + '/')) return json(res, 400, { error: '路径落在片子外' })
          // 草稿里没有的文件(已交付成片、海报)回落到片子真正的文件夹
          if (!existsSync(target) && session.workspace.inDraft && !rel.split('/').includes('..')) {
            const home = session.workspace.home
            const fallback = resolve(home, rel)
            if (fallback.startsWith(home + '/') && existsSync(fallback)) target = fallback
          }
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

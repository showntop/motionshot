// @motionshot/agent — 上下文工程:发给模型的是从完整对话派生出来的视图,完整对话与工具回执留在对话分片。
// 三层:钉住(首条用户消息:目标与约束,永不折叠) / 工作集(最近若干条完整) / 折叠区(更早的回执留摘要与句柄)。
// 折叠只丢"过程"(读到的全文、失败尝试),不丢"事实"(配音时长、剪辑单、素材清单)——事实另有落盘与索引。
import { existsSync } from 'node:fs'
import { filmDuration, readProject, type FilmDoc } from '@motionshot/protocol'
import type { FilmWorkspace } from './film-workspace.js'
import { materialsReport, usageLabel } from './materials.js'
import type { LLMMessage } from './llm.js'
import { gateStatus } from './prompt.js'
import { lookStatus, modeOf, readScriptDoc, readScriptLocks, readScriptNotes, scriptStatus } from './script.js'

/** 单条记忆的字数上限:记结论,不记正文 */
export const MEMORY_TEXT_LIMIT = 80
/**
 * 发给模型的输入总预算(token)。含系统提示、工具定义、对话与状态索引。
 * 这是质量/成本预算,不是从模型窗口倒推的硬约束:折叠线 = 预算 × FOLD_AT_RATIO = 21 万。
 * 取 35 万的依据:MiniMax-M4 窗口 100 万,长上下文实测有效窗口约在标称的 50–65%、生产建议不超过 1/3;
 * 35 万落在 1/3 附近,再往上每步都要整份重发,单步首字节与输出都会更慢。
 * film-7 实测峰值 50189 token、合计 237 万;1M 窗口的模型只用到 5%。
 */
export const CONTEXT_BUDGET_TOKENS = 350_000
/** 预算用到多少比例就开始折叠更早的回执:不等撞满,撞满再裁容易把目标裁掉 */
export const FOLD_AT_RATIO = 0.6
/**
 * 字符 → token 的初始系数,实测校准后会覆盖。
 * film-7 实测(总字符含固定开销 ÷ 接口回的真实 promptTokens):中位 2.69 字符/token,区间 1.73–4.26。
 * 纯中文约 1.2 字符/token、代码与 JSON 更密;按字符定预算会把这两种混排低估两三倍,所以单位用 token。
 */
export const DEFAULT_CHARS_PER_TOKEN = 2.69
/** 系数允许的范围:实测再离谱也不让它把预算放大到失控或缩到没意义 */
const CHARS_PER_TOKEN_MIN = 1.2
const CHARS_PER_TOKEN_MAX = 4.5
/**
 * 当前系数:初始用实测中位数,之后由 calibrateCharsPerToken() 按接口回的真实 promptTokens 覆盖。
 * 系数是模型的属性而不是某一轮的:同一个进程里所有 agent 共用,一轮校准完下一轮直接用。
 */
let charsPerToken = DEFAULT_CHARS_PER_TOKEN

/** 当前字符/token 系数:预算与回执上限都按它把 token 换算成字符 */
export function currentCharsPerToken(): number {
  return charsPerToken
}

/**
 * 用一次真实请求校准系数:总字符 ÷ 接口回的真实 promptTokens。
 * 估算偏低时预算实际超了却不折叠(上下文悄悄变长),偏高时过早折叠(过程摘要变多);
 * 校准让两者都收敛到模型真实的分词密度上。样本不可用时保持原值。
 */
export function calibrateCharsPerToken(chars: number, promptTokens: number): number {
  if (!Number.isFinite(chars) || !Number.isFinite(promptTokens) || chars <= 0 || promptTokens <= 0) return charsPerToken
  const observed = chars / promptTokens
  charsPerToken = Math.min(CHARS_PER_TOKEN_MAX, Math.max(CHARS_PER_TOKEN_MIN, observed))
  return charsPerToken
}

/** 单条工具回执进对话的上限(token);超了截断保留开头并说明总长 */
export const TOOL_RESULT_LIMIT_TOKENS = 8_000
/**
 * 视图至少留这么多字符:固定开销(工具定义 + 系统提示)再大,也不能把对话砍到只剩目标与半步回执。
 * film-7 一步回执平均 2356 字,24k 约等于 3 步完整 + 折叠区摘要。
 */
const MIN_VIEW_CHARS = 24_000
/** 工作集:最近多少步保持完整(一步 = 一次 assistant + 它那批 tool 回执) */
export const WORK_SET_MIN_STEPS = 3
export const WORK_SET_MAX_STEPS = 8
/** 工作集最多占预算的多少:剩下的给折叠区留过程摘要 */
export const WORK_SET_RATIO = 0.4
/**
 * 折叠边界按批推进的批大小(步)。
 * 边界每步挪一格,就会有一条已经发出去的消息从全文变成摘要——网关按前缀复用缓存,这一变后面全部重算。
 * 攒够一批再一次折完,两次折叠之间前缀逐字节不变,只有新追加的尾部要重算。
 */
export const FOLD_BATCH_STEPS = 6
/** 折叠边界状态,由调用方按轮持有;不给就是每步重算边界(旧行为) */
export interface FoldState {
  /** base 里下标小于它的消息已经折叠;undefined = 这一轮还没折过 */
  boundary?: number
}
/** 折叠后每条回执最多留多少字 */
const FOLDED_HEAD_CHARS = 240
const MEMORY_FILE = 'memory.json'
/** 配音事实索引:generate_voice 落盘,上下文与 recall 都能查 */
export const VOICE_INDEX_FILE = 'voice-index.json'
const KINDS = new Set(['term', 'style', 'technique', 'promise'])

export type MemoryKind = 'term' | 'style' | 'technique' | 'promise'

export interface MemoryEntry {
  id: string
  kind: MemoryKind
  text: string
  part?: string
  /** 只有 promise 用:open 还没做,kept 已经兑现 */
  status?: 'open' | 'kept'
  /** 这条取代了哪一条旧记忆 */
  supersedes?: string
  at: string
}

interface MemoryFile {
  entries: MemoryEntry[]
}

export interface VoiceIndexEntry {
  /** 片子内路径,例如 assets/48a9df311fb0efb9.mp3 */
  ref: string
  text: string
  duration: number
  /** 文案驱动:这段旁白配的是哪一拍 */
  beat?: string
  voice?: string
  provider?: string
  at: string
}

export interface VoiceIndexFile {
  items: VoiceIndexEntry[]
}

export interface ModelProjection {
  content: string
  /** 要贴进做片对话的图片;审片联系表不在这里 */
  images: string[]
}

function load(workspace: FilmWorkspace): MemoryEntry[] {
  const raw = workspace.readJson<MemoryFile>(MEMORY_FILE, { entries: [] })
  return Array.isArray(raw.entries) ? raw.entries : []
}

function save(workspace: FilmWorkspace, entries: MemoryEntry[]): void {
  workspace.writeJson(MEMORY_FILE, { entries })
}

function nextId(entries: MemoryEntry[]): string {
  const max = entries.reduce((acc, entry) => Math.max(acc, Number(/^m(\d+)$/.exec(entry.id)?.[1] ?? 0)), 0)
  return `m${max + 1}`
}

export function readMemory(workspace: FilmWorkspace, filter: { kind?: string; query?: string } = {}): { entries: MemoryEntry[] } {
  let entries = load(workspace)
  if (filter.kind) entries = entries.filter((entry) => entry.kind === filter.kind)
  const query = filter.query?.trim().toLowerCase()
  if (query) entries = entries.filter((entry) => `${entry.text} ${entry.part ?? ''}`.toLowerCase().includes(query))
  return { entries }
}

export function addMemory(
  workspace: FilmWorkspace,
  input: { kind?: string; text?: string; part?: string; status?: string; supersedes?: string; id?: string },
): { id: string; total: number; updated?: boolean; status?: 'open' | 'kept'; supersedes?: string } | { error: string } {
  const entries = load(workspace)
  const id = input.id?.trim()
  if (id) {
    const existing = entries.find((entry) => entry.id === id)
    if (!existing) return { error: `没有这条记忆:${id}` }
    if (input.status === 'kept') {
      if (existing.kind !== 'promise') return { error: `${id} 不是承诺,不能标成已兑现。术语、风格锚和手法要改就另写一条,并带 supersedes。` }
      existing.status = 'kept'
      existing.at = new Date().toISOString()
      save(workspace, entries)
      return { id, total: entries.length, updated: true, status: 'kept' }
    }
    return { error: '已有的记忆不能改措辞。要改说法就另写一条,并带 supersedes。' }
  }
  if (!KINDS.has(input.kind ?? '')) return { error: 'kind 只能是 term、style、technique、promise' }
  const text = input.text?.trim() ?? ''
  if (!text) return { error: 'text 不能为空' }
  if (text.length > MEMORY_TEXT_LIMIT) return { error: `text 超过 ${MEMORY_TEXT_LIMIT} 字:记结论,不要记正文` }
  const supersedes = input.supersedes?.trim()
  if (supersedes && !entries.some((entry) => entry.id === supersedes)) return { error: `没有要取代的记忆:${supersedes}` }
  const kind = input.kind as MemoryKind
  const entry: MemoryEntry = {
    id: nextId(entries),
    kind,
    text,
    ...(input.part?.trim() ? { part: input.part.trim() } : {}),
    ...(kind === 'promise' ? { status: 'open' as const } : {}),
    ...(supersedes ? { supersedes } : {}),
    at: new Date().toISOString(),
  }
  const next = [...entries, entry]
  save(workspace, next)
  return { id: entry.id, total: next.length, ...(entry.status ? { status: entry.status } : {}), ...(entry.supersedes ? { supersedes: entry.supersedes } : {}) }
}

/** 开工时贴给模型的摘要。没有可记的内容时返回空串。 */
export function memoryBrief(workspace: FilmWorkspace): string {
  const sections: string[] = []
  const entries = load(workspace)
  const terms = entries.filter((entry) => entry.kind === 'term')
  const styles = entries.filter((entry) => entry.kind === 'style')
  const techniques = entries.filter((entry) => entry.kind === 'technique').slice(-30)
  const promises = entries.filter((entry) => entry.kind === 'promise' && entry.status !== 'kept')
  const lines = [
    ...terms.map((entry) => `- 术语:${entry.text}`),
    ...styles.map((entry) => `- 风格锚:${entry.text}`),
    ...techniques.map((entry) => `- 手法:${entry.text}`),
    ...promises.map((entry) => `- 还没兑现:${entry.text}`),
  ]
  if (lines.length > 0) sections.push(lines.join('\n'))

  const research = workspace.readJson<{ entries?: Array<{ status?: string }> }>('research.json', { entries: [] }).entries ?? []
  if (research.length > 0) {
    const unsourced = research.filter((entry) => entry.status === 'unsourced').length
    sections.push(`事实台账 ${research.length} 条,其中 ${unsourced} 条没来源。全文用 read_research。`)
  }

  try {
    const read = readProject(workspace.home)
    const clips = read.project.film.tracks.reduce((sum, track) => sum + track.clips.length, 0)
    if (clips > 0 || read.issues.length > 0) {
      const seconds = filmDuration(read.project.film)
      const time = seconds === null ? '' : `,约 ${Math.round(seconds)} 秒`
      const issues = read.issues.length > 0 ? `,校验 ${read.issues.length} 个问题` : ''
      sections.push(`剪辑单 ${clips} 镜${time}${issues}。要改某几镜用 patch_film,要看某一页用 read_file。`)
    }
  } catch {
    // 还没有剪辑单:摘要里不提
  }

  const style = [existsSync(workspace.path('assets/engine.js')) ? 'assets/engine.js' : '', existsSync(workspace.path('assets/fonts')) ? 'assets/fonts' : ''].filter(Boolean)
  if (style.length > 0) sections.push(`风格沿用 ${style.join(' 与 ')}。`)
  return sections.join('\n')
}

/** 配音事实索引:每段旁白的路径、时长与文案。上下文被折叠后靠它知道"已经生成过什么" */
export function readVoiceIndex(workspace: FilmWorkspace): VoiceIndexEntry[] {
  const raw = workspace.readJson<VoiceIndexFile>(VOICE_INDEX_FILE, { items: [] })
  return Array.isArray(raw.items) ? raw.items : []
}

export function rememberVoice(workspace: FilmWorkspace, entry: Omit<VoiceIndexEntry, 'at'>): void {
  const items = readVoiceIndex(workspace).filter((item) => item.ref !== entry.ref)
  items.push({ ...entry, at: new Date().toISOString() })
  workspace.writeJson(VOICE_INDEX_FILE, { items: items.slice(-400) })
}

/** 镜头页面:片子里的页面文件,按路径认 */
const SHOT_PAGE = /^shots\/[^/]+\.html$/

/** 按拍找旁白:文案驱动里一拍最后配的那段(matches 表示它的文本和现在这一拍的口播是否一致) */
export function voicesByBeat(workspace: FilmWorkspace): Map<string, VoiceIndexEntry> {
  const out = new Map<string, VoiceIndexEntry>()
  for (const item of readVoiceIndex(workspace)) if (item.beat) out.set(item.beat, item)
  return out
}

const sameSay = (left: string, right: string): boolean => left.replace(/\s+/g, '') === right.replace(/\s+/g, '')

/** 文案驱动里口播与旁白对不上的拍:还没配旁白的,或文案改了之后旁白还是旧文本的 */
function beatsNeedingVoice(workspace: FilmWorkspace): string[] {
  const beats = readScriptDoc(workspace, 'script').doc.beats
  const voices = voicesByBeat(workspace)
  return beats
    .filter((beat) => {
      const say = beat.fields.say?.trim() ?? ''
      if (!say) return false
      const voice = voices.get(beat.id)
      return !voice || !sameSay(voice.text, say)
    })
    .map((beat) => beat.id)
}

/** 文案 / 分镜表的现状一句话:模式、文件、拍数、确认状态、要重配旁白的拍、人工锁与待回执批注 */
function scriptSection(workspace: FilmWorkspace): string {
  const mode = modeOf(workspace)
  const status = scriptStatus(workspace, mode)
  const locks = readScriptLocks(workspace)
  const notes = readScriptNotes(workspace).filter((note) => note.status !== 'resolved')
  // 空片子(只有 film.html、没有文档、锁与批注):状态索引保持为空
  if (!status.exists && locks.length === 0 && notes.length === 0 && workspace.sourceFiles().every((ref) => ref === 'film.html')) return ''
  const label = mode === 'script' ? '文案驱动(script.md)' : '画面驱动(storyboard.md)'
  const lines: string[] = []
  if (!status.exists) {
    lines.push(`叙事模式:${label}——还没有 ${status.file}。`)
  } else {
    const look = lookStatus(workspace, mode)
    const approval =
      mode === 'script'
        ? status.approved
          ? '文案已确认'
          : status.stale
            ? `文案确认之后又改过(${status.changed.join('、')}):要重新 request_approval(stage="script")`
            : '文案未确认'
        : look.approved
          ? '分镜与关键帧已确认'
          : look.stale
            ? `分镜与关键帧确认之后又改过(分镜:${look.changed.join('、') || '无'};关键帧:${look.changedStills.join('、') || '无'}):要重出关键帧并重新 request_approval(stage="look")`
            : '分镜与关键帧还没确认(出齐每拍关键帧后 request_approval(stage="look") 一起确认)'
    lines.push(`叙事模式:${label},${status.beats.length} 拍,合计 ${status.totalSeconds} 秒;${approval}。`)
    if (mode === 'script') {
      const lookLine = look.approved
        ? '分镜与关键帧已确认'
        : look.stale
          ? `分镜与关键帧确认之后又改过(分镜:${look.changed.join('、') || '无'};关键帧:${look.changedStills.join('、') || '无'}):要重新 request_approval(stage="look")`
          : '分镜与关键帧未确认'
      lines.push(`${lookLine};还没出关键帧的拍:${look.missingStills.join('、') || '无'}(每拍用 render_stills 出关键帧后才能申请 look)。`)
    } else if (look.missingStills.length > 0) {
      lines.push(`还没出关键帧的拍:${look.missingStills.join('、')}(每拍用 render_stills(src="shots/<镜头 id>.html", ts=[关键帧秒]) 出好关键帧才能申请 look)。`)
    }
  }
  if (locks.length > 0) lines.push(`用户手改过的拍(locked,patch_script 不能动,除非这一拍有批注):${locks.join('、')}`)
  if (notes.length > 0) {
    lines.push(
      `待回执的文案批注 ${notes.length} 条(每一条都要在 patch_script 里回应:改了就放进 notes,没改就放进 kept 写 reason):\n${notes.map((note) => `- ${note.id} @ 第 ${note.beat} 拍「${note.quote.slice(0, 24)}」:${note.note}`).join('\n')}`,
    )
  }
  if (mode === 'script' && status.exists) {
    const needs = beatsNeedingVoice(workspace)
    if (needs.length > 0) lines.push(`口播还没配旁白或文案改动后要重配旁白的拍:${needs.join('、')}(用 generate_voice(beat=…) 只重配这些拍)`)
  }
  return lines.join('\n')
}

/**
 * 片子做到哪一步的缺口:页面与剪辑单对不上、镜头没出过关键帧。
 * 不说出来模型只会反复重读同一批文件(读不到"还差什么"),这一步是把它从空转里拉出来的唯一信号。
 */
function gaps(workspace: FilmWorkspace): string[] {
  const out: string[] = []
  const mode = modeOf(workspace)
  const script = scriptStatus(workspace, mode)
  const look = lookStatus(workspace, mode)
  const planning = workspace.sourceFiles().includes('treatment.md') || Object.values(workspace.checkpoints()).some((row) => row.approved === true || Boolean(row.decision))
  if (!script.exists) {
    // 只有已经开工定方案(或明确是文案驱动)时才催执行文档:空片子和已有画面的存量片子不在这里报缺口
    if (mode === 'script' || planning) {
      out.push(mode === 'script' ? '还没写文案 script.md:先把逐拍口播与画面写出来,check_film(aspect="script") 核对后请用户确认。' : '还没写分镜表 storyboard.md:先把逐拍画面与声音写出来,再出关键帧请用户确认分镜与关键帧。')
    }
  } else {
    if (mode === 'script' && script.stale) out.push(`文案确认之后改过 ${script.changed.length} 拍(${script.changed.join('、')}):重新确认后才能进入分镜确认与整片渲染。`)
    if (look.stale) {
      const bits = [
        look.changed.length ? `分镜改过:${look.changed.join('、')}` : '',
        look.changedStills.length ? `关键帧变了:${look.changedStills.join('、')}` : '',
        look.removed.length ? `分镜删了:${look.removed.join('、')}` : '',
      ].filter(Boolean)
      out.push(`分镜与关键帧确认之后又改过(${bits.join(';')}):退回未确认,要重出关键帧并重新 request_approval(stage="look") 才能整片渲染。`)
    }
    if (look.missingStills.length > 0 && (mode === 'visual' || look.approval || workspace.images().length > 0 || (mode === 'script' && script.approved))) {
      out.push(`这些拍还没有关键帧:${look.missingStills.join('、')}。用 render_stills(src="shots/<镜头 id>.html", ts=[这一拍的关键帧秒]) 出齐;申请 look 时每一拍都必须有关键帧。`)
    }
    if (mode === 'script') {
      const noSay = script.beats.filter((beat) => !beat.fields.say?.trim()).map((beat) => beat.id)
      if (noSay.length > 0) out.push(`这些拍还没有口播:${noSay.join('、')}。`)
      const needs = beatsNeedingVoice(workspace)
      if (needs.length > 0) out.push(`这些拍还没配旁白或要重配(generate_voice(beat=…)):${needs.join('、')}。`)
    }
  }
  const pages = workspace.sourceFiles().filter((ref) => SHOT_PAGE.test(ref))
  let clips = 0
  let pageClips = 0
  try {
    const all = readProject(workspace.home).project.film.tracks.flatMap((track) => track.clips)
    clips = all.length
    pageClips = all.filter((clip) => clip.kind === 'page').length
  } catch {
    // 剪辑单读不了:memoryBrief 里已经报过校验问题
  }
  if (pages.length !== pageClips) {
    out.push(`镜头页 ${pages.length} 个,剪辑单里的画面片段 ${pageClips} 个(片段共 ${clips} 个):两边差 ${Math.abs(pages.length - pageClips)} 个。没排进剪辑单的页面成片里不会出现;剪辑单引用了却不存在的页面会让片子不合规。`)
  }
  const stills = workspace.images().length
  if (pages.length > 0 && stills === 0) out.push(`${pages.length} 个镜头页一张关键帧都没出过:先 render_stills 自己看一眼画面,再往下写。`)
  return out
}

/**
 * 每一步都带在对话末尾的小抄:记忆、事实台账、剪辑单、配音索引、素材清单、还差什么。
 * 放在末尾而不是开头:开头的 system 与首条用户消息是提示缓存的前缀,易变内容放进去会让整段缓存失效。
 *
 * 不截断:截断会把"已经生成过什么"悄悄抹掉,模型只能靠重读文件把它找回来——那正是空转的来源。
 * 要更省就少列几项,不要列了又砍半截。
 */
export function stateIndex(workspace: FilmWorkspace): string {
  const sections: string[] = []
  const brief = memoryBrief(workspace)
  if (brief) sections.push(brief)

  const scriptText = scriptSection(workspace)
  if (scriptText) sections.push(scriptText)

  const voices = readVoiceIndex(workspace)
  if (voices.length > 0) {
    const rows = voices.map((item) => `- ${item.ref} ${Math.round(item.duration * 100) / 100}s「${item.text.slice(0, 16)}」`)
    sections.push(`已生成的旁白 ${voices.length} 段(时长与逐词时间已落盘,不要重新生成;要改文案才重做):\n${rows.join('\n')}`)
  }

  const files = workspace.sourceFiles().filter((ref) => ref !== 'film.html')
  if (files.length > 0) {
    sections.push(`片子里的文件 ${files.length} 个:${files.join('、')}(完整清单用 list_files)`)
  }

  // 上一轮审片留下的问题:不列出来,模型交付时就会漏写「哪些没改、为什么」
  const review = workspace.readJson<{ verdict?: string; issues?: Array<{ level?: string; what?: string; where?: string }>; critiqueSkipped?: boolean; critiqueError?: string } | null>('review.json', null)
  if (review) {
    const issues = review.issues ?? []
    if (review.critiqueSkipped || review.critiqueError) {
      sections.push(`上一轮审片没有独立审片${review.critiqueError ? `(${review.critiqueError})` : ''}:只有数字体检,交付说明里要写明没有人看过画面。`)
    } else if (issues.length > 0) {
      const rows = issues.map((issue) => `- [${issue.level ?? 'nit'}] ${issue.what ?? ''}${issue.where ? `(${issue.where})` : ''}`)
      sections.push(`上一轮独立审片(${review.verdict ?? '未知'})留下 ${issues.length} 条:${rows.join('\n')}\n每一条要么改掉,要么在交付说明里写明为什么不改。`)
    }
  }

  // 用户附件:用途与入片情况每步按现状重算。对话变长、折叠之后模型仍知道自己手里有什么、用了没有,
  // 不会把「用户给过素材」这件事悄悄丢掉。
  const materials = materialsReport(workspace)
  if (materials.items.length > 0) {
    const rows = materials.items.map((item) => {
      const size = item.width && item.height ? `${item.width}×${item.height}` : item.duration ? `${item.duration}s` : item.kind
      const state = item.usage === 'material' ? (item.used ? '已入片' : '未入片') : item.usage === 'reference' ? '不进片' : '还没定用途(用 set_material_usage 定)'
      return `- ${item.file}(${item.name}) ${size} 用途:${usageLabel(item.usage)} ${state}`
    })
    sections.push(`用户附件 ${materials.items.length} 个(尺寸与用途用 list_materials 看):\n${rows.join('\n')}`)
  }

  // assets/ 下自己写的画面代码:sourceFiles() 跳过 assets(空片判断靠它),不说出来模型不知道自己写过什么,
  // 只能反复 read_file 把刚写的绘图库再读一遍确认
  const authored = workspace.authoredAssetStats()
  if (authored.length > 0) {
    sections.push(`自绘的画面代码 ${authored.length} 个:${authored.map((item) => item.ref).join('、')}(已经写过,不用重读确认;要改才 read_file)`)
  }

  // 片段 id 是精确值:折叠与摘要都会把它丢掉,模型只能把整份 film.html 读回来找(180 镜约 26k,一次最多读 12000)。
  // 状态索引每步重算、不受折叠影响,id 列在这里就永远拿得到;时间码用 read_file(clip=片段 id) 一次取回。
  const clipIds = clipIdList(workspace)
  if (clipIds.length > 0) {
    sections.push(`剪辑单里的片段 id ${clipIds.length} 个:${clipIds.join('、')}(要某个片段的精确时间码用 read_file(clip=片段 id),不要为了找 id 去读整份 film.html)`)
  }

  const missing = gaps(workspace)
  if (missing.length > 0) sections.push(`还差的:\n${missing.map((line) => `- ${line}`).join('\n')}`)

  return sections.join('\n')
}

/** 本地时区的今天:YYYY-MM-DD。不用 toISOString——那是 UTC,晚上与凌晨会差一天 */
function localToday(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

/** 剪辑单里全部片段的 id,按成片时间从早到晚;读不到剪辑单时返回空数组 */
function clipIdList(workspace: FilmWorkspace): string[] {
  try {
    const clips = readProject(workspace.home).project.film.tracks.flatMap((track) => track.clips)
    return clips
      .slice()
      .sort((a, b) => a.at - b.at)
      .map((clip) => clip.id)
  } catch {
    return []
  }
}

/**
 * 一张图按多少字符估。图片是以 base64 data URL 进消息的,原文一张几十万字符,
 * 网关却只按固定 token 计费——按原文算会把字符预算撑爆,让视图被过早折叠、整段丢弃。
 */
const IMAGE_PART_CHARS = 4_000
/** 一条数组内容消息的外壳(role、content 这些键)大约多少字符 */
const MESSAGE_SHELL_CHARS = 32

export function messageChars(messages: LLMMessage[]): number {
  return messages.reduce((sum, message) => {
    if (!Array.isArray(message.content)) return sum + JSON.stringify(message).length
    const parts = message.content.reduce((n, part) => n + (part.type === 'image_url' ? IMAGE_PART_CHARS : JSON.stringify(part).length), 0)
    return sum + parts + MESSAGE_SHELL_CHARS
  }, 0)
}

function pick(body: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of keys) if (body[key] !== undefined && body[key] !== null) out[key] = body[key]
  return out
}

/** 事实类回执折叠时留下的摘要:结论与句柄,不留原文 */
function digestOf(name: string, body: Record<string, unknown>): Record<string, unknown> {
  switch (name) {
    case 'generate_voice':
      return pick(body, ['ref', 'duration', 'vtt', 'cached'])
    case 'read_file':
      return pick(body, ['file', 'offset', 'chars', 'total', 'truncated'])
    case 'write_file':
      return pick(body, ['file', 'bytes'])
    case 'edit_file':
      return pick(body, ['file', 'edits', 'replaced', 'bytes'])
    case 'patch_script':
      return pick(body, ['file', 'beats', 'totalSeconds', 'changed', 'added', 'removed', 'needsVoice', 'scriptApproved'])
    case 'put_film':
    case 'patch_film':
      return pick(body, ['clips', 'filled', 'file', 'removed'])
    case 'use_font':
      return { ...pick(body, ['family', 'weights']), files: Array.isArray(body.files) ? body.files.length : undefined }
    case 'use_lib':
      return pick(body, ['name', 'version', 'dir'])
    case 'make_audio':
      return pick(body, ['ref', 'provider', 'bpm', 'seconds'])
    case 'deliver_assets':
      return pick(body, ['kind', 'file', 'poster', 'cues', 'listed', 'skipped', 'errors'])
    case 'render_stills':
      return pick(body, ['stills', 'sheet', 'shot'])
    case 'render_film':
      return pick(body, ['segments', 'reused', 'rendered', 'out'])
    case 'recall':
      return pick(body, ['events', 'chars'])
    default:
      return {}
  }
}

/**
 * read_file 折叠后留下的结构骨架:模型知道自己读过什么,才判断得出值不值得重读。
 * 只留符号名与规模,不留正文 —— 骨架进上下文,全文在对话分片。
 */
function skeletonOf(text: string): { lines: number; symbols: string[] } {
  const symbols: string[] = []
  const seen = new Set<string>()
  const add = (name: string): void => {
    if (name && !seen.has(name) && symbols.length < 40) {
      seen.add(name)
      symbols.push(name)
    }
  }
  // JS/TS:函数、类、顶层 const/let;CSS:选择器;HTML:id 与 data-shot
  for (const match of text.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) add(match[1]!)
  for (const match of text.matchAll(/(?:^|\n)\s*class\s+([A-Za-z_$][\w$]*)/g)) add(match[1]!)
  for (const match of text.matchAll(/(?:^|\n)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) add(match[1]!)
  for (const match of text.matchAll(/(?:^|\n)\s*([.#][A-Za-z_][\w-]*)\s*\{/g)) add(match[1]!)
  for (const match of text.matchAll(/\bid="([^"]+)"/g)) add(`#${match[1]!}`)
  for (const match of text.matchAll(/\bdata-shot="([^"]+)"/g)) add(`data-shot=${match[1]!}`)
  return { lines: text.split('\n').length, symbols }
}

/**
 * 一条被折叠的工具回执:留工具名、长度、事实摘要、正文开头与取回地址。
 * seq 必须带上:占位符说"全文在对话分片"却不给地址,模型只能靠猜工具名去 recall,取不回来就再调一次工具。
 * head 两条路径都要给:以前只有 JSON 解析失败才留开头,合法 JSON 走 digest 分支就没有,
 * 于是模型知道自己读过 assets/scenes.js 却不知道里面有什么,只能再 read_file 一遍。
 */
function foldTool(name: string, content: string, seq?: number): string {
  const note = foldNote(seq)
  const head = content.slice(0, FOLDED_HEAD_CHARS)
  let body: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(content) as unknown
    if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>
    else return JSON.stringify({ ok: true, tool: name, folded: true, ...(seq === undefined ? {} : { seq }), chars: content.length, head, note })
  } catch {
    return JSON.stringify({ ok: true, tool: name, folded: true, ...(seq === undefined ? {} : { seq }), chars: content.length, head, note })
  }
  const digest = digestOf(name, body)
  // read_file 的正文在 text 字段里:抽结构骨架,让模型不用重读就知道这个文件里有什么
  const skeleton = name === 'read_file' && typeof body.text === 'string' ? skeletonOf(body.text) : null
  return JSON.stringify({
    ok: body.ok !== false,
    ...(typeof body.error === 'string' ? { error: body.error } : {}),
    tool: name,
    folded: true,
    ...(seq === undefined ? {} : { seq }),
    chars: content.length,
    head,
    ...digest,
    ...(skeleton ? { lines: skeleton.lines, symbols: skeleton.symbols } : {}),
    note,
  })
}

function foldNote(seq?: number): string {
  const address = seq === undefined ? '用 recall 按工具名取回' : `用 recall(seq=${seq}) 取回`
  return `较早的回执已折叠,全文在对话分片:${address};要最新内容重新调用工具,不要凭记忆复述。`
}

/**
 * 收起过长的工具参数:保留键与形状,只把长字符串换成标记。
 * 不能把 arguments 整条换成 {}:模型会照着历史里的形状发空参数。
 * 人侧对话里的工具行也用它:给人看的是形状与长度,不是几千字正文。
 */
export function shrinkArgs(raw: string): string {
  if (raw.length <= 400) return raw
  try {
    const parsed = JSON.parse(raw) as unknown
    const walk = (value: unknown): unknown => {
      if (typeof value === 'string') return value.length > 200 ? `${value.slice(0, 120)}…(共 ${value.length} 字,全文在对话分片)` : value
      if (Array.isArray(value)) return value.slice(0, 20).map(walk)
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]))
      return value
    }
    return JSON.stringify(walk(parsed))
  } catch {
    return raw
  }
}

/** 工具调用 id → 它在分片里的 seq;给不出地址时返回 undefined */
export type SeqOf = (toolCallId: string) => number | undefined

const noSeq: SeqOf = () => undefined

/**
 * 一步的起点:一条带 tool_calls 的 assistant 消息。一步 = 它 + 它那批 tool 回执,
 * 是一个语义整体,不能从中间切开(切开会拆散调用与结果,或让参数被收短而回执还是全文)。
 * 注入的 user 提醒算进它前面那一步;纯文字的 assistant 收尾消息也算一步。
 */
function stepStarts(messages: LLMMessage[]): number[] {
  const starts: number[] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (message.role === 'assistant') starts.push(index)
  }
  return starts
}

/**
 * 工作集的起点:从最新一步往回累加整步,装到预算的 WORK_SET_RATIO 为止,步数在 [MIN, MAX] 之间。
 * 单位是步而不是消息条数:一步可能只有 1 次调用 700 字,也可能是 8 次调用 2 万字,
 * 按条数切(原来的 WORK_SET_MESSAGES = 12)在这两种情况下覆盖的步数差 10 倍,还会把一步切成两半。
 * 下限防「一步巨大时只留 1 步」,上限防「预算变大后工作集吃掉整个预算」。
 */
function workSetFrom(messages: LLMMessage[], budgetChars: number): number {
  const starts = stepStarts(messages)
  if (starts.length === 0) return 0
  const limit = budgetChars * WORK_SET_RATIO
  let from = starts[starts.length - 1]!
  let chars = 0
  let steps = 0
  for (let index = starts.length - 1; index >= 0; index--) {
    const start = starts[index]!
    const end = index + 1 < starts.length ? starts[index + 1]! : messages.length
    const stepChars = messageChars(messages.slice(start, end))
    // 已经装够且至少保底 MIN 步:停在这一步之前
    if (steps >= WORK_SET_MIN_STEPS && chars + stepChars > limit) break
    chars += stepChars
    steps++
    from = start
    if (steps >= WORK_SET_MAX_STEPS) break
  }
  return from
}

/** 折叠 keepFrom 之前的消息:之后的工作集保持完整,更早的 assistant 参数收短、工具回执留摘要。返回折叠了多少条 */
function fold(messages: LLMMessage[], seqOf: SeqOf, keepFrom: number): { messages: LLMMessage[]; folded: number } {
  const names = new Map<string, string>()
  let folded = 0
  const out = messages.map((message, index) => {
    if (message.role === 'assistant') {
      for (const call of message.tool_calls ?? []) names.set(call.id, call.function.name)
      if (index >= keepFrom || !message.tool_calls?.length) return message
      folded++
      return { ...message, tool_calls: message.tool_calls.map((call) => ({ ...call, function: { ...call.function, arguments: shrinkArgs(call.function.arguments) } })) }
    }
    if (message.role === 'tool' && index < keepFrom && typeof message.content === 'string' && message.content.length > 200) {
      folded++
      const id = message.tool_call_id ?? ''
      return { ...message, content: foldTool(names.get(id) ?? 'tool', message.content, seqOf(id)) }
    }
    return message
  })
  return { messages: out, folded }
}

/**
 * 工具回执必须紧跟在发起它的那条 assistant 消息之后,中间不能夹别的消息:
 * 模型接口见到「调用 → 别的消息 → 回执」会把整次请求拒掉(tool call result does not follow tool call)。
 * 图片消息、注入的提醒都可能落在一步的调用与回执之间(旧分片、异常中断留下的对话都是这样),
 * 这里把回执提到它那条 assistant 后面,其余消息保持原来的相对顺序;同一个调用只认第一条回执。
 */
export function alignToolResults(messages: LLMMessage[]): LLMMessage[] {
  const out: LLMMessage[] = []
  const taken = new Set<number>()
  const answered = new Set<string>()
  for (let index = 0; index < messages.length; index++) {
    if (taken.has(index)) continue
    const message = messages[index]!
    out.push(message)
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue
    const ids = new Set(message.tool_calls.map((call) => call.id))
    for (let next = index + 1; next < messages.length; next++) {
      if (taken.has(next)) continue
      const candidate = messages[next]!
      if (candidate.role !== 'tool' || candidate.tool_call_id === undefined || !ids.has(candidate.tool_call_id)) continue
      taken.add(next)
      if (answered.has(candidate.tool_call_id)) continue
      answered.add(candidate.tool_call_id)
      out.push(candidate)
    }
  }
  return out
}

/** 丢掉中间的消息后,工具调用与结果必须成对:没有结果的调用摘掉,没有调用的结果丢掉 */
function repair(view: LLMMessage[]): LLMMessage[] {
  // 先把回执对齐到发起它的 assistant 后面,再配对:夹在中间的消息会让整次请求被接口拒掉
  const aligned = alignToolResults(view)
  const called = new Set<string>()
  const answered = new Set<string>()
  for (const message of aligned) {
    if (message.role === 'assistant') for (const call of message.tool_calls ?? []) called.add(call.id)
    if (message.role === 'tool' && message.tool_call_id) answered.add(message.tool_call_id)
  }
  return aligned.flatMap((message) => {
    if (message.role === 'tool' && message.tool_call_id && !called.has(message.tool_call_id)) return []
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const kept = message.tool_calls.filter((call) => answered.has(call.id))
      if (kept.length === message.tool_calls.length) return [message]
      return [{ ...message, content: message.content ?? '', ...(kept.length > 0 ? { tool_calls: kept } : { tool_calls: undefined }) }]
    }
    return [message]
  })
}

/**
 * 还超预算就从中间整段丢:首条用户消息(目标)与最近的工作集永远留着。返回丢了多少条。
 * 保留的尾巴按步切(workSetFrom),不是按条数:按条数切会把一次调用和它的回执拆到两边。
 */
function fit(view: LLMMessage[], budgetChars: number): { messages: LLMMessage[]; dropped: number } {
  let out = view
  let dropped = 0
  while (messageChars(out) > budgetChars) {
    const pinIndex = Math.max(0, out.findIndex((message) => message.role === 'user'))
    const keepFrom = Math.max(pinIndex + 1, workSetFrom(out, budgetChars))
    const head = out.slice(0, pinIndex + 1)
    const middle = out.slice(pinIndex + 1, keepFrom)
    const tail = out.slice(keepFrom)
    // 只剩目标与工作集了:再丢就要动事实,宁可超预算
    if (middle.length === 0) break
    const drop = Math.max(1, Math.ceil(middle.length / 2))
    const next = repair([...head, ...middle.slice(drop), ...tail])
    dropped += Math.max(0, out.length - next.length)
    out = next
  }
  return { messages: out, dropped }
}

export interface ContextStats {
  /** 这次发给模型的视图有多少字符 */
  chars: number
  /** 视图里有多少条消息 */
  messages: number
  /** 折叠了多少条更早的消息 */
  folded: number
  /** 整段丢掉了多少条 */
  dropped: number
  /** 首条用户消息(目标)还在不在 */
  pinned: boolean
  /** 这次请求估算多少 token:视图 + 固定开销,按当前系数换算 */
  tokens: number
}

/**
 * 发给模型的消息与这次视图的规模。不改传入的数组。
 * seqOf 给出工具调用 id 在分片里的序号:折叠占位符靠它给出"全文在哪"的地址。
 * overheadChars 是系统提示与工具定义的字符数:它们每一步都在请求里,必须先从预算里扣掉,
 * 不然对话视图看着没超,整次请求早就超了。
 */
export function contextViewWithStats(
  messages: LLMMessage[],
  workspace: FilmWorkspace,
  seqOf: SeqOf = noSeq,
  overheadChars = 0,
  foldState?: FoldState,
): { messages: LLMMessage[]; stats: ContextStats } {
  // 恢复出来的对话里可能带着上一步合成的状态消息:先去掉再按现状重新合成,不然会越叠越多
  const base = stripStateMessages(messages)
  // 状态索引不再截断,它占的位置要先把预算扣掉:不然不截断的索引会把整份视图顶出硬上限
  const state = stateIndex(workspace)
  // 门禁状态也放末尾:它每一步都在变,写进系统提示会让整段前缀缓存失效
  const mode = modeOf(workspace)
  const script = scriptStatus(workspace, mode)
  const look = lookStatus(workspace, mode)
  const gate = gateStatus({ treatment: workspace.approved('treatment'), script: script.mode === 'script' ? script.approved : null, look: look.approved, sample: workspace.approved('sample') }, mode)
  // 今天是哪天也放末尾:模型没有时钟,写「截至某天」只能凭印象猜年份。日期每天变,同样不能进前缀缓存
  const tail = [`今天 ${localToday()}(写「截至某天」就用它,不要凭印象写年份)`, state, gate].filter(Boolean).join('\n\n')
  const stateMessage = tail ? { role: 'user' as const, content: `${STATE_HEAD}\n${tail}\n${STATE_TAIL}` } : null
  const stateChars = stateMessage ? JSON.stringify(stateMessage).length : 0
  const budget = Math.max(MIN_VIEW_CHARS, CONTEXT_BUDGET_TOKENS * currentCharsPerToken() - overheadChars - stateChars)
  const over = messageChars(base) > budget * FOLD_AT_RATIO
  let folded = { messages: base, folded: 0 }
  if (over) {
    // 切点落在步的边界上(安全切点):不会把一次调用和它的结果拆到两边
    const natural = workSetFrom(base, budget)
    let boundary = natural
    if (foldState?.boundary !== undefined && natural > foldState.boundary - FOLD_BATCH_STEPS) {
      // 还不到下一批:沿用旧边界,这一批新消息先不折——前缀逐字节不变,缓存才命中
      const sticky = fold(base, seqOf, foldState.boundary)
      // 折得少视图就大:顶到硬预算就退回自然边界,宁可多折一次也不让 fit 去整段丢消息
      if (messageChars(sticky.messages) <= budget) boundary = foldState.boundary
    }
    if (foldState) foldState.boundary = boundary
    folded = fold(base, seqOf, boundary)
  } else if (foldState) {
    foldState.boundary = undefined
  }
  // 调用与回执必须成对:不管这次有没有超预算,发给模型的视图都要先修一遍(旧投影、异常中断的对话都可能缺一半)
  const fitted = fit(repair(folded.messages), budget)
  const view = stateMessage ? [...fitted.messages, stateMessage] : fitted.messages
  const chars = messageChars(view)
  return {
    messages: view,
    stats: {
      chars,
      messages: view.length,
      folded: folded.folded,
      dropped: fitted.dropped,
      pinned: view[0]?.role === 'user',
      tokens: Math.round((chars + overheadChars) / currentCharsPerToken()),
    },
  }
}

/** 发给模型的消息:三层视图 + 末尾状态索引 */
export function contextView(messages: LLMMessage[], workspace: FilmWorkspace, seqOf: SeqOf = noSeq, overheadChars = 0, foldState?: FoldState): LLMMessage[] {
  return contextViewWithStats(messages, workspace, seqOf, overheadChars, foldState).messages
}

const STATE_HEAD = '【当前状态】'
const STATE_TAIL = '【当前状态完】'

/** 状态索引是每一步按现状合成的,不是对话的一部分:恢复与再合成时都要能认出它 */
export function isStateMessage(message: LLMMessage): boolean {
  return message.role === 'user' && typeof message.content === 'string' && message.content.startsWith(STATE_HEAD) && message.content.trimEnd().endsWith(STATE_TAIL)
}

export function stripStateMessages(messages: LLMMessage[]): LLMMessage[] {
  const kept = messages.filter((message) => !isStateMessage(message))
  return kept.length === messages.length ? messages : kept
}

function filmStats(film: FilmDoc | null): { clips: number; seconds: number | null } | null {
  if (!film || !Array.isArray(film.tracks)) return null
  return {
    clips: film.tracks.reduce((sum, track) => sum + track.clips.length, 0),
    seconds: filmDuration(film),
  }
}

const MAX_LISTED_FILES = 60
/** 换出后正文预览留多少字:够模型判断"这里有没有我要的东西",不够它当成全文用 */
const SWAP_PREVIEW_CHARS = 4_000

/**
 * 可重取的只读结果超限时换出:留结构化预览 + 能照抄的重调地址,不是把 JSON 从中间截断。
 * 截断会把结构切碎(半个数组、半个对象),模型既不知道拿到了什么也不知道怎么补;
 * 换出保留全部小字段(路径、偏移、总长),只把正文换成预览,并给出下一次调用的确切参数。
 *
 * 只换出"重调一次就能拿回"的结果:read_file / list_files / read_reference。
 * 有副作用的生成结果(配音、配乐、渲染)不进换出:重调要花钱,只留事实摘要。
 * 返回 null 表示这个工具没有可换出的正文,交给调用方按通用规则处理。
 */
function swapOut(name: string, body: Record<string, unknown>): Record<string, unknown> | null {
  if (name === 'read_file' && typeof body.text === 'string') {
    const text = body.text
    const { text: _text, ...rest } = body
    const skeleton = skeletonOf(text)
    const file = typeof body.file === 'string' ? body.file : ''
    const film = typeof body.film === 'string' ? `, film=${JSON.stringify(body.film)}` : ''
    // 这次读到哪就到哪:下一次从读到的末尾接着读,而不是又从头读一遍
    const readTo = (typeof body.offset === 'number' ? body.offset : 0) + text.length
    const total = typeof body.total === 'number' ? body.total : text.length
    const more = readTo < total ? `要接着读用 read_file(file=${JSON.stringify(file)}${film}, offset=${readTo});` : '这份文件已经读到末尾,没有更多;'
    return {
      ...rest,
      ok: body.ok !== false,
      swapped: true,
      totalChars: text.length,
      lines: skeleton.lines,
      symbols: skeleton.symbols,
      preview: text.slice(0, SWAP_PREVIEW_CHARS),
      note: `正文共 ${text.length} 字,只留了开头 ${SWAP_PREVIEW_CHARS} 字与结构骨架(${skeleton.symbols.length} 个符号名)。${more}要这一段原文用 recall。`,
    }
  }
  if (name === 'list_files' && Array.isArray(body.files)) {
    const files = body.files as string[]
    const { files: _files, ...rest } = body
    const filters = [typeof body.path === 'string' ? `path=${JSON.stringify(body.path)}` : '', typeof body.query === 'string' ? `query=${JSON.stringify(body.query)}` : ''].filter(Boolean).join(', ')
    return {
      ...rest,
      ok: body.ok !== false,
      swapped: true,
      fileCount: files.length,
      preview: files.slice(0, MAX_LISTED_FILES),
      note: `匹配 ${files.length} 个文件,只列了前 ${Math.min(files.length, MAX_LISTED_FILES)} 个。要看全用 list_files(${filters ? `${filters}, ` : ''}limit=${Math.min(files.length, 5_000)});要看某一个文件的内容直接 read_file 它。`,
    }
  }
  if (name === 'read_reference' && typeof body.text === 'string') {
    const text = body.text
    const { text: _text, ...rest } = body
    const ref = typeof body.id === 'string' ? body.id : ''
    const file = typeof body.file === 'string' ? `, file=${JSON.stringify(body.file)}` : ''
    return {
      ...rest,
      ok: body.ok !== false,
      swapped: true,
      totalChars: text.length,
      preview: text.slice(0, SWAP_PREVIEW_CHARS),
      note: `这份参考共 ${text.length} 字,只留了开头 ${SWAP_PREVIEW_CHARS} 字。要更多用 read_reference(ref=${JSON.stringify(ref)}${file}, maxChars=更大的数);要这一段原文用 recall。`,
    }
  }
  return null
}

/** 进对话的回执。完整 JSON 由调用方另行写入 trace。 */
export function projectForModel(name: string, result: unknown, images: string[]): ModelProjection {
  const body = result && typeof result === 'object' ? (result as Record<string, unknown>) : { ok: false, error: String(result) }
  if (name === 'get_workspace') {
    const stats = filmStats((body.film as FilmDoc | null) ?? null)
    const issues = Array.isArray(body.issues) ? body.issues : []
    const files = Array.isArray(body.files) ? body.files : []
    const credits = Array.isArray(body.credits) ? body.credits : []
    const { film: _film, issues: _issues, files: _files, credits: _credits, ...rest } = body
    return {
      content: JSON.stringify({
        ...rest,
        // 工具现在只回剪辑单摘要(没有 tracks 数组):原样带上;还带整份剪辑单的旧回执照旧算成统计
        ...(stats ? { film: { clips: stats.clips, seconds: stats.seconds, issues: issues.length } } : body.film ? { film: body.film } : {}),
        ...(issues.length > 0 ? { issues: issues.slice(0, 8) } : {}),
        // 文件名要留:没有清单就只能靠猜路径。全文用 list_files 查
        files: files.slice(0, MAX_LISTED_FILES),
        fileCount: files.length,
        creditCount: credits.length,
        note: [typeof body.note === 'string' ? body.note : '', '这是摘要。要看剪辑单或某一页用 read_file,要看事实用 read_research,要看完整文件清单用 list_files。'].filter(Boolean).join(' '),
      }),
      images: [],
    }
  }
  if (name === 'review_film') {
    const report = body.report as { duration?: number; loudness?: number | null; findings?: Array<{ level?: string; message?: string }> } | undefined
    const findings = report?.findings ?? []
    const critique = body.critique as { verdict?: string; summary?: string; issues?: unknown[] } | null
    // 按严重程度排:error 全部保留,warning 次之,info 最后。原来按生成顺序截前 20 条,
    // 而音轨和谐(人声/配乐/音效)的结论是 push 在黑帧、静止之后的——片子一长就被截掉,模型只看到黑帧。
    const rank = (level?: string): number => (level === 'error' ? 0 : level === 'warning' ? 1 : 2)
    const ordered = [...findings].sort((a, b) => rank(a.level) - rank(b.level))
    // 同是 warning 时,黑帧/静止这类"每段一条"的重复项会把声音结论挤掉:它们按区间各报一条,
    // 几十条都是同一件事。声音结论只有几条,却正是没人看的那一维——所以先按类别各留代表,再补足。
    const soundPattern = /人声|配乐|旁白|音效|响度|峰值/
    const sound = ordered.filter((finding) => soundPattern.test(finding.message ?? ''))
    const rest = ordered.filter((finding) => !soundPattern.test(finding.message ?? ''))
    const room = Math.max(20, ordered.filter((finding) => finding.level === 'error').length) - sound.length
    const shown = [...sound, ...rest.slice(0, Math.max(0, room))].sort((a, b) => rank(a.level) - rank(b.level))
    const tracks = body.tracks as { voice?: number | null; music?: number | null; voiceOverMusic?: number | null; voiceOverMusicInSpeech?: number | null } | null | undefined
    return {
      content: JSON.stringify({
        ok: body.ok,
        // 失败回执(成片还没渲、渲染失败后拒审旧片等)的 error / code / retry_hint 必须原样带回来:
        // 只留 ok:false 会让模型只剩一句无关的联系表提示,看不出为什么被拒
        ...(typeof body.error === 'string' ? { error: body.error } : {}),
        ...(typeof body.code === 'string' ? { code: body.code } : {}),
        ...(typeof body.details === 'string' ? { details: body.details } : {}),
        ...(typeof body.retry_hint === 'string' ? { retry_hint: body.retry_hint } : {}),
        ...(Array.isArray(body.issues) ? { issues: body.issues.slice(0, 8) } : {}),
        sheet: body.sheet,
        rounds: body.rounds,
        maxRounds: body.maxRounds,
        ...(typeof report?.duration === 'number' ? { duration: report.duration } : {}),
        ...(report && 'loudness' in report ? { loudness: report.loudness } : {}),
        // 音轨结论单独带上:它是声音这一维唯一能信的数字,不能被画面类的警告挤掉
        ...(tracks ? { tracks: { voice: tracks.voice ?? null, music: tracks.music ?? null, voiceOverMusic: tracks.voiceOverMusic ?? null, voiceOverMusicInSpeech: tracks.voiceOverMusicInSpeech ?? null } } : {}),
        findings: shown.map((finding) => ({ level: finding.level, message: finding.message })),
        findingCount: findings.length,
        findingCounts: {
          error: findings.filter((finding) => finding.level === 'error').length,
          warning: findings.filter((finding) => finding.level === 'warning').length,
          info: findings.filter((finding) => finding.level === 'info').length,
        },
        ...(shown.length < findings.length ? { omitted: findings.length - shown.length, omittedNote: `还有 ${findings.length - shown.length} 条没列出来(按严重程度排,error 全部保留);要看全量用 recall 取回这一条回执` } : {}),
        // 哪些镜头有原尺寸单帧:审片说「看不清」时,模型要能分清是没抽到还是真的看不清
        ...(Array.isArray(body.stillShots) ? { stillShots: body.stillShots } : {}),
        // 覆盖过的阈值:回执里看得见,交付说明里才写得出来
        ...(body.limits && typeof body.limits === 'object' ? { limits: body.limits } : {}),
        ...(critique ? { critique: { verdict: critique.verdict, summary: critique.summary, issues: (critique.issues ?? []).slice(0, 20) } } : {}),
        ...(body.critiqueError ? { critiqueError: body.critiqueError } : {}),
        note: [typeof body.note === 'string' ? body.note : '', body.ok === false ? '' : '联系表不贴回对话。要看某一镜用 render_stills。'].filter(Boolean).join(' '),
      }),
      images: [],
    }
  }
  const text = JSON.stringify(body)
  // 上限按 token 算:回执是中文+JSON 混排,按字符定会把真实占用低估两三倍
  const limit = Math.round(TOOL_RESULT_LIMIT_TOKENS * currentCharsPerToken())
  if (text.length <= limit) return { content: text, images }
  // 可重取的只读结果:换出成结构化预览 + 重调地址(在进对话之前换,不是溢出后截断)
  const swapped = swapOut(name, body)
  if (swapped) return { content: JSON.stringify(swapped), images }
  // 其余超限:截断保留开头。整条丢掉等于这次调用白做,模型只能重试
  const head = text.slice(0, Math.max(1_000, limit - 2_000))
  return {
    content: JSON.stringify({
      ok: body.ok !== false,
      ...(typeof body.error === 'string' ? { error: body.error } : {}),
      truncated: true,
      totalChars: text.length,
      head,
      note: `回执共 ${text.length} 字,只留了开头 ${head.length} 字。全文在对话分片:用 recall 取回,或用 read_file 的 offset 接着读。`,
    }),
    images,
  }
}

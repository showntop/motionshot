// @motionshot/agent — 文案与分镜的片子级状态:模式、逐拍内容、确认指纹、人工锁与批注。
// 文件与内容归 protocol 的解析器管;这里只管「这部片子现在走到哪一步」:
//   执行文档  script.md(文案驱动)或 storyboard.md(画面驱动)
//   .state/script.json        用户手改过的拍(锁):agent 的 patch_script 不覆盖,批注放行
//   .state/script-agent.json  agent 这一轮改拍之前的样子:工作台可以逐拍退回
//   .state/notes.json         工作台上的文案批注:待处理、已发出、已处理(改了 / 没改及理由)
import { existsSync, readFileSync } from 'node:fs'
import { SCRIPT_FILE, beatHash, fingerprintBeats, parseScriptDoc, readFilmMeta, scriptBeatHash, scriptFingerprintBeats, scriptFileOf, type Beat, type FilmMode, type ScriptDoc } from '@motionshot/protocol'
import type { FilmWorkspace } from './film-workspace.js'

export const SCRIPT_STATE_FILE = 'script.json'
export const SCRIPT_AGENT_FILE = 'script-agent.json'
export const NOTES_FILE = 'notes.json'

export interface ScriptNote {
  id: string
  /** 批注落在哪一拍 */
  beat: string
  /** 划词选中的原文;整拍批注时为空 */
  quote: string
  note: string
  at: string
  status: 'open' | 'sent' | 'resolved'
  /** 已处理:改了(linked 是回应它的改动拍)或没改(reply 写理由) */
  outcome?: 'changed' | 'kept'
  reply?: string
  linked?: string[]
  round?: number
}

interface NotesFile {
  items: ScriptNote[]
}

/** agent 这一轮改拍之前的样子:逐拍退回用。null 表示这一拍是这一轮新加的 */
export interface AgentBefore {
  round: string
  at: string
  beats: Record<string, Beat | null>
}

interface AgentStateFile {
  before?: AgentBefore
}

export interface ScriptApproval {
  at: string
  /** 拍 id → 内容指纹 */
  beats: Record<string, string>
  /** narration:指纹只算口播/秒数/标题;缺省是早期按整拍算的旧记录 */
  basis?: 'narration'
  summary?: string
}

/** 分镜与关键帧确认:同时绑定当时的逐拍文档与每个镜头的关键帧 */
export interface LookApproval {
  at: string
  mode: FilmMode
  file: string
  /** 拍 id → 内容指纹 */
  beats: Record<string, string>
  /** 镜头 id → 关键帧图相对路径列表(没有就是空数组) */
  stills: Record<string, string[]>
}

export interface LookStatus {
  mode: FilmMode
  file: string
  /** 当前已有若干拍的关键帧 */
  stills: Record<string, string[]>
  /** 当前拍里还没有关键帧的镜头 id */
  missingStills: string[]
  approved: boolean
  stale: boolean
  approvedAt: string | null
  /** 确认之后文本改过的拍(含新加的) */
  changed: string[]
  /** 确认之后删掉的拍 */
  removed: string[]
  /** 确认之后关键帧变过(含新增、缺失)的拍 */
  changedStills: string[]
  approval: LookApproval | null
}

export interface ScriptDocView {
  /** script.md 或 storyboard.md */
  file: string
  exists: boolean
  doc: ScriptDoc
}

export interface ScriptStatus {
  mode: FilmMode
  file: string
  exists: boolean
  beats: Beat[]
  totalSeconds: number
  /** 文案已确认且确认之后没有改动 */
  approved: boolean
  /** 确认过,但之后改过(新增、改动或删了拍) */
  stale: boolean
  approvedAt: string | null
  /** 确认之后改动过的拍(含新加的) */
  changed: string[]
  /** 确认之后删掉的拍 */
  removed: string[]
  approval: ScriptApproval | null
}

/** 片子的叙事模式:缺省按画面驱动;有 script.md 而还没写 mode 时按文案驱动 */
export function modeOf(workspace: FilmWorkspace): FilmMode {
  const meta = readFilmMeta(workspace.home)
  if (meta.mode === 'script' || meta.mode === 'visual') return meta.mode
  return existsSync(workspace.path(SCRIPT_FILE)) ? 'script' : 'visual'
}

export function scriptFileFor(mode: FilmMode): string {
  return scriptFileOf(mode)
}

/** 读这部片子的执行文档(文案驱动是 script.md,画面驱动是 storyboard.md) */
export function readScriptDoc(workspace: FilmWorkspace, mode: FilmMode = modeOf(workspace)): ScriptDocView {
  const file = scriptFileFor(mode)
  let source: string | null = null
  try {
    if (existsSync(workspace.path(file))) source = readFileSync(workspace.path(file), 'utf8')
  } catch {
    source = null
  }
  if (source === null) return { file, exists: false, doc: { preamble: '', beats: [] } }
  return { file, exists: true, doc: parseScriptDoc(source) }
}

/** 确认记录:门禁 script 的 decision 里存的是确认那一刻各拍的指纹 */
export function scriptApproval(workspace: FilmWorkspace): ScriptApproval | null {
  const row = workspace.record.checkpoints().find((item) => item.stage === 'script' && item.approved)
  if (!row) return null
  const raw = row.decision as Partial<ScriptApproval> | null | undefined
  if (!raw || typeof raw.at !== 'string' || !raw.beats || typeof raw.beats !== 'object' || Array.isArray(raw.beats)) return null
  const beats: Record<string, string> = {}
  for (const [id, hash] of Object.entries(raw.beats)) if (typeof hash === 'string') beats[id] = hash
  const basis = raw.basis === 'narration' ? 'narration' as const : undefined
  return { at: raw.at, beats, ...(basis ? { basis } : {}), ...(row.summary ? { summary: row.summary } : {}) }
}

/** 审批时写进库里的决定:确认那一刻各拍的文案指纹(只算口播/秒数/标题) */
export function approvalDecisionOf(beats: Beat[]): ScriptApproval {
  return { at: new Date().toISOString(), basis: 'narration', beats: scriptFingerprintBeats(beats) }
}

/** 分镜与关键帧确认记录:必须同时带逐拍文档指纹与每个镜头的关键帧 */
export function lookApproval(workspace: FilmWorkspace): LookApproval | null {
  const row = workspace.record.checkpoints().find((item) => item.stage === 'look' && item.approved)
  if (!row) return null
  const raw = row.decision as Partial<LookApproval> | null | undefined
  if (!raw || typeof raw.at !== 'string' || (raw.mode !== 'script' && raw.mode !== 'visual') || typeof raw.file !== 'string') return null
  if (!raw.beats || typeof raw.beats !== 'object' || Array.isArray(raw.beats)) return null
  if (!raw.stills || typeof raw.stills !== 'object' || Array.isArray(raw.stills)) return null
  const beats: Record<string, string> = {}
  for (const [id, hash] of Object.entries(raw.beats)) if (typeof hash === 'string') beats[id] = hash
  const stills: Record<string, string[]> = {}
  for (const [id, list] of Object.entries(raw.stills)) {
    if (!Array.isArray(list)) continue
    stills[id] = list.filter((ref): ref is string => typeof ref === 'string' && ref.length > 0)
  }
  return { at: raw.at, mode: raw.mode, file: raw.file, beats, stills }
}

/** 确认那一刻的指纹:当前逐拍文档 + 当前每个镜头的关键帧 */
export function lookDecisionOf(workspace: FilmWorkspace): LookApproval {
  const mode = modeOf(workspace)
  const view = readScriptDoc(workspace, mode)
  const attached = workspace.stillsByShot()
  const stills: Record<string, string[]> = {}
  for (const beat of view.doc.beats) stills[beat.id] = [...(attached[beat.id] ?? [])]
  return {
    at: new Date().toISOString(),
    mode,
    file: view.file,
    beats: fingerprintBeats(view.doc.beats),
    stills,
  }
}

/**
 * 分镜与关键帧现在的状态:确认时绑定了文档与关键帧,
 * 之后改哪一拍、换/缺哪一镜的关键帧,都只让变过的地方过期。
 */
/** 两组关键帧是不是同一份(顺序也算) */
function sameStills(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((ref, index) => ref === right[index])
}

export function lookStatus(workspace: FilmWorkspace, mode: FilmMode = modeOf(workspace)): LookStatus {
  const view = readScriptDoc(workspace, mode)
  const beats = view.doc.beats
  const attached = workspace.stillsByShot()
  const stills: Record<string, string[]> = {}
  for (const beat of beats) stills[beat.id] = attached[beat.id] ?? []
  const missingStills = beats.filter((beat) => !stills[beat.id]?.length).map((beat) => beat.id)
  const approval = lookApproval(workspace)
  if (!approval) {
    return { mode, file: view.file, stills, missingStills, approved: false, stale: false, approvedAt: null, changed: [], removed: [], changedStills: [], approval: null }
  }
  const changed: string[] = []
  const removed: string[] = []
  const changedStills: string[] = []
  const currentIds = new Set(beats.map((beat) => beat.id))
  for (const beat of beats) {
    const hash = beatHash(beat)
    if (!(beat.id in approval.beats) || approval.beats[beat.id] !== hash) changed.push(beat.id)
    if (!sameStills(approval.stills[beat.id] ?? [], stills[beat.id] ?? [])) changedStills.push(beat.id)
  }
  for (const id of Object.keys(approval.beats)) if (!currentIds.has(id)) removed.push(id)
  // 删掉的拍不再算关键帧变化;缺关键帧或模式/文档文件换掉都让确认失效
  const swapped = approval.mode !== mode || approval.file !== view.file
  const stale = swapped || changed.length > 0 || removed.length > 0 || changedStills.length > 0 || missingStills.length > 0
  return {
    mode,
    file: view.file,
    stills,
    missingStills,
    approved: !stale,
    stale,
    approvedAt: approval.at,
    changed: swapped ? beats.map((beat) => beat.id) : changed,
    removed,
    changedStills: swapped ? beats.map((beat) => beat.id) : changedStills,
    approval,
  }
}

/** 画面的门禁:分镜与关键帧确认过,且确认之后文档与关键帧都没变过 */
export function lookApproved(workspace: FilmWorkspace): boolean {
  return lookStatus(workspace).approved
}

/** 文案现在的状态:有没有写、批没批、批过之后哪些拍又改过 */
export function scriptStatus(workspace: FilmWorkspace, mode: FilmMode = modeOf(workspace)): ScriptStatus {
  const view = readScriptDoc(workspace, mode)
  const beats = view.doc.beats
  const approval = scriptApproval(workspace)
  const totalSeconds = Math.round(beats.reduce((sum, beat) => sum + (beat.seconds ?? 0), 0) * 10) / 10
  if (!approval) {
    return { mode, file: view.file, exists: view.exists, beats, totalSeconds, approved: false, stale: false, approvedAt: null, changed: [], removed: [], approval: null }
  }
  const changed: string[] = []
  const current = new Set<string>()
  for (const beat of beats) {
    current.add(beat.id)
    const hash = approval.basis === 'narration' ? scriptBeatHash(beat) : beatHash(beat)
    if (!(beat.id in approval.beats) || approval.beats[beat.id] !== hash) changed.push(beat.id)
  }
  const removed = Object.keys(approval.beats).filter((id) => !current.has(id))
  const stale = changed.length > 0 || removed.length > 0
  return { mode, file: view.file, exists: view.exists, beats, totalSeconds, approved: !stale, stale, approvedAt: approval.at, changed, removed, approval }
}

/** 用户手改过的拍:agent 的 patch_script 不能动,除非这一拍上有人写了批注 */
export function readScriptLocks(workspace: FilmWorkspace): string[] {
  const raw = workspace.readJson<{ locks?: unknown }>(SCRIPT_STATE_FILE, {})
  return Array.isArray(raw.locks) ? raw.locks.filter((item): item is string => typeof item === 'string') : []
}

export function readScriptNotes(workspace: FilmWorkspace): ScriptNote[] {
  const raw = workspace.readJson<NotesFile>(NOTES_FILE, { items: [] })
  return Array.isArray(raw.items) ? raw.items.filter((item) => item && typeof item.id === 'string' && typeof item.beat === 'string') : []
}

export function writeScriptNotes(workspace: FilmWorkspace, notes: ScriptNote[]): void {
  workspace.writeJson(NOTES_FILE, { items: notes })
}

export function readAgentBefore(workspace: FilmWorkspace): AgentBefore | null {
  const raw = workspace.readJson<AgentStateFile>(SCRIPT_AGENT_FILE, {})
  const before = raw.before
  if (!before || typeof before.round !== 'string' || !before.beats || typeof before.beats !== 'object') return null
  return before
}

/**
 * 在 agent 第一次动某一拍之前记下它原来的样子(同一轮里只记第一次)。
 * 记不进时不影响改拍本身:逐拍退回是锦上添花,整轮撤销另有变更集。
 */
export function rememberAgentBefore(workspace: FilmWorkspace, round: string, entries: Array<{ id: string; before: Beat | null }>): void {
  const existing = readAgentBefore(workspace)
  const current: AgentBefore = existing && existing.round === round ? { ...existing, beats: { ...existing.beats } } : { round, at: new Date().toISOString(), beats: {} }
  let touched = false
  for (const entry of entries) {
    if (entry.id in current.beats) continue
    current.beats[entry.id] = entry.before
    touched = true
  }
  if (touched) workspace.writeJson(SCRIPT_AGENT_FILE, { before: current })
}

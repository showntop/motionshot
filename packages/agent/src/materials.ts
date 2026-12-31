// @motionshot/agent — 用户附件:统一落 assets/,清单记用途。
//
// 附件是用户给这一部的输入,不是某一轮改出来的内容:落盘不进变更集,撤销一轮不动它。
// 用途(素材 / 参考)由模型在真正决定的那一刻写;没写就是 undecided——检查会报出来,不会静默过去。
// 放在哪不由用途决定:参考与素材都在 assets/ 里,规则按清单里的 usage 执行。
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { STATE_DIR, readProject, type Issue } from '@motionshot/protocol'
import { ffmpegPath, probe } from '@motionshot/review'
import type { FilmWorkspace } from './film-workspace.js'

export const MATERIALS_STATE = 'materials.json'
const VIDEO_READS_STATE = 'video-reads.json'
export const READ_VIDEO_LIMIT = 6
/** 一个附件的最大体积 */
const MAX_BYTES = 80 * 1024 * 1024
/** 一条消息最多附几个文件 */
export const MAX_ATTACHMENTS = 10

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov'])
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg'])
const VIEWS_DIR = `${STATE_DIR}/views`
const FRAMES_DIR = `${STATE_DIR}/views/frames`
const STAGED_DIR = `${STATE_DIR}/cache/staged`

export type MaterialUsage = 'undecided' | 'material' | 'reference'
export type MaterialKind = 'image' | 'video' | 'audio'
/** 谁定的用途:模型自己判断、用户明确说过、托管替用户决定;没定就是 null */
export type DecidedBy = 'model' | 'user' | 'auto' | null

export interface MaterialItem {
  /** 片子内路径:assets/<可读名>.<ext> */
  file: string
  sha256: string
  /** 用户给时的文件名 */
  name: string
  kind: MaterialKind
  width?: number
  height?: number
  duration?: number
  usage: MaterialUsage
  decidedBy: DecidedBy
  /** 定成参考、或决定不用时的原因 */
  reason: string | null
  at: string
}

export interface MaterialsManifest {
  items: MaterialItem[]
}

export interface StoredAttachment {
  kind: MaterialKind
  name: string
  file: string
  abs: string
  /** 给模型看的缩图(图片才有);视频看画面用 list_materials(ts=...),音频没有 */
  view: string | null
  item: MaterialItem
}

function isItem(value: unknown): value is MaterialItem {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return typeof item.file === 'string' && typeof item.sha256 === 'string' && typeof item.name === 'string'
}

export function readMaterials(workspace: FilmWorkspace): MaterialsManifest {
  const raw = workspace.readJson<MaterialsManifest>(MATERIALS_STATE, { items: [] })
  const items = Array.isArray(raw?.items) ? raw.items.filter(isItem) : []
  return { items }
}

/** 清单是用户输入的登记,不是某一轮的产物:不记变更集 */
export function writeMaterials(workspace: FilmWorkspace, manifest: MaterialsManifest): void {
  workspace.writeHumanState(MATERIALS_STATE, manifest)
}

/** 片段 src 或页面里的路径 → 片子根下的相对路径(去掉 #t= 与 ../) */
export function normalizeSrc(src: string): string {
  const clean = (src.split('#')[0] ?? src).split('?')[0] ?? src
  const parts: string[] = []
  for (const part of clean.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return parts.join('/')
}

/** 这个文件是用户附件吗;是就回清单里的那一条 */
export function materialOf(workspace: FilmWorkspace, file: string): MaterialItem | null {
  const clean = normalizeSrc(file)
  return readMaterials(workspace).items.find((item) => item.file === clean) ?? null
}

/** 这个文件是用户附件吗;是就回它的用途,不是回 null */
export function usageOf(workspace: FilmWorkspace, file: string): MaterialUsage | null {
  return materialOf(workspace, file)?.usage ?? null
}

function extensionOf(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? ''
  const ext = base.slice(base.lastIndexOf('.') + 1).toLowerCase()
  return ext === 'jpeg' ? 'jpg' : ext
}

function kindOf(ext: string): MaterialKind | null {
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  if (AUDIO_EXT.has(ext)) return 'audio'
  return null
}

/** 附件的可读文件名:小写、连字符,不带路径 */
function slugStem(name: string, ext: string): string {
  const base = name.split(/[/\\]/).pop() ?? 'file'
  const stem = base.toLowerCase().endsWith(`.${ext}`) ? base.slice(0, -(ext.length + 1)) : base
  const slug = stem.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
  return slug || 'file'
}

function runFfmpeg(args: string[], signal?: AbortSignal, label = '处理附件'): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString()
    })
    const stop = (): void => {
      child.kill('SIGKILL')
    }
    signal?.addEventListener('abort', stop, { once: true })
    child.once('error', (error) => {
      signal?.removeEventListener('abort', stop)
      reject(error)
    })
    child.once('close', (code) => {
      signal?.removeEventListener('abort', stop)
      if (code === 0) resolve()
      else reject(new Error(`${label}失败:${err.slice(-300)}`))
    })
  })
}

/** 图片附件给模型看的缩图:长边不超过 1280,和原图分开存,不会漏进片子 */
async function makeView(workspace: FilmWorkspace, stagedRel: string, sha256: string): Promise<string> {
  const rel = `${VIEWS_DIR}/${sha256}.jpg`
  const abs = workspace.path(rel)
  if (existsSync(abs)) return rel
  mkdirSync(dirname(abs), { recursive: true })
  await runFfmpeg(['-v', 'error', '-y', '-i', workspace.path(stagedRel), '-frames:v', '1', '-vf', 'scale=min(1280\\,iw):-2', '-q:v', '5', abs], undefined, '处理附件缩图')
  return rel
}

interface Staged {
  input: { name: string; data: Buffer }
  sha256: string
  ext: string
  kind: MaterialKind
  stagedRel: string
  width?: number
  height?: number
  duration?: number
  view: string | null
}

/**
 * 把这一次的附件写进片子:全部校验通过才落盘,一个坏文件不会让整批丢掉一半。
 * 同内容重复上传复用已有文件,清单不新增。
 */
export async function storeAttachments(workspace: FilmWorkspace, files: Array<{ name: string; data: Buffer }>): Promise<StoredAttachment[]> {
  if (files.length === 0) throw new Error('没有附件')
  if (files.length > MAX_ATTACHMENTS) throw new Error(`一次最多附 ${MAX_ATTACHMENTS} 个文件`)
  const manifest = readMaterials(workspace)
  const staged: Staged[] = []
  // 暂存路径一写下去就记上:中途被拒的那一个也要清掉,不能留在缓存目录里
  const stagedPaths: string[] = []
  try {
    for (const input of files) {
      if (!input.data?.length) throw new Error(`附件是空的:${input.name}`)
      if (input.data.length > MAX_BYTES) throw new Error(`附件超过 80MB:${input.name}`)
      const ext = extensionOf(input.name)
      const kind = kindOf(ext)
      if (!kind) throw new Error(`附件只能是图片、视频或音频:${input.name}`)
      const sha256 = createHash('sha256').update(input.data).digest('hex')
      const stagedRel = `${STAGED_DIR}/attach-${sha256.slice(0, 8)}-${randomUUID().slice(0, 8)}.${ext}`
      mkdirSync(dirname(workspace.path(stagedRel)), { recursive: true })
      writeFileSync(workspace.path(stagedRel), input.data)
      stagedPaths.push(stagedRel)
      // 实际解码一遍:坏文件在这里就被拒,不会落进 assets/
      let info
      try {
        info = await probe(workspace.path(stagedRel))
      } catch (error) {
        throw new Error(`附件读不出来(${input.name}):${error instanceof Error ? error.message : String(error)}`)
      }
      const video = info.streams.video
      staged.push({
        input,
        sha256,
        ext,
        kind,
        stagedRel,
        ...(video?.width && video?.height ? { width: video.width, height: video.height } : {}),
        ...(info.duration > 0 ? { duration: Math.round(info.duration * 1000) / 1000 } : {}),
        view: kind === 'image' ? await makeView(workspace, stagedRel, sha256) : null,
      })
    }

    const out: StoredAttachment[] = []
    for (const entry of staged) {
      const existing = manifest.items.find((item) => item.sha256 === entry.sha256)
      if (existing) {
        out.push({ kind: existing.kind, name: existing.name, file: existing.file, abs: workspace.path(existing.file), view: existing.kind === 'image' ? `${VIEWS_DIR}/${existing.sha256}.jpg` : null, item: existing })
        continue
      }
      const file = uniqueFile(workspace, manifest, entry)
      workspace.writeHuman(file, entry.input.data)
      const item: MaterialItem = {
        file,
        sha256: entry.sha256,
        name: entry.input.name,
        kind: entry.kind,
        ...(entry.width ? { width: entry.width } : {}),
        ...(entry.height ? { height: entry.height } : {}),
        ...(entry.duration ? { duration: entry.duration } : {}),
        usage: 'undecided',
        decidedBy: null,
        reason: null,
        at: new Date().toISOString(),
      }
      manifest.items.push(item)
      addUserCredit(workspace, file)
      out.push({ kind: item.kind, name: item.name, file, abs: workspace.path(file), view: entry.view, item })
    }
    writeMaterials(workspace, manifest)
    return out
  } finally {
    for (const rel of stagedPaths) rmSync(workspace.path(rel), { force: true })
  }
}

/** 附件的可读路径;同名不同内容时加一段内容哈希,不去覆盖别人的文件 */
function uniqueFile(workspace: FilmWorkspace, manifest: MaterialsManifest, entry: Staged): string {
  const stem = slugStem(entry.input.name, entry.ext)
  const plain = `assets/${stem}.${entry.ext}`
  const taken = (file: string): boolean => manifest.items.some((item) => item.file === file) || existsSync(workspace.path(file))
  return taken(plain) ? `assets/${stem}-${entry.sha256.slice(0, 6)}.${entry.ext}` : plain
}

/** 用户附件的来源登记:不进变更集,和文件一样属于用户的输入 */
function addUserCredit(workspace: FilmWorkspace, file: string): void {
  const all = workspace.credits()
  if (all.some((item) => item.file === file)) return
  all.push({ file, source: '用户提供', license: '用户提供' })
  workspace.writeHumanState('credits.json', all)
}

/* ---------- 视频附件:模型协议收不了视频,要看画面就按时刻把帧贴回来 ---------- */

export function videoAttachments(workspace: FilmWorkspace): MaterialItem[] {
  return readMaterials(workspace).items.filter((item) => item.kind === 'video')
}

/** 要看的视频附件:给了 file 就必须是那条,不给就取最近上传的一条 */
export function videoAttachment(workspace: FilmWorkspace, file?: string): MaterialItem | null {
  const videos = videoAttachments(workspace)
  if (!file) return videos.at(-1) ?? null
  const clean = normalizeSrc(file)
  return videos.find((item) => item.file === clean) ?? null
}

/** 从视频附件取出这些时刻的 jpeg。长边不超过 1280,好放进看图上限 */
export async function grabVideoFrames(workspace: FilmWorkspace, item: MaterialItem, ts: number[], signal?: AbortSignal): Promise<string[]> {
  const source = workspace.path(item.file)
  const info = await probe(source)
  const stamp = statSync(source).mtimeMs
  const outs: string[] = []
  for (const t of ts) {
    const when = Math.min(Math.max(t, 0), Math.max((info.duration || 0) - 0.05, 0))
    const name = createHash('sha256').update(`${item.file}:${stamp}:${when.toFixed(3)}`).digest('hex').slice(0, 16)
    const out = workspace.path(`${FRAMES_DIR}/${name}.jpg`)
    if (!existsSync(out)) {
      mkdirSync(dirname(out), { recursive: true })
      await runFfmpeg(['-v', 'error', '-y', '-ss', String(when), '-i', source, '-frames:v', '1', '-vf', 'scale=min(1280\\,iw):-2', '-q:v', '5', out], signal, '取视频帧')
    }
    outs.push(out)
  }
  return outs
}

/** 新的一轮开始:这一轮的视频取帧次数从 0 计 */
export function resetVideoReads(workspace: FilmWorkspace): void {
  workspace.writeHumanState(VIDEO_READS_STATE, { count: 0 })
}

export function videoReadsUsed(workspace: FilmWorkspace): number {
  const saved = workspace.readJson<{ count?: number }>(VIDEO_READS_STATE, {})
  return typeof saved.count === 'number' ? saved.count : 0
}

export function recordVideoRead(workspace: FilmWorkspace): number {
  const count = videoReadsUsed(workspace) + 1
  workspace.writeHumanState(VIDEO_READS_STATE, { count })
  return count
}

/* ---------- 入片情况:按现状扫剪辑单与页面 ---------- */

export interface MaterialReportRow extends MaterialItem {
  usedInClips: string[]
  usedInPages: string[]
  used: boolean
}

export interface MaterialsReport {
  items: MaterialReportRow[]
  errors: Issue[]
  warnings: Issue[]
}

function pageContents(workspace: FilmWorkspace): Array<{ ref: string; content: string }> {
  const out: Array<{ ref: string; content: string }> = []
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
        continue
      }
      if (!/\.html?$/i.test(name)) continue
      const rel = `${relDir}${name}`
      // 剪辑单不是页面:它引用素材由片段那一路算
      if (rel === 'film.html') continue
      try {
        out.push({ ref: rel, content: readFileSync(full, 'utf8') })
      } catch {
        // 读不了的页面不算引用
      }
    }
  }
  walk(workspace.home, '')
  return out
}

/**
 * 每个附件有没有进片,以及用途上有没有问题。
 * 规则按清单里的 usage 执行:参考被引用是 error(不能渲),未处置与声明要用却没进片是 warning。
 */
export function materialsReport(workspace: FilmWorkspace): MaterialsReport {
  const manifest = readMaterials(workspace)
  // 没有附件就不用扫片子:状态接口每刷新一次都会问一遍
  if (manifest.items.length === 0) return { items: [], errors: [], warnings: [] }
  const clipIds = new Map<string, string[]>()
  try {
    const read = readProject(workspace.home)
    for (const track of read.project.film.tracks) {
      for (const clip of track.clips) {
        const src = normalizeSrc(clip.src)
        const list = clipIds.get(src) ?? []
        list.push(clip.id)
        clipIds.set(src, list)
      }
    }
  } catch {
    // 剪辑单读不了:按没有片段算,页面那一路照样扫
  }
  const pages = pageContents(workspace)
  const items: MaterialReportRow[] = manifest.items.map((item) => {
    const usedInClips = clipIds.get(item.file) ?? []
    // 页面里写的是 ../assets/x.png,包含 assets/x.png 这一段
    const usedInPages = pages.filter((page) => page.content.includes(item.file)).map((page) => page.ref)
    return { ...item, usedInClips, usedInPages, used: usedInClips.length > 0 || usedInPages.length > 0 }
  })
  const errors: Issue[] = []
  const warnings: Issue[] = []
  for (const item of items) {
    if (item.usage === 'reference' && item.used) {
      errors.push({
        level: 'error',
        file: item.file,
        message: `参考附件被引用了:${item.file}(用途是参考,不能进剪辑单或页面)。要入片就用 set_material_usage 改成 material;不当素材就把引用去掉。`,
      })
    } else if (item.usage === 'undecided') {
      warnings.push({ level: 'warning', file: item.file, message: `附件还没定用途:${item.file}(用 set_material_usage 说明当素材还是当参考)` })
    } else if (item.usage === 'material' && !item.used) {
      warnings.push({ level: 'warning', file: item.file, message: `声明要用的素材没进片:${item.file}(没被任何片段或页面引用;交付说明里要写原因)` })
    }
  }
  return { items, errors, warnings }
}

const USAGE_LABEL: Record<MaterialUsage, string> = { undecided: '未定', material: '素材', reference: '参考' }

export function usageLabel(usage: MaterialUsage): string {
  return USAGE_LABEL[usage]
}

/** 批准摘要与交付说明里的「附件处置」:由清单生成,模型漏不掉 */
export function attachmentsSummary(workspace: FilmWorkspace): string | null {
  const report = materialsReport(workspace)
  if (report.items.length === 0) return null
  const rows = report.items.map((item) => {
    const state = item.usage === 'material' ? (item.used ? ' · 已入片' : ' · 未入片') : item.usage === 'reference' ? ' · 不进片' : ' · 还没定用途'
    return `- ${item.name} → ${item.file}:${USAGE_LABEL[item.usage]}${state}`
  })
  const open = report.errors.length + report.warnings.length
  const tail = open > 0 ? `\n有 ${open} 个附件要处理(没定用途,或声明要用却没进片):交付说明里写清原因。` : ''
  return `附件处置:\n${rows.join('\n')}${tail}`
}

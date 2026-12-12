// @motionshot/render — 渲染入口:整片、静帧、确定性检查。镜头是缓存单位:
// 页面内容变了才重渲那一镜;剪辑单没变就不重新合成。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { FILM_FILE } from '@motionshot/protocol'
import { artifactFromLog, runOpenfilm } from './openfilm.js'

export interface RenderOptions {
  /** 成片输出;缺省 <项目>/<目录名>.mp4 */
  out?: string
  fps?: number
  /** 只渲染一段(秒),调试用 */
  range?: [number, number]
  /** 渲染器同时开几个浏览器画帧;缺省取环境变量 MOTIONSHOT_RENDER_WORKERS,再缺省交给渲染器自己定 */
  workers?: number
  timeoutMs?: number
  /** 用户中止一轮时传入:在途的渲染子进程被杀掉 */
  signal?: AbortSignal
}

export interface RenderResult {
  out: string
  /** 渲染日志尾部,失败时给 agent 读 */
  log: string
  code: number
}

export interface StillRequest {
  /** 相对项目根的页面路径 */
  src: string
  /** 要看的时刻(秒);多个时刻出在一张图里 */
  ts: number[]
}

export interface StillsResult {
  /** 相对项目根的图片路径 */
  image: string
  log: string
}

/** 渲染命令的参数;range 形如 `a-b` */
export function renderArgs(options: RenderOptions = {}): string[] {
  const args = ['film', 'render']
  if (options.range) args.push(`${options.range[0]}-${options.range[1]}`)
  if (options.out) args.push('--out', options.out)
  if (options.fps !== undefined) args.push('--fps', String(options.fps))
  const asked = Number(process.env.MOTIONSHOT_RENDER_WORKERS)
  const workers = options.workers ?? (Number.isFinite(asked) && asked >= 1 ? Math.floor(asked) : undefined)
  if (workers !== undefined) args.push('--workers', String(workers))
  return args
}

export function defaultOut(filmDir: string): string {
  return `${filmDir.split('/').filter(Boolean).pop() ?? 'film'}.mp4`
}

export async function renderFilm(filmDir: string, options: RenderOptions = {}): Promise<RenderResult> {
  const dir = resolve(filmDir)
  const out = options.out ?? defaultOut(dir)
  const result = await runOpenfilm(renderArgs(options), { cwd: dir, timeoutMs: options.timeoutMs, signal: options.signal })
  if (result.code === 0 && !existsSync(resolve(dir, out))) {
    return { out, code: 1, log: `${result.out}\n${result.err}\n渲染报告成功但没有产出 ${out}` }
  }
  return { out: resolve(dir, out), log: `${result.out}${result.err ? `\n${result.err}` : ''}`.trim(), code: result.code }
}

/** 出静帧:一个页面一次调用,多个时刻排在一张图里 */
export async function renderStills(filmDir: string, request: StillRequest, timeoutMs?: number, signal?: AbortSignal): Promise<StillsResult> {
  const dir = resolve(filmDir)
  const times = request.ts.map((t) => t.toFixed(3).replace(/\.?0+$/, ''))
  // 每个时刻是一个独立的位置参数(顺序任意,和路径混排)
  const result = await runOpenfilm(['film', 'look', request.src, ...times], { cwd: dir, timeoutMs, signal })
  const image = artifactFromLog(result.out) ?? artifactFromLog(result.err)
  if (result.code !== 0 || !image) throw new Error(`静帧渲染失败(${request.src} @ ${times}):\n${result.out}\n${result.err}`)
  return { image, log: result.out.trim() }
}

export interface LookResult {
  /** 同一时刻重复绘制是否得到同一画面 */
  deterministic: boolean
  /** 联系表(相对项目根),检查没有产出时为 null */
  sheet: string | null
  log: string
  notes: string[]
}

/** 确定性检查 + 联系表:同一个 t 打乱顺序画两遍必须得到同一画面 */
export async function checkFilm(filmDir: string, timeoutMs?: number): Promise<LookResult> {
  const result = await runOpenfilm(['film', 'look'], { cwd: resolve(filmDir), timeoutMs })
  const log = `${result.out}\n${result.err}`.trim()
  const deterministic = /same t, same picture/i.test(log) && result.code === 0
  const notes = log
    .split('\n')
    .filter((line) => /^[!✎]/.test(line))
    .map((line) => line.trim())
  return { deterministic, sheet: artifactFromLog(log), log, notes }
}

/**
 * 项目的渲染键:剪辑单 + 所有页面与素材的内容。素材只取大小与修改时间(读全部字节太贵),
 * 所以它是"大概率没变"的判断,不参与正确性。
 * 交付物(海报、致谢、重建脚本、文档)不影响画面,不算进键:否则交付完一次之后永远不命中。
 */
export function filmKey(filmDir: string): string {
  const dir = resolve(filmDir)
  const hash = createHash('sha256')
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder).sort()) {
      if (name.startsWith('.') || /^poster\.(?:png|jpe?g|webp)$/i.test(name) || /\.(?:md|sh)$/i.test(name)) continue
      const full = join(folder, name)
      const info = statSync(full)
      if (info.isDirectory()) {
        walk(full)
        continue
      }
      if (/\.(mp4|mov|webm|srt|vtt)$/.test(name)) continue
      hash.update(`${name}\0${info.size}\0${info.mtimeMs}\0`)
      if (/\.(html|js|css|json|md)$/.test(name) && info.size < 2_000_000) hash.update(readFileSync(full))
    }
  }
  if (existsSync(join(dir, FILM_FILE))) walk(dir)
  return hash.digest('hex').slice(0, 24)
}

// @motionshot/render — 渲染入口:整片、静帧、确定性检查。镜头是缓存单位:
// 页面内容变了才重渲那一镜;剪辑单没变就不重新合成。
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, extname, join, resolve } from 'node:path'
import { FILM_FILE } from '@motionshot/protocol'
import { ffmpegPath } from '@motionshot/review'
import { artifactFromLog, runOpenfilm } from './openfilm.js'
import { mixFilmSound } from './sound.js'

export interface RenderOptions {
  /** 成片输出;缺省 <项目>/<目录名>.mp4 */
  out?: string
  fps?: number
  /** 只渲染一段(秒),调试用 */
  range?: [number, number]
  /** 渲染器同时开几个浏览器画帧;缺省取环境变量 MOTIONSHOT_RENDER_WORKERS,再缺省交给渲染器自己定 */
  workers?: number
  /**
   * 只画画面,不混声音。分段渲染时用:音轨单独混一次(renderSound),改音量就不必重画画面。
   * 渲染器把它当「静音」:出来的文件没有音轨。
   */
  silent?: boolean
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

/** 渲染命令的参数;range 形如 `a-b`。注:无补丁的 openfilm CLI 不接受 --silent,静音由 renderFilm 用 ffmpeg 无损剥离音轨实现 */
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

let silentSeq = 0

/** 剥离音轨(画面流原样拷贝,无重编码):无补丁的 openfilm CLI 不带 --silent,分段缓存文件靠这一步保证无声 */
async function stripAudio(input: string, out: string, options: { timeoutMs?: number; signal?: AbortSignal }): Promise<{ code: number; err: string }> {
  if (options.signal?.aborted) throw new Error('stripAudio 没有跑:这一轮已被中止')
  const ext = extname(out) || '.mp4'
  const temp = `${out}.silent-${process.pid}-${++silentSeq}${ext}`
  try {
    const result = await new Promise<{ code: number; err: string }>((resolvePromise, reject) => {
      const child = spawn(ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', input, '-map', '0:v:0', '-an', '-c:v', 'copy', temp], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      })
      let err = ''
      child.stderr.on('data', (chunk: Buffer) => {
        err = (err + chunk.toString('utf8')).slice(-20_000)
      })
      const timeoutMs = options.timeoutMs ?? 60_000
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`剥离音轨超时(${timeoutMs}ms)`))
      }, timeoutMs)
      const stop = (): void => {
        clearTimeout(timer)
        child.kill('SIGKILL')
        reject(new Error('剥离音轨已中止'))
      }
      options.signal?.addEventListener('abort', stop, { once: true })
      child.once('error', (error) => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', stop)
        reject(error)
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', stop)
        resolvePromise({ code: code ?? -1, err })
      })
    })
    if (result.code !== 0 || !existsSync(temp)) {
      rmSync(temp, { force: true })
      return { code: result.code || 1, err: result.err }
    }
    renameSync(temp, out)
    return { code: 0, err: '' }
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

export async function renderFilm(filmDir: string, options: RenderOptions = {}): Promise<RenderResult> {
  const dir = resolve(filmDir)
  const out = options.out ?? defaultOut(dir)
  const target = resolve(dir, out)
  if (!options.silent) {
    const result = await runOpenfilm(renderArgs(options), { cwd: dir, timeoutMs: options.timeoutMs, signal: options.signal })
    if (result.code === 0 && !existsSync(target)) {
      return { out, code: 1, log: `${result.out}\n${result.err}\n渲染报告成功但没有产出 ${out}` }
    }
    return { out: target, log: `${result.out}${result.err ? `\n${result.err}` : ''}`.trim(), code: result.code }
  }
  mkdirSync(dirname(target), { recursive: true })
  const ext = extname(target) || '.mp4'
  const raw = `${target}.raw-${process.pid}-${++silentSeq}${ext}`
  try {
    const result = await runOpenfilm(renderArgs({ ...options, out: raw }), { cwd: dir, timeoutMs: options.timeoutMs, signal: options.signal })
    const log = `${result.out}${result.err ? `\n${result.err}` : ''}`.trim()
    if (result.code !== 0) return { out: target, log, code: result.code }
    if (!existsSync(raw)) return { out, code: 1, log: `${log}\n渲染报告成功但没有产出 ${out}` }
    const stripped = await stripAudio(raw, target, { timeoutMs: options.timeoutMs, signal: options.signal })
    if (stripped.code !== 0) {
      return { out: target, log: `${log}\n剥离音轨失败:${stripped.err}`.trim(), code: stripped.code }
    }
    return { out: target, log, code: 0 }
  } finally {
    rmSync(raw, { force: true })
  }
}

export interface SoundResult {
  /** 混好的音轨(绝对路径);片子没有声音时为 null */
  out: string | null
  log: string
  code: number
}

/**
 * 只混整片的音轨,不画画面。分段渲染出的是无声画面:声音按剪辑单一次混出来再拼回成片,
 * 所以改音量、换音效、调配乐只重做这一条音轨,不必重画几百段画面。
 * 在 @motionshot/render 侧直接用 ffmpeg 按 film.html 确定性混音,不依赖 openfilm 补丁。
 */
export async function renderSound(filmDir: string, options: { out: string; timeoutMs?: number; signal?: AbortSignal }): Promise<SoundResult> {
  return mixFilmSound(filmDir, options)
}

/** 出静帧:一个页面一次调用,多个时刻排在一张图里 */
export async function renderStills(filmDir: string, request: StillRequest, timeoutMs?: number, signal?: AbortSignal): Promise<StillsResult> {
  const dir = resolve(filmDir)
  const times = request.ts.map((t) => t.toFixed(3).replace(/\.?0+$/, ''))
  // 每个时刻是一个独立的位置参数(顺序任意,和路径混排)
  const result = await runOpenfilm(['film', 'look', request.src, ...times], { cwd: dir, timeoutMs, signal })
  const image = artifactFromLog(result.out) ?? artifactFromLog(result.err)
  if (result.code !== 0 || !image) {
    const log = `${result.out}\n${result.err}`.trim()
    // 首行自带诊断:界面只显示这一行,原因不能藏在第二行以后
    throw new Error(`静帧渲染失败(${request.src} @ ${times}):${firstProblem(log)}\n${log}`)
  }
  return { image, log: result.out.trim() }
}

/** 渲染器日志里第一条像问题的行(✗ 开头、页面抛错、请求失败) */
function firstProblem(log: string): string {
  for (const line of log.split('\n')) {
    const text = line.trim()
    if (!text) continue
    if (/^[✗!]/.test(text) || /threw|did not appear|\b404\b|ERR_[A-Z_]+/.test(text)) return text.replace(/^[✗!]\s*/, '').slice(0, 240)
  }
  return '渲染器没有给出原因(全文在 details 里)'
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

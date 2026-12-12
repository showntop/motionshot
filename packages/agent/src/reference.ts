// 用户附上的参考：落在片子真正的文件夹里（.state/reference），不进草稿、不进共享素材。
// 草稿复制源文件时会跳过整个 .state，所以参考必须写在 home 上，read_video 才找得到。
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { STATE_DIR } from '@motionshot/protocol'
import { ffmpegPath, MAX_SHEET_BYTES, probe } from '@motionshot/review'

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov'])
const MAX_BYTES = 80 * 1024 * 1024
const MAX_IMAGES = 4
export const READ_VIDEO_LIMIT = 6

export interface StoredReference {
  kind: 'image' | 'video'
  name: string
  rel: string
  abs: string
  /** 给模型看的图片。视频没有，要看画面用 read_video */
  image: string | null
}

function extensionOf(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? ''
  const ext = extname(base).slice(1).toLowerCase()
  return ext === 'jpeg' ? 'jpg' : ext
}

/** 剪辑单 src 是不是指向参考目录。#t= 片段和 ../ 绕路都算 */
export function isReferenceSrc(src: string): boolean {
  const clean = src.split('#')[0]?.split('?')[0] ?? src
  const stack: string[] = []
  for (const part of clean.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') stack.pop()
    else stack.push(part)
  }
  return stack.some((part, index) => part === STATE_DIR && stack[index + 1] === 'reference')
}

function referenceDir(home: string): string {
  return join(home, STATE_DIR, 'reference')
}

/** 当前这条参考视频；没有则 null */
export function referenceVideo(home: string): { rel: string; abs: string } | null {
  const dir = referenceDir(home)
  if (!existsSync(dir)) return null
  const name = readdirSync(dir).find((item) => item.startsWith('source.') && VIDEO_EXT.has(extensionOf(item)))
  if (!name) return null
  return { rel: `${STATE_DIR}/reference/${name}`, abs: join(dir, name) }
}

/** 写进用户消息、只给模型看的那一句 */
export function referenceNote(rel: string): string {
  return `【参考视频】${rel}。要看画面用 read_video，传入时刻（秒）。不调用就看不见画面。这是参考：只学版式、节奏和气质，不抄素材、文案和品牌，也不能放进剪辑单。`
}

/** png/jpeg 且不超过看图上限就原样给模型；其余压成一张 jpeg */
async function modelImage(abs: string): Promise<string> {
  const ext = extname(abs).toLowerCase()
  if ((ext === '.png' || ext === '.jpg' || ext === '.jpeg') && statSync(abs).size <= MAX_SHEET_BYTES) return abs
  const out = abs.replace(/\.[^.]+$/, '') + '.view.jpg'
  if (existsSync(out) && statSync(out).size <= MAX_SHEET_BYTES) return out
  await runFfmpeg(['-v', 'error', '-y', '-i', abs, '-frames:v', '1', '-vf', 'scale=min(1280\\,iw):-2', '-q:v', '5', out], undefined, '处理参考图')
  return out
}

/**
 * 把这一次发送的参考写进片子。一条视频（换掉上一条），最多四张图（按内容留下，不覆盖旧图）。
 */
export async function storeReferences(home: string, files: Array<{ name: string; data: Buffer }>): Promise<StoredReference[]> {
  if (files.length === 0) throw new Error('没有参考文件')
  const videos = files.filter((file) => VIDEO_EXT.has(extensionOf(file.name)))
  const images = files.filter((file) => IMAGE_EXT.has(extensionOf(file.name)))
  const other = files.filter((file) => !VIDEO_EXT.has(extensionOf(file.name)) && !IMAGE_EXT.has(extensionOf(file.name)))
  if (other.length > 0) throw new Error(`参考只能是图片或视频：${other.map((file) => file.name).join('、')}`)
  if (videos.length > 1) throw new Error('一次只能附一条参考视频')
  if (images.length > MAX_IMAGES) throw new Error('一次最多四张参考图')
  for (const file of files) {
    if (!file.data.length) throw new Error(`参考文件是空的：${file.name}`)
    if (file.data.length > MAX_BYTES) throw new Error(`参考文件超过 80MB：${file.name}`)
  }
  const dir = referenceDir(home)
  mkdirSync(join(dir, 'images'), { recursive: true })
  const stored = new Map<(typeof files)[number], StoredReference>()
  for (const image of images) {
    const ext = extensionOf(image.name)
    const hash = createHash('sha256').update(image.data).digest('hex').slice(0, 16)
    const rel = `${STATE_DIR}/reference/images/${hash}.${ext}`
    const abs = join(home, rel)
    mkdirSync(dirname(abs), { recursive: true })
    if (!existsSync(abs)) writeFileSync(abs, image.data)
    stored.set(image, { kind: 'image', name: image.name, rel, abs, image: await modelImage(abs) })
  }
  const video = videos[0]
  if (video) {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('source.')) rmSync(join(dir, name), { force: true })
    }
    const ext = extensionOf(video.name)
    const rel = `${STATE_DIR}/reference/source.${ext}`
    const abs = join(home, rel)
    writeFileSync(abs, video.data)
    stored.set(video, { kind: 'video', name: video.name, rel, abs, image: null })
  }
  return files.map((file) => stored.get(file)!)
}

function readsFile(home: string): string {
  return join(referenceDir(home), 'reads.json')
}

/** 新的一轮开始：这一轮的 read_video 次数从 0 计 */
export function resetReferenceReads(home: string): void {
  const file = readsFile(home)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ count: 0 })}\n`)
}

/** 这一轮已经用掉的 read_video 次数 */
export function referenceReadsUsed(home: string): number {
  try {
    const saved = JSON.parse(readFileSync(readsFile(home), 'utf8')) as { count?: number }
    return typeof saved.count === 'number' ? saved.count : 0
  } catch {
    return 0
  }
}

/** 记一次成功的 read_video 取帧，返回累计次数 */
export function recordReferenceRead(home: string): number {
  const count = referenceReadsUsed(home) + 1
  const file = readsFile(home)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ count })}\n`)
  return count
}

function runFfmpeg(args: string[], signal?: AbortSignal, label = '取参考帧'): Promise<void> {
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

/** 从当前参考视频取出这些时刻的 jpeg。长边不超过 1280，好放进看图上限 */
export async function grabReferenceFrames(home: string, ts: number[], signal?: AbortSignal): Promise<string[]> {
  const video = referenceVideo(home)
  if (!video) throw new Error('这部片子没有参考视频。图片参考已经附在用户消息里，直接看那张图。')
  const info = await probe(video.abs)
  const frames = join(referenceDir(home), 'frames')
  mkdirSync(frames, { recursive: true })
  const stamp = statSync(video.abs).mtimeMs
  const outs: string[] = []
  for (const t of ts) {
    const when = Math.min(Math.max(t, 0), Math.max((info.duration || 0) - 0.05, 0))
    const name = createHash('sha256').update(`${video.abs}:${stamp}:${when.toFixed(3)}`).digest('hex').slice(0, 16)
    const out = join(frames, `${name}.jpg`)
    if (!existsSync(out)) {
      await runFfmpeg(
        ['-v', 'error', '-y', '-ss', String(when), '-i', video.abs, '-frames:v', '1', '-vf', 'scale=min(1280\\,iw):-2', '-q:v', '5', out],
        signal,
      )
    }
    outs.push(out)
  }
  return outs
}

// @motionshot/render — 以 OpenFilm 命令行为边界封装宿主与渲染器。
// OpenFilm 的 JS 接口在 0.4 → 0.5 之间整体重组过,只有命令行与文件格式是稳定面;
// 所以这里只用子进程调它的 bin,不 import 它的内部模块。
import { spawn } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

export interface RunResult {
  code: number
  out: string
  err: string
}

/** 已安装的 openfilm 包里的 bin/openfilm.mjs */
export function openfilmBin(): string {
  const require = createRequire(import.meta.url)
  return join(dirname(require.resolve('openfilm/package.json')), 'bin', 'openfilm.mjs')
}

/**
 * 同一个项目目录里的渲染器调用排成一队:OpenFilm 的 `film look` 按时刻给静帧命名,
 * 两个调用取同一时刻会互相覆盖;它自己的缓存目录也在项目里,两个进程同时扫会互相踩。
 * 一次只让一个渲染器进程进同一个项目目录,是最省事也最稳的做法(并行写镜头时几个写手都要出静帧)。
 *
 * 锁要盖住「渲染 + 把产物收走」整段:静帧是渲染器按时刻命名的,第二个调用一启动就会盖掉第一个的产物,
 * 所以调用方(出静帧的工具)用 withProjectLock 把渲染与收产物包在一起;runOpenfilm 自己也在锁里跑。
 * 同一段异步流程里重入不会死锁(锁是按异步上下文认的)。
 */
const queues = new Map<string, Promise<unknown>>()
const held = new AsyncLocalStorage<ReadonlySet<string>>()

/** 在这个项目目录的队里排队执行;已经在锁里的流程(同一段异步上下文)直接执行 */
export function withProjectLock<T>(cwd: string, run: () => Promise<T>): Promise<T> {
  const key = resolve(cwd)
  if (held.getStore()?.has(key)) return run()
  const previous = queues.get(key) ?? Promise.resolve()
  const inside = new Set([...(held.getStore() ?? []), key])
  // 前一个调用失败不影响后面排队的
  const next = previous.catch(() => undefined).then(() => held.run(inside, run))
  const tail = next.catch(() => undefined)
  queues.set(key, tail)
  void tail.then(() => {
    // 队尾还是自己时才清掉:后进来的调用已经接在自己后面了
    if (queues.get(key) === tail) queues.delete(key)
  })
  return next
}

/** 跑一条 openfilm 命令;capped 输出,超时按失败处理;signal 中止时杀掉子进程 */
export function runOpenfilm(
  args: string[],
  options: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<RunResult> {
  const signal = options.signal
  if (signal?.aborted) return Promise.reject(new Error(`openfilm ${args[0] ?? ''} 没有跑:这一轮已被中止`))
  return withProjectLock(options.cwd, () => {
    // 排队期间被中止的调用不再启动
    if (signal?.aborted) return Promise.reject(new Error(`openfilm ${args[0] ?? ''} 没有跑:这一轮已被中止`))
    return invoke(args, options)
  })
}

function invoke(args: string[], options: { cwd: string; timeoutMs?: number; signal?: AbortSignal }): Promise<RunResult> {
  const signal = options.signal
  return new Promise((resolvePromise, reject) => {
    const timeoutMs = options.timeoutMs ?? 20 * 60_000
    const child = spawn(process.execPath, [openfilmBin(), ...args], {
      cwd: resolve(options.cwd),
      env: { ...process.env, OPENFILM_NO_BROWSER: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    const take = (chunk: Buffer, bucket: 'out' | 'err'): void => {
      const text = chunk.toString('utf8')
      if (bucket === 'out') out = (out + text).slice(-20_000)
      else err = (err + text).slice(-20_000)
    }
    child.stdout.on('data', (chunk: Buffer) => take(chunk, 'out'))
    child.stderr.on('data', (chunk: Buffer) => take(chunk, 'err'))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`openfilm ${args[0] ?? ''} 超时(${timeoutMs}ms)`))
    }, timeoutMs)
    const stop = (): void => {
      clearTimeout(timer)
      child.kill('SIGKILL')
      reject(new Error(`openfilm ${args[0] ?? ''} 已中止`))
    }
    signal?.addEventListener('abort', stop, { once: true })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      resolvePromise({ code: code ?? -1, out, err })
    })
  })
}

/** 从 look 的输出里取它写出的图片(最后一行形如 `→ <路径>.png`) */
export function artifactFromLog(log: string): string | null {
  const match = [...log.matchAll(/^→\s+(\S+\.(?:png|jpe?g|webp))\s*$/gm)].pop()
  return match ? match[1]! : null
}

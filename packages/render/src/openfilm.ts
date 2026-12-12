// @motionshot/render — 以 OpenFilm 命令行为边界封装宿主与渲染器。
// OpenFilm 的 JS 接口在 0.4 → 0.5 之间整体重组过,只有命令行与文件格式是稳定面;
// 所以这里只用子进程调它的 bin,不 import 它的内部模块。
import { spawn } from 'node:child_process'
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

/** 跑一条 openfilm 命令;capped 输出,超时按失败处理;signal 中止时杀掉子进程 */
export function runOpenfilm(
  args: string[],
  options: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<RunResult> {
  const signal = options.signal
  if (signal?.aborted) return Promise.reject(new Error(`openfilm ${args[0] ?? ''} 没有跑:这一轮已被中止`))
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

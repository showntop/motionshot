// @motionshot/agent — 落盘的小工具:先写临时文件再改名,读到一半的文件不会出现。
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function writeAtomic(target: string, bytes: Uint8Array | string): void {
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.tmp-${process.pid}`
  writeFileSync(temp, bytes)
  renameSync(temp, target)
}

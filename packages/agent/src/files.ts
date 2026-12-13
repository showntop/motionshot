// @motionshot/agent — 落盘的小工具:先写临时文件再改名,读到一半的文件不会出现。
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 同一进程里的第几次写:临时名不能只带 pid——并行写镜头时几个写手在同一进程里,写同一个文件会互相覆盖临时文件 */
let writes = 0

export function writeAtomic(target: string, bytes: Uint8Array | string): void {
  mkdirSync(dirname(target), { recursive: true })
  // pid + 进程内计数:同进程并发不撞,别的进程 pid 不同也不撞
  const temp = `${target}.tmp-${process.pid}-${++writes}`
  writeFileSync(temp, bytes)
  renameSync(temp, target)
}

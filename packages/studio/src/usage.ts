// @motionshot/studio — 轻量 token 台账:每次成功请求追加一行,只读不参与出片。
// 写不进去(磁盘只读、目录被删)也不影响这一轮。
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { LLMUsage } from '@motionshot/agent'

/** 库根下的 usage.jsonl:工作区、片子共用一个文件,按时间追加 */
export function usageLogger(root: string): (usage: LLMUsage) => void {
  const dir = join(root, '.motionshot')
  const file = join(dir, 'usage.jsonl')
  return (usage) => {
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...usage })}\n`)
    } catch {
      // 记账失败不影响出片
    }
  }
}

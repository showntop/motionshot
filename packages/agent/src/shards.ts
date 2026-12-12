// @motionshot/agent — 分片放在哪:一轮一个文件(.state/conversation/<轮次>.jsonl)。
// 单独一个只认文件系统的模块:对话读写与保留策略都要用,不能让它们互相牵连成一圈。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { STATE_DIR } from '@motionshot/protocol'

export const CONVERSATION_DIR = `${STATE_DIR}/conversation`

export function shardFile(home: string, round: number): string {
  return join(home, CONVERSATION_DIR, `${String(round).padStart(4, '0')}.jsonl`)
}

/** 目录里现存的轮次(文件名的数字),从旧到新 */
export function shardRounds(home: string): number[] {
  const dir = join(home, CONVERSATION_DIR)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => /^\d+\.jsonl$/.test(name))
    .map((name) => Number(name.slice(0, -'.jsonl'.length)))
    .sort((a, b) => a - b)
}

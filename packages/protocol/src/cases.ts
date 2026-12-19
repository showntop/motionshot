// @motionshot/protocol — 案例:一份可以直接开工的灵感。
//   cases/<id>/case.json          标题、一句话需求、标签、时长与画幅
//   cases/<id>/film/              一个完整的片子文件夹(开工时整个带过去)
//   cases/<id>/poster.png         真实封面(可选)
//   cases/<id>/film.mp4           示例片(可选)
// 「照案例开工」要同时写库与文件,编排放在 @motionshot/store 的 libraryService.forkCase。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { validName } from './library.js'

export interface CaseInfo {
  /** 目录名,也是 id */
  id: string
  title: string
  description: string
  /** 填进输入框的那句话 */
  say: string
  tags: string[]
  seconds?: number
  orientation?: 'landscape' | 'portrait'
  background?: string
  intent?: string
  audience?: string
  platform?: string
  style?: string
  /** 案例目录里的海报与示例片文件名 */
  poster?: string
  film?: string
  /** 首页排序,小的在前;缺省按 id */
  order?: number
}

export function readCase(casesDir: string, id: string): CaseInfo | null {
  if (!validName(id)) return null
  const file = join(casesDir, id, 'case.json')
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<CaseInfo>
    if (typeof raw.title !== 'string' || typeof raw.say !== 'string') return null
    return {
      id,
      title: raw.title,
      description: typeof raw.description === 'string' ? raw.description : '',
      say: raw.say,
      tags: Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      ...(typeof raw.seconds === 'number' ? { seconds: raw.seconds } : {}),
      ...(raw.orientation === 'landscape' || raw.orientation === 'portrait' ? { orientation: raw.orientation } : {}),
      ...(raw.background ? { background: raw.background } : {}),
      ...(raw.intent ? { intent: raw.intent } : {}),
      ...(raw.audience ? { audience: raw.audience } : {}),
      ...(raw.platform ? { platform: raw.platform } : {}),
      ...(raw.style ? { style: raw.style } : {}),
      ...(raw.poster ? { poster: raw.poster } : {}),
      ...(raw.film ? { film: raw.film } : {}),
      ...(typeof raw.order === 'number' ? { order: raw.order } : {}),
    }
  } catch {
    return null
  }
}

/** 列出案例;目录不存在就是没有案例 */
export function listCases(casesDir: string): CaseInfo[] {
  if (!existsSync(casesDir)) return []
  return readdirSync(casesDir)
    .filter((id) => existsSync(join(casesDir, id, 'case.json')))
    .map((id) => readCase(casesDir, id))
    .filter((info): info is CaseInfo => info !== null)
    .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id))
}

/** 案例里片子文件夹的位置 */
export function caseFilmDir(casesDir: string, id: string): string {
  return join(casesDir, id, 'film')
}

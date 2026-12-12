// @motionshot/protocol — 案例:一份可以直接开工的灵感。
//   cases/<id>/case.json          标题、一句话需求、标签、时长与画幅
//   cases/<id>/film/              一个完整的片子文件夹(fork 时整个带过去)
//   cases/<id>/poster.png         真实封面(可选)
//   cases/<id>/film.mp4           示例片(可选)
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { addFilm, createWorkspace, listWorkspaces, listSourceFiles, slug, uniqueName, validName, type FilmEntry, type WorkspaceEntry } from './library.js'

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
    .sort()
    .map((id) => readCase(casesDir, id))
    .filter((info): info is CaseInfo => info !== null)
}

/** 案例里片子文件夹的位置 */
export function caseFilmDir(casesDir: string, id: string): string {
  return join(casesDir, id, 'film')
}

/**
 * 用一个案例开工:在库根下建一个工作区,把案例片子的源文件与素材带过去。
 * 成片、状态、对话不带:新工作区从案例的策划与镜头开始,由用户接着改。
 */
export function forkCase(casesDir: string, id: string, root: string, name?: string): { workspace: WorkspaceEntry; film: FilmEntry } {
  const info = readCase(casesDir, id)
  if (!info) throw new Error(`没有这个案例:${id}`)
  const source = caseFilmDir(casesDir, id)
  if (!existsSync(join(source, 'film.html'))) throw new Error(`案例 ${id} 缺片子文件夹:${source}`)
  const taken = new Set(listWorkspaces(root).map((workspace) => workspace.name))
  const workspaceName = uniqueName(taken, name && validName(name) ? name : slug(info.id, info.id))
  const workspace = createWorkspace(root, workspaceName, {
    title: info.title,
    description: info.description || info.say,
    ...(info.background ? { background: info.background } : {}),
    ...(info.intent ? { intent: info.intent } : {}),
    ...(info.audience ? { audience: info.audience } : {}),
    ...(info.platform ? { platform: info.platform } : {}),
    ...(info.style ? { style: info.style } : {}),
  })
  const film = addFilm(root, workspaceName, 'main', { label: info.title, brief: info.say })
  for (const file of listSourceFiles(source)) {
    const target = join(film.dir, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(source, file), target)
  }
  // 素材按内容命名,硬链接过来不占空间
  const assets = join(source, 'assets')
  if (!existsSync(assets)) return { workspace, film }
  for (const file of readdirSync(assets)) {
    const from = join(assets, file)
    if (!statSync(from).isFile()) continue
    const to = join(film.dir, 'assets', file)
    mkdirSync(dirname(to), { recursive: true })
    if (existsSync(to)) continue
    try {
      linkSync(from, to)
    } catch {
      copyFileSync(from, to)
    }
  }
  return { workspace, film }
}

// @motionshot/protocol — 库:工作区与片子的两级结构。整个库在 libraryRoot() 给出的目录下。
//   <库根>/.motionshot/
//   ├── <工作区>/              工作区:意图、目标、风格、共享素材
//   │   ├── assets/            共享素材,新片子自动带上(硬链接,不占空间)
//   │   ├── .state/            工作区自己的状态(workspace.json、series.json、对话)
//   │   └── <片子>/            每部片子一个文件夹(OpenFilm 眼里的 project):剪辑单、页面、素材
//   │       └── .state/        片子自己的状态
// 下面这些函数收的 root 一律是库根(libraryRoot(baseDir)),不是用户给的 films 目录。
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { serializeFilm } from './film-doc.js'
import { STATE_DIR } from './paths.js'
import { createFilm, writeFileInProject } from './project.js'

export const WORKSPACE_FILE = `${STATE_DIR}/workspace.json`
/** 用户在工作台手改过的工作区层字段 */
export const WORKSPACE_HUMAN_FILE = `${STATE_DIR}/workspace-human.json`
export const FILM_META_FILE = `${STATE_DIR}/film.json`
/** 工作区层的整体规划:打算做哪些片子、每部表达什么 */
export const WORKSPACE_PLAN_FILE = `${STATE_DIR}/series.json`
/** 用户在工作台手改过的规划:总述与行的 id */
export const PLAN_HUMAN_FILE = `${STATE_DIR}/plan-human.json`
/** 片子里不入快照、不复制的东西 */
const SKIP_DIRS = new Set(['.openfilm', STATE_DIR, '.git', 'node_modules', 'assets'])
const SKIP_FILE = /\.(mp4|mov|webm|tmp-\d+)$/

export interface WorkspaceInfo {
  /** 文件夹名(小写字母、数字、连字符) */
  name: string
  /** 给人看的名字,缺省用文件夹名 */
  title?: string
  /** 一句话描述:这是什么工作区 */
  description?: string
  /** 背景:这个工作区的来龙去脉,可以长一点 */
  background?: string
  /** 意图:为什么做这些片子、用在什么场合 */
  intent?: string
  /** 目标:想达成什么 */
  goals?: string[]
  /** 受众:给谁看 */
  audience?: string
  /** 平台与画幅:横屏、竖屏或两者 */
  platform?: string
  /** 风格基调:指南里的风格名,或一句话 */
  style?: string
  /** 封面图文件名,存在工作区根 */
  cover?: string
  createdAt: string
}

export interface FilmMeta {
  /** 给人看的名字,缺省用文件夹名 */
  label?: string
  /** 这部片子是哪部片子的变体 */
  variantOf?: string
  /** 这部片子的一句话需求 */
  brief?: string
  /** 本片的主题:从工作区的规划里取出来的那一行要表达什么 */
  topic?: string
  /** 本片的叙事:怎么讲这一部 */
  narrative?: string
  /** 本片旁白的供应商(edge / openai / minimax / mimo / elevenlabs / volcengine);缺省用工作区的默认供应商 */
  voiceProvider?: string
  /** 本片旁白的音色:第一句定下后沿用 */
  voice?: string
  /** 本片语音回查用的语种(如 zh / en):第一句定下后沿用;缺省按文案判断 */
  voiceLanguage?: string
  createdAt?: string
}

/** 规划里的一行:计划里的一部片子。只是参考,不与任何片子绑定 */
export interface PlanRow {
  /** 小写字母、数字、连字符:对话里按它指代这一行 */
  id: string
  title: string
  /** 这一部要表达什么 */
  say?: string
  /** 预计秒数 */
  seconds?: number
}

/** 工作区层的整体规划:打算做哪些片子、每部表达什么。行的顺序就是制作顺序 */
export interface WorkspacePlan {
  /** 总述:这份规划怎么来的、要注意什么 */
  note?: string
  films: PlanRow[]
}

/** 用户在工作台手改过的规划部分:agent 的 update_plan 不覆盖它们 */
export interface PlanHuman {
  note?: boolean
  rows: string[]
}

export interface FilmEntry {
  name: string
  /** 绝对路径 */
  dir: string
}

export interface WorkspaceEntry {
  name: string
  dir: string
  films: FilmEntry[]
}

/** 工作区名、片子名只允许小写字母、数字、连字符 */
export function validName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(name)
}

/** 从一句话生成文件夹名:小写、连字符;取不出名字(比如全是中文)给 fallback */
export function slug(title: string, fallback: string): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  return validName(base) ? base : fallback
}

/** 文件夹名已被占用时顺延成 -2、-3 */
export function uniqueName(taken: Set<string>, wanted: string): string {
  const base = wanted.replace(/-\d+$/, '')
  for (let index = 1; ; index++) {
    const next = index === 1 ? wanted : `${base}-${index}`
    if (!taken.has(next) && validName(next)) return next
  }
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

const hasWorkspaceFile = (workspaceDir: string): boolean => existsSync(join(workspaceDir, WORKSPACE_FILE))

/**
 * 片子按创建时间排:先建的在上,新开的排在最后。
 * 早先按文件夹名字典序排,`film-10`、`film-11` 会插到 `film-2` 前面,新加的片子落在列表中间。
 * 读不到创建时间的(很老的片子)按文件夹名兜底,数字按大小比。
 */
function byCreatedAt(films: FilmEntry[]): FilmEntry[] {
  const created = new Map(films.map((film) => [film.name, readFilmMeta(film.dir).createdAt ?? '']))
  return [...films].sort((a, b) => {
    const left = created.get(a.name) ?? ''
    const right = created.get(b.name) ?? ''
    if (left !== right) return left < right ? -1 : 1
    return a.name.localeCompare(b.name, 'en', { numeric: true })
  })
}

/** 列出库根下的所有工作区及其片子(片子按创建时间,新的在最后) */
export function listWorkspaces(root: string): WorkspaceEntry[] {
  const base = resolve(root)
  if (!existsSync(base)) return []
  return readdirSync(base)
    .filter((name) => validName(name) && existsSync(join(base, name)) && statSync(join(base, name)).isDirectory())
    .sort()
    .map((name) => {
      const dir = join(base, name)
      const films: FilmEntry[] = []
      for (const film of readdirSync(dir).sort()) {
        const target = join(dir, film)
        if (validName(film) && existsSync(join(target, 'film.html'))) films.push({ name: film, dir: target })
      }
      return { name, dir, films: byCreatedAt(films) }
    })
    .filter((workspace) => workspace.films.length > 0 || hasWorkspaceFile(workspace.dir))
}

/** 找一部片子的文件夹;不存在返回 null */
export function findFilm(root: string, workspace: string, film: string): FilmEntry | null {
  if (!validName(workspace) || !validName(film)) return null
  return listWorkspaces(root).find((entry) => entry.name === workspace)?.films.find((entry) => entry.name === film) ?? null
}

/** 一部片子所属的工作区(按文件夹位置推断);不在工作区里时为 null */
export function workspaceOf(filmDir: string): WorkspaceEntry | null {
  const dir = resolve(filmDir)
  const parent = dirname(dir)
  const name = parent.split('/').pop() ?? ''
  if (!validName(name) || dir === parent) return null
  const workspace: WorkspaceEntry = { name, dir: parent, films: [] }
  for (const film of readdirSync(parent).sort()) {
    const target = join(parent, film)
    if (validName(film) && existsSync(join(target, 'film.html'))) workspace.films.push({ name: film, dir: target })
  }
  workspace.films = byCreatedAt(workspace.films)
  return workspace.films.length > 0 || hasWorkspaceFile(parent) ? workspace : null
}

export function readWorkspaceInfo(workspaceDir: string): WorkspaceInfo | null {
  const path = join(workspaceDir, WORKSPACE_FILE)
  return existsSync(path) ? readJson<WorkspaceInfo>(path, { name: basename(workspaceDir), createdAt: '' }) : null
}

/** 用户在工作台手改过的工作区层字段:agent 的 update_workspace 不覆盖它们 */
export function readHumanWorkspaceFields(workspaceDir: string): string[] {
  return readJson<string[]>(join(workspaceDir, WORKSPACE_HUMAN_FILE), [])
}

export function markHumanWorkspaceFields(workspaceDir: string, fields: string[]): void {
  const file = join(workspaceDir, WORKSPACE_HUMAN_FILE)
  mkdirSync(dirname(file), { recursive: true })
  const next = [...new Set([...readHumanWorkspaceFields(workspaceDir), ...fields])]
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`)
  renameSync(temp, file)
}

const PLAN_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

/**
 * 整理一份规划:行 id 不合法就按顺序补一个,标题缺省用 id,秒数只认正数。
 * strict 时行 id 重复直接报错(写的时候用);读的时候不 strict,重复的行只留第一条。
 */
function toPlan(input: unknown, strict: boolean): WorkspacePlan {
  const source = (input ?? {}) as { note?: unknown; films?: unknown }
  const note = typeof source.note === 'string' ? source.note.trim() : ''
  const rows = Array.isArray(source.films) ? (source.films as unknown[]).map((item) => (item ?? {}) as Record<string, unknown>) : []
  const explicit = new Set<string>()
  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (!PLAN_ID.test(id)) continue
    if (explicit.has(id)) {
      if (strict) throw new Error(`规划里行的 id 重复:${id}`)
      continue
    }
    explicit.add(id)
  }
  const taken = new Set(explicit)
  const emitted = new Set<string>()
  let counter = 0
  const films: PlanRow[] = []
  for (const row of rows) {
    let id = typeof row.id === 'string' ? row.id.trim() : ''
    if (!PLAN_ID.test(id)) {
      do {
        counter += 1
        id = `p-${String(counter).padStart(2, '0')}`
      } while (taken.has(id))
      taken.add(id)
    } else if (emitted.has(id)) continue
    emitted.add(id)
    const title = typeof row.title === 'string' ? row.title.trim() : ''
    const say = typeof row.say === 'string' ? row.say.trim() : ''
    const seconds = Number(row.seconds)
    films.push({
      id,
      title: title || id,
      ...(say ? { say } : {}),
      ...(Number.isFinite(seconds) && seconds > 0 ? { seconds: Math.round(seconds) } : {}),
    })
  }
  return { ...(note ? { note } : {}), films }
}

/** 把一份规划整理成能落盘的形状;行 id 重复会报错 */
export function normalizePlan(input: unknown): WorkspacePlan {
  return toPlan(input, true)
}

/** 读工作区层的规划;没有这份文件就是一份空的 */
export function readPlan(workspaceDir: string): WorkspacePlan {
  const path = join(workspaceDir, WORKSPACE_PLAN_FILE)
  if (!existsSync(path)) return { films: [] }
  try {
    return toPlan(JSON.parse(readFileSync(path, 'utf8')), false)
  } catch {
    return { films: [] }
  }
}

export function writePlan(workspaceDir: string, plan: WorkspacePlan): void {
  mkdirSync(dirname(join(workspaceDir, WORKSPACE_PLAN_FILE)), { recursive: true })
  const target = join(workspaceDir, WORKSPACE_PLAN_FILE)
  const temp = `${target}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(plan, null, 2)}\n`)
  renameSync(temp, target)
}

/** 用户在工作台手改过的规划:总述与行的 id */
export function readHumanPlan(workspaceDir: string): PlanHuman {
  const raw = readJson<{ note?: unknown; rows?: unknown }>(join(workspaceDir, PLAN_HUMAN_FILE), {})
  return {
    ...(raw.note === true ? { note: true } : {}),
    rows: Array.isArray(raw.rows) ? raw.rows.filter((id): id is string => typeof id === 'string') : [],
  }
}

export function markHumanPlan(workspaceDir: string, human: { note?: boolean; rows?: string[] }): void {
  const file = join(workspaceDir, PLAN_HUMAN_FILE)
  mkdirSync(dirname(file), { recursive: true })
  const before = readHumanPlan(workspaceDir)
  const next: PlanHuman = {
    ...(before.note === true || human.note === true ? { note: true } : {}),
    rows: [...new Set([...before.rows, ...(human.rows ?? [])])],
  }
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`)
  renameSync(temp, file)
}

export function writeWorkspaceInfo(workspaceDir: string, info: WorkspaceInfo): void {
  mkdirSync(dirname(join(workspaceDir, WORKSPACE_FILE)), { recursive: true })
  const target = join(workspaceDir, WORKSPACE_FILE)
  const temp = `${target}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(info, null, 2)}\n`)
  renameSync(temp, target)
}

export function readFilmMeta(filmDir: string): FilmMeta {
  return readJson<FilmMeta>(join(filmDir, FILM_META_FILE), {})
}

export function writeFilmMeta(filmDir: string, meta: FilmMeta): void {
  mkdirSync(dirname(join(filmDir, FILM_META_FILE)), { recursive: true })
  const target = join(filmDir, FILM_META_FILE)
  const temp = `${target}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(meta, null, 2)}\n`)
  renameSync(temp, target)
}

function basename(dir: string): string {
  return dir.split('/').filter(Boolean).pop() ?? dir
}

/** 硬链接优先(同一磁盘上不占空间);不行就复制。OpenFilm 不接受软链接,所以不用软链接 */
export function linkOrCopy(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true })
  if (existsSync(target)) return
  try {
    linkSync(source, target)
  } catch {
    copyFileSync(source, target)
  }
}

/** 把 source 下的文件按同样的目录结构链过去:assets/lib、assets/fonts 这类子目录不能丢 */
function linkDirFiles(source: string, target: string): void {
  if (!existsSync(source)) return
  for (const name of readdirSync(source)) {
    const full = join(source, name)
    if (statSync(full).isDirectory()) linkDirFiles(full, join(target, name))
    else linkOrCopy(full, join(target, name))
  }
}

/** 建工作区 */
export function createWorkspace(root: string, name: string, info: Omit<WorkspaceInfo, 'name' | 'createdAt'> = {}): WorkspaceEntry {
  if (!validName(name)) throw new Error('工作区名只用小写字母、数字、连字符')
  const dir = join(resolve(root), name)
  if (existsSync(dir)) throw new Error(`已经有这个名字的工作区或文件夹:${name}`)
  mkdirSync(dir, { recursive: true })
  writeWorkspaceInfo(dir, { ...info, name, createdAt: new Date().toISOString() })
  return { name, dir, films: [] }
}

/**
 * 在工作区里建一部片子。variantOf 给出时是变体:复制那部片子的剪辑单、页面、脚本、文档,
 * 素材与分段缓存硬链接过来,所以没改到的段直接复用,agent 只重做要变的部分。
 */
export function addFilm(root: string, workspace: string, name: string, options: { variantOf?: string; label?: string; brief?: string; topic?: string; narrative?: string } = {}): FilmEntry {
  if (!validName(name)) throw new Error('片子名只用小写字母、数字、连字符')
  const parent = listWorkspaces(root).find((entry) => entry.name === workspace)
  if (!parent) throw new Error(`工作区不存在:${workspace}`)
  const dir = join(parent.dir, name)
  if (existsSync(dir)) throw new Error(`这个工作区里已经有这个名字的片子或文件夹:${name}`)
  const source = options.variantOf ? parent.films.find((entry) => entry.name === options.variantOf) : null
  if (options.variantOf && !source) throw new Error(`找不到要复用的片子:${options.variantOf}`)
  mkdirSync(dir, { recursive: true })
  if (source) {
    for (const file of listSourceFiles(source.dir, [dir])) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      copyFileSync(join(source.dir, file), join(dir, file))
    }
    // 手改、门禁、致谢随片子带走;缓存与对话不带
    for (const state of ['overrides.json', 'checkpoints.json', 'credits.json', 'review.json']) {
      const from = join(source.dir, STATE_DIR, state)
      if (existsSync(from)) linkOrCopy(from, join(dir, STATE_DIR, state))
    }
    linkDirFiles(join(source.dir, STATE_DIR, 'cache', 'render'), join(dir, STATE_DIR, 'cache', 'render'))
  } else {
    writeFileInProject(dir, 'film.html', serializeFilm(createFilm()))
  }
  // 工作区层的共享素材每部片子都带一份;变体还要带上原片自己生成的素材
  linkDirFiles(join(parent.dir, 'assets'), join(dir, 'assets'))
  if (source) linkDirFiles(join(source.dir, 'assets'), join(dir, 'assets'))
  writeFilmMeta(dir, {
    createdAt: new Date().toISOString(),
    ...(source ? { variantOf: source.name } : {}),
    ...(options.label ? { label: options.label } : {}),
    ...(options.brief ? { brief: options.brief } : {}),
    ...(options.topic ? { topic: options.topic } : {}),
    ...(options.narrative ? { narrative: options.narrative } : {}),
  })
  return { name, dir }
}

/**
 * 一部片子里会被复制、入快照的源文件(相对路径);素材、成片、状态目录不算。
 * skip 里给出的文件夹(绝对路径)不进去。
 */
export function listSourceFiles(filmDir: string, skip: string[] = []): string[] {
  const out: string[] = []
  const walk = (folder: string, rel: string): void => {
    for (const name of readdirSync(folder).sort()) {
      if (SKIP_DIRS.has(name) || SKIP_FILE.test(name)) continue
      const full = join(folder, name)
      if (!statSync(full).isDirectory()) {
        out.push(`${rel}${name}`)
        continue
      }
      // 里面直接有 film.html 的是别的片子的文件夹,不是自己的页面
      if (skip.includes(full) || existsSync(join(full, 'film.html'))) continue
      walk(full, `${rel}${name}/`)
    }
  }
  walk(filmDir, '')
  return out
}

/** 把片子文件夹改名 */
export function renameFilm(root: string, workspace: string, film: string, next: string): FilmEntry {
  if (!validName(next)) throw new Error('片子名只用小写字母、数字、连字符')
  const entry = findFilm(root, workspace, film)
  if (!entry) throw new Error(`找不到片子:${film}`)
  const target = join(dirname(entry.dir), next)
  if (existsSync(target)) throw new Error(`这个工作区里已经有这个名字的片子或文件夹:${next}`)
  renameSync(entry.dir, target)
  return { ...entry, name: next, dir: target }
}

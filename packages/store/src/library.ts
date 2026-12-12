// @motionshot/store — 库的业务操作:建工作区、建片子、改名、删、照案例开工。
// 库是状态的权威,文件是内容的权威:内容先落、状态后写。反过来(状态说东西在、内容没了)才是危险方向。
// 工作区与片子的列表是派生索引:磁盘上有哪些文件夹才是权威,库里的行跟着它走。
// sync 只补缺的行、不删行:门禁与手改是纯库数据,删掉一行它们就跟着没了。
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  addFilm,
  caseFilmDir,
  createWorkspace,
  listSourceFiles,
  listWorkspaces,
  readCase,
  readFilmMeta,
  readWorkspaceInfo,
  renameFilm,
  slug,
  uniqueName,
  validName,
  writeFilmMeta,
  type WorkspaceInfo,
} from '@motionshot/protocol'
import { decisionStore } from './decision-store.js'
import type { SqlDriver } from './driver.js'
import { libraryStore } from './library-store.js'
import type { DecisionStore, LibraryStore } from './store.js'
import { exportFilmState, importFilmState, type FilmState, type ImportedFilm } from './transfer.js'
import type { FilmRow, WorkspaceRow } from './types.js'

/** 建片子时带的信息:落进片子自己的 film.json */
export interface FilmOptions {
  /** 做同工作区里哪部片子的变体(目录名) */
  variantOf?: string
  label?: string
  brief?: string
  topic?: string
  narrative?: string
}

/** 一个工作区与它下面的片子在库里的行 */
export interface LibraryEntry {
  workspace: WorkspaceRow
  films: FilmRow[]
}

export interface LibraryService {
  /** 库根:<用户给的目录>/.motionshot */
  readonly root: string
  readonly library: LibraryStore
  readonly decisions: DecisionStore
  /** 库里的全部行(磁盘上已经不在的也留着:门禁与手改是纯库数据) */
  list(): LibraryEntry[]
  findWorkspace(slug: string): WorkspaceRow | null
  findFilm(workspace: string, film: string): { workspace: WorkspaceRow; film: FilmRow } | null
  /** 让库里的行跟上磁盘:磁盘上有的工作区与片子,库里缺行就补上;只补不删。返回磁盘上有的那些 */
  sync(): LibraryEntry[]
  createWorkspace(input: { name: string; info?: Omit<WorkspaceInfo, 'name' | 'createdAt'> }): WorkspaceRow
  createFilm(input: { workspace: string; name: string; options?: FilmOptions }): FilmRow
  renameFilm(workspace: string, film: string, next: string): FilmRow
  deleteFilm(workspace: string, film: string): void
  deleteWorkspace(workspace: string): void
  /** 用一个案例开工:建工作区与片子,把案例的源文件与素材带过去;成片、状态、对话不带 */
  forkCase(casesDir: string, id: string, name?: string): { workspace: WorkspaceRow; film: FilmRow }
  /** 导出包:片子目录(含它自己的 .state/)拷到 target/film,状态行写进 target/state.json */
  exportFilm(input: { workspace: string; film: string; target: string }): FilmState
  /** 导入一个导出包:UUID 保持不变;与库里的行冲突时按「新建副本」处理,不覆盖 */
  importFilm(input: { source: string }): ImportedFilm
}

/** 文件里记的创建时间;没有或读不到就按现在算 */
const createdAtOf = (value: string | undefined): { createdAt?: string } => (value ? { createdAt: value } : {})

export function libraryService(root: string, driver: SqlDriver): LibraryService {
  const library = libraryStore(driver)
  const decisions = decisionStore(driver)

  const sync = (): LibraryEntry[] =>
    listWorkspaces(root).map((entry) => {
      const workspace =
        library.findWorkspace(entry.name) ?? library.createWorkspace({ slug: entry.name, ...createdAtOf(readWorkspaceInfo(entry.dir)?.createdAt) })
      const rows = new Map(library.listFilms(workspace.id).map((row) => [row.slug, row]))
      const films = entry.films.map((film) => rows.get(film.name) ?? library.createFilm({ workspaceId: workspace.id, slug: film.name, ...createdAtOf(readFilmMeta(film.dir).createdAt) }))
      return { workspace, films }
    })

  /** 已经占用的工作区名:库里的行与库根下已有的文件夹(空文件夹也算,建不了同名工作区) */
  const takenWorkspaceNames = (): Set<string> => {
    const names = new Set(library.listWorkspaces().map((row) => row.slug))
    for (const name of existsSync(root) ? readdirSync(root) : []) {
      if (validName(name) && statSync(join(root, name)).isDirectory()) names.add(name)
    }
    return names
  }

  const requireFilm = (workspace: string, film: string): { workspace: WorkspaceRow; film: FilmRow } => {
    const parent = library.findWorkspace(workspace)
    const row = parent ? library.findFilm(parent.id, film) : null
    if (!parent || !row) throw new Error(`找不到片子:${workspace}/${film}`)
    return { workspace: parent, film: row }
  }

  const service: LibraryService = {
    root,
    library,
    decisions,

    list: () => library.listWorkspaces().map((workspace) => ({ workspace, films: library.listFilms(workspace.id) })),

    findWorkspace: (name) => library.findWorkspace(name),

    findFilm: (workspace, film) => {
      const parent = library.findWorkspace(workspace)
      const row = parent ? library.findFilm(parent.id, film) : null
      return parent && row ? { workspace: parent, film: row } : null
    },

    sync,

    createWorkspace: ({ name, info }) => {
      const entry = createWorkspace(root, name, info)
      try {
        return library.createWorkspace({ slug: name })
      } catch (error) {
        rmSync(entry.dir, { recursive: true, force: true })
        throw error
      }
    },

    createFilm: ({ workspace, name, options = {} }) => {
      // 磁盘上已有的片子先补上行:agent 开的片子、用户拷进来的文件夹都算
      sync()
      const parent = library.findWorkspace(workspace)
      if (!parent) throw new Error(`工作区不存在:${workspace}`)
      const source = options.variantOf ? library.findFilm(parent.id, options.variantOf) : null
      if (options.variantOf && !source) throw new Error(`找不到要复用的片子:${options.variantOf}`)
      const entry = addFilm(root, workspace, name, options)
      try {
        const film = library.createFilm({
          workspaceId: parent.id,
          slug: name,
          ...(source ? { variantOf: source.id, reviewRounds: source.reviewRounds } : {}),
        })
        // 变体沿用来源片子的人工决定:门禁与手改
        if (source) decisions.copy(source.id, film.id)
        return film
      } catch (error) {
        rmSync(entry.dir, { recursive: true, force: true })
        throw error
      }
    },

    renameFilm: (workspace, film, next) => {
      sync()
      const found = requireFilm(workspace, film)
      renameFilm(root, workspace, film, next)
      try {
        return library.renameFilm(found.film.id, next)
      } catch (error) {
        renameFilm(root, workspace, next, film)
        throw error
      }
    },

    deleteFilm: (workspace, film) => {
      sync()
      const found = requireFilm(workspace, film)
      // 变体是独立的片子:来源没了它们还在,只是不再是谁的变体(先改内容,再撤状态)
      for (const row of library.listFilms(found.workspace.id)) {
        if (row.variantOf !== found.film.id) continue
        const dir = join(root, workspace, row.slug)
        if (readFilmMeta(dir).variantOf === undefined) continue
        writeFilmMeta(dir, { ...readFilmMeta(dir), variantOf: undefined })
      }
      // 先撤状态再删内容:崩在中间只留下一个没人认的文件夹,列表不会指向一部已经不存在的片子
      library.deleteFilm(found.film.id)
      rmSync(join(root, workspace, film), { recursive: true, force: true })
    },

    deleteWorkspace: (workspace) => {
      sync()
      const row = library.findWorkspace(workspace)
      if (!row) throw new Error(`工作区不存在:${workspace}`)
      library.deleteWorkspace(row.id)
      rmSync(join(root, workspace), { recursive: true, force: true })
    },

    forkCase: (casesDir, id, name) => {
      const info = readCase(casesDir, id)
      if (!info) throw new Error(`没有这个案例:${id}`)
      const source = caseFilmDir(casesDir, id)
      if (!existsSync(join(source, 'film.html'))) throw new Error(`案例 ${id} 缺片子文件夹:${source}`)
      const workspaceName = uniqueName(takenWorkspaceNames(), name && validName(name) ? name : slug(info.id, info.id))
      const workspace = service.createWorkspace({
        name: workspaceName,
        info: {
          title: info.title,
          description: info.description || info.say,
          ...(info.background ? { background: info.background } : {}),
          ...(info.intent ? { intent: info.intent } : {}),
          ...(info.platform ? { platform: info.platform } : {}),
          ...(info.style ? { style: info.style } : {}),
        },
      })
      const film = service.createFilm({ workspace: workspaceName, name: 'main', options: { label: info.title, brief: info.say } })
      const dir = join(root, workspaceName, film.slug)
      for (const file of listSourceFiles(source)) {
        const target = join(dir, file)
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(join(source, file), target)
      }
      // 素材按内容命名,硬链接过来不占空间
      const assets = join(source, 'assets')
      if (existsSync(assets)) {
        for (const file of readdirSync(assets)) {
          const from = join(assets, file)
          if (!statSync(from).isFile()) continue
          const to = join(dir, 'assets', file)
          mkdirSync(dirname(to), { recursive: true })
          if (existsSync(to)) continue
          try {
            linkSync(from, to)
          } catch {
            copyFileSync(from, to)
          }
        }
      }
      return { workspace, film }
    },

    exportFilm: ({ workspace, film, target }) => {
      sync()
      const found = requireFilm(workspace, film)
      mkdirSync(target, { recursive: true })
      cpSync(join(root, workspace, film), join(target, 'film'), { recursive: true })
      const state = exportFilmState(driver, found.film.id)
      writeFileSync(join(target, 'state.json'), `${JSON.stringify(state, null, 2)}\n`)
      return state
    },

    importFilm: ({ source }) => {
      sync()
      const state = JSON.parse(readFileSync(join(source, 'state.json'), 'utf8')) as FilmState
      const imported = importFilmState(driver, state)
      const dir = join(root, imported.workspace.slug, imported.film.slug)
      try {
        mkdirSync(dirname(dir), { recursive: true })
        cpSync(join(source, 'film'), dir, { recursive: true })
      } catch (error) {
        // 内容没落下来:刚写的行撤掉,不留一部指向空文件夹的片子
        library.deleteFilm(imported.film.id)
        rmSync(dir, { recursive: true, force: true })
        throw error
      }
      return imported
    },
  }
  return service
}

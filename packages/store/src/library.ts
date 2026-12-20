// @motionshot/store — 库的业务操作:建工作区、建片子、改名、删、照案例开工。
// 库是状态的权威,文件是内容的权威:内容先落、状态后写。反过来(状态说东西在、内容没了)才是危险方向。
// 工作区与片子的列表是派生索引:磁盘上有哪些文件夹才是权威,库里的行跟着它走。
// sync 只补缺的行、不删行:门禁与手改是纯库数据,删掉一行它们就跟着没了。
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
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
  /**
   * 从目录导入一部片子。带 state.json 的导出包走完整导入(UUID 与库状态保持不变,冲突按副本处理);
   * 没有 state.json 的普通片子目录(或者少了状态行的导出包)只导内容:按目录名或片名建工作区与片子,
   * 重名顺延,不覆盖已有的东西。workspace 给定时放进那个工作区(不存在就建),name 给定时用作片子文件夹名
   */
  importFilm(input: { source: string; workspace?: string; name?: string }): ImportedFilm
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

    importFilm: ({ source, workspace, name }) => {
      sync()
      const input = resolve(source)
      if (!existsSync(input) || !statSync(input).isDirectory()) throw new Error(`要导入的目录不存在:${source}`)
      // 导出包:state.json + film/。UUID 与库里的状态行(门禁、手改、对话、渲染记录)原样搬进来
      if (existsSync(join(input, 'state.json'))) {
        if (!existsSync(join(input, 'film'))) throw new Error(`导出包里缺 film/ 目录:${input}`)
        const state = JSON.parse(readFileSync(join(input, 'state.json'), 'utf8')) as FilmState
        const imported = importFilmState(driver, state)
        const dir = join(root, imported.workspace.slug, imported.film.slug)
        try {
          mkdirSync(dirname(dir), { recursive: true })
          cpSync(join(input, 'film'), dir, { recursive: true })
        } catch (error) {
          // 内容没落下来:刚写的行撤掉,不留一部指向空文件夹的片子
          library.deleteFilm(imported.film.id)
          rmSync(dir, { recursive: true, force: true })
          throw error
        }
        return { ...imported, withState: true }
      }
      // 没有 state.json:普通片子文件夹,或者导出包少了状态行(film/ 子目录就是片子)
      const filmDir = existsSync(join(input, 'film.html')) ? input : existsSync(join(input, 'film', 'film.html')) ? join(input, 'film') : null
      if (!filmDir) throw new Error(`这个目录里没有片子(缺 film.html):${input}`)
      const meta = readFilmMeta(filmDir)
      // 导出包里的 film 是个通用文件夹名:片名退回上一级目录名
      const folder = basename(filmDir) === 'film' && filmDir !== input ? basename(input) : basename(filmDir)
      const label = meta.label?.trim() || folder
      const explicitWorkspace = workspace?.trim()
      const wantedWorkspace = explicitWorkspace || slug(label, 'imported')
      if (!validName(wantedWorkspace)) throw new Error('工作区名只用小写字母、数字、连字符')
      const explicitName = name?.trim()
      if (explicitName && !validName(explicitName)) throw new Error('片子名只用小写字母、数字、连字符')

      // 同名工作区已存在就并进去;新建时顺延规避已有文件夹与库里还留着的行
      let workspaceRow: WorkspaceRow
      let workspaceCreated = false
      const reuse = listWorkspaces(root).find((entry) => entry.name === wantedWorkspace)
      if (reuse) {
        const row = library.findWorkspace(reuse.name)
        if (!row) throw new Error(`库里没有这个工作区:${reuse.name}`)
        workspaceRow = row
      } else {
        const workspaceSlug = explicitWorkspace ? wantedWorkspace : uniqueName(takenWorkspaceNames(), wantedWorkspace)
        workspaceRow = service.createWorkspace({ name: workspaceSlug, info: { title: label } })
        library.refreshWorkspace(workspaceRow.id, { title: label, description: null })
        workspaceRow = library.findWorkspace(workspaceSlug) ?? workspaceRow
        workspaceCreated = true
      }

      const parentDir = join(root, workspaceRow.slug)
      const taken = new Set<string>([
        ...(existsSync(parentDir) ? readdirSync(parentDir) : []),
        ...library.listFilms(workspaceRow.id).map((row) => row.slug),
      ])
      // 新开的工作区按惯例放 main(没指定工作区时也按这部片子建一个工作区);
      // 并进已有的工作区就按片名起;重名顺延成 -2、-3
      const wantedFilm = explicitName || (workspaceCreated || !explicitWorkspace ? 'main' : slug(label, 'film'))
      const filmSlug = uniqueName(taken, wantedFilm)
      const target = join(parentDir, filmSlug)
      const rollback = (): void => {
        rmSync(target, { recursive: true, force: true })
        if (!workspaceCreated) return
        library.deleteWorkspace(workspaceRow.id)
        rmSync(parentDir, { recursive: true, force: true })
      }
      try {
        mkdirSync(parentDir, { recursive: true })
        cpSync(filmDir, target, { recursive: true })
        const film = library.createFilm({ workspaceId: workspaceRow.id, slug: filmSlug })
        // 不带 .state/film.json 的片子补一份:片名留在这里,重开索引时标题不会丢
        if (!meta.label?.trim()) writeFilmMeta(target, { ...meta, label, createdAt: meta.createdAt ?? new Date().toISOString() })
        library.refreshFilm(film.id, { label, status: 'empty', seconds: null, thumb: null })
        return {
          workspace: library.findWorkspace(workspaceRow.slug) ?? workspaceRow,
          film: library.findFilmById(film.id) ?? film,
          copied: false,
          withState: false,
        }
      } catch (error) {
        rollback()
        throw error
      }
    },
  }
  return service
}

// @motionshot/agent — 片子工作区:一个片子文件夹(OpenFilm 眼里的 project)加一份 .motionshot/ 状态。
// 状态全部是可读的 JSON,agent 不直接碰它,只通过工具读写。
//   cache.json       内容寻址缓存(只缓存确定性步骤)
//   overrides.json   人工手改,put_film 时按片段合并回剪辑单,agent 覆盖不掉
//   checkpoints.json 门禁:阶段是否被人批准;批准只能来自用户,不能来自 agent
//   review.json      审查轮次(最多两轮,之后带警告交付)
//   credits.json    第三方素材与许可
//   decisions.jsonl  决策日志,只追加
//   history/<n>/     每轮返修前的快照,撤销用
//   drafts/<n>/      返修中的草稿:这一轮的所有改动先落在这里,模型交付且片子合规才合并回去
//   draft.json       当前草稿的标记:id、标签、对应的快照
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { FILM_FILE, createFilm, linkOrCopy, readProject, serializeFilm, writeFileInProject, type CheckpointDecision, type Issue, type Override, type PlanOption, type StyleOption } from '@motionshot/protocol'

export const STATE_DIR = '.motionshot'
/** 快照时跳过的目录与产物 */
const SKIP_DIRS = new Set(['.openfilm', STATE_DIR, '.git', 'node_modules'])
const SKIP_FILE = /\.(mp4|mov|webm|tmp-\d+)$/
/**
 * 入草稿、合并回去时整份带走的状态(conversation.jsonl 是人侧对话日志;conversation.json 是旧投影,只为兼容老片子)。
 * 工具写进 .motionshot/ 的状态都要列在这里:漏掉一个,草稿合并时它就随草稿目录一起没了。
 * 事实台账、配音索引、长片记忆与字体记录曾经这样丢过——下一轮读不到台账,也不知道旁白已经生成过。
 */
const DRAFT_STATE_FILES = ['cache.json', 'conversation.jsonl', 'conversation.json', 'checkpoints.json', 'review.json', 'credits.json', 'overrides.json', 'stills.json', 'research.json', 'voice-index.json', 'memory.json', 'fonts.json', 'music.json']
/** 入草稿、合并回去时只增不减的缓存(文件按内容命名) */
const DRAFT_STATE_CACHES = ['cache', 'stills']
const MEDIA_FILE = /\.(mp4|mov|webm)$/
/** 快照里记"拍快照时有哪些成片"的清单 */
const OUTPUTS_FILE = '.outputs'

export interface DraftInfo {
  id: number
  /** 这一轮的用户消息(截断) */
  label: string
  /** 开工前的快照 */
  snapshot: number
  startedAt: string
}

export type UndoResult = { kind: 'draft'; label: string } | { kind: 'snapshot'; id: number; label: string }

export type Stage = 'treatment' | 'look' | 'sample' | `chapter:${string}`

/** 长片的章:进度落盘,中断后从断点接着做 */
export interface Chapter {
  /** 小写字母、数字、连字符 */
  id: string
  title: string
  /** 这一章的秒数 */
  seconds: number
  status: 'todo' | 'making' | 'approved' | 'rendered'
  approvedAt?: string
}

export interface Checkpoints {
  [stage: string]: {
    approved?: boolean
    at: string
    summary?: string
    /** 用户在提案里选中的那一版;主区、进度与审批都读它 */
    decision?: CheckpointDecision
  }
}

export interface Cache {
  /** 工具调用键 → 产物路径 */
  refs: Record<string, string>
  /** 上次成功渲染:键与输出 */
  film: { key: string; out: string } | null
  /** 上次整片渲染失败:旧成片还在,但已不是这一版剪辑单的产物 */
  failed?: { at: string; out: string; message: string } | null
}

export interface Credit {
  file: string
  source: string
  license: string
  author?: string
  url?: string
}

export interface Decision {
  at: string
  category: string
  subject: string
  choice: string
  reason?: string
  /** 托管替用户做的决定:批准或选择不是用户点的,事后要能查出来 */
  auto?: boolean
}

const SOURCE_EXTENSIONS = /\.(html|js|css|md|txt|json|vtt|srt|wav|mp3|ogg|png|jpe?g|webp|svg|gif|mp4|mov|webm)$/
/**
 * assets/ 下算「这部片子自己写的」的文本文件:绘图库、样式、数据。
 * 工具落的素材不在其中:旁白与配乐是 mp3/vtt/wav,图片视频是 png/jpg/mp4,库与字体在 assets/lib 与 assets/fonts。
 */
const AUTHORED_ASSET_EXTENSIONS = /\.(html?|m?js|css|json|svg|txt|md)$/i

function atomicWrite(target: string, content: string): void {
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.tmp-${process.pid}`
  writeFileSync(temp, content)
  renameSync(temp, target)
}

export function shortHash(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16)
}

function bytesHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16)
}

/** 入快照的源文件;素材、成片、状态目录与写入中的临时文件都跳过 */
function walkSource(folder: string, relDir: string, visit: (relDir: string, name: string) => void): void {
  for (const name of readdirSync(folder)) {
    if (SKIP_DIRS.has(name) || SKIP_FILE.test(name) || name === 'assets' || name === '.label' || name === OUTPUTS_FILE) continue
    const full = join(folder, name)
    if (statSync(full).isDirectory()) walkSource(full, `${relDir}${name}/`, visit)
    else visit(relDir, name)
  }
}

/**
 * 草稿里的成片与样片:不在源文件快照里,合并时要按原路径搬回去。
 * 输出可以带子目录(render_film 的 out),所以这里也只能递归。
 */
function walkMedia(folder: string, relDir: string, visit: (relDir: string, name: string) => void): void {
  for (const name of readdirSync(folder)) {
    if (SKIP_DIRS.has(name) || name === 'assets') continue
    const full = join(folder, name)
    if (statSync(full).isDirectory()) walkMedia(full, `${relDir}${name}/`, visit)
    else if (MEDIA_FILE.test(name)) visit(relDir, name)
  }
}

/** 把一个文件夹里的文件硬链接(不行就复制)到另一个文件夹;已有的不动 */
function linkTree(source: string, target: string): void {
  if (!existsSync(source)) return
  for (const name of readdirSync(source)) {
    const from = join(source, name)
    if (statSync(from).isDirectory()) linkTree(from, join(target, name))
    else linkOrCopy(from, join(target, name))
  }
}

export class FilmWorkspace {
  /** 片子真正的文件夹:用户看的、交付的都是它 */
  readonly home: string

  constructor(filmDir: string) {
    this.home = resolve(filmDir)
    mkdirSync(this.home, { recursive: true })
  }

  /**
   * 现在干活用的文件夹:返修进行中是草稿,否则是真正的文件夹。
   * 工具、页面、剪辑单的读写都跟着它走;工作台给人看的也是它(能看见 agent 正在做的)。
   */
  get dir(): string {
    return this.inDraft ? this.draftDir : this.home
  }

  /** 草稿标记每次现读:别的进程(命令行、另一个工作台)开了或丢了草稿也看得见 */
  private get marker(): DraftInfo | null {
    return this.readHome<DraftInfo | null>('draft.json', null)
  }

  get draftDir(): string {
    return join(this.home, STATE_DIR, 'drafts', String(this.marker?.id ?? ''))
  }

  get inDraft(): boolean {
    return this.marker !== null && existsSync(this.draftDir)
  }

  get stateDir(): string {
    return join(this.dir, STATE_DIR)
  }

  /** 成片的缺省文件名按真正的文件夹取名(草稿文件夹是数字,不能拿来当片名) */
  outName(): string {
    return `${this.home.split('/').filter(Boolean).pop() ?? 'film'}.mp4`
  }

  draft(): DraftInfo | null {
    return this.inDraft ? this.marker : null
  }

  /** 片子现在的 error 级校验问题(剪辑单读不了也算) */
  errors(): Issue[] {
    if (!existsSync(join(this.dir, FILM_FILE))) return []
    try {
      return readProject(this.dir).issues.filter((issue) => issue.level === 'error')
    } catch (error) {
      return [{ level: 'error', message: `读不了剪辑单:${error instanceof Error ? error.message : String(error)}` }]
    }
  }

  /**
   * 开始一轮返修的草稿:把当前文件复制一份到 drafts/<n>/(素材与分段缓存硬链接,不占空间),
   * 之后这一轮的改动都落在草稿里,真正的文件夹保持开工前的样子。
   */
  beginDraft(label: string, snapshot: number): DraftInfo {
    if (this.inDraft) this.discardDraft()
    const drafts = join(this.home, STATE_DIR, 'drafts')
    const id = Math.max(0, ...(existsSync(drafts) ? readdirSync(drafts).map(Number).filter(Number.isFinite) : [])) + 1
    const dir = join(this.home, STATE_DIR, 'drafts', String(id))
    mkdirSync(dir, { recursive: true })
    walkSource(this.home, '', (relDir, name) => {
      const dest = join(dir, relDir, name)
      mkdirSync(dirname(dest), { recursive: true })
      cpSync(join(this.home, relDir, name), dest)
    })
    linkTree(join(this.home, 'assets'), join(dir, 'assets'))
    // 草稿的状态目录要先建好:真目录里有状态文件时,cpSync 到不存在的目录会直接报错
    mkdirSync(join(dir, STATE_DIR), { recursive: true })
    for (const name of DRAFT_STATE_FILES) {
      const from = join(this.home, STATE_DIR, name)
      if (existsSync(from)) cpSync(from, join(dir, STATE_DIR, name))
    }
    for (const name of DRAFT_STATE_CACHES) linkTree(join(this.home, STATE_DIR, name), join(dir, STATE_DIR, name))
    const info: DraftInfo = { id, label, snapshot, startedAt: new Date().toISOString() }
    mkdirSync(join(this.home, STATE_DIR), { recursive: true })
    atomicWrite(join(this.home, STATE_DIR, 'draft.json'), `${JSON.stringify(info, null, 2)}\n`)
    return info
  }

  /**
   * 把草稿合并回真正的文件夹:这一轮改动的文件、新建的素材、成片、状态都回去;
   * 草稿里删掉而快照里有的文件一并撤掉。只应在片子合规时调用。
   */
  commitDraft(): boolean {
    if (!this.inDraft) return false
    const draft = this.draftDir
    const homeState = join(this.home, STATE_DIR)
    const kept = new Set<string>()
    walkSource(draft, '', (relDir, name) => {
      const rel = `${relDir}${name}`
      kept.add(rel)
      const dest = join(this.home, relDir, name)
      mkdirSync(dirname(dest), { recursive: true })
      cpSync(join(draft, relDir, name), dest)
    })
    const stale: string[] = []
    const before = join(homeState, 'history', String(this.draft()?.snapshot ?? ''))
    if (existsSync(before)) {
      walkSource(before, '', (relDir, name) => {
        if (!kept.has(`${relDir}${name}`)) stale.push(`${relDir}${name}`)
      })
    }
    for (const file of stale) rmSync(join(this.home, file), { force: true })
    linkTree(join(draft, 'assets'), join(this.home, 'assets'))
    for (const name of DRAFT_STATE_CACHES) linkTree(join(draft, STATE_DIR, name), join(homeState, name))
    walkMedia(draft, '', (relDir, name) => {
      const dest = join(this.home, relDir, name)
      mkdirSync(dirname(dest), { recursive: true })
      renameSync(join(draft, relDir, name), dest)
    })
    for (const name of DRAFT_STATE_FILES) {
      const from = join(draft, STATE_DIR, name)
      if (!existsSync(from)) continue
      rmSync(join(homeState, name), { force: true })
      renameSync(from, join(homeState, name))
    }
    // 这一轮的决策接在日志后面
    const decisions = join(draft, STATE_DIR, 'decisions.jsonl')
    if (existsSync(decisions)) appendFileSync(join(homeState, 'decisions.jsonl'), readFileSync(decisions))
    rmSync(draft, { recursive: true, force: true })
    rmSync(join(homeState, 'draft.json'), { force: true })
    return true
  }

  /** 丢掉草稿与它对应的快照,真正的文件夹没被动过 */
  discardDraft(): boolean {
    if (!this.inDraft) return false
    const snapshot = this.draft()?.snapshot
    rmSync(this.draftDir, { recursive: true, force: true })
    if (snapshot !== undefined) rmSync(join(this.home, STATE_DIR, 'history', String(snapshot)), { recursive: true, force: true })
    rmSync(join(this.home, STATE_DIR, 'draft.json'), { force: true })
    return true
  }

  /**
   * 撤销最近一轮:返修还在草稿里(模型没交付、或片子不合规没合并)就丢掉草稿;
   * 否则回到最近一份快照之前的版本。没有可撤销的返回 null。
   */
  undo(): UndoResult | null {
    if (this.inDraft) {
      const label = this.draft()?.label ?? ''
      this.discardDraft()
      return { kind: 'draft', label }
    }
    const last = this.snapshots().at(-1)
    if (!last) return null
    this.restoreSnapshot(last.id)
    return { kind: 'snapshot', ...last }
  }

  /** 片子根内的绝对路径;拒绝落到片子外 */
  path(file: string): string {
    const target = resolve(this.dir, file)
    if (target !== this.dir && !target.startsWith(this.dir + '/')) throw new Error(`路径落在片子外:${file}`)
    return target
  }

  /** 片子相对路径(正斜杠) */
  rel(target: string): string {
    return relative(this.dir, target).split('\\').join('/')
  }

  /** 真正文件夹里的状态文件(不看草稿);写了标记但文件夹还没建好时返回缺省值 */
  readHome<T>(name: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(join(this.home, STATE_DIR, name), 'utf8')) as T
    } catch {
      return fallback
    }
  }

  readJson<T>(name: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(join(this.stateDir, name), 'utf8')) as T
    } catch {
      return fallback
    }
  }

  writeJson(name: string, value: unknown): void {
    atomicWrite(join(this.stateDir, name), `${JSON.stringify(value, null, 2)}\n`)
  }

  /** 写进真正文件夹里的状态文件(不看草稿):章的进度与确认要跨轮次留着 */
  writeHome(name: string, value: unknown): void {
    mkdirSync(join(this.home, STATE_DIR), { recursive: true })
    atomicWrite(join(this.home, STATE_DIR, name), `${JSON.stringify(value, null, 2)}\n`)
  }

  cache(): Cache {
    return this.readJson<Cache>('cache.json', { refs: {}, film: null })
  }

  cached(key: string): string | null {
    const ref = this.cache().refs[key]
    return ref && existsSync(this.path(ref)) ? ref : null
  }

  remember(key: string, ref: string): void {
    const cache = this.cache()
    cache.refs[key] = ref
    this.writeJson('cache.json', cache)
  }

  /** 镜头 id → 关键帧(联系表)相对路径:分镜墙按它取图 */
  stillsByShot(): Record<string, string> {
    return this.readJson<Record<string, string>>('stills.json', {})
  }

  attachStill(shot: string, ref: string): void {
    const all = this.stillsByShot()
    all[shot] = ref
    this.writeJson('stills.json', all)
  }

  /** 人工手改:按片段 id 保存 */
  overrides(): Record<string, Override[]> {
    return this.readJson<Record<string, Override[]>>('overrides.json', {})
  }

  setOverrides(clipId: string, overrides: Override[]): void {
    const all = this.overrides()
    if (overrides.length === 0) delete all[clipId]
    else all[clipId] = overrides
    this.writeJson('overrides.json', all)
  }

  checkpoints(): Checkpoints {
    // 真正文件夹里的确认(章)在草稿之外,合在一起看
    return { ...this.readHome<Checkpoints>('checkpoints.json', {}), ...this.readJson<Checkpoints>('checkpoints.json', {}) }
  }

  /** 只有用户答复才走这里;agent 没有对应的工具 */
  approve(stage: Stage, summary?: string): void {
    const previous = this.checkpoints()[stage]
    // 保留已有的决定:批准 treatment 时不要把用户选的那一版冲掉
    const entry = { ...previous, approved: true, at: new Date().toISOString(), ...(summary ? { summary } : {}) }
    const next = { ...this.checkpoints(), [stage]: entry }
    this.writeJson('checkpoints.json', next)
    // 批准是用户给的,不随草稿生死:同时写进真正的文件夹。
    // 以前只写草稿,这一轮没交付(轮次用尽、用户中止)草稿被丢掉,批准就跟着没了,下一轮又得重新申请。
    this.writeHome('checkpoints.json', { ...this.readHome<Checkpoints>('checkpoints.json', {}), [stage]: entry })
    if (!stage.startsWith('chapter:')) return
    const chapters = this.chapters()
    const chapter = chapters.find((item) => item.id === stage.slice('chapter:'.length))
    if (chapter && chapter.status !== 'rendered') {
      chapter.status = 'approved'
      chapter.approvedAt = entry.at
      this.setChapters(chapters)
    }
  }

  approved(stage: Stage): boolean {
    return this.checkpoints()[stage]?.approved === true
  }

  /** 用户在候选里选中的那一版;没有就是 null(提案还没选或选的是文字) */
  decision(stage: Stage): CheckpointDecision | null {
    return this.checkpoints()[stage]?.decision ?? null
  }

  /**
   * 用户在提案里选了一版:这是用户决定,和批准一样不随草稿生死。
   * 结构/风格变了,之前确认过的分镜与样片不再作数——清掉 look/sample,逼着重新确认。
   */
  recordDecision(stage: Stage, kind: 'structure' | 'style', chosen: PlanOption | StyleOption, summary?: string): void {
    const at = new Date().toISOString()
    const previous = this.checkpoints()[stage]?.decision
    const decision: CheckpointDecision = {
      at,
      ...(previous?.style ? { style: previous.style } : {}),
      ...(previous?.structure ? { structure: previous.structure } : {}),
      ...(kind === 'style' ? { style: chosen as StyleOption } : { structure: chosen as PlanOption }),
    }
    const entry = { approved: true, at, ...(summary ? { summary } : {}), decision }
    const next = { ...this.checkpoints(), [stage]: entry }
    delete next.look
    delete next.sample
    this.writeJson('checkpoints.json', next)
    const home = { ...this.readHome<Checkpoints>('checkpoints.json', {}), [stage]: entry }
    delete home.look
    delete home.sample
    this.writeHome('checkpoints.json', home)
  }

  chapters(): Chapter[] {
    return this.readHome<Chapter[]>('chapters.json', [])
  }

  setChapters(chapters: Chapter[]): void {
    this.writeHome('chapters.json', chapters)
  }

  reviewRounds(): number {
    return this.readJson<{ rounds: number }>('review.json', { rounds: 0 }).rounds
  }

  addReviewRound(): number {
    const rounds = this.reviewRounds() + 1
    this.writeJson('review.json', { rounds })
    return rounds
  }

  credits(): Credit[] {
    return this.readJson<Credit[]>('credits.json', [])
  }

  addCredit(credit: Credit): void {
    const all = this.credits()
    if (!all.some((item) => item.file === credit.file)) all.push(credit)
    this.writeJson('credits.json', all)
  }

  decisions(): Decision[] {
    const file = join(this.stateDir, 'decisions.jsonl')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Decision)
  }

  /** 决策日志只追加,不改旧条目 */
  appendDecision(decision: Omit<Decision, 'at'>): void {
    mkdirSync(this.stateDir, { recursive: true })
    const entry: Decision = { at: new Date().toISOString(), ...decision }
    writeFileSync(join(this.stateDir, 'decisions.jsonl'), `${JSON.stringify(entry)}\n`, { flag: 'a' })
  }

  /**
   * 素材按内容哈希落盘:同内容只写一次。给出 key 时做调用级缓存(同一句话、同一音色不重复合成)。
   */
  writeAsset(bytes: Uint8Array, ext: string, key?: string): { ref: string; created: boolean } {
    if (key) {
      const hit = this.cached(key)
      if (hit) return { ref: hit, created: false }
    }
    const ref = `assets/${bytesHash(bytes)}.${ext}`
    const target = this.path(ref)
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes)
    }
    if (key) this.remember(key, ref)
    return { ref, created: true }
  }

  /** 返修前快照:剪辑单、页面、脚本、文档(素材按内容寻址,不会被覆盖,不入快照)。拍的永远是真正的文件夹 */
  snapshot(label: string): number {
    const histories = this.snapshots()
    const id = (histories.at(-1)?.id ?? 0) + 1
    const target = join(this.stateDir, 'history', String(id))
    mkdirSync(target, { recursive: true })
    walkSource(this.home, '', (relDir, name) => {
      const dest = join(target, relDir, name)
      mkdirSync(dirname(dest), { recursive: true })
      cpSync(join(this.dir, relDir, name), dest)
    })
    writeFileSync(join(target, '.label'), label)
    writeFileSync(join(target, OUTPUTS_FILE), JSON.stringify(this.outputs()))
    return id
  }

  snapshots(): Array<{ id: number; label: string }> {
    const root = join(this.stateDir, 'history')
    if (!existsSync(root)) return []
    return readdirSync(root)
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .sort((a, b) => a - b)
      .map((id) => {
        const labelFile = join(root, String(id), '.label')
        return { id, label: existsSync(labelFile) ? readFileSync(labelFile, 'utf8') : '' }
      })
  }

  /** 撤销到这份快照之前的版本:覆盖当前文件,这一轮新建的文件与新出的成片一并撤掉 */
  restoreSnapshot(id: number): boolean {
    const source = join(this.stateDir, 'history', String(id))
    if (!existsSync(source)) return false
    const kept = new Set<string>()
    walkSource(source, '', (relDir, name) => {
      const rel = `${relDir}${name}`
      kept.add(rel)
      const dest = join(this.dir, relDir, name)
      mkdirSync(dirname(dest), { recursive: true })
      cpSync(join(source, relDir, name), dest)
    })
    const stale: string[] = []
    walkSource(this.dir, '', (relDir, name) => {
      if (!kept.has(`${relDir}${name}`)) stale.push(`${relDir}${name}`)
    })
    for (const file of stale) rmSync(join(this.dir, file), { force: true })
    // 成片不进快照(是派生产物):拍快照时记下当时有哪些、何时改的;这一轮新出或重写过的成片已经对不上回退后的源文件,删掉
    const list = join(source, OUTPUTS_FILE)
    if (existsSync(list)) {
      const before = new Map((JSON.parse(readFileSync(list, 'utf8')) as Array<{ name: string; mtimeMs: number }>).map(({ name, mtimeMs }) => [name, mtimeMs]))
      for (const { name, mtimeMs } of this.outputs()) if (before.get(name) !== mtimeMs) rmSync(join(this.dir, name), { force: true })
    }
    rmSync(source, { recursive: true, force: true })
    this.writeJson('cache.json', { refs: this.cache().refs, film: null })
    return true
  }

  /**
   * 这个文件是不是本轮开工前就已经有的(在最近一份快照里)。
   * agent 只能删自己这一轮新产出的:快照里有的东西属于用户或之前的轮次,删了没有回头路。
   */
  existedBeforeRound(rel: string): boolean {
    const last = this.snapshots().at(-1)
    if (!last) return false
    const source = join(this.stateDir, 'history', String(last.id))
    if (existsSync(join(source, rel))) return true
    // 成片不进快照目录,拍快照时另记了一份清单
    const list = join(source, OUTPUTS_FILE)
    if (!existsSync(list)) return false
    try {
      return (JSON.parse(readFileSync(list, 'utf8')) as Array<{ name: string }>).some((item) => item.name === rel)
    } catch {
      return false
    }
  }

  /** 片子根上的成片:名字与修改时间 */
  private outputs(): Array<{ name: string; mtimeMs: number }> {
    return readdirSync(this.dir)
      .filter((name) => MEDIA_FILE.test(name) && statSync(join(this.dir, name)).isFile())
      .map((name) => ({ name, mtimeMs: statSync(join(this.dir, name)).mtimeMs }))
  }

  /** 片子里的图片(留存的静帧与海报):相对路径,新的在前 */
  images(): Array<{ ref: string; mtimeMs: number }> {
    const found: Array<{ ref: string; mtimeMs: number }> = []
    // 每个文件只 stat 一次:列表页要把几十部片子的静帧都过一遍,多一次系统调用就是多一倍时间
    const add = (ref: string): void => {
      try {
        found.push({ ref, mtimeMs: statSync(join(this.dir, ref)).mtimeMs })
      } catch {
        // 列出来之后被删掉的:不算这部片子的图片
      }
    }
    const stills = join(this.stateDir, 'stills')
    if (existsSync(stills)) for (const name of readdirSync(stills)) add(`${STATE_DIR}/stills/${name}`)
    for (const name of readdirSync(this.dir)) if (/^poster\.(png|jpe?g|webp)$/.test(name)) add(name)
    return found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  }

  /** 没有剪辑单时建一份空的(默认 1920×1080) */
  ensureFilm(): void {
    if (!existsSync(join(this.dir, FILM_FILE))) writeFileInProject(this.dir, FILM_FILE, serializeFilm(createFilm()))
  }

  /** 片子里的源文件清单(相对路径) */
  sourceFiles(): string[] {
    return this.sourceFileStats().map(({ ref }) => ref)
  }

  /** 源文件清单与各自的修改时间:一次遍历拿齐,不用为了时间再 stat 一遍 */
  sourceFileStats(): Array<{ ref: string; mtimeMs: number }> {
    const out: Array<{ ref: string; mtimeMs: number }> = []
    const walk = (folder: string, relDir: string): void => {
      for (const name of readdirSync(folder).sort()) {
        // assets 是素材(包括工作区共享进来的):不是这部片子写了什么,空片判断不能把它算成内容
        if (SKIP_DIRS.has(name) || name === 'assets') continue
        const full = join(folder, name)
        const info = statSync(full)
        if (info.isDirectory()) {
          walk(full, `${relDir}${name}/`)
          continue
        }
        if (SOURCE_EXTENSIONS.test(name)) out.push({ ref: `${relDir}${name}`, mtimeMs: info.mtimeMs })
      }
    }
    walk(this.dir, '')
    return out
  }

  /**
   * assets/ 下这部片子自己写的文本文件(绘图库、样式、数据)与各自的修改时间。
   * 画面代码常常整套放在 assets/ 里(scenes.js、base.js、base.css):它们是片子往前走的一部分,
   * 只看 sourceFileStats 会把「写了五百行绘图库」判成原地踏步。
   * 工具落的素材(旁白、配乐、图片、视频、assets/lib、assets/fonts)不算。
   */
  authoredAssetStats(): Array<{ ref: string; mtimeMs: number }> {
    const root = join(this.dir, 'assets')
    if (!existsSync(root)) return []
    const out: Array<{ ref: string; mtimeMs: number }> = []
    const walk = (folder: string, relDir: string): void => {
      for (const name of readdirSync(folder).sort()) {
        // 库与字体由 use_lib / use_font 维护:不是这一轮写出来的
        if (relDir === 'assets/' && (name === 'lib' || name === 'fonts')) continue
        const full = join(folder, name)
        let info
        try {
          info = statSync(full)
        } catch {
          continue
        }
        if (info.isDirectory()) {
          walk(full, `${relDir}${name}/`)
          continue
        }
        if (AUTHORED_ASSET_EXTENSIONS.test(name)) out.push({ ref: `${relDir}${name}`, mtimeMs: info.mtimeMs })
      }
    }
    walk(root, 'assets/')
    return out
  }
}

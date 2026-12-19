// @motionshot/agent — 片子工作区:一个片子文件夹(OpenFilm 眼里的 project)加一份 .state/ 状态。
// 状态是可读的 JSON,agent 不直接碰它,只通过工具读写。
// 门禁、手改、决策审计、审查轮次、素材索引与渲染记录不在文件里,在库里的那一份记录中
// (见 @motionshot/store 的 LibraryRecord):门禁与手改只能由人写,这个类只有读它们的份。
// 改文件只有一条路(write / writeVendored / remove / adopt)。有开着的一轮时,每次改动都先记进库里的变更集:
// 改前的内容存进 .state/objects/<sha256>,记一行(改前 hash、改后 hash),最后才动文件。
// 撤销一轮是「库里那一轮标成撤销」加「按相反的顺序把文件放回去」,不是一件事务:
// 崩在半路时变更集里剩下的行就是没回滚完的,下次打开片子接着做。
//   credits.json     第三方素材与许可
//   objects/         变更集引用的改前内容,按 sha256 命名
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { FILM_FILE, STATE_DIR, VOICE_FILE, VOICE_STUB, createFilm, fileNameProblem, readProject, serializeFilm, type CheckpointDecision, type Issue, type Override } from '@motionshot/protocol'
import type { JournalRow, LibraryRecord, OverrideRow, RenderFailure } from '@motionshot/store'
import { writeAtomic } from './files.js'
import { compactShards, pruneObjects, pruneSpans } from './retention.js'

const OBJECTS_DIR = `${STATE_DIR}/objects`
/** 联系表的调用键前缀:镜头 id → 关键帧,记在库里的素材索引中 */
const STILL_KEY = 'shot:'
/**
 * 不进变更集的路径:缓存、静帧、样片、对话分片、参考、对象库与渲染器的内部目录。
 * 它们不是「这一轮改出来的内容」:撤销不该动它们,记下来只会让回滚去删用户要留的东西。
 */
const UNJOURNALED = [
  `${STATE_DIR}/cache/`,
  `${STATE_DIR}/stills/`,
  `${STATE_DIR}/samples/`,
  `${STATE_DIR}/conversation/`,
  `${STATE_DIR}/reference/`,
  `${OBJECTS_DIR}/`,
  `${STATE_DIR}/spans.jsonl`,
  '.openfilm/',
]
/** 源文件清单里跳过的目录:渲染器内部、状态目录、版本库与依赖 */
const SKIP_DIRS = new Set(['.openfilm', STATE_DIR, '.git', 'node_modules'])

export type Stage = 'treatment' | 'script' | 'look' | 'sample' | `part:${string}`

/** 撤销一轮的结果:撤的是第几轮、回滚了多少个文件、哪些文件因为用户在这一轮里改过而保留 */
export interface UndoResult {
  round: number
  /** 这一批一起撤掉的轮次(并行写镜头的一批);只撤一轮时就是 [round] */
  rounds: number[]
  restored: number
  kept: string[]
}

/** 长片的制作段落:进度落盘,中断后从断点接着做。段落只是进度表里的一行,不是用户确认单位 */
export interface Part {
  /** 小写字母、数字、连字符 */
  id: string
  title: string
  /** 这一段的秒数 */
  seconds: number
  status: 'todo' | 'making' | 'rendered'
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

/** 内容的 hash:变更集与对象库按它认内容(完整的 sha256,不做截断) */
function hashOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 删掉文件后把它留下的空目录清掉:目录不是内容,撤销时会按需重建 */
function pruneEmptyDirs(target: string, home: string): void {
  for (let dir = dirname(target); dir.startsWith(`${home}/`); dir = dirname(dir)) {
    try {
      if (readdirSync(dir).length > 0) return
      rmdirSync(dir)
    } catch {
      return
    }
  }
}

export function shortHash(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16)
}

/** 素材文件名用的短 hash:同内容只写一次 */
function bytesHash(bytes: Uint8Array): string {
  return hashOf(bytes).slice(0, 16)
}

export class FilmWorkspace {
  /** 片子的文件夹:用户看的、交付的都是它 */
  readonly home: string
  /** 这部片子(或这个工作区)在库里的记录:门禁、手改、决策审计、审查轮次与变更集 */
  readonly record: LibraryRecord
  /** 开着的一轮:这一轮的改动记进变更集;没有开着的一轮就是普通写入 */
  private roundId: string | null = null

  constructor(filmDir: string, record: LibraryRecord) {
    this.home = resolve(filmDir)
    this.record = record
    mkdirSync(this.home, { recursive: true })
    // 上次崩在半路的撤销在这里做完:库里的行说还欠着哪些文件没回滚
    this.recover()
  }

  /** 开工:这一轮的文件改动开始记进变更集 */
  beginChanges(conversationId: string): void {
    this.roundId = conversationId
  }

  /** 收工:之后的写入不再记变更集 */
  endChanges(): void {
    this.roundId = null
  }

  /** 现在有没有开着的一轮 */
  get inRound(): boolean {
    return this.roundId !== null
  }

  /** 正在进行的这一轮的 id;没有就是 null */
  get currentRound(): string | null {
    return this.roundId
  }

  get stateDir(): string {
    return join(this.home, STATE_DIR)
  }

  /** 成片的缺省文件名按文件夹名取 */
  outName(): string {
    return `${this.home.split('/').filter(Boolean).pop() ?? 'film'}.mp4`
  }

  /** 片子现在的 error 级校验问题(剪辑单读不了也算) */
  errors(): Issue[] {
    if (!existsSync(join(this.home, FILM_FILE))) return []
    try {
      return readProject(this.home).issues.filter((issue) => issue.level === 'error')
    } catch (error) {
      return [{ level: 'error', message: `读不了剪辑单:${error instanceof Error ? error.message : String(error)}` }]
    }
  }

  /** 片子根内的绝对路径;拒绝落到片子外 */
  path(file: string): string {
    const target = resolve(this.home, file)
    if (target !== this.home && !target.startsWith(this.home + '/')) throw new Error(`路径落在片子外:${file}`)
    return target
  }

  /** 片子相对路径(正斜杠) */
  rel(target: string): string {
    return relative(this.home, target).split('\\').join('/')
  }

  /**
   * 写一个片子内的文件(相对路径,小写);有开着的一轮时先记变更集。
   * 写坏会让片子不合规的内容由工具自己回退:回退也是一次记账的写入,撤销时两步一起还原。
   */
  write(file: string, content: string | Uint8Array): void {
    const problem = fileNameProblem(file)
    if (problem) {
      throw new Error(`${problem}。片子里的路径只用小写字母、数字、连字符、下划线、点与斜杠(如 treatment.md、shots/01.html);中文标题写进文件正文,不要当文件名`)
    }
    const target = this.path(file)
    this.change(this.rel(target), target, typeof content === 'string' ? Buffer.from(content, 'utf8') : content)
  }

  /**
   * 写一个第三方库文件(assets/lib/ 下):包自带的文件名不能改成小写——包内的 CSS 按原名引用它们,
   * 协议对这一目录豁免全小写。除此以外与 write 一样记账。
   */
  writeVendored(file: string, content: string | Uint8Array): void {
    if (!file.startsWith('assets/lib/')) throw new Error(`第三方库文件只能落在 assets/lib/ 下:${file}`)
    const target = this.path(file)
    this.change(this.rel(target), target, typeof content === 'string' ? Buffer.from(content, 'utf8') : content)
  }

  /** 删一个片子内的文件;有开着的一轮时先记变更集 */
  remove(file: string): void {
    const target = this.path(file)
    if (existsSync(target)) this.change(this.rel(target), target, null)
  }

  /**
   * 把一个已经写好的临时文件搬进片子:渲染器、海报这类外部写手先落在 .state/cache/ 下(不进变更集),
   * 再按内容记账搬进来——它们自己会在原地改写文件,没法边写边记账。
   */
  adopt(file: string, staged: string): void {
    const target = this.path(file)
    this.change(this.rel(target), target, readFileSync(staged), staged)
  }

  /**
   * 记账并落盘。beforeHash 是改前内容的 hash(没有就是新建),afterHash 是改后的(null 是删除)。
   * 顺序固定:改前内容进对象库 → 记一行 → 动文件。崩在中间时,回滚看文件现在的内容认得出「这条没落盘」。
   */
  private change(rel: string, target: string, bytes: Uint8Array | null, from?: string): void {
    const land = (): void => {
      if (bytes === null) {
        rmSync(target, { force: true })
        pruneEmptyDirs(target, this.home)
      } else if (from) {
        mkdirSync(dirname(target), { recursive: true })
        renameSync(from, target)
      } else writeAtomic(target, bytes)
    }
    if (this.roundId === null || UNJOURNALED.some((prefix) => rel.startsWith(prefix))) {
      land()
      return
    }
    const before = existsSync(target) ? readFileSync(target) : null
    const beforeHash = before === null ? null : hashOf(before)
    const afterHash = bytes === null ? null : hashOf(bytes)
    if (beforeHash === afterHash) {
      // 内容没变:不记也不写;临时文件没用了
      if (from) rmSync(from, { force: true })
      return
    }
    if (before !== null) this.keep(beforeHash!, before)
    this.record.recordChange({ conversationId: this.roundId, path: rel, beforeHash, afterHash })
    land()
  }

  /** 改前的内容存进对象库:撤销时按 hash 取回来 */
  private keep(hash: string, bytes: Uint8Array): void {
    const file = join(this.home, OBJECTS_DIR, hash)
    if (!existsSync(file)) writeAtomic(file, bytes)
  }

  /**
   * 把一批记下的变更逆序回滚,每条回滚完就销掉(崩在半路下次接着做)。
   * 顺序按变更集的全局 id 从新到旧:并行轮次改过同一个文件时,必须按写入的相反顺序放回去。
   * 文件现在的内容既不是这条记的改后内容、也不是改前内容,说明这一轮里有人改过它(用户的手改):
   * 保留用户的版本,这个文件更早的改动也不再回滚。
   */
  private rollback(changes: JournalRow[]): { restored: number; kept: string[] } {
    const kept = new Set<string>()
    let restored = 0
    for (const change of [...changes].sort((a, b) => b.id - a.id)) {
      const target = this.path(change.path)
      const current = existsSync(target) ? hashOf(readFileSync(target)) : null
      if (kept.has(change.path)) {
        // 这个文件已经保留了用户的版本:更早的改动不回滚
      } else if (current === change.afterHash) {
        if (change.beforeHash === null) {
          rmSync(target, { force: true })
          pruneEmptyDirs(target, this.home)
          restored++
        } else {
          const saved = join(this.home, OBJECTS_DIR, change.beforeHash)
          if (existsSync(saved)) {
            writeAtomic(target, readFileSync(saved))
            restored++
          } else kept.add(change.path) // 改前的内容找不回来:留着现在这一版
        }
      } else if (current !== change.beforeHash) {
        kept.add(change.path)
      }
      this.record.resolveChange(change.id)
    }
    return { restored, kept: [...kept] }
  }

  /**
   * 崩在半路的撤销:库里那一轮已经标成撤销,文件却没回滚完。接着做。
   * 所有欠着的轮次一起按全局顺序回滚:同一个文件被几轮改过时,按轮次分开回滚会把它当成"用户改过"而留着。
   */
  private recover(): void {
    const pending = this.record.pendingRollbacks()
    if (pending.length === 0) return
    this.rollback(pending.flatMap(({ conversationId }) => this.record.changesOf(conversationId)))
  }

  /**
   * 撤销最近一轮:库里那一轮标成撤销,文件逆序回滚;没有可撤销的一轮返回 null。
   * 最近一轮属于某一批并行轮次时,整批一起撤(用户看到的「这一轮」就是那一次并行写镜头)。
   */
  undoLastRound(): UndoResult | null {
    const alive = this.record.rounds().filter((row) => row.status !== 'voided')
    const target = alive.at(-1)
    if (!target) return null
    const batch = target.batchId === null ? [target] : alive.filter((row) => row.batchId === target.batchId)
    const { changes } = this.record.undoRounds(batch.map((row) => row.id))
    // 撤掉的正是开着的那一轮(停在挂起时):之后的写入不能再记进它
    if (batch.some((row) => row.id === this.roundId)) this.endChanges()
    return { round: target.round, rounds: batch.map((row) => row.round), ...this.rollback(changes) }
  }

  /**
   * 这个文件是不是这一轮新建的:变更集里有它,而且记的是「改前不存在」。
   * agent 只能删自己这一轮新产出的:开工前就有的东西属于用户或之前的轮次,删了没有回头路。
   */
  createdInRound(rel: string): boolean {
    if (this.roundId === null) return false
    return this.record.changesOf(this.roundId).some((change) => change.path === rel && change.beforeHash === null)
  }

  /**
   * 保留策略:早于最近几轮的分片压成首末两行,没有任何变更集引用的改前内容删掉,太久没写过的执行 span 删掉。
   * 每轮收尾与撤销之后调用,长期做下去不无限增长;做不成不影响这一轮,下次收尾再试。
   */
  applyRetention(options: { keepRounds?: number } = {}): { shards: number[]; objects: string[]; spans: string[] } {
    const rows = this.record.rounds()
    const alive = rows.filter((row) => row.status !== 'voided').map((row) => row.round)
    // 正在写的轮次不压:并行写镜头时它们可能比最近几轮都老,压掉就把还在写的对话丢了
    const running = rows.filter((row) => row.status === 'running').map((row) => row.round)
    try {
      return { shards: compactShards(this.home, alive, { ...options, running }), objects: pruneObjects(this.home, this.record.referencedObjects()), spans: pruneSpans(this.home) }
    } catch {
      return { shards: [], objects: [], spans: [] }
    }
  }

  /** 状态文件;写了标记但还没有这个文件时返回缺省值 */
  readJson<T>(name: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(join(this.stateDir, name), 'utf8')) as T
    } catch {
      return fallback
    }
  }

  /** 写状态文件:有开着的一轮时记进变更集 */
  writeJson(name: string, value: unknown): void {
    this.write(`${STATE_DIR}/${name}`, `${JSON.stringify(value, null, 2)}\n`)
  }

  /**
   * 人自己写片子里的文件(工作台替用户做的补全、手改、渲染记录):不记变更集。
   * 撤销一轮时它们算用户的手改——文件现在的内容既不是这一轮记的改后内容、也不是改前内容,留着不动。
   */
  writeHuman(file: string, content: string | Uint8Array): void {
    writeAtomic(this.path(file), typeof content === 'string' ? Buffer.from(content, 'utf8') : content)
  }

  /** 人自己写状态文件:不记变更集 */
  writeHumanState(name: string, value: unknown): void {
    this.writeHuman(`${STATE_DIR}/${name}`, `${JSON.stringify(value, null, 2)}\n`)
  }

  /**
   * 调用级缓存:这个调用键上次产出的文件还在就直接用它(同一句话、同一音色不重复合成)。
   * 文件不在了(被删、被撤销回滚)就当没有,顺手销掉那条索引。
   */
  cached(key: string): string | null {
    const row = this.record.findAsset(key)
    if (!row) return null
    if (!existsSync(this.path(row.ref))) {
      this.record.forgetAsset(row.id)
      return null
    }
    this.record.touchAsset(row.id)
    return row.ref
  }

  /** 记下这次调用的产物:同一个调用键下次直接用它。bytes 不给就按文件现在的内容算 */
  remember(key: string, ref: string, bytes?: Uint8Array): void {
    const content = bytes ?? readFileSync(this.path(ref))
    this.record.rememberAsset({ callKey: key, ref, sha256: hashOf(content), bytes: content.length })
  }

  /** 镜头 id → 关键帧列表(按挂接顺序):分镜墙与确认页按它取图 */
  stillsByShot(): Record<string, string[]> {
    const grouped = new Map<string, Array<{ index: number; ref: string }>>()
    for (const row of this.record.assets()) {
      if (!row.callKey.startsWith(STILL_KEY)) continue
      const rest = row.callKey.slice(STILL_KEY.length)
      const sep = rest.lastIndexOf(':')
      if (sep <= 0) continue
      const shot = rest.slice(0, sep)
      const index = Number(rest.slice(sep + 1))
      if (!shot || !Number.isInteger(index) || index < 0) continue
      const list = grouped.get(shot) ?? []
      list.push({ index, ref: row.ref })
      grouped.set(shot, list)
    }
    const out: Record<string, string[]> = {}
    for (const [shot, list] of grouped) out[shot] = list.sort((a, b) => a.index - b.index).map((item) => item.ref)
    return out
  }

  /** 把一组关键帧挂到镜头上:整组替换这一镜之前的图,顺序就是展示顺序 */
  attachStills(shot: string, refs: string[]): void {
    const prefix = `${STILL_KEY}${shot}:`
    for (const row of this.record.assets()) {
      if (row.callKey.startsWith(prefix)) this.record.forgetAsset(row.id)
    }
    refs.forEach((ref, index) => this.remember(`${prefix}${String(index).padStart(3, '0')}`, ref))
  }

  /** 把一张关键帧挂到镜头上:替换这一镜之前的图 */
  attachStill(shot: string, ref: string): void {
    this.attachStills(shot, [ref])
  }

  /** 上一次成功渲染的成片:整片键与输出文件名;记的成片不在了就算没有 */
  rendered(): { key: string; out: string } | null {
    const { key, out } = this.record.render()
    if (!key || !out) return null
    if (!existsSync(this.path(out))) {
      this.record.forgetRender()
      return null
    }
    return { key, out }
  }

  /** 上一次整片渲染失败的原因:旧成片还在,但已不是这一版剪辑单的产物 */
  renderFailure(): RenderFailure | null {
    return this.record.render().failed
  }

  /** 记下一次成功的整片渲染:整片键与输出文件名 */
  rememberRender(key: string, out: string): void {
    this.record.rememberRender({ key, out })
  }

  /** 记下一次整片渲染失败 */
  rememberRenderFailure(input: { out: string; message: string }): void {
    this.record.rememberRenderFailure(input)
  }

  /** 人工手改:按片段 id;put_film 落盘时按片段合并回剪辑单,agent 覆盖不掉 */
  overrides(): Record<string, Override[]> {
    return this.record.overrides()
  }

  /** 人工手改的原始行:带每一行的写入时间,合并时按时间判断谁的意图更新 */
  overrideRows(): OverrideRow[] {
    return this.record.overrideRows()
  }

  /** agent 上一次写这个文件的时间(变更集里最新的一行);没写过就是 null */
  lastAgentWriteAt(file: string): string | null {
    return this.record.lastAgentWriteAt(file)
  }

  /** 门禁:阶段 → 是否被人批准、说明、用户在提案里选的那一版 */
  checkpoints(): Checkpoints {
    const out: Checkpoints = {}
    for (const row of this.record.checkpoints()) {
      out[row.stage] = {
        approved: row.approved,
        at: row.at,
        ...(row.summary ? { summary: row.summary } : {}),
        ...(row.decision ? { decision: row.decision as CheckpointDecision } : {}),
      }
    }
    return out
  }

  approved(stage: Stage): boolean {
    return this.record.checkpoints().some((row) => row.stage === stage && row.approved)
  }

  /** 用户在候选里选中的那一版;没有就是 null(提案还没选或选的是文字) */
  decision(stage: Stage): CheckpointDecision | null {
    return (this.record.checkpoints().find((row) => row.stage === stage)?.decision as CheckpointDecision | undefined) ?? null
  }

  parts(): Part[] {
    return this.readJson<Part[]>('parts.json', [])
  }

  setParts(parts: Part[]): void {
    this.writeJson('parts.json', parts)
  }

  reviewRounds(): number {
    return this.record.reviewRounds()
  }

  addReviewRound(): number {
    return this.record.addReviewRound()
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
    return this.record.decisions().map((row) => ({ at: row.at, ...(row.payload as Omit<Decision, 'at'>) }))
  }

  /** 决策审计只追加,不改旧条目 */
  appendDecision(decision: Omit<Decision, 'at'>): void {
    this.record.appendDecision(decision)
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
    if (!existsSync(this.path(ref))) this.write(ref, bytes)
    if (key) this.remember(key, ref, bytes)
    return { ref, created: true }
  }

  /** 片子里的图片(留存的静帧与海报):相对路径,新的在前 */
  images(): Array<{ ref: string; mtimeMs: number }> {
    const found: Array<{ ref: string; mtimeMs: number }> = []
    // 每个文件只 stat 一次:列表页要把几十部片子的静帧都过一遍,多一次系统调用就是多一倍时间
    const add = (ref: string): void => {
      try {
        found.push({ ref, mtimeMs: statSync(join(this.home, ref)).mtimeMs })
      } catch {
        // 列出来之后被删掉的:不算这部片子的图片
      }
    }
    const stills = join(this.stateDir, 'stills')
    if (existsSync(stills)) for (const name of readdirSync(stills)) add(`${STATE_DIR}/stills/${name}`)
    for (const name of readdirSync(this.home)) if (/^poster\.(png|jpe?g|webp)$/.test(name)) add(name)
    return found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  }

  /** 没有剪辑单时建一份空的(默认 1920×1080);锚点表同理,永远有一份(空表或 voice_cues 写好的) */
  ensureFilm(): void {
    if (!existsSync(join(this.home, FILM_FILE))) this.write(FILM_FILE, serializeFilm(createFilm()))
    if (!existsSync(join(this.home, VOICE_FILE))) this.write(VOICE_FILE, VOICE_STUB)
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
        if (SOURCE_EXTENSIONS.test(name)) {
          const ref = `${relDir}${name}`
          // 建片时落的空锚点表不算这部片子写了什么:它由工具落盘,内容与「什么都没写」等价。
          // voice_cues 生成的真锚点表照常算——那是片子真的往前走了一步。
          if (ref === VOICE_FILE && readFileSync(full, 'utf8') === VOICE_STUB) continue
          out.push({ ref, mtimeMs: info.mtimeMs })
        }
      }
    }
    walk(this.home, '')
    return out
  }

  /**
   * assets/ 下这部片子自己写的文本文件(绘图库、样式、数据)与各自的修改时间。
   * 画面代码常常整套放在 assets/ 里(scenes.js、base.js、base.css):它们是片子往前走的一部分,
   * 只看 sourceFileStats 会把「写了五百行绘图库」判成原地踏步。
   * 工具落的素材(旁白、配乐、图片、视频、assets/lib、assets/fonts)不算。
   */
  authoredAssetStats(): Array<{ ref: string; mtimeMs: number }> {
    const root = join(this.home, 'assets')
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

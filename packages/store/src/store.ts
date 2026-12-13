// @motionshot/store — Store 接口:UI 操作的骨架在库里,agent 用的内容与过程在文件。
// 门禁与手改的写方法只给 UI 走的 API 用,agent 拿不到 Store。
import type {
  AssetRow,
  CheckpointRow,
  ConversationRow,
  ConversationUsage,
  DecisionRow,
  FilmRow,
  FilmStatus,
  JournalRow,
  OverrideRow,
  WorkspaceRow,
} from './types.js'

/** 工作区、片子列表与摘要 */
export interface LibraryStore {
  listWorkspaces(): WorkspaceRow[]
  findWorkspace(slug: string): WorkspaceRow | null
  listFilms(workspaceId: string): FilmRow[]
  findFilm(workspaceId: string, slug: string): FilmRow | null
  findFilmById(filmId: string): FilmRow | null
  /** createdAt:同步索引时沿用文件里记的创建时间;不给就是现在 */
  createWorkspace(input: { slug: string; createdAt?: string }): WorkspaceRow
  /** reviewRounds:变体沿用来源片子的审查轮次;createdAt 同 createWorkspace */
  createFilm(input: { workspaceId: string; slug: string; variantOf?: string; reviewRounds?: number; createdAt?: string }): FilmRow
  renameFilm(filmId: string, slug: string): FilmRow
  deleteFilm(filmId: string): void
  /** 删工作区:它的片子跟着没 */
  deleteWorkspace(workspaceId: string): void
  /** 审查轮次 + 1,返回新的轮次数 */
  addReviewRound(filmId: string): number
  /** 派生列重算:workspace.json 变了之后调用 */
  refreshWorkspace(workspaceId: string, derived: { title: string | null; description: string | null }): void
  /** 派生列重算:打开片子或它的文件变了之后调用 */
  refreshFilm(filmId: string, derived: { label: string | null; status: FilmStatus; seconds: number | null; thumb: string | null }): void
  /** 记下一次成功的整片渲染;之前记的失败作废 */
  rememberRender(filmId: string, input: { key: string; out: string }): void
  /** 记下一次整片渲染失败:旧成片还在,但已不是这一版剪辑单的产物 */
  rememberRenderFailure(filmId: string, input: { out: string; message: string }): void
  /** 渲染记录作废:记的成片已经不在了 */
  forgetRender(filmId: string): void
}

/** 决策挂在哪:一部片子,或一个工作区 */
export type DecisionOwner = { filmId: string } | { workspaceId: string }

/** 门禁、手改补丁、决策审计 */
export interface DecisionStore {
  checkpoints(filmId: string): CheckpointRow[]
  /** 批准一个阶段,或记下用户在提案里选的那一版 */
  approve(filmId: string, stage: string, input: { summary?: string; decision?: unknown }): CheckpointRow
  /** 这些阶段之前确认过的不再作数:结构或风格换了,分镜与样片要重新确认 */
  invalidate(filmId: string, stages: string[]): void
  overrides(filmId: string): OverrideRow[]
  setOverride(filmId: string, clipId: string, field: string, value: unknown): OverrideRow
  clearOverride(filmId: string, clipId: string, field: string): void
  decisions(owner: DecisionOwner): DecisionRow[]
  appendDecision(owner: DecisionOwner, payload: unknown, conversationId?: string): DecisionRow
  /** 变体沿用来源片子的人工决定:门禁与手改原样搬过去,决策审计不搬 */
  copy(sourceFilmId: string, targetFilmId: string): void
}

/** 对话挂在哪:一部片子,或一个工作区 */
export type ConversationOwner = { filmId: string } | { workspaceId: string }

/** 对话状态、撤销、用量聚合 */
export interface ConversationStore {
  /** 全部轮次,从旧到新(撤销掉的也在,status 说了算) */
  list(owner: ConversationOwner): ConversationRow[]
  find(owner: ConversationOwner, round: number): ConversationRow | null
  /** 一轮开始:开一行 running,编号接在已有的最后一轮后面(撤销掉的轮次不复用编号) */
  begin(owner: ConversationOwner, input?: { model?: string; agentKey?: string; batchId?: string }): ConversationRow
  /** 一轮收尾:记下这一轮的用量并标记 committed;不给用量就只改状态 */
  commit(id: string, usage?: ConversationUsage): ConversationRow
  /** 撤销一轮:标记 voided,分片文件不动 */
  void(id: string): ConversationRow
  /** 用量合计:只算还活着的轮次 */
  usage(owner: ConversationOwner): ConversationUsage
}

/** 变更集:写前日志 */
export interface JournalStore {
  /** 改一个文件之前记一笔;beforeHash 为 null 表示这一轮新建,afterHash 为 null 表示这次是删除 */
  record(input: { filmId: string; conversationId: string; path: string; beforeHash: string | null; afterHash: string | null }): JournalRow
  /** 一轮记下的全部变更,按写入顺序;撤销时逆序回滚 */
  entries(conversationId: string): JournalRow[]
  /** 一条已经回滚完的变更:从变更集里销掉(每回滚一个文件销一条,崩在半路才能接着做) */
  resolve(id: number): void
  /** 这一轮的变更不再回滚(重开对话时作废):整轮清掉 */
  discard(conversationId: string): void
  /** agent 上一次写这个文件的时间(变更集里最新的一行);没写过、或者那次写入已经回滚销掉了,就是 null */
  lastWriteAt(filmId: string, path: string): string | null
  /** 标成了撤销却还留着变更的轮次:文件没回滚完,下次打开片子时接着做 */
  pendingRollbacks(filmId: string): Array<{ conversationId: string; round: number }>
  /** 这部片子的变更集还在引用的改前内容(去重):objects/ 里其余的文件没人要了 */
  referencedHashes(filmId: string): string[]
}

/** 素材与联系表索引 */
export interface AssetStore {
  find(filmId: string, callKey: string): AssetRow | null
  remember(input: { filmId: string; callKey: string; ref: string; sha256?: string; bytes?: number }): AssetRow
  /** 命中一次:hits + 1,更新 lastUsedAt */
  touch(id: string): void
  list(filmId: string): AssetRow[]
  forget(id: string): void
}

/** 内容、状态文件与分片:本地文件系统与对象存储各一个实现。key 是相对路径或对象存储 key */
export interface FileStore {
  read(key: string): Promise<Uint8Array | null>
  write(key: string, bytes: Uint8Array): Promise<void>
  exists(key: string): Promise<boolean>
  list(prefix: string): Promise<string[]>
  remove(key: string): Promise<void>
}

export interface Store {
  readonly library: LibraryStore
  readonly decisions: DecisionStore
  readonly conversations: ConversationStore
  readonly journal: JournalStore
  readonly assets: AssetStore
  readonly files: FileStore
  /** 跨几张表的事务:一轮收尾、撤销这类要同时改对话状态与变更集的操作走这里 */
  transaction<T>(run: () => T): T
  close(): void
}

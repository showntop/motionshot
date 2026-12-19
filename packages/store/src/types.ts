// @motionshot/store — 库里的行:业务层看到的样子(驼峰),查询里用 `AS "camelCase"` 取别名。
// idx_ 前缀的列是派生列:可以从文件重算,重建索引就是清空它们再按需重算。

/** empty:空片子 cut:有剪辑单没成片 ready:已交付 waiting:等用户答复 busy:这一轮在跑 */
export type FilmStatus = 'empty' | 'cut' | 'ready' | 'waiting' | 'busy'
export type ConversationStatus = 'running' | 'committed' | 'voided'

export interface WorkspaceRow {
  id: string
  /** 目录名,可改,不是主键 */
  slug: string
  createdAt: string
  updatedAt: string
  idxTitle: string | null
  idxDescription: string | null
}

export interface FilmRow {
  id: string
  workspaceId: string
  /** 目录名,可改,不是主键 */
  slug: string
  variantOf: string | null
  reviewRounds: number
  createdAt: string
  updatedAt: string
  idxLabel: string | null
  idxStatus: FilmStatus
  idxSeconds: number | null
  idxThumb: string | null
  /** 派生:上一次成功渲染时的整片键;与现在的键一样就说明成片还是这一版 */
  idxRenderKey: string | null
  /** 派生:上一次成功渲染的输出文件名;没有就按文件夹名取 */
  idxRenderOut: string | null
  /** 状态:上一次整片渲染失败的原因;没有失败过是 null */
  renderFailed: RenderFailure | null
}

/** 上一次整片渲染失败:旧成片还在,但已不是这一版剪辑单的产物 */
export interface RenderFailure {
  at: string
  /** 这次想渲到哪个文件名 */
  out: string
  message: string
}

/** 一部片子的渲染记录:上一次成功渲染的整片键与输出文件名,以及上一次整片渲染失败的原因 */
export interface FilmRender {
  key: string | null
  out: string | null
  failed: RenderFailure | null
}

export interface CheckpointRow {
  filmId: string
  stage: string
  approved: boolean
  summary: string | null
  /** 用户在提案里选了哪一版 */
  decision: unknown
  at: string
}

export interface OverrideRow {
  filmId: string
  clipId: string
  field: string
  value: unknown
  updatedAt: string
}

export interface DecisionRow {
  id: string
  /** 决策属于哪部片子;工作区层的决策挂在工作区上,两者二选一 */
  filmId: string | null
  workspaceId: string | null
  conversationId: string | null
  at: string
  payload: unknown
}

export interface ConversationUsage {
  requests: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  elapsedMs: number
}

export interface ConversationRow extends ConversationUsage {
  id: string
  /** 对话属于哪部片子;工作区层的会话挂在工作区上,两者二选一 */
  filmId: string | null
  workspaceId: string | null
  /** 第几轮:用户发一句话起一轮 */
  round: number
  status: ConversationStatus
  model: string | null
  /** 这一轮是谁开的:主对话是 'main';并行写镜头的每个写手各有各的键。恢复对话、重开对话只认自己的键 */
  agentKey: string
  /** 这一轮属于哪一批并行轮次(同一次并行写镜头开出的几轮);没有批次就是 null,撤销时只撤这一轮 */
  batchId: string | null
  startedAt: string
  committedAt: string | null
  voidedAt: string | null
}

export interface AssetRow {
  id: string
  filmId: string
  /** 调用级缓存键;关键帧用 shot:<镜头 id>:<000 起三位序号> */
  callKey: string
  /** 相对路径或对象存储 key */
  ref: string
  sha256: string | null
  bytes: number | null
  hits: number
  lastUsedAt: string
}

export interface JournalRow {
  id: number
  filmId: string
  conversationId: string
  /** 被改的文件 */
  path: string
  /** 改前内容的 hash;null 表示这一轮新建 */
  beforeHash: string | null
  afterHash: string | null
  at: string
}

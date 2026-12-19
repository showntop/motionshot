// @motionshot/store — 一部片子(或一个工作区)在库里的记录,以及带着用户决定的那条写路径。
// agent 拿到的 LibraryRecord 只能读门禁与手改、追加决策、记审查轮次、记素材索引与渲染记录;
// 门禁批准、提案里的选择与手改补丁走 HumanDecisions,只有带着用户动作的那一层拿得到
// (工作台的 API、命令行、测试里扮演用户的那一段)——agent 的工具只拿得到 LibraryRecord。
import type { Override } from '@motionshot/protocol'
import { assetStore } from './asset-store.js'
import { conversationStore } from './conversation-store.js'
import { decisionStore } from './decision-store.js'
import type { SqlDriver } from './driver.js'
import { journalStore } from './journal-store.js'
import { libraryStore } from './library-store.js'
import type { AssetRow, CheckpointRow, ConversationRow, ConversationUsage, DecisionRow, FilmRender, JournalRow, OverrideRow } from './types.js'

export interface LibraryRecord {
  /** 门禁:哪些阶段被人批准过、各自的说明与用户在提案里选的那一版 */
  checkpoints(): CheckpointRow[]
  /** 手改补丁:片段 id → 这个片段上的手改 */
  overrides(): Record<string, Override[]>
  /** 手改补丁的原始行:带每一行的写入时间,合并时按时间判断谁的意图更新 */
  overrideRows(): OverrideRow[]
  /** agent 上一次写这个文件的时间;没写过就是 null(手改补丁按它判断自己是不是最新的意图) */
  lastAgentWriteAt(path: string): string | null
  /** 决策审计,从旧到新 */
  decisions(): DecisionRow[]
  /** 决策审计只追加 */
  appendDecision(payload: unknown): DecisionRow
  /** 审查轮次:每审一轮 + 1 */
  reviewRounds(): number
  addReviewRound(): number
  /** 对话的全部轮次,从旧到新(撤销掉的也在,status 说了算);分片文件在 .state/conversation/ 下 */
  rounds(): ConversationRow[]
  /** 开一轮:库里有了一行 running,编号接在最后一轮后面;分片文件由 agent 落 */
  beginRound(input?: { model?: string; agentKey?: string; batchId?: string }): ConversationRow
  /** 一轮收尾:记下这一轮的用量并标记 committed */
  commitRound(id: string, usage?: ConversationUsage): ConversationRow
  /** 撤销一轮:标记 voided,分片文件不动 */
  voidRound(id: string): ConversationRow
  /** 改一个文件之前记一笔(写前日志);beforeHash 为 null 表示新建,afterHash 为 null 表示删除 */
  recordChange(input: { conversationId: string; path: string; beforeHash: string | null; afterHash: string | null }): JournalRow
  /** 一轮记下的全部变更,按写入顺序;撤销时逆序回滚 */
  changesOf(conversationId: string): JournalRow[]
  /** 一条已经回滚完的变更:从变更集里销掉 */
  resolveChange(id: number): void
  /** 撤销一轮并取出它的变更集(同一个事务):文件按变更集逆序回滚 */
  undoRound(id: string): { round: ConversationRow; changes: JournalRow[] }
  /**
   * 撤销一批轮次并取出它们的变更集(同一个事务):并行轮次要一起撤,回滚顺序按变更集全局从新到旧。
   * 先全部标成撤销再回滚:崩在半路时剩下的都是"已撤销未回滚",下次打开按全局顺序接着做。
   */
  undoRounds(ids: string[]): { rounds: ConversationRow[]; changes: JournalRow[] }
  /** 撤销一轮并作废它的变更集(同一个事务):文件不回滚,只清掉这一轮的对话 */
  abandonRound(id: string): ConversationRow
  /** 标成了撤销却还留着变更的轮次:文件没回滚完,下次打开片子时接着做 */
  pendingRollbacks(): Array<{ conversationId: string; round: number }>
  /** 变更集还在引用的改前内容(去重):objects/ 的保留策略按它算 */
  referencedObjects(): string[]
  /** 素材索引:调用键 → 片子里的文件(同一句话、同一音色不重复合成);关键帧用 shot:<镜头 id>:<000 起三位序号> */
  findAsset(callKey: string): AssetRow | null
  /** 记下这次调用的产物:同一个调用键下次直接用它 */
  rememberAsset(input: { callKey: string; ref: string; sha256?: string; bytes?: number }): AssetRow
  /** 命中一次:hits + 1,更新最后使用时间 */
  touchAsset(id: string): void
  /** 素材索引的全部行,按调用键 */
  assets(): AssetRow[]
  /** 索引指向的文件不在了:销掉这一行 */
  forgetAsset(id: string): void
  /** 渲染记录:上一次成功渲染的整片键与输出文件名,以及上一次整片渲染失败的原因 */
  render(): FilmRender
  /** 记下一次成功的整片渲染;之前记的失败作废 */
  rememberRender(input: { key: string; out: string }): void
  /** 记下一次整片渲染失败:旧成片还在,但已不是这一版剪辑单的产物 */
  rememberRenderFailure(input: { out: string; message: string }): void
  /** 渲染记录作废:记的成片已经不在了 */
  forgetRender(): void
}

/** 只能由人写的决定:门禁批准、提案里的选择、手改补丁 */
export interface HumanDecisions {
  /** 批准一个阶段;之前选中的那一版与说明保留。decision 给出时一并记下(如文案确认时各拍的指纹) */
  approve(stage: string, input?: { summary?: string; decision?: unknown }): CheckpointRow
  /** 用户在提案里选了一版:记成这一阶段的决定;invalidate 里的阶段之前确认过的不再作数 */
  choose(stage: string, decision: unknown, input?: { summary?: string; invalidate?: string[] }): CheckpointRow
  /** 整个片段的手改换成这一份;空数组就是清掉 */
  setOverrides(clipId: string, overrides: Override[]): void
}

/** 手改按「定位到哪个元素」分行:at 选择器就是 field,片段自身(没有 at)用空串 */
export const overrideField = (entry: Override): string => entry.at ?? ''
/** 库里的一行 → 剪辑单里的一条手改 */
export const overrideEntry = (row: OverrideRow): Override => (row.field ? { at: row.field, ...(row.value as Override) } : (row.value as Override))

export function filmRecord(driver: SqlDriver, filmId: string): LibraryRecord {
  const assets = assetStore(driver)
  const decisions = decisionStore(driver)
  const library = libraryStore(driver)
  const conversations = conversationStore(driver)
  const journal = journalStore(driver)
  const owner = { filmId }
  return {
    checkpoints: () => decisions.checkpoints(filmId),
    overrides: () => {
      const out: Record<string, Override[]> = {}
      for (const row of decisions.overrides(filmId)) (out[row.clipId] ??= []).push(overrideEntry(row))
      return out
    },
    overrideRows: () => decisions.overrides(filmId),
    lastAgentWriteAt: (path) => journal.lastWriteAt(filmId, path),
    decisions: () => decisions.decisions(owner),
    appendDecision: (payload) => decisions.appendDecision(owner, payload),
    reviewRounds: () => library.findFilmById(filmId)?.reviewRounds ?? 0,
    addReviewRound: () => library.addReviewRound(filmId),
    rounds: () => conversations.list(owner),
    beginRound: (input) => conversations.begin(owner, input),
    commitRound: (id, usage) => conversations.commit(id, usage),
    voidRound: (id) => conversations.void(id),
    recordChange: (input) => journal.record({ filmId, ...input }),
    changesOf: (conversationId) => journal.entries(conversationId),
    resolveChange: (id) => journal.resolve(id),
    undoRound: (id) => driver.transaction(() => ({ round: conversations.void(id), changes: journal.entries(id) })),
    undoRounds: (ids) =>
      driver.transaction(() => ({
        rounds: ids.map((id) => conversations.void(id)),
        // 全局从新到旧:同一个文件被几轮改过时,必须按写入的相反顺序放回去
        changes: ids
          .flatMap((id) => journal.entries(id))
          .sort((a, b) => b.id - a.id),
      })),
    abandonRound: (id) =>
      driver.transaction(() => {
        const round = conversations.void(id)
        journal.discard(id)
        return round
      }),
    pendingRollbacks: () => journal.pendingRollbacks(filmId),
    referencedObjects: () => journal.referencedHashes(filmId),
    findAsset: (callKey) => assets.find(filmId, callKey),
    rememberAsset: (input) => assets.remember({ filmId, ...input }),
    touchAsset: (id) => assets.touch(id),
    assets: () => assets.list(filmId),
    forgetAsset: (id) => assets.forget(id),
    render: () => {
      const row = library.findFilmById(filmId)
      return row ? { key: row.idxRenderKey, out: row.idxRenderOut, failed: row.renderFailed } : { key: null, out: null, failed: null }
    },
    rememberRender: (input) => library.rememberRender(filmId, input),
    rememberRenderFailure: (input) => library.rememberRenderFailure(filmId, input),
    forgetRender: () => library.forgetRender(filmId),
  }
}

/** 工作区层的记录:只有决策审计与对话;门禁、手改、审查轮次、变更集、素材索引与渲染记录都属于片子 */
export function workspaceRecord(driver: SqlDriver, workspaceId: string): LibraryRecord {
  const decisions = decisionStore(driver)
  const conversations = conversationStore(driver)
  const owner = { workspaceId }
  const filmOnly = (what: string): never => {
    throw new Error(`${what}只属于片子`)
  }
  return {
    checkpoints: () => [],
    overrides: () => ({}),
    overrideRows: () => [],
    lastAgentWriteAt: () => null,
    decisions: () => decisions.decisions(owner),
    appendDecision: (payload) => decisions.appendDecision(owner, payload),
    reviewRounds: () => 0,
    addReviewRound: () => filmOnly('审查轮次'),
    rounds: () => conversations.list(owner),
    beginRound: (input) => conversations.begin(owner, input),
    commitRound: (id, usage) => conversations.commit(id, usage),
    voidRound: (id) => conversations.void(id),
    // 工作区层的会话不改片子里的文件:没有变更集可记,撤销也只改对话的状态
    recordChange: () => filmOnly('变更集'),
    changesOf: () => [],
    resolveChange: () => filmOnly('变更集'),
    undoRound: (id) => ({ round: conversations.void(id), changes: [] }),
    undoRounds: (ids) => ({ rounds: ids.map((id) => conversations.void(id)), changes: [] }),
    abandonRound: (id) => conversations.void(id),
    pendingRollbacks: () => [],
    referencedObjects: () => [],
    findAsset: () => null,
    rememberAsset: () => filmOnly('素材索引'),
    touchAsset: () => filmOnly('素材索引'),
    assets: () => [],
    forgetAsset: () => filmOnly('素材索引'),
    render: () => ({ key: null, out: null, failed: null }),
    rememberRender: () => filmOnly('渲染记录'),
    rememberRenderFailure: () => filmOnly('渲染记录'),
    forgetRender: () => filmOnly('渲染记录'),
  }
}

export function humanDecisions(driver: SqlDriver, filmId: string): HumanDecisions {
  const decisions = decisionStore(driver)
  return {
    approve: (stage, input = {}) => decisions.approve(filmId, stage, input),

    choose: (stage, decision, input = {}) =>
      driver.transaction(() => {
        const row = decisions.approve(filmId, stage, { ...input, decision })
        if (input.invalidate?.length) decisions.invalidate(filmId, input.invalidate)
        return row
      }),

    setOverrides: (clipId, overrides) =>
      driver.transaction(() => {
        const wanted = new Map(overrides.map((entry) => [overrideField(entry), entry]))
        for (const row of decisions.overrides(filmId)) {
          if (row.clipId === clipId && !wanted.has(row.field)) decisions.clearOverride(filmId, clipId, row.field)
        }
        for (const [field, entry] of wanted) {
          const { at: _selector, ...value } = entry
          decisions.setOverride(filmId, clipId, field, value)
        }
      }),
  }
}

// @motionshot/store — 一部片子(或一个工作区)在库里的记录,以及带着用户决定的那条写路径。
// agent 拿到的 LibraryRecord 只能读门禁与手改、追加决策、记审查轮次;
// 门禁批准、提案里的选择与手改补丁走 HumanDecisions,只有带着用户动作的那一层拿得到
// (工作台的 API、命令行、测试里扮演用户的那一段)——agent 的工具只拿得到 LibraryRecord。
import type { Override } from '@motionshot/protocol'
import { conversationStore } from './conversation-store.js'
import { decisionStore } from './decision-store.js'
import type { SqlDriver } from './driver.js'
import { journalStore } from './journal-store.js'
import { libraryStore } from './library-store.js'
import type { CheckpointRow, ConversationRow, ConversationUsage, DecisionRow, JournalRow, OverrideRow } from './types.js'

export interface LibraryRecord {
  /** 门禁:哪些阶段被人批准过、各自的说明与用户在提案里选的那一版 */
  checkpoints(): CheckpointRow[]
  /** 手改补丁:片段 id → 这个片段上的手改 */
  overrides(): Record<string, Override[]>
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
  beginRound(input?: { model?: string }): ConversationRow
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
  /** 撤销一轮并作废它的变更集(同一个事务):文件不回滚,只清掉这一轮的对话 */
  abandonRound(id: string): ConversationRow
  /** 标成了撤销却还留着变更的轮次:文件没回滚完,下次打开片子时接着做 */
  pendingRollbacks(): Array<{ conversationId: string; round: number }>
}

/** 只能由人写的决定:门禁批准、提案里的选择、手改补丁 */
export interface HumanDecisions {
  /** 批准一个阶段;之前选中的那一版与说明保留 */
  approve(stage: string, input?: { summary?: string }): CheckpointRow
  /** 用户在提案里选了一版:记成这一阶段的决定;invalidate 里的阶段之前确认过的不再作数 */
  choose(stage: string, decision: unknown, input?: { summary?: string; invalidate?: string[] }): CheckpointRow
  /** 整个片段的手改换成这一份;空数组就是清掉 */
  setOverrides(clipId: string, overrides: Override[]): void
}

/** 手改按「定位到哪个元素」分行:at 选择器就是 field,片段自身(没有 at)用空串 */
const fieldOf = (entry: Override): string => entry.at ?? ''
const toEntry = (row: OverrideRow): Override => (row.field ? { at: row.field, ...(row.value as Override) } : (row.value as Override))

export function filmRecord(driver: SqlDriver, filmId: string): LibraryRecord {
  const decisions = decisionStore(driver)
  const library = libraryStore(driver)
  const conversations = conversationStore(driver)
  const journal = journalStore(driver)
  const owner = { filmId }
  return {
    checkpoints: () => decisions.checkpoints(filmId),
    overrides: () => {
      const out: Record<string, Override[]> = {}
      for (const row of decisions.overrides(filmId)) (out[row.clipId] ??= []).push(toEntry(row))
      return out
    },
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
    abandonRound: (id) =>
      driver.transaction(() => {
        const round = conversations.void(id)
        journal.discard(id)
        return round
      }),
    pendingRollbacks: () => journal.pendingRollbacks(filmId),
  }
}

/** 工作区层的记录:只有决策审计与对话;门禁、手改、审查轮次与变更集都属于片子 */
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
    abandonRound: (id) => conversations.void(id),
    pendingRollbacks: () => [],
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
        const wanted = new Map(overrides.map((entry) => [fieldOf(entry), entry]))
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

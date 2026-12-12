// @motionshot/store — 一部片子(或一个工作区)在库里的记录,以及带着用户决定的那条写路径。
// agent 拿到的 LibraryRecord 只能读门禁与手改、追加决策、记审查轮次;
// 门禁批准、提案里的选择与手改补丁走 HumanDecisions,只有带着用户动作的那一层拿得到
// (工作台的 API、命令行、测试里扮演用户的那一段)——agent 的工具只拿得到 LibraryRecord。
import type { Override } from '@motionshot/protocol'
import { decisionStore } from './decision-store.js'
import type { SqlDriver } from './driver.js'
import { libraryStore } from './library-store.js'
import type { CheckpointRow, DecisionRow, OverrideRow } from './types.js'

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
  return {
    checkpoints: () => decisions.checkpoints(filmId),
    overrides: () => {
      const out: Record<string, Override[]> = {}
      for (const row of decisions.overrides(filmId)) (out[row.clipId] ??= []).push(toEntry(row))
      return out
    },
    decisions: () => decisions.decisions({ filmId }),
    appendDecision: (payload) => decisions.appendDecision({ filmId }, payload),
    reviewRounds: () => library.findFilmById(filmId)?.reviewRounds ?? 0,
    addReviewRound: () => library.addReviewRound(filmId),
  }
}

/** 工作区层的记录:只有决策审计;门禁、手改与审查轮次都属于片子 */
export function workspaceRecord(driver: SqlDriver, workspaceId: string): LibraryRecord {
  const decisions = decisionStore(driver)
  return {
    checkpoints: () => [],
    overrides: () => ({}),
    decisions: () => decisions.decisions({ workspaceId }),
    appendDecision: (payload) => decisions.appendDecision({ workspaceId }, payload),
    reviewRounds: () => 0,
    addReviewRound: () => {
      throw new Error('审查轮次只属于片子')
    },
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

// @motionshot/agent — 事实台账:这部片子要讲的事实从哪来、截至什么时候。
// 台账只存「结论 + 来源 + 日期」,不存网页正文:正文会把长片上下文撑爆,渲染也不需要它。
// 它是提示不是门禁:有没有出处由 agent 与用户判断,工具只负责记下来、读得到、查得动。
import { modeOf, scriptFileFor } from '../script.js'
import { done, fail, readText, schema, str, text, type ToolDefinition } from './shared.js'

const RESEARCH_STATE = 'research.json'

export interface ResearchEntry {
  id: string
  /** 一句话结论 */
  claim: string
  /** 来源 URL;没有就是未核实 */
  source?: string
  /** 来源的发布日期或数据截至日期 */
  publishedAt?: string
  status: 'sourced' | 'unsourced'
  note?: string
  at: string
  /** 这条更正了哪一条(只追加:旧条目留着,标上 supersededBy) */
  supersedes?: string
  /** 被哪一条更正了;有它就不再是现行结论 */
  supersededBy?: string
}

interface ResearchLedger {
  entries: ResearchEntry[]
}

function ledgerOf(ctx: { workspace: { readJson<T>(name: string, fallback: T): T } }): ResearchEntry[] {
  const raw = ctx.workspace.readJson<ResearchLedger>(RESEARCH_STATE, { entries: [] })
  return Array.isArray(raw.entries) ? raw.entries : []
}

/** 现行结论:没被更正的条目。核对与写稿只看它们 */
function activeEntries(entries: ResearchEntry[]): ResearchEntry[] {
  return entries.filter((entry) => !entry.supersededBy)
}

function nextId(entries: ResearchEntry[]): string {
  const max = entries.reduce((acc, entry) => Math.max(acc, Number(/^r(\d+)$/.exec(entry.id)?.[1] ?? 0)), 0)
  return `r${max + 1}`
}

/**
 * 稿子里需要出处的数:百分比、金额、日期与带单位的量。
 * 不抽秒数、镜数、段数这类制作数字——它们不是事实,抽出来只会满屏噪声。
 */
const FACT_TOKEN = /(?:\d{4}\s*年(?:\s*\d{1,2}\s*月)?(?:\s*\d{1,2}\s*日)?|\d{4}-\d{1,2}(?:-\d{1,2})?|\d[\d,]*(?:\.\d+)?\s*(?:%|％|‰|万|亿|美元|元|美金|人民币|人|台|次|家|倍|GB|MB|TB))/g

/** 「截至 2026-12-11」这种口径日期不是片子要讲的事实:抽数字前先抹掉,不然交付说明里的截至日期会被当成没出处的数 */
const AS_OF_CLAUSE = /截至\s*\d{4}\s*[-年/.]\s*\d{1,2}(?:\s*[-月/.]\s*\d{1,2})?/g

/** 每个数字连同它所在的那句话(截断),方便人判断这是不是一条事实 */
function claimTokens(source: string): Array<{ token: string; context: string }> {
  const out: Array<{ token: string; context: string }> = []
  const seen = new Set<string>()
  for (const segment of source.split(/[。！？!?\n]+/)) {
    const sentence = segment.trim()
    if (!sentence) continue
    for (const match of sentence.replace(AS_OF_CLAUSE, '截至').matchAll(FACT_TOKEN)) {
      const token = match[0].replace(/\s+/g, '')
      if (seen.has(token)) continue
      seen.add(token)
      out.push({ token, context: sentence.length > 60 ? `${sentence.slice(0, 60)}…` : sentence })
    }
  }
  return out
}

/** 「截至 2026-12-11」「截至 2026年12月」都算写了截至日期 */
const AS_OF = /截至\s*\d{4}\s*[-年/.]\s*\d{1,2}/

export const researchTools: ToolDefinition[] = [
  {
    name: 'add_research',
    description:
      '记一条事实卡到这部片子的台账:结论一句话,来源给 URL,尽量给来源的发布日期或数据截至日期。片子要讲的数字、名称、事件先记在这里,写稿与核对都从它出发;没有来源的也照实记成未核实,不要凭印象编来源。' +
      '台账只追加:改不了已有条目,要更正就新增一条并给 supersedes(旧条目留着,读的时候默认不返回)。附件从哪来、怎么用不记在这里,那是 list_materials 的事。',
    parameters: schema(
      {
        claim: str('一句话结论:这条事实是什么'),
        source: str('来源 URL,可空;没有就留空,不要编'),
        publishedAt: str('来源的发布日期或数据截至日期(如 2026-12-01),可空'),
        note: str('补充:口径、限制、与别的来源的出入,可空'),
        supersedes: str('这条更正哪一条已有记录(如 r3);不给就是新增'),
      },
      ['claim'],
    ),
    async run(args, ctx) {
      const claim = text(args, 'claim').trim()
      if (!claim) return fail('claim 不能为空')
      const entries = ledgerOf(ctx)
      const supersedes = typeof args.supersedes === 'string' ? args.supersedes.trim() : ''
      const replaced = supersedes ? entries.find((entry) => entry.id === supersedes) : undefined
      if (supersedes && !replaced) return fail(`台账里没有 ${supersedes}:用 read_research 看有哪些条目`)
      if (replaced?.supersededBy) return fail(`${supersedes} 已经被 ${replaced.supersededBy} 更正过:更正它自己的那一条,或直接新增一条。`)
      const source = typeof args.source === 'string' ? args.source.trim() : ''
      const publishedAt = typeof args.publishedAt === 'string' ? args.publishedAt.trim() : ''
      const note = typeof args.note === 'string' ? args.note.trim() : ''
      const id = nextId(entries)
      const entry: ResearchEntry = {
        id,
        claim,
        ...(source ? { source } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        ...(note ? { note } : {}),
        ...(supersedes ? { supersedes } : {}),
        status: source ? 'sourced' : 'unsourced',
        at: new Date().toISOString(),
      }
      const next = [...entries, entry]
      if (replaced) {
        for (const item of next) if (item.id === replaced.id) item.supersededBy = id
      }
      ctx.workspace.writeJson(RESEARCH_STATE, { entries: next })
      const notes: string[] = []
      if (entry.status === 'unsourced') notes.push('这条没有来源:只能当未核实的事实用,交付说明里要写明。')
      if (entry.status === 'sourced' && !entry.publishedAt) notes.push('有来源但没记日期:热点题材最好补上 publishedAt,免得把旧数据当现状。')
      if (replaced) notes.push(`${supersedes} 已标为被更正,旧记录留着可查。`)
      return done({ id, status: entry.status, total: next.length, ...(supersedes ? { supersedes } : {}), ...(notes.length > 0 ? { note: notes.join(' ') } : {}) })
    },
  },
  {
    name: 'read_research',
    readOnly: true,
    description:
      '读这部片子的事实台账:每条给结论、来源、日期与是否有来源。写稿、返修或写交付说明前先读它;query 给关键词只看相关的。台账是空的说明这部片子还没记过事实:要么不需要事实,要么该补。',
    parameters: schema({ query: str('关键词,可空;匹配结论、来源与备注'), includeSuperseded: { type: 'boolean', description: '连被更正的旧条目一起返回;缺省只看现行结论' } }),
    async run(args, ctx) {
      const all = ledgerOf(ctx)
      const active = activeEntries(all)
      const entries = args.includeSuperseded === true ? all : active
      if (all.length === 0) return done({ entries: [], total: 0, note: '台账是空的:这部片子还没有记过事实。' })
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      const picked = query ? entries.filter((entry) => `${entry.claim} ${entry.source ?? ''} ${entry.note ?? ''}`.toLowerCase().includes(query)) : entries
      const unsourced = entries.filter((entry) => entry.status === 'unsourced').length
      const dates = entries.map((entry) => entry.publishedAt).filter((date): date is string => Boolean(date)).sort()
      const notes: string[] = []
      if (query && picked.length === 0) notes.push(`没有匹配「${query}」的条目。`)
      if (unsourced > 0) notes.push(`有 ${unsourced} 条没有来源:用到它们时在交付说明里写明未核实。`)
      const superseded = all.length - active.length
      if (superseded > 0 && args.includeSuperseded !== true) notes.push(`另有 ${superseded} 条已被更正的旧记录(includeSuperseded=true 可看)。`)
      return done({
        total: entries.length,
        ...(query ? { query, matched: picked.length } : {}),
        entries: picked.map((entry) => ({
          id: entry.id,
          claim: entry.claim,
          status: entry.status,
          ...(entry.source ? { source: entry.source } : {}),
          ...(entry.publishedAt ? { publishedAt: entry.publishedAt } : {}),
          ...(entry.note ? { note: entry.note } : {}),
          ...(entry.supersedes ? { supersedes: entry.supersedes } : {}),
          ...(entry.supersededBy ? { supersededBy: entry.supersededBy } : {}),
        })),
        unsourced,
        ...(superseded > 0 ? { superseded } : {}),
        ...(dates.length > 0 ? { oldest: dates[0], newest: dates[dates.length - 1] } : {}),
        ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
      })
    },
  },
  {
    name: 'check_facts',
    readOnly: true,
    description:
      '核对稿子里的数字、金额与日期有没有台账条目对应:把文稿(缺省读执行文档——文案驱动读 script.md,画面驱动读 storyboard.md;两份都没有就读 treatment.md)里的百分比、金额、日期与带单位的量抽出来,看台账里有没有提到同一个数(结论、备注或来源日期里出现都算);也报出文稿里有没有写「截至某天」。这是提示不是门禁:台账里有不代表核实过,没有也不一定是错的——要么 add_research 补一条,要么改稿,要么在交付说明里写明。',
    parameters: schema({ text: str('要核对的文稿;可空,缺省读执行文档(script.md / storyboard.md)') }),
    async run(args, ctx) {
      const given = typeof args.text === 'string' && args.text.trim() ? args.text : null
      const preferred = scriptFileFor(modeOf(ctx.workspace))
      const defaultValue = readText(ctx.workspace.path(preferred)) ?? readText(ctx.workspace.path('treatment.md'))
      const defaultFile = readText(ctx.workspace.path(preferred)) !== null ? preferred : 'treatment.md'
      const source = given ?? defaultValue
      if (source === null) return fail('没有执行文档也没有 treatment.md,而且没给 text:不知道要核对哪份稿子')
      const entries = activeEntries(ledgerOf(ctx))
      // 台账里出现同一个数就算有对应条目:结论、备注或来源日期里出现都算;空白先去掉,「1.2 美元」与「1.2美元」是同一个数
      const haystack = entries.map((entry) => `${entry.claim} ${entry.note ?? ''} ${entry.publishedAt ?? ''}`).join('\n').replace(/\s+/g, '')
      const tokens = claimTokens(source)
      const unmatched = tokens.filter((item) => !haystack.includes(item.token))
      const unsourced = entries.filter((entry) => entry.status === 'unsourced').length
      const notes: string[] = []
      if (entries.length === 0) {
        notes.push('台账是空的:这些数字都没有出处。要么 add_research 补来源,要么改稿,要么在交付说明里写明来源与截至日期。')
      } else if (unmatched.length > 0) {
        notes.push(`有 ${unmatched.length} 个数在台账里找不到对应条目:补一条 add_research,或改稿,或在交付说明里写明出处。`)
      } else if (tokens.length > 0) {
        notes.push('稿子里的数字都能在台账里找到对应条目;台账里有来源的才算核实过。')
      }
      // 交付说明要带「截至某天」:缺了就提醒(只报告,不拦)
      const asOf = AS_OF.test(source)
      if (!asOf) notes.push('这份文稿里没有「截至 YYYY-MM-DD」:交付说明要带上截至日期(用【当前状态】里给的今天,或台账里来源的截至日期),不要凭印象写年份。')
      return done({
        source: given ? 'text' : defaultFile,
        total: tokens.length,
        matched: tokens.length - unmatched.length,
        unmatched: unmatched.slice(0, 20),
        ledger: entries.length,
        unsourced,
        asOf,
        ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
      })
    },
  },
]

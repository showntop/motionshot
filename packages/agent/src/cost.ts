// @motionshot/agent — 成本治理:价格表、按 token 估算费用、三档预算(observe / warn / cap)。
//
// 库里已经按轮记了 prompt / completion / 命中缓存的 token;这里只做「token × 单价」和护栏。
// 价格不内置:模型名与单价都是部署方自己的事,写进环境变量或一个 JSON 文件,没有价格就只报 token、不编费用。
// 费用是估算,不是账单:网关的计费口径(缓存折扣、阶梯价)以账单为准。
import { existsSync, readFileSync } from 'node:fs'

export interface ModelPrice {
  /** 每百万输入 token 的价格 */
  input: number
  /** 每百万输出 token 的价格 */
  output: number
  /** 每百万命中前缀缓存的输入 token 的价格;没给就按 input 算 */
  cachedInput?: number
}

/** 模型名 → 单价;`*` 是缺省价(模型名对不上时用) */
export type PriceTable = Record<string, ModelPrice>

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  cachedTokens: number
}

export interface CostEstimate {
  /** 估算费用;没有这个模型的价格就是 null */
  cost: number | null
  currency: string
}

export type BudgetMode = 'observe' | 'warn' | 'cap'

export interface CostBudget {
  mode: BudgetMode
  /** 全片累计上限(货币单位);没给就是不限 */
  film?: number
  /** 这一轮(长片里是这一段)上限;没给就是不限 */
  round?: number
}

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)

function parsePrices(raw: string): PriceTable {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const table: PriceTable = {}
  for (const [model, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const input = num((value as Record<string, unknown>).input)
    const output = num((value as Record<string, unknown>).output)
    if (input === null || output === null) continue
    const cachedInput = num((value as Record<string, unknown>).cachedInput)
    table[model] = { input, output, ...(cachedInput === null ? {} : { cachedInput }) }
  }
  return table
}

/**
 * 价格表:`MOTIONSHOT_PRICES` 是一段 JSON,`MOTIONSHOT_PRICES_FILE` 指向一个 JSON 文件;两处都有时文件优先。
 * 形如 {"模型名": {"input": 3, "output": 15, "cachedInput": 0.3}},单位是每百万 token。
 */
export function pricesFromEnv(env: NodeJS.ProcessEnv = process.env): PriceTable {
  const file = env.MOTIONSHOT_PRICES_FILE?.trim()
  if (file && existsSync(file)) {
    try {
      const fromFile = parsePrices(readFileSync(file, 'utf8'))
      if (Object.keys(fromFile).length > 0) return fromFile
    } catch {
      // 读不到就退回环境变量里的那一段
    }
  }
  const inline = env.MOTIONSHOT_PRICES?.trim()
  return inline ? parsePrices(inline) : {}
}

export function currencyFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.MOTIONSHOT_PRICE_CURRENCY?.trim() || 'USD'
}

/** 按 token 估算费用;模型没有价格(也没有 `*`)时返回 null,只报 token */
export function estimateCost(usage: TokenUsage, model: string | null | undefined, prices: PriceTable, currency = 'USD'): CostEstimate {
  const price = (model ? prices[model] : undefined) ?? prices['*']
  if (!price) return { cost: null, currency }
  const cached = Math.max(0, Math.min(usage.cachedTokens, usage.promptTokens))
  const fresh = Math.max(0, usage.promptTokens - cached)
  const cost = (fresh * price.input + cached * (price.cachedInput ?? price.input) + Math.max(0, usage.completionTokens) * price.output) / 1_000_000
  return { cost, currency }
}

/**
 * 预算:`MOTIONSHOT_BUDGET_MODE` 是 observe(只记)/ warn(超了提醒一次,继续)/ cap(超了停下);
 * `MOTIONSHOT_BUDGET_COST` 是全片上限,`MOTIONSHOT_BUDGET_COST_ROUND` 是单轮上限。缺省 observe、不限。
 */
export function costBudgetFromEnv(env: NodeJS.ProcessEnv = process.env): CostBudget {
  const asked = (env.MOTIONSHOT_BUDGET_MODE ?? '').trim().toLowerCase()
  const mode: BudgetMode = asked === 'warn' || asked === 'cap' ? asked : 'observe'
  const film = num(Number(env.MOTIONSHOT_BUDGET_COST))
  const round = num(Number(env.MOTIONSHOT_BUDGET_COST_ROUND))
  return { mode, ...(film === null ? {} : { film }), ...(round === null ? {} : { round }) }
}

/** 长片按段分摊:每段一份,未用完的不结转(可预测);段数不知道就不分摊,只留全片上限 */
export function splitFilmBudget(budget: CostBudget, parts: number): CostBudget {
  if (budget.film === undefined || !(parts > 1)) return budget
  return { ...budget, round: budget.round ?? budget.film / parts }
}

/** 这一笔花销算不算超:observe 永远不算;warn 提醒;cap 停下 */
export function budgetVerdict(spent: number | null, limit: number | undefined, mode: BudgetMode): 'ok' | 'warn' | 'stop' {
  if (mode === 'observe' || spent === null || limit === undefined) return 'ok'
  if (spent < limit) return 'ok'
  return mode === 'cap' ? 'stop' : 'warn'
}

export function formatCost(cost: number | null, currency: string): string {
  if (cost === null) return '未计价'
  const digits = cost >= 1 ? 2 : 4
  return `${currency} ${cost.toFixed(digits)}`
}

/**
 * 付费工具的单次估价:`MOTIONSHOT_TOOL_COSTS` 是一段 JSON,工具名 → 每次调用的费用。
 * 不内置价目:旁白、配乐、图片生成的价钱各家不同,没配就不问。
 */
export function toolCostsFromEnv(env: NodeJS.ProcessEnv = process.env): Record<string, number> {
  const raw = env.MOTIONSHOT_TOOL_COSTS?.trim()
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const costs: Record<string, number> = {}
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const cost = num(value)
    if (cost !== null) costs[name] = cost
  }
  return costs
}

/** 单次付费操作超过这个费用就先问用户;没配就是不问 */
export function paidToolThresholdFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.MOTIONSHOT_PAID_TOOL_THRESHOLD?.trim()
  if (!raw) return null
  const asked = Number(raw)
  return Number.isFinite(asked) && asked >= 0 ? asked : null
}

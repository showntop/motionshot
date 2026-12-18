import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { budgetVerdict, costBudgetFromEnv, currencyFromEnv, estimateCost, formatCost, paidToolThresholdFromEnv, pricesFromEnv, splitFilmBudget, toolCostsFromEnv } from './cost.js'

let dir = ''
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

describe('价格表', () => {
  it('从环境变量读;写坏了、缺字段或不是数字就当没有这一条', () => {
    expect(pricesFromEnv({})).toEqual({})
    expect(pricesFromEnv({ MOTIONSHOT_PRICES: '不是 JSON' })).toEqual({})
    expect(pricesFromEnv({ MOTIONSHOT_PRICES: '{"a":{"input":3,"output":15}}' })).toEqual({ a: { input: 3, output: 15 } })
    expect(pricesFromEnv({ MOTIONSHOT_PRICES: '{"a":{"input":3,"output":15,"cachedInput":0.3}}' })).toEqual({ a: { input: 3, output: 15, cachedInput: 0.3 } })
    // 缺 output、单价是负数或不是数字:这一条不认
    expect(pricesFromEnv({ MOTIONSHOT_PRICES: '{"a":{"input":3},"b":{"input":-1,"output":2},"c":{"input":"x","output":2}}' })).toEqual({})
  })

  it('价格文件优先于环境变量;读不到就退回环境变量', () => {
    dir = mkdtempSync(join(tmpdir(), 'motionshot-prices-'))
    const file = join(dir, 'prices.json')
    writeFileSync(file, '{"m":{"input":1,"output":2}}')
    expect(pricesFromEnv({ MOTIONSHOT_PRICES_FILE: file, MOTIONSHOT_PRICES: '{"m":{"input":9,"output":9}}' })).toEqual({ m: { input: 1, output: 2 } })
    expect(pricesFromEnv({ MOTIONSHOT_PRICES_FILE: join(dir, '没有这个文件.json'), MOTIONSHOT_PRICES: '{"m":{"input":9,"output":9}}' })).toEqual({ m: { input: 9, output: 9 } })
  })
})

describe('估算费用', () => {
  const prices = { m: { input: 3, output: 15, cachedInput: 0.3 } }

  it('命中前缀缓存的输入按缓存价算,没给缓存价就按输入价', () => {
    // 100 万输入(其中 90 万命中缓存)+ 10 万输出
    const usage = { promptTokens: 1_000_000, completionTokens: 100_000, cachedTokens: 900_000 }
    expect(estimateCost(usage, 'm', prices).cost).toBeCloseTo((100_000 * 3 + 900_000 * 0.3 + 100_000 * 15) / 1_000_000, 10)
    expect(estimateCost(usage, 'm', { m: { input: 3, output: 15 } }).cost).toBeCloseTo((1_000_000 * 3 + 100_000 * 15) / 1_000_000, 10)
  })

  it('缓存命中数不会超过输入数', () => {
    const usage = { promptTokens: 100, completionTokens: 0, cachedTokens: 500 }
    expect(estimateCost(usage, 'm', prices).cost).toBeCloseTo((100 * 0.3) / 1_000_000, 12)
  })

  it('没有这个模型的价格就是 null:只报 token,不编费用;`*` 是缺省价', () => {
    const usage = { promptTokens: 1000, completionTokens: 100, cachedTokens: 0 }
    expect(estimateCost(usage, '别的模型', prices)).toEqual({ cost: null, currency: 'USD' })
    expect(estimateCost(usage, null, prices).cost).toBeNull()
    expect(estimateCost(usage, '别的模型', { '*': { input: 1, output: 1 } }).cost).toBeCloseTo(1100 / 1_000_000, 12)
  })

  it('货币单位从环境变量读;展示保留四位小数', () => {
    expect(currencyFromEnv({})).toBe('USD')
    expect(currencyFromEnv({ MOTIONSHOT_PRICE_CURRENCY: 'CNY' })).toBe('CNY')
    expect(formatCost(null, 'USD')).toBe('未计价')
    expect(formatCost(0.123456, 'USD')).toBe('USD 0.1235')
    expect(formatCost(12.3456, 'USD')).toBe('USD 12.35')
  })
})

describe('预算', () => {
  it('三档:observe 只记不拦,warn 提醒,cap 停下;没超都是 ok', () => {
    expect(budgetVerdict(10, 5, 'observe')).toBe('ok')
    expect(budgetVerdict(10, 5, 'warn')).toBe('warn')
    expect(budgetVerdict(10, 5, 'cap')).toBe('stop')
    expect(budgetVerdict(4, 5, 'cap')).toBe('ok')
    // 到了上限就算超
    expect(budgetVerdict(5, 5, 'cap')).toBe('stop')
    // 没有上限或估不出费用:不拦
    expect(budgetVerdict(10, undefined, 'cap')).toBe('ok')
    expect(budgetVerdict(null, 5, 'cap')).toBe('ok')
  })

  it('从环境变量读;没配或写错就是 observe、不限', () => {
    expect(costBudgetFromEnv({})).toEqual({ mode: 'observe' })
    expect(costBudgetFromEnv({ MOTIONSHOT_BUDGET_MODE: 'cap', MOTIONSHOT_BUDGET_COST: '20', MOTIONSHOT_BUDGET_COST_ROUND: '2.5' })).toEqual({ mode: 'cap', film: 20, round: 2.5 })
    expect(costBudgetFromEnv({ MOTIONSHOT_BUDGET_MODE: '随便', MOTIONSHOT_BUDGET_COST: '不是数' })).toEqual({ mode: 'observe' })
  })

  it('长片按段分摊:每段一份,未用完的不结转;已经给了单轮上限就照给的', () => {
    const film = { mode: 'cap' as const, film: 24 }
    expect(splitFilmBudget(film, 8)).toEqual({ mode: 'cap', film: 24, round: 3 })
    expect(splitFilmBudget({ ...film, round: 5 }, 8)).toEqual({ mode: 'cap', film: 24, round: 5 })
    // 只有一段或没给全片上限:不分摊
    expect(splitFilmBudget(film, 1)).toEqual(film)
    expect(splitFilmBudget({ mode: 'warn' as const }, 8)).toEqual({ mode: 'warn' })
  })

  it('付费工具的单次估价与阈值:没配就不问,写坏了当没配', () => {
    expect(toolCostsFromEnv({})).toEqual({})
    expect(toolCostsFromEnv({ MOTIONSHOT_TOOL_COSTS: '不是 JSON' })).toEqual({})
    expect(toolCostsFromEnv({ MOTIONSHOT_TOOL_COSTS: '{"generate_voice":0.002,"make_music":0.05,"bad":"x"}' })).toEqual({ generate_voice: 0.002, make_music: 0.05 })
    expect(paidToolThresholdFromEnv({})).toBeNull()
    expect(paidToolThresholdFromEnv({ MOTIONSHOT_PAID_TOOL_THRESHOLD: '0.05' })).toBe(0.05)
    expect(paidToolThresholdFromEnv({ MOTIONSHOT_PAID_TOOL_THRESHOLD: '不是数' })).toBeNull()
  })
})

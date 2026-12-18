// @motionshot/agent — 模型入口注册表:一个模型名对应一套地址与密钥,用户只切模型。
// 默认入口是 MOTIONSHOT_LLM_*,其余入口用 MOTIONSHOT_LLM_PROVIDER_<ID>_{BASE_URL,KEY,MODELS}。
import { createOpenAILLM, normalizeReasoningEffort, type LLM } from './llm.js'

export interface LLMProvider {
  /** 入口 id:default 或环境变量里那段大写字的小写形式 */
  id: string
  /** 人看的名字;没有就给 id */
  label: string
  /** 缺省用 OpenAI 官方地址 */
  baseUrl?: string
  apiKey: string
  /** 这家入口上认识的模型名;空表示靠 /models 探测或手输 */
  models: string[]
}

/** 内置入口的缺省值:只填密钥就能用,地址、模型名与显示名仍可用环境变量覆盖 */
export interface LLMProviderPreset {
  label: string
  baseUrl: string
  models: string[]
}

export const LLM_PROVIDER_PRESETS: Record<string, LLMProviderPreset> = {
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
}

/** 一个入口一段:ID 只用大写字母与数字,免得下划线把名字切乱 */
const BLOCK_KEY = /^MOTIONSHOT_LLM_PROVIDER_([A-Z0-9]+)_(BASE_URL|KEY|MODELS|LABEL)$/

const DEFAULT_BASE = 'https://api.openai.com/v1'

function trim(value: string | undefined): string {
  return value?.trim() ?? ''
}

/** 逗号、顿号、空白分开的模型名;去空去重,保留用户写的顺序 */
function modelList(value: string | undefined): string[] {
  const raw = trim(value)
  if (!raw) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，、\s]+/)) {
    const model = part.trim()
    if (!model || seen.has(model)) continue
    seen.add(model)
    out.push(model)
  }
  return out
}

/**
 * 从环境变量装配所有入口。没配密钥的入口不算数:它既不能被选中,也不该出现在模型列表里。
 * 默认入口为空但配了别的入口时,默认入口不占位,省得选中它报 401。
 * 内置入口(如 deepseek)只填 _KEY 就有缺省地址与模型名;点名它时通用 MOTIONSHOT_LLM_* 的密钥也认。
 */
export function llmProviders(env: Record<string, string | undefined> = process.env): LLMProvider[] {
  const providers: LLMProvider[] = []
  const active = trim(env.MOTIONSHOT_LLM_PROVIDER).toLowerCase()
  const defaultKey = trim(env.MOTIONSHOT_LLM_KEY)

  const blocks = new Map<string, { baseUrl?: string; apiKey?: string; models?: string; label?: string }>()
  for (const [key, value] of Object.entries(env)) {
    const matched = BLOCK_KEY.exec(key)
    if (!matched || !trim(value)) continue
    const id = matched[1]!.toLowerCase()
    const block = blocks.get(id) ?? {}
    if (matched[2] === 'BASE_URL') block.baseUrl = trim(value)
    else if (matched[2] === 'KEY') block.apiKey = trim(value)
    else if (matched[2] === 'MODELS') block.models = value
    else block.label = trim(value)
    blocks.set(id, block)
  }

  const activePreset = active ? LLM_PROVIDER_PRESETS[active] : undefined
  const activeBlock = active ? blocks.get(active) : undefined
  // 点名了内置入口又只给了通用密钥:这份配置归这家入口,不再留一个重复的 default
  const genericForPreset = Boolean(activePreset && defaultKey && !activeBlock?.apiKey)
  if (defaultKey && !genericForPreset) {
    providers.push({
      id: 'default',
      label: trim(env.MOTIONSHOT_LLM_LABEL) || '默认',
      ...(trim(env.MOTIONSHOT_LLM_BASE_URL) ? { baseUrl: trim(env.MOTIONSHOT_LLM_BASE_URL) } : {}),
      apiKey: defaultKey,
      models: modelList(env.MOTIONSHOT_LLM_MODEL),
    })
  }

  for (const [id, block] of blocks) {
    if (!block.apiKey) continue
    // default 段已经被 MOTIONSHOT_LLM_* 占了:再写一段 default 只会让人以为它能覆盖
    if (id === 'default' && providers.some((provider) => provider.id === 'default')) continue
    const preset = LLM_PROVIDER_PRESETS[id]
    const baseUrl = block.baseUrl || preset?.baseUrl
    providers.push({
      id,
      label: block.label || preset?.label || id,
      ...(baseUrl ? { baseUrl } : {}),
      apiKey: block.apiKey,
      models: block.models !== undefined ? modelList(block.models) : (preset?.models.slice() ?? []),
    })
  }

  if (genericForPreset && activePreset) {
    const genericModels = modelList(env.MOTIONSHOT_LLM_MODEL)
    const models = [...activePreset.models, ...genericModels.filter((model) => !activePreset.models.includes(model))]
    const baseUrl = activeBlock?.baseUrl || trim(env.MOTIONSHOT_LLM_BASE_URL) || activePreset.baseUrl
    providers.push({
      id: active,
      label: activeBlock?.label || trim(env.MOTIONSHOT_LLM_LABEL) || activePreset.label,
      baseUrl,
      apiKey: defaultKey,
      models: activeBlock?.models !== undefined ? modelList(activeBlock.models) : models,
    })
  }
  return providers
}

export function providerBaseUrl(provider: LLMProvider): string {
  return (provider.baseUrl?.trim() || DEFAULT_BASE).replace(/\/+$/, '')
}

/**
 * 选哪家、用哪个模型:
 * 1. 点名了 MOTIONSHOT_LLM_PROVIDER 就走它;
 * 2. 没点名就按模型名反查,谁列了这个模型就用谁(默认入口不参与反查:它是兜底,不是路由目标);
 * 3. 都对不上就用默认入口,再不行用第一家。
 * 模型名为空时用入口自己列的第一个,这样只切入口也能开工。
 */
export function resolveLLMProvider(
  env: Record<string, string | undefined> = process.env,
  model?: string,
): { provider: LLMProvider; model: string } | null {
  const providers = llmProviders(env)
  if (providers.length === 0) return null
  const wanted = (model ?? trim(env.MOTIONSHOT_LLM_MODEL)).trim()
  const active = trim(env.MOTIONSHOT_LLM_PROVIDER).toLowerCase()
  const named = active ? providers.find((provider) => provider.id === active) : undefined
  const matched = wanted ? providers.find((provider) => provider.id !== 'default' && provider.models.includes(wanted)) : undefined
  const provider = named ?? matched ?? providers.find((item) => item.id === 'default') ?? providers[0]!
  const chosen = wanted || provider.models[0] || ''
  return chosen ? { provider, model: chosen } : null
}

/** 按环境变量造一个能用的 LLM;没有模型名或没有任何入口密钥时返回 null */
export function llmFromProviders(env: Record<string, string | undefined> = process.env): LLM | null {
  const resolved = resolveLLMProvider(env)
  return resolved ? llmOf(resolved, env) : null
}

function llmOf(resolved: { provider: LLMProvider; model: string }, env: Record<string, string | undefined>): LLM {
  const timeout = Number(env.MOTIONSHOT_LLM_TIMEOUT_MS)
  const firstByte = Number(env.MOTIONSHOT_LLM_FIRST_BYTE_TIMEOUT_MS)
  const idle = Number(env.MOTIONSHOT_LLM_IDLE_TIMEOUT_MS)
  const continuations = Number(env.MOTIONSHOT_LLM_MAX_CONTINUATIONS)
  const retries = Number(env.MOTIONSHOT_LLM_RETRIES)
  const promptCache = trim(env.MOTIONSHOT_LLM_PROMPT_CACHE).toLowerCase()
  // 思考强度只认合法档位;写错时宁可不发,由网关定缺省,别拿 400 换一句配置
  const reasoningEffort = normalizeReasoningEffort(env.MOTIONSHOT_LLM_REASONING_EFFORT)
  return createOpenAILLM({
    apiKey: resolved.provider.apiKey,
    model: resolved.model,
    baseUrl: providerBaseUrl(resolved.provider),
    ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
    ...(Number.isFinite(firstByte) && firstByte > 0 ? { firstByteTimeoutMs: firstByte } : {}),
    ...(Number.isFinite(idle) && idle > 0 ? { idleTimeoutMs: idle } : {}),
    ...(Number.isFinite(continuations) && continuations >= 0 ? { maxContinuations: Math.floor(continuations) } : {}),
    ...(Number.isFinite(retries) && retries >= 0 ? { retries: Math.floor(retries) } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(promptCache === 'anthropic' ? { promptCache: 'anthropic' as const } : {}),
  })
}

/**
 * 换一个模型做某件事(审片、并行写镜头):配了才换,没配返回 null,调用方退回导演那个模型。
 * `MOTIONSHOT_LLM_<ROLE>_MODEL` 点名模型,`MOTIONSHOT_LLM_<ROLE>_PROVIDER` 可以点名入口;不点名就按模型名反查。
 */
function roleLlm(env: Record<string, string | undefined>, role: 'REVIEW' | 'SHOT'): LLM | null {
  const model = trim(env[`MOTIONSHOT_LLM_${role}_MODEL`])
  if (!model) return null
  const provider = trim(env[`MOTIONSHOT_LLM_${role}_PROVIDER`]).toLowerCase()
  const resolved = resolveLLMProvider(provider ? { ...env, MOTIONSHOT_LLM_PROVIDER: provider } : env, model)
  return resolved ? llmOf(resolved, env) : null
}

/** 独立审片用的模型;没配就是 null(与导演共用一个模型) */
export function reviewLlmFromEnv(env: Record<string, string | undefined> = process.env): LLM | null {
  return roleLlm(env, 'REVIEW')
}

/** 并行写镜头的写手用的模型;没配就是 null(与导演共用一个模型) */
export function shotLlmFromEnv(env: Record<string, string | undefined> = process.env): LLM | null {
  return roleLlm(env, 'SHOT')
}

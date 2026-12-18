import { describe, expect, it } from 'vitest'
import { LLM_PROVIDER_PRESETS, llmProviders, providerBaseUrl, resolveLLMProvider } from './providers.js'

const env = {
  MOTIONSHOT_LLM_BASE_URL: 'https://a.example/v1/',
  MOTIONSHOT_LLM_KEY: 'k1',
  MOTIONSHOT_LLM_MODEL: 'deepseek-reasoner',
  MOTIONSHOT_LLM_PROVIDER_GLM_BASE_URL: 'https://b.example/v1',
  MOTIONSHOT_LLM_PROVIDER_GLM_KEY: 'k2',
  MOTIONSHOT_LLM_PROVIDER_GLM_MODELS: 'glm-5.4, glm-4.6',
}

describe('模型入口', () => {
  it('按前缀装配入口;没配密钥的段不算数,地址结尾的斜杠会去掉', () => {
    const providers = llmProviders(env)
    expect(providers.map((provider) => provider.id)).toEqual(['default', 'glm'])
    expect(providers[1]).toMatchObject({ label: 'glm', models: ['glm-5.4', 'glm-4.6'] })
    expect(providerBaseUrl(providers[0]!)).toBe('https://a.example/v1')
    expect(llmProviders({ MOTIONSHOT_LLM_PROVIDER_GLM_BASE_URL: 'https://b.example/v1' })).toEqual([])
  })

  it('模型名决定走哪家;点名入口优先;都对不上退默认', () => {
    expect(resolveLLMProvider(env, 'glm-5.4')).toMatchObject({ provider: { id: 'glm' }, model: 'glm-5.4' })
    expect(resolveLLMProvider({ ...env, MOTIONSHOT_LLM_PROVIDER: 'glm' }, 'deepseek-reasoner')).toMatchObject({ provider: { id: 'glm' }, model: 'deepseek-reasoner' })
    expect(resolveLLMProvider(env, 'unknown-model')?.provider.id).toBe('default')
    expect(resolveLLMProvider({ MOTIONSHOT_LLM_KEY: 'k1' })).toBeNull()
  })

  it('只配了别的入口也能用;模型名空时用入口列的第一个', () => {
    const only = { MOTIONSHOT_LLM_PROVIDER_GLM_KEY: 'k2', MOTIONSHOT_LLM_MODEL: '', MOTIONSHOT_LLM_PROVIDER_GLM_MODELS: 'glm-5.4' }
    expect(resolveLLMProvider(only)).toMatchObject({ provider: { id: 'glm' }, model: 'glm-5.4' })
  })

  it('内置 DeepSeek 入口:只填密钥就用缺省地址与模型,地址与模型可以覆盖', () => {
    const deepseek = LLM_PROVIDER_PRESETS.deepseek!
    const standard = resolveLLMProvider({ MOTIONSHOT_LLM_PROVIDER_DEEPSEEK_KEY: 'sk-ds' })
    expect(standard).toMatchObject({ provider: { id: 'deepseek', label: 'DeepSeek', apiKey: 'sk-ds' }, model: 'deepseek-chat' })
    expect(standard && providerBaseUrl(standard.provider)).toBe(deepseek.baseUrl)
    expect(llmProviders({ MOTIONSHOT_LLM_PROVIDER_DEEPSEEK_KEY: 'sk-ds' })[0]!.models).toEqual(deepseek.models)

    const overridden = resolveLLMProvider({
      MOTIONSHOT_LLM_PROVIDER_DEEPSEEK_KEY: 'sk-ds',
      MOTIONSHOT_LLM_PROVIDER_DEEPSEEK_BASE_URL: 'https://proxy.example/v1/',
      MOTIONSHOT_LLM_PROVIDER_DEEPSEEK_MODELS: 'deepseek-v4, deepseek-chat',
      MOTIONSHOT_LLM_PROVIDER_DEEPSEEK_LABEL: 'DeepSeek 代理',
    })
    expect(overridden).toMatchObject({ provider: { label: 'DeepSeek 代理', models: ['deepseek-v4', 'deepseek-chat'] }, model: 'deepseek-v4' })
    expect(overridden && providerBaseUrl(overridden.provider)).toBe('https://proxy.example/v1')
  })

  it('点名内置入口时通用密钥归它;模型名与地址照样可用通用键覆盖', () => {
    const providers = llmProviders({ MOTIONSHOT_LLM_PROVIDER: 'deepseek', MOTIONSHOT_LLM_KEY: 'sk-ds', MOTIONSHOT_LLM_MODEL: 'deepseek-reasoner' })
    expect(providers.map((provider) => provider.id)).toEqual(['deepseek'])
    expect(providers[0]).toMatchObject({ label: 'DeepSeek', apiKey: 'sk-ds', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'] })
    expect(resolveLLMProvider({ MOTIONSHOT_LLM_PROVIDER: 'deepseek', MOTIONSHOT_LLM_KEY: 'sk-ds' })).toMatchObject({
      provider: { id: 'deepseek' },
      model: 'deepseek-chat',
    })
    const proxied = resolveLLMProvider({ MOTIONSHOT_LLM_PROVIDER: 'deepseek', MOTIONSHOT_LLM_KEY: 'sk-ds', MOTIONSHOT_LLM_BASE_URL: 'https://proxy.example/v1/' })
    expect(proxied && providerBaseUrl(proxied.provider)).toBe('https://proxy.example/v1')
  })

  it('内置入口与默认入口并存时互不覆盖', () => {
    const providers = llmProviders({ ...env, MOTIONSHOT_LLM_PROVIDER_DEEPSEEK_KEY: 'sk-ds' })
    expect(providers.map((provider) => provider.id)).toEqual(['default', 'glm', 'deepseek'])
    expect(resolveLLMProvider({ ...env, MOTIONSHOT_LLM_PROVIDER_DEEPSEEK_KEY: 'sk-ds' }, 'deepseek-reasoner')).toMatchObject({
      provider: { id: 'deepseek' },
      model: 'deepseek-reasoner',
    })
  })
})

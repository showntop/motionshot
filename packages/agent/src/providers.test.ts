import { describe, expect, it } from 'vitest'
import { llmProviders, providerBaseUrl, resolveLLMProvider } from './providers.js'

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
})

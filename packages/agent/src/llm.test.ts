import { describe, expect, it } from 'vitest'
import { createOpenAILLM, ScriptedLLM, toolCall, type LLMUsage } from './llm.js'
import { llmFromEnv } from './agent.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('createOpenAILLM', () => {
  it('解析 tool_calls,并在请求体里带上 tools 与工具结果消息', async () => {
    let body: Record<string, unknown> | undefined
    const llm = createOpenAILLM({
      apiKey: 'secret',
      model: 'test-model',
      baseUrl: 'https://example.com/v1/',
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return jsonResponse({
          choices: [{
            message: {
              content: null,
              tool_calls: [toolCall('c1', 'get_workspace', {})],
            },
          }],
        })
      }) as typeof globalThis.fetch,
    })

    const message = await llm.chat({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'assistant', content: null, tool_calls: [toolCall('c1', 'get_workspace', {})] },
        { role: 'tool', content: '{"ok":true}', tool_call_id: 'c1' },
      ],
      tools: [{
        type: 'function',
        function: { name: 'get_workspace', description: 'read', parameters: { type: 'object' } },
      }],
    })

    expect(message.role).toBe('assistant')
    expect(message.tool_calls?.[0]).toMatchObject({ id: 'c1', function: { name: 'get_workspace' } })
    expect(body).toMatchObject({ model: 'test-model', tool_choice: 'auto' })
    expect(body!.tools).toHaveLength(1)
    const messages = body!.messages as Array<Record<string, unknown>>
    expect(messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'c1' })
  })

  it('没有工具时不发 tool_choice:网关会把空 tools 当成没设', async () => {
    let body: Record<string, unknown> | undefined
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      }) as typeof globalThis.fetch,
    })

    await llm.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] })

    expect(body).not.toHaveProperty('tool_choice')
    expect(body).not.toHaveProperty('tools')
  })

  it('前缀缓存:开了才给 system 消息加 cache_control,缺省不带', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
    }) as typeof globalThis.fetch
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'hi' },
    ]

    await createOpenAILLM({ apiKey: 'k', model: 'm', fetchImpl }).chat({ messages, tools: [] })
    expect((bodies[0]!.messages as Array<Record<string, unknown>>)[0]).toEqual({ role: 'system', content: 'sys' })

    await createOpenAILLM({ apiKey: 'k', model: 'm', promptCache: 'anthropic', fetchImpl }).chat({ messages, tools: [] })
    expect((bodies[1]!.messages as Array<Record<string, unknown>>)[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
    })
    // 别的消息不动
    expect((bodies[1]!.messages as Array<Record<string, unknown>>)[1]).toEqual({ role: 'user', content: 'hi' })
  })

  it('HTTP 非 2xx → 带状态与响应尾部报错', async () => {
    const llm = createOpenAILLM({
      apiKey: 'bad',
      model: 'm',
      retries: 0,
      fetchImpl: (async () => new Response('quota exceeded', { status: 429 })) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).rejects.toThrow(/HTTP 429.*quota exceeded/)
  })

  it('响应缺少 choices → 明确报错', async () => {
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async () => jsonResponse({ error: { message: 'bad request' } })) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).rejects.toThrow(/缺少 choices.*bad request/)
  })

  it('响应不是合法 JSON → 明确报错', async () => {
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async () => new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } })) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).rejects.toThrow(/不是合法 JSON/)
  })

  it('5xx 先失败一次,退避后重试成功', async () => {
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      retries: 1,
      retryDelayMs: 0,
      fetchImpl: (async () => {
        calls++
        return calls === 1
          ? new Response('temporary', { status: 503 })
          : jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      }) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).resolves.toMatchObject({ content: 'ok' })
    expect(calls).toBe(2)
  })

  it('429 带 Retry-After:按头里的等待时间重试', async () => {
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      retries: 1,
      retryDelayMs: 5_000,
      fetchImpl: (async () => {
        calls++
        return calls === 1
          ? new Response('slow down', { status: 429, headers: { 'retry-after': '0' } })
          : jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      }) as typeof globalThis.fetch,
    })
    const started = Date.now()
    await expect(llm.chat({ messages: [], tools: [] })).resolves.toMatchObject({ content: 'ok' })
    // 头里是 0 秒:不该退到 retryDelayMs 的 5 秒
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(calls).toBe(2)
  })

  it('401 这类配置错误不重试', async () => {
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'bad',
      model: 'm',
      retries: 2,
      retryDelayMs: 0,
      fetchImpl: (async () => {
        calls++
        return new Response('invalid key', { status: 401 })
      }) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).rejects.toThrow(/HTTP 401.*invalid key/)
    expect(calls).toBe(1)
  })

  it('重试用完仍失败:报错里带上重试次数', async () => {
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      retries: 1,
      retryDelayMs: 0,
      fetchImpl: (async () => {
        calls++
        return new Response('down', { status: 500 })
      }) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).rejects.toThrow(/HTTP 500,已重试 1 次.*down/)
    expect(calls).toBe(2)
  })

  it('网络错误也重试;超时按配置生效', async () => {
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      retries: 1,
      retryDelayMs: 0,
      fetchImpl: (async () => {
        calls++
        if (calls === 1) throw new TypeError('fetch failed')
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      }) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).resolves.toMatchObject({ content: 'ok' })
    expect(calls).toBe(2)

    const timed = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      timeoutMs: 10,
      retries: 0,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'TimeoutError')))
        })) as typeof globalThis.fetch,
    })
    await expect(timed.chat({ messages: [], tools: [] })).rejects.toThrow(/请求超时/)
  })

  it('单次超时不重试,避免一轮拖太久', async () => {
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      retries: 2,
      retryDelayMs: 0,
      fetchImpl: (async () => {
        calls++
        throw new DOMException('timeout', 'TimeoutError')
      }) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).rejects.toThrow(/请求超时/)
    expect(calls).toBe(1)
  })

  it('解析 usage 并回调;回调出错不影响请求', async () => {
    const usage: LLMUsage[] = []
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      onUsage: (item) => {
        usage.push(item)
        throw new Error('disk full')
      },
      fetchImpl: (async () => jsonResponse({
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).resolves.toMatchObject({ content: 'ok' })
    expect(usage).toEqual([{ model: 'm', promptTokens: 10, completionTokens: 5, totalTokens: 15 }])
  })

  it('带上中止信号:用户停下一轮时,在途的请求跟着打断', async () => {
    const controller = new AbortController()
    let seen: AbortSignal | null | undefined
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        seen = (init?.signal as AbortSignal | null | undefined) ?? null
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      }) as typeof globalThis.fetch,
    })
    await llm.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [], signal: controller.signal })
    expect(seen?.aborted).toBe(false)
    controller.abort()
    expect(seen?.aborted).toBe(true)
  })
})

describe('思考强度', () => {
  const stubFetch = (bodies: Array<Record<string, unknown>>): (() => void) => {
    const original = globalThis.fetch
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
    }) as typeof globalThis.fetch
    return () => {
      globalThis.fetch = original
    }
  }

  it('配置了就发 reasoning_effort,没配置就一个字都不发', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const restore = stubFetch(bodies)
    try {
      await createOpenAILLM({ apiKey: 'k', model: 'm', reasoningEffort: 'low' }).chat({ messages: [], tools: [] })
      await createOpenAILLM({ apiKey: 'k', model: 'm' }).chat({ messages: [], tools: [] })
    } finally {
      restore()
    }
    expect(bodies[0]).toMatchObject({ reasoning_effort: 'low' })
    expect(bodies[1]).not.toHaveProperty('reasoning_effort')
  })

  it('环境变量大小写与空白都认;不认识的值(比如 none)不发', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const restore = stubFetch(bodies)
    try {
      await llmFromEnv({ MOTIONSHOT_LLM_KEY: 'k', MOTIONSHOT_LLM_MODEL: 'm', MOTIONSHOT_LLM_REASONING_EFFORT: ' Medium ' })!.chat({ messages: [], tools: [] })
      await llmFromEnv({ MOTIONSHOT_LLM_KEY: 'k', MOTIONSHOT_LLM_MODEL: 'm', MOTIONSHOT_LLM_REASONING_EFFORT: 'none' })!.chat({ messages: [], tools: [] })
    } finally {
      restore()
    }
    expect(bodies[0]).toMatchObject({ reasoning_effort: 'medium' })
    expect(bodies[1]).not.toHaveProperty('reasoning_effort')
  })
})

describe('多入口', () => {
  it('模型名决定入口:地址与密钥跟着走;点名入口优先', async () => {
    const seen: Array<{ url: string; auth: string }> = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), auth: String((init?.headers as Record<string, string>).Authorization) })
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
    }) as typeof globalThis.fetch
    const env = {
      MOTIONSHOT_LLM_KEY: 'k1',
      MOTIONSHOT_LLM_BASE_URL: 'https://a.example/v1',
      MOTIONSHOT_LLM_MODEL: 'glm-5.4',
      MOTIONSHOT_LLM_PROVIDER_GLM_BASE_URL: 'https://b.example/v1',
      MOTIONSHOT_LLM_PROVIDER_GLM_KEY: 'k2',
      MOTIONSHOT_LLM_PROVIDER_GLM_MODELS: 'glm-5.4',
    }
    try {
      await llmFromEnv(env)!.chat({ messages: [], tools: [] })
      await llmFromEnv({ ...env, MOTIONSHOT_LLM_MODEL: 'deepseek-reasoner', MOTIONSHOT_LLM_PROVIDER: 'default' })!.chat({ messages: [], tools: [] })
    } finally {
      globalThis.fetch = original
    }
    expect(seen[0]).toEqual({ url: 'https://b.example/v1/chat/completions', auth: 'Bearer k2' })
    expect(seen[1]).toEqual({ url: 'https://a.example/v1/chat/completions', auth: 'Bearer k1' })
  })
})

describe('ScriptedLLM', () => {
  it('按顺序返回预设响应;耗尽即报错', async () => {
    const llm = new ScriptedLLM([{ role: 'assistant', content: 'hi' }])
    await expect(llm.chat({ messages: [], tools: [] })).resolves.toMatchObject({ content: 'hi' })
    await expect(llm.chat({ messages: [], tools: [] })).rejects.toThrow(/响应已耗尽/)
  })
})

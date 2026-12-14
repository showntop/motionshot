import { describe, expect, it } from 'vitest'
import { createOpenAILLM, ScriptedLLM, toolCall, type LLMProgress, type LLMUsage } from './llm.js'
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

  it('余额不足(402)不重试,报错里直接说该怎么办', async () => {
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      retries: 2,
      retryDelayMs: 0,
      fetchImpl: (async () => {
        calls++
        return new Response('{"error":{"message":"insufficient balance"}}', { status: 402 })
      }) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).rejects.toThrow(/HTTP 402,账户余额不足.*insufficient balance/)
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

    // fetch 的 "fetch failed" 不够用:底层原因在 cause 里,要带出来
    const cause = Object.assign(new Error('other side closed'), { code: 'ECONNRESET' })
    const broken = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      retries: 0,
      fetchImpl: (async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause })
      }) as typeof globalThis.fetch,
    })
    await expect(broken.chat({ messages: [], tools: [] })).rejects.toThrow(/fetch failed:other side closed\(ECONNRESET\)/)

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

describe('流式', () => {
  const encoder = new TextEncoder()
  /** 按包发一帧 SSE;[DONE] 默认补上 */
  const sse = (chunks: unknown[], done = true): Response =>
    new Response(chunks.map((chunk) => `data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : ''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  const delta = (fields: Record<string, unknown>): unknown => ({ choices: [{ index: 0, delta: fields, finish_reason: null }] })

  it('正文与工具调用按增量拼成整条消息;用量从最后一包取', async () => {
    let body: Record<string, unknown> | undefined
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        return sse([
          delta({ role: 'assistant', content: '' }),
          delta({ content: '先看一下' }),
          delta({ content: '工作区' }),
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'get_workspace', arguments: '{"a"' } }] } }] },
          // 两个调用交错着发:按 index 各拼各的,不能串
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"file"' } }] } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: ':"shots/01.html"}' } }] } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 } } },
        ])
      }) as typeof globalThis.fetch,
    })

    const message = await llm.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] })

    expect(body).toMatchObject({ stream: true, stream_options: { include_usage: true } })
    expect(message).toEqual({
      role: 'assistant',
      content: '先看一下工作区',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'get_workspace', arguments: '{"a":1}' } },
        { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"file":"shots/01.html"}' } },
      ],
    })
    expect(llm.lastUsage).toEqual({ model: 'm', promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedTokens: 60 })
  })

  it('网关忽略 stream 直接回整包 JSON:照样能用', async () => {
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async () => jsonResponse({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).resolves.toMatchObject({ content: 'ok' })
    expect(llm.lastUsage).toMatchObject({ totalTokens: 2 })
  })

  it('网关不认 stream_options:去掉后重发,仍然是流式', async () => {
    let calls = 0
    const bodies: Array<Record<string, unknown>> = []
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      retryDelayMs: 0,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        calls++
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        if (calls === 1) return new Response('{"error":{"message":"Unrecognized request argument supplied: stream_options"}}', { status: 400 })
        // 没有 [DONE] 的流也要能收尾
        return sse([delta({ content: 'ok' })], false)
      }) as typeof globalThis.fetch,
    })

    await expect(llm.chat({ messages: [], tools: [] })).resolves.toMatchObject({ content: 'ok' })
    expect(calls).toBe(2)
    expect(bodies[0]).toHaveProperty('stream_options')
    expect(bodies[1]).not.toHaveProperty('stream_options')
    expect(bodies[1]).toMatchObject({ stream: true })
  })

  it('流里网关报错:原样带出来,不重发', async () => {
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      retries: 2,
      retryDelayMs: 0,
      fetchImpl: (async () => {
        calls++
        return sse([delta({ content: '半段' }), { error: { message: 'overloaded_error' } }])
      }) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).rejects.toThrow(/流式响应报错.*overloaded_error/)
    expect(calls).toBe(1)
  })

  it('流到一半断开:重发一次,拿到完整回复', async () => {
    let calls = 0
    const broken = (): Response =>
      new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(delta({ content: '半段' }))}\n\n`))
          controller.error(new Error('socket hang up'))
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      retries: 1,
      retryDelayMs: 0,
      fetchImpl: (async () => {
        calls++
        return calls === 1 ? broken() : sse([delta({ content: '完整回复' })])
      }) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).resolves.toMatchObject({ content: '完整回复' })
    expect(calls).toBe(2)
  })

  it('流一直不收尾:到配置的时间算超时,不重发', async () => {
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      timeoutMs: 20,
      retries: 2,
      retryDelayMs: 0,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        calls++
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(delta({ content: '想' }))}\n\n`))
            init?.signal?.addEventListener('abort', () => controller.error(new DOMException('timeout', 'TimeoutError')))
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).rejects.toThrow(/请求超时\(20ms,到了总时限\)/)
    expect(calls).toBe(1)
  })

  it('一直在出字就不算超时:空闲窗口按字节重置,慢生成不被掐', async () => {
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      timeoutMs: 5_000,
      idleTimeoutMs: 80,
      retries: 0,
      fetchImpl: (async () =>
        new Response(new ReadableStream({
          async start(controller) {
            for (let index = 0; index < 5; index++) {
              await new Promise((resolve) => setTimeout(resolve, 20))
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(delta({ content: '字' }))}\n\n`))
            }
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof globalThis.fetch,
    })
    await expect(llm.chat({ messages: [], tools: [] })).resolves.toMatchObject({ content: '字字字字字' })
    expect(llm.lastStream).toMatchObject({ outcome: 'done', continuations: 0 })
  })

  it('出字后卡住:空闲超时一到就带着已写出的部分续写,内容不丢', async () => {
    const whole = JSON.stringify({ file: 'shots/01.html', content: 'x'.repeat(400) })
    const head = whole.slice(0, 260)
    const rest = whole.slice(260)
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      timeoutMs: 5_000,
      idleTimeoutMs: 40,
      retries: 0,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        calls++
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        if (calls > 1) return sse([delta({ content: rest })])
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: head } }] } }] })}\n\n`))
            // 之后再没有字节:卡死,只能靠空闲超时收场
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }) as typeof globalThis.fetch,
    })

    const message = await llm.chat({ messages: [{ role: 'user', content: '写页面' }], tools: [] })

    expect(calls).toBe(2)
    expect(JSON.parse(message.tool_calls![0]!.function.arguments)).toEqual({ file: 'shots/01.html', content: 'x'.repeat(400) })
    // 续写请求带着已经写出的部分,不是从头再来
    const second = bodies[1]!.messages as Array<Record<string, unknown>>
    expect(String(second[second.length - 2]!.content)).toContain(head)
    expect(llm.lastStream).toMatchObject({ outcome: 'interrupted', continuations: 1 })
  })

  it('调用都写完了、只是连接没收尾:直接用,不重发', async () => {
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      timeoutMs: 5_000,
      idleTimeoutMs: 40,
      retries: 0,
      fetchImpl: (async () => {
        calls++
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ file: 'a.html', content: 'y'.repeat(300) }) } }] } }] })}\n\n`))
            // 参数已经完整,后面没有 [DONE] 也没有新字节
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }) as typeof globalThis.fetch,
    })
    const message = await llm.chat({ messages: [], tools: [] })
    expect(calls).toBe(1)
    expect(message.tool_calls?.[0]?.function.name).toBe('write_file')
    expect(llm.lastStream).toMatchObject({ outcome: 'interrupted', continuations: 0 })
  })

  it('在途进度:先报等待响应,出字后报在写哪个文件、写了多少', async () => {
    const seen: LLMProgress[] = []
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async () =>
        new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"file":"shots/01.html","content":"' } }] } }] })}\n\n`))
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: `${'x'.repeat(80)}"}` } }] } }] })}\n\n`))
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof globalThis.fetch,
    })

    const message = await llm.chat({ messages: [], tools: [], onProgress: (progress) => seen.push(progress) })

    expect(message.tool_calls?.[0]?.function.name).toBe('write_file')
    // 请求刚发出:一个字节都没有,界面据此说"等待模型响应"
    expect(seen[0]).toMatchObject({ headers: false, bytes: 0, chars: 0 })
    expect(seen[0]!.tool).toBeUndefined()
    // 收到响应头、还没出字
    expect(seen.some((progress) => progress.headers && progress.bytes === 0)).toBe(true)
    // 出了字:说清在写哪个文件、已经写了多少
    const writing = seen.find((progress) => progress.tool)
    expect(writing?.tool).toEqual({ name: 'write_file', target: 'shots/01.html' })
    expect(writing?.chars).toBeGreaterThan(0)
    expect(writing?.bytes).toBeGreaterThan(0)
  })

  it('思考增量只统计长度:界面能说"在思考",正文里不混进思考', async () => {
    const seen: LLMProgress[] = []
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async () =>
        new Response(new ReadableStream({
          async start(controller) {
            // 思考与正文分两段到:中间那一拍界面看到的只有思考
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(delta({ reasoning_content: '先想一下' }))}\n\n`))
            await new Promise((resolve) => setTimeout(resolve, 10))
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(delta({ content: '答案' }))}\n\n`))
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof globalThis.fetch,
    })

    const message = await llm.chat({ messages: [], tools: [], onProgress: (progress) => seen.push(progress) })

    expect(message.content).toBe('答案')
    // 思考那段:有字节、正文还没开始,进度里只有思考长度
    expect(seen.some((progress) => progress.thinkingChars === 4 && progress.chars === 0)).toBe(true)
  })

  it('lastStream 记下思考与可见输出各多少字符:续写的那一段也累计进来', async () => {
    const whole = JSON.stringify({ file: 'a.html', content: 'y'.repeat(400) })
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      timeoutMs: 5_000,
      idleTimeoutMs: 40,
      retries: 0,
      fetchImpl: (async () => {
        calls++
        // 两段都先思考再出字:思考与可见输出分开累计,续写的那一段也加进来
        if (calls > 1) return sse([delta({ reasoning_content: '再想' }), delta({ content: whole.slice(260) })])
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(delta({ reasoning_content: '先想一下' }))}\n\n`))
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: whole.slice(0, 260) } }] } }] })}\n\n`))
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }) as typeof globalThis.fetch,
    })

    const message = await llm.chat({ messages: [], tools: [] })

    expect(calls).toBe(2)
    expect(message.tool_calls?.[0]?.function.arguments).toBe(whole)
    // 思考 4 + 2 个字符;可见输出是两段参数与正文加起来,正好是整段参数的长度
    expect(llm.lastStream).toMatchObject({ outcome: 'interrupted', continuations: 1, thinkingChars: 6, chars: whole.length })
  })

  it('工具调用的 index 跳号或乱序:不抛错、不丢调用,按 index 排好', async () => {
    // 稀疏数组的坑:find 不跳过空槽(读空槽的 .name 抛 TypeError),map 会把跳号那格的调用悄悄丢掉
    const seen: LLMProgress[] = []
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async () => sse([
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 2, id: 'c2', type: 'function', function: { name: 'write_file', arguments: '{"file":"b.html"}' } }] } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c0', type: 'function', function: { name: 'read_file', arguments: '{"file":"a.html"}' } }] } }] },
      ])) as typeof globalThis.fetch,
    })

    const message = await llm.chat({ messages: [], tools: [], onProgress: (progress) => seen.push(progress) })

    expect(message.tool_calls?.map((call) => call.function.name)).toEqual(['read_file', 'write_file'])
    expect(message.tool_calls?.map((call) => call.id)).toEqual(['c0', 'c2'])
    expect(seen.length).toBeGreaterThan(0)
  })

  it('工具调用增量里的 null、缺 function、非法 index:跳过或归位,不抛错', async () => {
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async () => sse([
        {
          choices: [{
            index: 0,
            delta: {
              tool_calls: [
                null,
                { index: 0, id: 'c0', type: 'function', function: { name: 'read_file', arguments: '{"file":"a.html"}' } },
                { index: -1, function: { name: 'check_film' } },
                { id: 'c1', function: { name: 'list_files' } },
              ],
            },
          }],
        },
      ])) as typeof globalThis.fetch,
    })

    const message = await llm.chat({ messages: [], tools: [], onProgress: () => {} })

    expect(message.tool_calls?.map((call) => call.function.name)).toEqual(['read_file', 'check_film', 'list_files'])
  })

  it('整包 JSON 里的工具调用带 null 或缺 function:规范化后照样可用', async () => {
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      fetchImpl: (async () =>
        jsonResponse({
          choices: [{ message: { content: null, tool_calls: [null, { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }, { id: 'c2', type: 'function' }] } }],
        })) as typeof globalThis.fetch,
    })

    const message = await llm.chat({ messages: [], tools: [] })

    expect(message.tool_calls).toEqual([{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }])
  })

  it('续写时进度里带上续写次数', async () => {
    const whole = JSON.stringify({ file: 'a.html', content: 'y'.repeat(400) })
    const seen: LLMProgress[] = []
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      timeoutMs: 5_000,
      idleTimeoutMs: 40,
      retries: 0,
      fetchImpl: (async () => {
        calls++
        if (calls > 1) return sse([delta({ content: whole.slice(260) })])
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: whole.slice(0, 260) } }] } }] })}\n\n`))
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }) as typeof globalThis.fetch,
    })

    await llm.chat({ messages: [], tools: [], onProgress: (progress) => seen.push(progress) })

    expect(calls).toBe(2)
    expect(seen.some((progress) => progress.continuations === 1)).toBe(true)
  })

  it('续写接不上(模型重写了):整步重发,不把半截参数当合法调用', async () => {
    const head = JSON.stringify({ file: 'a.html', content: 'z'.repeat(400) }).slice(0, 260)
    let calls = 0
    const llm = createOpenAILLM({
      apiKey: 'k',
      model: 'm',
      timeoutMs: 5_000,
      idleTimeoutMs: 40,
      retries: 1,
      retryDelayMs: 0,
      fetchImpl: (async () => {
        calls++
        if (calls === 1) {
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: head } }] } }] })}\n\n`))
            },
          }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        // 续写回来的不是能接上的 JSON,整步重发一次才拿到完整回复
        return calls === 2
          ? sse([delta({ content: '我重新写一遍' })])
          : sse([{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ file: 'a.html', content: 'ok' }) } }] } }] }])
      }) as typeof globalThis.fetch,
    })
    const message = await llm.chat({ messages: [], tools: [] })
    expect(calls).toBe(3)
    expect(message.tool_calls?.[0]).toMatchObject({ id: 'c2', function: { arguments: JSON.stringify({ file: 'a.html', content: 'ok' }) } })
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

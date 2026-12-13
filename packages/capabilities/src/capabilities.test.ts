import { describe, expect, it } from 'vitest'
import { capabilitySummary, createAudioRegistry, createCapabilities, createOpenAIImage, createPexelsStock, selectTts, textSimilarity, type AudioSource, type Capabilities, type TtsCapability } from './index.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 取一家已配好的旁白供应商;没配好就直接把原因抛出来,测试失败时看得见 */
function requireTts(capabilities: Capabilities, provider?: string): TtsCapability {
  const selected = selectTts(capabilities.tts, provider)
  if (!selected.available) throw new Error(selected.reason)
  return selected
}

describe('createCapabilities(缺密钥 = 明确不可用)', () => {
  it('没有 PEXELS/IMAGE 密钥时素材能力不可用;旁白回落到免密钥的 edge', () => {
    const capabilities = createCapabilities({ env: {} })
    expect(capabilities.stock.available).toBe(false)
    expect(capabilities.image.available).toBe(false)
    const summary = capabilitySummary(capabilities)
    expect(summary.stock).toEqual({ available: false, reason: '未配置 PEXELS_API_KEY' })
    expect(summary.image).toEqual({ available: false, reason: '未配置 MOTIONSHOT_IMAGE_KEY' })
    expect(summary.tts).toEqual({
      available: true,
      default: 'edge',
      providers: [
        { id: 'edge', label: 'edge', protocol: 'edge', available: true },
        { id: 'openai', label: 'openai', protocol: 'openai', available: false, reason: '未配置 MOTIONSHOT_OPENAI_TTS_KEY' },
        { id: 'minimax', label: 'minimax', protocol: 'minimax', available: false, reason: '未配置 MOTIONSHOT_MINIMAX_KEY' },
        { id: 'mimo', label: 'mimo', protocol: 'mimo', available: false, reason: '未配置 MOTIONSHOT_MIMO_KEY' },
        { id: 'elevenlabs', label: 'elevenlabs', protocol: 'elevenlabs', available: false, reason: '未配置 MOTIONSHOT_ELEVENLABS_KEY' },
        { id: 'volcengine', label: 'volcengine', protocol: 'volcengine', available: false, reason: '未配置 MOTIONSHOT_VOLCENGINE_KEY' },
      ],
    })
    expect(summary.audio).toMatchObject({ available: false, reason: '没有配置任何音频来源', auto: [] })
    expect(summary.audio.providers.map((provider) => provider.id)).toEqual([
      'elevenlabs-music', 'elevenlabs-sfx', 'stability', 'minimax', 'suno', 'fal', 'replicate', 'freesound', 'jamendo',
    ])
    expect(summary.audio.providers.find((provider) => provider.id === 'minimax')).toMatchObject({
      cost: 'paid',
      modes: ['generate'],
      available: false,
      reason: '未配置 MOTIONSHOT_MINIMAX_MUSIC_KEY(或 MOTIONSHOT_MINIMAX_KEY)',
    })
    expect(summary.audio.providers.find((provider) => provider.id === 'suno')).toMatchObject({
      cost: 'paid',
      modes: ['generate'],
      available: false,
      reason: '未配置 MOTIONSHOT_SUNO_KEY',
    })
    expect(summary.stt).toEqual({ available: false, reason: '未配置 MOTIONSHOT_STT_KEY(语音回查可选)' })
  })

  it('语音回查:multipart 上传,解析逐词时间', async () => {
    const calls: Array<{ url: string; body: unknown }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), body: init.body })
      return new Response(JSON.stringify({ text: ' hello  world ', words: [{ word: 'hello', start: 0, end: 0.4 }, { word: 'world', start: 0.5, end: 0.9 }] }), { status: 200 })
    }) as typeof fetch
    const capabilities = createCapabilities({ env: { MOTIONSHOT_STT_KEY: 'k' }, fetchImpl })
    if (!capabilities.stt?.available) throw new Error('expected stt')
    const heard = await capabilities.stt.transcribe({ bytes: new TextEncoder().encode('mp3'), mime: 'audio/mpeg' }, 'zh')
    expect(calls[0]!.url).toMatch(/\/audio\/transcriptions$/)
    expect(calls[0]!.body).toBeInstanceOf(FormData)
    expect(heard).toEqual({ text: ' hello  world ', words: [{ text: 'hello', start: 0, end: 0.4 }, { text: 'world', start: 0.5, end: 0.9 }] })
    expect(capabilitySummary(capabilities).stt).toEqual({ available: true })
  })

  it('相似度:去标点空白后比对', () => {
    expect(textSimilarity('你好,世界!', '你好 世界')).toBe(1)
    expect(textSimilarity('完全不同', '毫不相干')).toBe(0)
    // 两组双片段(ab、bc 对 ab):2×1 ÷ (2+1)
    expect(textSimilarity('abc', 'ab')).toBeCloseTo(0.667, 2)
  })

  it('有密钥即装配对应适配器', () => {
    const capabilities = createCapabilities({ env: { PEXELS_API_KEY: 'k', MOTIONSHOT_IMAGE_KEY: 'i' } })
    expect(capabilities.stock.available).toBe(true)
    expect(capabilities.image.available).toBe(true)
  })

  it('显式 openai 但没有 key → 明确不可用,不偷偷回落 edge', () => {
    const capabilities = createCapabilities({ env: { MOTIONSHOT_TTS_PROVIDER: 'openai' } })
    const selected = selectTts(capabilities.tts)
    expect(selected.available).toBe(false)
    if (!selected.available) expect(selected.reason).toContain('MOTIONSHOT_OPENAI_TTS_KEY')
    expect(capabilities.tts.default).toBe('openai')
    expect(requireTts(capabilities, 'edge').provider).toBe('edge')
  })

  it('minimax / mimo 缺密钥同样明确不可用;不认识的 provider 不悄悄换成别的', () => {
    for (const [provider, envKey] of [['minimax', 'MOTIONSHOT_MINIMAX_KEY'], ['mimo', 'MOTIONSHOT_MIMO_KEY']] as const) {
      const capabilities = createCapabilities({ env: { MOTIONSHOT_TTS_PROVIDER: provider } })
      const selected = selectTts(capabilities.tts)
      expect(selected.available).toBe(false)
      if (!selected.available) expect(selected.reason).toContain(envKey)
    }
    const unknown = createCapabilities({ env: { MOTIONSHOT_TTS_PROVIDER: 'acme', MOTIONSHOT_TTS_KEY: 'k' } })
    const selected = selectTts(unknown.tts)
    if (selected.available) throw new Error('expected unavailable')
    expect(selected.reason).toContain('不认识的 MOTIONSHOT_TTS_PROVIDER:acme')
    expect(capabilitySummary(unknown).tts.available).toBe(false)
    expect(capabilitySummary(unknown).tts.reason).toBe(selected.reason)
  })
})

describe('TTS 多入口(同一协议可以挂多份)', () => {
  it('另起的入口:TYPE + KEY + 地址 → 与内置入口并存,各自用自己的参数', async () => {
    const calls: Array<{ url: string; auth?: string }> = []
    const capabilities = createCapabilities({
      env: {
        // 旧写法:内置的 MiniMax 入口(国际站缺省)
        MOTIONSHOT_MINIMAX_KEY: 'intl',
        // 新写法:同一个协议再挂一个国内站入口
        MOTIONSHOT_TTS_PROVIDER_MINIMAXCN_TYPE: 'minimax',
        MOTIONSHOT_TTS_PROVIDER_MINIMAXCN_KEY: 'cn',
        MOTIONSHOT_TTS_PROVIDER_MINIMAXCN_BASE_URL: 'https://api.minimax.cn/v1',
        MOTIONSHOT_TTS_PROVIDER_MINIMAXCN_VOICE: 'female-tianmei',
        MOTIONSHOT_TTS_PROVIDER_MINIMAXCN_LABEL: 'MiniMax 国内',
        MOTIONSHOT_TTS_PROVIDER: 'minimaxcn',
      },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), auth: (init?.headers as Record<string, string> | undefined)?.Authorization })
        return jsonResponse({ data: { audio: '494433', status: 2 }, base_resp: { status_code: 0 } })
      }) as typeof globalThis.fetch,
    })

    expect(capabilities.tts.default).toBe('minimaxcn')
    const cn = requireTts(capabilities, 'minimaxcn')
    expect(cn.provider).toBe('minimaxcn')
    // provider 是入口 id,protocol 才是适配器
    expect(cn.protocol).toBe('minimax')
    await cn.synthesize({ text: '你好' })
    expect(calls[0]).toMatchObject({ url: 'https://api.minimax.cn/v1/t2a_v2', auth: 'Bearer cn' })

    const intl = requireTts(capabilities, 'minimax')
    expect(intl.provider).toBe('minimax')
    await intl.synthesize({ text: '你好' })
    expect(calls[1]).toMatchObject({ url: 'https://api.minimax.io/v1/t2a_v2', auth: 'Bearer intl' })

    const summary = capabilitySummary(capabilities)
    expect(summary.tts.providers.find((item) => item.id === 'minimaxcn')).toMatchObject({ label: 'MiniMax 国内', protocol: 'minimax', available: true })
    expect(summary.tts.providers.find((item) => item.id === 'minimax')).toMatchObject({ available: true, protocol: 'minimax' })
  })

  it('音色列表按入口 id 打标,不是协议名', async () => {
    const capabilities = createCapabilities({
      env: {
        MOTIONSHOT_TTS_PROVIDER_MINIMAXCN_TYPE: 'minimax',
        MOTIONSHOT_TTS_PROVIDER_MINIMAXCN_KEY: 'cn',
      },
      fetchImpl: (async () => jsonResponse({
        system_voice: [{ voice_id: 'female-tianmei', voice_name: '甜美女性音色' }],
        base_resp: { status_code: 0, status_msg: 'success' },
      })) as typeof globalThis.fetch,
    })
    const voices = await requireTts(capabilities, 'minimaxcn').voices()
    expect(voices[0]).toMatchObject({ id: 'female-tianmei', provider: 'minimaxcn' })
  })

  it('通用键只给默认入口:另一份没自己的密钥就是不可用,不会被通用键顶替', () => {
    const capabilities = createCapabilities({
      env: {
        MOTIONSHOT_TTS_PROVIDER: 'myopenai',
        MOTIONSHOT_TTS_KEY: 'generic',
        MOTIONSHOT_TTS_BASE_URL: 'https://generic.example/v1',
        MOTIONSHOT_TTS_PROVIDER_MYOPENAI_TYPE: 'openai',
        MOTIONSHOT_TTS_PROVIDER_OTHER_TYPE: 'openai',
        MOTIONSHOT_TTS_PROVIDER_OTHER_BASE_URL: 'https://other.example/v1',
      },
    })
    // 默认入口吃通用密钥
    expect(requireTts(capabilities, 'myopenai').protocol).toBe('openai')
    // 别的入口不吃:说清缺哪个键
    const other = selectTts(capabilities.tts, 'other')
    if (other.available) throw new Error('expected unavailable')
    expect(other.reason).toContain('MOTIONSHOT_TTS_PROVIDER_OTHER_KEY')
  })

  it('另起入口缺 TYPE、TYPE 写错,都明确说缺什么', () => {
    const noType = selectTts(createCapabilities({ env: { MOTIONSHOT_TTS_PROVIDER_PHONE_KEY: 'k' } }).tts, 'phone')
    if (noType.available) throw new Error('expected unavailable')
    expect(noType.reason).toContain('缺少 MOTIONSHOT_TTS_PROVIDER_PHONE_TYPE')

    const wrongType = selectTts(createCapabilities({ env: { MOTIONSHOT_TTS_PROVIDER_X_TYPE: 'acme' } }).tts, 'x')
    if (wrongType.available) throw new Error('expected unavailable')
    expect(wrongType.reason).toContain('不认识的 MOTIONSHOT_TTS_PROVIDER_X_TYPE:acme')
  })
})

describe('TTS(OpenAI 兼容 /audio/speech)', () => {
  it('发送 model/voice/input/speed,原样返回 mp3 字节', async () => {
    const calls: Array<{ url: string; body: unknown; auth?: string }> = []
    const capabilities = createCapabilities({
      env: { MOTIONSHOT_TTS_KEY: 'secret', MOTIONSHOT_TTS_MODEL: 'tts-1', MOTIONSHOT_TTS_VOICE: 'nova' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body)),
          auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
        })
        return new Response(new Uint8Array([9, 8, 7]), { status: 200 })
      }) as typeof globalThis.fetch,
    })
    expect(capabilities.tts.default).toBe('openai')
    const tts = requireTts(capabilities, 'openai')
    expect(tts.provider).toBe('openai')

    const result = await tts.synthesize({ text: '你好，世界', speed: 1.1 })
    expect([...result.bytes]).toEqual([9, 8, 7])
    expect(result.mime).toBe('audio/mpeg')
    expect(calls[0]!.url).toContain('/audio/speech')
    expect(calls[0]!.auth).toBe('Bearer secret')
    expect(calls[0]!.body).toMatchObject({
      model: 'tts-1',
      voice: 'nova',
      input: '你好，世界',
      response_format: 'mp3',
      speed: 1.1,
    })
  })

  it('HTTP 非 2xx → 带状态与响应尾部报错', async () => {
    const capabilities = createCapabilities({
      env: { MOTIONSHOT_TTS_KEY: 'k' },
      fetchImpl: (async () => new Response('voice not found', { status: 404 })) as typeof globalThis.fetch,
    })
    const tts = requireTts(capabilities, 'openai')
    await expect(tts.synthesize({ text: 'x' })).rejects.toThrow(/HTTP 404.*voice not found/)
  })
})

describe('TTS(MiniMax t2a_v2)', () => {
  it('发送 voice_setting / audio_setting,把 hex 音频解码成 mp3;base 给 /v1 时补 t2a_v2', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; auth?: string }> = []
    const capabilities = createCapabilities({
      env: {
        MOTIONSHOT_TTS_PROVIDER: 'minimax',
        MOTIONSHOT_TTS_KEY: 'mm',
        MOTIONSHOT_TTS_BASE_URL: 'https://api.minimaxi.com/v1',
        MOTIONSHOT_TTS_VOICE: 'female-shaonv',
      },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
        })
        return jsonResponse({ data: { audio: '494433', status: 2 }, base_resp: { status_code: 0, status_msg: 'success' } })
      }) as typeof globalThis.fetch,
    })
    expect(capabilities.tts.default).toBe('minimax')
    const tts = requireTts(capabilities, 'minimax')
    expect(tts.provider).toBe('minimax')

    const result = await tts.synthesize({ text: '你好，世界', speed: 1.2 })
    expect([...result.bytes]).toEqual([0x49, 0x44, 0x33])
    expect(result.mime).toBe('audio/mpeg')
    expect(calls[0]!.url).toBe('https://api.minimaxi.com/v1/t2a_v2')
    expect(calls[0]!.auth).toBe('Bearer mm')
    expect(calls[0]!.body).toMatchObject({
      model: 'speech-2.8-hd',
      text: '你好，世界',
      stream: false,
      output_format: 'hex',
      subtitle_enable: true,
      subtitle_type: 'word',
      voice_setting: { voice_id: 'female-shaonv', speed: 1.2, vol: 1, pitch: 0 },
      audio_setting: { sample_rate: 32000, bitrate: 128000, format: 'mp3', channel: 1 },
    })
  })

  it('词级字幕:下载 subtitle_file(不带密钥)并换算成秒;字幕坏了不影响音频', async () => {
    const calls: Array<{ url: string; auth?: string }> = []
    let subtitleOk = true
    const capabilities = createCapabilities({
      env: { MOTIONSHOT_TTS_PROVIDER: 'minimax', MOTIONSHOT_TTS_KEY: 'mm' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        calls.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization })
        if (url.endsWith('/t2a_v2')) {
          return jsonResponse({
            data: { audio: '494433', status: 2, subtitle_file: 'https://cdn.example/sub.json' },
            base_resp: { status_code: 0, status_msg: 'success' },
          })
        }
        if (!subtitleOk) return new Response('gone', { status: 500 })
        return jsonResponse([
          {
            text: '你好世界',
            time_begin: 0,
            time_end: 1250,
            timestamped_words: [
              { word: '你好', time_begin: 0, time_end: 500 },
              { word: '世界', time_begin: 500, time_end: 1250 },
              { word: '', time_begin: 600, time_end: 700 },
            ],
          },
        ])
      }) as typeof globalThis.fetch,
    })
    const tts = requireTts(capabilities, 'minimax')

    const result = await tts.synthesize({ text: '你好世界' })
    expect(result.words).toEqual([
      { text: '你好', start: 0, end: 0.5 },
      { text: '世界', start: 0.5, end: 1.25 },
    ])
    expect(calls[1]!.url).toBe('https://cdn.example/sub.json')
    // 预签名地址:不能把 API 密钥发到字幕所在的存储上
    expect(calls[1]!.auth).toBeUndefined()

    subtitleOk = false
    const degraded = await tts.synthesize({ text: '你好世界' })
    expect([...degraded.bytes]).toEqual([0x49, 0x44, 0x33])
    expect(degraded.words).toBeUndefined()
  })

  it('业务错误码、未合成完、坏 hex 都明确报错', async () => {
    const ttsOf = (body: unknown): TtsCapability =>
      requireTts(
        createCapabilities({
          env: { MOTIONSHOT_TTS_PROVIDER: 'minimax', MOTIONSHOT_TTS_KEY: 'k' },
          fetchImpl: (async () => jsonResponse(body)) as typeof globalThis.fetch,
        }),
        'minimax',
      )
    const failed = ttsOf({ data: { status: 2 }, base_resp: { status_code: 1004, status_msg: 'invalid api key' } })
    await expect(failed.synthesize({ text: 'x' })).rejects.toThrow(/MiniMax 1004.*invalid api key/)

    const partial = ttsOf({ data: { audio: '4944', status: 1 }, base_resp: { status_code: 0 } })
    await expect(partial.synthesize({ text: 'x' })).rejects.toThrow(/没有生成完整/)

    const corrupt = ttsOf({ data: { audio: 'not-hex', status: 2 }, base_resp: { status_code: 0 } })
    await expect(corrupt.synthesize({ text: 'x' })).rejects.toThrow(/十六进制/)

    const httpError = requireTts(
      createCapabilities({
        env: { MOTIONSHOT_TTS_PROVIDER: 'minimax', MOTIONSHOT_TTS_KEY: 'bad' },
        fetchImpl: (async () => new Response('too many requests', { status: 429 })) as typeof globalThis.fetch,
      }),
      'minimax',
    )
    await expect(httpError.synthesize({ text: 'x' })).rejects.toThrow(/HTTP 429.*too many requests/)
  })
})

describe('TTS(小米 MiMo chat/completions)', () => {
  it('文本放 assistant、语气放 user;base64 音频解码为 mp3', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; auth?: string }> = []
    const capabilities = createCapabilities({
      env: { MOTIONSHOT_TTS_PROVIDER: 'mimo', MOTIONSHOT_TTS_KEY: 'mi', MOTIONSHOT_TTS_VOICE: '冰糖' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
        })
        return jsonResponse({ choices: [{ message: { audio: { data: Buffer.from([1, 2, 3]).toString('base64') } } }] })
      }) as typeof globalThis.fetch,
    })
    const tts = requireTts(capabilities, 'mimo')
    expect(tts.provider).toBe('mimo')

    const result = await tts.synthesize({ text: '这一镜要说的话', speed: 1.3 })
    expect([...result.bytes]).toEqual([1, 2, 3])
    expect(result.mime).toBe('audio/mpeg')
    expect(calls[0]!.url).toBe('https://api.xiaomimimo.com/v1/chat/completions')
    expect(calls[0]!.auth).toBe('Bearer mi')
    expect(calls[0]!.body).toMatchObject({
      model: 'mimo-v2.5-tts',
      messages: [
        { role: 'user', content: expect.stringContaining('旁白') },
        { role: 'assistant', content: '这一镜要说的话' },
      ],
      audio: { format: 'mp3', voice: '冰糖' },
      stream: false,
    })
  })

  it('HTTP 失败、空音频、坏 base64 都明确报错', async () => {
    const ttsOf = (fetchImpl: typeof globalThis.fetch): TtsCapability =>
      requireTts(createCapabilities({ env: { MOTIONSHOT_TTS_PROVIDER: 'mimo', MOTIONSHOT_TTS_KEY: 'k' }, fetchImpl }), 'mimo')
    const httpError = ttsOf((async () => new Response('bad voice', { status: 400 })) as typeof globalThis.fetch)
    await expect(httpError.synthesize({ text: 'x' })).rejects.toThrow(/HTTP 400.*bad voice/)

    const empty = ttsOf((async () => jsonResponse({ choices: [{ message: {} }] })) as typeof globalThis.fetch)
    await expect(empty.synthesize({ text: 'x' })).rejects.toThrow(/空音频/)

    const corrupt = ttsOf((async () => jsonResponse({ choices: [{ message: { audio: { data: '***' } } }] })) as typeof globalThis.fetch)
    await expect(corrupt.synthesize({ text: 'x' })).rejects.toThrow(/base64/)
  })
})

describe('TTS(ElevenLabs with-timestamps)', () => {
  it('一次请求返回音频与字符级时间;中文按字、英文按词', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; key?: string }> = []
    const capabilities = createCapabilities({
      env: { MOTIONSHOT_TTS_PROVIDER: 'elevenlabs', MOTIONSHOT_ELEVENLABS_KEY: 'el' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          key: (init?.headers as Record<string, string> | undefined)?.['xi-api-key'],
        })
        return jsonResponse({
          audio_base64: Buffer.from([7, 8]).toString('base64'),
          alignment: {
            characters: ['你', '好', ' ', 'w', 'o', 'r', 'l', 'd'],
            character_start_times_seconds: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7],
            character_end_times_seconds: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8],
          },
        })
      }) as typeof globalThis.fetch,
    })
    const tts = requireTts(capabilities, 'elevenlabs')
    expect(tts.provider).toBe('elevenlabs')

    const result = await tts.synthesize({ text: '你好 world', voice: 'v1', speed: 1.1 })
    expect([...result.bytes]).toEqual([7, 8])
    expect(result.words).toEqual([
      { text: '你', start: 0, end: 0.1 },
      { text: '好', start: 0.1, end: 0.2 },
      { text: 'world', start: 0.3, end: 0.8 },
    ])
    expect(calls[0]!.url).toBe('https://api.elevenlabs.io/v1/text-to-speech/v1/with-timestamps?output_format=mp3_44100_128')
    expect(calls[0]!.key).toBe('el')
    expect(calls[0]!.body).toMatchObject({ text: '你好 world', model_id: 'eleven_multilingual_v2', voice_settings: { speed: 1.1 } })
  })

  it('音色列表:读 labels 上的语言、性别、标签与试听地址', async () => {
    let url = ''
    const capabilities = createCapabilities({
      env: { MOTIONSHOT_TTS_PROVIDER: 'elevenlabs', MOTIONSHOT_ELEVENLABS_KEY: 'el' },
      fetchImpl: (async (input: string | URL | Request) => {
        url = String(input)
        return jsonResponse({
          voices: [{
            voice_id: 'v1',
            name: 'Rachel',
            preview_url: 'https://cdn/rachel.mp3',
            labels: { language: 'zh', gender: 'female', accent: '标准', description: '温柔', use_case: 'narration' },
          }],
        })
      }) as typeof globalThis.fetch,
    })
    const voices = await requireTts(capabilities, 'elevenlabs').voices()
    expect(url).toBe('https://api.elevenlabs.io/v1/voices')
    expect(voices).toEqual([{
      id: 'v1',
      name: 'Rachel',
      provider: 'elevenlabs',
      language: 'zh',
      gender: 'female',
      words: 'native',
      tags: ['标准', '温柔', 'narration'],
      previewUrl: 'https://cdn/rachel.mp3',
    }])
  })

  it('需要音色时明确报错;HTTP 非 2xx 带状态', async () => {
    const capabilities = createCapabilities({
      env: { MOTIONSHOT_TTS_PROVIDER: 'elevenlabs', MOTIONSHOT_ELEVENLABS_KEY: 'el' },
      fetchImpl: (async () => new Response('voice not found', { status: 404 })) as typeof globalThis.fetch,
    })
    const tts = requireTts(capabilities, 'elevenlabs')
    await expect(tts.synthesize({ text: 'x' })).rejects.toThrow(/需要先选音色/)
    await expect(tts.synthesize({ text: 'x', voice: 'v1' })).rejects.toThrow(/HTTP 404.*voice not found/)
  })
})

describe('TTS(火山豆包 TTS 3.0)', () => {
  it('解析 JSONL:拼接 audio 事件,alignment 的字词时间按秒返回', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; key?: string }> = []
    const lines = [
      { event: 'ready', session_id: 's1' },
      { event: 'audio', audio: Buffer.from([1, 2, 3]).toString('base64') },
      { event: 'alignment', text: '你好世界', words: [{ word: '你好', startTime: 0.1, endTime: 0.6 }, { word: '世界', startTime: 0.6, endTime: 1.1 }] },
      { event: 'audio', audio: Buffer.from([4]).toString('base64') },
      { event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' },
    ]
    const capabilities = createCapabilities({
      env: { MOTIONSHOT_TTS_PROVIDER: 'volcengine', MOTIONSHOT_VOLCENGINE_KEY: 'volc' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          key: (init?.headers as Record<string, string> | undefined)?.['X-Api-Key'],
        })
        return new Response(lines.map((line) => JSON.stringify(line)).join('\n'), { status: 200 })
      }) as typeof globalThis.fetch,
    })
    const tts = requireTts(capabilities, 'volcengine')
    expect(tts.provider).toBe('volcengine')

    const result = await tts.synthesize({ text: '你好世界', voice: 'multi_female_tuanzi_v3_uranus_bigtts', speed: 1.2 })
    expect([...result.bytes]).toEqual([1, 2, 3, 4])
    expect(result.words).toEqual([
      { text: '你好', start: 0.1, end: 0.6 },
      { text: '世界', start: 0.6, end: 1.1 },
    ])
    expect(calls[0]!.url).toBe('https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming')
    expect(calls[0]!.key).toBe('volc')
    expect(calls[0]!.body).toMatchObject({
      model_id: 'doubao-seed-tts-3.0',
      enable_subtitle: true,
      voice_settings: { speed: 1.2 },
      output_format: { format: 'mp3' },
    })
  })

  it('内置音色列表带逐词时间;错误事件明确报错', async () => {
    const capabilities = createCapabilities({
      env: { MOTIONSHOT_TTS_PROVIDER: 'volcengine', MOTIONSHOT_VOLCENGINE_KEY: 'volc' },
      fetchImpl: (async () => new Response(JSON.stringify({ event: 'error', error: { code: 401, message: 'bad key' } }), { status: 200 })) as typeof globalThis.fetch,
    })
    const tts = requireTts(capabilities, 'volcengine')
    const voices = await tts.voices()
    expect(voices.length).toBeGreaterThan(10)
    expect(voices[0]).toMatchObject({ provider: 'volcengine', words: 'native' })
    await expect(tts.synthesize({ text: 'x' })).rejects.toThrow(/bad key/)
  })
})

describe('Pexels 视频检索', () => {
  it('映射候选项并选择最接近竖屏 1920 的 mp4', async () => {
    const calls: Array<{ url: string; headers?: Record<string, string> }> = []
    const stock = createPexelsStock({
      apiKey: 'secret',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), headers: init?.headers as Record<string, string> })
        return jsonResponse({
          videos: [{
            id: 42,
            width: 1080,
            height: 1920,
            duration: 12,
            url: 'https://pexels.com/video/42',
            image: 'https://img/42.jpg',
            user: { name: 'Alice' },
            video_files: [
              { file_type: 'video/mp4', width: 3840, height: 2160, link: 'https://cdn/4k.mp4' },
              { file_type: 'video/mp4', width: 1080, height: 1920, link: 'https://cdn/fullhd.mp4' },
              { file_type: 'video/webm', width: 1080, height: 1920, link: 'https://cdn/fullhd.webm' },
            ],
          }],
        })
      }) as typeof globalThis.fetch,
    })

    const candidates = await stock.search('city night', { count: 4, aspect: '9:16' })
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      id: '42',
      provider: 'pexels',
      kind: 'video',
      width: 1080,
      height: 1920,
      duration: 12,
      url: 'https://cdn/fullhd.mp4',
      license: 'Pexels',
      author: 'Alice',
    })
    expect(calls[0]!.url).toContain('/videos/search?')
    expect(calls[0]!.url).toContain('orientation=portrait')
    expect(calls[0]!.headers?.Authorization).toBe('secret')
  })

  it('HTTP 非 2xx → 带状态与响应尾部报错', async () => {
    const stock = createPexelsStock({
      apiKey: 'bad',
      fetchImpl: (async () => new Response('rate limited', { status: 429 })) as typeof globalThis.fetch,
    })
    await expect(stock.search('x')).rejects.toThrow(/HTTP 429.*rate limited/)
  })

  it('下载候选素材返回字节与 mime', async () => {
    const stock = createPexelsStock({
      apiKey: 'k',
      fetchImpl: (async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        })) as typeof globalThis.fetch,
    })
    const media = await stock.fetch({
      id: '1',
      provider: 'pexels',
      kind: 'video',
      width: 1,
      height: 1,
      url: 'https://cdn/x.mp4',
      license: 'Pexels',
    })
    expect([...media.bytes]).toEqual([1, 2, 3])
    expect(media.mime).toBe('video/mp4')
  })
})

describe('Pexels 图片检索', () => {
  it('kind=image 请求图片接口并使用 large2x', async () => {
    let requested = ''
    const stock = createPexelsStock({
      apiKey: 'k',
      fetchImpl: (async (input: string | URL | Request) => {
        requested = String(input)
        return jsonResponse({
          photos: [{
            id: 7,
            width: 1080,
            height: 1920,
            url: 'https://pexels.com/photo/7',
            photographer: 'Bob',
            src: { medium: 'https://img/7-m.jpg', large2x: 'https://img/7-l.jpg' },
          }],
        })
      }) as typeof globalThis.fetch,
    })
    const candidates = await stock.search('desk', { kind: 'image', aspect: '16:9' })
    expect(requested).toContain('/v1/search?')
    expect(requested).toContain('orientation=landscape')
    expect(candidates[0]).toMatchObject({
      id: '7',
      kind: 'image',
      url: 'https://img/7-l.jpg',
      previewUrl: 'https://img/7-m.jpg',
      author: 'Bob',
    })
  })
})

describe('图片生成', () => {
  it('b64_json 返回 → 字节;9:16 映射到 1024x1536', async () => {
    let body: Record<string, unknown> | undefined
    let auth = ''
    const image = createOpenAIImage({
      apiKey: 'secret',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>
        auth = (init?.headers as Record<string, string>).Authorization!
        return jsonResponse({ data: [{ b64_json: Buffer.from([9, 8, 7]).toString('base64') }] })
      }) as typeof globalThis.fetch,
    })
    const media = await image.generate('a quiet street', { aspect: '9:16' })
    expect([...media.bytes]).toEqual([9, 8, 7])
    expect(media.mime).toBe('image/png')
    expect(body).toMatchObject({ prompt: 'a quiet street', size: '1024x1536' })
    expect(auth).toBe('Bearer secret')
  })

  it('url 返回 → 再下载', async () => {
    const image = createOpenAIImage({
      apiKey: 'k',
      fetchImpl: (async (input: string | URL | Request) => {
        if (String(input).endsWith('/images/generations')) {
          return jsonResponse({ data: [{ url: 'https://cdn/img.png' }] })
        }
        return new Response(new Uint8Array([4, 5]), {
          status: 200,
          headers: { 'content-type': 'image/webp' },
        })
      }) as typeof globalThis.fetch,
    })
    const media = await image.generate('x')
    expect([...media.bytes]).toEqual([4, 5])
    expect(media.mime).toBe('image/webp')
  })

  it('HTTP 非 2xx → 带状态报错', async () => {
    const image = createOpenAIImage({
      apiKey: 'bad',
      fetchImpl: (async () => new Response('no quota', { status: 403 })) as typeof globalThis.fetch,
    })
    await expect(image.generate('x')).rejects.toThrow(/HTTP 403.*no quota/)
  })
})

describe('音频注册表', () => {
  const source = (id: string, over: Partial<AudioSource> = {}): AudioSource => ({
    id,
    name: id,
    kinds: ['music'],
    modes: ['generate'],
    cost: 'free',
    license: 'CC0',
    available: true,
    async generate(request) {
      return { provider: id, bytes: new Uint8Array([1]), ext: 'wav', seconds: request.seconds, credits: [] }
    },
    ...over,
  })

  it('自动顺序:只含免费且能生成的来源,付费来源必须点名', () => {
    const registry = createAudioRegistry([
      source('sampler'),
      source('synth', { kinds: ['music', 'sfx'] }),
      source('paid', { cost: 'paid' }),
    ])
    expect(registry.auto).toEqual(['sampler', 'synth'])
    expect(registry.available).toBe(true)
    expect(registry.list('music').map((item) => item.id)).toEqual(['sampler', 'synth', 'paid'])
    expect(registry.list('sfx').map((item) => item.id)).toEqual(['synth'])
  })

  it('自动模式跳过不可用的来源,并带回降级原因', async () => {
    const registry = createAudioRegistry([
      source('sampler', { available: false, reason: '没有采样包' }),
      source('synth'),
    ])
    const rendered = await registry.generate({ kind: 'music', seconds: 2 })
    expect(rendered.provider).toBe('synth')
    expect(rendered.fallback).toContain('sampler 不可用(没有采样包)')
  })

  it('点名不可用、不存在、不做这类请求都明确报错', async () => {
    const registry = createAudioRegistry([
      source('sampler', { available: false, reason: '没有采样包' }),
      source('synth', { kinds: ['music'] }),
      source('paid', { cost: 'paid' }),
    ])
    await expect(registry.generate({ kind: 'music' }, 'sampler')).rejects.toThrow(/sampler 不可用:没有采样包/)
    await expect(registry.generate({ kind: 'music' }, 'nope')).rejects.toThrow(/没有这个音频来源:nope/)
    await expect(registry.generate({ kind: 'sfx' }, 'synth')).rejects.toThrow(/synth 不做音效/)
    await expect(registry.generate({ kind: 'music' }, 'paid')).resolves.toMatchObject({ provider: 'paid' })
  })

  it('只有付费来源时:可以点名用,但自动模式给出原因', async () => {
    const registry = createAudioRegistry([source('paid', { cost: 'paid' })])
    expect(registry.available).toBe(true)
    expect(registry.reason).toBe('只有付费来源,需要点名使用')
    await expect(registry.generate({ kind: 'music' })).rejects.toThrow(/没有可用的配乐来源/)
    await expect(registry.generate({ kind: 'music' }, 'paid')).resolves.toMatchObject({ provider: 'paid' })
  })

  it('一个来源都没有时明确不可用', async () => {
    const registry = createAudioRegistry()
    expect(registry.available).toBe(false)
    expect(registry.reason).toBe('没有装配音频来源')
    await expect(registry.generate({ kind: 'music' })).rejects.toThrow(/没有可用的配乐来源/)
  })

  it('检索:不点名用第一个可用检索源;取回必须点名', async () => {
    const searchable: AudioSource = {
      id: 'lib',
      name: '素材库',
      kinds: ['sfx'],
      modes: ['search'],
      cost: 'free',
      license: 'CC0',
      available: true,
      async search(request) {
        return [{ id: 'a', source: 'lib', kind: request.kind, url: 'https://example.invalid/a.mp3', license: 'CC0' }]
      },
      async fetch() {
        return { provider: 'lib', bytes: new Uint8Array([1]), ext: 'mp3', credits: [], seconds: 1 }
      },
    }
    const registry = createAudioRegistry([source('synth', { kinds: ['music', 'sfx'] }), searchable])
    const candidates = await registry.search({ kind: 'sfx', query: 'rain' })
    expect(candidates[0]).toMatchObject({ id: 'a', source: 'lib' })
    await expect(registry.fetch('a')).rejects.toThrow(/要给出 provider/)
    await expect(registry.fetch('a', 'lib')).resolves.toMatchObject({ provider: 'lib', ext: 'mp3' })
    await expect(registry.search({ kind: 'sfx', query: 'rain' }, 'synth')).rejects.toThrow(/只支持生成/)
    await expect(createAudioRegistry([source('synth')]).search({ kind: 'music', query: 'x' })).rejects.toThrow(/没有可用的音乐检索来源/)
  })
})

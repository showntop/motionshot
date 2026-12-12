import { describe, expect, it, vi } from 'vitest'
import type { FetchLike } from '../types.js'
import { audioPrompt } from './prompt.js'
import { elevenLabsMusicSource, elevenLabsSfxSource } from './elevenlabs.js'
import { freesoundSource } from './freesound.js'
import { jamendoSource } from './jamendo.js'
import { falSource } from './fal.js'
import { miniMaxMusicSource } from './minimax.js'
import { replicateSource } from './replicate.js'
import { sunoSource } from './suno.js'
import { stabilitySource } from './stability.js'

const audioResponse = (bytes = [1, 2, 3], type = 'audio/mpeg'): Response =>
  new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': type } })

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('提示词', () => {
  it('用户给了 prompt 就原样用,否则从情绪与段落拼一句', () => {
    expect(audioPrompt({ kind: 'music', prompt: 'lofi piano' })).toBe('lofi piano')
    const prompt = audioPrompt({ kind: 'music', mood: 'calm', seconds: 30, sections: [{ at: 12, energy: 0.9 }] })
    expect(prompt).toContain('calm')
    expect(prompt).toContain('30 seconds')
    expect(prompt).toContain('peak around 12s')
  })

  it('音效从种类翻译成描述', () => {
    expect(audioPrompt({ kind: 'sfx', variant: 'whoosh' })).toBe('a quick airy whoosh')
  })
})

describe('ElevenLabs', () => {
  it('音乐:提交 prompt 与毫秒时长,按返回类型定扩展名', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body).toMatchObject({ prompt: 'warm piano', music_length_ms: 30000, model_id: 'music_v1' })
      expect((init?.headers as Record<string, string>)['xi-api-key']).toBe('k')
      return audioResponse()
    }) as unknown as FetchLike
    const source = elevenLabsMusicSource({ apiKey: 'k', fetchImpl })
    const rendered = await source.generate!({ kind: 'music', prompt: 'warm piano', seconds: 30 })
    expect(rendered).toMatchObject({ provider: 'elevenlabs-music', ext: 'mp3', seconds: 30 })
    expect(rendered.credits[0]?.source).toBe('ElevenLabs Music')
    expect(String((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain('/v1/music?output_format=mp3_44100_128')
  })

  it('音效:时长夹在 0.5–30 秒;没给时长就不传 duration_seconds', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body.text).toBe('rain on a tin roof')
      expect(body.duration_seconds).toBe(30)
      return audioResponse()
    }) as unknown as FetchLike
    const source = elevenLabsSfxSource({ apiKey: 'k', fetchImpl })
    const rendered = await source.generate!({ kind: 'sfx', prompt: 'rain on a tin roof', seconds: 60 })
    expect(rendered).toMatchObject({ provider: 'elevenlabs-sfx', ext: 'mp3', seconds: 30 })
  })
})

describe('Stable Audio', () => {
  it('用 multipart 提交 prompt、时长与模型', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const form = init?.body as FormData
      expect(form.get('prompt')).toBe('cinematic strings')
      expect(form.get('duration')).toBe('20')
      expect(form.get('model')).toBe('stable-audio-2.5')
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer sk-test')
      return audioResponse()
    }) as unknown as FetchLike
    const source = stabilitySource({ apiKey: 'sk-test', fetchImpl })
    const rendered = await source.generate!({ kind: 'music', prompt: 'cinematic strings', seconds: 20 })
    expect(rendered).toMatchObject({ provider: 'stability', ext: 'mp3', seconds: 20 })
  })
})

describe('MiniMax 音乐', () => {
  it('按纯音乐请求提交;url 输出时立刻下载音频', async () => {
    const calls: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push(String(url))
      if (String(url).endsWith('/music_generation')) {
        expect((init?.headers as Record<string, string>).authorization).toBe('Bearer k')
        expect(JSON.parse(String(init?.body))).toMatchObject({
          model: 'music-3.0',
          is_instrumental: true,
          stream: false,
          output_format: 'url',
          audio_setting: { sample_rate: 44100, bitrate: 256000, format: 'mp3' },
        })
        expect(JSON.parse(String(init?.body)).prompt).toContain('warm piano')
        return jsonResponse({ data: { audio: 'https://cdn.example.invalid/a.mp3', status: 2 }, base_resp: { status_code: 0, status_msg: 'success' } })
      }
      return audioResponse([9, 8, 7])
    }) as unknown as FetchLike
    const source = miniMaxMusicSource({ apiKey: 'k', baseUrl: 'https://api.minimax.cn/v1/', fetchImpl })
    const rendered = await source.generate!({ kind: 'music', prompt: 'warm piano', seconds: 30 })
    expect(rendered).toMatchObject({ provider: 'minimax', ext: 'mp3' })
    expect(rendered.credits[0]?.source).toBe('MiniMax 音乐')
    expect(calls[0]).toBe('https://api.minimax.cn/v1/music_generation')
  })

  it('hex 音频直接解码;base_resp 报错时把状态码与说明带出来', async () => {
    const hex = (async () => jsonResponse({ data: { audio: '0102ff', status: 2 }, base_resp: { status_code: 0 } })) as unknown as FetchLike
    const rendered = await miniMaxMusicSource({ apiKey: 'k', fetchImpl: hex }).generate!({ kind: 'music', prompt: 'lofi' })
    expect([...rendered.bytes]).toEqual([1, 2, 255])

    const bad = (async () => jsonResponse({ base_resp: { status_code: 1004, status_msg: 'invalid api key' }, trace_id: 't1' })) as unknown as FetchLike
    await expect(miniMaxMusicSource({ apiKey: 'k', fetchImpl: bad }).generate!({ kind: 'music', prompt: 'lofi' })).rejects.toThrow(/1004.*invalid api key.*t1/)

    // 账号没有音乐权限时给出可执行的建议,而不是只报状态码(真实接口是 HTTP 410 + 正文里的 2153)
    const denied = (async () => jsonResponse({ base_resp: { status_code: 2153, status_msg: 'This Music API is no longer available to new users.' }, trace_id: 't2' }, 410)) as unknown as FetchLike
    await expect(miniMaxMusicSource({ apiKey: 'k', fetchImpl: denied }).generate!({ kind: 'music', prompt: 'lofi' })).rejects.toThrow(/2153.*没有权限.*fal \/ replicate \/ suno.*t2/)
  })
})

describe('Freesound', () => {
  const sound = {
    id: 42,
    name: 'Rain',
    duration: 3.5,
    tags: ['rain'],
    license: 'https://creativecommons.org/licenses/by/4.0/',
    username: 'alice',
    url: 'https://freesound.org/s/42/',
    previews: { 'preview-hq-mp3': 'https://cdn.freesound.org/42.mp3' },
  }

  it('检索:带 token 与字段,返回候选与试听地址', async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      expect(String(url)).toContain('/search/text/?query=rain')
      expect(String(url)).toContain('token=t')
      return jsonResponse({ results: [sound] })
    }) as unknown as FetchLike
    const source = freesoundSource({ token: 't', fetchImpl })
    const candidates = await source.search!({ kind: 'sfx', query: 'rain' })
    expect(candidates[0]).toMatchObject({ id: '42', source: 'freesound', seconds: 3.5, author: 'alice', previewUrl: 'https://cdn.freesound.org/42.mp3' })
  })

  it('取回:先查元数据,再下载预览;作者与许可进 credits', async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      if (String(url).includes('/sounds/42/')) return jsonResponse(sound)
      return audioResponse()
    }) as unknown as FetchLike
    const source = freesoundSource({ token: 't', fetchImpl })
    const rendered = await source.fetch!('42')
    expect(rendered).toMatchObject({ provider: 'freesound', ext: 'mp3', seconds: 3.5 })
    expect(rendered.credits[0]?.source).toContain('Rain')
    expect(rendered.credits[0]?.license).toContain('creativecommons')
  })
})

describe('Jamendo', () => {
  const track = {
    id: '7',
    name: 'Night Drive',
    duration: 184,
    artist_name: 'Bob',
    audio: 'https://prod-1.storage.jamendo.com/7.mp3',
    license_ccurl: 'https://creativecommons.org/licenses/by-nc/4.0/',
    shareurl: 'https://www.jamendo.com/track/7',
  }

  it('检索:search 参数与结果映射', async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      expect(String(url)).toContain('/tracks/?client_id=c')
      expect(String(url)).toContain('search=night')
      return jsonResponse({ headers: { status: 'success' }, results: [track] })
    }) as unknown as FetchLike
    const source = jamendoSource({ clientId: 'c', fetchImpl })
    const candidates = await source.search!({ kind: 'music', query: 'night' })
    expect(candidates[0]).toMatchObject({ id: '7', source: 'jamendo', seconds: 184, author: 'Bob' })
  })

  it('接口报错时把错误信息带出来', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ headers: { status: 'failed', error_message: 'invalid client_id' } })) as unknown as FetchLike
    const source = jamendoSource({ clientId: 'bad', fetchImpl })
    await expect(source.search!({ kind: 'music', query: 'x' })).rejects.toThrow(/invalid client_id/)
  })

  it('取回:按 id 查一次,再下载音频', async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      if (String(url).includes('/tracks/')) return jsonResponse({ headers: { status: 'success' }, results: [track] })
      return audioResponse()
    }) as unknown as FetchLike
    const source = jamendoSource({ clientId: 'c', fetchImpl })
    const rendered = await source.fetch!('7')
    expect(rendered).toMatchObject({ provider: 'jamendo', ext: 'mp3', seconds: 184 })
    expect(rendered.credits[0]?.license).toContain('creativecommons')
  })
})

describe('Suno(第三方线路)', () => {
  it('按配置的渠道提交纯音乐请求,取第一条音轨', async () => {
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/audio/music')) {
        expect((init?.headers as Record<string, string>).authorization).toBe('Bearer k')
        expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'suno-v5-5', prompt: 'lofi tape', instrumental: true })
        return jsonResponse({ data: [{ url: 'https://cdn.kunavo.invalid/1.mp3' }, { url: 'https://cdn.kunavo.invalid/2.mp3' }] })
      }
      return audioResponse()
    }) as unknown as FetchLike
    const source = sunoSource({ apiKey: 'k', baseUrl: 'https://api.kunavo.com/v1/', fetchImpl })
    const rendered = await source.generate!({ kind: 'music', prompt: 'lofi tape', seconds: 30 })
    expect(rendered).toMatchObject({ provider: 'suno', ext: 'mp3' })
    expect(rendered.credits[0]?.license).toContain('第三方')
    expect(String((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toBe('https://api.kunavo.com/v1/audio/music')
  })

  it('没有返回音频地址时明确报错', async () => {
    const fetchImpl = (async () => jsonResponse({ data: [] })) as unknown as FetchLike
    const source = sunoSource({ apiKey: 'k', fetchImpl })
    await expect(source.generate!({ kind: 'music', prompt: 'x' })).rejects.toThrow(/没有返回音频地址/)
  })
})

describe('fal', () => {
  const submit = { request_id: 'r', status_url: 'https://queue.fal.run/status/r', response_url: 'https://queue.fal.run/result/r' }

  it('提交队列、轮询到完成、取回音频', async () => {
    let polls = 0
    const fetchImpl = vi.fn(async (url: string | URL) => {
      const target = String(url)
      if (target === 'https://queue.fal.run/fal-ai/stable-audio-3/medium/base/text-to-audio') return jsonResponse(submit)
      if (target === submit.status_url) {
        polls++
        return jsonResponse({ status: polls === 1 ? 'IN_PROGRESS' : 'COMPLETED' })
      }
      if (target === submit.response_url) return jsonResponse({ audio: { url: 'https://fal.media/a.mp3' } })
      return audioResponse()
    }) as unknown as FetchLike
    const source = falSource({ apiKey: 'k', fetchImpl })
    const rendered = await source.generate!({ kind: 'music', prompt: 'cinematic', seconds: 45 })
    expect(rendered).toMatchObject({ provider: 'fal', ext: 'mp3', seconds: 45 })
    expect(polls).toBe(2)
  })

  it('音效走 sfx 模型,时长夹到 120 秒', async () => {
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url)
      if (target === 'https://queue.fal.run/fal-ai/stable-audio-3/small/sfx/text-to-audio') {
        expect(JSON.parse(String(init?.body))).toMatchObject({ duration: 120, output_format: 'mp3' })
        return jsonResponse(submit)
      }
      if (target === submit.status_url) return jsonResponse({ status: 'COMPLETED' })
      if (target === submit.response_url) return jsonResponse({ audio: { url: 'https://fal.media/s.mp3' } })
      return audioResponse()
    }) as unknown as FetchLike
    const source = falSource({ apiKey: 'k', fetchImpl })
    const rendered = await source.generate!({ kind: 'sfx', variant: 'impact', seconds: 500 })
    expect(rendered).toMatchObject({ provider: 'fal', seconds: 120 })
  })
})

describe('Replicate', () => {
  it('提交 meta/musicgen 预测,直接完成时取回输出', async () => {
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url) === 'https://api.replicate.com/v1/models/meta/musicgen/predictions') {
        const headers = init?.headers as Record<string, string>
        expect(headers.authorization).toBe('Bearer k')
        expect(headers.prefer).toBe('wait=60')
        expect(JSON.parse(String(init?.body))).toMatchObject({ input: { prompt: 'night drive', duration: 30, output_format: 'mp3' } })
        return jsonResponse({ status: 'succeeded', output: 'https://replicate.delivery/a.mp3' })
      }
      return audioResponse()
    }) as unknown as FetchLike
    const source = replicateSource({ apiKey: 'k', fetchImpl })
    const rendered = await source.generate!({ kind: 'music', prompt: 'night drive', seconds: 30 })
    expect(rendered).toMatchObject({ provider: 'replicate', ext: 'mp3', seconds: 30 })
  })

  it('模型直接失败时把错误带出来', async () => {
    const fetchImpl = (async () => jsonResponse({ status: 'failed', error: 'NSFW' })) as unknown as FetchLike
    const source = replicateSource({ apiKey: 'k', fetchImpl })
    await expect(source.generate!({ kind: 'music', prompt: 'x' })).rejects.toThrow(/NSFW/)
  })

  it('带版本的模型走通用预测接口', async () => {
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url) === 'https://api.replicate.com/v1/predictions') {
        expect(JSON.parse(String(init?.body))).toMatchObject({ version: 'abc123', input: { prompt: 'x' } })
        return jsonResponse({ status: 'succeeded', output: ['https://replicate.delivery/a.mp3'] })
      }
      return audioResponse()
    }) as unknown as FetchLike
    const source = replicateSource({ apiKey: 'k', model: 'meta/musicgen:abc123', fetchImpl })
    await expect(source.generate!({ kind: 'music', prompt: 'x' })).resolves.toMatchObject({ provider: 'replicate' })
  })
})

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAudioRegistry } from '@motionshot/capabilities'
import { AUDIO_SAMPLE_RATE, SFX_SECONDS, wavFromMono } from '@motionshot/render'
import { audioSources } from './audio.js'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
  vi.unstubAllGlobals()
})

/** 一个最小的采样包:每种乐器一个 1 秒的 440Hz 采样 */
function makePack(): string {
  const dir = mkdtempSync(join(tmpdir(), 'motionshot-pack-'))
  dirs.push(dir)
  const samples = new Float32Array(AUDIO_SAMPLE_RATE)
  for (let index = 0; index < samples.length; index++) samples[index] = Math.sin((Math.PI * 2 * 440 * index) / AUDIO_SAMPLE_RATE) * 0.5
  for (const instrument of ['pad', 'bass', 'pluck', 'bell', 'kick']) {
    mkdirSync(join(dir, instrument), { recursive: true })
    writeFileSync(join(dir, instrument, '60.wav'), wavFromMono(samples))
  }
  writeFileSync(join(dir, 'pack.json'), JSON.stringify({ name: '测试包', license: 'CC0', url: 'https://example.invalid/pack' }))
  return dir
}

const riff = (bytes: Uint8Array): string => String.fromCharCode(...bytes.slice(0, 4))

/** 明确指向一个不存在的包目录:测试不读开发机自己的采样包 */
const NO_PACK = { MOTIONSHOT_SAMPLE_PACK: join(tmpdir(), 'motionshot-no-sample-pack') }

describe('音频来源', () => {
  it('默认装配采样、合成与外部服务;自动模式只用本地免费来源', () => {
    const registry = createAudioRegistry(audioSources(NO_PACK))
    expect(Object.keys(registry.sources)).toEqual(['sampler', 'synth', 'service'])
    expect(registry.auto).toEqual(['sampler', 'synth'])
    expect(registry.available).toBe(true)
    expect(registry.sources.sampler?.available).toBe(false)
    expect(registry.sources.service?.available).toBe(false)
  })

  it('没有采样包时自动落到代码合成,并说明为什么没用采样', async () => {
    const registry = createAudioRegistry(audioSources(NO_PACK))
    const rendered = await registry.generate({ kind: 'music', mood: 'calm', seconds: 2 })
    expect(rendered).toMatchObject({ provider: 'synth', ext: 'wav', seconds: 2 })
    expect(rendered.fallback).toContain('sampler 不可用')
    expect(rendered.meta?.bpm).toBeGreaterThan(30)
    expect(rendered.meta?.key).toMatch(/^[A-G]#? (major|minor)$/)
    expect(riff(rendered.bytes)).toBe('RIFF')
  })

  it('有采样包就优先用采样,并把包的许可写进 credits', async () => {
    const registry = createAudioRegistry(audioSources({ MOTIONSHOT_SAMPLE_PACK: makePack() }))
    const rendered = await registry.generate({ kind: 'music', mood: 'calm', seconds: 2 })
    expect(rendered.provider).toBe('sampler')
    expect(rendered.credits[0]).toMatchObject({ source: '采样包:测试包', license: 'CC0' })
  })

  it('音效默认走代码合成,时长与种类一致', async () => {
    const registry = createAudioRegistry(audioSources(NO_PACK))
    const rendered = await registry.generate({ kind: 'sfx', variant: 'whoosh' })
    expect(rendered.provider).toBe('synth')
    expect(rendered.seconds).toBe(SFX_SECONDS.whoosh)
    expect(riff(rendered.bytes)).toBe('RIFF')
  })

  it('音效种类不对就报错', async () => {
    const registry = createAudioRegistry(audioSources(NO_PACK))
    await expect(registry.generate({ kind: 'sfx', variant: 'nope' })).rejects.toThrow(/音效种类只能是/)
  })

  it('外部服务必须点名;没配地址时明确不可用', async () => {
    const registry = createAudioRegistry(audioSources(NO_PACK))
    await expect(registry.generate({ kind: 'music', mood: 'calm', seconds: 2 }, 'service')).rejects.toThrow(/没有配置 MOTIONSHOT_MUSIC_URL/)
    // 不点名时服务不参与自动模式
    expect((await registry.generate({ kind: 'music', mood: 'calm', seconds: 2 })).provider).toBe('synth')
  })

  it('点名外部服务时把乐谱与 prompt 发过去,按返回的类型定扩展名', async () => {
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body).toMatchObject({ mood: 'calm', prompt: 'warm piano' })
      expect(body.notes.length).toBeGreaterThan(0)
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
    })
    const registry = createAudioRegistry(audioSources({ ...NO_PACK, MOTIONSHOT_MUSIC_URL: 'https://music.invalid/render' }, fetchMock as typeof globalThis.fetch))
    const rendered = await registry.generate({ kind: 'music', mood: 'calm', seconds: 2, prompt: 'warm piano' }, 'service')
    expect(rendered).toMatchObject({ provider: 'service', ext: 'mp3' })
    expect(rendered.credits[0]).toMatchObject({ license: '按服务条款' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

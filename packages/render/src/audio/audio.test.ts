import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AUDIO_SAMPLE_RATE, INSTRUMENTS, MUSIC_MAX_SECONDS, MUSIC_MOODS, SFX_KINDS, SFX_SECONDS,
  buildScore, duckCurve, duckRegions, encodeAudio, energyAt, isInstrument, isMusicMood, isSfxKind, musicService,
  parseNotes, readPack, renderSampler, renderService, renderSynth, samplePackDir, scoreFromNotes, synthSfx, wavFromMono,
} from './index.js'

function riff(bytes: Uint8Array): { riff: string; channels: number; sampleRate: number; bits: number; dataBytes: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    riff: String.fromCharCode(...bytes.slice(0, 4)),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    bits: view.getUint16(34, true),
    dataBytes: view.getUint32(40, true),
  }
}

/** 峰值:16bit 采样里最大的绝对值 / 32768 */
function peakOf(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let peak = 0
  for (let offset = 44; offset + 2 <= bytes.length; offset += 2) peak = Math.max(peak, Math.abs(view.getInt16(offset, true)))
  return peak / 32768
}

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
  vi.unstubAllGlobals()
})

/** 一个最小的采样包:每种乐器一个 1 秒的 440Hz 采样 */
function makePack(options: { sampleRate?: number; instruments?: string[]; seconds?: number; midi?: number } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'motionshot-pack-'))
  dirs.push(dir)
  const rate = options.sampleRate ?? AUDIO_SAMPLE_RATE
  const samples = new Float32Array(Math.round((options.seconds ?? 1) * rate))
  for (let index = 0; index < samples.length; index++) samples[index] = Math.sin((Math.PI * 2 * 440 * index) / rate) * 0.5
  for (const instrument of options.instruments ?? ['pad', 'bass', 'pluck', 'bell', 'kick']) {
    mkdirSync(join(dir, instrument), { recursive: true })
    writeFileSync(join(dir, instrument, `${options.midi ?? 60}.wav`), wavFromMono(samples, rate))
  }
  writeFileSync(join(dir, 'pack.json'), JSON.stringify({ name: '测试包', license: 'CC0', url: 'https://example.invalid/pack' }))
  return dir
}

/** 成片左声道在 [from, until) 秒内的过零次数:用来量实际音高 */
function zeroCrossings(bytes: Uint8Array, from: number, until: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const start = Math.round(from * AUDIO_SAMPLE_RATE)
  const end = Math.min(Math.round(until * AUDIO_SAMPLE_RATE), Math.floor((bytes.length - 44) / 4))
  let count = 0
  for (let index = start + 1; index < end; index++) {
    const previous = view.getInt16(44 + (index - 1) * 4, true)
    const current = view.getInt16(44 + index * 4, true)
    if (previous < 0 !== current < 0) count++
  }
  return count
}

describe('乐谱', () => {
  it('九种情绪都在,参数合法', () => {
    expect(MUSIC_MOODS.map((mood) => mood.id)).toEqual(['calm', 'warm', 'uplift', 'bright', 'tech', 'focus', 'tense', 'epic', 'playful'])
    for (const mood of MUSIC_MOODS) {
      expect(isMusicMood(mood.id)).toBe(true)
      expect(mood.bpm).toBeGreaterThan(30)
      expect(mood.key).toMatch(/^[A-G]#? (major|minor)$/)
    }
    expect(isMusicMood('nope')).toBe(false)
  })

  it('音符按时间排好、都在片长之内,同参数生成同一份乐谱', () => {
    const score = buildScore({ mood: 'uplift', seconds: 20 })
    expect(score.notes.length).toBeGreaterThan(20)
    expect(score.notes.every((note, index) => note.t >= 0 && note.t < 20 && (index === 0 || note.t >= score.notes[index - 1]!.t))).toBe(true)
    expect(score.notes.every((note) => note.dur > 0 && note.dur <= 20 - note.t)).toBe(true)
    expect(buildScore({ mood: 'uplift', seconds: 20 })).toEqual(score)
    expect(buildScore({ mood: 'uplift', seconds: 20, seed: 1 })).not.toEqual(score)
  })

  it('段落决定能量:高点更密,结尾回到主和弦且不打鼓', () => {
    const sections = [
      { at: 0, energy: 0.2 },
      { at: 10, energy: 1 },
    ]
    expect(energyAt(sections, 0)).toBe(0.2)
    expect(energyAt(sections, 5)).toBeCloseTo(0.6, 5)
    expect(energyAt(sections, 30)).toBe(1)
    const score = buildScore({ mood: 'tech', seconds: 40, bpm: 120, sections })
    const quiet = score.notes.filter((note) => note.t < 10 && note.instrument !== 'pad' && note.instrument !== 'bass').length
    const busy = score.notes.filter((note) => note.t >= 10 && note.t < 30 && note.instrument !== 'pad' && note.instrument !== 'bass').length
    expect(busy).toBeGreaterThan(quiet)
    const last = score.notes.filter((note) => note.t >= 38)
    expect(last.some((note) => note.instrument === 'kick' || note.instrument === 'hat' || note.instrument === 'clap')).toBe(false)
    expect(last.some((note) => note.instrument === 'pad')).toBe(true)
  })

  it('声部按能量连续渐入:能量越高音量越大,不是过线才开', () => {
    const beat = 0.5
    const loudness = (energy: number): number => {
      const score = buildScore({ mood: 'tech', seconds: 8, bpm: 120, sections: [{ at: 0, energy }], humanize: 0 })
      const kicks = score.notes.filter((note) => note.instrument === 'kick')
      return kicks.reduce((sum, note) => sum + note.vel, 0)
    }
    // 0.3 以下没有鼓,之后一路长上去:相邻两档之间不该出现"从无到有"的跳变
    const levels = [0.35, 0.5, 0.65, 0.8].map(loudness)
    expect(levels[0]).toBeGreaterThan(0)
    for (let index = 1; index < levels.length; index++) expect(levels[index]!).toBeGreaterThan(levels[index - 1]!)
    // 能量高到一定程度才补齐四拍:这一档之前只有两拍
    const two = buildScore({ mood: 'tech', seconds: 8, bpm: 120, sections: [{ at: 0, energy: 0.5 }], humanize: 0 }).notes.filter((note) => note.instrument === 'kick')
    const four = buildScore({ mood: 'tech', seconds: 8, bpm: 120, sections: [{ at: 0, energy: 1 }], humanize: 0 }).notes.filter((note) => note.instrument === 'kick')
    expect(four.length).toBeGreaterThan(two.length)
    expect(beat).toBeGreaterThan(0)
  })

  it('人性化:起音、力度、时值都浮动一点,同一份参数恒定', () => {
    const options = { mood: 'bright' as const, seconds: 16, bpm: 108, humanize: 1 }
    const score = buildScore(options)
    expect(buildScore(options)).toEqual(score)
    const flat = buildScore({ ...options, humanize: 0 })
    // 人性化为 0 时所有音符都精确落在十六分音符网格上(旋律与低音走八分,踩镲有十六分)
    const beat = 60 / 108
    const onGrid = (note: { t: number }): boolean => Math.abs(note.t / (beat / 4) - Math.round(note.t / (beat / 4))) < 1e-6
    expect(flat.notes.filter((note) => note.instrument !== 'pad').every(onGrid)).toBe(true)
    // 开到最大时确实有音符离开了网格,但偏移只有几毫秒
    const moved = score.notes.filter((note) => note.instrument !== 'pad' && note.instrument !== 'riser').filter((note) => !onGrid(note))
    expect(moved.length).toBeGreaterThan(0)
    expect(moved.every((note) => {
      const off = (note.t / (beat / 4) - Math.round(note.t / (beat / 4))) * (beat / 4)
      return Math.abs(off) <= 0.009 + 1e-9
    })).toBe(true)
  })

  it('摇摆只推迟弱拍,正拍不动', () => {
    const beat = 60 / 120
    // 单段、不足八小节:没有段落边界,也就没有十六分填充,只有八分踩镲
    const sections = [{ at: 0, energy: 0.9 }]
    const straight = buildScore({ mood: 'bright', seconds: 8, bpm: 120, swing: 0, humanize: 0, sections })
    const swung = buildScore({ mood: 'bright', seconds: 8, bpm: 120, swing: 1, humanize: 0, sections })
    const kicks = (score: typeof straight): number[] => score.notes.filter((note) => note.instrument === 'kick').map((note) => note.t)
    // 正拍上的鼓一拍不差
    expect(kicks(swung)).toEqual(kicks(straight))
    // 弱拍八分音符被推到三连音位置:多出 1/6 拍
    const offbeat = (score: typeof straight): number[] =>
      score.notes.filter((note) => note.instrument === 'hat' && Math.abs((note.t % beat) - beat / 2) < 1e-6).map((note) => note.t)
    expect(offbeat(straight).length).toBeGreaterThan(0)
    expect(offbeat(swung)).toEqual([])
    const pushed = swung.notes.filter((note) => note.instrument === 'hat' && Math.abs((note.t % beat) - (beat / 2 + beat / 6)) < 1e-6)
    expect(pushed.length).toBeGreaterThan(0)
  })

  it('四小节一句:句末后半小节留白,段末过门(鼓停一拍 + 填充 + 反向噪声)', () => {
    const bpm = 120
    const bar = 2
    const score = buildScore({ mood: 'tech', seconds: 20, bpm, humanize: 0, sections: [{ at: 0, energy: 0.9 }] })
    const lead = score.notes.filter((note) => note.instrument === 'pluck')
    // 第 4 小节(第 3 句末)的后半小节没有旋律:留气口
    const fourth = lead.filter((note) => note.t >= 3 * bar + 3 * (bar / 4) - 1e-6 && note.t < 4 * bar - 1e-6)
    expect(fourth).toEqual([])
    // 第 8 小节末是段落边界:最后一拍没有鼓,换成四个十六分填充,并有反向噪声扫进来
    const transition = 7 * bar
    const drumsOnLastBeat = score.notes.filter((note) => note.t >= transition + 3 * (bar / 4) - 1e-6 && note.t < transition + bar - 1e-6 && (note.instrument === 'kick' || note.instrument === 'clap'))
    expect(drumsOnLastBeat).toEqual([])
    const fill = score.notes.filter((note) => note.instrument === 'hat' && note.t >= transition + 3 * (bar / 4) - 1e-6 && note.t < transition + bar)
    expect(fill).toHaveLength(4)
    const riser = score.notes.filter((note) => note.instrument === 'riser' && note.t + note.dur <= transition + bar + 1e-6 && note.t + note.dur > transition + bar - 1e-6)
    expect(riser.length).toBeGreaterThan(0)
  })

  it('编制:只让点名的声部发声', () => {
    const score = buildScore({ mood: 'tech', seconds: 8, bpm: 120, parts: ['pad', 'bass'] })
    expect(score.parts).toEqual(['pad', 'bass'])
    expect(score.notes.every((note) => note.instrument === 'pad' || note.instrument === 'bass')).toBe(true)
  })

  it('直接写乐谱:只校验不合规的音符,合规的原样保留', () => {
    expect(INSTRUMENTS).toContain('riser')
    expect(isInstrument('pad')).toBe(true)
    expect(isInstrument('piano')).toBe(false)
    const bad = parseNotes([{ t: 1, dur: 0.5, pitch: 60, instrument: 'piano' }, { t: -1, dur: 0, pitch: 200, vel: 3, pan: 9, instrument: 'pad' }], 10)
    expect(bad.notes).toEqual([])
    expect(bad.issues.length).toBeGreaterThanOrEqual(5)
    expect(bad.issues.join('\n')).toMatch(/instrument 只能是/)
    expect(parseNotes('nope', 10).issues[0]).toMatch(/数组/)
    const good = parseNotes([{ t: 1, dur: 0.5, pitch: 60, instrument: 'lead' }, { t: 2, dur: 30, pitch: 72, vel: 0.4, pan: -0.5, instrument: 'bell' }], 10)
    expect(good.issues).toEqual([])
    const score = scoreFromNotes({ notes: good.notes, seconds: 10, bpm: 120, mood: 'calm' })
    // 时值超出片长的被截到片尾,音符数量与顺序不变
    expect(score.notes).toHaveLength(2)
    expect(score.notes[1]).toMatchObject({ t: 2, dur: 8, pitch: 72, vel: 0.4, pan: -0.5, instrument: 'bell' })
    expect(score.parts).toEqual(['lead', 'bell'])
    expect(score.swing).toBe(0)
  })
})

describe('代码合成', () => {
  it('生成指定时长的 16bit 立体声 WAV,不削波', () => {
    const seconds = 3
    const wav = renderSynth(buildScore({ mood: 'calm', seconds }))
    const info = riff(wav)
    expect(info).toMatchObject({ riff: 'RIFF', channels: 2, sampleRate: AUDIO_SAMPLE_RATE, bits: 16 })
    expect(info.dataBytes).toBe(seconds * AUDIO_SAMPLE_RATE * 4)
    expect(wav.byteLength).toBe(44 + info.dataBytes)
    expect(peakOf(wav)).toBeLessThanOrEqual(1)
    expect(peakOf(wav)).toBeGreaterThan(0.2)
  })

  it('确定性:同一份乐谱输出同一段波形', () => {
    const score = buildScore({ mood: 'tech', seconds: 1.5 })
    expect(renderSynth(score)).toEqual(renderSynth(score))
    expect(renderSynth(score)).not.toEqual(renderSynth(buildScore({ mood: 'tense', seconds: 1.5 })))
  })

  it('一段超过上限就拒绝:长片按制作段落生成', () => {
    expect(() => renderSynth(buildScore({ mood: 'calm', seconds: MUSIC_MAX_SECONDS + 1 }))).toThrow(/按制作段落生成/)
  })
})

/** 明确指向一个不存在的包目录:测试不读开发机自己的采样包 */
const NO_PACK = { MOTIONSHOT_SAMPLE_PACK: join(tmpdir(), 'motionshot-no-sample-pack') }

describe('采样音色库', () => {
  it('没有包时明确报不可用', () => {
    expect(readPack(NO_PACK)).toBeNull()
    expect(() => renderSampler(buildScore({ mood: 'calm', seconds: 2 }), NO_PACK)).toThrow(/没有采样包/)
  })

  it('有包就用采样演奏,并带上包的名称与许可', () => {
    const env = { MOTIONSHOT_SAMPLE_PACK: makePack() }
    const played = renderSampler(buildScore({ mood: 'calm', seconds: 2 }), env)
    expect(riff(played.bytes)).toMatchObject({ riff: 'RIFF', channels: 2, bits: 16 })
    expect(peakOf(played.bytes)).toBeGreaterThan(0.1)
    expect(played.credits).toMatchObject({ name: '测试包', license: 'CC0' })
    expect(readPack(env)?.instruments).toContain('bass')
  })

  it('包里没有的声部用代码合成补上,并如实报出来', () => {
    // 包里只有垫音:鼓组与主奏都不在包里,不能整片没有节奏
    const env = { MOTIONSHOT_SAMPLE_PACK: makePack({ instruments: ['pad'] }) }
    const played = renderSampler(buildScore({ mood: 'tech', seconds: 4 }), env)
    expect(played.synthesized).toContain('kick')
    expect(played.synthesized).toContain('hat')
    expect(played.synthesized).not.toContain('pad')
    expect(peakOf(played.bytes)).toBeGreaterThan(0.1)
  })

  it('采样率不是 44.1k 的包按采样率重采样:音高不变', () => {
    // 48k 的 440Hz 采样,音符也要求 440Hz(MIDI 69):不乘采样率比就会变成 404Hz
    const env = { MOTIONSHOT_SAMPLE_PACK: makePack({ sampleRate: 48_000, instruments: ['lead'], seconds: 2, midi: 69 }) }
    const score = scoreFromNotes({ notes: [{ t: 0.2, dur: 1.4, pitch: 69, vel: 0.8, pan: 0, instrument: 'lead' }], seconds: 2, bpm: 120, mood: 'calm' })
    const played = renderSampler(score, env)
    // 0.6~1.2 秒之间的过零次数 ≈ 440Hz × 2 × 0.6 秒
    expect(zeroCrossings(played.bytes, 0.6, 1.2)).toBeGreaterThan(500)
    expect(zeroCrossings(played.bytes, 0.6, 1.2)).toBeLessThan(556)
  })

  it('包目录支持 ~ 展开', () => {
    expect(samplePackDir({ MOTIONSHOT_SAMPLE_PACK: '~/somewhere/samples' })).toBe(join(homedir(), 'somewhere', 'samples'))
    expect(samplePackDir({ MOTIONSHOT_SAMPLE_PACK: '/abs/samples' })).toBe('/abs/samples')
  })

  it('截断的 WAV 不会抛异常:按实际剩下的字节读', () => {
    const dir = makePack({ instruments: ['pad', 'bass', 'pluck', 'bell', 'kick', 'lead', 'hat', 'clap', 'riser'] })
    // 把每个采样砍掉后半截:声明的 data 长度比文件实际长度大
    for (const instrument of ['pad', 'bass', 'pluck', 'bell', 'kick', 'lead', 'hat', 'clap', 'riser']) {
      const file = join(dir, instrument, '60.wav')
      const bytes = readFileSync(file)
      writeFileSync(file, bytes.subarray(0, Math.floor(bytes.length / 2)))
    }
    const played = renderSampler(buildScore({ mood: 'calm', seconds: 2 }), { MOTIONSHOT_SAMPLE_PACK: dir })
    expect(riff(played.bytes).riff).toBe('RIFF')
  })
})

describe('外部配乐服务', () => {
  it('没配地址就不可用', async () => {
    expect(musicService({})).toBeNull()
    await expect(renderService(buildScore({ mood: 'calm', seconds: 2 }), {})).rejects.toThrow(/MOTIONSHOT_MUSIC_URL/)
  })

  it('把乐谱发过去,拿回音频;返回的不是音频就报错', async () => {
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).mood).toBe('calm')
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const served = await renderService(buildScore({ mood: 'calm', seconds: 2 }), { env: { MOTIONSHOT_MUSIC_URL: 'https://music.invalid/render', MOTIONSHOT_MUSIC_KEY: 'k' } })
    expect(served.contentType).toBe('audio/mpeg')
    expect(served.bytes).toEqual(new Uint8Array([1, 2, 3]))
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: 'Bearer k' })

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })))
    await expect(renderService(buildScore({ mood: 'calm', seconds: 2 }), { env: { MOTIONSHOT_MUSIC_URL: 'https://music.invalid/render' } })).rejects.toThrow(/不是音频/)
  })
})

describe('编码', () => {
  it('encodeAudio 能压成 flac / m4a', () => {
    const wav = renderSynth(buildScore({ mood: 'calm', seconds: 2 }))
    const flac = encodeAudio(wav, 'flac')
    expect(String.fromCharCode(...flac.slice(0, 4))).toBe('fLaC')
    expect(flac.length).toBeLessThan(wav.length)
    const m4a = encodeAudio(wav, 'm4a')
    expect(String.fromCharCode(...m4a.slice(4, 8))).toBe('ftyp')
  })
})

describe('音效', () => {
  it('每种音效都是合法的 16bit 单声道 WAV,时长与表里一致', () => {
    expect(SFX_KINDS.length).toBeGreaterThanOrEqual(12)
    for (const kind of SFX_KINDS) {
      expect(isSfxKind(kind)).toBe(true)
      const wav = synthSfx(kind)
      const info = riff(wav)
      expect(info).toMatchObject({ riff: 'RIFF', channels: 1, sampleRate: AUDIO_SAMPLE_RATE, bits: 16 })
      expect(info.dataBytes).toBe(Math.round(SFX_SECONDS[kind] * AUDIO_SAMPLE_RATE) * 2)
      expect(wav.byteLength).toBe(44 + info.dataBytes)
    }
    expect(isSfxKind('nope')).toBe(false)
  })

  it('同参数输出同一段波形;换种子或种类就不同', () => {
    expect(synthSfx('whoosh')).toEqual(synthSfx('whoosh'))
    expect(synthSfx('whoosh')).not.toEqual(synthSfx('riser'))
    expect(synthSfx('typing', { seed: 1 })).not.toEqual(synthSfx('typing'))
  })
})

describe('配乐让路', () => {
  it('挨得太近的人声并成一段', () => {
    const regions = duckRegions([{ from: 1, until: 2 }, { from: 2.4, until: 3 }], 0.15, 0.25, 0.6)
    expect(regions).toEqual([{ from: 0.85, until: 3 }])
    const apart = duckRegions([{ from: 1, until: 2 }, { from: 10, until: 11 }], 0.15, 0.25, 0.6)
    expect(apart).toHaveLength(2)
  })

  it('曲线按素材时间算,时间严格递增', () => {
    const curve = duckCurve({ at: 0, start: 2, end: 8 }, [{ from: 0.35, until: 4.4 }], 0.4, 0.25, 0.6)
    expect(curve[0]).toEqual([2, 1])
    expect(curve).toContainEqual([6.4, 0.4])
    expect(curve.every(([time], index) => index === 0 || time > curve[index - 1]![0])).toBe(true)
    // 片段时长未知:没有曲线可写
    expect(duckCurve({ at: 0, start: null, end: null }, [{ from: 0, until: 1 }], 0.4, 0.25, 0.6)).toEqual([])
  })

  it('旁白压到片段结尾时保持 depth:释放点不会覆盖保持点变成整段斜坡', () => {
    // 旁白从 0 铺到片尾:结尾没有余量回升,最后一点必须还是 depth
    const full = duckCurve({ at: 0, start: 0, end: 10 }, [{ from: 0, until: 10 }], 0.3, 0.25, 0.6)
    expect(full).toEqual([[0, 0.3], [10, 0.3]])
    // 片尾只剩 0.3 秒、回升要 0.6 秒:最后一点按实际回升到一半算,不直接写 1
    const tail = duckCurve({ at: 0, start: 0, end: 12 }, [{ from: 0, until: 11.7 }], 0.3, 0.25, 0.6)
    expect(tail.at(-1)![0]).toBe(12)
    expect(tail.at(-1)![1]).toBeCloseTo(0.65, 2)
  })
})

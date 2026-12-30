import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeFileInProject, writeFilm, type Clip, type FilmDoc } from '@motionshot/protocol'
import { ffmpegPath, measureLoudness, measureSegmentLoudness, probe } from '@motionshot/review'
import { audioCodecFor, buildMixGraph, envelopeFilter, levelsExpression, MIX_RATE, renderSound, wavFromMono } from './index.js'

const pageClip = (id: string, at: number, end: number): Clip => ({
  id,
  kind: 'page',
  src: `shots/${id}.html`,
  at,
  start: 0,
  end,
  overrides: [],
  extra: {},
})

const audioClip = (id: string, src: string, at: number, start: number | null, end: number | null, extra: Partial<Clip> = {}): Clip => ({
  id,
  kind: 'audio',
  src,
  at,
  start,
  end,
  overrides: [],
  extra: {},
  ...extra,
})

function sineWav(seconds: number, freq = 440, amp = 0.5, sampleRate = 44_100): Uint8Array {
  const samples = new Float32Array(Math.round(seconds * sampleRate))
  for (let i = 0; i < samples.length; i++) samples[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp
  return wavFromMono(samples, sampleRate)
}

describe('混音滤镜图(纯函数)', () => {
  it('按扩展名选择编码器', () => {
    expect(audioCodecFor('out.wav')).toEqual(['-c:a', 'pcm_s16le'])
    expect(audioCodecFor('out.flac')).toEqual(['-c:a', 'flac'])
    expect(audioCodecFor('out.m4a')).toEqual(['-c:a', 'aac', '-b:a', '192k'])
  })

  it('音量曲线与淡入淡出按听感立方根构造表达式', () => {
    expect(levelsExpression(undefined, 't')).toBe('')
    expect(levelsExpression([[0, 0.5], [2, 0.5]], 't')).toBe('0.5')
    const expr = levelsExpression([[0, 1], [1, 0.125]], 't')
    // cbrt(1) = 1, cbrt(0.125) = 0.5 -> dy = -0.5
    expect(expr).toBe('pow(1-0.5*clip((t-0)/1,0,1),3)')
    const eased = levelsExpression([[0, 1, 'ease-in-out'], [1, 0.125]], 't')
    expect(eased).toContain('pow(1')
    expect(envelopeFilter({ in: 0.2, out: 0.3, length: 4 }, [[0, 1], [1, 0.125]])).toContain("aeval='val(ch)*clip(min(1,t/0.2)*min(1,(4-t)/0.3),0,1)*pow(")
  })

  it('单文件单次使用走输入寻址;同一文件多次复用走 asplit;单声道走等响 pan', () => {
    const single = buildMixGraph(
      [{ file: '/tmp/a.wav', stream: 0, channels: 1, at: 0.5, from: 1, to: 3, volume: 0.5, speed: 1 }],
      4,
    )
    expect(single.inputs).toEqual(['-ss', '1', '-t', '2', '-vn', '-i', '/tmp/a.wav'])
    expect(single.filter).toContain('pan=stereo|c0=c0|c1=c0')
    expect(single.filter).toContain(`adelay=${Math.round(0.5 * MIX_RATE)}S:all=1`)
    expect(single.filter).toContain('alimiter=limit=')
    expect(single.filter).toContain('apad=whole_dur=4,atrim=0:4[out]')

    const shared = buildMixGraph(
      [
        { file: '/tmp/click.wav', stream: 0, channels: 2, at: 0, from: 0, to: 0.5, volume: 1, speed: 1 },
        { file: '/tmp/click.wav', stream: 0, channels: 2, at: 1, from: 0.2, to: 0.7, volume: 0.8, speed: 2.5 },
      ],
      3,
    )
    expect(shared.inputs).toEqual(['-vn', '-i', '/tmp/click.wav'])
    expect(shared.filter).toContain('asplit=2[s0][s1]')
    expect(shared.filter).toContain('atempo=2,atempo=1.25')
    expect(shared.filter).toContain('amix=inputs=2:normalize=0:dropout_transition=0')
  })
})

describe('无补丁整片混音(真实 ffmpeg)', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'motionshot-sound-'))
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileInProject(dir, 'shots/one.html', '<!doctype html><html><body>one</body></html>')
    writeFileInProject(dir, 'shots/two.html', '<!doctype html><html><body>two</body></html>')
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('无声片、静音轨与隐藏轨不写出音轨文件', async () => {
    writeFileSync(join(dir, 'assets/tone.wav'), sineWav(2))
    const silentDoc: FilmDoc = {
      width: 640,
      height: 360,
      lang: 'zh',
      css: '',
      tracks: [
        { clips: [pageClip('one', 0, 2)] },
        { muted: true, clips: [audioClip('m1', 'assets/tone.wav', 0, 0, 2)] },
        { hidden: true, clips: [audioClip('m2', 'assets/tone.wav', 0, 0, 2)] },
        { clips: [audioClip('m3', 'assets/tone.wav', 0, 0, 2, { volume: 0 })] },
        { clips: [audioClip('m4', 'assets/tone.wav', 0, 0, 2, { extra: { disabled: '' } })] },
      ],
    }
    writeFilm(dir, silentDoc)
    const out = join(dir, 'sound.m4a')
    const result = await renderSound(dir, { out })
    expect(result).toMatchObject({ code: 0, out: null })
    expect(existsSync(out)).toBe(false)
  })

  it('混出 .m4a 与确定性 .wav;改音量后响度按比例下降', async () => {
    writeFileSync(join(dir, 'assets/tone.wav'), sineWav(4, 440, 0.5))
    const makeDoc = (volume: number): FilmDoc => ({
      width: 640,
      height: 360,
      lang: 'zh',
      css: '',
      tracks: [
        { clips: [pageClip('one', 0, 2), pageClip('two', 2, 2)] },
        { clips: [audioClip('music', 'assets/tone.wav', 0, 0, 4, { volume })] },
      ],
    })

    writeFilm(dir, makeDoc(0.6))
    const m4a = await renderSound(dir, { out: 'mix.m4a' })
    expect(m4a.code, m4a.log).toBe(0)
    expect(m4a.out).toBe(join(dir, 'mix.m4a'))
    const info = await probe(m4a.out!)
    expect(info.streams.audio).toBeTruthy()
    expect(info.duration).toBeGreaterThan(3.9)
    expect(info.duration).toBeLessThan(4.15)
    const loudHigh = await measureLoudness(m4a.out!)

    // 同一份剪辑单两次混成 wav,输出字节必须完全一致(确定性)
    const wavA = await renderSound(dir, { out: 'det-a.wav' })
    const wavB = await renderSound(dir, { out: 'det-b.wav' })
    expect(wavA.code).toBe(0)
    expect(wavB.code).toBe(0)
    expect(readFileSync(wavA.out!).equals(readFileSync(wavB.out!))).toBe(true)

    // 音量减半:响度应下降约 6 dB
    writeFilm(dir, makeDoc(0.3))
    const quieter = await renderSound(dir, { out: 'mix-quiet.m4a' })
    expect(quieter.code, quieter.log).toBe(0)
    const loudLow = await measureLoudness(quieter.out!)
    expect(loudHigh.integrated).not.toBeNull()
    expect(loudLow.integrated).not.toBeNull()
    expect(loudHigh.integrated! - loudLow.integrated!).toBeGreaterThan(4.5)
    expect(loudHigh.integrated! - loudLow.integrated!).toBeLessThan(7.5)
  })

  it('支持音量曲线(配乐让路)、淡入淡出、复用同一素材与变速', async () => {
    writeFileSync(join(dir, 'assets/bed.wav'), sineWav(4, 330, 0.5))
    writeFileSync(join(dir, 'assets/ping.wav'), sineWav(1, 880, 0.4))
    const doc: FilmDoc = {
      width: 640,
      height: 360,
      lang: 'zh',
      css: '',
      tracks: [
        { clips: [pageClip('one', 0, 4)] },
        {
          clips: [
            audioClip('bed', 'assets/bed.wav', 0, 0, 4, {
              volume: 0.8,
              overrides: [
                {
                  fade: [0.1, 0.1],
                  volume: [
                    [0, 1],
                    [1.2, 1],
                    [1.4, 0.15],
                    [2.6, 0.15],
                    [2.8, 1],
                    [4, 1],
                  ],
                },
              ],
            }),
          ],
        },
        {
          clips: [
            // 同一素材复用两次且第二次 2x 变速
            audioClip('p1', 'assets/ping.wav', 0.2, 0, 0.4, { volume: 0.3 }),
            audioClip('p2', 'assets/ping.wav', 3.2, 0, 0.6, { volume: 0.3, speed: 2 }),
          ],
        },
      ],
    }
    writeFilm(dir, doc)
    const result = await renderSound(dir, { out: 'ducked.wav' })
    expect(result.code, result.log).toBe(0)
    // 让路段(1.5-2.5s)明显比未让路段(0.2-1.1s)低
    const open = await measureSegmentLoudness(result.out!, 0.2, 0.9)
    const ducked = await measureSegmentLoudness(result.out!, 1.5, 1.0)
    expect(open).not.toBeNull()
    expect(ducked).not.toBeNull()
    expect(open! - ducked!).toBeGreaterThan(10)
  })

  it('多轨过载叠加被限幅在天花板以内,且支持有声视频跳过无声视频', async () => {
    writeFileSync(join(dir, 'assets/loud.wav'), sineWav(2, 440, 0.95))
    // 生成一个无声视频和一个有声视频
    execFileSync(ffmpegPath(), [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=1', '-pix_fmt', 'yuv420p', join(dir, 'assets/silent.mp4'),
    ])
    execFileSync(ffmpegPath(), [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1',
      '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(dir, 'assets/voiced.mp4'),
    ])

    const doc: FilmDoc = {
      width: 640,
      height: 360,
      lang: 'zh',
      css: '',
      tracks: [
        {
          clips: [
            { id: 'v1', kind: 'video', src: 'assets/silent.mp4', at: 0, start: 0, end: 1, overrides: [], extra: {} },
            { id: 'v2', kind: 'video', src: 'assets/voiced.mp4', at: 1, start: 0, end: 1, volume: 0.4, overrides: [], extra: {} },
          ],
        },
        {
          clips: [
            audioClip('l1', 'assets/loud.wav', 0, 0, 2, { volume: 1 }),
            audioClip('l2', 'assets/loud.wav', 0, 0, 2, { volume: 1 }),
          ],
        },
      ],
    }
    writeFilm(dir, doc)
    const result = await renderSound(dir, { out: 'limited.wav' })
    expect(result.code, result.log).toBe(0)
    const loud = await measureLoudness(result.out!)
    expect(loud.truePeak).not.toBeNull()
    expect(loud.truePeak!).toBeLessThanOrEqual(-1.0)
  })

  it('中止与越界路径都能干净失败且不留临时文件', async () => {
    writeFileSync(join(dir, 'assets/tone.wav'), sineWav(2))
    writeFilm(dir, {
      width: 640,
      height: 360,
      lang: 'zh',
      css: '',
      tracks: [{ clips: [audioClip('a', 'assets/tone.wav', 0, 0, 2)] }],
    })
    await expect(renderSound(dir, { out: 'aborted.m4a', signal: AbortSignal.abort() })).rejects.toThrow('已被中止')
    expect(readdirSync(dir).filter((name) => name.includes('.mix-'))).toEqual([])

    writeFilm(dir, {
      width: 640,
      height: 360,
      lang: 'zh',
      css: '',
      tracks: [{ clips: [audioClip('bad', '../outside.wav', 0, 0, 2)] }],
    })
    const escaped = await renderSound(dir, { out: 'bad.m4a' })
    expect(escaped.code).toBe(1)
    expect(escaped.out).toBeNull()
    expect(escaped.log).toContain('超出项目目录')
  })
})

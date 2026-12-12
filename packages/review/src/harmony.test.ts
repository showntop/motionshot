import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ffmpegPath, reviewTracks, stillShots, type TrackFilm } from './index.js'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

/** 一段等幅正弦,音量按 dB 调 */
function tone(dir: string, name: string, seconds: number, db: number): void {
  execFileSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-af', `volume=${db}dB`, join(dir, name)])
}

const filmOf = (musicOverrides: TrackFilm['tracks'][number]['clips'][number]['overrides'] = []): TrackFilm => ({
  tracks: [
    { clips: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 5, shot: 'one', overrides: [] }] },
    { id: 'voice', clips: [{ id: 'vo', kind: 'audio', src: 'voice.wav', at: 0.5, start: 0, end: 3, shot: 'one', overrides: [] }] },
    {
      id: 'sound',
      clips: [
        { id: 'music', kind: 'audio', src: 'music.wav', at: 0, start: 0, end: 10, overrides: musicOverrides },
        { id: 'sfx', kind: 'audio', src: 'sfx.wav', at: 1, start: 0, end: 0.5, overrides: [] },
      ],
    },
  ],
})

describe('轨道之间的和谐', () => {
  it('配乐盖过人声是 blocker、音效压住旁白报 warning;让路之后人声高出来', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-harmony-'))
    dirs.push(dir)
    tone(dir, 'voice.wav', 3, -20)
    tone(dir, 'music.wav', 10, -12)
    tone(dir, 'sfx.wav', 0.5, -10)

    const report = await reviewTracks(dir, filmOf())
    expect(report.voiceOverMusic).toBeLessThan(0)
    expect(report.voiceOverMusicInSpeech).toBeLessThan(0)
    expect(report.findings.some((finding) => finding.level === 'error' && finding.message.includes('配乐盖过旁白'))).toBe(true)
    expect(report.sfxOverVoice.map((item) => item.clip)).toEqual(['sfx'])

    // 让路曲线把配乐整段压到 0.1(约 -20dB):旁白段内人声高出 12 dB,不再报
    const ducked = await reviewTracks(dir, filmOf([{ volume: [[0, 0.1], [10, 0.1]] }]))
    expect(ducked.voiceOverMusic).toBeGreaterThan(6)
    expect(ducked.voiceOverMusicInSpeech).toBeGreaterThanOrEqual(12)
    expect(ducked.findings.some((finding) => finding.level === 'error' || (finding.level === 'warning' && finding.message.includes('人声只比配乐高')))).toBe(false)
  })

  it('配乐只写整段素材(start/end 为 null)也要量:以前这种片段直接被跳过', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-harmony-'))
    dirs.push(dir)
    tone(dir, 'voice.wav', 3, -20)
    tone(dir, 'music.wav', 10, -12)
    const film: TrackFilm = {
      tracks: [
        { clips: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 5, shot: 'one', overrides: [] }] },
        { id: 'voice', clips: [{ id: 'vo', kind: 'audio', src: 'voice.wav', at: 0.5, start: 0, end: 3, shot: 'one', overrides: [] }] },
        { id: 'sound', clips: [{ id: 'music', kind: 'audio', src: 'music.wav', at: 0, start: null, end: null, overrides: [] }] },
      ],
    }
    const report = await reviewTracks(dir, film)
    expect(report.music).not.toBeNull()
    expect(report.voiceOverMusicInSpeech).toBeLessThan(0)
    expect(report.findings.some((finding) => finding.level === 'error')).toBe(true)
  })

  it('旁白段内够 12 dB 时不报', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-harmony-'))
    dirs.push(dir)
    tone(dir, 'voice.wav', 3, -14)
    tone(dir, 'music.wav', 10, -26)
    const film: TrackFilm = {
      tracks: [
        { clips: [{ id: 'shot-one', kind: 'page', src: 'shots/one.html', at: 0, start: 0, end: 5, shot: 'one', overrides: [] }] },
        { id: 'voice', clips: [{ id: 'vo', kind: 'audio', src: 'voice.wav', at: 0.5, start: 0, end: 3, shot: 'one', overrides: [] }] },
        { id: 'sound', clips: [{ id: 'music', kind: 'audio', src: 'music.wav', at: 0, start: 0, end: 10, overrides: [] }] },
      ],
    }
    const report = await reviewTracks(dir, film)
    expect(report.voiceOverMusicInSpeech).toBeGreaterThanOrEqual(12)
    expect(report.findings.some((finding) => finding.level === 'error')).toBe(false)
    expect(report.findings.some((finding) => finding.level === 'warning' && finding.message.includes('人声只比配乐高'))).toBe(false)
  })

  it('没有旁白或没有配乐时不报电平差', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-harmony-'))
    dirs.push(dir)
    tone(dir, 'music.wav', 10, -12)
    const silent: TrackFilm = { tracks: [{ id: 'sound', clips: [{ id: 'music', kind: 'audio', src: 'music.wav', at: 0, start: 0, end: 10, overrides: [] }] }] }
    const report = await reviewTracks(dir, silent)
    expect(report).toMatchObject({ voice: null, music: expect.any(Number), voiceOverMusic: null, voiceOverMusicInSpeech: null, sfxOverVoice: [] })
    expect(report.findings).toEqual([])
  })

  it('镜头里大部分时间不动就报出来', () => {
    const film: TrackFilm = {
      tracks: [
        {
          clips: [
            { id: 'shot-one', kind: 'page', src: 'a.html', at: 0, start: 0, end: 10, shot: 'one', overrides: [] },
            { id: 'shot-two', kind: 'page', src: 'b.html', at: 10, start: 0, end: 10, shot: 'two', overrides: [] },
          ],
        },
      ],
    }
    // 第一镜 8 秒不动(占八成);第二镜只停 1 秒
    const findings = stillShots(film, [[1, 9], [11, 12]])
    expect(findings).toEqual([expect.objectContaining({ level: 'warning', message: expect.stringContaining('镜头 one') })])
    expect(stillShots(film, [])).toEqual([])
  })
})

describe('阈值可以按片子覆盖', () => {
  it('配乐盖过旁白的门槛调低后不再报 error;音效门槛调低后不再报', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-harmony-'))
    dirs.push(dir)
    tone(dir, 'voice.wav', 3, -20)
    tone(dir, 'music.wav', 10, -12)
    tone(dir, 'sfx.wav', 0.5, -10)

    const strict = await reviewTracks(dir, filmOf())
    expect(strict.findings.some((finding) => finding.level === 'error')).toBe(true)
    expect(strict.sfxOverVoice.map((item) => item.clip)).toEqual(['sfx'])

    const relaxed = await reviewTracks(dir, filmOf(), { voiceOverMusicBlocker: -100, voiceOverMusicOk: -100, sfxUnderVoiceMin: -100 })
    expect(relaxed.findings.some((finding) => finding.level === 'error' || finding.level === 'warning')).toBe(false)
    expect(relaxed.sfxOverVoice).toEqual([])
  })

  it('镜头静止的占比门槛调高后不再报', () => {
    const film: TrackFilm = { tracks: [{ clips: [{ id: 'shot-one', kind: 'page', src: 'a.html', at: 0, start: 0, end: 10, shot: 'one', overrides: [] }] }] }
    expect(stillShots(film, [[1, 9]])).toHaveLength(1)
    expect(stillShots(film, [[1, 9]], { stillShare: 0.9 })).toEqual([])
  })
})

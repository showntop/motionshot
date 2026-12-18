import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ffmpegPath, motionFindings, motionProfile, motionStrip, parseMotionLog, shotMotion } from './index.js'

let dir = ''
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

const LOG = `frame:0    pts:0       pts_time:0
lavfi.signalstats.YAVG=0.25
frame:1    pts:5120    pts_time:0.2
lavfi.signalstats.YAVG=3.5
frame:2    pts:10240   pts_time:0.4
lavfi.signalstats.YAVG=-1
`

describe('运动能量解析', () => {
  it('从 metadata=print 的输出里读出时间与帧差;负数按 0 算', () => {
    expect(parseMotionLog(LOG)).toEqual([
      { at: 0, energy: 0.25 },
      { at: 0.2, energy: 3.5 },
      { at: 0.4, energy: 0 },
    ])
  })

  it('没有时间戳的读数不要:不知道是哪一刻的帧差没有意义', () => {
    expect(parseMotionLog('lavfi.signalstats.YAVG=1.5\n')).toEqual([])
  })
})

describe('按镜汇总', () => {
  const samples = [
    { at: 0, energy: 0 },
    { at: 0.5, energy: 2 },
    { at: 1.0, energy: 4 },
    { at: 1.5, energy: 6 },
  ]

  it('只算落在这一镜时间里的取样帧;给出平均与峰值', () => {
    const motions = shotMotion(samples, [{ shot: 'a', at: 0, seconds: 1 }, { shot: 'b', at: 1, seconds: 1 }])
    expect(motions).toEqual([
      { shot: 'a', at: 0, seconds: 1, energy: 1, peak: 2 },
      { shot: 'b', at: 1, seconds: 1, energy: 5, peak: 6 },
    ])
  })

  it('一镜一个取样都没有就记 0:它太短,量不出来', () => {
    expect(shotMotion(samples, [{ shot: 'c', at: 10, seconds: 1 }])).toEqual([{ shot: 'c', at: 10, seconds: 1, energy: 0, peak: 0 }])
  })
})

describe('运动能量进报告', () => {
  it('几乎没在动的镜头报 warning;太短的镜头不报;外加一条全片概览', () => {
    const findings = motionFindings([
      { shot: 'still', at: 0, seconds: 4, energy: 0.3, peak: 0.5 },
      { shot: 'moving', at: 4, seconds: 4, energy: 3, peak: 8 },
      { shot: 'short', at: 8, seconds: 1, energy: 0, peak: 0 },
    ])
    const warnings = findings.filter((item) => item.level === 'warning')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]!.message).toContain('镜头 still')
    const info = findings.filter((item) => item.level === 'info')
    expect(info).toHaveLength(1)
    expect(info[0]!.message).toContain('平均帧差 1.65')
  })

  it('阈值可以按片子放宽:慢节奏的片子不该被默认下限追着改', () => {
    const motions = [{ shot: 'slow', at: 0, seconds: 5, energy: 0.6, peak: 2 }]
    expect(motionFindings(motions).some((item) => item.level === 'warning')).toBe(true)
    expect(motionFindings(motions, 0.5).some((item) => item.level === 'warning')).toBe(false)
  })
})

describe('真实成片的运动能量(ffmpeg)', () => {
  /** 前一秒静止、后一秒满屏在动的样片 */
  const sample = (): string => {
    dir = mkdtempSync(join(tmpdir(), 'motionshot-motion-'))
    const out = join(dir, 'sample.mp4')
    const made = spawnSync(ffmpegPath(), [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=1',
      '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=30:d=1',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map', '[v]', '-pix_fmt', 'yuv420p', out,
    ])
    expect(made.status, made.stderr.toString()).toBe(0)
    return out
  }

  it('静止段与运动段的帧差差一个量级', async () => {
    const file = sample()
    const samples = await motionProfile(file)
    expect(samples.length).toBeGreaterThan(4)
    const motions = shotMotion(samples, [
      { shot: 'still', at: 0, seconds: 1 },
      { shot: 'moving', at: 1, seconds: 1 },
    ])
    expect(motions[0]!.energy).toBeLessThan(1)
    expect(motions[1]!.energy).toBeGreaterThan(5)
  }, 60_000)

  it('运动条:几帧拼成一行,文件写得出来', async () => {
    const file = sample()
    const out = join(dir, 'strip.jpg')
    await motionStrip(file, 1, out, { frames: 4, interval: 0.15 })
    expect(existsSync(out)).toBe(true)
  }, 60_000)
})

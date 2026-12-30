import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_REVIEW_LIMITS, SHEET_MAX_EDGE, TRUE_PEAK_CEILING, consistencySheet, contactSheet, ffmpegPath, LOUD_TARGET, measureLoudness, normalizeLoudness, parseDetectLog, parseLoudness, parseLoudnormMeasure, probe, resolveLimits, review, sheetLayout, spanSamples } from './index.js'

const LOUD_LOG = `[Parsed_ebur128_0 @ 0x7f] t: 0.100   TARGET:-23 LUFS    M: -70.0 S: -70.1     I: -70.0 LUFS
[Parsed_ebur128_0 @ 0x7f] t: 2.000   TARGET:-23 LUFS    M: -30.1 S: -28.9     I: -31.5 LUFS
[Parsed_ebur128_0 @ 0x7f] Summary:
  Integrated loudness:
    I:         -31.5 LUFS
    Threshold:   -41.7 LUFS
  True peak:
    Peak:       -12.0 dBFS
`

describe('响度解析', () => {
  it('取结尾汇总的整体响度与真峰值', () => {
    expect(parseLoudness(LOUD_LOG)).toEqual({ integrated: -31.5, truePeak: -12 })
  })
  it('没有汇总时取最后一个读数;没有音轨数据时为 null', () => {
    expect(parseLoudness(LOUD_LOG.split('\n').slice(0, 2).join('\n'))).toEqual({ integrated: -31.5, truePeak: null })
    expect(parseLoudness('x')).toEqual({ integrated: null, truePeak: null })
  })
  it('loudnorm 第一遍的 JSON 汇总:整片参数;量不出或量成 -inf 时为 null', () => {
    const json = `[Parsed_loudnorm_0 @ 0x7f] {
	"input_i" : "-21.34",
	"input_tp" : "-0.21",
	"input_lra" : "0.02",
	"input_thresh" : "-31.66",
	"output_i" : "-14.00",
	"target_offset" : "0.03"
}
[Parsed_loudnorm_0 @ 0x7f] `
    expect(parseLoudnormMeasure(json)).toEqual({ integrated: -21.34, truePeak: -0.21, lra: 0.02, threshold: -31.66 })
    expect(parseLoudnormMeasure('x')).toBeNull()
    expect(parseLoudnormMeasure('{"input_i" : "-inf", "input_tp" : "-inf", "input_lra" : "0.00", "input_thresh" : "-70.00"}')).toBeNull()
  })
})

const LOG = `[blackdetect @ 0x55] black_start:0 black_end:0.5 black_duration:0.5
[blackdetect @ 0x55] black_start:9.25 black_end:-inf black_duration:1.1
[freezedetect @ 0x55] freeze_start: 3.2
[freezedetect @ 0x55] freeze_duration: 4.1
[freezedetect @ 0x55] freeze_end: 7.3
[Parsed_ebur128_0 @ 0x55] Summary:
  I:         -14.3 LUFS
  Peak:       -1.5 dBFS
`

describe('检测日志解析', () => {
  it('响度、真峰值、黑帧、冻结、静音', () => {
    expect(parseDetectLog(LOG)).toEqual({ loudness: -14.3, truePeak: -1.5, blacks: [[0, 0.5], [9.25, 9.25]], freezes: [[3.2, 7.3]], silences: [] })
    const quiet = `[silencedetect @ 0x55] silence_start: 2.5
[silencedetect @ 0x55] silence_end: 6.25 | silence_duration: 3.75
`
    expect(parseDetectLog(quiet).silences).toEqual([[2.5, 6.25]])
  })

  it('响度取结尾汇总,不取音频还没开始的初始读数', () => {
    // 真实日志:逐帧行一路从 -70 爬升,最后才是整片响度
    const running = `[Parsed_ebur128_0 @ 0x7f] t: 0.100   TARGET:-23 LUFS    M: -70.0 S: -70.1     I: -70.0 LUFS       LRA:   0.0 LU
[Parsed_ebur128_0 @ 0x7f] t: 8.499   TARGET:-23 LUFS    M: -37.7 S: -18.5     I: -15.7 LUFS       LRA:   1.7 LU
[Parsed_ebur128_0 @ 0x7f] Summary:
  Integrated loudness:
    I:         -15.7 LUFS
    Threshold:   -26.4 LUFS
  True peak:
    Peak:        -1.2 dBFS
`
    expect(parseDetectLog(running).loudness).toBe(-15.7)
    // 没有汇总(日志被截断)时取最后一帧读数
    expect(parseDetectLog(running.split('\n').slice(0, 3).join('\n')).loudness).toBe(-15.7)
  })

  it('没有音轨时响度为 null', () => {
    expect(parseDetectLog('x').loudness).toBeNull()
  })
})

// 真实 ffmpeg(不需要 Chromium):生成一段声音偏小的成片,归一后落在目标容差里
describe('响度归一(ffmpeg)', () => {
  let dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs = []
  })
  /** 一段成片:黑底画面,声音按 volume 调小;withoutAudio 时是默片 */
  const make = async (volume: string | null): Promise<string> => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-loud-'))
    dirs.push(dir)
    const file = join(dir, 'main.mp4')
    const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x36:d=3', ...(volume ? ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-af', `volume=${volume}`] : []), '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]
    const made = spawnSync(ffmpegPath(), args)
    expect(made.status, made.stderr?.toString()).toBe(0)
    return file
  }

  it('峰值余量不够时用限幅器把峰值压在上限里,响度照样到目标', async () => {
    // 整体偏小、但里面有几下很响的瞬态:线性增益提不上去(峰值会顶破上限)
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-loud-limit-'))
    dirs.push(dir)
    const file = join(dir, 'main.mp4')
    const made = spawnSync(ffmpegPath(), [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=64x36:d=4',
      '-f', 'lavfi', '-i', "aevalsrc='0.14*sin(2*PI*440*t)+if(lt(mod(t,2),0.01),0.65*sin(2*PI*1000*t),0)':d=4:s=48000",
      '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file,
    ])
    expect(made.status, made.stderr?.toString()).toBe(0)
    const before = await measureLoudness(file)
    expect(before.integrated).toBeLessThan(-18)
    expect(before.truePeak).toBeGreaterThan(-3)
    const fix = await normalizeLoudness(file)
    expect(fix.applied).toBe(true)
    expect(fix.limited).toBe(true)
    expect(fix.capped).toBeUndefined()
    expect(fix.after).toBeGreaterThanOrEqual(LOUD_TARGET - 1)
    // 限幅压的是采样峰值,编码后真峰值还会再涨:回执里的真峰值必须真的守住上限,limited 才算数
    expect(fix.truePeakAfter).toBeLessThanOrEqual(TRUE_PEAK_CEILING)
    const after = await measureLoudness(file)
    expect(after.truePeak).toBeLessThanOrEqual(TRUE_PEAK_CEILING)
  })

  it('峰值余量差超过限幅能补的范围时,用动态响度归一把整体提到目标(m600 的情形)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-loud-dynamic-'))
    dirs.push(dir)
    const file = join(dir, 'main.mp4')
    // m600 首跑的实测形状:整体 -21.1 LUFS、真峰值顶住上限(峰均差 20 dB),线性增益没有余量,
    // 7 dB 的差距超过限幅能补的 6 dB——原先只回一句 capped,成片差 7 dB 交付,等于归一没生效
    const made = spawnSync(ffmpegPath(), [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=64x36:d=60',
      '-f', 'lavfi', '-i', "aevalsrc='0.13*sin(2*PI*440*t)+if(lt(mod(t+3,10),0.004),0.85*sin(2*PI*3000*t),0)':d=60:s=48000",
      '-t', '60', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file,
    ])
    expect(made.status, made.stderr?.toString()).toBe(0)
    const before = await measureLoudness(file)
    expect(before.integrated).toBeLessThan(-20)
    // 峰均差超过 19 dB:差距超过限幅能补的 6 dB,才轮得到动态归一
    expect(before.truePeak! - before.integrated!).toBeGreaterThan(19)
    const fix = await normalizeLoudness(file)
    expect(fix.applied).toBe(true)
    expect(fix.dynamic).toBe(true)
    expect(fix.capped).toBeUndefined()
    // 到了目标(容差 1 LU),真峰值也守住了上限
    expect(fix.after).toBeGreaterThanOrEqual(LOUD_TARGET - 1)
    expect(fix.truePeakAfter).toBeLessThanOrEqual(TRUE_PEAK_CEILING)
    const after = await measureLoudness(file)
    expect(after.integrated).toBeGreaterThanOrEqual(LOUD_TARGET - 1)
    expect(after.truePeak).toBeLessThanOrEqual(TRUE_PEAK_CEILING)
  }, 120_000)

  it('动态归一也走不通时退回只加线性增益,并把差多少说清楚', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-loud-capped-'))
    dirs.push(dir)
    const file = join(dir, 'main.mp4')
    // 极轻的底噪加一下很响的瞬态,且只给 2 秒:loudnorm 至少要 3 秒音频,量不出整片参数,
    // 动态归一做不了——峰均差超过限幅能补的 6 dB,又没有第二条路,只能线性提一点并提示改法
    const made = spawnSync(ffmpegPath(), [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=64x36:d=2',
      '-f', 'lavfi', '-i', "aevalsrc='0.004*sin(2*PI*440*t)+if(lt(t,0.002),0.92*sin(2*PI*1000*t),0)':d=2:s=48000",
      '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file,
    ])
    expect(made.status, made.stderr?.toString()).toBe(0)
    const before = await measureLoudness(file)
    expect(before.truePeak).toBeGreaterThan(-3)
    const fix = await normalizeLoudness(file)
    expect(fix.applied).toBe(true)
    expect(fix.dynamic).toBeUndefined()
    expect(fix.capped).toBe(true)
    expect(fix.reason).toContain('旁白')
    expect(fix.reason).toContain('配乐或音效')
    expect(fix.reason).toContain('重新渲染')
  })

  it('偏小的成片被线性提到 -14 LUFS,画面不动,目录里不留临时文件', async () => {
    const file = await make('-25dB')
    const fix = await normalizeLoudness(file)
    expect(fix.applied).toBe(true)
    expect(fix.before).toBeLessThan(-20)
    expect(fix.after).toBeGreaterThanOrEqual(LOUD_TARGET - 0.5)
    expect(fix.after).toBeLessThanOrEqual(LOUD_TARGET + 0.5)
    expect((await probe(file)).streams.video?.width).toBe(64)
    expect(readdirSync(join(file, '..')).filter((name) => name.includes('loudnorm'))).toEqual([])
    // 归一后体检不再报响度
    expect((await review(file)).findings.map((finding) => finding.message).join('\n')).not.toContain('响度')
    // 已经在目标上:不再动
    expect((await normalizeLoudness(file))).toMatchObject({ applied: false, gainDb: 0 })
  })

  it('没有音轨的成片原样不动', async () => {
    expect(await normalizeLoudness(await make(null))).toMatchObject({ applied: false, reason: '没有音轨或测不出响度' })
  })
})

// 真实 ffmpeg:近黑底上有一小块亮色不算黑帧,真正全黑的那一段照样报
describe('黑帧判定(ffmpeg)', () => {
  let dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs = []
  })

  it('近黑底上的亮字不算黑帧;真正全黑的那一段照样报', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-black-'))
    dirs.push(dir)
    const file = join(dir, 'main.mp4')
    // 整段近黑底,前 1 秒全黑,之后画一块很小的白块(不到画面 2%,blackdetect 会把整段判成黑帧)
    const made = spawnSync(ffmpegPath(), [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0x090604:s=320x180:d=4',
      '-vf', "drawbox=x=20:y=20:w=40:h=20:color=white@1:t=fill:enable='gte(t,1)'",
      '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file,
    ])
    expect(made.status, made.stderr?.toString()).toBe(0)
    const report = await review(file)
    const blacks = report.findings.filter((finding) => finding.message.includes('是黑帧'))
    expect(blacks).toHaveLength(1)
    // 只报真正全黑的前一秒(按 0.25 秒一格对齐),后面有亮块的那三秒不再算黑帧
    const [from, until] = /([\d.]+)–([\d.]+)s 是黑帧/.exec(blacks[0]!.message)!.slice(1).map(Number)
    expect(from).toBeLessThan(0.3)
    expect(until).toBeGreaterThan(0.7)
    expect(until).toBeLessThan(1.3)
  })
})

const sample = process.env.MOTIONSHOT_NET === '1' ? process.env.MOTIONSHOT_REVIEW_SAMPLE : undefined

describe.skipIf(!sample)('真实成片体检', () => {
  it('探测并审查', async () => {
    const report = await review(sample!)
    expect(report.duration).toBeGreaterThan(0)
    expect(report.findings.length).toBeGreaterThan(0)
    const sheet = await contactSheet(sample!)
    expect(sheet.endsWith('sheet.png')).toBe(true)
    expect((await probe(sample!)).streams.video?.width).toBeGreaterThan(0)
  })
})

describe('体检阈值', () => {
  it('缺省值与合并:只认有限数字', () => {
    expect(resolveLimits()).toEqual(DEFAULT_REVIEW_LIMITS)
    expect(resolveLimits({ freezeMinSeconds: 5, blackMinSeconds: Number.NaN })).toMatchObject({
      freezeMinSeconds: 5,
      blackMinSeconds: DEFAULT_REVIEW_LIMITS.blackMinSeconds,
    })
  })
})

describe('联系表排布', () => {
  it('固定每行 6 格:帧数除不尽 2–6 时不再退化成单列', () => {
    // 301 秒的片子:早先按「能整除帧数的最大列数」选列,1 能整除任何数,于是拼出 320×54180 的竖条
    const layout = sheetLayout(301, 1)
    expect(layout.columns).toBe(6)
    expect(layout.rows).toBeGreaterThan(1)
  })

  it('短片保持每秒一帧,格子不够一行时列数跟着少', () => {
    expect(sheetLayout(15, 1)).toMatchObject({ step: 1, columns: 6, rows: 3, frames: 15 })
    expect(sheetLayout(3, 1)).toMatchObject({ step: 1, columns: 3, rows: 1, frames: 3 })
  })

  it('片子太长时加大抽帧间隔,长边不超过上限,也不多出被挤掉的格子', () => {
    for (const [seconds, aspect] of [[301, 16 / 9], [1800, 16 / 9], [60, 9 / 16]] as Array<[number, number]>) {
      const layout = sheetLayout(seconds, 1, aspect)
      const cellHeight = Math.round(320 / aspect / 2) * 2
      expect(layout.columns).toBe(6)
      expect(layout.rows * cellHeight).toBeLessThanOrEqual(SHEET_MAX_EDGE)
      expect(layout.step).toBeGreaterThan(1)
      expect(Math.ceil(seconds / layout.step)).toBeLessThanOrEqual(layout.frames)
    }
  })

  it('时长读不出来时也给出能用的排布', () => {
    expect(sheetLayout(Number.NaN, 1)).toMatchObject({ columns: 1, rows: 1, frames: 1 })
  })
})

describe('跨段一致性抽查', () => {
  it('每段均匀取样并避开首尾;段数多到放不下时减少每段的帧数', () => {
    const spans = [
      { id: 'p-01', from: 0, until: 120 },
      { id: 'p-02', from: 120, until: 300 },
    ]
    const samples = spanSamples(spans, 300, 3)
    expect(samples.map((sample) => sample.id)).toEqual(['p-01', 'p-01', 'p-01', 'p-02', 'p-02', 'p-02'])
    // 落在段内 10%–90% 之间:段首尾常是转场与片头片尾,不代表这一段的常态
    expect(samples[0]!.at).toBeGreaterThan(12)
    expect(samples[2]!.at).toBeLessThan(108)
    expect(samples[3]!.at).toBeGreaterThan(138)
    expect(samples[5]!.at).toBeLessThan(282)
    // 一屏放不下:每段只取 1 帧
    expect(spanSamples(spans, 300, 3, 2).map((sample) => sample.id)).toEqual(['p-01', 'p-02'])
    // 整段都在片长之外:不取
    expect(spanSamples([{ id: 'x', from: 400, until: 500 }], 300)).toEqual([])
  })

  it('按段顺序拼成一张图,中间帧的临时目录不留(真实 ffmpeg)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-consistency-test-'))
    try {
      const file = join(dir, 'main.mp4')
      const made = spawnSync(ffmpegPath(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=12', '-pix_fmt', 'yuv420p', file])
      expect(made.status, made.stderr?.toString()).toBe(0)
      const out = join(dir, 'consistency.png')
      const sheet = await consistencySheet(file, [{ id: 'p-01', from: 0, until: 6 }, { id: 'p-02', from: 6, until: 12 }], { per: 2, out })
      expect(sheet.image).toBe(out)
      expect(sheet.samples.map((sample) => sample.id)).toEqual(['p-01', 'p-01', 'p-02', 'p-02'])
      expect(sheet.columns).toBe(4)
      expect(sheet.rows).toBe(1)
      expect(existsSync(out)).toBe(true)
      expect(readdirSync(dir).sort()).toEqual(['consistency.png', 'main.mp4'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

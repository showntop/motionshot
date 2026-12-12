import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReviewReport } from '@motionshot/review'
import { ScriptedLLM } from './llm.js'
import { critiqueFilm, parseCritique } from './reviewer.js'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

const report: ReviewReport = {
  duration: 30,
  streams: {},
  loudness: -14,
  truePeak: -3,
  blacks: [],
  freezes: [],
  silences: [],
  findings: [{ level: 'info', message: '时长 30.00s,1920×1080,30fps' }],
}

describe('审片回复解析', () => {
  it('读出结论与问题;前后多写的话不影响', () => {
    const parsed = parseCritique('好的,我的判断如下:\n{"verdict":"fix","issues":[{"level":"blocker","what":"开头三秒没有钩子","where":"0–3s"},{"level":"nit","what":"字幕略小"}],"summary":"需要改开头"}\n以上。')
    expect(parsed).toMatchObject({ verdict: 'fix', parsed: true, summary: '需要改开头' })
    expect(parsed.issues).toEqual([
      { level: 'blocker', what: '开头三秒没有钩子', where: '0–3s' },
      { level: 'nit', what: '字幕略小' },
    ])
  })

  it('有 blocker 就判 fix,即使它写了 pass', () => {
    expect(parseCritique('{"verdict":"pass","issues":[{"level":"blocker","what":"画面全黑"}],"summary":""}').verdict).toBe('fix')
  })

  it('没有问题就是 pass', () => {
    expect(parseCritique('{"verdict":"pass","issues":[],"summary":"可以交付"}')).toMatchObject({ verdict: 'pass', issues: [], parsed: true })
  })

  it('看不准就弃权:unsure 既不是问题也不是通过,不会被当成 blocker 逼导演返工', () => {
    // 整体弃权
    const whole = parseCritique('{"verdict":"unsure","issues":[],"summary":"联系表分辨率不够,读不出文字"}')
    expect(whole).toMatchObject({ verdict: 'unsure', parsed: true })
    expect(whole.issues).toEqual([])
    // 逐项弃权:这一项看不准,其余照常
    const item = parseCritique('{"verdict":"pass","issues":[{"level":"unsure","what":"看不出切点是否拖沓","where":"12–18s"}],"summary":"其余可以"}')
    expect(item.verdict).toBe('unsure')
    expect(item.issues).toEqual([{ level: 'unsure', what: '看不出切点是否拖沓', where: '12–18s' }])
    // 有真 blocker 时 blocker 优先:不能让弃权盖掉必须修的问题
    const mixed = parseCritique('{"verdict":"unsure","issues":[{"level":"unsure","what":"看不清"},{"level":"blocker","what":"开头全黑"}],"summary":""}')
    expect(mixed.verdict).toBe('fix')
    // 没写 level 的仍然按 nit 兜底
    expect(parseCritique('{"verdict":"pass","issues":[{"what":"字幕略小"}],"summary":""}').issues[0]!.level).toBe('nit')
  })

  it('读不出来就原样带回,不假装通过', () => {
    const raw = parseCritique('我觉得还行吧')
    expect(raw).toMatchObject({ verdict: 'unknown', parsed: false, issues: [] })
    expect(raw.summary).toContain('还行')
    expect(parseCritique('{"verdict":').parsed).toBe(false)
  })
})

describe('独立审片', () => {
  it('拿到策划、实测与联系表,只发一次请求,不带工具', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-reviewer-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'treatment.md'), '# 策划\n主题:测试')
    const sheet = join(dir, 'sheet.png')
    writeFileSync(sheet, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const llm = new ScriptedLLM([{ role: 'assistant', content: '{"verdict":"pass","issues":[],"summary":"清楚"}' }])
    const critique = await critiqueFilm({ llm, filmDir: dir, report, sheet })
    expect(critique).toMatchObject({ verdict: 'pass', parsed: true, summary: '清楚' })
    const request = llm.requests[0]!
    expect(request.tools).toEqual([])
    expect(request.messages[0]!.role).toBe('system')
    const content = request.messages[1]!.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
    expect(content[0]!.text).toContain('主题:测试')
    expect(content[0]!.text).toContain('30.00 秒')
    expect(content[1]!.image_url!.url.startsWith('data:image/png;base64,')).toBe(true)
  })

  it('没有联系表也能审,只是不看图', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'motionshot-reviewer-'))
    dirs.push(dir)
    const llm = new ScriptedLLM([{ role: 'assistant', content: 'not json' }])
    const critique = await critiqueFilm({ llm, filmDir: dir, report, sheet: join(dir, 'missing.png') })
    expect(critique.parsed).toBe(false)
    const content = llm.requests[0]!.messages[1]!.content as Array<{ type: string }>
    expect(content).toHaveLength(1)
  })
})

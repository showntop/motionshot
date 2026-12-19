// 工作台 UI 冒烟:只覆盖黄金路径(首页 → 开片 → 发一句 → 看到回复 → 刷新还在)。
// 默认跳过,避免每次离线测试都起浏览器;本地用 MOTIONSHOT_UI=1 pnpm smoke:ui 跑。
// 浏览器优先用 MOTIONSHOT_CHROME / 系统 Chrome / 本机 ms-playwright 缓存;都没有就跳过。
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { chromium, type Browser } from 'playwright-core'
import { ScriptedLLM, type LLMMessage } from '@motionshot/agent'
import { createCapabilities } from '@motionshot/capabilities'
import { libraryRoot, writeFilmMeta } from '@motionshot/protocol'
import { startStudioServer } from './server.js'

const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch

/** 找一个能启动的 Chrome/Chromium:显式指定优先,其次系统,最后 ms-playwright 缓存里最新的 */
function chromePath(): string | null {
  const given = process.env.MOTIONSHOT_CHROME?.trim()
  if (given && existsSync(given)) return given
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (existsSync(candidate)) return candidate
  }
  const cache = join(homedir(), '.cache', 'ms-playwright')
  if (!existsSync(cache)) return null
  const versions = readdirSync(cache)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
  for (const version of versions) {
    for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
      const path = join(cache, version, rel)
      if (existsSync(path)) return path
    }
  }
  return null
}

const executablePath = chromePath()
const enabled = process.env.MOTIONSHOT_UI === '1' && Boolean(executablePath)

const final = (text: string): LLMMessage => ({ role: 'assistant', content: text })

let browser: Browser | null = null
let studio: Awaited<ReturnType<typeof startStudioServer>> | null = null
let root = ''

afterEach(async () => {
  await browser?.close()
  browser = null
  await studio?.close()
  studio = null
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

describe.skipIf(!enabled)('工作台 UI 冒烟', () => {
  it('首页开一部片子、发一句话、看到回复,刷新后还在,撤销一轮', async () => {
    root = mkdtempSync(join(tmpdir(), 'motionshot-ui-'))
    studio = await startStudioServer({
      rootDir: root,
      port: 0,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      llm: new ScriptedLLM([final('好,这一部就做小猫。')]),
    })
    browser = await chromium.launch({ headless: true, executablePath: executablePath! })
    const page = await browser.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))

    const library = page.waitForResponse((response) => response.url().includes('/api/library') && response.ok())
    await page.goto(studio.url, { waitUntil: 'domcontentloaded' })
    await library
    await page.waitForSelector('#homeTitle', { state: 'visible' })
    expect(await page.textContent('#homeTitle')).toContain('今天想做一支什么片子')

    // 首页直接说一句话:前端会建工作区、开片子、把这句话发给 agent
    await page.fill('#homeAsk', '做一支关于猫的短片')
    await page.click('#homeSend')
    await page.waitForSelector('#msgs .m-agent .md', { timeout: 20_000 })
    expect(await page.textContent('#msgs')).toContain('做一支关于猫的短片')
    expect(await page.textContent('#msgs')).toContain('好,这一部就做小猫')
    // 第一句话去掉指挥语后就是占位片名
    await page.waitForSelector('#wsFilmTitle:has-text("关于猫")', { timeout: 10_000 })
    // 这一轮的用量接在对话里那一轮的最后:收尾前发出用量,界面跟着对话显示(脚本模型不回 usage,所以都是 0)
    await page.waitForSelector('#msgs .m-usage', { state: 'visible', timeout: 10_000 })
    expect(await page.textContent('#msgs .m-usage')).toContain('本轮 输入 0')

    // 刷新:选择与对话都从磁盘/本地选择恢复,不重新开片
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#msgs .m-user', { timeout: 20_000 })
    expect(await page.textContent('#msgs')).toContain('做一支关于猫的短片')
    expect(await page.textContent('#wsFilmTitle')).toContain('关于猫')
    // 用量跟着状态接口回来,刷新后还在
    await page.waitForSelector('#msgs .m-usage', { state: 'visible', timeout: 10_000 })
    expect(await page.textContent('#msgs .m-usage')).toContain('本轮 输入 0')

    // 撤销这一轮:确认条出现在输入框上方,确认后对话回到开工前
    await page.waitForSelector('#chipUndo', { state: 'visible' })
    await page.click('#chipUndo')
    await page.waitForSelector('#undoYes', { state: 'visible' })
    await page.click('#undoYes')
    await page.waitForSelector('#msgs .m-user', { state: 'detached', timeout: 10_000 })
    expect(pageErrors).toEqual([])
  }, 60_000)

  it('模型请求失败:错误作为一条消息留在对话里,刷新后还在', async () => {
    root = mkdtempSync(join(tmpdir(), 'motionshot-ui-'))
    studio = await startStudioServer({
      rootDir: root,
      port: 0,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      // 没有可回的响应:第一请求就抛错,走的是这一轮真出事时的那条路
      llm: new ScriptedLLM([]),
    })
    browser = await chromium.launch({ headless: true, executablePath: executablePath! })
    const page = await browser.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))

    const library = page.waitForResponse((response) => response.url().includes('/api/library') && response.ok())
    await page.goto(studio.url, { waitUntil: 'domcontentloaded' })
    await library
    await page.fill('#homeAsk', '做一支关于猫的短片')
    await page.click('#homeSend')
    // 停下之后不能只剩一句「停止了」:错因要作为对话里的一条留下来
    await page.waitForSelector('#msgs .m-error .errbox', { timeout: 20_000 })
    expect(await page.textContent('#msgs .m-error')).toContain('响应已耗尽')

    // 刷新:这一轮的分片里存着错因,重新打开也看得到;只一条,不重复
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#msgs .m-error .errbox', { timeout: 20_000 })
    expect(await page.textContent('#msgs .m-error')).toContain('响应已耗尽')
    expect(await page.locator('#msgs .m-error').count()).toBe(1)
    expect(pageErrors).toEqual([])
  }, 60_000)

  it('文案页:逐拍编辑、划词批注与快改、插拍编号、带批注发送、确认与按拍过期', async () => {
    root = mkdtempSync(join(tmpdir(), 'motionshot-ui-'))
    studio = await startStudioServer({
      rootDir: root,
      port: 0,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      llm: new ScriptedLLM([
        final('["第一步，把需求拆成镜头。","一句话拆成几个镜头。","先把一句需求拆成镜头。"]'),
        final('已按批注调整文案。'),
        final('旁白已重配并回填时长。'),
      ]),
    })
    const base = `http://127.0.0.1:${studio.url.split(':').pop()}`
    await fetch(`${base}/api/workspaces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'demo', film: true }) })
    const dir = join(libraryRoot(root), 'demo/main')
    writeFilmMeta(dir, { mode: 'script' })
    writeFileSync(
      join(dir, 'script.md'),
      ['# 口径:总长 16 秒', '', '## 01 · 钩子 · 6s', '口播:一句话说清它是什么', '画面:光标自己动', '', '## 02 · 拆解 · 10s', '口播:先看它怎么动，再看它怎么停下来。', '画面:镜头推进', ''].join('\n'),
    )
    browser = await chromium.launch({ headless: true, executablePath: executablePath! })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await page.addInitScript(() => localStorage.setItem('motionshot.selection', JSON.stringify({ workspace: 'demo', film: 'main' })))
    await page.goto(studio.url, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#scriptView:not([hidden]) .sc-beat', { timeout: 20_000 })
    // 默认落在文案页,顶栏高亮也在文案页签
    expect(await page.textContent('#scriptView .sc-top')).toContain('未确认')
    expect(await page.getAttribute('#viewScript', 'class')).toContain('on')
    expect(await page.getAttribute('#viewPreview', 'class') ?? '').not.toContain('on')

    // 改一拍:失焦保存并上锁
    const say01 = page.locator('#scriptView [data-beat="01"] [data-doc-field="say"]')
    await say01.click()
    await say01.press('End')
    await say01.type('。')
    await page.locator('#scriptView [data-beat="02"] [data-doc-field="say"]').click()
    await page.waitForSelector('#scriptView [data-beat="01"] [data-beat-lock]:not([hidden])')
    expect(readFileSync(join(dir, 'script.md'), 'utf8')).toContain('一句话说清它是什么。')

    const select = async (beat: string, from: number, to: number) => {
      const area = page.locator(`#scriptView [data-beat="${beat}"] [data-doc-field="say"]`)
      await area.evaluate(
        (el, range) => {
          const input = el as unknown as { focus: () => void; setSelectionRange: (start: number, end: number) => void }
          input.focus()
          input.setSelectionRange(range.from, range.to)
        },
        { from, to },
      )
      await area.dispatchEvent('mouseup')
    }

    // 划词批注;Esc 收起工具条
    await select('02', 0, 5)
    await page.waitForSelector('#scFloat:not([hidden]) [data-sc-act="note"]')
    await page.keyboard.press('Escape')
    await page.waitForSelector('#scFloat', { state: 'hidden' })
    await select('02', 0, 5)
    await page.click('#scFloat [data-sc-act="note"]')
    await page.fill('#scFloat [data-note-text]', '这句太长，拆开说')
    await page.click('#scFloat [data-sc-act="note-save"]')
    await page.waitForSelector('#scSide [data-note="n1"]')
    expect(await page.textContent('#refRow')).toContain('文案批注')

    // 划词快改:3 个候选,替换后标待核事实
    await select('02', 0, 5)
    await page.click('#scFloat [data-sc-act="quick"]')
    await page.click('#scFloat [data-sc-act="preset"][data-preset="shorter"]')
    await page.waitForSelector('#scFloat .scf-cand')
    expect(await page.locator('#scFloat .scf-cand').count()).toBe(3)
    await page.click('#scFloat .scf-cand[data-index="0"]')
    await page.waitForSelector('#scriptView [data-beat="02"] [data-factcheck-dismiss]')
    expect(await page.inputValue('#scriptView [data-beat="02"] [data-doc-field="say"]')).toContain('第一步，把需求拆成镜头。')

    // 在 02 后插拍自动编号 02a;删掉
    await page.click('#scriptView [data-beat="02"] [data-beat-add]')
    await page.fill('#dialog #nbTitle', '过渡')
    await page.fill('#dialog #nbSec', '2')
    await page.fill('#dialog #nb-say', '过渡一句')
    await page.click('#dialog .btn-dark')
    await page.waitForSelector('#scriptView [data-beat="02a"]')
    expect(await page.locator('#scriptView .sc-beat .sc-num').allTextContents()).toEqual(['01', '02', '02a'])
    await page.click('#scriptView [data-beat="02a"] [data-beat-remove]')
    await page.click('#dialog .btn-danger')
    await page.waitForSelector('#scriptView [data-beat="02a"]', { state: 'detached' })

    // 交给 agent:批注随消息发出,标已发
    await page.click('#scSide [data-notes-send]')
    await page.waitForSelector('#msgs .m-agent:has-text("已按批注调整文案")', { timeout: 20_000 })
    expect(await page.textContent('#msgs')).toContain('【文案批注 · 1 处】')
    expect(await page.textContent('#scSide')).toContain('已发')

    // 确认文案(自动重配旁白);确认后再改一拍只有那一拍过期
    await page.click('#scTop [data-script-confirm]')
    await page.waitForSelector('#scriptView .sc-top .sc-pill.ok', { timeout: 10_000 })
    // 确认后自动把改过的拍交给 agent 重配旁白:等这一轮收尾再改下一拍
    await page.waitForSelector('#msgs .m-agent:has-text("旁白已重配并回填时长")', { timeout: 20_000 })
    const say02 = page.locator('#scriptView [data-beat="02"] [data-doc-field="say"]')
    await say02.click()
    await say02.press('End')
    await say02.type('再看怎么停。')
    await page.locator('#scriptView [data-beat="01"] [data-doc-field="say"]').click()
    await page.waitForSelector('#scriptView .sc-top .sc-pill.warn:has-text("改动了 1 拍")')
    expect(await page.textContent('#scriptView #scBanner')).toContain('02')
    expect(await page.textContent('#scriptView [data-beat="02"] [data-beat-state]')).toBe('已改')
    expect(await page.textContent('#scriptView [data-beat="01"] [data-beat-state]')).toBe('已确认')
    expect(pageErrors).toEqual([])
  }, 90_000)
})

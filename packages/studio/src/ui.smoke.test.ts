// 工作台 UI 冒烟:只覆盖黄金路径(首页 → 开片 → 发一句 → 看到回复 → 刷新还在)。
// 默认跳过,避免每次离线测试都起浏览器;本地用 MOTIONSHOT_UI=1 pnpm smoke:ui 跑。
// 浏览器优先用 MOTIONSHOT_CHROME / 系统 Chrome / 本机 ms-playwright 缓存;都没有就跳过。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { chromium, type Browser } from 'playwright-core'
import { FilmWorkspace, ScriptedLLM, toolCall, type LLMMessage } from '@motionshot/agent'
import { createCapabilities } from '@motionshot/capabilities'
import { libraryRoot, writeFilmMeta } from '@motionshot/protocol'
import { filmRecord, libraryService, openLibraryDatabase } from '@motionshot/store'
import { startStudioServer } from './server.js'

const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch

/** 找一个能启动的 Chrome/Chromium:显式指定优先,其次系统,最后 ms-playwright 缓存里最新的 */
function chromePath(): string | null {
  const given = process.env.MOTIONSHOT_CHROME?.trim()
  if (given && existsSync(given)) return given
  for (const candidate of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]) {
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

/** 往服务端自己的库里给这部片子挂关键帧:确认页按镜头取关键帧(可一镜多张) */
function attachStills(workspace: string, film: string, dir: string, stills: Record<string, string | string[]>): void {
  const libRoot = libraryRoot(root)
  const database = openLibraryDatabase(libRoot)
  try {
    const found = libraryService(libRoot, database.driver).findFilm(workspace, film)
    if (!found) throw new Error(`库里没有这部片子:${workspace}/${film}`)
    const ws = new FilmWorkspace(dir, filmRecord(database.driver, found.film.id))
    for (const [shot, refs] of Object.entries(stills)) {
      const list = Array.isArray(refs) ? refs : [refs]
      if (list.length === 1) ws.attachStill(shot, list[0]!)
      else ws.attachStills(shot, list)
    }
  } finally {
    database.close()
  }
}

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
    expect(await page.textContent('#homeTitle')).toContain('What film do you want today')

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
    expect(await page.textContent('#msgs .m-usage')).toContain('This round: in 0')

    // 刷新:选择与对话都从磁盘/本地选择恢复,不重新开片
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#msgs .m-user', { timeout: 20_000 })
    expect(await page.textContent('#msgs')).toContain('做一支关于猫的短片')
    expect(await page.textContent('#wsFilmTitle')).toContain('关于猫')
    // 用量跟着状态接口回来,刷新后还在
    await page.waitForSelector('#msgs .m-usage', { state: 'visible', timeout: 10_000 })
    expect(await page.textContent('#msgs .m-usage')).toContain('This round: in 0')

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
    expect(await page.textContent('#scriptView .sc-top')).toContain('Not confirmed')
    expect(await page.getAttribute('#viewScript', 'class')).toContain('on')
    expect(await page.getAttribute('#viewPreview', 'class') ?? '').not.toContain('on')
    // 状态说明收进页头:不再有横幅和多余的缺旁白标签;要配旁白的拍写在确认按钮提示里
    expect(await page.locator('#scriptView #scBanner').count()).toBe(0)
    expect(await page.locator('#scriptView .sc-top .sc-voice-note').count()).toBe(0)
    expect(await page.textContent('#scriptView .sc-top [data-script-confirm]')).toContain('Approve & voice')
    expect(await page.getAttribute('#scriptView .sc-top [data-script-confirm]', 'title')).toContain('01, 02')
    await page.click('#scTop [data-preamble-toggle]')
    await page.waitForSelector('#scriptView #scPreamblePop:not([hidden])')
    expect(await page.textContent('#scriptView #scPreamblePop')).toContain('16 秒')
    await page.keyboard.press('Escape')
    await page.waitForSelector('#scriptView #scPreamblePop', { state: 'hidden' })

    // 舞台默认显示第一拍,轨道上每拍一块
    expect(await page.locator('#scriptView #scTracks [data-tl-field="visual"]').evaluateAll((els) => els.map((el) => (el as unknown as { dataset: { tlBeat?: string } }).dataset.tlBeat))).toEqual(['01', '02'])

    const selectBeat = async (beat: string) => {
      await page.click(`#scriptView [data-tl-field="visual"][data-tl-beat="${beat}"]`)
      await page.locator(`#scriptView .sc-stage-beat[data-beat="${beat}"]`).waitFor({ state: 'visible' })
    }
    const openSay = async (beat: string) => {
      const area = page.locator(`#scriptView [data-beat="${beat}"] [data-doc-field="say"]`)
      if (!(await area.isVisible())) await page.click('#scriptView .sc-stage-beat [data-field-view="say"]')
      await area.waitFor({ state: 'visible' })
      return area
    }

    // 改一拍:点文字进入编辑,切拍失焦保存并上锁
    await selectBeat('01')
    const say01 = await openSay('01')
    await say01.click()
    await say01.press('End')
    await say01.type('。')
    await selectBeat('02')
    await selectBeat('01')
    await page.waitForSelector('#scriptView [data-beat="01"] [data-beat-lock]:not([hidden])')
    expect(readFileSync(join(dir, 'script.md'), 'utf8')).toContain('一句话说清它是什么。')

    const select = async (beat: string, from: number, to: number) => {
      await selectBeat(beat)
      const area = await openSay(beat)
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
    await page.waitForSelector('#scAnnots [data-note-chip="n1"]')
    expect(await page.textContent('#refRow')).toContain('Script notes')
    // 轨道上标出这一拍有 1 条批注
    expect(await page.textContent('#scriptView [data-tl-field="visual"][data-tl-beat="02"] .sc-tl-nb')).toContain('1')
    // 批注贴在画面描述下面:默认只占一行小标签,悬停看详细;点高亮批注后浮卡固定并可操作
    expect(await page.locator('#scriptView .sc-stage-beat .sc-annots [data-note-chip="n1"]').count()).toBe(1)
    await page.mouse.click(4, 4)
    await page.waitForSelector('#scAnnots.pinned', { state: 'detached' })
    await page.hover('#scAnnots .sc-note-chip')
    await page.waitForSelector('#scAnnots .sc-note-pop', { state: 'visible' })
    // 悬停浮卡直接带操作按钮,鼠标可以移进去接着点
    await page.hover('#scAnnots .sc-note-pop [data-note-edit]')
    expect(await page.locator('#scAnnots .sc-note-pop').isVisible()).toBe(true)
    await page.mouse.move(4, 4)
    await page.waitForSelector('#scAnnots .sc-note-pop', { state: 'hidden' })
    await page.click('#scriptView .sc-stage-beat [data-note-mark="n1"]')
    await page.waitForSelector('#scAnnots.pinned .sc-note-pop', { state: 'visible' })
    expect(await page.getAttribute('#scAnnots [data-note="n1"]', 'class')).toContain('active')
    expect(await page.getAttribute('#scAnnots [data-note-chip="n1"]', 'class')).toContain('active')
    expect(await page.getAttribute('#scriptView .sc-mark[data-note-mark="n1"]', 'class')).toContain('active')
    // 悬停字段浮出批注/修改按钮;点批注直接打开这一栏的批注面板
    await page.hover('#scriptView [data-beat="02"] [data-sfield="visual"]')
    await page.click('#scriptView [data-beat="02"] [data-field-note="visual"]')
    await page.waitForSelector('#scFloat:not([hidden]) [data-note-text]')
    await page.keyboard.press('Escape')
    await page.waitForSelector('#scFloat', { state: 'hidden' })

    // 划词快改:3 个候选,替换后标待核事实
    await select('02', 0, 5)
    await page.click('#scFloat [data-sc-act="quick"]')
    await page.click('#scFloat [data-sc-act="preset"][data-preset="shorter"]')
    await page.waitForSelector('#scFloat .scf-cand')
    expect(await page.locator('#scFloat .scf-cand').count()).toBe(3)
    await page.click('#scFloat .scf-cand[data-index="0"]')
    await page.waitForSelector('#scriptView [data-beat="02"] [data-factcheck-dismiss]')
    expect(await page.inputValue('#scriptView [data-beat="02"] [data-doc-field="say"]')).toContain('第一步，把需求拆成镜头。')
    expect(await page.textContent('#scriptView .sc-stage-beat [data-field-view="say"]')).toContain('第一步，把需求拆成镜头。')

    // 在 02 后插拍自动编号 02a;删掉
    await page.click('#scriptView [data-beat="02"] [data-beat-add]')
    await page.fill('#dialog #nbTitle', '过渡')
    await page.fill('#dialog #nbSec', '2')
    await page.fill('#dialog #nb-say', '过渡一句')
    await page.click('#dialog .btn-dark')
    await page.waitForSelector('#scriptView [data-tl-beat="02a"]')
    expect(await page.locator('#scriptView #scTracks [data-tl-field="visual"]').evaluateAll((els) => els.map((el) => (el as unknown as { dataset: { tlBeat?: string } }).dataset.tlBeat))).toEqual(['01', '02', '02a'])
    await selectBeat('02a')
    await page.click('#scriptView [data-beat="02a"] [data-beat-remove]')
    await page.click('#dialog .btn-danger')
    await page.locator('#scriptView [data-tl-beat="02a"]').first().waitFor({ state: 'detached' })

    // 交给 agent:批注随聊天消息自动发出,标已发
    await selectBeat('02')
    await page.fill('#draft', '按批注改一版')
    await page.click('#send')
    await page.waitForSelector('#msgs .m-agent:has-text("已按批注调整文案")', { timeout: 20_000 })
    expect(await page.textContent('#msgs')).toContain('【文案批注 · 1 处】')
    expect(await page.textContent('#scAnnots')).toContain('Sent')

    // 确认文案(自动重配旁白);确认后再改一拍只有那一拍过期
    await page.click('#scTop [data-script-confirm]')
    await page.waitForSelector('#scriptView .sc-top .sc-pill.ok', { timeout: 10_000 })
    // 确认后自动把改过的拍交给 agent 重配旁白:等这一轮收尾再改下一拍
    await page.waitForSelector('#msgs .m-agent:has-text("旁白已重配并回填时长")', { timeout: 20_000 })
    await selectBeat('02')
    const say02 = await openSay('02')
    await say02.click()
    await say02.press('End')
    await say02.type('再看怎么停。')
    await selectBeat('01')
    await page.waitForSelector('#scriptView .sc-top .sc-pill.warn:has-text("1 beat changed")')
    expect(await page.getAttribute('#scriptView .sc-top .sc-pill.warn', 'title')).toContain('02')
    await selectBeat('02')
    expect(await page.textContent('#scriptView .sc-stage-beat[data-beat="02"] [data-beat-state]')).toBe('Edited')
    await selectBeat('01')
    expect(await page.textContent('#scriptView .sc-stage-beat[data-beat="01"] [data-beat-state]')).toBe('Approved')
    // 文案已确认后仍可批注:新批注落在这一拍,随下一条消息交给 agent
    await page.hover('#scriptView [data-beat="01"] [data-sfield="visual"]')
    await page.click('#scriptView [data-beat="01"] [data-field-note="visual"]')
    await page.waitForSelector('#scFloat:not([hidden]) [data-note-text]')
    await page.fill('#scFloat [data-note-text]', '确认后再补一条批注')
    await page.click('#scFloat [data-sc-act="note-save"]')
    await page.waitForSelector('#scAnnots [data-note-chip="n2"]')
    expect(await page.textContent('#scriptView .sc-top')).toContain('1 beat changed')
    // 新建片子:上一部的文案、视图与舞台立刻清掉,落到新片子的起手页
    await page.click('.wsfilm.add')
    await page.waitForSelector('#wsFilmTitle:has-text("新片子")', { timeout: 10_000 })
    await page.waitForSelector('#scriptView', { state: 'hidden' })
    expect(await page.locator('#scriptView .sc-beat').count()).toBe(0)
    expect(pageErrors).toEqual([])
  }, 90_000)

  it('分镜与关键帧确认页:逐镜核对、写意见、批准并过期重新确认', async () => {
    root = mkdtempSync(join(tmpdir(), 'motionshot-ui-'))
    studio = await startStudioServer({
      rootDir: root,
      port: 0,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      llm: new ScriptedLLM([
        { role: 'assistant', content: null, tool_calls: [toolCall('a', 'request_approval', { stage: 'look', summary: '分镜与关键帧好了' })] },
        final('分镜已确认,继续做'),
        final('已按意见修改'),
      ]),
    })
    const base = `http://127.0.0.1:${studio.url.split(':').pop()}`
    await fetch(`${base}/api/workspaces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'demo', film: true }) })
    const dir = join(libraryRoot(root), 'demo/main')
    writeFilmMeta(dir, { mode: 'visual' })
    writeFileSync(
      join(dir, 'storyboard.md'),
      ['## 01 · 开场 · 3s', '画面: 黑底出一行字', '短标题字: 开场', '关键帧: 2s 出字', '拍点: 0, 1.5, 3', '', '## 02 · 收尾 · 3s', '画面: 白底收束', '短标题字: 收尾', '关键帧: 1.5s 收束', ''].join('\n'),
    )
    mkdirSync(join(dir, '.state/stills'), { recursive: true })
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    writeFileSync(join(dir, '.state/stills/01.png'), tinyPng)
    writeFileSync(join(dir, '.state/stills/01-b.png'), tinyPng)
    writeFileSync(join(dir, '.state/stills/02.png'), tinyPng)
    attachStills('demo', 'main', dir, { '01': ['.state/stills/01.png', '.state/stills/01-b.png'], '02': '.state/stills/02.png' })
    // 让 agent 挂起一次 look 确认
    const talk = await fetch(`${base}/api/workspaces/demo/films/main/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '请把分镜发来确认' }),
    })
    await talk.text()
    browser = await chromium.launch({ headless: true, executablePath: executablePath! })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await page.addInitScript(() => localStorage.setItem('motionshot.selection', JSON.stringify({ workspace: 'demo', film: 'main' })))
    await page.goto(studio.url, { waitUntil: 'domcontentloaded' })
    // 画面驱动:顶栏只留「关键帧」页签,默认就落在这一页;分镜表从页头的「改分镜」进
    await page.waitForSelector('#lookView:not([hidden]) .lk-stage', { timeout: 20_000 })
    expect(await page.locator('#viewScript').isHidden()).toBe(true)
    expect(await page.textContent('#lookView .lk-top')).toContain('Waiting on you')
    expect(await page.locator('#lookView [data-look-script]').count()).toBe(1)
    await page.waitForSelector('#msgs .lk-ask .lk-ask-row')
    expect(await page.locator('#msgs .lk-ask .lk-ask-row').count()).toBe(2)
    // 确认卡里每镜带关键帧缩略图,能直接看效果;缺关键帧不会误报「已齐」
    expect(await page.locator('#msgs .lk-ask .lk-ask-thumb img').count()).toBe(2)
    expect(await page.textContent('#msgs .lk-ask .lk-ask-meta')).toContain('keyframes ready')
    expect(await page.textContent('#viewReview')).toContain('Keyframes')
    // 有画面时确认卡浮在舞台上:能收起成细栏再展开,不挡画面
    mkdirSync(join(dir, 'shots'), { recursive: true })
    writeFileSync(join(dir, 'shots/01.html'), '<!doctype html><html><body style="background:#111"></body></html>')
    writeFileSync(join(dir, 'shots/02.html'), '<!doctype html><html><body style="background:#222"></body></html>')
    writeFileSync(join(dir, 'film.html'), '<!doctype html><html><body><section id="shots"><iframe at="0" data-shot="01" id="shot-01" src="shots/01.html#t=0,3"></iframe><iframe at="3" data-shot="02" id="shot-02" src="shots/02.html#t=0,3"></iframe></section></body></html>')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#overlay:not([hidden]) .lk-ask .lk-ask-row', { timeout: 20_000 })
    expect(await page.locator('#overlay .lk-ask .lk-ask-thumb img').count()).toBe(2)
    await page.click('#overlay .lk-ask [data-ask-toggle]')
    await page.waitForSelector('#overlay .ask-mini')
    expect(await page.locator('#overlay .lk-ask').count()).toBe(0)
    expect(await page.getAttribute('#overlay', 'class')).toContain('is-collapsed')
    await page.click('#overlay .ask-mini')
    await page.waitForSelector('#overlay .lk-ask .lk-ask-row')
    expect(await page.locator('#overlay .ask-mini').count()).toBe(0)
    // 切到确认页:逐镜审片台,一次看一镜;画面/时间线/浮层让开
    await page.click('#viewReview')
    await page.waitForSelector('#lookView:not([hidden]) .lk-stage')
    expect(await page.locator('#lookView .lk-shot-cell').count()).toBe(2)
    expect(await page.locator('#screen').isHidden()).toBe(true)
    expect(await page.locator('#timeline').isHidden()).toBe(true)
    expect(await page.locator('#overlay').isHidden()).toBe(true)
    const info01 = await page.textContent('#lookView .lk-info')
    expect(info01).toContain('Visual')
    expect(info01).toContain('Title card')
    expect(info01).toContain('Keyframe')
    // 第一镜有两张关键帧:舞台一张 + 下面缩略带;只看关键帧收起文字叠加;宫格展示两张点开看大图
    expect(await page.locator('#lookView .lk-main-shot').count()).toBe(1)
    expect(await page.locator('#lookView .lk-strip-thumb').count()).toBe(2)
    expect(await page.locator('#lookView .lk-stage-head').count()).toBe(1)
    await page.click('#lookView [data-look-only]')
    await page.waitForSelector('#lookView .lk-stage.only')
    expect(await page.locator('#lookView .lk-stage-head').count()).toBe(0)
    expect(await page.locator('#lookView .lk-info').isHidden()).toBe(true)
    await page.click('#lookView [data-look-only]')
    await page.waitForSelector('#lookView .lk-stage:not(.only) .lk-stage-head')
    await page.click('#lookView [data-look-grid]')
    await page.waitForSelector('#lookView .lk-grid-stills .lk-grid-cell')
    expect(await page.locator('#lookView .lk-grid-cell').count()).toBe(2)
    await page.click('#lookView [data-look-grid]')
    await page.waitForSelector('#lookView .lk-main-shot')
    await page.click('#lookView [data-look-still="1"]')
    await page.waitForSelector('#lookView .lk-strip-thumb.on[data-look-still="1"]')
    expect(await page.textContent('#lookView .lk-stage-head')).toContain('Keyframe 2/2')
    // 切到第 02 镜写意见后直接批准并继续:记录绑定的文档与关键帧
    await page.click('#lookView .lk-shot-cell[data-look-beat="02"]')
    await page.waitForSelector('#lookView .lk-stage-head:has-text("收尾")')
    expect(await page.textContent('#lookView #lkBarHint')).toContain('Review shots and keyframes')
    // 修改意见输入框默认收起,右下角按钮常驻;点开写意见并确认后才记下
    expect(await page.locator('#lookView .lk-opinion-pop').isHidden()).toBe(true)
    await page.click('#lookView [data-look-opinion-toggle]')
    await page.waitForSelector('#lookView .lk-opinion-pop:not([hidden]) [data-look-opinion="02"]')
    await page.fill('#lookView [data-look-opinion="02"]', '短标题字改成收尾(改)')
    await page.click('#lookView [data-look-opinion-confirm]')
    await page.waitForSelector('#lookView .lk-opinion-pop', { state: 'hidden' })
    expect(await page.getAttribute('#lookView .lk-shot-cell[data-look-beat="02"]', 'class')).toContain('noted')
    expect(await page.getAttribute('#lookView [data-look-opinion-toggle]', 'class')).toContain('has')
    expect(await page.textContent('#lookView .lk-op-cell[data-look-beat="02"]')).toContain('短标题字改成收尾')
    await page.click('#lookView [data-look-approve]')
    await page.waitForSelector('#lookView .lk-top .sc-pill.ok', { timeout: 20_000 })
    await page.waitForSelector('#msgs .m-agent:has-text("分镜已确认,继续做")', { timeout: 20_000 })
    const approved = (await fetch(`${base}/api/workspaces/demo/films/main`).then((res) => res.json())) as Record<string, any>
    expect(approved.pending).toBeNull()
    expect(approved.look).toMatchObject({ approved: true, stale: false })
    // 改一拍分镜:确认过期,确认页标出改过的那一镜
    const beat = approved.script.beats[0]
    await fetch(`${base}/api/workspaces/demo/films/main/script-beat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'save', id: '01', baseHash: beat.hash, fields: { visual: '改成暖色底', screen: '开场', keyframe: '2s 出字' } }),
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#viewReview:not([hidden])', { timeout: 20_000 })
    expect(await page.locator('#viewScript').isHidden()).toBe(true)
    await page.click('#viewReview')
    await page.waitForSelector('#lookView:not([hidden]) .lk-stage')
    expect(await page.textContent('#lookView .lk-top')).toContain('Approved · changed')
    expect(await page.textContent('#lookView .lk-stage-head')).toContain('changed after approval')
    expect(await page.textContent('#lookView .lk-top [data-look-approve]')).toContain('Re-confirm')
    // 字段行可点:跳到分镜表并直接进入这一镜的字段编辑,页头再回关键帧页
    await page.click('#lookView [data-look-edit="visual"]')
    await page.waitForSelector('#scriptView:not([hidden]) .sc-beat', { timeout: 20_000 })
    expect(await page.textContent('#scriptView .sc-top')).toContain('Approved · changed')
    const visualArea = page.locator('#scriptView [data-beat="01"] [data-doc-field="visual"]')
    await visualArea.waitFor({ state: 'visible', timeout: 5_000 })
    expect(await visualArea.evaluate((el) => (el as unknown as { ownerDocument: { activeElement: unknown } }).ownerDocument.activeElement === el)).toBe(true)
    await page.click('#scriptView .sc-top [data-open-look]')
    await page.waitForSelector('#lookView:not([hidden]) .lk-stage')
    // 页头的「改分镜」同样进得去,出来还是回到关键帧页
    await page.click('#lookView [data-look-script]')
    await page.waitForSelector('#scriptView:not([hidden]) .sc-beat')
    await page.click('#scriptView .sc-top [data-open-look]')
    await page.waitForSelector('#lookView:not([hidden]) .lk-stage')
    // 不满意:当前镜点右下角按钮写意见、确认添加,再发给 agent 改
    await page.click('#lookView [data-look-opinion-toggle]')
    await page.fill('#lookView [data-look-opinion="01"]', '画面再亮一点')
    await page.click('#lookView [data-look-opinion-confirm]')
    await page.click('#lookView [data-look-reject]')
    await page.waitForSelector('#msgs .m-agent:has-text("已按意见修改")', { timeout: 20_000 })
    expect(await page.textContent('#msgs')).toContain('Not approved — I want changes')
    expect(await page.textContent('#msgs')).toContain('shot 01')
    expect(await page.textContent('#msgs')).toContain('画面再亮一点')
    expect(pageErrors).toEqual([])
  }, 90_000)
  it('风格库页:侧栏入口、条目与真实预览、草稿定稿、库级对话与刷新恢复', async () => {
    root = mkdtempSync(join(tmpdir(), 'motionshot-ui-'))
    const stylesDir = join(libraryRoot(root), 'styles')
    mkdirSync(join(stylesDir, 'ink-night'), { recursive: true })
    writeFileSync(
      join(stylesDir, 'ink-night/style.json'),
      JSON.stringify({ id: 'ink-night', title: '墨夜', summary: '近黑底、暖白衬线、极慢推近', version: 1, palette: ['#0b0d12', '#e8e2d4', '#d9a05b'], type: { display: 'Noto Serif SC', body: 'Noto Sans SC' }, motion: '极慢推近', keywords: ['暗色', '衬线'] }),
    )
    writeFileSync(join(stylesDir, 'ink-night/guide.md'), '# 墨夜\n近黑底、暖白衬线。\n')
    // 1x1 透明 PNG:真实图片字节,浏览器能解码出非零尺寸
    writeFileSync(join(stylesDir, 'ink-night/preview.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
    writeFileSync(join(stylesDir, 'ink-night/example.html'), '<!doctype html><script>window.film = { duration: 2, ready: Promise.resolve(), frame() {} };</script>')
    // 草稿:只有 example.html,还没有 style.json
    mkdirSync(join(stylesDir, 'wip'), { recursive: true })
    writeFileSync(join(stylesDir, 'wip/example.html'), '<!doctype html><script>window.film = { duration: 2, ready: Promise.resolve(), frame() {} };</script>')

    studio = await startStudioServer({
      rootDir: root,
      port: 0,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      llm: new ScriptedLLM([final('听到你的感觉了:先在右边聊,或者从已有条目开始改。'), final('好,就按这一版定稿。')]),
    })
    browser = await chromium.launch({ headless: true, executablePath: executablePath! })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))

    const library = page.waitForResponse((response) => response.url().includes('/api/library') && response.ok())
    await page.goto(studio.url, { waitUntil: 'domcontentloaded' })
    await library
    // 左侧栏入口打开风格库页:跨工作区,不靠工作区选择
    await page.click('#navStyles')
    await page.waitForSelector('#stylePage:not([hidden]) .stp-item', { timeout: 20_000 })
    expect(await page.getAttribute('#navStyles', 'class')).toContain('on')
    expect(await page.textContent('#wsTitle')).toContain('Styles')
    expect(await page.textContent('#stylePage .stp-list')).toContain('墨夜')
    expect(await page.locator('#stylePage .stp-list .stp-item').count()).toBe(2)
    // 默认选有真实预览的已定稿条目,不拿无预览的草稿占满主角;草稿排在最前并标出「Draft」
    expect(await page.textContent('#stylePage .stp-detail')).toContain('v1')
    expect(await page.textContent('#stylePage .stp-list')).toContain('Draft')
    await page.waitForSelector('#stylePage .stp-info:has-text("Noto Serif SC")')
    await expect.poll(() => page.locator('#stylePage .stp-preview img').evaluate((img) => {
      const el = img as unknown as { complete: boolean; naturalWidth: number }
      return el.complete && el.naturalWidth > 0
    })).toBe(true)
    expect(await page.locator('#stylePage [data-style-finalize]').count()).toBe(0)
    // 「Revise」把一句开头填进对话输入框,接着用户直接补要求
    await page.click('#stylePage [data-style-tweak]')
    expect(await page.inputValue('#draft')).toContain('Revise “墨夜”:')
    expect(await page.locator('#send').isDisabled()).toBe(false)

    // 「Create from scratch」把输入框填成开头;在风格库发一句,回复留在库级对话里
    await page.click('#stylePage .stp-masthead [data-style-start]')
    expect(await page.inputValue('#draft')).toContain('Create a style from scratch:')
    expect(await page.locator('#send').isDisabled()).toBe(false)
    await page.fill('#draft', '我想要暖色、慢推、衬线大字')
    await page.click('#send')
    await page.waitForSelector('#msgs .m-agent:has-text("听到你的感觉了")', { timeout: 20_000 })

    // 草稿条目点「Finalize」:把定稿指令发给 agent,回复紧接在对话里
    await page.click('#stylePage [data-style-pick="wip"]')
    await page.waitForSelector('#stylePage .stp-info [data-style-finalize]')
    await page.click('#stylePage .stp-info [data-style-finalize]')
    await page.waitForSelector('#msgs .m-user:has-text("Finalize")')
    await page.waitForSelector('#msgs .m-agent:has-text("就按这一版定稿")', { timeout: 20_000 })

    // 刷新:选择(库级)与对话都从磁盘恢复,还停在风格库页
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#stylePage:not([hidden]) .stp-item', { timeout: 20_000 })
    await page.waitForSelector('#msgs .m-agent:has-text("就按这一版定稿")', { timeout: 10_000 })
    expect(await page.getAttribute('#navStyles', 'class')).toContain('on')
    // 在风格库页聊天、定稿都不会在库里多出工作区
    const libState = (await (await fetch(`${studio.url}/api/library`)).json()) as { workspaces: unknown[] }
    expect(libState.workspaces).toEqual([])
    expect(pageErrors).toEqual([])
  }, 60_000)
  it('风格库空态:建议快捷项把一句感觉填进对话输入框,可直接开工', async () => {
    root = mkdtempSync(join(tmpdir(), 'motionshot-ui-'))
    studio = await startStudioServer({
      rootDir: root,
      port: 0,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      llm: new ScriptedLLM([]),
    })
    browser = await chromium.launch({ headless: true, executablePath: executablePath! })
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    const library = page.waitForResponse((response) => response.url().includes('/api/library') && response.ok())
    await page.goto(studio.url, { waitUntil: 'domcontentloaded' })
    await library
    await page.click('#navStyles')
    await page.waitForSelector('#stylePage:not([hidden]) .stp-item', { timeout: 20_000 })
    // 还没有自己的风格时先落在现成参考上,不让页面空着;切到「我的」才显示开工画布
    expect(await page.locator('#stylePage [data-style-tab="mine"]').getAttribute('aria-selected')).toBe('false')
    await page.click('#stylePage [data-style-tab="mine"]')
    await page.waitForSelector('#stylePage:not([hidden]) .stp-blank', { timeout: 20_000 })
    expect(await page.locator('#stylePage .stp-list .stp-item').count()).toBe(0)
    expect(await page.locator('#stylePage .stp-sugs button').count()).toBe(3)
    // 说明文字不会把最后两个字挤成孤行:空态说明最多两行,每行至少放得下一半文字
    const blankLines = await page.locator('#stylePage .stp-blank p').evaluate((el) => {
      const range = el.ownerDocument.createRange()
      range.selectNodeContents(el)
      const rects = [...range.getClientRects()].filter((rect) => rect.width > 0)
      return { lines: new Set(rects.map((rect) => Math.round(rect.top))).size, longest: Math.max(...rects.map((rect) => rect.width)) }
    })
    expect(blankLines.lines).toBeLessThanOrEqual(2)
    expect(blankLines.longest).toBeGreaterThan(300)
    await page.click('#stylePage .stp-sugs button:nth-of-type(2)')
    expect(await page.inputValue('#draft')).toContain('Warm Paper Notes')
    // 填完就能直接点发送,按钮不能停在灰色
    expect(await page.locator('#send').isDisabled()).toBe(false)
    await page.click('#stylePage .stp-blank [data-style-start]')
    expect(await page.inputValue('#draft')).toBe('Create a style from scratch: ')
    expect(await page.locator('#send').isDisabled()).toBe(false)
    // 风格库页是库级的:点「素材」不能偷偷建一个未命名工作区
    await page.click('#navAssets')
    await page.waitForTimeout(200)
    const libState = (await (await fetch(`${studio.url}/api/library`)).json()) as { workspaces: unknown[] }
    expect(libState.workspaces).toEqual([])
    expect(pageErrors).toEqual([])
  }, 60_000)
  it('风格库参考目录:内置 8 套与 Lemo 风格包可翻看、可筛选,点开能照着做一套', async () => {
    root = mkdtempSync(join(tmpdir(), 'motionshot-ui-'))
    const lemo = join(root, 'lemo-opuscar')
    mkdirSync(join(lemo, 'styles', 'neon-tubes', 'demo', 'stills'), { recursive: true })
    writeFileSync(join(lemo, 'styles', 'neon-tubes', 'STYLE.md'), '# neon\n`#0b1020` `#ff2e88`')
    writeFileSync(join(lemo, 'styles', 'neon-tubes', 'style.json'), JSON.stringify({ cn: '霓虹管', en: 'Neon Tubes', category_cn: '都市夜景', line_cn: '霓虹下的城市切片。' }))
    writeFileSync(join(lemo, 'styles', 'neon-tubes', 'demo', 'stills', 'styleframe.jpg'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
    studio = await startStudioServer({
      rootDir: root,
      port: 0,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      references: { home: root, lemoLib: lemo },
      llm: new ScriptedLLM([]),
    })
    browser = await chromium.launch({ headless: true, executablePath: executablePath! })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    const library = page.waitForResponse((response) => response.url().includes('/api/library') && response.ok())
    await page.goto(studio.url, { waitUntil: 'domcontentloaded' })
    await library
    await page.click('#navStyles')
    await page.waitForSelector('#stylePage:not([hidden]) .stp-item.stp-ref', { timeout: 20_000 })
    // 默认是内置 8 套,左侧列表每行都有色板画的示意;右侧直接是选中项的完整详情
    expect(await page.locator('#stylePage [data-style-tab="builtin"]').count()).toBe(1)
    expect(await page.locator('#stylePage [data-style-tab="lemo"]').count()).toBe(1)
    expect(await page.locator('#stylePage .stp-list .stp-item').count()).toBe(8)
    expect(await page.textContent('#stylePage .stp-list')).toContain('Dark Keynote')
    expect(await page.locator('#stylePage .stp-list .stp-item .style-frame').count()).toBe(8)
    expect(await page.textContent('#stylePage .stp-detail')).toContain('Built-in style · read-only')
    expect(await page.textContent('#stylePage .stp-detail')).toContain('Dark Keynote')
    // 「Adapt this style」把带参考 id 的开头填进对话输入框
    await page.click('#stylePage [data-style-ref-use="guide:style-keynote"]')
    expect(await page.inputValue('#draft')).toContain('guide:style-keynote')
    expect(await page.locator('#send').isDisabled()).toBe(false)
    // Lemo 风格包:按真实画面展示,能按关键词筛选
    await page.click('#stylePage [data-style-tab="lemo"]')
    await page.waitForSelector('#stylePage .stp-item[data-style-ref-pick="guide:lemo-style-neon-tubes"]')
    expect(await page.locator('#stylePage .stp-list .stp-item').count()).toBe(1)
    expect(await page.textContent('#stylePage .stp-list')).toContain('霓虹管')
    expect(await page.textContent('#stylePage .stp-detail')).toContain('Lemo style pack · read-only · 都市夜景')
    expect(await page.textContent('#stylePage .stp-detail')).toContain('霓虹下的城市切片。')
    await expect.poll(() => page.locator('#stylePage .stp-detail img.sf-photo').evaluate((img) => {
      const el = img as unknown as { complete: boolean; naturalWidth: number }
      return el.complete && el.naturalWidth > 0
    })).toBe(true)
    await page.fill('#styleRefQuery', '夜景')
    expect(await page.locator('#stylePage .stp-list .stp-item').count()).toBe(1)
    expect(await page.textContent('#stylePage .stp-count')).toContain('1 / 1')
    await page.fill('#styleRefQuery', '不存在的风格')
    expect(await page.locator('#stylePage .stp-list .stp-item').count()).toBe(0)
    expect(await page.textContent('#stylePage .stp-main')).toContain('No match')
    await page.fill('#styleRefQuery', '')
    await page.click('#stylePage .stp-item[data-style-ref-pick="guide:lemo-style-neon-tubes"]')
    await page.click('#stylePage [data-style-ref-use="guide:lemo-style-neon-tubes"]')
    expect(await page.inputValue('#draft')).toContain('guide:lemo-style-neon-tubes')
    expect(pageErrors).toEqual([])
  }, 60_000)

  it('设置页全英文渲染:概览、各分类表单、保存与校验错误均无中文界面残留', async () => {
    root = mkdtempSync(join(tmpdir(), 'motionshot-ui-'))
    const envFile = join(root, '.env')
    writeFileSync(envFile, 'KEEP=1\n')
    studio = await startStudioServer({
      rootDir: root,
      port: 0,
      envFile,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      llm: new ScriptedLLM([]),
    })
    browser = await chromium.launch({ headless: true, executablePath: executablePath! })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))

    const library = page.waitForResponse((response) => response.url().includes('/api/library') && response.ok())
    await page.goto(studio.url, { waitUntil: 'domcontentloaded' })
    await library

    await page.click('#navSettings')
    await page.waitForSelector('#settingsPage:not([hidden]) .set-body.is-ready', { timeout: 20_000 })
    const settingsText = await page.textContent('#settingsPage')
    expect(settingsText).toContain('Settings')
    expect(settingsText).toContain('Overview')
    expect(settingsText).toContain('Model')
    expect(settingsText).toContain('Narration')
    expect(settingsText).toContain('Music & SFX')
    expect(settingsText).toContain('Save & apply')
    expect(settingsText).toContain('Up to date')
    expect(settingsText).not.toMatch(/[\u4e00-\u9fff]/)

    // Switch to Model tab and verify English fields + validation error
    await page.click('#settingsPage [data-set-nav="Model"]')
    await page.waitForSelector('#settingsPage [data-set-panel="Model"]:not([hidden])')
    const modelText = await page.textContent('#settingsPage [data-set-panel="Model"]')
    expect(modelText).toContain('Base URL')
    expect(modelText).toContain('API key')
    expect(modelText).toContain('Model name')
    expect(modelText).toContain('Reasoning effort')
    expect(modelText).not.toMatch(/[\u4e00-\u9fff]/)

    await page.fill('#set-MOTIONSHOT_LLM_BASE_URL', 'not-a-url')
    await page.click('#setSave')
    await page.waitForSelector('#setFootNote.is-error', { timeout: 10_000 })
    const errorText = await page.textContent('#setFootNote')
    expect(errorText).toContain('Not saved')
    expect(errorText).toContain('http(s) URL')
    expect(errorText).not.toMatch(/[\u4e00-\u9fff]/)

    await page.click('#setDiscard')
    expect(await page.textContent('#setFootNote')).toContain('Up to date')
    await page.click('#setBack')
    await page.waitForSelector('#settingsPage', { state: 'hidden' })
    expect(pageErrors).toEqual([])
  }, 60_000)

  it('风格库页全英文渲染:顶栏、内置目录与空态均无中文界面残留', async () => {
    root = mkdtempSync(join(tmpdir(), 'motionshot-ui-'))
    studio = await startStudioServer({
      rootDir: root,
      port: 0,
      capabilities: createCapabilities({ env: {}, fetchImpl }),
      llm: new ScriptedLLM([]),
    })
    browser = await chromium.launch({ headless: true, executablePath: executablePath! })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))

    const library = page.waitForResponse((response) => response.url().includes('/api/library') && response.ok())
    await page.goto(studio.url, { waitUntil: 'domcontentloaded' })
    await library

    await page.click('#navStyles')
    await page.waitForSelector('#stylePage:not([hidden]) .stp-item.stp-ref', { timeout: 20_000 })
    const builtinText = await page.textContent('#stylePage')
    expect(builtinText).toContain('Style Library')
    expect(builtinText).toContain('Cross-workspace')
    expect(builtinText).toContain('Create from scratch')
    expect(builtinText).toContain('Built-in')
    expect(builtinText).toContain('Adapt this style')
    expect(builtinText).not.toMatch(/[\u4e00-\u9fff]/)

    await page.click('#stylePage [data-style-tab="mine"]')
    await page.waitForSelector('#stylePage .stp-blank', { timeout: 10_000 })
    const blankText = await page.textContent('#stylePage')
    expect(blankText).toContain('Save the look you love as a reusable style')
    expect(blankText).toContain('Dark Keynote')
    expect(blankText).toContain('Warm Paper Notes')
    expect(blankText).toContain('Cool Data Stream')
    expect(blankText).not.toMatch(/[\u4e00-\u9fff]/)
    expect(pageErrors).toEqual([])
  }, 60_000)
})

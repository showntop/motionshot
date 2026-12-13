// 工作台 UI 冒烟:只覆盖黄金路径(首页 → 开片 → 发一句 → 看到回复 → 刷新还在)。
// 默认跳过,避免每次离线测试都起浏览器;本地用 MOTIONSHOT_UI=1 pnpm smoke:ui 跑。
// 浏览器优先用 MOTIONSHOT_CHROME / 系统 Chrome / 本机 ms-playwright 缓存;都没有就跳过。
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { chromium, type Browser } from 'playwright-core'
import { ScriptedLLM, type LLMMessage } from '@motionshot/agent'
import { createCapabilities } from '@motionshot/capabilities'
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
})

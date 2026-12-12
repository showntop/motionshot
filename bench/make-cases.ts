// 生成 cases/ 下的案例:源文件、字体、音效、示例片与真实封面。
// 用法:pnpm tsx bench/make-cases.ts   (需要联网取 Google Fonts,需要 ffmpeg 与渲染器)
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createCapabilities } from '../packages/capabilities/src/index.js'
import { executeTool } from '../packages/agent/src/tools/index.js'
import { FilmWorkspace } from '../packages/agent/src/film-workspace.js'
import { openDatabase } from '../packages/store/src/database.js'
import { libraryStore } from '../packages/store/src/library-store.js'
import { filmRecord, type LibraryRecord } from '../packages/store/src/record.js'
import { openSqlite } from '../packages/store/src/sqlite.js'
import { buildScore, renderSynth } from '../packages/render/src/audio/index.js'
import { synthSfx } from '../packages/render/src/audio/sfx.js'
import { renderFilmSmart } from '../packages/render/src/partial.js'
import { grabFrame } from '../packages/review/src/inspect.js'

const repo = resolve(import.meta.dirname, '..')
const casesDir = join(repo, 'cases')

/** 把页面里的系统字体栈换成随片带上的 Noto Sans SC,并引上 fonts.css */
function useBundledFont(page: string): string {
  const withLink = page.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<link rel="stylesheet" href="../assets/fonts/fonts.css">')
  const swapped = withLink.replaceAll('system-ui,"PingFang SC","Microsoft YaHei",sans-serif', '"Noto Sans SC",system-ui,sans-serif').replaceAll('px system-ui,sans-serif', 'px "Noto Sans SC",system-ui,sans-serif')
  if (swapped === page) throw new Error('页面里没有找到要替换的字体栈')
  return swapped
}

/** 案例的片子不带状态:工具要的库记录用一份内存里的库兜住 */
function scratchRecord(): LibraryRecord {
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const workspace = library.createWorkspace({ slug: 'cases' })
  return filmRecord(database.driver, library.createFilm({ workspaceId: workspace.id, slug: 'film' }).id)
}

async function bundleFont(filmDir: string, text: string): Promise<void> {
  const workspace = new FilmWorkspace(filmDir, scratchRecord())
  const result = await executeTool('use_font', { family: 'Noto Sans SC', weights: [500, 800], text }, {
    workspace,
    capabilities: createCapabilities({ env: {} }),
    references: { lemoLib: null, filmDir: filmDir },
  })
  if (!result.result.ok) throw new Error(`取字体失败:${String(result.result.error)}`)
}

async function renderCase(id: string, posterAt: number): Promise<void> {
  const filmDir = join(casesDir, id, 'film')
  const rendered = await renderFilmSmart(filmDir, { out: 'main.mp4' })
  if (rendered.code !== 0) throw new Error(`案例 ${id} 渲染失败:\n${rendered.log.slice(-800)}`)
  cpSync(join(filmDir, 'main.mp4'), join(casesDir, id, 'film.mp4'))
  // 案例目录里只留一份示例片;fork 时成片本来就不带
  rmSync(join(filmDir, 'main.mp4'), { force: true })
  await grabFrame(join(casesDir, id, 'film.mp4'), posterAt, join(casesDir, id, 'poster.png'))
}

function writeCase(id: string, info: Record<string, unknown>): void {
  writeFileSync(join(casesDir, id, 'case.json'), `${JSON.stringify({ ...info, poster: 'poster.png', film: 'film.mp4' }, null, 2)}\n`)
}

const BUILD_SH = `#!/bin/sh
# 一键重建:在仓库根目录执行,渲出成片与海报
set -e
cd "$(dirname "$0")"
pnpm render --dir "$PWD"
`

async function main(): Promise<void> {
  // ── 案例一:代码即画面(来自 examples/hello,加上随片字体) ──
  const first = join(casesDir, 'code-is-picture')
  rmSync(first, { recursive: true, force: true })
  mkdirSync(join(first, 'film'), { recursive: true })
  for (const file of ['film.html', 'timeline.js', 'treatment.md']) cpSync(join(repo, 'examples', 'hello', file), join(first, 'film', file))
  mkdirSync(join(first, 'film', 'shots'), { recursive: true })
  for (const shot of ['one.html', 'two.html']) {
    const page = readFileSync(join(repo, 'examples', 'hello', 'shots', shot), 'utf8')
    writeFileSync(join(first, 'film', 'shots', shot), useBundledFont(page))
  }
  writeFileSync(join(first, 'film', 'build.sh'), BUILD_SH)
  await bundleFont(join(first, 'film'), '代码即画面镜头时长全部显式改一镜只重渲0123456789.=st')
  await renderCase('code-is-picture', 2.2)
  writeCase('code-is-picture', {
    title: '代码即画面',
    description: '7.5 秒横屏:一句话标题开场,再用一镜律动画面收尾',
    say: '做一支 8 秒横屏短片,主题是「代码即画面」:暗色科技风,标题浮现,结尾一镜律动画面,不要旁白',
    tags: ['知识', '横屏', '8 秒', '暗色科技'],
    seconds: 7.5,
    orientation: 'landscape',
    platform: '横屏 16:9',
    style: '暗色科技',
    audience: '想用 agent 做短视频的开发者',
  })

  // ── 案例二:片头(手写的页面 + 合成音效) ──
  const second = join(casesDir, 'logo-sting')
  const filmDir = join(second, 'film')
  if (!existsSync(join(filmDir, 'film.html'))) throw new Error('先写好 cases/logo-sting/film 的源文件')
  mkdirSync(join(filmDir, 'assets'), { recursive: true })
  writeFileSync(join(filmDir, 'assets', 'sfx-whoosh.wav'), synthSfx('whoosh'))
  writeFileSync(join(filmDir, 'assets', 'sfx-impact.wav'), synthSfx('impact'))
  // 一层很轻的铺底:让落版之后不是一片死寂
  const bed = renderSynth(buildScore({ mood: 'calm', seconds: 8 }))
  writeFileSync(join(filmDir, 'assets', 'music-calm.wav'), bed)
  writeFileSync(join(filmDir, 'build.sh'), BUILD_SH)
  const page = readFileSync(join(filmDir, 'shots', 'one.html'), 'utf8')
  if (!page.includes('../assets/fonts/fonts.css')) throw new Error('片头页面要引 ../assets/fonts/fonts.css')
  await bundleFont(filmDir, '林一0123456789')
  await renderCase('logo-sting', 4.6)
  writeCase('logo-sting', {
    title: '片头',
    description: '8 秒横屏片头:名字被一道光扫出来,配两声合成音效和一层轻配乐',
    say: '做一支 8 秒横屏片头:黑底,我的名字「林一」被一道光扫过带出来,配短促的音效,不要旁白',
    tags: ['品牌', '横屏', '8 秒', '暗色科技'],
    seconds: 8,
    orientation: 'landscape',
    platform: '横屏 16:9',
    style: '暗色科技',
    audience: '频道观众',
  })
  console.log('案例已生成:', join(casesDir, 'code-is-picture'), join(casesDir, 'logo-sting'))
}

void main()

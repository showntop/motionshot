// @motionshot/cli — doctor:装得上、用得起来先看这里。Node、ffmpeg、模型配置各查一项,再附上 OpenFilm 自己的体检
// (浏览器、硬件编码、网络)。只报"配没配",不打印任何密钥。
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { capabilitySummary, createCapabilities } from '@motionshot/capabilities'
import { audioSources, llmFromEnv, providerBaseUrl, resolveLLMProvider } from '@motionshot/agent'
import { lemoPackInfo } from '@motionshot/guides'
import { libraryRoot } from '@motionshot/protocol'
import { openfilmBin } from '@motionshot/render'
import { ffmpegPath } from '@motionshot/review'

/** OpenFilm 的体检按这个版本把关(它用到的 Node 特性从这里开始才有) */
const MIN_NODE = [22, 18]

interface Check {
  label: string
  text: string
  /** 这一项出了问题:非处理不可 */
  fix?: string
  /** 可选项没配:只是提一句怎么办 */
  hint?: string
}

/** 表格的一列:中文按两个字符宽,数字、字母按一个 */
function pad(text: string, width: number): string {
  const shown = [...text].reduce((size, char) => size + (char.codePointAt(0)! > 0x2e80 ? 2 : 1), 0)
  return text + ' '.repeat(Math.max(0, width - shown))
}

function checkNode(): Check {
  const [major, minor] = process.versions.node.split('.').map(Number)
  const old = major! < MIN_NODE[0]! || (major === MIN_NODE[0] && minor! < MIN_NODE[1]!)
  return {
    label: 'Node',
    text: `${process.version}(${process.execPath})`,
    ...(old ? { fix: `渲染器 OpenFilm 需要 Node ${MIN_NODE.join('.')} 或更新:去 nodejs.org 装新的 LTS` } : {}),
  }
}

function checkFfmpeg(): Check {
  const path = ffmpegPath()
  const run = spawnSync(path, ['-version'], { encoding: 'utf8', timeout: 10_000 })
  const first = run.status === 0 ? (run.stdout ?? '').split('\n')[0]?.trim() : ''
  return {
    label: 'ffmpeg',
    text: first || `找不到可运行的 ffmpeg(${path === 'ffmpeg' ? 'PATH 里没有' : path})`,
    ...(first ? {} : { fix: '装上 ffmpeg 并确保它在 PATH 里;或用环境变量 MOTIONSHOT_FFMPEG 指向可执行文件的绝对路径' }),
  }
}

function checkModel(env: Record<string, string | undefined>): Check[] {
  const llm = llmFromEnv(env)
  const resolved = resolveLLMProvider(env)
  return [
    {
      label: '模型',
      text: resolved ? `已配置:${resolved.model}(${resolved.provider.id === 'default' ? '' : `入口 ${resolved.provider.id} · `}接口 ${providerBaseUrl(resolved.provider)})` : '未配置(只能浏览,不能创作)',
      ...(llm ? {} : { fix: '运行 motionshot studio,在左下角「设置」里填接口地址、密钥与模型名(任意 OpenAI 兼容接口)' }),
    },
    { label: '配置文件', text: existsSync('.env') ? `${process.cwd()}${process.platform === 'win32' ? '\\' : '/'}.env` : '当前目录没有 .env(在工作台「设置」里保存会建一个)' },
  ]
}

function checkCapabilities(env: Record<string, string | undefined>): Check[] {
  const summary = capabilitySummary(createCapabilities({ env, audioSources: audioSources(env) }))
  // 这几项都是可选的:没配只提一句,不算问题
  const line = (part: { available: boolean; reason?: string; provider?: string }, name: string, hint: string): Check => ({
    label: name,
    text: part.available ? `开${part.provider ? ` · ${part.provider}` : ''}` : `没配(${part.reason ?? '未配置'})`,
    ...(part.available ? {} : { hint }),
  })
  const audioReady = summary.audio.providers.filter((source) => source.available).map((source) => source.id)
  return [
    line(summary.tts, '旁白', '不配也能出片,只是没有旁白;或在工作台「设置」里配 OpenAI 兼容的语音接口'),
    {
      label: '配乐 / 音效',
      text: summary.audio.available ? `开 · ${audioReady.join(' / ')}` : `没配(${summary.audio.reason ?? '没有可用来源'})`,
      hint: '缺省用本地采样或代码合成,不需要密钥;外部服务在 .env 里配 MOTIONSHOT_MUSIC_URL',
    },
    line(summary.image, '图片生成', '可选:画面默认全由代码画,不配不影响出片'),
    line(summary.stock, '素材检索', '可选:配 Pexels 密钥后 agent 能搜素材'),
    line(summary.stt, '语音回查', '可选:配 OpenAI 兼容的转写接口后,旁白合成完会回查一遍'),
  ]
}

function checkRoot(root: string): Check {
  const dir = libraryRoot(root)
  return { label: '项目根', text: existsSync(dir) ? dir : `${dir}(还没有,第一次做片时会建)` }
}

/** 外部风格库:装了就说清楚有多少个风格,没装就直说(风格默认不在常驻清单里,不说模型不会去检索) */
function checkStyles(env: Record<string, string | undefined>): Check {
  const pack = lemoPackInfo({ ...(env.LEMO_LIB?.trim() ? { lemoLib: env.LEMO_LIB.trim() } : {}) })
  if (!pack) {
    return {
      label: '风格库',
      text: '只有内置的 8 个风格',
      hint: `装了外部风格包(LEMO_LIB,缺省 ${join(homedir(), 'lemo-opuscar')})就多出它的全部风格与范例`,
    }
  }
  return { label: '风格库', text: `内置 8 个 + 外部 ${pack.styles} 个(${pack.lib})` }
}

/** OpenFilm 自己的体检:原样附上(浏览器、硬件、网络在那边才查得准) */
function openfilmReport(): string | null {
  try {
    const run = spawnSync(process.execPath, [openfilmBin(), 'doctor'], { encoding: 'utf8', timeout: 120_000 })
    return (run.stdout ?? '').trim() || (run.error?.message ?? '(没有输出)')
  } catch (error) {
    return `(跑不起来:${error instanceof Error ? error.message : String(error)})`
  }
}

/** 体检报告。env 是生效中的环境变量(由入口读好 .env 以后给进来);只报"配没配",不打印密钥 */
export function doctor(options: {
  env: Record<string, string | undefined>
  root?: string
  /** OpenFilm 的体检从哪里来(测试里给一个不联网的替身) */
  openfilmReport?: () => string | null
}): { lines: string[]; ok: boolean } {
  const env = options.env
  const checks = [checkNode(), checkFfmpeg(), checkRoot(options.root ?? '.'), ...checkModel(env), ...checkCapabilities(env), checkStyles(env)]
  const lines: string[] = ['Motionshot doctor', '']
  for (const check of checks) lines.push(`${check.fix ? '✗' : check.hint ? '○' : '✓'} ${pad(check.label, 9)}${check.text}`)
  const fixes = checks.flatMap((check) => (check.fix ? [`${check.label}:${check.fix}`] : []))
  if (fixes.length > 0) lines.push('', '要处理:', ...fixes.map((fix) => `  ${fix}`))
  const hints = checks.flatMap((check) => (check.hint ? [`${check.label}:${check.hint}`] : []))
  if (hints.length > 0) lines.push('', '可选(不配也能出片):', ...hints.map((hint) => `  ${hint}`))
  lines.push('', '下面是渲染器 OpenFilm 自己的体检(浏览器、硬件编码、网络):')
  const report = (options.openfilmReport ?? openfilmReport)()
  if (report) lines.push(...report.split('\n'))
  return { lines, ok: fixes.length === 0 }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  // 只在直接运行时执行(不在这段脚本里的调用走 doctor())
  // 与其它命令一致:先读当前目录的 .env(启动前就有的环境变量优先);根目录由 --root 给出
  try {
    process.loadEnvFile()
  } catch {
    // 没有 .env 时继续用进程环境变量
  }
  const asked = process.argv.indexOf('--root')
  const root = asked >= 0 ? process.argv[asked + 1] ?? '.' : '.'
  const report = doctor({ env: process.env, root })
  console.log(report.lines.join('\n'))
  process.exitCode = report.ok ? 0 : 1
}

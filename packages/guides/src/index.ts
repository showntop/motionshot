// @motionshot/guides — 参考注册表:知识(文档)与范例(可读工程)。
//
// 参考没有强制力:不载入也能出片,没有任何校验、门禁或渲染依赖它。
// 四种来源同构,模型不需要知道一份参考来自哪里:
//   builtin      内置的方法与风格指南
//   film         片子自带的指南(.state/guides/*.md)
//   case         我们自己的案例(用本项目的页面契约写的范例工程)
//   pack:lemo    外部风格包(用户自行安装,不随产品分发)
// 读外部范例时附带的契约差异说明由包自己声明(contractNote),提示词里不出现任何厂商名。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

/** 片子自己的状态目录:与 @motionshot/protocol 的 STATE_DIR 同一个名字(本包不依赖 protocol) */
const FILM_STATE_DIR = '.state'

export type ReferenceKind = 'method' | 'style' | 'example-doc' | 'example-src'

export interface Reference {
  /** 稳定 id,如 guide:director、example:lemo-ascii-crt */
  id: string
  kind: ReferenceKind
  title: string
  /** 一句话:检索与展示都用它 */
  description: string
  /** 文档的全文路径(method/style/example-doc),或范例源码的根目录(example-src) */
  path: string
  source: 'builtin' | 'film' | 'case' | 'pack:lemo' | 'style-lib'
  /** 检索关键词:用途、分类、别名 */
  tags?: string[]
  /** 读这份范例时要提醒的契约差异;由包声明 */
  contractNote?: string
  /** 生命周期:先写策划才能读(防照抄) */
  requires?: 'treatment'
  /** 数量大的条目:不带检索词时不列出来,免得淹掉常驻的几篇 */
  hidden?: boolean
}

export interface ReferenceOptions {
  /** 片子目录:读 .state/guides/*.md */
  filmDir?: string
  /** 工作区目录:读沉淀下来的做法(.state/guides/*.md)与画面引擎(assets/engine/<名>/) */
  workspaceDir?: string
  /** 案例目录:每部案例是一个可读的范例工程 */
  casesDir?: string | null
  /** 库级风格库目录(.motionshot/styles);缺省由 workspaceDir 推出 */
  stylesDir?: string | null
  /** 外部风格包 Lemo 的位置;缺省读 LEMO_LIB,再缺省 ~/lemo-opuscar */
  lemoLib?: string | null
  /** 找 Lemo 用的主目录;缺省 os.homedir() */
  home?: string
}

const BUILTIN: Array<{ name: string; kind: 'method' | 'style'; title: string; description: string; tags: string[] }> = [
  { name: 'director', kind: 'method', title: '导演指南', description: '接简报、选风格、策划、文案与分镜、证明画面、节奏、交付', tags: ['流程', '策划'] },
  { name: 'script', kind: 'method', title: '文案指南', description: '文案驱动:script.md 逐拍写法、核对、确认、按拍配旁白与改稿', tags: ['文案', '口播', 'script'] },
  { name: 'storyboard', kind: 'method', title: '分镜表指南', description: '画面驱动:storyboard.md 逐拍写法、拍点、音乐驱动与确认', tags: ['分镜', '画面', 'storyboard', 'MV'] },
  { name: 'technique', kind: 'method', title: '技术指南', description: '页面契约、剪辑单、声音、检查', tags: ['页面', '剪辑单', '技术'] },
  { name: 'audio', kind: 'method', title: '声音', description: '旁白、配乐让路、音效怎么放在一起', tags: ['旁白', '配乐', '音效'] },
  { name: 'pacing', kind: 'method', title: '节奏', description: '镜头多长、什么时候切、转场', tags: ['节奏', '镜头', '转场'] },
  { name: 'subtitle', kind: 'method', title: '字幕', description: '断句、样式、导出', tags: ['字幕', 'srt'] },
  { name: 'style-keynote', kind: 'style', title: '暗色科技发布', description: '深色底、一束焦点光、极慢的运镜;适合发布、概念、要点罗列', tags: ['暗色', '科技', '发布', '产品', '概念'] },
  { name: 'style-paper-notes', kind: 'style', title: '纸面手绘讲解', description: '纸面、线条依次画出、圈注箭头;适合知识讲解、教程、流程', tags: ['手绘', '纸面', '讲解', '教程', '流程'] },
  { name: 'style-blueprint-diagram', kind: 'style', title: '蓝图图解', description: '深蓝底线稿、尺寸标注、克制严谨;适合原理、系统架构、结构', tags: ['蓝图', '线稿', '架构', '原理', '结构'] },
  { name: 'style-chalkboard', kind: 'style', title: '黑板粉笔', description: '粉笔逐笔写出、圈重点、安静专注;适合课程、推导、概念入门', tags: ['黑板', '粉笔', '推导', '课程', '入门'] },
  { name: 'style-printmaking', kind: 'style', title: '版画', description: '套色平涂、刀刻粗线、纸纹底;适合历史、人物、传统工艺', tags: ['版画', '历史', '人物', '传统'] },
  { name: 'style-big-caption', kind: 'style', title: '大字幕口播', description: '竖屏人物位、逐词高亮的大字幕;适合口播、观点、问答', tags: ['口播', '竖屏', '字幕', '观点', '问答'] },
  { name: 'style-numbers', kind: 'style', title: '数字动画', description: '一屏一个大数字、滚动到位;适合数据播报、月报、对比', tags: ['数据', '数字', '图表', '月报', '对比'] },
  { name: 'style-documentary', kind: 'style', title: '暗色纪录片', description: '近黑底、窄光、章节标题卡、极慢推近;适合长纪录、深度讲解', tags: ['纪录片', '长片', '深度', '调查'] },
]

const LEMO_CONTRACT_NOTE =
  '这份范例来自外部包 Lemo-Opuscar:它的页面用 window.render(t) / window.READY / window.DUR,依赖 core/lib.js 等它自己的工具。' +
  '本项目按 window.film = { duration, ready, frame(t) } 实现。只学思路与技术,不抄它的故事、镜头、道具与时间。'

function readJson(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])

function builtinRefs(): Reference[] {
  return BUILTIN.map(({ name, kind, title, description, tags }) => ({
    id: `guide:${name}`,
    kind,
    title,
    description,
    path: resolve(import.meta.dirname, '..', 'guides', `${name}.md`),
    source: 'builtin' as const,
    tags,
  }))
}

function filmRefs(filmDir: string | undefined): Reference[] {
  if (!filmDir) return []
  const dir = join(filmDir, FILM_STATE_DIR, 'guides')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((file) => file.endsWith('.md') && file === file.toLowerCase())
    .sort()
    .map((file) => ({
      id: `guide:film-${file.slice(0, -3)}`,
      kind: 'method' as const,
      title: file.slice(0, -3),
      description: '这部片子自带的指南',
      path: join(dir, file),
      source: 'film' as const,
    }))
}

/** 工作区里沉淀下来的东西:做法(.state/guides/*.md)与画面引擎(assets/engine/<名>/) */
function workspaceRefs(workspaceDir: string | undefined): Reference[] {
  if (!workspaceDir) return []
  const refs: Reference[] = []
  const dir = join(workspaceDir, FILM_STATE_DIR, 'guides')
  if (existsSync(dir)) {
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.md') && name === name.toLowerCase()).sort()) {
      const name = file.slice(0, -3)
      refs.push({
        id: `guide:workspace-${name}`,
        kind: 'method',
        title: `工作区做法:${name}`,
        description: '这个工作区里沉淀下来的做法,新片子可以直接用',
        path: join(dir, file),
        source: 'film',
      })
    }
  }
  const engines = join(workspaceDir, 'assets', 'engine')
  if (existsSync(engines)) {
    for (const name of readdirSync(engines).sort()) {
      const path = join(engines, name)
      try {
        if (!statSync(path).isDirectory()) continue
      } catch {
        continue
      }
      refs.push({
        id: `example:engine-${name}`,
        kind: 'example-src',
        title: `画面引擎:${name}`,
        description: '这个工作区里沉淀下来的画面代码:色板、字体、缓动与绘制原语',
        path,
        source: 'film',
      })
    }
  }
  return refs
}

function caseRefs(casesDir: string | null | undefined): Reference[] {
  if (!casesDir || !existsSync(casesDir)) return []
  return readdirSync(casesDir)
    .filter((id) => existsSync(join(casesDir, id, 'case.json')))
    .sort()
    .flatMap((id) => {
      const meta = readJson(join(casesDir, id, 'case.json'))
      const title = typeof meta?.title === 'string' ? meta.title : id
      const description = typeof meta?.description === 'string' ? meta.description : ''
      const tags = [...strings(meta?.tags), ...(typeof meta?.style === 'string' ? [meta.style] : [])]
      const refs: Reference[] = [{ id: `example:case-${id}`, kind: 'example-src', title: `案例:${title}`, description: description || '我们自己的范例工程', path: join(casesDir, id), source: 'case', tags }]
      const treatment = join(casesDir, id, 'film', 'treatment.md')
      if (existsSync(treatment)) refs.push({ id: `guide:case-${id}`, kind: 'example-doc', title: `案例策划:${title}`, description: description || '这部案例的策划', path: treatment, source: 'case', tags })
      return refs
    })
}

/** 库级风格库目录:显式给了就用,否则由工作区目录推出(<工作区>/../styles) */
export function styleLibDirOf(options: ReferenceOptions = {}): string | null {
  if (options.stylesDir !== undefined) return options.stylesDir
  if (options.workspaceDir) return join(dirname(resolve(options.workspaceDir)), 'styles')
  return null
}

export interface StyleLibEntry {
  id: string
  dir: string
  title: string
  summary: string
  version: number
  palette: string[]
  type: Record<string, string>
  motion: string
  keywords: string[]
  archived: boolean
  /** 还没定稿(没有 style.json,只有草稿文件) */
  draft: boolean
  /** preview.png 是否存在 */
  preview: boolean
  updatedAt: number
  meta: Record<string, unknown> | null
}

/** 读库级风格库里的条目(目录已排序;跳开隐藏目录与不是目录的东西) */
export function styleLibEntries(stylesDir: string | null | undefined): StyleLibEntry[] {
  if (!stylesDir || !existsSync(stylesDir)) return []
  const out: StyleLibEntry[] = []
  for (const id of readdirSync(stylesDir).sort()) {
    if (id.startsWith('.') || !/^[a-z0-9][a-z0-9-]*$/.test(id)) continue
    const dir = join(stylesDir, id)
    let info
    try {
      info = statSync(dir)
    } catch {
      continue
    }
    if (!info.isDirectory()) continue
    const meta = readJson(join(dir, 'style.json'))
    const hasExample = existsSync(join(dir, 'example.html'))
    const preview = existsSync(join(dir, 'preview.png'))
    if (!meta && !hasExample && !preview) continue
    const type: Record<string, string> = {}
    if (meta?.type && typeof meta.type === 'object' && !Array.isArray(meta.type)) {
      for (const [key, value] of Object.entries(meta.type as Record<string, unknown>)) if (typeof value === 'string' && value) type[key] = value
    }
    const archivedRaw = meta?.archived
    const archived = Boolean(archivedRaw && typeof archivedRaw === 'object')
    let updatedAt = 0
    for (const name of ['style.json', 'example.html', 'preview.png', 'guide.md']) {
      const file = join(dir, name)
      if (!existsSync(file)) continue
      try {
        updatedAt = Math.max(updatedAt, statSync(file).mtimeMs)
      } catch {
        // 文件刚被删就按已有时间
      }
    }
    out.push({
      id,
      dir,
      title: (typeof meta?.title === 'string' && meta.title.trim()) || id,
      summary: (typeof meta?.summary === 'string' && meta.summary.trim()) || '',
      version: typeof meta?.version === 'number' && meta.version > 0 ? Math.floor(meta.version) : 0,
      palette: strings(meta?.palette),
      type,
      motion: typeof meta?.motion === 'string' ? meta.motion : '',
      keywords: strings(meta?.keywords),
      archived,
      draft: !meta,
      preview,
      updatedAt: updatedAt || info.mtimeMs,
      meta,
    })
  }
  return out
}

/** 库级风格条目:定稿且没归档的两种身份(说明文档 + 范例工程) */
export function styleLibRefs(options: ReferenceOptions = {}): Reference[] {
  const dir = styleLibDirOf(options)
  if (!dir) return []
  const refs: Reference[] = []
  for (const entry of styleLibEntries(dir)) {
    if (entry.draft || entry.archived) continue
    const tags = entry.keywords.length > 0 ? entry.keywords : undefined
    const guide = join(entry.dir, 'guide.md')
    if (existsSync(guide)) {
      refs.push({
        id: `guide:style-${entry.id}`,
        kind: 'style',
        title: entry.title,
        description: entry.summary || '风格库里的风格:怎么来的、什么时候别用',
        path: guide,
        source: 'style-lib',
        ...(tags ? { tags } : {}),
        hidden: true,
      })
    }
    refs.push({
      id: `example:style-${entry.id}`,
      kind: 'example-src',
      title: `${entry.title}·范例工程`,
      description: '这套风格的色板、字体与绘制代码怎么装',
      path: entry.dir,
      source: 'style-lib',
      ...(tags ? { tags } : {}),
      hidden: true,
    })
  }
  return refs
}

/** 本机风格库里有多少套定稿且没归档的风格;没有就是 null */
export function styleLibInfo(options: ReferenceOptions = {}): { count: number } | null {
  const dir = styleLibDirOf(options)
  if (!dir) return null
  const count = styleLibEntries(dir).filter((entry) => !entry.draft && !entry.archived).length
  return count > 0 ? { count } : null
}

function lemoRefs(lib: string | null): Reference[] {
  if (!lib) return []
  const styles = join(lib, 'styles')
  // 认包的门槛是「有 styles 目录」或「有 AGENTS.md」:早先只认 AGENTS.md,
  // 包里 styles/ 齐全但少了这份说明文件时,整包风格会无声消失。
  if (!existsSync(styles) && !existsSync(join(lib, 'AGENTS.md'))) return []
  const refs: Reference[] = []
  const doc = (id: string, title: string, description: string, file: string): void => {
    const path = join(lib, file)
    if (existsSync(path)) refs.push({ id, kind: 'method', title, description, path, source: 'pack:lemo' })
  }
  doc('guide:lemo-agents', 'Lemo:给 agent 的总说明', '外部包的流程说明', 'AGENTS.md')
  doc('guide:lemo-director', 'Lemo:导演指南', '外部包的导演方法', 'DIRECTOR.md')
  doc('guide:lemo-technique', 'Lemo:技术指南', '外部包的技术规范', 'TECHNIQUE.md')
  doc('guide:lemo-style-index', 'Lemo:全部风格索引', '外部包有哪些风格', join('styles', 'README.md'))
  if (!existsSync(styles)) return refs
  for (const slug of readdirSync(styles).sort()) {
    // 下划线开头的是脚手架(如 _template:占位的 style.json 与模板文案),不是风格,检索到只会浪费上下文
    if (slug.startsWith('_')) continue
    const dir = join(styles, slug)
    let isDir = false
    try {
      isDir = statSync(dir).isDirectory()
    } catch {
      continue
    }
    if (!isDir) continue
    const meta = readJson(join(dir, 'style.json'))
    const title = (typeof meta?.cn === 'string' && meta.cn) || (typeof meta?.en === 'string' && meta.en) || slug
    const english = (typeof meta?.en === 'string' && meta.en) || slug
    const tags = [meta?.category_en, meta?.category_cn, ...strings(meta?.aka), ...strings(meta?.uses)].filter((tag): tag is string => typeof tag === 'string')
    const style = join(dir, 'STYLE.md')
    if (existsSync(style)) refs.push({ id: `guide:lemo-style-${slug}`, kind: 'style', title, description: `Lemo 风格:${english}`, path: style, source: 'pack:lemo', tags, hidden: true })
    const demoDoc = join(dir, 'DEMO.md')
    if (existsSync(demoDoc)) refs.push({ id: `guide:lemo-demo-${slug}`, kind: 'example-doc', title: `${title}·范例讲解`, description: '能力→故事用途 + 情绪弧线', path: demoDoc, source: 'pack:lemo', tags, hidden: true })
    const demoSrc = join(dir, 'demo')
    if (existsSync(demoSrc)) refs.push({ id: `example:lemo-${slug}`, kind: 'example-src', title: `${title}·范例源码`, description: '只读:学技术,不抄故事与镜头', path: demoSrc, source: 'pack:lemo', tags, contractNote: LEMO_CONTRACT_NOTE, requires: 'treatment', hidden: true })
  }
  return refs
}

/** 外部风格包的位置:显式给了就用,否则 LEMO_LIB,再否则 ~/lemo-opuscar */
export function lemoLibOf(options: ReferenceOptions = {}): string | null {
  if (options.lemoLib !== undefined) return options.lemoLib
  return process.env.LEMO_LIB?.trim() || join(options.home ?? homedir(), 'lemo-opuscar')
}

const LEMO_STYLE_ID = /^guide:lemo-style-([a-z0-9][a-z0-9-]*)$/

const LIB_STYLE_ID = /^guide:style-([a-z0-9][a-z0-9-]*)$/

/**
 * 外部风格包里这一版自带的示意画面(成片里的一帧),给风格参考 id 换图。
 * 优先用 demo/stills/styleframe.jpg:封面 poster.jpg 上印着片名与包名,当缩略图会把别人的署名带出去。
 * 只认包内 styles/<slug>/ 且要求 STYLE.md 在位:模型编出来的 id、越界路径一律取不到。
 */
export function lemoStyleFrame(id: string, options: ReferenceOptions = {}): { slug: string; path: string } | null {
  const slug = LEMO_STYLE_ID.exec(String(id ?? '').trim())?.[1]
  if (!slug) return null
  const lib = lemoLibOf(options)
  if (!lib || !existsSync(lib)) return null
  const dir = join(lib, 'styles', slug)
  if (!existsSync(join(dir, 'STYLE.md'))) return null
  for (const file of ['demo/stills/styleframe.jpg', 'demo/stills/styleframe.png', 'poster.jpg', 'poster.png']) {
    const path = resolve(dir, file)
    if (path.startsWith(resolve(dir) + sep) && existsSync(path)) return { slug, path }
  }
  return null
}

/**
 * 风格参考 id 的真实画面:风格库条目优先用自己的 preview.png,外部风格包仍走 lemoStyleFrame。
 * 只认库里真实存在的条目与 preview.png:编出来的 id 与越界路径一律取不到。
 */
export function styleFrame(id: string, options: ReferenceOptions = {}): { slug: string; path: string } | null {
  const value = String(id ?? '').trim()
  const libId = LIB_STYLE_ID.exec(value)?.[1]
  if (libId) {
    const stylesDir = styleLibDirOf(options)
    if (!stylesDir) return null
    const dir = resolve(stylesDir, libId)
    if (!dir.startsWith(resolve(stylesDir) + sep)) return null
    for (const file of ['preview.png', 'preview.jpg', 'preview.jpeg', 'preview.webp']) {
      const path = resolve(dir, file)
      if (path.startsWith(dir + sep) && existsSync(path)) return { slug: libId, path }
    }
    return null
  }
  return lemoStyleFrame(value, options)
}

export interface LemoPackInfo {
  /** 包的位置 */
  lib: string
  /** 包里有多少个能用的风格(有 STYLE.md 的目录,不含脚手架) */
  styles: number
  /** 全部风格索引的参考 id;包里没有索引时为 null */
  indexId: string | null
}

/**
 * 本机有没有装外部风格包、装了多少个风格。
 * 提示词、doctor 与启动横幅都靠它把"装了 99 个风格"说清楚:
 * 风格默认不在常驻清单里(数量太大),不说的话模型不会想到去检索。
 */
export function lemoPackInfo(options: ReferenceOptions = {}): LemoPackInfo | null {
  const lib = lemoLibOf(options)
  if (!lib || !existsSync(lib)) return null
  const styles = join(lib, 'styles')
  if (!existsSync(styles) && !existsSync(join(lib, 'AGENTS.md'))) return null
  let count = 0
  if (existsSync(styles)) {
    for (const slug of readdirSync(styles)) {
      if (slug.startsWith('_')) continue
      try {
        if (statSync(join(styles, slug)).isDirectory() && existsSync(join(styles, slug, 'STYLE.md'))) count++
      } catch {
        // 坏掉的条目不算风格
      }
    }
  }
  return { lib, styles: count, indexId: existsSync(join(styles, 'README.md')) ? 'guide:lemo-style-index' : null }
}

export interface StyleCatalogEntry {
  id: string
  source: 'builtin' | 'lemo'
  title: string
  /** 英文名或别名;和标题一样时不带 */
  subtitle?: string
  summary: string
  palette: string[]
  tags: string[]
  category?: string
  /** 是否有一张可用的真实画面(内置风格没有,前端按色板画示意) */
  frame: boolean
}

/** 从文档里按出现顺序取色值;只认 3~8 位十六进制,去重 */
function hexColors(text: string): string[] {
  const out: string[] = []
  for (const match of text.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
    const color = match[0].toLowerCase()
    if (!out.includes(color)) out.push(color)
  }
  return out
}

/** 内置风格文档的「## 颜色」段:第一段没写具体底色时(如「深色或浅色纯色」),补一个中性深底垫底 */
function builtinPalette(file: string): string[] {
  if (!existsSync(file)) return []
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const section = /(?:^|\n)##\s*颜色\s*\n([\s\S]*?)(?:\n##\s|$)/.exec(text)?.[1] ?? ''
  const colors = hexColors(section)
  const first = section.split(/[;；]/)[0] ?? ''
  if (colors.length && /底/.test(first) && !/#[0-9a-fA-F]{3,8}/.test(first)) colors.unshift('#141412')
  return colors.slice(0, 8)
}

function lemoStylesOf(lib: string | null, options: ReferenceOptions): StyleCatalogEntry[] {
  if (!lib) return []
  const styles = join(lib, 'styles')
  if (!existsSync(styles)) return []
  const out: StyleCatalogEntry[] = []
  for (const slug of readdirSync(styles).sort()) {
    if (slug.startsWith('_')) continue
    const dir = join(styles, slug)
    try {
      if (!statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    const styleFile = join(dir, 'STYLE.md')
    if (!existsSync(styleFile)) continue
    const meta = readJson(join(dir, 'style.json'))
    const cn = typeof meta?.cn === 'string' ? meta.cn.trim() : ''
    const en = typeof meta?.en === 'string' ? meta.en.trim() : ''
    const title = cn || en || slug
    const lineCn = typeof meta?.line_cn === 'string' ? meta.line_cn.trim() : ''
    const line = typeof meta?.line === 'string' ? meta.line.trim() : ''
    const category = (typeof meta?.category_cn === 'string' && meta.category_cn.trim()) || (typeof meta?.category_en === 'string' && meta.category_en.trim()) || ''
    let palette: string[] = []
    try {
      palette = hexColors(readFileSync(styleFile, 'utf8')).slice(0, 6)
    } catch {
      // 读不到文档就当没有色板:还有真实画面可看
    }
    const id = `guide:lemo-style-${slug}`
    out.push({
      id,
      source: 'lemo',
      title,
      ...(en && en !== title ? { subtitle: en } : {}),
      summary: lineCn || line || `Lemo 风格:${en || slug}`,
      palette,
      tags: [...new Set([...strings(meta?.aka), ...strings(meta?.uses)])].slice(0, 5),
      ...(category ? { category } : {}),
      frame: styleFrame(id, options) !== null,
    })
  }
  return out
}

/**
 * 风格库页的「参考风格」:内置的 8 套风格 + 本机 Lemo 风格包里的风格(只读参考)。
 * 列表与真实画面分开给:内置风格没有成片画面,由前端按文档色板画一张示意。
 */
export function styleCatalog(options: ReferenceOptions = {}): StyleCatalogEntry[] {
  const builtin: StyleCatalogEntry[] = BUILTIN
    .filter((item) => item.kind === 'style')
    .map(({ name, title, description, tags }) => ({
      id: `guide:${name}`,
      source: 'builtin',
      title,
      summary: description,
      palette: builtinPalette(resolve(import.meta.dirname, '..', 'guides', `${name}.md`)),
      tags,
      frame: false,
    }))
  return [...builtin, ...lemoStylesOf(lemoLibOf(options), options)]
}

/** 列出可用的参考。不带检索词只给常驻的;带上检索词就按 id、标题、描述、标签匹配 */
export function listReferences(options: ReferenceOptions = {}, query = ''): Reference[] {
  const all = [...builtinRefs(), ...filmRefs(options.filmDir), ...workspaceRefs(options.workspaceDir), ...styleLibRefs(options), ...caseRefs(options.casesDir), ...lemoRefs(lemoLibOf(options))]
  const needle = query.trim().toLowerCase()
  if (!needle) return all.filter((ref) => !ref.hidden)
  return all.filter((ref) => [ref.id, ref.title, ref.description, ...(ref.tags ?? [])].some((text) => text.toLowerCase().includes(needle)))
}

export interface ReferenceRead {
  id: string
  kind: ReferenceKind
  /** 文档全文,或范例里的一个文本文件 */
  text?: string
  /** 范例源码根下的文本文件清单 */
  files?: string[]
  truncated?: boolean
  /** 读外部范例时附带的契约差异说明 */
  note?: string
}

const TEXT_FILE = /\.(html|js|mjs|css|json|md|txt|srt|sh|py|ya?ml)$/
const MAX_FILE_BYTES = 200_000

function listTextFiles(root: string): string[] {
  const out: string[] = []
  const walk = (folder: string, prefix: string): void => {
    for (const name of readdirSync(folder).sort()) {
      if (name.startsWith('.') || name === 'node_modules') continue
      const full = join(folder, name)
      const info = statSync(full)
      if (info.isDirectory()) walk(full, `${prefix}${name}/`)
      // 超限的文件不列:列了也读不了,只会让模型白试一次无效往返
      else if (TEXT_FILE.test(name) && info.size <= MAX_FILE_BYTES) out.push(`${prefix}${name}`)
    }
  }
  if (existsSync(root)) walk(root, '')
  return out
}

/**
 * 读一份参考。文档类给全文;范例源码类不给 file 就列出文本文件,给了 file 就读那一个。
 * 护栏:路径解析后必须落在这份参考的根内、不读隐藏文件、只读文本、不读超大文件。
 */
export function readReference(refs: Reference[], id: string, file?: string, maxChars?: number): ReferenceRead {
  const ref = refs.find((item) => item.id === id)
  if (!ref) throw new Error(`没有这份参考:${id}(不传 ref 调 read_reference 查看)`)
  const cap = typeof maxChars === 'number' && maxChars > 0 ? maxChars : Number.POSITIVE_INFINITY
  const cut = (body: string): Pick<ReferenceRead, 'text' | 'truncated'> => ({ text: body.slice(0, cap), ...(body.length > cap ? { truncated: true } : {}) })
  const note = ref.contractNote ? { note: ref.contractNote } : {}
  if (ref.kind !== 'example-src') {
    if (!existsSync(ref.path)) throw new Error(`这份参考的文件不在了:${ref.path}`)
    return { id, kind: ref.kind, ...cut(readFileSync(ref.path, 'utf8')) }
  }
  const root = resolve(ref.path)
  const wanted = (file ?? '').trim()
  if (!wanted) return { id, kind: ref.kind, files: listTextFiles(root), ...note }
  const target = resolve(root, wanted)
  if (!target.startsWith(root + sep)) throw new Error(`路径落在这份参考之外:${wanted}`)
  if (wanted.split('/').some((part) => part.startsWith('.'))) throw new Error(`不读隐藏文件:${wanted}`)
  if (!TEXT_FILE.test(target)) throw new Error(`只读文本文件,不读二进制:${wanted}`)
  if (!existsSync(target) || !statSync(target).isFile()) throw new Error(`这份参考里没有 ${wanted}(先不带 file 调一次看有哪些文件)`)
  if (statSync(target).size > MAX_FILE_BYTES) throw new Error(`文件太大(${statSync(target).size} 字节),换一个小文件`)
  return { id, kind: ref.kind, ...cut(readFileSync(target, 'utf8')), ...note }
}

// @motionshot/agent — 风格库工具:在库级目录 <库根>/.motionshot/styles/ 里从零做一套可复用的风格。
//
// 条目是自包含目录 <id>/:style.json(结构化字段与版本)、guide.md(怎么来的、什么时候别用)、
// example.html(能单独渲的最小风格板)、preview.png(真实渲染的风格板)、可选 engine/ assets/ refs/ 与 credits.json。
// 这些文件只能由这里的专用工具写:write_style_file 写条目里的代码,save_style 定稿并记版本。
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { createFilm, serializeFilm, STATE_DIR } from '@motionshot/protocol'
import { renderStills, withProjectLock } from '@motionshot/render'
import { writeAtomic } from '../files.js'
import { styleLibEntries } from '@motionshot/guides'
import { referenceTools } from './references.js'
import { done, fail, schema, str, text, type ToolDefinition } from './shared.js'

const STYLE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const STYLE_EXT = /\.(?:html?|css|m?js|json|svg|md|txt)$/i
/** 由 save_style 管理的文件:write_style_file 不能直接改 */
const MANAGED = new Set(['style.json', 'guide.md', 'credits.json', 'preview.png', 'loop.mp4'])
/** 保留目录:历史快照、用户参考图、隐藏状态不进版本快照 */
const RESERVED_TOP = new Set(['history', 'refs'])
const SNAPSHOT_SKIP = new Set(['history', 'refs', '.state', '.openfilm'])

const isHex = (value: string): boolean => /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)
const lines = (value: unknown): string[] =>
  (typeof value === 'string' ? value.split('\n') : Array.isArray(value) ? value : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)

function readJson(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** 条目目录:只认小写字母、数字与连字符的 id,解析后必须落在风格库根内 */
function entryDirOf(root: string, rawId: unknown): { id: string; dir: string } | { error: string } {
  const id = typeof rawId === 'string' ? rawId.trim() : ''
  if (!STYLE_ID.test(id) || id === 'styles') return { error: `风格 id 只能用小写字母、数字与连字符(如 ink-night):${id || '(空)'}` }
  const dir = resolve(root, id)
  if (!dir.startsWith(resolve(root) + sep)) return { error: `路径落在风格库外:${id}` }
  return { id, dir }
}

/** 默认风格板:没有自定义 example.html 时也能真实渲出一张能看的风格板(色板、字体样张、运动示意) */
export function styleBoardPage(style: {
  title: string
  summary: string
  palette: string[]
  type: { display?: string; body?: string; mono?: string }
  motion: string
}): string {
  const bg = style.palette[0] ?? '#0b0d12'
  const ink = style.palette[1] ?? '#e8e2d4'
  const accents = style.palette.slice(2)
  const display = style.type.display || 'serif'
  const body = style.type.body || 'sans-serif'
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>风格板:${escapeHtml(style.title)}</title>
<style>
html,body{margin:0;height:100%;background:${bg};color:${ink};overflow:hidden;font-family:${body}}
#stage{display:block;width:100vw;height:100vh}
</style>
</head>
<body>
<canvas id="stage"></canvas>
<script>
// 风格「${escapeHtml(style.title)}」的风格板:同一个 t 永远同一张图。
// 色板、字体样张、运动示意都在这里;新片子的镜头页照着这套调性写。
var canvas = document.getElementById('stage')
var ctx = canvas.getContext('2d')
var palette = ${JSON.stringify(style.palette)}
var accents = ${JSON.stringify(accents)}
var motion = ${JSON.stringify(style.motion)}
window.film = {
  duration: 4,
  ready: document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve(),
  frame: function (t) {
    var w = canvas.width = Math.max(1, window.innerWidth)
    var h = canvas.height = Math.max(1, window.innerHeight)
    ctx.fillStyle = palette[0] || '#0b0d12'
    ctx.fillRect(0, 0, w, h)
    var m = Math.min(w, h)
    var pad = m * 0.1
    // 色板:从左到右一排色块,强调色随 t 铺开一点
    var swatch = m * 0.11
    for (var i = 0; i < palette.length; i++) {
      ctx.fillStyle = palette[i]
      ctx.fillRect(pad + i * (swatch + 14), pad, swatch, swatch)
    }
    // 标题样张(衬线/大字)
    ctx.fillStyle = palette[1] || '#e8e2d4'
    ctx.font = '700 ' + Math.round(m * 0.13) + 'px "${display.replace(/"/g, '')}", serif'
    ctx.textBaseline = 'top'
    ctx.fillText(${JSON.stringify(style.title)}, pad, pad + swatch + m * 0.06)
    // 正文样张
    ctx.font = Math.round(m * 0.032) + 'px "${body.replace(/"/g, '')}", sans-serif'
    ctx.fillStyle = palette[1] || '#e8e2d4'
    ctx.globalAlpha = 0.78
    ctx.fillText(${JSON.stringify(style.summary)}, pad, pad + swatch + m * 0.13 + m * 0.06)
    ctx.globalAlpha = 1
    // 运动示意:一根缓慢推近的强调色线;推近快慢取 t 的正弦
    var accent = accents[0] || palette[1] || '#ffffff'
    ctx.fillStyle = accent
    var grow = 0.5 + 0.5 * Math.sin((t / 4) * Math.PI * 2)
    ctx.fillRect(pad, h - pad - 10, (w - pad * 2) * (0.35 + 0.55 * grow), 10)
    ctx.font = Math.round(m * 0.024) + 'px "${body.replace(/"/g, '')}", sans-serif'
    ctx.fillStyle = accent
    ctx.fillText(motion, pad, h - pad - 10 - m * 0.05)
  },
}
</script>
</body>
</html>
`
}

function escapeHtml(text: string): string {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)
}

/** 把目录里的文件按硬链接复制一份(跨设备时退回复制文件);跳过历史、参考图与隐藏目录 */
function snapshotTree(source: string, target: string): void {
  if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  const walk = (from: string, to: string, depth: number): void => {
    mkdirSync(to, { recursive: true })
    for (const name of readdirSync(from)) {
      if (depth === 0 && SNAPSHOT_SKIP.has(name)) continue
      const src = join(from, name)
      const dst = join(to, name)
      const info = statSync(src)
      if (info.isDirectory()) walk(src, dst, depth + 1)
      else {
        try {
          linkSync(src, dst)
        } catch {
          copyFileSync(src, dst)
        }
      }
    }
  }
  walk(source, target, 0)
}

/**
 * 真实渲染条目里的页面成静帧:临时在 .state/preview/<id>/ 里搭一个最小工程(空剪辑单 film.html),
 * 把条目内容拷过去再 renderStills;这样不用往条目里放 film.html(否则它会被当成片子/工作区)。
 * 出图拷贝到条目 preview.png(第一帧)与 .state/stills/ 下,回给模型看。
 */
async function renderStyleBoard(
  root: string,
  id: string,
  dir: string,
  options: { src: string; ts: number[]; signal?: AbortSignal },
): Promise<{ preview: string; images: string[] }> {
  const src = options.src.trim() || 'example.html'
  const project = join(root, STATE_DIR, 'preview', id)
  rmSync(project, { recursive: true, force: true })
  mkdirSync(project, { recursive: true })
  cpSync(dir, project, {
    recursive: true,
    filter: (source) => {
      const name = source.split(sep).pop() ?? ''
      if (source === dir) return true
      if (name.startsWith('.') || SNAPSHOT_SKIP.has(name)) return false
      if (MANAGED.has(name)) return false
      return true
    },
  })
  // OpenFilm 只认已有 film.html 的工程:给一份空的剪辑单,只为能出静帧
  writeFileSync(join(project, 'film.html'), serializeFilm(createFilm()))
  const out: string[] = []
  await withProjectLock(project, async () => {
    for (const [index, t] of options.ts.entries()) {
      const { image } = await renderStills(project, { src, ts: [t] }, undefined, options.signal)
      const rendered = resolve(project, image)
      const copy = join(root, STATE_DIR, 'stills', `style-${id}-${index}${extname(image) || '.png'}`)
      mkdirSync(dirname(copy), { recursive: true })
      copyFileSync(rendered, copy)
      out.push(copy)
    }
  })
  const preview = join(dir, 'preview.png')
  // 原子写:替换 inode,历史快照里的旧 preview.png 不受影响
  writeAtomic(preview, readFileSync(out[0]!))
  return { preview, images: out }
}

const styleTools: ToolDefinition[] = [
  {
    name: 'list_styles',
    readOnly: true,
    description: '列出风格库里的条目:id、名字、一句话、版本、关键词、是不是草稿/已归档。做新风格前先看一眼已有哪些;也可以拿已有条目当起点。',
    parameters: schema({ includeArchived: { type: 'boolean', description: '也列出已归档的;缺省不列' } }),
    async run(args, ctx) {
      const entries = styleLibEntries(ctx.workspace.home)
      const shown = args.includeArchived === true ? entries : entries.filter((entry) => !entry.archived)
      return done({
        dir: ctx.workspace.home,
        styles: shown.map((entry) => ({
          id: entry.id,
          title: entry.title,
          summary: entry.summary,
          version: entry.version,
          draft: entry.draft,
          archived: entry.archived,
          ...(entry.keywords.length ? { keywords: entry.keywords } : {}),
          ...(entry.palette.length ? { palette: entry.palette } : {}),
          ...(entry.preview ? { preview: `${entry.id}/preview.png` } : {}),
        })),
        ...(shown.length === 0 ? { note: '风格库还是空的:从一个想法开始,写 example.html 后 render_style_preview 看效果,save_style 定稿。' } : {}),
      })
    },
  },
  {
    name: 'read_style',
    readOnly: true,
    description: '读一个风格条目:style.json(结构化字段与版本记录)、guide.md(怎么来的、什么时候别用)与条目里的文件清单。要照已有风格改或当起点时先读它。',
    parameters: schema({ id: str('风格 id,来自 list_styles') }, ['id']),
    async run(args, ctx) {
      const found = entryDirOf(ctx.workspace.home, args.id)
      if ('error' in found) return fail(found.error)
      const { id, dir } = found
      if (!existsSync(dir)) return fail(`风格库里没有 ${id}(先用 list_styles 看有哪些)`)
      const style = readJson(join(dir, 'style.json'))
      const guidePath = join(dir, 'guide.md')
      const guide = existsSync(guidePath) ? readFileSync(guidePath, 'utf8') : null
      const files: string[] = []
      const walk = (from: string, prefix: string): void => {
        if (files.length >= 200) return
        for (const name of readdirSync(from).sort()) {
          if (name.startsWith('.') || name === 'history' || name === 'refs') continue
          const full = join(from, name)
          const info = statSync(full)
          if (info.isDirectory()) walk(full, `${prefix}${name}/`)
          else if (files.length < 200) files.push(`${prefix}${name}`)
        }
      }
      walk(dir, '')
      return done({ id, style, guide, files })
    },
  },
  {
    name: 'write_style_file',
    description:
      '在某个风格条目里写一个文本文件(整体重写):通常是 <id>/example.html — 一张真实画出来的风格板(色板、字体样张、运动与字幕样式)。路径相对风格库根,如 ink-night/example.html 或 ink-night/engine/kit.js。只能写条目里的 html/css/js/json/svg/md/txt;style.json / guide.md / credits.json / preview.png 由 save_style 管理,history/ 与 refs/ 是保留目录。example.html 必须暴露 window.film = { duration, ready, frame(t) },画面是 t 的确定函数(不读时钟、不用定时器、随机数按 t 播种),只用条目内相对路径,不访问外网。',
    parameters: schema({ file: str('相对风格库根的路径,如 ink-night/example.html'), content: str('全文内容') }, ['file', 'content']),
    async run(args, ctx) {
      const root = ctx.workspace.home
      const asked = text(args, 'file').trim()
      const content = typeof args.content === 'string' ? args.content : ''
      if (!asked) return fail('缺 file:<id>/example.html')
      const parts = asked.split('/').filter(Boolean)
      if (parts.length < 2) return fail('路径要落在某个条目里,如 ink-night/example.html')
      const found = entryDirOf(root, parts[0])
      if ('error' in found) return fail(found.error)
      if (RESERVED_TOP.has(parts[1]!)) return fail(`${parts[1]}/ 是保留目录,不能直接写:参考图与历史快照由工具维护`)
      if (parts.some((part) => part.startsWith('.'))) return fail(`不能写隐藏路径:${asked}`)
      const relInside = parts.slice(1).join('/')
      if (MANAGED.has(relInside)) return fail(`${relInside} 由 save_style 管理,不要手写:把字段交给 save_style`)
      if (!STYLE_EXT.test(relInside)) return fail(`风格条目只收文本文件(html/css/js/json/svg/md/txt):${asked}`)
      if (parts.slice(1).some((part) => !/^[a-z0-9][a-z0-9._-]*$/i.test(part))) return fail(`文件名用小写字母、数字、点、下划线与连字符:${asked}`)
      const target = resolve(found.dir, relInside)
      if (!target.startsWith(found.dir + sep)) return fail(`路径落在条目外:${asked}`)
      // 原子写:替换 inode,旧版本的硬链接快照不会被改到
      writeAtomic(target, content)
      return done({
        file: `${found.id}/${relInside}`,
        bytes: content.length,
        note: relInside === 'example.html' ? '写好了:用 render_style_preview(id=…) 真实渲出来看,不满意就改。' : undefined,
      })
    },
  },
  {
    name: 'render_style_preview',
    description:
      '真实渲染风格条目的风格板成一张图,并写回条目 preview.png:用 render_style_preview(id="ink-night") 看当前效果,改一版再看一版;第一帧会存成条目的预览图。渲染失败会报出确切原因,看页面是不是 window.film 写错或引用了不存在的文件。',
    parameters: schema(
      {
        id: str('风格 id'),
        src: str('要渲的页面,缺省 example.html'),
        ts: { type: 'array', items: { type: 'number' }, description: '时刻(秒)列表;缺省 [1]' },
      },
      ['id'],
    ),
    async run(args, ctx) {
      const found = entryDirOf(ctx.workspace.home, args.id)
      if ('error' in found) return fail(found.error)
      const { id, dir } = found
      if (!existsSync(dir)) return fail(`风格库里没有 ${id}:先用 write_style_file 写 <id>/example.html`)
      const src = typeof args.src === 'string' && args.src.trim() ? args.src.trim() : 'example.html'
      if (!existsSync(resolve(dir, src))) return fail(`条目里没有这个页面:${id}/${src}`)
      const ts = Array.isArray(args.ts) ? (args.ts as unknown[]).map(Number).filter((value) => Number.isFinite(value) && value >= 0) : [1]
      if (ts.length === 0) return fail('ts 至少给一个时刻')
      try {
        const { preview, images } = await renderStyleBoard(ctx.workspace.home, id, dir, { src, ts: ts.slice(0, 4), ...(ctx.signal ? { signal: ctx.signal } : {}) })
        return done(
          { id, src, preview: relative(ctx.workspace.home, preview).split(sep).join('/'), frames: ts.slice(0, 4).length, cached: false },
          images,
        )
      } catch (error) {
        return fail(error)
      }
    },
  },
  {
    name: 'save_style',
    description:
      '定稿一套风格:把风格条目写进风格库并登记。title 与 summary 必填;palette 给底色到强调色的 #rrggbb;type 给标题/正文字体;motion 写镜头运动与节奏;guide 写给人也给 agent 的说明(怎么来的、什么时候别用)。第一次保存建条目(version 1);之后再保存是发新版本:自动把旧版本硬链接快照到 history/<旧版本>/,版本号 +1,revisions 只追加。缺 example.html 会自动生成一张默认风格板;preview.png 不在或比 example.html 旧时会真实渲染一张。落盘后 list_references 立刻检索得到(guide:style-<id> 与 example:style-<id>)。',
    parameters: schema(
      {
        id: str('风格 id(小写字母、数字与连字符);新建缺省按 title 起'),
        title: str('风格名,短'),
        summary: str('一句话说清这套风格:色调、字体、运动'),
        palette: { type: 'array', items: { type: 'string' }, description: '色板:底色、主色、强调色…用 #rrggbb(至少两个)' },
        type: schema({ display: str('标题字体'), body: str('正文字体'), mono: str('等宽字体;可空') }, ['display', 'body']),
        motion: str('镜头运动与节奏'),
        guide: str('给人也给 agent 的说明 markdown:怎么来的、什么时候别用;可空(自动写一段)'),
        keywords: { type: 'array', items: { type: 'string' }, description: '检索关键词:用途、气质、别名' },
        voice: { type: 'object', description: '{ tone?: 语气, pace?: 语速 }' },
        subtitle: { type: 'object', description: '{ style?: 字幕样式 }' },
        sound: { type: 'object', description: '{ music?: 配乐基调, sfx?: 音效偏好 }' },
        fonts: { type: 'array', items: { type: 'object' }, description: '字体清单:[{ family, weights?, files?, license? }]' },
        libs: { type: 'array', items: { type: 'object' }, description: '第三方库清单:[{ name, version?, license }]' },
        credits: { type: 'array', items: { type: 'object' }, description: '第三方依赖与许可:[{ file?, source?, name?, license, author?, url? }]' },
        note: str('这一版的修订说明;可空'),
      },
      ['title', 'summary'],
    ),
    async run(args, ctx) {
      const root = ctx.workspace.home
      const title = text(args, 'title').trim()
      const summary = text(args, 'summary').trim()
      if (!title) return fail('title 不能为空:风格名要让人一眼认出来')
      if (!summary) return fail('summary 不能为空:一句话说清这套风格')
      let id = typeof args.id === 'string' ? args.id.trim() : ''
      if (!id) {
        const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'style'
        id = base
        // 新建时重名就换名,不静默覆盖
        if (existsSync(join(root, id))) {
          let n = 2
          while (existsSync(join(root, `${base}-${n}`))) n++
          id = `${base}-${n}`
        }
      }
      const found = entryDirOf(root, id)
      if ('error' in found) return fail(found.error)
      const { dir } = found
      const existing = readJson(join(dir, 'style.json'))
      const oldVersion = typeof existing?.version === 'number' && existing.version > 0 ? Math.floor(existing.version) : 0
      const version = oldVersion > 0 ? oldVersion + 1 : 1

      const palette = (Array.isArray(args.palette) ? (args.palette as unknown[]).map((item) => String(item).trim()) : []).filter(Boolean)
      if (palette.length < 2) return fail('palette 至少给两个颜色:底色与主色(#rrggbb)')
      const bad = palette.find((color) => !isHex(color))
      if (bad) return fail(`色板里的 ${bad} 不是 #rrggbb`)
      const typeRaw = args.type && typeof args.type === 'object' ? (args.type as Record<string, unknown>) : {}
      const display = typeof typeRaw.display === 'string' ? typeRaw.display.trim() : ''
      const body = typeof typeRaw.body === 'string' ? typeRaw.body.trim() : ''
      const mono = typeof typeRaw.mono === 'string' ? typeRaw.mono.trim() : ''
      if (!display || !body) return fail('type 要有 display(标题字体)与 body(正文字体)')
      const motion = text(args, 'motion').trim()
      if (!motion) return fail('motion 不能为空:镜头运动与节奏是风格的核心')
      const keywords = lines(args.keywords)
      const voice = args.voice && typeof args.voice === 'object' ? (args.voice as Record<string, unknown>) : undefined
      const subtitle = args.subtitle && typeof args.subtitle === 'object' ? (args.subtitle as Record<string, unknown>) : undefined
      const sound = args.sound && typeof args.sound === 'object' ? (args.sound as Record<string, unknown>) : undefined
      const cleanObject = (value: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
        if (!value) return undefined
        const out: Record<string, unknown> = {}
        for (const [key, item] of Object.entries(value)) {
          if (typeof item === 'string' && item.trim()) out[key] = item.trim()
        }
        return Object.keys(out).length > 0 ? out : undefined
      }
      const fonts = Array.isArray(args.fonts) ? (args.fonts as unknown[]).filter((item) => item && typeof item === 'object') : []
      const libs = Array.isArray(args.libs) ? (args.libs as unknown[]).filter((item) => item && typeof item === 'object') : []
      const revisions = Array.isArray(existing?.revisions) ? [...(existing.revisions as unknown[])] : []
      revisions.push({ version, at: new Date().toISOString(), note: typeof args.note === 'string' && args.note.trim() ? args.note.trim() : version === 1 ? '第一版' : `第 ${version} 版` })

      const style: Record<string, unknown> = {
        id,
        title,
        summary,
        version,
        ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
        palette,
        type: { display, body, ...(mono ? { mono } : {}) },
        motion,
        ...(cleanObject(voice) ? { voice: cleanObject(voice) } : {}),
        ...(cleanObject(subtitle) ? { subtitle: cleanObject(subtitle) } : {}),
        ...(cleanObject(sound) ? { sound: cleanObject(sound) } : {}),
        keywords,
        fonts,
        libs,
        revisions,
        archived: null,
      }

      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      if (oldVersion > 0) snapshotTree(dir, join(dir, 'history', String(oldVersion)))

      // 缺 example.html 就写一份默认风格板;它自己能单独渲
      const example = join(dir, 'example.html')
      if (!existsSync(example)) writeAtomic(example, styleBoardPage({ title, summary, palette, type: { display, body, ...(mono ? { mono } : {}) }, motion }))

      // guide.md:给了就写;没有就给一份能用的说明
      const guide = typeof args.guide === 'string' ? args.guide.trim() : ''
      const guidePath = join(dir, 'guide.md')
      if (guide) writeAtomic(guidePath, guide.endsWith('\n') ? guide : `${guide}\n`)
      else if (!existsSync(guidePath)) {
        writeAtomic(
          guidePath,
          `# 风格:${title}\n\n${summary}\n\n## 什么时候用\n按这套调性做片:${keywords.length ? keywords.join('、') : title}。\n\n## 什么时候别用\n题材与这套气质明显冲突时别硬套;条目是参考不是模板,新片子可以只沿用配色与字体。\n\n## 色板\n${palette.map((color) => `- ${color}`).join('\n')}\n\n## 字体\n- 标题:${display}\n- 正文:${body}${mono ? `\n- 等宽:${mono}` : ''}\n\n## 运动\n${motion}\n`,
        )
      }

      // credits.json:许可跟着条目走
      const creditsPath = join(dir, 'credits.json')
      if (Array.isArray(args.credits)) writeAtomic(creditsPath, `${JSON.stringify(args.credits, null, 2)}\n`)
      else if (!existsSync(creditsPath)) writeAtomic(creditsPath, '[]\n')

      // preview.png:没有或比 example.html 旧就真实渲一张
      const previewPath = join(dir, 'preview.png')
      let rendered = false
      const stale = !existsSync(previewPath) || statSync(example).mtimeMs > statSync(previewPath).mtimeMs
      if (stale) {
        try {
          await renderStyleBoard(root, id, dir, { src: 'example.html', ts: [1], ...(ctx.signal ? { signal: ctx.signal } : {}) })
          rendered = true
        } catch (error) {
          return fail(`风格板渲染失败,先修好 example.html 再定稿:${error instanceof Error ? error.message : String(error)}`)
        }
      }

      writeAtomic(join(dir, 'style.json'), `${JSON.stringify(style, null, 2)}\n`)
      return done({
        id,
        title,
        version,
        previous: oldVersion > 0 ? oldVersion : null,
        palette,
        example: `${id}/example.html`,
        preview: `${id}/preview.png`,
        guide: `${id}/guide.md`,
        rendered,
        note: `已定稿并登记:list_references(query="${keywords[0] ?? title}") 能检索到 guide:style-${id} 与 example:style-${id}。下一版继续用 save_style(id="${id}") 发新版本。`,
      })
    },
  },
]

/** 风格库层的对话只给这些工具:看看已有条目、写条目里的页面、真实渲预览、定稿、问用户、记决策、查参考 */
export const styleScopeTools: ToolDefinition[] = [
  {
    name: 'ask_user',
    description: '向用户提一个开放问题(最多追问一次,只问风格板里看不出来的:语气、节奏、要不要旁白)。',
    parameters: schema({ question: str('问题'), options: str('候选,每行一个;可空') }, ['question']),
    async run(args) {
      const raw = typeof args.options === 'string' ? args.options.split('\n').map((line) => line.trim()).filter(Boolean) : []
      return done({ waiting: true }, [], { kind: 'question', question: text(args, 'question'), ...(raw.length ? { options: raw } : {}) })
    },
  },
  {
    name: 'log_decision',
    description: '追加一条风格库的决策日志(category、subject、choice、reason)。改主意时追加新条目,不要改旧的。',
    parameters: schema(
      { category: str('类别,如 style / palette / type'), subject: str('关于什么'), choice: str('选了什么'), reason: str('为什么') },
      ['category', 'subject', 'choice'],
    ),
    async run(args, ctx) {
      ctx.workspace.appendDecision({
        category: text(args, 'category'),
        subject: text(args, 'subject'),
        choice: text(args, 'choice'),
        ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
      })
      return done({ logged: true })
    },
  },
  ...styleTools,
  ...referenceTools,
]

export { styleTools }

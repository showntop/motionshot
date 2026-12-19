// @motionshot/agent — 字体入库:把一款开源字体(Google Fonts,OFL)下载到 assets/fonts/,
// 并写好 fonts.css。页面用相对路径引用,渲染时不联网,换台机器字形也一样。
// 中文只带用到的字形,所以子集要落盘:之后改文案出现新字,浏览器会悄悄换成别的字体,
// 得有工具查得出来(check_film 的 aspect=fonts)。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { STATE_DIR, VOICE_FILE, VOICE_STUB } from '@motionshot/protocol'
import type { FilmWorkspace } from '../film-workspace.js'
import { done, fail, readText, schema, str, text, type ToolDefinition } from './shared.js'

/** 现代浏览器的 UA:Google Fonts 见到它才给 woff2 */
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
const FONTS_DIR = 'assets/fonts'
const FONTS_CSS = `${FONTS_DIR}/fonts.css`
/** 字体子集的记录:写在 .state/,给 check_film(aspect=fonts) 核对用 */
const FONTS_STATE = 'fonts.json'

interface FontRecord {
  family: string
  weights: number[]
  /** 传给 Google Fonts 的 text(去重后的字);没传 text 就是整套字体,null */
  subset: string | null
  files: string[]
  at: string
}

type FontRecords = Record<string, FontRecord>

interface Face {
  family: string
  weight: string
  style: string
  url: string
  /** Google 给的 unicode-range:整套中文字体会切成上百片,每片只管一段码点;带 text 的子集通常没有 */
  range: string
}

/**
 * Google Fonts 的 text= 查询串有长度上限:整段旁白原样贴进去会被 400 拒掉。
 * 去重之后的字还超长就分片,每片一个 @font-face,用 unicode-range 拼回一整套(浏览器按码点挑片)。
 */
const MAX_TEXT_BYTES = 6_000

/** 把一组字按查询串字节数分片;每片不超过 limit */
export function chunkChars(chars: string[], limit = MAX_TEXT_BYTES): string[][] {
  const chunks: string[][] = []
  let current: string[] = []
  let bytes = 0
  for (const char of chars) {
    const size = encodeURIComponent(char).length
    if (current.length > 0 && bytes + size > limit) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(char)
    bytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

const hex = (value: number): string => value.toString(16).toUpperCase().padStart(4, '0')

/** 一组字 → CSS unicode-range 列表(连续的码点合并成一段) */
export function unicodeRangeOf(chars: Iterable<string>): string {
  const points = [...new Set([...chars].map((char) => char.codePointAt(0) ?? 0))].filter((point) => point > 0).sort((a, b) => a - b)
  if (points.length === 0) return ''
  const ranges: string[] = []
  let from = points[0]!
  let until = points[0]!
  const push = (): void => {
    ranges.push(from === until ? `U+${hex(from)}` : `U+${hex(from)}-${hex(until)}`)
  }
  for (const point of points.slice(1)) {
    if (point === until + 1) {
      until = point
      continue
    }
    push()
    from = point
    until = point
  }
  push()
  return ranges.join(',')
}

/** Google Fonts 拒绝请求时把真正可能的原因说清:400/414 多半是字重不存在或 text 还是太长,不是「没有这款字体」 */
function fontRequestError(status: number, family: string, weights: number[], chars: number, queryBytes: number, parts: number): string {
  const base = `Google Fonts 拒绝了这次请求(${status}):${family} 字重 ${[...new Set(weights)].join('/')}`
  if (status !== 400 && status !== 414) return `${base}。`
  const detail = chars > 0 ? `text 子集 ${chars} 个字、查询串约 ${queryBytes} 字节${parts > 1 ? `(已分 ${parts} 片)` : ''}` : '没带 text(整套字体)'
  return `${base},${detail}。400/414 通常是这款字体没有这个字重(常规 400、700,衬线体另有 900),或 text 还是太长:只传本片真正会出现的字,不要把整段旁白原样贴进来。`
}

function slug(family: string): string {
  return family.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'font'
}

/** 从 Google Fonts 的 CSS 里读出每个 @font-face 的字族、字重、样式、字体地址与它管的码点范围 */
export function parseFontCss(css: string): Face[] {
  const faces: Face[] = []
  for (const block of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const body = block[1] ?? ''
    const pick = (pattern: RegExp): string => pattern.exec(body)?.[1]?.trim() ?? ''
    const url = pick(/src:\s*url\(([^)]+)\)/)
    const family = pick(/font-family:\s*['"]?([^;'"]+)['"]?/)
    if (!url || !family) continue
    faces.push({ family, weight: pick(/font-weight:\s*([^;]+)/) || '400', style: pick(/font-style:\s*([^;]+)/) || 'normal', url, range: pick(/unicode-range:\s*([^;}]+)/) })
  }
  return faces
}

/**
 * 本地的 @font-face:只改地址,其余照搬。
 * unicode-range 必须留着:整套中文字体是按码点切片的,丢掉范围后同字族同字重的几十个块会互相覆盖,
 * 只剩最后一个生效,页面上的字大面积回退成别的字体。
 */
function localFace(face: Face, file: string, scope = ''): string {
  const range = face.range || scope
  return `@font-face{font-family:'${face.family}';font-style:${face.style};font-weight:${face.weight};font-display:block;src:url(${file}) format('woff2')${range ? `;unicode-range:${range}` : ''}}`
}

export const fontTools: ToolDefinition[] = [
  {
    name: 'use_font',
    description:
      '把一款开源字体(Google Fonts,OFL 许可)放进片子:下载到 assets/fonts/,并写好 fonts.css。页面用 <link rel="stylesheet" href="../assets/fonts/fonts.css"> 引用,渲染时不联网。中文要传 text:本片会出现的所有字,只带用到的字形;拉丁字体不用传。' +
      '不知道会用到哪些字时传 collect=true:从片子现有的页面、脚本与字幕文件里把会显示出来的字收集齐,不用按文案猜——猜漏了要等 check_film(aspect=fonts) 报缺字,再把关键帧整批重渲一遍。',
    parameters: schema(
      {
        family: str('字体名,和 Google Fonts 上的一样,如 "Noto Sans SC"、"Inter"'),
        weights: { type: 'array', items: { type: 'number' }, description: '字重;缺省 [400, 700]' },
        text: str('中文子集:本片会出现的所有字;不传就带整套(很大)'),
        collect: { type: 'boolean', description: '从片子现有文件里收集会显示出来的字并入子集;和 text 可以一起用' },
      },
      ['family'],
    ),
    async run(args, ctx) {
      const family = text(args, 'family').trim()
      if (!family) return fail('family 不能为空')
      const weights = Array.isArray(args.weights) ? (args.weights as unknown[]).map(Number).filter((weight) => Number.isFinite(weight) && weight > 0) : [400, 700]
      if (weights.length === 0) return fail('weights 里至少要有一个字重')
      // 去重:整段旁白里重复的字不该占查询串的长度(3200 字的旁白去重后通常只剩几百字)
      const collected = args.collect === true ? textSources(ctx.workspace).flatMap((source) => [...source.chars]) : []
      const chars = [...new Set([...(typeof args.text === 'string' ? args.text.trim() : ''), ...collected])]
      const weightList = [...new Set(weights)].join(';')
      // 去重后还超长就分片;没传 text 就是整套字体,只有一片
      const parts: Array<string | null> = chars.length === 0 ? [null] : chunkChars(chars).map((chunk) => chunk.join(''))
      const faces: Array<Face & { scope: string }> = []
      for (const part of parts) {
        const query = `family=${family.replace(/ /g, '+')}:wght@${weightList}${part ? `&text=${encodeURIComponent(part)}` : ''}`
        try {
          const response = await fetch(`https://fonts.googleapis.com/css2?${query}`, { headers: { 'user-agent': BROWSER_UA } })
          if (!response.ok) return fail(fontRequestError(response.status, family, weights, chars.length, query.length, parts.length))
          const scope = part ? unicodeRangeOf(part) : ''
          for (const face of parseFontCss(await response.text())) faces.push({ ...face, scope })
        } catch (error) {
          return fail(`下载字体样式失败:${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (faces.length === 0) return fail(`没从 Google Fonts 的响应里读到 @font-face:${family}`)

      const name = slug(family)
      const files: string[] = []
      const blocks: string[] = []
      for (const [index, face] of faces.entries()) {
        const file = `${name}-${face.weight}${faces.length > 1 ? `-${index + 1}` : ''}.woff2`
        let bytes: Buffer
        try {
          const response = await fetch(face.url)
          if (!response.ok) return fail(`下载字体文件失败(${response.status}):${face.url}`)
          bytes = Buffer.from(await response.arrayBuffer())
        } catch (error) {
          return fail(`下载字体文件失败:${error instanceof Error ? error.message : String(error)}`)
        }
        ctx.workspace.write(`${FONTS_DIR}/${file}`, bytes)
        files.push(`${FONTS_DIR}/${file}`)
        blocks.push(localFace(face, file, face.scope))
        ctx.workspace.addCredit({ file: `${FONTS_DIR}/${file}`, source: `Google Fonts:${face.family}`, license: 'OFL-1.1', url: `https://fonts.google.com/specimen/${family.replace(/ /g, '+')}` })
      }
      // 同一款字体的新块替换旧的,别的字体留着
      const familyPattern = faces[0]!.family.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')
      const kept = (readText(ctx.workspace.path(FONTS_CSS)) ?? '')
        .split(/\n(?=@font-face)/)
        .filter((block) => block.trim() && !new RegExp(`font-family:\\s*['"]?${familyPattern}`, 'i').test(block))
      ctx.workspace.write(FONTS_CSS, [...kept, ...blocks].join('\n') + '\n')
      // 子集落盘:check_film(aspect=fonts) 靠它核对「后来改文案有没有用到子集之外的字」
      const records = ctx.workspace.readJson<FontRecords>(FONTS_STATE, {})
      records[faces[0]!.family] = {
        family: faces[0]!.family,
        weights: [...new Set(weights)],
        subset: chars.length > 0 ? chars.join('') : null,
        files,
        at: new Date().toISOString(),
      }
      ctx.workspace.writeJson(FONTS_STATE, records)
      return done({ family, weights: [...new Set(weights)], subset: chars.length > 0 ? chars.length : null, ...(parts.length > 1 ? { parts: parts.length } : {}), files, css: FONTS_CSS, usage: `<link rel="stylesheet" href="../${FONTS_CSS}">` })
    },
  },
]

/**
 * 字体子集核对的结果:每款字体缺多少字、缺哪些字、出现在哪些文件里。
 * check_film(aspect=fonts) 用它;抽出来是为了让核对逻辑只有一份。
 */
export function fontSubsetReport(workspace: FilmWorkspace): {
  checked: number
  families: Array<{ family: string; subset: number | null; missing: number; chars: string; files: string[] }>
} {
  const records = workspace.readJson<FontRecords>(FONTS_STATE, {})
  const families = Object.values(records)
  if (families.length === 0) return { checked: 0, families: [] }
  const sources = textSources(workspace)
  const report = families.map((record) => {
    if (!record.subset) return { family: record.family, subset: null, missing: 0, chars: '', files: [] as string[] }
    const have = new Set(record.subset)
    const missing = new Set<string>()
    const files: string[] = []
    for (const source of sources) {
      const outside = [...source.chars].filter((char) => !have.has(char))
      if (outside.length === 0) continue
      for (const char of outside) missing.add(char)
      if (files.length < 10) files.push(source.ref)
    }
    // 非 ASCII 的字排前面:真缺的中文比零星的拉丁字母要紧,别让后者挤掉前者
    const ordered = [...missing].sort((a, b) => Number(/^[\x20-\x7e]$/.test(a)) - Number(/^[\x20-\x7e]$/.test(b)))
    return { family: record.family, subset: record.subset.length, missing: missing.size, chars: ordered.join('').slice(0, 300), files }
  })
  return { checked: sources.length, families: report }
}

/** 机器记号,不是给人看的字:颜色、地址、文件名、选择器、属性名、颜色函数、字体简写、纯符号 */
const MACHINE_LITERALS: RegExp[] = [
  /^#[0-9a-f]{3,8}$/i,
  /^[a-z][a-z0-9+.-]*:\/\//i,
  /^[\w./-]+\.(?:png|jpe?g|gif|svg|webp|avif|mp3|wav|ogg|m4a|mp4|webm|mov|woff2?|ttf|otf|js|mjs|css|html?|json|vtt|srt|md|txt)$/i,
  /^\[.+\]$/,
  /^[.#][\w-]+$/,
  /^data-[\w-]+$/,
  /^(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\([^)]*\)$/i,
  /^(?:\d+\s+)?\d+(?:\.\d+)?(?:px|pt|em|rem)\s+.+$/i,
  /^[^\p{L}\p{N}]+$/u,
]

/** 正则字面量跟在这些符号后面;跟在标识符、数字或右括号后面的是除号 */
const REGEX_AFTER = /[({[,;:=!&|?+\-*%<>~^]/
const REGEX_AFTER_WORD = /^(?:return|typeof|instanceof|case|in|of|do|else|yield|await|new|delete|void)$/

function isMachineLiteral(text: string): boolean {
  const value = text.trim()
  return value === '' || MACHINE_LITERALS.some((pattern) => pattern.test(value))
}

function addChars(out: Set<string>, text: string | undefined): void {
  for (const char of text ?? '') if (!/\s/.test(char)) out.add(char)
}

/** 模板字符串里 ${ 之后的表达式:跳到配对的右花括号之后(表达式里的字符串不算模板字面量) */
function skipTemplateExpression(source: string, from: number): number {
  let depth = 1
  let cursor = from
  while (cursor < source.length && depth > 0) {
    const item = source[cursor]!
    if (item === '\\') {
      cursor += 2
      continue
    }
    if (item === '"' || item === "'" || item === '`') {
      const quote = item
      cursor += 1
      while (cursor < source.length && source[cursor] !== quote) cursor += source[cursor] === '\\' ? 2 : 1
      cursor += 1
      continue
    }
    if (item === '{') depth += 1
    else if (item === '}') depth -= 1
    cursor += 1
  }
  return cursor
}

/**
 * 脚本里的字符串字面量:注释、正则与标识符里的内容都不算。
 * 早先的正则把引号之间的东西全算成文字,注释里的字、十六进制颜色、选择器与文件名都会被当成缺字。
 */
function scriptLiterals(source: string): string[] {
  const out: string[] = []
  let index = 0
  let lastToken: 'none' | 'symbol' | 'word' = 'none'
  let lastSymbol = ''
  let lastWord = ''
  while (index < source.length) {
    const char = source[index]!
    const next = source[index + 1] ?? ''
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index)
      index = end < 0 ? source.length : end + 1
      continue
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end < 0 ? source.length : end + 2
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      let cursor = index + 1
      let text = ''
      // 单双引号不能跨行;模板字符串可以
      while (cursor < source.length && source[cursor] !== char && (char === '`' || source[cursor] !== '\n')) {
        if (source[cursor] === '\\') {
          text += source[cursor + 1] ?? ''
          cursor += 2
          continue
        }
        // 模板里的 ${表达式} 不一定是字:跳到配对的右花括号,只留字面量部分
        if (char === '`' && source[cursor] === '$' && source[cursor + 1] === '{') {
          cursor = skipTemplateExpression(source, cursor + 2)
          continue
        }
        text += source[cursor]
        cursor += 1
      }
      if (text.length > 0 && text.length <= 400) out.push(text)
      index = cursor < source.length && source[cursor] === char ? cursor + 1 : cursor
      lastToken = 'symbol'
      lastSymbol = char
      continue
    }
    if (char === '/') {
      const isRegex = lastToken === 'none' || (lastToken === 'symbol' && REGEX_AFTER.test(lastSymbol)) || (lastToken === 'word' && REGEX_AFTER_WORD.test(lastWord))
      if (!isRegex) {
        lastToken = 'symbol'
        lastSymbol = char
        index += 1
        continue
      }
      // 正则字面量:跳到同一行的收尾斜杠(字符类里的斜杠不算)
      let cursor = index + 1
      let inClass = false
      while (cursor < source.length && source[cursor] !== '\n') {
        const item = source[cursor]!
        if (item === '\\') {
          cursor += 2
          continue
        }
        if (item === '[') inClass = true
        else if (item === ']') inClass = false
        else if (item === '/' && !inClass) break
        cursor += 1
      }
      index = cursor + 1
      lastToken = 'symbol'
      lastSymbol = '/'
      continue
    }
    if (/[\p{L}\p{N}_$]/u.test(char)) {
      let cursor = index
      while (cursor < source.length && /[\p{L}\p{N}_$]/u.test(source[cursor]!)) cursor += 1
      lastWord = source.slice(index, cursor)
      lastToken = 'word'
      index = cursor
      continue
    }
    if (!/\s/.test(char)) {
      lastToken = 'symbol'
      lastSymbol = char
    }
    index += 1
  }
  return out
}

/** 脚本字符串里可能显示的字:机器记号不算;看起来是标签的按页面处理(标签名与属性名不是字) */
function literalChars(out: Set<string>, text: string): void {
  const value = text.trim()
  if (isMachineLiteral(value)) return
  if (/<[a-z!/][^>]*>/i.test(value)) {
    markupChars(out, value)
    return
  }
  addChars(out, value)
}

/** 页面里给人看的字:标签之间的文字、会显示出来的属性值(alt / title / placeholder / value),以及脚本块里的字符串 */
function markupChars(out: Set<string>, source: string): void {
  const body = source.replace(/<!--[\s\S]*?-->/g, '')
  for (const match of body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    for (const literal of scriptLiterals(match[1] ?? '')) literalChars(out, literal)
  }
  for (const match of body.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    for (const content of (match[1] ?? '').matchAll(/content\s*:\s*(?:"([^"]*)"|'([^']*)')/gi)) addChars(out, content[1] ?? content[2])
  }
  const stripped = body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '><').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '><')
  for (const match of stripped.matchAll(/>([^<>]{1,400})</g)) addChars(out, match[1])
  for (const match of body.matchAll(/\b(?:alt|title|placeholder|value)\s*=\s*(?:"([^"]{0,400})"|'([^']{0,400})')/gi)) addChars(out, match[1] ?? match[2])
}

/**
 * 页面与脚本里可能显示出来的字:只算真正会渲染出来的文本——标签文字、可见属性、脚本里的字符串。
 * 注释、代码符号与机器记号(颜色、路径、选择器)都不是字;运行时拼出来的文字这里看不到。
 */
function displayChars(source: string, markup: boolean): Set<string> {
  const out = new Set<string>()
  if (markup) markupChars(out, source)
  else for (const literal of scriptLiterals(source)) literalChars(out, literal)
  return out
}

/** 旁白逐词文件与导出字幕:只取字幕行,跳过时间码与 WEBVTT 头 */
function cueChars(source: string): Set<string> {
  const out = new Set<string>()
  for (const line of source.split(/\r?\n/)) {
    const text = line.trim()
    if (!text || text === 'WEBVTT' || text.includes('-->') || /^\d+$/.test(text)) continue
    for (const char of text) if (!/\s/.test(char)) out.add(char)
  }
  return out
}

/** 这部片子里带文字的源文件:页面、场景脚本、旁白逐词文件与导出字幕 */
function textSources(workspace: FilmWorkspace): Array<{ ref: string; chars: Set<string> }> {
  const out: Array<{ ref: string; chars: Set<string> }> = []
  const walk = (folder: string, relDir: string): void => {
    for (const name of readdirSync(folder).sort()) {
      if (name === STATE_DIR || name === 'node_modules') continue
      const full = join(folder, name)
      if (statSync(full).isDirectory()) {
        // 第三方库与字体文件不是这部片子写的字
        if (relDir === 'assets/' && (name === 'lib' || name === 'fonts')) continue
        walk(full, `${relDir}${name}/`)
        continue
      }
      if (!/\.(html?|m?js|vtt|srt)$/i.test(name)) continue
      // 剪辑单是机器结构,里面的 id 与路径不是显示出来的字
      if (name === 'film.html') continue
      const source = readFileSync(full, 'utf8')
      // 建片时落的空锚点表是工具生成的占位,里面没有会显示出来的字
      if (name === VOICE_FILE && relDir === '' && source === VOICE_STUB) continue
      const chars = /\.(vtt|srt)$/i.test(name) ? cueChars(source) : displayChars(source, /\.html?$/i.test(name))
      if (chars.size > 0) out.push({ ref: `${relDir}${name}`, chars })
    }
  }
  walk(workspace.home, '')
  return out
}

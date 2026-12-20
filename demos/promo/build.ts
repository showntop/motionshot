// 宣传片的字体子集、配乐与音效。不负责渲染:渲染用 `pnpm render --dir demos/promo`。
// 字体只带本片用到的字形,改文案后重跑本脚本;页面用 <link rel="stylesheet" href="../assets/fonts/fonts.css">。
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildScore, renderSynth } from '../../packages/render/src/audio/index.js'
import { synthSfx, type SfxKind } from '../../packages/render/src/audio/sfx.js'

const root = import.meta.dirname
const assets = join(root, 'assets')
const fontDir = join(assets, 'fonts')

/** 片子时长(秒):52 = 120 BPM 下 26 小节 */
const SECONDS = 52

// ── 配乐:一条 tech,钩子即起,墙的第一拍与落版两处高点,五个例子压低给打字声让路 ──
const music = renderSynth(
  buildScore({
    mood: 'tech',
    seconds: SECONDS,
    bpm: 120,
    humanize: 0.3,
    sections: [
      { at: 0, energy: 0.8 },
      { at: 2, energy: 1 },
      { at: 4, energy: 0.8 },
      { at: 6, energy: 0.5 },
      { at: 22, energy: 0.55 },
      { at: 26, energy: 0.8 },
      { at: 36, energy: 0.85 },
      { at: 41, energy: 0.7 },
      { at: 45, energy: 1 },
      { at: 48.5, energy: 0.3 },
    ],
  }),
)
writeFileSync(join(assets, 'music.wav'), music)

const sfx: SfxKind[] = ['whoosh', 'swish', 'impact', 'riser', 'typing', 'tick', 'thud', 'ding', 'pop', 'glitch', 'sparkle']
for (const kind of sfx) writeFileSync(join(assets, `sfx-${kind}.wav`), synthSfx(kind))

// ── 字体:Google Fonts 的 text= 子集,woff2 落盘,渲染时不联网 ──
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
/** text= 查询串的字节上限;超了就分片,每片一个 @font-face,用 unicode-range 拼回去 */
const MAX_TEXT_BYTES = 6_000

interface Face {
  family: string
  weight: string
  style: string
  url: string
  range: string
}

function pageChars(): string[] {
  const chars = new Set<string>()
  for (const name of readdirSync(join(root, 'shots'))) {
    if (!/\.(?:html|js)$/.test(name)) continue
    for (const char of readFileSync(join(root, 'shots', name), 'utf8')) if (char.trim()) chars.add(char)
  }
  return [...chars].sort()
}

function chunkChars(chars: string[], limit = MAX_TEXT_BYTES): string[][] {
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

function unicodeRangeOf(chars: Iterable<string>): string {
  const points = [...new Set([...chars].map((char) => char.codePointAt(0) ?? 0))].filter((point) => point > 0).sort((a, b) => a - b)
  const ranges: string[] = []
  let from = points[0] ?? 0
  let until = from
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
  if (points.length > 0) push()
  return ranges.join(',')
}

function parseFontCss(css: string): Face[] {
  const faces: Face[] = []
  for (const match of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const body = match[1] ?? ''
    const pick = (pattern: RegExp): string => pattern.exec(body)?.[1]?.trim() ?? ''
    const url = pick(/src:\s*url\(([^)]+)\)/)
    const family = pick(/font-family:\s*['"]?([^;'"]+)['"]?/)
    if (!url || !family) continue
    faces.push({
      family,
      weight: pick(/font-weight:\s*([^;]+)/) || '400',
      style: pick(/font-style:\s*([^;]+)/) || 'normal',
      url,
      range: pick(/unicode-range:\s*([^;}]+)/),
    })
  }
  return faces
}

async function installFont(family: string, weights: number[], chars: string[]): Promise<string[]> {
  const slug = family.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const blocks: string[] = []
  const files: string[] = []
  const parts = chunkChars(chars)
  for (const part of parts) {
    const text = part.join('')
    const query = `family=${family.replace(/ /g, '+')}:wght@${weights.join(';')}&text=${encodeURIComponent(text)}`
    const response = await fetch(`https://fonts.googleapis.com/css2?${query}`, { headers: { 'user-agent': UA } })
    if (!response.ok) throw new Error(`Google Fonts 拒绝了 ${family}(${response.status}):子集 ${part.length} 个字`)
    const scope = parts.length > 1 ? unicodeRangeOf(part) : ''
    const faces = parseFontCss(await response.text())
    if (faces.length === 0) throw new Error(`没从 Google Fonts 的响应里读到 @font-face:${family}`)
    for (const [index, face] of faces.entries()) {
      const file = `${slug}-${face.weight}${faces.length > 1 || parts.length > 1 ? `-${files.length + 1}` : ''}.woff2`
      const download = await fetch(face.url)
      if (!download.ok) throw new Error(`下载字体失败(${download.status}):${face.url}`)
      writeFileSync(join(fontDir, file), Buffer.from(await download.arrayBuffer()))
      files.push(file)
      // 一个字重只有一片时不写 unicode-range：这样页面 document.fonts.load('900 100px "Noto Sans SC"') 就能把这一片整个加载下来,
      // 不必按码点挑片(默认只按一个空格去挑,空格不在子集里就一片都加载不到)
      const range = parts.length > 1 ? face.range || scope : ''
      blocks.push(
        `@font-face{font-family:'${face.family}';font-style:${face.style};font-weight:${face.weight};font-display:block;` +
          `src:url(${file}) format('woff2')${range ? `;unicode-range:${range}` : ''}}`,
      )
      void index
    }
  }
  return blocks
}

mkdirSync(fontDir, { recursive: true })
const chars = [' ', ...pageChars()]
const blocks = [
  ...(await installFont('Noto Sans SC', [900, 700], chars)),
  ...(await installFont('JetBrains Mono', [500, 700], chars.filter((char) => char.codePointAt(0)! < 0x2e80))),
]
writeFileSync(join(fontDir, 'fonts.css'), blocks.join('\n') + '\n')
writeFileSync(
  join(fontDir, 'notice.txt'),
  `Noto Sans SC、JetBrains Mono
Copyright Google / The JetBrains Mono Project Authors
SIL Open Font License 1.1
本片只带用到的字形(${chars.length} 个字)。
`,
)
console.log(`字体:${chars.length} 个字,${blocks.length} 个 @font-face`)
console.log(`配乐:music.wav ${SECONDS}s;音效:${sfx.join(' / ')}`)

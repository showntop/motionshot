// @motionshot/agent — 引擎沉淀:把一部片子里好用的画面代码收进工作区,下一部直接继承。
//
// 收的是技术(色板、字体、缓动、绘制原语),不搬故事、镜头、道具与时间。
// 文件落在工作区的 assets/engine/<名>/:新片子开工时工作区素材会自动带上,页面按相对路径引用即可。
import { cpSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { FilmWorkspace } from '../film-workspace.js'
import { done, fail, schema, str, type ToolDefinition } from './shared.js'

const NAME = /^[a-z0-9][a-z0-9-]*$/

/**
 * 引擎自带的最小范例页:把收进来的样式与脚本按顺序装上,再画一个确定性的最小画面(同一个 t 永远同一张图)。
 * 新片子开工时先打开它看这个引擎长什么样、怎么装;它自己就能单独渲,不依赖任何一支片子的故事与镜头。
 */
export function engineExamplePage(name: string, files: string[]): string {
  const styles = files.filter((file) => /\.css$/i.test(file)).map((file) => `<link rel="stylesheet" href="./${file}">`).join('\n')
  const scripts = files.filter((file) => /\.m?js$/i.test(file)).map((file) => `<script src="./${file}"></script>`).join('\n')
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>引擎范例:${name}</title>
${styles}
</head>
<body>
<canvas id="stage" width="1280" height="720"></canvas>
${scripts}
<script>
// 引擎「${name}」的最小范例:单独能跑,新片子照着改成自己的镜头页。
// 上面已经装上引擎里的样式与脚本;这里只画一个确定性的最小画面,证明这一页自己能出图。
var canvas = document.getElementById('stage')
var ctx = canvas.getContext('2d')
window.film = {
  duration: 4,
  ready: Promise.resolve(),
  frame: function (t) {
    ctx.fillStyle = '#111'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.fillStyle = '#fff'
    ctx.font = '48px sans-serif'
    ctx.fillText('${name}', 80, 120)
    ctx.fillRect(80, 200, 400 + 200 * Math.sin(t), 8)
  },
}
</script>
</body>
</html>
`
}
/** 引擎只收自己写的脚本与样式:库、字体、旁白、配乐与图片不算 */
const ENGINE_EXT = /\.(?:js|mjs|css|json|svg)$/i
/** 第三方库与字体由 use_lib / use_font 维护(许可记在 credits),工作区已有引擎的文件也不再收 */
const ENGINE_SKIP = /^assets\/(?:lib|fonts|engine)\//

/** 这部片子里能跨片复用的画面代码:根目录的共享脚本与 assets/ 下自己写的脚本样式 */
export function engineCandidates(workspace: FilmWorkspace): string[] {
  const root = workspace
    .sourceFiles()
    .filter((ref) => ENGINE_EXT.test(ref) && !/^shots\//.test(ref) && ref !== 'voice.js' && !ref.includes('/'))
  const assets = workspace
    .authoredAssetStats()
    .map((item) => item.ref)
    .filter((ref) => ENGINE_EXT.test(ref) && !ENGINE_SKIP.test(ref))
  return [...new Set([...root, ...assets])].sort()
}

export const engineTools: ToolDefinition[] = [
  {
    name: 'save_engine',
    description:
      '把这部片子里好用的画面代码沉淀到工作区,下一部片子直接继承:色板、字体、缓动、绘制原语这类能跨片复用的技术。收的是根目录的共享脚本与 assets/ 下自己写的脚本样式(库、字体、旁白锚点表、素材不算),并写一份说明放进工作区做法;新片子用 list_references / read_reference 就能找到与读到,文件也已经随工作区素材带过去。只沉淀技术,不搬故事、镜头、道具与时间。',
    parameters: schema(
      {
        name: str('引擎名:小写字母、数字与连字符,如 paper-kit'),
        summary: str('这个引擎是什么:色板、字体、缓动、绘制原语、怎么用;新片子的导演只看这一段'),
        files: { type: 'array', items: { type: 'string' }, description: '要收的文件(相对片子根);缺省自动收集自己写的脚本与样式' },
        overwrite: { type: 'boolean', description: '工作区里已经有同名引擎时覆盖;缺省 false' },
      },
      ['name', 'summary'],
    ),
    async run(args, ctx) {
      const { workspace } = ctx
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      if (!NAME.test(name)) return fail('引擎名只能用小写字母、数字与连字符')
      const summary = typeof args.summary === 'string' ? args.summary.trim() : ''
      if (!summary) return fail('summary 不能为空:新片子的导演只看这一段')
      const workspaceDir = resolve(workspace.home, '..')
      const target = join(workspaceDir, 'assets', 'engine', name)
      if (existsSync(target) && args.overwrite !== true) return fail(`工作区里已经有引擎 ${name}:换个名字,或传 overwrite=true 覆盖`)

      const asked = Array.isArray(args.files) ? (args.files as unknown[]).map((item) => String(item).trim()).filter(Boolean) : null
      if (asked) {
        for (const file of asked) {
          if (/^assets\/(?:lib|fonts)(?:\/|$)/.test(file)) return fail(`第三方库与字体不进引擎(由 use_lib / use_font 维护,许可记在 credits):${file}`)
          if (/^assets\/engine(?:\/|$)/.test(file)) return fail(`工作区已有引擎的文件不能再收进新引擎:${file}`)
        }
      }
      const files = asked ?? engineCandidates(workspace)
      const copied: string[] = []
      for (const file of files) {
        const source = resolve(workspace.home, file)
        // 只收片子里的文件:逃出片子根的路径一律不要
        if (!source.startsWith(resolve(workspace.home) + sep) || !existsSync(source) || !statSync(source).isFile()) {
          return fail(`片子 里没有这个文件:${file}`)
        }
        if (!ENGINE_EXT.test(file)) return fail(`引擎只收脚本与样式(.js/.mjs/.css/.json/.svg):${file}`)
        // 用规范化后的相对路径落盘,`../` 这类写法不能把文件写到引擎目录外面
        const ref = relative(resolve(workspace.home), source).split(sep).join('/')
        if (ENGINE_SKIP.test(ref)) return fail(`第三方库、字体与工作区已有引擎的文件不进引擎:${file}`)
        const destination = join(target, ref)
        mkdirSync(dirname(destination), { recursive: true })
        cpSync(source, destination)
        copied.push(ref)
      }
      if (copied.length === 0) return fail('这部片子里没有可沉淀的画面代码:先写出共享脚本或 assets/ 下的绘图库再沉淀')
      copied.sort()

      // 引擎不含第三方库与字体:这支片子用到的列进做法,许可跟着这条记录走,新片子要用就自己装
      const dependencies = workspace
        .credits()
        .filter((credit) => /^assets\/(?:lib|fonts)(?:\/|$)/.test(credit.file))
        .map((credit) => ({ file: credit.file, source: credit.source, license: credit.license, ...(credit.url ? { url: credit.url } : {}) }))
      const dependencySection = dependencies.length > 0
        ? `\n## 第三方依赖(引擎不含,新片子要用就自己装)\n${dependencies.map((item) => `- \`${item.file}\`:${item.source},许可 ${item.license}${item.url ? `,${item.url}` : ''};新片子先 \`use_lib\` / \`use_font\` 装回来,许可随它的 credits 一起记。`).join('\n')}\n`
        : ''

      const guideDir = join(workspaceDir, '.state', 'guides')
      mkdirSync(guideDir, { recursive: true })
      const guide = join(guideDir, `engine-${name}.md`)
      const example = join(target, 'example.html')
      writeFileSync(example, engineExamplePage(name, copied))
      writeFileSync(
        guide,
        `# 画面引擎:${name}\n\n${summary}\n\n## 怎么用\n- 新片子开工时 \`list_references(query="引擎")\` 能找到它;\`read_reference(id="example:engine-${name}")\` 列出文件,给了 file 就读其中一个。\n- 文件已经在工作区的 \`assets/engine/${name}/\` 下,新片子自动带上工作区素材:页面里按 \`assets/engine/${name}/<文件>\` 引用(相对路径),不要复制一份。\n- 自带一个最小范例页 \`assets/engine/${name}/example.html\`:已经把这些样式与脚本装上,单独就能渲;新片子先看它怎么装,再照着写自己的镜头页。\n- 只收自写的脚本与样式:第三方库与字体(assets/lib、assets/fonts)不进引擎,由新片子的 \`use_lib\` / \`use_font\` 按需安装,许可记在它们的 credits 里。\n- 只学技术:故事、镜头、道具与时间不跟着走。\n\n## 收了哪些文件\n${copied.map((file) => `- ${file}`).join('\n')}\n${dependencySection}`,
      )
      return done({
        name,
        files: copied,
        example: relative(workspaceDir, example).split(sep).join('/'),
        guide: relative(workspaceDir, guide).split(sep).join('/'),
        ...(dependencies.length > 0 ? { dependencies } : {}),
        note: '下一部片子在同一工作区开工时,list_references 会列出这份做法与这套引擎;example.html 是能单独渲的最小范例',
      })
    },
  },
]

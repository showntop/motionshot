// @motionshot/agent — 取库进片子:把页面能用的第三方库从 npm 复制进 assets/lib/,
// 页面用相对路径引用,渲染时不联网。版本与许可记进 credits。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { done, fail, readText, schema, str, text, type ToolDefinition } from './shared.js'

interface Library {
  /** npm 包名 */
  package: string
  /** 包里要复制的文件(相对包根);结尾的 * 匹配同目录里的一类文件 */
  files: string[]
  license: string
  url: string
  /** 页面里怎么引用 */
  usage: string
}

const LIBRARIES: Record<string, Library> = {
  p5: {
    package: 'p5',
    files: ['lib/p5.min.js', 'license.txt'],
    license: 'LGPL-2.1',
    url: 'https://p5js.org',
    usage: '<script src="../assets/lib/p5/p5.min.js"></script>,之后用全局 p5;一帧是 t 的函数,不要用 p5 的 draw 循环',
  },
  three: {
    package: 'three',
    files: ['build/three.module.js', 'build/three.core.js', 'LICENSE'],
    license: 'MIT',
    url: 'https://threejs.org',
    usage: '页面用 <script type="module">,import * as THREE from "../assets/lib/three/three.module.js";渲染机的 WebGL 是软件渲染,重场景会慢',
  },
  gsap: {
    package: 'gsap',
    files: ['dist/gsap.min.js'],
    license: 'GSAP Standard License(免费使用,条款见 url)',
    url: 'https://gsap.com/standard-license',
    usage: '<script src="../assets/lib/gsap/gsap.min.js"></script>,之后用全局 gsap;时间线要 paused,frame(t) 里按 t 定位',
  },
  lottie: {
    package: 'lottie-web',
    files: ['build/player/lottie.min.js', 'LICENSE.md'],
    license: 'MIT',
    url: 'https://airbnb.io/lottie',
    usage: '<script src="../assets/lib/lottie/lottie.min.js"></script>,之后用全局 lottie;动画 JSON 放 assets/,用 goToAndStop 按 t 定位',
  },
  katex: {
    package: 'katex',
    files: ['dist/katex.min.js', 'dist/katex.min.css', 'dist/fonts/*.woff2', 'LICENSE'],
    license: 'MIT',
    url: 'https://katex.org',
    usage: '同时引 katex.min.css 与 katex.min.js(相对路径 ../assets/lib/katex/),用全局 katex.render / katex.renderToString;字体已一起带上',
  },
}

/** 找到已安装的包目录:先按 exports 解析,不给 package.json 的包再沿目录往上找 node_modules */
function packageRoot(name: string): string {
  try {
    return dirname(createRequire(import.meta.url).resolve(`${name}/package.json`))
  } catch {
    // 有些包的 exports 不暴露 package.json(p5、three)
  }
  let dir = import.meta.dirname
  for (;;) {
    const candidate = join(dir, 'node_modules', name, 'package.json')
    if (existsSync(candidate)) return dirname(candidate)
    const parent = dirname(dir)
    if (parent === dir) throw new Error(`${name} 没有安装:在 packages/agent 里 pnpm add ${name}`)
    dir = parent
  }
}

/** 包里的一层构建目录(dist/lib/build)不进片子:页面引的是库名下的文件 */
function targetOf(relative: string): string {
  const [head, ...rest] = relative.split('/')
  return ['dist', 'lib', 'build'].includes(head ?? '') && rest.length > 0 ? rest.join('/') : relative
}

/** 把 files 里的通配(目录里的 * 匹配一段)展开成包里的实际文件 */
function expand(root: string, pattern: string): string[] {
  const dir = dirname(pattern)
  const base = pattern.split('/').pop() ?? ''
  const star = base.indexOf('*')
  if (star < 0) return [pattern]
  const before = base.slice(0, star)
  const after = base.slice(star + 1)
  const full = join(root, dir)
  if (!existsSync(full)) return []
  return readdirSync(full)
    .filter((name) => name.startsWith(before) && name.endsWith(after))
    .sort()
    .map((name) => (dir === '.' ? name : `${dir}/${name}`))
}

/** 目录里现有的文件(相对目录的路径) */
function filesUnder(root: string, relDir = ''): string[] {
  const out: string[] = []
  for (const name of readdirSync(root).sort()) {
    const full = join(root, name)
    if (statSync(full).isDirectory()) out.push(...filesUnder(full, `${relDir}${name}/`))
    else out.push(`${relDir}${name}`)
  }
  return out
}

export const libTools: ToolDefinition[] = [
  {
    name: 'use_lib',
    description:
      '把一个页面能用的第三方库放进片子:复制到 assets/lib/<库名>/,页面用相对路径引用(渲染时不联网)。可选:p5、three、gsap、lottie、katex。版本和许可记进 credits。库文件由工具维护,不要手改。库里已经有旧版本时要传 upgrade=true——换版本会让所有分段缓存失效、整片重渲。',
    parameters: schema({ name: str('库名', { enum: Object.keys(LIBRARIES) }), upgrade: { type: 'boolean', description: '片子里已经有旧版本时,换成现在的版本' } }, ['name']),
    async run(args, ctx) {
      const name = text(args, 'name')
      const library = LIBRARIES[name]
      if (!library) return fail(`没有这个库:${name}(可选:${Object.keys(LIBRARIES).join('、')})`)
      let root: string
      try {
        root = packageRoot(library.package)
      } catch (error) {
        return fail(error)
      }
      const version = String((JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }).version ?? '')
      const dir = `assets/lib/${name}`
      const stamp = `${dir}/VERSION`
      const current = readText(ctx.workspace.path(stamp))?.trim() ?? null
      if (current && current !== version && args.upgrade !== true) {
        return fail(`片子里已经是 ${name} ${current},现在是 ${version}:换版本会让所有分段缓存失效、整片重渲。确认要换就传 upgrade=true`)
      }
      // 先把新版本写进去,再删旧版本多出来的文件:中途停下时库始终是完整的;两步都记账,撤销能整个还原
      const files: string[] = []
      for (const pattern of library.files) {
        for (const relative of expand(root, pattern)) {
          const file = `${dir}/${targetOf(relative)}`
          ctx.workspace.writeVendored(file, readFileSync(join(root, relative)))
          files.push(file)
        }
      }
      ctx.workspace.writeVendored(stamp, `${version}\n`)
      const kept = new Set([...files, stamp])
      const folder = ctx.workspace.path(dir)
      if (existsSync(folder)) {
        for (const file of filesUnder(folder)) if (!kept.has(`${dir}/${file}`)) ctx.workspace.remove(`${dir}/${file}`)
      }
      ctx.workspace.addCredit({ file: dir, source: `npm:${library.package}@${version}`, license: library.license, url: library.url })
      return done({ name, version, license: library.license, dir, files, usage: library.usage, ...(current && current !== version ? { note: '库换了版本:整片要重渲' } : {}) })
    },
  },
]

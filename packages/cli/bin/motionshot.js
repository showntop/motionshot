#!/usr/bin/env node
// motionshot 命令行入口(npx motionshot …)。子命令转给各包自己的命令行:它们是 TypeScript,用 tsx 直接跑,不需要构建。
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = (file) => join(dirname(fileURLToPath(import.meta.url)), file)
const require = createRequire(import.meta.url)

/** 子命令 → [包名, 包 src/ 下的入口文件, 一句话说明];包名为 null 的是本包自己的命令 */
const COMMANDS = {
  studio: ['@motionshot/studio', 'cli.ts', '对话工作台:一句话做片,边聊边看'],
  agent: ['@motionshot/agent', 'cli.ts', '命令行做片:给一句简报,做完进交互'],
  render: ['@motionshot/render', 'cli.ts', '按剪辑单重建成片'],
  import: ['@motionshot/store', 'cli.ts', '从目录导入一部片子:导出包或普通片子文件夹'],
  doctor: [null, 'doctor.ts', '检查这台机器能不能用:Node、ffmpeg、模型配置'],
}

const HELP = `motionshot — 用一句话做一支片:agent 把画面写成代码,按 OpenFilm 协议落成文件夹

用法:motionshot <命令> [选项]

  motionshot studio [--root <目录>] [--port 8787]    对话工作台(推荐),库根缺省是当前目录(库在 <当前目录>/.motionshot/)
  motionshot agent --brief "一句话简报" [--root <目录> --workspace <名> --film <名>]
  motionshot render --dir <片子文件夹> [--no-poster]
  motionshot import --source <目录> [--root <目录> --workspace <名> --name <名>]
                                                     从目录导入一部片子:导出包(带 state.json)整份导入,普通片子文件夹只导内容
  motionshot doctor                                 检查 Node、ffmpeg 与模型配置

第一次用:motionshot doctor → motionshot studio → 在左下角「设置」里填模型密钥(任意 OpenAI 兼容接口)。
`

const [name = '', ...rest] = process.argv.slice(2)
if (!name || name === '--help' || name === '-h' || name === 'help') {
  console.log(HELP)
  process.exit(name ? 0 : 1)
}
const command = COMMANDS[name]
if (!command) {
  console.error(`没有这个命令:${name}\n\n${HELP}`)
  process.exit(1)
}
const [pack, entry] = command
// 包的入口解析出来是 …/src/index.ts;命令行入口与它同在 src/ 下
const target = pack ? join(dirname(require.resolve(pack)), entry) : here(`../src/${entry}`)
const child = spawn(process.execPath, ['--import', require.resolve('tsx/esm'), target, ...rest], { stdio: 'inherit' })
child.on('error', (error) => {
  console.error(`motionshot ${name} 没能启动:${error.message}`)
  process.exit(1)
})
child.on('close', (code) => process.exit(code ?? 1))

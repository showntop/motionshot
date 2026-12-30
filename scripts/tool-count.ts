// 工具数守卫:统计 agent 包注册的原子工具数,超过基线即失败(退出码 1)。
// 工具越多,模型的工具选择越难、每一轮的提示也越重:加工具要有意识,所以用基线把数量看住。
//   pnpm guard:tools              检查当前工具数是否超过基线
//   pnpm guard:tools --update     把当前工具数写回基线文件(提升基线用)
// 统计口径:agent 包暴露的全部工具注册表的唯一工具名——
//   TOOLS(做片主对话)∪ styleScopeTools(风格板对话)∪ workspaceScopeTools(工作区层对话)。
//   同名工具在不同对话层可以有不同的定义(比如风格板里的 ask_user),所以只在同一注册表内查重,跨层去重计数。
// 基线在 scripts/tool-count.baseline.json。提升基线的流程(显式、留痕):
//   1. 先确认新工具真的必要:能不能并进已有工具的参数,而不是再加一个名字;
//   2. 跑 pnpm guard:tools --update(或手改基线文件里的 count);
//   3. 单独一个提交改基线,提交说明写清加了什么工具、为什么必须加;
//   4. PR 里让评审的人专门看这个提交。
// 数的是真值:直接 import 源码取注册表,不做静态文本猜测。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { styleScopeTools, toolNames, workspaceScopeTools } from '../packages/agent/src/tools/index.js'

const here = import.meta.dirname
const baselineFile = join(here, 'tool-count.baseline.json')

// 同一注册表内重名是注册错误;跨注册表同名是分层设计,不算重复
const withinDuplicates = (label: string, names: string[]): string[] => {
  const dupes = names.filter((name, index) => names.indexOf(name) !== index)
  if (dupes.length > 0) console.error(`${label} 内工具名重复注册:${dupes.join('、')}`)
  return dupes
}
const registries: Array<[string, string[]]> = [
  ['TOOLS(做片主对话)', toolNames],
  ['styleScopeTools(风格板)', styleScopeTools.map((tool) => tool.name)],
  ['workspaceScopeTools(工作区层)', workspaceScopeTools.map((tool) => tool.name)],
]
const broken = registries.flatMap(([label, names]) => withinDuplicates(label, names))
if (broken.length > 0) process.exit(1)

const unique = new Set(registries.flatMap(([, names]) => names))
const count = unique.size

interface Baseline {
  count: number
  updatedAt?: string
  note?: string
}
const baseline = JSON.parse(readFileSync(baselineFile, 'utf8')) as Baseline

if (process.argv.includes('--update')) {
  writeFileSync(baselineFile, `${JSON.stringify({ ...baseline, count, updatedAt: new Date().toISOString() }, null, 2)}\n`)
  console.log(`基线已更新为 ${count}:单独提交这个文件,提交说明写清提升理由`)
  process.exit(0)
}

console.log(`agent 工具数(全部注册表去重):${count}(基线 ${baseline.count})`)
for (const [label, names] of registries) console.log(`  ${label}:${names.length}`)
if (count > baseline.count) {
  console.error(`超过基线:多了 ${count - baseline.count} 个工具。`)
  console.error('要加工具就走提升流程:pnpm guard:tools --update 之后单独提交基线文件,提交说明写清加了什么、为什么(见 scripts/tool-count.ts 顶部注释)。')
  process.exit(1)
}
if (count < baseline.count) console.log(`比基线少 ${baseline.count - count} 个:删了工具的话,顺手把基线降下来,守卫才贴身。`)

// 工具数守卫:统计 agent 包注册的原子工具数,超过基线即失败(退出码 1)。
// 工具越多,模型的工具选择越难、每一轮的提示也越重:加工具要有意识,所以用基线把数量看住。
//   pnpm guard:tools              检查当前工具数是否超过基线
//   pnpm guard:tools -- --verbose 额外打印三阶段典型/满载可见工具数、tools JSON 字符与系统提示能力简表收益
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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { capabilitySummary, createCapabilities } from '../packages/capabilities/src/index.js'
import { filmRecord, libraryStore, openDatabase, openSqlite } from '../packages/store/src/index.js'
import { compactCapabilitySummary } from '../packages/agent/src/agent.js'
import { audioSources } from '../packages/agent/src/audio.js'
import { addMemory } from '../packages/agent/src/context.js'
import { FilmWorkspace } from '../packages/agent/src/film-workspace.js'
import { writeMaterials } from '../packages/agent/src/materials.js'
import { systemPrompt } from '../packages/agent/src/prompt.js'
import { resolveFilmTools, shotWorkerTools, styleScopeTools, toolDefinitions, toolDefinitionsOf, toolNames, workspaceScopeTools, type FilmStage } from '../packages/agent/src/tools/index.js'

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

if (process.argv.includes('--verbose')) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'motionshot-tool-count-'))
  try {
    const makeWorkspace = (slug: string, options: { mode?: 'script' | 'visual'; full?: boolean } = {}): FilmWorkspace => {
      const dir = join(tempRoot, slug)
      mkdirSync(dir, { recursive: true })
      const db = openDatabase(openSqlite(':memory:'))
      const store = libraryStore(db.driver)
      const ws = store.createWorkspace({ slug: 'bench' })
      const film = store.createFilm({ workspaceId: ws.id, slug })
      const workspace = new FilmWorkspace(dir, filmRecord(db.driver, film.id))
      workspace.ensureFilm()
      if (options.mode) workspace.writeJson('film.json', { mode: options.mode })
      if (options.full) {
        writeMaterials(workspace, {
          items: [{ file: 'assets/ref.png', sha256: 'a', name: 'ref.png', kind: 'image', usage: 'material', decidedBy: 'user', reason: null, at: '2026-01-01T00:00:00.000Z' }],
        })
        workspace.setParts([{ id: 'p-01', title: '第一段', seconds: 120, status: 'todo' }])
        addMemory(workspace, { kind: 'term', text: '术语锚' })
        workspace.writeJson('research.json', { entries: [{ id: 'r1', claim: '示例事实', status: 'unsourced', at: '2026-01-01T00:00:00.000Z' }] })
      }
      return workspace
    }

    const typicalCaps = createCapabilities({ env: {}, audioSources: audioSources({}) })
    const fullCaps = createCapabilities({
      env: { PEXELS_API_KEY: 'k', MOTIONSHOT_IMAGE_KEY: 'k', MOTIONSHOT_FREESOUND_KEY: 'k' },
      audioSources: audioSources({}),
    })

    const allChars = JSON.stringify(toolDefinitions).length
    const promptBaseChars = systemPrompt({ references: [], externalStyles: null }).length
    const fullCapChars = JSON.stringify(capabilitySummary(typicalCaps)).length
    const compactCapChars = JSON.stringify(compactCapabilitySummary(typicalCaps)).length

    console.log(`\n全量 TOOLS JSON:${allChars} 字`)
    console.log(`系统提示能力摘要:${fullCapChars} → ${compactCapChars} 字(节省 ${fullCapChars - compactCapChars} 字/步;不含参考的系统提示基体 ${promptBaseChars} 字)`)

    const report = (label: string, workspace: FilmWorkspace, caps: ReturnType<typeof createCapabilities>, stage: FilmStage): void => {
      const resolved = resolveFilmTools(workspace, caps, stage)
      const chars = JSON.stringify(toolDefinitionsOf(resolved)).length
      const delta = ((chars - allChars) / allChars * 100).toFixed(1)
      console.log(`  ${label.padEnd(26)} ${String(resolved.length).padStart(2)} 具 | ${String(chars).padStart(6)} 字 (${delta}%)`)
    }

    console.log('\n三阶段典型短片(默认能力:edge TTS + synth 音频、无附件、短片):')
    const typicalScript = makeWorkspace('typical-script', { mode: 'script' })
    const typicalVisual = makeWorkspace('typical-visual', { mode: 'visual' })
    report('plan (策划期)', typicalScript, typicalCaps, 'plan')
    report('produce (制作期·文案驱动)', typicalScript, typicalCaps, 'produce')
    report('produce (制作期·画面驱动)', typicalVisual, typicalCaps, 'produce')
    report('deliver (交付期·文案驱动)', typicalScript, typicalCaps, 'deliver')
    report('deliver (交付期·画面驱动)', typicalVisual, typicalCaps, 'deliver')

    console.log('\n三阶段满载(全能力 + 用户附件 + 长片分段/记忆 + 事实台账):')
    const fullWs = makeWorkspace('full-script', { mode: 'script', full: true })
    report('plan (满载)', fullWs, fullCaps, 'plan')
    report('produce (满载)', fullWs, fullCaps, 'produce')
    report('deliver (满载)', fullWs, fullCaps, 'deliver')

    const workerNoAttach = shotWorkerTools(typicalScript)
    const workerWithAttach = shotWorkerTools(fullWs)
    console.log('\n写手工具(shotWorkerTools):')
    console.log(`  无用户附件: ${workerNoAttach.length} 具 | ${JSON.stringify(toolDefinitionsOf(workerNoAttach)).length} 字`)
    console.log(`  有用户附件: ${workerWithAttach.length} 具 | ${JSON.stringify(toolDefinitionsOf(workerWithAttach)).length} 字`)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

if (count > baseline.count) {
  console.error(`超过基线:多了 ${count - baseline.count} 个工具。`)
  console.error('要加工具就走提升流程:pnpm guard:tools --update 之后单独提交基线文件,提交说明写清加了什么、为什么(见 scripts/tool-count.ts 顶部注释)。')
  process.exit(1)
}
if (count < baseline.count) console.log(`比基线少 ${baseline.count - count} 个:删了工具的话,顺手把基线降下来,守卫才贴身。`)

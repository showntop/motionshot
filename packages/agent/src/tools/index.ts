// @motionshot/agent — 原子工具。工具同步有序执行,每次修改立即落盘;
// 失败返回 ok:false 加可读 error(校验失败给 issues),由模型自己修,不抛异常。
// agent 只能"申请"门禁,不能"批准":批准只能来自用户(agent.ts 在用户答复后才写检查点)。
import { assetTools } from './assets.js'
import { beatTools } from './beats.js'
import { checkTools } from './checks.js'
import { creditTools } from './credits.js'
import { engineTools } from './engine.js'
import { shotTools } from './shots.js'
import { styleScopeTools, styleTools } from './styles.js'
import { filmTools } from './film.js'
import { fontTools } from './fonts.js'
import { libTools } from './libs.js'
import { materialTools } from './materials.js'
import { mixTools } from './mix.js'
import { memoryTools } from './memory.js'
import { partTools } from './parts.js'
import { recallTools } from './recall.js'
import { referenceTools } from './references.js'
import { researchTools } from './research.js'
import { scriptTools } from './script.js'
import { createFilmTool, updateFilmTool, workspaceScopeTools, workspaceTools } from './workspace.js'
import { subtitleTools } from './subtitles.js'
import { videoTools } from './video.js'
import { voiceTools } from './voice.js'
import { fail, invalidArgs, validateArgs, type ToolContext, type ToolDefinition, type ToolRun } from './shared.js'

export * from './shared.js'
export * from './beats.js'
export { workspaceScopeTools, styleScopeTools }

const TOOLS: ToolDefinition[] = [...workspaceTools, ...referenceTools, ...videoTools, ...researchTools, ...memoryTools, ...recallTools, ...materialTools, ...assetTools, ...filmTools, ...mixTools, ...checkTools, ...scriptTools, ...beatTools, ...engineTools, ...shotTools, ...creditTools, ...subtitleTools, ...libTools, ...fontTools, ...partTools, ...voiceTools, createFilmTool, updateFilmTool]

// 这里没有"撤销"工具:撤销只属于用户(工作台与命令行),agent 的循环里没有回头路,也就不会拿它绕过门禁。

export const toolDefinitionsOf = (tools: ToolDefinition[] = TOOLS): Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> =>
  tools.map((tool) => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.parameters } }))

export const toolDefinitions = toolDefinitionsOf()

export const toolNames = TOOLS.map((tool) => tool.name)

/**
 * 并行写镜头的写手只给这几个工具:写自己那几页、读片子里的文件与参考、出静帧自己看。
 * 剪辑单、旁白、配乐、素材、门禁、渲染成片与体检都不给:那些是全片共用的,几个写手同时动会互相踩,
 * 由主对话在写手收工之后统一做。
 */
const SHOT_WORKER_TOOL_NAMES = ['write_file', 'edit_file', 'read_file', 'list_files', 'render_stills', 'recall', 'list_references', 'read_reference', 'list_materials', 'get_workspace'] as const

export const shotWorkerTools = (): ToolDefinition[] => {
  const wanted = new Set<string>(SHOT_WORKER_TOOL_NAMES)
  const tools = TOOLS.filter((tool) => wanted.has(tool.name))
  // 少给一个就是配置错了:写手没有 write_file / edit_file 什么都做不了,少了 render_stills 就只能盲写
  if (tools.length !== SHOT_WORKER_TOOL_NAMES.length) throw new Error(`写手的工具清单对不上:${SHOT_WORKER_TOOL_NAMES.filter((name) => !tools.some((tool) => tool.name === name)).join('、')}`)
  return tools
}

/**
 * 这批工具里哪些是只读的(读文件、查清单、算一算)。
 * 只读工具不参与"同一个调用重复发"的拦截:重读没有副作用,拦它只会把模型逼去换假参数绕路。
 */
export const readOnlyToolNames = (tools: ToolDefinition[] = TOOLS): Set<string> => new Set(tools.filter((tool) => tool.readOnly === true).map((tool) => tool.name))

/** 执行一个工具;参数错、环境错都在这里变成 ok:false。tools 给出时只认这批工具(工作区层的对话只给工作区层的) */
export async function executeTool(name: string, raw: unknown, ctx: ToolContext, tools: ToolDefinition[] = TOOLS): Promise<ToolRun> {
  const tool = tools.find((item) => item.name === name)
  if (!tool) return fail(`没有这个工具:${name}`, undefined, { code: 'unknown_tool' })
  const args = (raw ?? {}) as Record<string, unknown>
  // 参数先按声明的形状过一遍:缺必填、类型不对、多余的键都在这里说清,不让工具自己抛一句没头没尾的错
  const problems = validateArgs(tool, args)
  if (problems.length > 0) return invalidArgs(tool, problems)
  try {
    return await tool.run(args, ctx)
  } catch (error) {
    return fail(error, undefined, { code: 'tool_error' })
  }
}

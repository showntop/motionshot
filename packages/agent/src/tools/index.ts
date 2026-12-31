// @motionshot/agent — 原子工具。工具同步有序执行,每次修改立即落盘;
// 失败返回 ok:false 加可读 error(校验失败给 issues),由模型自己修,不抛异常。
// agent 只能"申请"门禁,不能"批准":批准只能来自用户(agent.ts 在用户答复后才写检查点)。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Capabilities } from '@motionshot/capabilities'
import { STORYBOARD_FILE } from '@motionshot/protocol'
import { readMemory, readVoiceIndex } from '../context.js'
import type { FilmWorkspace } from '../film-workspace.js'
import { readMaterials } from '../materials.js'
import { modeOf } from '../script.js'
import { assetTools } from './assets.js'
import { checkTools } from './checks.js'
import { creditTools } from './credits.js'
import { engineTools } from './engine.js'
import { shotTools } from './shots.js'
import { styleScopeTools } from './styles.js'
import { filmTools } from './film.js'
import { fontTools } from './fonts.js'
import { libTools } from './libs.js'
import { materialTools } from './materials.js'
import { mixTools } from './mix.js'
import { memoryTools } from './memory.js'
import { partTools } from './parts.js'
import { recallTools } from './recall.js'
import { referenceTools } from './references.js'
import { researchCount, researchTools } from './research.js'
import { scriptTools } from './script.js'
import { createFilmTool, updateFilmTool, workspaceScopeTools, workspaceTools } from './workspace.js'
import { voiceTools } from './voice.js'
import { fail, invalidArgs, tryRead, validateArgs, type ToolContext, type ToolDefinition, type ToolRun } from './shared.js'

export * from './shared.js'
export * from './beats.js'
export { workspaceScopeTools, styleScopeTools }

const TOOLS: ToolDefinition[] = [...workspaceTools, ...referenceTools, ...researchTools, ...memoryTools, ...recallTools, ...materialTools, ...assetTools, ...filmTools, ...mixTools, ...checkTools, ...scriptTools, ...engineTools, ...shotTools, ...creditTools, ...libTools, ...fontTools, ...partTools, ...voiceTools, createFilmTool, updateFilmTool]
const ALL_TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name))

/** 做片主对话的粗粒度三阶段:策划与文案(plan) → 制作与剪辑(produce) → 审片与交付(deliver) */
export type FilmStage = 'plan' | 'produce' | 'deliver'

const STAGE_RANK: Record<FilmStage, number> = { plan: 0, produce: 1, deliver: 2 }

/** 两阶段取靠后的那一个:保证同一轮内只单调前进,不因中间状态反复横跳破坏前缀缓存 */
export function maxFilmStage(a: FilmStage, b: FilmStage): FilmStage {
  return STAGE_RANK[a] >= STAGE_RANK[b] ? a : b
}

function hasSampleOutput(workspace: FilmWorkspace): boolean {
  const dir = join(workspace.stateDir, 'samples')
  if (!existsSync(dir)) return false
  try {
    return readdirSync(dir).some((name) => name.endsWith('.mp4'))
  } catch {
    return false
  }
}

function hasShotPages(workspace: FilmWorkspace): boolean {
  const dir = join(workspace.home, 'shots')
  if (!existsSync(dir)) return false
  try {
    return readdirSync(dir).some((name) => name.endsWith('.html'))
  } catch {
    return false
  }
}

function clipCountOf(workspace: FilmWorkspace): number {
  return tryRead(workspace)?.project.film.tracks.reduce((sum, track) => sum + track.clips.length, 0) ?? 0
}

/** 按磁盘与库里的持久状态判断片子当前所处阶段 */
export function filmStageOf(workspace: FilmWorkspace): FilmStage {
  if (workspace.rendered() !== null || hasSampleOutput(workspace) || workspace.reviewRounds() > 0 || existsSync(workspace.path(workspace.outName()))) {
    return 'deliver'
  }
  if (
    workspace.approved('script') ||
    workspace.approved('look') ||
    existsSync(workspace.path(STORYBOARD_FILE)) ||
    hasShotPages(workspace) ||
    clipCountOf(workspace) > 0 ||
    readVoiceIndex(workspace).length > 0 ||
    Object.keys(workspace.stillsByShot()).length > 0
  ) {
    return 'produce'
  }
  return 'plan'
}

/** 当前能力里是否有可用的旁白默认入口 */
function ttsAvailable(capabilities: Capabilities): boolean {
  return Boolean(capabilities.tts.providers[capabilities.tts.default])
}

/** 当前能力里是否有可用的音频检索来源(如 Freesound / Jamendo) */
function audioSearchAvailable(capabilities: Capabilities): boolean {
  return capabilities.audio.list(undefined, 'search').some((source) => source.available)
}

/** 仅策划期(plan)暴露的工具 */
const PLAN_ONLY_TOOLS = new Set(['propose_options', 'update_workspace', 'update_film'])
/** 制作期(produce)与交付期(deliver)暴露的工具(策划期隐藏) */
const PRODUCE_OR_DELIVER_TOOLS = new Set([
  'generate_voice',
  'voice_cues',
  'get_media',
  'make_audio',
  'find_audio',
  'mix_audio',
  'use_lib',
  'use_font',
  'put_film',
  'patch_film',
  'render_stills',
  'render_film',
])
/** 仅制作期(produce)暴露的工具 */
const PRODUCE_ONLY_TOOLS = new Set(['list_voices', 'write_shots'])
/** 仅交付期(deliver)暴露的工具 */
const DELIVER_ONLY_TOOLS = new Set(['review_film', 'deliver_assets', 'save_engine'])
/** 策划期与交付期暴露、制作期隐藏的工具 */
const PLAN_OR_DELIVER_TOOLS = new Set(['create_film'])

/**
 * 三层动态按需暴露(纯函数,不改 TOOLS 静态注册表):
 *  1) 会话静态·能力裁剪:未配置的能力对应工具直接隐藏(0 缓存失效);
 *  2) 轮内不变·上下文裁剪:无附件/无长片分段与记忆/画面驱动无旁白时按需隐藏;
 *  3) 粗粒度·单调三阶段跃迁:plan → produce → deliver,传入 floorStage 保证轮内只前进不回退。
 * 三条产品宪法永不削弱:ask_user 与 request_approval 恒暴露,绝不隐藏。
 */
export function resolveFilmTools(workspace: FilmWorkspace, capabilities: Capabilities, floorStage?: FilmStage): ToolDefinition[] {
  const detected = filmStageOf(workspace)
  const stage = floorStage ? maxFilmStage(floorStage, detected) : detected

  const hasMedia = capabilities.stock.available || capabilities.image.available
  const hasAudioSearch = audioSearchAvailable(capabilities)
  const hasTts = ttsAvailable(capabilities)
  const hasAudioGen = capabilities.audio.available

  const attachments = readMaterials(workspace).items.length
  const parts = workspace.parts().length
  const memory = readMemory(workspace).entries.length
  const research = researchCount(workspace)
  const mode = modeOf(workspace)
  const voices = readVoiceIndex(workspace).length

  return TOOLS.filter((tool) => {
    const { name } = tool
    // 宪法红线:ask_user / request_approval 永不隐藏
    if (name === 'ask_user' || name === 'request_approval') return true

    // 第 1 层:会话静态·能力裁剪
    if (name === 'get_media' && !hasMedia) return false
    if (name === 'find_audio' && !hasAudioSearch) return false
    if ((name === 'list_voices' || name === 'generate_voice' || name === 'voice_cues') && !hasTts) return false
    if (name === 'make_audio' && !hasAudioGen) return false

    // 第 2 层:轮内不变·上下文裁剪
    if ((name === 'list_materials' || name === 'set_material_usage') && attachments === 0) return false
    if ((name === 'add_memory' || name === 'read_memory') && parts === 0 && memory === 0) return false
    if (name === 'voice_cues' && mode === 'visual' && voices === 0) return false

    // 第 3 层:三阶段跃迁裁剪(deliver 保留 patch_script / generate_voice / use_lib / use_font / create_film 等返修工具)
    if (PLAN_ONLY_TOOLS.has(name)) return stage === 'plan'
    if (PRODUCE_ONLY_TOOLS.has(name)) return stage === 'produce'
    if (PRODUCE_OR_DELIVER_TOOLS.has(name)) return stage === 'produce' || stage === 'deliver'
    if (DELIVER_ONLY_TOOLS.has(name)) return stage === 'deliver'
    if (PLAN_OR_DELIVER_TOOLS.has(name)) return stage === 'plan' || stage === 'deliver'
    if (name === 'plan_parts') return stage === 'plan' || parts > 0
    if (name === 'add_research' || name === 'read_research') return stage === 'plan' || research > 0

    return true
  })
}

/** 友好阶段/能力报错指引:告诉模型为什么暂不可用以及如何解锁 */
function unavailableHint(name: string, workspace: FilmWorkspace, capabilities: Capabilities): string {
  if (name === 'get_media' && !capabilities.stock.available && !capabilities.image.available) {
    return '未配置素材检索(PEXELS_API_KEY)或图片生成(MOTIONSHOT_IMAGE_KEY)能力,请继续用代码画面实现。'
  }
  if (name === 'find_audio' && !audioSearchAvailable(capabilities)) {
    return '未配置音频检索来源(Freesound / Jamendo),请用 make_audio 生成配乐或音效。'
  }
  if ((name === 'list_voices' || name === 'generate_voice' || name === 'voice_cues') && !ttsAvailable(capabilities)) {
    return '当前未配置可用的旁白(TTS)能力,请继续制作无旁白版本或检查旁白供应商配置。'
  }
  if (name === 'make_audio' && !capabilities.audio.available) {
    return '当前未配置可用的音频生成来源,请检查音频能力配置。'
  }
  if ((name === 'list_materials' || name === 'set_material_usage') && readMaterials(workspace).items.length === 0) {
    return '当前片子没有用户上传的附件,无需调用附件工具。'
  }
  if ((name === 'add_memory' || name === 'read_memory') && workspace.parts().length === 0 && readMemory(workspace).entries.length === 0) {
    return '当前为短片(未拆段且无短记忆),无需使用短记忆工具;超过 5 分钟的长片先 plan_parts 拆段后自动解锁。'
  }
  if (name === 'voice_cues' && modeOf(workspace) === 'visual' && readVoiceIndex(workspace).length === 0) {
    return '当前为画面驱动且尚无旁白,无需换算词时间;先 generate_voice 合成旁白后自动解锁。'
  }
  const stage = filmStageOf(workspace)
  if (DELIVER_ONLY_TOOLS.has(name)) {
    return `${name} 需先完成 render_film 产出样片或成片进入交付阶段(deliver)后自动解锁。`
  }
  if (PRODUCE_OR_DELIVER_TOOLS.has(name) || PRODUCE_ONLY_TOOLS.has(name)) {
    if (stage === 'plan') {
      return `${name} 在制作阶段(produce)解锁:文案驱动需先写好 script.md 并通过 request_approval(stage="script") 确认;画面驱动需先写出 storyboard.md 或镜头页。`
    }
    if (name === 'list_voices') return '当前已进入交付阶段(deliver),全片音色已固定;返修单拍旁白请直接调用 generate_voice。'
    if (name === 'write_shots') return '当前已进入交付阶段(deliver),返修局部镜头请用 edit_file 或 write_file 直接修改。'
  }
  if (PLAN_ONLY_TOOLS.has(name)) {
    return `${name} 仅在策划阶段(plan)可用;当前已进入 ${stage} 阶段,如需确认改动请使用 ask_user 或 request_approval。`
  }
  if (name === 'create_film' && stage === 'produce') {
    return '制作阶段(produce)暂不暴露 create_film;如需新开片子或变体,请在策划阶段(plan)或交付阶段(deliver)调用。'
  }
  if (name === 'plan_parts') {
    return '当前为短片(未在策划阶段拆段),无需使用 plan_parts。'
  }
  if (name === 'add_research' || name === 'read_research') {
    return '当前片子未建立事实台账(研究工具仅在策划阶段或已有台账时暴露)。'
  }
  return `当前阶段(${stage})或能力配置下暂未启用 ${name},按流程推进后会自动解锁。`
}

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
const SHOT_WORKER_TOOL_NAMES = ['write_file', 'edit_file', 'read_file', 'list_files', 'render_stills', 'recall', 'read_reference', 'list_materials', 'get_workspace'] as const

export const shotWorkerTools = (workspace?: FilmWorkspace): ToolDefinition[] => {
  const wanted = new Set<string>(SHOT_WORKER_TOOL_NAMES)
  // 写手动态裁剪:传入工作区且无用户附件时隐藏 list_materials(9 具 → 8 具)
  const dropMaterials = workspace !== undefined && readMaterials(workspace).items.length === 0
  if (dropMaterials) wanted.delete('list_materials')
  const tools = TOOLS.filter((tool) => wanted.has(tool.name))
  // 少给一个就是配置错了:写手没有 write_file / edit_file 什么都做不了,少了 render_stills 就只能盲写
  if (tools.length !== wanted.size) throw new Error(`写手的工具清单对不上:${[...wanted].filter((name) => !tools.some((tool) => tool.name === name)).join('、')}`)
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
  if (!tool) {
    if ((ctx.scope ?? 'film') === 'film' && ALL_TOOL_NAMES.has(name)) {
      const hint = unavailableHint(name, ctx.workspace, ctx.capabilities)
      return fail(`当前阶段或能力暂不可用工具 ${name}:${hint}`, undefined, { code: 'stage_unavailable', retry_hint: hint })
    }
    return fail(`没有这个工具:${name}`, undefined, { code: 'unknown_tool' })
  }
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

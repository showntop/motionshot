// @motionshot/agent — 原子工具 + OpenAI 兼容工具循环 + 片子工作区。
export * from './agent.js'
export * from './audio.js'
export * from './director.js'
export * from './shots.js'
export * from './llm.js'
export * from './providers.js'
export * from './reviewer.js'
export * from './script.js'
export { readVoiceIndex, voicesByBeat } from './context.js'
export * from './tools/index.js'
export * from './film-workspace.js'
export * from './conversation.js'
export * from './retention.js'
export * from './cost.js'
export * from './beats.js'
export {
  MAX_ATTACHMENTS,
  attachmentsSummary,
  materialsReport,
  readMaterials,
  storeAttachments,
  usageLabel,
  usageOf,
  writeMaterials,
  type DecidedBy,
  type MaterialItem,
  type MaterialKind,
  type MaterialReportRow,
  type MaterialUsage,
  type MaterialsManifest,
  type MaterialsReport,
  type StoredAttachment,
} from './materials.js'
export type { PromptContext } from './prompt.js'
export { systemPrompt, workspaceSystemPrompt, styleSystemPrompt, shotWorkerPrompt } from './prompt.js'

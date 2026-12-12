// @motionshot/studio — 启动工作台:
//   pnpm studio --port 8787            库根缺省是当前目录(库在 <当前目录>/.motionshot/);--root 可指别处
// 没有 LLM 密钥也能启动,只是 agent 端点返回 503(可浏览已有项目与成片);
// 模型密钥与可选项在左下角「设置」里填,写进 .env(缺省当前目录,--env 可指定),保存后立刻生效。
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { audioSources, llmFromEnv, qualityProfile } from '@motionshot/agent'
import { createCapabilities } from '@motionshot/capabilities'
import { libraryRoot, listWorkspaces } from '@motionshot/protocol'
import { libraryService, openLibraryDatabase } from '@motionshot/store'
import { SETTING_KEYS } from './settings.js'
import { startStudioServer } from './server.js'

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      root: { type: 'string', default: '.' },
      port: { type: 'string', default: '8787' },
      host: { type: 'string', default: '127.0.0.1' },
      'max-steps': { type: 'string', default: String(qualityProfile().maxSteps) },
      env: { type: 'string', default: '.env' },
    },
  })

  // 启动前就在环境变量里的设置项先记下来:.env 覆盖不了它们(loadEnvFile 不动已有的变量)
  const envFromShell = SETTING_KEYS.filter((key) => process.env[key] !== undefined)
  const envFile = resolve(values.env ?? '.env')
  try {
    process.loadEnvFile(envFile)
  } catch {
    // 没有 .env 时继续用进程环境变量
  }
  // base 是用户给的目录,库在它的 .motionshot/ 之下;startStudioServer 收的也是 base,别把库目录再传给它
  const base = values.root ?? '.'
  const root = libraryRoot(base)
  const llm = llmFromEnv(process.env) ?? undefined
  const capabilities = createCapabilities({ audioSources: audioSources() })
  // 空库也要有入口:一个工作区都没有时先建默认工作区,顶栏下拉不会空着
  if (listWorkspaces(root).length === 0) {
    // 库只在 bootstrap 这一下开一次;服务启动后自己会再开一个连接
    const database = openLibraryDatabase(root)
    try {
      libraryService(root, database.driver).createWorkspace({ name: 'default', info: { title: '默认工作区' } })
      console.log('工作区库是空的,已建默认工作区:default')
    } catch (error) {
      console.error(`没能建默认工作区:${error instanceof Error ? error.message : String(error)}`)
    } finally {
      database.close()
    }
  }
  const studio = await startStudioServer({
    rootDir: base,
    host: values.host ?? '127.0.0.1',
    port: Number(values.port ?? 8787) || 8787,
    maxSteps: Number(values['max-steps'] ?? qualityProfile().maxSteps) || qualityProfile().maxSteps,
    capabilities,
    ...(llm ? { llm } : {}),
    envFile,
    envFromShell,
  })

  console.log(`Motionshot Studio: ${studio.url}`)
  console.log(`库根:${root}`)
  console.log(`配置文件:${envFile}`)
  const ttsProviders = Object.keys(capabilities.tts.providers)
  const audioReady = capabilities.audio.list().filter((source) => source.available).map((source) => source.id)
  console.log(
    `LLM: ${llm ? 'on' : 'off(仅浏览)'}  stock: ${capabilities.stock.available ? 'on' : 'off'}  image: ${capabilities.image.available ? 'on' : 'off'}  tts: ${ttsProviders.length > 0 ? `${capabilities.tts.default}(${ttsProviders.join('/')})` : 'off'}  audio: ${audioReady.length > 0 ? audioReady.join('/') : 'off'}`,
  )

  const shutdown = async (): Promise<void> => {
    await studio.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
})

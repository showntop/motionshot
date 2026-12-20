// @motionshot/store — 命令行导入:把一部片子从目录搬进库:
//   motionshot import --source <目录> [--root <目录> --workspace <名> --name <名>]
// 带 state.json 的导出包整份导入(UUID、门禁、手改、对话与渲染记录保持不变);
// 没有 state.json 的普通片子目录只导内容,按目录名或片名新开一部。
// 库在 <root>/.motionshot/ 之下,与工作台用的是同一个库。
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { libraryRoot } from '@motionshot/protocol'
import { openLibraryDatabase } from './database.js'
import { libraryService } from './library.js'

const USAGE = '用法:motionshot import --source <目录> [--root <目录>] [--workspace <名>] [--name <名>]'

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      root: { type: 'string', default: '.' },
      workspace: { type: 'string' },
      name: { type: 'string' },
    },
  })
  const source = values.source?.trim()
  if (!source) {
    console.error(USAGE)
    process.exitCode = 1
    return
  }
  const root = libraryRoot(values.root ?? '.')
  const database = openLibraryDatabase(root)
  try {
    const imported = libraryService(root, database.driver).importFilm({
      source: resolve(source),
      ...(values.workspace?.trim() ? { workspace: values.workspace.trim() } : {}),
      ...(values.name?.trim() ? { name: values.name.trim() } : {}),
    })
    console.log(`已导入:${imported.workspace.slug}/${imported.film.slug} → ${join(root, imported.workspace.slug, imported.film.slug)}`)
    if (!imported.withState) {
      console.log('源目录没有 state.json:只搬了内容(画面、剪辑单、素材、.state/);门禁、手改、决定、对话与渲染记录没有跟过来')
    }
  } finally {
    database.close()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})

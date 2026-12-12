// @motionshot/protocol — 目录约定:库根与每个对象自己的状态目录。
// 全工程只认这两个名字,不再各写各的字面量。
import { join, resolve } from 'node:path'

/** 整个库就在 <库根>/.motionshot/ 之下:工作区、片子与库文件(db/)都在里面 */
export const LIBRARY_DIR = '.motionshot'

/**
 * 每个对象(工作区、片子)自己的状态目录,内容与状态在同一个文件夹里用它隔开。
 * 必须是点前缀:分段缓存键、全片缓存键与源文件清单都按「. 开头」跳过目录,
 * 状态一旦平铺,每次写状态都会让整片的缓存失效。
 */
export const STATE_DIR = '.state'

/** 用户给的库根(缺省 ./films)→ 库的实际目录 */
export function libraryRoot(baseDir: string): string {
  return join(resolve(baseDir), LIBRARY_DIR)
}

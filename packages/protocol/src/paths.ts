// @motionshot/protocol — 目录约定:库根与每个对象自己的状态目录。
// 全工程只认这两个名字,不再各写各的字面量。
import { join, resolve } from 'node:path'

/** 整个库就在 <库根>/.motionshot/ 之下:工作区、片子与库文件(db/)都在里面 */
export const LIBRARY_DIR = '.motionshot'

/** 库级风格库目录:与工作区同级,在 <库根>/.motionshot/ 之下 */
export const STYLES_DIR = 'styles'

/**
 * 每个对象(工作区、片子)自己的状态目录,内容与状态在同一个文件夹里用它隔开。
 * 必须是点前缀:分段缓存键、全片缓存键与源文件清单都按「. 开头」跳过目录,
 * 状态一旦平铺,每次写状态都会让整片的缓存失效。
 */
export const STATE_DIR = '.state'

/** 用户给的库根(缺省当前目录)→ 库的实际目录 */
export function libraryRoot(baseDir: string): string {
  return join(resolve(baseDir), LIBRARY_DIR)
}

/**
 * 旁白锚点表:页面用 <script src="../voice.js"> 读它,voice_cues 写它。
 * 建片时就落一份空表——页面先写、旁白后合成是正常顺序,文件不存在会让渲染器把整批静帧判失败,
 * 模型不该为了这个去记写入顺序,更不该临时删掉引用。
 */
export const VOICE_FILE = 'voice.js'
export const VOICE_STUB = `// 由 voice_cues 生成,不要手改。还没有旁白时这是一份空表:页面读 window.VOICE.shots 取不到词,按写死的秒数画。
window.VOICE = { "fingerprint": "", "shots": {}, "missing": [] };
`

/**
 * 一部片子的需求(brief)最多存多少字符。
 * 用户第一句话经常就是整篇口播稿,截掉一半等于把需求丢了;给一个够大的上限,只防有人粘进一整本书。
 * 全工程只认这一个常量:工作台写 film.json 与 update_film 用同一个。
 */
export const BRIEF_MAX = 20_000

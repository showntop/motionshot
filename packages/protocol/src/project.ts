// @motionshot/protocol — 项目读写与约定校验。项目 = 一个文件夹;film.html 是唯一剪辑单。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pinyin } from 'pinyin-pro'
import {
  clipLength,
  parseFilm,
  serializeFilm,
  type Clip,
  type FilmDoc,
  type Issue,
} from './film-doc.js'
import { STATE_DIR } from './paths.js'

export const FILM_FILE = 'film.html'

/** 协议之外、我们不检查的状态目录 */
const STATE_DIRS = new Set(['.openfilm', STATE_DIR, '.git', 'node_modules'])
/** 片子根上的成片与导出字幕:产物名跟着片名走,不受全小写约束 */
const OUTPUT_FILE = /\.(?:mp4|mov|webm|srt|vtt)$/i
/** 项目文件能用的字符:小写字母、数字、连字符、下划线、点与斜杠 */
const FILE_NAME_CHARS = /[a-z0-9._/-]/

/**
 * 写入前查文件名,返回问题说明(没问题返回 null)。
 * 只查小写不够:shot>01.html、my file.html 这类名字能落盘,但谁也不会去读它,只能靠事后删掉。
 * 豁免与 readProject 的全小写检查一致:第三方库(assets/lib)与片子根上的成片、字幕。
 */
export function fileNameProblem(file: string): string | null {
  if (file.startsWith('assets/lib/')) return null
  if (!file.includes('/') && OUTPUT_FILE.test(file)) return null
  if (file !== file.toLowerCase()) return `文件名必须全小写:${file}`
  const odd = [...new Set([...file].filter((char) => !FILE_NAME_CHARS.test(char)))]
  if (odd.length > 0) return `文件名里有不能用的字符 ${odd.map((char) => JSON.stringify(char)).join('、')}:${file}。片子里的路径只用小写字母、数字、连字符、下划线、点与斜杠`
  return null
}
/**
 * 把给来的路径规范成项目能用的:小写、中文转无声调拼音、其余不能用的字符换成连字符。
 * 名字不对时直接改好,调用方把改后的名字回给模型——硬拒只会让模型白费一轮,还常常重犯。
 * 豁免与 fileNameProblem 一致:assets/lib 下的第三方库与片子根上的成片、字幕。
 */
export function normalizeFileName(file: string): string {
  if (fileNameProblem(file) === null) return file
  return file
    .split('/')
    .map((segment) => {
      const romanized = pinyin(segment, { toneType: 'none', type: 'array', nonZh: 'consecutive' }).join('')
      const cleaned = romanized
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '')
      return cleaned || 'file'
    })
    .join('/')
}
/** 不标镜头 id 的声音片段(配乐、音效)应放在这条轨道 */
const SOUND_TRACK = 'sound'

/** 页面声明的时长。前面不能是连字符或字母数字:transition-duration / animation-duration 不是它 */
const PAGE_DURATION = /(?<![-\w])duration\s*:\s*(\d+(?:\.\d+)?)/

export interface Project {
  dir: string
  film: FilmDoc
}

export interface ReadResult {
  project: Project
  issues: Issue[]
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function listFiles(dir: string, root = dir, out: string[] = []): string[] {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    const full = join(dir, name)
    let info
    try {
      info = statSync(full)
    } catch {
      continue
    }
    if (info.isDirectory()) {
      if (STATE_DIRS.has(name)) continue
      listFiles(full, root, out)
    } else out.push(relative(root, full).split(sep).join('/'))
  }
  return out
}

interface PageFacts {
  duration: number | null
}

/** 读镜头页面:只取 duration 字面量与契约线索,不执行页面 */
export function readPage(path: string): PageFacts & { text: string } {
  const text = readText(path) ?? ''
  const match = PAGE_DURATION.exec(text)
  return { duration: match ? Number(match[1]) : null, text }
}

/**
 * 读项目并做结构校验(不需要浏览器):
 * 文件存在、路径在项目内、全小写、起止与淡入淡出合法、声画按镜头 id 成对。
 * 页面能不能画、引用了什么,不在这里判——那是渲染器加载过才算数的事。
 * 返回 issues 而不是抛错:由调用方(agent)自己修。
 */
export function readProject(projectDir: string): ReadResult {
  const dir = resolve(projectDir)
  const html = readText(join(dir, FILM_FILE))
  if (html === null) throw new Error(`项目没有 ${FILM_FILE}:${dir}`)
  const { doc, issues } = parseFilm(html)

  for (const file of listFiles(dir)) {
    // assets/lib 下是工具放进去的第三方库:文件名由包决定(LICENSE、KaTeX_*.woff2),
    // 改名会破坏包内 CSS 的相对引用,所以只校验用户与 agent 写的项目文件
    if (file.startsWith('assets/lib/')) continue
    // 片子根上的成片与导出字幕是交给用户看的产物,名字本来就该跟着片名走(中文、大小写都正常);
    // 全小写只管项目文件(页面、剪辑单、timeline.js、assets 下的素材),它们参与缓存键与跨平台路径
    if (!file.includes('/') && OUTPUT_FILE.test(file)) continue
    const base = file.split('/').pop()!
    if (base !== base.toLowerCase()) {
      issues.push({ level: 'error', code: 'file_name', message: `文件名必须全小写:${file}`, file })
    }
  }

  const pageFacts = new Map<string, PageFacts | null>()
  const factsOf = (src: string): PageFacts | null => {
    if (!pageFacts.has(src)) pageFacts.set(src, readPage(resolve(dir, src)))
    return pageFacts.get(src) ?? null
  }
  const pageShots = new Set<string>()
  for (const track of doc.tracks) {
    for (const clip of track.clips) {
      if (clip.kind === 'page' && clip.shot) pageShots.add(clip.shot)
    }
  }

  for (const track of doc.tracks) {
    // 只放声音的轨道(配乐、音效各一条或合在一起)可以放不标镜头的音频;和画面混在同一条轨道才提醒
    const audioOnly = track.clips.every((clip) => clip.kind === 'audio')
    for (const clip of track.clips) {
      const tag = `片段 ${clip.id}`
      if (resolve(dir, clip.src) !== dir && !resolve(dir, clip.src).startsWith(dir + sep)) {
        issues.push({ level: 'error', code: 'outside_project', message: `${tag} 引用了项目外的路径:${clip.src}`, clipId: clip.id })
        continue
      }
      // 页面内容只在 factsOf 里按需读(取 duration 字面量);这里只确认文件在不在——
      // 读一份几十兆的成片当文本解析,每部片子每次都要花几百毫秒
      if (!existsSync(resolve(dir, clip.src))) {
        issues.push({ level: 'error', code: 'missing_file', message: `${tag} 找不到文件:${clip.src}`, file: clip.src, clipId: clip.id })
        continue
      }
      if (clip.start !== null && clip.end !== null && clip.end <= clip.start) {
        issues.push({ level: 'error', code: 'bad_time', message: `${tag} 的 #t= 结束时间不大于开始时间`, clipId: clip.id })
      }
      if (clip.at < 0) {
        issues.push({ level: 'error', code: 'bad_time', message: `${tag} 的 at 不能为负`, clipId: clip.id })
      }

      if (clip.kind === 'page') {
        // 页面能不能画出画面、引用了什么,只有渲染器加载过才算数:静态扫文本既会误拒合法写法
        // (frame:function(t)、箭头函数),又会因为别处出现过 frame( 而误收。写入处只查结构,这两件事交给 look / render。
        // 片段用到的本地时间超过页面声明的时长:只提醒,不拦——页面时长是读字面量得来的,渲染器才是真值。
        const duration = factsOf(clip.src)?.duration ?? null
        const until = clip.end
        if (duration !== null && until !== null && until > duration + 0.001) {
          issues.push({
            level: 'warning',
            code: 'page_duration',
            message: `${tag} 用到 ${until}s,超过页面时长 ${duration}s:${clip.src}`,
            file: clip.src,
            clipId: clip.id,
          })
        }
      }

      const fade = clip.overrides.find((entry) => entry.fade !== undefined)?.fade
      if (fade) {
        const length = clipLength(clip)
        if (length !== null && fade[0] + fade[1] > length + 0.001) {
          issues.push({ level: 'error', code: 'bad_fade', message: `${tag} 的淡入淡出总长超过片段长度`, clipId: clip.id })
        }
      }

      if (clip.kind === 'audio' && clip.shot && !pageShots.has(clip.shot)) {
        issues.push({
          level: 'error',
          code: 'shot_mismatch',
          message: `声音片段 ${clip.id} 标了镜头 ${clip.shot},但没有同 id 的画面片段:锚点表按镜头 id 索引(页面读 VOICE.shots[<data-shot>]),旁白要和画面片段标同一个 data-shot;一镜到底的片子把同一页按时间窗拆成几段,每段一个 data-shot`,
          clipId: clip.id,
        })
      }
      if (clip.kind === 'audio' && !clip.shot && !audioOnly) {
        issues.push({
          level: 'warning',
          code: 'unlabeled_audio',
          message: `声音片段 ${clip.id} 没有标镜头 id,和画面片段放在同一条轨道里;配乐/音效请放在只放声音的轨道里(常用 id="${SOUND_TRACK}";和别的声音重叠时另开一条,如 id="sfx")`,
          clipId: clip.id,
        })
      }
    }
  }
  return { project: { dir, film: doc }, issues }
}

/** 新建剪辑单 */
export function createFilm(width = 1920, height = 1080, lang = 'zh'): FilmDoc {
  return { width, height, lang, css: '', tracks: [] }
}

/** 写回剪辑单:先写临时文件再改名,原子落盘 */
export function writeFilm(projectDir: string, doc: FilmDoc): void {
  mkdirSync(projectDir, { recursive: true })
  const target = join(projectDir, FILM_FILE)
  const temp = `${target}.tmp-${process.pid}`
  writeFileSync(temp, serializeFilm(doc), 'utf8')
  renameSync(temp, target)
}

/** 写文件(页面、timeline.js 等),同样原子落盘;路径必须落在项目内 */
export function writeFileInProject(projectDir: string, file: string, content: string): string {
  const dir = resolve(projectDir)
  const target = resolve(dir, file)
  if (!target.startsWith(dir + sep)) throw new Error(`路径落在项目外:${file}`)
  const problem = fileNameProblem(file)
  if (problem) throw new Error(problem)
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.tmp-${process.pid}`
  writeFileSync(temp, content, 'utf8')
  renameSync(temp, target)
  return target
}

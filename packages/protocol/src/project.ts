// @motionshot/protocol — 项目读写与约定校验。项目 = 一个文件夹;film.html 是唯一剪辑单。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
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
/** 不标镜头 id 的声音片段(配乐、音效)应放在这条轨道 */
const SOUND_TRACK = 'sound'

const PAGE_CONTRACT = /window\.film\s*=/
const PAGE_FRAME = /\bframe\s*\(/
const EXTERNAL = /(?:https?:)?\/\/[^\s"'`)]+/i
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
 * 读项目并做静态校验(不需要浏览器):
 * 文件存在、全小写、页面契约、自包含、片段不超出页面时长、声画成对。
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
      issues.push({ level: 'error', message: `文件名必须全小写:${file}`, file })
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
    for (const clip of track.clips) {
      const tag = `片段 ${clip.id}`
      if (resolve(dir, clip.src) !== dir && !resolve(dir, clip.src).startsWith(dir + sep)) {
        issues.push({ level: 'error', message: `${tag} 引用了项目外的路径:${clip.src}`, clipId: clip.id })
        continue
      }
      // 只有页面片段要读内容(查契约与外部引用);声音、视频、图片只确认文件在不在——
      // 读一份几十兆的成片当文本解析,每部片子每次都要花几百毫秒
      const full = resolve(dir, clip.src)
      const text = clip.kind === 'page' ? readText(full) : existsSync(full) ? '' : null
      if (text === null) {
        issues.push({ level: 'error', message: `${tag} 找不到文件:${clip.src}`, file: clip.src, clipId: clip.id })
        continue
      }
      if (clip.start !== null && clip.end !== null && clip.end <= clip.start) {
        issues.push({ level: 'error', message: `${tag} 的 #t= 结束时间不大于开始时间`, clipId: clip.id })
      }
      if (clip.at < 0) {
        issues.push({ level: 'error', message: `${tag} 的 at 不能为负`, clipId: clip.id })
      }

      if (clip.kind === 'page') {
        if (!PAGE_CONTRACT.test(text)) {
          issues.push({
            level: 'error',
            message: `${tag} 的页面没有暴露 window.film:${clip.src}`,
            file: clip.src,
            clipId: clip.id,
          })
        } else if (!PAGE_FRAME.test(text)) {
          issues.push({
            level: 'error',
            message: `${tag} 的 window.film 没有 frame(t):${clip.src}`,
            file: clip.src,
            clipId: clip.id,
          })
        }
        if (EXTERNAL.test(text)) {
          issues.push({
            level: 'error',
            message: `${tag} 的页面引用了外部地址,画面不可复现:${clip.src}`,
            file: clip.src,
            clipId: clip.id,
          })
        }
        // 页面片段的本地时间到 #t= 的 out 为止;没有 #t= 时按页面自己的时长,不报
        const duration = factsOf(clip.src)?.duration ?? null
        const until = clip.end
        if (duration !== null && until !== null && until > duration + 0.001) {
          issues.push({
            level: 'error',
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
          issues.push({ level: 'error', message: `${tag} 的淡入淡出总长超过片段长度`, clipId: clip.id })
        }
      }

      if (clip.kind === 'audio' && clip.shot && !pageShots.has(clip.shot)) {
        issues.push({
          level: 'error',
          message: `声音片段 ${clip.id} 标了镜头 ${clip.shot},但没有同 id 的画面片段`,
          clipId: clip.id,
        })
      }
      if (clip.kind === 'audio' && !clip.shot && track.id !== SOUND_TRACK) {
        issues.push({
          level: 'warning',
          message: `声音片段 ${clip.id} 没有标镜头 id;配乐/音效请放在 id="${SOUND_TRACK}" 的轨道里`,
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
  if (file !== file.toLowerCase()) throw new Error(`文件名必须全小写:${file}`)
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.tmp-${process.pid}`
  writeFileSync(temp, content, 'utf8')
  renameSync(temp, target)
  return target
}

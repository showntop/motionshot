// @motionshot/render — 逐镜重渲。成片按"干净切点"切成镜头段,每段单独渲染并按内容缓存;
// 哪一段的内容变了只重渲那一段,其余直接拼接。OpenFilm 的区间渲染与整片渲染逐帧一致
// (实验:PSNR ≥ 49dB),所以拼接是无损的。
// 段里只有画面:声音按整片混一次(renderSound)再接回成片,改音量/换音效/调配乐就不必重画画面。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { ffmpegPath, normalizeLoudness, type LoudnessFix } from '@motionshot/review'
import { filmDuration, parseFilm, STATE_DIR, type Clip, type FilmDoc } from '@motionshot/protocol'
import { pageDependencies, voiceSliceDigest, type Dependencies, type Dependency } from './deps.js'
import { defaultOut, renderFilm, renderSound, type RenderOptions, type RenderResult } from './render.js'

/** 段的算法变了就换键:依赖收敛之后旧键不再代表同一段画面,不能混用 */
const SEGMENT_VERSION = 4
/** 缺省帧率:Motionshot 不传 fps 时的渲染帧率,切点对齐到帧 */
const DEFAULT_FPS = 30
/** 片长不到这个秒数不切段(短片的分段启动开销大于收益) */
const DEFAULT_MIN_SECONDS = 20

export interface SegmentRange {
  start: number
  end: number
}

/** 片段在成片时间轴上的秒数;素材时长未知时为 null */
function clipSpan(clip: Clip): { at: number; until: number } | null {
  if (clip.end === null || clip.start === null) return null
  const speed = clip.speed ?? 1
  if (speed <= 0) return null
  return { at: clip.at, until: clip.at + (clip.end - clip.start) / speed }
}

/**
 * 切点:某个画面片段的起点,且那一刻没有别的画面片段还在播(有重叠的段,比如交叉淡化,连成一段)。
 * 切点对齐到帧边界并向前取整:每一段的帧与整片渲染同位置的帧完全一样。只有一段 = 整片渲染。
 */
export function planSegments(film: FilmDoc, fps = DEFAULT_FPS): SegmentRange[] {
  const total = filmDuration(film)
  if (total === null || total <= 0) return [{ start: 0, end: 0 }]
  const visual = film.tracks
    .flatMap((track) => track.clips)
    .filter((clip) => clip.kind !== 'audio')
    .map((clip) => ({ clip, span: clipSpan(clip) }))
  const epsilon = 0.001
  const clean = visual
    .filter(({ clip }) => clip.at > epsilon && clip.at < total - epsilon)
    .filter(({ clip }) => !visual.some(({ clip: other, span }) => other !== clip && span !== null && span.at < clip.at - epsilon && span.until > clip.at + epsilon))
    // 向前对齐到帧:这一段从切点那一帧开始,那一帧画的正是上一镜的最后一帧,和整片渲染一致
    .map(({ clip }) => Math.floor(clip.at * fps + 1e-6) / fps)
  const bounds = [...new Set([0, ...clean])].sort((a, b) => a - b)
  return bounds.map((start, index) => ({ start, end: bounds[index + 1] ?? total }))
}

/**
 * 把太短的段并起来:每段都要另起浏览器,固定开销约十几秒;长片按镜头切会切出上百段,
 * 开销比画面本身还贵。minSeconds 为 0 时不并(短片要的是"改一镜只重渲一镜"的粒度)。
 */
export function mergeSegments(segments: SegmentRange[], minSeconds: number): SegmentRange[] {
  if (!(minSeconds > 0) || segments.length < 2) return segments
  const merged: SegmentRange[] = []
  for (const segment of segments) {
    const last = merged.at(-1)
    // 这一段还没攒够长就继续并;攒够了就另起一段
    if (last && last.end - last.start < minSeconds) last.end = segment.end
    else merged.push({ ...segment })
  }
  return merged
}

/** 页面可能加载、但不是片段素材的文件:脚本样式与字体图片都算,换图换字体必须重渲这一段 */
const SOURCE_EXTENSIONS = /\.(js|mjs|css|json|vtt|srt|png|jpe?g|webp|svg|gif|woff2?|ttf|otf)$/
/** 库与字体:被很多页共享,换版本必须整片重渲,不按引用收敛 */
const SHARED_LIBRARY = /^assets\/(?:lib|fonts)\//

function walk(folder: string, root: string, out: string[]): string[] {
  let names: string[]
  try {
    names = readdirSync(folder)
  } catch {
    return out
  }
  for (const name of names.sort()) {
    if (name.startsWith('.') || name === 'node_modules') continue
    const full = join(folder, name)
    if (statSync(full).isDirectory()) walk(full, root, out)
    else out.push(relative(root, full).split(sep).join('/'))
  }
  return out
}

function digest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)
}

/**
 * 一段的画面缓存键:渲染器版本 + 起止 + 舞台与样式 + 这一段时间里所有画面片段(含手改)及它们素材的内容
 * + 这一段的页面真正加载的脚本、样式、图片与字体。声音片段不进键:段文件是无声的,声音另混一条(renderSound),
 * 所以改音量、换音效、调配乐都不必重画画面。别的段变了、文档变了都不影响这一段。
 */
export function segmentKey(filmDir: string, film: FilmDoc, segment: SegmentRange): string {
  const dir = resolve(filmDir)
  const hash = createHash('sha256')
  const epsilon = 0.001
  hash.update(`v${SEGMENT_VERSION}|${segment.start}-${segment.end}|${film.width}x${film.height}|${film.lang}\n${film.css}`)
  const clipFiles = new Set<string>()
  /** 声音片段的文件:它们只影响音轨,而音轨是单独混的,不进画面键 */
  const soundFiles = new Set<string>()
  const visuals: Clip[] = []
  for (const track of film.tracks) {
    const clips = track.clips.filter((clip) => {
      const span = clipSpan(clip)
      // 时长未知的片段按一直播到结尾处理
      const until = span?.until ?? Number.POSITIVE_INFINITY
      const from = span?.at ?? clip.at
      return from < segment.end - epsilon && until > segment.start + epsilon
    })
    if (clips.length === 0) continue
    for (const clip of clips) if (clip.kind === 'audio') soundFiles.add(clip.src)
    const visual = clips.filter((clip) => clip.kind !== 'audio')
    if (visual.length === 0) continue
    // muted 只作用于这条轨的声音:画面不受影响,不进画面键
    hash.update(`\n#${track.id ?? ''}${track.hidden ? 'h' : '-'}${track.locked ? 'k' : '-'}\n`)
    for (const clip of visual) {
      hash.update(`${JSON.stringify(clip)}\n`)
      const path = resolve(dir, clip.src)
      clipFiles.add(clip.src)
      visuals.push(clip)
      if (existsSync(path) && statSync(path).isFile()) hash.update(`${digest(path)}\n`)
    }
  }
  const dependencies = dependencyPlan(dir, visuals)
  if (dependencies.whole) {
    // 读不出这一段依赖什么:整目录进键,回到「宁可多渲不可错渲」
    for (const file of walk(dir, dir, [])) {
      if (!SOURCE_EXTENSIONS.test(file) || clipFiles.has(file) || soundFiles.has(file)) continue
      hash.update(`+${file}:${digest(join(dir, file))}\n`)
    }
  } else {
    for (const file of walk(dir, dir, [])) {
      if (!SHARED_LIBRARY.test(file) || soundFiles.has(file)) continue
      hash.update(`+${file}:${digest(join(dir, file))}\n`)
    }
    for (const entry of dependencies.entries) {
      if (clipFiles.has(entry.file) || soundFiles.has(entry.file)) continue
      const path = join(dir, entry.file)
      const present = existsSync(path) && statSync(path).isFile()
      const sliced = entry.voiceSlice && present ? voiceSliceDigest(dir, entry.file, entry.voiceSlice) : null
      // 引用了但还不存在的文件也进键:它出现时这一段必须重渲
      hash.update(`+${entry.file}:${sliced ?? (present ? digest(path) : 'missing')}\n`)
    }
  }
  return hash.digest('hex').slice(0, 24)
}

/** 这一段的页面依赖:各镜的依赖并起来;同一份文件两处口径不一致(切片与整份)就整份进键 */
function dependencyPlan(dir: string, visuals: Clip[]): Dependencies {
  const entries = new Map<string, Dependency>()
  for (const clip of visuals) {
    const deps = pageDependencies(dir, clip.src, clip.shot ?? clip.id)
    if (deps.whole) return { entries: [], whole: true }
    for (const entry of deps.entries) {
      const seen = entries.get(entry.file)
      if (!seen) {
        entries.set(entry.file, entry)
        continue
      }
      const a = seen.voiceSlice
      const b = entry.voiceSlice
      if (a && b && a.shotId === b.shotId) {
        entries.set(entry.file, { file: entry.file, voiceSlice: { shotId: a.shotId, fingerprint: a.fingerprint || b.fingerprint, missing: a.missing || b.missing } })
        continue
      }
      entries.set(entry.file, { file: entry.file })
    }
  }
  return { entries: [...entries.values()].sort((a, b) => a.file.localeCompare(b.file)), whole: false }
}

const cacheDirOf = (filmDir: string): string => join(filmDir, STATE_DIR, 'cache', 'render')

/** 无损拼接(参数一致,直接拷贝流);失败时给出 ffmpeg 的报错尾部 */
async function concat(files: string[], out: string): Promise<void> {
  mkdirSync(join(out, '..', STATE_DIR, 'cache'), { recursive: true })
  const list = join(out, '..', STATE_DIR, 'cache', 'concat.txt')
  writeFileSync(list, files.map((file) => `file '${file.split(sep).join('/')}'`).join('\n'))
  const temp = `${out}.concat-${process.pid}.mp4`
  const result = await new Promise<{ code: number; err: string }>((done) => {
    const child = spawn(ffmpegPath(), ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', temp], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')))
    child.once('error', (error) => done({ code: -1, err: error.message }))
    child.once('close', (code) => done({ code: code ?? -1, err }))
  })
  rmSync(list, { force: true })
  if (result.code !== 0 || !existsSync(temp)) {
    rmSync(temp, { force: true })
    throw new Error(`拼接分段失败:${result.err.slice(-500)}`)
  }
  renameSync(temp, out)
}

/** 把单独混好的音轨接回无声的成片:画面原样拷贝,只加一条音轨 */
async function mux(picture: string, sound: string, out: string): Promise<void> {
  const temp = `${out}.mux-${process.pid}.mp4`
  const result = await new Promise<{ code: number; err: string }>((done) => {
    const child = spawn(ffmpegPath(), ['-v', 'error', '-y', '-i', picture, '-i', sound, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-shortest', temp], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')))
    child.once('error', (error) => done({ code: -1, err: error.message }))
    child.once('close', (code) => done({ code: code ?? -1, err }))
  })
  if (result.code !== 0 || !existsSync(temp)) {
    rmSync(temp, { force: true })
    throw new Error(`接回音轨失败:${result.err.slice(-500)}`)
  }
  renameSync(temp, out)
}

export interface SmartRenderOptions extends RenderOptions {
  /** 片长不到这个秒数不切段;缺省取环境变量 MOTIONSHOT_SEGMENT_MIN_SECONDS,再缺省 20 */
  minSeconds?: number
  /** 段至少多长,更短的并成一段;缺省取环境变量 MOTIONSHOT_SEGMENT_MERGE_SECONDS,再缺省 0(不并) */
  mergeSeconds?: number
  /** 同时渲几段;缺省取环境变量 MOTIONSHOT_RENDER_CONCURRENCY,再缺省 2(4 核以上) */
  concurrency?: number
  fps?: number
  /**
   * 进度回调:开工时报一次 0/总段数,之后每做完(或复用)一段报一次。
   * 整片重渲动辄一小时,调用方(界面)靠它说清走到哪,而不是只看着秒数涨。
   */
  progress?: (update: { done: number; total: number; reused: number }) => void
}

export interface SmartRenderResult {
  out: string
  /** 原样透传的日志(失败时给 agent 读) */
  log: string
  code: number
  mode: 'whole' | 'segments'
  segments: number
  reused: number
  rendered: number
  /** 出片后的响度归一:加了多少增益、前后各是多少;没有音轨时说明原因 */
  loudness?: LoudnessFix
}

/** 切不切段的门槛,每次调用时读环境变量 */
export function minSecondsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const asked = Number(env.MOTIONSHOT_SEGMENT_MIN_SECONDS)
  return Number.isFinite(asked) && asked >= 0 ? asked : DEFAULT_MIN_SECONDS
}

/** 核数只读一次:os.cpus() 在高负载的机器上要读 /proc,一次渲染里问好几遍会白白花掉几百毫秒 */
let cores: number | null = null
function coreCount(): number {
  cores ??= cpus().length
  return cores
}

/** 同时渲几段:缺省 2(4 核以上;每段渲染器自己已经开多个浏览器,再多只是互相抢 CPU),每次调用时读环境变量 */
export function concurrencyFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const asked = Number(env.MOTIONSHOT_RENDER_CONCURRENCY)
  if (Number.isFinite(asked) && asked >= 1) return Math.floor(asked)
  return Math.max(1, Math.min(2, Math.floor(coreCount() / 4)))
}

/** 段至少多长:更短的段并成一段,省掉每段另起浏览器的开销;缺省不并 */
export function mergeSecondsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const asked = Number(env.MOTIONSHOT_SEGMENT_MERGE_SECONDS)
  return Number.isFinite(asked) && asked > 0 ? asked : 0
}

export interface RenderTuning {
  /** 段至少多长,更短的并成一段;0 是不并 */
  mergeSeconds: number
  /** 同时渲几段 */
  concurrency: number
  /** 渲染器自己开几个浏览器画帧;undefined 是交给渲染器定 */
  workers?: number
}

/**
 * 按片长给一组渲染参数:短片保住「改一镜只重渲一镜」,长片并段并多开浏览器。
 * 依据是实测(QUALITY-PLAN 第 8 节):每段另起浏览器固定开销十几秒,24 个 10 秒镜头串行 5.7 分钟,
 * 并段到 60 秒 + 2 段并发降到 3.1 分钟。环境变量写了就按环境变量,调用方显式给的参数更优先。
 */
export function tuneRender(seconds: number | null, env: NodeJS.ProcessEnv = process.env): RenderTuning {
  const cores = coreCount()
  const total = seconds ?? 0
  const raw = env.MOTIONSHOT_SEGMENT_MERGE_SECONDS?.trim()
  const asked = raw === undefined || raw === '' ? Number.NaN : Number(raw)
  const mergeSeconds = Number.isFinite(asked) && asked >= 0 ? asked : total >= 300 ? 60 : total >= 120 ? 30 : 0
  const askedWorkers = Number(env.MOTIONSHOT_RENDER_WORKERS)
  const workers =
    Number.isFinite(askedWorkers) && askedWorkers >= 1
      ? Math.floor(askedWorkers)
      : mergeSeconds > 0 && cores >= 8
        ? Math.min(8, Math.max(2, Math.floor(cores / 4)))
        : undefined
  return { mergeSeconds, concurrency: concurrencyFromEnv(env), ...(workers === undefined ? {} : { workers }) }
}

/**
 * 渲染成片,能复用的段不重渲。range(样片)与短片整片渲染;
 * 其余按段渲染:缓存键命中的段直接拿来拼接,没命中的才交给渲染器。
 */
export async function renderFilmSmart(filmDir: string, options: SmartRenderOptions = {}): Promise<SmartRenderResult> {
  const dir = resolve(filmDir)
  const out = options.out ?? defaultOut(dir)
  const whole = async (log?: string): Promise<SmartRenderResult> => {
    if (log) return { out: resolve(dir, out), log, code: 1, mode: 'whole', segments: 1, reused: 0, rendered: 1 }
    const film = await renderFilm(dir, options)
    return { out: film.out, log: film.log, code: film.code, mode: 'whole', segments: 1, reused: 0, rendered: 1 }
  }
  // 出片后把整体响度调到目标(线性增益,不动画面):这件事工具能做对,不必让模型去"修响度"。
  // 归一失败不算渲染失败,成片照常交付,原因交给体检。
  const finish = async (result: SmartRenderResult): Promise<SmartRenderResult> => {
    if (result.code !== 0) return result
    try {
      return { ...result, loudness: await normalizeLoudness(result.out) }
    } catch (error) {
      return { ...result, loudness: { applied: false, gainDb: null, before: null, after: null, reason: `响度归一没有做:${error instanceof Error ? error.message : String(error)}` } }
    }
  }
  let film: FilmDoc
  try {
    film = parseFilm(readFileSync(join(dir, 'film.html'), 'utf8')).doc
  } catch (error) {
    return finish(await whole(`读不了剪辑单:${error instanceof Error ? error.message : String(error)}`))
  }
  const tuning = tuneRender(filmDuration(film), process.env)
  const segments = mergeSegments(planSegments(film, options.fps ?? DEFAULT_FPS), options.mergeSeconds ?? tuning.mergeSeconds)
  if (options.range || segments.length === 1 || (filmDuration(film) ?? 0) < (options.minSeconds ?? minSecondsFromEnv())) return finish(await whole())

  const cache = cacheDirOf(dir)
  mkdirSync(cache, { recursive: true })
  const plan = segments.map((segment) => ({ segment, key: segmentKey(dir, film, segment) }))
  const files = plan.map(({ key }) => join(cache, `${key}.mp4`))
  let reused = 0
  let rendered = 0
  let failure: string | null = null
  let next = 0
  // 进度只报给调用方看,回调出错(比如界面已经关了)不能把渲染带崩
  const report = (): void => {
    if (!options.progress) return
    try {
      options.progress({ done: reused + rendered, total: plan.length, reused })
    } catch {
      // 进度只是个通知:它坏了不影响出片
    }
  }
  // 段与段互不依赖,并发渲染:长片 180 段串行要一小时,并发后是分钟级
  const worker = async (): Promise<void> => {
    while (failure === null && !options.signal?.aborted) {
      const index = next++
      if (index >= plan.length) return
      const { segment } = plan[index]!
      const file = files[index]!
      if (existsSync(file) && statSync(file).size > 0) {
        // 复用过:把 mtime 推到现在。淘汰看的是「最后使用时间」,不是「什么时候渲出来的」
        const now = new Date()
        utimesSync(file, now, now)
        reused++
        report()
        continue
      }
      const [start, end] = [segment.start, segment.end].map((n) => String(Math.round(n * 1000) / 1000))
      let result: RenderResult
      try {
        // 段里只要画面:声音按整片混一次接在最后,改音量/换音效就不必重画这些段
        result = await renderFilm(dir, {
          ...options,
          silent: true,
          out: relative(dir, file).split(sep).join('/'),
          range: [Number(start), Number(end)],
          ...(options.workers === undefined && tuning.workers !== undefined ? { workers: tuning.workers } : {}),
        })
      } catch (error) {
        // 被中止(或超时)时渲染器可能已经写了一半:半截的缓存段不能留,否则下次会被当成有效段拼接
        rmSync(file, { force: true })
        if (options.signal?.aborted) throw error
        failure = `分段 ${start}-${end}s 渲染失败:${error instanceof Error ? error.message : String(error)}`
        return
      }
      if (result.code !== 0 || !existsSync(file)) {
        rmSync(file, { force: true })
        failure = `分段 ${start}-${end}s 渲染失败:\n${result.log}`
        return
      }
      rendered++
      report()
    }
  }
  const concurrency = Math.max(1, Math.min(plan.length, options.concurrency ?? tuning.concurrency))
  report()
  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  if (options.signal?.aborted) throw new Error('这一轮已被中止:没有开渲染')
  if (failure) return whole(failure)
  const target = resolve(dir, out)
  const log = plan.map(({ segment }) => `${segment.start}-${segment.end}s`).join(' · ')
  const failed = (message: string): SmartRenderResult => ({ out: target, log: message, code: 1, mode: 'segments', segments: plan.length, reused, rendered: plan.length - reused })
  // 段是无声画面:先拼成一条无声视频,再把整片的音轨混出来接上
  const picture = `${target}.picture-${process.pid}.mp4`
  try {
    try {
      await concat(files, picture)
    } catch (error) {
      return whole(error instanceof Error ? error.message : String(error))
    }
    const seconds = filmDuration(film)
    const sound = seconds !== null && seconds > 0 ? await renderSound(dir, { out: `${target}.sound-${process.pid}.m4a`, signal: options.signal }) : null
    // 声音混不出来就不交付半成品:画面段都还在缓存里,重试时只重做这一步
    if (sound && sound.code !== 0) return failed(`画面已渲好,音轨没混出来:\n${sound.log.slice(-2_000)}`)
    if (sound?.out) {
      try {
        await mux(picture, sound.out, target)
      } catch (error) {
        return failed(`画面已渲好,音轨接不回去:\n${error instanceof Error ? error.message : String(error)}`)
      } finally {
        rmSync(sound.out, { force: true })
      }
    } else {
      renameSync(picture, target)
    }
    // 归一只动拼接后的成片,分段缓存原样保留(缓存里是无声的段,下次拼接后照样归一)
    return finish({
      out: target,
      log: sound?.out ? `${log} · 音轨单独混了一次` : log,
      code: 0,
      mode: 'segments',
      segments: plan.length,
      reused,
      rendered: plan.length - reused,
    })
  } finally {
    rmSync(picture, { force: true })
  }
}

/** 分段缓存保留多少天:缺省 14 天 */
const DEFAULT_KEEP_DAYS = 14

/** 分段缓存保留多少天,每次调用时读环境变量;0 就是渲完即清空 */
export function keepDaysFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOTIONSHOT_SEGMENT_KEEP_DAYS?.trim()
  const asked = raw ? Number(raw) : Number.NaN
  return Number.isFinite(asked) && asked >= 0 ? asked : DEFAULT_KEEP_DAYS
}

export interface PruneSegmentCacheOptions {
  /** 早于这么多天没再用过的分段删掉;缺省取环境变量 MOTIONSHOT_SEGMENT_KEEP_DAYS,再缺省 14 */
  keepDays?: number
  /** 现在的时间(毫秒);缺省 Date.now() */
  now?: number
  /** 缓存最多占多少字节,超了从最久没用的删起;缺省取环境变量 MOTIONSHOT_SEGMENT_CACHE_MAX_MB,再缺省 2 GB;0 是不限 */
  maxBytes?: number
}

/** 分段缓存最多占多少字节:缺省 2 GB */
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024

/** 分段缓存的体积上限,每次调用时读环境变量;0 就是不限 */
export function maxBytesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOTIONSHOT_SEGMENT_CACHE_MAX_MB?.trim()
  const asked = raw ? Number(raw) : Number.NaN
  return Number.isFinite(asked) && asked >= 0 ? Math.floor(asked) * 1024 * 1024 : DEFAULT_MAX_BYTES
}

/**
 * 淘汰分段缓存:删掉 mtime 早于 N 天没再用过的分段文件,再把总体积压到上限以内(从最久没用的删起),返回删掉的文件名。
 * 不看当前剪辑单:换算法版本或临时改了剪辑单留下的旧分段照样能用,回退到旧剪辑单不用全部重渲。
 * 体积上限是给长片兜底的:实测一支 7 分钟的片子缓存到过 1.4 GB,只按天数淘汰拦不住。
 */
export function pruneSegmentCache(filmDir: string, options: PruneSegmentCacheOptions = {}): string[] {
  const cache = cacheDirOf(resolve(filmDir))
  if (!existsSync(cache)) return []
  const cutoff = (options.now ?? Date.now()) - (options.keepDays ?? keepDaysFromEnv()) * 86_400_000
  const removed: string[] = []
  const kept: Array<{ name: string; file: string; used: number; size: number }> = []
  for (const name of readdirSync(cache)) {
    if (!name.endsWith('.mp4')) continue
    const file = join(cache, name)
    let used: number
    let size: number
    try {
      const stat = statSync(file)
      used = stat.mtimeMs
      size = stat.size
    } catch {
      continue // 列出来之后被删掉的
    }
    if (used < cutoff) {
      rmSync(file, { force: true })
      removed.push(name)
      continue
    }
    kept.push({ name, file, used, size })
  }
  const maxBytes = options.maxBytes ?? maxBytesFromEnv()
  if (maxBytes > 0) {
    let total = kept.reduce((sum, item) => sum + item.size, 0)
    for (const item of [...kept].sort((a, b) => a.used - b.used)) {
      if (total <= maxBytes) break
      rmSync(item.file, { force: true })
      removed.push(item.name)
      total -= item.size
    }
  }
  return removed
}

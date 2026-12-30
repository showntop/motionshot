// @motionshot/render — 无补丁整片混音:直接解析 film.html 里的音频与有声视频片段,
// 按 OpenFilm 的时间轴、淡入淡出、音量曲线、变速与单声道口径,用 ffmpeg 确定性地混出一条音轨。
// 不依赖 openfilm CLI 的 --soundOnly 补丁,让无补丁的 npm 消费者开箱可用。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { clipLength, FILM_FILE, filmDuration, parseFilm, type Clip, type FilmDoc } from '@motionshot/protocol'
import { ffmpegPath, ffprobePath } from '@motionshot/review'

/** 混音统一采样率(Hz),与 OpenFilm 混音管线一致 */
export const MIX_RATE = 48_000
/** 限幅天花板(-2 dBFS ≈ 0.794328):与 OpenFilm Bus 相同,避免多轨叠加在 AAC 编码前削波 */
const LIMITER_CEILING = 0.794328
/** 滤镜图超过这个长度写进临时脚本文件,避免触发 Windows 命令行长度上限 */
const COMMAND_ROOM = 24_000

const CURVES: Record<string, readonly [number, number, number, number]> = {
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1],
}
const CURVE_STEPS = 16

export type VolumePoint = readonly [number, number] | readonly [number, number, string]

export interface MixFade {
  in: number
  out: number
  length: number
  skip?: number
}

export interface MixClip {
  /** 素材绝对路径 */
  file: string
  /** 音频流序号(0 起,对应 #track=N 减 1) */
  stream: number
  /** 声道数(1 声道走等响双声道,不按 ffmpeg 默认降 3dB) */
  channels: number
  /** 成片时间轴上的起点(秒) */
  at: number
  /** 素材起点(秒) */
  from: number
  /** 素材终点(秒);null 表示到素材结尾 */
  to: number | null
  /** 片段基准音量(1 为原样) */
  volume: number
  /** 播放速度(1 为原速) */
  speed: number
  fade?: MixFade
  /** 片段自身时间(秒,从 0 起)上的音量曲线 */
  levels?: VolumePoint[]
}

export interface MixResult {
  /** 混好的音轨(绝对路径);片子没有声音时为 null */
  out: string | null
  log: string
  code: number
}

export interface MixSoundOptions {
  out: string
  timeoutMs?: number
  signal?: AbortSignal
}

interface ProbeAudioInfo {
  channels: number
  duration: number | null
}

let tempSeq = 0

/** 给 ffmpeg 的纯十进制数字(到微秒,绝不出科学计数法) */
const num = (value: number): string => String(Number(value.toFixed(6)))

function cubicBezier(handles: readonly [number, number, number, number], x: number): number {
  const [x1, y1, x2, y2] = handles
  const evalAxis = (a: number, b: number, s: number): number => 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3
  let lo = 0
  let hi = 1
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2
    if (evalAxis(x1, x2, mid) < x) lo = mid
    else hi = mid
  }
  return evalAxis(y1, y2, (lo + hi) / 2)
}

function straightenLevels(levels: VolumePoint[]): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (let i = 0; i < levels.length; i++) {
    const [a, va, ease] = levels[i]!
    out.push([a, va])
    const next = levels[i + 1]
    const handles = ease ? CURVES[ease] : undefined
    if (!next || !handles || next[1] === va) continue
    const ca = Math.cbrt(Math.max(0, va))
    const cb = Math.cbrt(Math.max(0, next[1]))
    for (let k = 1; k < CURVE_STEPS; k++) {
      const t = a + ((next[0] - a) * k) / CURVE_STEPS
      const v = (ca + (cb - ca) * cubicBezier(handles, k / CURVE_STEPS)) ** 3
      out.push([t, v])
    }
  }
  return out
}

/** 音量曲线转 ffmpeg 表达式(按立方根做听感线性插值,与 OpenFilm 一致) */
export function levelsExpression(levels: VolumePoint[] | undefined, timeExpr: string): string {
  if (!levels?.length) return ''
  const roots = straightenLevels(levels).map(([x, v]) => [x, Math.cbrt(Math.max(0, v))] as const)
  const terms: string[] = []
  for (let i = 1; i < roots.length; i++) {
    const [prevX, prevR] = roots[i - 1]!
    const [currX, currR] = roots[i]!
    const dx = currX - prevX
    const dy = currR - prevR
    if (!(dx > 0) || Math.abs(dy) < 1e-9) continue
    terms.push(`${dy < 0 ? '-' : '+'}${num(Math.abs(dy))}*clip((${timeExpr}-${num(prevX)})/${num(dx)},0,1)`)
  }
  if (!terms.length) return num(Math.max(0, levels[0]![1]))
  return `pow(${num(roots[0]![1])}${terms.join('')},3)`
}

/** 淡入淡出 + 音量曲线合成单条 aeval 滤镜 */
export function envelopeFilter(fade: MixFade | undefined, levels: VolumePoint[] | undefined): string {
  const skip = fade?.skip ?? 0
  const u = skip > 0 ? `(t+${num(skip)})` : 't'
  const fadeParts: string[] = []
  if (fade && fade.in > 0) fadeParts.push(`min(1,${u}/${num(fade.in)})`)
  if (fade && fade.out > 0 && Number.isFinite(fade.length)) fadeParts.push(`min(1,(${num(fade.length)}-${u})/${num(fade.out)})`)
  const gainParts = [
    fadeParts.length ? `clip(${fadeParts.join('*')},0,1)` : '',
    levelsExpression(levels, u),
  ].filter(Boolean)
  if (!gainParts.length) return ''
  return `aeval='val(ch)*${gainParts.join('*')}':c=same`
}

/** atempo 链路:每级限制在 0.5–2 之间,并在有明确终点时按采样网格精确截断 */
function tempoFilter(clip: MixClip): string {
  if (!(clip.speed > 0) || Math.abs(clip.speed - 1) <= 1e-6) return ''
  const stages: string[] = []
  let s = clip.speed
  while (s > 2) {
    stages.push('atempo=2')
    s /= 2
  }
  while (s < 0.5) {
    stages.push('atempo=0.5')
    s /= 0.5
  }
  if (Math.abs(s - 1) > 1e-6) stages.push(`atempo=${num(s)}`)
  if (stages.length === 0) return ''
  const stretch = `,${stages.join(',')}`
  if (clip.to === null) return stretch
  const startSample = Math.round(clip.at * MIX_RATE)
  const endSample = Math.round((clip.at + (clip.to - clip.from) / clip.speed) * MIX_RATE)
  const expected = Math.max(0, endSample - startSample)
  return `${stretch},aresample=${MIX_RATE},atrim=end_sample=${expected}`
}

/**
 * 构建整片混音的 ffmpeg 输入与 filter_complex。
 * 同一文件同一音轨被多个片段复用时只打开一次并用 asplit 切分,避免长片上百个音效打开上百个文件句柄。
 */
export function buildMixGraph(clips: MixClip[], duration: number): { inputs: string[]; filter: string } {
  const groups = new Map<string, number[]>()
  clips.forEach((clip, index) => {
    const key = `${clip.file}\0${clip.stream}`
    const list = groups.get(key)
    if (list) list.push(index)
    else groups.set(key, [index])
  })

  const inputs: string[] = []
  const splits: string[] = []
  const sources: string[] = new Array(clips.length)

  let inputIndex = 0
  for (const indices of groups.values()) {
    const n = inputIndex++
    const first = clips[indices[0]!]!
    const pad = `${n}:a${first.stream > 0 ? `:${first.stream}` : ''}`
    if (indices.length === 1) {
      if (first.from > 0) inputs.push('-ss', num(first.from))
      if (first.to !== null) inputs.push('-t', num(first.to - first.from))
      inputs.push('-vn', '-i', first.file)
      sources[indices[0]!] = `[${pad}]`
    } else {
      inputs.push('-vn', '-i', first.file)
      const earliest = indices.reduce((min, idx) => Math.min(min, clips[idx]!.from), Number.POSITIVE_INFINITY)
      const prefix = earliest > 0 ? `atrim=start=${num(earliest)},` : ''
      splits.push(`[${pad}]${prefix}asplit=${indices.length}${indices.map((i) => `[s${i}]`).join('')}`)
      for (const idx of indices) {
        const clip = clips[idx]!
        const trim =
          clip.from > 0 || clip.to !== null
            ? `atrim=${clip.from > 0 ? `start=${num(clip.from)}` : ''}${clip.from > 0 && clip.to !== null ? ':' : ''}${clip.to !== null ? `end=${num(clip.to)}` : ''},asetpts=PTS-STARTPTS,`
            : 'asetpts=PTS-STARTPTS,'
        sources[idx] = `[s${idx}]${trim}`
      }
    }
  }

  const chains = clips.map((clip, index) => {
    const parts = [`${sources[index]!}aresample=async=1:min_hard_comp=0.001:first_pts=0`]
    const tempo = tempoFilter(clip)
    if (tempo) parts[0] += tempo
    const env = envelopeFilter(clip.fade, clip.levels)
    if (env) parts.push('asetpts=N/SR/TB', env)
    if (Math.abs(clip.volume - 1) > 1e-6) parts.push(`volume=${num(clip.volume)}`)
    // 单声道等响铺到左右声道,与浏览器播放一致(ffmpeg 默认 upmix 会降 3 dB)
    if (clip.channels === 1) parts.push('pan=stereo|c0=c0|c1=c0')
    parts.push(`aresample=${MIX_RATE}`, 'aformat=channel_layouts=stereo')
    const delaySamples = Math.max(0, Math.round(clip.at * MIX_RATE))
    if (delaySamples > 0) parts.push(`adelay=${delaySamples}S:all=1`)
    return `${parts.join(',')}[a${index}]`
  })

  const bus = `asetpts=N/SR/TB,alimiter=limit=${LIMITER_CEILING}:attack=3:release=50:level=0:latency=1,apad=whole_dur=${num(duration)},atrim=0:${num(duration)}[out]`
  const sum =
    clips.length === 1
      ? `[a0]${bus}`
      : `${clips.map((_, i) => `[a${i}]`).join('')}amix=inputs=${clips.length}:normalize=0:dropout_transition=0,${bus}`

  return { inputs, filter: [...splits, ...chains, sum].join(';') }
}

/** 根据输出扩展名选音频编码器(与原 OpenFilm --sound-only 口径一致) */
export function audioCodecFor(file: string): string[] {
  const ext = extname(file).toLowerCase()
  if (ext === '.wav') return ['-c:a', 'pcm_s16le']
  if (ext === '.flac') return ['-c:a', 'flac']
  return ['-c:a', 'aac', '-b:a', '192k']
}

function parseSrcTrack(src: string): { path: string; stream: number } {
  const hash = src.indexOf('#')
  if (hash < 0) return { path: src, stream: 0 }
  const path = src.slice(0, hash)
  const fragment = src.slice(hash + 1)
  const hit = /(?:^|&)track=(\d+)/.exec(fragment)
  const stream = hit ? Math.max(0, Number(hit[1]) - 1) : 0
  return { path, stream }
}

function resolveInside(dir: string, relPath: string): string | null {
  const clean = relPath.trim()
  if (!clean) return null
  const abs = clean.startsWith('/') ? resolve(dir, `.${clean}`) : resolve(dir, clean)
  const rel = relative(dir, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return abs
}

function clipFadeOf(clip: Clip): [number, number] | null {
  for (const entry of clip.overrides) {
    if (entry.at !== undefined) continue
    const fade = entry.fade
    if (Array.isArray(fade) && fade.length === 2 && Number.isFinite(fade[0]) && Number.isFinite(fade[1]) && fade[0]! >= 0 && fade[1]! >= 0 && (fade[0]! > 0 || fade[1]! > 0)) {
      return [fade[0]!, fade[1]!]
    }
  }
  return null
}

function clipLevelsOf(clip: Clip, from: number, speed: number): VolumePoint[] | undefined {
  for (const entry of clip.overrides) {
    if (entry.at !== undefined) continue
    const raw = entry.volume as ReadonlyArray<readonly [number, number] | readonly [number, number, string]> | undefined
    if (!Array.isArray(raw) || raw.length === 0) continue
    return raw.map((point) => {
      const local = Math.round(((point[0] - from) / speed) * 1e6) / 1e6
      return point.length >= 3 && typeof point[2] === 'string' && point[2] !== 'linear' ? [local, point[1], point[2]] : [local, point[1]]
    })
  }
  return undefined
}

function runProcess(
  command: string,
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal; label: string },
): Promise<{ code: number; out: string; err: string }> {
  const { signal, label } = options
  if (signal?.aborted) return Promise.reject(new Error(`${label} 没有跑:这一轮已被中止`))
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk: Buffer) => {
      out = (out + chunk.toString('utf8')).slice(-20_000)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      err = (err + chunk.toString('utf8')).slice(-20_000)
    })
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            child.kill('SIGKILL')
            reject(new Error(`${label} 超时(${options.timeoutMs}ms)`))
          }, options.timeoutMs)
        : null
    const stop = (): void => {
      if (timer) clearTimeout(timer)
      child.kill('SIGKILL')
      reject(new Error(`${label} 已中止`))
    }
    signal?.addEventListener('abort', stop, { once: true })
    child.once('error', (error) => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      reject(error)
    })
    child.once('close', (code) => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      resolvePromise({ code: code ?? -1, out, err })
    })
  })
}

async function probeAudio(file: string, stream: number, signal?: AbortSignal): Promise<ProbeAudioInfo> {
  const result = await runProcess(
    ffprobePath(),
    ['-v', 'error', '-select_streams', `a:${stream}`, '-show_entries', 'stream=channels,duration:format=duration', '-of', 'json', file],
    { timeoutMs: 30_000, signal, label: 'ffprobe' },
  )
  if (result.code !== 0) return { channels: 0, duration: null }
  try {
    const data = JSON.parse(result.out) as {
      streams?: Array<{ channels?: number | string; duration?: number | string }>
      format?: { duration?: number | string }
    }
    const audio = data.streams?.[0]
    if (!audio) return { channels: 0, duration: null }
    const channels = Number(audio.channels) || 2
    const streamDur = Number(audio.duration)
    const formatDur = Number(data.format?.duration)
    const duration = Number.isFinite(streamDur) && streamDur > 0 ? streamDur : Number.isFinite(formatDur) && formatDur > 0 ? formatDur : null
    return { channels, duration }
  } catch {
    return { channels: 0, duration: null }
  }
}

let cachedFilterScriptOption: { bin: string; flag: string } | null = null

function filterScriptOption(): string {
  const bin = ffmpegPath()
  if (cachedFilterScriptOption?.bin === bin) return cachedFilterScriptOption.flag
  const run = spawnSync(bin, ['-hide_banner', '-version'], { encoding: 'utf8', windowsHide: true })
  const major = Number(/^ffmpeg version n?(\d+)\./m.exec(String(run.stdout ?? ''))?.[1])
  const flag = Number.isFinite(major) && major < 7 ? '-filter_complex_script' : '-/filter_complex'
  cachedFilterScriptOption = { bin, flag }
  return flag
}

interface Candidate {
  clip: Clip
  file: string
  stream: number
  volume: number
  speed: number
}

function collectCandidates(dir: string, doc: FilmDoc): { candidates: Candidate[]; error?: string } {
  const candidates: Candidate[] = []
  for (const track of doc.tracks) {
    // muted 或 hidden 轨道都不出声(与 OpenFilm timeline.mjs 一致)
    if (track.muted || track.hidden) continue
    for (const clip of track.clips) {
      if (clip.kind !== 'audio' && clip.kind !== 'video') continue
      if ('disabled' in clip.extra) continue
      const volume = clip.volume ?? 1
      if (!(Number.isFinite(volume) && volume > 0)) continue
      const speed = clip.speed ?? 1
      if (!(Number.isFinite(speed) && speed > 0)) continue
      const { path: rawPath, stream } = parseSrcTrack(clip.src)
      const file = resolveInside(dir, rawPath)
      if (!file) return { candidates: [], error: `音频路径超出项目目录:${clip.src}` }
      if (!existsSync(file)) return { candidates: [], error: `音频素材不存在:${clip.src}` }
      candidates.push({ clip, file, stream, volume, speed })
    }
  }
  return { candidates }
}

/**
 * 确定性地混出整片音轨,不依赖 OpenFilm 补丁。
 * 片子没有任何可听片段时返回 `{ out: null, code: 0 }`,不写输出文件。
 */
export async function mixFilmSound(filmDir: string, options: MixSoundOptions): Promise<MixResult> {
  if (options.signal?.aborted) throw new Error('renderSound 没有跑:这一轮已被中止')
  const dir = resolve(filmDir)
  const filmPath = join(dir, FILM_FILE)
  if (!existsSync(filmPath)) return { out: null, log: `找不到剪辑单:${filmPath}`, code: 1 }

  let doc: FilmDoc
  try {
    const parsed = parseFilm(readFileSync(filmPath, 'utf8'))
    const fatal = parsed.issues.filter((item) => item.level === 'error')
    if (fatal.length > 0) return { out: null, log: `剪辑单有错:${fatal.map((item) => item.message).join('; ')}`, code: 1 }
    doc = parsed.doc
  } catch (error) {
    return { out: null, log: `读不了剪辑单:${error instanceof Error ? error.message : String(error)}`, code: 1 }
  }

  const { candidates, error: collectError } = collectCandidates(dir, doc)
  if (collectError) return { out: null, log: collectError, code: 1 }
  if (candidates.length === 0) return { out: null, log: '! the film has no sound to mix', code: 0 }

  // 每个 (file, stream) 只探测一次声道数与时长
  const unique = new Map<string, { file: string; stream: number }>()
  for (const item of candidates) {
    const key = `${item.file}\0${item.stream}`
    if (!unique.has(key)) unique.set(key, { file: item.file, stream: item.stream })
  }
  const probed = new Map<string, ProbeAudioInfo>()
  const entries = [...unique.entries()]
  for (let i = 0; i < entries.length; i += 4) {
    await Promise.all(
      entries.slice(i, i + 4).map(async ([key, target]) => {
        probed.set(key, await probeAudio(target.file, target.stream, options.signal))
      }),
    )
  }

  const clips: MixClip[] = []
  let maxProbedEnd = 0
  for (const item of candidates) {
    const info = probed.get(`${item.file}\0${item.stream}`)
    if (!info || info.channels <= 0) continue
    const rawFrom = Math.max(0, item.clip.start ?? 0)
    const rawTo = item.clip.end ?? info.duration
    const skip = Math.max(0, -item.clip.at)
    const from = rawFrom + skip * item.speed
    const to = rawTo
    if (to !== null && (to - from) / item.speed < 1 / MIX_RATE) continue
    const at = Math.max(0, item.clip.at)
    const fullLength = rawTo !== null ? (rawTo - rawFrom) / item.speed : null
    if (to !== null) maxProbedEnd = Math.max(maxProbedEnd, at + (to - from) / item.speed)

    const rawFade = clipFadeOf(item.clip)
    let fade: MixFade | undefined
    if (rawFade && fullLength !== null && fullLength > 0) {
      const k = rawFade[0] + rawFade[1] > fullLength ? fullLength / (rawFade[0] + rawFade[1]) : 1
      fade = { in: rawFade[0] * k, out: rawFade[1] * k, length: fullLength, ...(skip > 0 ? { skip } : {}) }
    }
    const levels = clipLevelsOf(item.clip, rawFrom, item.speed)
    if (levels && skip > 0 && !fade) fade = { in: 0, out: 0, length: fullLength ?? Number.POSITIVE_INFINITY, skip }

    clips.push({
      file: item.file,
      stream: item.stream,
      channels: info.channels,
      at,
      from,
      to,
      volume: item.volume,
      speed: item.speed,
      ...(fade ? { fade } : {}),
      ...(levels ? { levels } : {}),
    })
  }

  if (clips.length === 0) return { out: null, log: '! the film has no sound to mix', code: 0 }

  // 优先用剪辑单总时长(与分段渲染的画面时长完全一致);剪辑单存在未定长片段时按实测结尾补齐
  let duration = filmDuration(doc)
  if (duration === null) {
    let end = maxProbedEnd
    for (const track of doc.tracks) {
      for (const clip of track.clips) {
        const len = clipLength(clip)
        if (len !== null) end = Math.max(end, clip.at + len)
      }
    }
    duration = end
  }
  if (!(duration > 0)) return { out: null, log: '! the film has no sound to mix', code: 0 }

  const target = resolve(dir, options.out)
  mkdirSync(dirname(target), { recursive: true })
  const ext = extname(target) || '.m4a'
  const id = `${process.pid}-${++tempSeq}`
  const temp = `${target}.mix-${id}${ext}`
  const { inputs, filter } = buildMixGraph(clips, duration)
  const long = filter.length + inputs.reduce((sum, arg) => sum + arg.length + 3, 0) > COMMAND_ROOM
  const script = long ? `${target}.${id}.filter` : null
  if (script) writeFileSync(script, filter, 'utf8')

  try {
    const graphArgs = script ? [filterScriptOption(), script] : ['-filter_complex', filter]
    const codec = audioCodecFor(target)
    const args = ['-hide_banner', '-nostdin', '-v', 'error', '-y', ...inputs, ...graphArgs, '-map', '[out]', '-t', num(duration), ...codec, temp]
    const timeoutMs = options.timeoutMs ?? Math.round((120 + duration * 2) * 1000)
    const result = await runProcess(ffmpegPath(), args, { timeoutMs, signal: options.signal, label: 'ffmpeg 混音' })
    if (result.code !== 0 || !existsSync(temp)) {
      rmSync(temp, { force: true })
      const log = `${result.out}${result.err ? `\n${result.err}` : ''}`.trim() || `ffmpeg 退出码 ${result.code}`
      return { out: null, log, code: result.code || 1 }
    }
    renameSync(temp, target)
    return { out: target, log: `♪ ${Number(duration.toFixed(3))}s of sound → ${target}`, code: 0 }
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  } finally {
    if (script) rmSync(script, { force: true })
  }
}

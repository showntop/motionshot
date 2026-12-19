// @motionshot/agent — 剪辑单与出片类工具:排剪辑单、出静帧、渲成片、体检、出海报。
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { clipLength, filmDuration, normalizeClip, STATE_DIR, type Clip, type FilmDoc, type Track } from '@motionshot/protocol'
import { filmKey, pruneSegmentCache, renderFilmSmart, renderStills, withProjectLock } from '@motionshot/render'
import { DEFAULT_REVIEW_LIMITS, MAX_SHEET_BYTES, consistencySheet, contactSheet, ffmpegPath, grabFrame, motionFindings, motionProfile, motionStrip, probe, review, reviewTracks, shotMotion, stillShots, type Finding, type ReviewLimits, type ReviewSpan, type ShotMotion } from '@motionshot/review'
import { textSimilarity, type SttCapability } from '@motionshot/capabilities'
import { shortHash } from '../film-workspace.js'
import { readVoiceIndex } from '../context.js'
import { materialsReport } from '../materials.js'
import { critiqueFilm, type Critique } from '../reviewer.js'
import { reviewLlmFromEnv } from '../providers.js'
import { LLMTimeoutError } from '../llm.js'
import { partSpan } from './parts.js'
import { densityOf, localScripts } from './checks.js'
import { POSTER, clipProblems, commitFilm, done, fail, fileHash, fillOpenClips, filmProblems, guardedOut, mediaIssues, num, numbers, qualityProfile, schema, str, text, tryRead, type ToolDefinition } from './shared.js'
import type { FilmWorkspace } from '../film-workspace.js'
import { lookStatus, modeOf, scriptStatus } from '../script.js'

/** 数值收成数字:filmProblems 已经保证它是数字或数字字符串;缺的字段原样留着,由序列化与解析按缺省处理 */
function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : (value as number)
}

/** 样片(range)的输出名:放在 .state/samples/,绝不占用交付文件名 */
export function sampleOut(range: number[]): string {
  const at = (n: number): string => String(Math.round(n * 1000) / 1000)
  return `${STATE_DIR}/samples/sample-${at(range[0]!)}-${at(range[1]!)}.mp4`
}

/**
 * 从输出名里读回样片盖住的成片区间。审样片时按镜头取帧要把这段起点减掉,
 * 不然越界的时刻全被钳到样片最后一帧——几镜拿到同一张图,审片会据此判成「卡住」。
 */
export function sampleRangeOf(out: string): [number, number] | null {
  const hit = /samples\/sample-(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\.mp4$/.exec(out.replace(/\\/g, '/'))
  if (!hit) return null
  const from = Number(hit[1])
  const until = Number(hit[2])
  return Number.isFinite(from) && Number.isFinite(until) && until > from ? [from, until] : null
}

/** 一轮审片最多给几张图:联系表 1 + 开头 3 + 运动条 4 + 原尺寸 4;再多只是多烧钱,读不完 */
const MAX_REVIEW_IMAGES = 12
/** 一次调用最多出几页静帧:一页一张图,再多只是多烧钱与多占上下文 */
export const MAX_BATCH_STILLS = 6
/** 运动条最多几行、开头最多几帧 */
const MAX_REVIEW_STRIPS = 4
const HOOK_FRAMES = [0.5, 1.5, 2.5]

/**
 * 本轮改动过的镜头:变更集里最近一轮动过的 shots/<id>.html。
 * 读不到(没有轮次、没有变更集、这一轮没改镜头页)就返回 null:按全片审,和以前一样。
 */export function changedShotsOf(workspace: FilmWorkspace): string[] | null {
  try {
    const rounds = workspace.record.rounds().filter((row) => row.status !== 'voided')
    const last = rounds.at(-1)
    if (!last) return null
    const ids = new Set<string>()
    for (const change of workspace.record.changesOf(last.id)) {
      const matched = /^shots\/(.+)\.html$/i.exec(change.path)
      if (matched) ids.add(matched[1]!)
    }
    return ids.size > 0 ? [...ids] : null
  } catch {
    return null
  }
}

/** 把成片的音轨抽成 mp3 再转写:量的是整片混音,不是单句旁白 */
async function transcribeFilm(file: string, stt: SttCapability, language?: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'motionshot-stt-'))
  const audio = join(dir, 'mix.mp3')
  try {
    const code = await new Promise<number>((resolvePromise) => {
      const child = spawn(ffmpegPath(), ['-v', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', audio], { stdio: ['ignore', 'ignore', 'ignore'] })
      child.once('error', () => resolvePromise(-1))
      child.once('close', (value) => resolvePromise(value ?? -1))
    })
    if (code !== 0 || !existsSync(audio)) throw new Error('抽音轨失败')
    const heard = await stt.transcribe({ bytes: new Uint8Array(readFileSync(audio)), mime: 'audio/mpeg' }, language)
    return heard.text
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 字号下限:横屏不小于画面高度的 4.5%,竖屏不小于 5.5%(见 guides/subtitle.md) *//** 竖屏的字幕与正文要大一些:同样的手机,竖着看时字占的宽度更少 */
const PORTRAIT_FONT_SHARE = 0.055

/**
 * 写死的像素字号:font-size / font 简写 / 画布的 ctx.font 都算。
 * 只认紧贴 px 的数字:运行时算出来的字号(${H*0.045}px 之类)与图片里的字扫不到,也就不会误报。
 */
const LITERAL_FONT_PX = /font(?:-size)?\s*[:=]\s*[^;{}\n]{0,80}?(\d+(?:\.\d+)?)px/gi

/**
 * 字号量化:把页面与本地脚本里写死的像素字号按成片高度归一化,低于下限的报出来。
 * 只报告、不拦:小标注、角标本来就该小;运行时算出来的字号这里看不到,拿不准就渲原尺寸静帧看。
 */
export function fontFindings(workspace: FilmWorkspace, film: FilmDoc, limits: { minFontShare?: number } = {}): Finding[] {
  const share = limits.minFontShare ?? (film.height > film.width ? PORTRAIT_FONT_SHARE : DEFAULT_REVIEW_LIMITS.minFontShare)
  const limit = Math.round(film.height * share * 10) / 10
  const findings: Finding[] = []
  const seen = new Set<string>()
  /** 全片汇总成一条:每镜一条会让同一部片子每轮报十几条,模型只能反复判断「这是不是有意的小标注」 */
  const rows: Array<{ shot: string; count: number; smallest: number }> = []
  for (const clip of film.tracks.flatMap((track) => track.clips)) {
    if (clip.kind !== 'page' || seen.has(clip.src)) continue
    seen.add(clip.src)
    let body: string
    try {
      body = readFileSync(workspace.path(clip.src), 'utf8')
    } catch {
      continue
    }
    const files = [clip.src, ...localScripts(workspace, clip.src, body)]
    const sizes: number[] = []
    for (const file of files) {
      let text = body
      if (file !== clip.src) {
        try {
          text = readFileSync(workspace.path(file), 'utf8')
        } catch {
          continue
        }
      }
      for (const match of text.matchAll(LITERAL_FONT_PX)) sizes.push(Number(match[1]))
    }
    const small = sizes.filter((size) => Number.isFinite(size) && size > 0 && size < limit)
    if (small.length === 0) continue
    rows.push({ shot: clip.shot ?? clip.id, count: small.length, smallest: Math.min(...small) })
  }
  if (rows.length === 0) return findings
  const total = rows.reduce((sum, row) => sum + row.count, 0)
  const smallest = Math.min(...rows.map((row) => row.smallest))
  const where = rows.length > 6 ? `${rows.slice(0, 6).map((row) => row.shot).join('、')} 等 ${rows.length} 镜` : rows.map((row) => row.shot).join('、')
  findings.push({
    level: 'warning',
    message: `字号:${total} 处写死的字号低于 ${limit}px(画高的 ${Math.round(share * 1000) / 10}%,字幕与正文的下限),最小 ${smallest}px,涉及镜头 ${where}。字幕与正文要调到 ${limit}px 以上;导航、角标这类有意的小标注可以不管,那就用 limits.minFontShare 把这条阈值调低。运行时算出来的字号和图片里的字这里扫不到,拿不准就 render_stills 看原尺寸静帧`,
  })
  return findings
}

const LIMIT_KEYS = Object.keys(DEFAULT_REVIEW_LIMITS) as Array<keyof ReviewLimits>

/** 从工具参数里挑出被覆盖的体检阈值:只认已知的键与有限数字,其余忽略 */
export function limitsFrom(raw: unknown): ReviewLimits {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: ReviewLimits = {}
  for (const key of LIMIT_KEYS) {
    const value = (raw as Record<string, unknown>)[key]
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
  }
  return out
}

export const filmTools: ToolDefinition[] = [
  {
    name: 'put_film',
    description:
      '整体写入剪辑单 film.html:舞台尺寸、样式与轨道。每镜一个页面片段;旁白片段标同一个 data-shot;配乐/音效放在只放声音的轨道里(常用 id="sound";同一轨道的片段不能重叠——铺在配乐上的音效另开一条音频轨道,如 id="sfx");转场用相邻轨道重叠加双方淡变。每个片段都要写 start 和 end(素材自身的起止秒);没写的片段由工具按素材时长补全,补不了的会报错让你写明。用户的手改 overrides 会自动保留,不要手写它们。写入前校验,不合规则回退并返回 issues。',
    parameters: schema(
      {
        film: {
          type: 'object',
          description: 'FilmDoc:{width,height,lang,css,tracks:[{id?,hidden?,muted?,locked?,clips:[{id,kind,src,at,start,end,speed?,volume?,class?,style?,shot?,overrides?}]}]}',
        },
      },
      ['film'],
    ),
    async run(args, ctx) {
      const { workspace } = ctx
      // 形状先查一遍:轨道不是数组、clips 写成空字符串、数值写成 "abc" 都在这里说清,
      // 不让 normalizeClip 拿着字符串取 .src,也不让 track.clips.map 抛一句没头没尾的 TypeError
      const problems = filmProblems(args.film)
      if (problems.length > 0) {
        return fail(`剪辑单参数不合法:${problems.join(';')}`, undefined, {
          code: 'invalid_args',
          retry_hint: 'film 写成 { width, height, lang, css, tracks: [{ id?, clips: [{ id, kind, src, at, start, end, shot? }] }] };数值写数字或数字字符串,没有片段的轨道写 "clips": []。',
        })
      }
      const film = args.film as FilmDoc
      workspace.ensureFilm()
      const doc: FilmDoc = {
        width: toNumber(film.width),
        height: toNumber(film.height),
        lang: film.lang ?? 'zh',
        css: film.css ?? '',
        tracks: film.tracks.map((track) => ({
          ...track,
          clips: (track.clips ?? []).map((clip) => normalizeClip({ ...clip, extra: clip.extra ?? {}, overrides: Array.isArray(clip.overrides) ? clip.overrides : [] })),
        })),
      }
      const written = await commitFilm(workspace, doc, 'put_film')
      if (!written.ok) return fail(`剪辑单不合规,已回退:${written.issues[0]?.message ?? '见 issues'}`, written.issues)
      // 哪些片段的起止是工具按素材时长补的,告诉 agent 一声
      // 不回整份剪辑单:180 镜的 doc 约 26k,必然撞回执上限,而改动前后模型手里都有自己写的那份;
      // 剪辑单的规模在状态索引里(镜数、时长、校验问题),要看某一页用 read_file
      return done({
        clips: doc.tracks.reduce((sum, track) => sum + track.clips.length, 0),
        warnings: written.warnings,
        ...(written.filled.length > 0 ? { filled: written.filled } : {}),
      })
    },
  },
  {
    name: 'patch_film',
    description:
      '局部改剪辑单:只给要动的那一批片段(upsert:按 id 新增或替换;remove:按 id 删掉),别的片段原样不动。' +
      '长片或只改几个镜头时用它,比 put_film 省得多——put_film 要把全片所有片段重写一遍,30 分钟 180 镜时每段都要付一次。' +
      '片段的字段与 put_film 相同(每个片段写 start 和 end,没写的由工具按素材时长补全)。' +
      '仍然整体校验结构:片段 id 不重复、id 只用小写字母数字连字符、引用的文件存在、路径在项目内、起止与淡入淡出合法、旁白与画面标同一个 data-shot;不合规就回退并返回 issues,自己修不了就退回 put_film 整份重写。页面能不能画出画面不在这里判——那是渲染器加载过才算数的事。' +
      '用户的手改 overrides 自动保留,不要手写它们。',
    parameters: schema(
      {
        upsert: {
          type: 'array',
          items: { type: 'object' },
          description:
            '要新增或替换的片段:每项 { id, kind, src, at, start, end, speed?, volume?, class?, style?, shot?, track? }。' +
            'id 已存在就整条替换(不传的字段按缺省,不是保留旧值——要保留就把那一项一起写上);track 是轨道 id:没有这条轨道就新建一条;替换已有片段时不给 track 留在原轨道,给了不同的 track 就挪过去;新片段不给 track 放第一条轨道。',
        },
        remove: {
          type: 'array',
          items: { type: 'string' },
          description: '要删掉的片段 id(镜头改了页面文件、这一镜不要了时用)',
        },
      },
    ),
    async run(args, ctx) {
      const { workspace } = ctx
      const upsert = Array.isArray(args.upsert) ? (args.upsert as Array<Record<string, unknown>>) : []
      const remove = Array.isArray(args.remove) ? (args.remove as unknown[]).filter((id): id is string => typeof id === 'string' && id.trim() !== '') : []
      if (upsert.length === 0 && remove.length === 0) return fail('upsert 与 remove 不能都为空:要改什么就写什么')
      const problems = upsert.flatMap((raw, index) => clipProblems(raw, `upsert 的第 ${index + 1} 项`))
      if (problems.length > 0) {
        return fail(`剪辑单参数不合法:${problems.join(';')}`, undefined, {
          code: 'invalid_args',
          retry_hint: 'upsert 的每一项写成 { id, kind, src, at, start, end, shot?, track? };数值写数字或数字字符串。',
        })
      }
      workspace.ensureFilm()
      const read = tryRead(workspace)
      if (!read) return fail('读不到现有剪辑单:先用 put_film 排一份完整的,之后才用 patch_film 局部改')
      const current = read.project.film
      // 现有片段按 id 索引;轨道结构原样留着,只在对应轨道上增删改
      const tracks = current.tracks.map((track) => ({ ...track, clips: [...track.clips] }))
      const removed: string[] = []
      const missing: string[] = []
      for (const id of remove) {
        const holder = tracks.find((track) => track.clips.some((clip) => clip.id === id))
        if (!holder) {
          missing.push(id)
          continue
        }
        holder.clips = holder.clips.filter((clip) => clip.id !== id)
        removed.push(id)
      }
      const added: string[] = []
      const replaced: string[] = []
      const trackFor = (id: string): Track => {
        const found = tracks.find((track) => track.id === id)
        if (found) return found
        const made: Track = { id, clips: [] }
        tracks.push(made)
        return made
      }
      for (const raw of upsert) {
        const id = typeof raw.id === 'string' ? raw.id.trim() : ''
        if (!id) return fail('upsert 里每一项都要有 id')
        const wanted = typeof raw.track === 'string' ? raw.track.trim() : ''
        // track 只是告诉我们放哪条轨道,不是片段自己的属性:不能让它跟着落进剪辑单
        const { track: _track, ...own } = raw
        const clip = normalizeClip({
          ...(own as unknown as Clip),
          id,
          extra: (raw.extra as Record<string, string>) ?? {},
          overrides: Array.isArray(raw.overrides) ? raw.overrides : [],
        })
        const owner = tracks.find((track) => track.clips.some((item) => item.id === id))
        if (owner) {
          // 整条替换:没指定轨道(或指定了原轨道)时留在原位置;明确指定另一条轨道就挪过去
          if (wanted && wanted !== owner.id) {
            const target = trackFor(wanted)
            owner.clips = owner.clips.filter((item) => item.id !== id)
            target.clips.push(clip)
          } else {
            const index = owner.clips.findIndex((item) => item.id === id)
            owner.clips[index] = clip
          }
          replaced.push(id)
        } else {
          const holder = wanted ? trackFor(wanted) : tracks[0]
          if (!holder) return fail('现有剪辑单没有轨道:先用 put_film 排一份完整的')
          holder.clips.push(clip)
          added.push(id)
        }
      }
      const doc: FilmDoc = { ...current, tracks }
      const written = await commitFilm(workspace, doc, 'patch_film')
      if (!written.ok) return fail(`改完剪辑单不合规,已回退(现有剪辑单没动):${written.issues[0]?.message ?? '见 issues'}`, written.issues)
      return done({
        // 不回整份剪辑单:局部改的卖点就是省,回整份 doc 等于每次小改都烧 20k 上下文
        clips: doc.tracks.reduce((sum, track) => sum + track.clips.length, 0),
        added,
        replaced,
        removed,
        ...(missing.length > 0 ? { missing, note: `这些 id 不在剪辑单里,没有删:${missing.join('、')}` } : {}),
        warnings: written.warnings,
        ...(written.filled.length > 0 ? { filled: written.filled } : {}),
      })
    },
  },
  {
    name: 'render_stills',
    description:
      '出页面在几个时刻的静帧,排成一张图并回传给你看。写完页面先自己看:风格、文字、构图。页面内容与时刻都没变时直接用缓存。src 用 shots/<镜头 id>.html:每一镜的关键帧按这个 id 挂到镜头上;同一次调用里同一镜给多次(batch 里同 src 多行,或单次多个 ts 太挤时分开出)会挂成多张,确认页可切换或宫格查看,下一次调用整组替换这一镜的关键帧。' +
      `一次要看几页就用 batch(每项 { src, ts },最多 ${MAX_BATCH_STILLS} 页):一次调用、一次回执,比一页一次省掉几次往返——每次往返都要把已有上下文重发一遍。`,
    parameters: schema(
      {
        src: str('页面相对路径,如 shots/01.html;与 batch 二选一'),
        ts: { type: 'array', items: { type: 'number' }, description: '时刻(秒)列表;与 batch 二选一' },
        batch: {
          type: 'array',
          items: { type: 'object' },
          description: `一次出多页:每项 { src, ts };最多 ${MAX_BATCH_STILLS} 页,顺序渲染,回执里 images 按顺序给`,
        },
      },
      [],
    ),
    async run(args, ctx) {
      const { workspace } = ctx
      try {
        const requests: Array<{ src: string; ts: number[] }> = []
        const rawBatch = Array.isArray(args.batch) ? (args.batch as unknown[]) : null
        if (rawBatch) {
          if (args.src !== undefined || args.ts !== undefined) return fail('src / ts 与 batch 二选一:要么给一页,要么给一批', undefined, { code: 'invalid_args', retry_hint: '只给一页就写 src + ts;一次多页就只写 batch。' })
          for (const [index, item] of rawBatch.entries()) {
            const row = (item ?? {}) as { src?: unknown; ts?: unknown }
            const src = typeof row.src === 'string' ? row.src.trim() : ''
            const ts = Array.isArray(row.ts) ? row.ts.map(Number).filter((value) => Number.isFinite(value)) : []
            if (!src) return fail(`batch 的第 ${index + 1} 项缺 src`)
            if (ts.length === 0) return fail(`batch 的第 ${index + 1} 项(${src})的 ts 至少给一个时刻`)
            requests.push({ src, ts })
          }
          if (requests.length === 0) return fail('batch 至少给一页:{ src, ts }')
          if (requests.length > MAX_BATCH_STILLS) {
            return fail(`一次最多出 ${MAX_BATCH_STILLS} 页的静帧,这次给了 ${requests.length} 页:分几批`, undefined, {
              code: 'invalid_args',
              retry_hint: `把 batch 拆成每批不超过 ${MAX_BATCH_STILLS} 页。`,
            })
          }
        } else {
          if (typeof args.src !== 'string' || !Array.isArray(args.ts)) {
            return fail('给一页就写 src + ts;一次多页就写 batch', undefined, { code: 'invalid_args', retry_hint: 'render_stills({ src: "shots/01.html", ts: [1, 2] }) 或 render_stills({ batch: [{ src, ts }] })' })
          }
          const src = text(args, 'src')
          const ts = numbers(args, 'ts')
          if (ts.length === 0) return fail('ts 至少给一个时刻')
          requests.push({ src, ts })
        }
        for (const request of requests) {
          if (!existsSync(workspace.path(request.src))) return fail(`页面不存在:${request.src}`)
        }
        // OpenFilm 只认已有 film.html 的片子;静帧排在写剪辑单之前,所以先给一份空的
        workspace.ensureFilm()
        // 镜头 id 与 shots/<id>.html 对齐:分镜墙靠它把关键帧挂到镜头上
        const shots = requests.map((request) => request.src.split('/').pop()?.replace(/\.html$/i, '') ?? '')
        const keys = requests.map((request) => shortHash('still', request.src, fileHash(workspace.path(request.src)), ...request.ts.map(String)))
        const cached = keys.map((key) => workspace.cached(key))
        const pending = requests.flatMap((request, index) => (cached[index] ? [] : [{ ...request, key: keys[index]! }]))
        const rendered = new Map<string, string>()
        const failed: Array<{ src: string; error: string }> = []
        // 渲染与收产物在同一个项目锁里:OpenFilm 按时刻命名静帧,下一个调用一启动就会盖掉这一张;
        // 一批也在同一个锁里顺序渲——并发会互相覆盖,排队也省不掉
        if (pending.length > 0) {
          await withProjectLock(workspace.home, async () => {
            for (const item of pending) {
              try {
                const { image } = await renderStills(workspace.home, { src: item.src, ts: item.ts }, undefined, ctx.signal)
                const copy = `${STATE_DIR}/stills/${item.key}${extname(image) || '.png'}`
                mkdirSync(dirname(workspace.path(copy)), { recursive: true })
                cpSync(workspace.path(image), workspace.path(copy))
                rendered.set(item.key, copy)
              } catch (error) {
                // 一页失败不影响别的页:出成的照常回传,没出成的点名
                failed.push({ src: item.src, error: error instanceof Error ? error.message : String(error) })
              }
            }
          })
        }
        const images: Array<{ src: string; shot: string; image: string; cached: boolean }> = []
        const byShot = new Map<string, string[]>()
        for (const [index, request] of requests.entries()) {
          const image = cached[index] ?? rendered.get(keys[index]!)
          if (!image) continue
          if (!cached[index]) workspace.remember(keys[index]!, image)
          const shot = shots[index]!
          if (shot) {
            const list = byShot.get(shot) ?? []
            list.push(image)
            byShot.set(shot, list)
          }
          images.push({ src: request.src, shot, image, cached: Boolean(cached[index]) })
        }
        // 同一次调用里同一镜出现多次就挂成多张关键帧;下一次调用整组替换这一镜的图
        for (const [shot, refs] of byShot) workspace.attachStills(shot, refs)
        if (images.length === 0) return fail(failed.map((item) => `${item.src}:${item.error}`).join('\n') || '没有出任何静帧')
        // 单页保持原来的回执形状
        if (!rawBatch) {
          const only = images[0]!
          return done({ image: only.image, cached: only.cached, shot: only.shot }, [workspace.path(only.image)])
        }
        return done(
          {
            images,
            ...(failed.length > 0 ? { failed, note: `有 ${failed.length} 页没出成:修好再单独出这几页` } : {}),
          },
          images.map((item) => workspace.path(item.image)),
        )
      } catch (error) {
        return fail(error)
      }
    },
  },
  {
    name: 'render_film',
    description:
      '渲染成片。整片渲染要求文案驱动先经用户确认文案(script,改过之后要重新确认)且 look(分镜与关键帧)已被用户批准;range 或 part 可以只渲一小段做样片(样片写在 .state/samples/,不占用交付文件名;range 盖住整片时按整片处理,门禁照常)。画面密度(单个镜头最长 10 秒、每分钟至少 8 个镜头)只是参考:不达标照样渲,数字放在 warnings 里;阈值可以用 maxShotSeconds / minShotsPerMinute 改。要不要先渲样片给用户看由你判断,长片建议先渲 10–15 秒。剪辑单与页面没变时命中缓存;声音是单独混的,只改音量、音效、配乐或让路曲线时画面一段都不重渲,重跑一次很快。成片写回 cache 后用 review_film 体检。',
    parameters: schema({
      out: str('输出文件名,缺省 <片子名>.mp4'),
      range: { type: 'array', items: { type: 'number' }, description: '[起, 止] 秒,只渲一段' },
      part: str('只渲某一段做样片:段 id(来自 plan_parts)'),
      maxShotSeconds: num('放宽:单个镜头最长多少秒(缺省 10)'),
      minShotsPerMinute: num('放宽:每分钟至少多少个镜头(缺省 8)'),
    }),
    async run(args, ctx) {
      const { workspace } = ctx
      let range = Array.isArray(args.range) ? (args.range as number[]) : undefined
      if (typeof args.part === 'string') {
        const span = partSpan(workspace.parts(), args.part)
        if (!span) return fail(`没有这一段:${args.part}(先 plan_parts)`)
        range = [span.from, span.until]
      }
      if (range && range.length !== 2) return fail('range 必须是 [起, 止]')
      let read = tryRead(workspace)
      /** 附件用途上只报告不拦的问题(没定用途、声明要用却没进片) */
      const materialWarnings: string[] = []
      // 存量或手改的剪辑单可能有片段没写起止:补全并落盘,成片时长才算得出来。
      // 不补的话分段会退化成整片重渲,长片门禁也会因为时长是 null 被绕过。
      if (read) {
        const open = await fillOpenClips(workspace.home, read.project.film)
        if (open.unfilled.length > 0) {
          return fail(`剪辑单里有片段的起止定不下来,先修再渲:\n${open.unfilled.map((item) => `- ${item.id}(${item.src}):${item.reason}`).join('\n')}\n在 put_film 里给它们写上 start 和 end`)
        }
        if (open.filled.length > 0) {
          const written = await commitFilm(workspace, read.project.film, 'render_film')
          if (!written.ok) return fail('补全片段起止后剪辑单不合规', written.issues)
          read = tryRead(workspace) ?? read
        }
        // 渲染前预检:声音与视频片段的 #t= 不能超出素材自身长度。
        // 写剪辑单时已经查过一遍,但手改、存量或绕过 put_film 写进来的 film.html 没人查,
        // 越界会渲出尾部静音或静帧,白等一整片的时间。
        const media = await mediaIssues(workspace.home, read.project.film)
        if (media.length > 0) {
          return fail(`剪辑单里有片段的 #t= 超出素材长度,先修再渲:\n${media.map((issue) => `- ${issue.message}`).join('\n')}\n在 put_film 里把 end 改到素材长度之内`, media)
        }
        // 附件用途:定成参考的附件进了剪辑单或页面就不渲(护栏),没定用途与声明要用却没进片的只报告
        const materials = materialsReport(workspace)
        if (materials.errors.length > 0) {
          return fail(`附件用途有问题,先修再渲:\n${materials.errors.map((issue) => `- ${issue.message}`).join('\n')}`, materials.errors)
        }
        materialWarnings.push(...materials.warnings.map((issue) => issue.message))
      }
      const seconds = read ? filmDuration(read.project.film) : null
      // range 盖住整片时它就是整片:门禁、缓存与输出都按整片办,不能拿 range 绕门禁
      if (range && seconds !== null && range[0]! <= 0.001 && range[1]! >= seconds - 0.05) range = undefined
      if (!range && modeOf(workspace) === 'script') {
        const status = scriptStatus(workspace)
        if (!status.exists) return fail('这部片子是文案驱动,还没有 script.md:先写文案、request_approval(stage="script") 确认文案,再进入分镜与关键帧')
        if (!status.approved) {
          return fail(
            `整片渲染需要用户先确认文案${status.stale ? `(确认之后又改过:${status.changed.join('、')};改动的拍要重新 generate_voice 并用实际时长回填)` : ''}:调 request_approval(stage="script") 给用户看文案并确认,确认后再渲`,
          )
        }
      }
      if (!range) {
        const look = lookStatus(workspace)
        if (!look.approved) {
          if (look.stale) {
            const where = [
              look.changed.length ? `分镜改过:${look.changed.join('、')}` : '',
              look.changedStills.length ? `关键帧变了:${look.changedStills.join('、')}` : '',
              look.removed.length ? `分镜删了:${look.removed.join('、')}` : '',
            ].filter(Boolean).join(';')
            return fail(
              `分镜与关键帧确认之后又改过(${where}):整片渲染前要让用户重新确认。改过的拍先重出关键帧,再调 request_approval(stage="look") 请用户确认,确认后再渲`,
            )
          }
          return fail('整片渲染需要用户先确认分镜与关键帧:先给每一拍出关键帧,再调 request_approval(stage="look") 给用户看分镜表和关键帧,确认后再渲')
        }
      }
      // 样片(range)不需要整片时长;整片渲染必须拿得到确切时长,拿不到就不渲
      if (!range) {
        if (seconds === null || !(seconds > 0)) return fail('读不到成片时长:剪辑单里没有片段。先 put_film 排好剪辑单再渲。')
      }
      // 画面密度只报告、不拦:阈值是默认建议,慢节奏的片子照样渲;不达标时留一条决策记录
      const warnings: string[] = [...materialWarnings]
      if (!range && read) {
        const density = densityOf(read.project.film, {
          ...(typeof args.maxShotSeconds === 'number' ? { maxShotSeconds: args.maxShotSeconds } : {}),
          ...(typeof args.minShotsPerMinute === 'number' ? { minShotsPerMinute: args.minShotsPerMinute } : {}),
        })
        if (density && !density.ok) {
          warnings.push(`画面密度:${density.shotCount} 个镜头 / ${density.filmSeconds} 秒 = 每分钟 ${density.shotsPerMinute} 个,最长 ${density.longestShotSeconds} 秒\n${density.problems.join('\n')}`)
          workspace.appendDecision({ category: 'agent', subject: '画面密度不达标仍整片渲染', choice: `每分钟 ${density.shotsPerMinute} 个镜头,最长 ${density.longestShotSeconds} 秒` })
        }
      }
      const key = filmKey(workspace.home)
      const rendered = workspace.rendered()
      const deliverOut = rendered?.out ?? workspace.outName()
      const asked = typeof args.out === 'string' && args.out.trim() ? args.out.trim() : ''
      // 样片有独立输出名:即使传了 out 也不许覆盖已交付的成片
      const out = range ? (asked && asked !== deliverOut && asked !== workspace.outName() ? asked : sampleOut(range)) : asked || workspace.outName()
      // 成片不能渲到剪辑单或锚点表上去:那两份只能由 put_film / voice_cues 维护
      const guarded = guardedOut(workspace, out)
      if (guarded) return fail(guarded)
      let target: string
      try {
        target = workspace.path(out)
      } catch {
        return fail(`输出路径必须在片子里:${out}`)
      }
      if (!range && rendered?.key === key && rendered.out === out && existsSync(target)) {
        return done({ out: target, cached: true, ...(warnings.length > 0 ? { warnings } : {}) })
      }
      // 渲染器会原地改写输出文件(拼接、响度归一),没法边写边记账:
      // 先渲到缓存目录(不进变更集),渲成了再按内容记账搬进片子。
      // 暂存文件名带一个随机后缀:并行时两个渲染不能共用一个暂存路径
      const staged = `${STATE_DIR}/cache/staged/render-${randomUUID().slice(0, 8)}${extname(out) || '.mp4'}`
      mkdirSync(dirname(workspace.path(staged)), { recursive: true })
      const film = await renderFilmSmart(workspace.home, {
        out: staged,
        signal: ctx.signal,
        ...(range ? { range: [range[0]!, range[1]!] as [number, number] } : {}),
        // 整片重渲动辄一小时:段进度报给界面,让「正在渲染画面」有个数字,而不是只有一个在涨的秒数
        ...(ctx.progress ? { progress: (update) => ctx.progress?.({ done: update.done, total: update.total, reused: update.reused }) } : {}),
      })
      if (film.code !== 0) {
        rmSync(workspace.path(staged), { force: true })
        // 整片失败时旧成片还在,但它已经不代表这一版剪辑单:记下来,别再当已交付
        if (!range) workspace.rememberRenderFailure({ out, message: film.log.slice(-2_000) })
        return fail(`渲染失败:\n${film.log.slice(-2_500)}`)
      }
      workspace.adopt(out, workspace.path(staged))
      if (!range) {
        workspace.rememberRender(key, out)
        // 整片出来了:每一段都记成已渲染
        const parts = workspace.parts()
        if (parts.length > 0) {
          for (const part of parts) part.status = 'rendered'
          workspace.setParts(parts)
        }
      }
      // 渲完顺手淘汰过期的分段:早于保留期没再用过的旧段删掉,最近用过的留着
      pruneSegmentCache(workspace.home)
      // 整片按镜头分段:没改到的段直接复用,只重渲改过的。出片时已自动把整体响度调到目标
      return done({
        out: target,
        loudness: film.loudness,
        ...(range ? { range, sample: true } : { cached: false, segments: film.segments, reused: film.reused, rendered: film.rendered }),
        ...(warnings.length > 0 ? { warnings } : {}),
      })
    },
  },
  {
    name: 'review_film',
    description:
      '体检成片并回传联系表:黑帧、静止、静音、响度、真峰值、人声与配乐的电平差、音效压人声、镜头里长时间不动、每一镜的运动能量、时长与画幅。默认再让一个独立的审片上下文看一遍(策划 + 实测 + 联系表 + 本轮改动镜头的原尺寸帧与运动条 + 开头三秒),把问题列回来;critique=false 可以只看数字。审片默认只审本轮改动过的镜头(长片不必每轮把整片重看一遍),配了 MOTIONSHOT_LLM_REVIEW_MODEL 就换一个模型审。' +
      '长片整片(拆过段)只跑数字体检 + 跨段一致性抽查:每段抽几帧拼成一张小图,专看配色、字号、字体有没有跨段漂移,不再拼整片联系表;单镜的钩子、节奏与文字细节由各段自审负责(渲某一段的样片后审它,或传 scope="part")。阈值都只是默认建议:这部片子有理由就用 limits 覆盖(覆盖会记进决策日志),不要为了过检查去改片子。默认每轮返修最多查两轮(maxRounds 可放宽),超过后把剩余问题写进交付说明。修完必须再渲一次再看。',
    parameters: schema({
      out: str('成片或样片的路径(片子相对路径);缺省用最近一次整片渲染的输出;刚渲了样片要传 out,用 render_film 回执里的样片路径'),
      scope: str('审片范围:auto(缺省,拆过段的整片走跨段一致性抽查,样片与单段走分镜级审片包) / part(按段自审:本轮改动镜头、原尺寸帧、运动条、开头三秒) / film(整片:数字体检 + 跨段一致性抽查)', { enum: ['auto', 'part', 'film'] }),
      critique: { type: 'boolean', description: '是否让独立审片看一遍;缺省 true。传 false 会记进决策日志,交付说明里要写明这一轮没有人看过画面' },
      stills: { type: 'array', items: { type: 'string' }, description: '要抽原尺寸单帧的镜头 id(data-shot 或片段 id);缺省均匀抽最多 4 镜。审片说某镜看不清时用它定向补帧' },
      maxRounds: num('这一轮最多查几轮;缺省按质量档位(普通 2,MOTIONSHOT_QUALITY=premium 时 5);调低会记进决策日志'),
      limits: { type: 'object', description: '覆盖体检阈值,只写要改的键;键名写错会报错并列出可用的键' },
      limitsReason: str('为什么覆盖阈值;会记进决策日志'),
    }),
    async run(args, ctx) {
      const { workspace } = ctx
      // 阈值键名不再常驻在参数描述里:写错就报错并列出可用的键,免得模型以为覆盖生效了其实被静默丢掉
      const rawLimits = args.limits
      if (rawLimits !== undefined && rawLimits !== null) {
        if (typeof rawLimits !== 'object' || Array.isArray(rawLimits)) return fail('limits 要是对象:{ 键: 数值 }')
        const wrong = Object.entries(rawLimits as Record<string, unknown>)
          .filter(([key, value]) => !LIMIT_KEYS.includes(key as keyof ReviewLimits) || typeof value !== 'number' || !Number.isFinite(value))
          .map(([key]) => key)
        if (wrong.length > 0) return fail(`limits 里的键不对或不是有限数字:${wrong.join('、')}。可用的键:${LIMIT_KEYS.join(' / ')}`)
      }
      const asked = typeof args.out === 'string' && args.out.trim() ? args.out.trim() : null
      // 上次整片渲染失败:缺省的 out 指向的是更早的成片,审它没有意义
      const failure = workspace.renderFailure()
      if (!asked && failure) return fail(`上一次渲染失败了,现在 disk 上的是更早的成片,先修好再渲一次再来体检:\n${failure.message.slice(-800)}`)
      const out = (asked ?? workspace.rendered()?.out) ?? workspace.outName()
      const target = workspace.path(out)
      if (!existsSync(target)) {
        // 刚渲了样片接着 review_film 却没传 out:默认 out 是整片,把最近一条样片路径指出来
        let hint = ''
        try {
          const dir = workspace.path(`${STATE_DIR}/samples`)
          const latest = existsSync(dir)
            ? readdirSync(dir)
                .filter((name) => name.endsWith('.mp4'))
                .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
                .sort((a, b) => b.mtime - a.mtime)[0]
            : undefined
          if (latest) hint = `;要审样片就传 out="${STATE_DIR}/samples/${latest.name}"`
        } catch {
          // 样片目录看不了就不给提示
        }
        return fail(`成片不存在:${out}(先 render_film${hint})`)
      }
      // 审片范围先定下来:整片只跑数字体检 + 跨段一致性抽查,样片与单段走分镜级审片包
      const parts = workspace.parts()
      const askedScope = args.scope === 'part' || args.scope === 'film' ? args.scope : 'auto'
      if (askedScope === 'film' && parts.length < 2) return fail('这部片子没有拆段(先 plan_parts):整片只有一段时没有跨段可抽查,按段自审即可(scope="part")')
      let consistencyMode = parts.length >= 2 && (askedScope === 'film' || (askedScope === 'auto' && !out.startsWith(`${STATE_DIR}/samples/`)))
      let consistencyScope: { columns: number; parts: Array<{ id: string; title: string; frames: number }> } | null = null
      const maxRounds = typeof args.maxRounds === 'number' && args.maxRounds > 0 ? args.maxRounds : qualityProfile().maxReviewRounds
      const overrides = limitsFrom(args.limits)
      const limits: ReviewLimits = { ...DEFAULT_REVIEW_LIMITS, ...overrides }
      // 覆盖留痕:阈值是默认建议,不是法律;被覆盖的次数是以后删掉这条约束的依据
      if (Object.keys(overrides).length > 0) {
        workspace.appendDecision({
          category: 'agent',
          subject: '体检阈值覆盖',
          choice: JSON.stringify(overrides),
          ...(typeof args.limitsReason === 'string' && args.limitsReason.trim() ? { reason: args.limitsReason.trim() } : {}),
        })
      }
      // 调低门禁要留痕:不是不许调,是调了要看得见——交付说明里得写明这一轮有没有人看过画面
      const defaultRounds = qualityProfile().maxReviewRounds
      if (args.critique === false) {
        workspace.appendDecision({ category: 'agent', subject: '跳过独立审片', choice: 'critique=false', reason: '这一轮只有数字体检,没有人看过画面' })
      }
      if (typeof args.maxRounds === 'number' && args.maxRounds > 0 && args.maxRounds < defaultRounds) {
        workspace.appendDecision({ category: 'agent', subject: '审片轮次下调', choice: `${defaultRounds} → ${args.maxRounds}` })
      }
      const rounds = workspace.addReviewRound()
      const report = await review(target, limits)
      // 审的是样片时,镜头在成片时间轴上的位置要减去样片起点;完全不在样片里的镜头这一轮没有证据
      const sampleRange = sampleRangeOf(out)
      const sampleFrom = sampleRange ? sampleRange[0] : 0
      const sampleUntil = sampleRange ? sampleRange[1] : Number.POSITIVE_INFINITY
      /** 这一镜落在样片里的那一段,换算成样片本地时间;不在样片里返回 null */
      const spanInSample = (clip: Clip): { at: number; seconds: number } | null => {
        const length = clipLength(clip) ?? 0
        const from = Math.max(clip.at, sampleFrom)
        const until = Math.min(clip.at + length, sampleUntil)
        return until - from > 0.05 ? { at: from - sampleFrom, seconds: until - from } : null
      }
      /** 只留样片盖得到的片段,时间换算成样片本地:冻结区间是样片时间,得跟同一把尺子比 */
      const filmInSample = (): FilmDoc | null => {
        if (!read) return null
        if (!sampleRange) return read.project.film
        return {
          ...read.project.film,
          tracks: read.project.film.tracks.map((track) => ({
            ...track,
            clips: track.clips.flatMap((clip) => {
              const span = spanInSample(clip)
              if (!span) return []
              const start = (clip.start ?? 0) + (span.at + sampleFrom - clip.at)
              return [{ ...clip, at: span.at, start, end: start + span.seconds * (clip.speed ?? 1) }]
            }),
          })),
        }
      }
      // 轨道之间的和谐:人声与配乐的电平差、音效压人声、镜头里长时间不动
      const read = tryRead(workspace)
      const tracks = read ? await reviewTracks(workspace.home, read.project.film, limits) : null
      if (read && tracks) report.findings.push(...stillShots(filmInSample() ?? read.project.film, report.freezes, limits), ...tracks.findings)
      // 画面密度也进体检报告:镜头时长与每分钟镜头数
      const density = read ? densityOf(read.project.film) : null
      if (density) {
        report.findings.push({ level: 'info', message: `画面密度:${density.shotCount} 个镜头 / ${density.filmSeconds} 秒 · 平均 ${density.averageShotSeconds} 秒 · 最长 ${density.longestShotSeconds} 秒 · 每分钟 ${density.shotsPerMinute} 个${sampleRange ? '(整片数字,不是这一段样片的)' : ''}` })
        // 密度只是「画面别长时间不动」的粗略代理,冻结检测才是真判据:这里只给 info,不让它挤掉真正要修的
        for (const problem of density.problems) report.findings.push({ level: 'info', message: `画面密度:${problem}` })
      }
      // 运动能量:按镜的帧差。冻结检测只抓「完全不动」,缓慢推拉与轻微位移它一律放过
      const pages = read ? read.project.film.tracks.flatMap((track) => track.clips).filter((clip) => clip.kind === 'page').sort((a, b) => a.at - b.at) : []
      /** 样片盖得到的镜头:取帧、运动条与运动能量都只看它们 */
      const samplePages = pages.filter((clip) => spanInSample(clip) !== null)
      let motions: ShotMotion[] = []
      try {
        const samples = await motionProfile(target)
        motions = shotMotion(samples, samplePages.map((clip) => ({ shot: clip.shot ?? clip.id, ...spanInSample(clip)! })))
        report.findings.push(...motionFindings(motions, limits.motionMinEnergy))
      } catch (error) {
        report.findings.push({ level: 'info', message: `运动能量没量出来(${error instanceof Error ? error.message : String(error)}):这一轮按联系表与静帧判断` })
      }
      // 成片可懂度:把整片混音转写出来和旁白稿比一遍。配乐压人声、旁白错位,数字体检看不出来
      const stt = ctx.capabilities.stt
      const voices = readVoiceIndex(workspace)
      if (stt?.available && voices.length > 0) {
        try {
          const language = workspace.readJson<{ voiceLanguage?: string }>('film.json', {}).voiceLanguage
          const heard = await transcribeFilm(target, stt, language)
          const similarity = textSimilarity(voices.map((item) => item.text).join(''), heard)
          report.findings.push({
            level: similarity >= 0.8 ? 'info' : 'warning',
            message: `成片可懂度:整片混音转写出来与旁白稿的相似度 ${similarity.toFixed(2)}${similarity >= 0.8 ? '' : '(低于 0.8:配乐或音效可能压住了人声,或旁白与画面错位;先看人声与配乐的电平差,再渲一小段听一遍)'}`,
          })
        } catch (error) {
          report.findings.push({ level: 'info', message: `成片可懂度没测成(${error instanceof Error ? error.message : String(error)}):这一轮只有数字体检` })
        }
      }
      // 给模型与工作台看的那张图留在片子里
      const kept = `${STATE_DIR}/stills/review-${rounds}${consistencyMode ? '-consistency' : ''}.png`
      mkdirSync(dirname(workspace.path(kept)), { recursive: true })
      if (consistencyMode) {
        const spans: ReviewSpan[] = parts.map((part) => {
          const span = partSpan(parts, part.id)
          return { id: part.id, title: part.title, from: span?.from ?? 0, until: span?.until ?? part.seconds }
        })
        try {
          const sheet = await consistencySheet(target, spans, { out: workspace.path(kept) })
          const counts = new Map<string, number>()
          for (const sample of sheet.samples) counts.set(sample.id, (counts.get(sample.id) ?? 0) + 1)
          consistencyScope = { columns: sheet.columns, parts: spans.map((span) => ({ id: span.id, title: span.title ?? span.id, frames: counts.get(span.id) ?? 0 })) }
        } catch (error) {
          consistencyMode = false
          report.findings.push({ level: 'info', message: `跨段一致性抽查图没生成(${error instanceof Error ? error.message : String(error)}):这一轮只有数字体检` })
        }
      }
      if (!consistencyMode) {
        const sheet = await contactSheet(target)
        cpSync(sheet, workspace.path(kept))
        rmSync(sheet, { force: true })
      }
      // 字号量化:联系表每格只有 320 像素宽,字在图里只剩几个像素,读不读得清只能靠猜;这里按画幅把字号算成数字
      if (read) report.findings.push(...fontFindings(workspace, read.project.film, limits))
      // 附件:用途与入片情况进体检报告,交付说明里要写的东西这里就能看到
      const materials = materialsReport(workspace)
      for (const issue of [...materials.errors, ...materials.warnings]) {
        report.findings.push({ level: issue.level === 'error' ? 'error' : 'warning', message: `附件:${issue.message}` })
      }
      // 局部原尺寸:抽几镜各取一帧原始分辨率的画面给审片看,文字与细节才看得清
      const stills: string[] = []
      /** 有原尺寸单帧的镜头 id:回执与审片提示词都要用它说明覆盖范围 */
      const covered: string[] = []
      /** 运动条:一行一镜,给审片看动作顺不顺 */
      const strips: string[] = []
      /** 开头三秒:钩子按它判 */
      const hook: string[] = []
      /** 这一轮改动过的镜头;null 是读不到,按全片审 */
      const changed = changedShotsOf(workspace)
      // 审片可以换一个模型:配了 MOTIONSHOT_LLM_REVIEW_MODEL 就用它,没配还是导演这个
      const llm = reviewLlmFromEnv() ?? ctx.llm
      if (llm && args.critique !== false && read && !consistencyMode) {
        const askedShots = Array.isArray(args.stills) ? (args.stills as unknown[]).map((item) => String(item).trim()).filter(Boolean) : []
        const isAsked = (clip: Clip): boolean => askedShots.includes(clip.shot ?? '') || askedShots.includes(clip.id)
        // 点名就按点名的抽;否则优先抽本轮改动过的镜头(长片不必每轮把整片重看一遍);都没有就均匀取 4 镜
        // 审样片时只在样片盖得到的镜头里挑:样片里没有的镜头取不到帧,硬取只会拿到样片最后一帧
        const changedPages = changed ? samplePages.filter((clip) => changed.includes(clip.shot ?? clip.id) || changed.includes(clip.id)) : []
        const picked =
          askedShots.length > 0
            ? samplePages.filter(isAsked)
            : changedPages.length > 0
              ? changedPages.slice(0, 6)
              : samplePages.length <= 4
                ? samplePages
                : [0, 1, 2, 3].map((slot) => samplePages[Math.floor(((slot + 0.5) * samplePages.length) / 4)]!)
        const notFound = askedShots.filter((id) => !pages.some((clip) => clip.shot === id || clip.id === id))
        if (notFound.length > 0) report.findings.push({ level: 'info', message: `原尺寸单帧:剪辑单里没有这些镜头,没抽到:${notFound.join('、')}` })
        const outOfSample = askedShots.filter((id) => pages.some((clip) => clip.shot === id || clip.id === id) && !samplePages.some((clip) => clip.shot === id || clip.id === id))
        if (outOfSample.length > 0) report.findings.push({ level: 'info', message: `原尺寸单帧:这些镜头不在这一段样片(${sampleFrom}–${sampleUntil}s)里,没抽到:${outOfSample.join('、')}` })
        for (const clip of picked) {
          const span = spanInSample(clip)
          if (!span) continue
          const out = `${STATE_DIR}/stills/review-${rounds}-${clip.id}.jpg`
          try {
            await grabFrame(target, span.at + span.seconds / 2, workspace.path(out))
            if (statSync(workspace.path(out)).size <= MAX_SHEET_BYTES) {
              stills.push(out)
              covered.push(clip.shot ?? clip.id)
            } else rmSync(workspace.path(out), { force: true })
          } catch {
            // 取不到这一帧不影响体检:联系表还在
          }
        }
        // 运动条:前几镜各一条,从这一镜三分之一处起连取几帧
        for (const clip of picked.slice(0, MAX_REVIEW_STRIPS)) {
          const span = spanInSample(clip)
          if (!span) continue
          const out = `${STATE_DIR}/stills/review-${rounds}-${clip.id}-strip.jpg`
          try {
            await motionStrip(target, span.at + span.seconds / 3, workspace.path(out))
            if (statSync(workspace.path(out)).size <= MAX_SHEET_BYTES) strips.push(out)
            else rmSync(workspace.path(out), { force: true })
          } catch {
            // 运动条是加分项:生成失败不影响这一轮
          }
        }
        // 开头三秒:成片够长才抽;样片不是从 0 秒起时,它的开头不是成片的开头,不能拿来判钩子
        if (report.duration >= 3 && sampleFrom === 0) {
          for (const [index, at] of HOOK_FRAMES.entries()) {
            const out = `${STATE_DIR}/stills/review-${rounds}-hook-${index}.jpg`
            try {
              await grabFrame(target, at, workspace.path(out))
              if (statSync(workspace.path(out)).size <= MAX_SHEET_BYTES) hook.push(out)
              else rmSync(workspace.path(out), { force: true })
            } catch {
              // 同上
            }
          }
        }
        // 图片总数封顶:联系表 1 + 开头 + 运动条之外,剩下的名额给原尺寸单帧
        const room = Math.max(0, MAX_REVIEW_IMAGES - 1 - hook.length - strips.length)
        if (stills.length > room) {
          for (const extra of stills.slice(room)) rmSync(workspace.path(extra), { force: true })
          stills.length = room
          covered.length = room
        }
      }
      // 独立审片:换一个干净的上下文看策划、实测与联系表,只列问题,不批准。
      // 审片失败(多半是超时)不能把已经跑完的数字体检一起丢掉:数字照样回,失败写进 critiqueError,
      // 免得模型因为一次超时就放弃独立审片、改用 critique=false 蒙过去。
      // 别的失败重试一次;超时不重试:重发同一个请求只会把这一轮再拖一遍,这一轮就停在数字体检上。
      let critique: Critique | null = null
      let critiqueError: string | null = null
      let timedOut = false
      if (llm && args.critique !== false) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            critique = await critiqueFilm({
              llm,
              filmDir: workspace.home,
              report,
              sheet: workspace.path(kept),
              stills: stills.map((ref) => workspace.path(ref)),
              strips: strips.map((ref) => workspace.path(ref)),
              hook: hook.map((ref) => workspace.path(ref)),
              coverage: covered,
              allShots: samplePages.map((clip) => clip.shot ?? clip.id),
              ...(sampleRange ? { sampleRange } : {}),
              ...(consistencyScope ? { consistency: consistencyScope } : changed ? { changedShots: changed } : {}),
              ...(ctx.signal ? { signal: ctx.signal } : {}),
            })
            critiqueError = null
            break
          } catch (error) {
            critiqueError = error instanceof Error ? error.message : String(error)
            // 用户叫停的这一轮不重试
            if (ctx.signal?.aborted) break
            if (error instanceof LLMTimeoutError) {
              timedOut = true
              break
            }
          }
        }
      }
      // 审片留下的问题落盘:最终状态里要能列出来,交付说明才漏不掉
      workspace.writeJson('review.json', {
        at: new Date().toISOString(),
        out,
        rounds,
        scope: consistencyMode ? 'film' : 'part',
        ...(critique ? { verdict: critique.verdict, issues: critique.issues } : {}),
        ...(critiqueError ? { critiqueError } : {}),
        ...(args.critique === false ? { critiqueSkipped: true } : {}),
      })
      const notes: string[] = []
      // 联系表超限时,看图的两侧都会悄悄丢掉它:必须说清楚,否则「没人看过画面」会被当成通过
      const sheetBytes = statSync(workspace.path(kept)).size
      if (sheetBytes > MAX_SHEET_BYTES) {
        notes.push(`联系表 ${(sheetBytes / 1_000_000).toFixed(1)}MB 超过 ${MAX_SHEET_BYTES / 1_000_000}MB 上限:你和独立审片都看不到这张图,这一轮只有数字体检;要画面意见就用 render_stills 分镜头自己看`)
      }
      if (consistencyMode) notes.push('整片只跑了数字体检与跨段一致性抽查(每段抽几帧,专看配色、字号、字体有没有跨段漂移);单镜的钩子、节奏与文字细节由各段自审负责:渲某一段的样片后 review_film(out=样片),或传 scope="part"')
      if (sampleRange) notes.push(`这一轮看的是样片(成片 ${sampleFrom}–${sampleUntil}s):原尺寸单帧、运动条与运动能量只覆盖这段里的镜头(${samplePages.map((clip) => clip.shot ?? clip.id).join('、') || '无'}),片头片尾不在证据里;音轨电平与画面密度是整片数字`)
      if (critiqueError) notes.push(`独立审片没有跑成(${critiqueError}):这一轮只有数字体检,没有人看过画面。${timedOut ? '超时后没有重试(重发只会把这一轮再拖一遍);' : ''}修完再渲一次后重试 review_film,不要用 critique=false 绕过`)
      if (args.critique === false) notes.push('这一轮你传了 critique=false:只有数字体检,没有人看过画面,交付说明里要写明')
      if (llm && args.critique !== false && !consistencyMode && covered.length === 0) notes.push('没有抽到任何原尺寸单帧:审片只能看联系表,文字细节它读不出来')
      if (critique && critique.verdict === 'unsure') notes.push('审片对部分项目看不准(unsure):那不是问题,不要为它返工;看不清的地方自己用 render_stills 或渲一小段样片确认')
      if (rounds > maxRounds) notes.push(`已超过 ${maxRounds} 轮:把剩余问题列进交付说明,带警告交付`)
      return done(
        {
          report,
          tracks,
          density,
          critique,
          ...(critiqueError ? { critiqueError } : {}),
          scope: consistencyMode ? 'film' : 'part',
          ...(sampleRange ? { sample: { range: sampleRange, shots: samplePages.map((clip) => clip.shot ?? clip.id) } } : {}),
          sheet: kept,
          ...(consistencyScope ? { consistency: { image: kept, ...consistencyScope } } : {}),
          ...(stills.length > 0 ? { stills } : {}),
          ...(covered.length > 0 ? { stillShots: covered } : {}),
          ...(strips.length > 0 ? { strips } : {}),
          ...(hook.length > 0 ? { hook } : {}),
          ...(changed ? { changedShots: changed } : {}),
          rounds,
          maxRounds,
          ...(Object.keys(overrides).length > 0 ? { limits: overrides } : {}),
          ...(notes.length > 0 ? { note: notes.join(';') } : {}),
        },
        [workspace.path(kept)],
      )
    },
  },
  {
    name: 'make_poster',
    description: `从最近渲染的成片取一帧做成海报,写成 ${POSTER}(交付物之一)。成片与时刻都没变时直接用缓存。`,
    parameters: schema({ at: num('取成片第几秒的画面'), out: str(`输出文件名,缺省 ${POSTER}`) }),
    async run(args, ctx) {
      const { workspace } = ctx
      const out = args.out && typeof args.out === 'string' ? args.out : POSTER
      // 海报不能盖掉剪辑单或锚点表:那两份只能由 put_film / voice_cues 维护
      const guarded = guardedOut(workspace, out)
      if (guarded) return fail(guarded)
      const source = workspace.rendered()?.out ?? workspace.outName()
      if (!existsSync(workspace.path(source))) return fail(`成片不存在:${source}(先 render_film)`)
      const info = statSync(workspace.path(source))
      const at = typeof args.at === 'number' && args.at >= 0 ? args.at : Math.round((((await probe(workspace.path(source))).duration || 1) / 2) * 100) / 100
      const key = shortHash('poster', out, String(at), String(info.size), String(info.mtimeMs))
      if (workspace.cached(key) && existsSync(workspace.path(out))) return done({ poster: out, at, cached: true })
      // 取帧是外部写手:先落到缓存目录,再按内容记账搬进片子;暂存名带随机后缀,并行时不共用一个路径
      const staged = `${STATE_DIR}/cache/staged/poster-${randomUUID().slice(0, 8)}${extname(out) || '.png'}`
      mkdirSync(dirname(workspace.path(staged)), { recursive: true })
      await grabFrame(workspace.path(source), at, workspace.path(staged))
      workspace.adopt(out, workspace.path(staged))
      workspace.remember(key, out)
      return done({ poster: out, at, cached: false })
    },
  },
]

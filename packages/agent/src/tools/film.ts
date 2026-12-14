// @motionshot/agent — 剪辑单与出片类工具:排剪辑单、出静帧、渲成片、体检、出海报。
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, extname } from 'node:path'
import { clipLength, filmDuration, normalizeClip, STATE_DIR, type Clip, type FilmDoc } from '@motionshot/protocol'
import { filmKey, pruneSegmentCache, renderFilmSmart, renderStills, withProjectLock } from '@motionshot/render'
import { DEFAULT_REVIEW_LIMITS, MAX_SHEET_BYTES, contactSheet, grabFrame, probe, review, reviewTracks, stillShots, type Finding, type ReviewLimits } from '@motionshot/review'
import { shortHash } from '../film-workspace.js'
import { materialsReport } from '../materials.js'
import { critiqueFilm, type Critique } from '../reviewer.js'
import { LLMTimeoutError } from '../llm.js'
import { partSpan } from './parts.js'
import { densityOf, localScripts } from './checks.js'
import { POSTER, clipProblems, commitFilm, done, fail, fileHash, fillOpenClips, filmProblems, guardedOut, mediaIssues, num, numbers, qualityProfile, schema, str, text, tryRead, type ToolDefinition } from './shared.js'
import type { FilmWorkspace } from '../film-workspace.js'

/** 数值收成数字:filmProblems 已经保证它是数字或数字字符串;缺的字段原样留着,由序列化与解析按缺省处理 */
function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : (value as number)
}

/** 样片(range)的输出名:放在 .state/samples/,绝不占用交付文件名 */
export function sampleOut(range: number[]): string {
  const at = (n: number): string => String(Math.round(n * 1000) / 1000)
  return `${STATE_DIR}/samples/sample-${at(range[0]!)}-${at(range[1]!)}.mp4`
}

/** 字号下限:横屏不小于画面高度的 4.5%,竖屏不小于 5.5%(见 guides/subtitle.md) */
/** 竖屏的字幕与正文要大一些:同样的手机,竖着看时字占的宽度更少 */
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
      '整体写入剪辑单 film.html:舞台尺寸、样式与轨道。每镜一个页面片段;旁白片段标同一个 data-shot;配乐/音效放 id="sound" 的轨道;转场用相邻轨道重叠加双方淡变。每个片段都要写 start 和 end(素材自身的起止秒);没写的片段由工具按素材时长补全,补不了的会报错让你写明。用户的手改 overrides 会自动保留,不要手写它们。写入前校验,不合规则回退并返回 issues。',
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
            'id 已存在就整条替换(不传的字段按缺省,不是保留旧值——要保留就把那一项一起写上);track 缺省放第一条轨道。',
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
        const holder = tracks.find((track) => track.clips.some((item) => item.id === id)) ?? (wanted ? tracks.find((track) => track.id === wanted) : undefined) ?? tracks[0]
        if (!holder) return fail('现有剪辑单没有轨道:先用 put_film 排一份完整的')
        const index = holder.clips.findIndex((item) => item.id === id)
        if (index >= 0) {
          // 整条替换:留在原来的位置与轨道上,不让片段在轨道间跳
          holder.clips[index] = clip
          replaced.push(id)
        } else {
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
    description: '出页面在几个时刻的静帧,排成一张图并回传给你看。写完页面先自己看:风格、文字、构图。页面内容与时刻都没变时直接用缓存。src 用 shots/<镜头 id>.html:分镜墙按这个 id 把关键帧挂到镜头上。',
    parameters: schema({ src: str('页面相对路径,如 shots/01.html'), ts: { type: 'array', items: { type: 'number' }, description: '时刻(秒)列表' } }, ['src', 'ts']),
    async run(args, ctx) {
      const { workspace } = ctx
      try {
        const src = text(args, 'src')
        const ts = numbers(args, 'ts')
        if (ts.length === 0) return fail('ts 至少给一个时刻')
        if (!existsSync(workspace.path(src))) return fail(`页面不存在:${src}`)
        // OpenFilm 只认已有 film.html 的片子;静帧排在写剪辑单之前,所以先给一份空的
        workspace.ensureFilm()
        // 镜头 id 与 shots/<id>.html 对齐:分镜墙靠它把关键帧挂到镜头上
        const shot = src.split('/').pop()?.replace(/\.html$/i, '') ?? ''
        const key = shortHash('still', src, fileHash(workspace.path(src)), ...ts.map(String))
        const cached = workspace.cached(key)
        if (cached) {
          if (shot) workspace.attachStill(shot, cached)
          return done({ image: cached, cached: true, shot }, [workspace.path(cached)])
        }
        // 渲染与收产物在同一个项目锁里:OpenFilm 按时刻命名静帧,下一个调用一启动就会盖掉这一张
        const kept = await withProjectLock(workspace.home, async () => {
          const { image } = await renderStills(workspace.home, { src, ts }, undefined, ctx.signal)
          const copy = `${STATE_DIR}/stills/${key}${extname(image) || '.png'}`
          mkdirSync(dirname(workspace.path(copy)), { recursive: true })
          cpSync(workspace.path(image), workspace.path(copy))
          return copy
        })
        workspace.remember(key, kept)
        if (shot) workspace.attachStill(shot, kept)
        return done({ image: kept, cached: false, shot }, [workspace.path(kept)])
      } catch (error) {
        return fail(error)
      }
    },
  },
  {
    name: 'render_film',
    description:
      '渲染成片。整片渲染要求 look(分镜与关键帧)已被用户批准;range 或 part 可以只渲一小段做样片(样片写在 .state/samples/,不占用交付文件名;range 盖住整片时按整片处理,门禁照常)。画面密度(单个镜头最长 10 秒、每分钟至少 8 个镜头)只是参考:不达标照样渲,数字放在 warnings 里;阈值可以用 maxShotSeconds / minShotsPerMinute 改。要不要先渲样片给用户看由你判断,长片建议先渲 10–15 秒。剪辑单与页面没变时命中缓存;声音是单独混的,只改音量、音效、配乐或让路曲线时画面一段都不重渲,重跑一次很快。成片写回 cache 后用 review_film 体检。',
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
      if (!range && !workspace.approved('look')) {
        return fail('整片渲染需要用户先确认分镜与关键帧:调 request_approval(stage="look") 给用户看分镜表和关键帧,确认后再渲')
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
      '体检成片并回传联系表:黑帧、静止、静音、响度、真峰值、人声与配乐的电平差、音效压人声、镜头里长时间不动、时长与画幅。默认再让一个独立的审片上下文看一遍(策划 + 实测 + 联系表),把问题列回来;critique=false 可以只看数字。阈值都只是默认建议:这部片子有理由就用 limits 覆盖(覆盖会记进决策日志),不要为了过检查去改片子。默认每轮返修最多查两轮(maxRounds 可放宽),超过后把剩余问题写进交付说明。修完必须再渲一次再看。',
    parameters: schema({
      out: str('成片文件名;缺省用最近一次渲染的输出'),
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
      if (!existsSync(target)) return fail(`成片不存在:${out}(先 render_film)`)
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
      // 轨道之间的和谐:人声与配乐的电平差、音效压人声、镜头里长时间不动
      const read = tryRead(workspace)
      const tracks = read ? await reviewTracks(workspace.home, read.project.film, limits) : null
      if (read && tracks) report.findings.push(...stillShots(read.project.film, report.freezes, limits), ...tracks.findings)
      // 画面密度也进体检报告:镜头时长与每分钟镜头数
      const density = read ? densityOf(read.project.film) : null
      if (density) {
        report.findings.push({ level: 'info', message: `画面密度:${density.shotCount} 个镜头 / ${density.filmSeconds} 秒 · 平均 ${density.averageShotSeconds} 秒 · 最长 ${density.longestShotSeconds} 秒 · 每分钟 ${density.shotsPerMinute} 个` })
        // 密度只是「画面别长时间不动」的粗略代理,冻结检测才是真判据:这里只给 info,不让它挤掉真正要修的
        for (const problem of density.problems) report.findings.push({ level: 'info', message: `画面密度:${problem}` })
      }
      const sheet = await contactSheet(target)
      // 联系表留在片子里,工作台的对话里要显示它
      const kept = `${STATE_DIR}/stills/review-${rounds}.png`
      mkdirSync(dirname(workspace.path(kept)), { recursive: true })
      cpSync(sheet, workspace.path(kept))
      rmSync(sheet, { force: true })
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
      const llm = ctx.llm
      if (llm && args.critique !== false && read) {
        const pages = read.project.film.tracks
          .flatMap((track) => track.clips)
          .filter((clip) => clip.kind === 'page')
          .sort((a, b) => a.at - b.at)
        const askedShots = Array.isArray(args.stills) ? (args.stills as unknown[]).map((item) => String(item).trim()).filter(Boolean) : []
        const isAsked = (clip: Clip): boolean => askedShots.includes(clip.shot ?? '') || askedShots.includes(clip.id)
        // 缺省均匀取最多 4 镜(每一镜的中点);给了 stills 就按点名的抽
        const picked = askedShots.length > 0 ? pages.filter(isAsked) : pages.length <= 4 ? pages : [0, 1, 2, 3].map((slot) => pages[Math.floor(((slot + 0.5) * pages.length) / 4)]!)
        const notFound = askedShots.filter((id) => !pages.some((clip) => clip.shot === id || clip.id === id))
        if (notFound.length > 0) report.findings.push({ level: 'info', message: `原尺寸单帧:剪辑单里没有这些镜头,没抽到:${notFound.join('、')}` })
        for (const clip of picked) {
          const length = clipLength(clip) ?? 1
          const out = `${STATE_DIR}/stills/review-${rounds}-${clip.id}.jpg`
          try {
            await grabFrame(target, clip.at + length / 2, workspace.path(out))
            if (statSync(workspace.path(out)).size <= MAX_SHEET_BYTES) {
              stills.push(out)
              covered.push(clip.shot ?? clip.id)
            } else rmSync(workspace.path(out), { force: true })
          } catch {
            // 取不到这一帧不影响体检:联系表还在
          }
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
            critique = await critiqueFilm({ llm, filmDir: workspace.home, report, sheet: workspace.path(kept), stills: stills.map((ref) => workspace.path(ref)), coverage: covered, allShots: read ? read.project.film.tracks.flatMap((track) => track.clips).filter((clip) => clip.kind === 'page').map((clip) => clip.shot ?? clip.id) : [], ...(ctx.signal ? { signal: ctx.signal } : {}) })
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
      if (critiqueError) notes.push(`独立审片没有跑成(${critiqueError}):这一轮只有数字体检,没有人看过画面。${timedOut ? '超时后没有重试(重发只会把这一轮再拖一遍);' : ''}修完再渲一次后重试 review_film,不要用 critique=false 绕过`)
      if (args.critique === false) notes.push('这一轮你传了 critique=false:只有数字体检,没有人看过画面,交付说明里要写明')
      if (llm && args.critique !== false && covered.length === 0) notes.push('没有抽到任何原尺寸单帧:审片只能看联系表,文字细节它读不出来')
      if (critique && critique.verdict === 'unsure') notes.push('审片对部分项目看不准(unsure):那不是问题,不要为它返工;看不清的地方自己用 render_stills 或渲一小段样片确认')
      if (rounds > maxRounds) notes.push(`已超过 ${maxRounds} 轮:把剩余问题列进交付说明,带警告交付`)
      return done(
        {
          report,
          tracks,
          density,
          critique,
          ...(critiqueError ? { critiqueError } : {}),
          sheet: kept,
          ...(stills.length > 0 ? { stills } : {}),
          ...(covered.length > 0 ? { stillShots: covered } : {}),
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

// @motionshot/agent — 工作区与对话类工具:看现状、问用户、申请门禁、写读删文件、记决策、写回工作区层信息。
import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { capabilitySummary } from '@motionshot/capabilities'
import { FILM_META_FILE, PLAN_NOTE_LOCK, PLAN_ROW_PREFIX, addFilm, cleanFilmTitle, filmDuration, normalizePlan, planRowLock, prunePlanLocks, readFilmMeta, readPlan, readWorkspaceInfo, slug, uniqueName, validName, writePlan, writeWorkspaceInfo, type FilmDoc, type PlanRow, type WorkspaceInfo, type WorkspacePlan } from '@motionshot/protocol'
import type { FilmWorkspace, Stage } from '../film-workspace.js'
import { isReferenceSrc } from '../reference.js'
import { referenceTools } from './references.js'
import { arr, buildCommand, done, errorsFor, fail, guardedFile, invalidArgs, listFilmFiles, LIST_FILES_LIMIT, num, optionList, READ_FILE_DEFAULT_CHARS, workspaceOverview, workspaceSummary, readText, schema, siblingDir, siblingFile, str, text, tryRead, type PlanOption, type PlanShot, type StyleOption, type ToolDefinition } from './shared.js'

/**
 * 读文件 / 查片段。
 * clip 走的是另一条路:片段 id 与时间码是精确值,不能靠摘要也经不起重读整份 film.html(180 镜约 26k,一次最多读 12000),
 * 所以给它一个按 id 一次取回的入口。file 与 clip 至少给一个,都不给按参数错误处理。
 */
const readFileTool: ToolDefinition = {
  name: 'read_file',
  readOnly: true,
  description:
    '读一个片子内文本文件。maxChars 缺省 12000;文件更长时回执里给 nextOffset,用 offset 接着读。给 film 时读同一个工作区里另一部片子的文件(沿用风格、对照变体来源)。' +
    '给 clip 就是查剪辑单里这个片段的精确字段(id、kind、src、at、start、end、shot 与所在轨道),不读文件全文——要改某几镜时用它,不用把整份 film.html 读回来。' +
    '文件不存在时先用 list_files 看有哪些路径,不要猜。',
  parameters: schema({
    file: str('相对路径;查片段时不用给'),
    film: str('同工作区里另一部片子的名字,可空'),
    offset: num('从第几个字符开始读;缺省 0'),
    maxChars: num('最多读多少字符;缺省 12000'),
    clip: str('剪辑单里的片段 id;给了它就查这个片段的精确字段,不用 file'),
  }),
  async run(args, ctx) {
    const clipId = typeof args.clip === 'string' ? args.clip.trim() : ''
    if (clipId) {
      // 精确值不能靠摘要:片段 id 与时间码只能从剪辑单里原样取回,这里一次调用给全
      const read = tryRead(ctx.workspace)
      if (!read) return fail('还没有剪辑单:先用 put_film 排一份', undefined, { code: 'not_found' })
      const holder = read.project.film.tracks.find((track) => track.clips.some((clip) => clip.id === clipId))
      const found = holder?.clips.find((clip) => clip.id === clipId)
      if (!found) return fail(`剪辑单里没有片段 ${clipId}`, undefined, { code: 'not_found', retry_hint: '片段 id 清单在每一步末尾的【当前状态】里,不要猜 id。' })
      return done({
        clip: {
          id: found.id,
          kind: found.kind,
          src: found.src,
          at: found.at,
          start: found.start,
          end: found.end,
          ...(found.speed !== undefined ? { speed: found.speed } : {}),
          ...(found.volume !== undefined ? { volume: found.volume } : {}),
          ...(found.className ? { class: found.className } : {}),
          ...(found.style ? { style: found.style } : {}),
          ...(found.shot ? { shot: found.shot } : {}),
          track: holder?.id ?? null,
        },
        note: '这是剪辑单里原样的值。要改它用 patch_film(upsert 写整条,缺的字段按缺省不保留旧值)。',
      })
    }
    if (typeof args.file !== 'string' || !args.file.trim()) return invalidArgs(readFileTool, ['缺必填参数 file(要查剪辑单里的片段就给 clip)'])
    const file = text(args, 'file')
    if (isReferenceSrc(file)) return fail('这是参考文件，不能当文本读，也不能放进剪辑单。视频用 read_video 按时刻看画面；图片已经在用户消息里。')
    const target = typeof args.film === 'string' ? siblingFile(ctx.workspace, args.film, file) : ctx.workspace.path(file)
    if (target === null) return fail(`这个工作区里没有别的片子:${args.film}`, undefined, { code: 'not_found' })
    const body = readText(target)
    if (body === null) return fail(`文件不存在:${file}`, undefined, { code: 'not_found', retry_hint: '先用 list_files 看片子里有哪些文件,不要猜路径。' })
    const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0
    const limit = typeof args.maxChars === 'number' && args.maxChars > 0 ? Math.floor(args.maxChars) : READ_FILE_DEFAULT_CHARS
    const slice = body.slice(offset, offset + limit)
    const nextOffset = offset + slice.length
    const truncated = nextOffset < body.length
    return done({ file, offset, chars: slice.length, total: body.length, truncated, ...(truncated ? { nextOffset } : {}), text: slice })
  },
}

/**
 * 镜头页里让画面不可复现的写法:同一个 t 会画出不同的画,render_stills 会判不合规。
 * 写页面时就报出来,不用等静帧渲染失败才发现——只报告,不拦写入。
 */
const FRAME_HAZARDS: Array<{ pattern: RegExp; why: string }> = [
  { pattern: /\bMath\.random\s*\(/, why: 'Math.random:随机数要按 t 播种(自己写一个小 PRNG)' },
  { pattern: /\bDate\.now\s*\(|new\s+Date\s*\(\s*\)/, why: '读时钟:画面是 t 的函数,不能读当前时间' },
  { pattern: /\bperformance\.now\s*\(/, why: '读时钟:画面是 t 的函数,不能读当前时间' },
  { pattern: /\bsetTimeout\s*\(|\bsetInterval\s*\(/, why: '定时器:不能用它推进画面' },
  { pattern: /\brequestAnimationFrame\s*\(/, why: 'requestAnimationFrame:不能用它推进画面' },
]

/** 扫镜头页里让画面不可复现的写法;注释行不算,最多报 8 处 */
function frameHazards(file: string, content: string): Array<{ line: number; text: string; why: string }> {
  if (!/\.html?$/i.test(file) || !content.includes('window.film')) return []
  const out: Array<{ line: number; text: string; why: string }> = []
  for (const [index, raw] of content.split('\n').entries()) {
    const text = raw.trim()
    if (!text || text.startsWith('//') || text.startsWith('*') || text.startsWith('/*') || text.startsWith('<!--')) continue
    const hit = FRAME_HAZARDS.find((hazard) => hazard.pattern.test(text))
    if (hit) out.push({ line: index + 1, text: text.slice(0, 120), why: hit.why })
    if (out.length >= 8) break
  }
  return out
}

/** 规划里被用户手改过的部分:总述与行的 id(锁在 series.json 的 human_locks 里,和内容一起落盘) */
function lockedPlan(plan: WorkspacePlan): { note?: boolean; rows: string[] } {
  const locks = plan.humanLocks ?? []
  return {
    ...(locks.includes(PLAN_NOTE_LOCK) ? { note: true } : {}),
    rows: locks.filter((lock) => lock.startsWith(PLAN_ROW_PREFIX)).map((lock) => lock.slice(PLAN_ROW_PREFIX.length)),
  }
}

/**
 * 剪辑单的摘要:整份剪辑单不进回执。180 镜的一份约 2.6 万字符,get_workspace 在长片里要被调几十次,
 * 每次都把它整份写进分片;要看某个片段的精确字段用 read_file(clip=…),要整份用 read_file(file="film.html")。
 * 轨道只给条数:给了 tracks 数组,回执又会被当成整份剪辑单。
 */
function filmOutline(film: FilmDoc): Record<string, unknown> {
  const seconds = filmDuration(film)
  return {
    width: film.width,
    height: film.height,
    clips: film.tracks.reduce((sum, track) => sum + track.clips.length, 0),
    ...(seconds !== null ? { seconds } : {}),
    trackCount: film.tracks.length,
    note: '这是摘要,不是整份剪辑单:某个片段的精确字段用 read_file(clip="片段 id"),整份用 read_file(file="film.html")。',
  }
}

export const workspaceTools: ToolDefinition[] = [
  {
    name: 'get_workspace',
    readOnly: true,
    description:
      '读取现状摘要:镜数、时长、校验问题、门禁、本片信息、工作区约束、可用能力和一键重建命令 build。film 只是剪辑单的摘要(画幅、片段数、时长、轨道数),不带整份剪辑单和文件全文;要看某个片段用 read_file(clip=…),要看剪辑单或某一页用 read_file。开工消息里已有记忆摘要时,不必为了看全貌再调它。工作区层的对话里只回工作区层的信息与已有的片子。',
    parameters: schema({}),
    async run(_args, ctx) {
      const { workspace } = ctx
      if (ctx.scope === 'workspace') {
        const overview = workspaceOverview(workspace.home)
        return done({
          scope: 'workspace',
          workspace: overview,
          /** 用户在工作台手改过的字段:不要覆盖 */
          humanFields: readWorkspaceInfo(workspace.home)?.humanLocks ?? [],
          /** 用户在工作台手改过的规划:总述与行的 id,不要覆盖 */
          humanPlan: lockedPlan(readPlan(workspace.home)),
          ...(overview && overview.films.length === 0 ? { note: '这个工作区还没有片子:先把工作区层的信息聊清楚,用户说要做了再用 create_film 开一部。' } : {}),
          capabilities: capabilitySummary(ctx.capabilities),
        })
      }
      const read = tryRead(workspace)
      const summary = workspaceSummary(workspace)
      const others = summary?.workspace.films.filter((film) => !film.self) ?? []
      return done({
        dir: workspace.home,
        /** 工作区层:所有片子共同的约束,以及同工作区的其它片子 */
        workspace: summary?.workspace ?? null,
        /** 本片:一句话需求、旁白音色、是不是别的片子的变体 */
        self: summary?.self ?? null,
        ...(others.length > 0
          ? { note: `这个工作区里还有别的片子:${others.map((film) => film.name).join('、')}。新做的片子先用 read_file(film=…) 读它们的 treatment.md 与一两个镜头页面,沿用已定的风格。` }
          : {}),
        ...(summary?.self.variantOf ? { variant: `本片是 ${summary.self.variantOf} 的变体:剪辑单、页面、素材都已带过来。只重做用户要求的部分,没要求的镜头、旁白、配乐原样保留。` } : {}),
        build: buildCommand(workspace.home),
        film: read ? filmOutline(read.project.film) : null,
        issues: read?.issues ?? [],
        checkpoints: workspace.checkpoints(),
        reviewRounds: workspace.reviewRounds(),
        files: workspace.sourceFiles(),
        credits: workspace.credits(),
        capabilities: capabilitySummary(ctx.capabilities),
      })
    },
  },
  {
    name: 'ask_user',
    description: '向用户提一个开放问题或简单的文字选择(横屏还是竖屏这类)并等待答复。只问一次,把要定的事问全。需要逐版看画面的风格/结构用 propose_options,不要用这个。',
    parameters: schema({ question: str('问题'), options: str('候选,每行一个,不要加 <item> 之类的标记;可空') }, ['question']),
    async run(args) {
      const options = optionList(args.options)
      return done({ waiting: true }, [], { kind: 'question', question: text(args, 'question'), ...(options ? { options } : {}) })
    },
  },
  {
    name: 'request_approval',
    description: '请用户确认一个创作阶段:treatment=风格与叙事,look=分镜与关键帧,sample=样片。look 未确认时 render_film 会拒绝整片渲染;超过 30 秒的成片还要 sample 确认。不要请用户确认制作段落或技术步骤。',
    parameters: schema({ stage: str('treatment | look | sample'), summary: str('给用户看的说明:用风格、叙事、分镜、关键帧这些词,不要提工具或文件') }, ['stage', 'summary']),
    async run(args) {
      const stage = text(args, 'stage')
      const summary = text(args, 'summary')
      if (!['treatment', 'look', 'sample'].includes(stage)) return fail('stage 只能是:treatment / look / sample')
      return done({ waiting: true }, [], { kind: 'approval', stage: stage as Stage, question: summary, options: ['批准', '不批准,我要改'] })
    },
  },
  {
    name: 'propose_options',
    description:
      '给用户 2–3 个风格或分镜版本让他挑一个:structure 写标题、一句说明、镜头清单、字幕、旁白、配乐;style 写风格名、色板、字体与运动。用户在界面上逐个切换着看,选定之后你才继续做;选中项会记成 treatment 的决定,不用再单独申请 treatment 审批。讲法或风格真有 2–3 种都成立的选择时用;只有一版就直接做。问是非题用 ask_user,请用户批准阶段用 request_approval。',
    parameters: schema(
      {
        question: str('给用户看的一句话:这几个版本分别适合什么、怎么挑'),
        kind: str('structure | style;缺省 structure'),
        plans: arr(
          'kind=structure:2–3 个候选分镜版本',
          schema(
            {
              id: str('方案 id,如 plan-a'),
              title: str('方案标题,短'),
              summary: str('一句话说清这个方案怎么讲'),
              recommended: { type: 'boolean', description: '是不是你推荐的;最多一个' },
              shots: arr(
                '镜头清单,顺序就是成片顺序',
                schema({ id: str('镜头 id,如 01;可空,按顺序补'), title: str('这一镜是什么'), say: str('这一镜要表达什么;可空'), seconds: num('预计秒数;可空') }, ['title']),
              ),
              subtitles: str('字幕,每条一行(用换行分开);这一版不上字幕就留空'),
              voice: str('旁白,每段一句(用换行分开);没有旁白就留空'),
              music: str('配乐与音效怎么走;可空'),
            },
            ['id', 'title', 'summary', 'shots'],
          ),
        ),
        styles: arr(
          'kind=style:2–3 个候选风格',
          schema(
            {
              id: str('风格 id,如 style-a'),
              name: str('风格名,短'),
              summary: str('一句话说清这个风格;可空'),
              recommended: { type: 'boolean', description: '是不是你推荐的;最多一个' },
              palette: arr('色板:底色、主色、强调色…用 #rrggbb', str('#rrggbb')),
              type: schema({ display: str('标题字体'), body: str('正文字体'), mono: str('等宽字体;可空') }, ['display', 'body']),
              motion: str('镜头运动与节奏'),
              references: str('参考图相对路径,每行一个;可空'),
            },
            ['id', 'name', 'palette', 'type', 'motion'],
          ),
        ),
      },
      ['question'],
    ),
    async run(args) {
      const line = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
      // 字幕、旁白、参考图是「每行一条」的文本;色板仍是数组。两种都收:模型照新形状传文本,旧回执里的数组也照样能用
      const lines = (value: unknown): string[] => (typeof value === 'string' ? value.split('\n') : Array.isArray(value) ? value : []).map(line).filter(Boolean)
      const kind = line(args.kind) || 'structure'
      if (kind !== 'structure' && kind !== 'style') return fail('kind 只能是 structure / style')
      const question = text(args, 'question')

      if (kind === 'style') {
        const raw = args.styles
        if (!Array.isArray(raw) || raw.length < 2 || raw.length > 3) return fail('styles 必须是 2–3 个候选风格')
        if (raw.some((item) => !item || typeof item !== 'object')) return fail('styles 里每一项都要是对象')
        const styles: StyleOption[] = []
        for (const [index, item] of raw.entries()) {
          const style = item as Record<string, unknown>
          const id = line(style.id)
          const name = line(style.name)
          const motion = line(style.motion)
          const palette = lines(style.palette)
          const type = style.type && typeof style.type === 'object' ? (style.type as Record<string, unknown>) : {}
          const display = line(type.display)
          const body = line(type.body)
          const mono = line(type.mono)
          if (!id || !name) return fail(`第 ${index + 1} 个风格缺 id 或名称`)
          if (palette.length < 2) return fail(`风格「${name}」至少给两个颜色(底色、主色)`)
          const bad = palette.find((color) => !/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color))
          if (bad) return fail(`风格「${name}」的颜色 ${bad} 不是 #rrggbb`)
          if (!display || !body) return fail(`风格「${name}」缺标题或正文字体`)
          if (!motion) return fail(`风格「${name}」缺运动说明`)
          const references = lines(style.references)
          styles.push({
            id,
            name,
            ...(line(style.summary) ? { summary: line(style.summary) } : {}),
            ...(style.recommended === true ? { recommended: true } : {}),
            palette,
            type: { display, body, ...(mono ? { mono } : {}) },
            motion,
            ...(references.length ? { references } : {}),
          })
        }
        if (new Set(styles.map((style) => style.id)).size !== styles.length) return fail('风格 id 不能重复')
        if (styles.filter((style) => style.recommended).length > 1) return fail('最多推荐一个风格')
        return done({ waiting: true, styles: styles.length }, [], { kind: 'options', subject: 'style', stage: 'treatment', question, styles })
      }

      const raw = args.plans
      if (!Array.isArray(raw) || raw.length < 2 || raw.length > 3) return fail('plans 必须是 2–3 个候选方案')
      if (raw.some((item) => !item || typeof item !== 'object')) return fail('plans 里每一项都要是对象')
      const plans: PlanOption[] = []
      for (const [index, item] of raw.entries()) {
        const plan = item as Record<string, unknown>
        const shots: PlanShot[] = []
        for (const [shotIndex, shot] of (Array.isArray(plan.shots) ? plan.shots : []).entries()) {
          const title = line((shot as Record<string, unknown>)?.title)
          if (!title) continue
          const seconds = Number((shot as Record<string, unknown>)?.seconds)
          const say = line((shot as Record<string, unknown>)?.say)
          // 镜头 id 是分镜页、页面文件与旁白片段对齐的主键;没给就按顺序补
          const shotId = line((shot as Record<string, unknown>)?.id) || String(shotIndex + 1).padStart(2, '0')
          shots.push({ id: shotId, title, ...(say ? { say } : {}), ...(Number.isFinite(seconds) && seconds > 0 ? { seconds } : {}) })
        }
        const id = line(plan.id)
        const title = line(plan.title)
        const summary = line(plan.summary)
        if (!id || !title || !summary) return fail(`第 ${index + 1} 个方案缺 id、标题或说明`)
        if (shots.length === 0) return fail(`方案「${title}」没有镜头`)
        if (new Set(shots.map((shot) => shot.id)).size !== shots.length) return fail(`方案「${title}」的镜头 id 不能重复`)
        const subtitles = lines(plan.subtitles)
        const voice = lines(plan.voice)
        const music = line(plan.music)
        plans.push({
          id,
          title,
          summary,
          ...(plan.recommended === true ? { recommended: true } : {}),
          shots,
          ...(subtitles.length ? { subtitles } : {}),
          ...(voice.length ? { voice } : {}),
          ...(music ? { music } : {}),
        })
      }
      if (new Set(plans.map((plan) => plan.id)).size !== plans.length) return fail('方案 id 不能重复')
      if (plans.filter((plan) => plan.recommended).length > 1) return fail('最多推荐一个方案')
      return done({ waiting: true, plans: plans.length }, [], { kind: 'options', subject: 'structure', stage: 'treatment', question, plans })
    },
  },
  {
    name: 'write_file',
    description:
      '写一个片子内文本文件(小写路径):镜头页面、timeline.js、treatment.md、credits.md、build.sh 等。写坏会使片子不合规的内容被拒绝并回退,issues 说明原因。film.html 与 .state/ 等隐藏路径不能写:剪辑单用 put_film,状态由工具和用户维护。assets/ 下可以写文本素材(svg、json、css、txt 等;二进制素材仍走 generate_voice / get_media / make_music / make_sfx),但要同时给 credit 登记来源与许可;工具生成的素材不能覆盖,你自己写过的(登记为自制)可以直接改。assets/lib 与 assets/fonts 由 use_lib / use_font 维护。',
    parameters: schema({
      file: str('相对片子根的小写路径'),
      content: str('全文内容'),
      credit: { type: 'object', description: '写 assets/ 时必填:{ source, license, author?, url? };自己做的写 source="自制"、license="项目自有"' },
    }, ['file', 'content']),
    async run(args, ctx) {
      const { workspace } = ctx
      const file = text(args, 'file')
      const content = text(args, 'content')
      const target = workspace.path(file)
      const guarded = guardedFile(workspace, file)
      if (guarded) return fail(guarded)
      const rel = workspace.rel(target)
      // 并行写镜头的写手只放行自己那几页
      const denied = ctx.writeGuard?.(rel)
      if (denied) return fail(denied)
      const inAssets = rel.split('/')[0] === 'assets'
      let credit: { source: string; license: string; author?: string; url?: string } | null = null
      if (inAssets) {
        const raw = args.credit
        const source = raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).source === 'string' ? ((raw as Record<string, unknown>).source as string).trim() : ''
        const license = raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).license === 'string' ? ((raw as Record<string, unknown>).license as string).trim() : ''
        if (!source || !license) {
          return fail('写 assets/ 下的素材要同时给 credit:{ source, license, author?, url? };自己做的写 source="自制"、license="项目自有"。来源与许可会记进 credits,交付时一起给用户。')
        }
        const author = raw && typeof (raw as Record<string, unknown>).author === 'string' ? ((raw as Record<string, unknown>).author as string).trim() : ''
        const url = raw && typeof (raw as Record<string, unknown>).url === 'string' ? ((raw as Record<string, unknown>).url as string).trim() : ''
        credit = { source, license, ...(author ? { author } : {}), ...(url ? { url } : {}) }
        if (existsSync(target)) {
          // 工具落的素材(字体、库、生成的音频与图片)不能覆盖:它们的版本与许可登记在 credits 里。
          // 模型自己 write_file 写的代码登记为「自制」,那可以改——否则改一行就得换文件名,
          // 连带所有引用它的页面整轮重写。没登记过的文件同样按工具素材对待。
          const known = workspace.credits().find((item) => item.file === rel)
          if (known?.source !== '自制') {
            return fail(`assets/ 下已经有 ${file}${known ? `(来源 ${known.source})` : ''}:工具生成的素材不能覆盖。要换内容就写一个新文件名,或让用户在工作台替换。`)
          }
        }
      }
      const before = readText(target)
      try {
        workspace.write(file, content)
      } catch (error) {
        return fail(error)
      }
      const read = tryRead(workspace)
      const issues = read ? errorsFor(read.issues, file) : []
      if (issues.length > 0) {
        // 回退也是记账的写入:撤销这一轮时两步一起还原
        if (before === null) workspace.remove(file)
        else workspace.write(file, before)
        return fail(`写入会让片子不合规,已回退 ${file}`, issues)
      }
      if (credit) workspace.addCredit({ file: rel, ...credit })
      const hazards = frameHazards(rel, content)
      return done({
        file,
        bytes: content.length,
        ...(credit ? { credit } : {}),
        ...(read ? { warnings: read.issues.filter((issue) => issue.level === 'warning') } : {}),
        ...(hazards.length > 0
          ? {
              frameIssues: hazards,
              note: `这一页有 ${hazards.length} 处写法会让同一个 t 画出不同的画(render_stills 会判不合规):${hazards.map((item) => `第 ${item.line} 行 ${item.why}`).join(';')}。画面必须是 t 的函数:随机数按 t 播种,不读时钟,不用定时器推进。`,
            }
          : {}),
      })
    },
  },
  {
    name: 'delete_file',
    description:
      '删掉一个片子内的文件:写错或多余的页面、多余的成片、渲坏的样片、自己写错的文本素材。只能删这一轮自己新产出的东西;已经交付给用户的成片、工具落的素材(字体、库、生成的音频与图片)、film.html、.state/ 等状态目录都删不了,会说明原因。删完片子可能不合规(剪辑单还引用着它):把剪辑单里对应的片段一起删掉或改掉。',
    parameters: schema({ file: str('相对片子根的路径') }, ['file']),
    async run(args, ctx) {
      const { workspace } = ctx
      const file = text(args, 'file')
      let target: string
      try {
        target = workspace.path(file)
      } catch {
        return fail(`路径落在片子外:${file}`)
      }
      const guarded = guardedFile(workspace, file)
      if (guarded) return fail(`删不了 ${file}:${guarded}`)
      const rel = workspace.rel(target)
      // 并行写镜头的写手只放行自己那几页
      const denied = ctx.writeGuard?.(rel)
      if (denied) return fail(`删不了 ${file}:${denied}`)
      if (!existsSync(target)) return fail(`文件不存在:${file}`)
      // 只删这一轮新产出的:变更集里记着「改前不存在」的才是这一轮建的。
      // 开工前就有的东西属于用户或之前的轮次(已交付的成片、用户传的素材、上一轮做的页面),删了没有回头路。
      if (!workspace.inRound) return fail(`删不了 ${file}:现在没有开着的一轮,删除只能在一次问答里做。`)
      if (!workspace.createdInRound(rel)) {
        return fail(`删不了 ${file}:它在这一轮开工前就有了(已交付的成片、用户自己的文件或之前轮次做的),只有用户能删。你只能删这一轮自己新产出的文件。`)
      }
      // 工具落的素材不能删:版本与许可登记在 credits 里,删了 credits 就对不上了
      if (rel.split('/')[0] === 'assets') {
        const known = workspace.credits().find((item) => item.file === rel)
        if (known?.source !== '自制') {
          return fail(`删不了 ${file}:${known ? `它是工具落的素材(来源 ${known.source})` : '它没有登记为自制'},许可登记在 credits 里。要换内容就写一个新文件,或让用户在工作台替换。`)
        }
      }
      workspace.remove(file)
      const read = tryRead(workspace)
      const issues = read ? errorsFor(read.issues, file) : []
      return done({
        file,
        deleted: true,
        ...(issues.length > 0
          ? { note: `删掉了,但片子现在不合规:剪辑单还引用着它或少了它。在 put_film 里把对应片段删掉或改掉。`, issues }
          : {}),
      })
    },
  },
  readFileTool,
  {
    name: 'list_files',
    readOnly: true,
    description:
      '列出片子里的文件(相对路径,含 assets/ 下的素材与工具落下的音频、图片、字体)。path 给目录前缀、query 给路径里要含的文字、limit 限制条数(缺省 200)。给 film 时列同一个工作区里另一部片子的文件(沿用风格、对照变体来源)。找配音、图片、字体、镜头页都用它,不要靠猜路径。',
    parameters: schema({ path: str('只列这个目录前缀,如 assets/;可空'), query: str('只要路径里含这段文字的;可空'), limit: num('最多列多少条;缺省 200'), film: str('同工作区里另一部片子的名字,可空') }),
    async run(args, ctx) {
      const prefix = typeof args.path === 'string' ? args.path.trim() : ''
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : LIST_FILES_LIMIT
      const other = typeof args.film === 'string' && args.film.trim() ? args.film.trim() : ''
      const target = other ? siblingDir(ctx.workspace, other) : ctx.workspace.home
      if (target === null) return fail(`这个工作区里没有别的片子:${other}`, undefined, { code: 'not_found' })
      const all = listFilmFiles(target)
      const matched = all.filter((ref) => (!prefix || ref.startsWith(prefix)) && (!query || ref.toLowerCase().includes(query)))
      return done({
        files: matched.slice(0, limit),
        total: matched.length,
        truncated: matched.length > limit,
        ...(other ? { film: other } : {}),
        ...(prefix ? { path: prefix } : {}),
        ...(query ? { query } : {}),
        ...(matched.length === 0 ? { note: '没有匹配的文件:换个 path 前缀或 query 再查,或确认这一步还没产出。' } : {}),
      })
    },
  },
  {
    name: 'update_workspace',
    description:
      '把工作区层的信息写回 workspace.json:名称、一句话描述、背景、意图、目标、受众、平台、风格。它们是所有片子共同的约束,和用户讨论出来后就写回来,后面的片子直接读。用户在工作台手改过的字段不会覆盖(列在 skipped 里),除非传 force=true。空串不清空:清空是用户的操作。',
    parameters: schema({
      title: str('工作区名称(只改显示名,文件夹名不动)'),
      description: str('一句话描述:这是什么工作区'),
      background: str('背景:这个工作区的来龙去脉'),
      intent: str('意图:为什么做这些片子、用在什么场合'),
      goals: { type: 'array', items: { type: 'string' }, description: '目标:想达成什么' },
      audience: str('受众:给谁看'),
      platform: str('平台与画幅:横屏、竖屏或两者'),
      style: str('风格基调:指南里的风格名,或一句话'),
      force: { type: 'boolean', description: '用户手改过的字段也覆盖;只在用户明确要求时用' },
    }),
    async run(args, ctx) {
      // 工作区层的对话里 workspace 就是工作区目录;片子的对话里它是片子目录,工作区是它的上一级
      const dir = ctx.scope === 'workspace' ? ctx.workspace.home : dirname(ctx.workspace.home)
      const info = readWorkspaceInfo(dir)
      if (!info) return fail('这个片子不在一个工作区里,没有工作区层信息可写')
      // 锁和值在同一个文件里:覆盖了被锁的字段(force)就把锁摘掉,一次原子写落盘
      const locks = new Set(info.humanLocks ?? [])
      const next: WorkspaceInfo = { ...info }
      const written: string[] = []
      const skipped: Array<{ field: string; reason: string }> = []
      for (const field of ['title', 'description', 'background', 'intent', 'audience', 'platform', 'style'] as const) {
        if (typeof args[field] !== 'string') continue
        const value = (args[field] as string).trim()
        if (!value) continue
        if (locks.has(field) && args.force !== true) {
          skipped.push({ field, reason: '用户在工作台改过这一项' })
          continue
        }
        next[field] = value
        locks.delete(field)
        written.push(field)
      }
      if (Array.isArray(args.goals)) {
        const goals = (args.goals as unknown[]).filter((goal): goal is string => typeof goal === 'string' && goal.trim() !== '').map((goal) => goal.trim())
        if (goals.length > 0) {
          if (locks.has('goals') && args.force !== true) skipped.push({ field: 'goals', reason: '用户在工作台改过这一项' })
          else {
            next.goals = goals
            locks.delete('goals')
            written.push('goals')
          }
        }
      }
      if (written.length === 0) return done({ written, skipped, workspace: next, ...(skipped.length === 0 ? { note: '没有给出可写的字段' } : {}) })
      next.humanLocks = [...locks]
      writeWorkspaceInfo(dir, next)
      return done({ written, skipped, workspace: next })
    },
  },
  {
    name: 'log_decision',
    description: '追加一条决策日志(category、subject、choice、reason)。改主意时追加新条目,不要改旧的。',
    parameters: schema(
      { category: str('类别,如 style / structure / shot'), subject: str('关于什么'), choice: str('选了什么'), reason: str('为什么') },
      ['category', 'subject', 'choice'],
    ),
    async run(args, ctx) {
      ctx.workspace.appendDecision({
        category: text(args, 'category'),
        subject: text(args, 'subject'),
        choice: text(args, 'choice'),
        ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
      })
      return done({ logged: true })
    },
  },
]

/** 这一部还是空的:只有 film.html,没有镜头、分镜页面、策划与素材 */
function isBlankFilm(workspace: FilmWorkspace): boolean {
  if (workspace.sourceFiles().some((ref) => ref !== 'film.html')) return false
  const read = tryRead(workspace)
  return (read?.project.film?.tracks ?? []).every((track) => track.clips.length === 0)
}

/** brief 的上限:用户原文里的硬约束(配色、数字怎么滚、每章一个主角)不能被悄悄截掉 */
const BRIEF_MAX = 4_000

/** 片子层:改这一部自己的名字与需求。用户描述这一部要做什么时用它,而不是另开一部 */
export const updateFilmTool: ToolDefinition = {
  name: 'update_film',
  description:
    '改这一部自己的名字与需求:用户描述这一部要做什么时用它,title 起一个像片名的短句,brief 写要点(做什么、给谁看、多长、画幅);按规划开过的片子可以补 topic / narrative。只改传进来的字段。只在片子的对话里用;工作区层用 create_film。',
  parameters: schema({
    title: str('片名:像片名的短句'),
    brief: str('这一部的一句话需求:做什么、给谁看、多长、什么画幅'),
    topic: str('这一部要表达什么,可空'),
    narrative: str('这一部怎么讲,可空'),
  }),
  async run(args, ctx) {
    if (ctx.scope !== 'film') return fail('只有在片子的对话里能改这一部;工作区层的需求用 create_film 开片')
    const meta = readFilmMeta(ctx.workspace.home)
    const next = { ...meta }
    const rawTitle = typeof args.title === 'string' ? args.title.trim() : ''
    const brief = typeof args.brief === 'string' ? args.brief.trim() : ''
    const topic = typeof args.topic === 'string' ? args.topic.trim() : ''
    const narrative = typeof args.narrative === 'string' ? args.narrative.trim() : ''
    // 片名是给人看的:去掉指挥语,问句、能力提问和"8 秒横屏"这类规格不算片名。
    // 还有别的字段可写时只跳过片名并说明,不因为一个坏名字把这一轮整个拒掉。
    const cleaned = rawTitle ? cleanFilmTitle(rawTitle, { maxLength: 40 }) : null
    if (cleaned?.ok) next.label = cleaned.title
    const titleSkipped = cleaned && !cleaned.ok ? cleaned.reason : undefined
    if (titleSkipped && !brief && !topic && !narrative) {
      return fail(`片名不像片名:${titleSkipped}。按这一部要讲的事起一个短标题,不要照抄用户原话或用"做第2部""下一步做什么"这类指令语;不要只写时长、画幅或分辨率。`)
    }
    if (brief) next.brief = brief.slice(0, BRIEF_MAX)
    const briefNote = brief.length > BRIEF_MAX ? `brief 有 ${brief.length} 字符,只存了前 ${BRIEF_MAX} 字符:被截掉的要点写进 topic / narrative,不要当成没有要求` : undefined
    if (topic) next.topic = topic
    if (narrative) next.narrative = narrative
    if (JSON.stringify(next) === JSON.stringify(meta)) return done({ film: basename(ctx.workspace.home), ...(titleSkipped ? { titleSkipped } : {}), note: briefNote ?? (titleSkipped ? '片名没有采用' : '没有给出可写的字段') })
    ctx.workspace.write(FILM_META_FILE, `${JSON.stringify(next, null, 2)}\n`)
    return done({ film: basename(ctx.workspace.home), ...(next.label ? { title: next.label } : {}), ...(next.brief ? { brief: next.brief } : {}), ...(titleSkipped ? { titleSkipped } : {}), ...(briefNote ? { note: briefNote } : {}) })
  },
}

/** 在当前工作区里新开一部片子:工作区层和片子层都能用 */
export const createFilmTool: ToolDefinition = {
  name: 'create_film',
  description:
    '在当前工作区里新开一部片子,返回片子的名字;什么时候该开、title 怎么起按系统提示里的流程来。按规划里的某一行开片子时,把那一行要表达什么写进 topic、怎么讲写进 narrative(规划只是参考,不与片子绑定)。variantOf 给出时是那部片子的变体(剪辑单、页面、素材原样带过来)。',
  parameters: schema({
    title: str('片名:给人看的短标题,按规划那一行的片名或这一部要讲的事来起;可空(不给就按顺序叫 film、film-2)'),
    brief: str('这部片子的一句话需求:做什么、给谁看、多长、什么画幅'),
    topic: str('本片的主题:这一部要表达什么;按规划开片子时取规划里那一行的要点,可空'),
    narrative: str('本片的叙事:怎么讲这一部,可空'),
    variantOf: str('做哪部片子的变体,可空'),
    force: { type: 'boolean', description: '只有用户在这一部里明确说"再开一部""另开一部"时才传 true;只是在描述这一部要做什么,不要传' },
  }),
  async run(args, ctx) {
    // 工作区层:home 就是工作区;片子层:home 是片子,父目录才是工作区
    const parentDir = ctx.scope === 'workspace' ? ctx.workspace.home : dirname(ctx.workspace.home)
    const root = dirname(parentDir)
    const workspace = basename(parentDir)
    const rawTitle = typeof args.title === 'string' ? args.title.trim() : ''
    const brief = typeof args.brief === 'string' ? args.brief.trim() : ''
    const topic = typeof args.topic === 'string' ? args.topic.trim() : ''
    const narrative = typeof args.narrative === 'string' ? args.narrative.trim() : ''
    const variantOf = typeof args.variantOf === 'string' ? args.variantOf.trim() : ''
    // 坏片名不挡开片:略过它,片子按顺序叫 film / film-2,把原因回给模型
    const cleaned = rawTitle ? cleanFilmTitle(rawTitle, { maxLength: 40 }) : null
    const title = cleaned?.ok ? cleaned.title : ''
    const titleSkipped = cleaned && !cleaned.ok ? cleaned.reason : undefined
    // 片子层:这一部还空着的时候,用户想做的就是这一部,不要另开一部(界面会多出一条空片子)
    if (ctx.scope === 'film' && !variantOf && args.force !== true && isBlankFilm(ctx.workspace)) {
      return fail('当前这部片子还是空的,用户想做的应该就是这一部:不要新开,用 update_film 把片名与需求写到这一部,然后接着做。')
    }
    const taken = new Set(readdirSync(parentDir).filter((entry) => validName(entry)))
    const wanted = title ? slug(title, 'film') : variantOf ? `${variantOf}-variant` : 'film'
    const film = addFilm(root, workspace, uniqueName(taken, wanted), {
      ...(title ? { label: title } : {}),
      ...(brief ? { brief } : {}),
      ...(topic ? { topic } : {}),
      ...(narrative ? { narrative } : {}),
      ...(variantOf ? { variantOf } : {}),
    })
    // 决策记在工作区根;片子层的对话没有工作区实例,就不重复记一份
    if (ctx.scope === 'workspace') ctx.workspace.appendDecision({ category: 'user', subject: '新开片子', choice: `${film.name}${title ? `《${title}》` : ''}`, ...(brief ? { reason: brief } : {}) })
    return done({ film: film.name, dir: film.dir, ...(title ? { title } : {}), ...(brief ? { brief } : {}), ...(topic ? { topic } : {}), ...(narrative ? { narrative } : {}), ...(titleSkipped ? { titleSkipped } : {}) }, [], undefined, film.name)
  },
}

/** 工作区层的整体规划:打算做哪些片子、每部表达什么。只是参考,不与任何片子绑定 */
const updatePlanTool: ToolDefinition = {
  name: 'update_plan',
  description:
    '把工作区层的整体规划写回 .state/series.json:打算做哪些片子、每部表达什么(say)、预计多长,行的顺序就是制作顺序。它只是参考,不与任何片子绑定;开片子时用 create_film 把某一行的要点展开成本片的主题与叙事。films 给出时整份替换。用户在工作台手改过的行与总述不覆盖(列在 skipped 里),手改过的行也删不掉(列在 kept 里),除非传 force=true。空串不清空:清空是用户的操作。',
  parameters: schema({
    note: str('总述:这份规划怎么来的、要注意什么;可空'),
    films: { type: 'array', items: { type: 'object' }, description: '整份规划的行,按制作顺序:每行 { id, title, say, seconds };id 用小写字母、数字、连字符,不给就按顺序补' },
    force: { type: 'boolean', description: '用户手改过的行与总述也覆盖;只在用户明确要求时用' },
  }),
  async run(args, ctx) {
    if (ctx.scope !== 'workspace') return fail('规划只能在工作区层改;在片子的对话里只读它(get_workspace 的 workspace.plan)')
    const dir = ctx.workspace.home
    const before = readPlan(dir)
    // 锁和内容在同一个文件里:覆盖了被锁的行或总述(force)就把锁摘掉,一次原子写落盘
    const locks = new Set(before.humanLocks ?? [])
    const force = args.force === true
    const note = typeof args.note === 'string' ? args.note.trim() : undefined
    if (args.films === undefined && (note === undefined || note === '')) return done({ plan: before, note: '没有给出可写的字段' })
    const skipped: Array<{ row: string; reason: string }> = []
    const kept: string[] = []
    let films = before.films
    if (args.films !== undefined) {
      let asked: WorkspacePlan
      try {
        asked = normalizePlan({ films: args.films })
      } catch (error) {
        return fail(error)
      }
      const existing = new Map(before.films.map((row) => [row.id, row]))
      const next: PlanRow[] = []
      for (const row of asked.films) {
        const old = existing.get(row.id)
        if (old && locks.has(planRowLock(row.id)) && !force) {
          next.push(old)
          if (JSON.stringify(old) !== JSON.stringify(row)) skipped.push({ row: row.id, reason: '用户在工作台改过这一行' })
          continue
        }
        next.push(row)
        locks.delete(planRowLock(row.id))
      }
      // 手改过的行删不掉:agent 漏掉的按它在原规划里的位置插回去;force 时随它删
      const placed = new Set(next.map((row) => row.id))
      for (const [index, row] of before.films.entries()) {
        if (force || !locks.has(planRowLock(row.id)) || placed.has(row.id)) continue
        let at = 0
        for (let cursor = index - 1; cursor >= 0; cursor--) {
          const pos = next.findIndex((item) => item.id === before.films[cursor]!.id)
          if (pos >= 0) {
            at = pos + 1
            break
          }
        }
        next.splice(at, 0, row)
        placed.add(row.id)
        kept.push(row.id)
      }
      films = next
    }
    let nextNote = before.note
    if (note !== undefined && note !== '') {
      if (locks.has(PLAN_NOTE_LOCK) && !force) skipped.push({ row: 'note', reason: '用户在工作台改过总述' })
      else {
        nextNote = note
        locks.delete(PLAN_NOTE_LOCK)
      }
    }
    // 行没了,锁也不留
    const plan: WorkspacePlan = { ...(nextNote ? { note: nextNote } : {}), films, humanLocks: prunePlanLocks([...locks], films) }
    writePlan(dir, plan)
    return done({ plan, ...(skipped.length > 0 ? { skipped } : {}), ...(kept.length > 0 ? { kept } : {}) })
  },
}

/** 工作区层的对话只给这些工具:看现状、写回工作区层信息与整体规划、问用户、记决策、查参考,以及开新片子 */
export const workspaceScopeTools: ToolDefinition[] = [
  ...workspaceTools.filter((tool) => ['get_workspace', 'update_workspace', 'ask_user', 'log_decision'].includes(tool.name)),
  ...referenceTools,
  createFilmTool,
  updatePlanTool,
]

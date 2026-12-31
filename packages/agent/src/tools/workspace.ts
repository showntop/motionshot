// @motionshot/agent — 工作区与对话类工具:看现状、问用户、申请门禁、写读删文件、记决策、写回工作区层信息。
import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join, posix } from 'node:path'
import { capabilitySummary } from '@motionshot/capabilities'
import { styleFrame } from '@motionshot/guides'
import { BRIEF_MAX, FILM_META_FILE, PLAN_NOTE_LOCK, PLAN_ROW_PREFIX, addFilm, normalizeFileName, cleanFilmTitle, filmDuration, normalizePlan, planRowLock, prunePlanLocks, readFilmMeta, readPlan, readWorkspaceInfo, slug, uniqueName, validName, writePlan, writeWorkspaceInfo, type FilmDoc, type PlanRow, type WorkspaceInfo, type WorkspacePlan } from '@motionshot/protocol'
import type { Credit, FilmWorkspace, Stage } from '../film-workspace.js'
import { lookDecisionOf, lookStatus, modeOf, readScriptDoc, scriptStatus } from '../script.js'
import { attachmentsSummary, materialOf } from '../materials.js'
import { healthKey, readHealth } from '../health.js'
import { referenceTools } from './references.js'
import { arr, buildCommand, done, errorsFor, fail, guardedFile, invalidArgs, listFilmFiles, LIST_FILES_LIMIT, num, optionList, READ_FILE_DEFAULT_CHARS, workspaceOverview, workspaceSummary, readText, schema, siblingDir, siblingFile, str, text, tryRead, type PlanOption, type PlanShot, type StyleOption, type ToolDefinition } from './shared.js'

/**
 * 读文件 / 查片段。
 * clip 走的是另一条路:片段 id 与时间码是精确值,不能靠摘要也经不起重读整份 film.html(180 镜约 26k,一次最多读 12000),
 * 所以给它一个按 id 一次取回的入口。file 与 clip 至少给一个,都不给按参数错误处理。
 */
/**
 * 能力摘要叠上工作区健康表:额度耗尽、密钥失效这类账号级失败记在健康表里,
 * 探测时还是好的,不能继续报「可用」——不然模型会先去撞那家,白等一轮失败。
 */
function capabilitySummaryFor(workspace: FilmWorkspace, capabilities: Parameters<typeof capabilitySummary>[0]): ReturnType<typeof capabilitySummary> {
  const summary = capabilitySummary(capabilities)
  const table = readHealth(workspace)
  for (const provider of summary.tts.providers) {
    const sick = table[healthKey('tts', provider.id)]
    if (!sick || !provider.available) continue
    provider.available = false
    provider.reason = `${sick.code}:${sick.message}`
  }
  const defaultSick = table[healthKey('tts', summary.tts.default)]
  if (defaultSick && summary.tts.available) {
    summary.tts.available = false
    summary.tts.reason = `${defaultSick.code}:${defaultSick.message}`
  }
  return summary
}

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
    const asked = text(args, 'file')
    const file = normalizeFileName(asked)
    // 用户附件是二进制:读成文本只会得到一堆乱码,还白占上下文。图片看消息里的缩图,视频用 list_materials(ts=...) 取帧
    const material = materialOf(ctx.workspace, file)
    if (material) {
      const how = material.kind === 'video' ? `要看画面用 list_materials(file=${material.file}, ts=[时刻秒])` : material.kind === 'image' ? '图片附件的缩图已经在用户消息里,直接看;尺寸用 list_materials 取。' : '音频附件听不了:时长与用途用 list_materials 看。'
      return fail(`${file} 是用户附件,读不成文本。${how}`)
    }
    const target = typeof args.film === 'string' ? siblingFile(ctx.workspace, args.film, file) : ctx.workspace.path(file)
    if (target === null) return fail(`这个工作区里没有别的片子:${args.film}`, undefined, { code: 'not_found' })
    const body = readText(target)
    if (body === null) return fail(`文件不存在:${file}`, undefined, { code: 'not_found', retry_hint: '先用 list_files 看片子里有哪些文件,不要猜路径。' })
    const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0
    const limit = typeof args.maxChars === 'number' && args.maxChars > 0 ? Math.floor(args.maxChars) : READ_FILE_DEFAULT_CHARS
    const slice = body.slice(offset, offset + limit)
    const nextOffset = offset + slice.length
    const truncated = nextOffset < body.length
    return done({
      file,
      ...(file !== asked ? { renamedTo: file, note: `文件名 ${asked} 不能直接用,已按 ${file} 读。` } : {}),
      offset,
      chars: slice.length,
      total: body.length,
      truncated,
      ...(truncated ? { nextOffset } : {}),
      text: slice,
    })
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

/** 镜头页里让画面不可复现的写法:写完就报,不拦写入。write_file 与 edit_file 共用同一句话 */
function frameHazardReport(rel: string, content: string): Record<string, unknown> {
  const hazards = frameHazards(rel, content)
  if (hazards.length === 0) return {}
  return {
    frameIssues: hazards,
    note: `这一页有 ${hazards.length} 处写法会让同一个 t 画出不同的画(render_stills 会判不合规):${hazards.map((item) => `第 ${item.line} 行 ${item.why}`).join(';')}。画面必须是 t 的函数:随机数按 t 播种,不读时钟,不用定时器推进。`,
  }
}

/**
 * 这一页引用的本地文件里,哪些还不存在。
 * 渲染器把 404 当失败:页面先写、共享脚本后写,静帧就整批失败——写的时候说一声,不用等渲染报错。
 * 只查相对路径的本地引用;外部地址、绝对路径、data:/blob: 与 assets/lib 下的第三方库不查。
 */
function missingRefs(workspace: FilmWorkspace, rel: string, content: string): string[] {
  if (!/\.html?$/i.test(rel)) return []
  const dir = posix.dirname(rel)
  const refs = new Set<string>()
  for (const match of content.matchAll(/<(?:script|img|link|iframe|source|video|audio)\b[^>]*\s(?:src|href)\s*=\s*["']([^"']+)["']/gi)) refs.add(match[1]!)
  for (const match of content.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) refs.add(match[1]!)
  const missing = new Set<string>()
  for (const ref of refs) {
    const clean = ref.split(/[?#]/)[0]!.trim()
    if (!clean || clean.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(clean)) continue
    const resolved = posix.normalize(posix.join(dir, clean))
    if (resolved.startsWith('..') || resolved.split('/').includes('lib')) continue
    if (!existsSync(workspace.path(resolved))) missing.add(resolved)
  }
  return [...missing].sort()
}

/** 登记进 credits 的一条:file 由调用方按落盘的相对路径补上 */
type AssetCredit = Omit<Credit, 'file'>

/**
 * 写 / 改 assets/ 下的文件时的来源与许可:必填 credit(记进 credits,交付时一起给用户);
 * 已经存在的文件只有登记为「自制」的能动——工具落的素材(字体、库、生成的音频与图片)版本与许可登记在 credits 里,
 * 覆盖不了也改不了;模型自己 write_file 写的代码登记为「自制」,那可以改,否则改一行就得换文件名,
 * 连带所有引用它的页面整轮重写。没登记过的文件同样按工具素材对待。
 */
function assetCredit(args: Record<string, unknown>, workspace: FilmWorkspace, rel: string, file: string, exists: boolean, verb: '写' | '改'): { credit: AssetCredit | null; problem: string | null } {
  const raw = args.credit
  const field = (key: string): string => (raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>)[key] === 'string' ? ((raw as Record<string, unknown>)[key] as string).trim() : '')
  const source = field('source')
  const license = field('license')
  if (!source || !license) {
    return { credit: null, problem: `${verb} assets/ 下的素材要同时给 credit:{ source, license, author?, url? };自己做的写 source="自制"、license="项目自有"。来源与许可会记进 credits,交付时一起给用户。` }
  }
  if (exists) {
    const known = workspace.credits().find((item) => item.file === rel)
    if (known?.source !== '自制') {
      return { credit: null, problem: `assets/ 下已经有 ${file}${known ? `(来源 ${known.source})` : ''}:工具生成的素材不能${verb === '改' ? '改' : '覆盖'}。要换内容就写一个新文件名,或让用户在工作台替换。` }
    }
  }
  const author = field('author')
  const url = field('url')
  return { credit: { source, license, ...(author ? { author } : {}), ...(url ? { url } : {}) }, problem: null }
}

/** 一段文字在内容里出现了几次(不重叠),以及前几处各自在第几行 */
function occurrences(content: string, needle: string): { count: number; lines: number[] } {
  const lines: number[] = []
  let count = 0
  let from = 0
  for (;;) {
    const at = content.indexOf(needle, from)
    if (at < 0) return { count, lines }
    count++
    if (lines.length < 3) lines.push(content.slice(0, at).split('\n').length)
    from = at + needle.length
  }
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
          capabilities: capabilitySummaryFor(workspace, ctx.capabilities),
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
        capabilities: capabilitySummaryFor(workspace, ctx.capabilities),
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
    description: '请用户确认一个创作阶段:script=文案(只有文案驱动才有,逐拍口播全文),look=分镜与关键帧(文案驱动先确认文案后再申请;画面驱动没有逐句文案,分镜表与关键帧一起在这一步确认),sample=样片,treatment=风格与叙事(可选)。申请 look 前必须给每一拍都出好关键帧(render_stills 用 shots/<镜头 id>.html);确认记录会同时绑定当前执行文档与每个镜头的关键帧,之后改了文档或换了关键帧都要重新确认。整片渲染要求 look 有效;超过 30 秒的成片还要 sample 确认。不要请用户确认制作段落或技术步骤。',
    parameters: schema({ stage: str('script | look | sample | treatment'), summary: str('给用户看的说明:用文案、分镜、关键帧这些词,不要提工具或文件') }, ['stage', 'summary']),
    async run(args, ctx) {
      const stage = text(args, 'stage')
      const summary = text(args, 'summary')
      if (!['treatment', 'script', 'look', 'sample'].includes(stage)) return fail('stage 只能是:treatment / script / look / sample')
      const mode = modeOf(ctx.workspace)
      if (stage === 'script') {
        if (mode !== 'script') return fail('这部片子是画面驱动,没有逐句文案:直接写 storyboard.md,分镜表与关键帧一起在 look 里确认,不用申请 script')
        if (!readScriptDoc(ctx.workspace, mode).exists) return fail('还没有 script.md:先用 patch_script 写出逐拍文案,check_film(aspect="script") 核对后再申请确认')
      }
      if (stage === 'look') {
        const doc = scriptStatus(ctx.workspace, mode)
        if (!doc.exists) return fail(`还没有${mode === 'script' ? ' script.md' : ' storyboard.md'}:先把逐拍${mode === 'script' ? '文案' : '分镜表'}写出来,再出关键帧申请分镜与关键帧确认`)
        if (doc.beats.length === 0) return fail(`${doc.file} 里还没有拍:先写出逐拍内容再申请分镜与关键帧确认`)
        if (mode === 'script' && !doc.approved) {
          return fail(
            `文案还没确认${doc.stale ? `(确认之后又改过:${doc.changed.join('、')})` : ''}:文案驱动要先 request_approval(stage="script") 请用户确认文案,确认后才能申请分镜与关键帧确认`,
          )
        }
        const look = lookStatus(ctx.workspace, mode)
        if (look.missingStills.length > 0) {
          return fail(`这些拍还没有关键帧:${look.missingStills.join('、')}。先用 render_stills(src="shots/<镜头 id>.html", ts=[这一拍的关键帧秒]) 给每一拍出好关键帧(会按镜头挂上),再申请分镜与关键帧确认`)
        }
      }
      // 附件处置由清单生成:模型不用记得写,用户每次批准都能看到用了哪些、没用哪些
      const attachments = attachmentsSummary(ctx.workspace)
      const question = attachments ? `${summary}\n\n${attachments}` : summary
      return done(
        { waiting: true },
        [],
        {
          kind: 'approval',
          stage: stage as Stage,
          question,
          options: ['批准', '不批准,我要改'],
          ...(stage === 'look' ? { look: lookDecisionOf(ctx.workspace) } : {}),
        },
      )
    },
  },
  {
    name: 'propose_options',
    description:
      '给用户 2–3 个风格或分镜版本让他挑一个:structure 写标题、一句说明、镜头清单、字幕、旁白、配乐;style 写风格名、色板、字体与运动。用户在界面上逐个切换着看,选定之后你才继续做;选中项会记成 treatment 的决定,不用再单独申请 treatment 审批。讲法或风格真有 2–3 种都成立的选择时用;只有一版就直接做。问是非题用 ask_user,请用户批准阶段用 request_approval。' +
      '风格取自外部风格包或风格库条目时,把 read_reference 读过的那个风格 id 写进 from(如 guide:lemo-style-ascii-crt 或 guide:style-<id>),色板与字体照那份写:界面上会让用户直接看到那份真实画面。自拟的风格留空,界面画一张示意。',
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
              from: str('这一版取自哪份参考的 id(如 guide:lemo-style-ascii-crt);自拟的风格留空'),
            },
            ['id', 'name', 'palette', 'type', 'motion'],
          ),
        ),
      },
      ['question'],
    ),
    async run(args, ctx) {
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
        // 来源指向风格包里没有的 id(模型编的、或包没装):当自拟风格处理,图退回界面画的示意
        let unsourced = 0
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
          const from = line(style.from)
          const sourced = from ? styleFrame(from, ctx.references) : null
          if (from && !sourced) unsourced += 1
          styles.push({
            id,
            name,
            ...(line(style.summary) ? { summary: line(style.summary) } : {}),
            ...(style.recommended === true ? { recommended: true } : {}),
            palette,
            type: { display, body, ...(mono ? { mono } : {}) },
            motion,
            ...(references.length ? { references } : {}),
            ...(sourced ? { from } : {}),
          })
        }
        if (new Set(styles.map((style) => style.id)).size !== styles.length) return fail('风格 id 不能重复')
        if (styles.filter((style) => style.recommended).length > 1) return fail('最多推荐一个风格')
        return done(
          {
            waiting: true,
            styles: styles.length,
            ...(unsourced > 0 ? { note: `${unsourced} 个风格写的来源在风格包与风格库里找不到,已当自拟风格处理:界面上画示意,不用那份图。` } : {}),
          },
          [],
          { kind: 'options', subject: 'style', stage: 'treatment', question, styles },
        )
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
      '新建或整体重写一个片子内文本文件(小写路径):镜头页面、timeline.js、treatment.md、build.sh 等。只改已有文件里的几处用 edit_file(只发要换的那几段),不要把整份文件重写一遍。写完就落盘,不回退:页面能不能画出画面由渲染器说了算(render_stills 会报出确切原因),回执里的 missingRefs 只提醒你引用的本地文件还没写。film.html 与 .state/ 等隐藏路径不能写:剪辑单用 put_film,状态由工具和用户维护。assets/ 下可以写文本素材(svg、json、css、txt 等;二进制素材仍走 generate_voice / get_media / make_audio),但要同时给 credit 登记来源与许可;工具生成的素材不能覆盖,你自己写过的(登记为自制)可以直接改。assets/lib 与 assets/fonts 由 use_lib / use_font 维护。',
    parameters: schema({
      file: str('相对片子根的小写路径'),
      content: str('全文内容'),
      credit: { type: 'object', description: '写 assets/ 时必填:{ source, license, author?, url? };自己做的写 source="自制"、license="项目自有"' },
    }, ['file', 'content']),
    async run(args, ctx) {
      const { workspace } = ctx
      const asked = text(args, 'file')
      const file = normalizeFileName(asked)
      const content = text(args, 'content')
      const target = workspace.path(file)
      const guarded = guardedFile(workspace, file)
      if (guarded) return fail(guarded)
      const rel = workspace.rel(target)
      // 并行写镜头的写手只放行自己那几页
      const denied = ctx.writeGuard?.(rel)
      if (denied) return fail(denied)
      const inAssets = rel.split('/')[0] === 'assets'
      let credit: AssetCredit | null = null
      if (inAssets) {
        const checked = assetCredit(args, workspace, rel, file, existsSync(target), '写')
        if (checked.problem) return fail(checked.problem)
        credit = checked.credit
      }
      try {
        workspace.write(file, content)
      } catch (error) {
        return fail(error)
      }
      // 写完不回退:页面能不能画出画面由渲染器加载过才算数,静态扫文本只会误判。
      // 回退更糟——模型刚写的一大段内容凭空消失,它只能重写一遍。
      if (credit) workspace.addCredit({ file: rel, ...credit })
      const read = tryRead(workspace)
      const missing = missingRefs(workspace, rel, content)
      return done({
        file,
        ...(file !== asked ? { renamedTo: file, note: `文件名 ${asked} 不能直接用,已改成 ${file} 并按这个名字落盘;引用它的地方也用这个名字。` } : {}),
        bytes: content.length,
        ...(credit ? { credit } : {}),
        ...(read && read.issues.length > 0 ? { warnings: read.issues } : {}),
        ...(missing.length > 0
          ? {
              missingRefs: missing,
              note: `这一页引用了 ${missing.length} 个还不存在的本地文件:${missing.join('、')}。渲染会 404:先把它们写出来(共享的 common.js / timeline.js 之类),或去掉引用。`,
            }
          : {}),
        ...frameHazardReport(rel, content),
      })
    },
  },
  {
    name: 'edit_file',
    description:
      '改一个已经存在的片子内文本文件里的几处:只发要换的那几段,不用把整份文件重写一遍。先用 read_file 读出要改的那一段,edits 里的 old 照着读到的原文一字不差地复制(缩进、换行都算),而且只能出现一次——出现多次就多带几行上下文,或给 replaceAll=true 把这几处一起换;找不到就报错,不猜、不做模糊匹配。edits 按顺序应用,任一段失败整个文件都不动。改完就落盘,不回退:页面能不能画出画面由渲染器说了算(render_stills 会报出确切原因)。只能改已有的文件,新建或整体重写用 write_file;film.html 与 .state/ 等隐藏路径、assets/lib、assets/fonts 改不了;改 assets/ 下的文本素材要同时给 credit,工具生成的素材不能改,你自己写过(登记为自制)的可以。',
    parameters: schema(
      {
        file: str('相对片子根的小写路径'),
        edits: arr('要做的替换,按顺序应用;每一段 { old, new, replaceAll? }', schema({ old: str('文件里原样的那段文字,一字不差'), new: str('换成什么;删掉这一段就给空串'), replaceAll: { type: 'boolean', description: 'old 出现多次时全部替换;缺省 false:必须恰好出现一次' } }, ['old', 'new'])),
        credit: { type: 'object', description: '改 assets/ 时必填:{ source, license, author?, url? };自己做的写 source="自制"、license="项目自有"' },
      },
      ['file', 'edits'],
    ),
    async run(args, ctx) {
      const { workspace } = ctx
      const asked = text(args, 'file')
      const file = normalizeFileName(asked)
      const target = workspace.path(file)
      const guarded = guardedFile(workspace, file)
      if (guarded) return fail(guarded)
      const rel = workspace.rel(target)
      // 并行写镜头的写手只放行自己那几页
      const denied = ctx.writeGuard?.(rel)
      if (denied) return fail(denied)
      const before = readText(target)
      if (before === null) return fail(`文件不存在:${file}`, undefined, { code: 'not_found', retry_hint: 'edit_file 只改已经存在的文件:新建或整体重写用 write_file;路径拿不准先用 list_files 查。' })

      const rawEdits = args.edits
      if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
        return fail('edits 要是非空数组:每段 { old, new, replaceAll? }', undefined, { code: 'invalid_args', retry_hint: '只改几处时用它:{"file":"shots/01.html","edits":[{"old":"文件里原样的那几行","new":"换成的文字"}]}。' })
      }
      const edits: Array<{ old: string; new: string; replaceAll: boolean }> = []
      for (const [index, item] of rawEdits.entries()) {
        const where = `第 ${index + 1} 段`
        if (!item || typeof item !== 'object' || Array.isArray(item)) return fail(`${where}要是一个对象 { old, new, replaceAll? }`, undefined, { code: 'invalid_args' })
        const spec = item as Record<string, unknown>
        if (typeof spec.old !== 'string' || spec.old === '') return fail(`${where}的 old 要是非空字符串(文件里原样的那段文字)`, undefined, { code: 'invalid_args' })
        if (typeof spec.new !== 'string') return fail(`${where}的 new 要是字符串(换成什么;删掉这一段就给空串)`, undefined, { code: 'invalid_args' })
        if (spec.replaceAll !== undefined && typeof spec.replaceAll !== 'boolean') return fail(`${where}的 replaceAll 只能是 true 或 false`, undefined, { code: 'invalid_args' })
        edits.push({ old: spec.old, new: spec.new, replaceAll: spec.replaceAll === true })
      }

      // 多段先在内存里按顺序应用:任一段失败就整份不写,文件停在改之前的样子
      let content = before
      let replaced = 0
      for (const [index, edit] of edits.entries()) {
        const where = `第 ${index + 1} 段`
        const found = occurrences(content, edit.old)
        if (found.count === 0) {
          return fail(`${where}的 old 在 ${file} 里找不到(开头是「${edit.old.slice(0, 40)}${edit.old.length > 40 ? '…' : ''}」)`, undefined, {
            code: 'no_match',
            retry_hint: 'old 必须和文件里的文字一字不差,包括缩进与换行:先用 read_file 读出那一段再原样复制。文件可能已经不是你记得的样子,不要凭记忆改。',
          })
        }
        if (found.count > 1 && !edit.replaceAll) {
          return fail(`${where}的 old 在 ${file} 里出现了 ${found.count} 处(第 ${found.lines.join('、')} 行${found.count > found.lines.length ? '等' : ''})`, undefined, {
            code: 'ambiguous_match',
            retry_hint: '多带几行上下文让 old 只出现一次,或给这一段 replaceAll=true 把这几处一起换。',
          })
        }
        content = content.split(edit.old).join(edit.new)
        replaced += found.count
      }
      if (content === before) {
        return fail(`这些替换没有改动 ${file}(每一段的 old 和 new 都一样),文件没动`, undefined, { code: 'no_change', retry_hint: '要改内容就把 new 写成替换后的文字;确实什么都不用改就不要调用。' })
      }

      const inAssets = rel.split('/')[0] === 'assets'
      let credit: AssetCredit | null = null
      if (inAssets) {
        const checked = assetCredit(args, workspace, rel, file, true, '改')
        if (checked.problem) return fail(checked.problem)
        credit = checked.credit
      }
      try {
        workspace.write(file, content)
      } catch (error) {
        return fail(error)
      }
      // 改完不回退:页面能不能画出画面由渲染器加载过才算数,静态扫文本只会误判;
      // 回退更糟——模型刚改的那几段凭空消失,它只能重写一遍。
      if (credit) workspace.addCredit({ file: rel, ...credit })
      const read = tryRead(workspace)
      const missing = missingRefs(workspace, rel, content)
      return done({
        file,
        ...(file !== asked ? { renamedTo: file, note: `文件名 ${asked} 不能直接用,已按 ${file} 处理。` } : {}),
        edits: edits.length,
        replaced,
        bytes: content.length,
        ...(credit ? { credit } : {}),
        ...(read && read.issues.length > 0 ? { warnings: read.issues } : {}),
        ...(missing.length > 0
          ? {
              missingRefs: missing,
              note: `这一页引用了 ${missing.length} 个还不存在的本地文件:${missing.join('、')}。渲染会 404:先把它们写出来(共享的 common.js / timeline.js 之类),或去掉引用。`,
            }
          : {}),
        ...frameHazardReport(rel, content),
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
      const asked = text(args, 'file')
      const file = normalizeFileName(asked)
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
      '把工作区层的信息写回 workspace.json:名称、一句话描述、背景、意图、目标、受众、平台、风格。它们是所有片子共同的约束,和用户讨论出来后就写回来,后面的片子直接读。风格写的是这个工作区统一的调性要求(色调、字体、节奏这类);某一部片子自己的风格仍按片定,不在这一层。用户在工作台手改过的字段不会覆盖(列在 skipped 里),除非传 force=true。空串不清空:清空是用户的操作。',
    parameters: schema({
      title: str('工作区名称(只改显示名,文件夹名不动)'),
      description: str('一句话描述:这是什么工作区'),
      background: str('背景:这个工作区的来龙去脉'),
      intent: str('意图:为什么做这些片子、用在什么场合'),
      goals: { type: 'array', items: { type: 'string' }, description: '目标:想达成什么' },
      audience: str('受众:给谁看'),
      platform: str('平台与画幅:横屏、竖屏或两者'),
      style: str('风格:色调、字体、节奏这类统一要求'),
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

/** 片子层:改这一部自己的名字与需求。用户描述这一部要做什么时用它,而不是另开一部 */
export const updateFilmTool: ToolDefinition = {
  name: 'update_film',
  description:
    '改这一部自己的名字、需求与叙事模式:用户描述这一部要做什么时用它,title 起一个像片名的短句,brief 写要点(做什么、给谁看、多长、画幅);按规划开过的片子可以补 topic / narrative;定了方案后用 mode 定叙事模式——script 文案驱动(有逐句要念的话,写 script.md),visual 画面驱动(没有逐句口播或屏上只有几个字,写 storyboard.md)。执行文档写出来之后不能再切模式。只改传进来的字段。只在片子的对话里用;工作区层用 create_film。',
  parameters: schema({
    title: str('片名:像片名的短句'),
    brief: str('这一部的一句话需求:做什么、给谁看、多长、什么画幅'),
    topic: str('这一部要表达什么,可空'),
    narrative: str('这一部怎么讲,可空'),
    mode: str('叙事模式:script 文案驱动 / visual 画面驱动', { enum: ['script', 'visual'] }),
  }),
  async run(args, ctx) {
    if (ctx.scope !== 'film') return fail('只有在片子的对话里能改这一部;工作区层的需求用 create_film 开片')
    const meta = readFilmMeta(ctx.workspace.home)
    const next = { ...meta }
    const rawTitle = typeof args.title === 'string' ? args.title.trim() : ''
    const brief = typeof args.brief === 'string' ? args.brief.trim() : ''
    const topic = typeof args.topic === 'string' ? args.topic.trim() : ''
    const narrative = typeof args.narrative === 'string' ? args.narrative.trim() : ''
    const rawMode = typeof args.mode === 'string' ? args.mode.trim() : ''
    if (rawMode && rawMode !== 'script' && rawMode !== 'visual') return fail('mode 只能是 script(文案驱动)或 visual(画面驱动)')
    if (rawMode && rawMode !== modeOf(ctx.workspace) && (existsSync(ctx.workspace.path('script.md')) || existsSync(ctx.workspace.path('storyboard.md')))) {
      return fail('执行文档已经写出来了:叙事模式不能再切。要换模式得先把已经写出的 script.md / storyboard.md 删掉重来')
    }
    // 片名是给人看的:去掉指挥语,问句、能力提问和"8 秒横屏"这类规格不算片名。
    // 还有别的字段可写时只跳过片名并说明,不因为一个坏名字把这一轮整个拒掉。
    const cleaned = rawTitle ? cleanFilmTitle(rawTitle, { maxLength: 40 }) : null
    if (cleaned?.ok) next.label = cleaned.title
    const titleSkipped = cleaned && !cleaned.ok ? cleaned.reason : undefined
    if (titleSkipped && !brief && !topic && !narrative && !rawMode) {
      return fail(`片名不像片名:${titleSkipped}。按这一部要讲的事起一个短标题,不要照抄用户原话或用"做第2部""下一步做什么"这类指令语;不要只写时长、画幅或分辨率。`)
    }
    if (brief) next.brief = brief.slice(0, BRIEF_MAX)
    const briefNote = brief.length > BRIEF_MAX ? `brief 有 ${brief.length} 字符,只存了前 ${BRIEF_MAX} 字符:被截掉的要点写进 topic / narrative,不要当成没有要求` : undefined
    if (topic) next.topic = topic
    if (narrative) next.narrative = narrative
    if (rawMode === 'script' || rawMode === 'visual') next.mode = rawMode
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

/** 工作区层的 update_workspace:在共同约束字段之外叠加 plan(整体规划 .state/series.json)。主对话 TOOLS 保持原版零增量 */
const workspaceLayerUpdateTool: ToolDefinition = {
  name: 'update_workspace',
  description:
    '把工作区层的共同约束(workspace.json)与整体规划(plan → .state/series.json)写回工作区。' +
    '共同约束包括名称、描述、背景、意图、目标、受众、平台、风格;' +
    'plan 写整体规划({ note?, films?: [{ id?, title, say, seconds }] }),行的顺序即制作顺序,films 给出时整份替换(规划只是参考,不与片子绑定)。' +
    '用户在工作台手改过的字段、规划行与总述不覆盖(列在 skipped 里),手改过的规划行也删不掉(列在 kept 里),除非传 force=true。空串不清空。',
  parameters: schema({
    title: str('工作区名称(只改显示名,文件夹名不动)'),
    description: str('一句话描述:这是什么工作区'),
    background: str('背景:这个工作区的来龙去脉'),
    intent: str('意图:为什么做这些片子、用在什么场合'),
    goals: { type: 'array', items: { type: 'string' }, description: '目标:想达成什么' },
    audience: str('受众:给谁看'),
    platform: str('平台与画幅:横屏、竖屏或两者'),
    style: str('风格:色调、字体、节奏这类统一要求'),
    plan: {
      type: 'object',
      description: '整体规划:{ note?: 总述, films?: [{ id?, title, say, seconds }] };films 整份替换,手改过的行与总述受保护',
    },
    force: { type: 'boolean', description: '用户手改过的字段、规划行与总述也覆盖;只在用户明确要求时用' },
  }),
  async run(args, ctx) {
    const hasPlan = args.plan !== undefined && args.plan !== null
    const infoFields = ['title', 'description', 'background', 'intent', 'audience', 'platform', 'style'] as const
    const hasInfo = infoFields.some((field) => typeof args[field] === 'string') || Array.isArray(args.goals)

    // 先校验 plan 的作用域与形状,避免半路落盘
    let planRaw: Record<string, unknown> | null = null
    if (hasPlan) {
      if (ctx.scope !== 'workspace') return fail('规划只能在工作区层改;在片子的对话里只读它(get_workspace 的 workspace.plan)')
      if (typeof args.plan !== 'object' || Array.isArray(args.plan)) return fail('plan 要是对象:{ note?, films? }', undefined, { code: 'invalid_args' })
      planRaw = args.plan as Record<string, unknown>
      const badPlanKeys = Object.keys(planRaw).filter((key) => key !== 'note' && key !== 'films')
      if (badPlanKeys.length > 0) return fail(`plan 里有不认识的键:${badPlanKeys.join('、')}(可用:note / films)`, undefined, { code: 'invalid_args' })
    }

    const dir = ctx.scope === 'workspace' ? ctx.workspace.home : dirname(ctx.workspace.home)
    const force = args.force === true

    // 写共同约束(workspace.json)
    let nextInfo: WorkspaceInfo | null = null
    const written: string[] = []
    const infoSkipped: Array<{ field: string; reason: string }> = []
    if (hasInfo || !hasPlan) {
      const info = readWorkspaceInfo(dir)
      if (!info) return fail('这个片子不在一个工作区里,没有工作区层信息可写')
      const locks = new Set(info.humanLocks ?? [])
      const next: WorkspaceInfo = { ...info }
      for (const field of infoFields) {
        if (typeof args[field] !== 'string') continue
        const value = (args[field] as string).trim()
        if (!value) continue
        if (locks.has(field) && !force) {
          infoSkipped.push({ field, reason: '用户在工作台改过这一项' })
          continue
        }
        next[field] = value
        locks.delete(field)
        written.push(field)
      }
      if (Array.isArray(args.goals)) {
        const goals = (args.goals as unknown[]).filter((goal): goal is string => typeof goal === 'string' && goal.trim() !== '').map((goal) => goal.trim())
        if (goals.length > 0) {
          if (locks.has('goals') && !force) infoSkipped.push({ field: 'goals', reason: '用户在工作台改过这一项' })
          else {
            next.goals = goals
            locks.delete('goals')
            written.push('goals')
          }
        }
      }
      if (written.length > 0) {
        next.humanLocks = [...locks]
        writeWorkspaceInfo(dir, next)
      }
      nextInfo = next
    }

    // 写整体规划(.state/series.json):100% 保留 humanLocks / humanPlan / force 保护
    let planOut: WorkspacePlan | undefined
    const planSkipped: Array<{ row: string; reason: string }> = []
    const kept: string[] = []
    let planNoop = false
    if (planRaw) {
      const before = readPlan(dir)
      const locks = new Set(before.humanLocks ?? [])
      const note = typeof planRaw.note === 'string' ? planRaw.note.trim() : undefined
      if (planRaw.films === undefined && (note === undefined || note === '')) {
        planOut = before
        planNoop = true
      } else {
        let films = before.films
        if (planRaw.films !== undefined) {
          let asked: WorkspacePlan
          try {
            asked = normalizePlan({ films: planRaw.films })
          } catch (error) {
            return fail(error)
          }
          const existing = new Map(before.films.map((row) => [row.id, row]))
          const next: PlanRow[] = []
          for (const row of asked.films) {
            const old = existing.get(row.id)
            if (old && locks.has(planRowLock(row.id)) && !force) {
              next.push(old)
              if (JSON.stringify(old) !== JSON.stringify(row)) planSkipped.push({ row: row.id, reason: '用户在工作台改过这一行' })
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
          if (locks.has(PLAN_NOTE_LOCK) && !force) planSkipped.push({ row: 'note', reason: '用户在工作台改过总述' })
          else {
            nextNote = note
            locks.delete(PLAN_NOTE_LOCK)
          }
        }
        // 行没了,锁也不留
        const plan: WorkspacePlan = { ...(nextNote ? { note: nextNote } : {}), films, humanLocks: prunePlanLocks([...locks], films) }
        writePlan(dir, plan)
        planOut = plan
        written.push('plan')
      }
    }

    if (hasPlan && !hasInfo) {
      return done({
        plan: planOut,
        ...(written.length > 0 ? { written } : {}),
        ...(planSkipped.length > 0 ? { skipped: planSkipped } : {}),
        ...(kept.length > 0 ? { kept } : {}),
        ...(planNoop ? { note: '没有给出可写的字段' } : {}),
      })
    }
    const skipped = [...infoSkipped, ...planSkipped]
    return done({
      written,
      skipped,
      ...(nextInfo ? { workspace: nextInfo } : {}),
      ...(planOut ? { plan: planOut } : {}),
      ...(kept.length > 0 ? { kept } : {}),
      ...(written.length === 0 && skipped.length === 0 ? { note: '没有给出可写的字段' } : {}),
    })
  },
}

/** 工作区层的对话只给这些工具:看现状、写回工作区层信息与整体规划、问用户、记决策、查参考,以及开新片子 */
export const workspaceScopeTools: ToolDefinition[] = [
  ...workspaceTools.filter((tool) => ['get_workspace', 'ask_user', 'log_decision'].includes(tool.name)),
  workspaceLayerUpdateTool,
  ...referenceTools,
  createFilmTool,
]

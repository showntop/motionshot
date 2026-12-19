// @motionshot/agent — 审片:换一个干净的上下文看这部片子。
// 只读:不写文件、不批准门禁;只把问题列出来,改不改由导演 agent 与用户决定。
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_SHEET_BYTES, type ReviewReport } from '@motionshot/review'
import { visionMessage, type LLM } from './llm.js'

export interface CritiqueIssue {
  /** blocker:不修不能交付;nit:可以带警告交付;unsure:看不准——不是问题,也不代表通过 */
  level: 'blocker' | 'nit' | 'unsure'
  what: string
  /** 哪一镜或哪一段 */
  where?: string
}

export interface Critique {
  /** unsure:审片对这一部看不准(联系表看不清、抽帧看不出节奏、策划信息不足) */
  verdict: 'pass' | 'fix' | 'unsure' | 'unknown'
  issues: CritiqueIssue[]
  summary: string
  /** 审片回复能不能读成结构化结果 */
  parsed: boolean
}

const SYSTEM = `你是一位独立的审片人。你只看给到你的东西:策划、实测数字、联系表(每格约一秒一帧)、几张原始分辨率的单帧(用来看清文字与细节)、运动条(一行一镜,相邻几帧间隔约 0.15 秒,用来看缓动、运镜与卡顿)和开头三秒的画面。你不写文件、不改片子,只判断。
看六件事:
1. 钩子:开头三秒有没有让人留下的理由(给没给开头画面都按这三秒判;没给就写 unsure)。
2. 清晰:每镜是不是只讲一件事,文字读得清、没挡住主体。
3. 节奏与运动:有没有长时间不动的镜头,切点是否拖沓;运动条里动作是顺的还是卡住的,推拉有没有到位。
4. 景别与跳切:相邻两镜同景别硬切是否刺眼;该换景别的地方有没有换。
5. 构图:主体有没有被挤到边角、留白够不够、字幕有没有压住主体。
6. 一致:全片风格、配色、字号是否统一。
实测数字已经由工具量过,不要重复判断响度、黑帧、字号、运动能量这类数字问题;你只判断画面与内容。
只输出一个 JSON 对象,不要别的文字:
{"verdict":"pass、fix 或 unsure","issues":[{"level":"blocker、nit 或 unsure","what":"问题","where":"哪一镜或哪一段"}],"summary":"一句话结论"}
没有问题就 issues 给空数组、verdict 给 pass。
看不清就 unsure:联系表分辨率不够读不出文字、运动条看不出动作、策划信息不足以判断时,把它写成 level 为 unsure 的一条,或直接在 verdict 里给 unsure。unsure 既不是问题也不是通过——不要为了填字段编一个 blocker,那样会让导演白改一轮。`

const MAX_IMAGE_BYTES = MAX_SHEET_BYTES

/** 跨段一致性抽查的范围:图里每行几格、每段抽了几帧 */
export interface ConsistencyScope {
  columns: number
  parts: Array<{ id: string; title: string; frames: number }>
}

/**
 * 整片审片的提示词:只看跨段有没有漂移。
 * 长片整片一次审既贵又读不出东西(整片联系表每格 320 像素、1 fps),所以整片只跑数字体检加这张抽查图;
 * 单镜的钩子、节奏、景别与文字细节由各段自审负责,不在这次范围里。
 */
const SYSTEM_CONSISTENCY = `你是一位独立的审片人,这次只看跨段一致性。给你的是策划、实测数字和一张抽查图:按段顺序排,每段抽几帧,每行固定格数,从左到右、从上到下。
只看一件事:这几段放在一起,风格有没有漂移——配色、字号、字体、构图习惯、动效语言是不是同一套;后段有没有悄悄换掉前面定下的视觉锚与说法。
不判断单镜的钩子、节奏、景别与文字细节:那些由各段自审负责,不在这次范围里,不要提。
实测数字已经由工具量过,不要重复判断响度、黑帧、字号、运动能量这类数字问题。
只输出一个 JSON 对象,不要别的文字:
{"verdict":"pass、fix 或 unsure","issues":[{"level":"blocker、nit 或 unsure","what":"问题","where":"哪一段"}],"summary":"一句话结论"}
没有问题就 issues 给空数组、verdict 给 pass。
看不清就 unsure:抽查图分辨率不够读出字号与配色、策划信息不足以判断时,把它写成 level 为 unsure 的一条,或直接在 verdict 里给 unsure。unsure 既不是问题也不是通过——不要为了填字段编一个 blocker,那样会让导演白改一轮。`

function dataUrl(path: string): string | null {
  if (!existsSync(path) || statSync(path).size > MAX_IMAGE_BYTES) return null
  const mime = /\.png$/i.test(path) ? 'image/png' : /\.jpe?g$/i.test(path) ? 'image/jpeg' : null
  if (!mime) return null
  return `data:${mime};base64,${readFileSync(path).toString('base64')}`
}

/** 从回复里取出 JSON 对象(容忍前后多余的话);读不出来就原样带回来 */
export function parseCritique(text: string): Critique {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const raw = JSON.parse(text.slice(start, end + 1)) as { verdict?: unknown; issues?: unknown; summary?: unknown }
      const issues = Array.isArray(raw.issues)
        ? raw.issues
            .map((item) => ({ level: (item as { level?: unknown })?.level, what: (item as { what?: unknown })?.what, where: (item as { where?: unknown })?.where }))
            .filter((item): item is { level: string; what: string; where: string | undefined } => typeof item.what === 'string' && item.what.trim() !== '')
            .map((item) => ({ level: item.level === 'blocker' ? ('blocker' as const) : item.level === 'unsure' ? ('unsure' as const) : ('nit' as const), what: item.what.trim(), ...(typeof item.where === 'string' && item.where ? { where: item.where } : {}) }))
        : []
      // blocker 优先于一切;其次是 unsure(看不准);都没有才轮到模型自己说的 pass
      const hasBlocker = issues.some((issue) => issue.level === 'blocker')
      const hasUnsure = issues.some((issue) => issue.level === 'unsure')
      const verdict = hasBlocker || raw.verdict === 'fix' ? 'fix' : hasUnsure || raw.verdict === 'unsure' ? 'unsure' : raw.verdict === 'pass' ? 'pass' : 'unknown'
      return { verdict, issues, summary: typeof raw.summary === 'string' ? raw.summary : '', parsed: true }
    } catch {
      // 落到下面:读不出来
    }
  }
  return { verdict: 'unknown', issues: [], summary: text.trim().slice(0, 400), parsed: false }
}

/**
 * 用一个干净的上下文审一次片:给它策划、实测结论、联系表和几张原始分辨率的单帧,拿回问题清单。
 * 联系表每格只有 320 像素宽,字在里面只剩几个像素;原尺寸单帧是给"文字读不读得清"看的;
 * 运动条是给"动作顺不顺"看的;开头三秒是给钩子看的。
 */
export async function critiqueFilm(options: {
  llm: LLM
  filmDir: string
  report: ReviewReport
  sheet: string
  stills?: string[]
  /** 运动条:一行一镜,相邻几帧间隔约 0.15 秒 */
  strips?: string[]
  /** 开头三秒的画面(钩子) */
  hook?: string[]
  /** 有原尺寸单帧的镜头 id;没抽到的镜头只有联系表,不能因为看不清就判成问题 */
  coverage?: string[]
  /** 全片镜头 id:用来告诉审片哪些镜头没有原尺寸帧 */
  allShots?: string[]
  /** 这一轮只审这些镜头(本轮改动过的);没给就是全片 */
  changedShots?: string[]
  /** 给了就是只看了成片这一段的样片:片头片尾不在证据里,不能对它们下判断 */
  sampleRange?: [number, number]
  /** 给了就是整片的跨段一致性抽查:只看风格有没有漂移,不看单镜 */
  consistency?: ConsistencyScope
  signal?: AbortSignal
}): Promise<Critique> {
  const treatmentFile = join(options.filmDir, 'treatment.md')
  const treatment = existsSync(treatmentFile) ? readFileSync(treatmentFile, 'utf8').slice(0, 6000) : '(没有方案)'
  // 执行文档(文案或分镜表)是成片逐拍该讲的东西:审片拿它对照画面有没有兑现
  const executionFile = ['script.md', 'storyboard.md'].map((name) => join(options.filmDir, name)).find((file) => existsSync(file))
  const execution = executionFile ? readFileSync(executionFile, 'utf8').slice(0, 6000) : null
  const executionSection = execution ? `\n\n## 执行文档${executionFile!.endsWith('script.md') ? '(文案)' : '(分镜表)'}\n${execution}` : ''
  const findings = options.report.findings.map((finding) => `- [${finding.level}] ${finding.message}`).join('\n') || '(无)'
  const image = dataUrl(options.sheet)
  const consistency = options.consistency
  if (consistency) {
    const parts = consistency.parts.map((part) => `${part.title}(${part.id}) ${part.frames} 帧`).join('、')
    const reply = await options.llm.chat({
      messages: [
        { role: 'system', content: SYSTEM_CONSISTENCY },
        visionMessage(
          `## 方案\n${treatment}${executionSection}\n\n## 实测\n时长 ${options.report.duration.toFixed(2)} 秒\n${findings}\n\n## 跨段一致性抽查\n${image ? '见下图' : '(没有抽查图,只凭方案与实测判断)'}:每行 ${consistency.columns} 格,从左到右、从上到下按段顺序排——${parts}。`,
          image ? [image] : [],
        ),
      ],
      tools: [],
      ...(options.signal ? { signal: options.signal } : {}),
    })
    return parseCritique(typeof reply.content === 'string' ? reply.content : '')
  }
  const stills = (options.stills ?? []).map(dataUrl).filter((item): item is string => item !== null)
  const strips = (options.strips ?? []).map(dataUrl).filter((item): item is string => item !== null)
  const hook = (options.hook ?? []).map(dataUrl).filter((item): item is string => item !== null)
  const covered = options.coverage ?? []
  const uncovered = (options.allShots ?? []).filter((shot) => !covered.includes(shot))
  const coverageLine =
    options.allShots && options.allShots.length > 0
      ? `\n\n## 原尺寸单帧的覆盖范围\n有原尺寸单帧的镜头:${covered.length > 0 ? covered.join('、') : '(一张都没抽到)'}。${uncovered.length > 0 ? `只有联系表的镜头:${uncovered.join('、')}——这些镜头里看不清文字是抽帧范围的问题,不是片子的毛病;要判断就写成 level 为 unsure 的一条,并点名要补哪一镜。` : ''}`
      : ''
  const scopeLine =
    options.changedShots && options.changedShots.length > 0
      ? `\n\n## 这一轮只审这些镜头\n${options.changedShots.join('、')}。别的镜头这一轮没有改动,不要对它们提意见;全片的一致性(配色、字号、风格)仍然要一起看。`
      : ''
  const rangeLine = options.sampleRange
    ? `\n\n## 这一轮只看了成片的一段\n证据(联系表、原尺寸单帧、运动条)只覆盖成片 ${options.sampleRange[0]}–${options.sampleRange[1]} 秒。片头与片尾不在证据里:不要对它们下判断,更不要因为看不到就写「卡住」「没有收束」这类结论——要判断就写成 level 为 unsure 的一条,并点名要补哪一段。`
    : ''
  const reply = await options.llm.chat({
    messages: [
      { role: 'system', content: SYSTEM },
      visionMessage(
        `## 方案\n${treatment}${executionSection}\n\n## 实测\n时长 ${options.report.duration.toFixed(2)} 秒\n${findings}\n\n## 联系表\n${image ? '见下图,每格约一秒一帧。' : '(没有联系表,只凭方案与实测判断)'}${stills.length > 0 ? `\n\n## 原始分辨率单帧\n下面 ${stills.length} 张是按镜头抽的原尺寸画面,文字与细节以它们为准。` : ''}${strips.length > 0 ? `\n\n## 运动条\n下面 ${strips.length} 行是按镜头抽的连续几帧(相邻间隔约 0.15 秒,从左到右是时间顺序):看动作是否顺、推拉是否到位、有没有卡住。` : ''}${hook.length > 0 ? `\n\n## 开头三秒\n下面 ${hook.length} 张是成片开头三秒内的画面:钩子按它们判。` : ''}${coverageLine}${scopeLine}${rangeLine}`,
        [...(image ? [image] : []), ...stills, ...strips, ...hook],
      ),
    ],
    tools: [],
    ...(options.signal ? { signal: options.signal } : {}),
  })
  return parseCritique(typeof reply.content === 'string' ? reply.content : '')
}

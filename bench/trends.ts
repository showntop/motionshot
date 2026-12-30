// 每晚 bench 趋势:跑小档简报(缺省 8s/60s/300s 三条),结果追加写进 bench/trends.json,再与基线比对。
//   pnpm tsx bench/trends.ts                        跑缺省三条并记趋势
//   pnpm tsx bench/trends.ts s08-logo-sting         只跑指定的简报(空格分隔多条)
// job 失败的条件(退出码 1;趋势仍然先写进 trends.json 再退出):
//   - bench 进程失败、片子结局不是 done、没有交出成片、评分读不出分数:算失败;
//   - rubric 任何一项比基线低 1 分及以上(bench/rubric.md 的「退步」):算失败;总分低 3 分及以上是「明显退步」。
// 基线在 bench/trends.baseline.json:某条简报还没有基线时,第一次的有效分数自动记为基线并在输出里提醒;
//   此后基线只随人手改这个文件而变,跑得再差也不会把它拉下来。
// 环境要求:MOTIONSHOT_LLM_KEY 与 MOTIONSHOT_LLM_MODEL(导演)、MOTIONSHOT_LLM_REVIEW_MODEL(评分,必须与导演不同);
//   60s/300s 简报要有旁白才算合格,配 TTS 的环境变量(如 MOTIONSHOT_TTS_*)能过 checks,缺了只是能力降级、不在这里拦。
// 跑一条要烧真实模型的 token:每晚自动跑的成本预估与开启方法写在 .github/workflows/bench-trends.yml 顶部。
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const resultsDir = join(here, 'results')
const trendsFile = join(here, 'trends.json')
const baselineFile = join(here, 'trends.baseline.json')

const NIGHTLY_BRIEFS = ['s08-logo-sting', 's60-history', 'm300-course-lecture']
const DIMS = ['hook', 'clarity', 'pacing', 'consistency', 'motion'] as const
// 与 bench/rubric.md 的阈值一致:单项低 1 分算退步,总分低 3 分算明显退步;退步即失败
const DROP_FAIL_PER_DIM = 1
const DROP_FAIL_TOTAL = 3

interface RunResult {
  id?: string
  at?: string
  status?: string
  minutes?: number
  toolCalls?: number
  checks?: Record<string, boolean>
  film?: { seconds?: number | null; orientation?: string; shots?: number } | null
  out?: { megabytes?: number; duration?: number } | null
  usage?: { requests?: number; promptTokens?: number; completionTokens?: number; cachedTokens?: number; model?: string | null }
  cost?: { cost?: number | null; currency?: string; priced?: boolean }
  score?: Record<string, unknown>
}

interface TrendScore {
  hook: number | null
  clarity: number | null
  pacing: number | null
  consistency: number | null
  motion: number | null
  total: number | null
}

interface TrendEntry {
  at: string
  commit?: string
  id: string
  status: string
  minutes?: number
  toolCalls?: number
  checks?: Record<string, boolean> | null
  failedChecks?: string[]
  film?: { seconds: number | null; orientation: string | null; shots: number | null } | null
  delivered: boolean
  score?: TrendScore | null
  scoreModel?: string
  usage?: RunResult['usage'] | null
  cost?: RunResult['cost'] | null
  verdict: 'pass' | 'fail'
  reasons: string[]
}

interface BaselineEntry extends TrendScore {
  total: number
  model?: string | null
  at?: string
  commit?: string
}
type Baseline = Record<string, BaselineEntry>

const gitSha = (): string | undefined => {
  const git = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' })
  return git.status === 0 ? git.stdout.trim() : undefined
}

/** bench/run.ts 每跑完一条简报,就把结果写成 <ISO 时间戳>-<id>.json;文件名按时间排序,取该简报最新的一份 */
function newestResult(id: string): RunResult | null {
  if (!existsSync(resultsDir)) return null
  const files = readdirSync(resultsDir).filter((name) => name.endsWith(`-${id}.json`)).sort()
  if (files.length === 0) return null
  return JSON.parse(readFileSync(join(resultsDir, files.at(-1)!), 'utf8')) as RunResult
}

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/** 从 bench 结果里取五项分数与总分:读不出分数(评分失败)返回 null;单项弃权按 null 记,不算数也不算跌 */
function scoreOf(result: RunResult): TrendScore | null {
  const score = result.score
  if (!score || typeof score !== 'object' || typeof score.error === 'string') return null
  const dims = { hook: num(score.hook), clarity: num(score.clarity), pacing: num(score.pacing), consistency: num(score.consistency), motion: num(score.motion), total: num(score.total) }
  return dims.total === null && dims.hook === null && dims.clarity === null && dims.pacing === null && dims.consistency === null && dims.motion === null ? null : dims
}

function main(): void {
  try {
    process.loadEnvFile()
  } catch {
    // 没有 .env:用进程环境变量里的配置
  }
  const missing = ['MOTIONSHOT_LLM_KEY', 'MOTIONSHOT_LLM_REVIEW_MODEL'].filter((name) => !process.env[name]?.trim())
  if (missing.length > 0) throw new Error(`缺环境变量:${missing.join('、')}。导演要 MOTIONSHOT_LLM_KEY 与 MOTIONSHOT_LLM_MODEL,评分要 MOTIONSHOT_LLM_REVIEW_MODEL(必须与导演不同)。`)

  const asked = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
  const briefs = asked.length > 0 ? asked : NIGHTLY_BRIEFS
  const commit = gitSha()
  const baseline: Baseline = existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, 'utf8')) as Baseline) : {}
  let baselineTouched = false

  const entries: TrendEntry[] = []
  for (const id of briefs) {
    console.log(`\n=== ${id}`)
    const run = spawnSync('pnpm', ['bench', '--brief', id], { stdio: 'inherit' })
    const result = newestResult(id)
    const at = new Date().toISOString()
    const reasons: string[] = []
    if (run.status !== 0) reasons.push(`bench 进程失败(退出码 ${run.status})`)

    if (!result) {
      reasons.push('bench/results 里找不到这条简报的结果文件')
      entries.push({ at, ...(commit ? { commit } : {}), id, status: 'error', delivered: false, verdict: 'fail', reasons })
      continue
    }

    if (result.status !== 'done') reasons.push(`片子结局是 ${result.status},不是 done`)
    if (!result.out) reasons.push('没有交出成片')
    const score = scoreOf(result)
    if (!score) reasons.push(`评分读不出分数:${typeof result.score?.error === 'string' ? result.score.error : typeof result.score?.skipped === 'string' ? result.score.skipped : '结果里没有 score'}`)

    // 与基线比:只比读得出分数的项;弃权(null)不算跌,但要记一笔
    const base = baseline[id]
    if (base && score) {
      for (const dim of DIMS) {
        const now = score[dim]
        const was = num(base[dim])
        if (now === null) reasons.push(`弃权:${dim} 读不出分数`)
        else if (was !== null && was - now >= DROP_FAIL_PER_DIM) reasons.push(`退步:${dim} ${was} → ${now}`)
      }
      if (score.total !== null && base.total - score.total >= DROP_FAIL_TOTAL) reasons.push(`明显退步:总分 ${base.total} → ${score.total}`)
    } else if (!base && score && reasons.length === 0) {
      baseline[id] = { ...score, total: score.total ?? 0, model: typeof result.score?.model === 'string' ? result.score.model : null, at, ...(commit ? { commit } : {}) }
      baselineTouched = true
      console.log(`(还没有 ${id} 的基线:这一次的分数已记为基线,之后只随人手改 bench/trends.baseline.json 而变)`)
    }

    const failedChecks = Object.entries(result.checks ?? {}).filter(([, ok]) => !ok).map(([name]) => name)
    entries.push({
      at,
      ...(commit ? { commit } : {}),
      id,
      status: result.status ?? 'unknown',
      minutes: result.minutes,
      toolCalls: result.toolCalls,
      checks: result.checks ?? null,
      ...(failedChecks.length > 0 ? { failedChecks } : {}),
      film: result.film ? { seconds: result.film.seconds ?? null, orientation: result.film.orientation ?? null, shots: result.film.shots ?? null } : null,
      delivered: Boolean(result.out),
      score,
      ...(typeof result.score?.model === 'string' ? { scoreModel: result.score.model } : {}),
      usage: result.usage ?? null,
      cost: result.cost ?? null,
      verdict: reasons.length > 0 ? 'fail' : 'pass',
      reasons,
    })
  }

  // 先落盘再谈成败:失败的趋势也是趋势
  const trends: unknown[] = existsSync(trendsFile) ? (JSON.parse(readFileSync(trendsFile, 'utf8')) as unknown[]) : []
  trends.push(...entries)
  writeFileSync(trendsFile, `${JSON.stringify(trends, null, 2)}\n`)
  if (baselineTouched) writeFileSync(baselineFile, `${JSON.stringify(baseline, null, 2)}\n`)

  console.log(`\n=== 趋势已追加进 bench/trends.json(现有 ${trends.length} 条)`)
  for (const entry of entries) {
    const score = entry.score && entry.score.total !== null ? ` 总分 ${entry.score.total}/25` : ''
    console.log(`${entry.verdict === 'pass' ? '通过' : '失败'}  ${entry.id}${score}${entry.reasons.length > 0 ? `:${entry.reasons.join(';')}` : ''}`)
  }
  const failed = entries.filter((entry) => entry.verdict === 'fail')
  if (failed.length > 0) {
    console.error(`\n${failed.length}/${entries.length} 条简报未过:跑失败或 rubric 退步。趋势已记录;修好后重跑,基线不随差跑下滑。`)
    process.exit(1)
  }
}

try {
  main()
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}

// @motionshot/agent — 并行写镜头的委派工具:主对话把一批镜头页分给几个写手同时写。
import { shotLlmFromEnv } from '../providers.js'
import { modeOf, readScriptDoc } from '../script.js'
import { runShots } from '../shots.js'
import { done, fail, num, schema, type ToolDefinition } from './shared.js'

const SHOT_ID = /^[a-z0-9][a-z0-9-]*$/

export const shotTools: ToolDefinition[] = [
  {
    name: 'write_shots',
    description:
      '把一批镜头页分给几个写手同时写(缺省 3 个,每个写手独立一轮、只写自己分到的那几页、共享文件只读)。镜头页互不依赖,这是全片最花时间的一步:分镜表确认之后就用它,不要自己一页一页写。shots 不给就从执行文档(script.md / storyboard.md)读全部拍:编号就是镜头 id,文案驱动带这一拍的口播,画面驱动带画面与短标题字。写完你再排剪辑单、合成旁白、配乐与渲染。写手改不了共享文件(绘图库、字体、素材、旁白锚点表):开工前先把它们备好,缺什么写手会在收尾说明里点名。失败降级:某个写手出错不影响别的;收工时还不存在的页面会在 missing 里点名,你补写或用同一批 id 再跑一次。',
    parameters: schema(
      {
        shots: {
          type: 'array',
          description: '要写的镜头;不给就按执行文档的全部拍来写。每项给 id(小写字母、数字、连字符)、title(这一镜讲什么)、say(旁白或要点)、seconds(大约几秒)',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '镜头 id:与 shots/<id>.html、data-shot 对齐;没给就按顺序补 01、02…' },
              title: { type: 'string', description: '这一镜讲什么' },
              say: { type: 'string', description: '这一镜的旁白或要点' },
              seconds: { type: 'number', description: '预计秒数' },
            },
            required: ['title'],
          },
        },
        workers: num('几个写手同时写;缺省 3,封顶 8'),
      },
    ),
    async run(args, ctx) {
      const { workspace } = ctx
      const givenShots = Array.isArray(args.shots)
      const raw = givenShots ? (args.shots as unknown[]) : []
      const given = raw.map((item) => {
        const row = (item ?? {}) as Record<string, unknown>
        return {
          id: typeof row.id === 'string' ? row.id.trim() : '',
          title: typeof row.title === 'string' ? row.title.trim() : '',
          ...(typeof row.say === 'string' && row.say.trim() ? { say: row.say } : {}),
          ...(typeof row.seconds === 'number' && Number.isFinite(row.seconds) ? { seconds: row.seconds } : {}),
        }
      })
      let shots = given
      if (shots.length === 0) {
        if (givenShots) return fail('shots 至少给一个镜头')
        const mode = modeOf(workspace)
        const view = readScriptDoc(workspace, mode)
        if (!view.exists || view.doc.beats.length === 0) return fail(`shots 没给,而且还没有执行文档(${view.file}):先写文案 / 分镜表,或者传 shots`)
        shots = view.doc.beats.map((beat) => ({
          id: beat.id,
          title: beat.title || beat.id,
          ...(mode === 'script' ? (beat.fields.say ? { say: beat.fields.say } : {}) : { say: [beat.fields.screen, beat.fields.visual].filter(Boolean).join(' · ') }),
          ...(beat.seconds !== null && beat.seconds > 0 ? { seconds: beat.seconds } : {}),
        }))
      }
      if (shots.length === 0) return fail('shots 至少给一个镜头')
      if (shots.some((shot) => !shot.title)) return fail('每个镜头都要给 title:写手只知道这一镜讲什么')
      const bad = shots.filter((shot) => shot.id && !SHOT_ID.test(shot.id))
      if (bad.length > 0) return fail(`镜头 id 只能用小写字母、数字和连字符:${bad.map((shot) => shot.id).join('、')}`)
      // 写手可以用另一个模型:配了 MOTIONSHOT_LLM_SHOT_MODEL 就用它,没配还是导演这个
      const llm = shotLlmFromEnv() ?? ctx.llm
      if (!llm) return fail('没有可用的模型:这一批镜头没法并行写,你自己一页一页写')
      const result = await runShots({
        filmDir: workspace.home,
        shots,
        record: workspace.record,
        llm,
        capabilities: ctx.capabilities,
        references: ctx.references,
        ...(typeof args.workers === 'number' && args.workers >= 1 ? { workers: args.workers } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      return done({
        batchId: result.batchId,
        used: result.used,
        budget: result.budget,
        missing: result.missing,
        workers: result.workers.map((worker) => ({
          shots: worker.shots,
          status: worker.status,
          used: worker.used,
          ...(worker.text ? { text: worker.text.slice(0, 400) } : {}),
          ...(worker.error ? { error: worker.error } : {}),
        })),
        note:
          result.missing.length > 0
            ? `还有 ${result.missing.length} 个镜头没写出来:补写它们,或用同一批 id 再跑一次`
            : '写手都收工了:现在排剪辑单、合成旁白、配乐,然后渲染',
      })
    },
  },
]

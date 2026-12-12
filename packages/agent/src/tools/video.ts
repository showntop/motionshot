// 参考视频：模型协议收不了视频，要看画面就按时刻把帧贴回来。
import { READ_VIDEO_LIMIT, grabReferenceFrames, recordReferenceRead, referenceReadsUsed, referenceVideo } from '../reference.js'
import { done, fail, numbers, schema, type ToolDefinition } from './shared.js'

export const videoTools: ToolDefinition[] = [
  {
    name: 'read_video',
    readOnly: true,
    description:
      '看这部片子的参考视频在若干时刻的画面，把这些帧贴回来。时刻用秒，一次 1 到 4 个。一轮最多 6 次。图片参考已经在用户消息里，不要用这个工具去看图片。没有参考视频会说明。',
    parameters: schema(
      {
        ts: { type: 'array', items: { type: 'number' }, description: '时刻（秒），1 到 4 个' },
      },
      ['ts'],
    ),
    async run(args, ctx) {
      const ts = numbers(args, 'ts')
      if (ts.length < 1 || ts.length > 4) return fail('ts 给 1 到 4 个时刻（秒）')
      if (ts.some((t) => !Number.isFinite(t) || t < 0)) return fail('时刻要是不小于 0 的秒数')
      if (!referenceVideo(ctx.workspace.home)) return fail('这部片子没有参考视频。图片参考已经附在用户消息里，直接看那张图。')
      if (referenceReadsUsed(ctx.workspace.home) >= READ_VIDEO_LIMIT) {
        return fail(`这一轮 read_video 已经用了 ${READ_VIDEO_LIMIT} 次，不再取帧。用已经看过的画面往下做。`)
      }
      try {
        const frames = await grabReferenceFrames(ctx.workspace.home, ts, ctx.signal)
        const used = recordReferenceRead(ctx.workspace.home)
        return done({ at: ts, used, limit: READ_VIDEO_LIMIT }, frames)
      } catch (error) {
        return fail(error)
      }
    },
  },
]

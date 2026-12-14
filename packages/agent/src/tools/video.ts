// 用户附的视频:模型协议收不了视频,要看画面就按时刻把帧贴回来。
import { READ_VIDEO_LIMIT, grabVideoFrames, recordVideoRead, videoAttachment, videoReadsUsed } from '../materials.js'
import { done, fail, numbers, schema, str, type ToolDefinition } from './shared.js'

export const videoTools: ToolDefinition[] = [
  {
    name: 'read_video',
    readOnly: true,
    description:
      '看用户附的视频在若干时刻的画面,把这些帧贴回来。时刻用秒,一次 1 到 4 个;file 不给就看最近附的那条。一轮最多 6 次。图片附件已经在用户消息里(缩图),不要用这个工具去看图片;有哪些附件用 list_materials。',
    parameters: schema(
      {
        ts: { type: 'array', items: { type: 'number' }, description: '时刻(秒),1 到 4 个' },
        file: str('视频附件的路径,如 assets/spot.mp4;可空'),
      },
      ['ts'],
    ),
    async run(args, ctx) {
      const ts = numbers(args, 'ts')
      if (ts.length < 1 || ts.length > 4) return fail('ts 给 1 到 4 个时刻(秒)')
      if (ts.some((t) => !Number.isFinite(t) || t < 0)) return fail('时刻要是不小于 0 的秒数')
      const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined
      const item = videoAttachment(ctx.workspace, file)
      if (!item) {
        return fail(file ? `清单里没有视频附件 ${file}:用 list_materials 看有哪些附件。` : '这部片子没有视频附件。图片附件已经在用户消息里,直接看那张图。')
      }
      if (videoReadsUsed(ctx.workspace) >= READ_VIDEO_LIMIT) {
        return fail(`这一轮 read_video 已经用了 ${READ_VIDEO_LIMIT} 次,不再取帧。用已经看过的画面往下做。`)
      }
      try {
        const frames = await grabVideoFrames(ctx.workspace, item, ts, ctx.signal)
        // 取帧成功才计次:坏文件不该白扣一次
        const used = recordVideoRead(ctx.workspace)
        return done({ file: item.file, at: ts, used, limit: READ_VIDEO_LIMIT }, frames)
      } catch (error) {
        return fail(error)
      }
    },
  },
]

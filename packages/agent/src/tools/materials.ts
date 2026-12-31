// @motionshot/agent — 用户附件的两个工具:看清单/取视频帧、定用途。
// 用途由模型在真正决定的那一刻写;没写就是 undecided,检查、批准摘要与交付说明都会把它报出来。
import { READ_VIDEO_LIMIT, grabVideoFrames, materialsReport, readMaterials, recordVideoRead, usageLabel, videoAttachment, videoReadsUsed, writeMaterials, type DecidedBy, type MaterialUsage } from '../materials.js'
import { done, fail, numbers, schema, str, text, type ToolDefinition } from './shared.js'

export const materialTools: ToolDefinition[] = [
  {
    name: 'list_materials',
    readOnly: true,
    description:
      '看用户附件清单或按时刻取视频附件帧(只读):' +
      '不传参列全部附件的路径、原始文件名、尺寸或时长、用途(未定/素材/参考)及入片情况;' +
      `传 ts(1 到 4 个时刻秒,可选 file,不给取最近附的视频)按时刻取视频帧贴回来(一轮最多 ${READ_VIDEO_LIMIT} 次;图片附件已在用户消息缩图里,不用这个取)。`,
    parameters: schema({
      file: str('视频附件路径,如 assets/spot.mp4;传 ts 时可空(缺省取最近一条视频)'),
      ts: { type: 'array', items: { type: 'number' }, description: '取视频帧的时刻(秒),1 到 4 个;不传则列附件清单' },
    }),
    async run(args, ctx) {
      if (args.ts !== undefined && args.ts !== null) {
        const ts = numbers(args, 'ts')
        if (ts.length < 1 || ts.length > 4) return fail('ts 给 1 到 4 个时刻(秒)')
        if (ts.some((t) => !Number.isFinite(t) || t < 0)) return fail('时刻要是不小于 0 的秒数')
        const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined
        const item = videoAttachment(ctx.workspace, file)
        if (!item) {
          return fail(file ? `清单里没有视频附件 ${file}:不传参数调 list_materials 看有哪些附件。` : '这部片子没有视频附件。图片附件已经在用户消息里,直接看那张图。')
        }
        if (videoReadsUsed(ctx.workspace) >= READ_VIDEO_LIMIT) {
          return fail(`这一轮视频取帧已经用了 ${READ_VIDEO_LIMIT} 次,不再取帧。用已经看过的画面往下做。`)
        }
        try {
          const frames = await grabVideoFrames(ctx.workspace, item, ts, ctx.signal)
          // 取帧成功才计次:坏文件不该白扣一次
          const used = recordVideoRead(ctx.workspace)
          return done({ file: item.file, at: ts, used, limit: READ_VIDEO_LIMIT }, frames)
        } catch (error) {
          return fail(error)
        }
      }
      if (typeof args.file === 'string' && args.file.trim()) {
        return fail('只传了 file 没传 ts:看视频帧需要 ts(1 到 4 个时刻秒),列附件清单请不传参数', undefined, { code: 'invalid_args' })
      }
      const report = materialsReport(ctx.workspace)
      if (report.items.length === 0) return done({ items: [], total: 0, note: '这部片子还没有用户附件。' })
      const open = report.errors.length + report.warnings.length
      return done({
        total: report.items.length,
        items: report.items.map((item) => ({
          file: item.file,
          name: item.name,
          kind: item.kind,
          ...(item.width && item.height ? { width: item.width, height: item.height } : {}),
          ...(item.duration ? { duration: item.duration } : {}),
          usage: item.usage,
          ...(item.decidedBy ? { decidedBy: item.decidedBy } : {}),
          ...(item.reason ? { reason: item.reason } : {}),
          used: item.used,
          ...(item.usedInClips.length > 0 ? { usedInClips: item.usedInClips } : {}),
          ...(item.usedInPages.length > 0 ? { usedInPages: item.usedInPages } : {}),
        })),
        ...(report.errors.length > 0 ? { errors: report.errors.map((issue) => issue.message) } : {}),
        ...(report.warnings.length > 0 ? { warnings: report.warnings.map((issue) => issue.message) } : {}),
        ...(open > 0 ? { note: `有 ${open} 个附件要处理:没定用途的用 set_material_usage 定;声明要用却没进片的,要么用上要么改成参考并写原因。` } : {}),
      })
    },
  },
  {
    name: 'set_material_usage',
    description:
      '给一个用户附件定用途:material=当素材进片,reference=只当参考、不进片。真正决定用它或不用它的那一刻就写,不要等到交付;决定不用、要拿别的东西顶上时,先定成 reference 并写清原因,再继续做。' +
      '用户明确说过怎么用的,decidedBy 传 user;托管替用户决定的传 auto;自己判断的传 model(缺省)。定成 reference 必须写原因。',
    parameters: schema(
      {
        file: str('附件路径,来自 list_materials,如 assets/visor-closeup.png'),
        usage: str('material 或 reference', { enum: ['material', 'reference'] }),
        reason: str('为什么这么定;reference 必填'),
        decidedBy: str('model / user / auto;缺省 model', { enum: ['model', 'user', 'auto'] }),
      },
      ['file', 'usage'],
    ),
    async run(args, ctx) {
      const { workspace } = ctx
      const file = text(args, 'file').trim()
      const usage = text(args, 'usage') as MaterialUsage
      const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
      const decidedBy = (typeof args.decidedBy === 'string' ? args.decidedBy : 'model') as Exclude<DecidedBy, null>
      if (usage !== 'material' && usage !== 'reference') return fail('usage 只能是 material 或 reference')
      if (usage === 'reference' && !reason) return fail('定成 reference 要写一句原因:为什么这个附件不进片。')
      const manifest = readMaterials(workspace)
      const item = manifest.items.find((entry) => entry.file === file)
      if (!item) return fail(`清单里没有 ${file}:先用 list_materials 看有哪些附件。`, undefined, { code: 'not_found' })
      item.usage = usage
      item.decidedBy = decidedBy
      item.reason = reason || null
      writeMaterials(workspace, manifest)
      workspace.appendDecision({ category: 'agent', subject: '附件用途', choice: `${file} → ${usageLabel(usage)}`, ...(reason ? { reason } : {}), ...(decidedBy === 'auto' ? { auto: true } : {}) })
      const report = materialsReport(workspace)
      const row = report.items.find((entry) => entry.file === file)
      return done({
        file,
        usage,
        decidedBy,
        ...(reason ? { reason } : {}),
        used: row?.used ?? false,
        ...(usage === 'material' && row && !row.used ? { note: '已定成素材,但它还没被任何片段或页面引用:要么用上,要么改回 reference 并写原因。' } : {}),
      })
    },
  },
]

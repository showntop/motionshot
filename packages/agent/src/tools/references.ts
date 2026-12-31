// @motionshot/agent — 参考工具:检索清单与读取知识(文档)与范例(可读工程)。
// 参考没有强制力:不读也能出片。这里只管"能不能看到、能不能读到",不管"必须读"。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readReference } from '@motionshot/guides'
import { MAX_REFERENCE_CHARS, buildReferences, done, fail, num, schema, str, type ToolDefinition } from './shared.js'

export const referenceTools: ToolDefinition[] = [
  {
    name: 'read_reference',
    readOnly: true,
    description:
      '检索或读取参考(方法指南、风格、范例讲解、范例源码):' +
      '不传 ref 时列出参考清单(传 query 按 id/标题/描述/标签匹配,都不传只列常驻清单);' +
      '传 ref 时读该参考全文(范例源码不给 file 列文件,给了 file 读那一个)。范例只学思路与技术,不抄故事、镜头、道具与时间。',
    parameters: schema({
      ref: str('参考 id;给了就读全文,不给则按 query 检索清单'),
      query: str('检索关键词(不给 ref 时用),如 "讲解" / "Developer tools";都不给只列常驻'),
      file: str('范例里的相对路径(需与 ref 一起用)'),
      maxChars: num('最多读多少字符(需与 ref 一起用)'),
    }),
    async run(args, ctx) {
      const id = typeof args.ref === 'string' ? args.ref.trim() : ''
      if (!id) {
        if (typeof args.file === 'string' && args.file.trim()) {
          return fail('传 file 读范例文件时需要同时给 ref(参考 id)', undefined, { code: 'invalid_args' })
        }
        const refs = buildReferences(ctx, typeof args.query === 'string' ? args.query : '')
        return done({
          references: refs.map(({ id: refId, kind, title, description, source, tags, requires }) => ({
            id: refId,
            kind,
            title,
            description,
            source,
            ...(tags?.length ? { tags } : {}),
            ...(requires ? { requires } : {}),
          })),
        })
      }
      const refs = buildReferences(ctx, id)
      const target = refs.find((item) => item.id === id)
      if (!target) return fail(`没有这份参考:${id}(不传 ref 调 read_reference 查看)`)
      // 范例不设门禁:先写策划再读范例是建议,不是硬规则——顺序强制对已经想清楚的模型是净损失。
      // 只在还没写策划时提一句,读不读由它自己判断。
      const early = target.requires === 'treatment' && !existsSync(join(ctx.workspace.home, 'treatment.md'))
      const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined
      const maxChars = typeof args.maxChars === 'number' && args.maxChars > 0 ? args.maxChars : MAX_REFERENCE_CHARS
      let read
      try {
        read = readReference(refs, id, file, maxChars)
      } catch (error) {
        return fail(error)
      }
      // 留痕:哪份参考真的被读过,是以后判断"知识有没有用"的依据
      ctx.workspace.appendDecision({ category: 'agent', subject: '读参考', choice: file ? `${id} ${file}` : id })
      const notes = [read.note, read.truncated ? '内容已截断,可用 maxChars 读更多。' : '', early ? '这一部还没写策划(treatment.md):范例是给你对照思路的,不是照抄的起点,先把自己的想法写下来再对着看。' : ''].filter(Boolean)
      // file 要回显:正文被换出时,取回地址得知道当初读的是范例里的哪一个文件
      return done({ ...read, ...(file ? { file } : {}), ...(notes.length > 0 ? { note: notes.join(' ') } : {}) })
    },
  },
]

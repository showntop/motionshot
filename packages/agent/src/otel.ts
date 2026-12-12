// @motionshot/agent — OTel GenAI 形状的执行 span:invoke_agent / chat / execute_tool。
// 只写结构化属性与计数;提示、回复、回执正文默认不进 span——正文留在对话分片,span 里只给引用。
// 语义约定仍在 Development(没有 tag 发布):属性名跟着 gen_ai.* 走,版本钉在 SPAN_SCHEMA 里。
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { STATE_DIR } from '@motionshot/protocol'

export const SPAN_SCHEMA = 'opentelemetry-genai-1.37.0'
export const SPAN_FILE = `${STATE_DIR}/spans.jsonl`
/** span 的文件名:正在写的那份与它的归档(spans.<n>.jsonl);保留策略按它认 span 文件 */
export const isSpanFile = (name: string): boolean => /^spans(\.\d+)?\.jsonl$/.test(name)
/** 超过这个大小就归档成 spans.1.jsonl;归档什么时候删由保留策略说了算(见 retention.ts) */
const MAX_BYTES = 20 * 1024 * 1024

export type SpanAttributes = Record<string, unknown>

export interface SpanHandle {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  startedAt: number
  attributes: SpanAttributes
}

export interface SpanRecord {
  schema: string
  trace_id: string
  span_id: string
  parent_span_id?: string
  name: string
  start_time: string
  end_time: string
  duration_ms: number
  status: { code: 'OK' | 'ERROR'; message?: string }
  attributes: SpanAttributes
}

export class SpanLog {
  private readonly file: string

  constructor(readonly home: string) {
    this.file = join(home, SPAN_FILE)
  }

  /** 一轮一个 trace:同一轮里的 span 共享 trace_id */
  trace(): string {
    return randomBytes(16).toString('hex')
  }

  begin(traceId: string, name: string, attributes: SpanAttributes = {}, parentSpanId?: string): SpanHandle {
    return { traceId, spanId: randomBytes(8).toString('hex'), ...(parentSpanId ? { parentSpanId } : {}), name, startedAt: Date.now(), attributes }
  }

  /** 写不进去不影响这一轮:span 是排障用的,不能成为新的失败点 */
  end(handle: SpanHandle, attributes: SpanAttributes = {}, error?: string): void {
    const record: SpanRecord = {
      schema: SPAN_SCHEMA,
      trace_id: handle.traceId,
      span_id: handle.spanId,
      ...(handle.parentSpanId ? { parent_span_id: handle.parentSpanId } : {}),
      name: handle.name,
      start_time: new Date(handle.startedAt).toISOString(),
      end_time: new Date().toISOString(),
      duration_ms: Date.now() - handle.startedAt,
      status: error ? { code: 'ERROR', message: error } : { code: 'OK' },
      attributes: { ...handle.attributes, ...attributes },
    }
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      if (existsSync(this.file) && statSync(this.file).size > MAX_BYTES) renameSync(this.file, join(dirname(this.file), 'spans.1.jsonl'))
      appendFileSync(this.file, `${JSON.stringify(record)}\n`)
    } catch {
      // 写不进去就算了
    }
  }
}

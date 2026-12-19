import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FilmDoc } from '@motionshot/protocol'
import { writeFilm } from '@motionshot/protocol'
import { filmRecord, libraryStore, openDatabase, openSqlite } from '@motionshot/store'
import { CONTEXT_BUDGET_TOKENS, DEFAULT_CHARS_PER_TOKEN, TOOL_RESULT_LIMIT_TOKENS, addMemory, calibrateCharsPerToken, contextView, contextViewWithStats, currentCharsPerToken, memoryBrief, messageChars, projectForModel, readMemory, readVoiceIndex, rememberVoice, stateIndex, stripStateMessages, type FoldState } from './context.js'
import { FilmWorkspace } from './film-workspace.js'
import type { LLMMessage } from './llm.js'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function workspace(): FilmWorkspace {
  const dir = mkdtempSync(join(tmpdir(), 'motionshot-context-'))
  dirs.push(dir)
  // 片子在库里的记录:门禁、手改、决策审计与审查轮次都在这里(内存库,不落盘)
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const ws = library.createWorkspace({ slug: 'test' })
  const film = library.createFilm({ workspaceId: ws.id, slug: 'film' })
  const filmWorkspace = new FilmWorkspace(dir, filmRecord(database.driver, film.id))
  filmWorkspace.ensureFilm()
  return filmWorkspace
}

const page = (id: string): FilmDoc['tracks'][number]['clips'][number] => ({
  id,
  kind: 'page',
  src: `shots/${id}.html`,
  at: 0,
  start: 0,
  end: 4,
  shot: id,
  overrides: [],
  extra: {},
})

describe('短记忆', () => {
  it('追加术语、风格锚、手法和承诺;读得回', () => {
    const film = workspace()
    expect(addMemory(film, { kind: 'term', text: '产品名用 Motionshot' })).toMatchObject({ id: 'm1', total: 1 })
    expect(addMemory(film, { kind: 'technique', text: '字符落位成地平线', part: 'p-01' })).toMatchObject({ id: 'm2' })
    expect(addMemory(film, { kind: 'promise', text: '结尾回扣开场的三个数字' })).toMatchObject({ id: 'm3', status: 'open' })
    expect(addMemory(film, { kind: 'style', text: '暗色底、一束焦点光,全片沿用' })).toMatchObject({ id: 'm4' })
    expect(readMemory(film).entries.map((entry) => entry.text)).toEqual(['产品名用 Motionshot', '字符落位成地平线', '结尾回扣开场的三个数字', '暗色底、一束焦点光,全片沿用'])
    expect(readMemory(film, { kind: 'style' }).entries.map((entry) => entry.kind)).toEqual(['style'])
  })

  it('类型只能是那四个;一句话超过 80 字拒绝;已有术语不能改措辞', () => {
    const film = workspace()
    expect(addMemory(film, { kind: 'mood', text: '底色用黑' })).toEqual({ error: expect.stringContaining('term、style、technique、promise') })
    expect(addMemory(film, { kind: 'term', text: '名'.repeat(81) })).toEqual({ error: expect.stringContaining('80') })
    addMemory(film, { kind: 'term', text: '产品名用 Motionshot' })
    expect(addMemory(film, { id: 'm1', kind: 'term', text: '改叫别的' })).toEqual({ error: expect.stringContaining('另写一条') })
    expect(readMemory(film).entries[0]!.text).toBe('产品名用 Motionshot')
  })

  it('承诺可以标成已兑现;要改说法就另写一条并指向旧的', () => {
    const film = workspace()
    addMemory(film, { kind: 'promise', text: '结尾回扣开场的三个数字' })
    expect(addMemory(film, { id: 'm1', status: 'kept' })).toMatchObject({ id: 'm1', status: 'kept', updated: true })
    expect(addMemory(film, { kind: 'term', text: '产品名用 Motionshot' })).toMatchObject({ id: 'm2' })
    expect(addMemory(film, { kind: 'term', text: '产品名保持 Motionshot,不要写成开源视频', supersedes: 'm2' })).toMatchObject({ id: 'm3', supersedes: 'm2' })
    expect(addMemory(film, { kind: 'term', text: '没有这一条', supersedes: 'm9' })).toEqual({ error: expect.stringContaining('m9') })
  })
})

describe('开工摘要', () => {
  it('什么都没有时是空的', () => {
    expect(memoryBrief(workspace())).toBe('')
  })

  it('拼上记忆、事实条数、镜数和画面引擎;已兑现的承诺不出现', () => {
    const film = workspace()
    addMemory(film, { kind: 'term', text: '产品名用 Motionshot' })
    addMemory(film, { kind: 'style', text: '暗色底、一束焦点光,全片沿用' })
    addMemory(film, { kind: 'technique', text: '字符落位成地平线' })
    addMemory(film, { kind: 'promise', text: '结尾回扣开场的三个数字' })
    addMemory(film, { kind: 'promise', text: '片头先出标题' })
    addMemory(film, { id: 'm5', status: 'kept' })
    film.writeJson('research.json', { entries: [{ id: 'r1', status: 'unsourced' }, { id: 'r2', status: 'sourced' }] })
    writeFilm(film.home, {
      width: 1280,
      height: 720,
      lang: 'zh',
      css: '',
      tracks: [{ clips: [page('one'), page('two')] }, { id: 'sound', clips: [] }],
    })
    mkdirSync(join(film.home, 'assets'), { recursive: true })
    writeFileSync(join(film.home, 'assets/engine.js'), 'export const ink = "#111"\n')
    const brief = memoryBrief(film)
    expect(brief).toContain('产品名用 Motionshot')
    expect(brief).toContain('风格锚:暗色底、一束焦点光,全片沿用')
    expect(brief).toContain('字符落位成地平线')
    expect(brief).toContain('结尾回扣开场的三个数字')
    expect(brief).not.toContain('片头先出标题')
    expect(brief).toContain('2 条')
    expect(brief).toContain('1 条没来源')
    expect(brief).toContain('2 镜')
    expect(brief).toContain('assets/engine.js')
  })
})

describe('回执进对话前缩短', () => {
  it('get_workspace 不带整份剪辑单', () => {
    const film: FilmDoc = {
      width: 1280,
      height: 720,
      lang: 'zh',
      css: '',
      tracks: [{ clips: [page('one')] }],
    }
    const projected = projectForModel('get_workspace', { ok: true, film, issues: [{ message: '缺页面' }], files: ['a', 'b'], credits: [{ source: 'x' }], capabilities: { voice: false } }, ['/tmp/ignored.png'])
    expect(projected.content).not.toContain('"tracks"')
    expect(JSON.parse(projected.content)).toMatchObject({
      ok: true,
      film: { clips: 1, seconds: 4, issues: 1 },
      fileCount: 2,
      creditCount: 1,
      capabilities: { voice: false },
    })
    expect(projected.images).toEqual([])
  })

  it('review_film 只留问题、联系表路径,图片不回到做片的对话', () => {
    const projected = projectForModel(
      'review_film',
      {
        ok: true,
        report: { duration: 12, loudness: -14, findings: [{ level: 'warning', message: '第 2 镜静止过久' }] },
        critique: { verdict: 'fix', summary: '标题太小', issues: [{ level: 'blocker', message: '标题太小' }] },
        sheet: '.state/stills/review-1.png',
        rounds: 1,
        maxRounds: 2,
      },
      ['/tmp/review-1.png'],
    )
    const body = JSON.parse(projected.content) as Record<string, unknown>
    expect(body.sheet).toBe('.state/stills/review-1.png')
    expect(body.findings).toEqual([{ level: 'warning', message: '第 2 镜静止过久' }])
    expect(body.critique).toMatchObject({ verdict: 'fix', summary: '标题太小' })
    expect(projected.content).not.toContain('"report"')
    expect(projected.images).toEqual([])
  })

  it('review_film 失败时保留 error 等字段,不拼联系表提示', () => {
    const projected = projectForModel('review_film', { ok: false, code: 'tool_error', error: '成片不存在:main.mp4(先 render_film)' }, [])
    const body = JSON.parse(projected.content) as Record<string, unknown>
    expect(body).toMatchObject({ ok: false, code: 'tool_error', error: '成片不存在:main.mp4(先 render_film)' })
    expect(String(body.note ?? '')).not.toContain('联系表')
  })

  it('review_film 的结论按严重程度排:音轨结论与 error 不被黑帧、静止挤掉', () => {
    // 真实片子:92 条里前 20 条全是黑帧与静止,音轨和谐(人声/配乐/音效)排在后面,按生成顺序截断就全丢了
    const findings = [
      ...Array.from({ length: 40 }, (_, index) => ({ level: 'warning', message: `${index}.00–${index + 1}.00s 是黑帧` })),
      ...Array.from({ length: 30 }, (_, index) => ({ level: 'warning', message: `${index}.00–${index + 1}.00s 画面静止超过 3 秒` })),
      { level: 'info', message: '时长 300.00s' },
      { level: 'warning', message: '音效 fx-c1 裸露' },
      { level: 'error', message: '配乐盖过旁白' },
    ]
    const projected = projectForModel(
      'review_film',
      {
        ok: true,
        report: { duration: 300, loudness: -14.3, findings },
        tracks: { voice: -23.4, music: -24.9, voiceOverMusic: 1.5, voiceOverMusicInSpeech: 11.7 },
        sheet: '.state/stills/review-2.png',
        rounds: 2,
        maxRounds: 2,
      },
      [],
    )
    const body = JSON.parse(projected.content) as { findings: Array<{ level: string; message: string }>; tracks: Record<string, number>; findingCounts: Record<string, number>; omitted: number }
    // 音轨数字单独带上,不参与截断
    expect(body.tracks).toEqual({ voice: -23.4, music: -24.9, voiceOverMusic: 1.5, voiceOverMusicInSpeech: 11.7 })
    // error 排在最前,音效这类声音结论也排进前 20
    expect(body.findings[0]).toEqual({ level: 'error', message: '配乐盖过旁白' })
    expect(body.findings.some((finding) => finding.message === '音效 fx-c1 裸露')).toBe(true)
    expect(body.findingCounts).toEqual({ error: 1, warning: 71, info: 1 })
    // 没列完要说清楚还有多少、怎么取回
    expect(body.omitted).toBeGreaterThan(0)
  })

  it('可重取的只读结果超限:换出成结构化预览 + 能照抄的重调地址,不是把 JSON 截断', () => {
    const limit = Math.round(TOOL_RESULT_LIMIT_TOKENS * DEFAULT_CHARS_PER_TOKEN)
    const code = `${'// 填充\n'.repeat(Math.ceil(limit / 4))}function drawGrid() {}\nclass Stage {}`
    const projected = projectForModel('read_file', { ok: true, file: 'assets/scenes.js', offset: 0, chars: code.length, total: code.length + 5_000, truncated: true, nextOffset: code.length, text: code }, [])
    const body = JSON.parse(projected.content) as Record<string, unknown>
    expect(body).toMatchObject({ ok: true, swapped: true, file: 'assets/scenes.js', offset: 0, chars: code.length, total: code.length + 5_000, truncated: true })
    // 结构化字段一个不少:路径、偏移、总长都在,模型才知道自己拿到了什么
    expect(body.truncated).toBe(true)
    expect(String(body.preview).length).toBe(4_000)
    expect(body.lines).toBe(code.split('\n').length)
    expect(body.symbols).toEqual(expect.arrayContaining(['drawGrid', 'Stage']))
    // 正文不再整段进对话
    expect(projected.content).not.toContain(code)
    // 重调地址要能照抄:从这次读到的末尾接着读,而不是从头再读一遍
    expect(String(body.note)).toContain(`read_file(file="assets/scenes.js", offset=${code.length})`)
  })

  it('读到末尾的结果换出时:不谎称还能接着读', () => {
    const limit = Math.round(TOOL_RESULT_LIMIT_TOKENS * DEFAULT_CHARS_PER_TOKEN)
    const text = 'x'.repeat(limit + 1_000)
    const projected = projectForModel('read_file', { ok: true, file: 'assets/big.js', offset: 0, chars: text.length, total: text.length, truncated: false, text }, [])
    const body = JSON.parse(projected.content) as Record<string, unknown>
    expect(body.swapped).toBe(true)
    expect(String(body.note)).toContain('已经读到末尾')
    expect(String(body.note)).not.toContain('offset=')
  })

  it('list_files 与 read_reference 超限:同样换出,重调地址带原来的过滤条件', () => {
    const limit = Math.round(TOOL_RESULT_LIMIT_TOKENS * DEFAULT_CHARS_PER_TOKEN)
    const files = Array.from({ length: limit }, (_, index) => `assets/generated/file-${String(index).padStart(6, '0')}.png`)
    const listed = JSON.parse(projectForModel('list_files', { ok: true, files, total: files.length, truncated: false, path: 'assets/', query: 'generated' }, []).content) as Record<string, unknown>
    expect(listed).toMatchObject({ swapped: true, fileCount: files.length, path: 'assets/', query: 'generated' })
    expect((listed.preview as string[]).length).toBe(60)
    expect(String(listed.note)).toContain('path="assets/"')
    expect(String(listed.note)).toContain('query="generated"')

    const doc = 'y'.repeat(limit + 1_000)
    const reference = JSON.parse(projectForModel('read_reference', { ok: true, id: 'case-demo', kind: 'case', file: 'index.html', text: doc }, []).content) as Record<string, unknown>
    expect(reference).toMatchObject({ swapped: true, id: 'case-demo', kind: 'case', file: 'index.html', totalChars: doc.length })
    expect(String(reference.note)).toContain('read_reference(ref="case-demo", file="index.html"')
  })

  it('有副作用的生成结果不换出:重调要花钱,只截断留开头', () => {
    const limit = Math.round(TOOL_RESULT_LIMIT_TOKENS * DEFAULT_CHARS_PER_TOKEN)
    const projected = projectForModel('generate_voice', { ok: true, ref: 'assets/a.mp3', duration: 4.5, note: 'x'.repeat(limit) }, [])
    const body = JSON.parse(projected.content) as Record<string, unknown>
    expect(body.swapped).toBeUndefined()
    expect(body).toMatchObject({ ok: true, truncated: true, totalChars: expect.any(Number) })
  })

  it('没登记的工具超过上限:截断保留开头并说明总长,不是整条丢掉', () => {
    const limit = Math.round(TOOL_RESULT_LIMIT_TOKENS * DEFAULT_CHARS_PER_TOKEN)
    const projected = projectForModel('render_stills', { ok: true, note: 'x'.repeat(limit + 20_000) }, ['/tmp/frame.png'])
    const body = JSON.parse(projected.content) as Record<string, unknown>
    expect(body).toMatchObject({ ok: true, truncated: true, totalChars: expect.any(Number), note: expect.stringContaining('recall') })
    expect(String(body.head).length).toBeGreaterThan(10_000)
    expect(projected.content.length).toBeLessThanOrEqual(limit + 500)
    expect(projected.images).toEqual(['/tmp/frame.png'])
  })
})

describe('发给模型的上下文', () => {
  it('状态索引贴在对话末尾,首条用户消息原样不动', () => {
    const film = workspace()
    addMemory(film, { kind: 'term', text: '产品名用 Motionshot' })
    const messages: LLMMessage[] = [{ role: 'user', content: '做第二段' }]
    const view = contextView(messages, film)
    expect(messages[0]!.content).toBe('做第二段')
    expect(view[0]!.content).toBe('做第二段')
    const last = view.at(-1)!
    expect(last.role).toBe('user')
    expect(String(last.content)).toContain('【当前状态】')
    expect(String(last.content)).toContain('产品名用 Motionshot')
  })

  it('超过预算时:首条用户消息留着,更早的回执折叠成摘要,最近的工作集完整,参数不被改写成 {}', () => {
    const film = workspace()
    const fat = 'x'.repeat(20_000)
    const budget = Math.round(CONTEXT_BUDGET_TOKENS * DEFAULT_CHARS_PER_TOKEN)
    const messages: LLMMessage[] = [{ role: 'user', content: '做片' }]
    for (let index = 0; index < 40; index++) {
      const id = `call-${index}`
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ file: `assets/${index}.js`, content: fat }) } }] })
      messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify({ ok: true, file: `assets/${index}.js`, total: fat.length, text: fat }) })
    }
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'last', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ file: 'shots/one.html', content: '新的一页' }) } }] })
    messages.push({ role: 'tool', tool_call_id: 'last', content: JSON.stringify({ ok: true, file: 'shots/one.html' }) })
    expect(messageChars(messages)).toBeGreaterThan(budget)

    const view = contextView(messages, film)
    expect(messageChars(view)).toBeLessThanOrEqual(budget)
    // 目标永远在:压缩不许把首条用户消息裁掉
    expect(view[0]).toMatchObject({ role: 'user', content: '做片' })
    // 最近的工作集完整
    expect(JSON.stringify(view)).toContain('新的一页')
    // 更早的回执折叠成摘要,原文不再整段出现
    const folded = view.filter((message) => message.role === 'tool' && String(message.content).includes('"folded":true'))
    expect(folded.length).toBeGreaterThan(0)
    for (const message of folded) expect(String(message.content)).not.toContain(fat)
    // 参数保持合法形状:不能出现空对象,那会教模型发空参数
    const calls = view.flatMap((message) => message.tool_calls ?? [])
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.some((call) => call.function.arguments === '{}')).toBe(false)
    // 工具调用与结果成对:没有结果的调用被摘掉,没有调用的结果被丢掉
    const called = new Set(calls.map((call) => call.id))
    const answered = new Set(view.flatMap((message) => (message.role === 'tool' && message.tool_call_id ? [message.tool_call_id] : [])))
    for (const id of called) expect(answered.has(id)).toBe(true)
    for (const id of answered) expect(called.has(id)).toBe(true)
  })

  it('折叠边界按批推进:两步之间前缀逐字节不变,网关的前缀缓存才命中', () => {
    const film = workspace()
    const fat = 'x'.repeat(20_000)
    const messages: LLMMessage[] = [{ role: 'user', content: '做片' }]
    const pushStep = (index: number): void => {
      const id = `call-${index}`
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ file: `assets/${index}.js` }) } }] })
      messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify({ ok: true, file: `assets/${index}.js`, total: fat.length, text: fat }) })
    }
    for (let index = 0; index < 40; index++) pushStep(index)

    const state: FoldState = {}
    const first = contextViewWithStats(messages, film, () => undefined, 0, state)
    expect(first.stats.folded).toBeGreaterThan(0)
    expect(first.stats.dropped).toBe(0)
    const boundary = state.boundary
    expect(boundary).toBeGreaterThan(0)

    // 再走一步:自然边界会前移一格,但没攒够一批,边界不该动——前缀变了缓存就从那一处起全部重算
    pushStep(40)
    const second = contextViewWithStats(messages, film, () => undefined, 0, state)
    expect(state.boundary).toBe(boundary)
    expect(second.stats.folded).toBe(first.stats.folded)
    const head = (view: LLMMessage[]): string => JSON.stringify(view.slice(0, boundary!))
    expect(head(second.messages)).toBe(head(first.messages))
  })

  it('折叠占位符带 trace 序号:模型照着它就能把原文取回来', () => {
    const film = workspace()
    const fat = 'x'.repeat(20_000)
    const messages: LLMMessage[] = [{ role: 'user', content: '做片' }]
    for (let index = 0; index < 40; index++) {
      const id = `call-${index}`
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ file: `assets/${index}.js` }) } }] })
      messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify({ ok: true, file: `assets/${index}.js`, total: fat.length, text: fat }) })
    }
    const view = contextView(messages, film, (id) => (id === 'call-0' ? 42 : undefined))
    const folded = view.filter((message) => message.role === 'tool' && String(message.content).includes('"folded":true'))
    const first = JSON.parse(String(folded[0]!.content)) as Record<string, unknown>
    expect(first.seq).toBe(42)
    // 地址要说成人能照抄的样子:recall(seq=42)
    expect(String(first.note)).toContain('recall(seq=42)')
    // 给不出序号的占位符不编一个:退回按工具名取
    const second = JSON.parse(String(folded[1]!.content)) as Record<string, unknown>
    expect(second.seq).toBeUndefined()
    expect(String(second.note)).toContain('按工具名')
  })

  it('折叠摘要带正文开头与结构骨架:模型知道自己读过什么,才判断得出值不值得重读', () => {
    const film = workspace()
    const code = `${'// 填充\n'.repeat(4_000)}function drawGrid() {}\nclass Stage {}\nconst palette = {}\n.stage { color: red }\n<div id="title" data-shot="s1">`
    const messages: LLMMessage[] = [{ role: 'user', content: '做片' }]
    for (let index = 0; index < 40; index++) {
      const id = `call-${index}`
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ file: `assets/${index}.js` }) } }] })
      messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify({ ok: true, file: `assets/${index}.js`, total: code.length, text: code }) })
    }
    const view = contextView(messages, film)
    const folded = view.filter((message) => message.role === 'tool' && String(message.content).includes('"folded":true'))
    expect(folded.length).toBeGreaterThan(0)
    const first = JSON.parse(String(folded[0]!.content)) as Record<string, unknown>
    // 合法 JSON 也留开头:以前只有解析失败才留,模型知道自己读过这个文件却不知道里面有什么
    expect(typeof first.head).toBe('string')
    expect(String(first.head).length).toBeGreaterThan(100)
    // read_file 的骨架:行数与符号名,正文在对话分片
    expect(first.lines).toBe(code.split('\n').length)
    expect(first.symbols).toEqual(expect.arrayContaining(['drawGrid', 'Stage', 'palette', '.stage', '#title', 'data-shot=s1']))
    expect(String(first.note)).toContain('recall')
  })

  it('切点落在步边界:一步里的调用与回执要么全折要么全留,不拆开', () => {
    const film = workspace()
    const fat = 'x'.repeat(20_000)
    const messages: LLMMessage[] = [{ role: 'user', content: '做片' }]
    for (let index = 0; index < 20; index++) {
      // 每步的调用数不一样:一步 1 次与一步 4 次都是完整的一步
      const calls = Array.from({ length: index % 4 === 0 ? 1 : 4 }, (_, slot) => ({ id: `call-${index}-${slot}`, type: 'function' as const, function: { name: 'read_file', arguments: JSON.stringify({ file: `assets/${index}-${slot}.js` }) } }))
      messages.push({ role: 'assistant', content: null, tool_calls: calls })
      for (const call of calls) messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ ok: true, file: call.function.arguments, total: fat.length, text: fat }) })
    }
    const { messages: view, stats } = contextViewWithStats(messages, film)
    // 这一步不靠丢消息:只折叠
    expect(stats.dropped).toBe(0)
    expect(stats.folded).toBeGreaterThan(0)
    const foldedIds = new Set(view.filter((message) => message.role === 'tool' && String(message.content).includes('"folded":true')).map((message) => message.tool_call_id))
    const shrunkIds = new Set(
      view.flatMap((message) => (message.tool_calls ?? []).filter((call) => call.function.arguments.includes('全文在对话分片')).map((call) => call.id)),
    )
    for (const message of view) {
      if (message.role !== 'assistant' || !message.tool_calls?.length) continue
      const ids = message.tool_calls.map((call) => call.id)
      // 同一步里的调用:参数要么全收短要么全完整
      expect(new Set(ids.map((id) => shrunkIds.has(id))).size).toBe(1)
      // 同一步里的回执:要么全折叠要么全完整
      const answered = ids.filter((id) => view.some((item) => item.role === 'tool' && item.tool_call_id === id))
      expect(new Set(answered.map((id) => foldedIds.has(id))).size).toBe(1)
    }
  })

  it('固定开销计入预算:工具定义与系统提示占掉的位置会让对话更早折叠', () => {
    const film = workspace()
    const fat = 'x'.repeat(2_000)
    // 对话体量按预算推:没有固定开销时不折叠,扣掉固定开销后越过折叠线——预算改了这条用例照样成立
    const budgetChars = CONTEXT_BUDGET_TOKENS * currentCharsPerToken()
    const steps = Math.ceil((budgetChars * 0.45) / (fat.length + 200))
    const messages: LLMMessage[] = [{ role: 'user', content: '做片' }]
    for (let index = 0; index < steps; index++) {
      const id = `call-${index}`
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ file: `assets/${index}.js` }) } }] })
      messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify({ ok: true, file: `assets/${index}.js`, total: fat.length, text: fat }) })
    }
    const bare = contextViewWithStats(messages, film, () => undefined, 0)
    const loaded = contextViewWithStats(messages, film, () => undefined, Math.round(budgetChars * 0.4))
    expect(bare.stats.folded).toBe(0)
    expect(loaded.stats.folded).toBeGreaterThan(0)
    // 估算的 token 把固定开销也算进去:它才是真正发出去的东西
    expect(loaded.stats.tokens).toBeGreaterThan(bare.stats.tokens)
  })

  it('没超预算也要成对:缺结果的调用摘掉、没调用的回执丢掉,不然整次请求会被接口拒掉', () => {
    const film = workspace()
    const messages: LLMMessage[] = [
      { role: 'user', content: '做片' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'done', type: 'function', function: { name: 'read_file', arguments: '{"file":"a.js"}' } },
          { id: 'open', type: 'function', function: { name: 'write_file', arguments: '{"file":"b.js","content":"x"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'done', content: '{"ok":true}' },
      { role: 'tool', tool_call_id: 'ghost', content: '{"ok":true}' },
    ]
    const view = contextView(messages, film)
    expect(view.flatMap((message) => message.tool_calls ?? []).map((call) => call.id)).toEqual(['done'])
    expect(view.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual(['done'])
    // 原始对话不动:视图是派生品
    expect(messages).toHaveLength(4)
  })

  it('回执被别的消息隔开:视图里把回执提回发起它的 assistant 后面,不然整次请求会被接口拒掉', () => {
    const film = workspace()
    // 一步两个调用,靠前的调用产出的图片(一条 user 消息)夹在两条回执中间——旧分片与异常中断都会留下这种顺序
    const messages: LLMMessage[] = [
      { role: 'user', content: '做片' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'a', type: 'function', function: { name: 'render_stills', arguments: '{}' } },
          { id: 'b', type: 'function', function: { name: 'write_file', arguments: '{"file":"shots/one.html","content":"x"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'a', content: '{"ok":true}' },
      { role: 'user', content: [{ type: 'text', text: '上一步工具产出的图片' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] },
      { role: 'tool', tool_call_id: 'b', content: '{"ok":true}' },
    ]
    const view = contextView(messages, film)
    const assistant = view.findIndex((message) => message.role === 'assistant')
    expect(view.slice(assistant + 1, assistant + 3).map((message) => message.role)).toEqual(['tool', 'tool'])
    expect(view.slice(assistant + 1, assistant + 3).map((message) => message.tool_call_id)).toEqual(['a', 'b'])
    // 图片消息还在,只是排到了这批回执之后
    expect(view.some((message) => Array.isArray(message.content))).toBe(true)
    // 原始对话不动:视图是派生品
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'user', 'tool'])
  })

  it('同一个调用有两条回执:只认第一条,多余的丢掉', () => {
    const film = workspace()
    const messages: LLMMessage[] = [
      { role: 'user', content: '做片' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"file":"a.js"}' } }] },
      { role: 'tool', tool_call_id: 'a', content: '{"ok":true,"first":true}' },
      { role: 'tool', tool_call_id: 'a', content: '{"ok":true,"second":true}' },
    ]
    const view = contextView(messages, film)
    const receipts = view.filter((message) => message.role === 'tool')
    expect(receipts).toHaveLength(1)
    expect(String(receipts[0]!.content)).toContain('first')
  })
})

describe('状态索引', () => {
  it('配音事实落盘:记下路径、时长与文案,重复记同一个文件只留一条', () => {
    const film = workspace()
    rememberVoice(film, { ref: 'assets/a.mp3', text: '第一句旁白', duration: 4.5 })
    rememberVoice(film, { ref: 'assets/b.mp3', text: '第二句旁白', duration: 3.25 })
    rememberVoice(film, { ref: 'assets/a.mp3', text: '第一句旁白', duration: 4.5 })
    const items = readVoiceIndex(film)
    expect(items.map((item) => item.ref)).toEqual(['assets/b.mp3', 'assets/a.mp3'])
    const index = stateIndex(film)
    expect(index).toContain('已生成的旁白 2 段')
    expect(index).toContain('assets/a.mp3')
    expect(index).toContain('第一句旁白')
  })

  it('空片子没有可说的:状态索引为空,末尾只留门禁状态', () => {
    const film = workspace()
    expect(stateIndex(film)).toBe('')
    const view = contextView([{ role: 'user', content: '做片' }], film)
    // 门禁状态每一步都要告诉模型(它决定能不能整片渲染),所以末尾消息一定在
    expect(view).toHaveLength(2)
    expect(String(view.at(-1)!.content)).toContain('门禁状态')
  })

  it('末尾消息带着今天:模型没有时钟,写「截至某天」只能凭印象猜年份', () => {
    const film = workspace()
    const view = contextView([{ role: 'user', content: '做片' }], film)
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    // 用本地时区的日期:UTC 会在晚上与凌晨差一天
    expect(String(view.at(-1)!.content)).toContain(`今天 ${today}`)
  })

  it('片子里的文件清单进索引,完整清单指向 list_files', () => {
    const film = workspace()
    mkdirSync(join(film.home, 'shots'), { recursive: true })
    writeFileSync(join(film.home, 'shots/one.html'), '<b>x</b>')
    const index = stateIndex(film)
    expect(index).toContain('shots/one.html')
    expect(index).toContain('list_files')
  })

  it('清单不截断:生成过多少段旁白就列多少段,截断等于把"已经做过什么"悄悄抹掉', () => {
    const film = workspace()
    for (let index = 0; index < 120; index++) rememberVoice(film, { ref: `assets/v${index}.mp3`, text: `第 ${index} 句`, duration: 3 })
    const index = stateIndex(film)
    expect(index).toContain('已生成的旁白 120 段')
    expect(index).toContain('assets/v0.mp3')
    expect(index).toContain('assets/v119.mp3')
    expect(index).not.toContain('已截断')
  })

  it('片段 id 进索引:精确值不受折叠影响,不用为了找 id 去读整份 film.html', () => {
    const film = workspace()
    mkdirSync(join(film.home, 'shots'), { recursive: true })
    writeFileSync(join(film.home, 'shots/one.html'), '<b>x</b>')
    writeFileSync(join(film.home, 'shots/two.html'), '<b>y</b>')
    writeFilm(film.home, {
      width: 1280,
      height: 720,
      lang: 'zh',
      css: '',
      tracks: [{ clips: [{ ...page('one'), at: 4 }, page('two')] }, { id: 'sound', clips: [] }],
    })
    const index = stateIndex(film)
    expect(index).toContain('剪辑单里的片段 id 2 个')
    expect(index).toContain('one')
    expect(index).toContain('two')
    // 时间码不塞进索引(180 镜会把它撑爆),指向一次调用能取回的地方
    expect(index).toContain('read_file(clip=')
  })

  it('剪辑单读不了时索引照常给别的内容,不因为取 id 失败整段丢掉', () => {
    const film = workspace()
    rememberVoice(film, { ref: 'assets/a.mp3', text: '第一句旁白', duration: 4.5 })
    writeFileSync(join(film.home, 'film.html'), '这不是一份剪辑单')
    const index = stateIndex(film)
    expect(index).toContain('已生成的旁白 1 段')
    expect(index).not.toContain('剪辑单里的片段 id')
  })

  it('还差的:页面没排进剪辑单、镜头没出过关键帧,都要说出来', () => {
    const film = workspace()
    mkdirSync(join(film.home, 'shots'), { recursive: true })
    writeFileSync(join(film.home, 'shots/one.html'), '<b>x</b>')
    writeFileSync(join(film.home, 'shots/two.html'), '<b>y</b>')
    const index = stateIndex(film)
    expect(index).toContain('还差的')
    expect(index).toContain('镜头页 2 个')
    expect(index).toContain('画面片段 0 个')
    expect(index).toContain('关键帧')
  })

  it('页面都排进剪辑单、也出过关键帧:没有缺口就不写「还差的」', () => {
    const film = workspace()
    mkdirSync(join(film.home, 'shots'), { recursive: true })
    writeFileSync(join(film.home, 'shots/one.html'), '<b>x</b>')
    writeFilm(film.home, {
      width: 1280,
      height: 720,
      lang: 'zh',
      css: '',
      tracks: [{ clips: [page('one')] }, { id: 'sound', clips: [] }],
    })
    mkdirSync(join(film.home, '.state/stills'), { recursive: true })
    writeFileSync(join(film.home, '.state/stills/one.png'), 'x')
    expect(stateIndex(film)).not.toContain('还差的')
  })
})

describe('状态消息不留在对话里', () => {
  it('重复合成不会叠加:上一步的状态消息先摘掉再按现状重写', () => {
    const film = workspace()
    addMemory(film, { kind: 'term', text: '产品名用 Motionshot' })
    const messages: LLMMessage[] = [{ role: 'user', content: '做片' }]
    const once = contextView(messages, film)
    const twice = contextView(once, film)
    expect(twice.filter((message) => String(message.content).startsWith('【当前状态】'))).toHaveLength(1)
    expect(stripStateMessages(twice)).toEqual(messages)
    // 原始数组不被改
    expect(messages).toHaveLength(1)
  })
})

describe('图片不按 base64 原文算字符', () => {
  it('一张图按固定字符估:原文几十万字符,按原文算会把预算撑爆', () => {
    const huge = `data:image/png;base64,${'A'.repeat(400_000)}`
    const withImage: LLMMessage[] = [{ role: 'user', content: [{ type: 'text', text: '上一步工具产出的图片' }, { type: 'image_url', image_url: { url: huge } }] }]
    // 不是 40 万字符,而是"一张图 + 一句说明"的量级
    expect(messageChars(withImage)).toBeLessThan(5_000)
    expect(messageChars(withImage)).toBeGreaterThan(4_000)
    // 纯文字消息不受影响
    const plain: LLMMessage[] = [{ role: 'user', content: '做片' }]
    expect(messageChars(plain)).toBe(JSON.stringify(plain[0]).length)
  })
})

describe('字符/token 系数校准', () => {
  it('默认用实测中位数;真实用量把它校准过去', () => {
    expect(currentCharsPerToken()).toBe(DEFAULT_CHARS_PER_TOKEN)
    expect(calibrateCharsPerToken(30_000, 20_000)).toBe(1.5)
    expect(currentCharsPerToken()).toBe(1.5)
    calibrateCharsPerToken(DEFAULT_CHARS_PER_TOKEN * 1_000, 1_000)
    expect(currentCharsPerToken()).toBeCloseTo(DEFAULT_CHARS_PER_TOKEN, 5)
  })

  it('离谱的样本夹在区间里;没有真实用量时保持原值', () => {
    calibrateCharsPerToken(DEFAULT_CHARS_PER_TOKEN * 1_000, 1_000)
    expect(calibrateCharsPerToken(100_000, 1)).toBe(4.5)
    expect(calibrateCharsPerToken(1, 100_000)).toBe(1.2)
    // 接口没回 usage(promptTokens 为 0)时不动系数:拿不到真值就不要猜
    expect(calibrateCharsPerToken(50_000, 0)).toBe(1.2)
    expect(calibrateCharsPerToken(0, 1_000)).toBe(1.2)
    calibrateCharsPerToken(DEFAULT_CHARS_PER_TOKEN * 1_000, 1_000)
    expect(currentCharsPerToken()).toBeCloseTo(DEFAULT_CHARS_PER_TOKEN, 5)
  })
})

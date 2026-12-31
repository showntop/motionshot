import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFilmMeta, writeFilmMeta } from '@motionshot/protocol'
import { createCapabilities } from '@motionshot/capabilities'
import { filmRecord, humanDecisions, libraryStore, openDatabase, openSqlite, type HumanDecisions } from '@motionshot/store'
import { audioSources } from './audio.js'
import { FilmWorkspace } from './film-workspace.js'
import { approvalDecisionOf, lookDecisionOf, lookStatus, NOTES_FILE, readScriptDoc, readScriptLocks, readScriptNotes, SCRIPT_STATE_FILE, scriptStatus } from './script.js'
import { executeTool } from './tools/index.js'
import type { LLM } from './llm.js'

const NO_PACK = { MOTIONSHOT_SAMPLE_PACK: join(tmpdir(), 'motionshot-no-sample-pack') }
const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch

let dir = ''
let workspace: FilmWorkspace
let human: HumanDecisions
let capabilities: ReturnType<typeof createCapabilities>

function filmOf(filmDir: string): { workspace: FilmWorkspace; human: HumanDecisions } {
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const ws = library.createWorkspace({ slug: 'test' })
  const film = library.createFilm({ workspaceId: ws.id, slug: 'film' })
  return { workspace: new FilmWorkspace(filmDir, filmRecord(database.driver, film.id)), human: humanDecisions(database.driver, film.id) }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'motionshot-script-'))
  const film = filmOf(dir)
  workspace = film.workspace
  human = film.human
  workspace.ensureFilm()
  capabilities = createCapabilities({ env: {}, fetchImpl, audioSources: audioSources(NO_PACK) })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const ctx = (llm?: LLM) => ({ workspace, capabilities, llm, references: { lemoLib: null, filmDir: dir } })
const run = (name: string, args: unknown = {}, llm?: LLM) => executeTool(name, args, ctx(llm))

describe('文案驱动:patch_script 按拍写与改', () => {
  beforeEach(() => {
    writeFilmMeta(dir, { mode: 'script' })
  })

  it('新建文档、改拍(字段可删)、插拍与删拍:编号就是拍 id,回执点名要重配旁白的拍', async () => {
    const created = await run('patch_script', {
      preamble: '口径:竖屏 30 秒',
      add: [
        { title: '钩子', seconds: 6, fields: { say: '一句话说清它是什么', visual: '光标自己动', facts: '出处 A' } },
        { title: '拆解', seconds: 10, fields: { say: '第一,看见屏幕;第二,决定下一步。' } },
      ],
    })
    expect(created.result).toMatchObject({
      ok: true,
      file: 'script.md',
      mode: 'script',
      beats: 2,
      added: ['01', '02'],
      changed: [],
      removed: [],
      needsVoice: ['01', '02'],
      scriptApproved: false,
    })
    const source = readFileSync(join(dir, 'script.md'), 'utf8')
    expect(source).toContain('## 01 · 钩子 · 6s')
    expect(source).toContain('口径:竖屏 30 秒')

    // 改拍:只改给的字段;给空串删掉这个字段
    const edited = await run('patch_script', { edits: [{ id: '01', fields: { say: '换一句更短的', visual: '', sound: '脉冲' } }] })
    expect(edited.result).toMatchObject({ changed: ['01'], needsVoice: ['01'] })
    const doc = readScriptDoc(workspace, 'script').doc
    expect(doc.beats[0]!.fields).toMatchObject({ say: '换一句更短的', sound: '脉冲' })
    expect(doc.beats[0]!.fields.visual).toBeUndefined()
    expect(doc.beats[1]!.fields.say).toBe('第一,看见屏幕;第二,决定下一步。')

    // fields 用文档里显示的中文标签也认,归到英文键;坏键与坏值点名报出来
    const aliased = await run('patch_script', { edits: [{ id: '02', fields: { 口播: '再短一点。', 屏显: '测试' } }] })
    expect(aliased.result).toMatchObject({ ok: true, changed: ['02'] })
    expect(readScriptDoc(workspace, 'script').doc.beats[1]!.fields).toMatchObject({ say: '再短一点。', screen: '测试' })
    expect((await run('patch_script', { edits: [{ id: '01', fields: { 乱写: 'x' } }] })).result.error).toContain('「乱写」')
    expect((await run('patch_script', { edits: [{ id: '01', fields: { say: 3 } }] })).result.error).toContain('fields.say')

    // 插在两拍之间用 03a 这种号,不重排已有编号
    const added = await run('patch_script', { add: [{ after: '01', id: '01a', title: '过渡', seconds: 2, fields: { say: '过渡一句' } }] })
    expect(added.result.added).toEqual(['01a'])
    expect(readScriptDoc(workspace, 'script').doc.beats.map((beat) => beat.id)).toEqual(['01', '01a', '02'])

    // 文案驱动的新拍必须有口播
    expect((await run('patch_script', { add: [{ title: '哑巴拍', seconds: 3, fields: { visual: '有画面' } }] })).result.error).toContain('say')
    // 字段名不认识、没有实际改动都直说
    expect((await run('patch_script', { edits: [{ id: '01', fields: { nonsense: 'x' } }] })).result.error).toContain('fields')
    expect((await run('patch_script', { edits: [{ id: '01', title: '钩子' }] })).result.error).toContain('没有要做的改动')

    const removed = await run('patch_script', { remove: ['01a'] })
    expect(removed.result.removed).toEqual(['01a'])
    expect(readScriptDoc(workspace, 'script').doc.beats.map((beat) => beat.id)).toEqual(['01', '02'])
  })

  it('人工锁保护手改过的拍;有批注放行时才能改,改完解除锁;kept 留理由', async () => {
    await run('patch_script', {
      add: [
        { title: '钩子', seconds: 6, fields: { say: '一句话说清它是什么' } },
        { title: '拆解', seconds: 10, fields: { say: '第一,看见屏幕。' } },
      ],
    })
    workspace.writeHumanState(SCRIPT_STATE_FILE, { locks: ['01'] })
    const denied = await run('patch_script', { edits: [{ id: '01', fields: { say: '我想改锁住的' } }] })
    expect(denied.result.error).toContain('locked')
    expect(denied.result.ok).toBe(false)

    // 用户在那一拍写了批注:把批注 id 放进 notes 就能改,改完这一拍的锁解除
    workspace.writeHumanState(NOTES_FILE, {
      items: [{ id: 'n1', beat: '01', quote: '换一句', note: '更短', at: new Date().toISOString(), status: 'sent' }],
    })
    const allowed = await run('patch_script', { edits: [{ id: '01', fields: { say: '更短' } }], notes: ['n1'] })
    expect(allowed.result).toMatchObject({ changed: ['01'], notesResolved: ['n1'] })
    expect(readScriptLocks(workspace)).toEqual([])
    const resolved = readScriptNotes(workspace).find((note) => note.id === 'n1')!
    expect(resolved).toMatchObject({ status: 'resolved', outcome: 'changed', linked: ['01'] })

    // 看了没改:写进 kept 与理由;已经有结论的批注不能再回执
    workspace.writeHumanState(NOTES_FILE, {
      items: [
        resolved,
        { id: 'n2', beat: '02', quote: '这句', note: '改一下', at: new Date().toISOString(), status: 'sent' },
      ],
    })
    const kept = await run('patch_script', { kept: [{ note: 'n2', reason: '这句是引用的原话,不改' }] })
    expect(kept.result).toMatchObject({ notesKept: ['n2'] })
    expect(readScriptNotes(workspace).find((note) => note.id === 'n2')).toMatchObject({
      status: 'resolved',
      outcome: 'kept',
      reply: '这句是引用的原话,不改',
    })
    expect((await run('patch_script', { kept: [{ note: 'n2', reason: '再说一次' }] })).result.error).toContain('已经处理过')
    expect((await run('patch_script', { notes: ['n404'] })).result.error).toContain('没有这条批注')
  })

  it('文案确认按拍记指纹:改哪一拍只有那一拍过期,并挡住 look 与整片渲染', async () => {
    await run('patch_script', {
      add: [
        { title: '钩子', seconds: 6, fields: { say: '一句话说清它是什么' } },
        { title: '拆解', seconds: 10, fields: { say: '第一,看见屏幕。' } },
      ],
    })
    // 未确认:不能申请 look,整片渲染也被拒
    expect((await run('request_approval', { stage: 'look', summary: '看画面' })).result.error).toContain('文案还没确认')
    expect((await run('render_film', {})).result.error).toContain('确认文案')
    // 批准文案:可以进 look;look 还要求每一拍都有关键帧
    human.approve('script', { summary: '文案已确认', decision: approvalDecisionOf(readScriptDoc(workspace, 'script').doc.beats) })
    expect(scriptStatus(workspace).approved).toBe(true)
    expect((await run('request_approval', { stage: 'look', summary: '看画面' })).result.error).toContain('关键帧')
    mkdirSync(join(dir, '.state/stills'), { recursive: true })
    writeFileSync(join(dir, '.state/stills/01.png'), 'png')
    writeFileSync(join(dir, '.state/stills/02.png'), 'png')
    workspace.attachStill('01', '.state/stills/01.png')
    workspace.attachStill('02', '.state/stills/02.png')
    const paused = await run('request_approval', { stage: 'look', summary: '看画面' })
    expect(paused.pause).toMatchObject({ kind: 'approval', stage: 'look' })
    expect(paused.pause?.look).toMatchObject({ mode: 'script', file: 'script.md', stills: { '01': ['.state/stills/01.png'], '02': ['.state/stills/02.png'] } })
    // 只改一拍:只有这一拍过期
    await run('patch_script', { edits: [{ id: '02', fields: { say: '换了一句话' } }] })
    const status = scriptStatus(workspace)
    expect(status).toMatchObject({ approved: false, stale: true, changed: ['02'], removed: [] })
    expect((await run('request_approval', { stage: 'look', summary: '看画面' })).result.error).toContain('02')
    expect((await run('render_film', {})).result.error).toContain('确认之后又改过')
  })

  it('文案指纹只绑定口播/秒数/标题:改画面/屏显/声音/事实只让 look 过期,不再打回文案确认', async () => {
    await run('patch_script', {
      add: [
        { title: '钩子', seconds: 6, fields: { say: '一句话说清它是什么', visual: '光标自己动', screen: '开场' } },
        { title: '拆解', seconds: 10, fields: { say: '先看它怎么动。', visual: '镜头推进', facts: '出处 A' } },
      ],
    })
    human.approve('script', { summary: '文案已确认', decision: approvalDecisionOf(readScriptDoc(workspace, 'script').doc.beats) })
    mkdirSync(join(dir, '.state/stills'), { recursive: true })
    writeFileSync(join(dir, '.state/stills/01.png'), 'png')
    writeFileSync(join(dir, '.state/stills/02.png'), 'png')
    workspace.attachStill('01', '.state/stills/01.png')
    workspace.attachStill('02', '.state/stills/02.png')
    human.approve('look', { summary: '分镜与关键帧已确认', decision: lookDecisionOf(workspace) })
    expect(scriptStatus(workspace)).toMatchObject({ approved: true, stale: false })
    expect(lookStatus(workspace)).toMatchObject({ approved: true, stale: false })
    // 只改分镜侧字段:文案确认保持有效,look 退回待确认
    await run('patch_script', { edits: [{ id: '01', fields: { visual: '改成暖色底', screen: '改过的开场', sound: '一声轻 tick', facts: '出处 B' } }] })
    expect(scriptStatus(workspace)).toMatchObject({ approved: true, stale: false, changed: [] })
    expect(lookStatus(workspace)).toMatchObject({ approved: false, stale: true, changed: ['01'] })
    // 改口播或秒数:文案确认才过期
    await run('patch_script', { edits: [{ id: '02', fields: { say: '换了一句话。' } }] })
    expect(scriptStatus(workspace)).toMatchObject({ approved: false, stale: true, changed: ['02'] })
    human.approve('script', { summary: '文案已确认', decision: approvalDecisionOf(readScriptDoc(workspace, 'script').doc.beats) })
    expect(scriptStatus(workspace).approved).toBe(true)
    await run('patch_script', { edits: [{ id: '01', seconds: 7 }] })
    expect(scriptStatus(workspace)).toMatchObject({ approved: false, stale: true, changed: ['01'] })
  })

  it('write_file 不能整体重写执行文档;generate_voice 按拍合成,不允许另传不一致的 text', async () => {
    await run('patch_script', { add: [{ title: '钩子', seconds: 6, fields: { say: '一句话说清它是什么' } }] })
    expect((await run('write_file', { file: 'script.md', content: '## 01 · 乱改 · 6s' })).result.error).toContain('patch_script')
    expect((await run('generate_voice', { text: '一句话说清它是什么' })).result.error).toContain('beat')
    expect((await run('generate_voice', { beat: '99' })).result.error).toContain('没有第 99 拍')
    expect((await run('generate_voice', { beat: '01', text: '不一样的话' })).result.error).toContain('不一致')
    // 画面驱动:没有逐拍口播,传 beat 报错;不给 text 报错
    writeFilmMeta(dir, { ...readFilmMeta(dir), mode: 'visual' })
    expect((await run('generate_voice', { beat: '01', text: '一句话' })).result.error).toContain('画面驱动')
    expect((await run('generate_voice', {})).result.error).toContain('text')
  })
})

describe('画面驱动:storyboard.md 与文案准入', () => {
  it('画面驱动没有逐句文案:不用申请 script;新拍要有画面说明或短标题字;write_shots 从分镜表取拍', async () => {
    expect((await run('request_approval', { stage: 'script', summary: '确认文案' })).result.error).toContain('画面驱动')
    const added = await run('patch_script', { add: [{ title: '开场', seconds: 4, fields: { visual: '黑底出一行字', screen: '开场' } }] })
    expect(added.result).toMatchObject({ file: 'storyboard.md', mode: 'visual', added: ['01'] })
    expect(existsSync(join(dir, 'storyboard.md'))).toBe(true)
    expect((await run('patch_script', { add: [{ title: '空拍', seconds: 2 }] })).result.error).toContain('visual')
    const checked = await run('check_film', { aspect: 'script', options: { target: 4 } })
    expect(checked.result).toMatchObject({ file: 'storyboard.md', mode: 'visual', beats: 1, total: 4, badBeats: [], passes: true })
    // write_shots 不给 shots:从 storyboard.md 取拍,走到「没有可用模型」这一步说明拍已经组好
    const shots = await run('write_shots', {})
    expect(shots.result.ok).toBe(false)
    expect(String(shots.result.error)).toContain('没有可用的模型')
  })

  it('画面驱动:分镜表与关键帧一起在 look 确认;确认绑定文档与关键帧,改任一处都过期', async () => {
    await run('patch_script', {
      add: [
        { title: '开场', seconds: 4, fields: { visual: '黑底出一行字', screen: '开场', keyframe: '2s 出字' } },
        { title: '收尾', seconds: 3, fields: { visual: '白底收束', screen: '收尾', keyframe: '1.5s 收束' } },
      ],
    })
    // 每一拍都有关键帧才能申请 look
    expect((await run('request_approval', { stage: 'look', summary: '看分镜' })).result.error).toContain('01、02')
    mkdirSync(join(dir, '.state/stills'), { recursive: true })
    writeFileSync(join(dir, '.state/stills/01.png'), 'png')
    writeFileSync(join(dir, '.state/stills/02.png'), 'png')
    workspace.attachStill('01', '.state/stills/01.png')
    workspace.attachStill('02', '.state/stills/02.png')
    const paused = await run('request_approval', { stage: 'look', summary: '看分镜' })
    expect(paused.pause).toMatchObject({
      kind: 'approval',
      stage: 'look',
      look: { mode: 'visual', file: 'storyboard.md', stills: { '01': ['.state/stills/01.png'], '02': ['.state/stills/02.png'] } },
    })
    // 批准时记下当前文档与每一镜的关键帧
    human.approve('look', { summary: '分镜与关键帧已确认', decision: lookDecisionOf(workspace) })
    expect(lookStatus(workspace)).toMatchObject({ approved: true, stale: false, missingStills: [] })
    // 只改一拍分镜:只有这一拍过期
    await run('patch_script', { edits: [{ id: '02', fields: { screen: '改过的收尾' } }] })
    expect(lookStatus(workspace)).toMatchObject({ approved: false, stale: true, changed: ['02'], changedStills: [] })
    // 重出 02 的关键帧:关键帧变化也过期
    writeFileSync(join(dir, '.state/stills/02-v2.png'), 'png')
    workspace.attachStill('02', '.state/stills/02-v2.png')
    expect(lookStatus(workspace).changedStills).toEqual(['02'])
    // 重新确认这一版
    human.approve('look', { summary: '重新确认', decision: lookDecisionOf(workspace) })
    expect(lookStatus(workspace).approved).toBe(true)
    // 同一镜换成多张关键帧:整组替换也过期,确认记录顺序
    writeFileSync(join(dir, '.state/stills/01-b.png'), 'png')
    workspace.attachStills('01', ['.state/stills/01.png', '.state/stills/01-b.png'])
    expect(lookStatus(workspace).stills['01']).toEqual(['.state/stills/01.png', '.state/stills/01-b.png'])
    expect(lookStatus(workspace)).toMatchObject({ approved: false, stale: true, changedStills: ['01'] })
    human.approve('look', { summary: '多张一起确认', decision: lookDecisionOf(workspace) })
    expect(lookStatus(workspace).approved).toBe(true)
    // 加一拍:新拍缺关键帧,既过期也不能申请 look
    await run('patch_script', { add: [{ title: '新拍', seconds: 2, fields: { visual: '新画面', screen: '新拍' } }] })
    expect(lookStatus(workspace)).toMatchObject({ approved: false, stale: true, changed: ['03'], missingStills: ['03'] })
    expect((await run('request_approval', { stage: 'look', summary: '再确认' })).result.error).toContain('03')
  })
})

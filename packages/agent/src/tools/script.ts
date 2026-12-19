// @motionshot/agent — 文案与分镜工具:patch_script 按拍改执行文档(尊重人工锁与批注),check_script 核对时长与口播量。
import { existsSync } from 'node:fs'
import { autoBeatId, BEAT_ID, BEAT_FIELDS, beatFieldKey, beatHash, renderScriptDoc, spokenChars, type Beat, type BeatField } from '@motionshot/protocol'
import { modeOf, readScriptDoc, readScriptLocks, readScriptNotes, rememberAgentBefore, SCRIPT_STATE_FILE, scriptFileFor, scriptStatus, writeScriptNotes, type ScriptNote } from '../script.js'
import { done, fail, num, schema, str, type ToolDefinition } from './shared.js'

const MAX_FILM_SECONDS = 1800
const PART_FILM_SECONDS = 300
const round2 = (value: number): number => Math.round(value * 100) / 100

/** fields 参数的问题说明(没问题返回 null):键认英文规范键与文档里的中文标签 */
function beatFieldsProblem(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'fields 要写成对象'
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!beatFieldKey(key)) return `fields 里的键「${key}」不能用:可用的是 ${BEAT_FIELDS.join(' / ')}(也可以写画面 / 屏显 / 口播这些中文标签)`
    if (typeof value !== 'string') return `fields.${key} 的值要写成字符串`
  }
  return null
}

function beatFields(raw: unknown): Partial<Record<BeatField, string>> {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Partial<Record<BeatField, string>> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const field = beatFieldKey(key)
    if (!field || typeof value !== 'string') continue
    // 空串保留:改拍时给空串就是删掉这个字段
    out[field] = value.trim()
  }
  return out
}

/** 去掉值为空的字段:新拍与更新完的拍都只留真有内容的字段 */
function pruneFields(fields: Partial<Record<BeatField, string>>): Partial<Record<BeatField, string>> {
  const out: Partial<Record<BeatField, string>> = {}
  for (const key of BEAT_FIELDS) {
    const value = fields[key]?.trim()
    if (value) out[key] = value
  }
  return out
}

/** 一条批注是否足够给被它指向的拍放行:批注必须就是拍在这一拍上的 */
const noteCovers = (notes: ScriptNote[], beatId: string, addressed: Set<string>): boolean =>
  notes.some((note) => addressed.has(note.id) && note.beat === beatId && note.status !== 'resolved')

export const scriptTools: ToolDefinition[] = [
  {
    name: 'patch_script',
    description:
      '按拍改这部片子的执行文档:文案驱动改 script.md,画面驱动改 storyboard.md(不用给文件名)。文案必须用它写和改,不要用 write_file / edit_file 整体重写。' +
      'edits 改已有拍(title / seconds / fields 只改给到的),add 加新拍(after 给插在哪一拍后面,缺省末尾),remove 删拍,preamble 写或改文档开头的说明(口径、目标总时长、合计)。' +
      'fields 的键:visual(画面)、screen(屏显/短标题字)、say(口播,文案驱动必填)、sound(声音)、keyframe(关键帧时刻)、transition(转场)、beat(拍点)、facts(事实出处);给空串删掉这个字段。' +
      '用户在工作台手改过的拍不能动(会报 locked);用户给那一拍写了批注(消息里的【文案批注】)时,把批注 id 放进 notes 就能改那一拍,改完那一拍的锁自动解除。' +
      'notes 列这次改动回应了哪些批注,kept 列看了但没改的批注并写 reason(每条批注都要有回执);被批注推动的改动会标成已处理。' +
      '新增拍编号只能用小写字母、数字、连字符;插在已定的两拍之间用 03a 这种号,不要给后面的拍重新编号。改完回执里有 changed / added / removed 与 needsVoice:口播改过的拍要重新 generate_voice(beat=…)。',
    parameters: schema({
      preamble: str('文档开头的说明:口径、目标总时长、合计;只在需要写或改它时给'),
      edits: {
        type: 'array',
        items: { type: 'object' },
        description: '改已有拍:每项 { id, title?, seconds?, fields?: { visual?, screen?, say?, sound?, keyframe?, transition?, beat?, facts? } }',
      },
      add: {
        type: 'array',
        items: { type: 'object' },
        description: '加新拍:每项 { after?, id?, title, seconds?, fields? };after 是插在哪一拍后面(缺省末尾),id 不给就按顺序补',
      },
      remove: { type: 'array', items: { type: 'string' }, description: '删掉的拍 id' },
      notes: { type: 'array', items: { type: 'string' }, description: '这次改动回应了哪些批注 id' },
      kept: { type: 'array', items: { type: 'object' }, description: '看了但没改的批注:每项 { note, reason }' },
    }),
    async run(args, ctx) {
      const { workspace } = ctx
      const mode = modeOf(workspace)
      const file = scriptFileFor(mode)
      const exists = existsSync(workspace.path(file))
      const doc = exists ? readScriptDoc(workspace, mode).doc : { preamble: '', beats: [] as Beat[] }
      const notes = readScriptNotes(workspace)
      const noteById = new Map(notes.map((note) => [note.id, note]))
      const locks = new Set(readScriptLocks(workspace))
      const addressed = new Set<string>()
      for (const raw of Array.isArray(args.notes) ? args.notes : []) {
        const id = typeof raw === 'string' ? raw.trim() : ''
        const note = noteById.get(id)
        if (!note) return fail(`没有这条批注:${id}(批注 id 在消息的【文案批注】里)`)
        if (note.status === 'resolved') return fail(`批注 ${id} 已经处理过了`)
        addressed.add(id)
      }
      const kept: Array<{ note: string; reason: string }> = []
      for (const raw of Array.isArray(args.kept) ? args.kept : []) {
        const row = (raw ?? {}) as Record<string, unknown>
        const id = typeof row.note === 'string' ? row.note.trim() : ''
        const reason = typeof row.reason === 'string' ? row.reason.trim() : ''
        const note = noteById.get(id)
        if (!note) return fail(`kept 里的批注不存在:${id}`)
        if (note.status === 'resolved') return fail(`批注 ${id} 已经处理过了`)
        if (!reason) return fail(`kept 里的批注 ${id} 要写 reason:为什么没改`)
        kept.push({ note: id, reason })
      }

      const preamble = typeof args.preamble === 'string' ? args.preamble.trim() : undefined
      const beats = doc.beats.map((beat) => ({ ...beat, fields: { ...beat.fields } }))
      const before: Array<{ id: string; beat: Beat | null }> = []
      const changed: string[] = []
      const added: string[] = []
      const removed: string[] = []
      const snapshot = (id: string): void => {
        if (before.some((item) => item.id === id)) return
        const found = doc.beats.find((beat) => beat.id === id)
        before.push({ id, beat: found ? { ...found, fields: { ...found.fields } } : null })
      }
      const blocked = (id: string): string | null => {
        if (!locks.has(id)) return null
        if (noteCovers(notes, id, addressed)) return null
        return `第 ${id} 拍是用户在工作台手改过的(locked):不能改。要改它得看用户在这一拍上有没有写批注(消息里的【文案批注】):有就把批注 id 放进 notes,没有就别动,回一句说明为什么没改`
      }

      // 删拍
      for (const raw of Array.isArray(args.remove) ? args.remove : []) {
        const id = typeof raw === 'string' ? raw.trim() : ''
        const index = beats.findIndex((beat) => beat.id === id)
        if (index < 0) return fail(`要删的拍不存在:${id}`)
        const denied = blocked(id)
        if (denied) return fail(denied)
        snapshot(id)
        beats.splice(index, 1)
        removed.push(id)
      }
      // 改拍
      for (const raw of Array.isArray(args.edits) ? args.edits : []) {
        if (!raw || typeof raw !== 'object') return fail('edits 里每一项都要是对象')
        const item = raw as Record<string, unknown>
        const id = typeof item.id === 'string' ? item.id.trim() : ''
        const index = beats.findIndex((beat) => beat.id === id)
        if (index < 0) return fail(`要改的拍不存在:${id};新加拍用 add`)
        const denied = blocked(id)
        if (denied) return fail(denied)
        const fieldProblem = beatFieldsProblem(item.fields)
        if (fieldProblem) return fail(`第 ${id} 拍的 ${fieldProblem}`)
        const fields = beatFields(item.fields)
        const beat = beats[index]!
        const next: Beat = { ...beat, fields: { ...beat.fields } }
        if (typeof item.title === 'string' && item.title.trim()) next.title = item.title.trim()
        if (item.seconds !== undefined && item.seconds !== null) {
          const seconds = Number(item.seconds)
          if (!Number.isFinite(seconds) || seconds <= 0) return fail(`第 ${id} 拍的 seconds 要大于 0`)
          next.seconds = Math.round(seconds * 100) / 100
        }
        for (const key of BEAT_FIELDS) if (key in fields) next.fields[key] = fields[key]
        for (const key of Object.keys(next.fields) as BeatField[]) if (!next.fields[key]?.trim()) delete next.fields[key]
        if (beatHash(next) === beatHash(beat)) continue
        snapshot(id)
        beats[index] = next
        changed.push(id)
      }
      // 加拍(按 after 插,缺省末尾)
      for (const raw of Array.isArray(args.add) ? args.add : []) {
        if (!raw || typeof raw !== 'object') return fail('add 里每一项都要是对象')
        const item = raw as Record<string, unknown>
        const title = typeof item.title === 'string' ? item.title.trim() : ''
        if (!title) return fail('add 里的新拍要给 title')
        const after = typeof item.after === 'string' ? item.after.trim() : ''
        let at = beats.length
        if (after) {
          const found = beats.findIndex((beat) => beat.id === after)
          if (found < 0) return fail(`add 的 after 指向的拍不存在:${after}`)
          at = found + 1
        }
        const askedId = typeof item.id === 'string' ? item.id.trim() : ''
        const id = askedId || autoBeatId(beats, after)
        if (!BEAT_ID.test(id)) return fail(`拍的编号只能用小写字母、数字和连字符:${id}`)
        if (beats.some((beat) => beat.id === id) || (before.some((row) => row.id === id) && !removed.includes(id))) return fail(`拍 ${id} 已经存在了:插在两个已定的拍之间用 03a 这种号`)
        const fieldProblem = beatFieldsProblem(item.fields)
        if (fieldProblem) return fail(`第 ${id} 拍的 ${fieldProblem}`)
        const fields = beatFields(item.fields)
        const clean = pruneFields(fields)
        if (mode === 'script' && !clean.say) return fail(`文案驱动的新拍 ${id} 要有 fields.say(这一拍要念的话)`)
        if (mode === 'visual' && !clean.visual && !clean.screen) return fail(`画面驱动的新拍 ${id} 至少要有 fields.visual(画面)或 fields.screen(短标题字)`)
        const seconds = item.seconds === undefined || item.seconds === null ? null : Number(item.seconds)
        if (seconds !== null && (!Number.isFinite(seconds) || seconds <= 0)) return fail(`第 ${id} 拍的 seconds 要大于 0`)
        snapshot(id)
        beats.splice(at, 0, { id, title, seconds, fields: clean })
        added.push(id)
      }

      if (changed.length === 0 && added.length === 0 && removed.length === 0 && preamble === undefined && addressed.size === 0 && kept.length === 0) {
        return fail('没有要做的改动:edits / add / remove / preamble / notes / kept 至少给一项')
      }
      if (!exists && beats.length === 0) return fail(`还没有 ${file}:先用 patch_script 的 add 写出第一批拍(或带 preamble 写文档说明)`)

      // 落盘:全部改动一次写成,半路不落盘
      const nextPreamble = preamble ?? doc.preamble
      if (changed.length > 0 || added.length > 0 || removed.length > 0 || preamble !== undefined) {
        if (preamble !== undefined && !preamble && beats.length === 0) return fail(`${file} 不能既没有前言也没有拍`)
        const round = workspace.currentRound ?? 'manual'
        rememberAgentBefore(workspace, round, before.map((item) => ({ id: item.id, before: item.beat })))
        workspace.write(file, renderScriptDoc({ preamble: nextPreamble, beats }))
        // 批注放行后 agent 改了那一拍:用户手改的锁解除,这一拍现在由 agent 写
        const touchedIds = [...changed, ...added, ...removed]
        const remainingLocks = [...locks].filter((id) => !touchedIds.includes(id))
        if (remainingLocks.length !== locks.size) workspace.writeJson(SCRIPT_STATE_FILE, { locks: remainingLocks })
      }

      // 批注回执:改了的标 changed,没改的标 kept
      const touched = [...changed, ...added]
      const updated = notes.map((note) => {
        if (addressed.has(note.id)) {
          const linked = touched.includes(note.beat) ? [note.beat] : touched.length === 1 ? touched : []
          return { ...note, status: 'resolved' as const, outcome: 'changed' as const, ...(linked.length > 0 ? { linked } : {}) }
        }
        const skip = kept.find((row) => row.note === note.id)
        return skip ? { ...note, status: 'resolved' as const, outcome: 'kept' as const, reply: skip.reason } : note
      })
      const remaining = updated.filter((note) => note.status !== 'resolved')
      if (addressed.size > 0 || kept.length > 0) writeScriptNotes(workspace, updated)

      const status = scriptStatus(workspace, mode)
      const needsVoice = mode === 'script' ? beats.filter((beat) => beat.fields.say && (changed.includes(beat.id) || added.includes(beat.id))).map((beat) => beat.id) : []
      const notesLines: string[] = []
      if (!status.approved) notesLines.push(mode === 'script' ? `文案现在没有确认${status.stale ? '(确认之后又改过)' : ''}:按要求写完用 request_approval(stage="script") 请用户确认;确认后才能进入分镜确认与整片渲染` : `分镜表还没有确认:写完关键帧后用 request_approval(stage="look") 请用户确认`)
      if (needsVoice.length > 0) notesLines.push(`这些拍的口播变了,要重新 generate_voice(beat=…) 并用实际时长回填 seconds:${needsVoice.join('、')}`)
      const pendingNotes = remaining.filter((note) => note.status === 'sent')
      if (pendingNotes.length > 0) notesLines.push(`还有 ${pendingNotes.length} 条批注没回执(${pendingNotes.map((note) => `${note.id}@${note.beat}`).join('、')}):要么改,要么放进 kept 说明为什么没改`)
      return done({
        file,
        mode,
        beats: beats.length,
        totalSeconds: status.totalSeconds,
        changed,
        added,
        removed,
        ...(addressed.size > 0 ? { notesResolved: [...addressed] } : {}),
        ...(kept.length > 0 ? { notesKept: kept.map((row) => row.note) } : {}),
        ...(needsVoice.length > 0 ? { needsVoice } : {}),
        scriptApproved: status.approved,
        pendingNotes: pendingNotes.length,
        ...(notesLines.length > 0 ? { note: notesLines.join(';') } : {}),
      })
    },
  },
  {
    name: 'check_script',
    readOnly: true,
    description:
      '核对文案 / 分镜表:读这部片子的执行文档(文案驱动读 script.md,画面驱动读 storyboard.md),逐拍检查编号重复、缺标题、缺秒数、文案驱动缺口播、画面驱动缺画面、口播按语速够不够说(口播字数 ÷ 语速 超过这一拍秒数就报 over)、合计与目标差多少。只报告达标与否(passes),要不要照数字改由你判断。写完执行文档后调一次,不要自己心算。',
    parameters: schema({
      target: num('目标总秒数;可空,不给只核对逐拍与合计'),
      rate: num('语速:每秒念多少个字;缺省 4(中文)'),
    }),
    async run(args, ctx) {
      const { workspace } = ctx
      const mode = modeOf(workspace)
      const view = readScriptDoc(workspace, mode)
      if (!view.exists) return fail(`还没有 ${view.file}:先把执行文档写出来再核对`)
      const rate = typeof args.rate === 'number' && args.rate > 0 ? args.rate : 4
      const target = args.target === undefined || args.target === null ? null : Number(args.target)
      if (target !== null && (!Number.isFinite(target) || target <= 0)) return fail('target 要大于 0')
      const beats = view.doc.beats
      const problems: string[] = []
      const ids = beats.map((beat) => beat.id)
      const dup = ids.filter((id, index) => ids.indexOf(id) !== index)
      if (dup.length > 0) problems.push(`拍编号重复:${[...new Set(dup)].join('、')}`)
      interface CheckRow {
        id: string
        title: string
        seconds: number | null
        chars?: number
        needsSeconds?: number
        over?: boolean
        ok: boolean
        problems?: string[]
      }
      const rows: CheckRow[] = beats.map((beat) => {
        const say = beat.fields.say?.trim() ?? ''
        const chars = spokenChars(say)
        const needsSeconds = round2(chars / rate)
        const over = mode === 'script' && beat.seconds !== null && needsSeconds > beat.seconds
        const rowProblems: string[] = []
        if (!beat.title.trim()) rowProblems.push('缺标题')
        if (beat.seconds === null) rowProblems.push('缺秒数(标题行写成 ## 03 · 标题 · 6s)')
        else if (beat.seconds <= 0) rowProblems.push('秒数要大于 0')
        if (mode === 'script') {
          if (!say) rowProblems.push('缺口播')
          else if (beat.seconds !== null && over) rowProblems.push(`口播 ${chars} 字,按每秒 ${rate} 字要 ${needsSeconds} 秒,这一拍只有 ${beat.seconds} 秒`)
        } else if (!beat.fields.visual?.trim() && !beat.fields.screen?.trim()) rowProblems.push('缺画面或短标题字')
        return {
          id: beat.id,
          title: beat.title,
          seconds: beat.seconds,
          ...(mode === 'script' ? { chars, needsSeconds, over } : {}),
          ok: rowProblems.length === 0,
          ...(rowProblems.length > 0 ? { problems: rowProblems } : {}),
        }
      })
      const total = round2(beats.reduce((sum, beat) => sum + (beat.seconds ?? 0), 0))
      const narrationChars = rows.reduce((sum, row) => sum + (row.chars ?? 0), 0)
      const narrationSeconds = round2(rows.reduce((sum, row) => sum + (row.needsSeconds ?? 0), 0))
      const bad = rows.filter((row) => !row.ok)
      const long = rows.filter((row) => (row.seconds ?? 0) > 10).map((row) => row.id)
      const notes: string[] = []
      if (target !== null) {
        if (target > MAX_FILM_SECONDS) notes.push(`目标 ${target} 秒超过单片上限 ${MAX_FILM_SECONDS} 秒(30 分钟)`)
        if (target > PART_FILM_SECONDS && beats.length < 2) notes.push(`超过 ${PART_FILM_SECONDS} 秒的片子可以在内部拆段:每段 2–5 分钟,不需要请用户确认`)
      }
      if (bad.length > 0) notes.push(`${bad.length} 拍有问题:${bad.map((row) => `${row.id}(${row.problems!.join('、')})`).join(';')}`)
      if (long.length > 0) notes.push(`${long.length} 拍超过 10 秒:${long.join('、')}——拆成两拍,或在镜内加画面变化`)
      if (mode === 'script' && total > 0 && narrationSeconds / total < 0.7) notes.push(`旁白合计约 ${narrationSeconds} 秒,只占全片 ${round2(narrationSeconds / total)}:画面会干等,把口播写足或缩短秒数`)
      const diff = target === null ? null : round2(total - target)
      return done({
        file: view.file,
        mode,
        beats: beats.length,
        total,
        ...(target !== null && diff !== null ? { target, diff, onTarget: Math.abs(diff) <= Math.max(1, target * 0.05) } : {}),
        ...(mode === 'script' ? { narrationChars, narrationSeconds, narrationShare: total > 0 ? round2(narrationSeconds / total) : 0, overBeats: rows.filter((row) => row.over).map((row) => row.id) } : {}),
        badBeats: bad.map((row) => row.id),
        longBeats: long,
        passes: bad.length === 0,
        beatsDetail: rows,
        ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
      })
    },
  },
]

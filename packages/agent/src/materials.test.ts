import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { serializeFilm, type FilmDoc } from '@motionshot/protocol'
import { ffmpegPath } from '@motionshot/review'
import { filmRecord, libraryStore, openDatabase, openSqlite } from '@motionshot/store'
import { FilmWorkspace } from './film-workspace.js'
import {
  attachmentsSummary,
  grabVideoFrames,
  materialOf,
  materialsReport,
  normalizeSrc,
  readMaterials,
  storeAttachments,
  usageLabel,
  usageOf,
  videoAttachment,
  videoAttachments,
  writeMaterials,
} from './materials.js'

let dir = ''
let src = ''
let workspace: FilmWorkspace

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'motionshot-materials-'))
  src = mkdtempSync(join(tmpdir(), 'motionshot-materials-src-'))
  const database = openDatabase(openSqlite(':memory:'))
  const library = libraryStore(database.driver)
  const ws = library.createWorkspace({ slug: 'test' })
  const film = library.createFilm({ workspaceId: ws.id, slug: 'film' })
  workspace = new FilmWorkspace(dir, filmRecord(database.driver, film.id))
  workspace.ensureFilm()
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  rmSync(src, { recursive: true, force: true })
})

/** 用 ffmpeg 现造一份能解码的媒体:附件落盘前要真的解一遍,假字节过不了 */
function make(kind: 'png' | 'mp4' | 'wav', color = 'red'): Buffer {
  const file = join(src, `${kind}-${color}.${kind}`)
  if (!existsSync(file)) {
    const args =
      kind === 'png'
        ? ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=32x18:d=1`, '-frames:v', '1', file]
        : kind === 'mp4'
          ? ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=64x36:d=1`, '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]
          : ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=1`, file]
    execFileSync(ffmpegPath(), args, { stdio: 'ignore' })
  }
  return readFileSync(file)
}

/** 只有一条视频片段的剪辑单 */
function filmWith(srcPath: string): FilmDoc {
  return {
    width: 1280,
    height: 720,
    lang: 'zh',
    css: '',
    tracks: [{ clips: [{ id: 'c1', kind: 'video', src: srcPath, at: 0, start: 0, end: 1, overrides: [], extra: {} }] }],
  }
}

describe('落盘:storeAttachments', () => {
  it('图片落进 assets/,清单记用途未定,给模型一张缩图,来源记进 credits', async () => {
    const stored = await storeAttachments(workspace, [{ name: 'Cover Shot.PNG', data: make('png') }])
    expect(stored).toHaveLength(1)
    const item = stored[0]!
    expect(item.file).toBe('assets/cover-shot.png')
    expect(item.kind).toBe('image')
    expect(existsSync(item.abs)).toBe(true)

    const manifest = readMaterials(workspace)
    expect(manifest.items).toHaveLength(1)
    expect(manifest.items[0]).toMatchObject({ file: 'assets/cover-shot.png', name: 'Cover Shot.PNG', kind: 'image', width: 32, height: 18, usage: 'undecided', decidedBy: null, reason: null })

    // 缩图与原图分开存:它只给模型看,不会漏进片子
    expect(item.view).toBe(`.state/views/${manifest.items[0]!.sha256}.jpg`)
    expect(existsSync(workspace.path(item.view!))).toBe(true)

    expect(workspace.credits()).toEqual([{ file: 'assets/cover-shot.png', source: '用户提供', license: '用户提供' }])
    // 暂存目录清干净了
    const staged = workspace.path('.state/cache/staged')
    expect(existsSync(staged) ? readdirSync(staged) : []).toEqual([])
  })

  it('同内容再传一次复用原文件;同名不同内容不覆盖别人的文件', async () => {
    const first = await storeAttachments(workspace, [{ name: 'cover.png', data: make('png') }])
    const again = await storeAttachments(workspace, [{ name: 'cover.png', data: make('png') }])
    expect(again[0]!.file).toBe(first[0]!.file)
    expect(readMaterials(workspace).items).toHaveLength(1)

    const other = await storeAttachments(workspace, [{ name: 'cover.png', data: make('png', 'blue') }])
    expect(other[0]!.file).not.toBe(first[0]!.file)
    expect(other[0]!.file).toMatch(/^assets\/cover-[0-9a-f]{6}\.png$/)
    expect(readMaterials(workspace).items).toHaveLength(2)
    // 原文件一个字节都没动
    expect(readFileSync(workspace.path(first[0]!.file)).equals(make('png'))).toBe(true)
  })

  it('一批里有一个坏文件:整批都不落盘', async () => {
    await expect(storeAttachments(workspace, [{ name: 'ok.png', data: make('png') }, { name: 'bad.mp4', data: Buffer.from('not-a-video') }])).rejects.toThrow('读不出来')
    expect(readMaterials(workspace).items).toEqual([])
    expect(existsSync(workspace.path('assets/ok.png'))).toBe(false)
    expect(existsSync(workspace.path('assets/bad.mp4'))).toBe(false)
    const staged = workspace.path('.state/cache/staged')
    expect(existsSync(staged) ? readdirSync(staged) : []).toEqual([])
  })

  it('只收图片、视频、音频;空文件、超过 10 个都拒', async () => {
    await expect(storeAttachments(workspace, [{ name: 'note.txt', data: Buffer.from('hi') }])).rejects.toThrow('图片、视频或音频')
    await expect(storeAttachments(workspace, [{ name: 'empty.png', data: Buffer.alloc(0) }])).rejects.toThrow('空的')
    await expect(storeAttachments(workspace, [])).rejects.toThrow('没有附件')
    const many = Array.from({ length: 11 }, (_, index) => ({ name: `a${index}.png`, data: make('png') }))
    await expect(storeAttachments(workspace, many)).rejects.toThrow('10')
    expect(readMaterials(workspace).items).toEqual([])
  })

  it('视频记时长、不给缩图;音频也收', async () => {
    const stored = await storeAttachments(workspace, [
      { name: 'spot.mp4', data: make('mp4') },
      { name: 'vo.wav', data: make('wav') },
    ])
    expect(stored.map((item) => item.kind)).toEqual(['video', 'audio'])
    expect(stored[0]!.view).toBeNull()
    expect(stored[1]!.view).toBeNull()
    expect(readMaterials(workspace).items[0]).toMatchObject({ file: 'assets/spot.mp4', kind: 'video' })
    expect(readMaterials(workspace).items[0]!.duration).toBeCloseTo(1, 1)

    expect(videoAttachments(workspace).map((item) => item.file)).toEqual(['assets/spot.mp4'])
    expect(videoAttachment(workspace)?.file).toBe('assets/spot.mp4')
    expect(videoAttachment(workspace, 'assets/spot.mp4')?.file).toBe('assets/spot.mp4')
    expect(videoAttachment(workspace, 'assets/nope.mp4')).toBeNull()
  })
})

describe('用途与入片:materialsReport', () => {
  async function attachImage(name: string): Promise<string> {
    const [stored] = await storeAttachments(workspace, [{ name, data: make('png') }])
    return stored!.file
  }
  function decide(file: string, usage: 'material' | 'reference', reason: string | null = null): void {
    const manifest = readMaterials(workspace)
    const item = manifest.items.find((entry) => entry.file === file)!
    item.usage = usage
    item.decidedBy = 'model'
    item.reason = reason
    writeMaterials(workspace, manifest)
  }

  it('没定用途是 warning;定成素材并进了剪辑单就没有问题', async () => {
    const file = await attachImage('cover.png')
    let report = materialsReport(workspace)
    expect(report.items[0]).toMatchObject({ file, usage: 'undecided', used: false, usedInClips: [], usedInPages: [] })
    expect(report.errors).toEqual([])
    expect(report.warnings.map((issue) => issue.message)).toEqual([expect.stringContaining('还没定用途')])

    decide(file, 'material')
    workspace.write('film.html', serializeFilm(filmWith(`${file}#t=0,1`)))
    report = materialsReport(workspace)
    expect(report.items[0]).toMatchObject({ used: true, usedInClips: ['c1'] })
    expect(report.errors).toEqual([])
    expect(report.warnings).toEqual([])
  })

  it('页面里引用也算入片;剪辑单本身与状态目录里的页面不算', async () => {
    const file = await attachImage('cover.png')
    decide(file, 'material')
    mkdirSync(join(dir, 'shots'), { recursive: true })
    writeFileSync(join(dir, 'shots/one.html'), `<img src="../${file}">`)
    const report = materialsReport(workspace)
    expect(report.items[0]).toMatchObject({ used: true, usedInPages: ['shots/one.html'] })
    expect(report.warnings).toEqual([])
  })

  it('声明要用却没进片是 warning', async () => {
    const file = await attachImage('cover.png')
    decide(file, 'material')
    const report = materialsReport(workspace)
    expect(report.items[0]!.used).toBe(false)
    expect(report.errors).toEqual([])
    expect(report.warnings.map((issue) => issue.message)).toEqual([expect.stringContaining('没进片')])
  })

  it('定成参考却被引用是 error:剪辑单、绕路的路径与页面都算', async () => {
    const file = await attachImage('cover.png')
    decide(file, 'reference', '第三方成片,只学节奏')
    workspace.write('film.html', serializeFilm(filmWith(`./assets/../${file}`)))
    expect(materialsReport(workspace).errors.map((issue) => issue.message)).toEqual([expect.stringContaining('参考附件被引用')])

    workspace.write('film.html', serializeFilm(filmWith('assets/other.mp4')))
    expect(materialsReport(workspace).errors).toEqual([])
    mkdirSync(join(dir, 'shots'), { recursive: true })
    writeFileSync(join(dir, 'shots/one.html'), `<img src="../${file}">`)
    expect(materialsReport(workspace).errors.map((issue) => issue.message)).toEqual([expect.stringContaining('参考附件被引用')])
  })

  it('路径写法不同也认得是同一个附件', async () => {
    const file = await attachImage('cover.png')
    expect(normalizeSrc(`../${file}#t=0,1`)).toBe(file)
    expect(normalizeSrc(`./${file}?v=2`)).toBe(file)
    expect(materialOf(workspace, `shots/../${file}`)?.file).toBe(file)
    expect(usageOf(workspace, file)).toBe('undecided')
    expect(usageOf(workspace, 'assets/other.png')).toBeNull()
    expect(usageLabel('reference')).toBe('参考')
  })
})

describe('批准摘要与取帧', () => {
  it('attachmentsSummary 由清单生成:没附件不说,有没处理完的附件要写出来', async () => {
    expect(attachmentsSummary(workspace)).toBeNull()
    await storeAttachments(workspace, [{ name: 'cover.png', data: make('png') }])
    const summary = attachmentsSummary(workspace)!
    expect(summary).toContain('附件处置')
    expect(summary).toContain('assets/cover.png')
    expect(summary).toContain('还没定用途')
    expect(summary).toContain('要处理')
  })

  it('从视频附件按时刻取帧', async () => {
    const [stored] = await storeAttachments(workspace, [{ name: 'spot.mp4', data: make('mp4') }])
    const frames = await grabVideoFrames(workspace, stored!.item, [0.2, 0.6])
    expect(frames).toHaveLength(2)
    for (const frame of frames) expect(existsSync(frame)).toBe(true)
    // 同一时刻再取一次:命中已有文件,不重做
    expect(await grabVideoFrames(workspace, stored!.item, [0.2])).toEqual([frames[0]])
  })
})

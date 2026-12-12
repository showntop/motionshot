import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isReferenceSrc, referenceNote, referenceVideo, storeReferences } from './reference.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

describe('参考文件', () => {
  let home = ''
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('图片留在片子里，视频换成一条可被 read_video 找到的路径', async () => {
    home = mkdtempSync(join(tmpdir(), 'motionshot-ref-'))
    const stored = await storeReferences(home, [
      { name: 'Cover.PNG', data: PNG },
      { name: 'spot.mp4', data: Buffer.from('video-bytes') },
    ])
    const image = stored.find((item) => item.kind === 'image')!
    const video = stored.find((item) => item.kind === 'video')!
    expect(image.rel.startsWith('.motionshot/reference/images/')).toBe(true)
    expect(image.image).toBe(image.abs)
    expect(existsSync(image.abs)).toBe(true)
    expect(video.rel).toBe('.motionshot/reference/source.mp4')
    expect(video.image).toBeNull()
    expect(referenceVideo(home)).toEqual({ rel: video.rel, abs: video.abs })
    expect(readFileSync(video.abs).toString()).toBe('video-bytes')
  })

  it('再传一条视频会换掉上一条，图片按内容留下', async () => {
    home = mkdtempSync(join(tmpdir(), 'motionshot-ref-'))
    const first = await storeReferences(home, [{ name: 'a.mp4', data: Buffer.from('one') }])
    const second = await storeReferences(home, [{ name: 'b.webm', data: Buffer.from('two') }])
    expect(existsSync(first[0]!.abs)).toBe(false)
    expect(referenceVideo(home)?.rel).toBe('.motionshot/reference/source.webm')
    expect(readFileSync(second[0]!.abs).toString()).toBe('two')
  })

  it('一次只能一条视频、最多四张图', async () => {
    home = mkdtempSync(join(tmpdir(), 'motionshot-ref-'))
    await expect(storeReferences(home, [
      { name: 'a.mp4', data: Buffer.from('a') },
      { name: 'b.mp4', data: Buffer.from('b') },
    ])).rejects.toThrow(/一条参考视频/)
    await expect(storeReferences(home, Array.from({ length: 5 }, (_, i) => ({ name: `${i}.png`, data: PNG })))).rejects.toThrow(/四张/)
    await expect(storeReferences(home, [{ name: 'notes.txt', data: Buffer.from('x') }])).rejects.toThrow(/图片或视频/)
  })

  it('损坏的图片转码失败时，不覆盖已有的参考视频', async () => {
    home = mkdtempSync(join(tmpdir(), 'motionshot-ref-'))
    await storeReferences(home, [{ name: 'first.mp4', data: Buffer.from('keep-me') }])
    await expect(storeReferences(home, [
      { name: 'bad.webp', data: Buffer.from('not-a-webp') },
      { name: 'second.mp4', data: Buffer.from('replace-me') },
    ])).rejects.toThrow(/处理参考图失败/)
    expect(readFileSync(referenceVideo(home)!.abs).toString()).toBe('keep-me')
  })

  it('剪辑单里的参考路径认得出，绕一层目录也认得出', () => {
    expect(isReferenceSrc('.motionshot/reference/source.mp4')).toBe(true)
    expect(isReferenceSrc('.motionshot/reference/source.mp4#t=0,2')).toBe(true)
    expect(isReferenceSrc('shots/one.html')).toBe(false)
    expect(isReferenceSrc('assets/reference/source.mp4')).toBe(false)
    expect(isReferenceSrc('foo/../../.motionshot/reference/source.mp4')).toBe(true)
    expect(isReferenceSrc('../other/.motionshot/reference/source.mp4')).toBe(true)
  })

  it('给模型的说明只指向这条视频', () => {
    expect(referenceNote('.motionshot/reference/source.mp4')).toContain('.motionshot/reference/source.mp4')
    expect(referenceNote('.motionshot/reference/source.mp4')).toContain('read_video')
  })
})

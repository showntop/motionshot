// @motionshot/render — 长音频压缩:配乐按制作段落生成后压成 flac(无损)或 m4a,
// 免得 30 分钟的 WAV 占 300MB。
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ffmpegPath } from '@motionshot/review'

export type AudioFormat = 'flac' | 'm4a'

/** WAV 字节 → 压缩后的音频字节;ffmpeg 不可用或失败时抛错 */
export function encodeAudio(wav: Uint8Array, format: AudioFormat): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'motionshot-encode-'))
  try {
    const input = join(dir, 'in.wav')
    const output = join(dir, `out.${format}`)
    writeFileSync(input, wav)
    const args = format === 'flac' ? ['-v', 'error', '-y', '-i', input, '-c:a', 'flac', output] : ['-v', 'error', '-y', '-i', input, '-c:a', 'aac', '-b:a', '192k', output]
    const result = spawnSync(ffmpegPath(), args, { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`压缩音频失败:${result.stderr.slice(-300)}`)
    return new Uint8Array(readFileSync(output))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

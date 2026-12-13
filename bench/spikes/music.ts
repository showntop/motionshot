// 实测:配乐合成的耗时与体积(决定长片要不要按制作段落生成并压缩)。
// 用法:pnpm tsx bench/spikes/music.ts
import { MUSIC_MAX_SECONDS, buildScore, renderSynth } from '@motionshot/render'

const main = async () => {
  const results: Array<Record<string, unknown>> = []
  for (const seconds of [60, 300, MUSIC_MAX_SECONDS]) {
    const started = Date.now()
    const score = buildScore({ mood: 'tech', seconds })
    const bytes = renderSynth(score)
    results.push({
      seconds,
      ms: Date.now() - started,
      notes: score.notes.length,
      megabytes: Math.round((bytes.length / 1024 / 1024) * 10) / 10,
    })
  }
  console.log(JSON.stringify({ spike: 'music', results }, null, 2))
}
void main()

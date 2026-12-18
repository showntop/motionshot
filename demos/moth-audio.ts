import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildScore, renderSynth } from '../packages/render/src/audio/index.js'
import { synthSfx } from '../packages/render/src/audio/sfx.js'

const dir = join(import.meta.dirname, 'moth/assets')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'music.wav'), renderSynth(buildScore({
  mood: 'warm',
  seconds: 16,
  bpm: 60,
  sections: [
    { at: 0, energy: 0.2 },
    { at: 5.4, energy: 0.34 },
    { at: 11.4, energy: 0.48 },
    { at: 13.2, energy: 0.22 },
  ],
  parts: ['pad', 'bell'],
  humanize: 0.15,
})))
writeFileSync(join(dir, 'sfx-tick.wav'), synthSfx('tick'))
console.log('audio ok')

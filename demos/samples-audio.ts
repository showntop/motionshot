import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildScore, renderSynth } from '../packages/render/src/audio/index.js'
import { synthSfx } from '../packages/render/src/audio/sfx.js'
import type { MusicMood, Section } from '../packages/render/src/audio/score.js'
import type { Instrument } from '../packages/render/src/audio/score.js'
import type { SfxKind } from '../packages/render/src/audio/sfx.js'

const root = import.meta.dirname

const films: Array<{
  id: string
  mood: MusicMood
  seconds: number
  bpm: number
  sections: Section[]
  parts: Instrument[]
  sfx: SfxKind[]
}> = [
  {
    id: 'wave',
    mood: 'epic',
    seconds: 24,
    bpm: 72,
    sections: [
      { at: 0, energy: 0.25 },
      { at: 6, energy: 0.7 },
      { at: 14, energy: 0.9 },
      { at: 18, energy: 0.4 },
    ],
    parts: ['pad', 'bass'],
    sfx: ['whoosh', 'impact'],
  },
  {
    id: 'koi',
    mood: 'warm',
    seconds: 26,
    bpm: 64,
    sections: [
      { at: 0, energy: 0.28 },
      { at: 12, energy: 0.4 },
      { at: 20, energy: 0.25 },
    ],
    parts: ['pad', 'bell'],
    sfx: ['swish'],
  },
  {
    id: 'peony',
    mood: 'uplift',
    seconds: 20,
    bpm: 84,
    sections: [
      { at: 0, energy: 0.22 },
      { at: 3, energy: 0.75 },
      { at: 8, energy: 0.4 },
      { at: 16, energy: 0.28 },
    ],
    parts: ['pad', 'bell'],
    sfx: ['riser', 'sparkle'],
  },
  {
    id: 'crane',
    mood: 'warm',
    seconds: 30,
    bpm: 66,
    sections: [
      { at: 0, energy: 0.22 },
      { at: 12, energy: 0.4 },
      { at: 18, energy: 0.55 },
      { at: 26, energy: 0.3 },
    ],
    parts: ['pad', 'bell'],
    sfx: ['page', 'whoosh'],
  },
  {
    id: 'rain',
    mood: 'focus',
    seconds: 22,
    bpm: 72,
    sections: [
      { at: 0, energy: 0.3 },
      { at: 14, energy: 0.42 },
    ],
    parts: ['pad'],
    sfx: [],
  },
]

for (const film of films) {
  const dir = join(root, film.id, 'assets')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'music.wav'), renderSynth(buildScore({
    mood: film.mood,
    seconds: film.seconds,
    bpm: film.bpm,
    sections: film.sections,
    parts: film.parts,
    humanize: 0.2,
  })))
  for (const kind of film.sfx) writeFileSync(join(dir, `sfx-${kind}.wav`), synthSfx(kind))
  console.log('audio', film.id)
}

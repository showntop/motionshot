// 给 demos 里这几支短片带上子集字体和合成声音。不负责渲染。
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildScore, renderSynth } from '../packages/render/src/audio/index.js'
import { synthSfx } from '../packages/render/src/audio/sfx.js'
import type { MusicMood, Section } from '../packages/render/src/audio/score.js'
import type { SfxKind } from '../packages/render/src/audio/sfx.js'

const root = import.meta.dirname
const fallback = '/usr/share/fonts/google-droid-fonts/DroidSansFallback.ttf'
const bold = '/usr/share/fonts/google-droid-fonts/DroidSans-Bold.ttf'

const films: Array<{ id: string; mood: MusicMood; seconds: number; bpm?: number; sections: Section[]; sfx: SfxKind[] }> = [
  {
    id: 'plane',
    mood: 'playful',
    seconds: 15,
    bpm: 104,
    sections: [
      { at: 0, energy: 0.22 },
      { at: 2.8, energy: 0.4 },
      { at: 3.7, energy: 0.85 },
      { at: 9.1, energy: 1 },
      { at: 10.6, energy: 0.32 },
    ],
    sfx: ['page', 'whoosh', 'swish', 'impact'],
  },
  {
    id: 'clamps',
    mood: 'tense',
    seconds: 12,
    bpm: 92,
    sections: [
      { at: 0, energy: 0.28 },
      { at: 4.6, energy: 0.55 },
      { at: 6.4, energy: 0.95 },
      { at: 8.6, energy: 0.34 },
    ],
    sfx: ['thud', 'tick', 'impact', 'riser', 'whoosh', 'ding'],
  },
  {
    id: 'middle',
    mood: 'calm',
    seconds: 16,
    bpm: 64,
    sections: [
      { at: 0, energy: 0.3 },
      { at: 3.2, energy: 0.48 },
      { at: 6.8, energy: 0.22 },
      { at: 9.1, energy: 0.42 },
      { at: 13.6, energy: 0.28 },
    ],
    sfx: ['click', 'thud'],
  },
  {
    id: 'lamp',
    mood: 'epic',
    seconds: 13,
    bpm: 128,
    sections: [
      { at: 0, energy: 0.35 },
      { at: 0.4, energy: 0.9 },
      { at: 6.2, energy: 0.7 },
      { at: 10.6, energy: 0.4 },
    ],
    sfx: ['impact', 'whoosh', 'thud', 'glitch', 'click'],
  },
  {
    id: 'kick',
    mood: 'playful',
    seconds: 10,
    bpm: 116,
    sections: [
      { at: 0, energy: 0.9 },
      { at: 7.3, energy: 1 },
      { at: 8.1, energy: 0.28 },
    ],
    sfx: ['pop', 'impact', 'thud'],
  },
]

function filesIn(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (name === 'assets') continue
    try {
      const text = readFileSync(path, 'utf8')
      if (text.includes('<')) out.push(text)
    } catch {
      // 目录
      out.push(...filesIn(path))
    }
  }
  return out
}

function subset(dir: string): void {
  const fontDir = join(dir, 'assets/fonts')
  mkdirSync(fontDir, { recursive: true })
  const chars = new Set('0123456789')
  for (const text of filesIn(dir)) {
    for (const ch of text) if (ch.trim()) chars.add(ch)
  }
  const textFile = join(fontDir, 'chars.txt')
  writeFileSync(textFile, [...chars].join(''))
  execFileSync('pyftsubset', [
    fallback,
    `--text-file=${textFile}`,
    `--output-file=${join(fontDir, 'ink.ttf')}`,
    '--glyph-names',
    '--no-hinting',
  ])
  execFileSync('pyftsubset', [
    bold,
    '--unicodes=U+0020-007E',
    `--output-file=${join(fontDir, 'num.ttf')}`,
    '--glyph-names',
    '--no-hinting',
  ])
  writeFileSync(join(fontDir, 'fonts.css'), `@font-face {
  font-family: Ink;
  src: url("ink.ttf") format("truetype");
  font-weight: 100 900;
  font-display: block;
}
@font-face {
  font-family: Num;
  src: url("num.ttf") format("truetype");
  font-weight: 700;
  font-display: block;
}
`)
  writeFileSync(join(fontDir, 'notice.txt'), `Droid Sans、Droid Sans Fallback
Copyright Google
Apache License 2.0
本片只带用到的字形。
`)
}

for (const film of films) {
  const dir = join(root, film.id)
  subset(dir)
  const assetDir = join(dir, 'assets')
  mkdirSync(assetDir, { recursive: true })
  writeFileSync(
    join(assetDir, 'music.wav'),
    renderSynth(buildScore({ mood: film.mood, seconds: film.seconds, bpm: film.bpm, sections: film.sections, humanize: 0.35 })),
  )
  for (const kind of film.sfx) writeFileSync(join(assetDir, `sfx-${kind}.wav`), synthSfx(kind))
  console.log('ready', film.id)
}

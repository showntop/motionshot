// @motionshot/capabilities — 把结构化请求翻译成生成式服务能用的提示词。
// 用户给了 prompt 就原样用;否则从情绪、时长、段落能量与音效种类拼一句。
import type { AudioRequest } from '../types.js'

const MOOD_STYLE: Record<string, string> = {
  calm: 'calm, sparse ambient',
  warm: 'warm, gentle acoustic',
  uplift: 'uplifting, hopeful',
  bright: 'bright, optimistic',
  tech: 'modern electronic, tech keynote',
  focus: 'minimal, focused',
  tense: 'tense, suspenseful',
  epic: 'epic, cinematic',
  playful: 'playful, light',
}

const SFX_STYLE: Record<string, string> = {
  whoosh: 'a quick airy whoosh',
  swish: 'a soft fabric swish',
  pop: 'a short bubbly pop',
  click: 'a crisp UI click',
  tick: 'a small clock tick',
  typing: 'fast keyboard typing',
  riser: 'a rising tension riser',
  impact: 'a deep cinematic impact',
  thud: 'a dull heavy thud',
  ding: 'a bright notification ding',
  sparkle: 'a shimmering magical sparkle',
  glitch: 'a short digital glitch',
  camera: 'a camera shutter click',
  page: 'a paper page turn',
}

export function audioPrompt(request: AudioRequest): string {
  const asked = request.prompt?.trim()
  if (asked) return asked
  if (request.kind === 'sfx') return SFX_STYLE[request.variant ?? ''] ?? 'a short, clean sound effect'

  const mood = MOOD_STYLE[request.mood ?? ''] ?? request.mood ?? 'neutral'
  const seconds = request.seconds ? Math.round(request.seconds) : 30
  const peaks = (request.sections ?? []).filter((section) => section.energy >= 0.7).map((section) => Math.round(section.at))
  const build = peaks.length > 0 ? `; build to a peak around ${peaks.join('s, ')}s` : ''
  return `${mood} instrumental background music, no vocals, ${seconds} seconds${build}`
}

// @motionshot/render — 配乐让路:有人声的时间段把配乐压低,算出一条音量曲线。
// 曲线写进剪辑单的 volume 覆盖;时间按素材自己的时间算(实测 OpenFilm 如此)。

export interface DuckSpan {
  /** 成片时间轴上的起止秒 */
  from: number
  until: number
}

export interface DuckClip {
  at: number
  start: number | null
  end: number | null
  speed?: number
}

/**
 * 要压低的时间段:每段人声提前 lead 秒开始压,压到人声结束。
 * 两段人声挨得太近(过渡会撞上)就并成一段,免得曲线来回抖。
 */
export function duckRegions(voice: DuckSpan[], lead: number, attack: number, release: number): DuckSpan[] {
  const wanted = voice.map(({ from, until }) => ({ from: from - lead, until })).sort((a, b) => a.from - b.from)
  const regions: DuckSpan[] = []
  for (const item of wanted) {
    const last = regions.at(-1)
    if (last && item.from - attack <= last.until + release) last.until = Math.max(last.until, item.until)
    else regions.push({ ...item })
  }
  return regions
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000

/**
 * 一条配乐片段的音量曲线:压低段里是 depth,段外是 1,两头线性过渡。
 * 素材秒 = start + (成片秒 - at) × speed;时间必须严格递增,落在同一时刻就改写那一点。
 */
export function duckCurve(clip: DuckClip, regions: DuckSpan[], depth: number, attack: number, release: number): Array<[number, number]> {
  const speed = clip.speed ?? 1
  const from = clip.start ?? 0
  const to = clip.end ?? Number.POSITIVE_INFINITY
  const points: Array<[number, number]> = []
  const push = (filmTime: number, gain: number): void => {
    const source = from + (filmTime - clip.at) * speed
    const at = round3(Math.min(Math.max(source, from), to))
    const value = round3(gain)
    const last = points.at(-1)
    if (last && at <= last[0]) {
      if (at === last[0]) last[1] = value
      return
    }
    points.push([at, value])
  }
  const length = clip.end !== null && clip.start !== null ? (clip.end - clip.start) / speed : null
  if (length === null) return points
  push(clip.at, 1)
  for (const region of regions) {
    if (region.until + release <= clip.at || region.from - attack >= clip.at + length) continue
    push(region.from - attack, 1)
    push(region.from, depth)
    push(region.until, depth)
    push(region.until + release, 1)
  }
  return points
}

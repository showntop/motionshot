// 宣传片公共部分：缓动、按 t 播种的随机数、舞台（视频层 + 画布层）、文字与常用图元。
// 镜头页只写自己的画面。这里一改，每一段的缓存键都变，整片重渲。
;(function () {
  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v))
  const lerp = (a, b, u) => a + (b - a) * u
  /** 从 at 起、历时 dur 的 0..1 进度 */
  const prog = (t, at, dur) => clamp((t - at) / dur)
  const ease = {
    outExpo: (u) => (u >= 1 ? 1 : 1 - Math.pow(2, -10 * u)),
    outCubic: (u) => 1 - Math.pow(1 - u, 3),
    outQuint: (u) => 1 - Math.pow(1 - u, 5),
    inCubic: (u) => u * u * u,
    inOutCubic: (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2),
    outBack: (u) => {
      const c1 = 1.4
      const c3 = c1 + 1
      return 1 + c3 * Math.pow(u - 1, 3) + c1 * Math.pow(u - 1, 2)
    },
  }

  /** mulberry32：种子由 t 决定，同一个 t 永远是同一串数 */
  function rng(seed) {
    let a = seed >>> 0
    return () => {
      a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  const INK = {
    bg: '#07080a',
    paper: '#f5f3ee',
    dim: '#8d929b',
    acid: '#d8ff3a',
    hot: '#ff4d1c',
    panel: '#101216',
    line: '#2b3038',
  }
  const SANS = '"Noto Sans SC", sans-serif'
  const MONO = '"JetBrains Mono", monospace'

  let stage = null
  let canvas = null

  /** 舞台：视频在下面，画布盖在上面；设计坐标一律 1920×1080 */
  function mount() {
    if (stage) return
    stage = document.createElement('div')
    stage.style.cssText = 'position:absolute;inset:0;overflow:hidden;background:' + INK.bg
    document.body.appendChild(stage)
    canvas = document.createElement('canvas')
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;z-index:10'
    stage.appendChild(canvas)
  }

  /** 放一段视频：外层盒子负责位置与圆角，视频自己裁满 */
  function video(src, radius = 0) {
    mount()
    const box = document.createElement('div')
    box.style.cssText = 'position:absolute;overflow:hidden;left:0;top:0;width:100%;height:100%;border-radius:' + radius + 'px'
    const v = document.createElement('video')
    v.muted = true
    v.playsInline = true
    v.preload = 'auto'
    v.src = src
    v.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;object-fit:cover;display:block'
    box.appendChild(v)
    stage.appendChild(box)
    return { box, v }
  }

  /** 设计坐标 → 视口像素 */
  function place(box, x, y, w, h) {
    const s = window.innerWidth / 1920
    box.style.left = x * s + 'px'
    box.style.top = y * s + 'px'
    box.style.width = w * s + 'px'
    box.style.height = h * s + 'px'
  }

  function seek(v, t) {
    const end = Math.max(0, (v.duration || 0) - 0.05)
    v.currentTime = clamp(t, 0, end)
  }

  /** 字体与视频都到位才算 ready */
  function ready(extra) {
    const fonts = ['900 100px "Noto Sans SC"', '700 100px "Noto Sans SC"', '500 100px "JetBrains Mono"', '700 100px "JetBrains Mono"']
    const videos = [...stage.querySelectorAll('video')].map(
      (v) =>
        new Promise((ok, bad) => {
          if (v.readyState >= 2) return ok()
          v.addEventListener('loadeddata', () => ok(), { once: true })
          v.addEventListener('error', () => bad(new Error('视频没加载：' + v.src)), { once: true })
          v.load()
        }),
    )
    return Promise.all([...videos, ...fonts.map((font) => document.fonts.load(font))]).then(() => (extra ? extra() : undefined))
  }

  /** 每帧开头调用：画布按视口与像素比建好，清空，返回按 1920×1080 作画的 ctx */
  function begin() {
    const w = window.innerWidth
    const h = window.innerHeight
    const dpr = window.devicePixelRatio || 1
    const pw = Math.max(1, Math.round(w * dpr))
    const ph = Math.max(1, Math.round(h * dpr))
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw
      canvas.height = ph
    }
    const ctx = canvas.getContext('2d')
    ctx.setTransform(pw / 1920, 0, 0, ph / 1080, 0, 0)
    ctx.clearRect(0, 0, 1920, 1080)
    ctx.globalAlpha = 1
    return ctx
  }

  function setFont(ctx, o) {
    ctx.font = (o.weight ?? 900) + ' ' + (o.size ?? 100) + 'px ' + (o.mono ? MONO : SANS)
    ctx.letterSpacing = (o.spacing ?? 0) + 'px'
  }

  function text(ctx, str, x, y, o = {}) {
    if (o.alpha !== undefined && o.alpha <= 0.003) return
    ctx.save()
    setFont(ctx, o)
    ctx.textAlign = o.align ?? 'left'
    ctx.textBaseline = o.baseline ?? 'alphabetic'
    ctx.globalAlpha *= o.alpha ?? 1
    if (o.blur) {
      ctx.shadowColor = o.blurColor ?? 'rgba(0,0,0,0.6)'
      ctx.shadowBlur = o.blur
      ctx.shadowOffsetY = o.blurY ?? 6
    }
    if (o.stroke) {
      ctx.strokeStyle = o.stroke
      ctx.lineWidth = o.strokeWidth ?? 8
      ctx.lineJoin = 'round'
      ctx.strokeText(str, x, y)
    }
    ctx.fillStyle = o.color ?? INK.paper
    ctx.fillText(str, x, y)
    ctx.restore()
  }

  function width(ctx, str, o = {}) {
    ctx.save()
    setFont(ctx, o)
    const w = ctx.measureText(str).width
    ctx.restore()
    return w
  }

  /** 圆角面板 */
  function panel(ctx, x, y, w, h, r, o = {}) {
    ctx.save()
    ctx.beginPath()
    ctx.roundRect(x, y, w, h, r)
    if (o.fill) {
      ctx.fillStyle = o.fill
      ctx.fill()
    }
    if (o.stroke) {
      ctx.strokeStyle = o.stroke
      ctx.lineWidth = o.lineWidth ?? 2
      ctx.stroke()
    }
    ctx.restore()
  }

  /** 切点与落版的一两帧过曝：只在 at 之后的一小段里画 */
  function flash(ctx, t, at, dur = 0.1, alpha = 0.4) {
    if (t < at) return
    const u = 1 - prog(t, at, dur)
    if (u <= 0) return
    ctx.fillStyle = 'rgba(255,255,255,' + u * alpha + ')'
    ctx.fillRect(0, 0, 1920, 1080)
  }

  /** 竖向压暗：y0 处透明，y1 处最黑 */
  function scrim(ctx, y0, y1, alpha) {
    const g = ctx.createLinearGradient(0, y0, 0, y1)
    g.addColorStop(0, 'rgba(7,8,10,0)')
    g.addColorStop(1, 'rgba(7,8,10,' + alpha + ')')
    ctx.fillStyle = g
    ctx.fillRect(0, Math.min(y0, y1), 1920, Math.abs(y1 - y0))
  }

  function shake(t, at, dur, amp) {
    const u = (t - at) / dur
    if (u < 0 || u >= 1) return [0, 0]
    const a = amp * (1 - u)
    return [Math.sin(u * 54) * a, Math.cos(u * 40) * a * 0.4]
  }

  /** 打字机：at 起每秒 cps 个字 */
  function typed(str, t, at, cps) {
    return str.slice(0, Math.floor(clamp((t - at) * cps, 0, str.length)))
  }

  /** 砸字：从大到小落位，out 时收走 */
  function slam(ctx, str, t, at, out, o = {}) {
    if (t < at || t >= out) return
    const u = ease.outExpo(prog(t, at, 0.22))
    const gone = prog(t, out - 0.1, 0.1)
    const k = lerp(1.42, 1, u)
    ctx.save()
    ctx.translate(o.x ?? 960, o.y ?? 540)
    ctx.scale(k, k)
    text(ctx, str, 0, 0, {
      size: o.size ?? 200,
      weight: o.weight ?? 900,
      mono: o.mono,
      align: 'center',
      baseline: 'middle',
      color: o.color ?? INK.paper,
      alpha: Math.min(1, u * 1.8) * (1 - gone),
      blur: o.blur ?? 34,
      spacing: o.spacing ?? 0,
    })
    ctx.restore()
  }

  /** 「一句话 → 一支片」那一镜：全屏成片 + 顶部问句 + 底部正在打的简报 */
  function example(cfg) {
    mount()
    const clip = video('../assets/clips/' + cfg.file)
    const seconds = cfg.seconds ?? 4
    return {
      duration: seconds,
      ready: ready(),
      frame(t) {
        const ctx = begin()
        const push = 1.05 + 0.05 * (t / seconds)
        const w = 1920 * push
        const h = 1080 * push
        place(clip.box, (1920 - w) / 2, (1080 - h) / 2, w, h)
        seek(clip.v, cfg.from + t)
        scrim(ctx, 620, 1080, 0.86)
        scrim(ctx, 240, 0, 0.6)

        const tag = ease.outCubic(prog(t, 0.05, 0.3))
        const slide = (1 - tag) * 24
        // 顶部问句与文件名各垫一条深色胶囊：成片再亮也读得清
        const ask = '> ' + cfg.ask
        const askW = width(ctx, ask, { mono: true, weight: 700, size: 34 })
        panel(ctx, 72, 70 - slide, askW + 56, 68, 16, { fill: 'rgba(7,8,10,0.74)' })
        text(ctx, ask, 100, 116 - slide, { mono: true, weight: 700, size: 34, color: INK.acid, alpha: tag })
        const path = 'demos/out/' + cfg.file
        const pathW = width(ctx, path, { mono: true, weight: 500, size: 28 })
        panel(ctx, 1848 - pathW - 48, 70 - slide, pathW + 48, 68, 16, { fill: 'rgba(7,8,10,0.74)' })
        text(ctx, path, 1824, 114 - slide, { mono: true, weight: 500, size: 28, color: INK.paper, align: 'right', alpha: tag * 0.9 })

        const brief = { size: 70, weight: 900 }
        const full = width(ctx, cfg.brief, brief)
        const bar = ease.outExpo(prog(t, 0.02, 0.3))
        const x = 96 - (1 - bar) * 60
        panel(ctx, x, 836, full + 168, 128, 24, { fill: 'rgba(7,8,10,0.82)', stroke: 'rgba(245,243,238,0.16)' })
        text(ctx, '>', x + 34, 921, { mono: true, weight: 700, size: 52, color: INK.acid, alpha: bar })
        const shown = typed(cfg.brief, t, 0.18, 24)
        text(ctx, shown, x + 84, 924, { ...brief, alpha: bar })
        if (shown.length < cfg.brief.length) {
          const cx = x + 84 + width(ctx, shown, brief) + 8
          ctx.fillStyle = INK.acid
          ctx.fillRect(cx, 874, 6, 62)
        }
        flash(ctx, t, 0, 0.1, 0.32)
      },
    }
  }

  /** 6 支片的宫格墙：上两排是成片，最底下一整条是每页镜头最后都写着的那一行 */
  const WALL = [
    ['wave.mp4', 8], ['crane.mp4', 13], ['rain.mp4', 6],
    ['peony.mp4', 2.5], ['plane.mp4', 3], ['koi.mp4', 4],
  ]
  const WALL_LINE = [
    ['window.film', INK.acid],
    [' = { ', INK.paper],
    ['duration: 24, ready: Promise.resolve(), ', INK.dim],
    ['frame', INK.acid],
    [' }', INK.paper],
  ]

  function wall(offset = 0) {
    mount()
    const cw = 640
    const ch = 360
    const clips = WALL.map(([file, from]) => ({ file, from, ...video('../assets/clips/' + file) }))
    return {
      clips,
      /** 画满墙并压暗到 dim（0..1） */
      draw(ctx, t, dim) {
        clips.forEach((clip, i) => {
          place(clip.box, (i % 3) * cw, Math.floor(i / 3) * ch, cw, ch)
          seek(clip.v, clip.from + offset + t)
        })
        ctx.fillStyle = INK.panel
        ctx.fillRect(0, 720, 1920, 360)
        text(ctx, 'demos/wave/shots/main.html · 最后一行', 48, 778, { mono: true, weight: 500, size: 24, color: INK.dim })
        const mono = { mono: true, weight: 500, size: 44 }
        const total = WALL_LINE.reduce((sum, [str]) => sum + width(ctx, str, mono), 0)
        let x = 960 - total / 2
        for (const [str, color] of WALL_LINE) {
          text(ctx, str, x, 920, { ...mono, color })
          x += width(ctx, str, mono)
        }
        ctx.fillStyle = INK.bg
        for (let c = 1; c < 3; c++) ctx.fillRect(c * cw - 3, 0, 6, 720)
        ctx.fillRect(0, ch - 3, 1920, 6)
        ctx.fillRect(0, 720 - 3, 1920, 6)
        ctx.fillStyle = 'rgba(7,8,10,' + dim + ')'
        ctx.fillRect(0, 0, 1920, 1080)
      },
    }
  }

  /** 一行里几段字号、颜色不同的字：基线对齐，整体以 cx 居中 */
  function row(ctx, segs, cx, baseline, gap = 0) {
    const widths = segs.map((seg) => width(ctx, seg.s, seg))
    const total = widths.reduce((a, b) => a + b, 0) + gap * (segs.length - 1)
    let x = cx - total / 2
    segs.forEach((seg, i) => {
      text(ctx, seg.s, x, baseline, seg)
      x += widths[i] + gap
    })
    return total
  }

  /** 一束焦点光：暗底上的浅色光晕 */
  function glow(ctx, x, y, r, rgb, alpha = 0.08) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r)
    g.addColorStop(0, 'rgba(' + rgb + ',' + alpha + ')')
    g.addColorStop(1, 'rgba(' + rgb + ',0)')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, 1920, 1080)
  }

  /** 窗口标题栏的三个点 */
  function dots(ctx, x, y, color = INK.line) {
    ctx.fillStyle = color
    for (let i = 0; i < 3; i++) {
      ctx.beginPath()
      ctx.arc(x + i * 26, y, 8, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  window.P = { clamp, lerp, prog, ease, rng, INK, SANS, MONO, mount, video, place, seek, ready, begin, text, width, panel, flash, scrim, shake, typed, slam, example, wall, row, glow, dots }
})()

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FALLBACK_HOT, createHotFeed, listShowcase } from './inspiration.js'

const HN = {
  hits: [
    { objectID: '1', title: 'A tiny open-source model in the browser', points: 320, num_comments: 88, created_at: new Date(Date.now() - 2 * 3_600_000).toISOString(), url: 'https://example.com/model' },
    { objectID: '2', title: 'Election results and the new government', points: 900, url: 'https://example.com/politics' },
    { objectID: '3', title: 'Goodbye Electron: native desktop on Rune', points: 514, created_at: new Date(Date.now() - 5 * 3_600_000).toISOString(), url: 'https://example.com/rune' },
  ],
}
const GITHUB = {
  items: [
    { id: 11, full_name: 'acro/video-skills', name: 'video-skills', description: 'Code video skills', stargazers_count: 1200, language: 'TypeScript', html_url: 'https://github.com/acro/video-skills' },
    { id: 12, full_name: 'evil/0day-exploit', name: '0day-exploit', description: 'exploit kit', stargazers_count: 9000, language: 'Python' },
    { id: 13, full_name: 'nil/agent-runner', name: 'agent-runner', description: 'Run agents locally', stargazers_count: 850, language: 'Go', html_url: 'https://github.com/nil/agent-runner' },
  ],
}
const BILI = {
  data: {
    list: [
      { bvid: 'BV1a', title: '用 AI 做了一条会呼吸的短片', tname: '短片', pic: 'http://i1.hdslb.com/bfs/a.jpg', stat: { view: 1_287_000 }, duration: 120 },
      { bvid: 'BV1b', title: '某国总理大选获胜', tname: '短片', pic: 'http://i1.hdslb.com/bfs/b.jpg', stat: { view: 9_999_999 }, duration: 120 },
      { bvid: 'BV1c', title: '今天吃火锅', tname: '日常', pic: 'http://i1.hdslb.com/bfs/c.jpg', stat: { view: 3_000_000 }, duration: 300 },
      { bvid: 'BV1d', title: '代码生成的动态字设计', tname: '设计·创意', pic: 'http://i1.hdslb.com/bfs/d.jpg', stat: { view: 45_000 }, duration: 90 },
    ],
  },
}
const OG_HTML = '<html><head><meta property="og:image" content="https://cdn.test/cover.png"></head></html>'
const IMAGE = new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } })

function mockFetch(routes: Record<string, unknown>, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push(url)
    for (const [key, body] of Object.entries(routes)) {
      if (!url.includes(key)) continue
      if (body instanceof Response) return body.clone()
      if (typeof body === 'string') return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch
}
const ROUTES = {
  'hn.algolia.com': HN,
  'api.github.com': GITHUB,
  'api.bilibili.com': BILI,
  'example.com/model': OG_HTML,
  'example.com/rune': OG_HTML,
  'cdn.test': IMAGE,
  'hdslb.com': IMAGE,
}

describe('起手页热点源', () => {
  it('合并三个来源,过滤不宜作灵感的内容,各源交错排开', async () => {
    const feed = createHotFeed({ fetchImpl: mockFetch(ROUTES) })
    const topics = await feed.list()
    expect(topics.map((item) => item.title)).toEqual([
      'A tiny open-source model in the browser',
      'video-skills',
      '用 AI 做了一条会呼吸的短片',
      'Goodbye Electron: native desktop on Rune',
      'agent-runner',
      '代码生成的动态字设计',
    ])
    const [hn, gh, bili] = topics
    expect(hn).toMatchObject({ cat: 'HN 热榜', url: 'https://example.com/model', image: '/api/hot/image/hn-1' })
    expect(hn!.note).toMatch(/^320 分 · \d+ 小时前$/)
    expect(gh).toMatchObject({ cat: 'GitHub 趋势', note: '1200星 · TypeScript', image: '/api/hot/image/gh-11' })
    expect(gh!.say).toContain('acro/video-skills')
    expect(bili).toMatchObject({ cat: 'B站热门', note: '128.7 万播放 · 短片', image: '/api/hot/image/bili-BV1a' })
    expect(topics.every((item) => item.title && item.say && item.note && item.image)).toBe(true)
    expect(topics.some((item) => /Election|总理|吃火锅|exploit/.test(item.title))).toBe(false)
    // 封面图走本工作台转发,不把外部地址直接丢给页面
    expect(await feed.image('hn-1')).toMatchObject({ type: 'image/png' })
    expect(await feed.image('bili-BV1a')).toMatchObject({ type: 'image/png' })
    expect(await feed.image('nope')).toBeNull()
  })

  it('缓存热点结果,过期后重新抓取', async () => {
    const calls: string[] = []
    const feed = createHotFeed({ fetchImpl: mockFetch(ROUTES, calls), cacheMs: 60_000 })
    const first = await feed.list()
    const callsAfterFirst = calls.length
    const second = await feed.list()
    expect(calls.length).toBe(callsAfterFirst)
    expect(second).toEqual(first)
    expect(second[0]!.image).toBe('/api/hot/image/hn-1')
    const uncached = createHotFeed({ fetchImpl: mockFetch(ROUTES, calls), cacheMs: 0 })
    await uncached.list()
    expect(calls.length).toBe(callsAfterFirst * 2)
  })

  it('单个来源失败不影响其它来源', async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('hn.algolia.com') || url.includes('example.com')) return new Response('down', { status: 503 })
      if (url.includes('api.github.com')) return new Response(JSON.stringify(GITHUB), { status: 200 })
      return new Response(JSON.stringify(BILI), { status: 200 })
    }) as unknown as typeof fetch
    const topics = await createHotFeed({ fetchImpl }).list()
    expect(topics.some((item) => item.cat === 'GitHub 趋势')).toBe(true)
    expect(topics.some((item) => item.cat === 'B站热门')).toBe(true)
    expect(topics.some((item) => item.cat === 'HN 热榜')).toBe(false)
  })

  it('全部来源都抓不到时退回离线精选', async () => {
    const failing = (async () => new Response('offline', { status: 502 })) as unknown as typeof fetch
    const topics = await createHotFeed({ fetchImpl: failing }).list()
    expect(topics).toEqual(FALLBACK_HOT)
    expect(topics.length).toBeGreaterThanOrEqual(4)
  })

  it('优秀案例:读本地风格包里的样片,带真画面与故事钩子;没装包时为空', () => {
    expect(listShowcase({ lemoLib: '/nonexistent-lemo-lib' })).toEqual([])
    const lib = mkdtempSync(join(tmpdir(), 'motionshot-lemo-'))
    try {
      const style = join(lib, 'styles/demo-style')
      mkdirSync(style, { recursive: true })
      writeFileSync(join(style, 'STYLE.md'), '# 风格')
      writeFileSync(join(style, 'poster.jpg'), 'jpg')
      writeFileSync(join(style, 'style.json'), JSON.stringify({ slug: 'demo-style', num: '01', cn: '萤火光点', en: 'Firefly', category_cn: '发光线条', film: 'Shine Back', film_cn: '你亮，我就亮', line_cn: '女孩用最后一只萤火虫问遍整片黑夜。', dur: 50.6 }))
      const items = listShowcase({ lemoLib: lib })
      expect(items).toEqual([expect.objectContaining({
        id: 'style-demo-style',
        title: '你亮，我就亮',
        cat: '优秀案例',
        note: '萤火光点 · 51 秒 · 发光线条',
        desc: '女孩用最后一只萤火虫问遍整片黑夜。',
        imageUrl: `/api/style-frame/${encodeURIComponent('guide:lemo-style-demo-style')}`,
      })])
      expect(items[0]!.say).toContain('《你亮，我就亮》')
    } finally {
      rmSync(lib, { recursive: true, force: true })
    }
  })
})

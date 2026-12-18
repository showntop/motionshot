// @motionshot/studio — 起手页的「灵感」来源:全网热点(带真图)与本地优秀案例。
// 热点按来源分别抓、合成一组可开拍的选题;某一源挂了不影响其它源,全都抓不到时退回离线精选。
// 结果在进程内短缓存;外部图片只在命中时由 /api/hot/image/<id> 转发,不暴露任意 URL 代理。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { lemoLibOf, lemoStyleFrame, type ReferenceOptions } from '@motionshot/guides'

export interface HotTopic {
  id: string
  title: string
  /** 卡片左上角的来源标签,如 HN 热榜 / GitHub 趋势 / B站热门 */
  cat: string
  /** 片名下面的一行小字:热度、时长或分类 */
  note: string
  /** 点卡片后填进输入框的那句话 */
  say: string
  /** 可选的一句话看点(案例卡用) */
  desc?: string
  /** 外部封面图在本工作台上的地址 */
  image?: string
  url?: string
}

interface RawTopic extends Omit<HotTopic, 'image'> {
  imageSource?: string
  imageReferer?: string
}

export interface HotFeedOptions {
  fetchImpl?: typeof fetch
  /** 缓存多久;缺省 20 分钟 */
  cacheMs?: number
  /** 单个来源的超时;缺省 4 秒 */
  timeoutMs?: number
}

export interface HotImage {
  data: Buffer
  type: string
}

export interface HotFeed {
  list(): Promise<HotTopic[]>
  image(id: string): Promise<HotImage | null>
}

/** 政治、色情、暴力、攻击类内容不进入创作灵感 */
const BLOCKED = /(?:选举|总统|总理|议会|国会|政府|政变|战争|军队|导弹|制裁|地缘|外交|以色列|巴勒斯坦|乌克兰|俄罗斯|特朗普|拜登|台湾|香港|新疆|西藏|\b(?:election|president|prime minister|parliament|congress|senate|government|politics|political|legislation|bill [a-z]-?\d+|geopolit\w*|war|military|missile|sanction\w*|israel|palestine|ukraine|russia|trump|biden|taiwan|hong kong|xinjiang|tibet|epstein|porn|nsfw|nude|gore|suicide|malware|exploit|vulnerab\w*|0-day)\b)/i

/** HN 上只留科技、AI、创作相关的话题,不把求助帖或无关社会新闻塞进来 */
const TECH_WORDS = /\b(?:AI|LLM|GPT|Claude|Gemini|Mistral|model|agent|code|coding|program\w*|developer|software|open[- ]source|browser|web|app|tool|chip|GPU|CPU|robot\w*|startup|design|render\w*|video|animation|Python|Rust|Golang|\bGo\b|JavaScript|TypeScript|Linux|API|database|security|cloud|server|hardware|engine|framework|Electron|LTE|ESP32)\b/i

/** 离线时也有具体可拍的科技热点,不退回空列表 */
export const FALLBACK_HOT: HotTopic[] = [
  {
    id: 'fallback-agent-desktop',
    title: 'AI Agent 开始替你操作电脑',
    cat: '热点精选',
    note: 'AI 热点 · 30 秒竖屏',
    say: '做一支 30 秒竖屏科技短片,讲清「AI Agent 开始替你操作电脑」这一件事:先演示一个反常识的瞬间——鼠标自己动起来把活干完,再用三步说清它怎么看见屏幕、怎么决定下一步、什么时候会把事办砸,结尾落一句能被记住的话。',
  },
  {
    id: 'fallback-edge-ai',
    title: '一个小模型跑进了浏览器',
    cat: '热点精选',
    note: '端侧 AI · 25 秒横屏',
    say: '做一支 25 秒横屏科技短片,主题「一个小模型跑进了浏览器」:用一张会呼吸的流程图讲清模型如何塞进几百 MB、断网也能回答、代价是什么,数字要具体,结尾出现「算力回到你手里」。',
  },
  {
    id: 'fallback-robot-factory',
    title: '机器人第一次进厂上班',
    cat: '热点精选',
    note: '具身智能 · 30 秒横屏',
    say: '做一支 30 秒横屏科技短片,讲「机器人第一次进厂上班」:先给一个它笨拙抓错零件的镜头,再切到它学会之后的速度对比,用两三句话说明它离真正替代工人还差什么,结尾不喊口号。',
  },
  {
    id: 'fallback-open-video-model',
    title: '开源视频模型又更新了',
    cat: '热点精选',
    note: '开源 AI · 20 秒竖屏',
    say: '做一支 20 秒竖屏科技短片,讲「开源视频模型又更新了」这一件事:用同一句提示词在三个版本之间快速切换对比,指出这一代真正变好的一点和仍然崩坏的一点,结尾落一句「开源把它拉回了同一张桌子」。',
  },
  {
    id: 'fallback-code-video',
    title: '代码画出来的片头有多稳',
    cat: '热点精选',
    note: '创作案例 · 15 秒横屏',
    say: '做一支 15 秒横屏片头,主题是「用代码逐帧画一支片子」:深色底上一束光扫出题目,数字与线条按同一套缓动出现,最后收成一个干净的标记,不用任何素材图。',
  },
  {
    id: 'fallback-gpu-price',
    title: '算力账单这一年涨了多少',
    cat: '热点精选',
    note: '数据短片 · 25 秒竖屏',
    say: '做一支 25 秒竖屏数据短片,主题「算力账单这一年涨了多少」:三条横向账单条依次长出来对比训练、推理和存储的成本变化,数字滚动到位,配一行短字幕,结尾落「贵的不是模型,是反复重来」。',
  },
  {
    id: 'fallback-ai-short-film',
    title: '一条爆火 AI 短片的幕后拆解',
    cat: '热点精选',
    note: '优秀案例 · 40 秒竖屏',
    say: '做一支 40 秒竖屏拆解短片,主题「一条爆火 AI 短片的幕后拆解」:按开场钩子、画面密度、节奏切点、结尾记忆点四层逐帧放大,每层只讲一个可复用的做法,最后总结成三张卡片。',
  },
  {
    id: 'fallback-type-motion',
    title: '为什么 AI 做的动态字总像广告',
    cat: '热点精选',
    note: '设计观察 · 20 秒竖屏',
    say: '做一支 20 秒竖屏动态字短片,讲「为什么 AI 做的动态字总像广告」:同一句话分别用匀速、打字机、弹簧三种节奏演一遍,让观众自己看出差别,结尾落一句「节奏不是装饰,是语气」。',
  },
]

function clean(text: unknown): string {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
}

async function getJson(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; MotionshotStudio/1.0)' },
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

function formatAge(iso: unknown): string {
  if (typeof iso !== 'string') return ''
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return ''
  const hours = Math.max(1, Math.round((Date.now() - time) / 3_600_000))
  return hours >= 24 ? `${Math.round(hours / 24)} 天前` : `${hours} 小时前`
}

/** 文章页的 og:image / twitter:image;拿不到就别把这条放进热点卡,免得只剩文字 */
async function ogImage(fetchImpl: typeof fetch, pageUrl: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(pageUrl, {
      headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'Mozilla/5.0 (compatible; MotionshotStudio/1.0)' },
      signal: controller.signal,
    })
    if (!response.ok) return null
    const html = (await response.text()).slice(0, 200_000)
    for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
      if (!/(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image)["']/i.test(tag)) continue
      const content = /content=["']([^"']+)["']/i.exec(tag)?.[1]
      if (!content) continue
      try {
        const resolved = new URL(content, pageUrl)
        if (resolved.protocol === 'https:' || resolved.protocol === 'http:') return resolved.href
      } catch {
        // 认不出的链接跳过
      }
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Hacker News 首页热榜:英文科技圈正在讨论、并且带得了配图的事 */
async function hackerNewsTopics(fetchImpl: typeof fetch, timeoutMs: number): Promise<RawTopic[]> {
  const data = await getJson(fetchImpl, 'https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=24', timeoutMs)
  const hits = Array.isArray((data as { hits?: unknown })?.hits) ? ((data as { hits: Array<Record<string, unknown>> }).hits) : []
  const candidates = hits
    .filter((hit) => {
      const title = clean(hit.title)
      const link = clean(hit.url)
      return title && link && TECH_WORDS.test(title) && !BLOCKED.test(title)
    })
    .slice(0, 6)
  const withImages = await Promise.all(candidates.map(async (hit) => {
    const title = clean(hit.title)
    const url = clean(hit.url)
    const image = await ogImage(fetchImpl, url, Math.min(2_500, timeoutMs))
    return image ? { hit, title, url, image } : null
  }))
  return withImages
    .filter((entry): entry is { hit: Record<string, unknown>; title: string; url: string; image: string } => entry !== null)
    .slice(0, 4)
    .map(({ hit, title, url, image }) => {
      const points = typeof hit.points === 'number' ? Math.round(hit.points) : 0
      const age = formatAge(hit.created_at)
      return {
        id: `hn-${clean(hit.objectID) || title}`,
        title,
        cat: 'HN 热榜',
        note: [`${points} 分`, age].filter(Boolean).join(' · '),
        url,
        imageSource: image,
        say: `做一支 30 秒竖屏科技短片,讲清今天 HN 热榜上的「${title}」这一件事:先用一个具体事实或反差开场,再用三步说清它是什么、为什么现在值得关注、对普通人意味着什么,结尾落一句能被记住的话。先核实事实再用画面讲出来。`,
      }
    })
}

function formatCount(value: unknown): string {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  if (n >= 1e8) return `${(n / 1e8).toFixed(1)} 亿`
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`
  return String(Math.round(n))
}

/** B 站热门里挑适合当短片灵感的分区:动画、短片、设计、影视、音乐、知识、科技 */
const BILI_CATS = new Set(['科技', '数码', '知识', '科学科普', '人工智能', '计算机技术', '设计·创意', '短片', '影视剪辑', '动画', '国产动画', '音乐', 'MV', '预告·资讯', '同人·手书', 'MMD·3D'])

async function bilibiliTopics(fetchImpl: typeof fetch, timeoutMs: number): Promise<RawTopic[]> {
  const data = await getJson(fetchImpl, 'https://api.bilibili.com/x/web-interface/popular?ps=50&pn=1', timeoutMs)
  const list = (data as { data?: { list?: unknown } })?.data?.list
  if (!Array.isArray(list)) return []
  return (list as Array<Record<string, unknown>>)
    .filter((video) => {
      const title = clean(video.title)
      const cat = clean(video.tname)
      return title.length >= 4 && cat && BILI_CATS.has(cat) && !BLOCKED.test(title)
    })
    .slice(0, 4)
    .map((video) => {
      const title = clean(video.title)
      const tname = clean(video.tname)
      const stat = (video.stat ?? {}) as Record<string, unknown>
      const views = formatCount(stat.view)
      const pic = clean(video.pic)
      const imageSource = pic ? pic.replace(/^http:/, 'https:') : undefined
      return {
        id: `bili-${clean(video.bvid) || title}`,
        title,
        cat: 'B站热门',
        note: [`${views}播放`, tname].join(' · '),
        url: clean(video.bvid) ? `https://www.bilibili.com/video/${clean(video.bvid)}` : undefined,
        ...(imageSource ? { imageSource, imageReferer: 'https://www.bilibili.com/' } : {}),
        say: `参考 B 站热门${tname}《${title}》的选题和节奏,做一支 30 秒竖屏短片,把这件事讲清楚:先抛出现象,再拆开原因,最后落一个能让人记住的结论;不照搬原作画面,做你自己的版本。`,
      }
    })
}

/** GitHub 最近一周冒头的 AI / Agent / LLM 开源项目;封面用仓库的社交卡片 */
async function githubTopics(fetchImpl: typeof fetch, timeoutMs: number): Promise<RawTopic[]> {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)
  const query = encodeURIComponent(`AI OR agent OR LLM created:>${since}`)
  const data = await getJson(fetchImpl, `https://api.github.com/search/repositories?q=${query}&sort=stars&order=desc&per_page=12`, timeoutMs)
  const items = (data as { items?: unknown })?.items
  if (!Array.isArray(items)) return []
  return (items as Array<Record<string, unknown>>)
    .filter((repo) => {
      const full = clean(repo.full_name)
      const desc = clean(repo.description)
      return full && !BLOCKED.test(full) && !BLOCKED.test(desc)
    })
    .slice(0, 4)
    .map((repo) => {
      const full = clean(repo.full_name)
      const name = clean(repo.name) || full
      const repoId = typeof repo.id === 'number' || typeof repo.id === 'string' ? String(repo.id) : full
      const desc = clean(repo.description)
      const stars = typeof repo.stargazers_count === 'number' ? Math.round(repo.stargazers_count) : 0
      const language = clean(repo.language)
      const url = clean(repo.html_url) || `https://github.com/${full}`
      return {
        id: `gh-${repoId}`,
        title: name,
        cat: 'GitHub 趋势',
        note: [`${formatCount(stars)}星`, language || '开源'].join(' · '),
        url,
        imageSource: `https://opengraph.githubassets.com/1/${full}`,
        say: `做一支 25 秒横屏科技短片,介绍 GitHub 上这一周冒头的开源项目「${full}」${desc ? `(${desc})` : ''}:用三张画面讲清它解决什么问题、怎么做的、为什么现在值得看,结尾落项目名和一句口号。`,
      }
    })
}

export function createHotFeed(options: HotFeedOptions = {}): HotFeed {
  const fetchImpl = options.fetchImpl ?? fetch
  const cacheMs = options.cacheMs ?? 20 * 60_000
  const timeoutMs = options.timeoutMs ?? 4_000
  let cached: { at: number; ttl: number; topics: HotTopic[]; images: Map<string, { url: string; referer?: string }> } | null = null
  let pending: Promise<HotTopic[]> | null = null
  const decorate = (topics: HotTopic[], images: Map<string, { url: string; referer?: string }>): HotTopic[] =>
    topics.map((topic) => (images.has(topic.id) ? { ...topic, image: `/api/hot/image/${encodeURIComponent(topic.id)}` } : topic))

  async function load(): Promise<{ topics: HotTopic[]; images: Map<string, { url: string; referer?: string }> }> {
    const sources = await Promise.allSettled([
      hackerNewsTopics(fetchImpl, timeoutMs),
      githubTopics(fetchImpl, timeoutMs),
      bilibiliTopics(fetchImpl, timeoutMs),
    ])
    const raw: RawTopic[] = []
    const seen = new Set<string>()
    // 各源交错排开,换一批时不会连续看到同一来源
    for (let index = 0; index < 4; index += 1) {
      for (const result of sources) {
        if (result.status !== 'fulfilled') continue
        const item = result.value[index]
        if (!item) continue
        const key = item.title.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        raw.push(item)
      }
    }
    if (!raw.length) {
      if (cached?.topics.length) return { topics: cached.topics, images: cached.images }
      return { topics: FALLBACK_HOT, images: new Map() }
    }
    const images = new Map<string, { url: string; referer?: string }>()
    const topics = raw.map(({ imageSource, imageReferer, ...topic }): HotTopic => {
      if (imageSource) images.set(topic.id, { url: imageSource, ...(imageReferer ? { referer: imageReferer } : {}) })
      return topic
    })
    return { topics, images }
  }

  return {
    async list() {
      if (cached && Date.now() - cached.at < cached.ttl) return decorate(cached.topics, cached.images)
      if (!pending) {
        pending = load()
          .then(({ topics, images }) => {
            // 全网都抓不到时不要把离线精选缓存太久,稍后再重试
            const ttl = topics === FALLBACK_HOT ? Math.min(cacheMs, 60_000) : cacheMs
            cached = { at: Date.now(), ttl, topics, images }
            return decorate(topics, images)
          })
          .finally(() => { pending = null })
      }
      return pending
    },
    async image(id) {
      const entry = cached?.images.get(id)
      if (!entry) return null
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 8_000)
      try {
        const response = await fetchImpl(entry.url, {
          headers: {
            accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
            'user-agent': 'Mozilla/5.0 (compatible; MotionshotStudio/1.0)',
            ...(entry.referer ? { referer: entry.referer } : {}),
          },
          signal: controller.signal,
        })
        if (!response.ok) return null
        const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
        if (!type.startsWith('image/')) return null
        const data = Buffer.from(await response.arrayBuffer())
        if (!data.length || data.length > 8 * 1024 * 1024) return null
        return { data, type }
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

export interface ShowcaseItem {
  id: string
  title: string
  cat: string
  note: string
  desc: string
  say: string
  imageUrl: string
}

/**
 * 本地优秀的风格样片(外部风格包里的案例):每张卡有真画面、片名、题材与一句故事钩子。
 * 没装风格包时返回空,前端继续用热点与内置兜底;不复制包里的任何图片与文案进产品。
 */
export function listShowcase(options: ReferenceOptions = {}, limit = 24): ShowcaseItem[] {
  const lib = lemoLibOf(options)
  if (!lib || !existsSync(lib)) return []
  const stylesDir = join(lib, 'styles')
  if (!existsSync(stylesDir)) return []
  const items: Array<ShowcaseItem & { order: string }> = []
  for (const slug of readdirSync(stylesDir).sort()) {
    if (slug.startsWith('_')) continue
    const dir = join(stylesDir, slug)
    try {
      if (!statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    const metaFile = join(dir, 'style.json')
    if (!existsSync(metaFile)) continue
    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(readFileSync(metaFile, 'utf8')) as Record<string, unknown>
    } catch {
      continue
    }
    const frame = lemoStyleFrame(`guide:lemo-style-${slug}`, options)
    if (!frame) continue
    const film = clean(meta.film_cn) || clean(meta.film) || slug
    const style = clean(meta.cn) || clean(meta.en) || slug
    const category = clean(meta.category_cn) || clean(meta.category_en)
    const line = clean(meta.line_cn) || clean(meta.line)
    const dur = typeof meta.dur === 'number' && meta.dur > 0 ? Math.round(meta.dur) : null
    const note = [style, dur ? `${dur} 秒` : '', category].filter(Boolean).join(' · ')
    const say = `参考优秀案例《${film}》(${style}风格${category ? `,${category}` : ''})${line ? `:${line}` : ''} 做一支原创短片,沿用它的叙事结构与视觉语言,换一个你自己的主题,不照搬原片镜头。`
    items.push({
      id: `style-${slug}`,
      title: film,
      cat: '优秀案例',
      note,
      desc: line,
      say,
      imageUrl: `/api/style-frame/${encodeURIComponent(`guide:lemo-style-${slug}`)}`,
      order: clean(meta.num) || slug,
    })
  }
  if (!items.length) return []
  // 按包里编号排序后均匀抽样,保证不同题材的案例都能露脸
  items.sort((a, b) => a.order.localeCompare(b.order, 'en', { numeric: true }))
  if (items.length <= limit) return items.map(({ order: _order, ...item }) => item)
  const stride = items.length / limit
  const picked: ShowcaseItem[] = []
  for (let index = 0; index < limit; index += 1) {
    const { order: _order, ...item } = items[Math.floor(index * stride)]!
    picked.push(item)
  }
  return picked
}

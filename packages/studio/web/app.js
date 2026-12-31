// Motionshot 工作台 — 零构建前端。所有状态来自服务端(工作区列表与每部片子的状态接口),
// 这里只负责渲染与交互:不猜镜数、不替 agent 做决定。
'use strict'

const $ = (id) => document.getElementById(id)
const ic = (id, cls = 'ic ic-sm') => `<svg class="${cls}"><use href="#${id}"/></svg>`
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
const pct = (ratio) => `${Math.max(0, Math.min(100, ratio * 100))}%`

const S = {
  library: null,
  /** 服务端 cases/ 下的真实案例(带示例片);没有时首页退回内置灵感 */
  cases: null,
  /** 起手页与首页的全网热点:服务端抓不到时为空,退回内置例子 */
  hot: null,
  /** 本地优秀案例(外部风格包的样片):带真画面与故事钩子 */
  showcase: null,
  workspace: null,
  film: null,
  state: null,
  /** 制作进度(按片子里的实物算):状态接口给一份,每个工具事件再刷新 */
  progress: null,
  /** 当前看的是工作区页(聊共同约束、开片子)还是某部片子 */
  scope: 'film',
  /** 工作区层的状态(工作区页用) */
  wstate: null,
  /** 风格库层的状态(风格库页用) */
  sstate: null,
  /** 风格库页面当前选中的条目 id */
  stylePick: null,
  /** 风格库页左侧当前看的来源(我的 / 内置 / Lemo)、搜索词与参考项选中 id;null 表示按有没有自己的条目决定 */
  styleRefTab: null,
  styleRefQuery: '',
  styleRefPick: null,
  /** 这一轮的第一条消息正在等草稿工作区建出来 */
  sending: false,
  /** agent 在这一轮里新开的片子:只留一句「开好了」,去不去由人点,不自动切走 */
  pendingFilm: null,
  /** 新开的片子要不要把「开工」递过去(只有正常收尾才算) */
  pendingFilmKickoff: false,
  /** 首页:开始做新片子或新项目 */
  home: true,
  /** 设置页:整页,不盖在弹窗上;离开后回到进来之前的那一页 */
  settings: false,
  /** 首页输入框上方:做一支片子,还是建一个项目 */
  askMode: 'film',
  /** 首页的灵感是否全部展开 */
  homeAll: false,
  /** 左侧栏是否收起 */
  sbCollapsed: false,
  /** 侧栏展开了哪些工作区。和当前打开的页面分开,首页也能把树打开看看 */
  openTrees: new Set(),
  /** 对话里展开了哪些工具记录。刷新消息时按同一组的位置还原 */
  openTools: new Set(),
  /** 方案选择页当前看的是第几个方案 */
  planIndex: 0,
  /** 空片子的起手页当前展示哪一批例子 */
  caseBatch: 0,
  /** 返修位置:时间段、镜头、单帧或画面框 */
  targets: [],
  /** 还没发送的参考:图片随这句话进模型,视频只留路径 */
  refs: [],
  tlMode: 'full',
  zoom: 100,
  /** 播放器显示成片还是实时预览 */
  view: null,
  /** 这一轮进行中从事件流拼出来的对话 */
  live: [],
  streaming: false,
  /** 此刻在途的一步:{ kind: 'model' } 或 { kind: 'tool', name, args };开工时记下,结果回来就清掉 */
  inflight: null,
  /** 这一轮开工的时刻:制作面板用它算已运行多久;不知道(比如刷新进来)就从现在算 */
  roundStart: null,
  /** 进度卡是否收起成画面角上的圆形进度 */
  makeCollapsed: false,
  /** 舞台上的确认卡是否收起成一条细栏;记着是哪一次挂起,换一次就重新展开 */
  askCollapsed: false,
  askKey: '',
  /** 这部片子的事件订阅与已收到的最后一条事件序号 */
  es: null,
  lastId: 0,
  /** 断线后的那一轮检查正在跑 */
  checking: false,
  /** 后台任务(并行写镜头、按段推进)正在按状态轮询 */
  watching: false,
  /** 上一回没联系上工作台 */
  offline: false,
  /** 用户这句话已经先画在对话里了:这一轮的第一条"用户说了什么"事件不再重复画 */
  echo: false,
  /** 这一轮是用户在这个页面发起的(不是路过看到别处正在进行的一轮) */
  ownRound: false,
  /** 返修态:只有打开时才把选中的帧、时间段、镜头、画面框加入返修位置 */
  markMode: false,
  /** 「返修怎么用」说明卡开着 */
  markTip: false,
  /** 文案页划词后的浮条/面板:批注、快改或选候选 */
  docFloat: null,
  /** 快改替换过的拍:拍 id → 替换时的内容指纹;用来标「待核事实」,agent 或人手改后自动失效 */
  factCheck: new Map(),
  /** 文案页:当前选中的拍、正在编辑的字段、批注栏开关与聚焦的批注、预演播放 */
  docBeat: null,
  docEditField: null,
  docNoteFocus: null,
  docPreambleOpen: false,
  docPlaying: false,
  docPlayTime: 0,
  /** 分镜与关键帧确认页:当前选中镜、每镜意见、单图/宫格/只看关键帧与当前对应哪一次确认 */
  lookBeat: null,
  lookNotes: {},
  lookKey: '',
  lookOnlyStill: false,
  lookGrid: false,
  lookStillAt: {},
  lookOpinionOpen: false,
}
const clock = { t: 0, total: 0, playing: false }
let docPlayRaf = 0
const STATUS = { busy: 'In progress', waiting: 'Waiting on you', ready: 'Film delivered', cut: 'Cut · not rendered', empty: 'Not started' }
/** 片子条上的一行状态,比大段状态短,免得把标签撑宽 */
const FILM_STATUS = { busy: 'In progress', waiting: 'Waiting on you', ready: 'Film delivered', cut: 'Cut · not rendered', empty: 'Not started' }
const STAGE = { treatment: 'Style & story', script: 'Script', look: 'Shots & keyframes', sample: 'Sample' }

async function api(path, body, method) {
  const init = body === undefined
    ? method ? { method } : {}
    : { method: method ?? 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  const res = await fetch(path, init)
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.error) throw new Error(data.error || `${res.status} ${res.statusText}`)
  return data
}

/** 改工作区层的信息用 PATCH(只动提到的字段) */
async function patch(path, body) {
  const res = await fetch(path, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.error) throw new Error(data.error || `${res.status} ${res.statusText}`)
  return data
}

/** 读文件成 base64(去掉 data: 前缀),上传素材与封面用 */
const fileBase64 = (file) =>
  new Promise((done, fail) => {
    const reader = new FileReader()
    reader.onload = () => done(String(reader.result).split(',')[1] ?? '')
    reader.onerror = fail
    reader.readAsDataURL(file)
  })

let toastTimer = null
function toast(message) {
  const node = $('toast')
  node.textContent = message
  node.classList.add('on')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => node.classList.remove('on'), 4500)
}

/** fmt(4.23) → 00:04.2 */
function fmt(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const whole = Math.floor(safe)
  return `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}.${Math.floor((safe - whole) * 10)}`
}
/** 落盘时间 00:07 */
const wallClock = (ms) => new Date(ms).toTimeString().slice(0, 5)
const allClips = () => (S.state?.film?.tracks ?? []).flatMap((track) => track.clips)
const findClip = (id) => allClips().find((clip) => clip.id === id)
const issuesOf = (clipId) => (S.state?.issues ?? []).filter((issue) => issue.clipId === clipId)
const statePath = (action = '') => `/api/workspaces/${S.workspace}/films/${S.film}${action ? `/${action}` : ''}`
/** 当前这一层的状态:工作区页、风格库页还是某部片子 */
const scopeState = () => (S.scope === 'workspace' ? S.wstate : S.scope === 'styles' ? S.sstate : S.state)
/** 当前这一层的接口:工作区层没有 /films/<片子> 那一段;风格库是库级的单例接口 */
const scopePath = (action = '') => (S.scope === 'workspace' ? `/api/workspaces/${S.workspace}` : S.scope === 'styles' ? '/api/styles' : statePath()) + (action ? `/${action}` : '')
/** p:片段内的相对位置(0–1),胶片条按它取同一段素材的不同时刻;不给就是开头那一帧 */
const thumbUrl = (clipId, p) => `${statePath('thumb')}?clip=${encodeURIComponent(clipId)}${p === undefined ? '' : `&p=${p.toFixed(3)}`}`
const fileUrl = (ref) => `/files/${S.workspace}/${S.film}/${ref}`

// ───────── 导航 ─────────
async function loadLibrary() {
  S.library = await api('/api/library')
}

async function open(workspace, film, options = {}) {
  const entry = S.library?.workspaces.find((item) => item.name === workspace)
  if (!entry) return
  const target = film && entry.films.some((item) => item.name === film) ? film : entry.films[0]?.name
  // 还没有片子:落到工作区页
  if (!target) return openWorkspace(workspace)
  S.settings = false
  S.home = false
  S.scope = 'film'
  S.workspace = workspace
  S.openTrees.add(workspace)
  S.film = target
  S.wstate = null
  S.sstate = null
  S.targets = []
  S.refs = []
  S.openTools.clear()
  S.live = []
  S.inflight = null
  S.roundStart = null
  S.makeCollapsed = false
  S.askCollapsed = false
  S.askKey = ''
  S.pendingFilm = null
  S.pendingFilmKickoff = false
  S.docFloat = null
  S.factCheck.clear()
  S.lookBeat = null
  S.lookNotes = {}
  S.lookKey = ''
  S.lookOnlyStill = false
  S.lookGrid = false
  S.lookStillAt = {}
  S.lookOpinionOpen = false
  resetDocView()
  pausePlayback()
  // 返修态是某一部片子的:换片或回工作区就退出,免得在新片子上误加返修位置
  if (S.markMode) setMarkMode(false)
  localStorage.setItem('motionshot.selection', JSON.stringify({ workspace, film: target }))
  // 换了片子:上一部的事件不再看。它那边还在跑的一轮照常进行,这里只按落盘的状态显示
  if (S.streaming) {
    S.streaming = false
    S.livePause = null
    S.liveError = null
  }
  unsubscribe()
  // 上一部的状态立刻清掉:切换期间不会拿旧片子的内容顶在新片子的位置上
  S.state = null
  S.progress = null
  S.view = null
  $('scriptView')?.replaceChildren()
  $('lookView')?.replaceChildren()
  renderAll()
  await reload()
  const attached = attach()
  // 刚由工作区 agent 开出来的片子:等订阅接好,直接把开工的话发过去
  if (options.kickoff) {
    await attached
    await kickoffFilm()
  } else {
    void attached
  }
}

/** 交接:新片子是 agent 刚从工作区开出来的,用它自己的 brief/主题把第一句话发出去,不用人再打一遍 */
function filmKickoffMessage(st) {
  const title = st?.title || S.film || '这一部'
  const topic = String(st?.topic ?? '').trim()
  const brief = String(st?.brief ?? '').trim()
  const seed = topic || (brief.length > 64 ? `${brief.slice(0, 64)}…` : brief)
  const variant = st?.variantOf ? '这是变体,只改需要改的地方,其他照旧。' : ''
  return `开始做《${title}》${seed ? `:${seed}` : ''}。${variant}这一部已经开好了,直接做这一部,不要再开新片;工作区设定和这一集的方向都定了,缺的信息一次问清,然后往下推进。`
}

async function kickoffFilm() {
  const st = scopeState()
  if (!st || S.scope !== 'film' || S.streaming || st.busy || st.pending) return
  if ((st.conversation ?? []).length > 0) return
  if (!S.library?.llm) return
  const seed = String(st.topic ?? '').trim() || String(st.brief ?? '').trim()
  if (!seed) return
  $('draft').value = filmKickoffMessage(st)
  await send({ handoff: true })
}

/** 打开工作区页:共同约束、片子列表与工作区层的对话 */
async function openWorkspace(workspace) {
  const entry = S.library?.workspaces.find((item) => item.name === workspace)
  if (!entry) return
  S.settings = false
  S.home = false
  S.scope = 'workspace'
  S.workspace = workspace
  S.openTrees.add(workspace)
  S.film = null
  S.state = null
  S.progress = null
  S.sstate = null
  S.targets = []
  S.refs = []
  S.openTools.clear()
  S.live = []
  S.inflight = null
  S.roundStart = null
  S.makeCollapsed = false
  S.askCollapsed = false
  S.askKey = ''
  S.pendingFilm = null
  S.pendingFilmKickoff = false
  S.docFloat = null
  S.factCheck.clear()
  S.lookBeat = null
  S.lookNotes = {}
  S.lookKey = ''
  S.lookOnlyStill = false
  S.lookGrid = false
  S.lookStillAt = {}
  S.lookOpinionOpen = false
  resetDocView()
  pausePlayback()
  // 返修态属于刚才那部片子:回到工作区就退出
  if (S.markMode) setMarkMode(false)
  localStorage.setItem('motionshot.selection', JSON.stringify({ workspace }))
  if (S.streaming) {
    S.streaming = false
    S.livePause = null
    S.liveError = null
  }
  unsubscribe()
  // 上一部的状态立刻清掉:切换期间不会拿旧片子的内容顶在新片子的位置上
  S.wstate = null
  S.view = null
  $('scriptView')?.replaceChildren()
  $('wsPage').scrollTop = 0
  renderAll()
  await reload()
  void attach()
}

/** 打开风格库页:库级(跨工作区),左边条目、中间预览、右边对话 */
async function openStyles() {
  S.settings = false
  S.home = false
  S.scope = 'styles'
  S.workspace = null
  S.film = null
  S.state = null
  S.progress = null
  S.wstate = null
  S.targets = []
  S.refs = []
  S.openTools.clear()
  S.live = []
  S.inflight = null
  S.roundStart = null
  S.makeCollapsed = false
  S.askCollapsed = false
  S.askKey = ''
  S.pendingFilm = null
  S.pendingFilmKickoff = false
  S.docFloat = null
  S.factCheck.clear()
  S.lookBeat = null
  S.lookNotes = {}
  S.lookKey = ''
  S.lookOnlyStill = false
  S.lookGrid = false
  S.lookStillAt = {}
  S.lookOpinionOpen = false
  resetDocView()
  pausePlayback()
  S.styleRefTab = null
  S.styleRefQuery = ''
  if (S.markMode) setMarkMode(false)
  localStorage.setItem('motionshot.selection', JSON.stringify({ styles: true }))
  if (S.streaming) {
    S.streaming = false
    S.livePause = null
    S.liveError = null
  }
  unsubscribe()
  S.sstate = null
  S.view = null
  renderAll()
  await reload()
  void attach()
}

async function reload() {
  const workspace = S.workspace
  const scope = S.scope
  const film = S.film
  if (scope !== 'styles' && (!workspace || (scope === 'film' && !film))) return
  const state = await api(scopePath())
  // 等接口回来时用户可能已经切走了:旧响应不能盖到新片子上
  if (S.workspace !== workspace || S.scope !== scope || S.film !== film) return
  // 一轮进行中别用旧状态盖掉界面(状态接口读的是磁盘,落后于事件流)
  if (!S.streaming) {
    if (S.scope === 'styles') S.sstate = state
    else if (S.scope === 'workspace') S.wstate = state
    else {
      S.state = state
      S.progress = state.progress ?? null
      // 剪辑单变了:已经不存在的镜头从返修位置里拿掉
      S.targets = S.targets.filter((target) => target.kind !== 'shot' || findClip(target.clipId))
    }
    syncAutopilot(state)
    renderAll()
  }
}

/** 列表与状态一起重读;一轮进行中状态接口落后于事件流,只更新列表 */
async function refresh() {
  try {
    await loadLibrary()
    // 草稿工作区还没落盘:没有状态可读,页面按本地那份显示
    if (!S.streaming && (S.scope === 'styles' || S.workspace)) {
      const workspace = S.workspace
      const scope = S.scope
      const film = S.film
      const state = await api(scopePath())
      if (S.workspace !== workspace || S.scope !== scope || S.film !== film) return
      if (S.scope === 'styles') S.sstate = state
      else if (S.scope === 'workspace') S.wstate = state
      else {
        S.state = state
        S.progress = state.progress ?? null
      }
      syncAutopilot(state)
    }
  } catch (error) {
    toast(`Failed to load: ${error.message}`)
  }
  renderAll()
}

/**
 * 回首页:这一轮留在后台继续,这里只断订阅。
 * 再回到这部片子时,attach() 会按落盘的状态把这一轮重新接上(服务端会补发漏掉的事件)。
 */
function goHome() {
  if ($('reelView') && !$('reelView').hidden) closeReel()
  unsubscribe()
  // 首页上没有这一轮的位置:进行中的状态一并清掉,不然首页会摆着上一部的进度和「停下」
  S.streaming = false
  S.livePause = null
  S.liveError = null
  S.ownRound = false
  S.settings = false
  S.home = true
  S.scope = 'film'
  S.workspace = null
  S.film = null
  S.state = null
  S.progress = null
  S.wstate = null
  S.sstate = null
  S.pendingFilm = null
  S.pendingFilmKickoff = false
  S.targets = []
  S.refs = []
  S.live = []
  S.inflight = null
  S.roundStart = null
  S.makeCollapsed = false
  S.askCollapsed = false
  S.askKey = ''
  S.docFloat = null
  S.factCheck.clear()
  S.lookBeat = null
  S.lookNotes = {}
  S.lookKey = ''
  S.lookOnlyStill = false
  S.lookGrid = false
  S.lookStillAt = {}
  S.lookOpinionOpen = false
  resetDocView()
  pausePlayback()
  // 回首页就把上次的落点忘掉:刷新回来还是首页,而不是又跳回那部片子
  localStorage.removeItem('motionshot.selection')
  renderAll()
  // renderAll 在首页提前收尾了:舞台浮层与输入框的「停下」得单独收,不然还挂在首页后面
  renderOverlay()
  renderComposer()
  // 列表里的状态由服务端按 session 实时算:刷一下,后台那一轮才会显示成「进行中」
  void loadLibrary().then(() => renderSidebar()).catch(() => {})
}

function renderAll() {
  const onSettings = Boolean(S.settings)
  $('home').hidden = onSettings || !S.home
  $('settingsPage').hidden = !onSettings
  app.classList.toggle('home', S.home && !onSettings)
  app.classList.toggle('settings', onSettings)
  if (S.home || S.scope !== 'film') stopMakeClock()
  renderNav()
  renderSidebar()
  // 顶栏在首页也在:空库时也能从侧栏进工作区
  renderTop()
  if (onSettings) {
    $('stageLoading').hidden = true
    return
  }
  if (S.home) {
    $('stageLoading').hidden = true
    return renderHome()
  }
  // 工作区页与风格库页:舞台与时间线都不摆
  $('wsPage').hidden = S.scope !== 'workspace'
  $('stylePage').hidden = S.scope !== 'styles'
  $('stage').hidden = S.scope === 'workspace' || S.scope === 'styles'
  if (S.scope === 'styles') {
    $('timeline').hidden = true
    $('overlay').hidden = true
    if (!S.sstate) {
      $('stageLoadingText').textContent = 'Opening the style library…'
      $('stageLoading').hidden = false
      $('stylePage').replaceChildren()
    }
    renderStyles()
    renderChat()
    return
  }
  if (S.scope === 'workspace') {
    $('timeline').hidden = true
    $('overlay').hidden = true
    // 状态还没读回来:先摆「正在打开」,别让人以为这个工作区是空的
    if (!S.wstate) {
      $('stageLoadingText').textContent = 'Opening the workspace…'
      $('stageLoading').hidden = false
      $('wsPage').replaceChildren()
    }
    renderWorkspace()
    renderChat()
    return
  }
  updateScreen()
  renderTimeline()
  renderOverlay()
  renderChat()
}

// ───────── 左侧栏:去哪儿在上,工具在下 ─────────
/** 工作区的一句描述:描述若以标题开头,只留标题后面的部分,避免两行重复 */
function workspaceDesc(workspace) {
  const brief = String(workspace?.description ?? workspace?.brief ?? '').replace(/\s+/g, ' ').trim()
  const title = String(workspace?.title ?? '').trim()
  if (!brief) return ''
  const rest = title && brief.startsWith(title) ? brief.slice(title.length).replace(/^[，,。.、;；:：\s]+/, '') : brief
  return rest.trim()
}

/** 收起/展开按钮:名字跟着状态走,悬停气泡与读屏都用它 */
function syncSbToggle() {
  const toggle = $('sbToggle')
  const label = S.sbCollapsed ? 'Expand sidebar' : 'Collapse sidebar'
  toggle.dataset.tip = label
  toggle.setAttribute('aria-label', label)
  toggle.setAttribute('aria-expanded', String(!S.sbCollapsed))
}

function renderNav() {
  $('userLine').textContent = S.library?.llm ? 'Model connected' : 'No model · browse only'
  $('userLine').classList.toggle('on', Boolean(S.library?.llm))
  $('navHome').classList.toggle('on', S.home && !S.settings)
  $('navStyles').classList.toggle('on', S.scope === 'styles' && !S.settings)
  $('navSettings').classList.toggle('on', Boolean(S.settings))
  app.classList.toggle('sb-collapsed', S.sbCollapsed)
  syncSbToggle()
}

/** 侧栏是一棵树:箭头只负责展开,名字才进入那个工作区。当前打开的会自动展开 */
function renderSidebar() {
  const list = $('wslist')
  list.replaceChildren()
  const workspaces = S.library?.workspaces ?? []
  if (!workspaces.length) {
    const empty = document.createElement('p')
    empty.className = 'wslist-empty'
    empty.textContent = 'No workspaces yet. Use the “＋” above to create one, or say on the home page what you want to make.'
    list.append(empty)
    return
  }
  for (const workspace of workspaces) {
    const here = !S.home && workspace.name === S.workspace
    if (here) S.openTrees.add(workspace.name)
    const expanded = S.openTrees.has(workspace.name)
    const active = here && S.scope === 'workspace' && !S.settings
    const cover = workspace.films.find((film) => film.thumb)?.thumb
    const tree = document.createElement('div')
    tree.className = `tree${expanded ? ' open' : ''}`
    const row = document.createElement('div')
    row.className = 'tree-row'
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'tree-toggle'
    toggle.setAttribute('aria-expanded', String(expanded))
    toggle.setAttribute('aria-label', expanded ? `Collapse ${workspace.title}` : `Expand ${workspace.title}`)
    toggle.innerHTML = ic('i-right')
    toggle.onclick = () => {
      if (S.openTrees.has(workspace.name)) S.openTrees.delete(workspace.name)
      else S.openTrees.add(workspace.name)
      renderSidebar()
    }
    const item = document.createElement('button')
    item.type = 'button'
    item.className = `wsitem${active ? ' active' : ''}`
    item.title = `${workspace.title} · ${workspace.films.length} films`
    item.innerHTML = `${cover ? `<img class="wsthumb" src="${esc(cover)}" alt="">` : `<span class="wsthumb ph">${ic('i-folder')}</span>`}<span class="wscopy"><b>${esc(workspace.title)}</b><small>${workspace.films.length} films</small></span>`
    item.onclick = () => void openWorkspace(workspace.name).catch((error) => toast(error.message))
    row.append(toggle, item)
    tree.append(row)
    if (expanded) {
      const kids = document.createElement('div')
      kids.className = 'tree-kids'
      for (const film of workspace.films) {
        const status = S.streaming && S.scope === 'film' && film.name === S.film ? 'busy' : film.status
        const node = document.createElement('button')
        node.type = 'button'
        node.className = `wsfilm${S.scope === 'film' && film.name === S.film && !S.settings ? ' active' : ''}`
        node.title = `${film.title} · ${FILM_STATUS[status] ?? ''}`
        node.innerHTML = `<i class="${esc(status)}"></i><span>${esc(film.title)}</span><small>${esc(FILM_STATUS[status] ?? '')}</small>`
        node.onclick = () => void open(workspace.name, film.name).catch((error) => toast(error.message))
        kids.append(node)
      }
      const add = document.createElement('button')
      add.type = 'button'
      add.className = 'wsfilm add'
      add.innerHTML = `${ic('i-plus')}<span>Add a film</span>`
      add.onclick = () => {
        if (S.workspace !== workspace.name || S.home) {
          void openWorkspace(workspace.name).then(() => createFilm()).catch((error) => toast(error.message))
          return
        }
        void createFilm()
      }
      kids.append(add)
      tree.append(kids)
    }
    list.append(tree)
  }
}

// ───────── 顶栏:只做定位(工作区 › 片子)与状态 ─────────
/** 空片子:既没有成片也没有剪辑单,执行文档(script.md / storyboard.md)也还没写 */
const filmIsEmpty = () => !S.state?.out && allClips().length === 0 && !S.state?.script?.exists

function renderTop() {
  const st = scopeState()
  // 工作区层的状态本身就是工作区;片子的状态里工作区是它的一个字段
  const workspace = S.scope === 'workspace' ? st : st?.workspace
  const filmTitle = !S.home && S.scope === 'film' ? st?.title ?? S.film ?? '' : ''
  $('wsTitle').textContent = S.home ? 'Pick a workspace' : S.scope === 'styles' ? 'Styles' : workspace?.title ?? '…'
  $('wsFilmTitle').textContent = filmTitle
  $('wsFilmTitle').hidden = !filmTitle
  $('wsSep').hidden = !filmTitle
  // 改片名/删片子的入口跟着当前片子走:没有片子就不摆
  $('filmMenu').hidden = !filmTitle
  // 缩略图按这部片子的画幅取一帧:关键帧是一条多帧联系表,靠这个比例裁出第一帧
  const ratio = !S.home && S.scope === 'film' && st?.film?.width && st.film.height ? st.film.width / st.film.height : null
  if (ratio) document.documentElement.style.setProperty('--thumb-ratio', String(Math.round(ratio * 10000) / 10000))
  else document.documentElement.style.removeProperty('--thumb-ratio')
  // 工作区页的大标题下面已经有一句话了,顶栏不再重复
  $('wsBrief').textContent = S.home || S.scope === 'workspace' || S.scope === 'styles' || filmTitle ? '' : workspaceDesc(workspace)
  // 视图切换只属于有内容的片子页
  $('viewSeg').hidden = S.home || S.scope !== 'film' || filmIsEmpty() || Boolean(S.state?.pending?.plans?.length)
  $('savePill').querySelector('span').textContent = S.scope === 'styles' ? `${st?.entries?.length ?? 0} styles` : st?.savedAt ? `Saved ${wallClock(st.savedAt)}` : 'No files written yet'
  $('draftPill').replaceChildren()
  // 只有工作区还没落盘时在这里提醒:片子层的改动直接落在片子里,没有"改到一半没合并"这回事
  if (st?.draft === true) {
    const pill = document.createElement('span')
    pill.className = 'draftpill'
    pill.title = 'This workspace is not on disk yet: chat, change settings, add a film or upload a cover and it gets created.'
    pill.innerHTML = '<i></i>Draft'
    $('draftPill').append(pill)
  }
}

// ───────── 首页:灵感库 ─────────
const CASE_ICONS = { Product: 'i-cam', Knowledge: 'i-book', Social: 'i-chat', Brand: 'i-clap', Data: 'i-chart', Story: 'i-film', Event: 'i-expand', Music: 'i-note', 产品: 'i-cam', 知识: 'i-book', 社交: 'i-chat', 品牌: 'i-clap', 数据: 'i-chart', 故事: 'i-film', 活动: 'i-expand', 音乐: 'i-note' }
const CASE_ARTS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
const hotIcon = (cat) => {
  if (/GitHub|开源/.test(cat)) return 'i-cpu'
  if (/B站|短片|热门/.test(cat)) return 'i-play'
  if (/HN|热榜/.test(cat)) return 'i-wand'
  return 'i-film'
}

async function loadCases() {
  try {
    S.cases = (await api('/api/cases')).cases ?? []
  } catch {
    S.cases = []
  }
}

/** 全网热点:后台拉取,不拖慢打开;到了再补进首页或起手页 */
async function loadHot() {
  try {
    const data = await api('/api/hot')
    S.hot = Array.isArray(data.topics) ? data.topics : []
  } catch {
    S.hot = []
  }
}

/** 本地优秀案例:风格包里的样片,带真实画面 */
async function loadShowcase() {
  try {
    const data = await api('/api/showcase')
    S.showcase = Array.isArray(data.items) ? data.items : []
  } catch {
    S.showcase = []
  }
}

/** 热点与优秀案例一起回来后重画摆灵感的那一页 */
async function loadExtras() {
  await Promise.all([loadHot(), loadShowcase()])
  if (S.home) renderHomeIdeas(S.askMode === 'project' ? 'project' : 'film')
  else if (!$('start').hidden) renderStart()
}

/** 首页与起手页用的例子:真实案例与优秀案例、全网热点交错排开;都没有就退回内置灵感 */
function activeCases() {
  const cases = (S.cases ?? []).map((item, index) => ({
    id: item.id,
    cat: item.tags?.[0] ?? 'Case',
    art: CASE_ARTS[index % CASE_ARTS.length],
    icon: CASE_ICONS[item.tags?.[0]] ?? 'i-film',
    tag: item.title,
    // 服务端案例的说明本身已经写了时长与画幅,不再重复拼一遍
    note: item.description || [item.seconds ? `${item.seconds}s` : '', item.orientation === 'portrait' ? 'Vertical' : item.orientation === 'landscape' ? 'Landscape' : ''].filter(Boolean).join(' · '),
    say: item.say,
    posterUrl: item.posterUrl,
    filmUrl: item.filmUrl,
  }))
  const showcase = (S.showcase ?? []).map((item, index) => ({
    id: item.id,
    cat: item.cat ?? 'Showcase',
    art: CASE_ARTS[(cases.length + index) % CASE_ARTS.length],
    icon: 'i-film',
    tag: item.title,
    note: item.note ?? '',
    desc: item.desc ?? '',
    say: item.say,
    image: item.imageUrl ?? null,
  }))
  const hot = (S.hot ?? []).map((item, index) => ({
    id: item.id ?? `hot-${index}`,
    cat: item.cat ?? 'Trending',
    art: CASE_ARTS[(cases.length + showcase.length + index) % CASE_ARTS.length],
    icon: hotIcon(item.cat ?? ''),
    tag: item.title,
    note: item.note ?? '',
    say: item.say,
    image: item.image ?? null,
    url: item.url ?? null,
  }))
  const curated = [...cases, ...showcase]
  const merged = []
  for (let index = 0; index < Math.max(curated.length, hot.length); index += 1) {
    if (hot[index]) merged.push(hot[index])
    if (curated[index]) merged.push(curated[index])
  }
  if (merged.length) return merged
  return CASES
}

const caseCats = () => ['All', ...new Set(activeCases().map((item) => item.cat))]

/** 项目模板:建项目时点一个,把说法填进输入框。上面是结构,不是样片画面 */
const PROJECT_TEMPLATES = [
  {
    tag: 'Course series',
    note: 'Several ~3-minute lessons, each on one thing',
    films: 'One idea per episode, shared intro and outro',
    board: '<span class="ps ps-series"><i class="on"><b>01</b><em>This episode</em></i><i><b>02</b><em>Next</em></i><i><b>03</b><em>And one more</em></i><i><b>04</b><em>Keep going</em></i></span>',
    say: 'I want to make a course series: several films of about 3 minutes each, each covering exactly one idea. Help me plan the whole course first, then make the films one by one.',
  },
  {
    tag: 'Brand sting + shorts',
    note: 'Set the tone with the intro, then a few knowledge shorts',
    films: 'The sting first; the shorts reuse the same light',
    board: '<span class="ps ps-brand"><i class="on wide"><b>Sting</b><em>Tone first</em></i><i><b>01</b><em>Short</em></i><i><b>02</b><em>Short</em></i><i><b>03</b><em>Short</em></i></span>',
    say: 'I want a title sting and a set of knowledge shorts for my channel: the sting sets the tone, and the shorts that follow reuse the same glow and palette.',
  },
  {
    tag: 'Product launch',
    note: 'Main film, vertical cutdown, countdown',
    films: 'One main film, plus a vertical cut and a countdown',
    board: '<span class="ps ps-launch"><i class="on main"><b>Main</b><em>Tell it straight</em></i><i class="tall"><b>Vertical</b><em>Cutdown</em></i><i class="count"><b>3</b><em>Countdown</em></i></span>',
    say: 'I want launch material for a product: one main film, one vertical cutdown and a countdown. Help me plan what films this project needs first.',
  },
  {
    tag: 'Event promo',
    note: 'Teaser, main film and recap',
    films: 'Three films on one timeline',
    board: '<span class="ps ps-event"><i><b>Teaser</b><em>Get people in</em></i><i class="on"><b>Main</b><em>On the day</em></i><i><b>Recap</b><em>After it ends</em></i></span>',
    say: 'I want to promote an event: a teaser, the main film and a recap. Let us talk through the overall plan first.',
  },
]

/** 做片子和建项目各记各的草稿,来回切不把一句说明带过去 */
const homeDraft = { film: '', project: '' }

const HOME_COPY = {
  film: { title: 'What film do you want today?', sub: 'One sentence is enough: topic, audience, length. The agent opens the film and takes you in.', placeholder: 'Describe the film you want…' },
  project: { title: 'What project do you want today?', sub: 'Several films sharing one set of settings and a plan. Say what the project is, for whom, and in what tone.', placeholder: 'Describe this project: what, for whom, in what tone…' },
}

function renderHome() {
  const mode = S.askMode === 'project' ? 'project' : 'film'
  const copy = HOME_COPY[mode]
  $('homeTitle').textContent = copy.title
  $('homeSub').textContent = copy.sub
  $('homeAsk').placeholder = copy.placeholder
  for (const tab of $('homeTabs').children) tab.classList.toggle('on', tab.dataset.ask === mode)
  renderHomeIdeas(mode)
  renderModelPicker()
}

const SHOWCASE_RANK = ['wave', 'rain', 'koi', 'peony', 'crane', 'plane', 'moth']

/** 带封面和成片的案例。服务端带 order 时听它的,否则按这张片单 */
function showcaseFilms() {
  const rank = (item) => {
    if (typeof item.order === 'number') return item.order
    const index = SHOWCASE_RANK.indexOf(item.id)
    return index < 0 ? 1000 : index + 1
  }
  return [...(S.cases ?? [])]
    .filter((item) => item.posterUrl || item.filmUrl)
    .sort((a, b) => rank(a) - rank(b) || String(a.id).localeCompare(String(b.id)))
}

/** 样片墙:第一支铺满,接下来一宽一高并排,其余两列放大 */
function filmCard(item, role) {
  const tags = (item.tags ?? [])
    .filter((tag) => tag !== item.style)
    .slice(0, 3)
    .map((tag) => `<span>${esc(tag)}</span>`)
    .join('')
  const time = item.seconds ? `${item.seconds}s` : ''
  const poster = item.posterUrl ? `<img src="${esc(item.posterUrl)}" alt="" loading="lazy">` : ''
  const kicker = item.style ? `<p class="reel-kicker">${esc(item.style)}</p>` : ''
  return `<article class="reel is-${role}">
    <button type="button" class="reel-stage" data-reel="${esc(item.id)}" aria-label="Play ${esc(item.title)}">
      ${poster}
      <span class="reel-play" aria-hidden="true">${ic('i-play', 'ic')}</span>
      ${time ? `<span class="reel-time">${esc(time)}</span>` : ''}
    </button>
    <div class="reel-copy">
      ${kicker}
      <h2>${esc(item.title)}</h2>
      <p>${esc(item.description || '')}</p>
      ${tags ? `<div class="reel-tags">${tags}</div>` : ''}
    </div>
  </article>`
}

function filmWall(films) {
  const parts = []
  if (films[0]) parts.push(filmCard(films[0], 'lead'))
  if (films[1] && films[2]) parts.push(`<div class="reel-pair">${filmCard(films[1], 'wide')}${filmCard(films[2], 'side')}</div>`)
  else if (films[1]) parts.push(filmCard(films[1], 'still'))
  for (const item of films.slice(films[1] && films[2] ? 3 : 2)) parts.push(filmCard(item, 'still'))
  return parts.join('')
}

function openReel(item) {
  const view = $('reelView')
  const video = $('reelVideo')
  $('reelTitle').textContent = item.title
  $('reelDesc').textContent = item.description || ''
  $('reelTags').innerHTML = (item.tags ?? []).map((tag) => `<span>${esc(tag)}</span>`).join('')
  $('reelUse').dataset.say = item.say
  video.poster = item.posterUrl || ''
  video.src = item.filmUrl || ''
  view.hidden = false
  view.classList.add('on')
  if (item.filmUrl) void video.play().catch(() => {})
}

function closeReel() {
  const view = $('reelView')
  const video = $('reelVideo')
  video.pause()
  video.removeAttribute('src')
  video.load()
  view.classList.remove('on')
  view.hidden = true
}

function sourceLinkLabel(cat) {
  if (/GitHub/.test(cat)) return 'Repo'
  if (/B站/.test(cat)) return 'Original video'
  return 'Source'
}

function hotCard(item, index) {
  const cat = item.cat || 'Trending'
  const photo = item.image ? `<img src="${esc(item.image)}" alt="" loading="lazy" onerror="this.remove()">` : ''
  const link = item.url
    ? `<a class="hot-link" href="${esc(item.url)}" target="_blank" rel="noreferrer">${esc(sourceLinkLabel(cat))}</a>`
    : ''
  return `<article class="hot">
    <button type="button" class="hot-main" data-hot="${index}">
      <span class="hot-photo" data-cat="${esc(cat)}">${photo}</span>
      <span class="hot-copy">
        <span class="hot-cat">${esc(cat)}</span>
        <b>${esc(item.title)}</b>
        <small>${esc(item.note || '')}</small>
      </span>
    </button>
    ${link}
  </article>`
}

function projectCard(item, index) {
  return `<button type="button" class="project-card" data-tpl="${index}">
    <span class="project-board">${item.board}</span>
    <span class="project-copy">
      <b>${esc(item.tag)}</b>
      <p>${esc(item.note)}</p>
      <small>${esc(item.films || '')}</small>
    </span>
  </button>`
}

/** 热点横滑:封面、来源、原文链接。点卡片把说法填进输入框,点角标去看来源 */
function renderHomeHot(mode) {
  const block = $('homeHot')
  const row = $('homeHotRow')
  if (!block || !row) return
  const topics = mode === 'project' ? [] : (S.hot ?? [])
  const show = topics.length > 0 && showcaseFilms().length > 0
  block.hidden = !show
  if (!show) {
    row.innerHTML = ''
    return
  }
  const count = $('homeHotCount')
  if (count) count.textContent = `${topics.length} topics`
  row.innerHTML = topics.map((item, index) => hotCard(item, index)).join('')
}

/** 输入框下面:有样片时先铺画面墙;项目页用同一套宽版式换上做法 */
function renderHomeIdeas(mode) {
  const box = $('homeIdeas')
  const reel = $('homeReel')
  const ideaHead = $('homeIdeaHead')
  const ideaBlock = $('ideaBlock')
  const project = $('homeProject')
  box.classList.toggle('all', S.homeAll)
  const films = showcaseFilms()
  $('home').classList.toggle('has-reels', mode === 'project' || films.length > 0)
  if (mode === 'project') {
    reel.hidden = true
    reel.innerHTML = ''
    renderHomeHot('project')
    if (ideaHead) ideaHead.hidden = true
    if (ideaBlock) ideaBlock.hidden = true
    box.hidden = true
    $('homeMore').hidden = true
    if (project) {
      project.hidden = false
      project.innerHTML = `<div class="reel-head"><p class="reel-title">Pick a way to start</p><span>${PROJECT_TEMPLATES.length} ways</span></div><div class="project-grid">${PROJECT_TEMPLATES.map(projectCard).join('')}</div>`
    }
    return
  }
  if (project) {
    project.hidden = true
    project.innerHTML = ''
  }
  renderHomeHot('film')
  if (films.length) {
    reel.hidden = false
    reel.innerHTML = `<div class="reel-head"><p class="reel-title">Showcase</p><span>${films.length} films</span></div><div class="reel-grid">${filmWall(films)}</div>`
    if (ideaHead) ideaHead.hidden = true
    if (ideaBlock) ideaBlock.hidden = true
    box.hidden = true
    box.innerHTML = ''
    $('homeMore').hidden = true
    return
  }
  reel.hidden = true
  reel.innerHTML = ''
  if (ideaBlock) ideaBlock.hidden = false
  const ideas = activeCases().map((item, index) => ({ tag: item.tag, note: item.note, say: item.say, index }))
  if (ideaHead) ideaHead.hidden = ideas.length === 0
  if (!ideas.length) {
    box.hidden = true
    box.innerHTML = ''
    $('homeMore').hidden = true
    return
  }
  box.hidden = false
  const list = S.homeAll ? ideas : ideas.slice(0, 6)
  box.innerHTML = list.map((item) => `<button class="idea" data-case="${item.index}"><b>${esc(item.tag)}</b><small>${esc(item.note)}</small></button>`).join('')
  $('homeMore').hidden = ideas.length <= 6
  $('homeMore').textContent = S.homeAll ? 'Show less' : `All ${ideas.length} ideas ›`
}

/** 首页发出去:做片子就直接开一部片子再说;建项目则进工作区层的对话(聊共同约束与规划) */
async function sendFromHome() {
  const text = $('homeAsk').value.trim()
  if (!text) return toast('Say what you want first')
  if (!S.library?.llm) return toast('No model configured: set one in “Settings” at the bottom left')
  if (S.streaming) return toast('A round is still running; wait for it before going home')
  const mode = S.askMode === 'project' ? 'project' : 'film'
  const kept = S.refs.slice()
  $('homeAsk').value = ''
  if (mode === 'project') {
    if (kept.length) toast('Projects start with planning; attachments wait for the first film')
    openDraftWorkspace()
    $('draft').value = text
    await send()
    return
  }
  try {
    await ensureWorkspace()
    const made = await api(`/api/workspaces/${S.workspace}/films`, {})
    await loadLibrary()
    await open(S.workspace, made.name)
    S.refs = kept
    renderComposer()
    $('draft').value = text
    await send()
  } catch (error) {
    S.refs = kept
    toast(`Couldn't open a film: ${error.message}`)
  }
}

function initHome() {
  $('brandHome').onclick = goHome
  $('navHome').onclick = goHome
  $('homeTabs').onclick = (event) => {
    const tab = event.target.closest('[data-ask]')
    if (!tab) return
    if (S.askMode === tab.dataset.ask) return
    const from = S.askMode === 'project' ? 'project' : 'film'
    homeDraft[from] = $('homeAsk').value
    S.askMode = tab.dataset.ask
    $('homeAsk').value = homeDraft[S.askMode === 'project' ? 'project' : 'film'] ?? ''
    renderHome()
    $('home').scrollTo(0, 0)
  }
  $('homeMore').onclick = () => {
    S.homeAll = !S.homeAll
    renderHomeIdeas(S.askMode === 'project' ? 'project' : 'film')
  }
  $('homeSend').onclick = () => void sendFromHome()
  $('homeAsk').onkeydown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendFromHome()
    }
  }
  const useHomeIdea = (event) => {
    if (event.target.closest('a')) return
    const idea = event.target.closest('[data-case], [data-tpl], [data-hot]')
    if (!idea) return
    const box = $('homeAsk')
    const say = idea.dataset.tpl !== undefined
      ? PROJECT_TEMPLATES[Number(idea.dataset.tpl)].say
      : idea.dataset.hot !== undefined
        ? (S.hot ?? [])[Number(idea.dataset.hot)]?.say
        : activeCases()[Number(idea.dataset.case)]?.say
    if (!say) return
    box.value = say
    box.focus()
    box.setSelectionRange(box.value.length, box.value.length)
    $('home').scrollTo({ top: 0, behavior: 'smooth' })
    toast('Filled in — edit as needed and press Enter to send')
  }
  $('homeIdeas').onclick = useHomeIdea
  $('homeHot').onclick = useHomeIdea
  $('homeProject').onclick = useHomeIdea
  $('homeRefBtn').onclick = () => $('homeRefInput').click()
  $('homeRefInput').onchange = (event) => {
    addAttachments([...event.target.files])
    event.target.value = ''
  }
  $('homeModelBtn').onclick = () => toggleModelMenu(undefined, $('homeModelBtn'))
  $('homeAutopilot').addEventListener('change', () => {
    $('autopilot').checked = $('homeAutopilot').checked
  })
  $('home').addEventListener('scroll', () => {
    if ($('modelMenu')?.classList.contains('is-fixed')) closeModelMenu()
  })
  $('homeReel').onclick = (event) => {
    const stage = event.target.closest('[data-reel]')
    if (!stage) return
    const item = showcaseFilms().find((film) => film.id === stage.dataset.reel)
    if (item) openReel(item)
  }
  $('reelClose').onclick = closeReel
  $('reelView').onclick = (event) => {
    if (event.target === $('reelView')) closeReel()
  }
  $('reelUse').onclick = () => {
    const say = $('reelUse').dataset.say
    if (!say) return
    closeReel()
    const box = $('homeAsk')
    box.value = say
    box.focus()
    box.setSelectionRange(box.value.length, box.value.length)
  }
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('reelView').hidden) closeReel()
  })
  // 对话输入框:长高与发送按钮状态跟着内容走;模型菜单点外面或按 Esc 收起
  $('draft').addEventListener('input', syncDraft)
  $('modelBtn').onclick = () => toggleModelMenu(undefined, $('modelBtn'))
  $('modelFilter').oninput = () => renderModelList()
  $('modelFilter').onkeydown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void chooseModel($('modelFilter').value)
    } else if (event.key === 'Escape') {
      const fromHome = $('modelMenu').classList.contains('is-fixed')
      closeModelMenu()
      ;(fromHome ? $('homeModelBtn') : $('modelBtn'))?.focus()
    }
  }
  $('effortSlider').addEventListener('input', (event) => previewEffort(Number(event.target.value)))
  $('effortSlider').addEventListener('change', (event) => {
    const value = models.reasoningEfforts[Number(event.target.value)]
    if (value) void chooseEffort(value)
  })
  $('effortTicks').addEventListener('click', (event) => {
    const tick = event.target.closest('[data-effort]')
    if (tick && !tick.disabled) void chooseEffort(tick.dataset.effort)
  })
  $('effortReset').addEventListener('click', () => void chooseEffort(''))
  document.addEventListener('click', (event) => {
    const target = event.target
    if ($('modelPick')?.contains(target) || $('modelMenu')?.contains(target) || $('homeModelBtn')?.contains(target)) return
    closeModelMenu()
  })
}

// ───────── 工作区页:片子为主,规划对照,共同约束 ─────────
const WS_FIELDS = [
  ['Background', 'background', 'Why this series deserves making'],
  ['Intent', 'intent', 'What should stick with people'],
  ['Goals', 'goals', 'What viewers can do afterwards'],
  ['Audience', 'audience', 'Who this mainly speaks to'],
  ['Platform', 'platform', 'Where it will be posted'],
  ['Style', 'style', 'The look and the tone'],
]

/** 规划的总述:几部、合计多长 */
const planSum = (rows) => {
  const total = rows.reduce((sum, row) => sum + (Number(row.seconds) || 0), 0)
  const span = total >= 60 ? `~${Math.round(total / 60)} min` : total > 0 ? `${Math.round(total)}s` : ''
  return rows.length ? `${rows.length} films${span ? ` · ${span}` : ''}` : 'Not planned yet'
}

function renderWorkspace() {
  const box = $('wsPage')
  const st = S.wstate
  if (!st) return box.replaceChildren()
  $('stageLoading').hidden = true
  const films = st.films ?? []
  const plan = st.plan
  const rows = plan?.films ?? []
  // 用户在工作台手改过的字段:agent 不再覆盖,这里标出来
  const human = new Set(st.humanFields ?? [])
  const fields = WS_FIELDS.map(([label, key, hint]) => [label, key, Array.isArray(st[key]) ? st[key].join('；') : st[key], hint])
  /** 共同约束定了几项:标题下的进度条与项目卡上的「设定 x/6」都看它 */
  const filled = fields.filter(([, , value]) => String(value ?? '').trim()).length
  // 规划行对上已经开出来的片子:卡片直接打开它,不再重复开
  const filmByTitle = new Map(films.map((film) => [film.title, film]))
  const firstRow = rows[0]
  // 标题行只留短标签,括号里的补充说明留给下面的共同约束
  const short = (value) => String(value ?? '').split(/[(:：]/)[0].trim()
  const meta = [['Platform', st.platform], ['Style', st.style], ['Audience', st.audience]]
    .filter(([, value]) => value)
    .map(([label, value]) => [label, short(value), value])
  const counts = [`${films.length} films`, rows.length ? `${rows.length} planned` : 'No plan yet']
  const primary = firstRow
    ? `<button class="btn btn-dark btn-compact" data-plan-start="0" title="Start straight from episode one, no retyping">${ic('i-play')}Start the first film</button>`
    : `<button class="btn btn-dark btn-compact" data-plan-edit>${ic('i-book')}Write a plan</button>`
  /** 小节的序号:像一份项目档案,01 / 02 / 03 顺着读下来 */
  let sectionIndex = 0
  const sectionHead = (title, small = '', action = '') =>
    `<header class="wsp-sec-head"><span class="wsp-sec-no" aria-hidden="true">${String(++sectionIndex).padStart(2, '0')}</span><h2>${title}${small ? `<small>${small}</small>` : ''}</h2>${action}</header>`
  box.innerHTML = `
    <div class="wsp-progress" aria-hidden="true"><i id="wspProgress"></i></div>
    <div class="wsp">
      <header class="wsp-masthead">
        <div class="wsp-masthead-top">
          <div class="wsp-eyebrow">
            <span class="wsp-kicker">Series project</span>
            ${counts.map((text) => `<span class="wsp-dot" aria-hidden="true"></span><span>${text}</span>`).join('')}
          </div>
          <div class="wsp-actions">
            <button class="btn btn-compact" data-edit>Edit settings</button>
            ${films.length ? '' : `<button class="btn btn-compact" data-add title="Open an empty film; you decide the content">${ic('i-plus')}Add a film</button>${primary}`}
          </div>
        </div>
        <div class="wsp-masthead-main">
          <div class="wsp-titleblock">
            <h1>${esc(st.title ?? st.name)}</h1>
            <p class="wsp-desc${st.description ? '' : ' empty'}">${esc(st.description || 'No one-liner yet. Chat on the right: what is this project, for whom, in what tone.')}</p>
          </div>
          ${st.coverUrl ? `<span class="wsp-cover"><img src="${esc(st.coverUrl)}" alt=""></span>` : ''}
        </div>
        <div class="wsp-mastfoot">
          ${meta.length
            ? `<div class="wsp-meta">${meta.map(([label, value, full]) => `<span title="${esc(full)}"><i>${label}</i>${esc(value)}</span>`).join('')}</div>`
            : '<span class="wsp-meta-hint">Platform, style and audience land here once they are set</span>'}
          <span class="wsp-complete" title="Each shared constraint you settle fills one slot">
            <span>Set <b>${filled}/${WS_FIELDS.length}</b></span>
            <span class="wsp-complete-bars" aria-hidden="true">${fields.map(([, , value]) => `<i class="${String(value ?? '').trim() ? 'on' : ''}"></i>`).join('')}</span>
          </span>
        </div>
        ${st.draft ? '<p class="wsp-draft">This project is not saved yet: chat once or change a setting and it becomes real; leave without doing anything and nothing is left behind.</p>' : ''}
      </header>
      ${films.length ? `<section class="wsp-section">
        ${sectionHead('Films', `${films.length} in total`, `<button class="btn btn-compact" data-add>${ic('i-plus')}Add a film</button>`)}
        <div class="wsp-films">${films.map(filmCardHtml).join('')}</div>
      </section>` : ''}
      <section class="wsp-section">
        ${sectionHead('Series plan', planSum(rows), `<button class="btn btn-compact" data-plan-edit>${rows.length ? 'Edit plan' : 'Write a plan'}</button>`)}
        ${plan?.note ? `<p class="wsp-plan-note">${esc(plan.note)}</p>` : ''}
        ${rows.length
          ? `<ol class="wsp-series">${rows.map((row, index) => seriesCardHtml(row, index, filmByTitle.get(row.title))).join('')}</ol>`
          : `<div class="wsp-empty">
              <div class="wsp-empty-strip" aria-hidden="true"><i></i><i></i><i></i></div>
              <div class="wsp-empty-copy"><b>No series plan yet</b><p>Say on the right “plan 15 films and what each one covers” and the agent will draft it — or click “Write a plan” to lay it out yourself.</p></div>
            </div>`}
      </section>
      <section class="wsp-section">
        ${sectionHead('Shared constraints', 'Every film in this project follows these')}
        <dl class="wsp-fields">${fields.map(([label, key, value, hint]) => `<div class="wsp-field${human.has(key) ? ' human' : ''}${String(value ?? '').trim() ? '' : ' empty'}"><dt>${label}${human.has(key) ? '<em title="You edited this by hand; the agent will not overwrite it">hand-edited</em>' : ''}</dt><dd>${String(value ?? '').trim() ? esc(value) : `<span class="wsp-todo">To decide</span><small>${esc(hint)}</small>`}</dd></div>`).join('')}</dl>
      </section>
    </div>`
  syncWorkspaceProgress()
}

// ───────── 风格库:库级(跨工作区)的条目列表、真实预览与对话 ─────────
/** 条目刚刚变化(写了页面、渲了预览、定了稿):只刷新条目与预览,不动对话 */
async function refreshStyleEntries() {
  try {
    const data = await api('/api/styles')
    if (S.scope !== 'styles' || !data || !Array.isArray(data.entries)) return
    S.sstate = { ...(S.sstate ?? {}), entries: data.entries }
    renderStyles()
  } catch {
    // 下一轮结束时的 refresh 会补上
  }
}

/** 当前风格库页左侧选中的来源:我的条目 / 内置 / Lemo */
function styleTabOf(st) {
  const entries = st?.entries ?? []
  const catalog = Array.isArray(st?.catalog) ? st.catalog : []
  const keys = ['mine']
  if (catalog.some((item) => item.source === 'builtin')) keys.push('builtin')
  if (catalog.some((item) => item.source === 'lemo')) keys.push('lemo')
  if (!keys.includes(S.styleRefTab)) {
    // 有自己的条目就落在「我的」;还没有就先把现成参考摆出来,不摆一张空页
    S.styleRefTab = entries.length ? 'mine' : keys.find((key) => key !== 'mine') ?? 'mine'
  }
  return S.styleRefTab
}

const styleOwnEntries = (st) => [...(st?.entries ?? [])].sort((a, b) => {
  const ad = a.draft && !a.archived ? 0 : 1
  const bd = b.draft && !b.archived ? 0 : 1
  return ad !== bd ? ad - bd : (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
})

function styleMatchQuery(query, fields) {
  const needle = String(query ?? '').trim().toLowerCase()
  if (!needle) return true
  return fields.filter(Boolean).some((text) => String(text).toLowerCase().includes(needle))
}

/** 8 built-in style guides: English display copy for Studio UI while keeping @motionshot/guides untouched */
const BUILTIN_STYLE_COPY = {
  'guide:style-keynote': { title: 'Dark Keynote', summary: 'Dark canvas, a single spotlight, ultra-slow push-in; suits launches, concepts, and crisp key points.', tags: ['dark', 'tech', 'launch', 'product', 'concept'] },
  'guide:style-paper-notes': { title: 'Paper Notes', summary: 'Paper grain, line-by-line strokes, circled callouts and arrows; suits explainers, tutorials, and flows.', tags: ['hand-drawn', 'paper', 'explainer', 'tutorial', 'flow'] },
  'guide:style-blueprint-diagram': { title: 'Blueprint Diagram', summary: 'Deep navy linework, dimension callouts, restrained precision; suits principles, system architecture, and structure.', tags: ['blueprint', 'linework', 'architecture', 'principles', 'structure'] },
  'guide:style-chalkboard': { title: 'Chalkboard', summary: 'Chalk strokes written step by step, circled highlights, quiet focus; suits lessons, derivations, and intros.', tags: ['chalkboard', 'chalk', 'derivation', 'course', 'intro'] },
  'guide:style-printmaking': { title: 'Printmaking', summary: 'Flat spot-color layers, bold carved contours, textured paper; suits history, portraits, and heritage craft.', tags: ['printmaking', 'history', 'portrait', 'heritage'] },
  'guide:style-big-caption': { title: 'Big Captions', summary: 'Vertical speaker framing with word-by-word highlighted oversized captions; suits talking-head, opinions, and Q&A.', tags: ['talking-head', 'vertical', 'captions', 'opinion', 'q&a'] },
  'guide:style-numbers': { title: 'Number Motion', summary: 'One big number per frame, rolling smoothly into place; suits data briefings, monthly reports, and comparisons.', tags: ['data', 'numbers', 'charts', 'report', 'comparison'] },
  'guide:style-documentary': { title: 'Dark Documentary', summary: 'Near-black backdrop, narrow beam of light, chapter title cards, ultra-slow push-in; suits long-form essays and deep dives.', tags: ['documentary', 'long-form', 'deep-dive', 'investigation'] },
}
const styleDisplayRef = (item) => (item?.source === 'builtin' && BUILTIN_STYLE_COPY[item.id] ? { ...item, ...BUILTIN_STYLE_COPY[item.id] } : item)

/** 左侧列表里的一行:小缩略图 + 一句摘要,一屏能放下更多条目 */
function styleOwnRowHtml(entry, pickId) {
  const on = entry.id === pickId
  return `<button class="stp-item${on ? ' on' : ''}" data-style-pick="${esc(entry.id)}" title="${esc(entry.title)}" aria-current="${on ? 'true' : 'false'}">
    <span class="stp-thumb${entry.previewUrl ? '' : ' ph'}">${entry.previewUrl ? `<img src="${esc(entry.previewUrl)}" alt="" loading="lazy">` : ic('i-image')}</span>
    <span class="stp-item-body">
      <span class="stp-item-head"><b>${esc(entry.title)}</b><em class="${entry.draft ? 'draft' : entry.archived ? 'arch' : ''}">${entry.archived ? 'Archived' : entry.draft ? 'Draft' : `v${esc(entry.version)}`}</em></span>
      <small>${esc(entry.summary || 'No summary yet.')}</small>
    </span>
  </button>`
}

function styleRefRowHtml(rawItem, pickId) {
  const item = styleDisplayRef(rawItem)
  const on = item.id === pickId
  const isLemo = item.source === 'lemo'
  const palette = (item.palette ?? []).filter((color) => rgbOf(color))
  const art = isLemo
    ? `<img src="/api/style-frame/${encodeURIComponent(item.id)}" alt="" loading="lazy" onerror="this.remove()">`
    : styleFrameHtml({ name: item.title, summary: item.summary, palette })
  return `<button class="stp-item stp-ref${on ? ' on' : ''}" data-style-ref-pick="${esc(item.id)}" title="${esc(item.title)}" aria-current="${on ? 'true' : 'false'}">
    <span class="stp-thumb art"${palette[0] ? ` style="background:${esc(palette[0])}"` : ''}>${art}</span>
    <span class="stp-item-body">
      <span class="stp-item-head"><b>${esc(item.title)}</b><em>${esc(item.category || (isLemo ? 'Lemo' : 'Built-in'))}</em></span>
      <small>${esc(item.summary || item.subtitle || '')}</small>
    </span>
  </button>`
}

function stylePaletteHtml(palette) {
  const colors = (palette ?? []).filter((color) => rgbOf(color))
  return colors.length
    ? `<div class="stp-palette">${colors.map((color) => `<span class="stp-color"><i style="background:${esc(color)}"></i><code>${esc(color)}</code></span>`).join('')}</div>`
    : ''
}

function styleOwnDetailHtml(entry) {
  const status = entry.draft ? 'Draft · not finalized' : `Finalized · v${entry.version}`
  const fontsText = [entry.type?.display, entry.type?.body, entry.type?.mono].filter(Boolean).join(' / ')
  return `<article class="stp-detail">
    <div class="stp-preview${entry.previewUrl ? '' : ' empty'}">${entry.previewUrl
      ? `<div class="stp-preview-fit"><img src="${esc(entry.previewUrl)}" alt="${esc(entry.title)} style board" loading="lazy"></div>`
      : `<span class="stp-preview-empty"><span class="stp-board-ghost" aria-hidden="true"><i></i><i></i><i></i><i></i><b>Aa</b><span></span><em></em></span><b>No rendered preview yet</b><small>Have the agent build and render a style board; finalizing renders one automatically too.</small></span>`}
      <span class="stp-state">${status}</span>
    </div>
    <div class="stp-info">
      <header class="stp-info-head">
        <div class="stp-title"><h2>${esc(entry.title)}</h2></div>
        <div class="stp-acts">
          ${entry.draft ? '' : `<button class="btn btn-compact" data-style-tweak="${esc(entry.id)}" title="Pre-fill the chat box so the agent can revise this version">${ic('i-wand')}Revise</button>`}
          ${entry.draft ? `<button class="btn btn-dark btn-compact" data-style-finalize>${ic('i-check')}Finalize</button>` : ''}
        </div>
      </header>
      <p class="stp-sum">${esc(entry.summary || 'No summary yet.')}</p>
      ${stylePaletteHtml(entry.palette)}
      ${(fontsText || entry.motion) ? `<dl class="stp-facts">
        ${fontsText ? `<div><dt>Typography</dt><dd>${esc(fontsText)}</dd></div>` : ''}
        ${entry.motion ? `<div><dt>Motion</dt><dd>${esc(entry.motion)}</dd></div>` : ''}
      </dl>` : ''}
      ${(entry.keywords ?? []).length ? `<div class="stp-tags"><span class="stp-tags-label">Keywords</span>${entry.keywords.map((word) => `<span class="stp-tag">${esc(word)}</span>`).join('')}</div>` : ''}
      <p class="stp-note">${entry.draft ? 'Click “Finalize” when ready, or tell the agent to lock it in; once finalized, other films can retrieve this style.' : `Registered as guide:style-${esc(entry.id)} and example:style-${esc(entry.id)}.`}</p>
    </div>
  </article>`
}

function styleRefDetailHtml(rawItem) {
  const item = styleDisplayRef(rawItem)
  const isLemo = item.source === 'lemo'
  const palette = (item.palette ?? []).filter((color) => rgbOf(color))
  const frame = styleFrameHtml({ name: item.title, summary: item.summary, palette, ...(isLemo ? { from: item.id } : {}) })
  return `<article class="stp-detail">
    <div class="stp-preview ref"><div class="stp-preview-fit">${frame}</div><span class="stp-state">${isLemo ? 'Lemo style pack · read-only' : 'Built-in style · read-only'}${item.category ? ` · ${esc(item.category)}` : ''}</span></div>
    <div class="stp-info">
      <header class="stp-info-head">
        <div class="stp-title"><h2>${esc(item.title)}</h2>${item.subtitle ? `<small>${esc(item.subtitle)}</small>` : ''}</div>
        <div class="stp-acts"><button class="btn btn-dark btn-compact" data-style-ref-use="${esc(item.id)}">${ic('i-wand')}Adapt this style</button></div>
      </header>
      <p class="stp-sum">${esc(item.summary || '')}</p>
      ${stylePaletteHtml(palette)}
      ${(item.tags ?? []).length ? `<div class="stp-tags"><span class="stp-tags-label">Keywords</span>${item.tags.map((word) => `<span class="stp-tag">${esc(word)}</span>`).join('')}</div>` : ''}
      <p class="stp-note"><code>${esc(item.id)}</code> · ${isLemo ? 'Reference from your local Lemo style pack; click “Adapt this style” so the agent reads its STYLE.md and renders a new style board.' : 'Built-in reference; click “Adapt this style” so the agent reads its guide and renders a new style board.'}</p>
    </div>
  </article>`
}

function styleBlankHtml() {
  return `<div class="stp-blank">
    <span class="stp-blank-art" aria-hidden="true">${ic('i-palette', 'ic')}</span>
    <span class="stp-kicker">Start from scratch</span>
    <h2>Save the look you love as a reusable style</h2>
    <p>Describe your palette, type, and motion. The agent renders a style board you can refine and reuse across films.</p>
    <button class="btn btn-dark" data-style-start>${ic('i-plus')}Create from scratch</button>
    <div class="stp-sugs">
      <span>Not sure where to start? Try one:</span>
      <button data-style-suggest="Dark Keynote: deep dark canvas, a single spotlight, ultra-slow push-in — great for product launches and AI news">Dark Keynote</button>
      <button data-style-suggest="Warm Paper Notes: cream paper texture, bold serif headlines, subtle hand-annotated tilt — great for explainers and stories">Warm Paper Notes</button>
      <button data-style-suggest="Cool Data Stream: deep navy-black, tabular monospace numbers, crisp cuts — great for data breakdowns and teardowns">Cool Data Stream</button>
    </div>
  </div>`
}

/** 只重画左列表与右详情:搜索框不重建,输入时不丢焦点;点选时保留列表滚动位置 */
function paintStylePane(options = {}) {
  const box = $('stylePage')
  const st = S.sstate
  if (!st) return
  const tab = styleTabOf(st)
  const query = String(S.styleRefQuery ?? '').trim()
  const entries = styleOwnEntries(st).filter((entry) => styleMatchQuery(query, [entry.title, entry.summary, ...(entry.keywords ?? [])]))
  const catalog = Array.isArray(st.catalog) ? st.catalog : []
  const refs = catalog
    .filter((item) => item.source === tab)
    .filter((item) => {
      const shown = styleDisplayRef(item)
      return styleMatchQuery(query, [shown.title, item.title, item.subtitle, shown.summary, item.summary, item.category, ...(shown.tags ?? []), ...(item.tags ?? [])])
    })
  const list = box.querySelector('.stp-list')
  const main = box.querySelector('.stp-main')
  if (!list || !main) return
  const keepScroll = options.scroll ? list.scrollTop : 0
  for (const btn of box.querySelectorAll('[data-style-tab]')) {
    const on = btn.dataset.styleTab === tab
    btn.classList.toggle('on', on)
    btn.setAttribute('aria-selected', on ? 'true' : 'false')
  }
  const input = box.querySelector('[data-style-ref-query]')
  if (input) input.placeholder = tab === 'mine' ? 'Search my styles' : 'Search name, category, or use'
  if (tab === 'mine') {
    if (!S.stylePick && !query) {
      // 第一次落点选有真实预览的已定稿条目,别让空预览的草稿占满主角
      const first = entries.find((entry) => !entry.draft && !entry.archived && entry.previewUrl)
        ?? entries.find((entry) => !entry.draft && entry.previewUrl)
        ?? entries.find((entry) => entry.previewUrl)
        ?? entries.find((entry) => entry.draft)
        ?? entries[0]
      S.stylePick = first?.id ?? null
    }
    // 搜索把当前选中项滤掉时先用第一条顶上,不清掉原来的选择
    const pickId = entries.some((entry) => entry.id === S.stylePick) ? S.stylePick : entries[0]?.id ?? null
    const picked = entries.find((entry) => entry.id === pickId) ?? null
    list.innerHTML = entries.length ? entries.map((entry) => styleOwnRowHtml(entry, pickId)).join('') : `<div class="stp-empty">${query ? `No match for “${esc(query)}”` : 'No custom styles yet'}</div>`
    main.innerHTML = picked
      ? styleOwnDetailHtml(picked)
      : query && (st.entries ?? []).length
        ? `<div class="stp-empty big">No match for “${esc(query)}” — try another keyword.</div>`
        : styleBlankHtml()
  } else {
    const pickId = refs.some((item) => item.id === S.styleRefPick) ? S.styleRefPick : refs[0]?.id ?? null
    if (!query) S.styleRefPick = pickId
    const picked = refs.find((item) => item.id === pickId) ?? null
    list.innerHTML = refs.length ? refs.map((item) => styleRefRowHtml(item, pickId)).join('') : `<div class="stp-empty">${query ? `No match for “${esc(query)}”` : 'No reference styles available'}</div>`
    main.innerHTML = picked
      ? styleRefDetailHtml(picked)
      : `<div class="stp-empty big">${query ? `No match for “${esc(query)}” — try another keyword, or click “Create from scratch” to ask the agent directly.` : ''}</div>`
  }
  const count = box.querySelector('.stp-count')
  if (count) {
    const total = tab === 'mine' ? (st.entries ?? []).length : catalog.filter((item) => item.source === tab).length
    count.textContent = query ? `${list.querySelectorAll('.stp-item').length} / ${total}` : ''
  }
  list.scrollTop = keepScroll
}

function renderStyles() {
  const box = $('stylePage')
  const st = S.sstate
  if (!st) return box.replaceChildren()
  $('stageLoading').hidden = true
  const tab = styleTabOf(st)
  const entriesAll = st.entries ?? []
  const catalog = Array.isArray(st.catalog) ? st.catalog : []
  const builtinCount = catalog.filter((item) => item.source === 'builtin').length
  const lemoCount = catalog.filter((item) => item.source === 'lemo').length
  const draftCount = entriesAll.filter((entry) => entry.draft && !entry.archived).length
  const readyCount = entriesAll.filter((entry) => !entry.draft && !entry.archived).length
  const meta = entriesAll.length
    ? `<div class="stp-meta"><span><i>Finalized</i>${readyCount}</span>${draftCount ? `<span><i>Draft</i>${draftCount}</span>` : ''}</div>`
    : ''
  const tabs = [
    { key: 'mine', label: 'Mine', count: entriesAll.length },
    ...(builtinCount ? [{ key: 'builtin', label: 'Built-in', count: builtinCount }] : []),
    ...(lemoCount ? [{ key: 'lemo', label: 'Lemo', count: lemoCount }] : []),
  ]
  const pageScroll = box.scrollTop
  box.innerHTML = `<div class="stp">
    <header class="stp-masthead">
      <div class="stp-titleblock">
        <div class="stp-headline"><span class="stp-kicker">Cross-workspace</span><h1>Style Library</h1>${meta}</div>
        <p>Turn aesthetics you have used, spotted, or want to try into reusable references — carry a full look into new films, or borrow just part of it.</p>
      </div>
      <div class="stp-head-acts">
        <button class="btn btn-dark btn-compact" data-style-start>${ic('i-plus')}Create from scratch</button>
      </div>
    </header>
    <div class="stp-body">
      <aside class="stp-side" aria-label="Style sources and entries">
        <div class="stp-tabs" role="tablist" aria-label="Style sources">
          ${tabs.map((item) => `<button class="stp-tab${item.key === tab ? ' on' : ''}" role="tab" data-style-tab="${item.key}" aria-selected="${item.key === tab ? 'true' : 'false'}">${esc(item.label)}<small>${item.count}</small></button>`).join('')}
        </div>
        <label class="stp-search">${ic('i-search')}<input class="inp" id="styleRefQuery" data-style-ref-query type="search" placeholder="${tab === 'mine' ? 'Search my styles' : 'Search name, category, or use'}" value="${esc(S.styleRefQuery ?? '')}" autocomplete="off" spellcheck="false"><span class="stp-count"></span></label>
        <div class="stp-list" role="listbox" aria-label="Style entries"></div>
      </aside>
      <section class="stp-main"></section>
    </div>
  </div>`
  paintStylePane()
  box.scrollTop = pageScroll
}

/** 把一句开头填进风格库对话输入框:窄屏先打开对话栏,并同步发送按钮状态 */
function fillStylePrompt(value) {
  const box = $('draft')
  box.value = value
  if (window.matchMedia('(max-width: 980px)').matches) $('app').classList.add('chat-open')
  box.focus()
  box.setSelectionRange(box.value.length, box.value.length)
  // 程序改 value 不会触发 input 事件:同步一次,发送按钮才不会停在灰色
  syncDraft()
}

/** 没有常驻滚动条时,用顶部一条细线表示读到哪了 */
function syncWorkspaceProgress() {
  const page = $('wsPage')
  const bar = $('wspProgress')
  if (!page || !bar) return
  const max = page.scrollHeight - page.clientHeight
  bar.style.width = max > 1 ? `${Math.min(100, Math.max(0, (page.scrollTop / max) * 100))}%` : '0%'
}

/** 片子卡:有封面就铺满,没有就用片场感的渐层,状态与时长压在画面上 */
function filmCardHtml(film) {
  const seconds = film.seconds ? `${Math.round(film.seconds * 10) / 10}s` : ''
  return `<div class="wsp-film-card">
    <button class="wsp-film" data-film="${esc(film.name)}">
      <span class="wsp-thumb${film.thumb ? '' : ' ph'}">${film.thumb ? `<img src="${esc(film.thumb)}" alt="" loading="lazy">` : ic('i-film')}<span class="wsp-film-st ${esc(film.status)}">${esc(FILM_STATUS[film.status] ?? '')}</span>${seconds ? `<span class="wsp-film-sec">${seconds}</span>` : ''}</span>
      <span class="wsp-film-title">${esc(film.title)}</span>
    </button>
    <button class="film-more" data-film-menu="${esc(film.name)}" title="Rename / delete this film" aria-label="More actions for “${esc(film.title)}”">${ic('i-more')}</button>
  </div>`
}

/** 规划卡:整张可点。已开出来的直接打开;没开的填进对话框,由 agent 展开 */
function seriesCardHtml(row, index, film) {
  const opened = Boolean(film)
  const seconds = Number(row.seconds) > 0 ? `${Math.round(Number(row.seconds))}s` : ''
  const attrs = opened
    ? `data-film="${esc(film.name)}" title="Open “${esc(row.title)}”"`
    : `data-plan-row="${esc(row.id)}" data-plan-index="${index}" title="Fill this episode into the dialog on the right; the agent opens the film when you send"`
  return `<li><button class="wsp-ep${opened ? ' on' : ''}" ${attrs}>
    <span class="wsp-ep-top"><span class="wsp-ep-no mono">${String(index + 1).padStart(2, '0')}</span><span class="wsp-ep-sec">${seconds}</span></span>
    <b class="wsp-ep-title">${esc(row.title)}</b>
    <span class="wsp-ep-say">${esc(row.say ?? '')}</span>
    <span class="wsp-ep-foot"><span class="wsp-ep-state${opened ? ' on' : ''}">${opened ? 'Opened' : 'Not yet'}</span><span class="wsp-ep-go">${opened ? 'Open' : 'Start it'}${ic('i-right')}</span></span>
  </button></li>`
}

/** 规划的一行:序号、片名、要表达什么、预计时长;flag 标出这一行有没有已经开成片子 */
function planRowHtml(row, index, action = '', flag = '') {
  const seconds = Number(row.seconds) > 0 ? `${Math.round(Number(row.seconds))}s` : ''
  const opened = flag === 'Opened'
  return `<li class="ws-plan-row${opened ? ' opened' : ''}"><span class="chapter-no mono">${String(index + 1).padStart(2, '0')}</span><span class="ws-plan-title" title="${esc(row.title)}">${esc(row.title)}</span><span class="ws-plan-say">${esc(row.say ?? '')}</span><span class="ws-plan-sec">${seconds}</span>${flag ? `<span class="ws-plan-flag${opened ? ' on' : ''}">${flag}</span>` : ''}${action}</li>`
}

/** 按规划的一行拼出要发给 agent 的话 */
function planRowPrompt(index) {
  const row = (S.wstate?.plan?.films ?? [])[index]
  if (!row) return null
  return `Make film #${index + 1} “${row.title}”${row.say ? `: ${row.say}` : ''}`
}

/** 主按钮:不再只填进输入框,点下去就直接开工 */
async function startFromPlan(index) {
  if (S.streaming) return toast('A round is still running — wait for it to finish before starting the next film')
  const text = planRowPrompt(index)
  if (!text) return
  // 窄屏对话栏是抽屉:先打开,用户能看到这一轮在做什么
  if (window.matchMedia('(max-width: 980px)').matches) $('app').classList.add('chat-open')
  $('draft').value = text
  $('draft').focus()
  await send()
}

/** 规划里的一行:把内容填进输入框,由 agent 展开成这部片子的主题与叙事。不建绑定,也不自动发送 */
function fillFromPlanRow(id, index) {
  const rows = S.wstate?.plan?.films ?? []
  const at = Number.isInteger(index) ? index : rows.findIndex((row) => row.id === id)
  const text = planRowPrompt(at)
  if (!text) return
  const box = $('draft')
  box.value = text
  // 窄屏对话栏是抽屉:填好了就打开它,不然用户看不到下一步
  if (window.matchMedia('(max-width: 980px)').matches) $('app').classList.add('chat-open')
  box.focus()
  box.setSelectionRange(box.value.length, box.value.length)
  toast('Filled in — press Enter and the agent will expand it into this film’s topic and narrative')
}

/** 规划编辑:整份替换。改过的行记成"用户手改过",agent 的 update_workspace(plan=…) 不再覆盖 */
function planDialog() {
  const workspace = S.scope === 'workspace' ? S.wstate : S.state?.workspace
  if (!workspace) return toast('Pick a workspace first')
  const current = workspace.plan ?? { films: [] }
  const rows = (current.films ?? []).map((row) => ({ id: row.id, title: row.title ?? '', say: row.say ?? '', seconds: row.seconds ? String(row.seconds) : '' }))
  const body = document.createElement('div')
  body.className = 'form'
  body.insertAdjacentHTML('beforeend', '<p class="dlg-note">The series plan: which films to make and what each one says. Order is production order. It is a reference only, not bound to any film; rows you edit here will not be overwritten by the agent.</p>')
  const note = document.createElement('div')
  note.className = 'field'
  note.innerHTML = `<label for="plan-note">Summary<small>Where this plan came from, what to keep in mind</small></label><textarea class="inp" id="plan-note" rows="2" spellcheck="false">${esc(current.note ?? '')}</textarea>`
  body.append(note)
  const list = document.createElement('div')
  list.className = 'plan-rows'
  body.append(list)
  const paint = () => {
    list.replaceChildren()
    rows.forEach((row, index) => {
      const item = document.createElement('div')
      item.className = 'plan-row'
      item.innerHTML = `<span class="chapter-no mono">${String(index + 1).padStart(2, '0')}</span><input class="inp" data-f="title" placeholder="Film title" value="${esc(row.title)}" autocomplete="off"><input class="inp" data-f="say" placeholder="What this film says" value="${esc(row.say)}" autocomplete="off"><input class="inp plan-sec" data-f="seconds" placeholder="sec" value="${esc(row.seconds)}" autocomplete="off" inputmode="numeric"><button class="foot-btn icon-btn" data-up title="Move up">${ic('i-up')}</button><button class="foot-btn icon-btn" data-down title="Move down">${ic('i-down')}</button><button class="foot-btn icon-btn" data-del title="Delete this row">${ic('i-x')}</button>`
      for (const node of item.querySelectorAll('[data-f]')) node.oninput = () => { row[node.dataset.f] = node.value }
      item.querySelector('[data-up]').onclick = () => {
        if (index === 0) return
        ;[rows[index - 1], rows[index]] = [rows[index], rows[index - 1]]
        paint()
      }
      item.querySelector('[data-down]').onclick = () => {
        if (index === rows.length - 1) return
        ;[rows[index + 1], rows[index]] = [rows[index], rows[index + 1]]
        paint()
      }
      item.querySelector('[data-del]').onclick = () => {
        rows.splice(index, 1)
        paint()
      }
      list.append(item)
    })
    const add = document.createElement('button')
    add.className = 'btn btn-compact'
    add.innerHTML = `${ic('i-plus')}Add a row`
    add.onclick = () => {
      rows.push({ id: '', title: '', say: '', seconds: '' })
      paint()
    }
    list.append(add)
  }
  paint()
  const save = async () => {
    const films = rows
      .map((row) => ({ ...(row.id ? { id: row.id } : {}), title: row.title.trim(), say: row.say.trim(), ...(Number(row.seconds) > 0 ? { seconds: Number(row.seconds) } : {}) }))
      .filter((row) => row.title || row.say)
    const noteText = note.querySelector('textarea').value.trim()
    try {
      // 草稿工作区:第一次改规划才真正建它
      if (!S.workspace) await ensureWorkspace()
      await patch(`/api/workspaces/${S.workspace}`, { plan: { ...(noteText ? { note: noteText } : {}), films } })
      closeDialog()
      await refresh()
      toast('Plan saved: the agent will draw from it when opening films')
    } catch (error) {
      toast(`Not saved: ${error.message}`)
    }
  }
  dialog('Series plan', body, [['Cancel', closeDialog], ['Save', save, true]], true)
}

/** 概览里的一行旁白:显示这部片子定下的供应商与音色,点开同一个音色弹窗 */
function ovVoiceHtml(st) {
  if (!st.voice) return '<p><b>Narration</b><button class="ov-voice" data-voice-open title="Choose narration provider and voice for this film"><span class="empty">Uses default voice; click to pick</span></button></p>'
  const label = `${st.voiceProvider ?? 'default'} · ${st.voice}`
  return `<p><b>Narration</b><button class="ov-voice" data-voice-open title="${esc(label)} (click to change)">${esc(label)}</button></p>`
}

/** 概览里的用量:一行累计,展开看每一轮 */
function ovUsageHtml(st) {
  const rounds = st.roundUsage ?? []
  if (!rounds.length) return '<div class="ov-fold"><b>Usage</b><span>No completed rounds yet</span></div>'
  return `<details class="ov-fold ov-usage-fold"><summary><b>Usage</b><span>${rounds.length} ${rounds.length === 1 ? 'round' : 'rounds'} · ${usageText(usageSum(rounds))}</span></summary><div class="ov-usage">${rounds.map((entry) => `<p><b>Round ${entry.round}</b><span>${usageText(entry.usage)}</span></p>`).join('')}</div></details>`
}

/** 概览里的附件:每个附件的用途与有没有进片。用途由 agent 定,这里只读,不给开关 */
function ovAttachmentsHtml(st) {
  const items = st.attachments ?? []
  if (!items.length) return ''
  const open = items.filter((item) => item.usage === 'undecided' || (item.usage === 'material' && !item.used)).length
  const usageName = { material: 'Material', reference: 'Reference', undecided: 'Undecided' }
  const rows = items.map((item) => {
    const state = item.usage === 'material' ? (item.used ? 'In film' : 'Not in film') : item.usage === 'reference' ? 'Reference only' : 'Undecided'
    const why = item.reason ? ` · ${item.reason}` : ''
    return `<p title="${esc(item.file)}"><b>${esc(item.name)}</b><span>${esc(usageName[item.usage] ?? item.usageLabel)} · ${state}${esc(why)}</span></p>`
  }).join('')
  return `<details class="ov-fold ov-usage-fold"><summary><b>Attachments</b><span>${items.length} ${items.length === 1 ? 'file' : 'files'}${open ? ` · ${open} pending` : ''} · usage decided by agent</span></summary><div class="ov-usage">${rows}</div></details>`
}

/** 概览视图:把画面这一块换成这一部的方案、镜头表与规划参考 */
function renderOverview() {
  const box = $('overview')
  const st = S.state
  if (!st) return box.replaceChildren()
  const plan = st.workspace?.plan
  const rows = plan?.films ?? []
  const total = filmTotal()
  const shots = allClips().filter((clip) => clip.kind !== 'audio')
  // 有片段没写起止时 seconds 是 null:显示已知部分,并说清楚
  const open = st.diagnostics?.openClips?.length ?? 0
  const secondsText = st.seconds ? `${Math.round(st.seconds * 10) / 10}s` : total > 0 ? `at least ${Math.round(total * 10) / 10}s (${open} ${open === 1 ? 'clip' : 'clips'} without range)` : ''
  const meta = [st.film ? `${st.film.width}×${st.film.height}` : '', secondsText, st.out ? 'Rendered' : 'Not rendered'].filter(Boolean).join(' · ')
  box.innerHTML = `
    <div class="ov-head"><b>${esc(st.title ?? S.film)}</b><span class="state">${esc(meta)}</span></div>
    <div class="ov-kv">
      <p><b>Topic</b>${st.topic ? esc(st.topic) : '<span class="empty">Not set</span>'}</p>
      <p><b>Narrative</b>${st.narrative ? esc(st.narrative) : '<span class="empty">Not set</span>'}</p>
      ${ovVoiceHtml(st)}
    </div>
    <div class="ov-shots">
      ${shots.length
        ? shots.map((clip, index) => {
          const span = SPAN(clip, total)
          const issues = issuesOf(clip.id)
          return `<button class="ov-shot${issues.length ? ' err' : ''}" data-clip="${esc(clip.id)}" title="${esc(clipName(clip))}${issues.length ? `\n${issues.map((issue) => issue.message).join('\n')}` : ''}"><img src="${thumbUrl(clip.id)}" alt="" loading="lazy" onerror="this.remove()"><span><b>${String(index + 1).padStart(2, '0')} ${esc(clip.shot ? `Shot ${clip.shot}` : clip.id)}</b><small>${span ? `${Math.round(span * 10) / 10}s` : ''}</small></span></button>`
        }).join('')
        : '<p class="ws-hint">No shots yet — once clips are arranged in the cut, every shot appears here. Click one to jump to it.</p>'}
    </div>
    ${ovAttachmentsHtml(st)}
    ${ovUsageHtml(st)}
    <details class="ov-fold"><summary><b>Series plan</b><span>${rows.length ? `${rows.length} ${rows.length === 1 ? 'film' : 'films'} · read-only, edit on the workspace page` : 'No series plan for this workspace yet'}</span></summary>${plan?.note ? `<p class="ws-plan-note">${esc(plan.note)}</p>` : ''}<ol class="ws-plan-rows">${rows.map((row, index) => planRowHtml(row, index)).join('')}</ol></details>`
}

/** 概览里点一格:跳到那一镜并切回画面;点旁白行:打开音色弹窗 */
function initOverview() {
  $('overview').onclick = (event) => {
    if (event.target.closest('[data-voice-open]')) return void voiceDialog()
    const shot = event.target.closest('[data-clip]')
    if (!shot) return
    const clip = findClip(shot.dataset.clip)
    if (!clip) return
    setView('film')
    seek(clip.at + 0.01)
  }
}

// ───────── 文案 / 分镜表页:逐拍编辑、划词批注、快改、确认文案 ─────────
const SC_FIELD_LABELS = { visual: 'Visual', screen: 'On-screen', say: 'Narration', sound: 'Audio', keyframe: 'Keyframe', transition: 'Transition', beat: 'Beats', facts: 'Facts' }
const SC_SCRIPT_FIELDS = ['say', 'visual', 'screen', 'sound', 'facts']
const SC_VISUAL_FIELDS = ['visual', 'screen', 'sound', 'keyframe', 'transition', 'beat']
const SC_PLACEHOLDERS = {
  say: 'Spoken narration for this beat',
  visual: 'What happens on screen',
  screen: 'Short text shown on screen',
  sound: 'Music / SFX',
  facts: 'Facts and sources for this beat',
  keyframe: 'How to render the keyframe: timestamp & frame',
  transition: 'Transition style',
  beat: 'Beat markers: which seconds carry the hits',
}
const scFieldLabel = (field, mode) => (field === 'screen' && mode === 'visual' ? 'Title card' : SC_FIELD_LABELS[field] ?? field)
const scFieldsOf = (mode, fields) => {
  const base = mode === 'visual' ? SC_VISUAL_FIELDS : SC_SCRIPT_FIELDS
  const extra = Object.keys(fields ?? {}).filter((key) => !base.includes(key))
  return [...base, ...extra]
}
const scPrimaryField = (mode) => (mode === 'script' ? 'say' : 'visual')
/** 舞台上的字段顺序:画面、屏显、事实是一组;口播和声音挨着放成一组 */
const scStageFieldsOf = (mode, fields) => {
  const list = scFieldsOf(mode, fields)
  if (mode !== 'script') return list
  const order = ['visual', 'screen', 'facts', 'say', 'sound']
  return [...order.filter((field) => list.includes(field)), ...list.filter((field) => !order.includes(field))]
}
const docFieldSelector = (field) => `[data-sfield="${CSS.escape(field)}"]`
const scChars = (text) => (String(text ?? '').match(/[\p{L}\p{N}]/gu) ?? []).length
const shortText = (text, max) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}
const currentScript = () => S.state?.script ?? null
const openNotesOf = (script) => (script?.notes ?? []).filter((note) => note.status === 'open')
const needsVoiceBeats = (script) => (script?.beats ?? [])
  .filter((beat) => (beat.fields.say ?? '').trim() !== '' && (!beat.voice || !beat.voice.matches))
  .map((beat) => beat.id)
const beatStateLabel = (state) => ({ draft: 'Draft', edited: 'Edited', added: 'Added', approved: 'Approved' })[state] ?? state
const notesBlock = (notes) => `【文案批注 · ${notes.length} 处】\n${notes.map((note) => `- 批注 ${note.id} @ 第 ${note.beat} 拍${note.quote ? `「${note.quote}」` : ''}:${note.note}`).join('\n')}`

/** 一拍里需要提醒的问题:收成页头的小「!」,悬停看明细,不再占页脚一行 */
function beatIssues(beat, script) {
  const issues = []
  if (script.mode === 'script') {
    const say = (beat.fields.say ?? '').trim()
    if (!say) {
      issues.push('Missing narration')
    } else {
      const chars = scChars(say)
      const estimated = chars / 4
      const over = Boolean(beat.seconds && estimated > beat.seconds + 0.05)
      if (over) issues.push(`Narration ~${estimated.toFixed(1)}s · exceeds beat length ${Math.round(beat.seconds * 10) / 10}s`)
      if (beat.voice && !beat.voice.matches) issues.push('Voice audio out of sync with narration — needs re-voicing')
    }
  } else {
    const visual = (beat.fields.visual ?? '').trim()
    const screen = (beat.fields.screen ?? '').trim()
    if (!visual) issues.push('Missing visual description')
    if (!screen) issues.push('Missing title card')
  }
  return issues
}

function beatFootHtml(beat, script) {
  if (S.factCheck.get(beat.id) === beat.hash) {
    return `<button class="sc-factchip" type="button" data-factcheck-dismiss title="Replaced via quick rewrite — facts have not been verified yet; click to dismiss">${ic('i-help')}Quick edit · Check facts · Dismiss</button>`
  }
  return ''
}

function beatActsHtml(beat) {
  return `${beat.revertable ? `<button class="sc-mini" type="button" data-beat-revert="${beat.id}" title="Revert to before the agent’s last edit">${ic('i-undo')}Revert</button>` : ''}<button class="sc-mini" type="button" data-beat-add="${beat.id}" title="Insert a beat after this one" aria-label="Insert a beat after beat ${beat.id}">${ic('i-plus')}</button><button class="sc-mini danger" type="button" data-beat-remove="${beat.id}" title="Delete this beat" aria-label="Delete beat ${beat.id}">${ic('i-trash')}</button>`
}

/** 一拍的起止秒(缺秒数按 3 秒占位,只为在轨道上排开) */
function docBeatSpan(script) {
  const secondsOf = (beat) => (typeof beat.seconds === 'number' && beat.seconds > 0 ? beat.seconds : 3)
  let cursor = 0
  return (script?.beats ?? []).map((beat) => {
    const start = cursor
    const seconds = secondsOf(beat)
    cursor += seconds
    return { beat, start, seconds, end: cursor }
  })
}

const fmtClock = (seconds) => {
  const total = Math.max(0, seconds)
  const mm = Math.floor(total / 60)
  const ss = Math.floor(total % 60)
  const tenth = Math.floor((total % 1) * 10)
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${tenth}`
}

/** 把批注引用的原文包成高亮;找不到引用的批注不硬塞 */
function renderFieldText(value, notes) {
  const text = String(value ?? '')
  if (!text) return ''
  const usable = (notes ?? []).filter((note) => note.quote && text.includes(note.quote))
  if (usable.length === 0) return esc(text)
  let out = ''
  let rest = text
  while (rest) {
    let hit = null
    for (const note of usable) {
      const idx = rest.indexOf(note.quote)
      if (idx < 0) continue
      if (!hit || idx < hit.idx || (idx === hit.idx && note.quote.length > hit.note.quote.length)) hit = { idx, note }
    }
    if (!hit) {
      out += esc(rest)
      break
    }
    out += esc(rest.slice(0, hit.idx))
    const status = hit.note.status === 'resolved' ? 'resolved' : hit.note.status === 'sent' ? 'sent' : 'open'
    const active = S.docNoteFocus === hit.note.id ? ' active' : ''
    out += `<mark class="sc-mark n-${status}${active}" data-note-mark="${esc(hit.note.id)}" data-note-beat="${esc(hit.note.beat)}" tabindex="0" title="Hover or click to view note ${esc(hit.note.id)}">${esc(hit.note.quote)}</mark>`
    rest = rest.slice(hit.idx + hit.note.quote.length)
  }
  return out
}

function fieldViewHtml(field, value, notes) {
  if (!String(value ?? '').trim()) return `<span class="sc-sph">${esc(SC_PLACEHOLDERS[field] ?? '')}</span>`
  return renderFieldText(value, notes)
}

function stageFieldHtml(beat, field, mode, notes, editingField) {
  const value = beat.fields[field] ?? ''
  const primary = field === scPrimaryField(mode)
  const label = esc(scFieldLabel(field, mode))
  const placeholder = esc(SC_PLACEHOLDERS[field] ?? '')
  const empty = !value.trim()
  const editing = editingField === field
  const beatNotes = (notes ?? []).filter((note) => note.beat === beat.id)
  const classes = ['sc-sfield', `f-${field}`]
  if (primary) classes.push('sc-primary')
  if (empty && !primary) classes.push('is-empty')
  if (editing) classes.push('editing')
  return `<div class="${classes.join(' ')}" data-sfield="${field}">
      <span class="sc-sflabel">${label}</span>
      <div class="sc-sfbody">
        <div class="sc-sview" data-field-view="${field}" role="button" tabindex="0" title="${editing ? '' : `Click to edit ${label}`}">${fieldViewHtml(field, value, beatNotes)}</div>
        ${empty && !primary ? `<button class="sc-addfield" type="button" data-field-open="${field}" title="Add ${label}">+ ${label}</button>` : ''}
        <textarea class="sc-sedit" rows="1" data-doc-field="${field}" data-beat="${esc(beat.id)}" aria-label="${label}" placeholder="${placeholder}">${esc(value)}</textarea>
      </div>
      <span class="sc-sf-acts">
        ${empty ? '' : `<button class="sc-mini" type="button" data-field-note="${field}" title="Add a note on ${label}">${ic('i-chat')}Note</button>`}
        <button class="sc-mini" type="button" data-field-edit="${field}" title="Edit ${label}">${ic('i-pen')}Edit</button>
      </span>
    </div>`
}

function stageBeatHtml(beat, script, notes) {
  const fields = scStageFieldsOf(script.mode, beat.fields)
  const issues = beatIssues(beat, script)
  return `<article class="sc-beat sc-stage-beat ${beat.state}${beat.locked ? ' locked' : ''}" data-beat="${esc(beat.id)}">
    <header class="sc-beat-head">
      <span class="sc-num mono">${esc(beat.id)}</span>
      <input class="sc-title-inp" data-beat-title value="${esc(beat.title)}" aria-label="Beat ${esc(beat.id)} title" placeholder="Beat title">
      <label class="sc-sec" title="Beat duration (seconds)"><input type="number" data-beat-seconds min="0" step="0.1" value="${beat.seconds ?? ''}" aria-label="Beat ${esc(beat.id)} seconds"><span>s</span></label>
      <span class="sc-state s-${beat.state}" data-beat-state>${esc(beatStateLabel(beat.state))}</span>
      <span class="sc-flag-wrap" data-beat-flag-wrap ${issues.length ? '' : 'hidden'}>
        <button class="sc-beat-flag" type="button" data-beat-flag aria-expanded="false" aria-label="This beat has notices">!</button>
        <span class="sc-flag-pop" data-flag-pop role="tooltip">${esc(issues.join(' · '))}</span>
      </span>
      <span class="sc-lock" data-beat-lock title="You edited this beat by hand: the agent will not overwrite it unless unlocked by a note" ${beat.locked ? '' : 'hidden'}>${ic('i-lock')}</span>
      <span class="sc-beat-acts" data-beat-acts>${beatActsHtml(beat)}</span>
    </header>
    <div class="sc-stage-fields">${fields.map((field) => `${stageFieldHtml(beat, field, script.mode, notes, S.docEditField)}${field === 'visual' ? annotationsHtml(beat, script) : ''}`).join('')}</div>
    <footer class="sc-beat-foot" data-beat-foot>${beatFootHtml(beat, script)}</footer>
  </article>`
}

function docTransportHtml(script, selectedId, index) {
  const spans = docBeatSpan(script)
  const total = spans.at(-1)?.end ?? 0
  const selected = spans.find((span) => span.beat.id === selectedId)
  const at = Math.min(Math.max(S.docPlayTime, 0), total)
  const time = S.docPlaying ? at : at >= total && total > 0 ? total : selected && at >= selected.start && at < selected.end ? at : selected?.start ?? 0
  return `<div class="sc-transport">
      <button class="sc-tbtn" type="button" data-doc-step="-1" title="Previous beat" aria-label="Previous beat" ${index <= 0 ? 'disabled' : ''}>${ic('i-left')}</button>
      <button class="sc-tbtn sc-play" type="button" data-doc-play title="${S.docPlaying ? 'Pause rehearsal' : 'Rehearse pacing by beat duration (silent)'}" aria-label="${S.docPlaying ? 'Pause rehearsal' : 'Play rehearsal'}">${ic(S.docPlaying ? 'i-pause' : 'i-play')}</button>
      <button class="sc-tbtn" type="button" data-doc-step="1" title="Next beat" aria-label="Next beat" ${index >= spans.length - 1 ? 'disabled' : ''}>${ic('i-right')}</button>
      <span class="sc-clock mono" id="scTime">${fmtClock(time)} / ${fmtClock(total)}</span>
      <span class="sc-beat-pos" id="scBeatPos">Beat ${esc(selectedId)} · ${index + 1}/${spans.length}</span>
      <span class="sc-transport-tail">
        <span class="sc-transport-hint">Rehearsal follows text & timing; switch to Live preview for real visuals</span>
        <button class="sc-addbeat" type="button" data-beat-add="" title="Add a beat at the end" aria-label="Add a beat at the end">${ic('i-plus')}Add beat</button>
      </span>
    </div>`
}

function timelineHtml(script, selectedId) {
  const spans = docBeatSpan(script)
  const total = spans.at(-1)?.end || 1
  const lanes = script.mode === 'visual'
    ? [['visual', 'Visual'], ['screen', 'On-screen'], ['sound', 'Audio']]
    : [['visual', 'Visual'], ['screen', 'On-screen'], ['say', 'Narration'], ['sound', 'Audio']]
  const ratio = Math.min(1, Math.max(0, S.docPlayTime / total))
  const ruler = spans
    .map((span) => `<span class="sc-tick" style="flex:${span.seconds} 1 0">${fmtClock(span.start).replace(/\.\d$/, '')}</span>`)
    .join('')
  const rows = lanes
    .map(([key, label]) => {
      const cells = spans
        .map((span) => {
          const beat = span.beat
          const value = (beat.fields[key] ?? '').trim()
          const active = beat.id === selectedId
          const flex = `flex:${span.seconds} 1 0`
          const beatNotes = (script.notes ?? []).filter((note) => note.beat === beat.id)
          const noteCount = beatNotes.length
          const badge = noteCount
            ? `<span class="sc-tl-nb${beatNotes.some((note) => note.status === 'open') ? ' open' : ''}" title="${noteCount} ${noteCount === 1 ? 'note' : 'notes'}">${ic('i-chat')}${noteCount}</span>`
            : ''
          if (!value) {
            return `<button class="sc-tl-cell empty${key === 'visual' ? ' main' : ''}${active ? ' on' : ''}" type="button" style="${flex}" data-tl-beat="${esc(beat.id)}" data-tl-field="${key}" data-tl-empty="1" title="Select beat ${esc(beat.id)} and add ${label}"><span class="sc-tl-empty">${key === 'visual' ? badge : ''}</span></button>`
          }
          if (key === 'visual') {
            return `<button class="sc-tl-cell main${active ? ' on' : ''}" type="button" style="${flex}" data-tl-beat="${esc(beat.id)}" data-tl-field="${key}" title="Beat ${esc(beat.id)} · ${esc(beat.title)}">
                <span class="sc-tl-top"><span class="sc-num mono">${esc(beat.id)}</span><b>${esc(shortText(beat.title, 14))}</b><small>${Math.round(span.seconds * 10) / 10}s</small>${badge}</span>
              </button>`
          }
          return `<button class="sc-tl-cell${active ? ' on' : ''}" type="button" style="${flex}" data-tl-beat="${esc(beat.id)}" data-tl-field="${key}" title="Beat ${esc(beat.id)} · ${label}"><span class="sc-tl-text">${esc(shortText(value, 18))}</span></button>`
        })
        .join('')
      return `<div class="sc-lane"><span class="sc-lane-label">${label}</span><div class="sc-lane-track">${cells}</div></div>`
    })
    .join('')
  return `<section class="sc-tl-wrap"><div class="sc-tl" id="scTracks" style="--play-ratio:${ratio}">
      <div class="sc-tl-ruler"><span class="sc-lane-label"></span><div class="sc-lane-track sc-ruler">${ruler}</div></div>
      ${rows}
      <div class="sc-playhead" id="scPlayhead" aria-hidden="true"></div>
    </div></section>`
}

/** 叙事方式:执行文档写出来之前可以选,写出来之后只作只读标记 */
function docModeHtml(script) {
  const mode = script.mode
  return `<div class="sc-mode-wrap">
      <span class="sc-mode-label">Narrative mode</span>
      <div class="seg sc-mode" role="radiogroup" aria-label="Narrative mode" title="Choose how this film is driven: editable before writing the first beat, locked once the document exists">
        <button type="button" role="radio" aria-checked="${mode === 'script'}" data-doc-mode="script" class="${mode === 'script' ? 'on' : ''}">Script-driven</button>
        <button type="button" role="radio" aria-checked="${mode === 'visual'}" data-doc-mode="visual" class="${mode === 'visual' ? 'on' : ''}">Visual-driven</button>
      </div>
    </div>`
}

function scriptHeadHtml(st, script) {
  const mode = script.mode
  const beats = script.beats ?? []
  const busy = Boolean(S.streaming || st?.busy)
  const pause = S.streaming ? S.livePause : st?.pending
  const pendingScript = pause?.kind === 'approval' && pause.stage === 'script'
  const pendingLook = pause?.kind === 'approval' && pause.stage === 'look'
  const look = st?.look ?? null
  const need = needsVoiceBeats(script)
  const changed = [...(script.changed ?? []), ...(script.removed ?? []).map((id) => `${id} (removed)`)]
  const modeTip = mode === 'script'
    ? 'Script-driven: write narration beat by beat, then synthesize voice per beat after approval'
    : 'Visual-driven: confirm storyboard and keyframes together on the Keyframes page; edit visuals, title cards, and beats here, then re-confirm'
  let status = '<span class="sc-pill">Not written</span>'
  if (script.exists) {
    if (mode === 'visual') {
      // 画面驱动没有文案门禁:页头状态读分镜与关键帧确认(look),改了文档或关键帧就过期
      if (look?.approved && !look.stale) {
        const when = look.approvedAt ? ` · ${new Date(look.approvedAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })}` : ''
        status = `<span class="sc-pill ok" title="Shots & keyframes are confirmed. Editing the storyboard or re-rendering keyframes reverts this to unconfirmed.">${ic('i-check')}Approved${when}</span>`
      } else if (look?.stale) {
        const bits = [
          look.changed?.length ? `storyboard edited: ${look.changed.join(', ')}` : '',
          look.changedStills?.length ? `keyframes updated: ${look.changedStills.join(', ')}` : '',
          look.removed?.length ? `removed: ${look.removed.join(', ')}` : '',
        ].filter(Boolean)
        status = `<span class="sc-pill warn" title="${esc(`Shots or keyframes changed after approval: ${bits.join('; ')}. Confirm again after changing shots or re-rendering keyframes.`)}">Approved · changed</span>`
      } else if (pendingLook) {
        status = `<span class="sc-pill warn" title="Shots & keyframes are waiting on you: review them shot by shot on the confirm page, then approve or point out what to change.">Waiting on you</span>`
      } else {
        status = `<span class="sc-pill" title="Shots & keyframes are not confirmed yet: once every beat has a keyframe, confirm them together on the Keyframes page.">Not confirmed</span>`
      }
    } else if (script.approved && !script.stale) {
      const when = script.approvedAt ? ` · ${new Date(script.approvedAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })}` : ''
      const tip = `Script approved${script.approvedAt ? ` (${new Date(script.approvedAt).toLocaleString('en-US', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })})` : ''}. Editing a beat only invalidates that beat; other narration and timings stay intact.`
      status = `<span class="sc-pill ok" title="${esc(tip)}">${ic('i-check')}Approved${when}</span>`
    } else if (script.stale) {
      const tip = `Changed ${changed.length} beats after approval: ${changed.join(', ')}. Those beats need narration re-synthesized and durations backfilled.`
      status = `<span class="sc-pill warn" title="${esc(tip)}">Approved · ${changed.length} ${changed.length === 1 ? 'beat' : 'beats'} changed</span>`
    } else {
      const tip = `The script is not confirmed yet${pendingScript ? ': the agent is waiting on you' : ''}. Shot confirmation and full rendering come after.`
      status = `<span class="sc-pill" title="${esc(tip)}">Not confirmed</span>`
    }
  }
  const modeBadge = script.exists
    ? `<span class="sc-pill sc-mode-pill" title="${esc(modeTip)} · The narrative mode is set by the written script document: to switch, delete the document and start over">${ic('i-lock')}${mode === 'script' ? 'script-driven' : 'visual-driven'}</span>`
    : ''
  let voice = ''
  if (script.exists && mode === 'script' && script.approved && !busy && need.length) {
    const canRevoice = Boolean(S.library?.llm)
    const tip = `These approved beats still have no narration: ${need.join(', ')}${canRevoice ? ' · click to have the agent redo them' : ''}`
    voice = canRevoice
      ? `<button class="sc-pill sc-voice-btn" type="button" data-doc-revoice title="${esc(tip)}">${ic('i-mic')}Re-voice ${need.length}</button>`
      : `<span class="sc-pill sc-voice-note" title="${esc(tip)}">${ic('i-mic')}No voice ${need.length}</span>`
  }
  const preambleToggle = script.preamble?.trim()
    ? `<button class="sc-pill sc-preamble-btn${S.docPreambleOpen ? ' on' : ''}" type="button" data-preamble-toggle aria-expanded="${S.docPreambleOpen}" title="Read the framing at the top of this document">${ic('i-book')}Framing</button>`
    : ''
  let confirm = ''
  if (mode === 'script' && script.exists) {
    if (pendingScript) {
      confirm = `<button class="btn btn-accent" type="button" data-script-confirm ${busy ? 'disabled' : ''} title="${busy ? 'A round is still running' : 'Approve the script: the agent continues from there'}">Approve script & continue</button>`
    } else {
      const missing = beats.filter((beat) => !(beat.fields.say ?? '').trim()).map((beat) => beat.id)
      const done = script.approved && !script.stale
      const disabled = busy || beats.length === 0 || missing.length > 0 || done
      let label = done ? 'Script approved' : script.stale ? 'Approve the new version' : 'Approve script'
      if (!disabled && need.length > 0) label = 'Approve & voice'
      const why = missing.length ? `These beats are still missing narration: ${missing.join(', ')}`
        : beats.length === 0 ? 'No beats yet'
          : done ? 'The script is approved and unchanged'
            : busy ? 'A round is still running; wait for it before confirming'
              : 'The agent needs the script confirmed before shots and rendering'
      const voiceWhy = !done && !missing.length && !busy && need.length ? ` · these beats need narration: ${need.join(', ')}` : ''
      confirm = `<button class="btn btn-accent" type="button" data-script-confirm ${disabled ? 'disabled' : ''} title="${esc(why + voiceWhy)}">${esc(label)}</button>`
    }
  } else if (mode === 'visual' && script.exists) {
    if (pendingLook) {
      confirm = `<button class="btn btn-accent" type="button" data-open-look title="Review shots and keyframes one by one; approve or point out what to change">Open the confirm page</button>`
    } else if (!(look?.approved && !look.stale)) {
      const missing = look?.missingStills?.length ?? 0
      const tip = missing > 0
        ? `${missing} beats have no keyframe: see the shot list on the confirm page first, and let the agent fill the missing ones`
        : look?.stale ? 'Shots or keyframes changed after approval: check and confirm again on the confirm page' : 'Review shots and keyframes one by one and confirm'
      confirm = `<button class="btn btn-accent" type="button" data-open-look title="${esc(tip)}">Open the confirm page</button>`
    } else {
      // 画面驱动顶栏只有「关键帧」页签:从分镜表改完要能直接回到关键帧页
      confirm = '<button class="btn btn-compact" type="button" data-open-look title="Back to the keyframe page to review shot by shot">See keyframes</button>'
    }
  }
  const seconds = Math.round((script.totalSeconds ?? 0) * 10) / 10
  return `<div class="sc-head-main">
      <b class="sc-name" title="${esc(script.file)}">${mode === 'script' ? 'Script' : 'Storyboard'}</b>
      ${status}
      ${script.exists ? `<span class="sc-sum" data-doc-summary>${beats.length} ${beats.length === 1 ? 'beat' : 'beats'} · ${seconds}s total</span>` : ''}
      ${preambleToggle}
    </div>
    <div class="sc-head-right">${voice}${modeBadge}${confirm}</div>`
}

const noteChipStatus = (note) => (note.status === 'open' ? 'Pending' : note.status === 'sent' ? 'Sent' : note.outcome === 'changed' ? 'Updated' : 'Kept')

function noteHtml(note, script) {
  const beat = (script.beats ?? []).find((item) => item.id === note.beat)
  const status = note.status === 'open' ? 'Pending' : note.status === 'sent' ? 'Sent · awaiting reply' : note.outcome === 'changed' ? 'Updated' : 'Kept'
  const reply = note.status === 'resolved' && note.reply
    ? `<p class="sc-note-reply">${esc(note.reply)}${note.linked?.length ? ` · changed ${esc(note.linked.join(', '))}` : ''}</p>`
    : ''
  return `<div class="sc-note ${note.status}${note.outcome ? ` ${note.outcome}` : ''}${S.docNoteFocus === note.id ? ' active' : ''}" data-note="${note.id}">
    <div class="sc-note-head">
      <button class="sc-note-id mono" type="button" data-note-jump="${note.beat}" title="Jump to beat ${note.beat}${beat ? ` · ${esc(beat.title)}` : ''}">${esc(note.id)}</button>
      ${note.quote ? `<span class="sc-note-quote" title="${esc(note.quote)}">“${esc(note.quote)}”</span>` : '<span class="sc-note-quote"></span>'}
      <span class="sc-note-st">${status}</span>
      <span class="sc-note-acts">
        ${note.status === 'resolved'
          ? `<button class="sc-mini" type="button" data-note-reopen="${note.id}">${ic('i-refresh')}Reopen</button>`
          : `<button class="sc-mini" type="button" data-note-resolve="${note.id}" title="Mark resolved">${ic('i-check')}Resolve</button>`}
        <button class="sc-mini" type="button" data-note-edit="${note.id}" title="Edit this note">${ic('i-pen')}Edit</button>
        <button class="sc-mini danger" type="button" data-note-delete="${note.id}" title="Delete this note">${ic('i-trash')}</button>
      </span>
    </div>
    <p class="sc-note-text">${esc(note.note)}</p>
    ${reply}
  </div>`
}

/** 正文区的空状态:还没有执行文档时给一张干净的引导卡,不叠横幅、不开批注栏 */
function scriptEmptyHtml(script) {
  if (script.exists) return `<div class="sc-empty">No beats yet — ask the agent in chat to draft the beats, or add one manually.<button class="sc-addbtn" type="button" data-beat-add="" title="Write the first beat yourself">${ic('i-plus')}Write first beat</button></div>`
  const visual = script.mode === 'visual'
  return `<div class="sc-welcome">
      <span class="sc-welcome-kicker">Production document</span>
      <h3>No ${visual ? 'storyboard' : 'script'} yet</h3>
      <p>${visual ? 'Visual-driven: no line-by-line narration — define visuals, title cards, keyframes, and beats shot by shot.' : 'Script-driven: write spoken narration beat by beat, then synthesize voice per beat once approved.'}</p>
      <p>Describe what this film is about in the chat on the right — once the agent writes <code>${esc(script.file)}</code>, it will appear here.</p>
      <div class="sc-welcome-mode">
        ${docModeHtml(script)}
        <small>Editable before the first beat; locked once the document is written.</small>
      </div>
      <button class="sc-addbtn" type="button" data-beat-add="" title="Write the first beat without waiting for the agent">${ic('i-plus')}Write first beat</button>
    </div>`
}

/** 批注贴在当前拍的画面描述下面:默认只占一行小标签,悬停或点开再看详细 */
function annotationsHtml(beat, script) {
  const notes = script.notes ?? []
  const mine = notes.filter((note) => note.beat === beat.id)
  if (mine.length === 0) return ''
  const order = { open: 0, sent: 1, resolved: 2 }
  const sorted = [...mine].sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3))
  const pinned = sorted.some((note) => note.id === S.docNoteFocus)
  const chips = sorted.map((note) => {
    const active = S.docNoteFocus === note.id ? ' active' : ''
    return `<button class="sc-note-chip ${note.status}${note.outcome ? ` ${note.outcome}` : ''}${active}" type="button" data-note-chip="${esc(note.id)}" data-note-beat="${esc(note.beat)}" title="${esc(note.quote ? `“${note.quote}” · ${note.note}` : note.note)}">${esc(note.id)} ${noteChipStatus(note)}</button>`
  }).join('')
  return `<div class="sc-annots${pinned ? ' pinned' : ''}" id="scAnnots" data-annots>
      <div class="sc-annots-head">
        <span class="sc-annots-title">${ic('i-chat')}Notes ${mine.length}</span>
        <span class="sc-note-chips">${chips}</span>
      </div>
      <div class="sc-note-pop" id="scNotePop">${sorted.map((note) => noteHtml(note, script)).join('')}</div>
    </div>`
}

function syncPreamblePop() {
  const pop = $('scPreamblePop')
  if (pop) pop.hidden = !S.docPreambleOpen
  const btn = document.querySelector('#scTop [data-preamble-toggle]')
  if (btn) {
    btn.classList.toggle('on', S.docPreambleOpen)
    btn.setAttribute('aria-expanded', String(S.docPreambleOpen))
  }
}

/** 文本域跟内容长高:去掉浏览器自带的 resize 手柄,像正文一样排 */
function growDocArea(area) {
  if (!(area instanceof HTMLTextAreaElement) || area.offsetParent === null) return
  area.style.height = 'auto'
  area.style.height = `${area.scrollHeight}px`
}

function growDocAreas(root) {
  if (!root) return
  for (const area of root.querySelectorAll('textarea[data-doc-field]')) growDocArea(area)
}

/** 当前选中的拍:不在拍列表里就落回第一拍 */
function selectedDocBeat(script) {
  const beats = script?.beats ?? []
  if (beats.length === 0) return { beat: null, index: -1, spans: [] }
  const spans = docBeatSpan(script)
  let beat = beats.find((item) => item.id === S.docBeat)
  if (!beat) {
    beat = beats[0]
    S.docBeat = beat.id
    S.docEditField = null
  }
  const index = spans.findIndex((span) => span.beat.id === beat.id)
  return { beat, index, spans }
}

/** 画一遍文案页:上面是当前拍的预演舞台,下面是按拍长排开的轨道;重建前先记下焦点与滚动 */
function renderScript() {
  const view = $('scriptView')
  const st = S.state
  const script = st?.script
  if (!view) return
  if (!st || !script || S.scope !== 'film') return view.replaceChildren()
  const active = document.activeElement
  let focus = null
  if (active instanceof HTMLTextAreaElement && view.contains(active) && active.dataset.docField) {
    focus = { beat: active.dataset.beat, field: active.dataset.docField, start: active.selectionStart, end: active.selectionEnd, area: true }
  } else if (active instanceof HTMLInputElement && view.contains(active)) {
    const field = active.matches('[data-beat-title]') ? 'title' : active.matches('[data-beat-seconds]') ? 'seconds' : null
    if (field) focus = { beat: active.closest('[data-beat]')?.dataset.beat, field, start: active.selectionStart, end: active.selectionEnd, area: false }
  }
  const stageEl = $('scStage')
  const stageScroll = stageEl ? stageEl.scrollTop : 0
  const prevBeat = stageEl?.querySelector('.sc-beat')?.dataset.beat
  const layoutEl = view.querySelector('.sc-layout')
  const layoutScroll = layoutEl ? layoutEl.scrollTop : 0
  const beats = script.beats ?? []
  const hasBeats = beats.length > 0
  const notes = script.notes ?? []
  const preamble = script.preamble?.trim() ?? ''
  const { beat: selected, index } = selectedDocBeat(script)
  view.innerHTML = `
    <div class="sc-top" id="scTop">${scriptHeadHtml(st, script)}</div>
    ${preamble ? `<div class="sc-preamble-pop" id="scPreamblePop" ${S.docPreambleOpen ? '' : 'hidden'}><b>Framing</b><div class="md">${mdLite(preamble)}</div></div>` : ''}
    <div class="sc-layout">
      <div class="sc-main" id="scMain">
        ${hasBeats
          ? `<div class="sc-stage" id="scStage">${stageBeatHtml(selected, script, notes)}</div>
            <div id="scTransport">${docTransportHtml(script, selected.id, index)}</div>
            <div id="scTimeline">${timelineHtml(script, selected.id)}</div>`
          : scriptEmptyHtml(script)}
      </div>
    </div>`
  growDocAreas(view)
  const nextStage = $('scStage')
  if (nextStage) nextStage.scrollTop = prevBeat === selected?.id ? stageScroll : 0
  const nextLayout = view.querySelector('.sc-layout')
  if (nextLayout) nextLayout.scrollTop = layoutScroll
  if (focus && focus.beat) {
    const selector = focus.area
      ? `[data-doc-field="${CSS.escape(focus.field)}"]`
      : focus.field === 'title' ? '[data-beat-title]' : '[data-beat-seconds]'
    const target = view.querySelector(`[data-beat="${CSS.escape(focus.beat)}"] ${selector}`)
    if (target) {
      target.focus()
      try { target.setSelectionRange(focus.start, focus.end) } catch { /* 合成事件或不可见时不设选区 */ }
      if (focus.area) growDocArea(target)
    }
  }
  renderDocFloat()
}

/** 只换页头(保存一拍后不动舞台 DOM,免得打断正在连续修改的输入框) */
function refreshScriptHead() {
  const st = S.state
  const script = st?.script
  if (!script) return
  const top = $('scTop')
  if (top) top.innerHTML = scriptHeadHtml(st, script)
}

/** 只换下面的轨道与运输条(不含输入控件,可以整块重建) */
function refreshDocTimeline() {
  const script = currentScript()
  if (!script) return
  const beats = script.beats ?? []
  if (beats.length === 0) return
  const tl = $('scTimeline')
  if (tl) tl.innerHTML = timelineHtml(script, S.docBeat)
  const box = $('scTransport')
  if (box) {
    const index = Math.max(0, beats.findIndex((beat) => beat.id === S.docBeat))
    box.innerHTML = docTransportHtml(script, S.docBeat, index)
  }
}

/** 只刷新舞台上的状态、锁、操作、脚注与各字段的只读文字 */
function refreshBeatCard(beat) {
  const script = S.state?.script
  if (!script || !beat) return
  const card = document.querySelector(`#scriptView [data-beat="${CSS.escape(beat.id)}"]`)
  if (!card) return
  card.className = `sc-beat sc-stage-beat ${beat.state}${beat.locked ? ' locked' : ''}`
  const state = card.querySelector('[data-beat-state]')
  if (state) {
    state.textContent = beatStateLabel(beat.state)
    state.className = `sc-state s-${beat.state}`
  }
  const lock = card.querySelector('[data-beat-lock]')
  if (lock) lock.hidden = !beat.locked
  const flagWrap = card.querySelector('[data-beat-flag-wrap]')
  if (flagWrap) {
    const issues = beatIssues(beat, script)
    flagWrap.hidden = issues.length === 0
    const pop = flagWrap.querySelector('[data-flag-pop]')
    if (pop) pop.textContent = issues.join(' · ')
    flagWrap.classList.remove('open')
    const flag = flagWrap.querySelector('[data-beat-flag]')
    if (flag) flag.setAttribute('aria-expanded', 'false')
  }
  const acts = card.querySelector('[data-beat-acts]')
  if (acts) acts.innerHTML = beatActsHtml(beat)
  const foot = card.querySelector('[data-beat-foot]')
  if (foot) foot.innerHTML = beatFootHtml(beat, script)
  const notes = (script.notes ?? []).filter((note) => note.beat === beat.id)
  for (const box of card.querySelectorAll('.sc-sfield')) {
    const field = box.dataset.sfield
    const primary = field === scPrimaryField(script.mode)
    const value = beat.fields[field] ?? ''
    const editing = S.docBeat === beat.id && S.docEditField === field
    box.classList.toggle('editing', editing)
    box.classList.toggle('is-empty', !String(value).trim() && !primary)
    if (!editing) {
      const view = box.querySelector('[data-field-view]')
      if (view) view.innerHTML = fieldViewHtml(field, value, notes)
    }
  }
}

/** 编辑态只改字段上的类,不重建舞台 */
function syncStageEditing() {
  const view = $('scriptView')
  if (!view) return
  for (const box of view.querySelectorAll('.sc-sfield')) {
    box.classList.toggle('editing', box.dataset.sfield === S.docEditField)
  }
}

/** 把刚改完还没回来的文字先画回只读视图,免得闪回旧内容 */
function paintStageField(beatId, field, value) {
  const script = currentScript()
  const card = document.querySelector(`#scriptView [data-beat="${CSS.escape(beatId)}"]`)
  if (!script || !card) return
  const box = card.querySelector(`.sc-sfield${docFieldSelector(field)}`)
  if (!box) return
  const notes = (script.notes ?? []).filter((note) => note.beat === beatId)
  const view = box.querySelector('[data-field-view]')
  if (view) view.innerHTML = fieldViewHtml(field, value, notes)
  box.classList.toggle('is-empty', !String(value).trim() && field !== scPrimaryField(script.mode))
}

function focusDocArea(area) {
  if (!(area instanceof HTMLTextAreaElement)) return
  growDocArea(area)
  area.focus()
  const end = area.value.length
  try { area.setSelectionRange(end, end) } catch { /* 不可见时不设选区 */ }
}

/** 点一个字段的文字:进入编辑态,光标落到末尾 */
function beginDocEdit(beatId, field) {
  const script = currentScript()
  const beat = script?.beats.find((item) => item.id === beatId)
  if (!beat) return
  const span = docBeatSpan(script).find((item) => item.beat.id === beatId)
  const changed = S.docBeat !== beatId
  if (S.docPlaying) stopDocPlay()
  S.docBeat = beatId
  S.docEditField = field
  S.docNoteFocus = null
  S.docFloat = null
  if (span) S.docPlayTime = span.start
  if (changed) renderScript()
  else {
    syncStageEditing()
    syncDocNoteFocus()
  }
  focusDocArea(document.querySelector(`#scriptView [data-beat="${CSS.escape(beatId)}"] [data-doc-field="${CSS.escape(field)}"]`))
  renderDocFloat()
}

/** 退出编辑态:先把刚改的文字画回只读视图,保存请求回来后再按服务端状态刷新 */
function exitDocEdit() {
  const field = S.docEditField
  if (!field) return
  const beatId = S.docBeat
  const area = document.querySelector(`#scriptView [data-beat="${CSS.escape(beatId ?? '')}"] [data-doc-field="${CSS.escape(field)}"]`)
  const value = area instanceof HTMLTextAreaElement ? area.value : null
  S.docEditField = null
  syncStageEditing()
  if (beatId && value !== null) paintStageField(beatId, field, value)
  const total = docBeatSpan(currentScript()).at(-1)?.end ?? 0
  syncDocPlayDom(S.docPlayTime, total)
  renderDocFloat()
}

/** 选中一拍:舞台换成这一拍,播放头回到这一拍开头 */
function selectDocBeat(id, options = {}) {
  const script = currentScript()
  const span = docBeatSpan(script).find((item) => item.beat.id === id)
  if (!span) return
  if (S.docPlaying) stopDocPlay()
  const changed = S.docBeat !== id
  S.docBeat = id
  S.docPlayTime = span.start
  S.docEditField = null
  S.docFloat = null
  if (!options.keepNote) S.docNoteFocus = null
  if (changed) renderScript()
  else {
    syncStageEditing()
    syncDocNoteFocus()
    renderDocFloat()
  }
  if (options.field) beginDocEdit(id, options.field)
}

/** 点舞台上的批注高亮:在画面描述下展开那条批注并闪一下 */
function focusDocNote(noteId, beatId) {
  const script = currentScript()
  const note = (script?.notes ?? []).find((item) => item.id === noteId)
  if (!note) return
  const beat = beatId || note.beat
  const span = docBeatSpan(script).find((item) => item.beat.id === beat)
  if (S.docPlaying) stopDocPlay()
  S.docNoteFocus = note.id
  S.docEditField = null
  S.docFloat = null
  if (span && S.docBeat !== span.beat.id) {
    S.docBeat = span.beat.id
    S.docPlayTime = span.start
  }
  renderScript()
  const card = document.querySelector(`#scAnnots [data-note="${CSS.escape(note.id)}"]`)
  if (card) {
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    card.classList.add('flash')
    setTimeout(() => card.classList.remove('flash'), 1200)
  }
}

/** 批注聚焦或悬停的类名同步:不重建 DOM */
function syncDocNoteFocus() {
  const annots = $('scAnnots')
  if (annots) {
    annots.classList.toggle('pinned', Boolean(S.docNoteFocus))
    annots.classList.remove('show-detail')
    for (const node of annots.querySelectorAll('.sc-note[data-note], .sc-note-chip[data-note-chip]')) {
      const id = node.dataset.note ?? node.dataset.noteChip
      node.classList.toggle('active', Boolean(S.docNoteFocus) && S.docNoteFocus === id)
    }
    delete annots.dataset.hoverNote
  }
  for (const mark of document.querySelectorAll('#scriptView .sc-mark[data-note-mark]')) {
    mark.classList.toggle('active', Boolean(S.docNoteFocus) && S.docNoteFocus === mark.dataset.noteMark)
  }
}

/** 预演播放的时钟:只走时间和播放头,跨拍时换舞台;不播声音 */
function syncDocPlayDom(time, total) {
  const ratio = total ? Math.min(1, Math.max(0, time / total)) : 0
  const tracks = $('scTracks')
  if (tracks) tracks.style.setProperty('--play-ratio', String(ratio))
  const clockEl = $('scTime')
  if (clockEl) clockEl.textContent = `${fmtClock(time)} / ${fmtClock(total)}`
  const pos = $('scBeatPos')
  const script = currentScript()
  if (pos && script) {
    const spans = docBeatSpan(script)
    const idx = spans.findIndex((span) => span.beat.id === S.docBeat)
    if (idx >= 0) pos.textContent = `Beat ${S.docBeat} · ${idx + 1}/${spans.length}`
  }
}

function stopDocPlay() {
  if (docPlayRaf) {
    cancelAnimationFrame(docPlayRaf)
    docPlayRaf = 0
  }
  if (!S.docPlaying) return
  S.docPlaying = false
  const btn = document.querySelector('#scriptView [data-doc-play]')
  if (btn) {
    btn.innerHTML = ic('i-play')
    btn.title = 'Rehearse pacing by beat duration (silent)'
    btn.setAttribute('aria-label', 'Play rehearsal')
  }
  const total = docBeatSpan(currentScript()).at(-1)?.end ?? 0
  syncDocPlayDom(S.docPlayTime, total)
}

function startDocPlay() {
  const spans = docBeatSpan(currentScript())
  if (spans.length === 0) return
  const total = spans.at(-1).end
  const span = spans.find((item) => item.beat.id === S.docBeat) ?? spans[0]
  if (S.docPlayTime < span.start || S.docPlayTime >= span.end) S.docPlayTime = span.start
  S.docBeat = span.beat.id
  S.docEditField = null
  S.docNoteFocus = null
  S.docPlaying = true
  S.docFloat = null
  renderScript()
  const origin = performance.now() - S.docPlayTime * 1000
  const step = (now) => {
    if (!S.docPlaying) return
    const spansNow = docBeatSpan(currentScript())
    const totalNow = spansNow.at(-1)?.end ?? 0
    const t = Math.min(totalNow, Math.max(0, (now - origin) / 1000))
    S.docPlayTime = t
    const current = spansNow.find((item) => t >= item.start && t < item.end) ?? spansNow.at(-1)
    if (current && current.beat.id !== S.docBeat) {
      S.docBeat = current.beat.id
      renderScript()
    }
    syncDocPlayDom(t, totalNow)
    if (t >= totalNow) {
      S.docPlaying = false
      docPlayRaf = 0
      renderScript()
      return
    }
    docPlayRaf = requestAnimationFrame(step)
  }
  docPlayRaf = requestAnimationFrame(step)
}

/** 离开这部片子或回首页:把文案页的临时选择与预演一起清掉 */
function resetDocView() {
  stopDocPlay()
  S.docBeat = null
  S.docEditField = null
  S.docNoteFocus = null
  S.docPreambleOpen = false
  S.docPlayTime = 0
}

function applyScriptState(state) {
  if (!state) return
  S.state = state
  S.progress = state.progress ?? S.progress
  renderAll()
}

/** 划词后浮出的工具条与面板:批注 / 快改候选 */
function renderDocFloat(focusNote = false) {
  const box = $('scFloat')
  const view = $('scriptView')
  if (!box) return
  const f = S.view === 'script' && view && !view.hidden ? S.docFloat : null
  if (!f) {
    box.hidden = true
    box.replaceChildren()
    return
  }
  box.hidden = false
  const quote = esc(shortText(f.quote, 32))
  if (f.kind === 'toolbar') {
    box.innerHTML = `<div class="scf-row"><span class="scf-quote">“${esc(shortText(f.quote, 42))}”</span><span class="scf-beat mono">${esc(f.beat)}</span><button class="btn btn-compact btn-dark" type="button" data-sc-act="note">${ic('i-chat')}Note</button><button class="btn btn-compact" type="button" data-sc-act="quick" title="No waiting on the agent: get instant rewrite options (marked for fact check)">${ic('i-wand')}Quick edit</button><button class="scf-x" type="button" data-sc-act="close" title="Close">${ic('i-x')}</button></div>`
    return
  }
  if (f.kind === 'note') {
    box.innerHTML = `<div class="scf-panel">
      <div class="scf-head"><b>Note · Beat ${esc(f.beat)}</b><span class="scf-quote">“${quote}”</span><button class="scf-x" type="button" data-sc-act="close" title="Cancel">${ic('i-x')}</button></div>
      <textarea class="scf-inp" data-note-text rows="2" placeholder="What should change here? The agent will address each note…"></textarea>
      <div class="scf-actions"><button class="btn btn-compact btn-dark" type="button" data-sc-act="note-save">Save note</button><button class="btn btn-compact" type="button" data-sc-act="close">Cancel</button><span class="subtle">Sent automatically with your next message</span></div>
    </div>`
    if (focusNote) setTimeout(() => box.querySelector('[data-note-text]')?.focus(), 0)
    return
  }
  if (f.kind === 'quick') {
    if (f.loading) {
      box.innerHTML = `<div class="scf-panel"><div class="scf-head"><b>Quick edit · Beat ${esc(f.beat)}</b><span class="scf-quote">“${quote}”</span><span class="spinner" aria-hidden="true"></span><button class="scf-x" type="button" data-sc-act="close" title="Cancel">${ic('i-x')}</button></div><p class="subtle">Drafting 3 options…</p></div>`
      return
    }
    if (f.candidates?.length) {
      box.innerHTML = `<div class="scf-panel">
        <div class="scf-head"><b>Quick edit · Pick a replacement</b><span class="scf-quote">“${quote}”</span><button class="scf-x" type="button" data-sc-act="close" title="Cancel">${ic('i-x')}</button></div>
        <div class="scf-cands">${f.candidates.map((candidate, index) => `<button class="scf-cand" type="button" data-sc-act="pick" data-index="${index}">${esc(candidate)}</button>`).join('')}</div>
        <div class="scf-actions"><button class="btn btn-compact" type="button" data-sc-act="quick-back">Try another</button><span class="subtle">Quick edit skips fact verification; replaced text is flagged to check</span></div>
      </div>`
      return
    }
    box.innerHTML = `<div class="scf-panel">
      <div class="scf-head"><b>Quick edit · Beat ${esc(f.beat)}</b><span class="scf-quote">“${quote}”</span><button class="scf-x" type="button" data-sc-act="close" title="Cancel">${ic('i-x')}</button></div>
      <div class="scf-presets">
        <button class="btn btn-compact" type="button" data-sc-act="preset" data-preset="shorter">Shorter</button>
        <button class="btn btn-compact" type="button" data-sc-act="preset" data-preset="spoken">More natural</button>
        <button class="btn btn-compact" type="button" data-sc-act="preset" data-preset="stronger">Punchier</button>
        <button class="btn btn-compact" type="button" data-sc-act="preset" data-preset="rephrase">Rephrase</button>
      </div>
      <div class="scf-custom"><input class="scf-inp" data-quick-instruction type="text" placeholder="Or describe how to rewrite it…"><button class="btn btn-compact btn-dark" type="button" data-sc-act="quick-custom">Rewrite</button></div>
      ${f.error ? `<p class="scf-err">${esc(f.error)}</p>` : ''}
    </div>`
  }
}

function readDocSelection() {
  const el = document.activeElement
  if (!(el instanceof HTMLTextAreaElement) || !el.matches('[data-doc-field]')) return null
  let from = el.selectionStart
  let to = el.selectionEnd
  if (from === to) return null
  while (from < to && /\s/.test(el.value[from])) from++
  while (to > from && /\s/.test(el.value[to - 1])) to--
  const quote = el.value.slice(from, to)
  if (!quote.trim()) return null
  return { beat: el.dataset.beat, field: el.dataset.docField, from, to, quote }
}

/** 输入框里划了一段字:浮出工具条;收起选区或已在面板里就不打扰 */
function syncDocSelection() {
  if (S.view !== 'script') return
  const cur = S.docFloat
  if (cur && cur.kind !== 'toolbar') return
  const sel = readDocSelection()
  if (!sel) {
    if (cur?.kind === 'toolbar') {
      S.docFloat = null
      renderDocFloat()
    }
    return
  }
  if (cur?.kind === 'toolbar' && cur.beat === sel.beat && cur.field === sel.field && cur.from === sel.from && cur.to === sel.to) return
  S.docFloat = { kind: 'toolbar', ...sel }
  renderDocFloat()
}

/** 文案页的写操作排队落盘:连续改几拍时按顺序请求与套用状态,后一条不会把前一条的改动盖回旧状态 */
let scriptWrites = Promise.resolve()
const queueScriptWrite = (task) => {
  scriptWrites = scriptWrites.then(task, task)
  return scriptWrites
}

/** 保存一拍:从卡片上读回标题、秒数与所有字段;带 baseHash 防止盖掉 agent 刚写的改动 */
function saveBeat(beatId, changedField = null) {
  const script = currentScript()
  const beat = script?.beats.find((item) => item.id === beatId)
  if (!beat) return
  const card = document.querySelector(`#scriptView [data-beat="${CSS.escape(beatId)}"]`)
  if (!card) return
  const title = card.querySelector('[data-beat-title]')?.value.trim() ?? ''
  const secondsRaw = card.querySelector('[data-beat-seconds]')?.value.trim() ?? ''
  const seconds = secondsRaw === '' ? null : Number(secondsRaw)
  if (seconds !== null && (!Number.isFinite(seconds) || seconds <= 0)) return toast('Duration must be greater than 0')
  const fields = {}
  for (const area of card.querySelectorAll('[data-doc-field]')) fields[area.dataset.docField] = area.value.trim()
  const sameFields = scFieldsOf(script.mode, beat.fields).every((key) => (beat.fields[key] ?? '') === (fields[key] ?? ''))
  if (!title) {
    const input = card.querySelector('[data-beat-title]')
    if (input) input.value = beat.title
    return toast('Title cannot be empty')
  }
  if (title === beat.title && seconds === (beat.seconds ?? null) && sameFields) return
  const body = { op: 'save', id: beatId, baseHash: beat.hash, title, seconds, fields }
  void queueScriptWrite(async () => {
    try {
      const res = await api(statePath('script-beat'), body)
      S.state = res.state
      S.progress = res.state.progress ?? S.progress
      if (!res.changed) return
      S.factCheck.delete(beatId)
      const after = S.state.script?.beats.find((item) => item.id === beatId)
      if (changedField && S.docBeat === beatId && S.docEditField === changedField) S.docEditField = null
      if (after) refreshBeatCard(after)
      refreshDocTimeline()
      refreshScriptHead()
      renderTop()
    } catch (error) {
      toast(`Not saved: ${error.message}`)
      if (error.message.includes('刷新后再保存')) void reload()
    }
  })
}

async function quickRun(action, instruction) {
  const f = S.docFloat
  if (!f || f.kind !== 'quick') return
  const script = currentScript()
  const beat = script?.beats.find((item) => item.id === f.beat)
  if (!beat) return
  f.loading = true
  f.error = ''
  f.candidates = []
  renderDocFloat()
  try {
    const res = await api(statePath('script-quick'), {
      text: f.quote,
      action,
      ...(instruction ? { instruction } : {}),
      context: beat.fields[f.field] ?? '',
    })
    if (S.docFloat !== f) return
    S.docFloat = { ...f, loading: false, candidates: res.candidates ?? [] }
    renderDocFloat()
  } catch (error) {
    if (S.docFloat !== f) return
    S.docFloat = { ...f, loading: false, error: error.message }
    renderDocFloat()
  }
}

/** 用选中的候选替换原文并保存这一拍;标「待核事实」,因为快改不看事实台账 */
async function applyQuick(candidate) {
  const f = S.docFloat
  if (!f) return
  const script = currentScript()
  const beat = script?.beats.find((item) => item.id === f.beat)
  if (!beat) return
  const value = beat.fields[f.field] ?? ''
  let nextValue
  if (value.slice(f.from, f.to) === f.quote) nextValue = value.slice(0, f.from) + candidate + value.slice(f.to)
  else if (value.includes(f.quote)) nextValue = value.replace(f.quote, candidate)
  else return toast('The selected text has changed — select a span again to quick edit')
  const fields = { ...beat.fields, [f.field]: nextValue }
  await queueScriptWrite(async () => {
    try {
      const res = await api(statePath('script-beat'), { op: 'save', id: beat.id, baseHash: beat.hash, fields })
      S.state = res.state
      S.progress = res.state.progress ?? S.progress
      const after = S.state.script?.beats.find((item) => item.id === beat.id)
      if (after) S.factCheck.set(beat.id, after.hash)
      S.docFloat = null
      S.docBeat = beat.id
      S.docEditField = null
      renderAll()
      renderDocFloat()
      toast('Replaced · quick edit applied — please verify facts')
    } catch (error) {
      toast(`Not replaced: ${error.message}`)
      if (error.message.includes('刷新后再保存')) void reload()
    }
  })
}

async function addNoteFromFloat(note) {
  const f = S.docFloat
  if (!f) return
  const before = new Set((currentScript()?.notes ?? []).map((item) => item.id))
  try {
    const res = await api(statePath('notes'), { op: 'add', beat: f.beat, quote: f.quote ?? '', note })
    S.docFloat = null
    S.docBeat = f.beat
    S.docEditField = null
      const added = (res.state?.script?.notes ?? []).find((item) => !before.has(item.id))
    S.docNoteFocus = added?.id ?? null
    if (res.state) applyScriptState(res.state)
    else renderAll()
    toast('Note saved — it will be sent along with your next message')
  } catch (error) {
    toast(error.message)
  }
}

async function revertBeat(id) {
  try {
    const res = await api(statePath('script-revert'), { id })
    S.factCheck.delete(id)
    applyScriptState(res.state)
    toast(`Reverted beat ${id} to before the agent’s last edit`)
  } catch (error) {
    toast(error.message)
  }
}

function removeBeat(id) {
  const script = currentScript()
  const beat = script?.beats.find((item) => item.id === id)
  if (!beat) return
  const content = document.createElement('div')
  content.innerHTML = `<p class="subtle">Delete beat ${esc(id)} “${esc(beat.title)}”? Its narration and visual notes will be removed from ${esc(script.file)}, and any script approval for this beat will expire.</p>`
  dialog('Delete beat', content, [
    ['Cancel', closeDialog],
    ['Delete', async () => {
      closeDialog()
      try {
        const res = await api(statePath('script-beat'), { op: 'remove', id })
        S.factCheck.delete(id)
        applyScriptState(res.state)
        toast(`Deleted beat ${id}`)
      } catch (error) {
        toast(error.message)
      }
    }, 'danger'],
  ])
}

function addBeatDialog(after) {
  const script = currentScript()
  if (!script) return
  const mode = script.mode
  const fields = mode === 'script' ? ['say', 'visual', 'screen', 'sound'] : ['visual', 'screen', 'sound', 'keyframe']
  const content = document.createElement('div')
  content.innerHTML = `
    <div class="field"><label for="nbTitle">Title</label><input class="inp" id="nbTitle" placeholder="What this beat is about"></div>
    <div class="field"><label for="nbSec">Duration (seconds)</label><input class="inp" id="nbSec" type="number" min="0" step="0.1" placeholder="e.g. 5"></div>
    ${fields.map((field) => `<div class="field"><label for="nb-${field}">${esc(scFieldLabel(field, mode))}</label><textarea class="inp" id="nb-${field}" rows="2" placeholder="${esc(SC_PLACEHOLDERS[field] ?? '')}"></textarea></div>`).join('')}`
  dialog(after ? `Add beat after ${after}` : 'Add beat', content, [
    ['Cancel', closeDialog],
    ['Add beat', async () => {
      const title = content.querySelector('#nbTitle').value.trim()
      if (!title) return toast('Enter a title for the new beat')
      const secondsRaw = content.querySelector('#nbSec').value.trim()
      const body = {}
      for (const field of fields) {
        const value = content.querySelector(`#nb-${field}`).value.trim()
        if (value) body[field] = value
      }
      try {
        const res = await api(statePath('script-beat'), {
          op: 'add',
          ...(after ? { after } : {}),
          title,
          ...(secondsRaw ? { seconds: Number(secondsRaw) } : {}),
          fields: body,
        })
        closeDialog()
        applyScriptState(res.state)
        toast('Beat added')
      } catch (error) {
        toast(error.message)
      }
    }, true],
  ], true)
  setTimeout(() => content.querySelector('#nbTitle')?.focus(), 0)
}

async function switchDocMode(mode) {
  const script = currentScript()
  if (!script || script.mode === mode) return
  if (script.exists) return toast('The document is already written — narrative mode cannot be switched')
  try {
    const res = await api(statePath('mode'), { mode })
    applyScriptState(res.state)
    toast(`Switched to ${mode === 'script' ? 'script-driven' : 'visual-driven'}`)
  } catch (error) {
    toast(error.message)
  }
}

function revoiceBeats(ids) {
  if (ids.length === 0) return
  if (S.streaming || S.state?.busy) return toast('A round is still running — wait for it to finish first')
  if (!S.library?.llm) return toast('No model configured: set one under “Settings” at the bottom left')
  const message = `Script approved. Please re-voice only these updated beats and backfill their actual durations: ${ids.join(', ')}`
  S.live = [{ kind: 'user', text: message }]
  S.livePause = null
  S.liveError = null
  S.echo = true
  renderChat()
  void run(S.state?.pending ? 'answer' : 'agent', { message, autopilot: autopilotOn() })
}

async function confirmScript() {
  const script = currentScript()
  if (!script || script.mode !== 'script') return
  if (S.streaming || S.state?.busy) return toast('A round is still running; wait for it before confirming')
  const pause = S.streaming ? S.livePause : S.state?.pending
  if (pause?.kind === 'approval' && pause.stage === 'script') return answer('Approve', 'approve')
  const missing = (script.beats ?? []).filter((beat) => !(beat.fields.say ?? '').trim()).map((beat) => beat.id)
  if (!(script.beats ?? []).length) return toast('No beats yet: write the script first')
  if (missing.length > 0) return toast(`These beats still have no narration: ${missing.join(', ')}`)
  const need = needsVoiceBeats(script)
  try {
    const res = await api(statePath('script-approve'), {})
    applyScriptState(res.state)
    if (need.length > 0) {
      if (!S.library?.llm) return toast(`Script approved; beats ${need.join(', ')} need narration re-synthesized, but no model is configured`)
      revoiceBeats(need)
    } else {
      toast(script.stale ? 'The new version of the script is approved' : 'Script approved')
    }
  } catch (error) {
    toast(error.message)
  }
}

async function noteAction(body) {
  try {
    const res = await api(statePath('notes'), body)
    if (body.op === 'delete' && S.docNoteFocus === body.id) S.docNoteFocus = null
    if (res.state) applyScriptState(res.state)
    else {
      if (S.state?.script) S.state.script.notes = res.notes ?? []
      renderAll()
    }
  } catch (error) {
    toast(error.message)
  }
}

function editNoteDialog(id) {
  const note = (currentScript()?.notes ?? []).find((item) => item.id === id)
  if (!note) return
  const content = document.createElement('div')
  content.innerHTML = `<p class="subtle">Beat ${esc(note.beat)}${note.quote ? ` · “${esc(note.quote)}”` : ''}</p><div class="field"><label for="noteEditText">Note</label><textarea class="inp" id="noteEditText" rows="3">${esc(note.note)}</textarea></div>`
  dialog('Edit note', content, [
    ['Cancel', closeDialog],
    ['Save', async () => {
      const text = content.querySelector('#noteEditText').value.trim()
      if (!text) return toast('Note cannot be empty')
      closeDialog()
      await noteAction({ op: 'update', id, note: text })
    }, true],
  ], true)
  setTimeout(() => content.querySelector('#noteEditText')?.focus(), 0)
}

function jumpToBeat(id) {
  const span = docBeatSpan(currentScript()).find((item) => item.beat.id === id)
  if (!span) return
  selectDocBeat(id)
  const stage = $('scStage')
  if (!stage) return
  stage.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  stage.classList.add('flash')
  setTimeout(() => stage.classList.remove('flash'), 1200)
}

// ───────── 关键帧页(逐镜审片台):一次看一镜,背景是这一镜的关键帧 ─────────
const LOOK_FIELDS = {
  visual: ['visual', 'screen', 'keyframe', 'sound', 'transition', 'beat', 'facts'],
  script: ['visual', 'say', 'screen', 'keyframe', 'sound', 'transition', 'beat', 'facts'],
}
const cleanNote = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
/** 这一镜的关键帧列表:优先逐拍给的,读不到再退回库里的镜头索引 */
const stillsOf = (beat) => {
  if (Array.isArray(beat?.stills)) return beat.stills.filter(Boolean)
  const fallback = S.state?.stillsByShot?.[beat?.id]
  return Array.isArray(fallback) ? fallback.filter(Boolean) : []
}
const sameStills = (left, right) => {
  const a = Array.isArray(left) ? left : []
  const b = Array.isArray(right) ? right : []
  return a.length === b.length && a.every((ref, index) => ref === b[index])
}
const keyframeSecOf = (beat) => {
  const match = /(\d+(?:\.\d+)?)/.exec(String(beat?.fields?.keyframe ?? ''))
  return match ? match[1] : ''
}
function lookFieldList(mode, beat) {
  const base = LOOK_FIELDS[mode] ?? LOOK_FIELDS.visual
  const extra = Object.keys(beat?.fields ?? {}).filter((key) => !base.includes(key) && key !== 'say' && String(beat.fields?.[key] ?? '').trim())
  return [...base, ...extra]
}
const lookTime = (value) => (value ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '')
const pendingLookOf = (pause) => (pause?.kind === 'approval' && pause.stage === 'look' ? pause : null)

/** 一键确认页:从状态里的 look 与执行文档算出等待期间被改过的镜头 */
function lookSnapshotDiff(beats, snapshot) {
  if (!snapshot) return null
  const ids = new Set(beats.map((beat) => beat.id))
  const docs = []
  const stills = []
  for (const beat of beats) {
    if ((snapshot.beats?.[beat.id] ?? '') !== beat.hash) docs.push(beat.id)
    if (!sameStills(snapshot.stills?.[beat.id] ?? [], stillsOf(beat))) stills.push(beat.id)
  }
  const removed = Object.keys(snapshot.beats ?? {}).filter((id) => !ids.has(id))
  return { docs, stills, removed, any: docs.length + stills.length + removed.length > 0 }
}

/** 一次挂起的身份:同一份问题重复渲染时保持收起/展开状态,换一次挂起就重新展开 */
const askKeyOf = (pause) => `${pause?.kind ?? ''}:${pause?.stage ?? ''}:${String(pause?.question ?? '').slice(0, 80)}`

/** 舞台确认卡收起后只留一条细栏:点一下展开,不挡画面 */
function askMiniHtml(pause) {
  const approval = pause.kind === 'approval'
  const label = `Your call · ${approval ? (STAGE[pause.stage] ?? 'approval') : 'answer'}`
  let peek = ''
  if (approval && pause.stage === 'look') {
    const beats = currentScript()?.beats ?? []
    if (beats.length) {
      const missing = beats.filter((beat) => stillsOf(beat).length === 0).length
      peek = `${beats.length} shots · ${missing ? `${missing} keyframes missing` : 'keyframes ready'}`
    }
  } else {
    peek = shortText(String(pause.question ?? '').replace(/\s+/g, ' '), 42)
  }
  return `<div class="card-q qcard ask-mini" data-ask-toggle title="Expand the confirm card">
    <span class="q-tag">${ic('i-wand')}${esc(label)}</span>
    <span class="ask-mini-peek">${esc(peek)}</span>
    <button class="btn btn-compact" type="button" data-ask-toggle>Expand</button>
  </div>`
}

/** 浮层与对话栏里的 look 确认卡:逐镜缩略图与清单 + 去确认页的入口,批准/不批准照样能直接点 */
function lookAskCardHtml(pause, overlay = false) {
  const script = currentScript()
  const beats = script?.beats ?? []
  const snapshot = pause.look ?? null
  const rows = beats.map((beat) => {
    const stills = stillsOf(beat)
    const primary = stills[0] ?? ''
    const docMoved = snapshot ? (snapshot.beats?.[beat.id] ?? '') !== beat.hash : false
    const stillMoved = snapshot ? !sameStills(snapshot.stills?.[beat.id] ?? [], stills) : false
    const flag = !primary ? 'no keyframe' : docMoved ? 'shot changed' : stillMoved ? 'keyframe changed' : ''
    const sec = keyframeSecOf(beat)
    const metaBits = [flag, beat.seconds ? `${beat.seconds}s` : '', sec ? `keyframe at ${sec}s` : '', stills.length > 1 ? `${stills.length} stills` : ''].filter(Boolean).join(' · ')
    const shotUrl = primary ? fileUrl(primary) : ''
    const thumb = primary
      ? `<span class="lk-ask-thumb"><img src="${shotUrl}" alt="Keyframe of shot ${esc(beat.id)}" loading="lazy" data-look-zoom="${shotUrl}">${stills.length > 1 ? `<i>${stills.length}</i>` : ''}</span>`
      : '<span class="lk-ask-thumb empty">no image</span>'
    return `<div class="lk-ask-row${flag ? ' warn' : ''}">
      ${thumb}
      <span class="lk-ask-body">
        <span class="lk-ask-t"><b>${esc(beat.id)}</b><span class="lk-ask-title">${esc(beat.title || 'Untitled')}</span></span>
        <em title="${esc(metaBits)}">${esc(metaBits)}</em>
      </span>
    </div>`
  }).join('')
  const missing = beats.filter((beat) => stillsOf(beat).length === 0).length
  const meta = beats.length
    ? `${beats.length} shots${missing ? ` · ${missing} keyframes missing` : ' · keyframes ready'} · confirm the shot list and keyframes together`
    : 'wait for the script before confirming'
  const collapse = overlay
    ? '<button class="q-mini-btn" type="button" data-ask-toggle title="Collapse the confirm card and watch the film" aria-label="Collapse the confirm card">Collapse</button>'
    : ''
  return `<div class="card-q qcard lk-ask">
    <div class="q-head"><span class="q-tag">${ic('i-wand')}Your call · shots & keyframes</span>${collapse}</div>
    <div class="lk-ask-meta">${esc(meta)}</div>
    ${rows ? `<div class="lk-ask-list">${rows}</div>` : ''}
    <div class="q-actions">
      <button class="btn btn-accent q-strong" type="button" data-open-look>Review shot by shot</button>
      <button class="btn btn-dark q-opt q-strong" type="button" data-answer="Approve" data-choice="approve">Approve</button>
      <button class="btn q-opt q-alt" type="button" data-answer="Not approved — I want changes" data-choice="reject">Not approved — I want changes</button>
    </div>
  </div>`
}

/** 这一镜在确认页上的状态标 */
function lookBeatFlags(beat, ctx) {
  const pendingDoc = Boolean(ctx.diff?.docs.includes(beat.id))
  const pendingStill = Boolean(ctx.diff?.stills.includes(beat.id))
  const docMoved = ctx.changedBeats.has(beat.id)
  const stillMoved = ctx.changedStills.has(beat.id) || Boolean(beat.stillChanged)
  const isMissing = ctx.missing.has(beat.id)
  return [
    pendingDoc ? { text: 'script changed while waiting', cls: 'warn' } : null,
    pendingStill ? { text: 'keyframes changed while waiting', cls: 'warn' } : null,
    docMoved ? { text: 'changed after approval', cls: 'warn' } : null,
    stillMoved ? { text: 'keyframes changed', cls: 'warn' } : null,
    isMissing ? { text: 'no keyframe', cls: 'danger' } : null,
  ].filter(Boolean)
}

function currentLookBeat(beats = currentScript()?.beats ?? []) {
  if (!beats.length) return null
  return beats.find((beat) => beat.id === S.lookBeat) ?? beats[0]
}

function moveLookBeat(delta) {
  const beats = currentScript()?.beats ?? []
  if (!beats.length) return
  const at = Math.max(0, beats.findIndex((beat) => beat.id === S.lookBeat))
  const next = beats[Math.min(beats.length - 1, Math.max(0, at + delta))]
  if (next && next.id !== S.lookBeat) {
    S.lookBeat = next.id
    S.lookOpinionOpen = false
    renderLook()
  }
}

/** 关键帧页:逐镜审片台(一次看一镜;舞台卡上半是关键帧,下半字段与修改意见,下面控制条与两轨时间线;批准在页头右上) */
function renderLook() {
  const view = $('lookView')
  const st = S.state
  const script = st?.script
  if (!view) return
  if (!st || !script || S.scope !== 'film') return view.replaceChildren()
  const mode = script.mode
  const beats = script.beats ?? []
  const look = st.look ?? { approved: false, stale: false, changed: [], removed: [], changedStills: [], missingStills: [], stills: {} }
  const pause = S.streaming ? S.livePause : st.pending
  const pendingLook = pendingLookOf(pause)
  const snapshot = pendingLook?.look ?? null
  const busy = Boolean(S.streaming || st.busy)
  const missing = new Set(beats.filter((beat) => stillsOf(beat).length === 0).map((beat) => beat.id))
  const changedBeats = new Set(look.changed ?? [])
  const changedStills = new Set(look.changedStills ?? [])
  const diff = lookSnapshotDiff(beats, snapshot)
  // 每次新的确认请求 / 新一次已确认都换一把钥匙:旧意见不带到下一轮
  const key = pendingLook ? `p:${snapshot?.at ?? pendingLook.id ?? 'look'}` : `s:${look.approval?.at ?? 'none'}`
  if (S.lookKey && S.lookKey !== key) {
    S.lookNotes = {}
    S.lookStillAt = {}
    S.lookOpinionOpen = false
  }
  S.lookKey = key
  if (!beats.some((beat) => beat.id === S.lookBeat)) S.lookBeat = beats[0]?.id ?? null
  const notedTotal = beats.filter((beat) => cleanNote(S.lookNotes[beat.id])).length
  const previousBody = view.querySelector('.lk-body')
  const scrollTop = previousBody ? previousBody.scrollTop : 0
  const have = beats.filter((beat) => stillsOf(beat).length > 0).length
  const seconds = Math.round((script.totalSeconds ?? 0) * 10) / 10
  const when = look.approvedAt ? lookTime(look.approvedAt) : ''
  let status = '<span class="sc-pill">Not confirmed</span>'
  if (pendingLook) status = '<span class="sc-pill warn" title="Shots & keyframes are waiting on you: review shot by shot, then approve or point out what to change.">Waiting on you</span>'
  else if (look.approved && !look.stale) status = `<span class="sc-pill ok" title="Shots & keyframes are confirmed. Changing shots or re-rendering keyframes afterwards reverts to unconfirmed.">${ic('i-check')}Confirmed</span>`
  else if (look.stale) status = '<span class="sc-pill warn" title="Shots or keyframes changed after approval; confirm again.">Approved · changed</span>'
  const scriptBlocked = mode === 'script' && !script.approved
  let barHint = ''
  let barActs = ''
  if (pendingLook) {
    const lacks = missing.size > 0
    barHint = lacks
      ? `These beats still have no keyframes: ${[...missing].join(', ')}. Fill the keyframes before approving — or write notes and let the agent fill them.`
      : notedTotal
        ? `You wrote notes on ${notedTotal} shots: approving will ignore them; to apply them use “Rework per notes” at the top right.`
        : diff?.any
          ? 'The current version changed while waiting; approving will record the current version.'
          : 'Review shots and keyframes one by one: write notes to change things, or click “Approve & continue” at the top right if it all looks good.'
    barActs = `<button class="btn btn-dark" type="button" data-look-reject ${busy ? 'disabled' : ''}>${notedTotal ? `Rework per notes (${notedTotal})` : 'Not approved — I want changes'}</button>
      <button class="btn btn-accent" type="button" data-look-approve ${busy || lacks ? 'disabled' : ''}>Approve & continue</button>`
  } else {
    const lacks = missing.size > 0
    const done = look.approved && !look.stale
    const disabled = busy || done || lacks || scriptBlocked || beats.length === 0
    const label = done ? 'Shots & keyframes confirmed'
      : lacks ? 'Missing keyframes'
        : scriptBlocked ? 'Confirm the script first'
          : look.stale ? 'Re-confirm shots & keyframes' : 'Confirm shots & keyframes'
    barHint = done ? 'Confirmed; changing shots or re-rendering keyframes afterwards reverts to unconfirmed.'
      : lacks ? `These beats still have no keyframes: ${[...missing].join(', ')}`
        : scriptBlocked ? 'Script-driven films confirm the script first, then shots & keyframes.'
          : busy ? 'A round is still running; wait for it before confirming'
            : look.stale ? 'Changed since approval: check, then click “Re-confirm shots & keyframes” at the top right — or write notes and let the agent re-render.'
              : 'Review shots and keyframes; if it all looks good click “Confirm shots & keyframes” at the top right — or write notes and let the agent re-render.'
    barActs = `<button class="btn btn-dark" type="button" data-look-reject ${notedTotal === 0 || busy ? 'disabled' : ''}${notedTotal === 0 ? ' hidden' : ''}>${notedTotal ? `Rework per notes (${notedTotal})` : 'Write notes to rework'}</button>
      <button class="btn btn-accent" type="button" data-look-approve ${disabled ? 'disabled' : ''}>${esc(label)}</button>`
  }
  const top = `<div class="lk-top">
    <div class="lk-top-main">
      <b class="sc-name">Shots & keyframes</b>
      ${status}
      <span class="sc-sum">${beats.length} shots · ${seconds}s · keyframes ${have}/${beats.length}</span>
    </div>
    <div class="lk-top-right">
      ${mode === 'visual' && beats.length ? '<button class="btn btn-compact" type="button" data-look-script title="Edit this film’s storyboard">Edit storyboard</button>' : ''}
      ${beats.length ? barActs : ''}
    </div>
  </div>`
  if (beats.length === 0) {
    view.innerHTML = `${top}<div class="lk-body"><div class="lk-wrap"><div class="lk-stage-miss"><b>No beats yet</b><span>Have the agent write ${mode === 'script' ? 'script.md' : 'storyboard.md'} first.</span></div></div></div>`
    return
  }
  const ctx = { pendingLook, diff, changedBeats, changedStills, missing }
  const beat = currentLookBeat(beats)
  const activeIndex = beats.findIndex((item) => item.id === beat.id)
  const flags = lookBeatFlags(beat, ctx)
  const badges = flags.map((flag) => `<span class="lk-badge ${flag.cls}">${esc(flag.text)}</span>`).join('')
  const stills = stillsOf(beat)
  const stillIdx = Math.min(Math.max(0, Number(S.lookStillAt[beat.id] ?? 0) || 0), Math.max(0, stills.length - 1))
  const activeStill = stills[stillIdx] ?? ''
  const kfSec = keyframeSecOf(beat)
  const onlyStill = Boolean(S.lookOnlyStill)
  const gridMode = Boolean(S.lookGrid) && stills.length > 1
  const stageMedia = !stills.length
    ? `<div class="lk-stage-miss"><b>No keyframe for shot ${esc(beat.id)} yet</b><span>Render a keyframe for this beat before confirming:</span><code>render_stills(src="shots/${esc(beat.id)}.html", ts=[${esc(kfSec || 'timestamp')}])</code></div>`
    : gridMode
      ? `<div class="lk-grid-stills">${stills.map((ref, i) => `<button class="lk-grid-cell" type="button" data-look-zoom="${fileUrl(ref)}" title="Open full size"><img src="${fileUrl(ref)}" alt="Keyframe ${i + 1} of shot ${esc(beat.id)}" loading="lazy"><span>${i + 1}/${stills.length}</span></button>`).join('')}</div>`
      : `<img class="lk-main-shot" src="${fileUrl(activeStill)}" alt="Keyframe of shot ${esc(beat.id)}" loading="lazy" data-look-zoom="${fileUrl(activeStill)}" onerror="this.closest('.lk-stage').classList.add('empty');this.remove()">`
  const stageHead = onlyStill || !stills.length
    ? ''
    : `<div class="lk-stage-head">
        <span class="lk-num">${esc(beat.id)}</span>
        <b class="lk-title">${esc(beat.title || 'Untitled')}</b>
        ${beat.seconds ? `<span class="lk-sec">${esc(beat.seconds)}s</span>` : ''}
        ${badges}
        ${stills.length > 1 ? `<span class="lk-still-pos">Keyframe ${stillIdx + 1}/${stills.length}</span>` : ''}
      </div>`
  const strip = stills.length > 1 && !gridMode
    ? `<div class="lk-strip" role="tablist" aria-label="Keyframes for this shot">
        ${stills.map((ref, i) => `<button class="lk-strip-thumb${i === stillIdx ? ' on' : ''}" type="button" data-look-still="${i}" title="View keyframe ${i + 1}" aria-label="Keyframe ${i + 1}"><img src="${fileUrl(ref)}" alt="" loading="lazy"><span>${i + 1}</span></button>`).join('')}
      </div>`
    : ''
  const fieldsHtml = lookFieldList(mode, beat).map((field) => {
    const value = String(beat.fields?.[field] ?? '').trim()
    if (!value) return ''
    const label = scFieldLabel(field, mode)
    const shown = field === 'keyframe' && /^\d+(?:\.\d+)?$/.test(value) ? `${value}s` : value
    const primary = field === 'visual'
    // 画面驱动:字段可点,跳到分镜表改这一镜的同一字段
    const editable = mode === 'visual' ? ` lk-editable" data-look-edit="${esc(field)}" role="button" tabindex="0" title="Click to edit ${esc(label)} for shot ${esc(beat.id)}` : ''
    return `<div class="lk-field lk-f-${esc(field)}${primary ? ' lk-primary' : ''}${editable}"><span class="lk-field-label">${esc(label)}</span><span class="lk-field-val">${esc(shown)}</span></div>`
  }).join('')
  const openNotes = (script.notes ?? []).filter((note) => note.beat === beat.id && note.status === 'open')
  const notesHtml = openNotes.length
    ? `<div class="lk-field lk-f-notes"><span class="lk-field-label">Pending notes</span><span class="lk-field-val">${esc(openNotes.map((note) => note.note).join('; '))}</span></div>`
    : ''
  const note = S.lookNotes[beat.id] ?? ''
  const toolBtns = `
      <span class="sc-transport-hint">← → switch shots · click image to zoom</span>
      ${stills.length > 1 ? `<button class="sc-mini lk-tool-btn${S.lookGrid ? ' on' : ''}" type="button" data-look-grid title="Show multiple keyframes in a grid; click any to zoom">${ic('i-frame')}${S.lookGrid ? 'Single view' : 'Grid view'}</button>` : ''}
      <button class="sc-mini lk-tool-btn${onlyStill ? ' on' : ''}" type="button" data-look-only aria-pressed="${onlyStill}" title="Hide text overlay and details to inspect only the keyframe">${ic('i-image')}${onlyStill ? 'Show details' : 'Keyframe only'}</button>`
  const transport = `<div class="sc-transport lk-transport">
    <button class="sc-tbtn" type="button" data-look-step="-1" title="Previous shot (←)" aria-label="Previous shot" ${activeIndex <= 0 ? 'disabled' : ''}>${ic('i-left')}</button>
    <button class="sc-tbtn" type="button" data-look-step="1" title="Next shot (→)" aria-label="Next shot" ${activeIndex >= beats.length - 1 ? 'disabled' : ''}>${ic('i-right')}</button>
    <span class="sc-beat-pos">Shot <b class="mono">${esc(beat.id)}</b> · <span class="lk-pos-title">${esc(beat.title || 'Untitled')}</span> · ${activeIndex + 1}/${beats.length}</span>
    <span class="sc-transport-tail">${toolBtns}</span>
  </div>`
  // 时间线与文案/分镜页同一套格子:每拍按秒数分配宽度,点格切镜
  const spans = []
  let cursor = 0
  for (const item of beats) {
    const dur = Math.max(0.1, Number(item.seconds) || 3)
    spans.push({ beat: item, start: cursor, seconds: dur, end: cursor + dur })
    cursor += dur
  }
  const ruler = spans
    .map((span) => `<span class="sc-tick" style="flex:${span.seconds} 1 0">${fmtClock(span.start).replace(/\.\d$/, '')}</span>`)
    .join('')
  const mainCells = spans.map((span) => {
    const item = span.beat
    const itemStills = stillsOf(item)
    const itemFlags = lookBeatFlags(item, ctx)
    const short = [...new Set([...itemFlags.map((flag) => (flag.text === 'no keyframe' ? 'missing' : flag.text.includes('keyframe') ? 'still' : 'edited')), ...(missing.has(item.id) && !itemFlags.length ? ['missing'] : [])])].join('·')
    const hasNote = Boolean(cleanNote(S.lookNotes[item.id]))
    const badge = hasNote ? `<span class="sc-tl-nb open" title="Revision note added">${ic('i-note')}</span>` : ''
    return `<button class="sc-tl-cell main lk-shot-cell${item.id === beat.id ? ' on' : ''}${hasNote ? ' noted' : ''}${!itemStills.length ? ' missing' : ''}${itemFlags.length ? ' flagged' : ''}" type="button" style="flex:${span.seconds} 1 0" data-look-beat="${esc(item.id)}" aria-selected="${item.id === beat.id}" title="Shot ${esc(item.id)} · ${esc(item.title || 'Untitled')}${item.seconds ? ` · ${item.seconds}s` : ''}${itemFlags.length ? ` · ${itemFlags.map((flag) => flag.text).join(', ')}` : ''}">
      <span class="sc-tl-top"><span class="sc-num mono">${esc(item.id)}</span><b>${esc(shortText(item.title || 'Untitled', 14))}</b><small>${Math.round(span.seconds * 10) / 10}s</small>${short ? `<em class="lk-tl-flag">${esc(short)}</em>` : ''}${badge}</span>
    </button>`
  }).join('')
  const opCells = spans.map((span) => {
    const item = span.beat
    const written = cleanNote(S.lookNotes[item.id])
    return `<button class="sc-tl-cell lk-op-cell${item.id === beat.id ? ' on' : ''}${written ? ' noted' : ''}" type="button" style="flex:${span.seconds} 1 0" data-look-beat="${esc(item.id)}" title="Shot ${esc(item.id)} note${written ? `: ${esc(written)}` : ''}">
      <span class="sc-tl-text${written ? '' : ' lk-tl-op-empty'}">${written ? esc(shortText(written, 18)) : '+ Add note'}</span>
    </button>`
  }).join('')
  const timeline = `<div class="sc-tl-wrap lk-tl-wrap"${onlyStill ? ' hidden' : ''}>
    <div class="sc-tl" id="lkTracks">
      <div class="sc-tl-ruler"><span class="sc-lane-label"></span><div class="sc-lane-track sc-ruler">${ruler}</div></div>
      <div class="sc-lane"><span class="sc-lane-label">Shots</span><div class="sc-lane-track">${mainCells}</div></div>
      <div class="sc-lane"><span class="sc-lane-label">Notes</span><div class="sc-lane-track">${opCells}</div></div>
    </div>
  </div>`
  const opinionOpen = Boolean(S.lookOpinionOpen)
  const hasNote = Boolean(cleanNote(note))
  view.innerHTML = `${top}
    <div class="lk-body">
      <div class="lk-wrap">
        <div class="lk-card">
          <div class="lk-stage${onlyStill ? ' only' : ''}${stills.length ? '' : ' empty'}${gridMode ? ' grid-mode' : ''}" data-look-stage>
            ${stageMedia}
            ${stageHead}
            <div class="lk-detail"${onlyStill ? ' hidden' : ''}>
              <div class="lk-info">
                <div class="lk-fields">${fieldsHtml || '<span class="lk-empty-note">No storyboard fields for this shot yet</span>'}${notesHtml}</div>
              </div>
            </div>
            <button class="lk-opinion-btn${hasNote ? ' has' : ''}${opinionOpen ? ' on' : ''}" type="button" data-look-opinion-toggle aria-expanded="${opinionOpen}" title="Add revision note for shot ${esc(beat.id)}">${ic('i-chat')}<span>Revision note</span><i></i></button>
            <div class="lk-opinion-pop" data-look-opinion-pop${opinionOpen ? '' : ' hidden'}>
              <div class="lk-opinion-head">
                <b>Shot ${esc(beat.id)} · Revision note</b>
                <button class="lk-opinion-x" type="button" data-look-opinion-close title="Close" aria-label="Close revision note">×</button>
              </div>
              <textarea id="lkOpinion" data-look-opinion="${esc(beat.id)}" rows="3" aria-label="Revision note for shot ${esc(beat.id)}" placeholder="What should change? e.g. swap visual to…; update title card to…; move keyframe to 2.0s;">${esc(note)}</textarea>
              <span class="lk-opinion-hint" id="lkBarHint" data-default="${esc(barHint)}">${esc(barHint)}</span>
              <div class="lk-opinion-acts">
                <button class="btn btn-compact" type="button" data-look-opinion-cancel>Cancel</button>
                <button class="btn btn-accent btn-compact" type="button" data-look-opinion-confirm>Save note</button>
              </div>
            </div>
          </div>
          ${strip}
        </div>
        ${transport}
        ${timeline}
      </div>
    </div>`
  const nextBody = view.querySelector('.lk-body')
  if (nextBody) nextBody.scrollTop = scrollTop
}

/** 输入意见时只更新底部按钮与那一镜在轨道上的标记,不重建整页(不打断输入) */
function syncLookBar() {
  const view = $('lookView')
  if (!view) return
  const script = currentScript()
  const beats = script?.beats ?? []
  const pause = S.streaming ? S.livePause : S.state?.pending
  const pending = pendingLookOf(pause)
  const busy = Boolean(S.streaming || S.state?.busy)
  const count = beats.filter((beat) => cleanNote(S.lookNotes[beat.id])).length
  const btn = view.querySelector('[data-look-reject]')
  if (btn) {
    btn.textContent = pending
      ? (count ? `Rework per notes (${count})` : 'Not approved — I want changes')
      : (count ? `Rework per notes (${count})` : 'Write notes to rework')
    btn.disabled = busy || (!pending && count === 0)
    btn.hidden = !pending && count === 0
  }
  const hint = view.querySelector('#lkBarHint')
  if (hint) {
    if (pending) {
      hint.textContent = count
        ? `You wrote notes on ${count} shots: approving will ignore them; to apply them use “Rework per notes” at the top right.`
        : hint.dataset.default || ''
    } else {
      hint.textContent = count ? `You wrote notes on ${count} shots: click “Rework per notes” at the top right to hand them to the agent.` : hint.dataset.default || ''
    }
  }
}

function clearLookNotes() {
  S.lookNotes = {}
}

function approveLookByAnswer() {
  if (S.streaming) return toast('A round is still running')
  clearLookNotes()
  for (const card of document.querySelectorAll('.qcard')) card.classList.add('answered')
  answer('Approve', 'approve')
}

async function approveLookDirect() {
  if (S.streaming || S.state?.busy) return toast('A round is still running; wait for it before confirming')
  try {
    const res = await api(statePath('look-approve'), {})
    applyScriptState(res.state)
    toast('Shots & keyframes confirmed')
  } catch (error) {
    toast(error.message)
  }
}

function rejectLook() {
  if (S.streaming) return toast('A round is still running')
  const script = currentScript()
  if (!script) return
  const beats = script.beats ?? []
  const noted = beats
    .map((beat) => ({ beat, note: cleanNote(S.lookNotes[beat.id]) }))
    .filter((item) => item.note)
  const pause = S.streaming ? S.livePause : S.state?.pending
  const pending = pendingLookOf(pause)
  const message = noted.length
    ? `Not approved — I want changes:${noted.map(({ beat, note }) => `\n- shot ${beat.id}${beat.title ? ` “${beat.title}”` : ''}: ${note}`).join('')}`
    : 'Not approved — I want changes'
  clearLookNotes()
  if (pending) {
    for (const card of document.querySelectorAll('.qcard')) card.classList.add('answered')
    answer(message, 'reject')
    return
  }
  if (noted.length === 0) return toast('Write a note on the shot you want changed first')
  if (!S.library?.llm) return toast('No model configured: set one under “Settings” at the bottom left')
  S.live = [{ kind: 'user', text: message }]
  S.livePause = null
  S.liveError = null
  S.echo = true
  renderChat()
  void run(S.state?.pending ? 'answer' : 'agent', { message, autopilot: autopilotOn() })
}

/** 从关键帧页跳到分镜表改这一镜(可指定字段):顶栏在画面驱动下不再单独摆分镜页签 */
function openDocBeat(beatId, field) {
  if (!beatId) return setView('script')
  setView('script')
  selectDocBeat(beatId, field ? { field } : {})
}

/** 打开/收起这一镜的修改意见输入框(只切显隐,不重建页面) */
function setLookOpinionOpen(open) {
  const view = $('lookView')
  if (!view) return
  S.lookOpinionOpen = Boolean(open)
  const pop = view.querySelector('[data-look-opinion-pop]')
  const btn = view.querySelector('[data-look-opinion-toggle]')
  if (pop) pop.hidden = !S.lookOpinionOpen
  if (btn) {
    btn.classList.toggle('on', S.lookOpinionOpen)
    btn.setAttribute('aria-expanded', String(S.lookOpinionOpen))
  }
  if (S.lookOpinionOpen && pop) pop.querySelector('[data-look-opinion]')?.focus()
}

/** 确认添加这一镜的修改意见:记进 S.lookNotes,同步轨道与右上按钮,再收起输入框 */
function confirmLookOpinion() {
  const view = $('lookView')
  const beat = currentLookBeat()
  if (!view || !beat) return
  const area = view.querySelector('[data-look-opinion]')
  const value = area ? area.value : ''
  const written = cleanNote(value)
  if (!written) {
    toast('Write a revision note first')
    area?.focus()
    return
  }
  S.lookNotes[beat.id] = value
  const cell = view.querySelector(`.lk-shot-cell[data-look-beat="${CSS.escape(beat.id)}"]`)
  if (cell) cell.classList.add('noted')
  const opCell = view.querySelector(`.lk-op-cell[data-look-beat="${CSS.escape(beat.id)}"]`)
  if (opCell) {
    opCell.classList.add('noted')
    const text = opCell.querySelector('.sc-tl-text')
    if (text) {
      text.textContent = shortText(value, 18)
      text.classList.remove('lk-tl-op-empty')
    }
  }
  const noteBtn = view.querySelector('[data-look-opinion-toggle]')
  if (noteBtn) noteBtn.classList.add('has')
  syncLookBar()
  setLookOpinionOpen(false)
  toast(`Saved revision note for shot ${beat.id}`)
}

function initLook() {
  const view = $('lookView')
  view.onclick = (event) => {
    const script = event.target.closest('[data-look-script]')
    if (script) return openDocBeat(currentLookBeat()?.id)
    const edit = event.target.closest('[data-look-edit]')
    if (edit) return openDocBeat(currentLookBeat()?.id, edit.dataset.lookEdit)
    const zoom = event.target.closest('[data-look-zoom]')
    if (zoom) return lightbox(zoom.dataset.lookZoom)
    const step = event.target.closest('[data-look-step]')
    if (step) return moveLookBeat(Number(step.dataset.lookStep))
    if (event.target.closest('[data-look-opinion-toggle]')) {
      setLookOpinionOpen(!S.lookOpinionOpen)
      return
    }
    if (event.target.closest('[data-look-opinion-close]') || event.target.closest('[data-look-opinion-cancel]')) {
      setLookOpinionOpen(false)
      return
    }
    if (event.target.closest('[data-look-opinion-confirm]')) {
      confirmLookOpinion()
      return
    }
    const cell = event.target.closest('[data-look-beat]')
    if (cell) {
      const openOpinion = cell.classList.contains('lk-op-cell')
      S.lookBeat = cell.dataset.lookBeat
      S.lookOpinionOpen = openOpinion
      renderLook()
      if (openOpinion) view.querySelector('[data-look-opinion]')?.focus()
      return
    }
    if (event.target.closest('[data-look-only]')) {
      S.lookOnlyStill = !S.lookOnlyStill
      renderLook()
      return
    }
    if (event.target.closest('[data-look-grid]')) {
      S.lookGrid = !S.lookGrid
      renderLook()
      return
    }
    const stillBtn = event.target.closest('[data-look-still]')
    if (stillBtn) {
      const beat = currentLookBeat()
      if (beat) S.lookStillAt[beat.id] = Number(stillBtn.dataset.lookStill)
      renderLook()
      return
    }
    if (event.target.closest('[data-look-approve]')) {
      const pause = S.streaming ? S.livePause : S.state?.pending
      return pendingLookOf(pause) ? approveLookByAnswer() : void approveLookDirect()
    }
    if (event.target.closest('[data-look-reject]')) return rejectLook()
  }
  // 画面驱动的字段行是「跳去分镜表改这一镜」的假按钮:键盘也要能激活
  view.onkeydown = (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    const edit = event.target.closest?.('[data-look-edit]')
    if (!edit) return
    event.preventDefault()
    openDocBeat(currentLookBeat()?.id, edit.dataset.lookEdit)
  }
  document.addEventListener('keydown', (event) => {
    if (S.view !== 'look' || S.home || S.scope !== 'film') return
    const tag = event.target?.tagName ?? ''
    if (tag === 'TEXTAREA' || tag === 'INPUT' || event.target?.isContentEditable) return
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      moveLookBeat(-1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      moveLookBeat(1)
    }
  })
}

function initScript() {
  const view = $('scriptView')
  const float = $('scFloat')
  view.onclick = (event) => {
    const jump = event.target.closest('[data-note-jump]')
    if (jump) return jumpToBeat(jump.dataset.noteJump)
    const mode = event.target.closest('[data-doc-mode]')
    if (mode) return void switchDocMode(mode.dataset.docMode)
    if (event.target.closest('[data-script-confirm]')) return void confirmScript()
    if (event.target.closest('[data-doc-revoice]')) return revoiceBeats(needsVoiceBeats(currentScript()))
    const add = event.target.closest('[data-beat-add]')
    if (add) return addBeatDialog(add.dataset.beatAdd || '')
    const revert = event.target.closest('[data-beat-revert]')
    if (revert) return void revertBeat(revert.dataset.beatRevert)
    const remove = event.target.closest('[data-beat-remove]')
    if (remove) return removeBeat(remove.dataset.beatRemove)
    const dismiss = event.target.closest('[data-factcheck-dismiss]')
    if (dismiss) {
      const card = dismiss.closest('[data-beat]')
      if (!card) return
      S.factCheck.delete(card.dataset.beat)
      const beat = currentScript()?.beats.find((item) => item.id === card.dataset.beat)
      if (beat) refreshBeatCard(beat)
      return
    }
    const play = event.target.closest('[data-doc-play]')
    if (play) return S.docPlaying ? stopDocPlay() : startDocPlay()
    const step = event.target.closest('[data-doc-step]')
    if (step) {
      const spans = docBeatSpan(currentScript())
      const index = spans.findIndex((span) => span.beat.id === S.docBeat)
      const target = spans[index + Number(step.dataset.docStep)]
      if (target) selectDocBeat(target.beat.id)
      return
    }
    if (event.target.closest('[data-preamble-toggle]')) {
      S.docPreambleOpen = !S.docPreambleOpen
      syncPreamblePop()
      return
    }
    const flagBtn = event.target.closest('[data-beat-flag]')
    if (flagBtn) {
      const wrap = flagBtn.closest('[data-beat-flag-wrap]')
      if (wrap) {
        const open = !wrap.classList.contains('open')
        for (const other of view.querySelectorAll('[data-beat-flag-wrap].open')) {
          other.classList.remove('open')
          other.querySelector('[data-beat-flag]')?.setAttribute('aria-expanded', 'false')
        }
        wrap.classList.toggle('open', open)
        flagBtn.setAttribute('aria-expanded', String(open))
      }
      return
    }
    const chip = event.target.closest('[data-note-chip]')
    if (chip) {
      if (S.docNoteFocus === chip.dataset.noteChip) {
        S.docNoteFocus = null
        syncDocNoteFocus()
      } else focusDocNote(chip.dataset.noteChip, chip.dataset.noteBeat)
      return
    }
    const mark = event.target.closest('[data-note-mark]')
    if (mark) return focusDocNote(mark.dataset.noteMark, mark.dataset.noteBeat)
    const fieldView = event.target.closest('[data-field-view]')
    if (fieldView) {
      const box = fieldView.closest('.sc-sfield')
      const card = fieldView.closest('[data-beat]')
      if (box && card) beginDocEdit(card.dataset.beat, box.dataset.sfield)
      return
    }
    const fieldOpen = event.target.closest('[data-field-open]')
    if (fieldOpen) {
      const box = fieldOpen.closest('.sc-sfield')
      const card = fieldOpen.closest('[data-beat]')
      if (box && card) beginDocEdit(card.dataset.beat, box.dataset.sfield)
      return
    }
    const fieldEdit = event.target.closest('[data-field-edit]')
    if (fieldEdit) {
      const box = fieldEdit.closest('.sc-sfield')
      const card = fieldEdit.closest('[data-beat]')
      if (box && card) beginDocEdit(card.dataset.beat, box.dataset.sfield)
      return
    }
    const fieldNote = event.target.closest('[data-field-note]')
    if (fieldNote) {
      const box = fieldNote.closest('.sc-sfield')
      const card = fieldNote.closest('[data-beat]')
      if (!box || !card) return
      const script = currentScript()
      const beat = script?.beats.find((item) => item.id === card.dataset.beat)
      const field = box.dataset.sfield
      const value = (beat?.fields?.[field] ?? '').trim()
      if (!value) return toast('Add some text before adding a note')
      const span = docBeatSpan(script).find((item) => item.beat.id === beat.id)
      if (S.docPlaying) stopDocPlay()
      S.docEditField = null
      S.docBeat = beat.id
      S.docNoteFocus = null
          S.docFloat = { kind: 'note', beat: beat.id, field, from: 0, to: value.length, quote: value }
      if (span) S.docPlayTime = span.start
      syncStageEditing()
      syncDocNoteFocus()
      renderDocFloat(true)
      return
    }
    const cell = event.target.closest('[data-tl-beat]')
    if (cell) {
      const beatId = cell.dataset.tlBeat
      if (cell.dataset.tlEmpty === '1') selectDocBeat(beatId, { field: cell.dataset.tlField })
      else selectDocBeat(beatId)
      $('scStage')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      return
    }
    const resolve = event.target.closest('[data-note-resolve]')
    if (resolve) return void noteAction({ op: 'resolve', id: resolve.dataset.noteResolve })
    const reopen = event.target.closest('[data-note-reopen]')
    if (reopen) return void noteAction({ op: 'reopen', id: reopen.dataset.noteReopen })
    const edit = event.target.closest('[data-note-edit]')
    if (edit) return editNoteDialog(edit.dataset.noteEdit)
    const removeNote = event.target.closest('[data-note-delete]')
    if (removeNote) return void noteAction({ op: 'delete', id: removeNote.dataset.noteDelete })
  }
  view.onchange = (event) => {
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    if (!target.matches('[data-doc-field], [data-beat-title], [data-beat-seconds]')) return
    const card = target.closest('[data-beat]')
    if (!card) return
    const field = target.matches('[data-doc-field]') ? target.dataset.docField : null
    void saveBeat(card.dataset.beat, field)
  }
  view.oninput = (event) => {
    const target = event.target
    if (target instanceof HTMLTextAreaElement && target.matches('[data-doc-field]')) growDocArea(target)
  }
  view.addEventListener('keydown', (event) => {
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    if (event.key === 'Escape' && target.matches('textarea[data-doc-field]') && !S.docFloat) {
      event.preventDefault()
      event.stopPropagation()
      target.blur()
      return
    }
    if (event.key !== 'Enter' && event.key !== ' ') return
    const mark = target.closest('[data-note-mark]')
    if (mark) {
      event.preventDefault()
      focusDocNote(mark.dataset.noteMark, mark.dataset.noteBeat)
      return
    }
    const fieldView = target.closest('[data-field-view]')
    if (fieldView) {
      event.preventDefault()
      const box = fieldView.closest('.sc-sfield')
      const card = fieldView.closest('[data-beat]')
      if (box && card) beginDocEdit(card.dataset.beat, box.dataset.sfield)
    }
  })
  view.addEventListener('focusout', (event) => {
    const target = event.target
    if (!(target instanceof HTMLTextAreaElement) || !target.matches('[data-doc-field]')) return
    const beatId = target.dataset.beat
    const field = target.dataset.docField
    setTimeout(() => {
      if (S.docEditField !== field || S.docBeat !== beatId) return
      const active = document.activeElement
      if (active instanceof Element && active.closest('#scFloat')) return
      if (active instanceof HTMLTextAreaElement && active.matches('[data-doc-field]') && active.dataset.docField === field) return
      exitDocEdit()
    }, 0)
  })
  let noteHoverTimer = 0
  const setNoteHover = (noteId) => {
    clearTimeout(noteHoverTimer)
    const annots = $('scAnnots')
    if (!annots) return
    annots.classList.toggle('show-detail', Boolean(noteId))
    if (noteId) annots.dataset.hoverNote = noteId
    else delete annots.dataset.hoverNote
    for (const node of annots.querySelectorAll('.sc-note[data-note], .sc-note-chip[data-note-chip]')) {
      const id = node.dataset.note ?? node.dataset.noteChip
      node.classList.toggle('hover', Boolean(noteId) && id === noteId)
    }
  }
  const hideNoteHoverSoon = (noteId) => {
    clearTimeout(noteHoverTimer)
    noteHoverTimer = setTimeout(() => {
      const annots = $('scAnnots')
      if (!annots || annots.classList.contains('pinned')) return
      if (noteId && annots.dataset.hoverNote !== noteId) return
      setNoteHover(null)
    }, 180)
  }
  const noteHoverTarget = (el) => {
    if (!(el instanceof Element)) return null
    const mark = el.closest('[data-note-mark]')
    if (mark) return { kind: 'mark', id: mark.dataset.noteMark }
    const chip = el.closest('[data-note-chip]')
    if (chip) return { kind: 'chip', id: chip.dataset.noteChip }
    if (el.closest('#scNotePop')) {
      const note = el.closest('.sc-note[data-note]')
      return { kind: 'pop', id: note?.dataset.note ?? $('scAnnots')?.dataset.hoverNote ?? null }
    }
    return null
  }
  view.addEventListener('mouseover', (event) => {
    const hit = noteHoverTarget(event.target)
    if (hit?.id) setNoteHover(hit.id)
  })
  view.addEventListener('mouseout', (event) => {
    const hit = noteHoverTarget(event.target)
    if (!hit) return
    const next = noteHoverTarget(event.relatedTarget)
    if (next) return
    hideNoteHoverSoon(hit.id)
  })
  const syncSelection = (event) => {
    // Esc 已经把它收起了:别让同一次按键的 keyup 按还在的选区又弹回来
    if (event.type === 'keyup' && event.key === 'Escape') return
    if (event.target instanceof HTMLTextAreaElement && event.target.matches('[data-doc-field]')) syncDocSelection()
  }
  view.addEventListener('mouseup', syncSelection)
  view.addEventListener('keyup', syncSelection)
  view.addEventListener('touchend', syncSelection, { passive: true })
  float.onclick = (event) => {
    const button = event.target.closest('[data-sc-act]')
    if (!button) return
    const action = button.dataset.scAct
    const f = S.docFloat
    if (action === 'close') {
      S.docFloat = null
      renderDocFloat()
      return
    }
    if (!f) return
    if (action === 'note') {
      S.docFloat = { kind: 'note', beat: f.beat, field: f.field, from: f.from, to: f.to, quote: f.quote }
      renderDocFloat(true)
      return
    }
    if (action === 'note-save') {
      const note = float.querySelector('[data-note-text]')?.value.trim() ?? ''
      if (!note) return toast('Write what should change')
      void addNoteFromFloat(note)
      return
    }
    if (action === 'quick') {
      S.docFloat = { kind: 'quick', beat: f.beat, field: f.field, from: f.from, to: f.to, quote: f.quote, loading: false, candidates: [], error: '' }
      renderDocFloat()
      return
    }
    if (action === 'preset') {
      if (button.dataset.preset) void quickRun(button.dataset.preset, '')
      return
    }
    if (action === 'quick-custom') {
      const instruction = float.querySelector('[data-quick-instruction]')?.value.trim() ?? ''
      if (!instruction) return toast('Describe how to rewrite it')
      void quickRun('custom', instruction)
      return
    }
    if (action === 'pick') {
      const candidate = f.candidates?.[Number(button.dataset.index)]
      if (candidate !== undefined) void applyQuick(candidate)
      return
    }
    if (action === 'quick-back') {
      S.docFloat = { ...f, candidates: [], loading: false, error: '' }
      renderDocFloat()
    }
  }
  float.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey) return
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    if (target.matches('[data-quick-instruction]')) {
      event.preventDefault()
      const instruction = target.value.trim()
      if (instruction) void quickRun('custom', instruction)
    } else if (target.matches('[data-note-text]')) {
      event.preventDefault()
      const note = target.value.trim()
      if (note) void addNoteFromFloat(note)
    }
  })
  document.addEventListener('mousedown', (event) => {
    const target = event.target
    if (S.docPreambleOpen && target instanceof Element && !target.closest('#scPreamblePop') && !target.closest('[data-preamble-toggle]')) {
      S.docPreambleOpen = false
      syncPreamblePop()
    }
    if (S.docNoteFocus && target instanceof Element && !target.closest('#scAnnots') && !target.closest('[data-note-mark]')) {
      S.docNoteFocus = null
      syncDocNoteFocus()
    }
    for (const wrap of document.querySelectorAll('[data-beat-flag-wrap].open')) {
      if (target instanceof Element && target.closest('[data-beat-flag-wrap]')) continue
      wrap.classList.remove('open')
      wrap.querySelector('[data-beat-flag]')?.setAttribute('aria-expanded', 'false')
    }
    if (S.docFloat && !(target instanceof Element && target.closest('#scFloat'))) {
      S.docFloat = null
      renderDocFloat()
    }
    if (S.docEditField && target instanceof Element && !target.closest('.sc-sfield.editing') && !target.closest('#scFloat')) {
      const editArea = document.querySelector('.sc-sfield.editing textarea[data-doc-field]')
      if (editArea instanceof HTMLTextAreaElement && document.activeElement === editArea) return
      exitDocEdit()
    }
  })
}

function initWorkspace() {
  $('wsPage').onscroll = syncWorkspaceProgress
  $('wsPage').onclick = (event) => {
    if (event.target.closest('[data-edit]')) return workspaceDialog()
    if (event.target.closest('[data-plan-edit]')) return planDialog()
    if (event.target.closest('[data-add]')) return void createFilm()
    const more = event.target.closest('[data-film-menu]')
    if (more) return openFilmMenu(more, filmsHere().find((item) => item.name === more.dataset.filmMenu))
    const start = event.target.closest('[data-plan-start]')
    if (start) return void startFromPlan(Number(start.dataset.planStart))
    const row = event.target.closest('[data-plan-row]')
    if (row) return fillFromPlanRow(row.dataset.planRow, row.dataset.planIndex === undefined ? undefined : Number(row.dataset.planIndex))
    const film = event.target.closest('[data-film]')
    if (film) return void open(S.workspace, film.dataset.film).catch((error) => toast(error.message))
  }
}

// 片子在左侧栏的工作区里展开切换,主区不再有片子条;进度与步骤在浮层里,方案在概览视图里

// 灵感:服务端案例(真实样片)与全网热点优先;下面这份是服务端也没连上时的离线兜底,写具体选题而不是空泛的片子类型
const CASES = [
  { cat: 'AI', art: 'a', icon: 'i-cpu', tag: 'An AI agent starts driving your computer', note: '30s · vertical · dark tech', say: 'Make a 30-second vertical tech short about one thing: an AI agent starts operating your computer. Open with a counter-intuitive moment — the mouse moves by itself and finishes the job — then explain in three steps how it sees the screen, decides the next move, and when it will fail. End on a line people remember.' },
  { cat: 'Open Source', art: 'b', icon: 'i-box', tag: 'A small model has moved into your browser', note: '25s · landscape · blueprint motion', say: 'Make a 25-second landscape tech short: a small model has moved into the browser. Use a breathing flow diagram to explain how the model fits into a few hundred MB, how it answers offline, and what the trade-offs are. Use concrete numbers; end with the line “the compute is back in your hands.”' },
  { cat: 'Tech', art: 'd', icon: 'i-gear', tag: 'A robot\'s first day at the factory', note: '30s · landscape · documentary feel', say: 'Make a 30-second landscape tech short about a robot\'s first day at the factory: start with it clumsily grabbing the wrong part, then cut to a speed comparison once it has learned. Explain in two or three sentences what still keeps it from truly replacing a worker. No slogans at the end.' },
  { cat: 'Case Study', art: 'e', icon: 'i-play', tag: 'Anatomy of a viral AI short', note: '40s · vertical · shot-by-shot', say: 'Make a 40-second vertical breakdown short: the anatomy of a viral AI short. Walk the opening hook, visual density, cut rhythm and the memorable ending one layer at a time, each with exactly one reusable takeaway, then close with three cards summarizing them.' },
  { cat: 'Design', art: 'f', icon: 'i-pen', tag: 'Why AI kinetic type always looks like an ad', note: '20s · vertical · kinetic type', say: 'Make a 20-second vertical kinetic-type short about why AI kinetic type always feels like an ad: run the same sentence in three tempos — even, typewriter, spring — and let the audience see the difference themselves. End with “rhythm is not decoration; it is tone of voice.”' },
  { cat: 'Data', art: 'g', icon: 'i-chart', tag: 'How much the compute bill grew this year', note: '25s · vertical · number motion', say: 'Make a 25-second vertical data short: how much the compute bill grew this year. Three horizontal bars grow one after another, comparing training, inference and storage costs, numbers rolling into place with one short caption each. End with “the expensive part is not the model; it is starting over.”' },
  { cat: 'Story', art: 'h', icon: 'i-film', tag: 'A chip, from sand to phone', note: '45s · landscape · hand-drawn', say: 'Make a 45-second landscape hand-drawn short about a chip\'s journey from sand to phone: four chapters — purification, lithography, packaging, into the phone — each with one key number and one line of narration. End with “it came out of the ground and ended up in your pocket.”' },
  { cat: 'Brand', art: 'c', icon: 'i-clap', tag: 'A title sting for an AI studio', note: '8s · landscape · light sweep', say: 'Make an 8-second landscape title sting for an AI studio called “Gleamlight”: black background, the name revealed by a sweep of light, one short whoosh, then a clean cut to black. No extra explanatory text.' },
  { cat: 'Music', art: 'h', icon: 'i-note', tag: 'Code dancing to the beat', note: '15s · vertical · rhythm viz', say: 'Make a 15-second vertical rhythm visualization with no narration: a ring of code characters rises and falls with the beat, flashing on the downbeat, dark gradient behind. Cut to black at the end and show the line “rhythm is also syntax.”' },
  { cat: 'Event', art: 'g', icon: 'i-expand', tag: 'The annual model launch', note: '10s · landscape · neon', say: 'Make a 10-second landscape launch countdown: black background with neon, the numbers 10 down to 1, one per second, faint electric hum and glow behind, and in the last second show “new model, new start” plus a date.' },
  { cat: 'Knowledge', art: 'b', icon: 'i-book', tag: 'What is an agent, in 45 seconds', note: '45s · landscape · knowledge cards', say: 'Make a 45-second landscape knowledge short explaining what an agent is: an animated structure diagram opens it into four parts — goal, tools, memory, loop — each with one everyday example, wrapped up in a single closing line.' },
  { cat: 'Tech', art: 'a', icon: 'i-cam', tag: 'On-device AI is here', note: '20s · vertical · fast cut', say: 'Make a 20-second vertical tech short about on-device AI arriving in phones: first play out a moment that works offline, then use three cards to compare cloud versus on-device on speed, privacy and what it can\'t do. End with “the fastest AI is already in your hand.”' },
]

const CASE_BATCH = 4
/** 起手页这一批例子(4 个)连同它们在全部例子里的下标;按顺序往后翻,翻到头回到第一批 */
function startCases() {
  const all = activeCases()
  const pages = Math.max(1, Math.ceil(all.length / CASE_BATCH))
  const from = (S.caseBatch % pages) * CASE_BATCH
  return all.slice(from, from + CASE_BATCH).map((item, offset) => ({ item, index: from + offset }))
}

function starterHtml() {
  if (!S.library?.llm) {
    return `<div class="start-note"><span class="start-note-icon">${ic('i-gear')}</span><div><b>No model configured yet</b><p>You can only browse right now. Fill in a model under “Settings” at the bottom left and the agent can start making films.</p></div><button class="btn" data-settings>Open settings</button></div>`
  }
  const cards = startCases().map(({ item, index }) => {
    const plain = item.tag.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '')
    const glyph = /^[A-Za-z0-9]/.test(plain) ? plain.slice(0, 2).toUpperCase() : [...plain].slice(0, 2).join('')
    const photo = item.posterUrl || item.image || ''
    const cover = photo
      ? `<img class="case-poster" src="${esc(photo)}" alt="" loading="lazy" onerror="this.parentElement.classList.remove('has-photo');this.remove()">`
      : ''
    return `<button class="case-card" data-case="${index}" title="${esc(item.tag)}">
      <span class="case-cover art-${item.art}${photo ? ' has-photo' : ''}">
        <span class="case-tag">${esc(item.cat)}</span>
        <span class="case-word" aria-hidden="true">${esc(glyph)}</span><span class="case-ic">${ic(item.icon, 'ic')}</span>
        ${cover}
      </span>
      <span class="case-row"><span class="case-copy"><b>${esc(item.tag)}</b><small>${esc(item.note)}</small>${item.desc ? `<span class="case-desc">${esc(item.desc)}</span>` : ''}</span><span class="case-go">${ic('i-right', 'ic ic-sm')}</span></span>
    </button>`
  }).join('')
  const siblings = S.state?.siblings ?? []
  const variants = siblings.length
    ? `<div class="start-block start-variants"><div class="start-label start-variants-label"><span>Build on an existing film</span><small class="start-label-note">The cut, pages and assets carry over; only what needs to change gets changed</small></div><div class="variant-row">${siblings
        .map((film) => `<button class="variant-chip" data-variant="${esc(film.name)}" title="Make a variant of “${esc(film.title)}”">${ic('i-film', 'ic ic-sm')}<span>${esc(film.title)}</span><em>variant</em>${ic('i-right', 'ic ic-xs')}</button>`)
        .join('')}</div></div>`
    : ''
  return `<div class="start-block"><div class="start-label"><span>Ideas</span><span class="start-tools"><button class="linkbtn" data-shuffle>Shuffle ${ic('i-refresh', 'ic ic-sm')}</button><button class="linkbtn" data-home>All ideas ${ic('i-right', 'ic ic-sm')}</button></span></div><div class="start-grid">${cards}</div></div>${variants}`
}

// ───────── 制作中:实时进度面板 ─────────
/**
 * 制作进度按片子里的实物算:方案写没写、关键帧出没出、样片过没过、镜头页与旁白齐没齐、
 * 时间线排没排、成片在不在。工具调用只用来写"最近在做",不再拿它猜阶段。
 */
const EMPTY_PROGRESS = {
  treatment: false, stills: 0, shotPages: 0, pages: 0, voices: 0, sound: 0,
  cut: false, out: false, poster: false, subtitles: false, credits: false,
  sampleMade: false, seconds: null, look: false, sample: false,
}

/** 进度来自状态接口与每个工具事件;都还没有时先按空进度画,不猜 */
const makeFacts = () => S.progress ?? S.state?.progress ?? EMPTY_PROGRESS

/**
 * 阶段:方案 → 画面 → (长片的样片)→ 镜头 → 剪辑 → 成片。
 * 长片多一步"看样片",因为样片是渲染整片前的硬门禁;短片没有这一步。
 */
function makePlan() {
  const p = makeFacts()
  const narration = Boolean(S.state?.voice)
  const long = (p.seconds ?? 0) > 30 || p.sampleMade || p.sample
  // 镜头页与旁白都齐了才算镜头做完;没有旁白的片子由"排上时间线"来确认镜头已齐
  const built = p.cut || (p.shotPages > 0 && narration && p.voices >= p.shotPages)
  const steps = [
    { key: 'plan', label: 'Plan', done: p.treatment, partial: false },
  ]
  if (p.mode === 'script') steps.push({ key: 'script', label: 'Confirm script', done: p.script, partial: p.scriptDoc })
  steps.push({ key: 'look', label: 'Confirm shots', done: p.look, partial: p.stills > 0 })
  if (long) steps.push({ key: 'sample', label: 'Review sample', done: p.sample, partial: p.sampleMade })
  steps.push(
    { key: 'build', label: 'Build shots', done: built, partial: p.shotPages > 0 || p.voices > 0 },
    { key: 'cut', label: 'Assemble', done: p.cut, partial: p.pages > 0 },
    { key: 'render', label: 'Render film', done: p.out, partial: false },
  )
  const current = steps.findIndex((step) => !step.done)
  const allDone = current < 0
  const units = steps.filter((step) => step.done).length + (!allDone && steps[current].partial ? 0.5 : 0)
  const plan = {
    facts: p,
    steps,
    states: steps.map((step, index) => (step.done ? 'done' : index === current ? 'active' : 'todo')),
    allDone,
    active: allDone ? null : steps[current],
    stage: allDone ? 'Wrapping up' : steps[current].label,
    pct: Math.round((units / steps.length) * 100),
    key: '',
    hint: '',
  }
  plan.key = [p.mode, p.treatment, p.scriptDoc, p.script, p.look, p.sample, p.shotPages, p.pages, p.voices, p.sound, p.cut, p.out, p.poster, p.subtitles, p.credits, p.stills].join(',')
  plan.hint = makeHint(plan)
  return plan
}

/** 当前这一步在做什么:比"正在继续…"具体,数字都是片子里的实数 */
function makeHint(plan) {
  const p = plan.facts
  if (plan.allDone) {
    const missing = [!p.poster && 'the poster', !p.subtitles && 'subtitles', !p.credits && 'credits'].filter(Boolean)
    return missing.length ? `Film rendered · adding ${missing.join(', ')}` : 'Film rendered · this round is refining it'
  }
  switch (plan.active?.key) {
    case 'plan':
      return 'Writing the style, story and treatment first'
    case 'script':
      return p.scriptDoc ? 'Writing the beat-by-beat script, then asking you to confirm' : 'Drafting the beat-by-beat script for you to confirm'
    case 'look':
      if (p.stills) return `${p.stills} keyframes rendered, matching the shot list`
      // 一张关键帧都没出:按最近真正做过的事说,不写死"正在渲关键帧"——它可能正在查资料或做音效
      return noStillsHint()
    case 'sample':
      return p.sampleMade ? 'Sample rendered; confirm before the full film' : 'Long films start with a 10–15s sample'
    case 'build': {
      const parts = []
      if (p.shotPages) parts.push(`${p.shotPages} shot pages`)
      if (p.voices) parts.push(`${p.voices} narration clips`)
      if (p.sound) parts.push(`${p.sound} music / sfx clips`)
      return parts.length ? `Building shot by shot: ${parts.join(' · ')}` : 'Starting the shots and narration'
    }
    case 'cut':
      return p.pages ? `${p.pages} shots placed on the timeline` : 'Placing the finished shots on the timeline'
    case 'render':
      return 'Rendering and self-checking the full film; delivered when done'
  }
  return 'Continuing…'
}

/** 这些是实现细节(读文件、查指南、分段、自查、批准工具),不进入对话和制作日志 */
const INTERNAL_TOOLS = new Set([
  'get_workspace', 'read_file', 'list_files', 'recall', 'list_references', 'read_reference', 'use_lib', 'use_font',
  'check_film', 'check_plan', 'check_script', 'check_cues', 'check_subtitles', 'check_facts', 'analyze_music', 'log_decision',
  'plan_parts', 'mark_part', 'request_approval', 'ask_user', 'propose_options',
])
const visibleTools = (tools) => (tools ?? []).filter((tool) => !INTERNAL_TOOLS.has(tool.name))

/** 这一轮已经收到结果的全部工具调用(含查读这类实现细节) */
function allTools() {
  const tools = []
  for (const item of S.live ?? []) {
    if (item.kind === 'agent' && item.tools) tools.push(...item.tools)
  }
  return tools
}

/** 这一轮已经收到结果的工具调用(事件流里的顺序就是发生的顺序) */
function makeTools() {
  return visibleTools(allTools())
}

/**
 * 还没出关键帧时说清此刻在做什么:按最近真正做过的工具说,不写死"正在渲关键帧"。
 * 进度按实物算,没有产物时界面会停在同一句;这句话让"卡在哪"看得见。
 */
function noStillsHint() {
  const recent = allTools().slice(-12)
  if (!recent.length) return 'Writing the style, story and shot list first'
  const files = recent.filter((tool) => tool.name === 'read_file').map((tool) => tool.args?.file).filter(Boolean)
  const top = files.reduce((best, file) => {
    const count = files.filter((item) => item === file).length
    return count > best.count ? { file, count } : best
  }, { file: '', count: 0 })
  if (top.count >= 2) return `No keyframes yet · reading ${top.file} over and over (${top.count}×)`
  const last = recent[recent.length - 1]
  const verb = TOOL_VERBS[last.name] ?? 'gathering material'
  return `No keyframes yet · ${verb}`
}

/**
 * 长工具的段进度与预计剩余。整片重渲一小时起步,只报秒数看不出还剩多久:
 * 进度按已做完的段算速率,剩下的段数乘速率就是还要多久。
 * 命中缓存的段是瞬间复用的,不参与速率——否则一开始就「快好了」,实际还要一小时。
 */
function toolProgressText(running) {
  if (!Number.isFinite(running.done) || !Number.isFinite(running.total) || running.total <= 0) return ''
  const count = ` ${Math.min(running.done, running.total)}/${running.total}`
  const rendered = running.done - (running.reused ?? 0)
  if (rendered <= 0) return count
  const left = ((Date.now() - running.at) / rendered) * (running.total - running.done)
  if (left < 60_000) return `${count} · almost there`
  const minutes = Math.round(left / 60_000)
  return `${count} · ~${minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes} min`} left`
}

/** 进度面板最上面那行:在途的一步优先(说清正在做什么),没有在途的才退回按实物算的阶段提示 */
function liveLabel(hint) {
  const running = S.inflight
  if (running?.kind === 'tool') {
    const verb = TOOL_VERBS[running.name] ?? 'moving on'
    return `${verb[0].toUpperCase()}${verb.slice(1)}${toolProgressText(running)}`
  }
  if (running?.kind === 'model') return modelLabel(running)
  return hint || 'Just getting started — reading your brief'
}

function elapsedText(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** 在途的一步已经跑了多久:不到两秒不报,免得一闪一闪 */
function inflightSeconds() {
  if (!S.inflight) return ''
  const seconds = Math.floor((Date.now() - S.inflight.at) / 1000)
  return seconds >= 2 ? `${seconds}s` : ''
}

let makeClock = null
function startMakeClock() {
  if (makeClock) return
  makeClock = setInterval(() => {
    const elapsed = elapsedText(Date.now() - (S.roundStart ?? Date.now()))
    const el = $('makeElapsed')
    if (el) el.textContent = elapsed
    // 在途的一步跑了多久:长工具与慢请求期间靠它看得出还在跑,不是冻结
    const liveTime = $('makeLiveTime')
    if (liveTime) liveTime.textContent = inflightSeconds()
    // 收起时没有文字,用 title 让悬停也能看到阶段与用时
    const mini = document.querySelector('.make-mini')
    if (mini) mini.title = `Expand progress · ${mini.dataset.stage ?? ''} · elapsed ${elapsed}`
  }, 1000)
}
function stopMakeClock() {
  if (!makeClock) return
  clearInterval(makeClock)
  makeClock = null
}

/** 对话里的流式状态:挂了几秒也顺手报出来 */
let chatClock = null
function startChatClock() {
  const tick = () => {
    const el = $('typingTime')
    if (el) {
      const seconds = Math.floor((Date.now() - (S.roundStart ?? Date.now())) / 1000)
      el.textContent = seconds >= 3 ? `${seconds}s` : ''
    }
    // 文案跟着进度走:等响应、还是在写哪个文件、是不是没动静了;预期也每秒刷新一次
    const label = document.querySelector('.typing-label')
    if (label) label.textContent = typingLabel()
    const hint = $('typingHint')
    if (hint) hint.textContent = typingHint()
  }
  tick()
  if (chatClock) return
  chatClock = setInterval(tick, 1000)
}
function stopChatClock() {
  if (!chatClock) return
  clearInterval(chatClock)
  chatClock = null
}

function makeRailHtml(plan) {
  return plan.steps.map((step, index) => {
    const state = plan.states[index]
    const node = state === 'done' ? ic('i-check') : state === 'active' ? '<i></i>' : String(index + 1)
    return `<li class="mk-step ${state}" data-state="${state}"><span class="mk-node">${node}</span><span class="mk-label">${step.label}</span></li>`
  }).join('')
}

/** 最近在做:正在做的这一步压在最上面,下面是这一轮做过的每一件(新→旧);整块可滚,不再只留三行 */
function makeLines(tools, hint) {
  const live = `<div class="mk-line mk-live"><span class="mk-dots" aria-hidden="true"><i></i><i></i><i></i></span><span>${esc(liveLabel(hint))}</span><span class="mk-live-time mono" id="makeLiveTime"></span></div>`
  const history = tools.slice().reverse().map((tool, index) => `<div class="mk-line${tool.ok ? '' : ' err'}${index === 0 ? ' new' : ''}">${ic(tool.ok ? 'i-check' : 'i-x')}<span>${toolLabel(tool.name, tool.args)}${tool.note ? ` <span class="${tool.ok ? '' : 'note-err'}">· ${esc(tool.note)}</span>` : ''}</span></div>`).join('')
  return live + history
}

/** 片子里的实物数量:镜头、关键帧、旁白、声音、成片与交付件 */
function makeChips(plan) {
  const p = plan.facts
  const delivered = p.out && p.poster && p.subtitles && p.credits
  const chips = [
    p.shotPages ? `${ic('i-film')}${p.shotPages} ${p.shotPages === 1 ? 'shot' : 'shots'}` : '',
    p.stills ? `${ic('i-cam')}${p.stills} ${p.stills === 1 ? 'keyframe' : 'keyframes'}` : '',
    p.voices ? `${ic('i-mic')}${p.voices} narration ${p.voices === 1 ? 'clip' : 'clips'}` : '',
    p.sound ? `${ic('i-note')}${p.sound} audio ${p.sound === 1 ? 'clip' : 'clips'}` : '',
    p.out ? `${ic('i-play')}Rendered` : '',
    delivered ? `${ic('i-check')}Poster · Subtitles · Credits` : '',
  ].filter(Boolean)
  // 能进到这张卡说明这一轮已经动过手:没产物时说清卡在哪一步,不说「还没动手」
  if (!chips.length) return `<span class="mk-empty">${plan.steps.some((step) => step.done) ? 'Organizing materials' : `Plan not written yet · waiting on ${plan.active?.label ?? 'next step'}`}</span>`
  return chips.map((html) => `<span>${html}</span>`).join('')
}

function makePanelHtml() {
  const tools = makeTools()
  const plan = makePlan()
  const elapsed = elapsedText(Date.now() - (S.roundStart ?? Date.now()))
  if (S.makeCollapsed) {
    // 收起:画面角上只留一个圆形进度,点一下展开
    const offset = (2 * Math.PI * 20 * (100 - plan.pct)) / 100
    return `<div class="make is-mini" data-tools="${tools.length}">
      <button class="make-mini" data-make-toggle data-stage="${plan.stage}" title="Expand progress · ${plan.stage} · elapsed ${elapsed}" aria-label="Expand progress" aria-expanded="false">
        <svg class="make-mini-ring" viewBox="0 0 48 48" aria-hidden="true"><circle class="track" cx="24" cy="24" r="20"/><circle class="make-mini-bar" cx="24" cy="24" r="20" stroke-dasharray="125.66" stroke-dashoffset="${offset.toFixed(2)}"/></svg>
        <span class="make-mini-core" aria-hidden="true"></span>
      </button>
    </div>`
  }
  return `<div class="make" data-tools="${tools.length}">
    <div class="make-top">
      <span class="make-orb"><svg class="ic"><use href="#i-clap"/></svg></span>
      <div class="make-title"><b>Agent is working</b><small>Elapsed <span id="makeElapsed" class="mono">${elapsed}</span><span id="makeMeta">${makeMetaText(tools)}</span></small></div>
      <button class="make-toggle" data-make-toggle title="Collapse progress" aria-label="Collapse progress" aria-expanded="true">${ic('i-fold', 'ic')}</button>
      <button class="btn btn-compact make-stop" data-stop title="Stop this round: completed edits stay in the film and can be undone">Stop</button>
    </div>
    <ol class="make-rail">${makeRailHtml(plan)}</ol>
    <div class="make-track" aria-hidden="true"><i style="width:${plan.pct}%"></i></div>
    <div class="make-log"><span class="make-label">Recent activity</span><div class="make-lines" data-key="${esc(`${tools.length}|${plan.hint}`)}">${makeLines(tools, plan.hint)}</div></div>
    <div class="make-stats" data-key="${plan.key}">${makeChips(plan)}</div>
  </div>`
}

/** 有新事件:只换变了的几块,不重绘整块面板(重绘会把动效打断) */
function updateMake() {
  const panel = $('overlay')?.querySelector('.make')
  if (!panel) return
  const tools = makeTools()
  const plan = makePlan()
  const elapsed = elapsedText(Date.now() - (S.roundStart ?? Date.now()))
  // 收起态只有一圈进度:更新弧长与悬停说明
  if (panel.classList.contains('is-mini')) {
    const bar = panel.querySelector('.make-mini-bar')
    if (bar) bar.setAttribute('stroke-dashoffset', ((2 * Math.PI * 20 * (100 - plan.pct)) / 100).toFixed(2))
    const button = panel.querySelector('.make-mini')
    if (button) {
      button.dataset.stage = plan.stage
      button.title = `Expand progress · ${plan.stage} · elapsed ${elapsed}`
    }
    panel.dataset.tools = String(tools.length)
    return
  }
  const rail = panel.querySelector('.make-rail')
  if (!rail) return
  // 阶段数会变(长片多一步样片):数量对不上就整条重画
  if (rail.children.length !== plan.steps.length) rail.innerHTML = makeRailHtml(plan)
  else {
    rail.querySelectorAll('.mk-step').forEach((node, index) => {
      const state = plan.states[index]
      if (node.dataset.state === state) return
      node.dataset.state = state
      node.className = `mk-step ${state}`
      node.querySelector('.mk-node').innerHTML = state === 'done' ? ic('i-check') : state === 'active' ? '<i></i>' : String(index + 1)
    })
  }
  panel.querySelector('.make-track i').style.width = `${plan.pct}%`
  const stats = panel.querySelector('.make-stats')
  if (stats && stats.dataset.key !== plan.key) {
    stats.dataset.key = plan.key
    stats.innerHTML = makeChips(plan)
  }
  const lines = panel.querySelector('.make-lines')
  const running = S.inflight
  const hintKey = `${tools.length}|${plan.hint}|${running ? `${running.kind}:${running.name ?? ''}:${running.at}:${running.done ?? 0}/${running.total ?? 0}` : ''}`
  if (lines && lines.dataset.key !== hintKey) {
    lines.dataset.key = hintKey
    lines.innerHTML = makeLines(tools, plan.hint)
    // 新的在最上面:重画后回到顶部,别让浏览器滚动锚定把正在做的那一行顶出可视区
    lines.scrollTop = 0
  }
  const meta = panel.querySelector('#makeMeta')
  if (meta) meta.textContent = makeMetaText(tools)
  panel.dataset.tools = String(tools.length)
}

/** 进度面板右上角那句:做了几件事,另外查读了多少次(查读不产出东西,但也别让人看不见) */
function makeMetaText(tools) {
  const hidden = allTools().length - tools.length
  if (!tools.length && !hidden) return ' · just started'
  return `${tools.length ? ` · ${tools.length} ${tools.length === 1 ? 'action' : 'actions'}` : ''}${hidden ? ` · ${hidden} ${hidden === 1 ? 'check' : 'checks'}` : ''}`
}

/** 空片子的起手画面:只给例子。制作中整页换成一张等填的分镜纸,等你拍板时整页让开,只留确认卡 */
function renderStart() {
  const box = $('startBody')
  if (!box) return
  const st = S.state
  // 工作区页没有起手页
  const pause = S.streaming ? S.livePause : st?.pending
  // 只要 agent 在跑,舞台就换成等填的分镜纸;闲聊一句"hi"结束后会回到例子页
  const making = Boolean(st?.busy || S.streaming)
  const onFilm = !S.home && S.scope === 'film'
  // 制作中:舞台换成一张等填的分镜纸(卡片仍浮在上面);等你拍板:整页让开,只留确认卡
  const canvas = Boolean(onFilm && making)
  const away = Boolean(onFilm && !making && pause)
  $('start').classList.toggle('away', away)
  $('start').classList.toggle('canvas', canvas)
  if (canvas) {
    const html = canvasHtml()
    if (html !== canvasCache) {
      canvasCache = html
      box.innerHTML = html
    }
    return
  }
  canvasCache = ''
  if (away) {
    box.replaceChildren()
    return
  }
  box.innerHTML = starterHtml()
}

/** 上次画过的分镜纸:内容没变就不重画,免得到处闪 */
let canvasCache = ''

/**
 * 镜头位:只认已经落盘的实物——出过的关键帧、写过的镜头页。
 * 一样都没有时返回空数组,由 canvasHtml 摆空槽(不猜镜数)。
 */
function canvasSlots() {
  const stills = S.state?.stillsByShot ?? {}
  const ids = Object.keys(stills).sort()
  if (ids.length) return ids.map((id) => ({ id, ref: stills[id]?.[0] ?? '' }))
  const pages = makeFacts().shotPages ?? 0
  if (pages > 0) return Array.from({ length: pages }, (_, index) => ({ id: String(index + 1).padStart(2, '0'), ref: '' }))
  return []
}

/**
 * 制作中占满舞台的那张纸:镜头位先摆出来,出了关键帧就填进对应的格。
 * 空白期也要看得出「这里将会是一张分镜墙」,而不是一片什么都没有的底色。
 * 底部留出的高度由 --dock-h 决定——进度卡还是浮层,只是纸给它让开。
 */
function canvasHtml() {
  const plan = makePlan()
  const p = plan.facts
  const film = S.state?.film
  const slots = canvasSlots()
  // 镜头表还没定:先摆六个空位,让舞台是一张等填的分镜纸
  const cells = slots.length ? slots : Array.from({ length: 6 }, () => ({ id: '', ref: '' }))
  const filled = cells.filter((cell) => cell.ref).length
  const note = slots.length ? `${filled}/${cells.length} keyframes rendered` : 'Keyframes will fill each slot once the shot list is set'
  const meta = [p.seconds ? `${Math.round(p.seconds)}s` : '', film ? `${film.width}×${film.height}` : ''].filter(Boolean).join(' · ')
  const wall = cells.map((cell, index) => {
    const num = cell.id || String(index + 1).padStart(2, '0')
    if (cell.ref) {
      return `<figure class="cv-slot filled"><img src="${fileUrl(cell.ref)}" alt="" loading="lazy" onerror="this.closest('figure').classList.add('empty');this.remove()"><figcaption><b>${esc(num)}</b><span>Keyframe</span></figcaption></figure>`
    }
    return `<figure class="cv-slot${slots.length ? '' : ' blank'}">${slots.length ? `<b class="cv-num">${esc(num)}</b>` : ''}<span class="cv-slot-ic">${ic('i-cam', 'ic')}</span><span class="cv-slot-hint">${slots.length ? 'Pending keyframe' : 'Shot slot'}</span></figure>`
  }).join('')
  return `<div class="cv">
    <div class="cv-head">
      <span class="cv-kicker">${ic('i-clap', 'ic ic-sm')}${esc(plan.stage)}</span>
      <span class="cv-note">${esc(note)}</span>
    </div>
    <div class="cv-meta">
      <b class="cv-title">${esc(S.state?.title || 'Untitled film')}</b>
      ${meta ? `<span class="cv-dim">${esc(meta)}</span>` : ''}
    </div>
    <div class="cv-wall">${wall}</div>
  </div>`
}

let dockObserver = null

/** 进度卡是浮层:把它的实际高度写给舞台,分镜纸据此在底部让开,卡片就不会压住最后一排 */
function syncDockHeight() {
  const box = $('overlay')
  const stage = box?.closest('.stage')
  if (!box || !stage) return
  const height = box.hidden ? 0 : Math.round(box.getBoundingClientRect().height)
  stage.style.setProperty('--dock-h', `${height}px`)
}

function watchDock() {
  if (dockObserver) return
  const box = $('overlay')
  if (!box || typeof ResizeObserver !== 'function') return
  dockObserver = new ResizeObserver(syncDockHeight)
  dockObserver.observe(box)
  window.addEventListener('resize', syncDockHeight)
  syncDockHeight()
}

/** 进度卡只在真的开始动手后才出现:这一轮开工后补上,之后交给 updateMake 增量更新;
 * 起手页同时让开,别让例子盖在进度下面 */
function ensureMakePanel() {
  if (S.home || S.scope !== 'film' || !S.state) return
  if (!$('overlay').hidden || !makingNow()) return
  renderOverlay()
  renderStart()
}

/** 浮在舞台上的那层:制作中是进度,需要你拍板时是确认卡;方案选择走整页,这里不摆 */
function renderOverlay() {
  const box = $('overlay')
  const st = S.state
  if (S.home || S.scope !== 'film' || !st) {
    stopMakeClock()
    box.hidden = true
    return box.replaceChildren()
  }
  const pause = S.streaming ? S.livePause : st.pending
  // 只要 agent 这一轮还在跑就摆进度卡:不再等第一个产出工具出现,也不分页面视图
  const running = Boolean(S.streaming || st.busy)
  // 窄屏对话栏是浮层:有确认卡或候选方案时打开它,不然用户看不到要拍板的东西
  if (pause && window.matchMedia('(max-width: 980px)').matches) app.classList.add('chat-open')
  // 文案/分镜页与确认页整页是逐拍文档:等你确认时用页面自己的确认入口,不摆浮层;制作中仍摆进度
  if (S.view === 'script' || S.view === 'look') {
    if (!running || pause) {
      stopMakeClock()
      box.hidden = true
      return box.replaceChildren()
    }
  } else if (pause?.plans?.length || pause?.styles?.length) {
    stopMakeClock()
    box.hidden = true
    return box.replaceChildren()
  } else if (pause) {
    stopMakeClock()
    box.hidden = false
    const key = askKeyOf(pause)
    if (S.askKey !== key) {
      S.askKey = key
      S.askCollapsed = false
    }
    // 浮层自己只留 overlay:再挂 make/ask 会撞上后面 .make 的 position,把 absolute 覆盖掉
    box.className = `overlay is-ask${S.askCollapsed ? ' is-collapsed' : ''}`
    box.innerHTML = S.askCollapsed ? askMiniHtml(pause) : askCardHtml(pause, { overlay: true })
    return
  }
  S.askKey = ''
  S.askCollapsed = false
  if (running) {
    box.hidden = false
    // 舞台上是画面还是空片的分镜纸:卡片据此决定收多紧(有画面时画面是主角)
    const onPaper = !st.out && allClips().length === 0
    box.className = `overlay is-make${S.makeCollapsed ? ' is-mini' : ''}${onPaper ? ' is-on-paper' : ' is-on-screen'}`
    box.innerHTML = makePanelHtml()
    watchDock()
    startMakeClock()
    return
  }
  stopMakeClock()
  box.hidden = true
  box.replaceChildren()
}

/** 起手页上的点击:例子填进输入框,变体直接开,待答复/没模型给出下一步 */
function initStart() {
  $('start').onclick = (event) => {
    if (event.target.closest('[data-shuffle]')) {
      S.caseBatch += 1
      return renderStart()
    }
    if (event.target.closest('[data-home]')) return goHome()
    const picked = event.target.closest('[data-case]')
    if (picked) {
      const item = activeCases()[Number(picked.dataset.case)]
      if (!item) return
      if (!S.library?.llm) return toast('No model configured: set one under “Settings” at the bottom left')
      const box = $('draft')
      box.value = item.say
      box.focus()
      box.setSelectionRange(box.value.length, box.value.length)
      return toast('Filled into the chat box on the right — edit as needed and press Enter to send')
    }
    const variant = event.target.closest('[data-variant]')
    if (variant) return void createFilm(variant.dataset.variant)
    if (event.target.closest('[data-settings]')) openSettings()
  }
}

function initScreen() {
  const screen = $('screen')
  screen.innerHTML = `
    <div id="media"></div>
    <div class="crop-layer" id="cropLayer"></div>
    <button class="play-big" id="playBig" title="Play">${ic('i-play')}</button>
    <div class="transport" id="transport">
      <button class="tbtn" id="playBtn" title="Play / Pause">${ic('i-play', 'ic ic-fill')}</button>
      <span class="tc mono" id="timeText">00:00.0 / 00:00.0</span>
      <div class="scrub" id="scrub"><div class="scrub-track"><div class="scrub-fill" id="scrubFill"></div></div><span class="scrub-head" id="scrubHead"></span></div>
      <button class="tbtn" id="muteBtn" title="Mute">${ic('i-vol', 'ic')}</button>
      <div class="tools">
        <button class="tool" id="toolStills" title="Cycle through rendered keyframe stills">${ic('i-image', 'ic')}Stills</button>
        <button class="tool" id="toolPoster" title="View this film’s poster, or ask the agent to generate one">${ic('i-cam', 'ic')}Poster</button>
        <button class="tool" id="toolFull" title="Play fullscreen">${ic('i-expand', 'ic')}Fullscreen</button>
      </div>
      <button class="tbtn" id="fullBtn" title="Fullscreen" hidden>${ic('i-expand', 'ic')}</button>
    </div>`
  $('playBig').onclick = togglePlay
  $('playBtn').onclick = togglePlay
  $('muteBtn').onclick = toggleMute
  $('fullBtn').onclick = $('toolFull').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : screen.requestFullscreen?.())
  // 视图切换在顶栏那一行,按制作顺序:文案/分镜 · 关键帧确认 · 实时预览 · 成片 · 概览
  $('viewScript').onclick = () => setView('script')
  $('viewFilm').onclick = () => setView('film')
  $('viewPreview').onclick = () => setView('preview')
  $('viewOverview').onclick = () => setView('overview')
  $('viewReview').onclick = () => setView('look')
  $('toolStills').onclick = openStills
  $('toolPoster').onclick = () => (S.state?.posterUrl ? lightbox(S.state.posterUrl) : toast('No poster yet — ask the agent to create one (deliver_assets)'))
  initCrop()
  // 拖动进度
  const scrub = $('scrub')
  let dragging = false
  const at = (event) => seek((event.offsetX / scrub.clientWidth) * (clock.total || filmTotal()))
  scrub.onpointerdown = (event) => {
    dragging = true
    try { scrub.setPointerCapture(event.pointerId) } catch { /* 合成事件没有活动指针 */ }
    at(event)
  }
  scrub.onpointermove = (event) => dragging && at(event)
  scrub.onpointerup = () => {
    dragging = false
    if (clock.playing) scheduleChromeHide()
  }
  // 播放时控件自动让开:动鼠标、Tab 进来或暂停时回来;点画面也能播放/暂停
  screen.addEventListener('pointermove', () => {
    if (clock.playing) scheduleChromeHide()
  })
  screen.addEventListener('focusin', () => {
    if (clock.playing) scheduleChromeHide()
  })
  // 指针离开控制条才重新计时,停在条上(拖进度、看点)不淡出
  $('transport').addEventListener('pointerleave', () => {
    if (clock.playing && !dragging) scheduleChromeHide()
  })
  screen.addEventListener('click', (event) => {
    if (cropJustDone) return
    if (event.target.closest('button, a, .transport, .tools, .screen-tr')) return
    togglePlay()
  })
}

// ───────── 画面框选:返修态下在画面上直接拖 ─────────
let cropDrag = null
/** 刚拖完一个框:这一下的 click 不该当成播放/暂停 */
let cropJustDone = false

/** 拖框之前先把画面停下来,免得框的时候画面还在走 */
function pauseForCrop() {
  if (video && !video.paused) video.pause()
  else if (preview && clock.playing) {
    preview.contentWindow.postMessage({ type: 'pause' }, '*')
    setPlaying(false)
  }
}

/** 丢掉正在拖的框(退出返修态或按 Esc 时) */
function cancelCropDrag() {
  cropDrag?.box?.remove()
  cropDrag = null
}

function initCrop() {
  const layer = $('cropLayer')
  const clamp = (value, max) => Math.max(0, Math.min(max, value))
  const point = (event, rect) => ({
    x: clamp(event.clientX - rect.left, rect.width),
    y: clamp(event.clientY - rect.top, rect.height),
  })
  // 返修态下直接在画面上拖就是框选;没拖动的点击照常播放/暂停
  layer.addEventListener('pointerdown', (event) => {
    if (!S.markMode || event.button !== 0) return
    const rect = layer.getBoundingClientRect()
    cropDrag = { rect, start: point(event, rect), last: null, box: null, moved: false, pointerId: event.pointerId }
    try { layer.setPointerCapture(event.pointerId) } catch { /* 合成事件没有活动指针 */ }
  })
  layer.addEventListener('pointermove', (event) => {
    if (!cropDrag || event.pointerId !== cropDrag.pointerId) return
    const now = point(event, cropDrag.rect)
    if (!cropDrag.moved) {
      // 超过 5px 才算拖:没超过就是点击,交给 click 去播放/暂停
      if (Math.abs(now.x - cropDrag.start.x) < 5 && Math.abs(now.y - cropDrag.start.y) < 5) return
      cropDrag.moved = true
      pauseForCrop()
      cropDrag.box = document.createElement('div')
      cropDrag.box.className = 'crop-box'
      layer.append(cropDrag.box)
    }
    const left = Math.min(cropDrag.start.x, now.x)
    const top = Math.min(cropDrag.start.y, now.y)
    const width = Math.abs(now.x - cropDrag.start.x)
    const height = Math.abs(now.y - cropDrag.start.y)
    cropDrag.last = { left, top, width, height }
    cropDrag.box.style.cssText = `left:${left}px;top:${top}px;width:${width}px;height:${height}px`
  })
  layer.addEventListener('pointerup', (event) => {
    if (!cropDrag || event.pointerId !== cropDrag.pointerId) return
    const drag = cropDrag
    cropDrag = null
    drag.box?.remove()
    // 只是点了一下:返修态下这就是"要这一帧",顺手把意见框叫出来,别让它变成播放/暂停
    if (!drag.moved) {
      cropJustDone = true
      setTimeout(() => { cropJustDone = false }, 0)
      addFrameTarget()
      return
    }
    cropJustDone = true
    setTimeout(() => { cropJustDone = false }, 0)
    if (!drag.last || drag.last.width < 12 || drag.last.height < 12) return toast('Box is too small — drag a larger area')
    const { left, top, width, height } = drag.last
    const t = round1(clock.t)
    const shot = shotAt(t)
    addTarget({
      kind: 'region',
      t,
      shot: shot?.shot || shot?.id,
      clipId: shot?.id,
      x: +(left / drag.rect.width).toFixed(3),
      y: +(top / drag.rect.height).toFixed(3),
      w: +(width / drag.rect.width).toFixed(3),
      h: +(height / drag.rect.height).toFixed(3),
    })
  })
  layer.addEventListener('pointercancel', cancelCropDrag)
}

function renderCropMarks() {
  const layer = $('cropLayer')
  if (!layer) return
  for (const node of layer.querySelectorAll('.crop-mark')) node.remove()
  for (const target of S.targets) {
    if (target.kind !== 'region') continue
    const mark = document.createElement('div')
    mark.className = 'crop-mark'
    mark.style.cssText = `left:${target.x * 100}%;top:${target.y * 100}%;width:${target.w * 100}%;height:${target.h * 100}%`
    mark.dataset.tkey = targetKey(target)
    mark.innerHTML = `<span>t${fmtT(target.t)} · Region</span>`
    layer.append(mark)
  }
}

/** 选当前帧:点画面上的某一帧,或按 F。画面先停下,选的就是眼前这一帧 */
/** 把某一刻标成返修位置:刻度上点哪就是哪一刻,画面上的"这一帧"传当前播放头 */
function addFrameAt(time) {
  if (makingNow()) return toast('A round is still working; wait for it to stop before marking rework spots')
  if (!allClips().length) return toast('No picture to mark yet')
  pauseForCrop()
  const t = round1(time)
  const shot = shotAt(t)
  const frame = { kind: 'frame', t, shot: shot?.shot || shot?.id, clipId: shot?.id }
  if (S.targets.some((entry) => targetKey(entry) === targetKey(frame))) return toast('That frame is already in the rework references')
  addTarget(frame)
  seek(t)
}

/** 画面上的"就要这一帧":位置取当前播放头 */
function addFrameTarget() {
  if (makingNow()) return toast('A round is still working; wait for it to stop before marking rework spots')
  if (!(clock.total > 0) || !allClips().length) return toast('No picture to mark yet')
  if (!S.markMode) setMarkMode(true)
  addFrameAt(clock.t)
}

/** 当前该显示什么:概览、成片,或没有成片时按剪辑单实时预览 */
function screenMode() {
  const hasOut = Boolean(S.state?.out)
  if (S.view === 'script') return 'script'
  if (S.view === 'look') return 'look'
  if (S.view === 'overview') return 'overview'
  if (S.view === 'preview') return 'preview'
  if (S.view === 'film' && hasOut) return 'film'
  return hasOut ? 'film' : 'preview'
}

function setView(view) {
  // 概览会藏起画面,但不该让隐藏的视频继续出声;文案/确认页同理
  if (view === 'overview' || view === 'script' || view === 'look') pausePlayback()
  S.view = view
  if (view !== 'script') {
    S.docFloat = null
    S.docEditField = null
    stopDocPlay()
  }
  updateScreen()
  // 浮层跟着视图走:概览页不摆制作进度,切回来要重新摆上
  renderOverlay()
}

/** 顶栏那一行的视图切换:当前看的是哪一块 */
function renderViewSeg() {
  const mode = screenMode()
  const script = S.state?.script
  const look = S.state?.look ?? null
  const pause = S.streaming ? S.livePause : S.state?.pending
  const pendingLook = pendingLookOf(pause)
  // 画面驱动:有拍之后顶栏只留「关键帧」,分镜表从关键帧页的「改分镜」进(两个页签同时摆着不知道该改哪个)
  const hasBeats = Boolean(script?.exists && (script.beats?.length ?? 0) > 0)
  $('viewScript').textContent = script?.mode === 'visual' ? 'Storyboard' : 'Script'
  $('viewScript').hidden = script?.mode === 'visual' && hasBeats
  $('viewScript').classList.toggle('on', mode === 'script')
  $('viewFilm').classList.toggle('on', mode === 'film')
  $('viewPreview').classList.toggle('on', mode === 'preview')
  $('viewOverview').classList.toggle('on', mode === 'overview')
  const review = $('viewReview')
  if (review) {
    review.hidden = !(script?.exists && (script.beats?.length ?? 0) > 0)
    review.classList.toggle('on', mode === 'look')
    review.classList.toggle('attn', Boolean(pendingLook) || Boolean(script?.exists && look && (!look.approved || look.stale)))
  }
  $('viewFilm').disabled = !S.state?.out
  $('viewPreview').disabled = allClips().length === 0
}

let video = null
let preview = null

function updateScreen() {
  const st = S.state
  // 刚点开另一部片子、状态还没读回来:先摆一个「正在打开」,别把「空片子」的起手页闪出来
  if (!st) {
    $('plans').hidden = true
    $('start').hidden = true
    $('screen').hidden = true
    $('overview').hidden = true
    $('scriptView').hidden = true
    $('lookView').hidden = true
    $('timeline').hidden = true
    $('overlay').hidden = true
    renderDocFloat()
    $('stageLoadingText').textContent = 'Opening the film…'
    $('stageLoading').hidden = false
    return
  }
  $('stageLoading').hidden = true
  const pause = S.streaming ? S.livePause : st?.pending
  // 提案/已选决定:主区整块换成版本页,画面与时间线都让开
  const pending = pause && (pause.plans?.length || pause.styles?.length) ? pause : null
  // 等你拍板的确认态:底部时间线也一并让开,免得盖住或摆着不可操作
  const approval = pause?.kind === 'approval' ? pause : null
  const clips = allClips()
  const noMedia = !st?.out && clips.length === 0
  const hasDoc = Boolean(st?.script?.exists)
  const empty = noMedia && !hasDoc
  // 执行文档写出了但还没有画面:默认落在文案/分镜页
  if (S.view === 'look' && !hasDoc) S.view = null
  const visualBeats = st?.script?.mode === 'visual' && (st?.script?.beats?.length ?? 0) > 0
  if (noMedia && hasDoc && (!S.view || S.view === 'film' || S.view === 'preview')) S.view = visualBeats ? 'look' : 'script'
  renderViewSeg()
  const decision = st.decision ?? null
  // 还没剪辑时,主区停在已选的风格/结构上;有静帧就带在下面。用户主动看文案/概览/确认页时让开
  const decided = empty && !pending && decision && S.view !== 'script' && S.view !== 'overview' && S.view !== 'look'
    ? decision.structure ? { decided: true, plan: decision.structure, style: decision.style }
      : decision.style ? { decided: true, style: decision.style }
        : null
    : null
  const view = pending ?? decided
  const docView = !view && S.view === 'script'
  const lookView = !view && S.view === 'look' && hasDoc
  if (!docView) stopDocPlay()
  $('plans').hidden = !view
  // 概览、文案页与确认页是整页文档:时间线让位,免得把内容挤成一条;确认态下时间线也不摆
  $('timeline').hidden = Boolean(view) || empty || S.view === 'overview' || S.view === 'script' || lookView || Boolean(approval)
  $('start').hidden = !empty || Boolean(view) || docView || lookView
  // 有产物之后舞台就不是这张纸了:别把制作中的类留在隐藏的起手页上
  if (!empty) $('start').classList.remove('canvas', 'away')
  $('screen').hidden = empty || Boolean(view) || S.view === 'overview' || S.view === 'script' || lookView
  $('overview').hidden = empty || Boolean(view) || S.view !== 'overview' || docView || lookView
  $('scriptView').hidden = !docView
  $('lookView').hidden = !lookView
  renderDocFloat()
  if (view) {
    pausePlayback()
    stopMakeClock()
    return renderDecisionView(view)
  }
  if (empty) {
    if (docView) {
      pausePlayback()
      stopMakeClock()
      renderScript()
      updateTransport()
      return
    }
    renderStart()
    updateTransport()
    return
  }
  if (lookView) {
    pausePlayback()
    stopMakeClock()
    renderLook()
    updateTransport()
    return
  }
  stopMakeClock()
  renderOverview()
  if (docView) {
    pausePlayback()
    renderScript()
    updateTransport()
    return
  }
  if (S.view === 'overview') {
    updateTransport()
    return
  }
  const media = $('media')
  const mode = screenMode()
  media.replaceChildren()
  video = null
  preview = null
  clock.total = 0
  clock.t = 0
  setPlaying(false)
  if (mode === 'film') {
    video = document.createElement('video')
    video.src = st.out.url
    if (st.posterUrl) video.poster = st.posterUrl
    video.playsInline = true
    video.volume = 0.8
    video.ontimeupdate = () => setTime(video.currentTime, video.duration || clock.total)
    video.onloadedmetadata = () => (clock.total = video.duration)
    video.onplay = () => setPlaying(true)
    video.onpause = () => setPlaying(false)
    video.onended = () => setPlaying(false)
    media.append(video)
  } else {
    preview = document.createElement('iframe')
    preview.src = `/preview.html?workspace=${encodeURIComponent(S.workspace)}&film=${encodeURIComponent(S.film)}`
    preview.allow = 'autoplay'
    media.append(preview)
    clock.total = filmTotal()
  }
  updateTransport()
}

function setTime(t, total) {
  clock.t = t
  if (total) clock.total = total
  updateTransport()
  const head = $('tlbody')?.querySelector('.playhead')
  if (head && clock.total) head.style.left = pct(t / clock.total)
  if (clock.playing && S.zoom !== 100) followPlayhead()
}

function updateTransport() {
  $('timeText').textContent = `${fmt(clock.t)} / ${fmt(clock.total)}`
  const ratio = clock.total ? clock.t / clock.total : 0
  $('scrubFill').style.width = pct(ratio)
  $('scrubHead').style.left = pct(ratio)
}

let chromeTimer = null
/** 播放时把控件让开:一动鼠标就回来,停住 1.8 秒再淡出 */
function showChrome() {
  clearTimeout(chromeTimer)
  chromeTimer = null
  $('screen').classList.remove('watching')
}
function scheduleChromeHide() {
  showChrome()
  if (!clock.playing) return
  chromeTimer = setTimeout(() => {
    if (!clock.playing) return
    // 指针还在控制条上就先不走:淡出了也点不到;移开时 pointerleave 会重新计时
    if ($('transport')?.matches(':hover')) return
    $('screen').classList.add('watching')
  }, 1800)
}
function setPlaying(playing) {
  clock.playing = playing
  $('playBig').style.display = playing ? 'none' : ''
  $('playBtn').innerHTML = ic(playing ? 'i-pause' : 'i-play', 'ic ic-fill')
  if (playing) scheduleChromeHide()
  else showChrome()
}

/** 离开这一层时把声音和画面都停下来,别让隐藏的播放器继续响 */
function pausePlayback() {
  if (video && !video.paused) video.pause()
  if (preview && clock.playing) preview.contentWindow.postMessage({ type: 'pause' }, '*')
  if (clock.playing) setPlaying(false)
}

function togglePlay() {
  if (video) video.paused ? void video.play().catch(() => toast('Playback was blocked by the browser — click again')) : video.pause()
  else if (preview) {
    const playing = !clock.playing
    preview.contentWindow.postMessage({ type: playing ? 'play' : 'pause' }, '*')
    setPlaying(playing)
  }
}

let muted = false
function toggleMute() {
  muted = !muted
  if (video) video.muted = muted
  if (preview) preview.contentWindow.postMessage({ type: 'mute', muted }, '*')
  $('muteBtn').innerHTML = ic(muted ? 'i-mute' : 'i-vol', 'ic')
  $('muteBtn').title = muted ? 'Unmute' : 'Mute'
}

function seek(t) {
  const safe = Math.max(0, Math.min(t, clock.total || 0))
  if (video) video.currentTime = safe
  else if (preview) preview.contentWindow.postMessage({ type: 'seek', t: safe }, '*')
  setTime(safe)
  if (S.zoom !== 100) followPlayhead()
}

// 实时预览页回报进度
window.addEventListener('message', (event) => {
  if (event.source !== preview?.contentWindow || event.data?.type !== 'time') return
  setTime(event.data.t, event.data.total)
})

// ───────── 灯箱 ─────────
function lightbox(url) {
  $('lightboxImg').src = url
  $('lightbox').classList.add('on')
}
$('lightbox').onclick = () => $('lightbox').classList.remove('on')
/** 正在打字的地方不抢按键 */
const isTyping = (event) => {
  const node = event.target
  return node instanceof HTMLElement && (node.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName))
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (cropDrag) return cancelCropDrag()
    // 意见框里按 Esc 是跳过这一处:别顺手把返修态也退了
    if (noteAsk) return
    // 说明卡开着:先收它,别一下退掉整个返修态
    if (S.markTip) return openMarkTip(false)
    $('lightbox').classList.remove('on')
    $('modal').classList.remove('on')
    if (S.docPreambleOpen) {
      S.docPreambleOpen = false
      syncPreamblePop()
      return
    }
    if (S.docFloat) {
      S.docFloat = null
      renderDocFloat()
      return
    }
    if (S.docNoteFocus) {
      S.docNoteFocus = null
      syncDocNoteFocus()
      return
    }
    if (S.docEditField && !isTyping(event)) {
      exitDocEdit()
      return
    }
    closeUndoAsk()
    // 返修态排在最后:Esc 一路退到底
    if (S.markMode) setMarkMode(false)
    return
  }
  if (isTyping(event)) return
  // 输入框外按 Ctrl/Cmd+Z:撤销最后加的一处返修位置
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && /^z$/i.test(event.key)) {
    if (S.targets.length === 0) return
    event.preventDefault()
    return undoLastTarget()
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return
  // M 开/关返修态;F 钉当前帧——都是明确的意图,不会和正常看片冲突
  if (event.key === 'm' || event.key === 'M') {
    event.preventDefault()
    setMarkMode(!S.markMode)
  } else if (event.key === 'f' || event.key === 'F') {
    event.preventDefault()
    addFrameTarget()
  }
})

let stillIndex = 0
function openStills() {
  // 海报单独一个入口;静帧这里只轮播镜头关键帧
  const stills = (S.state?.stills ?? []).filter((ref) => !/^poster\./i.test(ref))
  if (stills.length === 0) return toast('No stills yet — ask the agent to render a few keyframes first')
  lightbox(fileUrl(stills[stillIndex % stills.length]))
  stillIndex++
}

// ───────── 时间线:拖选时间段、点镜头、定位播放 ─────────
const SPAN = (clip, total) => (clip.start === null || clip.end === null ? total - clip.at : (clip.end - clip.start) / (clip.speed ?? 1))
/** 没写起止(#t=)的片段:按整段素材播,时长要量素材才知道 */
const isOpenClip = (clip) => clip.start === null || clip.end === null
/**
 * 成片时长。服务端只要有一个片段没写起止(#t=)就算不出总长(seconds 为 null),
 * 时间线不能因此整块不画:退回到"时长已知的片段能撑到哪一秒"。
 */
const filmTotal = () => S.state?.seconds ?? S.state?.knownSeconds ?? 0
const clipName = (clip) => (clip.kind === 'audio' ? (clip.shot ? `Narration · Shot ${clip.shot}` : clip.id) : clip.shot ? `Shot ${clip.shot}` : clip.id)

/** 轨道:画面、旁白、字幕(旁白的 vtt)、配乐与音效;简略模式只留画面;没有内容的轨道不占高度 */
function lanes() {
  const clips = allClips()
  const rows = [{ id: 'video', label: 'Visual', icon: 'i-film', items: clips.filter((clip) => clip.kind !== 'audio') }]
  if (S.tlMode === 'full') {
    rows.push({ id: 'voice', label: 'Voice', icon: 'i-mic', items: clips.filter((clip) => clip.kind === 'audio' && clip.shot) })
    const cues = S.state?.cues ?? []
    if (cues.length > 0) rows.push({ id: 'cue', label: 'Captions', icon: 'i-tt', items: cues.map((cue, index) => ({ id: `cue-${index}`, kind: 'cue', ...cue })) })
    rows.push({ id: 'sound', label: 'Music', title: 'Music & SFX', icon: 'i-note', items: clips.filter((clip) => clip.kind === 'audio' && !clip.shot) })
  }
  return rows.filter((row) => row.items.length > 0)
}

/** 刻度间隔从"整齐的秒数"里挑,保证每个标签之间至少约 72px;长片自动过渡到分钟 */
const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600]
function tickStep(total, zoom, width) {
  const canvas = Math.max(240, width) * zoom
  return TICK_STEPS.find((step) => (canvas * step) / total >= 72) ?? TICK_STEPS[TICK_STEPS.length - 1]
}
function tickLabel(t, long = false) {
  if (!long && t < 60) return `${Math.round(t * 10) / 10}s`
  const hours = Math.floor(t / 3600)
  const minutes = Math.floor((t % 3600) / 60)
  const seconds = Math.round(t % 60)
  const mmss = `${minutes}:${String(seconds).padStart(2, '0')}`
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}` : mmss
}

/** 画面轨的高度(与样式里的 .lane-video 一致):胶片条每格按它和成片宽高比算宽度 */
const LANE_VIDEO_HEIGHT = 46
/** 一格胶片最窄也要能看清画面:再窄就不铺了 */
const MIN_TILE_PX = 32
/** 成片宽高比:胶片条每格按它保持画面比例,不裁切 */
const filmAspect = () => {
  const film = S.state?.film
  return film?.width && film?.height ? film.width / film.height : 16 / 9
}
/**
 * 一块画面铺几格胶片:每格按成片宽高比占满轨道高度,块越宽帧越多;
 * 块只够一格时就铺两格小图(不裁切,按比例缩小),再窄才退回一格。封顶 12 格,免得一次请求几十张缩略图。
 */
function frameCount(length, total, canvasPx) {
  const framePx = Math.max(MIN_TILE_PX, Math.round(LANE_VIDEO_HEIGHT * filmAspect()))
  const blockPx = (length / total) * canvasPx
  const ideal = Math.max(1, Math.min(12, Math.round(blockPx / framePx)))
  return ideal < 2 && blockPx >= MIN_TILE_PX * 2 ? 2 : ideal
}

/**
 * 缩略图第一次要的时候可能还没有:服务端立刻回 202、后台生成,不占着连接等。
 * 这里隔一会儿再要一次;连着几次都要不到(比如素材真没了)才把这张图拿掉。
 */
function retryThumb(img) {
  const tries = Number(img.dataset.retry ?? '0')
  if (tries >= 8) return img.remove()
  img.dataset.retry = String(tries + 1)
  setTimeout(() => {
    if (!img.isConnected) return
    const url = new URL(img.src, location.origin)
    url.searchParams.set('retry', String(tries + 1))
    img.src = url.pathname + url.search
  }, 700 + tries * 500)
}

function clipNode(item, total, canvasPx = 0) {
  const node = document.createElement('div')
  const open = item.kind !== 'cue' && isOpenClip(item)
  const length = item.kind === 'cue' ? item.until - item.at : SPAN(item, total)
  const kind = item.kind === 'cue' ? 'cue' : item.kind === 'audio' ? (item.shot ? 'voice' : item.id === 'music' || length > 2 ? 'music' : 'sfx') : 'shot'
  const picked = S.targets.some((target) => target.kind === 'shot' && target.clipId === item.id)
  node.className = `clip clip-${kind}${picked ? ' tgt' : ''}${open ? ' open' : ''}`
  node.style.left = pct(item.at / total)
  node.style.width = pct(Math.max(length / total, 0.004))
  node.style.setProperty('--w', pct(Math.max(length / total, 0.004)))
  node.dataset.id = item.id
  // 进了返修位置的镜头挂上 key:意见框靠它找到这一镜在哪
  if (picked) node.dataset.tkey = `shot:${item.id}`
  if (item.kind === 'cue') {
    // 太窄的字幕条放不下字,只留一条颜色和提示,免得出现被切碎的单字
    if (length / total >= 0.035) node.textContent = item.text
    node.title = `${item.text}\n${S.markMode ? 'Click to add this span to the rework references' : 'Click to locate; press M to enter fix mode first'}`
  } else {
    const issues = issuesOf(item.id)
    if (issues.length) node.classList.add('err')
    // 画面与旁白都用镜头号做小标签,上下两行能直接对上;配乐与音效靠轨道名和颜色区分
    const tag = item.shot || (item.kind === 'audio' ? '' : item.id)
    // 画面:一块里按时间均匀取几帧铺成胶片条,每格取这一格中间那一刻;声音仍是一整条波形。
    // 没写起止的片段量不出素材多长,服务端只能给开头那一帧,所以它不铺多帧
    const frames = kind === 'shot' && !open ? frameCount(length, total, canvasPx) : 1
    const tile = (index) => `<img src="${thumbUrl(item.id, frames > 1 ? (index + 0.5) / frames : undefined)}" alt="" loading="lazy" data-retry="0" onerror="retryThumb(this)">`
    const visual = kind === 'shot'
      ? `<span class="strip" style="--n:${frames};--ar:${filmAspect().toFixed(4)}">${Array.from({ length: frames }, (_, index) => tile(index)).join('')}</span>`
      : tile(0)
    node.innerHTML = `${visual}${tag ? `<span class="tag">${esc(tag)}</span>` : ''}${item.overrides?.length ? `<span class="hand" title="Hand-edited">${ic('i-pen', 'ic')}</span>` : ''}${issues.length ? `<span class="note">${esc(issues[0].message.slice(0, 24))}</span>` : ''}`
    const act = S.markMode
      ? (item.kind === 'audio' ? '\nClick to add this time span to rework' : '\nClick to toggle this shot in rework')
      : '\nClick to seek; press M to enter fix mode'
    node.title = `${clipName(item)}\n${item.src}${open ? '\nNo start/end (#t=): plays full source until measured' : ''}${act}${issues.length ? `\n${issues.map((issue) => issue.message).join('\n')}` : ''}`
  }
  node.onclick = (event) => {
    event.stopPropagation()
    selectClip(item, total)
  }
  return node
}

function renderTimeline() {
  const st = S.state
  const total = filmTotal()
  const rows = lanes()
  const hasFilm = allClips().length > 0
  const body = $('tlbody')
  // 还有片段没写起止:时间线照画(用已知部分),但说清楚时长是估的,并给一键补全
  const open = st?.diagnostics?.openClips ?? []
  const warn = $('tlWarn')
  if (warn) {
    warn.hidden = !(hasFilm && open.length > 0)
    if (open.length > 0) $('tlWarnText').textContent = `${open.length} ${open.length === 1 ? 'clip has' : 'clips have'} no start/end (#t=); total length is estimated from known clips: ${open.slice(0, 4).join(', ')}${open.length > 4 ? '…' : ''}`
  }
  $('zoom').disabled = !hasFilm || !(total > 0)
  $('zoom').style.setProperty('--z', pct((S.zoom - 100) / 300))
  $('zoomVal').textContent = `${S.zoom}%`
  const keepScroll = $('tlscroll')?.scrollLeft ?? 0
  body.replaceChildren()
  // 刚点开另一部片子、状态还没读回来:时间线先空着
  if (!st) return
  if (!hasFilm || !(total > 0)) {
    // 有成片却画不出轨道:把自查需要的事实列出来,别让人以为片子还没做
    const d = st?.diagnostics
    if (st?.out) {
      const facts = [
        `Rendered file <code>${esc(d?.out ?? st.out.name)}</code>`,
        `Cut file film.html ${d?.filmHtml ? 'present' : '<b>missing</b>'}`,
        `${d?.clips ?? 0} clips`,
        `${d?.issues ?? 0} validation issues`,
      ].filter(Boolean)
      // 剪辑单读到了、片段也在,却画不出来:是时长算不出来,不是"读不到剪辑单"
      const why = !d || d.filmHtml === false
        ? 'Ask the agent to re-assemble the cut (put_film), or click “Re-render” in the chat bar to render from the current cut.'
        : d.clips === 0
          ? 'There are no clips in the cut: ask the agent to assemble it (put_film).'
          : `The cut loaded, but all ${d.clips} clips are missing start/end ranges (#t=) so duration cannot be calculated: ask the agent to fill in clip ranges, or click “Re-render”.`
      body.innerHTML = `<div class="tl-empty"><b>Film exists, but timeline cannot be drawn</b><br>${facts.join(' · ')}<br>${why}</div>`
    } else {
      body.innerHTML = '<div class="tl-empty">No cut yet. Once the agent arranges it, shots, narration, captions, and music will appear here;<br>press <kbd>M</kbd> for fix mode to drag a range, pick a shot, or draw a box on the picture.</div>'
    }
    return
  }
  const zoom = S.zoom / 100
  // 按可见宽度和缩放一起算刻度间隔:放大时变密,长片自动按分钟标
  const bodyStyle = getComputedStyle(body)
  // 左列轨道名宽度取 CSS 变量,改样式时不用两边同步
  const gutterWidth = parseFloat(bodyStyle.getPropertyValue('--tl-gutter')) || 28
  const visible = Math.max(240, body.clientWidth - gutterWidth - parseFloat(bodyStyle.paddingLeft) - parseFloat(bodyStyle.paddingRight))
  const step = tickStep(total, zoom, visible)
  const long = total >= 60
  // 刻度:主线每 step 一格,中间补一根短刻度;首尾标签各自贴边,不会被容器裁掉
  const marks = []
  const gridLines = []
  for (let index = 0; index * step <= total + 1e-6; index++) {
    const t = index * step
    const ratio = t / total
    const edge = ratio < 0.03 ? ' first' : ratio > 0.97 ? ' last' : ''
    marks.push(`<span class="tick${edge}" style="left:${pct(ratio)}"><b>${tickLabel(t, long)}</b></span>`)
    if (ratio > 0 && ratio < 1) gridLines.push(`<i style="left:${pct(ratio)}"></i>`)
    const half = t + step / 2
    if (half <= total - 0.001) {
      marks.push(`<span class="tick minor" style="left:${pct(half / total)}"></span>`)
      gridLines.push(`<i class="minor" style="left:${pct(half / total)}"></i>`)
    }
  }

  // 左列固定轨道名,右侧一条滚动容器装刻度与所有轨道:一条播放头贯穿,横向滚动也只滚一处
  const gutter = document.createElement('div')
  gutter.className = 'tl-gutter'
  gutter.innerHTML = '<div class="gutter-ruler"></div>'
  const scroll = document.createElement('div')
  scroll.className = 'tl-scroll'
  scroll.id = 'tlscroll'
  const canvas = document.createElement('div')
  canvas.className = 'tl-canvas'
  canvas.style.width = `${zoom * 100}%`
  const ruler = document.createElement('div')
  ruler.className = 'ruler'
  ruler.innerHTML = marks.join('')
  canvas.append(ruler)

  // 拍点刻度:配乐量出稳定节拍时才画(check_film(aspect="beats") 的结果,已换算到成片时间轴);太密就抽稀,免得糊成一片
  const beats = S.state?.beats
  if (beats?.at?.length) {
    const pxPerSecond = (visible * zoom) / Math.max(total, 1e-6)
    const minGap = 6 / Math.max(pxPerSecond, 1e-6)
    let last = -Infinity
    const beatMarks = []
    for (const at of beats.at) {
      if (at - last < minGap) continue
      last = at
      beatMarks.push(`<span class="beat" style="left:${pct(at / total)}"></span>`)
    }
    ruler.insertAdjacentHTML('beforeend', beatMarks.join(''))
    ruler.title = `${beats.bpm} BPM (confidence ${beats.confidence}): beats are estimated — render a short sample to verify sync`
    const label = gutter.querySelector('.gutter-ruler')
    if (label) label.innerHTML = `<span class="bpm" title="${esc(beats.note)}">${Math.round(beats.bpm)}</span>`
  }

  for (const lane of rows) {
    const head = document.createElement('div')
    head.className = `thead thead-${lane.id}`
    const name = lane.title ?? lane.label
    head.dataset.tip = name
    head.setAttribute('role', 'img')
    head.setAttribute('aria-label', name)
    head.innerHTML = ic(lane.icon, 'ic')
    gutter.append(head)

    const track = document.createElement('div')
    track.className = `lane lane-${lane.id}${lane.id === 'voice' || lane.id === 'sound' ? ' under' : ''}`
    const grid = document.createElement('div')
    grid.className = 'lane-grid'
    grid.innerHTML = gridLines.join('')
    track.append(grid)
    for (const item of lane.items) track.append(clipNode(item, total, visible * zoom))
    canvas.append(track)
  }

  // 返修位置落点:时间段画一条淡色带,单帧/画面框画一条虚线
  for (const target of S.targets) {
    if (target.kind === 'shot') continue
    if (target.kind === 'range') {
      const band = document.createElement('div')
      band.className = 'tl-target'
      band.style.left = pct(Math.min(target.from, target.to) / total)
      band.style.width = pct(Math.max(Math.abs(target.to - target.from), 0.004) / total)
      band.title = targetLabel(target)
      band.dataset.tkey = targetKey(target)
      canvas.append(band)
    } else {
      const mark = document.createElement('div')
      mark.className = 'tl-frame'
      mark.style.left = pct(target.t / total)
      mark.title = `${targetLabel(target)}${target.kind === 'region' ? ' · Region' : ''}`
      mark.dataset.tkey = targetKey(target)
      canvas.append(mark)
    }
  }

  // 在空白处拖动选时间段;轻点仍然只是定位。触屏留给原生横向滚动
  let drag = null
  const timeAt = (event) => {
    const rect = canvas.getBoundingClientRect()
    return Math.max(0, Math.min(total, ((event.clientX - rect.left) / rect.width) * total))
  }
  const endDrag = () => {
    drag?.ghost?.remove()
    drag = null
  }
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.pointerType === 'touch' || event.target.closest('.clip')) return
    const at = timeAt(event)
    // 记下是不是按在刻度上:返修态下点刻度就是要那一帧
    drag = { at, from: at, to: at, moved: false, ghost: null, pointerId: event.pointerId, ruler: Boolean(event.target.closest('.ruler')) }
    try { canvas.setPointerCapture(event.pointerId) } catch { /* 合成事件没有活动指针 */ }
  })
  canvas.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return
    // 没开返修态:拖动只是定位,不给选区
    if (!S.markMode) return
    const at = timeAt(event)
    if (!drag.moved) {
      const rect = canvas.getBoundingClientRect()
      drag.moved = Math.abs(at - drag.at) / total * rect.width > 3
      if (!drag.moved) return
    }
    drag.from = Math.min(drag.at, at)
    drag.to = Math.max(drag.at, at)
    if (!drag.ghost) {
      drag.ghost = document.createElement('div')
      drag.ghost.className = 'tl-target drag'
      canvas.append(drag.ghost)
    }
    drag.ghost.style.left = pct(drag.from / total)
    drag.ghost.style.width = pct((drag.to - drag.from) / total)
  })
  canvas.addEventListener('pointerup', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return
    const current = drag
    endDrag()
    // 返修态下点刻度:点哪一刻就标哪一帧,顺手把意见框叫出来;别处轻点仍然只是定位
    if (!current.moved) return current.ruler && S.markMode ? addFrameAt(current.at) : seek(current.at)
    if (current.to - current.from < 0.15) return seek((current.from + current.to) / 2)
    if (!S.markMode) return seek(current.to)
    addTarget({ kind: 'range', from: round1(current.from), to: round1(current.to) })
  })
  canvas.addEventListener('pointercancel', endDrag)

  const head = document.createElement('span')
  head.className = 'playhead'
  canvas.append(head)
  scroll.append(canvas)
  // 放大后滚轮直接横移时间轴,不用按住 Shift
  scroll.addEventListener('wheel', (event) => {
    if (scroll.scrollWidth <= scroll.clientWidth) return
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
    scroll.scrollLeft += event.deltaY
    event.preventDefault()
  }, { passive: false })
  body.append(gutter, scroll)
  // 太窄的片段放不下镜头号,收起标签只留缩略图/波形(22px 以下才收:镜头号是认镜头的主要线索,能放就放)
  for (const node of body.querySelectorAll('.clip')) if (node.clientWidth < 22) node.classList.add('narrow')
  scroll.scrollLeft = keepScroll
  setTime(clock.t, total || clock.total)
}

/** 让播放头留在视野里(放大后) */
function followPlayhead() {
  const scroll = $('tlscroll')
  if (!scroll || S.zoom === 100) return
  const ratio = clock.total ? clock.t / clock.total : 0
  const left = ratio * scroll.scrollWidth
  if (left < scroll.scrollLeft + 40 || left > scroll.scrollLeft + scroll.clientWidth - 40) {
    scroll.scrollLeft = Math.max(0, left - scroll.clientWidth / 2)
  }
}

// ───────── 返修位置:时间段 / 镜头 / 单帧 / 画面框 ─────────
const round1 = (n) => Math.round(n * 10) / 10
const fmtT = (t) => `${round1(t)}`
const targetKey = (target) => {
  if (target.kind === 'shot') return `shot:${target.clipId}`
  if (target.kind === 'range') return `range:${round1(target.from)}-${round1(target.to)}`
  if (target.kind === 'frame') return `frame:${round1(target.t)}`
  return `region:${round1(target.t)}:${target.x}:${target.y}:${target.w}:${target.h}`
}
function targetLabel(target) {
  if (target.kind === 'shot') return `Shot ${target.shot || target.clipId}`
  if (target.kind === 'range') return `t${fmtT(target.from)}–t${fmtT(target.to)}`
  return `t${fmtT(target.t)}`
}
const targetIcon = (target) => target.kind === 'shot' ? 'i-film' : target.kind === 'range' ? 'i-range' : target.kind === 'frame' ? 'i-frame' : 'i-crop'
function targetSub(target) {
  if (target.kind === 'shot') return `t${fmtT(target.from)}–t${fmtT(target.to)}`
  return target.kind === 'region' ? 'Region' : ''
}
/** 发给 agent 的位置描述:坐标按画面比例,方便它定位到具体像素 */
function targetLine(target) {
  const where = target.shot ? ` (shot ${target.shot})` : ''
  let line
  if (target.kind === 'range') line = `- Range t${fmtT(target.from)}–t${fmtT(target.to)}`
  else if (target.kind === 'shot') line = `- Shot ${target.shot || target.clipId}: t${fmtT(target.from)}–t${fmtT(target.to)}`
  else if (target.kind === 'frame') line = `- Frame t${fmtT(target.t)}${where}`
  else {
    const px = (value) => Math.round(value * 100)
    line = `- Frame t${fmtT(target.t)}${where} region: left ${px(target.x)}%, top ${px(target.y)}%, width ${px(target.w)}%, height ${px(target.h)}% (relative to frame)`
  }
  // 这一处自己写的意见跟着位置一起发过去,agent 不用猜
  return target.note ? `${line}\n  Note: ${target.note}` : line
}
function messageWithTargets(text) {
  if (S.targets.length === 0) return text
  return `${text}\n\n[Targeted rework · ${S.targets.length} ${S.targets.length === 1 ? 'spot' : 'spots'}]\n${S.targets.map(targetLine).join('\n')}`
}

/** 正在问意见的输入框:再开一个之前先把它收下,免得已经敲的字白写 */
let noteAsk = null
/** 选中一处之后立刻问这一处要改成什么:贴着刚选的地方出现,回车写进这一处,Esc 跳过;已经写过的可以改写或清空 */
function askTargetNote(target) {
  noteAsk?.(true)
  const key = targetKey(target)
  const box = document.createElement('div')
  box.className = 'note-ask'
  box.innerHTML = `<b>${esc(targetLabel(target))}${targetSub(target) ? ` · ${esc(targetSub(target))}` : ''}</b><input type="text" placeholder="What should change here? Enter to save · Esc to skip" aria-label="Revision note for this spot">`
  document.body.append(box)
  const input = box.querySelector('input')
  input.value = target.note ?? ''
  let closed = false
  /** 贴着这一处在时间线或画面上的落点放:上面放不下就放下面;落点没了(那一镜被剪掉)才退回屏幕中下方 */
  const place = () => {
    const size = box.getBoundingClientRect()
    const pad = 12
    const gap = 10
    const anchor = document.querySelector(`[data-tkey="${key}"]`)
    if (!anchor) {
      box.style.left = `${Math.round((window.innerWidth - size.width) / 2)}px`
      box.style.top = `${Math.round(window.innerHeight - size.height - 96)}px`
      return
    }
    const rect = anchor.getBoundingClientRect()
    // 落点所在的面板:时间线或画面。意见框不离开这个面板,免得盖住左栏和右边的对话
    const area = (anchor.closest('.timeline, .screen') ?? document.documentElement).getBoundingClientRect()
    let top = rect.top - size.height - gap
    if (top < area.top + pad) top = rect.bottom + gap
    top = Math.max(area.top + pad, Math.min(area.bottom - size.height - pad, top))
    const left = Math.max(area.left + pad, Math.min(area.right - size.width - pad, rect.left + rect.width / 2 - size.width / 2))
    box.style.left = `${Math.round(left)}px`
    box.style.top = `${Math.round(top)}px`
  }
  // 时间线滚动、窗口变化时跟着走:落点换了位置,意见框不能留在原地
  const follow = () => { if (!closed) place() }
  const followOptions = { capture: true, passive: true }
  document.addEventListener('scroll', follow, followOptions)
  window.addEventListener('resize', follow)
  const close = (save) => {
    if (closed) return
    closed = true
    if (noteAsk === close) noteAsk = null
    document.removeEventListener('scroll', follow, followOptions)
    window.removeEventListener('resize', follow)
    const text = input.value.trim()
    box.remove()
    if (!save) return
    const before = target.note ?? ''
    if (text === before) return
    if (text) target.note = text
    else delete target.note
    renderComposer()
    renderTimeline()
  }
  noteAsk = close
  input.onkeydown = (event) => {
    if (event.key === 'Enter') { event.preventDefault(); close(true) }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(false) }
  }
  // 点别处也算写完(保留已经敲的字),免得白写
  input.onblur = () => close(true)
  place()
  input.focus()
  input.select()
}

function addTarget(target) {
  const key = targetKey(target)
  if (S.targets.some((item) => targetKey(item) === key)) return toast('That spot is already in rework references')
  S.targets.push(target)
  renderComposer()
  renderTimeline()
  askTargetNote(target)
}
function removeTarget(key) {
  S.targets = S.targets.filter((target) => targetKey(target) !== key)
  renderComposer()
  renderTimeline()
}
function shotTarget(clip, total) {
  return { kind: 'shot', clipId: clip.id, shot: clip.shot || clip.id, from: clip.at, to: clip.at + SPAN(clip, total) }
}
/** 当前这一帧落在哪个画面镜头里,给 agent 一个更稳的定位 */
function shotAt(t) {
  const total = filmTotal()
  return allClips().find((clip) => clip.kind !== 'audio' && clip.at <= t && t < clip.at + SPAN(clip, total))
}

// ───────── 返修态:打开后才能把选中的帧、时间段、镜头、画面框加入返修位置 ─────────
/** 这一轮还在做:agent 正在改页面与剪辑单,现在标的位置几分钟后可能就不存在了 */
const makingNow = () => Boolean(S.streaming || S.state?.busy)

const MARK_TIP_KEY = 'motionshot.markTipSeen'
S.markTipShown = localStorage.getItem(MARK_TIP_KEY) === '1'

/** 工具栏那几句说明是不是被宽度收掉了(收掉了才需要把用法摊开讲) */
function markHintsHidden() {
  const guide = $('markGuide')
  if (!guide || guide.hidden) return true
  return getComputedStyle(guide).display === 'none'
}

/** 「返修怎么用」说明卡:点问号开合;贴着问号浮着,下面放不下就翻到上面 */
function openMarkTip(on) {
  const tip = $('markTip')
  const help = $('markHelp')
  if (!tip || !help) return
  S.markTip = Boolean(on)
  tip.hidden = !S.markTip
  help.setAttribute('aria-expanded', String(S.markTip))
  if (!S.markTip) return
  const r = help.getBoundingClientRect()
  const gap = 8
  const height = tip.offsetHeight
  const width = tip.offsetWidth
  const below = r.bottom + gap
  const top = below + height > window.innerHeight - gap ? Math.max(gap, r.top - gap - height) : below
  // 右边和问号对齐,但别越出窗口
  const left = Math.min(Math.max(gap, r.right - width), window.innerWidth - gap - width)
  tip.style.top = `${Math.round(top)}px`
  tip.style.left = `${Math.round(left)}px`
  tip.style.right = 'auto'
}
window.addEventListener('resize', () => {
  if (S.markTip) openMarkTip(false)
})
$('markHelp').onclick = (event) => {
  event.stopPropagation()
  openMarkTip(!S.markTip)
}
$('markTipClose').onclick = () => openMarkTip(false)
// 它是浮在时间线上的:点别处就收起,别挡着拖选
document.addEventListener('click', (event) => {
  if (!S.markTip) return
  if ($('markTip')?.contains(event.target) || $('markHelp')?.contains(event.target)) return
  openMarkTip(false)
})

/** 返修按钮:模式唯一的开关——没开时低调,选过几处是描边加计数,开着是柔和的强调色(文案"退出返修");引导条只在开着时出现;制作中不让进 */
function renderMarkButton() {
  const button = $('markMode')
  if (!button) return
  const count = S.targets.length
  const making = makingNow()
  button.classList.toggle('on', S.markMode)
  button.classList.toggle('has', count > 0)
  button.setAttribute('aria-pressed', String(S.markMode))
  $('markModeText').textContent = S.markMode ? 'Exit fix mode' : 'Mark for rework'
  // 已经在返修态里时仍然能点(那是退出);没开时制作中直接禁用
  button.disabled = making && !S.markMode
  button.title = making && !S.markMode
    ? 'A round is still working; wait for it to stop before marking rework spots'
    : S.markMode
      ? 'Leave fix mode and go back to watching and playing (shortcut M or Esc)'
      : `Enter fix mode: drag a range, click a shot, pick a frame or drag a box (shortcut M)${count ? `; ${count} picked` : ''}`
  const badge = $('markCount')
  if (badge) {
    badge.hidden = count === 0
    badge.textContent = String(count)
  }
  const guide = $('markGuide')
  if (guide) guide.hidden = !S.markMode
  const help = $('markHelp')
  if (help) help.hidden = !S.markMode
}

function setMarkMode(on) {
  // 制作中不让进:返修位置是"对这一版剪辑单的意见",片子正在被改,标了也会很快过期
  if (on && makingNow()) return toast('A round is still working; wait for it to stop before marking rework spots')
  S.markMode = Boolean(on)
  app.classList.toggle('marking', S.markMode)
  if (!S.markMode) {
    cancelCropDrag()
    // 正在写的意见先收下,别把已经敲的字丢掉
    noteAsk?.(true)
  }
  renderMarkButton()
  renderComposer()
  // 第一次进返修态、而工具栏又放不下那几句说明时,把用法摊开说一次;以后靠问号
  if (!S.markMode) openMarkTip(false)
  else if (!S.markTipShown && markHintsHidden()) {
    S.markTipShown = true
    localStorage.setItem(MARK_TIP_KEY, '1')
    openMarkTip(true)
  }
}
$('markMode').onclick = () => setMarkMode(!S.markMode)

/** 撤销最后加的一处:连它的意见一起拿掉 */
function undoLastTarget() {
  if (S.targets.length === 0) return
  noteAsk?.(true)
  const last = S.targets.pop()
  renderComposer()
  renderTimeline()
  toast(`Removed ${targetLabel(last)}`)
}

/** 一键补全:没写起止的片段按素材时长补上并落盘,成片时长从此是确切值 */
$('tlFix').onclick = async () => {
  try {
    const result = await api(`/api/workspaces/${S.workspace}/films/${S.film}/fix-clips`, {})
    S.state = result.state
    renderAll()
    toast(result.filled.length > 0 ? `Filled start/end ranges for ${result.filled.length} ${result.filled.length === 1 ? 'clip' : 'clips'}` : 'No clips needed filling')
  } catch (error) {
    toast(error.message)
  }
}

/** 返修位置的悬停预览:那一处的画面 + 位置 + 你写的意见 */
function showTargetTip(chip, target) {
  const tip = $('targetTip')
  const clip = target.kind === 'shot' ? findClip(target.clipId) : shotAt(target.t ?? target.from ?? 0)
  // 优先显示这一处自己的意见;没有就退回底部输入框里写的
  const note = target.note?.trim() || $('draft').value.trim()
  tip.innerHTML = `${clip ? `<img src="${thumbUrl(clip.id)}" alt="" onerror="this.remove()">` : ''}<b>${esc(targetLabel(target))}${targetSub(target) ? ` · ${esc(targetSub(target))}` : ''}</b><p>${note ? esc(note) : 'No note yet — click this spot to add one'}</p>`
  tip.hidden = false
  const rect = chip.getBoundingClientRect()
  tip.style.left = `${Math.max(12, Math.min(window.innerWidth - 252, rect.left))}px`
  tip.style.bottom = `${window.innerHeight - rect.top + 8}px`
}
const hideTargetTip = () => { $('targetTip').hidden = true }

/** 点镜头:已在返修位置里就取消,否则加进来;字幕条与声音按它自己的时间段算。没开返修态时只定位 */
function selectClip(item, total) {
  if (!S.markMode) return seek(item.at + 0.02)
  if (item.kind === 'cue') {
    addTarget({ kind: 'range', from: round1(item.at), to: round1(item.until) })
    return seek(item.at + 0.02)
  }
  if (item.kind === 'audio') {
    addTarget({ kind: 'range', from: round1(item.at), to: round1(item.at + SPAN(item, total)) })
    return seek(item.at + 0.02)
  }
  const target = shotTarget(item, total)
  const key = targetKey(target)
  if (S.targets.some((entry) => targetKey(entry) === key)) return removeTarget(key)
  addTarget(target)
  seek(item.at + 0.02)
}

$('tlMode').onclick = (event) => {
  const button = event.target.closest('button')
  if (!button) return
  S.tlMode = button.dataset.mode
  for (const peer of $('tlMode').querySelectorAll('button')) peer.classList.toggle('on', peer === button)
  renderTimeline()
}
$('zoom').oninput = (event) => {
  S.zoom = Number(event.target.value)
  renderTimeline()
}
/** 上一镜/下一镜:按播放头所在的镜头走,只定位不选中 */
const stepShot = (direction) => {
  const shots = allClips().filter((clip) => clip.kind !== 'audio').sort((a, b) => a.at - b.at)
  if (shots.length === 0) return
  let current = -1
  for (let index = 0; index < shots.length; index++) if (shots[index].at <= clock.t + 0.001) current = index
  const next = current < 0 ? (direction > 0 ? 0 : shots.length - 1) : Math.max(0, Math.min(shots.length - 1, current + direction))
  seek(shots[next].at + 0.02)
}
$('prevShot').onclick = () => stepShot(-1)
$('nextShot').onclick = () => stepShot(1)

// ───────── 对话框 ─────────
function closeDialog() {
  $('modal').classList.remove('on')
}
$('modal').onclick = (event) => {
  if (event.target === $('modal')) closeDialog()
}
function dialog(title, content, actions = [], wide = false) {
  const node = document.createElement('div')
  node.innerHTML = `<div class="dlg-head"><h3>${esc(title)}</h3><button title="Close">${ic('i-x')}</button></div>`
  node.querySelector('.dlg-head button').onclick = closeDialog
  node.append(content)
  const foot = document.createElement('div')
  foot.className = 'dlg-foot'
  for (const [label, action, primary] of actions) {
    const button = document.createElement('button')
    // true 是主按钮(深色);'danger' 是删掉这类不能撤销的
    button.className = `btn${primary === 'danger' ? ' btn-danger' : primary ? ' btn-dark' : ''}`
    button.textContent = label
    button.onclick = action
    foot.append(button)
  }
  node.append(foot)
  $('dialog').replaceChildren(node)
  $('dialog').classList.toggle('wide', wide)
  $('modal').classList.add('on')
}

// ───────── 片子管理:改片名、删片子 ─────────
/** 当前这一层能看到的片子:工作区页看工作区状态,片子页看片子状态里的工作区 */
function filmsHere() {
  return S.scope === 'workspace' ? (S.wstate?.films ?? []) : (S.state?.workspace?.films ?? [])
}

let filmMenu = null
function closeFilmMenu() {
  filmMenu?.remove()
  filmMenu = null
}

/** 「⋯」菜单:贴在触发它的按钮下面,右边超出就向左收 */
function openFilmMenu(anchor, film) {
  closeFilmMenu()
  if (!film) return
  const menu = document.createElement('div')
  menu.className = 'film-menu'
  menu.innerHTML = `<button data-act="rename">${ic('i-pen', 'ic ic-sm')}Rename film</button><button class="danger" data-act="delete">${ic('i-trash', 'ic ic-sm')}Delete film</button>`
  document.body.append(menu)
  const rect = anchor.getBoundingClientRect()
  const left = Math.max(8, Math.min(rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))
  const top = Math.max(8, Math.min(rect.bottom + 6, innerHeight - menu.offsetHeight - 8))
  menu.style.left = `${left}px`
  menu.style.top = `${top}px`
  menu.querySelector('[data-act="rename"]').onclick = () => {
    closeFilmMenu()
    renameFilmDialog(film)
  }
  menu.querySelector('[data-act="delete"]').onclick = () => {
    closeFilmMenu()
    deleteFilmDialog(film)
  }
  filmMenu = menu
}
// 点别处、按 Esc、页面滚动都把菜单收起来
document.addEventListener('pointerdown', (event) => {
  if (filmMenu && !filmMenu.contains(event.target)) closeFilmMenu()
}, true)
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeFilmMenu()
})
window.addEventListener('scroll', closeFilmMenu, true)

/** 改片名:文件夹名不动,只改显示的名字 */
function renameFilmDialog(film) {
  if (!film) return
  const body = document.createElement('div')
  body.className = 'form'
  const field = document.createElement('div')
  field.className = 'field'
  field.innerHTML = `<label for="film-name">Film title<small>Folder name stays the same; only the display title changes</small></label><input class="inp" id="film-name" maxlength="40" autocomplete="off" value="${esc(film.title ?? '')}">`
  body.append(field)
  const input = field.querySelector('input')
  const save = async () => {
    const title = input.value.trim()
    if (!title) return input.focus()
    try {
      await api(`/api/workspaces/${encodeURIComponent(S.workspace)}/films/${encodeURIComponent(film.name)}/rename`, { title })
      closeDialog()
      await refresh()
      toast(`Renamed to “${title}”`)
    } catch (error) {
      toast(error.message)
    }
  }
  input.onkeydown = (event) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    void save()
  }
  dialog('Rename film', body, [['Cancel', closeDialog], ['Save', () => void save(), true]])
  input.focus()
  input.select()
}

/** 删片子:画面、素材、成片、对话一起删,删了就回不来 */
function deleteFilmDialog(film) {
  if (!film) return
  if (S.streaming && S.scope === 'film' && S.film === film.name) return toast('A round is still running — wait for it to finish before deleting')
  const body = document.createElement('div')
  body.innerHTML = `<p class="dlg-note">Deleting “${esc(film.title ?? film.name)}” permanently removes its shots, assets, renders, and conversation from disk. This cannot be undone.</p>`
  const remove = async () => {
    try {
      await api(`/api/workspaces/${encodeURIComponent(S.workspace)}/films/${encodeURIComponent(film.name)}`, undefined, 'DELETE')
      closeDialog()
      // 删的是正在看的这部:退回工作区页,别停在一部已经不存在的片子上
      if (S.scope === 'film' && S.film === film.name) {
        await loadLibrary()
        await openWorkspace(S.workspace)
      } else {
        await refresh()
      }
      toast(`Deleted “${film.title ?? film.name}”`)
    } catch (error) {
      toast(error.message)
    }
  }
  dialog('Delete film', body, [['Cancel', closeDialog], ['Delete', () => void remove(), 'danger']])
}
// ───────── 新建:点「+」只打开页面,不写任何东西;聊过或操作过才真正建工作区 ─────────
/** 草稿工作区:磁盘上还没有它。聊一句或改一下设定才真正建出来 */
function openDraftWorkspace() {
  unsubscribe()
  S.settings = false
  // 上一轮的事件已经退订,这里的「执行中」不会再收到收尾:先结束它,免得显示成停不掉的假执行中
  if (S.streaming) {
    S.streaming = false
    S.livePause = null
    S.liveError = null
  }
  S.home = false
  S.scope = 'workspace'
  S.workspace = null
  S.film = null
  S.state = null
  S.progress = null
  S.targets = []
  S.refs = []
  S.live = []
  S.inflight = null
  S.roundStart = null
  S.pendingFilm = null
  S.pendingFilmKickoff = false
  S.wstate = {
    draft: true,
    name: null,
    title: 'Untitled workspace',
    description: null,
    background: null,
    intent: null,
    goals: [],
    audience: null,
    platform: null,
    style: null,
    cover: null,
    coverUrl: null,
    plan: { films: [] },
    films: [],
    busy: false,
    llm: Boolean(S.library?.llm),
    conversation: [],
    pending: null,
    seq: 0,
  }
  // 没落盘的东西不留痕迹:刷新回来就当没点过
  localStorage.removeItem('motionshot.selection')
  $('draft').value = ''
  renderAll()
  $('draft').focus()
}

let creatingWorkspace = null
/** 草稿工作区第一次被聊到或被操作:这时才真正建它,返回名字 */
async function ensureWorkspace() {
  if (S.workspace) return S.workspace
  // 风格库是库级的,不属于任何工作区:任何从风格库页误触的动作都不能偷偷建一个未命名工作区
  if (S.scope === 'styles') throw new Error('Style Library does not create a workspace')
  if (!creatingWorkspace) {
    creatingWorkspace = (async () => {
      // 不给标题:服务端顺延成 untitled、untitled-2,并把显示名写成"未命名工作区 N"
      const made = await api('/api/workspaces', {})
      await loadLibrary()
      S.workspace = made.name
      if (S.wstate) S.wstate = { ...S.wstate, draft: false, name: made.name }
      localStorage.setItem('motionshot.selection', JSON.stringify({ workspace: made.name }))
      return made.name
    })().finally(() => {
      creatingWorkspace = null
    })
  }
  return creatingWorkspace
}

async function createFilm(variantOf) {
  try {
    if (!S.workspace) await ensureWorkspace()
    const made = await api(`/api/workspaces/${S.workspace}/films`, variantOf ? { variantOf } : {})
    await loadLibrary()
    $('draft').value = ''
    await open(S.workspace, made.name)
    renderAll()
    toast(variantOf ? 'Variant created — say what you want to change and the rest carries over' : 'New film created — tell the agent what you want to make')
    $('draft').focus()
  } catch (error) {
    toast(error.message)
  }
}

// ───────── 导入:从本机目录搬一部片子进库(导出包或普通片子文件夹) ─────────
function importFilmDialog() {
  // 从浏览目录回来时保住已经填的工作区与片名
  const draft = { path: '', workspace: '', name: '' }

  const showForm = () => {
    const body = document.createElement('div')
    body.className = 'form'
    body.innerHTML = `
      <div class="field"><label for="import-path">Directory<small>Local film folder (with film.html) or export bundle (with state.json and film/)</small></label><div class="inp-row"><input class="inp" id="import-path" placeholder="Click “Browse…” or paste a path" autocomplete="off" spellcheck="false"><button type="button" class="btn btn-compact" id="import-browse">Browse…</button></div></div>
      <div class="field"><label for="import-workspace">Workspace<small>Optional: enter an existing workspace name, or leave blank to create one from the film name</small></label><input class="inp" id="import-workspace" placeholder="Leave blank to create new" autocomplete="off" spellcheck="false"></div>
      <div class="field"><label for="import-name">Film folder name<small>Optional: lowercase letters, digits, and hyphens only; leave blank to auto-name</small></label><input class="inp" id="import-name" placeholder="Leave blank for auto" autocomplete="off" spellcheck="false"></div>`
    const pathInput = body.querySelector('#import-path')
    const wsInput = body.querySelector('#import-workspace')
    const nameInput = body.querySelector('#import-name')
    pathInput.value = draft.path
    wsInput.value = draft.workspace
    nameInput.value = draft.name
    const run = async () => {
      const target = pathInput.value.trim()
      if (!target) return pathInput.focus()
      try {
        const made = await api('/api/import', {
          path: target,
          ...(wsInput.value.trim() ? { workspace: wsInput.value.trim() } : {}),
          ...(nameInput.value.trim() ? { name: nameInput.value.trim() } : {}),
        })
        closeDialog()
        await loadLibrary()
        await open(made.workspace, made.film)
        toast(made.withState ? 'Imported: approvals, manual edits, and conversation carried over' : 'Imported: no state.json found, imported film files only')
      } catch (error) {
        toast(error.message)
      }
    }
    body.querySelector('#import-browse').onclick = () => {
      draft.path = pathInput.value.trim()
      draft.workspace = wsInput.value.trim()
      draft.name = nameInput.value.trim()
      showBrowser(draft.path || undefined)
    }
    for (const input of [pathInput, wsInput, nameInput]) {
      input.onkeydown = (event) => {
        if (event.key !== 'Enter') return
        event.preventDefault()
        void run()
      }
    }
    dialog('Import film', body, [['Cancel', closeDialog], ['Import', () => void run(), true]])
    pathInput.focus()
  }

  const showBrowser = (start) => {
    const body = document.createElement('div')
    body.className = 'form'
    body.innerHTML = `
      <div class="field"><label for="import-dir-path">Directory<small>Click a folder to open it, or edit the path and press Enter</small></label><input class="inp mono" id="import-dir-path" autocomplete="off" spellcheck="false"></div>
      <div class="dir-nav"><button type="button" class="btn btn-compact" id="import-dir-up">Up</button><button type="button" class="btn btn-compact" id="import-dir-home">Home</button><span class="dir-status" id="import-dir-status"></span></div>
      <div class="dir-list" id="import-dir-list"></div>`
    const pathInput = body.querySelector('#import-dir-path')
    const up = body.querySelector('#import-dir-up')
    const status = body.querySelector('#import-dir-status')
    const list = body.querySelector('#import-dir-list')
    let current = null
    const load = async (target) => {
      try {
        const data = await api(target ? `/api/fs?path=${encodeURIComponent(target)}` : '/api/fs')
        current = data
        pathInput.value = data.path
        up.disabled = !data.parent
        status.textContent = data.film ? 'This folder looks like a film and can be selected' : ''
        list.replaceChildren()
        for (const item of data.dirs) {
          const row = document.createElement('button')
          row.type = 'button'
          row.className = 'dirrow'
          row.innerHTML = `${ic('i-folder')}<span>${esc(item.name)}</span>${item.film ? '<small>Film</small>' : ''}`
          row.onclick = () => void load(item.path)
          list.append(row)
        }
        if (data.dirs.length === 0) {
          const empty = document.createElement('p')
          empty.className = 'dir-empty'
          empty.textContent = 'No subfolders here'
          list.append(empty)
        }
        if (data.total > data.dirs.length) status.textContent = `Showing first ${data.dirs.length} of ${data.total} — you can type a path directly`
      } catch (error) {
        toast(error.message)
      }
    }
    up.onclick = () => {
      if (current?.parent) void load(current.parent)
    }
    body.querySelector('#import-dir-home').onclick = () => void load()
    pathInput.onkeydown = (event) => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      void load(pathInput.value.trim())
    }
    dialog('Choose directory', body, [
      ['Cancel', closeDialog],
      ['Back', showForm],
      [
        'Use this folder',
        () => {
          if (!current) return
          draft.path = current.path
          showForm()
        },
        true,
      ],
    ])
    void load(start)
  }

  showForm()
}

// ───────── 工作区设定:工作区层的约束,工作区里每部片子都照着做 ─────────
const WORKSPACE_FIELDS = [
  { key: 'title', label: 'Workspace name', hint: 'Display title only; folder name stays unchanged' },
  { key: 'description', label: 'One-liner', hint: 'What this workspace makes; read by the agent at the start of every round' },
  { key: 'background', label: 'Background', hint: 'Existing assets, brand notes, facts, or learnings from prior versions', area: true },
  { key: 'intent', label: 'Intent', hint: 'What these films are trying to accomplish', area: true },
  { key: 'goals', label: 'Goals', hint: 'One per line', area: true },
  { key: 'audience', label: 'Audience', hint: 'Who this is for' },
  { key: 'platform', label: 'Platform', hint: 'Where it ships — determines aspect ratio and duration' },
  { key: 'style', label: 'Style', hint: 'Shared requirements for palette, typography, and pacing' },
]

function workspaceDialog() {
  // 工作区页的状态本身就是工作区;片子的状态里工作区是它的一个字段
  const workspace = S.scope === 'workspace' ? S.wstate : S.state?.workspace
  if (!workspace) return toast('Pick a workspace first')
  const current = Object.fromEntries(WORKSPACE_FIELDS.map((field) => [field.key, field.key === 'goals' ? (workspace.goals ?? []).join('\n') : String(workspace[field.key] ?? '')]))
  const body = document.createElement('div')
  body.className = 'form'
  const cover = document.createElement('div')
  cover.className = 'cover-preview'
  const paintCover = (url) => {
    cover.innerHTML = url ? `<img src="${esc(url)}" alt="">` : `<span class="cover-ph">${ic('i-image')}</span>`
    const label = document.createElement('label')
    label.className = 'btn btn-compact'
    label.innerHTML = `${url ? 'Change cover' : 'Upload cover'}<input type="file" accept=".png,.jpg,.jpeg,.webp,.gif" hidden>`
    label.querySelector('input').onchange = async (event) => {
      const file = event.target.files?.[0]
      if (!file) return
      try {
        // 草稿工作区:传封面也算操作过,先真正建它
        if (!S.workspace) await ensureWorkspace()
        const made = await api(`/api/workspaces/${S.workspace}/cover`, { name: file.name, data: await fileBase64(file) })
        await refresh()
        paintCover(`${made.workspace.coverUrl}?m=${Date.now()}`)
        toast('Cover updated')
      } catch (error) {
        toast(error.message)
      }
    }
    cover.append(label)
  }
  paintCover(workspace.coverUrl)
  body.append(cover)
  body.insertAdjacentHTML('beforeend', '<p class="dlg-note">Shared constraints for every film in this workspace. The agent reads them every round and will not overwrite fields you edit here; leave a field blank to clear it.</p>')
  for (const field of WORKSPACE_FIELDS) {
    const cell = document.createElement('div')
    cell.className = 'field'
    const id = `pf-${field.key}`
    cell.innerHTML = `<label for="${id}">${esc(field.label)}<small>${esc(field.hint)}</small></label>${field.area ? `<textarea class="inp" id="${id}" data-key="${field.key}" rows="${field.key === 'goals' ? 3 : 2}" spellcheck="false">${esc(current[field.key])}</textarea>` : `<input class="inp" id="${id}" data-key="${field.key}" value="${esc(current[field.key])}" autocomplete="off">`}`
    body.append(cell)
  }
  const collect = () => {
    const values = {}
    for (const node of body.querySelectorAll('[data-key]')) {
      const key = node.dataset.key
      const next = key === 'goals' ? node.value.split('\n').map((line) => line.trim()).filter(Boolean).join('\n') : node.value.trim()
      // 只发改过的:没提到的字段不动,也不会被记成"用户手改过"
      if (next === current[key]) continue
      values[key] = key === 'goals' ? next.split('\n') : next
    }
    return values
  }
  const save = async () => {
    const values = collect()
    if (Object.keys(values).length === 0) return closeDialog()
    try {
      // 草稿工作区:第一次改设定才真正建它;建完照常 PATCH,这些字段才算"用户在工作台手改过"
      if (!S.workspace) await ensureWorkspace()
      await patch(`/api/workspaces/${S.workspace}`, values)
      closeDialog()
      await refresh()
      toast('Workspace settings saved — the agent will read them in every round')
    } catch (error) {
      toast(`Not saved: ${error.message}`)
    }
  }
  dialog('Workspace settings', body, [['Cancel', closeDialog], ['Save', save, true]], true)
}

async function assetsDialog() {
  const body = document.createElement('div')
  body.innerHTML = '<div class="dlg-note">Shared workspace assets: hard-linked into every film and referenced in pages as assets/&lt;filename&gt;.</div>'
  const grid = document.createElement('div')
  grid.className = 'asset-grid'
  body.append(grid)
  const paint = (files) => {
    grid.replaceChildren()
    for (const name of files) {
      const cell = document.createElement('div')
      const kind = /\.(mp3|wav|ogg)$/.test(name) ? 'audio' : /\.(mp4|webm|mov)$/.test(name) ? 'video' : /\.(png|jpe?g|webp|gif|svg)$/.test(name) ? 'image' : 'file'
      cell.className = `asset ${kind === 'audio' ? 'audio' : ''}`
      const url = `/files/${S.workspace}/${name}`
      cell.innerHTML = kind === 'image' ? `<img src="${esc(url)}" alt="" loading="lazy">` : kind === 'video' ? `<video src="${esc(url)}" muted preload="metadata"></video>` : kind === 'audio' ? ic('i-note') : ''
      cell.insertAdjacentHTML('beforeend', `<div title="${esc(name)}">${esc(name)}</div>`)
      grid.append(cell)
    }
    const upload = document.createElement('label')
    upload.className = 'upload'
    upload.innerHTML = `Drop files or click to choose<br>Images, video, audio, captions<small><input type="file" accept=".png,.jpg,.jpeg,.webp,.gif,.svg,.mp4,.webm,.mov,.mp3,.wav,.ogg,.vtt,.srt"></small>`
    upload.querySelector('input').onchange = async (event) => {
      const file = event.target.files?.[0]
      if (!file) return
      try {
        await api(`/api/workspaces/${S.workspace}/assets`, { name: file.name, data: await fileBase64(file) })
        await paintAgain()
        toast(`Added to shared assets: ${file.name}`)
      } catch (error) {
        toast(error.message)
      }
    }
    grid.append(upload)
  }
  const paintAgain = async () => paint((await api(`/api/workspaces/${S.workspace}/assets`)).files)
  try {
    await paintAgain()
  } catch (error) {
    toast(error.message)
  }
  dialog('Shared assets', body, [['Close', closeDialog, true]])
}

async function referencesDialog() {
  const body = document.createElement('div')
  body.insertAdjacentHTML('beforeend', '<div class="dlg-note">Guides the agent reads before building; you can browse them here too. External style packs and examples are searched by keyword and are not listed here.</div>')
  try {
    const { references } = await api('/api/references')
    if (references.length === 0) body.insertAdjacentHTML('beforeend', '<p class="dlg-note">(No guides available)</p>')
    for (const ref of references.slice(0, 200)) body.insertAdjacentHTML('beforeend', `<div class="guide"><em>${esc(ref.source)}</em><b>${esc(ref.title)}</b><div>${esc(ref.description)}</div></div>`)
  } catch (error) {
    toast(error.message)
  }
  dialog('Guides', body, [['Close', closeDialog, true]])
}

/** Translate capability unavailable reasons from @motionshot/capabilities for display without altering capability tests */
function formatCapReason(reason) {
  const raw = String(reason ?? '').trim()
  if (!raw) return 'not configured'
  let m = /^未配置 (.+?)\(语音回查可选\)$/.exec(raw)
  if (m) return `missing ${m[1]} (optional)`
  m = /^未配置 (.+?)\(或 (.+?)\)$/.exec(raw)
  if (m) return `missing ${m[1]} (or ${m[2]})`
  m = /^未配置 (.+)$/.exec(raw)
  if (m) return `missing ${m[1]}`
  if (raw === '没有配置任何音频来源') return 'no audio sources configured'
  if (raw === '没有采样包') return 'no sample pack'
  if (raw === '不认识的供应商') return 'unknown provider'
  if (raw === '未配置') return 'not configured'
  m = /^旁白供应商不可用:(.+)$/.exec(raw)
  if (m) return `TTS provider unavailable: ${m[1]}`
  return raw
}

/** 设置的开关现在是什么样:工作区根、配置文件、模型与几项能力 */
function settingsStatus(settings) {
  const caps = S.library?.capabilities ?? {}
  const on = (part, text) => (part?.available ? text ?? 'On' : `Off (${formatCapReason(part?.reason)})`)
  const ttsReady = (caps.tts?.providers ?? []).filter((provider) => provider.available).map((provider) => provider.id)
  const audioReady = (caps.audio?.providers ?? []).filter((source) => source.available)
  return [
    ['Workspace root', S.library?.root ?? '–'],
    ['Config file', settings?.envFile ?? 'Read-only: pass --env <path> when starting Studio'],
    ['Model', S.library?.llm ? `Connected${settings?.values?.MOTIONSHOT_LLM_MODEL ? ` · ${settings.values.MOTIONSHOT_LLM_MODEL}` : ''}` : 'Not configured (browse only)'],
    ['Narration', caps.tts?.available ? `On · ${caps.tts.default}${ttsReady.length > 1 ? ` · ready: ${ttsReady.join(' / ')}` : ''}` : `Off (${formatCapReason(caps.tts?.reason)})`],
    ['Music & SFX', caps.audio?.available ? `On · ${audioReady.map((source) => source.id).join(' / ')}` : `Off (${formatCapReason(caps.audio?.reason ?? 'no audio sources configured')})`],
    ['External style library', settings?.values?.LEMO_LIB ? `Custom · ${settings.values.LEMO_LIB}` : 'Default (~/lemo-opuscar)'],
    ['Image generation', on(caps.image)],
    ['Stock media', on(caps.stock)],
    ['Speech check', on(caps.stt)],
  ]
}

/** 设置页上的分类:短标题、图标、一句说明。字段仍以接口返回的 groups 为准 */
const SETTINGS_META = {
  Model: { nav: 'Model', icon: 'i-cpu', blurb: 'Any OpenAI-compatible chat/completions endpoint. API key and model name must be set together; leave the key blank to keep it unchanged.' },
  'Narration (optional)': { nav: 'Narration', icon: 'i-mic', blurb: 'Films still render without TTS, just silent. Each film can pick its own provider and voice.' },
  'Music & SFX (optional)': { nav: 'Music & SFX', icon: 'i-note', blurb: 'Defaults to local samples or procedural synthesis with no key required. Generative sources below bill per call and only run when requested.' },
  'External style library (optional)': { nav: 'Style pack', icon: 'i-palette', blurb: 'Point to a local external style pack directory (containing styles/ or AGENTS.md) so the agent can reference it.' },
  'Image generation (optional)': { nav: 'Images', icon: 'i-image', blurb: 'Films still render without this: scenes are drawn with code and no image API is called.' },
  'Stock media (optional)': { nav: 'Stock media', icon: 'i-search', blurb: 'Without a key, the agent skips stock search and uses shared assets and code-rendered scenes.' },
  'Speech check (optional)': { nav: 'Speech check', icon: 'i-tt', blurb: 'Transcribes synthesized narration and compares it against the script, rejecting tracks that drift too far.' },
}
/** 字段多的分组再拆成小块,避免一屏堆在一起。没列到的键会跟在「Other」里 */
const SETTINGS_BLOCKS = {
  'Narration (optional)': [
    { title: 'Default', note: 'Defaults to edge (no key needed, requires network). The shared key follows the default provider.', keys: ['MOTIONSHOT_TTS_PROVIDER', 'MOTIONSHOT_TTS_VOICE', 'MOTIONSHOT_TTS_KEY', 'MOTIONSHOT_TTS_BASE_URL', 'MOTIONSHOT_TTS_MODEL'] },
    { title: 'Per-provider keys', note: 'Fill these in when using multiple TTS providers at once.', keys: ['MOTIONSHOT_OPENAI_TTS_KEY', 'MOTIONSHOT_MINIMAX_KEY', 'MOTIONSHOT_MIMO_KEY', 'MOTIONSHOT_ELEVENLABS_KEY', 'MOTIONSHOT_VOLCENGINE_KEY'] },
  ],
  'Music & SFX (optional)': [
    { title: 'Suno', note: 'Third-party gateway — no official API.', keys: ['MOTIONSHOT_SUNO_KEY', 'MOTIONSHOT_SUNO_BASE_URL', 'MOTIONSHOT_SUNO_MODEL'] },
    { title: 'fal', keys: ['MOTIONSHOT_FAL_KEY', 'MOTIONSHOT_FAL_MUSIC_MODEL', 'MOTIONSHOT_FAL_SFX_MODEL'] },
    { title: 'Other generative', note: 'Replicate and Stable Audio.', keys: ['MOTIONSHOT_REPLICATE_KEY', 'MOTIONSHOT_REPLICATE_MODEL', 'MOTIONSHOT_STABILITY_KEY'] },
    { title: 'Stock libraries', note: 'Licenses and attributions are recorded in credits.', keys: ['MOTIONSHOT_FREESOUND_KEY', 'MOTIONSHOT_JAMENDO_KEY'] },
    { title: 'Your own sources', note: 'Sample pack is a local directory; custom service renders via the URL you provide.', keys: ['MOTIONSHOT_MUSIC_URL', 'MOTIONSHOT_MUSIC_KEY', 'MOTIONSHOT_SAMPLE_PACK'] },
  ],
}

/** 最近一次读到的设置;表单留在页面上,来回切换不丢未保存的输入 */
let settingsDoc = null
let settingsCleared = {}
let settingsSection = 'overview'
let settingsMounted = false
let settingsSaving = false
let settingsLoad = 0

const settingsMeta = (title) => SETTINGS_META[title] ?? { nav: title.replace(/\s*\(optional\)$/i, ''), icon: 'i-gear', blurb: '' }
const capOn = (title) => {
  if (title === 'Model') return Boolean(S.library?.llm)
  if (title === 'External style library (optional)') return Boolean(settingsDoc?.values?.LEMO_LIB)
  const id = { 'Narration (optional)': 'tts', 'Music & SFX (optional)': 'audio', 'Image generation (optional)': 'image', 'Stock media (optional)': 'stock', 'Speech check (optional)': 'stt' }[title]
  return Boolean(id && S.library?.capabilities?.[id]?.available)
}
const statusFor = (title, settings) => settingsStatus(settings).find(([key]) => title === key || title.startsWith(key))?.[1] ?? ''

function settingsBlocks(group) {
  const preset = SETTINGS_BLOCKS[group.title]
  if (!preset) return [{ title: '', note: '', fields: group.fields }]
  const used = new Set()
  const blocks = []
  for (const block of preset) {
    const fields = block.keys.map((key) => group.fields.find((field) => field.key === key)).filter(Boolean)
    for (const field of fields) used.add(field.key)
    if (fields.length) blocks.push({ title: block.title, note: block.note ?? '', fields })
  }
  const rest = group.fields.filter((field) => !used.has(field.key))
  if (rest.length) blocks.push({ title: 'Other', note: '', fields: rest })
  return blocks
}

function settingsFieldHtml(field, settings) {
  const id = `set-${field.key}`
  const current = settings.values[field.key] ?? ''
  const shell = settings.fromShell?.includes(field.key)
  const secret = Boolean(field.secret)
  const set = secret && settings.secrets[field.key]
  const clearing = Boolean(settingsCleared[field.key])
  const disabled = !settings.editable || clearing ? ' disabled' : ''
  const badge = shell ? '<span class="set-badge" title="Inherited from the shell environment at startup. Changes here apply to this run only">Session only</span>' : ''
  const clear = settings.editable && secret && (set || clearing) ? `<button class="set-clear" type="button" data-clear="${esc(field.key)}">${clearing ? 'Keep' : 'Clear'}</button>` : ''
  const head = `<div class="set-field-top"><label for="${id}"><span>${esc(field.label)}</span><code>${esc(field.key)}</code></label>${badge}${clear}</div>`
  if (field.options) {
    // 手填的值不在选项里(比如 .env 里另起的旁白入口):补一条选中它,别在保存时被下拉框悄悄改回默认
    const custom = current && !field.options.some((option) => option.value.toLowerCase() === current.toLowerCase())
      ? `<option value="${esc(current.toLowerCase())}">${esc(current)} (current)</option>`
      : ''
    const options = field.options.map((option) => `<option value="${esc(option.value)}">${esc(option.label)}</option>`).join('') + custom
    return `<div class="set-field">${head}<div class="set-select"><select class="inp" id="${id}" data-key="${esc(field.key)}"${disabled}>${options}</select>${ic('i-down')}</div></div>`
  }
  const placeholder = secret ? (clearing ? 'Will be cleared on save' : set ? 'Configured — leave blank to keep' : 'Not configured') : field.placeholder ?? ''
  const input = `<input class="inp mono" id="${id}" data-key="${esc(field.key)}" type="${secret ? 'password' : 'text'}" value="${secret ? '' : esc(current)}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false"${disabled}>`
  const control = secret ? `<div class="set-secret">${input}<button class="set-eye" type="button" data-eye="${esc(field.key)}" aria-pressed="false" aria-label="Show key">Show</button></div>` : input
  return `<div class="set-field">${head}${control}</div>`
}

/** 连续的密钥并成两列,其余配置项各占一行 */
function settingsFieldsHtml(fields, settings) {
  const chunks = []
  let secrets = []
  const flush = () => {
    if (secrets.length >= 2) chunks.push({ split: true, fields: secrets })
    else if (secrets.length === 1) chunks.push({ split: false, fields: secrets })
    secrets = []
  }
  for (const field of fields) {
    if (field.secret) secrets.push(field)
    else {
      flush()
      chunks.push({ split: false, fields: [field] })
    }
  }
  flush()
  return chunks.map((chunk) => `<div class="set-fields${chunk.split ? ' is-split' : ''}">${chunk.fields.map((field) => settingsFieldHtml(field, settings)).join('')}</div>`).join('')
}

function collectSettings() {
  const settings = settingsDoc
  const root = $('setBody')
  const values = {}
  if (!settings || !root) return values
  for (const input of root.querySelectorAll('[data-key]')) {
    const key = input.dataset.key
    const value = input.value.trim()
    const original = settings.values[key] ?? ''
    // 下拉框的选项值统一小写:按同样的口径比,别把大小写差当成「改了」
    const unchanged = input.tagName === 'SELECT' ? value === original.toLowerCase() : value === original
    if (settingsCleared[key]) values[key] = ''
    // 密钥:留空就是「不改动」(原文不回传,提交空串会被当成清掉)
    else if (input.type === 'password') {
      if (value) values[key] = value
    } else if (!unchanged) values[key] = value
  }
  return values
}

const settingsDirty = () => Object.keys(collectSettings()).length > 0

function syncSettingsDirty() {
  const foot = $('setFoot')
  const note = $('setFootNote')
  const save = $('setSave')
  const discard = $('setDiscard')
  if (!foot || !settingsDoc) return
  foot.hidden = false
  if (!settingsDoc.editable) {
    save.hidden = true
    discard.hidden = true
    note.classList.remove('is-error')
    delete note.dataset.error
    note.textContent = 'Settings are read-only on this Studio instance. Restart with a .env file or pass --env <path>.'
    return
  }
  save.hidden = false
  const dirty = settingsDirty()
  save.disabled = settingsSaving || !dirty
  save.textContent = settingsSaving ? 'Saving…' : 'Save & apply'
  save.setAttribute('aria-busy', settingsSaving ? 'true' : 'false')
  discard.disabled = settingsSaving
  discard.hidden = !dirty
  if (note.dataset.error) return
  note.classList.remove('is-error')
  note.textContent = settingsSaving ? 'Writing config…' : dirty ? 'Unsaved changes' : 'Up to date'
}

function showSettingsSection(id) {
  const root = $('setBody')
  const panels = [...root.querySelectorAll('[data-set-panel]')]
  if (!panels.some((panel) => panel.dataset.setPanel === id)) id = 'overview'
  settingsSection = id
  for (const panel of panels) panel.hidden = panel.dataset.setPanel !== id
  for (const tab of root.querySelectorAll('[data-set-nav]')) {
    const on = tab.dataset.setNav === id
    tab.classList.toggle('on', on)
    tab.setAttribute('aria-selected', on ? 'true' : 'false')
  }
}

function paintSettingsForm() {
  const settings = settingsDoc
  const root = $('setBody')
  if (!settings || !root) return
  const scroll = root.querySelector('.set-main')?.scrollTop ?? 0
  const labels = Object.fromEntries(settings.groups.flatMap((group) => group.fields.map((field) => [field.key, field.label])))
  const notices = []
  if (settings.fromShell?.length) {
    notices.push(`<p class="set-notice">Inherited from the shell environment at startup — edits here apply to this run only: ${settings.fromShell.map((key) => esc(labels[key] ?? key)).join(', ')}.</p>`)
  }
  if (!settings.editable) notices.push('<p class="set-notice is-warn">Settings are read-only on this Studio instance. Keep your .env file on startup or pass --env <path>.</p>')
  const rows = settingsStatus(settings)
  const meta = (name) => rows.find(([key]) => key === name)?.[1] ?? '–'
  const cards = settings.groups.map((group) => {
    const metaInfo = settingsMeta(group.title)
    const on = capOn(group.title)
    return `<button class="set-stat" type="button" data-set-jump="${esc(group.title)}"><span class="set-stat-k">${ic(metaInfo.icon, 'ic ic-sm')}${esc(metaInfo.nav)}<em class="set-state${on ? ' on' : ''}">${on ? 'On' : 'Off'}</em></span><span class="set-stat-v">${esc(statusFor(group.title, settings))}</span></button>`
  }).join('')
  const tabs = [`<button class="set-tab" type="button" role="tab" data-set-nav="overview" aria-selected="false">${ic('i-chart', 'ic ic-sm')}<span>Overview</span></button>`]
  const panels = [`<section class="set-panel" data-set-panel="overview" role="tabpanel" hidden><header class="set-sec-head"><h2>Overview</h2><p>Active capabilities at a glance. Click any item to configure it.</p></header>${notices.join('')}<div class="set-stats">${cards}</div><div class="set-meta"><div><span>Workspace root</span><code>${esc(meta('Workspace root'))}</code></div><div><span>Config file</span><code>${esc(meta('Config file'))}</code></div></div></section>`]
  for (const group of settings.groups) {
    const metaInfo = settingsMeta(group.title)
    const on = capOn(group.title)
    tabs.push(`<button class="set-tab" type="button" role="tab" data-set-nav="${esc(group.title)}" aria-selected="false">${ic(metaInfo.icon, 'ic ic-sm')}<span>${esc(metaInfo.nav)}</span><em class="set-state${on ? ' on' : ''}">${on ? 'On' : 'Off'}</em></button>`)
    const blurb = metaInfo.blurb || group.note || ''
    const cardsHtml = settingsBlocks(group).map((block) => {
      const head = block.title ? `<h3>${esc(block.title)}</h3>${block.note ? `<p class="set-card-note">${esc(block.note)}</p>` : ''}` : ''
      return `<article class="set-card">${head}${settingsFieldsHtml(block.fields, settings)}</article>`
    }).join('')
    panels.push(`<section class="set-panel" data-set-panel="${esc(group.title)}" role="tabpanel" hidden><header class="set-sec-head"><h2>${esc(metaInfo.nav)}</h2>${blurb ? `<p>${esc(blurb)}</p>` : ''}</header><div class="set-stack">${cardsHtml}</div></section>`)
  }
  root.className = 'set-body is-ready'
  root.innerHTML = `<nav class="set-nav" role="tablist" aria-label="Settings sections" aria-orientation="vertical">${tabs.join('')}</nav><div class="set-main">${panels.join('')}</div>`
  for (const select of root.querySelectorAll('select[data-key]')) {
    const key = select.dataset.key
    select.value = (settings.values[key] ?? '').toLowerCase()
  }
  settingsMounted = true
  showSettingsSection(settingsSection)
  const main = root.querySelector('.set-main')
  if (main) main.scrollTop = scroll
  syncSettingsDirty()
}

async function loadSettingsForm() {
  const token = ++settingsLoad
  const root = $('setBody')
  root.className = 'set-body'
  root.innerHTML = '<p class="set-loading"><span class="spinner" aria-hidden="true"></span>Loading settings…</p>'
  $('setFoot').hidden = true
  try {
    const settings = await api('/api/settings')
    if (token !== settingsLoad) return
    settingsDoc = settings
    settingsCleared = {}
    const note = $('setFootNote')
    note.classList.remove('is-error')
    delete note.dataset.error
    paintSettingsForm()
  } catch (error) {
    if (token !== settingsLoad) return
    settingsMounted = false
    root.innerHTML = `<div class="set-empty"><p>Could not load settings</p><p>${esc(error.message)}</p><button class="btn" id="setRetry" type="button">Retry</button></div>`
    $('setRetry').onclick = () => void loadSettingsForm()
  }
}

/**
 * 设置:整页配模型密钥与可选能力,保存后写进 .env 并立刻生效。
 * 密钥不回传:输入框永远是空的,留空就是不改动;要清掉用旁边的「清除」。
 */
async function openSettings() {
  if (S.settings) return
  const keep = settingsMounted && settingsDoc && settingsDirty()
  S.settings = true
  renderAll()
  if (!keep) await loadSettingsForm()
  $('setBody').querySelector('.set-tab.on')?.focus()
}

async function saveSettings() {
  if (!settingsDoc?.editable || settingsSaving) return
  const values = collectSettings()
  if (Object.keys(values).length === 0) return syncSettingsDirty()
  settingsSaving = true
  syncSettingsDirty()
  try {
    const result = await api('/api/settings', { values })
    settingsDoc = { ...settingsDoc, envFile: result.envFile ?? settingsDoc.envFile, values: result.values ?? settingsDoc.values, secrets: result.secrets ?? settingsDoc.secrets, fromShell: result.fromShell ?? settingsDoc.fromShell }
    settingsCleared = {}
    // 设置里可能改了模型与思考强度:下次回到对话时重读模型菜单
    models.loaded = false
    const note = $('setFootNote')
    note.classList.remove('is-error')
    delete note.dataset.error
    toast(`Settings saved and applied: ${result.envFile}`)
    // 模型与能力换了,已有的片子换上新会话:列表、状态与事件订阅都重来一遍
    try {
      await refresh()
      void attach()
    } catch (error) {
      toast(`Settings saved, but the list could not refresh: ${error.message}`)
    }
    if (S.settings) paintSettingsForm()
  } catch (error) {
    const note = $('setFootNote')
    note.dataset.error = '1'
    note.classList.add('is-error')
    note.textContent = `Not saved: ${error.message}`
    const jump = settingsDoc.groups.find((group) => group.fields.some((field) => String(error.message).includes(field.key)))
    if (jump) showSettingsSection(jump.title)
    else if (/model/i.test(String(error.message))) showSettingsSection('Model')
  } finally {
    settingsSaving = false
    syncSettingsDirty()
  }
}

function bindSettingsPage() {
  $('setBack').onclick = () => {
    S.settings = false
    renderAll()
  }
  $('setDiscard').onclick = () => {
    if (!settingsDoc || settingsSaving) return
    settingsCleared = {}
    const note = $('setFootNote')
    note.classList.remove('is-error')
    delete note.dataset.error
    paintSettingsForm()
  }
  $('setSave').onclick = () => void saveSettings()
  const root = $('setBody')
  root.addEventListener('click', (event) => {
    const jump = event.target.closest('[data-set-jump]')
    if (jump) return showSettingsSection(jump.dataset.setJump)
    const tab = event.target.closest('[data-set-nav]')
    if (tab) return showSettingsSection(tab.dataset.setNav)
    const eye = event.target.closest('[data-eye]')
    if (eye) {
      const input = root.querySelector(`[data-key="${eye.dataset.eye}"]`)
      if (!input) return
      const show = input.type === 'password'
      input.type = show ? 'text' : 'password'
      eye.textContent = show ? 'Hide' : 'Show'
      eye.setAttribute('aria-pressed', show ? 'true' : 'false')
      eye.setAttribute('aria-label', show ? 'Hide key' : 'Show key')
      return
    }
    const clear = event.target.closest('[data-clear]')
    if (!clear) return
    const key = clear.dataset.clear
    settingsCleared[key] = !settingsCleared[key]
    const input = root.querySelector(`[data-key="${key}"]`)
    if (input) {
      input.disabled = !settingsDoc?.editable || Boolean(settingsCleared[key])
      input.value = ''
      input.placeholder = settingsCleared[key] ? 'Will be cleared on save' : 'Configured — leave blank to keep'
    }
    clear.textContent = settingsCleared[key] ? 'Keep' : 'Clear'
    const note = $('setFootNote')
    note.classList.remove('is-error')
    delete note.dataset.error
    syncSettingsDirty()
  })
  root.addEventListener('input', () => {
    const note = $('setFootNote')
    note.classList.remove('is-error')
    delete note.dataset.error
    syncSettingsDirty()
  })
  root.addEventListener('change', () => {
    const note = $('setFootNote')
    note.classList.remove('is-error')
    delete note.dataset.error
    syncSettingsDirty()
  })
  root.addEventListener('keydown', (event) => {
    if (!event.target.closest('[data-set-nav]')) return
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
    const tabs = [...root.querySelectorAll('[data-set-nav]')]
    const index = tabs.indexOf(document.activeElement)
    if (index < 0) return
    event.preventDefault()
    const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1
    const next = tabs[(index + step + tabs.length) % tabs.length]
    next.focus()
    showSettingsSection(next.dataset.setNav)
  })
}
/**
 * 旁白音色:按供应商列出音色、可试听一句;保存写进这部片子的 film.json。
 * 已经合成好的旁白不会自动重做——换音色只影响之后的合成。
 */
async function voiceDialog() {
  const filmState = S.scope === 'film' ? S.state : null
  if (!filmState) return
  const registry = S.library?.capabilities?.tts ?? {}
  const ready = (registry.providers ?? []).filter((provider) => provider.available)
  if (ready.length === 0) return toast(`Narration unavailable: ${formatCapReason(registry.reason ?? 'no provider configured')}`)
  const readyIds = ready.map((item) => item.id)
  let provider = [filmState.voiceProvider, registry.default].find((id) => id && readyIds.includes(id)) ?? ready[0].id
  let all = []
  let chosen = provider === filmState.voiceProvider ? filmState.voice || '' : ''
  let search = ''
  const body = document.createElement('div')
  body.innerHTML = `
    <div class="voice-head">
      <label class="muted">Provider <select class="inp" id="voiceProvider">${ready.map((item) => `<option value="${esc(item.id)}">${esc(item.label ?? item.id)}${item.protocol && item.protocol !== item.id ? ` · ${esc(item.protocol)}` : ''}</option>`).join('')}</select></label>
      <input class="inp mono" id="voiceSearch" placeholder="Search voice name or ID — or type an ID directly" autocomplete="off" spellcheck="false">
    </div>
    <p class="voice-note" id="voiceNote"></p>
    <div class="voice-list" id="voiceList"></div>`
  const list = body.querySelector('#voiceList')
  const note = body.querySelector('#voiceNote')
  const searchInput = body.querySelector('#voiceSearch')
  const providerSelect = body.querySelector('#voiceProvider')
  providerSelect.value = provider
  const paint = () => {
    const query = search.trim().toLowerCase()
    const matched = all.filter((voice) => !query || `${voice.id} ${voice.name} ${voice.language ?? ''} ${(voice.tags ?? []).join(' ')}`.toLowerCase().includes(query))
    list.innerHTML = matched.length === 0
      ? `<p class="voice-note">${all.length === 0 ? 'No built-in voice list for this provider — type a voice ID above and save.' : 'No matching voices — you can also enter a voice ID directly.'}</p>`
      : matched.map((voice) => `<div class="voice-item${voice.id === chosen ? ' on' : ''}" data-voice="${esc(voice.id)}"><b>${esc(voice.name)}</b><small>${esc(voice.id)}</small><span class="vtag">${esc(voice.words === 'native' ? 'word timings' : 'no word timings')}${voice.language ? ` · ${esc(voice.language)}` : ''}</span></div>`).join('')
  }
  const load = async () => {
    note.textContent = 'Loading voices…'
    try {
      const result = await api(`/api/tts/voices?provider=${encodeURIComponent(provider)}&limit=200`)
      all = result.voices ?? []
      note.textContent = all.length > 0 ? `${result.total ?? all.length} voices` : ''
    } catch (error) {
      all = []
      note.textContent = `Could not load voice list: ${error.message} — you can enter an ID directly.`
    }
    paint()
  }
  list.addEventListener('click', (event) => {
    const item = event.target.closest('[data-voice]')
    if (!item) return
    chosen = item.dataset.voice
    paint()
  })
  searchInput.addEventListener('input', () => {
    search = searchInput.value
    paint()
  })
  providerSelect.addEventListener('change', () => {
    provider = providerSelect.value
    chosen = ''
    void load()
  })
  const preview = async () => {
    const voice = chosen || search.trim()
    if (!voice) return toast('Pick a voice or enter a voice ID first')
    note.textContent = 'Synthesizing preview…'
    try {
      const response = await fetch('/api/tts/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, voice }),
      })
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}))
        throw new Error(detail.error ?? `HTTP ${response.status}`)
      }
      const url = URL.createObjectURL(await response.blob())
      const audio = new Audio(url)
      audio.onended = () => URL.revokeObjectURL(url)
      await audio.play()
      note.textContent = `Previewing: ${voice}`
    } catch (error) {
      note.textContent = `Preview failed: ${error.message}`
    }
  }
  const save = async () => {
    const voice = chosen || search.trim()
    if (!voice) return toast('Pick a voice or enter a voice ID first')
    try {
      const result = await api(statePath('voice'), { provider, voice })
      closeDialog()
      if (S.scope === 'film') {
        S.state = result.state
        S.progress = result.state?.progress ?? S.progress
      }
      renderAll()
      toast(`Film voice set to ${provider} · ${voice} (already-synthesized narration will not be redone automatically)`)
    } catch (error) {
      toast(`Not saved: ${error.message}`)
    }
  }
  dialog('Narration voice', body, [['Cancel', closeDialog], ['Preview', preview], ['Use this voice', save, true]])
  await load()
}

// 主题(放映室深色 / 纸面浅色):顶栏和侧栏各有一个入口,首页只有侧栏
const THEME_KEY = 'motionshot.theme'
function applyTheme(theme) {
  const dark = theme === 'dark'
  document.documentElement.dataset.theme = theme
  localStorage.setItem(THEME_KEY, theme)
  $('themeBtn').innerHTML = ic(dark ? 'i-sun' : 'i-moon')
  $('sbTheme').innerHTML = `${ic(dark ? 'i-sun' : 'i-moon', 'ic')}<span>${dark ? 'Light' : 'Dark'}</span>`
  $('sbTheme').title = `Switch to ${dark ? 'light' : 'dark'}`
}
applyTheme(localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark')
const toggleTheme = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark')
$('themeBtn').onclick = toggleTheme
$('sbTheme').onclick = toggleTheme
$('chatToggle').onclick = () => {
  // 宽屏对话栏与主区并排:点一下收起;窄屏它是浮层:点一下展开
  if (window.matchMedia('(max-width: 980px)').matches) app.classList.toggle('chat-open')
  else app.classList.toggle('chat-off')
}
// 顶栏片名旁的「⋯」:改片名、删片子
$('filmMenu').onclick = (event) => {
  const film = filmsHere().find((item) => item.name === S.film) ?? (S.film ? { name: S.film, title: S.state?.title ?? S.film } : null)
  openFilmMenu(event.currentTarget, film)
}
// 左侧栏:新建工作区、收起侧栏
$('newWorkspace').onclick = () => openDraftWorkspace()
$('importFilm').onclick = () => importFilmDialog()
const SB_KEY = 'motionshot.sidebar'
S.sbCollapsed = localStorage.getItem(SB_KEY) === 'collapsed'
syncSbToggle()
$('sbToggle').onclick = () => {
  S.sbCollapsed = !S.sbCollapsed
  localStorage.setItem(SB_KEY, S.sbCollapsed ? 'collapsed' : 'open')
  renderNav()
}
$('navStyles').onclick = () => void openStyles()
$('navAssets').onclick = () => void openAssets()
/** 素材面板属于工作区:草稿工作区点它也算"操作过",先真正建出来;风格库是库级的,不建工作区 */
async function openAssets() {
  if (S.home) return toast('Pick a workspace first')
  if (S.scope === 'styles') return toast('Assets live inside a workspace — open one from the sidebar first')
  try {
    if (!S.workspace) await ensureWorkspace()
  } catch (error) {
    return toast(`Could not create workspace: ${error.message}`)
  }
  void assetsDialog()
}
$('navGuides').onclick = () => void referencesDialog()
bindSettingsPage()
$('navSettings').onclick = () => void openSettings()

// ───────── 对话 ─────────
/** 极简 Markdown:先整体转义,再认标题、列表、表格、代码块、粗体与行内代码 */
function mdLite(text) {
  const out = []
  const lines = String(text ?? '').split('\n').map(esc)
  const inline = (line) => line.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>')
  /** 表格的一行:去掉首尾的竖线,按竖线切单元格 */
  const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => inline(cell.trim()))
  /** 表格的分隔行:只有竖线、冒号与连字符 */
  const isSeparator = (line) => line.includes('-') && /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(line)
  let list = null
  let para = []
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.join('<br>')}</p>`)
    para = []
  }
  const flushList = () => {
    if (!list) return
    // 有序列表按原文的序号写死:条目之间有空行时会被拆成好几个 <ol>,靠浏览器自动编号就全成了 1
    out.push(`<${list.tag}>${list.items.map((item) => (item.value === undefined ? `<li>${item.html}</li>` : `<li value="${item.value}">${item.html}</li>`)).join('')}</${list.tag}>`)
    list = null
  }
  for (let index = 0; index < lines.length; index++) {
    const escaped = lines[index]
    // 代码块
    if (escaped.trim().startsWith('```')) {
      flushPara()
      flushList()
      const code = []
      for (index++; index < lines.length && !lines[index].trim().startsWith('```'); index++) code.push(lines[index])
      out.push(`<pre><code>${code.join('\n')}</code></pre>`)
      continue
    }
    // 表格:一行表头 + 一行分隔 + 若干数据行
    if (escaped.includes('|') && isSeparator(lines[index + 1] ?? '')) {
      const head = cells(escaped)
      const body = []
      for (index += 2; index < lines.length && lines[index].includes('|') && lines[index].trim() !== ''; index++) body.push(cells(lines[index]))
      index--
      flushPara()
      flushList()
      const row = (tag, cellsOf) => `<tr>${cellsOf.map((cell) => `<${tag}>${cell}</${tag}>`).join('')}</tr>`
      out.push(`<div class="md-table"><table><thead>${row('th', head)}</thead><tbody>${body.map((cellsOf) => row('td', cellsOf)).join('')}</tbody></table></div>`)
      continue
    }
    const line = inline(escaped)
    const bullet = /^\s*[-*•]\s+(.*)/.exec(line)
    const numbered = /^\s*(\d+)[.、)]\s+(.*)/.exec(line)
    const heading = /^\s*(#{1,4})\s+(.*)/.exec(line)
    if (heading) {
      flushPara()
      flushList()
      out.push(`<p><b>${heading[2]}</b></p>`)
    } else if (bullet || numbered) {
      flushPara()
      const tag = bullet ? 'ul' : 'ol'
      if (!list || list.tag !== tag) {
        flushList()
        list = { tag, items: [] }
      }
      list.items.push(bullet ? { html: bullet[1] } : { html: numbered[2], value: Number(numbered[1]) })
    } else if (line.trim() === '') {
      flushPara()
      flushList()
    } else if (list) {
      const last = list.items[list.items.length - 1]
      last.html += `<br>${line}`
    } else para.push(line)
  }
  flushPara()
  flushList()
  return out.join('')
}

/** 工具调用的说法:写了哪个文件、渲了哪一段 */
function toolLabel(name, args) {
  const a = args && typeof args === 'object' ? args : {}
  const code = (value) => `<code>${esc(value)}</code>`
  switch (name) {
    case 'write_file':
      return `wrote ${code(a.file)}`
    case 'edit_file':
      return `edited ${code(a.file)}${Array.isArray(a.edits) ? ` · ${a.edits.length} spots` : ''}`
    case 'read_file':
      return `read ${code(a.film ? `${a.film}/${a.file}` : a.file)}`
    case 'delete_file':
      return `deleted ${code(a.file)}`
    case 'list_files':
      return 'listed project files'
    case 'put_film':
      return 'assembled the cut'
    case 'patch_film':
      return 'patched the cut'
    case 'patch_script':
      return 'updated the script'
    case 'get_workspace':
      return 'checked the film status'
    case 'list_references':
      return `searched references${a.query ? `: ${esc(a.query)}` : ''}`
    case 'read_reference':
      return a.ref ? `read reference ${code(a.ref)}` : `searched references${a.query ? `: ${esc(a.query)}` : ''}`
    case 'render_stills':
      if (a.src) return `rendered stills ${code(a.src)} · ${(a.ts ?? []).map((t) => String(t)).join(', ')}s`
      if (a.id) return `rendered style preview ${code(a.id)}`
      return 'rendered stills'
    case 'render_style_preview':
      return a.id ? `rendered style preview ${code(a.id)}` : 'rendered style preview'
    case 'write_style_file':
      return a.file ? `wrote ${code(a.file)}` : 'wrote style file'
    case 'list_styles':
      return 'listed styles'
    case 'read_style':
      return a.id ? `read style ${code(a.id)}` : 'listed styles'
    case 'save_style':
      return a.id ? `saved style ${code(a.id)}` : 'saved style'
    case 'render_film':
      return Array.isArray(a.range) ? `rendered a sample ${a.range.join('–')}s` : 'rendered the film'
    case 'review_film':
      return 'inspected the film'
    case 'check_film':
      return a.aspect ? `checked film (${esc(a.aspect)})` : 'checked the film'
    case 'write_shots':
      return Array.isArray(a.shots) ? `wrote ${a.shots.length} shots in parallel` : 'wrote shots in parallel'
    case 'plan_parts':
      return 'updated production parts'
    case 'propose_options':
      return a.subject === 'style' ? 'proposed style options' : 'proposed storyboard options'
    case 'save_engine':
      return 'saved reusable engine'
    case 'use_lib':
      return a.name ? `loaded library ${code(a.name)}` : 'loaded a helper library'
    case 'use_font':
      return a.name ? `loaded font ${code(a.name)}` : 'loaded a font'
    case 'set_material_usage':
      return a.file ? `marked usage for ${code(a.file)}` : 'marked material usage'
    case 'add_memory':
      return 'saved to continuity memory'
    case 'read_memory':
      return 'read continuity memory'
    case 'add_research':
      return 'logged a research fact'
    case 'read_research':
      return 'checked research facts'
    case 'recall':
      return 'recalled prior context'
    case 'make_poster':
      return 'made the poster'
    case 'deliver_assets':
      if (a.kind === 'poster') return 'made the poster'
      if (a.kind === 'subtitles') return 'exported subtitles'
      if (a.kind === 'credits') return 'wrote credits'
      return 'delivered poster, subtitles & credits'
    case 'write_credits':
      return 'wrote credits'
    case 'generate_voice':
      return a.text ? `synthesized narration “${esc(a.text.slice(0, 16))}${a.text.length > 16 ? '…' : ''}”` : 'synthesized narration'
    case 'make_audio':
      if (a.kind === 'sfx') return `sound effect${a.variant ? ` (${esc(a.variant)})` : ''}`
      if (a.kind === 'fetch') return 'used a ready-made sound'
      return `scored music${a.mood ? ` (${esc(a.mood)})` : ''}${a.seconds ? ` · ${a.seconds}s` : ''}`
    case 'make_music':
      return `scored music (${esc(a.mood)})${a.seconds ? ` · ${a.seconds}s` : ''}`
    case 'make_sfx':
      return `sound effect (${esc(a.kind)})`
    case 'get_media':
      return a.kind === 'video' ? (a.query ? `looked for video: ${esc(a.query)}` : 'looked for stock video') : a.query ? `looked for images: ${esc(a.query)}` : 'generated an image'
    case 'ask_user':
      return 'asked you a question'
    case 'request_approval':
      return `asked for your approval${STAGE[a.stage] ? ` · ${STAGE[a.stage]}` : ''}`
    case 'log_decision':
      return 'logged a decision'
    case 'create_film':
      return 'opened a new film'
    case 'update_film':
      return a.title ? `titled it ${code(a.title)}` : 'noted what this film needs'
    case 'update_workspace':
      return a.plan && !a.title && !a.background && !a.intent && !a.audience && !a.platform && !a.style && !a.goals ? 'updated the series plan' : 'updated the workspace settings'
    case 'update_plan':
      return 'updated the series plan'
    case 'mix_audio':
      return 'balanced narration against music'
    case 'export_subtitles':
      return 'exported subtitles'
    case 'list_voices':
      return a.provider ? `checked voices from ${esc(a.provider)}` : 'checked available voices'
    case 'list_materials':
      return Array.isArray(a.ts) ? `inspected video${a.file ? ` ${code(a.file)}` : ''}` : 'checked user materials'
    case 'read_video':
      return `inspected video${a.file ? ` ${code(a.file)}` : ''}`
    case 'find_audio':
      return a.query ? `looked for audio: ${esc(a.query)}` : 'looked for ready-made music and sfx'
    case 'use_audio':
      return 'used a ready-made sound'
    case 'voice_cues':
      return 'aligned narration to per-word timings'
    default:
      return esc(name)
  }
}

const MAX_TOOL_LINES = 5

/**
 * 一组工具行:默认收成一行,点开才看见每一步。新的在上,展开后先画最近几步。
 * 以前按发生的顺序画前 5 行,一轮做久了看到的是最早那几件,最近在做什么反而折在「还有 N 步…」里。
 */
function toolsGroupHtml(tools, key) {
  const shown = visibleTools(tools).reverse()
  if (!shown.length) return ''
  const open = S.openTools.has(key)
  const failed = shown.some((tool) => !tool.ok)
  const latest = shown[0]
  const latestLabel = `${toolLabel(latest.name, latest.args)}${latest.note ? ` · ${esc(latest.note)}` : ''}`
  const summary = shown.length === 1 ? latestLabel : `${shown.length} steps · ${latestLabel}`
  const lines = shown.map((tool, index) => `<div class="tline${tool.ok ? '' : ' err'}${index >= MAX_TOOL_LINES ? ' extra' : ''}"${index >= MAX_TOOL_LINES ? ' hidden' : ''}>${ic(tool.ok ? 'i-check' : 'i-x')}<span>${toolLabel(tool.name, tool.args)}${tool.note ? ` <span class="${tool.ok ? '' : 'note-err'}">· ${esc(tool.note)}</span>` : ''}</span></div>`)
  const more = shown.length > MAX_TOOL_LINES ? `<button class="tmore" type="button">${shown.length - MAX_TOOL_LINES} more…</button>` : ''
  return `<div class="tools-group${open ? ' is-open' : ''}${failed ? ' has-err' : ''}" data-tools="${esc(key)}"><button class="tools-sum" type="button" aria-expanded="${open}"><span class="tools-label">${summary}</span><span class="tools-n">${open ? 'Collapse' : 'Expand'}</span></button><div class="tools-list"${open ? '' : ' hidden'}>${lines.join('')}${more}</div></div>`
}

const thumbsHtml = (images) => (images?.length ? `<div class="thumbs">${images.map((url) => `<img src="${esc(url)}" alt="" loading="lazy">`).join('')}</div>` : '')

/** 最近一次产出的关键帧(给确认卡配图);只认 render_stills,review_film 回的是整片联系表 */
function recentStills() {
  const items = [...(scopeState()?.conversation ?? []), ...S.live]
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]
    if (item.kind !== 'agent') continue
    const images = (item.tools ?? []).filter((tool) => tool.name === 'render_stills').flatMap((tool) => tool.images ?? [])
    if (images.length) return images.slice(0, 3)
  }
  return []
}

/** agent 头像:同一组消息只出现一次 */
const agentAvatar = '<span class="av" aria-hidden="true"><svg><use href="#i-mark"/></svg></span>'

const agentHasContent = (item) => Boolean(item.text?.trim()) || visibleTools(item.tools).length > 0 || Boolean(item.images?.length)

/** 一份用量的一行字:输入 / 输出 / 缓存命中 / 共 / 用时;估得出费用就再带一句 */
const usageText = (u) => {
  const n = (value) => Number(value ?? 0).toLocaleString()
  const cost = typeof u.cost === 'number' ? ` · ~${u.currency ?? 'USD'} ${u.cost >= 1 ? u.cost.toFixed(2) : u.cost.toFixed(4)}` : ''
  return `in ${n(u.promptTokens)} · out ${n(u.completionTokens)} · cache ${n(u.cachedTokens)} · total ${n(u.totalTokens)} · ${fmt(u.elapsedMs / 1000)}${cost}`
}

/** 每轮用量相加:对话小字的悬停说明与概览页的累计都用它;有一轮没价格就不给累计费用 */
const usageSum = (rounds) => {
  const acc = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, elapsedMs: 0 }
  let cost = 0
  let currency
  let priced = rounds.length > 0
  for (const entry of rounds) {
    const u = entry.usage
    acc.requests += u.requests
    acc.promptTokens += u.promptTokens
    acc.completionTokens += u.completionTokens
    acc.cachedTokens += u.cachedTokens
    acc.totalTokens += u.totalTokens
    acc.elapsedMs += u.elapsedMs
    if (typeof u.cost === 'number') {
      cost += u.cost
      currency = currency ?? u.currency
    } else priced = false
  }
  return priced ? { ...acc, cost, ...(currency ? { currency } : {}) } : acc
}

/** 这一轮花掉的 token 与耗时:接在这一轮最后一条消息下面的一行小字;悬停看请求次数与累计 */
function usageLineHtml(u) {
  const rounds = scopeState()?.roundUsage ?? []
  const title = [`This round: ${Number(u.requests ?? 0).toLocaleString()} requests — ${usageText(u)}`, rounds.length ? `All ${rounds.length} rounds: ${usageText(usageSum(rounds))}` : ''].filter(Boolean).join('\n')
  return `<div class="m-usage" title="${esc(title)}">This round: ${usageText(u)}</div>`
}

/** 连续的 agent 消息并成一组;空消息直接丢掉,免得留下没有内容的光头 */
function chatGroups(items) {
  const groups = []
  for (const item of items) {
    let placed = false
    if (item.kind === 'user') {
      if (String(item.text ?? '').trim() || item.targets?.length) {
        groups.push({ kind: 'user', item, extras: [] })
        placed = true
      }
    } else if (item.kind === 'auto') {
      // 托管替用户答的那一句:单独一条,标清楚不是用户自己说的
      groups.push({ kind: 'auto', item, extras: [] })
      placed = true
    } else if (item.kind === 'error') {
      // 这一轮停下来的原因:单独一条,刷新回来也看得到
      groups.push({ kind: 'error', item, extras: [] })
      placed = true
    } else if (agentHasContent(item)) {
      const last = groups[groups.length - 1]
      if (last?.kind === 'agent') last.items.push(item)
      else groups.push({ kind: 'agent', items: [item], extras: [] })
      placed = true
    }
    // 这一轮的用量接在这一轮最后一条消息下面;这一轮没留下看得见的消息就单起一行
    if (!item.usage) continue
    const last = groups[groups.length - 1]
    if (placed && last) last.extras.push(usageLineHtml(item.usage))
    else groups.push({ kind: 'usage', item })
  }
  return groups
}

function chatGroupHtml(group, groupIndex = 0) {
  if (group.kind === 'usage') return usageLineHtml(group.item.usage)
  if (group.kind === 'auto') {
    const item = group.item
    return `<div class="m-user m-auto"><div><span class="m-who">Autopilot · ${esc(item.label ?? 'reply')}</span>${mdLite(item.text)}</div></div>${group.extras.join('')}`
  }
  if (group.kind === 'user') {
    const item = group.item
    const refs = item.targets?.length
      ? `<div class="m-refs">${item.targets.map((target) => `<span>${esc(targetLabel(target))}${targetSub(target) ? ` · ${esc(targetSub(target))}` : ''}</span>`).join('')}</div>`
      : ''
    return `<div class="m-user"><div><span class="m-who">You</span>${mdLite(item.text)}${refs}</div></div>${group.extras.join('')}`
  }
  if (group.kind === 'error') {
    // 这一轮为什么停下:单独一行,和 agent 正文左对齐;刷新回来也还在,不会只剩一句「停止了」
    return `<div class="m-error"><div class="errbox">${esc(group.item.text)}</div></div>${group.extras.join('')}`
  }
  const body = group.items.map((item, itemIndex) => `${item.text?.trim() ? `<div class="md">${mdLite(item.text)}</div>` : ''}${toolsGroupHtml(item.tools, `${groupIndex}:${itemIndex}`)}${item.images?.length ? thumbsHtml(item.images) : ''}`).join('')
  const who = group.items.length || group.extras.length ? '<span class="m-who">Assistant</span>' : ''
  return `<div class="m-agent">${agentAvatar}<div class="m-body">${who}${body}${group.extras.join('')}</div></div>`
}

/** 这一轮正在做什么:说人话,而不是一句「正在办…」 */
const TOOL_VERBS = {
  get_workspace: 'reading the workspace',
  write_file: 'writing a file',
  edit_file: 'editing a file',
  read_file: 'reading a file',
  delete_file: 'deleting a file',
  list_files: 'listing project files',
  put_film: 'assembling the cut',
  patch_film: 'patching the cut',
  patch_script: 'updating the script',
  list_references: 'searching references',
  read_reference: 'reading references',
  render_stills: 'rendering stills',
  render_style_preview: 'rendering style preview',
  write_style_file: 'writing a style file',
  list_styles: 'listing styles',
  read_style: 'reading styles',
  save_style: 'saving the style',
  render_film: 'rendering the film',
  review_film: 'inspecting the film',
  check_film: 'checking the film',
  write_shots: 'writing shots in parallel',
  plan_parts: 'planning production parts',
  propose_options: 'preparing options for you',
  save_engine: 'saving reusable engine',
  use_lib: 'loading a helper library',
  use_font: 'loading a font',
  set_material_usage: 'updating material usage',
  add_memory: 'saving continuity memory',
  read_memory: 'reading continuity memory',
  add_research: 'logging research facts',
  read_research: 'reading research facts',
  recall: 'recalling context',
  make_poster: 'making the poster',
  deliver_assets: 'preparing deliverables',
  write_credits: 'writing credits',
  generate_voice: 'synthesizing narration',
  list_voices: 'listing available voices',
  voice_cues: 'aligning narration timings',
  make_audio: 'producing audio',
  find_audio: 'searching audio libraries',
  make_music: 'scoring music',
  make_sfx: 'making sound effects',
  use_audio: 'fetching audio',
  list_materials: 'checking materials',
  read_video: 'inspecting video frames',
  get_media: 'fetching media',
  ask_user: 'preparing a question for you',
  request_approval: 'preparing changes for you to confirm',
  log_decision: 'logging a decision',
  create_film: 'creating a film',
  update_film: 'updating the film brief',
  update_workspace: 'updating the workspace',
  update_plan: 'updating the series plan',
  mix_audio: 'mixing audio',
  export_subtitles: 'exporting subtitles',
}

/** 字符数给人看:过千就折成 "12.3k" */
function charsText(chars) {
  return chars >= 10_000 ? `${(chars / 1000).toFixed(1)}k chars` : `${chars} chars`
}

/**
 * 这一步是不是真的没动静了:进度事件只在有字节时才来,
 * 所以服务端报的空档加上本地又过去的时间,才是此刻真实的空档。
 */
function streamStalled(running) {
  const stream = running?.stream
  if (!stream?.bytes) return false
  const quiet = (stream.idleMs ?? 0) + (running.streamAt ? Date.now() - running.streamAt : 0)
  return quiet >= 15_000
}

/** 在途的模型请求:在等响应、还是在写什么。一个字节都没来时别装作在写 */
function modelLabel(running) {
  const stream = running.stream
  if (!stream) return 'Thinking about the next step'
  const tail = stream.continuations > 0 ? ` (continuation ${stream.continuations})` : ''
  // 卡住了只说一句状态,秒数留在右侧那一个地方,免得同一行出现两个互相打架的数字
  const idle = streamStalled(running) ? ' · no new content' : ''
  if (!stream.bytes) return `Waiting for the model${tail}`
  if (stream.tool) {
    const verb = TOOL_VERBS[stream.tool.name] ?? stream.tool.name
    return `${verb[0].toUpperCase()}${verb.slice(1)}${stream.tool.target ? ` ${stream.tool.target}` : ''} · ${charsText(stream.chars)}${tail}${idle}`
  }
  // 有字节却还没出正文:推理模型在思考(思考走单独的字段,不进正文)
  if (!stream.chars && stream.thinkingChars > 0) return `Model is thinking · ${charsText(stream.thinkingChars)} so far${tail}${idle}`
  return `Model is writing · ${charsText(stream.chars)}${tail}${idle}`
}

/** 这一步的预期:平时多久、现在是不是慢得离谱;没有历史就不说 */
function typingHint() {
  const running = S.inflight
  if (running?.kind !== 'model' || !running.typicalMs) return ''
  const usual = Math.max(1, Math.round(running.typicalMs / 1000))
  if (Date.now() - running.at > Math.max(running.typicalMs * 3, 60_000)) {
    return `Much slower than usual (normally ${usual}s) · switch to medium to speed up`
  }
  return `Usually ~${usual}s`
}

function typingLabel() {
  if (S.offline) return 'Connection lost, reconnecting'
  // 在途的一步优先:工具开工、模型在途都说清楚,不拿上一件做完的事冒充"正在做"
  const running = S.inflight
  if (running?.kind === 'tool') {
    const verb = TOOL_VERBS[running.name] ?? 'moving on'
    return `${verb[0].toUpperCase()}${verb.slice(1)}${toolProgressText(running)}`
  }
  if (running?.kind === 'model') return modelLabel(running)
  const last = S.live[S.live.length - 1]
  if (last?.kind === 'agent' && last.tools?.length) {
    const tool = [...last.tools].reverse().find((item) => item.ok !== false) ?? last.tools[last.tools.length - 1]
    const verb = TOOL_VERBS[tool.name] ?? 'moving on'
    return `${verb[0].toUpperCase()}${verb.slice(1)}`
  }
  if (last?.kind === 'agent' && last.text) return 'Continuing'
  return 'Making sense of what you said'
}

const typingHtml = () => `<div class="typing" role="status"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="typing-label">${esc(typingLabel())}</span><span class="typing-meta"><span class="typing-hint" id="typingHint">${esc(typingHint())}</span><span class="typing-time mono" id="typingTime"></span></span></div>`

/** 空对话:先说清楚这里能做什么,不做成一条警示框 */
function chatEmptyHtml(st) {
  if (st?.llm === false || S.library?.llm === false) {
    return '<div class="chat-empty"><p><b>No model configured yet</b></p><p>You can only browse what is already here. Set a model under “Settings” at the bottom left; it takes effect immediately after saving.</p></div>'
  }
  if (S.scope === 'styles') {
    return '<div class="chat-empty"><p><b>Build a style of your own</b></p><p>Say the feeling you want: palette, type, rhythm. The agent paints a real style board, revises it against your words, and the finished one goes into the style library for every film to use.</p></div>'
  }
  if (S.scope === 'workspace') {
    return `<div class="chat-empty"><p><b>Talk this workspace through first</b></p><p>What it makes, for whom, in what tone. When you want a film, just say “make a film that…” and the agent brings the plan along.${S.wstate?.draft ? ' This workspace is not saved yet: the first message you send makes it real.' : ''}</p></div>`
  }
  return '<div class="chat-empty"><p><b>Tell the agent what you want to make</b></p><p>Topic, audience, length and framing — or tap one of the examples on the stage.</p></div>'
}

/** 名字:列表里读得到就用显示名,读不到退回文件夹名 */
function filmLabel(name) {
  const entry = S.library?.workspaces.find((item) => item.name === S.workspace)
  return entry?.films.find((item) => item.name === name)?.title || name
}

/** agent 在这一层新开了一部片子:把「开好了、在哪」说清楚,进不进去由人点 */
function filmHandoffHtml(name) {
  const title = filmLabel(name)
  const where = S.scope === 'workspace' ? 'this workspace' : 'this film'
  return `<div class="card-q qcard film-open"><span class="q-tag">${ic('i-film')}New film ready</span><div class="subtle">“${esc(title)}” has been created, while this chat stays in ${where}. Click below when you are ready to jump in.</div><div class="q-actions"><button class="btn btn-dark q-strong" data-open-film="${esc(name)}">Open “${esc(title)}”</button></div></div>`
}

/** 确认卡上勾了哪些候选:可以多选,点「确认」一起答复 */
const askPicked = new Set()
/** agent 偶尔把整段候选用 <item> 包在一个参数里:这里统一拆开,旧对话里存下的也照样显示 */
const askOptions = (pause) => [...new Set((pause.options ?? [])
  .flatMap((option) => String(option).split(/<\/?item[^>]*>|\r?\n/i))
  .map((option) => option.trim().replace(/^[-*•]\s+/, '').trim())
  .filter(Boolean))]

/** 确认卡的选项:批准卡是「批准 / 不批准」;提问卡是候选(可多选)+ 确认 + 自己写,没有候选时是确认 + 自己写 */
function askActionsHtml(pause) {
  if (pause.kind === 'approval') return `<button class="btn btn-dark q-opt q-strong" data-answer="Approve" data-choice="approve">Approve</button><button class="btn q-opt q-alt" data-answer="Not approved — I want changes" data-choice="reject">Not approved — I want changes</button>`
  const options = askOptions(pause)
  // 开放问题(agent 没给候选)也要有个能按的按钮:确认它的理解,或者自己写
  if (options.length === 0) return `<div class="q-foot"><button class="btn btn-dark q-strong" data-answer="Confirmed">Confirm</button><button class="btn q-opt q-alt" data-type="">I have other ideas — let me type</button></div>`
  const picks = options.map((option) => `<button class="btn q-opt q-check${askPicked.has(option) ? ' on' : ''}" data-pick="${esc(option)}" aria-pressed="${askPicked.has(option)}">${esc(option)}</button>`).join('')
  return `${picks}<div class="q-foot"><button class="btn btn-dark q-strong" data-confirm>Confirm${askPicked.size ? ` (${askPicked.size})` : ''}</button><button class="btn q-opt q-alt" data-type="">I have other ideas — let me type</button></div>`
}

/** 确认卡本体:浮在画面上那份与对话栏里那份共用同一份;浮层那份带收起按钮 */
function askCardHtml(pause, options = {}) {
  if (pause.kind === 'approval' && pause.stage === 'look') return lookAskCardHtml(pause, Boolean(options.overlay))
  const approval = pause.kind === 'approval'
  const stills = recentStills()
  const collapse = options.overlay
    ? '<button class="q-mini-btn" type="button" data-ask-toggle title="Collapse the confirm card and watch the film" aria-label="Collapse the confirm card">Collapse</button>'
    : ''
  return `<div class="card-q qcard"><div class="q-head"><span class="q-tag">${ic('i-wand')}Your call · ${approval ? (STAGE[pause.stage] ?? 'approval') : 'answer'}</span>${collapse}</div><div class="subtle">${mdLite(pause.question)}</div>${stills.length ? thumbsHtml(stills) : ''}<div class="q-actions">${askActionsHtml(pause)}</div></div>`
}

// ───────── 方案/风格选择:主区是版本页,对话栏列候选 + 确认卡 ─────────
const PLAN_NAMES = ['A', 'B', 'C']
const planName = (index) => `Option ${PLAN_NAMES[index] ?? index + 1}`
const styleName = (index) => `Style ${PLAN_NAMES[index] ?? index + 1}`
const planSeconds = (plan) => (plan?.shots ?? []).reduce((sum, shot) => sum + (Number(shot.seconds) || 0), 0)

/** 对话栏里的候选:点一个,主区就换成那一版 */
function planCardsHtml(pause) {
  const styles = pause.styles ?? []
  const count = styles.length || pause.plans?.length || 1
  S.planIndex = Math.min(S.planIndex, count - 1)
  if (styles.length) {
    return `<div class="planlist">${styles.map((style, index) => `<button class="plancard${index === S.planIndex ? ' on' : ''}" data-plan="${index}"><span><b>${styleName(index)}</b>${style.recommended ? '<em>Recommended</em>' : ''}</span><small>${esc(style.name)}${style.summary ? ` · ${esc(style.summary)}` : ''}</small></button>`).join('')}</div>`
  }
  const plans = pause.plans ?? []
  return `<div class="planlist">${plans.map((plan, index) => {
    const seconds = planSeconds(plan)
    return `<button class="plancard${index === S.planIndex ? ' on' : ''}" data-plan="${index}"><span><b>${planName(index)}</b>${plan.recommended ? '<em>Recommended</em>' : ''}</span><small>${esc(plan.title)} · ${plan.shots.length} shots${seconds ? ` · ${Math.round(seconds)}s` : ''}</small></button>`
  }).join('')}</div>`
}

/** 对话栏里的确认卡:用当前正在看的那一版 */
function planAskHtml(pause) {
  const styles = pause.styles ?? []
  const count = styles.length || pause.plans?.length || 1
  S.planIndex = Math.min(S.planIndex, count - 1)
  if (styles.length) {
    const style = styles[S.planIndex]
    const label = style ? `${styleName(S.planIndex)} · ${style.name}` : ''
    return `<div class="card-q qcard"><span class="q-tag">${ic('i-wand')}Your call · pick a style</span><div class="subtle">${mdLite(pause.question)}</div><div class="q-actions"><button class="btn btn-dark q-opt q-strong" data-answer="${esc(label)}" data-choice="${esc(style?.id ?? '')}">Use this style</button><button class="btn q-opt q-alt" data-type="Rework this one:">Have the agent rework this one</button></div></div>`
  }
  const plan = pause.plans?.[S.planIndex]
  const label = plan ? `${planName(S.planIndex)} · ${plan.title}` : ''
  return `<div class="card-q qcard"><span class="q-tag">${ic('i-wand')}Your call · pick an option</span><div class="subtle">${mdLite(pause.question)}</div><div class="q-actions"><button class="btn btn-dark q-opt q-strong" data-answer="${esc(label)}" data-choice="${esc(plan?.id ?? '')}">Use this option</button><button class="btn q-opt q-alt" data-type="Rework this one:">Have the agent rework this one</button></div></div>`
}

/** 颜色 → [r,g,b];认不出的颜色返回 null(模型给的色值不一定是合法 CSS);带透明度的那两位不看 */
function rgbOf(color) {
  const text = String(color ?? '').trim()
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(text)
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/i.exec(text)
  if (short) return short.slice(1).map((part) => parseInt(part + part, 16))
  if (long) return long.slice(1).map((part) => parseInt(part, 16))
  return null
}

function luminanceOf(color) {
  const rgb = rgbOf(color)
  if (!rgb) return null
  const [r, g, b] = rgb.map((value) => {
    const c = value / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** 在底色上读得清的字色:色板里挑一个对比最强的,都不行就用白/黑 */
function inkOn(background, palette) {
  const base = luminanceOf(background)
  if (base === null) return '#f5f2ea'
  let best = { color: '#ffffff', ratio: 0 }
  for (const candidate of [...palette.slice(1), '#ffffff', '#111111']) {
    const value = luminanceOf(candidate)
    if (value === null) continue
    const ratio = (Math.max(base, value) + 0.05) / (Math.min(base, value) + 0.05)
    if (ratio > best.ratio) best = { color: candidate, ratio }
  }
  return best.color
}

/** 字体名写成 CSS 字体栈:名字里的引号先去掉,免得把 style 属性弄断 */
function fontStack(name, fallback) {
  const clean = String(name ?? '').replace(/["'\\]/g, '').trim()
  return clean ? `"${clean}", ${fallback}` : fallback
}

/** 颜色名换成 #rrggbb;认不出返回 null */
function hexOf(color) {
  const rgb = rgbOf(color)
  return rgb ? `#${rgb.map((value) => value.toString(16).padStart(2, '0')).join('')}` : null
}

/** 带透明度的同色;认不出的颜色当作透明,不让一个坏色值把整层背景弄没 */
function tint(color, alpha) {
  const hex = hexOf(color)
  if (!hex) return 'transparent'
  return `${hex}${Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, '0')}`
}

/** 按名字定死的星尘:同一版风格每次都一样,切换版本才变,不闪 */
function dustLayer(seed, colors) {
  let hash = 2166136261
  for (const char of String(seed)) hash = Math.imul(hash ^ char.codePointAt(0), 16777619) >>> 0
  const next = () => {
    hash = (Math.imul(hash, 1664525) + 1013904223) >>> 0
    return hash / 4294967296
  }
  const layers = []
  for (let i = 0; i < 26; i += 1) {
    const x = (next() * 100).toFixed(1)
    const y = (next() * 100).toFixed(1)
    const r = (0.4 + next() * 1.9).toFixed(1)
    const color = colors[i % colors.length] ?? '#ffffff'
    layers.push(`radial-gradient(circle at ${x}% ${y}%, ${tint(color, 0.14 + next() * 0.42)} 0 ${r}px, transparent calc(${r}px + 0.7px))`)
  }
  return layers
}

/** 样张右上角那行大字:取名字里最有代表性的一半的头两个字,当排版样字 */
function ghostWord(name) {
  const text = String(name ?? '').replace(/[（(][^)）]*[)）]/g, '').trim()
  const tail = text.split('·').pop()?.trim() || text
  return Array.from(tail).slice(0, 2).join('')
}

/**
 * 风格示意:拿这一版自己的底色、强调色和字体画一张 16:9 的样张。
 * 不渲染、不落盘,切换版本立刻换一张——比只有色块直观,又不花几十秒去渲一帧。
 */
function styleFrameHtml(style) {
  const palette = (style.palette ?? []).filter((color) => rgbOf(color))
  const background = palette[0] ?? '#141412'
  const accent = palette[2] ?? palette[1] ?? '#d79a3a'
  const second = palette[3] ?? palette[1] ?? accent
  const ink = inkOn(background, palette)
  const summary = String(style.summary ?? '').trim()
  const line = summary.length > 64 ? `${summary.slice(0, 64)}…` : summary
  // 一束主光 + 一片副光 + 一道斜掠的光带 + 星尘:固定几层,任何色板都能画出「有画面」的一张
  const field = [
    `radial-gradient(115% 95% at 76% 14%, ${tint(accent, 0.34)} 0%, transparent 62%)`,
    `radial-gradient(95% 85% at 8% 90%, ${tint(second, 0.26)} 0%, transparent 58%)`,
    `linear-gradient(104deg, transparent 32%, ${tint(accent, 0.15)} 45%, transparent 57%)`,
    ...dustLayer(style.name, [accent, second]),
  ].join(',')
  const fonts = `--sf-display:${esc(fontStack(style.type?.display, 'var(--serif)'))};--sf-body:${esc(fontStack(style.type?.body, 'var(--sans)'))};--sf-mono:${esc(fontStack(style.type?.mono, 'var(--mono)'))}`
  // 这一版取自外部风格包:直接盖它的成片画面。取不到(包卸了、图没了)就撤掉,退回下面画的这张示意
  const photo = style.from
    ? `<img class="sf-photo" src="/api/style-frame/${encodeURIComponent(style.from)}" alt="" loading="lazy" onerror="this.remove()">`
    : ''
  return `<div class="style-frame" role="img" aria-label="Style preview: ${esc(style.name)}" style="background-color:${esc(background)};background-image:${esc(field)};color:${esc(ink)};--sf-accent:${esc(accent)};${fonts}">
      <b class="sf-word" aria-hidden="true">${esc(ghostWord(style.name))}</b>
      <span class="sf-top"><i></i>Style preview<b>16:9</b></span>
      <div class="sf-lower">
        <b class="sf-title">${esc(style.name)}</b>
        ${line ? `<p class="sf-sub">${esc(line)}</p>` : ''}
      </div>
      ${photo}
    </div>`
}

/** 风格板:左边一张按这一版色板画的样张,右边色板、节奏与字体,参考图垫底 */
function styleBoardHtml(style) {
  const refs = style.references ?? []
  // 认不出的色值不画:空 chip 只会让人以为界面坏了
  const chips = (style.palette ?? []).filter((color) => rgbOf(color))
  const fonts = {
    display: fontStack(style.type?.display, 'var(--serif)'),
    body: fontStack(style.type?.body, 'var(--sans)'),
    mono: fontStack(style.type?.mono, 'var(--mono)'),
  }
  const typeRows = [
    style.type?.display ? `<div><em>Display</em><b style="font-family:${esc(fonts.display)}">${esc(style.type.display)}</b></div>` : '',
    style.type?.body ? `<div><em>Body</em><span style="font-family:${esc(fonts.body)}">${esc(style.type.body)}</span></div>` : '',
    style.type?.mono ? `<div><em>Mono</em><code style="font-family:${esc(fonts.mono)}">${esc(style.type.mono)}</code></div>` : '',
  ].join('')
  return `<div class="style-board">
    ${styleFrameHtml(style)}
    <div class="style-side">
      <div class="style-palette">${chips.map((color) => `<span class="swatch" title="${esc(color)}"><i style="background:${esc(color)}"></i><b>${esc(color)}</b></span>`).join('')}</div>
      ${style.motion ? `<p class="style-motion"><em>Motion</em>${esc(style.motion)}</p>` : ''}
      ${typeRows ? `<div class="style-type">${typeRows}</div>` : ''}
    </div>
    ${refs.length ? `<div class="style-refs">${refs.map((ref) => `<img src="${fileUrl(ref)}" alt="" loading="lazy" onerror="this.remove()">`).join('')}</div>` : ''}
  </div>`
}

/** 主区的风格版本页:切换 + 当前风格板 */
function renderStyleOptions(pause) {
  const box = $('plans')
  const styles = pause.styles ?? []
  if (!styles.length) return box.replaceChildren()
  if (S.planIndex >= styles.length) S.planIndex = 0
  const style = styles[S.planIndex]
  box.innerHTML = `
    <div class="pl-top">
      <span class="pl-label">Style options</span>
      <div class="seg">${styles.map((item, index) => `<button class="${index === S.planIndex ? 'on' : ''}" data-plan="${index}">${styleName(index)}</button>`).join('')}</div>
      <span class="pl-rec">${style.recommended ? 'Agent recommends this one' : ''}</span>
    </div>
    <div class="pl-head">
      <h2>Style ${S.planIndex + 1} / ${styles.length} · ${esc(style.name)}${style.recommended ? '<em> (Recommended)</em>' : ''}</h2>
      ${style.summary ? `<p>${esc(style.summary)}</p>` : ''}
    </div>
    ${styleBoardHtml(style)}
    <div class="pl-transport"><span class="pl-note">Storyboard comes next once a style is chosen</span></div>`
}

/** 已选风格的静态页:选定之后主区停在这里,直到有分镜/静帧 */
function renderStylePage(style) {
  $('plans').innerHTML = `<div class="pl-top"><span class="pl-label">Selected style</span><span class="pl-rec">Your choice</span></div><div class="pl-head"><h2>${esc(style.name)}</h2>${style.summary ? `<p>${esc(style.summary)}</p>` : ''}</div>${styleBoardHtml(style)}`
}

/** 主区的分镜版本页:版本切换、方案标题与说明、示意画面、预览控制条、四条轨道 */
function renderPlans(pause, options = {}) {
  const box = $('plans')
  const decided = options.decided === true
  const plans = decided ? [options.plan] : (pause.plans ?? [])
  if (!plans.length) return box.replaceChildren()
  const index = decided ? 0 : Math.min(S.planIndex, plans.length - 1)
  if (!decided) S.planIndex = index
  const plan = plans[index]
  const total = planSeconds(plan)
  const size = S.state?.film ? `${S.state.film.width}×${S.state.film.height}` : ''
  const lane = (kind, name, cells) => `<div class="pl-lane ${kind}"><span class="name">${name}</span><span class="cells">${cells}</span></div>`
  // 时间刻度:整片平均分五段,标到秒
  const clock = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`
  const ruler = total > 0 ? `<div class="pl-ruler">${Array.from({ length: 6 }, (_, i) => `<span>${clock((total * i) / 5)}</span>`).join('')}</div>` : ''
  // 每镜的关键帧:render_stills 按 shots/<id>.html 记在库里的素材索引里(调用键 shot:<镜头 id>)
  const stillOf = (shot, i) => S.state?.stillsByShot?.[shot.id ?? String(i + 1).padStart(2, '0')]?.[0] ?? ''
  const wall = plan.shots.some((shot, i) => stillOf(shot, i))
  const wallHtml = `<div class="pl-wall">${plan.shots.map((shot, i) => {
    const id = shot.id ?? String(i + 1).padStart(2, '0')
    const ref = stillOf(shot, i)
    return `<figure class="${ref ? '' : 'empty'}">${ref ? `<img src="${fileUrl(ref)}" alt="" loading="lazy" onerror="this.closest('figure').classList.add('empty');this.style.display='none'">` : `<span>${esc(id)}</span>`}<figcaption><b>${esc(id)}</b>${esc(shot.title)}${shot.seconds ? `<i>${Math.round(shot.seconds * 10) / 10}s</i>` : ''}</figcaption></figure>`
  }).join('')}</div>`
  box.innerHTML = `
    <div class="pl-top">
      <span class="pl-label">${decided ? 'Selected option' : 'Storyboard options'}</span>
      ${plans.length > 1 ? `<div class="seg">${plans.map((item, i) => `<button class="${i === index ? 'on' : ''}" data-plan="${i}">${planName(i)}</button>`).join('')}</div>` : ''}
      ${decided ? `<button class="btn btn-compact" data-shots${S.state?.busy || S.streaming ? ' disabled' : ''} title="Split these shots across parallel writers; then let the agent assemble the cut, voice, and render">${ic('i-film')}Write shots in parallel</button>` : ''}
      <span class="pl-rec">${decided ? 'Your choice' : plan.recommended ? 'Agent recommends this one' : ''}</span>
    </div>
    <div class="pl-head">
      <h2>${decided ? 'Option' : `Option ${index + 1} / ${plans.length}`} · ${esc(plan.title)}${!decided && plan.recommended ? '<em> (Recommended)</em>' : ''}</h2>
      <p>${esc(plan.summary)}</p>
      ${options.style ? `<div class="pl-style"><span>Style · ${esc(options.style.name)}</span>${(options.style.palette ?? []).map((color) => `<i style="background:${esc(color)}"></i>`).join('')}</div>` : ''}
    </div>
    ${wall ? wallHtml : `<div class="pl-stage">
      <span class="pl-spec tl">PREVIEW // ${esc(plan.title)}</span>
      ${size ? `<span class="pl-spec tr">${esc(size)}</span>` : ''}
      <span class="pl-spec bl">${decided ? 'Wireframe preview · building from this' : 'Wireframe preview · builds once selected'}</span>
      <span class="pl-spec br">${total ? `${Math.round(total)}s · ` : ''}${plan.shots.length} ${plan.shots.length === 1 ? 'shot' : 'shots'}</span>
      <div class="pl-ring"></div>
      <div class="pl-wire"><span class="w-base"></span><span class="w-body"></span><span class="w-scan"></span></div>
      ${plan.stills?.length ? `<img class="pl-still" src="${fileUrl(plan.stills[0])}" alt="">` : ''}
    </div>`}
    <div class="pl-transport">
      <span class="tc mono">00:00.0 / ${fmt(total)}</span>
      <span class="pl-ctl" aria-hidden="true"><i>|◁</i><i>‹</i><b>▶</b><i>›</i><i>▷|</i></span>
      <span class="pl-zoom" aria-hidden="true"></span>
      <span class="pl-vol" aria-hidden="true">${ic('i-vol', 'ic')}</span>
      <span class="pl-note">${wall ? 'Storyboard wall · keyframes from each shot' : decided ? 'Selected · keyframes will appear here' : 'Nothing renders until you pick an option'}</span>
    </div>
    <div class="pl-tracks">
      ${ruler}
      ${lane('pic', 'Visual', plan.shots.map((shot, i) => `<span class="${i === 0 ? 'on' : ''}" style="flex:${Number(shot.seconds) || 1}" title="${esc(shot.say ? `${shot.title}: ${shot.say}` : shot.title)}"><b>Shot ${esc(shot.id ?? String(i + 1).padStart(2, '0'))}</b><i>${esc(shot.title)}</i></span>`).join(''))}
      ${lane('sub', 'Captions', plan.subtitles?.length ? plan.subtitles.map((line) => `<span style="flex:1" title="${esc(line)}">${esc(line)}</span>`).join('') : '<span class="empty" style="flex:1">No captions in this option</span>')}
      ${lane('vox', 'Voice', plan.voice?.length ? plan.voice.map((line) => `<span style="flex:1" title="${esc(line)}">${esc(line)}</span>`).join('') : '<span class="empty" style="flex:1">No narration in this option</span>')}
      ${lane('mus', 'Music', plan.music ? `<span style="flex:1" title="${esc(plan.music)}">${esc(plan.music)}</span>` : '<span class="empty" style="flex:1">Music not chosen yet</span>')}
    </div>`
}

/** 主区该显示哪一版:待定的提案优先,其次是用户已选的决定 */
function renderDecisionView(view) {
  if (view.styles) return renderStyleOptions(view)
  if (view.plan) return renderPlans({}, { decided: true, plan: view.plan, style: view.style })
  if (view.style) return renderStylePage(view.style)
  return renderPlans(view)
}

/** 切换版本:待定提案只换预览,不改决定 */
function pickPlan(index) {
  S.planIndex = index
  const pause = S.streaming ? S.livePause : S.state?.pending
  if (!pause) return
  if (pause.styles?.length) renderStyleOptions(pause)
  else if (pause.plans?.length) renderPlans(pause)
  renderChat()
}

function renderChat() {
  const st = scopeState()
  const box = $('msgs')
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120
  const items = [...(st?.conversation ?? []), ...S.live]
  const groups = chatGroups(items)
  const pause = S.streaming ? S.livePause : st?.pending
  // 确认卡、报错、这一轮的状态都接在最后一组 agent 消息里:不再多长一个空头像
  const appendToAgent = (html) => {
    const last = groups[groups.length - 1]
    if (last?.kind === 'agent') last.extras.push(html)
    else groups.push({ kind: 'agent', items: [], extras: [html] })
  }
  if (pause?.plans?.length || pause?.styles?.length) appendToAgent(`${planCardsHtml(pause)}${planAskHtml(pause)}`)
  else if (pause) appendToAgent(askCardHtml(pause))
  // 新开的片子不跳过去:在这一层的对话里留一张卡,人点了才切
  if (S.pendingFilm && !S.streaming && !S.home) appendToAgent(filmHandoffHtml(S.pendingFilm))
  if (S.liveError) appendToAgent(`<div class="errbox">${esc(S.liveError)}</div>`)
  if (S.streaming) appendToAgent(typingHtml())
  box.innerHTML = groups.length ? groups.map((group, index) => chatGroupHtml(group, index)).join('') : chatEmptyHtml(st)
  if (nearBottom || S.streaming) box.scrollTop = box.scrollHeight
  if (S.streaming) startChatClock()
  else stopChatClock()
  const live = $('live')
  live.hidden = !(S.streaming || st?.pending)
  if (!live.hidden) {
    live.classList.toggle('wait', !S.streaming)
    live.querySelector('span').textContent = S.streaming ? 'Working' : 'Waiting on you'
  }
  const where = S.scope === 'workspace' ? 'Workspace' : S.scope === 'styles' ? 'Style Library' : 'This film'
  $('chatSub').textContent = S.scope === 'styles' ? 'Style Library' : st?.title ? `${st.title} · ${where}` : S.scope === 'workspace' ? 'Workspace chat' : 'Your director copilot'
  renderComposer()
}

// ───────── 输入框:跟着内容长高、发送按钮状态、模型选择 ─────────
/** 输入框跟着内容长高,到上限就自己滚动;没内容或没配模型时发送按钮是灰的 */
function syncDraft() {
  const box = $('draft')
  if (!box) return
  box.style.height = 'auto'
  box.style.height = `${Math.min(box.scrollHeight, 168)}px`
  const send = $('send')
  if (send) send.disabled = !S.library?.llm || box.value.trim() === ''
}

/** 模型列表:各家入口的模型并成一张表;读不到就只留现在用的,菜单里可以直接输入 */
const EFFORT_LABELS = { low: 'Low', medium: 'Med', high: 'High', xhigh: 'XHigh', max: 'Max' }
const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const effortLabel = (value) => EFFORT_LABELS[value] ?? value
const models = { list: [], providers: [], current: '', provider: '', reason: '', reasoningEffort: '', reasoningEfforts: DEFAULT_EFFORTS.slice(), loaded: false, loading: false, failed: false, effortSaving: false }

async function loadModels(force = false) {
  if (models.loading || (models.loaded && !models.failed && !force)) return
  models.loading = true
  try {
    const data = await api('/api/models')
    models.list = Array.isArray(data.models) ? data.models : []
    models.providers = Array.isArray(data.providers) ? data.providers.filter((item) => item && Array.isArray(item.models)) : []
    models.current = data.current ?? ''
    models.provider = data.provider ?? ''
    models.reason = data.reason ?? ''
    models.reasoningEffort = typeof data.reasoningEffort === 'string' ? data.reasoningEffort : ''
    const efforts = Array.isArray(data.reasoningEfforts) ? data.reasoningEfforts.filter((item) => typeof item === 'string' && item) : []
    models.reasoningEfforts = efforts.length ? efforts : DEFAULT_EFFORTS.slice()
    models.failed = false
  } catch (error) {
    models.list = []
    models.providers = []
    models.reason = /没有这个地址/.test(error.message) ? 'This Studio server does not expose the model list endpoint yet — restart Studio and try again.' : `Could not load model list: ${error.message}`
    models.reasoningEffort = ''
    models.failed = true
  } finally {
    models.loaded = true
    models.loading = false
    renderModelPicker()
  }
}

/** 模型属于哪家入口:同名时优先当前入口,免得两家都列了同一个名字时挑错 */
function providerOfModel(id) {
  const hits = models.providers.filter((item) => item.models.includes(id))
  return hits.find((item) => item.id === models.provider) ?? hits[0] ?? null
}

function renderModelPicker() {
  const pick = $('modelPick')
  if (!pick) return
  const ready = Boolean(S.library?.llm)
  pick.hidden = !ready
  const homeButton = $('homeModelBtn')
  if (homeButton) homeButton.hidden = !ready
  if (!ready) return closeModelMenu()
  const button = $('modelBtn')
  const label = models.current || 'Model'
  $('modelName').textContent = label
  const homeName = $('homeModelName')
  if (homeName) homeName.textContent = label
  const active = providerOfModel(models.current)
  const effort = models.reasoningEffort ? ` · Reasoning ${effortLabel(models.reasoningEffort)}` : ''
  button.title = models.current ? `Current model: ${models.current}${active ? ` (${active.label})` : ''}${effort} (click to switch)` : 'Choose model'
  button.disabled = Boolean(S.streaming)
  if (homeButton) {
    homeButton.disabled = Boolean(S.streaming)
    homeButton.title = button.title
  }
  if (!models.loaded) void loadModels()
  if (!$('modelMenu').hidden) renderModelList()
}

function renderModelList() {
  const list = $('modelList')
  const typed = $('modelFilter').value.trim()
  const filter = typed.toLowerCase()
  const all = models.list.length ? models.list : models.current ? [models.current] : []
  const shown = filter ? all.filter((id) => id.toLowerCase().includes(filter)) : all
  list.replaceChildren()
  for (const id of shown) {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = `model-item${id === models.current ? ' on' : ''}`
    item.setAttribute('role', 'option')
    item.textContent = id
    // 多家入口时标出这个模型走哪家:名字可能重,用户要看得见路由
    const provider = providerOfModel(id)
    if (models.providers.length > 1 && provider) {
      const tag = document.createElement('span')
      tag.className = 'model-src'
      tag.textContent = provider.label
      item.append(tag)
    }
    if (id === models.current) item.insertAdjacentHTML('beforeend', ic('i-check'))
    item.onclick = () => void chooseModel(id)
    list.append(item)
  }
  const lines = []
  if (typed && !all.some((id) => id.toLowerCase() === filter)) lines.push(`Press Enter to use “${typed}”`)
  // 只说一件事:接口自己给的原因优先;读不到列表时不再补一句"接口没有列出模型"
  if (models.reason) lines.push(models.reason)
  else if (!all.length) lines.push('No model configured yet — open Settings to add your base URL, API key, and model name.')
  const note = $('modelNote')
  note.textContent = lines.join(' · ')
  note.hidden = lines.length === 0
  renderEffort()
}

/** 思考强度滑杆:原生 range 跟随档位,轨道填充与刻度用当前档位着色;未指定时停在中间档位但置灰 */
function paintEffortTrack(index, max, auto) {
  const slider = $('effortSlider')
  if (!slider) return
  const pct = max > 0 ? Math.max(0, Math.min(100, (index / max) * 100)) : 0
  slider.style.setProperty('--pct', `${pct}%`)
  slider.classList.toggle('is-auto', Boolean(auto))
  const value = models.reasoningEfforts?.[index]
  for (const tick of $('effortTicks')?.querySelectorAll('.effort-tick') ?? []) tick.classList.toggle('on', tick.dataset.effort === value)
}

function previewEffort(index) {
  const max = Math.max(0, (models.reasoningEfforts?.length ?? 1) - 1)
  paintEffortTrack(index, max, false)
  const value = models.reasoningEfforts?.[index]
  if (value) $('effortSlider')?.setAttribute('aria-valuetext', effortLabel(value))
}

function renderEffort() {
  const slider = $('effortSlider')
  const ticks = $('effortTicks')
  const reset = $('effortReset')
  if (!slider || !ticks) return
  const list = models.reasoningEfforts?.length ? models.reasoningEfforts : DEFAULT_EFFORTS
  const max = Math.max(0, list.length - 1)
  const active = list.indexOf(models.reasoningEffort)
  const index = active >= 0 ? active : Math.max(0, Math.min(max, Math.floor(max / 2)))
  const disabled = !models.loaded || models.effortSaving || Boolean(S.streaming)
  slider.max = String(max)
  slider.value = String(index)
  slider.disabled = disabled
  paintEffortTrack(index, max, active < 0)
  slider.setAttribute('aria-valuetext', active < 0 ? 'Gateway default' : effortLabel(list[active]))
  ticks.innerHTML = list
    .map((value, i) => `<button class="effort-tick${i === active ? ' on' : ''}" type="button" data-effort="${esc(value)}" title="${esc(value)}"${disabled ? ' disabled' : ''}>${esc(effortLabel(value))}</button>`)
    .join('')
  if (reset) {
    reset.classList.toggle('on', active < 0)
    reset.setAttribute('aria-pressed', String(active < 0))
    reset.disabled = disabled || active < 0
    reset.title = active < 0 ? 'Not sending reasoning effort — using gateway default' : 'Clear reasoning effort and follow gateway default'
  }
}

async function chooseEffort(effort) {
  const next = models.reasoningEfforts.includes(effort) ? effort : ''
  if (models.effortSaving || next === models.reasoningEffort) return
  const previous = models.reasoningEffort
  models.reasoningEffort = next
  models.effortSaving = true
  renderEffort()
  try {
    const result = await api('/api/reasoning', { effort: next })
    models.reasoningEffort = result.reasoningEffort ?? next
    if (settingsDoc) settingsDoc = { ...settingsDoc, values: { ...settingsDoc.values, MOTIONSHOT_LLM_REASONING_EFFORT: models.reasoningEffort } }
    toast(models.reasoningEffort ? `Reasoning effort set to ${effortLabel(models.reasoningEffort)}${result.persisted ? '' : ' (this session only)'}` : 'Reasoning effort reset to gateway default')
    // 服务端把会话重建了:列表、状态与事件订阅都重来一遍
    await refresh()
    void attach()
  } catch (error) {
    models.reasoningEffort = previous
    toast(`Could not update: ${error.message}`)
  } finally {
    models.effortSaving = false
    renderEffort()
    renderModelPicker()
  }
}

/** 首页的模型按钮在画面里,对话栏那一份这时是藏着的:菜单要挪到按钮旁边才能看见 */
function placeModelMenu(anchor) {
  const menu = $('modelMenu')
  const pick = $('modelPick')
  if (!menu) return
  const width = Math.min(268, window.innerWidth - 24)
  if (anchor?.id === 'homeModelBtn') {
    document.body.append(menu)
    menu.classList.add('is-fixed')
    const rect = anchor.getBoundingClientRect()
    menu.style.width = `${width}px`
    menu.style.maxHeight = ''
    menu.style.overflow = ''
    menu.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))}px`
    const below = window.innerHeight - rect.bottom
    if (below < 340 && rect.top > below) {
      menu.style.top = 'auto'
      menu.style.bottom = `${window.innerHeight - rect.top + 8}px`
    } else {
      menu.style.bottom = 'auto'
      menu.style.top = `${rect.bottom + 8}px`
    }
    return
  }
  if (!anchor) {
    parkModelMenu()
    return
  }
  // 对话栏的菜单停在输入框上方,不盖住输入,也不压到画面上
  document.body.append(menu)
  menu.classList.add('is-fixed')
  const chat = $('chat')?.getBoundingClientRect()
  const composer = $('composer')?.getBoundingClientRect()
  const menuWidth = Math.min(width, Math.max(200, (chat?.width ?? 360) - 16))
  const left = chat ? Math.min(Math.max(12, chat.left + 8), window.innerWidth - menuWidth - 12) : 12
  menu.style.width = `${menuWidth}px`
  menu.style.left = `${left}px`
  menu.style.top = 'auto'
  const floor = composer ? window.innerHeight - composer.top + 8 : 16
  menu.style.bottom = `${Math.max(12, floor)}px`
  menu.style.maxHeight = `${Math.max(180, (composer?.top ?? window.innerHeight) - 24)}px`
  menu.style.overflow = 'auto'
}

function parkModelMenu() {
  const menu = $('modelMenu')
  const pick = $('modelPick')
  if (!menu) return
  if (pick && menu.parentElement !== pick) pick.append(menu)
  menu.classList.remove('is-fixed')
  menu.style.left = ''
  menu.style.top = ''
  menu.style.bottom = ''
  menu.style.width = ''
  menu.style.maxHeight = ''
  menu.style.overflow = ''
}

function toggleModelMenu(open, anchor = $('modelBtn')) {
  const menu = $('modelMenu')
  const next = open ?? menu.hidden
  if (next) placeModelMenu(anchor)
  menu.hidden = !next
  for (const id of ['modelBtn', 'homeModelBtn']) {
    const button = $(id)
    if (button) button.setAttribute('aria-expanded', String(Boolean(next && anchor?.id === id)))
  }
  if (!next) {
    parkModelMenu()
    return
  }
  const filter = $('modelFilter')
  filter.value = ''
  renderModelList()
  void loadModels(true)
  filter.focus()
}

function closeModelMenu() {
  const menu = $('modelMenu')
  if (!menu || menu.hidden) return
  menu.hidden = true
  for (const id of ['modelBtn', 'homeModelBtn']) $(id)?.setAttribute('aria-expanded', 'false')
  parkModelMenu()
}

async function chooseModel(model) {
  const wanted = model.trim()
  closeModelMenu()
  if (!wanted || wanted === models.current) return
  try {
    const provider = providerOfModel(wanted)
    const result = await api('/api/model', provider ? { model: wanted, provider: provider.id } : { model: wanted })
    models.current = result.model ?? wanted
    if (result.provider) models.provider = result.provider
    if (!models.list.includes(models.current)) models.list = [...models.list, models.current]
    toast(`Switched to ${models.current}${provider ? ` (${provider.label})` : ''}${result.persisted ? '' : ' (this session only)'}`)
    // 服务端把会话重建了:列表、状态与事件订阅都重来一遍
    await refresh()
    void attach()
    renderAll()
  } catch (error) {
    toast(`Could not switch: ${error.message}`)
  }
}

const ATTACH_IMAGE = /\.(png|jpe?g|webp|gif)$/i
const ATTACH_VIDEO = /\.(mp4|webm|mov)$/i
const ATTACH_AUDIO = /\.(mp3|wav|ogg)$/i
const ATTACH_MAX_BYTES = 80 * 1024 * 1024
const ATTACH_MAX_COUNT = 10

/** 往输入框上挂附件:图片、视频、音频都行,一次最多 10 个、每个不超过 80MB。用途由 agent 定,这里不选 */
function addAttachments(files) {
  const next = S.refs.slice()
  for (const file of files) {
    const id = `${file.name}-${file.size}-${file.lastModified}`
    if (next.some((item) => item.id === id)) {
      toast(`${file.name} is already attached`)
      continue
    }
    const kind = ATTACH_IMAGE.test(file.name) ? 'image' : ATTACH_VIDEO.test(file.name) ? 'video' : ATTACH_AUDIO.test(file.name) ? 'audio' : null
    if (!kind) {
      toast('Attachments must be image, video, or audio files')
      continue
    }
    if (file.size > ATTACH_MAX_BYTES) {
      toast(`${file.name} exceeds 80MB`)
      continue
    }
    if (next.length >= ATTACH_MAX_COUNT) {
      toast(`Up to ${ATTACH_MAX_COUNT} files per message`)
      continue
    }
    next.push({ id, name: file.name, kind, file })
  }
  S.refs = next
  renderComposer()
}

function renderComposer() {
  const row = $('refRow')
  row.replaceChildren()
  const st = scopeState()
  const refBtn = $('refBtn')
  if (refBtn) {
    refBtn.hidden = S.scope === 'workspace' || S.scope === 'styles'
    refBtn.disabled = Boolean(st?.pending)
    refBtn.title = st?.pending ? 'Answer the current question first — attach files on your next message' : 'Attach images, video, or audio (up to 10 files, 80MB each)'
  }
  if (S.targets.length > 0) {
    const card = document.createElement('div')
    card.className = 'refs'
    const head = document.createElement('div')
    head.className = 'refs-head'
    head.innerHTML = `${ic('i-frame')}Rework spots <b>${S.targets.length}</b><span class="refs-tip">Click a row to add a note</span>`
    const list = document.createElement('div')
    list.className = 'refs-list'
    for (const target of S.targets) {
      const sub = targetSub(target)
      const name = `${targetLabel(target)}${sub ? ` ${sub}` : ''}`
      const item = document.createElement('div')
      item.className = 'ref-item'
      // 点一行本身:补写或改写这一处的意见
      const main = document.createElement('button')
      main.type = 'button'
      main.className = 'ref-main'
      main.title = target.note ? `Note: ${target.note} (click to edit)` : 'Click to add a note for this spot'
      main.setAttribute('aria-label', `${target.note ? 'Edit' : 'Add'} note for rework spot ${name}`)
      // 两行:上面是位置,下面是你写的那句——位置是参照,意见才是这行要看的内容
      main.innerHTML = `${ic(targetIcon(target))}<span class="ref-body"><span class="ref-where"><span class="ref-pos">${esc(targetLabel(target))}</span>${sub ? `<span class="ref-sub">${esc(sub)}</span>` : ''}</span><span class="ref-note${target.note ? '' : ' empty'}">${esc(target.note || 'Write what should change')}</span></span>`
      main.onclick = () => askTargetNote(target)
      // 悬停/聚焦:看这一处的画面和你写的意见
      main.onmouseenter = main.onfocus = () => showTargetTip(main, target)
      main.onmouseleave = main.onblur = hideTargetTip
      // 只有 × 才是移除:免得想补写意见时把这一处弄丢了
      const x = document.createElement('button')
      x.type = 'button'
      x.className = 'ref-x'
      x.title = 'Remove this rework spot'
      x.setAttribute('aria-label', `Remove rework spot ${name}`)
      x.innerHTML = ic('i-x')
      x.onclick = () => removeTarget(targetKey(target))
      item.append(main, x)
      list.append(item)
    }
    card.append(head, list)
    row.append(card)
  }
  // 文案页的待发批注:发下一句时一起送给 agent,写一句说明或直接发都行
  const openNotes = S.scope === 'film' && S.view === 'script' ? openNotesOf(S.state?.script) : []
  if (openNotes.length > 0) {
    const card = document.createElement('div')
    card.className = 'refs'
    const head = document.createElement('div')
    head.className = 'refs-head'
    head.innerHTML = `${ic('i-chat')}Script notes <b>${openNotes.length}</b><span class="refs-tip">Sent automatically with your next message</span>`
    const list = document.createElement('div')
    list.className = 'refs-list'
    for (const note of openNotes) {
      const item = document.createElement('div')
      item.className = 'ref-item'
      const main = document.createElement('button')
      main.type = 'button'
      main.className = 'ref-main'
      main.title = note.quote ? `Quote: ${note.quote} (click to jump to beat)` : `Beat ${note.beat} (click to jump)`
      main.innerHTML = `${ic('i-chat')}<span class="ref-body"><span class="ref-where"><span class="ref-pos">${esc(note.id)} · Beat ${esc(note.beat)}</span></span><span class="ref-note">${esc(note.note)}</span></span>`
      main.onclick = () => jumpToBeat(note.beat)
      item.append(main)
      list.append(item)
    }
    card.append(head, list)
    row.append(card)
  }
  if (S.scope === 'film' && S.refs.length > 0) {
    const files = document.createElement('div')
    files.className = 'ref-files'
    for (const ref of S.refs) {
      const chip = document.createElement('span')
      chip.className = 'refchip file'
      chip.title = ref.name
      const name = document.createElement('span')
      name.className = 'ref-edit'
      name.innerHTML = `<b>${esc(ref.name)}</b>`
      const x = document.createElement('button')
      x.type = 'button'
      x.className = 'ref-x'
      x.title = 'Remove attachment'
      x.setAttribute('aria-label', `Remove attachment ${ref.name}`)
      x.innerHTML = ic('i-x')
      x.onclick = () => {
        S.refs = S.refs.filter((item) => item.id !== ref.id)
        renderComposer()
      }
      chip.append(name, x)
      files.append(chip)
    }
    row.append(files)
  }
  const hasTargets = S.targets.length > 0
  // 开着返修态时头部这句让位给引导条;没开时它负责说清"怎么进"
  const info = $('selinfo')
  if (info) {
    info.hidden = S.markMode
    info.innerHTML = hasTargets
      ? `<b>${S.targets.length}</b> rework ${S.targets.length === 1 ? 'spot' : 'spots'} marked · press <kbd>M</kbd> to add more, or write your notes`
      : 'Press <kbd>M</kbd> for fix mode: drag a range · click a shot · draw a box on screen'
  }
  renderMarkButton()
  const ready = Boolean(S.library?.llm)
  let placeholder = st?.pending ? 'Answer the prompt, or share your thoughts…' : S.scope === 'workspace' ? 'Describe this workspace: what it makes, who it is for…' : S.scope === 'styles' ? 'Describe the style you want: palette, typography, motion…' : 'Describe what to change…'
  if (S.scope === 'film' && S.view === 'script') placeholder = openNotesOf(S.state?.script).length ? 'Add a message or send now — pending notes will go along…' : 'Describe how to revise the script…'
  if (hasTargets) placeholder = 'Describe what should change at these spots…'
  $('draft').placeholder = ready ? placeholder : 'No model configured (browse only)'
  $('send').hidden = S.streaming
  $('stop').hidden = !S.streaming
  // 撤销与重渲只属于片子;用不上就整行收起来,不在输入框上方留一颗灰按钮
  const canUndo = !S.streaming && !S.state?.busy && S.scope === 'film' && Boolean(S.state?.undo)
  const canRerender = !S.streaming && S.scope === 'film' && allClips().length > 0
  $('chipUndo').hidden = !canUndo
  $('rerender').hidden = !canRerender
  $('chatActs').hidden = !canUndo && !canRerender
  if (!canUndo) closeUndoAsk()
  renderCropMarks()
  syncDraft()
  renderModelPicker()
  renderHomeFiles()
}

function renderHomeFiles() {
  const row = $('homeFiles')
  if (!row) return
  row.replaceChildren()
  for (const ref of S.refs) {
    const chip = document.createElement('span')
    chip.className = 'refchip file'
    chip.title = ref.name
    const name = document.createElement('span')
    name.className = 'ref-edit'
    name.innerHTML = `<b>${esc(ref.name)}</b>`
    const x = document.createElement('button')
    x.type = 'button'
    x.className = 'ref-x'
    x.title = 'Remove attachment'
    x.setAttribute('aria-label', `Remove attachment ${ref.name}`)
    x.innerHTML = ic('i-x')
    x.onclick = () => {
      S.refs = S.refs.filter((item) => item.id !== ref.id)
      renderComposer()
    }
    chip.append(name, x)
    row.append(chip)
  }
  row.hidden = row.childElementCount === 0
}

async function send(options = {}) {
  const typed = $('draft').value.trim()
  const refs = S.scope === 'film' ? S.refs.slice() : []
  if (!typed && refs.length === 0) return toast(S.targets.length ? 'Write a revision note before sending to the agent' : 'Describe what you want to change first')
  const text = typed || 'Please take a look at these attachments'
  if (S.streaming || S.sending) return toast('A round is still running — wait for it to finish or stop it first')
  if (scopeState()?.pending && refs.length > 0) return toast('Answer the current question first — attach files on your next message')
  if (!S.library?.llm) return toast('No model configured: open “Settings” at the bottom left to add one')
  S.sending = true
  const attachments = []
  let targetScope = null
  try {
    // 草稿工作区:第一句话才真正建它(连按两下回车只建一次)
    if (!S.workspace && S.scope !== 'styles') {
      try {
        await ensureWorkspace()
      } catch (error) {
        return toast(`Could not create workspace: ${error.message}`)
      }
    }
    targetScope = { scope: S.scope, workspace: S.workspace, film: S.film }
    try {
      for (const ref of refs) attachments.push({ name: ref.file.name, data: await fileBase64(ref.file) })
    } catch (error) {
      return toast(`Could not read attachment: ${error.message}`)
    }
    if (S.scope !== targetScope.scope || S.workspace !== targetScope.workspace || S.film !== targetScope.film) return
  } finally {
    S.sending = false
  }
  const targets = S.targets.slice()
  // 在文案页发的话:待发批注随消息一起交给 agent(批注正文也打包进消息,谁都能照着读)
  const notes = S.scope === 'film' && S.view === 'script' ? openNotesOf(S.state?.script) : []
  const base = messageWithTargets(text)
  const message = notes.length ? `${base}\n\n${notesBlock(notes)}` : base
  const noteIds = notes.map((note) => note.id)
  const shown = refs.length ? `${message}\nAttachments: ${refs.map((ref) => ref.name).join(', ')}` : message
  $('draft').value = ''
  S.targets = []
  S.refs = S.scope === 'film' ? [] : S.refs
  S.docFloat = null
  if (noteIds.length && S.state?.script) {
    S.state.script.notes = S.state.script.notes.map((note) => (noteIds.includes(note.id) && note.status !== 'resolved' ? { ...note, status: 'sent' } : note))
  }
  S.live = [{ kind: 'user', text: shown, targets }]
  S.livePause = null
  S.liveError = null
  S.echo = true
  renderComposer()
  renderTimeline()
  renderChat()
  if (S.view === 'script' && S.scope === 'film') renderScript()
  void run(
    scopeState()?.pending ? 'answer' : 'agent',
    { message, autopilot: autopilotOn(), ...(attachments.length ? { attachments } : {}), ...(noteIds.length ? { noteIds } : {}), ...(options.handoff === true ? { handoff: true } : {}) },
    () => {
      if (S.scope !== targetScope.scope || S.workspace !== targetScope.workspace || S.film !== targetScope.film) return
      if (!$('draft').value && typed) $('draft').value = typed
      if (S.targets.length === 0 && targets.length > 0) S.targets = targets
      if (S.scope === 'film' && S.refs.length === 0 && refs.length > 0) S.refs = refs
    },
  )
}

/** 托管开关:界面上勾了就整轮替用户答复(提问、候选选择、门禁) */
function autopilotOn() {
  return $('autopilot')?.checked === true
}

/** 开关跟着服务端记住的状态走:刷新页面、换片子、另一个标签页改了都能对上 */
function syncAutopilot(state) {
  if (typeof state?.autopilot !== 'boolean') return
  for (const id of ['autopilot', 'homeAutopilot']) {
    const box = $(id)
    if (box) box.checked = state.autopilot
  }
}

// ───────── 事件订阅 ─────────
/** 不再看这部片子的事件(换片子、回首页) */
function unsubscribe() {
  S.es?.close()
  S.es = null
  S.lastId = 0
}

/**
 * 订阅这部片子的事件,连上(收到响应头)才算订阅建立;几秒连不上(中间有代理把请求吊着)就按没连上算,
 * 连接对象留着,迟些连上了照样收事件。断线后浏览器会带着 Last-Event-ID 自己重连,服务端只补发漏掉的那一段;
 * 这里重开订阅时也带上已收到的序号,免得这一轮重画一遍。
 */
function subscribe() {
  S.es?.close()
  return new Promise((done, reject) => {
    const es = new EventSource(S.lastId ? `${scopePath('events')}?after=${S.lastId}` : scopePath('events'))
    let opened = false
    let dropped = false
    const timer = setTimeout(() => reject(new Error('Event stream did not connect')), 5000)
    es.onopen = () => {
      const again = opened || dropped
      opened = true
      dropped = false
      clearTimeout(timer)
      done()
      // 断过又连上(比如工作台重启过):重新读一次状态,别让页面停在旧数据上
      if (again) void refresh()
    }
    es.onerror = () => {
      dropped = true
      if (!opened) {
        clearTimeout(timer)
        reject(new Error('Could not connect to event stream'))
      } else if (S.streaming) void reconnect()
    }
    es.onmessage = (message) => {
      S.lastId = Number(message.lastEventId) || S.lastId
      handleEvent(JSON.parse(message.data))
    }
    S.es = es
  })
}

/** 读一次状态:几秒没回音(中间有代理把请求吊着)就当没读到 */
function probeState() {
  return Promise.race([api(scopePath()), new Promise((_done, reject) => setTimeout(() => reject(new Error('Status endpoint timed out')), 5000))])
}

/** 联系不上工作台:在对话栏里如实说一声,别让界面看起来一切正常 */
function setOffline(offline) {
  if (S.offline === offline) return
  S.offline = offline
  renderComposer()
}

/**
 * 订阅断了。浏览器在重连的就等它;彻底断掉的(比如工作台重启过)重开订阅。
 * 接着对一下这一轮还有没有下文:序号对不上、也不在进行,就是这一轮已经结束而收尾的事件补不回来了。
 * 联系不上工作台时不急着收尾:它回来以后漏掉的事件按序号补发,这一轮接着看。
 */
async function reconnect() {
  // 浏览器每重试一次就进来一回:同时只跑一轮检查
  if (!S.streaming || S.checking) return
  S.checking = true
  try {
    if (S.es?.readyState === EventSource.CLOSED) await subscribe()
    const state = await probeState()
    setOffline(false)
    // 还在进行,或者收尾的事件还没送到(重连时会补发):接着等
    if (state.busy || state.seq > S.lastId) return
    await finishRound()
    toast('Connection dropped — reconciled this round from saved state')
  } catch {
    setOffline(true)
    setTimeout(() => void reconnect(), 2000)
  } finally {
    S.checking = false
  }
}

/** 打开一部片子:订阅它的事件;刷新页面时一轮还在进行,就从这一轮的开头跟着看 */
async function attach() {
  // 草稿工作区还没落盘:没有事件可订阅;风格库是库级单例,不靠工作区
  if (!S.workspace && S.scope !== 'styles') return
  // 这一轮不是用户在这个页面发起的:别把它的结果(比如新开的片子)当成自己的
  S.ownRound = false
  const st = scopeState()
  if (st?.busy && !S.streaming) {
    // 后台任务(并行写镜头、按段推进)没有事件可跟:按状态轮询到它结束
    if (st.directing) void watchBackground()
    else {
      S.streaming = true
      S.roundStart ??= Date.now()
      renderChat()
      renderSidebar()
    }
  }
  try {
    await subscribe()
    await reconnect()
  } catch (error) {
    toast(error.message)
  }
}

/** 一轮结束:状态接口读到的才是这一轮收尾之后的样子 */
async function finishRound() {
  if (!S.streaming) return
  S.streaming = false
  S.livePause = null
  S.echo = false
  await refresh()
  S.live = []
  S.inflight = null
  S.roundStart = null
  S.liveError = null
  renderAll()
}

/** 收尾之后的提示:叫停的说清楚改动在哪,出错的把错因亮出来;新开的片子只留一句,不跳过去 */
async function endRound(event) {
  // 正常收尾才把「开工」递过去;出错或中途提问时先停在原地,别抢着往下走
  S.pendingFilmKickoff = Boolean(S.pendingFilm) && event.type === 'done' && event.status !== 'aborted'
  await finishRound()
  if (event.type === 'done' && event.status === 'aborted') toast('Stopped — completed edits remain in the film and can be undone')
  else if (event.type === 'error') toast(`Round failed: ${event.message}`)
  else if (S.pendingFilm && S.ownRound && !S.home) toast(`“${filmLabel(S.pendingFilm)}” is ready — click “Open” in chat to switch to it`)
}

/** 第一句话定下的名字:片名(与工作区名)立刻跟上,不用等这一轮结束 */
function applyTitle(event) {
  if (S.state) S.state.title = event.title
  const entry = S.library?.workspaces.find((item) => item.name === S.workspace)
  const film = entry?.films.find((item) => item.name === S.film)
  if (film) film.title = event.title
  if (event.workspaceTitle) {
    if (entry) entry.title = event.workspaceTitle
    if (S.state?.workspace) S.state.workspace.title = event.workspaceTitle
    if (S.wstate) S.wstate.title = event.workspaceTitle
  }
  renderTop()
  renderSidebar()
  // 对话栏标题也带片名:不跟着刷会一直停在旧名字上
  renderChat()
}

function handleEvent(event) {
  // 每轮收尾前的用量:不占对话,也不算一轮的开始;这一行跟着对话走,由状态接口按轮带回来
  if (event.type === 'usage') return
  // 空闲时收到事件:别的标签页开了一轮,从这一条开始跟着看(收尾事件不在任何一轮里,不用管)
  if (!S.streaming) {
    if (event.type === 'done' || event.type === 'error' || event.type === 'title') {
      if (event.type === 'title') applyTitle(event)
      return
    }
    S.streaming = true
    S.live = []
    S.inflight = null
    S.roundStart = Date.now()
    S.livePause = null
    S.liveError = null
    S.echo = false
    // 别处开的一轮:侧栏这一部也立刻改成「进行中」
    renderSidebar()
  }
  // 在途的一步:开工时记下,任何别的结果回来(模型回话、工具结果、挂起、收尾)就清掉
  if (event.type === 'thinking') {
    // 这一轮开工了:片子正在被改,先退出返修态(已选的位置留着,失效的镜头之后会被筛掉)
    if (S.markMode) {
      setMarkMode(false)
      if (S.targets.length > 0) toast('Round started — exited fix mode, your marked spots are kept')
    }
    S.inflight = { kind: 'model', at: Date.now(), typicalMs: event.typicalMs ?? null, stream: null, streamAt: null }
  }
  else if (event.type === 'model_progress') {
    // 进度不算结果:这一步还在跑,别把在途状态清掉
    if (S.inflight?.kind !== 'model') S.inflight = { kind: 'model', at: Date.now(), typicalMs: null, stream: null, streamAt: null }
    S.inflight.stream = event.stream
    S.inflight.streamAt = Date.now()
  }
  else if (event.type === 'tool_start') S.inflight = { kind: 'tool', name: event.name, at: Date.now(), done: 0, total: 0, reused: 0 }
  else if (event.type === 'tool_progress') {
    // 进度不是结果:这一步还在跑,别把在途状态清掉。刷新回来没赶上开工那条时,按第一条进度重新计时
    if (S.inflight?.kind !== 'tool' || S.inflight.name !== event.name) S.inflight = { kind: 'tool', name: event.name, at: Date.now(), done: 0, total: 0, reused: 0 }
    S.inflight.done = event.done
    S.inflight.total = event.total
    S.inflight.reused = event.reused ?? 0
  }
  else S.inflight = null
  if (event.type === 'user') {
    if (S.echo) S.echo = false
    else S.live.push({ kind: 'user', text: event.text })
  } else if (event.type === 'assistant') {
    const last = S.live[S.live.length - 1]
    if (last?.kind === 'agent') last.text += event.text
    else S.live.push({ kind: 'agent', text: event.text, tools: [] })
  } else if (event.type === 'tool') {
    const last = S.live[S.live.length - 1]
    if (last?.kind === 'agent') {
      last.tools = last.tools ?? []
      last.tools.push({ name: event.name, args: event.args, ok: event.ok, note: event.note ?? null, images: event.images ?? [] })
    }
    // 工具事件带着按实物算的进度:这一步做完没做完,不用等轮次结束
    if (event.progress) S.progress = event.progress
    // 风格库:刚写了条目或渲了新预览,立刻刷条目列表与中间预览,不用等这一轮结束
    if (event.ok && S.scope === 'styles' && (event.name === 'render_stills' || event.name === 'save_style' || event.name === 'write_file' || event.name === 'render_style_preview' || event.name === 'write_style_file')) void refreshStyleEntries()
  } else if (event.type === 'pause') {
    S.livePause = event.pause
    // 新的一问:上一张卡上勾的东西不算数
    askPicked.clear()
  } else if (event.type === 'auto') {
    // 托管替用户答复:对话里明示,免得事后看不出这个决定不是自己做的
    const stage = event.pause?.stage
    const label = event.pause?.kind === 'approval' ? `Auto-approved · ${STAGE[stage] ?? stage ?? 'approval'}` : event.pause?.kind === 'options' ? `Auto-picked a ${event.pause.subject === 'style' ? 'style' : 'plan'}` : 'Auto-answered'
    S.live.push({ kind: 'auto', text: event.text, label })
  } else if (event.type === 'film') S.pendingFilm = event.film
  else if (event.type === 'title') applyTitle(event)
  else if (event.type === 'done') {
    // 收尾的文字(交付说明,或不合规的提醒)接在最后一段话后面
    const last = S.live[S.live.length - 1]
    if (event.text) {
      if (last?.kind === 'agent') last.text += `${last.text ? '\n\n' : ''}${event.text}`
      else S.live.push({ kind: 'agent', text: event.text, tools: [] })
    }
  } else if (event.type === 'error') S.liveError = event.message
  updateMake()
  // 返修按钮跟着在途状态走:这一轮开始或停下,能不能进返修态要立刻反映出来
  renderMarkButton()
  // 进度面板只在真的动手后才出现:这一轮开工后补上,之后交给 updateMake 增量更新;
  // 起手页同时让开,别让例子盖在进度下面
  ensureMakePanel()
  if (event.type === 'pause') {
    // 确认卡浮到画面上;给的是候选方案时,主区整块换成版本页
    renderOverlay()
    if (event.pause?.plans?.length && S.scope === 'film' && !S.home) updateScreen()
  }
  renderChat()
  if (event.type === 'pause' || event.type === 'done' || event.type === 'error') void endRound(event)
}

/** 一轮对话:先订阅事件,再开工;进展一条条来,断线重连也不丢 */
async function run(action, body, onReject) {
  S.streaming = true
  S.ownRound = true
  S.roundStart = Date.now()
  S.offline = false
  // 又开始了一轮:上一轮那张「新片子开好了」先收起,这一轮真开了片会重新给
  S.pendingFilm = null
  S.pendingFilmKickoff = false
  // 新的一轮从落盘的进度出发,这一轮的工具事件再一路刷新
  S.progress = S.state?.progress ?? null
  renderChat()
  renderStart()
  renderOverlay()
  // 列表里这一部立刻改回「进行中」:上一问的「待你确认」不能挂到这一轮上
  renderSidebar()
  const messages = $('msgs')
  messages.scrollTop = messages.scrollHeight
  try {
    await subscribe()
    await api(scopePath(action), body)
  } catch (error) {
    // 没能开工(或者开工后连接就断了):这一轮的进展走事件,这里只收拾界面
    toast(`Could not start round: ${error.message}`)
    onReject?.()
    S.live = []
    S.liveError = null
    await finishRound()
    renderChat()
  }
}

const stopRound = async () => {
  try {
    await api(scopePath('stop'), {})
    toast('Stopping — completed edits will stay in the film and can be undone')
  } catch (error) {
    toast(error.message)
  }
}
$('stop').onclick = stopRound

/**
 * 并行写镜头:把已选方案里的镜头交给几个写手同时写。后台跑,没有事件流可跟,这里按状态轮询到收工。
 * 写手只写镜头页;剪辑单、旁白、配乐与渲染仍由主对话在收工之后做。
 */
async function startShots() {
  const shots = S.state?.decision?.structure?.shots ?? []
  if (!shots.length) return toast('This option has no shot list yet')
  if (S.streaming || S.state?.busy) return toast('A round is still running — wait for it to finish first')
  try {
    await api(statePath('shots'), { shots })
  } catch (error) {
    return toast(`Could not start: ${error.message}`)
  }
  S.state = { ...S.state, busy: true, directing: true, directNote: null }
  renderAll()
  toast(`Dispatched writers for ${shots.length} ${shots.length === 1 ? 'shot' : 'shots'} in parallel`)
  void watchBackground()
}

/** 后台任务(并行写镜头、按段推进)没有事件流:按状态轮询,收工时把结果说一声 */
async function watchBackground() {
  if (S.watching) return
  S.watching = true
  try {
    for (;;) {
      await new Promise((done) => setTimeout(done, 3000))
      if (S.home || S.scope !== 'film' || !S.workspace || !S.film) return
      let state
      try {
        state = await api(statePath())
      } catch {
        // 读不到就再等一轮:后台任务不受影响
        continue
      }
      S.state = state
      S.progress = state.progress ?? null
      if (state.busy) {
        renderAll()
        continue
      }
      const note = state.directNote
      await refresh()
      if (note) toast(note)
      return
    }
  } finally {
    S.watching = false
  }
}

const answer = (text, choice) => {
  if (S.streaming) return toast('A round is still running')
  S.live = [{ kind: 'user', text }]
  S.echo = true
  renderChat()
  void run('answer', { message: text, autopilot: autopilotOn(), ...(choice ? { choice } : {}) })
}
document.addEventListener('input', (event) => {
  const query = event.target.closest?.('[data-style-ref-query]')
  if (!query) return
  S.styleRefQuery = query.value
  paintStylePane()
})
document.addEventListener('click', (event) => {
  // 风格库:切换来源、选条目/参考、照着做、从零开始、定稿
  const styleTab = event.target.closest('[data-style-tab]')
  if (styleTab) {
    S.styleRefTab = styleTab.dataset.styleTab
    S.styleRefQuery = ''
    const input = $('stylePage').querySelector('[data-style-ref-query]')
    if (input) input.value = ''
    paintStylePane()
    $('stylePage').querySelector('.stp-list')?.scrollTo(0, 0)
    return
  }
  const stylePick = event.target.closest('[data-style-pick]')
  if (stylePick) {
    S.stylePick = stylePick.dataset.stylePick
    paintStylePane({ scroll: true })
    return
  }
  const styleRefPick = event.target.closest('[data-style-ref-pick]')
  if (styleRefPick) {
    S.styleRefPick = styleRefPick.dataset.styleRefPick
    paintStylePane({ scroll: true })
    return
  }
  const styleRefUse = event.target.closest('[data-style-ref-use]')
  if (styleRefUse) {
    const rawItem = (S.sstate?.catalog ?? []).find((entry) => entry.id === styleRefUse.dataset.styleRefUse)
    if (!rawItem) return
    const item = styleDisplayRef(rawItem)
    const label = item.source === 'lemo' ? 'the Lemo style pack' : 'built-in styles'
    fillStylePrompt(`Use “${item.title}” (${item.id}) from ${label} as a reference and build a custom style in that spirit: read its source first, then render a style board.`)
    return
  }
  if (event.target.closest('[data-style-start]')) {
    fillStylePrompt('Create a style from scratch: ')
    return
  }
  if (event.target.closest('[data-style-suggest]')) {
    fillStylePrompt(event.target.closest('[data-style-suggest]').dataset.styleSuggest ?? '')
    return
  }
  if (event.target.closest('[data-style-tweak]')) {
    const picked = (S.sstate?.entries ?? []).find((entry) => entry.id === event.target.closest('[data-style-tweak]').dataset.styleTweak)
    if (!picked) return
    fillStylePrompt(`Revise “${picked.title}”: `)
    return
  }
  if (event.target.closest('[data-style-finalize]')) {
    if (S.streaming) return toast('A round is still running — wait for it to finish before finalizing')
    const picked = (S.sstate?.entries ?? []).find((entry) => entry.id === S.stylePick)
    $('draft').value = picked ? `Finalize this style: “${picked.title}”` : 'Finalize this style'
    void send()
    return
  }
  // 进度卡收起 / 展开:收起后只留角上的一圈进度
  if (event.target.closest('[data-make-toggle]')) {
    S.makeCollapsed = !S.makeCollapsed
    renderOverlay()
    return
  }
  // 舞台确认卡收起 / 展开:收起后只留一条细栏,不挡画面
  if (event.target.closest('[data-ask-toggle]')) {
    S.askCollapsed = !S.askCollapsed
    renderOverlay()
    return
  }
  // 确认卡与确认页里的关键帧缩略图:点一下放大看
  const stillZoom = event.target.closest('[data-look-zoom]')
  if (stillZoom) {
    lightbox(stillZoom.dataset.lookZoom)
    return
  }
  // 进度卡上的「停下」与输入框上的「停下」是同一个动作
  if (event.target.closest('[data-stop]')) return void stopRound()
  // 已选方案页:把这一版的镜头交给几个写手同时写
  if (event.target.closest('[data-shots]')) return void startShots()
  // 确认页入口:页头、浮层与对话栏里的「逐镜核对」都切到确认页
  if (event.target.closest('[data-open-look]')) {
    setView('look')
    return
  }
  // 方案版本:主区顶部与对话栏里的方案卡都能切
  const plan = event.target.closest('[data-plan]')
  if (plan) return pickPlan(Number(plan.dataset.plan))
  // 候选可以多选:点一下只是勾上/取消,两处卡片同步
  const pick = event.target.closest('[data-pick]')
  if (pick) {
    const value = pick.dataset.pick
    if (askPicked.has(value)) askPicked.delete(value)
    else askPicked.add(value)
    for (const node of document.querySelectorAll('[data-pick]')) {
      if (node.dataset.pick !== value) continue
      node.classList.toggle('on', askPicked.has(value))
      node.setAttribute('aria-pressed', String(askPicked.has(value)))
    }
    for (const node of document.querySelectorAll('[data-confirm]')) node.textContent = `Confirm${askPicked.size ? ` (${askPicked.size})` : ''}`
    return
  }
  const confirm = event.target.closest('[data-confirm]')
  if (confirm && !confirm.closest('.answered')) {
    if (askPicked.size === 0) return toast('Select at least one option before confirming')
    for (const card of document.querySelectorAll('.qcard')) card.classList.add('answered')
    const text = [...askPicked].join('; ')
    askPicked.clear()
    return answer(text)
  }
  // 新片卡片:人点了才进去;交接的第一句话随这次点击发过去(正常收尾的那一轮才发)
  const enter = event.target.closest('[data-open-film]')
  if (enter) {
    const name = enter.dataset.openFilm
    const kickoff = S.pendingFilmKickoff
    S.pendingFilm = null
    S.pendingFilmKickoff = false
    return void open(S.workspace, name, { kickoff }).catch((error) => toast(error.message))
  }
  // 确认卡:画面浮层与对话栏里各有一份,点了哪份都算答复;同一轮只答一次
  const button = event.target.closest('[data-answer], [data-type]')
  if (button && !button.closest('.answered')) {
    for (const card of document.querySelectorAll('.qcard')) card.classList.add('answered')
    askPicked.clear()
    if (button.dataset.answer !== undefined) answer(button.dataset.answer, button.dataset.choice)
    else {
      $('draft').value = button.dataset.type ? `${button.dataset.type}:` : ''
      $('draft').focus()
    }
  }
  const toolsSum = event.target.closest('.tools-sum')
  if (toolsSum) {
    const group = toolsSum.closest('.tools-group')
    const key = group?.dataset.tools
    if (!group || !key) return
    const open = !group.classList.contains('is-open')
    group.classList.toggle('is-open', open)
    toolsSum.setAttribute('aria-expanded', String(open))
    const list = group.querySelector('.tools-list')
    if (list) list.hidden = !open
    const mark = toolsSum.querySelector('.tools-n')
    if (mark) mark.textContent = open ? 'Collapse' : 'Expand'
    if (open) S.openTools.add(key)
    else S.openTools.delete(key)
    return
  }
  const more = event.target.closest('.tmore')
  if (more) {
    more.remove()
    for (const line of more.parentElement.querySelectorAll('.tline.extra')) line.hidden = false
  }
  const image = event.target.closest('.thumbs img')
  if (image) lightbox(image.src)
})
$('send').onclick = send
$('refBtn').onclick = () => {
  if (S.scope === 'workspace' || scopeState()?.pending) return
  $('refInput').click()
}
$('refInput').onchange = (event) => {
  addAttachments([...event.target.files])
  event.target.value = ''
}
for (const chip of document.querySelectorAll('.chip[data-say]')) chip.onclick = () => (($('draft').value = chip.dataset.say), send())

const closeUndoAsk = () => {
  $('undoAsk').hidden = true
  $('undoAsk').replaceChildren()
}

$('chipUndo').onclick = () => {
  // 一轮进行中不让撤销:撤销会把这一轮记下的文件改回去,正在进行的写入就乱了
  const running = Boolean(S.streaming || S.state?.busy)
  if (!S.state || running) return toast(running ? 'A round is still running — wait for it to finish before undoing' : 'Open a film first')
  if (!$('undoAsk').hidden) return closeUndoAsk()
  const undo = S.state.undo
  if (!undo) return toast('Nothing to undo')
  // 并行写镜头的一批:写手各一轮,撤销时整批一起撤
  const rounds = undo.rounds ?? []
  const what = rounds.length > 1 ? `parallel shot batch (${rounds.length} writer rounds)` : `round ${undo.round}${undo.label ? ` “${esc(undo.label)}”` : ''}`
  $('undoAsk').innerHTML = `${ic('i-undo')}<span>Undo ${what}? Modified files revert to before this round; files you edited by hand stay untouched.</span><button class="btn btn-dark" id="undoYes">Confirm undo</button><button class="foot-btn" id="undoNo">Cancel</button>`
  $('undoAsk').hidden = false
  $('undoYes').onclick = async () => {
    closeUndoAsk()
    try {
      const result = await api(statePath('undo'), {})
      S.state = result.state
      S.targets = []
      // 撤销改了这一部在列表里的成片/时态:侧栏也要一起重读
      try {
        await loadLibrary()
      } catch {
        // 撤销已经成功,列表刷新失败不改变结果
      }
      renderAll()
      const kept = result.undone?.kept ?? []
      const batch = (result.undone?.rounds ?? []).length > 1
      const what = batch ? `parallel shot batch (${result.undone.rounds.length} rounds)` : `round ${result.undone.round}`
      toast(kept.length ? `Undid ${what}: restored ${result.undone.restored} files, kept ${kept.length} hand-edited files` : `Undid ${what}`)
    } catch (error) {
      toast(error.message)
    }
  }
  $('undoNo').onclick = closeUndoAsk
  $('undoYes').focus()
}

$('rerender').onclick = async () => {
  const button = $('rerender')
  button.disabled = true
  button.querySelector('span').textContent = 'Rendering…'
  try {
    const result = await api(statePath('render'), {})
    S.state = result.state
    renderAll()
    // 出片时自动把响度调到目标;提了增益就告诉用户(体检里的响度因此达标)
    const loudness = result.loudness?.applied ? ` · loudness ${result.loudness.before.toFixed(1)} → ${result.loudness.after.toFixed(1)} LUFS` : ''
    const findings = (result.report?.findings ?? []).filter((finding) => finding.level !== 'info')
    toast(`Re-rendered: ${result.mode === 'segments' ? `${result.segments} segments (${result.reused} reused, ${result.rendered} rendered)` : 'full film'}${loudness}${findings.length ? `\n${findings.map((finding) => `[${finding.level}] ${finding.message}`).join('\n')}` : ''}`)
  } catch (error) {
    toast(error.message)
  } finally {
    button.disabled = false
    button.querySelector('span').textContent = 'Re-render'
    renderComposer()
  }
}

// ───────── 启动 ─────────
;(async () => {
  initScreen()
  initStart()
  initHome()
  initWorkspace()
  initOverview()
  initScript()
  initLook()
  const saved = JSON.parse(localStorage.getItem('motionshot.selection') || 'null') ?? {}
  // 有上次的落点:先摆一个「正在打开」,别让空舞台先画出来(看着像播放器闪一下)
  if (saved.styles) {
    $('stageLoadingText').textContent = 'Opening Style Library…'
    $('stageLoading').hidden = false
  } else if (saved.workspace) {
    $('stageLoadingText').textContent = saved.film ? 'Opening the film…' : 'Opening workspace…'
    $('stageLoading').hidden = false
  }
  try {
    await loadLibrary()
  } catch (error) {
    toast(`Cannot reach Studio server: ${error.message}`)
    renderAll()
    return
  }
  // 案例在服务端(带示例片与封面);读不到就退回内置灵感。热点与优秀案例在后台取,不阻塞打开
  await loadCases()
  void loadExtras()
  // 有上次打开的工作区就接着做:记得是哪部片子就回到那部,否则落在工作区页
  const target = S.library.workspaces.find((workspace) => workspace.name === saved.workspace)
  if (saved.styles) {
    await openStyles().catch((error) => toast(error.message))
  } else if (target) {
    const film = target.films.some((item) => item.name === saved.film) ? saved.film : null
    await (film ? open(target.name, film) : openWorkspace(target.name)).catch((error) => toast(error.message))
  } else {
    S.home = true
    renderAll()
  }
})()



# 风格库

一句话:把自己的审美经验做成能跨片复用的风格,给其它片子当参考。

这份文档是设计定稿,先于实现。评审顺序:第 1 节(目标与边界)→ 第 3 节(用户旅程)→ 第 4 节(交互)→ 第 5 节(数据模型)→ 第 7 节(会话与工具)→ 第 13 节(分期)。第 2 节是现状事实,不需要评审。

## 1. 目标与边界

**要解决的**:外部风格包(Lemo)不满足自己的审美;自己攒下来的风格经验散在片子里,下一部片子接不上。

**做**:左侧栏加「风格库」入口,进去是一页能跟 agent 协作的页面。两条入口——从零做一套、从已有片子沉淀——落到同一种条目格式;条目带字体与第三方库,许可跟着条目走;库级存储,跨工作区可用。

**不做**:

| 不做 | 理由 |
|---|---|
| 强制统一 | 条目是参考不是模板:不载入也能出片,沿用之后片子可以偏离。校验与门禁是另一套东西 |
| 通用插件 / 技能 / 素材包机制 | `docs/ROADMAP.md` 的 B01 暂缓;风格库这条路径够了 |
| 改案例( `cases/`) | 案例是「可以直接开工的灵感」,与风格库定位不同 |
| 迁移已有沉淀 | 工作区里的 `assets/engine/*` 与 `.state/guides/engine-*.md` 先不动,新条目另起库级目录 |
| 团队共享与云同步 | 第一版只做本机库级;导出导入留到 P4 |

## 2. 现状事实

已经核过的、会影响设计的事实:

| 事实 | 位置 |
|---|---|
| 参考注册表四种来源同构(builtin / film / case / pack:lemo),`list_references` / `read_reference` 检索式注入 | `packages/guides/src/index.ts` |
| 系统提示的常驻清单里,风格只列 `source === 'builtin'`;自写指南只能以「方法」身份出现 | `packages/agent/src/prompt.ts:52` |
| 工作区沉淀(`.state/guides/*.md`、`assets/engine/<名>/`)能检索到,引擎是 `example-src`,不进常驻清单 | `packages/guides/src/index.ts:116` |
| 风格确认页只有外部包的风格能换成片画面,自拟风格画线框示意 | `packages/guides/src/index.ts:226` |
| 片子选定的风格是结构化的 `StyleOption`(色板、字体、运动、来源) | `packages/protocol/src/story.ts:44` |
| `save_engine` 明确不收 `assets/lib` 与 `assets/fonts`,点名收也拒绝 | `packages/agent/src/tools/engine.ts:95`、`:110` |
| 字体按本片的字取子集,记录在片子 `fonts.json`;库从 npm 白名单复制到片子 `assets/lib/` | `packages/agent/src/tools/fonts.ts:128`、`packages/agent/src/tools/libs.ts:111` |
| 工作区 `assets/` 在建片时硬链接进新片 | `packages/protocol/src/library.ts:376` |
| agent 写文件拦隐藏路径,`.state/` 与库级目录只能由专用工具写 | `packages/agent/src/tools/shared.ts:667` |
| 会话只有 `film` 与 `workspace` 两级 | `packages/agent/src/agent.ts:114`、`packages/studio/src/server.ts:952` |
| `render_stills` 靠 `workspace.ensureFilm()` 补一份空剪辑单才能出静帧 | `packages/agent/src/tools/film.ts:370` |
| 开工摘要还在检查老路径 `assets/engine.js` | `packages/agent/src/context.ts:222` |
| 导出只导一部片子的库状态行 | `packages/store/src/transfer.ts` |
| 工作区「风格」字段:界面能填、服务端不收也不返回、还会被记成手改锁 | `packages/studio/web/app.js:5390`、`packages/studio/src/server.ts:125`、`:1011`、`:1865`、`packages/protocol/src/library.ts:24` |

## 3. 概念模型

三层,自上而下,越往下越具体:

| 层 | 是什么 | 谁写 |
|---|---|---|
| 库级风格条目 | 一套可复用的风格:结构化字段 + 说明 + 范例工程 + 依赖与许可 | 风格库页面(人 + agent) |
| 工作区默认风格 | 这个工作区新片开工时默认参考哪一条(可空) | 工作区设定 |
| 片子选定的风格 | 这一部实际用的 `StyleOption` | 片子层 `propose_options` |

条目是**参考**:新片可以沿用,也可以偏离;沿用之后风格锚写进片子的 `memory.json`,跨段不走样。

## 4. 用户旅程

### 4.1 从零做一套

1. 左侧栏点「风格库」→ 页面:左边条目列表,中间预览区,右边对话。
2. 说一句话,可拖参考图,可给一个起点(见 4.3)。
3. agent 出一张**真实渲染的风格板**:色板、字体样张、一小段运动循环、字幕样式、声音基调一句话。
4. 你用人话改(「再冷一点」「字再大」「别用衬线」),agent 改完重渲。
5. agent 最多追问一次,只问风格板里看不出来的:语气、节奏、要不要旁白。
6. 定稿:点「定稿」或说一句「就这套」。落盘即注册,`list_references` 立刻检索得到。

### 4.2 从已有片子沉淀

两个触发口,都留着:

- **agent 建议**:片子交付时,agent 判断这套风格值得沉淀,给一份清单(色板、字体、引擎、素材、许可),你点头才落盘。
- **你显式发起**:风格库页面里选一部片子,或对话里说一句「把《片名》那套沉淀下来」。

抽取来源都是片子里的事实,不让 agent 凭印象写:色板与运动取自 treatment 的 `StyleOption` 决定,字体取自 `fonts.json`,引擎取自 `save_engine` 的候选集,素材与许可取自片子 credits。

### 4.3 审美经验怎么给 agent

原则:**只说人话,不填表**。

| 方式 | 说明 |
|---|---|
| 一句话 | 输入框里直接说,和聊天一样 |
| 参考图 | 拖进页面;落在条目自己的 `refs/`,只当参考不进片 |
| 起点(可选) | 空白 / 从一个已有风格条目或外部包风格改 / 照某部已有片子的感觉 |

其余由 agent 从风格板迭代里问出来,不要一上来抛问题清单。

### 4.4 沿用

1. 开工消息点名:工作区默认风格写进开工摘要(顺带修掉 `assets/engine.js` 那个老路径检查)。
2. 选风格:片子层 `propose_options(kind=style)` 的候选 `from` 指向库条目,界面显示真实预览。
3. 继承:`use_style` 把引擎、字体、库、素材硬链接进片子,条目的 `credits.json` 合并进片子 credits。
4. 锁定:风格锚写进 `memory.json` 的 `style` 类型。

## 5. 数据模型与目录

```text
<库根>/.motionshot/
├── db/
├── styles/                     库级风格库(跨工作区)
│   ├── .state/                 风格库自己的会话与状态
│   └── <id>/                   一套风格,自包含,可整目录带走
│       ├── style.json          结构化字段 + 版本与修订记录(权威)
│       ├── guide.md            给人也给 agent:怎么来的、什么时候别用
│       ├── preview.png         真实渲染的风格板
│       ├── loop.mp4            可选:一小段运动循环
│       ├── example.html        最小范例页,能单独渲
│       ├── engine/             可选:绘制原语
│       ├── assets/fonts/       可选:字体
│       ├── assets/lib/         可选:第三方库
│       ├── assets/media/       可选:图片、配乐、音效
│       ├── refs/               用户参考图(只当参考)
│       ├── credits.json        第三方依赖与许可(权威)
│       └── history/<version>/  定稿前的硬链接快照
└── <工作区>/
```

`styles/` 与工作区同级:`listWorkspaces` 会枚举到它,但会被「没有 `film.html` 也没有 `workspace.json`」过滤掉(`packages/protocol/src/library.ts:170`),与 `db/` 同理,无害;代价是不能建名叫 `styles` 的工作区。

### 5.1 style.json

```json
{
  "id": "ink-night",
  "title": "墨夜",
  "summary": "近黑底、暖白衬线、一束侧光、极慢推近",
  "version": 3,
  "palette": ["#0b0d12", "#e8e2d4", "#c2472d"],
  "type": { "display": "Noto Serif SC", "body": "Noto Sans SC", "mono": "JetBrains Mono" },
  "motion": "极慢推近;转场只用叠化,不用硬切",
  "voice": { "tone": "冷静、句子短", "pace": "每秒约 4 字" },
  "subtitle": { "style": "底部细衬线,逐词高亮" },
  "sound": { "music": "低频铺底 + 稀疏钢琴", "sfx": "只留 whoosh" },
  "keywords": ["暗色", "衬线", "慢"],
  "fonts": [{ "family": "Noto Serif SC", "weights": [400, 700], "files": ["assets/fonts/…woff2"] }],
  "libs": [{ "name": "gsap", "version": "3.12.5", "license": "GSAP Standard License" }],
  "revisions": [{ "version": 1, "at": "…", "note": "第一版" }],
  "archived": null
}
```

字段分两类:**给人看的**(title / summary / guide.md)与**给机器用的**(palette / type / motion / fonts / libs)。前者不进 `style.json` 也能活,后者决定沿用时能装什么。

## 6. 参考注册表扩展

不新造第二套检索,条目落盘后以两种身份注册:

| id | kind | path | 用途 |
|---|---|---|---|
| `guide:style-<id>` | `style` | `<id>/guide.md` | 这套风格怎么来的、什么时候别用 |
| `example:style-<id>` | `example-src` | `<id>/` | 范例工程:色板与绘制代码怎么装 |

- `source` 加 `'style-lib'`;`kind` 沿用现有的 `style` 与 `example-src`。
- 条目默认 `hidden: true`(数量会多),靠 `list_references(query=…)` 检索;系统提示加一句「风格库里有 N 套风格」,不说模型不会想到去检索。
- `lemoStyleFrame` 泛化成 `styleFrame(id)`:优先条目自己的 `preview.png`,外部包仍走原来的路径。这样风格确认页对库条目也能显示真实画面。
- 指南面板(`/api/references`)补上库级条目:它现在不带工作区与片子目录,库级要单独接上。

## 7. 会话与工具

### 7.1 第三种 scope

`Agent` 的 `scope` 从 `'film' | 'workspace'` 扩到 `'styles'`;库级会话单例,不属于任何工作区,状态落 `.motionshot/styles/.state/`。工作区层怎么接的(`packages/studio/src/server.ts:952` 的 `workspaceSessionOf` + `workspaceScopeTools`),风格库照同一套接。

### 7.2 风格库层的工具

| 工具 | 作用 |
|---|---|
| `list_styles` | 列条目:名字、一句话、版本、是否归档、关键词 |
| `read_style` | 读一个条目的 `style.json` 与 `guide.md` |
| `save_style` | 定稿:写条目目录、快照旧版本、生成预览与范例页、登记许可 |
| `render_style_preview` | 真实渲染风格板与循环 |
| `propose_style` | 从当前片子提出沉淀清单,等你点头 |
| `use_style` | 片子层沿用:硬链接、合并许可、记风格锚 |
| 写文件 / 读文件 / 列文件 | 在条目目录里写代码 |
| `ask_user` / `log_decision` | 追问一次、记决定 |
| `list_references` / `read_reference` | 查外部风格与已有条目当起点 |

护栏不变:库级目录只能由这些专用工具写,`write_file` 仍然拦隐藏路径。

### 7.3 预览渲染

`render_stills` 现在靠 `ensureFilm()` 补一份空剪辑单才能出静帧,而 `styles/` 下不能有 `film.html`(会被当成片子)。所以库级要有自己的预览工具,直接渲条目里的 `example.html`,产物写 `.state/stills/`。**渲染器对「没有 film.html 的目录」能不能出静帧,是 P1 第一件要验证的事。**

## 8. 沿用(片子层)

`use_style(id, version?)`:

1. 引擎硬链接到 `assets/engine/<id>/`,字体到 `assets/fonts/`,库到 `assets/lib/<名>/`,媒体到 `assets/`(与现有布局一致,不另起 `assets/style/`)。
2. 条目的 `credits.json` 合并进片子 credits(`write_credits` 照登记生成,不改它)。
3. 片子 `.state/style.json` 记下用的条目与版本;风格锚写进 `memory.json` 的 `style` 类型。
4. 字体子集:条目存整套,沿用后 `check_fonts` 报子集外的字,agent 用 `use_font` 补字。

## 9. 版本与淘汰

- 条目有整数 `version`,每次定稿 +1。
- 定稿前把当前条目整体**硬链接**快照到 `history/<version>/`(不占空间,与项目现有做法一致),再写新版本。
- `revisions` 只追加,不覆盖。
- 回退:把 `history/<n>/` 硬链接回当前目录,版本号继续递增(不重写历史)。
- 沿用时记录版本,风格改过之后新片能看出「这套改过了」。
- 淘汰是**归档不是删除**:写 `archived: { at, reason }`,检索默认不列、沿用时提示;工具落下的素材不能删。
- 同名:新建时冲突就换名,不静默覆盖(沿用 `save_engine` 现在的脾气,但把 `overwrite` 换成「显式发新版本」)。

## 10. 字体与第三方库

这一块要拆掉 `save_engine` 现在的一条护栏,单独立项:

- 字体:条目存整套 woff2,设体积上限(整套中文字体很大);沿用后按需补子集。
- 库:来自 `use_lib` 的 npm 白名单(p5 / three / gsap / lottie / katex),许可各异(LGPL-2.1、MIT、GSAP Standard License)。条目必须自带 `credits.json`,导出时许可跟着走。
- 媒体素材:生成或检索到的图、配乐、音效带语义名进 `assets/media/`,许可同样登记。

## 11. 工作区「风格」字段修复

独立于风格库,可以先发:

- `WorkspaceInfo` 加 `style?: string`;`workspaceFields()` 收它;PATCH 的逐字段处理加它;`workspaceView()` 返回它。
- `update_workspace` 参数加 `style`,描述改成「风格是共同约束的一部分」。
- 两处提示词口径统一:工作区层说风格是共同约束、片子层说「风格按片定」,统一成「工作区层是共同约束的补充说明,风格库条目是可选参考」。
- 现状里「值丢了但锁留下」要一起修:锁只在值真的写进去时加。

风格库落地后,工作区再加一个 `styleRef`(默认风格条目 id),这一栏从纯文本变成「一句话 + 默认参考哪一套」。

## 12. 与现有能力的关系

| 现有 | 关系 |
|---|---|
| `save_engine`(R25) | 收成风格库的一部分:它的收文件逻辑变成 `save_style` 的一个可选步骤;`assets/engine/` 的旧布局保持兼容 |
| 工作区 `assets/` | 仍是工作区共享素材;风格库的素材在条目里,沿用时才进片子 |
| 案例 `cases/` | 不动 |
| 外部风格包 `pack:lemo` | 不动;它可以是「从零做」的一个起点 |
| B01 插件 / 素材包机制 | 不做,风格库这条路径够了 |

## 13. 分期与验收

每期硬指标:`pnpm typecheck` 通过;该期涉及的测试通过;真实渲染验证过。

| 期 | 内容 | 验收 |
|---|---|---|
| **P0** | 工作区「风格」字段修复(第 11 节) | 设定里填的风格保存后还在、界面读得到、agent 读得到;锁只在真写进去时加;有测试 |
| **P1** | 风格库最小闭环:库级目录、注册表扩展、库级会话与工具、从零做一条、真实预览、定稿、检索得到 | 在风格库里做出一套风格并定稿;`list_references` 找得到、`read_reference` 读得到;预览是渲出来的不是示意的 |
| **P2** | 沿用:`use_style`、硬链接、许可合并、风格锚、`propose_options` 的 `from`、工作区默认风格 | 新片沿用后画面风格与条目一致;credits 里有条目的许可;不联网也能渲 |
| **P3** | 从片子沉淀:两个触发口(agent 建议 + 显式发起) | 一部已有片子能沉淀成条目,清单与片子事实一致 |
| **P4** | 字体与第三方库、版本回退与归档、导出导入 | 沿用带字体与库的条目,许可齐全;回退到旧版本;条目目录能带走再导入 |

沉淀前后的 bench 对比(R25 欠的那项)在 P2 结束时跑。

## 14. 风险与待定

| 风险 | 缓解 |
|---|---|
| 渲染器对没有 `film.html` 的目录出静帧未验证 | P1 第一件事;不行就换一条渲染路径 |
| 整套中文字体体积大 | 条目设体积上限;沿用后按需补子集 |
| 第三方许可(尤其 GSAP 标准许可)随条目流出 | 条目 `credits.json` 是权威,导出时必带 |
| 第三种 scope 要改 Agent 与 Studio 两处 | P1 单独一期,不与沿用混做 |
| 库级目录被 `listWorkspaces` 枚举 | 已被现有过滤规则挡掉;不能建名叫 `styles` 的工作区 |

待定:

1. 条目 id 的命名规则(建议小写字母、数字、连字符,与引擎名一致)。
2. 预览里要不要带旁白与配乐,还是只出画面。
3. 导出格式:整目录 zip,还是带清单的包。
4. 风格库会话要不要支持「托管」(agent 直接做到底)。

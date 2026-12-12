# Motionshot 质量体系与 30 分钟长片方案

定稿于 2026-12-05。原则:**代码只做模型没有的眼睛、耳朵、记忆和计算器,创作决定交给模型。**

## 1. 现状基线

| 轨道 | 现在有什么 | 缺口 |
|---|---|---|
| 画面 | 模型逐镜写自包含页面;Canvas / WebGL 可用;3 篇风格指南;出静帧自审 | 没有第三方库可用;没有字体入库;风格指南少 |
| 旁白 | 逐句合成,返回真实时长和逐词时间;语音回查相似度低于 0.85 拒绝 | 音色可能混用;旁白比镜头长时没有报警 |
| 配乐 | `synth.ts` 316 行,4 种情绪(BPM 66/96/120/54),全正弦音色,整段一次合成 | 没有调性和声部;不按段落起落;不让人声;只有一种合成方式 |
| 音效 | 6 种:whoosh、pop、click、riser、impact、tick | 种类少;没有和事件对齐 |
| 字幕 | 旁白的 `.vtt` 就是字幕时间,页面里自己画 | 没有统一样式;没有整片字幕文件;没有断句和停留检查 |
| 衔接 | 交叉淡化双写淡变并校验;分段渲染切点干净 | 切点与拍点没有比对;长静止镜头没有报警 |
| 轨道和谐 | 旁白与画面 `data-shot` 配对校验;总响度归一到 −14 LUFS | 人声与配乐电平差、让路、音效压人声都没有检查 |

## 2. 层级模型

```
工作区(为什么做、给谁看、什么调性)
└── 片子(这一部讲什么、多长、什么画幅)
    └── 章(长片内部的分段,不建文件夹)
```

| 层 | 内容 | 位置 |
|---|---|---|
| 工作区 | `title`、`description`(一句话);`background`、`intent`、`goals`、`audience`、`platform`、`style`、`cover`(选填) | `<工作区>/.state/workspace.json`、`cover.png` |
| 片子 | 一句话需求(`brief`)、显示名、是否变体、本片音色(`voice`) | `<片>/.state/film.json` |
| 片子 | 完整简报与策划,自由文本 | `<片>/treatment.md` |
| 章 | 章节进度 | `<片>/.state/chapters.json` |

建工作区只填名称和一句话,其余不强制:用户多半说不清,这些信息在讨论里长出来。agent 第一次开工时先写出自己的理解让用户确认,再用 `update_workspace` 写回;用户在工作台手改过的字段记在 `.state/workspace-human.json`,agent 不覆盖。

不新建 `plan.json`,不做策划解析器。旧单片子结构不再兼容。

## 3. 制作流程与门禁

| 阶段 | 动作 | 门禁 |
|---|---|---|
| 接需求 | 读工作区意图、目标、受众、风格;缺什么连同片子的事实一起问一次 | 缺事实就停下问 |
| 写策划 | 主题、候选结构、分镜表(编号、时长、这一镜讲什么、关键帧在第几秒);超过 5 分钟时在内部拆成制作段落 | 策划与分镜由用户确认(长片必选);时长相加、语速预算由计算器工具核对 |
| 定画面 | 写关键镜头的真实页面,出静帧自审,再给用户看 | `look` 门禁 |
| 逐镜制作 | 页面、旁白(按真实时长定镜头时长)、图片、配乐、音效 | 旁白回查不一致要改文案 |
| 排剪辑单与混音 | `timeline.js`、`film.html`、配乐让路曲线 | 剪辑单写入前校验;让路与旁白超时由工具报警 |
| 样片 | 10–15 秒样片;长片可对内部制作段落渲小样自审 | `sample` 门禁;不向用户确认段落 |
| 整片渲染 | 按镜头分段渲染,没改到的段复用,出片自动响度归一 | `look` 已批准;长片的内部段落进度由 agent 自记,不作为用户门禁 |
| 体检与审片 | 实测;换一个干净上下文看联系表和报警点附近的帧 | 实测不过返修;审片最多两轮 |
| 交付 | 海报、素材许可、重建脚本、整片字幕、交付说明 | 无 |

门禁只能由用户批准,agent 没有批准或撤销的入口。

## 4. 七个维度的提升

### 画面

| 项 | 做法 | 性质 |
|---|---|---|
| 取库进片子 | 工具 `use_lib`:把 p5.js、Three.js、GSAP、Lottie、KaTeX 从 npm 复制到 `assets/lib/<库名>/`,版本和许可写进 credits;升级前提示整片要重渲 | 工具 |
| 字体入库 | 工具 `use_font`:OFL 字体下载到 `assets/fonts/`,中文按本片用字子集化 | 工具 |
| 风格指南 | 3 篇扩到 8 篇,纯文字 | 知识 |
| 跨镜一致性 | 每章开工先读全片设定和上一章的两个镜头页面;审片专门看一致性 | 模型 |
| 公式 | KaTeX 页面内排版;要 TeX 质量时用 mathjax-full 在 node 端预渲染成 SVG | 工具 |

页面必须自包含、不访问外网:渲染时引用的每个资源都要来自片子文件夹内的相对路径。原因:确定性、可重建、分段缓存按片子内容哈希、离线与许可合规。

### 旁白

| 项 | 做法 | 性质 |
|---|---|---|
| 音色一致 | 第一句的音色记在 `film.json`,后续缺省沿用 | 状态 |
| 旁白超时报警 | 镜头时长短于旁白时长加 0.3 秒时报警 | 工具 |
| 语速与停顿 | 句子短、一口气说得完;句间停顿由剪辑单决定 | 知识 |

### 配乐:一份乐谱,多种渲染方式

```ts
interface Score {
  bpm: number
  key: string
  sections: Array<{ at: number; energy: number }>
  notes: Array<{ t: number; instrument: string; pitch: number; dur: number; vel: number; pan: number }>
}

interface MusicProvider {
  id: 'synth' | 'sampler' | 'service'
  available(): Promise<{ ok: boolean; reason?: string }>
  render(score: Score, opts: { seconds: number; seed?: number }): Promise<{ file: string; credits: string[] }>
}
```

| 后端 | 说明 |
|---|---|
| `synth` | 代码合成,重做:调性、和弦进行、分声部、包络、混响、立体声;情绪 8–10 种;确定性,零下载 |
| `sampler` | 采样音色库(CC0),按需下载到缓存目录,许可写进 credits |
| `service` | 外部生成服务或正版曲库;能力缺失时明确降级到 `synth` |

`make_music` 增加 `provider` 参数,缺省按可用性选。另有:按段落起落、让人声(`duck`)、长片按章生成并压缩。

### 音效

种类从 6 种扩到 12–15 种,带随机种子;时间取自 `timeline.js` 的事件,不铺满。

### 字幕

样式写进风格指南;一个计算器工具核对每行字数与停留时长(中文约每秒 4 字再加半秒);新增 `export_subtitles` 汇总成 `<片名>.srt` 作为交付物;是否挡主体由审片看。

### 衔接

工具比对 `timeline.js` 的拍点与剪辑单切点,返回偏差毫秒数;体检把静止区间对照镜头时长,过长报警;转场只在节奏切换处用,相邻镜头避免同景别跳切。

### 各轨道之间的和谐

全部是实测和计算,汇总进 `review_film` 的报告。

| 检查 | 目标 |
|---|---|
| 人声与配乐电平差 | 人声高出约 10 dB |
| 让路是否生效 | 有人声的时间段配乐被压低 6–10 dB |
| 音效压人声 | 无 |
| 旁白与画面成对 | 保持现有 `data-shot` 校验 |
| 字幕与旁白同步 | 字幕时间不超出所属旁白片段 |
| 切点与拍点 | 偏差趋近 0 |
| 整体响度与峰值 | −14 LUFS,真峰值上限 −1 |
| 整体观感 | 联系表加干净的审片上下文 |

## 5. 30 分钟长片

| 项 | 内容 |
|---|---|
| 上限 | 单片 30 分钟(1800 秒);超过 5 分钟时在内部拆成制作段落,每段 2–5 分钟;分章只是内部安排,不进入产品界面 |
| 章的组织 | 不建第三层文件夹;镜头仍在 `shots/`,剪辑单仍一份,成片一次渲染,没改到的镜头走分段缓存 |
| 制作方式 | `director.ts` 每段开上下文干净的会话,共享工作区设定和全片风格 |
| 门禁 | agent 每段渲一小段样片自审并记进度;整片样片仍走 `sample` 门禁,章节确认不出现 |
| 续做 | 章节进度写进 `chapters.json`,中断后从断点接着做 |
| 预算 | 环境变量设 token 或费用上限,超出停下等人 |

本节是组织方式与门禁的结论。上下文分层、连续性台账、`patch_film` 写入模型与 5/10/30 分钟验收标准见 `docs/LONG-FILM.md`(待评审,评审通过后再动实现)。

## 6. 阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 地基 | 测试集 `bench/`;五项可行性实测;清理旧兼容与历史数据;方案文档 | 一条命令出报告;每项实测都有数字 |
| P1 轨道和谐与工具 | 工作区与片级字段;`use_lib`、`use_font`;配乐让路;人声配乐电平差、静音、音效压人声、过长静止镜头;字幕导出与断句计算器;旁白超时报警;音色一致;切点对拍点 | 测试集上硬指标全部达标 |
| P2 画面与配乐提升 | 配乐三后端与引擎重做、音效扩充、8 篇风格指南、审片用干净上下文 | 人工评分比 P0 基线有可见提升 |
| P3 长片 | `director.ts`、按章门禁、`chapters.json`、预算护栏、章节进度接口 | 30 分钟简报完整出片;中断后能续做 |
| P4 案例与灵感 | 案例数据与接口、示例片与真实封面;与另一会话的界面接入 | 每张卡都有示例片 |

每个阶段单独提交,提交前跑 `pnpm typecheck` 和 `pnpm test`。

## 7. 改动清单

| 包 | 改动 |
|---|---|
| `protocol` | `library.ts`:`WorkspaceInfo` 扩充、`FilmMeta` 加 `brief` 与 `voice`、删旧结构兼容;`film-doc.ts`:`Override` 加 `volume` 曲线;新增 `cases.ts`(案例的列出与 fork) |
| `render` | `synth.ts` 拆为 `audio/{wav,score,synth,sampler,service,sfx,duck,encode,index}.ts`(一份乐谱、三个后端);`partial.ts`:分段并发渲染、并段、`--workers` 透传 |
| `review` | `inspect.ts` 增静音、真峰值;新增 `harmony.ts`:人声与配乐电平差、音效压人声、镜头里长时间不动 |
| `agent` | `tools.ts` 拆为 `tools/` 目录;新增 `use_lib`、`use_font`、`mix_audio`、`export_subtitles`、`check_plan`、`check_subtitles`、`check_cues`、`plan_chapters`、`mark_chapter`;`render_film` 可按内部段落渲小样;`get_workspace` 返回工作区意图与片级简报;`film-workspace.ts`:段的进度写进真正的文件夹(仅内部);`prompt.ts` 按阶段重写;新增 `reviewer.ts`(独立审片)、`director.ts`(按段推进与预算护栏);CLI 加 `--chapters` |
| `guides` | 风格扩到 8 篇;新增声音、节奏、字幕三篇技法 |
| `studio` | `server.ts`:`POST /api/workspaces` 接受新字段,新增 `PATCH /api/workspaces/:w`、封面上传、案例列表与 fork;章节进度仅服务端内部保留,前端不再渲染章节面板与确认 |
| `bench/` | 12 条测试简报、`run.ts`、实测脚本 `spikes/`、案例生成 `make-cases.ts`、结果 `results/` |
| `cases/` | 两个可直接开工的案例(代码即画面、片头),带随片字体、真实封面与示例片。2026-12-12 起案例不随仓库提供,之后换质量更高的案例 |

## 8. P0 实测结果

脚本在 `bench/spikes/`,数字来自本机(32 核、无 GPU、OpenFilm 0.5.3、ffmpeg 7.0.2)。

| 项 | 结果 |
|---|---|
| `volume` 覆盖 | 生效,幅度线性:整段 0.5 → −6.0 dB,0.25 → −12.0 dB。让路曲线 `[0,1]→[10,0.1]→[20,1]` 的中段比首尾低 9.2 dB。配乐让路可以直接写进剪辑单,不必渲染后处理 |
| `volume` 的时间基准 | 片段被 `#t=` 裁掉开头时,曲线的时间按**素材自己的时间**算(实测 `bench/spikes/volume-trim.ts`)。`mix_audio` 已按素材时间换算 |
| 无头浏览器 WebGL | WebGL2 可用,但是软件渲染(SwiftShader):慢,且画面可能与 GPU 不同。Three.js 能用,重场景要提示用户 |
| 配乐体积与耗时 | 旧引擎:60 秒 10.1 MB / 3.7 秒;10 分钟 100.9 MB / 38 秒;30 分钟 302.8 MB / 153 秒。新引擎(乐谱 + 合成):60 秒 7.7 秒;5 分钟 38 秒;10 分钟 76 秒。一段上限 10 分钟,更长的片子按章生成;超过 2 分钟自动压成 flac |
| 音频格式 | 渲染器接受 flac、m4a、mp3(都转成 AAC 进成片),所以长配乐可以放心压缩 |
| 30 分钟剪辑单 | 180 个 10 秒镜头,校验 0 问题,切成 180 段 |
| 60 秒整片 | 6 段,渲染 1.4 分钟,成片 1.2 MB,体检不到 0.1 分钟 |
| 30 分钟整片 | 180 段串行渲染 56.4 分钟(每段约 18 秒),成片 79.3 MB、1800.03 秒、30fps、1920×1080;响度归一 −19 → −14 LUFS;体检 1.1 分钟,单量响度 0.3 分钟 |
| 分段的开销与并发 | 每段固定开销约十几秒(另起浏览器),画面本身约 22 毫秒一帧。24 个 10 秒镜头:串行 5.7 分钟;6 段并发 4.7 分钟;并段到 60 秒 + 2 段并发 3.1 分钟;再把 workers 调到 8 是 2.9 分钟。也就是并段与并发合计约快一倍,30 分钟整片从 56 分钟降到半小时上下 |
| 渲染器的 workers | 60 秒一段:`--workers 1` 158.6 秒;缺省(约 4)53.5 秒;8 个 39.8 秒。10 秒一段时 workers 几乎没用(13.8 秒对 13.1 秒) |

长片的推荐配置:`MOTIONSHOT_SEGMENT_MERGE_SECONDS=60 MOTIONSHOT_RENDER_WORKERS=8`,并发保持 2。

## 9. 进度

P0–P4 的代码都已落地并已提交;当前 `pnpm typecheck` 通过,默认 `pnpm test` 24 个文件 / 287 通过、8 跳过(其中 1 条 UI 冒烟默认跳过);`pnpm test:ui` 另跑 1 条浏览器冒烟(2026-12-08)。

**P0 地基**:清理旧结构兼容与历史数据;`bench/`(12 条简报、`run.ts`、`spikes/`);五项实测;本文件。

**P1 轨道和谐与工具**

| 项 | 落点 |
|---|---|
| 工具目录化 | `agent/src/tools.ts` 拆成 `tools/{shared,project,assets,film,mix,checks,subtitles,libs,fonts,chapters,index}.ts` |
| 工作区层字段 | `WorkspaceInfo` 加 `background`、`intent`、`goals`、`audience`、`platform`、`style`、`cover`;`POST /api/workspaces` 收这些字段;新增 `PATCH /api/workspaces/:w` 与封面上传、读取;首句改为写进片子的 `film.json` |
| 工作区层写回 | 新增 `update_workspace`:agent 把讨论出来的背景、意图、目标、受众写回 `workspace.json`;用户手改过的字段不覆盖(`force=true` 才覆盖);空串不清空 |
| 片级状态 | `FilmMeta` 加 `brief`、`voice`;`generate_voice` 记住第一次给的音色,之后缺省沿用 |
| 配乐让路 | `Override.volume` 曲线(协议校验:点列、时间递增、≤1000 点);`mix_audio` 按旁白算曲线写进剪辑单,不动用户手改与锁定的片段,并报出旁白比画面长的镜头 |
| 计算器 | `check_plan`、`check_subtitles`、`check_cues` |
| 字幕 | `export_subtitles` 导出 `<片名>.srt`,可按字数拆条 |
| 轨道和谐 | `inspect.ts` 加静音检测与真峰值;`review/src/harmony.ts`:人声与配乐电平差(计入让路曲线)、音效压人声、镜头里长时间不动 |
| 取库进片子 | `use_lib`:p5、three、gsap、lottie、katex 复制到 `assets/lib/<库名>/`,版本与许可进 credits;换版本要显式 `upgrade=true` |
| 字体入库 | `use_font`:从 Google Fonts 下载 woff2 到 `assets/fonts/` 并写 `fonts.css`,中文按用字做子集 |

**P2 画面与配乐提升**

| 项 | 落点 |
|---|---|
| 配乐三后端 | `render/src/audio/`:一份乐谱(`score.ts`)+ 代码合成(`synth.ts`)、采样音色库(`sampler.ts`)、外部服务(`service.ts`);`renderMusic` 按可用性挑,`make_music` 多了 `provider`、`sections`、`seed` |
| 配乐引擎重做 | 9 种情绪、调性与和弦进行、垫音/低音/旋律/打击分声部、包络、混响、立体声;段落能量决定疏密;结尾回主和弦 |
| 长音频 | 一段上限 10 分钟,超过 2 分钟自动压成 flac(`encode.ts`) |
| 音效 | 6 种扩到 14 种,带种子 |
| 让路 | 曲线计算移到 `audio/duck.ts`,按素材时间换算 |
| 风格指南 | 3 篇扩到 8 篇(新增黑板粉笔、版画、大字幕口播、数字动画、暗色纪录片) |
| 技法 | 新增 `audio`、`pacing`、`subtitle` 三篇;技术指南补上库、字体与计算器 |
| 独立审片 | `agent/src/reviewer.ts`:干净上下文看策划、实测与联系表,只列问题;`review_film` 默认带回(`critique=false` 可关) |

**P3 长片**

| 项 | 落点 |
|---|---|
| 分章 | `plan_chapters` 写 `.state/chapters.json`(每段 2–5 分钟,合计 ≤30 分钟);`mark_chapter` 记进度。仅内部使用,不暴露为用户确认 |
| 段落门禁 | 超过 5 分钟时在内部拆段;`request_approval` 只接受 `treatment` / `look` / `sample`,`chapter:<id>` 会被拒绝;`render_film(chapter="<id>")` 只用于渲一段小样自审 |
| 跨轮次状态 | 段的进度写进真正的文件夹,草稿丢掉也还在 |
| 按段推进 | `agent/src/director.ts`:每段一个干净上下文,已渲过的段记进度;不停下来向用户确认段落;CLI `--chapters`;工作台 `POST …/direct` |
| 预算护栏 | `MOTIONSHOT_BUDGET`(工具调用数),用完就停 |
| 渲染提速 | 分段并发(`MOTIONSHOT_RENDER_CONCURRENCY`,缺省 2)、并段(`MOTIONSHOT_SEGMENT_MERGE_SECONDS`)、渲染器 workers(`MOTIONSHOT_RENDER_WORKERS`) |
| 章节接口 | 状态里带 `chapters` 供内部进度展示;`GET …/chapters` 读进度(前端不再渲染章节面板) |

**P4 案例与灵感**

| 项 | 落点 |
|---|---|
| 案例数据 | `protocol/src/cases.ts`:`listCases`、`readCase`;`store/src/library.ts`:`libraryService.forkCase`(源文件与素材带过去,成片、状态、门禁不带;同时写库与文件) |
| 案例接口 | `GET /api/cases`、`GET /api/cases/:id/poster` 与 `/film`、`POST /api/cases/:id/fork` |
| 示例片与封面 | `cases/code-is-picture`(7.5 秒,1280×720,默片)与 `cases/logo-sting`(8 秒,1920×1080,−14.6 LUFS),都带随片字体、真实封面与示例片;`pnpm cases` 重新生成(2026-12-12 起案例不随仓库提供,片头的源码要先手工放回) |
| 界面 | 另一会话的 `app.js` 里 `CASES` 仍是写死的数组,等那边提交后改成读 `/api/cases` |

`use_lib` 的许可要留意:p5 是 LGPL-2.1,gsap 是 GSAP 自己的免费许可(不是 OSI 许可),其余三个是 MIT。案例里的字体是 Noto Sans SC(OFL-1.1)。

## 10. 已定与待定

已定:工作区层字段与必填范围(名称与一句话之外都选填,靠讨论补齐);片级简报进 `film.json`;策划只用 `treatment.md`;长片在“一部片子内拆制作段落”,段落只作内部排期与进度,不进入产品交互;配乐多后端;不兼容旧结构;方案文档放 `docs/`。

待定:

- 采样音色库具体选哪几套(`sampler` 后端已经能跑,放一个包到 `MOTIONSHOT_SAMPLE_PACK` 即可)。
- `bench` 单轮真实模型预算的数额;跑一轮 `pnpm bench --all` 需要 `.env` 里的模型密钥。
- 工作台界面(另一会话)的接入:工作区设定面板(背景、意图、目标、受众)、案例卡片。接口都已就绪。
- 长片渲染的推荐配置要写进使用说明:`MOTIONSHOT_SEGMENT_MERGE_SECONDS=60 MOTIONSHOT_RENDER_WORKERS=8`。

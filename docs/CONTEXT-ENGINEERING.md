# 上下文工程与工具收敛

## 核心问题

从 `films/untitled-2/film-7` 实测:68 步、212 次工具调用、22.2 分钟,产出 46 段旁白 + 3 个镜头页,`film.html` 0 片段,最后被停滞熔断。

**读 96 次、写 11 次**:`recall` 31 次 / 183916 字、`read_file` 65 次 / 170110 字,占回执总量 70.9%。`put_film`、`patch_film`、`voice_cues`、`mix_audio`、`check_sync` 全部 0 次。

七个问题:

| # | 问题 | 位置 |
| --- | --- | --- |
| 1 | **固定开销占预算 43%**:48 个工具定义 27124 字 + 系统提示 7557 字 = 34681 字,而 `CONTEXT_BUDGET_CHARS` 只有 80000。且预算是**字符**不是 token,工具定义是中文+JSON 混排(约 1.18 token/字),真实占用可能低估 2–3 倍 | `context.ts:12` |
| 2 | **工作集按消息条数定**:`WORK_SET_MESSAGES = 12`,每步新增 4.2 条 → 只覆盖 **2.86 步**。折叠时 `keepFrom = length - 12` 按**下标一刀切**,可能拆散 tool call 与 result | `context.ts:18, 329` |
| 3 | **折叠后 `read_file` 不留正文**:只剩 `file/offset/chars/total/truncated`,36 个函数名一个不剩 → 模型只能 `recall` 取回。而 `foldTool` 里 240 字 head 兜底**只在 JSON 解析失败时生效**,合法 JSON 走 digest 分支绕过 → 所有工具的摘要都不带正文开头 | `context.ts:246, 278-292` |
| 4 | **状态索引漏 `assets/`**:用 `sourceFiles()`,而它跳过 assets → 模型每步的小抄里看不到自己写的绘图库。film-7 三次成功写入(`assets/scenes.js` 4343 / 26078 字、`assets/base.js` 2881 字)一次都看不到 | `context.ts:220`、`film-workspace.ts:602` |
| 5 | **回执回显整份剪辑单**:`put_film` / `patch_film` / `mix_audio` 都回 `film: doc`。180 镜 ≈ 26k,必然撞 20k 上限。`patch_film` 号称局部改,改一个片段也回 20k | `film.ts:64, 143`、`mix.ts:177` |
| 6 | **守卫有洞**:`guardedFile` 只拦 `film.html`、`assets/lib|fonts`、隐藏路径,`voice.js` 不在其中 → film-7 step 18 手写了 25 字的 `window.VOICE={shots:{}}`。更严重:守卫只在 `write_file`/`delete_file` 调用,`export_subtitles` / `make_poster` / `render_film` 的 `out` 参数直接写盘,`export_subtitles({out:'film.html'})` 会把剪辑单覆盖成 srt | `shared.ts:481`、`subtitles.ts:126`、`film.ts:258, 397` |
| 7 | **48 个工具在退化区间**:Anthropic 官方口径是超过 30–50 个工具选择准确率开始退化;官方建议工具定义 >10K token 时上 tool search | — |

## 实现方案

### 批 1:止血(不改架构,风险最低)

| ID | 改动 | 位置 |
| --- | --- | --- |
| T01 | 三个工具的回执**只去掉 `film: doc` 整份剪辑单**,其余字段全留(见下表) | `film.ts:64, 143`、`mix.ts:177` |
| T02 | `guardedFile` 加 `voice.js`;并复用到 `export_subtitles` / `make_poster` / `render_film` 的 `out` 与 `delete_file` | `shared.ts:481` |
| M01 | 在 `stateIndex` 里加一段「自绘的画面代码」,见下 | `context.ts:223` 后、`film-workspace.ts:622` |

**M01 具体做什么**:`stateIndex`(`context.ts:209-229`)现在拼 4 段 —— 记忆摘要、配音索引、「片子里的文件」、「还差的」。问题在第 220 行用 `workspace.sourceFiles()`,而它跳过 `assets` 目录,所以「片子里的文件」这一行永远列不到模型自己写的绘图库。

在第 223 行后面**新加一段**,复用已存在的 `authoredAssetStats()`(`film-workspace.ts:622`,停滞指纹修复时写的,正好返回 `assets/` 下模型自己写的文本文件、跳过 `assets/lib` 与 `assets/fonts`):

```
现在:                        加完之后:
片子里的文件 5 个:            片子里的文件 5 个:
shots/04.html、shots/09.html、  shots/04.html、shots/09.html、
shots/10.html、treatment.md、  shots/10.html、treatment.md、
voice.js                      voice.js
                            自绘的画面代码 3 个:        ← 新增
                              assets/base.css、
                              assets/base.js、
                              assets/scenes.js
还差的:                       还差的:
- 镜头页 3 个…                - 镜头页 3 个…
```

**为什么有用**:模型每一步都看到这段小抄。film-7 写了三次绘图库(step 19 `assets/scenes.js` 4343 字、step 25 `assets/base.js` 2881 字、step 57 `assets/scenes.js` 26078 字),小抄里一次都看不到,只能靠 `read_file` 确认自己写过什么 —— 65 次重读就是这么来的。

**不改 `sourceFiles()`**:它被「空片判断」依赖(`film-workspace.ts:602` 注释:「assets 是素材,不是这部片子写了什么,空片判断不能把它算成内容」)。所以是新加一段,不是改第 220 行的数据源。

**T01 逐工具保留哪些字段**(只砍 `film: doc`,它是唯一的大头):

| 工具 | 保留 | 砍掉 | 为什么保留 |
| --- | --- | --- | --- |
| `put_film` | `warnings`、`filled` | `film: doc` | `filled` 是工具按素材时长补全起止的片段,模型必须知道(`prompt.ts:67` 写明「回你 filled」);`warnings` 要判断要不要修 |
| `patch_film` | `added`、`replaced`、`removed`、`missing`、`warnings`、`filled` | `film: doc` | 这四个是「这次改了什么」的确认;`missing` 尤其重要 —— 那些 id 不在剪辑单里、没删成(`film.ts:147`) |
| `mix_audio` | `ducked`、`skipped`、`tooLoud`、`voiceSpans`、`voiceLufs`、`targetDb`、`narrationOverruns` | `film: doc` | `tooLoud` 与 `narrationOverruns` 是 `prompt.ts:69` 明确要求的行为信号:配乐压不到要重生成、旁白比画面长要修 |

**为什么砍 `film: doc` 是安全的**:状态索引每步已有「剪辑单 N 镜,约 X 秒,校验 M 个问题」(`context.ts:152`),要看某一页用 `read_file`——`prompt.ts:67` 也这么引导。整份 doc 是唯一的大头(180 镜 ≈ 26k,必撞 20k 上限),其余字段加起来不到 1k。

**不要砍成「只回成功」**:模型下一步的判断全靠这些字段 —— 没有 `filled` 它不知道自己漏写的起止被补了、没有 `missing` 它以为删成功了、没有 `tooLoud` 它不知道配乐要重做。

验收:`tsc --noEmit` 无输出、`vitest run` 全绿;180 镜假剪辑单验证 `patch_film` 回执 <1k;`export_subtitles({out:'film.html'})` 被拒。

**批 1 已全部落地**(T01 / T02 / M01):`put_film` / `patch_film` / `mix_audio` 的回执不再带 `film: doc`;`guardedFile` 拦 `voice.js`,`guardedOut` 复用到 `export_subtitles` / `make_poster` / `render_film` 的 `out`;`stateIndex` 多了「自绘的画面代码」一段。

同一类问题还剩一处:`get_workspace` 的回执带整份剪辑单——已改成只回摘要(画幅、片段数、时长、轨道数),180 镜的片子实测回执 2.3 万 → 7.1k 字符;某个片段的精确字段走 `read_file(clip=…)`,整份走 `read_file(file="film.html")`。

### 批 2:量准预算(不改行为)

| ID | 改动 |
| --- | --- |
| C01 | 预算单位从字符改 token |
| C02 | 工具定义计入预算(现在完全没算) |
| C03 | 实测基线:34681 字固定开销 = ? token;film-7 的 68 步视图各多少 token |

**先做这批的理由**:现在关于「预算够不够」的判断全是猜的。按字符算固定开销 43%,按 token 可能是 60%+。

### 批 3:换入换出(主体改动)

工具结果分三类,各走各的路:

| 类别 | 例子 | 策略 |
| --- | --- | --- |
| 可重取的只读结果 | `read_file`、`list_files`、`get_workspace`、`read_reference` | **换出**:留摘要 + 取回地址,需要时重调 |
| 有副作用的生成结果 | `generate_voice`、`make_music`、`render_film` | **保护**:不进换出,只留事实摘要(重生成要花钱) |
| 精确值 | 时间码、片段 id、素材路径、时长 | **绝不进摘要**:必须能从结构化状态或一次工具调用里拿回,见 M02 |

**第三类是什么意思**:批 3 的换出与摘要都会丢信息,这一类规定「哪些值丢不得」。摘要最容易掉的就是精确值(端口、超时、阈值、版本号),时间码与片段 id 是同一类 —— 所以不能指望摘要,要么在状态索引里(每步重算、不受折叠影响),要么保证一次工具调用能拿回。

**现状核查**(`stateIndex` `context.ts:209-229` 实际拼的 4 段):

| 精确值 | 在状态索引里 | 位置 |
| --- | --- | --- |
| 旁白时长、素材路径 | ✅ | 配音索引 `context.ts:216` |
| 剪辑单总时长 / 镜数 | ✅ | `memoryBrief` `context.ts:152` |
| 文件路径 | ✅ | 文件清单 `context.ts:220-222` |
| **片段 id** | ❌ | 只在 `film.html` 里 |
| **时间码** | ❌ | 只在 `film.html` 与 `voice.js` 里 |

后两项是缺口:180 镜的 `film.html` 约 26k,`read_file` 一次最多 12000 字(`workspace.ts:313`),要读三次。M02 就是补这个。

| ID | 改动 |
| --- | --- |
| C05 | 换出:超阈值存外部,上下文留预览 + 引用。**在结果进对话之前做**,不是溢出后截断 |
| C06 | 安全切点:切点落在 tool call 与 result 之间时**向前移动**到完整边界 |
| C07 | 工作集改成**按步 + 按预算**:从最新一步往回累加,装到预算 40% 为止,步数 3–8 封顶。常量换成 `WORK_SET_MIN_STEPS=3` / `MAX_STEPS=8` / `RATIO=0.4` |
| C08 | `foldTool` 的 head 兜底在 JSON 解析成功时也生效(通用,48 个工具一起受益) |
| C09 | `read_file` 摘要加结构骨架(函数名 / 选择器 / 行数) |
| M02 | 补齐精确值的取回路径:片段 id 与时间码现在只能靠 `read_file('film.html')` 拿(180 镜 ≈ 26k,一次最多 12000 字,要读三次)。二选一:① 状态索引加「剪辑单里有哪些片段 id」一行;② 给 `read_file` 加按片段 id 查的入口 |

**C07 的依据**:film-7 每步平均 3.12 次调用、回执平均 2356 字 → 一步约 7500 字,0.4 × 77000 ≈ 30800 正好装 4–6 步。

**取舍**:工作集变大 → 折叠区变小 → 更早的过程摘要变少。但事实不会丢(状态索引每步重算、不截断),丢的只是过程。

**C06 必须自己实现**:LangChain `trim_messages` 明确不保证配对;OpenAI 官方承认 `limit` 会切断轮次;Microsoft 干脆把含 function call/result 的消息整个排除 —— 我们每步都调工具,排除等于丢全部历史,只能改成「向前移动切点」。

验收:构造含 tool call/result 的长对话,验证切点永远落在完整边界;重放 film-7 trace,验证 `recall` 次数下降。

### 批 4:工具收敛

实测基线(`npx tsx` 量注册表):**48 个工具,整份 `tools` JSON 27348 字**(description 7362 + parameters 15867);系统提示 7557 字。参数描述合计 3323 字,去掉描述后的骨架 6322 字。工具描述与系统提示只重复约 453 字 —— **省字的主战场是 parameters,不是 description**。

**做 6 项**(已全部完成,实测见下):

| ID | 改动 | 收益(实测) |
| --- | --- | --- |
| T03 | 删 `list_audio_sources`:`get_workspace.capabilities.audio.providers` 已是全量来源、每项带 `kinds` / `modes` / `cost` / `available`,只多一个 `kind` 过滤 | 少 1 个工具 |
| T04 | `check_film` 三合一(`check_density` + `check_sync` + `check_fonts`),默认只回 problems + 计数 | 少 2 个工具;`check_film` 775 字(desc 332 + params 443) |
| T05 | `propose_options` 参数瘦身(单条 parameters 2179 字,占全部参数 13.7%):`plans[].subtitles` / `voice` 与 `styles[].references` 降级为换行文本 | 2179 → 2057,**只省 122 字**(原估 -900 偏乐观:大头是 JSON 骨架,不是数组项) |
| T06 | `get_image` + `get_video` 合成 `get_media`:两段几乎相同的检索落盘(`stock.search` → `fetch` → `writeAsset` → `addCredit`),`get_video` 就是 `get_image` 的 query 分支加 `kind='video'` | 少 1 个工具;`get_media` 516 字(desc 239 + params 277) |
| T07 | `create_film` / `update_film` 的 `title` 说明去重(两处各写一遍「不要用"做第2部""下一步做什么"这类指令语」),`review_film.limits` 的 243 字描述压成一句 | `create_film` desc 318 → 149;`limits` 246 → 34(键名改由报错列出) |
| T08 | 工具描述里与系统提示重复的句子删掉 | 按「最长公共子串 ≥12 字」量,重复 1269 → 987 字(文档原记的 453 字是另一种口径) |

**实测结果**(`npx tsx` 量注册表):

| 量 | 批 4 前 | 批 4 后 |
| --- | --- | --- |
| 工具数 | 48 | **44** |
| 整份 `tools` JSON | 27348 字 | **26114 字**(-1234,-4.5%) |
| description 合计 | 7362 | 6946 |
| parameters 合计 | 15867 | 15410 |
| 系统提示 | 7557 | 7633(+76:`check_film(aspect=…)` 与 `get_media(kind=…)` 比旧工具名长) |

原估「27348 → 约 25300(-7.5%)」没达到:实际 -4.5%。差额主要在 T05(省 122 而非 900)与 T04(`check_film` 775 字而非约 350 —— 三个 aspect 的判别说明得留在描述里,否则模型不知道 `aspect` 有哪三项)。

验证:`npx tsc -p tsconfig.json --noEmit` 无输出;`npx vitest run` → **24 文件通过 / 1 跳过,414 passed / 8 skipped**(批 3 后 413,新增 1 条 `get_media(kind=video)` 传 `prompt` 报错)。

**T03 的依据**(`capabilities/src/audio/registry.ts:21-34`):`list()` 返回的 `AudioSourceInfo` 已经带 `kinds` / `modes` / `cost` / `license` / `available` / `reason`;`capabilitySummary()`(`capabilities/src/index.ts:237-242`)原样把它放进 `get_workspace.capabilities.audio.providers`。模型要按 kind 挑,看 `kinds` 数组即可。

**T04 的前置条件**(不做会出问题):
1. 判别参数不能叫 `target` —— `check_plan` 的入参就叫 `target`(目标总秒数),撞名会让模型填错
2. 结果键不统一:`onTarget` / `passes` / `inSync` / `families` → 统一成 `passes` + `skipped`
3. 三个 check 的全量行各自 10–16k,合并会撞回执上限 → 必须默认只回 problems + 计数

**T06 不合并 `prompt` 分支**:`get_image` 的 `prompt` 是图片生成、`get_video` 没有生成能力。合并后 `get_media(kind='video')` 传 `prompt` 要明确报错,不能静默忽略。

**明确不合并 6 项**:

| 不做 | 理由 |
| --- | --- |
| `put_film` + `patch_film` | 会让 patch 退化成 put,而 patch 存在的理由就是「put 要把全片重写一遍」(`film.ts:71`) |
| `read_file`/`list_files`/`write_file`/`delete_file` | **`readOnly` 是布尔标记**,合并后无法既读又写:只读永不拦、非只读第 3 次起不执行(`agent.ts:703-704`)。合成 `file(action='read')` 后必须标 `readOnly:false`,模型重复读同一页第 3 次会被判 `repeated_call`,反而丢掉「重读不拦」的保护 |
| `find_audio` + `use_audio` | 同一个理由:`find_audio` 是 `readOnly`、`use_audio` 会写 `assets/`,合并后重查候选第 3 次起会被拦,而查候选没有副作用 |
| `ask_user`/`request_approval`/`propose_options` | 三种 `Pause.kind`,都在 `PAUSE_TOOLS` 里豁免熔断;2479 字会摊到每次提问 |
| `references`/`research`/`memory`/`recall` | 四种存储、四种生命周期;合并会同时失去来源结构、80 字约束、seq 语义与只读标记 |
| `plan_parts` + `mark_part` | 只省 179 字,`prompt.ts` / `director.ts` 都要改 |


## 待定决策

**D1:预算单位怎么换算 token?**(仓库现在没有任何 tokenizer 依赖)
- A. 引入 `js-tiktoken` —— 匹配 OpenAI 兼容接口;但 Anthropic 官方说 tiktoken 低估 Claude 15–20%
- B. 继续用字符 + 实测系数 —— 零依赖;混排低估 2–3 倍
- C. 两遍法 —— 本地估算装箱 + 组装好完整请求后调接口精确计数兜底 ← 倾向

**D2:换出后怎么取回?**
- A. 保持 `recall(seq=N)`(已能用)
- B. 重调工具为主、`recall` 为辅 ← 倾向,但 `read_file` / `read_reference` 重读贵的留在 `recall`

**D3:先做哪批?** 倾向批 1(不碰预算分配,能立刻验证回执瘦身省了多少)。

**D4:批 4 的 `check_film` 三合一会让 19 处测试迁移,接受吗?** 还是只做 T01–T03(不改工具边界)?

**D5:预算目标值定多少?工作集上限是否与预算解耦?**

实测依据(`films/.motionshot/usage.jsonl`,1941 条真实用量,1M 窗口的模型):

| 量 | 值 |
| --- | --- |
| film-7 那 68 步的单步输入 | 最小 17193 / 中位约 35000 / **最大 50189 token** |
| film-7 输入合计 | **2369967 token**(约 237 万) |
| 全量 1941 次请求 | p50 30387 / **p90 133162** / **p99 249127** |

**判断:预算确实小。** 峰值 5 万只占 1M 窗口的 5%,连 Anthropic compaction 的最低触发线(5 万)都没到,更别说默认的 15 万。p90/p99 到 13–25 万,说明历史上有过大规模请求(大概是折叠上线前的旧轮次)。

**但加大预算解决不了 film-7 的问题**:它不是没地方放,是把预算花在了反复重读上 —— `recall` 31 次 / 183916 字、`read_file` 65 次 / 170110 字。预算从 5 万加到 20 万,它还是会重读,因为看不见自己写过什么(状态索引漏 `assets/`)、折叠后 `read_file` 不留正文。

**建议**:预算加大,但**排在批 1、批 2 之后**。先量准「80000 字符 = 多少 token」(C03),再定值;批 1 先做完才能看出 `read_file` / `recall` 降了多少,否则分不清是「预算够了」还是「问题解决了」。

倾向的数值(**待确认**):

| 参数 | 现在 | 建议 | 依据 |
| --- | --- | --- | --- |
| `CONTEXT_BUDGET_CHARS` | 80000 字符 | 改成 **token 预算**,约 20–30 万 | film-7 峰值 5 万;Anthropic compaction 默认 15 万、最低 5 万;留出「最近若干步完整 + 折叠区」的余量 |
| `FOLD_AT_RATIO` | 0.6 | 保持 0.6 | 不等撞满再裁 |
| 工作集 | 12 条消息 | 按步 + 按预算 40%,**3–8 步封顶** | 预算变大后工作集跟着变大,但要有上限 |

**代价必须说清**:每步都要重发整份上下文。film-7 那 68 步已经烧了 237 万 prompt token;预算翻 4 倍且工作集跟着放大,单轮成本大致线性上升。

**折中方案(倾向)**:预算加大,但工作集仍按 3–8 步封顶 —— 多出来的预算给**折叠区**(保留更多过程摘要),而不是无限扩大工作集。这样成本可控,而「看不见刚写的东西」由 M01 / C08 / C09 解决,不靠堆预算。

## 变更记录

| 日期 | 内容 |
| --- | --- |
| 2026-12-10 | 缺陷 A 已修:`authoredAssetStats()`(`film-workspace.ts:622`)纳入 `fingerprint()`(`agent.ts:870`),`assets/` 下模型自己写的文本文件算「片子往前走」,工具落的素材与 `assets/lib`、`assets/fonts` 不算。验证:400 passed / 8 skipped |
| 2026-12-10 | 本文档初稿 |
| 2026-12-10 | 加 D5:从 `films/.motionshot/usage.jsonl` 实测真实 token 用量 —— film-7 那 68 步单步输入峰值 50189 token、合计 237 万;全量 1941 次请求 p90 133162 / p99 249127。结论:预算确实小(只占 1M 窗口 5%),但加大预算解决不了 film-7 的重读问题,应排在批 1、批 2 之后 |
| 2026-12-31 | 追加批 5:记录工具数静态收敛(Batch 1:59→43)与三层单调动态暴露 + 能力简表瘦身(Batch 2)的实测前后对比数据 |

## 批 5：工具数收敛与动态分阶段暴露

批 4 之后新特性（文案阶段 `patch_script`/`check_script`、用户附件、`edit_file`、`write_shots`、`save_engine`、`write_credits`、`analyze_music`、风格库与工作区专属工具）持续合入，全局去重工具数反弹至 **59**（做片主对话 `TOOLS` **53** 具，`tools` JSON **37,508** 字，含系统提示与能力摘要的单步总固定开销 **52,958** 字），再次越过 Anthropic 30–50 具与 10K token 警戒线。批 5 分两个独立 PR 落地收敛：

- **PR 批次 1（静态注册表收敛，commit `962a137`）**：落地 M1–M7 / M9 / M10（暂缓 M8 `use_lib`/`use_font` 合并），全局去重工具数 **59 → 43**（`TOOLS` **53 → 41**、`styleScopeTools` **9 → 7**、`workspaceScopeTools` **8 → 6**、`shotWorkerTools` **10 → 9**），`TOOLS` JSON 降至 **32,444 字**（-13.5%），并锁定 `scripts/tool-count.baseline.json = 43`。
- **PR 批次 2（三层单调动态暴露 + 系统提示能力简表瘦身）**：不改静态注册表基线（保持 `43`），在 `tools/index.ts` 与 `agent.ts` 新增 `FilmStage = 'plan' | 'produce' | 'deliver'`、`filmStageOf(workspace)` 与 `resolveFilmTools(workspace, capabilities, floorStage?)`：
  1. **第 1 层（会话静态·能力裁剪）**：`!stock && !image` 隐藏 `get_media`；无可用音频检索源隐藏 `find_audio`；`!tts.available` 隐藏 `list_voices`/`generate_voice`/`voice_cues`；`!audio.available` 隐藏 `make_audio`。
  2. **第 2 层（轮内不变·上下文裁剪）**：无用户附件隐藏 `list_materials`/`set_material_usage`；`parts === 0 && memory === 0` 隐藏 `add_memory`/`read_memory`；`mode === 'visual' && voices === 0` 隐藏 `voice_cues`。写手 `shotWorkerTools(workspace?)` 同步在无附件时隐藏 `list_materials`（**9 → 8 具**）。
  3. **第 3 层（粗粒度·单调三阶段跃迁）**：`Agent` 维护 `roundStage`，每次 `send()` 新轮重算、同一轮内仅单调前进（`plan → produce → deliver`），守护前缀缓存命中率；`deliver` 保留 `patch_script`/`generate_voice`/`use_lib`/`use_font`/`create_film` 确保返修顺畅；显式传入 `options.tools` 时完全透传；`executeTool` 对未解锁但存在于 `TOOLS` 的工具返回 `code: 'stage_unavailable'` 及清晰解锁指引；`ask_user`/`request_approval` 恒常暴露。
  4. **系统提示能力简表瘦身**：`compactCapabilitySummary` 保留已配置/可用供应商要点、未配置供应商压缩为紧凑 ID 列表（全量原因与许可仍保留在 `get_workspace` 返回中），单步再省 **2,755 字**（含拼装头净省 **2,728 字/步**）。

### 实测前后数据对比（`pnpm guard:tools -- --verbose`）

| 指标 / 场景 | 收敛前基线（`0d59eea`） | Batch 1 后（`962a137`） | Batch 2 后（实测） | 相对收敛前变化 |
|---|---:|---:|---:|---|
| 全量去重工具数（`guard:tools`） | 59（53+5+1） | **43**（41+2+0） | **43**（基线不变） | **-16（-27.1%）** |
| 做片主对话全量 `TOOLS` | 53 具 / 37,508 字 | 41 具 / 32,444 字 | 41 具 / 32,444 字（动态暴露） | -12 具 / -5,064 字（-13.5%） |
| 典型短片 · `plan`（策划期） | 53 具 / 37,508 字 | 41 具 / 32,444 字 | **20 具 / 16,031 字** | **-33 具 / -21,477 字（-57.3%）** |
| 典型短片 · `produce`（制作期·文案驱动） | 53 具 / 37,508 字 | 41 具 / 32,444 字 | **25 具 / 19,363 字** | **-28 具 / -18,145 字（-48.4%）** |
| 典型短片 · `produce`（制作期·画面驱动） | 53 具 / 37,508 字 | 41 具 / 32,444 字 | **24 具 / 19,009 字** | **-29 具 / -18,499 字（-49.3%）** |
| 典型短片 · `deliver`（交付期·文案驱动） | 53 具 / 37,508 字 | 41 具 / 32,444 字 | **27 具 / 21,376 字** | **-26 具 / -16,132 字（-43.0%）** |
| 典型短片 · `deliver`（交付期·画面驱动） | 53 具 / 37,508 字 | 41 具 / 32,444 字 | **26 具 / 21,022 字** | **-27 具 / -16,486 字（-44.0%）** |
| 满载（全能力+附件+分段/记忆+台账）三阶段 | 53 具 / 37,508 字 | 41 具 / 32,444 字 | **24 / 34 / 36 具**（18,333 / 24,584 / 26,597 字） | **-29.1% ~ -51.1%** |
| 系统提示 `capabilitySummary` 尾巴 | 3,221 字 | 3,221 字 | **466 字** | **-2,755 字（-85.5%）** |
| 主对话总 `system`（含内置参考 + 能力摘要） | 15,450 字 | 15,341 字 | **12,665 字** | **-2,785 字（-18.0%）** |
| 主对话单步总固定开销（典型 `plan` / `produce` / `deliver`） | 52,958 字（~19.7K tok*） | 47,785 字（~17.8K tok*） | **28,696 / 32,028 / 34,041 字**（~10.7K–12.7K tok*） | **-35.7% ~ -45.8%** |
| 主对话 `tools` JSON 估算 Token（@2.69 字/tok） | ~13.9K tok | ~12.1K tok | **~6.0K / ~7.2K / ~7.9K tok** | 回归 **10K token 警戒线以内** |
| 写手 `shotWorkerTools`（无附件 / 有附件） | 10 具 | 9 具（5,939 字） | **8 具（5,459 字） / 9 具（5,939 字）** | 无附件再省 1 具 / 480 字 |

> \* Token 估算按 `DEFAULT_CHARS_PER_TOKEN = 2.69`（`film-7` 实测中位数）计算；画面驱动典型短片 `produce` / `deliver` 总固定开销分别为 **31,674 / 33,687 字**（-40.2% / -36.4%）。

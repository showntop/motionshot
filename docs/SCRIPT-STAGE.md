# 文案驱动与画面驱动:执行文档、文案门禁与工作台文案页

这份文档讲第二套叙事工作流怎么落地:两种模式、三份文件的边界、逐拍语法、确认与过期、agent 工具门禁，以及工作台里改文案、批注、快改和确认的交互。
每条都对应代码里的落点;文末列出测试覆盖。

## 1. 两种模式与三份文件

| 模式 | `FilmMeta.mode` | 方案 | 执行文档 | 典型用法 |
|---|---|---|---|---|
| 文案驱动 | `script` | `treatment.md`(风格、叙事、约束,不写镜头表) | `script.md` | 口播/旁白是骨架:先锁逐拍文案,再配旁白、做画面 |
| 画面驱动 | `visual` | `treatment.md` | `storyboard.md` | 画面与音乐是骨架:逐拍画面、短标题字、关键帧时刻、拍点 |

- 模式缺省按 `visual`;文件里没写 `mode` 但已经有 `script.md` 时按 `script`(`packages/agent/src/script.ts` `modeOf`)。
- 文案驱动:**文案没确认(或确认后又改过)不能申请 `look`(分镜确认),也不能整片渲染**;`generate_voice` 必须按拍传 `beat`,文本取自 `script.md` 这一拍的口播;`write_shots` 不传 `shots` 时按拍生成镜头清单。
- 画面驱动:没有逐句文案,不用也不能申请 `stage="script"`;分镜表随 `look` 确认;`generate_voice` 仍用 `text`。
- 两模式共用同一套逐拍标题语法,编号就是镜头 id(`shots/<id>.html`、`data-shot`、旁白片段对齐);编号一经确认不变,插拍用 `03a`。

## 2. 逐拍语法(`packages/protocol/src/script.ts`)

```md
# 口径说明(前言,原样保留;可写目标总时长、合计、讲法约束)

## 01 · 钩子 · 6s
画面:黑底上光标自己动起来
屏显:它还不会
口播:先说一件不可能的事。
声音:低频脉冲
事实:见 research.json #1

## 02 · 拆解 · 10s
画面:三步结构依次亮起
口播:第一，看见屏幕；第二，决定下一步。
```

- 标题行:`## 编号 · 标题 · 秒数`;标题可省、秒数可省;分隔符接受 `·`、`•`、`|` 或空格。
- 字段行:`标签: 内容`(也认 `**标签**:` 与列表符号);字段键:`visual / screen / say / sound / keyframe / transition / beat / facts`。
- 同义标签归到同一个键:屏显/短标题字/标题字 → `screen`,口播/旁白 → `say`,声音/音乐/音效 → `sound`,出处 → `facts`。
- 认不出的行是上一字段的续行;标题行之前的内容留在 `preamble`。
- `renderScriptDoc` 写回时前言原样保留、逐拍按统一字段顺序重排;`beatHash` 由 `[id, title, seconds, 非空字段]` 算指纹,用来按拍判断过期。

## 3. 按拍确认与过期

- 确认文案时(`packages/agent/src/agent.ts` `settle`、工作台 `/script-approve`),把 `{ at, beats: { 拍id: 指纹 } }` 存进门禁 `script` 的 checkpoint `decision`(`approvalDecisionOf`)。
- 之后只要某一拍内容变了、多了拍或删了拍,`scriptStatus` 就返回 `stale: true`,并列出 `changed` 与 `removed`;**没改的拍不算过期**。
- `stale` 时文案驱动仍然不能申请 `look`、不能整片渲染;只需重新确认(或把改动退回)。
- 工作台改拍会写 `.state/script.json` 的 `locks`;agent 手改前一拍会把原样记进 `.state/script-agent.json` 供逐拍退回。
- agent 的 `patch_script` 对锁住的拍返回 `locked`,**除非**这次 `notes` 里包含了落在这一拍的批注(批注放行);放行改动完成后解除该拍锁。

## 4. agent 工具与门禁

| 工具/检查 | 行为 |
|---|---|
| `patch_script` | 写/改 `script.md` / `storyboard.md` 唯一入口(`write_file` / `edit_file` 被 `guardedFile` 拦下)。支持 `preamble / edits / add / remove / notes / kept`;fields 给空串删字段;新拍文案驱动必须有 `say`,画面驱动至少有 `visual` 或 `screen`;回执带 `changed / added / removed / needsVoice / scriptApproved / pendingNotes`。 |
| `check_script` | 替代原 `check_plan`。逐拍核对:编号重复、缺标题、缺秒数、文案驱动缺口播、画面驱动缺画面与短标题字、口播字数 ÷ 语速是否超出拍秒数;输出 `total / diff / onTarget / narrationChars / narrationSeconds / narrationShare / overBeats / badBeats / longBeats / passes / beatsDetail`;也核对单片 30 分钟上限、>5 分钟拆段提示、旁白占比 <0.7 提示。只报告不拦。 |
| `generate_voice` | 文案驱动必传 `beat`,文本取自该拍 `say`,另传不一致的 `text` 报错;画面驱动必须传 `text`,传 `beat` 报错。旁白索引记下 `beat`。 |
| `write_shots` | `shots` 可省:从执行文档逐拍构造(文案驱动取口播,画面驱动取短标题字 + 画面);显式给空数组报「至少给一个镜头」。 |
| `check_facts` | 缺省读当前模式的执行文档,其次 `treatment.md`,回执 `source` 是实际读的文件。 |
| `update_film` | 参数增加 `mode`(`script` / `visual`);执行文档已写出后不能切模式。 |
| `request_approval` | 文案驱动 `look` 前必须先确认文案(或确认新版);`script` 阶段只对文案驱动且 `script.md` 存在可用。 |
| `render_film` | 整片(非 `range`)在文案驱动下要求 `script.md` 已确认且未过期;`stale` 时点名改过的拍并要求重配旁白后用实际时长回填。 |

上下文状态(`packages/agent/src/context.ts`):【当前状态】新增模式、拍数、合计秒、确认状态、手改锁、待回执批注、需要重配旁白的拍;`gaps()` 补上执行文档缺失、过期、缺口播、待配旁白等提示(空片子与已有画面的存量片子不催)。提示词与导演指南(`packages/agent/src/prompt.ts`、`packages/guides/guides/director.md`)及两篇新方法指南(`script.md`、`storyboard.md`)同步写明上述流程。

## 5. 批注模型(`.state/notes.json`)

```ts
interface ScriptNote {
  id: string            // n1, n2…
  beat: string          // 落在哪一拍(编号)
  quote: string         // 划词选中的原文;整拍批注为空
  note: string          // 人的意见
  at: string
  status: 'open' | 'sent' | 'resolved'
  outcome?: 'changed' | 'kept'
  reply?: string        // kept 时的理由
  linked?: string[]     // 关联的改动拍
  round?: number
}
```

- 工作台写/改/删/标已解决/重开批注直接落盘(人工操作不进变更集),一轮进行中也能操作。
- 发给 agent 时(`POST /agent` 或 `/answer` 的 `noteIds`),对应批注标成 `sent`,消息正文里同时打包:

```text
【文案批注 · 2 处】
- 批注 n1 @ 第 03 拍「原文」:意见
- 批注 n2 @ 第 02 拍:意见
```

- agent 用 `patch_script` 的 `notes`(改了)与 `kept`(没改 + `reason`)逐条回执;未回执的 `sent` 批注会出现在上下文【当前状态】里提醒;没回执不能结束整轮回执清单。

## 6. 工作台文案页(UI / 交互)

入口:顶栏视图切换新增第一个页签——文案驱动叫「文案」,画面驱动叫「分镜」(`#viewScript`)。执行文档写出来但还没有画面时,默认落在这个页签;整页是逐拍文档,时间线与浮层让开,确认卡与进度仍在对话栏。

- **页头**(吸顶):模式切换(文案驱动 / 画面驱动,执行文档已写出后锁定)、文件与确认状态、拍数与合计秒;文案驱动主按钮「确认文案」/「确认新版文案」/「确认文案并重配旁白」。agent 正在等文案确认时按钮变成「批准文案并继续」(走对话答复推进当前轮)。
- **提示条**:未确认、确认后改动哪些拍、哪些拍需要配旁白(确认后可一键「让 agent 重配」)。
- **逐拍卡片**:编号、标题、秒数可直接改;字段按模式显示(文案驱动:口播/画面/屏显/声音/事实;画面驱动:画面/短标题字/声音/关键帧/转场/拍点)。失焦保存走 `POST script-beat { op:'save', baseHash, title, seconds, fields }`,带指纹冲突检测(409 提示刷新);保存成功只原地刷新这一拍的状态、锁与旁白信息,不打断连续输入。每拍显示口播字数估算、是否超出拍长、旁白是否与口播一致、人工锁、批注数、快改「待核事实」标记;可逐拍「退回」(`POST script-revert`)、在拍后加拍、删拍。画面驱动顶部显示模式说明。
- **划词批注**:在任一字段里选中文字,底部浮出工具条:
  - 「批注」→ 写意见记下(`POST notes op:'add'`),进入右侧批注列表;发消息或点「交给 agent」时一起送出。
  - 「快改」→ 独立小调用 `POST script-quick`(不经过 agent 循环、不看事实台账),预设更短 / 更口语 / 更有力 / 换说法或自定义要求,给出 3 个候选;选一条替换原文并保存该拍,该拍标「快改 · 待核事实」直到用户点掉或该拍再被改动。
- **批注栏**(宽屏在右、窄屏在文档下方):按待发 / 已发等回执 / 已处理分组;可跳到对应拍、改、删、标已解决、重开;「交给 agent」把待发批注随一句话发出去。
- **对话栏**:文案页里发消息时,待发批注自动随消息发出(`noteIds` + 正文【文案批注】块),输入框上方列出待发批注卡片;话题从别处发时不自动附带。
- **确认与重配**:没有待处理审批时「确认文案」调用 `POST script-approve`;确认后若仍有改过的拍没配旁白(或旁白与口播不一致),自动把拍编号清单发给 agent 只重配这些拍并回填时长。

## 7. 服务端接口(`packages/studio/src/server.ts`)

| 路由 | 作用 |
|---|---|
| `GET /api/workspaces/:ws/films/:film` | 状态新增 `mode` 与 `script`(拍、指纹、状态、锁、批注、旁白、确认信息、`quick`);`progress` 新增 `mode / scriptDoc / script`;`steps` 新增 `script`。 |
| `POST …/mode` | 切换叙事模式;执行文档已存在时 409。 |
| `POST …/script-beat` | 工作台手改一拍:`save`(带 `baseHash` 冲突检测)/ `add`(可带 `after`) / `remove`;人工改动写文件并上锁。 |
| `POST …/script-revert` | 按拍退回 agent 这一轮改之前的样子。 |
| `POST …/script-approve` | 文案页直接确认文案(记按拍指纹);agent 正停在文案确认处时提示去点批准。 |
| `POST …/notes` | 批注 `add / update / delete / resolve / reopen`;一轮进行中也可用。 |
| `POST …/script-quick` | 划词快改,3 个候选;无模型 409。 |
| `POST …/agent`、`…/answer` | 接受 `noteIds`,把对应批注标成 `sent`。 |

## 8. 测试覆盖

- `packages/protocol/src/script.test.ts`:逐拍语法解析、续行与前言、写回重排往返、按拍指纹、口播字数。
- `packages/agent/src/script.test.ts`:新建/改/插/删拍与字段删除、锁与批注放行、`kept` 回执、确认指纹与按拍过期、`look`/`render_film` 门禁、`generate_voice` 按拍校验、`write_file` 拦截、画面驱动分镜表与 `write_shots` 从文档取拍。
- `packages/studio/src/server.test.ts`「文案页接口」:状态视图、手改保存与冲突、增删拍与逐拍退回、批注全流程、确认与过期、模式切换、缺口播不能确认、划词快改、`noteIds` 标记已发出。
- `packages/studio/src/ui.smoke.test.ts`(需 `MOTIONSHOT_UI=1`):文案页端到端——默认落文案页且页签高亮正确、逐拍编辑上锁、划词批注与 Esc 收起、快改候选替换与待核事实、插拍自动编号 `02a` 与删除、批注随消息发出、确认文案自动重配旁白、按拍过期。
- `packages/agent/src/tools.test.ts`:原 `check_plan` 用例替换为 `check_script`;只读/可写工具名单更新。
- `packages/guides/src/index.test.ts`:内置指南注册表增加 `guide:script` 与 `guide:storyboard`。

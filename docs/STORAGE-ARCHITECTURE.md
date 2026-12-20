# 存储与数据模型

这份文档是设计定稿,不动实现。主线是三件事:**业务对象有哪些、每份数据的权威归谁、同一套模型怎么同时支撑本地打包版与 web 服务**。

> **review 顺序**:第 3 节(划分规则与对象清单)→ 第 4 节(文件层)→ 第 5 节(库层)→ 第 6 节(核心机制)→ 第 7 节(双形态)。第 1 节是实测诊断,不需要评审。

## 0. 前提与已定决策

- 新库从零开始,不兼容历史数据与历史测试;评审通过后再实现。
- 两个交付形态:**本地打包版**(下载即用)与**商业 web 服务**。
- **划分规则**:UI 操作的骨架在库,agent 使用的内容与过程在文件。
- **标识用 UUID**;`slug` 是路径名,可改,不是主键。
- **SQL 只用标准语法**;本地 SQLite、web Postgres 共用一套 schema。
- **文件寻址**:本地用相对路径、web 用对象存储 key;导出包自包含。
- **目录布局**:整个库在 `<库根>/.motionshot/` 之下;工作区与片子各自的状态放在 `<对象>/.state/`,片子目录 = 纯内容 + 自己的 `.state/`,仍可整体拷走(4.1)。
- **不引入"章"的概念**:分章产品交互已于 2026-12-06 取消(`docs/ROADMAP.md:270`),内部排期(制作段落)留文件。

## 1. 现状诊断

实测环境:`films/` 下 6 个工作区、41 部片子、6914 个文件、735 个目录。

### 1.1 首屏 15 秒,其中 97% 是被迫做的重建

首页只有一个阻塞请求 `GET /api/library`(`packages/studio/web/app.js:136`)。

| 环节 | 实测 |
|---|---|
| `listWorkspaces` 扫一遍库 | 18 ms |
| 41 次 `findFilm`(每次整扫全库) | 626 ms |
| 全库 trace 读一遍(315 MB) | 4.1 s |
| **41 部片子各构造一次 Agent** | **14.7 s** |
| 只读摘要、不建 Agent | **377 ms** |

`library()`(`packages/studio/src/server.ts:1152`)对每部片子调 `sessionOf()`(`server.ts:486`),后者 `new FilmWorkspace` + `new Agent`。`Agent` 构造函数(`packages/agent/src/agent.ts:265`)调 `load()`(`agent.ts:319`),其中:

- `TraceLog` 构造器读一遍全量 trace 求 seq(`packages/agent/src/trace.ts:204`);
- `trace.state()` 被调两次(`agent.ts:321-322`),各读一遍 + `rebuild`;
- `readFullTrace` 再读一遍建 `toolSeqs`(`agent.ts:329`);
- `repairConversation` 可能再读一遍(`agent.ts:362-370`)。

**单部片子把 trace 解析 3–4 遍,而首页根本不需要其中任何一份。**

### 1.2 trace 的问题不是"事件多",而是"单条巨大 + 重复解析"

| 片子 | 事件数 | trace 体积 |
|---|---|---|
| `untitled-2/film-3` | 792 | 89 MB |
| `untitled-2/film-4` | 2038 | 36 MB |
| `default/film-8` | 330 | 19 MB |

事件数是千级,不是十万级。89 MB 里 **78 MB 是 `request` 事件内联的 `messages`**——`rebuild`(`trace.ts:180`)明确说这种旧视图"不能当对话用,只在没有逐条事件时兜底"。新代码已经不写这个字段,新库从零开始不会有这个问题。

### 1.3 读放大是系统性的

| 位置 | 问题 |
|---|---|
| `listWorkspaces`(`packages/protocol/src/library.ts:149`) | 每次扫全库,且 `byCreatedAt`(`library.ts:138`)为排序读**每部片子**的 `film.json` |
| `findFilm`(`library.ts:168`) | 内部整扫一遍全库,无缓存;`stateOf` 一次请求会触发十余次 |
| `TraceLog.state()`(`trace.ts:235`) | 无任何按 mtime 的缓存 |
| `server.pendingOf`(`server.ts:657`) | 每次 cache miss 读两遍全量 trace |
| `checkpoints()`(`packages/agent/src/film-workspace.ts:379`) | 每次读 home + 草稿两份;`contextViewWithStats` 连续调三次 `approved()`(`packages/agent/src/context.ts:593`)= **每步模型请求读 6 份 JSON** |
| `traceKey`(`server.ts:650`) | 每次状态请求 stat 所有归档文件,即使缓存全命中 |

### 1.4 结构性缺陷(加缓存解决不了)

1. **两本账会不一致**。trace 永远写在 home(`agent.ts:270`),conversation 写在当前工作目录(草稿期在草稿里,`agent.ts:289`)。丢弃草稿时 conversation 被删、trace 保留。
2. **草稿是整目录复制**。`beginDraft`(`film-workspace.ts:206`)复制全部源文件 + 硬链接 assets,成本 O(片子大小);30 分钟长片不可接受。
3. **草稿合并会丢东西**。`samples/` 既不在 `DRAFT_STATE_FILES` 也不在 `DRAFT_STATE_CACHES`,`commitDraft` 的 `walkMedia` 又跳过 `.motionshot`——实测 `films/untitled-2/film-9/.motionshot/drafts/1/.motionshot/samples/` 有残留。
4. **没有事务**。`commitDraft`(`film-workspace.ts:235`)逐文件复制/移动/删除,中途崩溃留下半合并状态。
5. **新增状态文件容易漏**。`spans.jsonl`、`usage.jsonl`、`cache/concat.txt` 都不在草稿清单里;加一种状态就要改 `DRAFT_STATE_FILES`、快照、合并三处。
6. **无 schema 版本与迁移**。`v: 1` 只是行封装版本,`parseEvents`(`trace.ts:56`)对其它版本**静默丢弃**;`readJson` 读失败一律回退默认值,坏文件表现为"状态突然清空"。
7. **草稿与快照的目录嵌套**。草稿里又有一层 `.motionshot/`,遍历与排除规则(`SKIP_DIRS`)到处要特判。
8. **用量无法按片归属**。`usage.jsonl`(`packages/studio/src/usage.ts:7`)在库根,只有时间戳没有 `film_id`。

## 2. 设计原则

1. **UI 骨架在库,agent 用文件**。agent 侧加状态就是加一个 JSON 文件,不建表、不迁移、不加 Store 方法。
2. **内容与过程分离**。片子内容是交付物,必须留在文件系统(OpenFilm 只吃文件)。
3. **权威归属唯一**。每份数据只有一个权威;库里的内容类字段一律是派生,可从文件重建。
4. **约束分层、可退化**。派生数据坏掉能从权威源重建;库坏掉能降级到只读浏览。
5. **读写路径显式**。业务代码只依赖 Store 接口,不直接碰 `node:fs` 或 SQL。
6. **双形态同构**。业务对象与 schema 只有一套;本地与 web 只换适配层。

**两条判定**:

- 一条数据该不该进库,问 ① 需要查询、过滤或聚合吗?② 需要保留策略吗?③ 需要和别的数据保持事务一致吗?④ 首页或列表要显示吗?四个都否 → 留文件。
- 一条数据归谁,看**谁用**:UI 操作的 → 库;agent 读写的 → 文件。

## 3. 业务对象与权威归属

### 3.1 三类配对

库与文件不是一一对应的重复,而是三类性质:

| 类别 | 库 | 文件 | 关系 |
|---|---|---|---|
| **A. 纯库** | `checkpoint`、`override`、`decision`、`schema_version` | 无 | 不跨介质 |
| **B. 库是派生索引** | `workspace`、`film` 的列表字段 | `.state/workspace.json`、`.state/film.json` | 文件权威;库丢了能从文件重算 |
| | `asset` | `assets/`、`.state/stills/`、`.state/samples/` | 同上 |
| **C. 状态 vs 内容** | `conversation`(状态 + 用量) | `.state/conversation/<round>.jsonl` | 两个权威,需要写入顺序 |
| | `journal` | `.state/objects/<sha256>`(改前内容)与被改的文件 | 库只存 hash 与 path,内容在文件 |

**只有 C 类需要一致性规则**(见 6.1)。B 类是单向派生,库坏了重算即可,没有一致性问题。

`stills/` 与 `samples/` 是渲染**产物**,不是页面输入,所以放在 `.state/` 下而不进 `assets/`:`segmentKey` 的 `walk`(`partial.ts:73-87`)不跳 `assets/`,产物一旦与输入同目录,每出一张关键帧都会改掉所有段的缓存键。它们进 `asset` 表只是为了索引(`call_key = shot:<id>` 替代 `stills.json`),不代表它们是素材。

### 3.2 对象清单

| 对象 | 权威 | 写者 | 生命周期 | 归属理由 |
|---|---|---|---|---|
| 工作区(列表) | 库 | UI | 永久 | 首页要列 |
| 工作区约束 + 字段锁 | 文件 | UI(API 代理)+ agent | 永久 | agent 读;锁与值同文件 |
| 选题规划 + 字段锁 | 文件 | UI(API 代理)+ agent | 永久 | 整读整写,无查询需求 |
| 片子(列表与摘要) | 库(派生) | UI + 派生 | 永久 | 首页要列 |
| 片子的需求与音色 | 文件 | UI(API 代理) | 永久 | agent 读 |
| 门禁批准 | 库 | **仅人** | 永久 | 硬约束:只能由人批准 |
| 手改补丁 | 库 | **仅人** | 随片 | 硬约束:不被 agent 覆盖;合并时按片段查 |
| 决策审计 | 库 | agent + 人 | 永久 | 要查询 |
| 对话状态与用量 | 库 | agent | **永久** | 列表与撤销要查;用量要跨片聚合 |
| 对话过程(事件) | 文件 | agent | 保留策略 | agent 恢复读;按轮分片 |
| 内部排期 | 文件 | agent | 随片 | 只给 agent 看 |
| 跨段短记忆与台账 | 文件 | agent | 随片 | 整读整写 |
| 剪辑单、镜头页面、时间线 | 文件 | agent | 永久 | OpenFilm 只吃文件 |
| 素材 | 文件,索引进库 | agent | 永久 | `call_key` 映射无法从目录推导 |
| 分段渲染缓存 | 文件 | 渲染 | LRU | 目录扫描即得,淘汰看 `mtime` |
| 变更集 | 库 | agent | 随片 | 撤销要事务;只存 hash 与 path |
| 改前的文件内容 | 文件(`objects/`) | agent | 保留策略 | 内容寻址;给撤销用 |

### 3.3 为什么"人的决定"不必一律进库

早期设想把人的决定一律留在文件,理由是用户要用编辑器直接改。web 化之后用户碰不到服务器文件系统,但这不意味着内容必须进库——**API 同样可以代理写文件**,写路径仍然只有一条。

所以判定回到两条(第 2 节):需要查询/淘汰/事务/列表的进库,其余留文件。工作区约束、选题、片子的需求与音色都是整读整写,留文件;字段锁跟着内容放在同一个文件里,不存在跨介质一致性。

### 3.4 不再需要的东西

| 取消 | 原因 |
|---|---|
| `drafts/<n>/`、`history/<n>/`、`draft.json` | 草稿改 journal(6.2) |
| `trace.jsonl`、`conversation.jsonl` | 合成 `conversation/<round>.jsonl`(4.3) |
| `usage.jsonl` | 并入 `conversation` 表的用量列 |
| `spans.jsonl` | 现状无人读,本期不纳入 |
| `workspace-human.json`、`plan-human.json` | 字段锁并入同文件的 `human_locks`(6.6) |
| `cache.json` | `refs` 并入 `asset` 表;`film.key` / `film.out` 并入 `film` 派生列;`failed` 并入 `conversation` 或 `film` 状态列 |
| `stills.json` | 并入 `asset` 表(`call_key = shot:<id>`) |
| `ledger.json` | 与 `memory.json` 重叠,改为给 `memory.json` 加 `style` 类型 |
| `review.json` | 并入 `film.review_rounds` |
| `DRAFT_STATE_FILES` 清单 | 草稿目录取消后清单本身消失,状态文件不再需要登记 |

## 4. 文件层

### 4.1 目录结构

```text
<库根>/.motionshot/                库根默认是当前目录(仓库根),--root 可配;整个库就是这一个目录
├── db/
│   └── library.db              库:UI 骨架 + 索引 + 变更集
└── <workspace>/
    ├── assets/                 工作区共享素材(硬链接进每部片)
    ├── .state/
    │   ├── workspace.json      工作区约束 + 字段锁
    │   ├── series.json         选题规划 + 字段锁
    │   └── conversation/       工作区层会话,按轮分片
    │       ├── 0007.jsonl
    │       └── 0008.jsonl
    └── <film>/                 纯内容 = 一个完整 OpenFilm 项目
        ├── film.html           剪辑单
        ├── shots/<id>.html     镜头页面
        ├── assets/             素材
        ├── timeline.js  treatment.md  credits.md  build.sh  poster.*  成片
        ├── .openfilm/          外部渲染器自己的目录
        └── .state/
            ├── film.json       需求 / 音色
            ├── parts.json      内部排期
            ├── memory.json     跨段短记忆(含风格锚)
            ├── research.json  voice-index.json  fonts.json  music.json
            ├── credits.json    第三方素材与许可(权威)
            ├── conversation/   事件与对话,按轮分片
            │   ├── 0012.jsonl
            │   └── 0013.jsonl
            ├── objects/        改前的文件内容,内容寻址(撤销用)
            ├── cache/render/   分段渲染缓存
            ├── stills/         关键帧与联系表
            └── samples/        样片
```

**库根就是 `.motionshot/`**。现状是三层各有一个 `.motionshot/`(库根、工作区、片子),外加草稿造成的第四层(`film-workspace.ts:206` 的 `drafts/<n>/.motionshot/`);新布局只有一层,状态与内容在同一个对象目录里用 `.state/` 分隔。

四条依据:

- **祖先是隐藏目录不影响任何路径守卫**。`workspace.path()`(`film-workspace.ts:303-307`)、`writeFileInProject`(`project.ts:217-227`)、`guardedFile`(`shared.ts:489-499`)、`readReference`(`guides/src/index.ts:263`)判断的都是**相对片子目录**的路径,不看绝对路径。
- **`.state/` 必须是点前缀,不能平铺**。`segmentKey` 的 `walk`(`partial.ts:73-87`)与 `filmKey`(`render.ts:105-123`)只跳 `.` 开头的项,再按扩展名把文件摘要算进缓存键;`listFilmFiles`(`shared.ts:232-259`)、`walkSource`(`film-workspace.ts:117-124`)、`sourceFileStats`(`film-workspace.ts:603-620`)同样靠这个约定。平铺后 `memory.json`、`research.json`、`stills/*.png` 都会进段键,每次 `add_memory` / `render_stills` 都让整片重渲;`conversation/*.jsonl` 会进 `filmKey`,每说一句话整片缓存失效。
- **状态在片子目录之内,移动与改名是一次操作**。`renameFilm`(`library.ts:420-428`)只 `renameSync` 一个目录;用户直接拷走片子文件夹,`credits.json`、对话分片、记忆与素材索引都在里面。拆成平行状态树会让手 `mv` 静默失联,而 `credits.json` 是许可权威。门禁与手改在新设计里归库(3.2),随导出包的状态行 JSON 走(7.4)。
- **新增状态文件的成本是零**。放进 `.state/` 就自动被上述扫描器跳过,不需要维护 `DRAFT_STATE_FILES` 之类的清单(缺陷 5 消失)。按名字排除的只有两处 `SKIP_DIRS`(`library.ts:20`、`film-workspace.ts:19`),加上 `.state` 即可。

两条代价:

- **交付物在点目录里**,Finder / 资源管理器默认不显示;靠导出包(7.4)与 `build.sh` 交付。用户自己的 `rg`、IDE 全局搜索默认跳过点目录,需要在 README 写明。
- **`db/` 与工作区同级**会被 `listWorkspaces` 枚举(`library.ts:152-153` 的 `validName` 接受 `db`),随后被 `:164` 的「没有 `film.html` 也没有 `workspace.json`」过滤掉,无害;代价是用户不能建名为 `db` 的工作区。

### 4.2 每个文件的用途与写者

下表的相对路径以所在对象目录为基准;状态文件都在 `.state/` 下。

| 文件 | 内容 | 写者 |
|---|---|---|
| `film.html` | 剪辑单 | agent(`patch_film` / `put_film`) |
| `shots/<id>.html` | 镜头页面 | agent |
| `assets/<sha256>.<ext>` | 素材本体,内容寻址 | agent |
| `timeline.js`、`treatment.md`、`credits.md`、`build.sh`、`poster.*`、成片 | 交付物 | agent |
| `.state/workspace.json` | 约束 + `human_locks` | UI(API 代理)、agent `update_workspace` |
| `.state/series.json` | 总述 + 有序选题表 + `human_locks` | UI(API 代理)、agent `update_plan` |
| `.state/film.json` | `brief` / `topic` / `narrative` / `voiceProvider` / `voice` | UI(API 代理) |
| `.state/parts.json` | 长片内部排期与进度 | agent `plan_parts` / `mark_part` |
| `.state/research.json` | 事实台账 | agent |
| `.state/memory.json` | 跨段短记忆与连续性台账(term / technique / promise / style,每条 ≤ 80 字,只追加) | agent |
| `.state/voice-index.json`、`fonts.json`、`music.json` | 配音、字体、配乐记录 | agent |
| `.state/credits.json` | 第三方素材与许可(权威;片子根的 `credits.md` 由它导出) | agent |
| `.state/conversation/<round>.jsonl` | 事件与对话,一行一条 | agent |
| `.state/objects/<sha256>` | 改前的文件内容,内容寻址去重 | agent |
| `.state/cache/render/`、`stills/`、`samples/` | 大二进制:分段缓存、关键帧与联系表、样片 | 渲染、agent |
| `.state/guides/`、`reference/` | 片子自带的风格指南与参考素材,agent 只读 | 用户 |

`parts.json` 留文件的依据:`docs/ROADMAP.md:270`(2026-12-06)已取消「分章 / 按章推进 / 确认这一章」的产品交互,拆段只在 agent 内部排期;实测 `films/` 下 **0 个 `parts.json`**。它量小、整读整写、只给 agent 看,进库只会增加表与迁移成本;`memory.json` 同理。

**路径约定**:5.4 与第 6 节里出现的 `conversation/`、`objects/`、`cache/`、`stills/`、`samples/` 一律相对所在对象的 `.state/`;内容文件(`film.html`、`shots/`、`assets/`)相对片子目录。

**不新增 `ledger.json`**:`docs/LONG-FILM.md` 3.2 的连续性台账四类(已定事实、风格锚、已用手法、未兑现承诺)与现状 `memory.json` 的三类(term / technique / promise)几乎一一对应,只多一个风格锚。`memory.json` 已有 `add_memory` / `read_memory` 工具,台账只需给它加一个 `style` 类型,不另起文件与工具。

### 4.3 事件分片格式

每行同时带完整原文与裁剪后的人侧内容:

```jsonl
{"v":1,"seq":1,"at":"…","type":"user","payload":{"text":"第 3 镜太慢"},"view":{"kind":"user","text":"第 3 镜太慢"}}
{"v":1,"seq":2,"at":"…","type":"request","payload":{"messages":[…]},"view":null}
{"v":1,"seq":3,"at":"…","type":"tool","payload":{"name":"patch_film","args":{…},"result":"…"},"view":{"kind":"tool","name":"patch_film","note":"改 s3 时长","images":[]}}
{"v":1,"seq":4,"at":"…","type":"done","payload":{"text":"已把第 3 镜从 5 秒改成 3 秒"},"view":{"kind":"agent","text":"已把第 3 镜从 5 秒改成 3 秒","status":"done"}}
```

`view` 为 `null` 表示这条不给人看(模型请求、空文本的回复)。

**与现状两个文件的关系**:`trace.jsonl` 是完整事件,`conversation.jsonl` 是它的投影(`replayConversation`,`conversation.ts:141`),靠 `traceSeq` 跨文件对齐。两者是 1:0..1 关系,所以合成一行、按轮分片:

| | 现状 | 新 |
|---|---|---|
| 文件数 | 2 个 | 1 个,按轮分片 |
| 对齐 | 靠 `traceSeq` | 同一行,不需要对齐 |
| 修复 | conversation 坏了从 trace 重放 | 不需要,两份同源 |
| 归档 | `archive(keepRounds)` 搬文件 | 分片天然独立,清理就是删文件 |
| 撤销 | 追加 `undo` 标记行、读时截断 | 库 `conversation.status = voided`,文件不动 |
| 恢复 | 读全量 trace | 只读当前轮的分片 |

`payload` 保留原 trace 事件的全部字段(`step`、`pid` 等),排障时照样能看到完整上下文。

## 5. 库层

### 5.1 约定

- **主键 UUID**(跨环境导出导入必须稳定;自增 id 会泄漏规模且不利于跨节点)。
- **时间**用 ISO-8601 文本。
- **JSON 列**在 SQLite 存 TEXT、在 Postgres 存 `jsonb`,由适配层负责。
- **派生列统一 `idx_` 前缀**:看列名就知道能不能删;重建索引 = 清空 `idx_*` 后按需重算。
- **门禁与手改只能由人写**:Store 接口层不暴露给 agent 的写方法。

### 5.2 表清单(9 张)

| 表 | 作用 | 类别 |
|---|---|---|
| `workspace` | 工作区列表 | B |
| `film` | 片子列表与摘要 | B |
| `checkpoint` | 门禁批准 | A |
| `override` | 手改补丁 | A |
| `decision` | 决策审计 | A |
| `conversation` | 对话状态与用量 | C |
| `asset` | 素材与联系表索引 | B |
| `journal` | 变更集 | C |
| `schema_version` | 迁移 | A |

### 5.3 DDL

```sql
-- 1. 工作区:权威只有 id 与 slug,其余从 workspace.json 派生
CREATE TABLE workspace (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,             -- 目录名,可改
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  idx_title TEXT,                        -- 派生:workspace.json 的 title
  idx_description TEXT                   -- 派生:workspace.json 的 description
);

-- 2. 片子:权威列 + idx_ 派生摘要(可从文件重建)
CREATE TABLE film (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,                    -- 目录名,可改
  variant_of TEXT REFERENCES film(id),   -- 权威:变体关系是外键,film.json 不存
  review_rounds INTEGER NOT NULL DEFAULT 0,  -- 权威:审查轮次计数,agent 写
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  idx_label TEXT,                        -- 派生:film.json 的 label,缺省用 slug
  idx_status TEXT NOT NULL DEFAULT 'empty',  -- 派生:empty|cut|ready|waiting|busy
  idx_seconds REAL,                      -- 派生:从 film.html 算
  idx_thumb TEXT,                        -- 派生:stills/ 与 poster.*
  UNIQUE(workspace_id, slug)
);

-- 3. 门禁批准:只有人能写
CREATE TABLE checkpoint (
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,                   -- structure|style|look|sample
  approved INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  decision TEXT,                         -- JSON:用户选了哪一版
  at TEXT NOT NULL,
  PRIMARY KEY(film_id, stage)
);

-- 4. 手改补丁:盖在 agent 产出之上
CREATE TABLE override (
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  clip_id TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,                   -- JSON
  updated_at TEXT NOT NULL,              -- 只在晚于该片段上次 agent 写入时才盖回
  PRIMARY KEY(film_id, clip_id, field)
);

-- 5. 决策审计:只追加。片子层与工作区层都有决策,两个外键二选一
CREATE TABLE decision (
  id TEXT PRIMARY KEY,
  film_id TEXT REFERENCES film(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspace(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversation(id),
  at TEXT NOT NULL,
  payload TEXT NOT NULL,                 -- JSON
  CHECK ((film_id IS NULL) <> (workspace_id IS NULL))
);

-- 6. 对话:一次问答 = 一行,round 是它的编号
CREATE TABLE conversation (
  id TEXT PRIMARY KEY,
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,                -- 第几轮
  status TEXT NOT NULL DEFAULT 'running', -- running|committed|voided
  agent_key TEXT NOT NULL DEFAULT 'main', -- 谁开的这一轮:主对话是 main;并行写镜头的每个写手各有各的键(迁移 v5)
  batch_id TEXT,                          -- 并行的一批:同一批的轮次撤销时一起撤(迁移 v5)
  model TEXT,
  requests INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  committed_at TEXT,
  voided_at TEXT,
  UNIQUE(film_id, round)
);

-- 7. 素材与联系表索引:内容留文件
CREATE TABLE asset (
  id TEXT PRIMARY KEY,
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  call_key TEXT NOT NULL,                -- 调用级缓存键;联系表用 shot:<id>
  ref TEXT NOT NULL,                     -- 相对路径或对象存储 key
  sha256 TEXT,
  bytes INTEGER,
  hits INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT NOT NULL,
  UNIQUE(film_id, call_key)
);

-- 8. 变更集:写前日志
CREATE TABLE journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,  -- Postgres 用 BIGSERIAL
  film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  before_hash TEXT,                      -- NULL = 本轮新建
  after_hash TEXT,
  at TEXT NOT NULL
);
CREATE INDEX journal_by_conversation ON journal(film_id, conversation_id, id);

-- 9. 迁移版本
CREATE TABLE schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
```

### 5.4 写入时机

| 时机 | 写什么 |
|---|---|
| 建工作区 | `workspace` insert;`workspace.json` 由 API 落盘 |
| 改工作区字段 | `workspace.json` update(锁进 `human_locks`)+ `workspace` update |
| agent `update_workspace` / `update_plan` | 跳过 `human_locks` 里的字段,写文件 |
| 建片 | `film` insert(只写权威列);`film.json` 落盘 |
| 用户批准门禁 | `checkpoint` upsert |
| 用户手改剪辑单 | `override` upsert(带 `updated_at`) |
| 形成决定 | `decision` append |
| 审查一轮 | `film.review_rounds` + 1 |
| 一轮开始 | `conversation` insert(`status = running`);建分片文件 |
| agent 每一步 | `conversation/<round>.jsonl` 追加(同时算好 `view`) |
| agent 改文件**之前** | 写 `objects/<sha256>`(缺则)+ `journal` insert |
| 一轮收尾 | `conversation` update(用量、`status = committed`);分片写最后一条 `done` |
| 素材落盘 | `asset` insert;命中时 `hits++`、更新 `last_used_at` |
| 分段渲染完成 | 写 `.state/cache/render/<segmentKey>.mp4` |
| 撤销一轮 | `conversation.status = voided` + 按 `journal` 逆序回滚 |

## 6. 核心机制

### 6.1 一轮的流程与写入顺序

```text
用户发一句话
  库   conversation insert(round, status=running, started_at)
  文件 conversation/<round>.jsonl 建分片

agent 每一步
  文件 追加一条:完整原文 payload + 裁剪后的人侧内容 view
  改文件之前
  文件 objects/<sha256> 写入旧内容(缺则)
  库   journal insert(conversation_id, path, before_hash, after_hash)
  然后才写 film.html / shots/*.html

一轮收尾
  文件 写入最后一条 done 事件
  库   conversation update(用量, status=committed)
```

**一致性规则只有一条:库是状态的权威,文件是内容的权威;先写内容,后写状态;状态可由内容重建。**

这条规则让"状态落后于内容"成为安全方向:崩溃在中间时状态还是 `running`,分片里事件完整,重放即可修复,幂等。反方向(状态说完成、内容缺失)才是危险,所以顺序固定为文件先于库。

这与现状的"两本账"有本质区别:两本账是两份互相矛盾的权威;这里是单向依赖。

### 6.2 撤销

```text
库   conversation.status = voided        ← 一个事务
文件 按 journal 逆序回滚:
       before_hash 为空 → 删文件
       否则 → 从 objects/<sha256> 取内容写回
     写回前比对当前 hash 与 after_hash
       不一致 → 用户在轮内手改过,保留用户版本并在对话里提示
```

先写库再改文件,崩溃可重试,幂等。替代了现状"追加 `undo` 标记行、读时截断"(`conversation.ts:31`)的写法。

**成本 O(改动量)** 而非 O(片子大小),长片关键;**没有合并阶段**,因此没有"合并丢东西"这类缺陷。`objects/` 按 sha256 去重,180 个镜头页面反复改,实际存的版本数远少于修改次数。

**撤销不是单事务**:`conversation.status` 与 `journal` 在库里同一个事务,文件回滚在文件系统上,靠**写前日志 + 幂等**保证安全——崩溃后 journal 有记录而文件没改,回滚时写回 before 内容,结果相同,可重试。

**并行的一批一起撤**(迁移 v5):并行写镜头时每个写手各开一轮(`agent_key` 各不相同),同一批带同一个 `batch_id`。用户撤销「这一轮」时整批一起撤,回滚按 `journal.id` **全局倒序**——按轮分开回滚会把后写的版本当成用户手改而留下。恢复对话、重开对话只认自己的 `agent_key`:写手的轮次不进主对话,主对话的轮次也不进写手的。

**失败降级**:journal 丢失或损坏时退回"该轮未提交",界面明确提示"这一轮改到一半,可继续或放弃"。

**这是整个重构里风险最高的一块**:它换掉了返修的核心机制(草稿/快照/撤销),而这几条是硬约束("人改的不被覆盖""门禁只能由人批准")。单独一个阶段、单独验证。

### 6.3 重启恢复

```text
打开片子
  库   查该片最新一轮的 conversation
  文件 读 conversation/<round>.jsonl
       rebuild 一次,toolSeqs 与修复复用同一份结果
```

不再解析 3–4 遍,不再读全片 89 MB。`summaryOf`(`server.ts:606`)里唯一依赖 Agent 的 `session.agent?.pending` 改走 `ConversationStore` 查询。

### 6.4 保留策略

```text
每轮收尾  删 conversation/ 下早于 N 轮的分片文件
conversation 永久(状态 + 用量)
```

清理后用户仍能看到"问了什么、答了什么"(读分片首末行),过程细节随分片走。

### 6.5 缓存与淘汰

现状两个问题:

- `cache.json`(`film-workspace.ts:67`)每次读都要 `JSON.parse` 整个文件,且**没有命中次数与最后使用时间,没法做 LRU 淘汰**;
- `pruneSegmentCache`(`packages/render/src/partial.ts:281`)**只认当前剪辑单**——换算法版本(`SEGMENT_VERSION`)或临时改了剪辑单,之前渲过的分段立刻被当垃圾删掉,回退到旧剪辑单就得全部重渲。

改造:

- **分段缓存不建表**:`segmentKey` 就在文件名里,`algo_version` 已含在 key 的哈希输入中(`partial.ts:101`),LRU 需要的"最后使用时间"用文件 `mtime` 即够。淘汰策略从"不在当前剪辑单就删"改成"删除 `mtime` 早于 N 天的分段文件",换版本时旧分段仍可用。
- **素材保留 `asset` 表**:它有目录扫描推不出来的 `call_key → ref` 映射(同一句话、同一音色不重复合成);文件名只有内容哈希。联系表用 `shot:<id>` 作 `call_key`,替代 `stills.json`。
- 索引丢了从目录/对象存储扫一遍即可重建。

### 6.6 人的决定

**字段锁**。现状 `workspace-human.json` 存的是"被用户手改过的字段名数组"(`packages/protocol/src/library.ts:13`),`plan-human.json` 同理(`library.ts:18`)。值和锁分居两个文件,读两次、写回要保留锁、两份原子写之间没有一致性保证。

新做法:锁并入同一个文件。

```json
{ "title": "独立开发者周刊", "background": "…", "human_locks": ["title", "intent"] }
```

agent 的 `update_workspace` 跳过 `human_locks` 里的字段,`force=true` 时把字段从锁里移除。锁和值在同一次原子写里,不存在跨介质一致性。

**手改补丁**。`film.html` 是 agent 的产物,每轮都可能重写;用户手改的片段会被冲掉。`override` 表按 `(film_id, clip_id, field)` 存人的值,`put_film`/`patch_film` 落盘后盖回去。

现状有个漏洞:**记录的是"当时的值",不是"最近的意图"**——用户后来直接在 `film.html` 里把同一字段改了新值,`overrides.json` 里的旧值会在下次合并时盖回去。`override.updated_at` 解决它:只在写入时间晚于该片段上次 agent 写入时才盖。

### 6.7 首屏

```text
一条 SQL:workspace + film 的列表字段
不建 Agent、不读任何文件
```

`film` 的 `idx_*` 派生列在打开片子或文件变化时重算。

**这一项单独就能把首屏从 15 s 降到 ~0.4 s**(实测轻量路径 377 ms),是收益最大、风险最低的一步,可以先做。

### 6.8 迁移框架

现状只有 `v: 1` 行版本且其它版本被静默丢弃(`trace.ts:56`),必须换成正经迁移:

- `schema_version` 记录当前版本;启动时按序应用未执行的迁移,每个迁移在一个事务里;
- 迁移失败则拒绝启动并给出可读错误,不静默降级;
- 行级 `v` 保留,语义改为"读得懂的旧版本就读",未知版本**保留并告警**而不是丢弃。

## 7. 双形态

### 7.1 架构

```text
本地打包版                        web 服务
──────────                        ────────
Studio(本地进程)                  Studio(多实例)
  │                                 │
  └────────── Store 接口 ───────────┘
                │
      ┌─────────┴──────────┐
  SQLite 适配           Postgres 适配
  本地文件系统          对象存储
      └─────────┬──────────┘
            导出 / 导入
```

### 7.2 两形态对照

| 能力 | 本地打包版 | web 服务 |
|---|---|---|
| 业务对象与 schema | 同一套 | 同一套 |
| SQL | 标准 SQL,不用 SQLite 方言 | 同一套 |
| JSON 列 | TEXT | `jsonb` |
| 文件层 | 本地文件系统 | 对象存储 |
| 渲染 | 本机 ffmpeg + 浏览器 | 渲染 worker 池 |
| 人的决定写路径 | UI → API → 文件 | UI → API → 文件 |
| 排障 | 直接 `grep` / `tail` / `jq` | 日志系统 + 导出 |

### 7.3 Store 接口

| 接口 | 职责 |
|---|---|
| `LibraryStore` | 工作区、片子列表与摘要 |
| `DecisionStore` | 门禁、手改补丁、决策审计 |
| `ConversationStore` | 对话状态、撤销、用量聚合 |
| `JournalStore` | 变更集(状态标记与变更记录在一个事务里) |
| `AssetStore` | 素材与联系表索引 |
| `FileStore` | 内容、状态文件与分片:本地 FS / 对象存储两个实现 |

### 7.4 寻址与导出

- 库内引用一律用**相对路径**(本地)或**对象存储 key**(web),不存绝对路径:内容相对片子目录,状态相对所在对象的 `.state/`。
- **导出包** = 自包含文件树(片子目录,含它自己的 `.state/`)+ 该片在库里的状态行 JSON,带 schema 版本;素材按相对路径放在包内。
- **导入** = 反向;UUID 保持不变,冲突按"新建副本"处理,不覆盖。普通片子文件夹没有 `state.json` 也导得进来:只搬内容,按目录名或片名新建工作区与片子,重名顺延。

## 8. 实施路线

每个阶段独立可验证、可单独发布。

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P1 会话懒加载** | `library()` 只读摘要、不建 Agent;Session 加 LRU | 首屏从 15 s 降到 0.5 s 内(**收益最大、风险最低,建议先做**) |
| **P2 目录布局** | 库根改为 `<库根>/.motionshot/`;各对象的状态从 `.motionshot/` 改到 `.state/`;调用点见下 | 整片校验 0 error;分段缓存命中不变;变体、改名、静态文件服务、草稿行为不变 |
| **P3 存储骨架** | `schema_version` + 迁移框架 + 连接管理 + Store 接口 + 9 张表建表 | 空库启动;迁移失败可读报错 |
| **P4 业务对象入库** | 工作区、片子列表、门禁、手改、审计;UI 读写;导出/导入 | 导出包自包含;导入后行为一致 |
| **P5 对话** | `conversation` 表 + 按轮分片 + `view` 合并;撤销按 `status` 过滤;删除 `usage.jsonl`(`packages/studio/src/usage.ts`,用量进 `conversation`) | 重启恢复对话与挂起、撤销、归档行为不变 |
| **P6 草稿/快照** | `journal` + `objects/`;取消 `drafts/`、`history/`、`draft.json` | 提交/回滚/撤销;人改保护;崩溃后恢复(**风险最高,单独验证**) |
| **P7 缓存** | `asset` 表;分段淘汰改按 `mtime` | 同一句话不重复合成;换版本不误删分段 |
| **P8 保留策略** | 分片清理默认值;`objects/` 清理 | 长期运行不无限增长 |
| **P9 web 化** | Postgres 适配、对象存储、渲染 worker、鉴权与租户 | 两种形态行为一致 |

**P2 的调用点清单**(运行时字面量,逐个核过;按名字排除的只有 `SKIP_DIRS` / `STATE_DIRS` 三处,其余扫描器按 `startsWith('.')` 判断,一行都不用改):

| 位置 | 改什么 |
|---|---|
| `packages/protocol/src/library.ts:11-18` | 五个路径常量(`workspace.json`、`workspace-human.json`、`film.json`、`series.json`、`plan-human.json`)改 `.state/` |
| `packages/protocol/src/library.ts:20`、`:375-378` | `SKIP_DIRS` 加 `.state`;变体复制状态文件与硬链接 `cache/render` 的路径改 `.state/` |
| `packages/protocol/src/library.ts:149-186` | `listWorkspaces` / `workspaceOf` 收到的根改为 `<库根>/.motionshot`;`workspaceOf` 按父目录名推工作区仍然成立 |
| `packages/protocol/src/project.ts:16` | `STATE_DIRS` 加 `.state` |
| `packages/agent/src/film-workspace.ts:17`、`:19` | `STATE_DIR` 改 `.state`;`SKIP_DIRS` 加 `.state` |
| `packages/agent/src/film-workspace.ts:179-181`、`:315-339`、`:580-590` | `stateDir`、`readHome`、`writeJson`、`writeHome`、`images()` 跟着 `STATE_DIR` 走 |
| `packages/agent/src/film-workspace.ts:26-28`、`:206-229`、`:497-510` | `DRAFT_STATE_FILES` / `DRAFT_STATE_CACHES`、`beginDraft`、`snapshot` 改路径;P6 取消草稿后这批整体消失 |
| `packages/agent/src/trace.ts:34-36`、`packages/agent/src/conversation.ts:11`、`packages/agent/src/otel.ts:9`、`packages/agent/src/agent.ts:211` | `TRACE_FILE`、`PROMPT_DIR`、`ARCHIVE_DIR`、`CONVERSATION_FILE`、`SPAN_FILE`、`LEGACY_CONVERSATION_FILE` 改 `.state/` |
| `packages/agent/src/reference.ts:39`、`:43`、`:52`、`:91`、`:103` | 参考素材目录 `.state/reference/` |
| `packages/agent/src/tools/film.ts:17`、`:235`、`:407`、`:425` | `sampleOut`、关键帧与联系表的输出路径改 `.state/stills/`、`.state/samples/` |
| `packages/agent/src/tools/fonts.ts:355`、`tools/shared.ts:498`、`:505` | 名字判断与提示文案里的 `.motionshot` |
| `packages/render/src/partial.ts:127-133` | `cacheDirOf` 与 `concat.txt` 改 `.state/cache/` |
| `packages/studio/src/server.ts:64`、`:66`、`:668-670`、`:756-760`、`:840`、`:851-855`、`:864` | `STILLS`、`THUMBS`、trace 归档与对话文件路径改 `.state/` |
| `packages/studio/src/server.ts:1736-1752` | `/files/<ws>/<film>/<ref>` 不用改:状态仍在片子目录内 |
| `packages/studio/src/cli.ts:33` | 根解析改为 `<库根>/.motionshot` |
| `packages/guides/src/index.ts:93` | 片子自带指南改读 `<film>/.state/guides/` |
| `packages/studio/src/usage.ts` | 整个文件删除,用量进 `conversation` 表(P5) |

**不要改**的一处:`packages/render/src/audio/sampler.ts:37` 的 `~/.motionshot/samples` 是用户主目录下的采样缓存,与库根无关。测试里的路径字面量随实现一起改。

**每阶段硬指标**:`pnpm typecheck` 通过;该阶段涉及的测试通过;整片校验 0 error。

## 9. 风险与取舍

| 风险 | 缓解 |
|---|---|
| `node:sqlite` 实验性,API 可能变 | 薄封装隔离;业务层只见 Store 接口;锁定 Node 引擎版本;web 形态用 Postgres |
| 跨介质一致性(2 个 C 类配对) | 固定写入顺序(内容先于状态);状态可由内容重建;重放修复 |
| 撤销跨介质,不是单事务 | 先写库再改文件;回滚幂等可重试 |
| UI 列对话历史要读分片文件 | 只加载最近几轮,其余按需 |
| 库损坏 | 定期备份;派生列可从文件重建 |
| 投影前移后裁剪规则变更 | 一次性回填脚本;`view` 存 JSON 而非已渲染文本,前端排版变更不需要回填 |
| 草稿机制换掉后返修行为回归 | P6 单独阶段;重点验证撤销、合规不合并、人改保护、崩溃恢复;旧测试按新语义重写而非删除 |
| 目录布局迁移漏改调用点 | P2 单独阶段;验收看分段缓存命中、变体、改名、静态文件服务四项不变;`SKIP_DIRS` 与路径常量逐个对表 |
| 交付物落在点目录里,用户默认看不见 | 导出包与 `build.sh` 交付;README 写明库根是 `.motionshot/`、状态在 `.state/` |
| 一次性大改的回归风险 | 按 P1–P9 分阶段;每阶段独立验证;P1 单独就能拿到主要收益 |
| 双形态行为分叉 | 业务对象与 schema 同一套;SQL 只用标准语法;两形态共用同一套验收用例 |

## 10. 待定

1. **保留策略默认值**:分片保留最近多少轮、分段缓存的 `mtime` 天数、`objects/` 提交后保留多久。
2. **旧库怎么处理**:新代码不读旧格式,旧库不迁入新库;还要参考就把现有 `films/` 改名为 `films-legacy/` 归档。新库的位置已定:缺省 `<仓库根>/.motionshot/`(库根默认是当前目录,`--root` 可指别处);已经按新布局建的库要换位置就整目录 `mv`——库里只存 slug 与相对路径,不存绝对路径。是否需要一次性导出工具,取决于是否还要参考旧片。
3. **`memory.json` 的 `style` 类型格式**:`docs/LONG-FILM.md` 3.2 把风格锚列为台账的一类,具体字段待定。
4. **渲染 worker 与对象存储的选型**:web 形态下的具体技术选型。
5. **租户边界**:库 = 租户(推荐,天然隔离),还是每张表挂 `owner_id`。
6. **分片清理时机**:每轮收尾顺手删,还是留到 P8 的保留策略统一做。

## 11. 相关文档

- `docs/LONG-FILM.md`:长片的上下文分层、连续性台账、`patch_film` 写入模型、保留策略
- `docs/CONTEXT-ENGINEERING.md`:上下文压缩与工具收敛
- `docs/QUALITY-PLAN.md`:质量体系与 30 分钟长片方案
- `docs/ROADMAP.md`:里程碑与排期

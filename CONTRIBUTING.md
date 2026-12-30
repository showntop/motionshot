# 参与贡献

先读 [README](./README.md) 了解 Motionshot 是什么、怎么跑;架构在其中的包职责表里。这里只写参与开发要知道的事。

## 开发环境

| 要什么 | 版本 | 说明 |
| --- | --- | --- |
| Node | ≥ 22.18,推荐 24(仓根 `.nvmrc` 写的是 24) | 渲染器 OpenFilm 的要求 |
| pnpm | ≥ 10 | 具体版本锁在根 `package.json` 的 `packageManager` |
| ffmpeg / ffprobe | ≥ 7 | 在 PATH 里,或用 `MOTIONSHOT_FFMPEG=<绝对路径>` 指定 |
| Chromium | 首次渲染时随 OpenFilm 下载 | 浏览器冒烟测试可用 `MOTIONSHOT_CHROME=<绝对路径>` 指定 |

克隆本仓库,在仓根执行:

```bash
pnpm install
cp .env.example .env   # 可选:要真的让 agent 做片时,再填 LLM 接口、密钥与模型名
```

模型接口是任意 OpenAI 兼容接口。密钥只放在 `.env` 里,这个文件不入库;离线测试不需要任何密钥。

## 常用命令

| 命令 | 做什么 |
| --- | --- |
| `pnpm typecheck` | TypeScript 严格类型检查 |
| `pnpm test` | 离线单元测试,不启动浏览器 |
| `MOTIONSHOT_NET=1 pnpm test` | 加上真实出图的用例(本机 Chromium + ffmpeg,较慢) |
| `MOTIONSHOT_ONLINE=1 pnpm test` | 加上要连外部服务的在线用例 |
| `pnpm test:ui` | 工作台的浏览器冒烟:首页开片 → 发一句 → 刷新 → 撤销 |
| `pnpm studio` | 启动对话工作台,`http://127.0.0.1:8787` |
| `pnpm motionshot --help` | `motionshot` 命令一览:`studio` / `agent` / `render` / `doctor` |
| `pnpm cases` | 从 `examples/hello` 生成 `cases/code-is-picture`(要联网取字体);另一个案例的源码没随仓库提供,脚本走到那里会停 |

CI(`.github/workflows/ci.yml`)在每次提交与 PR 上跑类型检查和离线测试;真实出图的冒烟在合并到 `main`、每晚和手动触发时跑。

## 质量守卫

`guards` 工作流在每次提交与 PR 上跑两条离线守卫,本地同样能跑:

| 命令 | 看什么 | 阈值在哪 |
| --- | --- | --- |
| `pnpm guard:tools` | agent 包注册的工具数(主对话、风格板、工作区层三个注册表去重;当前基线 59) | `scripts/tool-count.baseline.json` |
| `pnpm guard:pack` | 各包 `npm pack` 的压缩包体积:总量与单包 | `scripts/pack-size.config.json` |

加工具、放宽体积都要走显式流程:改阈值文件、单独一个提交、提交说明写清理由(`pnpm guard:tools --update` 能自动把当前数写进基线)。守卫的意义是让「变大」成为一个评审看得见的决定。

bench 趋势(`bench-trends` 工作流,默认只在手动触发时跑)用真实模型跑 8s/60s/300s 三条小档简报,结果追加进 `bench/trends.json`,跑失败或 rubric 比基线退步(单项低 1 分及以上)即红;每晚定时的开启方法、要配的 secrets 与成本预估写在 `.github/workflows/bench-trends.yml` 顶部。基线分数在 `bench/trends.baseline.json`,只随人手改这个文件而变。

## 约定

- **名字**:对外叫 Motionshot;命令、npm 包、文件名一律小写(`motionshot`、`@motionshot/*`),环境变量前缀 `MOTIONSHOT_`。不要写成 MotionShot、Motion Shot 或 motion-shot。
- **渲染边界**:只通过命令行调用 OpenFilm,不用它的 JS 接口;对它的本地修补放 `patches/`。
- **代码风格**:没有单独的 lint 配置,跟随现有代码——TypeScript 严格模式、ESM、相对导入带 `.js` 后缀、单引号、不写分号、两空格缩进;测试与源码放在一起(`*.test.ts`)。
- **测试**:要联网或要密钥的用例用 `MOTIONSHOT_NET` / `MOTIONSHOT_ONLINE` 开关包起来,默认跳过,`pnpm test` 必须离线可过。
- **大文件**:成片、海报这类生成物,单个文件控制在 50 MB 以内(GitHub 的提醒线,硬上限是 100 MB);超了先降码率。渲染的中间产物不要提交。
- **语言**:面向用户的 README 默认是英文(`README.md`),中文在 `README.zh-CN.md`;其余文档、注释、提交说明用简体中文。

## 提 PR

1. 从最新的 `main` 拉分支。
2. 改了行为就带上测试;修缺陷时先写一个能复现它的测试。
3. 提交前跑 `pnpm typecheck && pnpm test`。
4. PR 说明写清改了什么、为什么改、怎么验证的;动了界面或出片效果的,附一张图或一段视频。

安全问题不要开公开 PR 或 issue,按 [SECURITY.md](./.github/SECURITY.md) 私下上报。

## 许可

贡献进本仓库的内容默认按 [Apache-2.0](./LICENSE) 授权。带进来的第三方代码或素材要带上它的许可,并写进 [NOTICE.md](./NOTICE.md)。

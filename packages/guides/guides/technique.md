# 技术指南

影片是一个文件夹,按 OpenFilm 协议组织;Motionshot 的约定叠在协议之上。

## 1. 文件(项目文件全部小写)

```
film.html          剪辑单:轨道、片段、手改的 overrides
shots/<id>.html    每镜一页
timeline.js        共享时间线:段落、节拍、拍点
treatment.md       策划
credits.md         第三方素材与许可
build.sh           一键重建:只照抄 get_project 返回的 build 命令
poster.png         海报(deliver_assets)
assets/            旁白、配乐、音效、图片、视频
.state/        状态:检查点、缓存、决策日志、历史
```

上面这些**项目文件必须全小写**:它们参与渲染缓存键与跨平台路径,大小写混用会让同一份内容在不同机器上算成两个版本。

**成片与导出的字幕不受此限**:`render_film(out=…)` 与 `deliver_assets(subtitlesOut=…)` 的名字跟着片名走,中文、大小写都可以(例如 `41个sorry-AI数学暗战.mp4`)。唯一的要求是**不要覆盖已经交付给用户的成片**:要换名字就换一个,旧的留在那儿不影响合规。

## 2. 镜头页面契约

页面只暴露一个对象,在 `load` 之前设好:

```js
window.film = { duration: 4, ready: loadAssets(), frame(t) { /* 画出 t 秒的完整画面 */ } };
```

硬规则(违反会让画面不可复现、不能局部重渲):
- 一帧是 t 的函数:每次 `frame` 都重画整幅画面;不累积状态,不用 `setTimeout`、`requestAnimationFrame` 推进。
- 需要历史的效果(拖尾、物理)从 t 推导,或在 `ready` 里预计算。
- 随机数按 t 播种(自己写一个小 PRNG,种子由 t 决定),不直接用 `Math.random`。
- 页面自包含:脚本和样式内联,素材只用项目内的相对路径,不访问外网。
- 按视口尺寸画:`innerWidth × innerHeight`;画布像素乘 `devicePixelRatio`。不要写死分辨率。
- 图片在 `ready` 里加载并 `decode()`;视频在 `frame` 里设 `currentTime = t`。

## 3. 让画面可以被手改

手改进 `overrides` 时 agent 重写页面也不会丢,前提是页面留了可定位的锚点:
- 用 DOM 元素画的东西,给要允许改的元素一个稳定的 `id`。
- 用画布画的东西,把可改参数收进一个对象,`frame` 从它读值;改参数等于改画面。
- 重写页面时保留已有的 `id`,否则用户的手改会失效。

## 4. 剪辑单

- `<section>` 是轨道,靠前的在上面;同一轨道的片段不重叠。
- 页面片段:`<iframe id="shot-01" src="shots/01.html#t=0,4" data-shot="01">`;`#t=起,止` 的止不能超过页面 `duration`。
- 这一镜的旁白放 `<audio>`,标同一个 `data-shot`,和画面片段用同一个 `at`,画面和声音成对移动。旁白片段不要裁剪 `#t=`、不要加 `speed`:要改就去 `voice_cues` 重新换算页面里的词时间。
- 配乐和音效放 `id="sound"` 的轨道,不标镜头。
- 交叉淡化:两个片段在相邻轨道重叠,出场片段和入场片段都写淡变(`{"fade":[0,0.4]}` 与 `{"fade":[0.4,0]}`)。
- 嵌套一整部片子:`<iframe src="parts/intro/film.html">`。

## 5. 声音

- `generate_voice` 合成一句旁白,返回真实时长与逐词时间(`words` 里每个词的起止秒,同名 `.vtt` 里是同一份)。全片一个音色:第一句给了 voice 之后不再给。先合成旁白再写画面:镜头时长与画面节点都从这些真实时间出发。
- `voice_cues` 把每个词换算成成片时间与所属镜头页面本地时间,写进 `voice.js`;页面用 `<script src="../voice.js"></script>` 读 `window.VOICE.shots[<data-shot>].words`。词条是 `{ text, film:[起,止], page:[起,止] }`:页面本地起点取 `page[0]`、止点取 `page[1]`(这一镜没有配对的画面片段时 `page` 是 `null`)。词在 `.vtt` 里是音频文件里的秒,页面 `frame(t)` 的 `t` 是页面本地秒,两个坐标系只在这里换算,不要自己算。
- `make_audio(kind="music")` 渲染配乐:一份乐谱,后端可选(代码合成 / 采样音色库 / 外部服务),`sections` 给段落能量;长片按制作段落生成,超过 2 分钟自动压成 flac。
- `make_audio(kind="sfx")` 合成音效,同一参数结果相同,不依赖素材。每种 variant 的时长写在工具描述里:转场、章节切换用有起音和尾音的 riser / impact / thud / ding / whoosh,click 与 tick 只有 0.06 秒、适合界面细节点一下。详见 `audio.md`。
- `mix_audio` 按旁白给配乐让路,把音量曲线写进剪辑单;同时报出旁白比画面长的镜头。
- 字幕:旁白的 `.vtt` 就是字幕时间;要逐词高亮时把时间戳放进 WebVTT 的 cue 里;交付前用 `deliver_assets` 导出 `<片名>.srt`。

## 6. 第三方库与字体

- 页面必须自包含:脚本样式内联,只用项目内相对路径,不访问外网。
- 要用第三方库就 `use_lib`(p5 / three / gsap / lottie / katex):复制到 `assets/lib/<库名>/`,页面用 `../assets/lib/...` 引用。
- 要用特定字体就 `use_font`:下载到 `assets/fonts/` 并写好 `fonts.css`,页面用 `<link rel="stylesheet" href="../assets/fonts/fonts.css">`。
- 库文件由工具维护,不要手改;换版本会让人工缓存失效、整片重渲。

## 7. 检查

- 写页面后先 `render_stills` 自己看:风格、文字、构图。它还会查「同一个 t 画出两幅不同的画」——页面不按 t 推导就过不了这一关。页面多时每一幕至少抽一页,不要只抽查开头几页。
- 成片后 `review_film`:读数字(黑帧、静止、静音、响度、真峰值、人声与配乐电平差、镜头里长时间不动)并看联系表。
- 数字类的东西交给计算器 `check_film`:`aspect=script`(时长相加与旁白语速)、`aspect=subtitles`(每行字数与停留)、`aspect=cues`(切点与拍点偏差)、`aspect=beats`(量配乐 BPM 与拍点)、`aspect=sync`(画面与旁白是否对得上、锚点表是否过期)、`aspect=fonts`(改文案后有没有用到字体子集之外的字)、`aspect=density`(画面密度)、`aspect=materials`(附件用途与入片情况)、`aspect=facts`(稿子里的数字、金额与日期在事实台账里有没有对应条目)。
- 改一个镜头只重渲那一镜的静帧;成片在剪辑单或页面变化后才需要重渲。

## 8. 速度

一次渲染要启动浏览器,以十秒计。所以:先想清楚再写页面;一页多看几个时刻;不要为了确认一个小改动重渲整片。

一次回复最多写 3–5 个镜头页(或一两个文件):一口气写完整部片子,单次回复会撞上请求超时——超时后这一轮会接着做,但那一步白费了。一步最多 8 个工具调用,同类调用分批发:超出的不会被执行,只会拿到一句「这一步最多执行 8 个调用」。

成片是按镜头分段渲染、按内容缓存的:只改一镜就只重渲那一段。但**所有镜头页都会加载的公共文件一改,每一段的缓存键都变,整片重渲**——`shots/` 下的共享脚本(比如 `common.js`)、`timeline.js`、`voice.js`、字体与 `assets/lib` 都是这种。所以能写进单个镜头页的就别放公共文件;真要改公共文件,先想清楚它值一次整片重渲。`render_film` 回执里的 `reused` / `rendered` 就是这次复用了多少段、重渲了多少段。

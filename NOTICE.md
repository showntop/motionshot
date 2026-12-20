# NOTICE

Motionshot
Copyright 2026 showntop

本作品按 [Apache License 2.0](./LICENSE) 授权。

这里记三类第三方内容:仓库里随源码一起分发的、运行时会被取用的,以及外部渲染器。其余 npm 依赖各自带许可。

## 随仓库分发

示例片 `demos/` 里带了下面这些开源字体,都是按片用到的字裁出的子集。再带进第三方素材时,在这里登记并附上许可全文。

| 字体 | 在哪 | 许可与版权声明 |
| --- | --- | --- |
| JetBrains Mono | `demos/promo/assets/fonts/jetbrains-mono-*.woff2` | SIL Open Font License 1.1;Copyright 2020 The JetBrains Mono Project Authors。全文见 [licenses/ofl-jetbrains-mono.txt](./licenses/ofl-jetbrains-mono.txt) |
| Noto Sans SC | `demos/promo/assets/fonts/noto-sans-sc-*.woff2` | SIL Open Font License 1.1;Copyright 2014-2021 Adobe, with Reserved Font Name 'Source'。全文见 [licenses/ofl-noto-sans-sc.txt](./licenses/ofl-noto-sans-sc.txt) |
| Droid Sans Bold | `demos/*/assets/fonts/num.ttf`、`demos/ledger/fonts/DroidSans-Bold.ttf` | Apache License 2.0;Digitized data copyright © 2007, Google Corporation. |
| Droid Sans Fallback | `demos/*/assets/fonts/ink.ttf`、`demos/ledger/fonts/DroidSansFallback.ttf` | Apache License 2.0;Digitized data copyright Google Corporation © 2006 |

Droid 字体出自 The Android Open Source Project(Copyright (C) 2008 The Android Open Source Project),按 Apache License 2.0 分发。

示例里的配乐与音效由本项目的 `@motionshot/render` 生成;成片、海报与静帧都由本项目的代码渲染。宣传片逐项的素材来源见 [demos/promo/credits.md](./demos/promo/credits.md)。

## 运行时取用,不在本仓库源码里

`use_lib` 工具把下列 npm 包里的文件复制进片子的 `assets/lib/`,版本与许可同时写进片子的 `credits`:

| 库 | 许可 |
| --- | --- |
| p5 | LGPL-2.1 |
| three | MIT |
| GSAP | GSAP Standard License,免费使用,条款见 <https://gsap.com/standard-license>;不是 OSI 认可的开源许可 |
| lottie-web | MIT |
| KaTeX | MIT |

`use_font` 工具从 Google Fonts 下载开源字体,许可是 SIL Open Font License 1.1,全文见 <https://scripts.sil.org/OFL>。

## 渲染器

[OpenFilm](https://www.npmjs.com/package/openfilm)(MIT)是外部依赖,版本锁定 `0.5.5`;`patches/openfilm@0.5.5.patch` 是本项目对它做的本地修补。

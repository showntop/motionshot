# NOTICE

Motionshot
Copyright 2026 showntop

本作品按 [Apache License 2.0](./LICENSE) 授权。

仓库里不打包第三方素材(字体、音频、视频)。下面是运行时会被取用的第三方组件;其余 npm 依赖各自带许可。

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

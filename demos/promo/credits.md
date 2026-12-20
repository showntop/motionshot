# Motionshot 宣传片 · 素材与许可

| 素材 | 来源 | 作者 | 许可 |
|---|---|---|---|
| 六支成片 `assets/clips/*.mp4` | 本仓库 `demos/` 里的片子渲染得出（`demos/out/{wave,crane,rain,peony,plane,koi}.mp4` 硬链接） | 本项目 | Apache-2.0（与仓库同） |
| 镜头页里的代码节选、剪辑单片段、轨道图、界面与文字排版 | 本片代码绘制 | 本项目 | Apache-2.0 |
| Noto Sans SC 字体子集 `assets/fonts/noto-sans-sc-*.woff2` | Google Fonts | Google | SIL Open Font License 1.1 · https://fonts.google.com/specimen/Noto+Sans+SC |
| JetBrains Mono 字体子集 `assets/fonts/jetbrains-mono-*.woff2` | Google Fonts | The JetBrains Mono Project Authors | SIL Open Font License 1.1 · https://fonts.google.com/specimen/JetBrains+Mono |
| 配乐 `assets/music.wav` | `@motionshot/render` 代码合成（tech，120 BPM） | — | 项目内合成，无第三方素材 |
| 音效 `assets/sfx-*.wav` | `@motionshot/render` 代码合成 | — | 项目内合成，无第三方素材 |

## 说明

- 五条简报（「暮色海面，一道浪卷起来」等）是 `cases/*/case.json` 里 `say` 的原话缩写，不是新写的文案。
- 「没有一张图、没有一段视频」说的是片子里用到的这六支 `demos/` 成片：它们的 `assets/` 里只有字体与合成的 wav，画面全部由 `shots/*.html` 的画布代码绘制。
- 镜头页 `shots/08.html` 里的代码是 `demos/wave/shots/main.html` 的 `frame` 节选，省略处用 `...` 标出；`shots/09.html` 的轨道与片段时间取自 `demos/plane/film.html`。
- 落版只写仓库地址与许可证：包尚未发布到 npm，片中没有出现 `npx motionshot`。
- `assets/clips/*.mp4` 是 `demos/out/*.mp4` 的硬链接，不入库：换机器重建时先渲染 `demos/`，再硬链接进 `assets/clips/`（`build.sh` 里有说明）。

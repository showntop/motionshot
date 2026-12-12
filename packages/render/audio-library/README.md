# 本地 CC0 曲库

这里只放 **CC0 / Public Domain** 的音乐文件，供 `set_music({ trackId })` 使用。
Nebula/CC BY/NC 等授权一律不入库；需要署名或限制商用的曲子放到项目自己的 `assets/` 里用 `ref` 手工接入。

## 添加一首

1. 把音频文件（mp3/wav/m4a）放到本目录，例如 `calm-01.mp3`。
2. 在 `catalog.json` 的 `tracks` 里追加一条：

```json
{
  "id": "calm-piano",
  "title": "Calm Piano",
  "mood": "calm",
  "bpm": 72,
  "author": "作者名",
  "license": "CC0 1.0",
  "file": "calm-01.mp3"
}
```

`license` 必须包含 `CC0` 或 `Public Domain`，否则会被过滤掉。
目录为空时，`list_music` 只列出程序化生成的四种情绪床（`calm / uplift / tech / tense`）。

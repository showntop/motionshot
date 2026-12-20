#!/usr/bin/env sh
# 一键重建:字体子集、配乐与音效(取 Google Fonts 需要联网),再渲染成片与海报。
# 画面素材是 demos/out/*.mp4 的硬链接:换机器先渲染 demos(见 demos/render-films.ts),再硬链接进 assets/clips/。
set -e
cd "$(dirname "$0")"
npx tsx build.ts
pnpm -C ../.. render --dir demos/promo --out ../out/promo.mp4 --poster-at 46.6

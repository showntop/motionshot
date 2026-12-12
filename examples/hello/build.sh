#!/bin/sh
# 一键重建:渲出成片 hello.mp4(项目目录的上一级 out/ 下)
set -e
cd "$(dirname "$0")/.."
pnpm example

import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // 只收集 workspace 源码测试;references/ 参考项目不参与
    include: ['packages/*/src/**/*.{test,spec}.ts'],
  },
})

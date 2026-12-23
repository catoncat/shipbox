import { defineConfig, lazyPlugins } from 'vite-plus'
import solid from '@solidjs/vite-plugin'

export default defineConfig({
  base: './',
  plugins: lazyPlugins(() => [solid()]),
  // 用原生的 light-dark()、Popover 和 linear()，不再转成旧写法
  build: { target: 'esnext', cssTarget: ['chrome125', 'safari18'] }
})

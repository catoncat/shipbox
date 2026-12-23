import { defineConfig, lazyPlugins } from 'vite-plus';
import solid from '@solidjs/vite-plugin';

const daemon = process.env.SHIPBOX_DAEMON_URL ?? 'http://127.0.0.1:4195';

export default defineConfig({
  base: './',
  plugins: lazyPlugins(() => [solid()]),
  server: { proxy: { '/api': daemon } },
  // 用原生的 light-dark()、Popover 和 linear()，不再转成旧写法
  build: {
    target: 'esnext', cssTarget: ['chrome125', 'safari18'],
    // 和 shipbox-inbox.bar 一样随仓库发布，装好 Shipbox 就能打开。文件名固定，每次构建只改内容。
    outDir: '../../dashboards/web', emptyOutDir: true, assetsDir: '', modulePreload: { polyfill: false },
    rolldownOptions: { output: { entryFileNames: 'app.js', chunkFileNames: '[name].js', assetFileNames: '[name][extname]' } },
  },
});

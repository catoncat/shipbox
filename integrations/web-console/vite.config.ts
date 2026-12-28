import { createHash } from 'node:crypto';
import { copyFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, lazyPlugins, type Plugin } from 'vite-plus';
import solid from '@solidjs/vite-plugin';

const daemon = process.env.SHIPBOX_DAEMON_URL ?? 'http://127.0.0.1:4195';
const widgetBundle = fileURLToPath(new URL('../../packages/widget/dist/widget.iife.js', import.meta.url));
const widgetTarget = fileURLToPath(new URL('../../dashboards/web/widget.js', import.meta.url));

/** 文件名固定，看不出新旧。按脚本和样式的内容算一个版本写进页面，src/pwa.ts 靠它发现更新。 */
const build = (): Plugin => ({
  name: 'console-build',
  apply: 'build',
  transformIndexHtml: {
    order: 'post',
    handler(_html, { bundle }) {
      if (!bundle) return;
      const hash = createHash('sha256');
      for (const name of ['app.js', 'index.css']) {
        const file = bundle[name];
        if (!file) throw new Error(`The build has no ${name}`);
        hash.update(file.type === 'chunk' ? file.code : file.source);
      }
      return [{ tag: 'meta', attrs: { name: 'build', content: hash.digest('hex').slice(0, 12) }, injectTo: 'head' }];
    },
  },
  closeBundle() {
    if (!existsSync(widgetBundle)) throw new Error('The widget bundle is missing; run bun run build:widget first');
    copyFileSync(widgetBundle, widgetTarget);
  },
});

export default defineConfig({
  base: './',
  plugins: lazyPlugins(() => [solid(), build()]),
  server: { proxy: { '/api': daemon } },
  // 用原生的 light-dark()、Popover 和 linear()，不再转成旧写法
  build: {
    target: 'esnext', cssTarget: ['chrome125', 'safari18'],
    // 和 shipbox-inbox.bar 一样随仓库发布，装好 Shipbox 就能打开。文件名固定，每次构建只改内容。
    outDir: '../../dashboards/web', emptyOutDir: true, assetsDir: '', modulePreload: { polyfill: false },
    rolldownOptions: { output: { entryFileNames: 'app.js', chunkFileNames: '[name].js', assetFileNames: '[name][extname]' } },
  },
});

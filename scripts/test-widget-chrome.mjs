#!/usr/bin/env node
// Standalone real-Chrome check for the widget's viewport capture (NOT part of `bun test` or deploy).
// Loads the REAL built packages/widget/dist/widget.iife.js (real modern-screenshot, no mocks) against a
// production-like page: 160 rows, 320 loading="lazy" SVG images, 350 closed [popover] nodes, inside a flex
// scroll wrapper. Run `bun run build:widget` first. Usage: node scripts/test-widget-chrome.mjs [--allow-missing-chrome]
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WIDGET = join(ROOT, 'packages/widget/dist/widget.iife.js');
const LATENCY_BUDGET_MS = 2000;
const SCROLL_TOPS = [0, 3500];
const ROWS = 160;
const POPOVERS = 350;
const allowMissing = process.argv.includes('--allow-missing-chrome');

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ...['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].flatMap((n) =>
      (process.env.PATH ?? '').split(':').map((d) => join(d, n))),
  ];
  return candidates.find((p) => p && existsSync(p)) ?? null;
}

function pageHtml(port) {
  const rows = Array.from({ length: ROWS }, (_, i) => {
    const pop = Array.from({ length: Math.ceil(POPOVERS / ROWS) }, (_, k) => i * 3 + k < POPOVERS
      ? `<div popover id="p${i}-${k}">menu ${i}-${k}</div>` : '').join('');
    return `<div class="row"><span class="sw" style="background:rgb(${(i * 37) % 256},${(i * 91) % 256},${200 - (i % 100)})"></span>`
      + `<b>Row ${i}</b><img loading="lazy" src="/img/${i * 2}.svg"><img loading="lazy" src="/img/${i * 2 + 1}.svg">${pop}</div>`;
  }).join('');
  return `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;height:100%}body{display:flex;flex-direction:column;font:14px sans-serif;background:#fff}
.wrap{display:flex;flex:1;min-height:0}.side{width:180px;background:#f6f5f6}.panes{flex:1;display:flex;flex-direction:column;min-height:0}
#scroller{flex:1;min-height:0;overflow:auto}.row{display:flex;align-items:center;gap:12px;height:44px;padding:0 16px;border-bottom:1px solid #ececec}
.sw{width:24px;height:24px;border-radius:6px}.row img{width:32px;height:32px}
</style><div class="wrap"><div class="side">nav</div><div class="panes"><header style="padding:12px">Orders</header>
<div id="scroller">${rows}</div></div></div>
<script src="/widget.iife.js" data-app="chrome-test" data-key="k" data-endpoint="http://127.0.0.1:${port}" data-error-reporting="false"></script>`;
}

function corsPageHtml(port, cdnPort) {
  return `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:#fff}
.grid{display:flex;gap:24px;padding:24px}
.box{width:160px;height:160px;display:block;border:1px solid #ddd}
</style><div class="grid">
<img id="cos" class="box" src="http://127.0.0.1:${cdnPort}/cos-red.svg">
<img id="redir" class="box" src="/redir/cos-green.svg">
<img id="local" class="box" src="/local-blue.svg">
</div>
<script src="/widget.iife.js" data-app="chrome-test" data-key="k" data-endpoint="http://127.0.0.1:${port}" data-error-reporting="false"></script>`;
}

function tablePageHtml(port) {
  const rows = Array.from({ length: 400 }, (_, i) =>
    `<tr><td class="title"><span class="bar"></span>Row ${i + 1}</td><td class="status"><span class="dot"></span><i class="spin"></i>Active</td></tr>`,
  ).join('');
  return `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#161618;color:#f2f2f5;font:14px sans-serif}
.wrap{display:flex;flex-direction:column;height:100%}
.tools{display:flex;gap:8px;padding:12px 24px}
.buckets{display:flex;gap:4px}.buckets button{height:30px;padding:0 10px;border:0;border-radius:8px;background:#26262a;color:#f2f2f5;white-space:nowrap}
.scroll{flex:1;min-height:0;overflow:auto;padding:0 24px}
table{width:100%;border-collapse:collapse;table-layout:fixed}
th:first-child{width:62%} th:last-child{width:38%}
th{height:32px;text-align:left;color:#a7a9b3}
td{height:42px;white-space:nowrap;border-top:1px solid #2b2b30}
.bar{display:inline-block;width:140px;height:16px;background:#2f6df0;vertical-align:middle;margin-right:8px}
.dot{display:inline-block;width:48px;height:16px;background:#16a34a;vertical-align:middle;margin-right:8px}
.spin{display:inline-block;width:12px;height:12px;border-radius:50%;background:conic-gradient(#4c8dff 30%,#2a2a30 0);mask:radial-gradient(circle,#0000 52%,#000 56%);animation:spin 1.1s linear infinite;margin-right:6px;vertical-align:middle}
@keyframes spin{to{rotate:1turn}}
</style><div class="wrap"><div class="tools"><div class="buckets">
<button id="pill">进行中 <small>25</small></button><button>待处理 <small>12</small></button>
</div></div><div class="scroll" id="sc"><table><thead><tr><th>工单</th><th>状态</th></tr></thead><tbody>${rows}</tbody></table></div></div>
<script src="/widget.iife.js" data-app="chrome-test" data-key="k" data-endpoint="http://127.0.0.1:${port}" data-error-reporting="false"></script>`;
}

function startCdnServer() {
  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    const headers = {
      'content-type': 'image/svg+xml',
      // Match Tencent COS: return ACAO only when Origin header is sent, and cache without Vary: Origin.
      'cache-control': 'public, max-age=3600',
    };
    if (req.headers.origin) headers['access-control-allow-origin'] = '*';
    const fill = url.includes('green') ? '#00b050' : '#e02020';
    res.writeHead(200, headers);
    res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" fill="${fill}"/></svg>`);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function startServer(cdnPort) {
  const state = { imgReqs: 0, inflight: 0 };
  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/__reqs') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state));
    } else if (url === '/cors-test') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(corsPageHtml(server.address().port, cdnPort));
    } else if (url === '/table-test') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(tablePageHtml(server.address().port));
    } else if (url === '/redir/cos-green.svg') {
      res.writeHead(302, { location: `http://127.0.0.1:${cdnPort}/cos-green.svg`, 'cache-control': 'private, no-store' });
      res.end();
    } else if (url === '/local-blue.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" fill="#0066ff"/></svg>');
    } else if (url.startsWith('/img/')) {
      state.imgReqs += 1;
      state.inflight += 1;
      res.on('close', () => { state.inflight -= 1; });
      const n = Number.parseInt(url.slice(5), 10) || 0;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="hsl(${(n * 29) % 360},70%,50%)"/></svg>`);
      }, 150);
    } else if (url === '/widget.iife.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(readFileSync(WIDGET));
    } else if (url.startsWith('/v1/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"items":[],"threads":[]}');
    } else if (url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(pageHtml(server.address().port));
    } else {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state })));
}

async function launchChrome(bin, userDir) {
  const args = [
    '--headless=new', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--disable-extensions', '--disable-sync', '--mute-audio', '--remote-debugging-port=0',
    `--user-data-dir=${userDir}`, '--no-first-run', '--no-default-browser-check',
    '--window-size=1440,900', '--hide-scrollbars',
    ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []),
    'about:blank',
  ];
  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  await once(proc, 'spawn');
  let stderr = '';
  proc.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  const stop = () => new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once('exit', resolve);
    proc.kill('SIGKILL');
  });
  const portFile = join(userDir, 'DevToolsActivePort');
  const deadline = Date.now() + 30_000;
  let wsUrl = null;
  try {
    while (Date.now() < deadline) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error(`Chrome exited before exposing DevToolsActivePort (code=${proc.exitCode}, signal=${proc.signalCode})${stderr ? `\n${stderr.trim()}` : ''}`);
      }
      if (existsSync(portFile)) {
        const port = readFileSync(portFile, 'utf8').split('\n')[0]?.trim();
        if (port && /^\d+$/.test(port)) {
          try {
            const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
            const page = Array.isArray(list) ? list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) : null;
            if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
          } catch { /* DevTools HTTP endpoint may still be binding */ }
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!wsUrl) {
      throw new Error(`Chrome did not expose DevToolsActivePort within 30s${stderr ? `\n${stderr.trim()}` : ''}`);
    }
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      const cb = pending.get(msg.id);
      if (!cb) return;
      pending.delete(msg.id);
      if (msg.error) cb.reject(new Error(msg.error.message));
      else cb.resolve(msg.result);
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      id += 1;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    return { proc, send, evaluate, close: async () => { ws.close(); await stop(); } };
  } catch (err) {
    await stop();
    throw err;
  }
}

// Runs inside the page: opens mark mode on the live page and measures the background-free interaction layer.
const PAGE_MEASURE = (scrollTop) => `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  while (!document.querySelector('[data-shipbox-root]') || !window.ShipboxFeedback) await sleep(20);
  const sc = document.getElementById('scroller');
  sc.scrollTop = ${scrollTop};
  // Settle: native lazy images near the viewport finish loading and the network is quiet for 600ms.
  let quietSince = performance.now(), lastReqs = -1;
  while (performance.now() - quietSince < 600) {
    const s = await fetch('/__reqs').then((r) => r.json());
    if (s.imgReqs !== lastReqs || s.inflight > 0) { lastReqs = s.imgReqs; quietSince = performance.now(); }
    await sleep(50);
  }
  const stage = document.querySelector('[data-shipbox-root]').shadowRoot.querySelector('.sb-stage');
  const t0 = performance.now();
  const reqs0 = await fetch('/__reqs').then((r) => r.json());
  const openP = window.ShipboxFeedback.open('mark');
  while (!stage.classList.contains('show') && performance.now() - t0 < 6000) await sleep(5);
  const latencyMs = performance.now() - t0;
  await openP;
  const reqs1 = await fetch('/__reqs').then((r) => r.json());
  const bg = stage.querySelector('canvas.sb-frozen-bg');
  const bgW = bg ? bg.width : 0, bgH = bg ? bg.height : 0;
  const bgVisible = bg ? getComputedStyle(bg).display !== 'none' : false;
  return { latencyMs, stageShow: stage.classList.contains('show'), bgW, bgH, bgVisible,
    scrolled: sc.scrollTop, nodes: document.getElementsByTagName('*').length,
    popovers: document.querySelectorAll('[popover]:not([data-shipbox-root])').length, imgs: document.images.length,
    reqsDuring: reqs1.imgReqs - reqs0.imgReqs };
})()`;

const PAGE_MEASURE_CORS = `(() => (async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  while (!document.querySelector('[data-shipbox-root]') || !window.ShipboxFeedback) await sleep(20);
  const imgs = Array.from(document.querySelectorAll('img'));
  while (imgs.some((im) => !im.complete || im.naturalWidth === 0)) await sleep(20);
  const stage = document.querySelector('[data-shipbox-root]').shadowRoot.querySelector('.sb-stage');
  const t0 = performance.now();
  await window.ShipboxFeedback.open('mark');
  while (!stage.classList.contains('show') && performance.now() - t0 < 6000) await sleep(5);
  stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 16, clientY: 16 }));
  window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, clientX: 560, clientY: 220 }));
  window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: 560, clientY: 220 }));
  const shot = JSON.parse(localStorage.getItem('shipbox_cart_v2:chrome-test:anon') || '[]').at(-1)?.shotDataUrl;
  if (!shot) throw new Error('Missing screenshot crop');
  const img = new Image();
  img.src = shot;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  // This selection abuts the top left of the viewport after padding.
  const scale = Math.min(1, 1280 / innerWidth, 1280 / innerHeight, Math.sqrt(1048576 / (innerWidth * innerHeight)));
  const sample = (id) => {
    const r = document.getElementById(id).getBoundingClientRect();
    return Array.from(ctx.getImageData((r.left + r.width / 2) * scale, (r.top + r.height / 2) * scale, 1, 1).data);
  };
  const bg = stage.querySelector('canvas.sb-frozen-bg');
  return { latencyMs: Math.round(performance.now() - t0), bgVisible: Boolean(bg?.offsetWidth),
    width: img.width, height: img.height, cos: sample('cos'), redir: sample('redir'), local: sample('local') };
})())()`;

const PAGE_MEASURE_TABLE = (scrollTop) => `(() => (async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  while (!document.querySelector('[data-shipbox-root]') || !window.ShipboxFeedback) await sleep(20);
  const sc = document.getElementById('sc');
  sc.scrollTop = ${scrollTop};
  await sleep(30);
  const stage = document.querySelector('[data-shipbox-root]').shadowRoot.querySelector('.sb-stage');
  await window.ShipboxFeedback.open('mark');
  while (!stage.classList.contains('show')) await sleep(5);
  stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 16, clientY: 16 }));
  window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, clientX: 960, clientY: 500 }));
  window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: 960, clientY: 500 }));
  const shot = JSON.parse(localStorage.getItem('shipbox_cart_v2:chrome-test:anon') || '[]').at(-1)?.shotDataUrl;
  if (!shot) throw new Error('Missing table screenshot crop');
  const img = new Image();
  img.src = shot;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const baseScale = Math.min(1, 1280 / innerWidth, 1280 / innerHeight, Math.sqrt(1048576 / (innerWidth * innerHeight)));
  const bw = (960 - 16) / innerWidth, bh = (500 - 16) / innerHeight;
  const pad = Math.min(innerWidth * baseScale, innerHeight * baseScale) * 0.12;
  const dx = Math.max(pad / (innerWidth * baseScale), bw * 0.15);
  const dy = Math.max(pad / (innerHeight * baseScale), bh * 0.15);
  const sx = Math.max(0, 16 / innerWidth - dx), sy = Math.max(0, 16 / innerHeight - dy);
  const sw = Math.min(1, 960 / innerWidth + dx) - sx, sh = Math.min(1, 500 / innerHeight + dy) - sy;
  const cropScale = Math.min(1024 / (sw * innerWidth * baseScale), 1024 / (sh * innerHeight * baseScale), 1);
  const sample = (r) => {
    const cx = ((r.left + r.width / 2) - sx * innerWidth) * baseScale * cropScale;
    const cy = ((r.top + r.height / 2) - sy * innerHeight) * baseScale * cropScale;
    return Array.from(ctx.getImageData(Math.round(cx), Math.round(cy), 1, 1).data);
  };
  const visibleBars = Array.from(document.querySelectorAll('tbody tr .bar')).filter((b) => {
    const r = b.getBoundingClientRect();
    return r.top > 90 && r.bottom < 480;
  });
  const visibleDots = Array.from(document.querySelectorAll('tbody tr .dot')).filter((d) => {
    const r = d.getBoundingClientRect();
    return r.top > 90 && r.bottom < 480;
  });
  window.ShipboxFeedback.close();
  const pillRect = document.getElementById('pill').getBoundingClientRect();
  return {
    scrollTop: sc.scrollTop,
    pillHeight: Math.round(pillRect.height),
    stageVisibleAfterClose: stage.classList.contains('show'),
    row1: sample(visibleBars[0].getBoundingClientRect()),
    row5: sample(visibleBars[4].getBoundingClientRect()),
    col2Row1: sample(visibleDots[0].getBoundingClientRect()),
    col2Row5: sample(visibleDots[4].getBoundingClientRect()),
  };
})())()`;

async function main() {
  if (!existsSync(WIDGET)) {
    console.error(`Missing ${WIDGET}; run \`bun run build:widget\` first.`);
    process.exit(1);
  }
  const chromeBin = findChrome();
  if (!chromeBin) {
    const msg = 'Chrome/Chromium binary not found (set CHROME_BIN).';
    if (allowMissing) { console.log(`[widget-chrome] SKIP: ${msg}`); return; }
    console.error(`[widget-chrome] FAIL: ${msg} Use --allow-missing-chrome to skip.`);
    process.exit(1);
  }
  const version = spawnSync(chromeBin, ['--version'], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' });
  console.log(`[widget-chrome] ${chromeBin} (${version.stdout?.trim().split('\n')[0].slice(0, 160) || 'version unavailable'})`);
  const cdnServer = await startCdnServer();
  const { server } = await startServer(cdnServer.address().port);
  const base = `http://127.0.0.1:${server.address().port}`;
  const userDir = mkdtempSync(join(tmpdir(), 'shipbox-chrome-'));
  let chrome = null;
  const failures = [];
  try {
    chrome = await launchChrome(chromeBin, userDir);
    await chrome.send('Page.enable');
    for (const scrollTop of SCROLL_TOPS) {
      await chrome.send('Page.navigate', { url: base });
      await chrome.evaluate(`new Promise((r) => document.readyState === 'complete' ? r() : addEventListener('load', r))`);
      const r = await chrome.evaluate(PAGE_MEASURE(scrollTop));
      console.log(`[widget-chrome] scrollTop=${scrollTop} ${JSON.stringify({ ...r, latencyMs: Math.round(r.latencyMs) })}`);
      const check = (ok, what) => { if (!ok) failures.push(`scrollTop=${scrollTop}: ${what}`); };
      check(r.imgs === ROWS * 2 && r.popovers === POPOVERS, `page fixture mismatch imgs=${r.imgs} popovers=${r.popovers}`);
      check(scrollTop === 0 || r.scrolled > 3000, `scroller did not scroll (${r.scrolled})`);
      check(r.reqsDuring === 0, `reqsDuring=${r.reqsDuring}, expected 0`);
      check(r.stageShow === true, 'stage did not show');
      check(r.bgVisible === false, `live page hidden by frozen canvas ${r.bgVisible}`);
      check(r.latencyMs < LATENCY_BUDGET_MS, `latency ${Math.round(r.latencyMs)}ms >= ${LATENCY_BUDGET_MS}ms`);
    }

    await chrome.send('Page.navigate', { url: `${base}/cors-test` });
    await chrome.evaluate(`new Promise((r) => document.readyState === 'complete' ? r() : addEventListener('load', r))`);
    const cr = await chrome.evaluate(PAGE_MEASURE_CORS);
    console.log(`[widget-chrome] cors-test ${JSON.stringify(cr)}`);
    if (!(cr.bgVisible === false)) failures.push(`live page hidden by frozen canvas ${cr.bgVisible}`);
    if (!(cr.width <= 1024 && cr.height < 420)) failures.push('cors-test: expected a compact crop');
    if (!(cr.cos[0] > 180 && cr.cos[1] < 80 && cr.cos[2] < 80)) failures.push(`cors-test: direct COS img blank/wrong rgba=${cr.cos}`);
    if (!(cr.redir[1] > 140 && cr.redir[0] < 80 && cr.redir[2] < 110)) failures.push(`cors-test: 302->COS img blank/wrong rgba=${cr.redir}`);
    if (!(cr.local[2] > 180 && cr.local[0] < 80 && cr.local[1] < 140)) failures.push(`cors-test: post-taint local img blank/wrong rgba=${cr.local}`);
    if (!(cr.latencyMs < LATENCY_BUDGET_MS)) failures.push(`cors-test: latency ${cr.latencyMs}ms >= ${LATENCY_BUDGET_MS}ms`);

    for (const tableScrollTop of [0, 2100]) {
      await chrome.send('Page.navigate', { url: `${base}/table-test` });
      await chrome.evaluate(`new Promise((r) => document.readyState === 'complete' ? r() : addEventListener('load', r))`);
      const tr = await chrome.evaluate(PAGE_MEASURE_TABLE(tableScrollTop));
      console.log(`[widget-chrome] table-test scrollTop=${tableScrollTop} ${JSON.stringify(tr)}`);
      if (!(tr.pillHeight === 30)) failures.push(`table-test(${tableScrollTop}): pill height changed ${tr.pillHeight}`);
      if (tr.stageVisibleAfterClose) failures.push(`table-test(${tableScrollTop}): stage still visible after close`);
      if (!(tr.row1[2] > 180 && tr.row1[0] < 100)) failures.push(`table-test(${tableScrollTop}): row 1 missing/shifted rgba=${tr.row1}`);
      if (!(tr.row5[2] > 180 && tr.row5[0] < 100)) failures.push(`table-test(${tableScrollTop}): row 5 missing/shifted rgba=${tr.row5}`);
      if (!(tr.col2Row1[1] > 120 && tr.col2Row1[0] < 80)) failures.push(`table-test(${tableScrollTop}): col 2 row 1 shifted rgba=${tr.col2Row1}`);
      if (!(tr.col2Row5[1] > 120 && tr.col2Row5[0] < 80)) failures.push(`table-test(${tableScrollTop}): col 2 row 5 shifted rgba=${tr.col2Row5}`);
    }
  } finally {
    await chrome?.close();
    server.close();
    cdnServer.close();
    rmSync(userDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  if (failures.length > 0) {
    console.error(`[widget-chrome] FAIL\n - ${failures.join('\n - ')}`);
    process.exit(1);
  }
  console.log('[widget-chrome] PASS');
}

main().then(() => process.exit(process.exitCode ?? 0), (err) => {
  console.error(`[widget-chrome] ERROR: ${err?.stack ?? err}`);
  process.exit(1);
});

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInboxApp } from '../packages/server/src/app.ts';

function discoverChromeBinary(): string {
  const candidates = [
    process.env.CHROME_PATH?.trim(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    Bun.which('google-chrome') ?? undefined,
    Bun.which('chromium') ?? undefined,
    Bun.which('chromium-browser') ?? undefined,
  ].filter((c): c is string => Boolean(c));
  const found = candidates.find(c => existsSync(c));
  if (!found) throw new Error('Chrome/Chromium binary not found. Set CHROME_PATH=/path/to/chrome.');
  return found;
}

const CHROME = discoverChromeBinary();
const SHIPBOX_ROOT = resolve(import.meta.dir, '..');
const OUT_SHOT = process.env.SHIPBOX_E2E_SHOT_OUT || '/tmp/shipbox-e2e-shot.webp';

class CDP {
  ws: WebSocket;
  id = 0;
  pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.onmessage = ev => {
      const m = JSON.parse(String(ev.data));
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)!;
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message));
        else p.resolve(m.result);
      }
    };
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((res, rej) => {
      this.ws.addEventListener('open', () => res(), { once: true });
      this.ws.addEventListener('error', e => rej(e), { once: true });
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs<T = any>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result?.value as T;
  }
}

async function waitForWs(port: number): Promise<string> {
  for (let i = 0; i < 40; i++) {
    try {
      const list = (await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())) as Array<{
        type: string;
        webSocketDebuggerUrl?: string;
      }>;
      const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {}
    await Bun.sleep(150);
  }
  throw new Error('Headless Chrome CDP failed to start');
}

async function runCliAsync(args: string[], env: Record<string, string>): Promise<{ status: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['bun', join(SHIPBOX_ROOT, 'packages/cli/src/main.ts'), ...args], {
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { status, stdout, stderr };
}

async function runMcpSession(env: Record<string, string>, calls: Array<Record<string, unknown>>): Promise<any[]> {
  const proc = Bun.spawn(['bun', join(SHIPBOX_ROOT, 'packages/cli/src/main.ts'), 'mcp'], {
    env: { ...process.env, ...env },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  for (const req of calls) {
    proc.stdin.write(`${JSON.stringify(req)}\n`);
  }
  proc.stdin.end();
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`shipbox mcp exited ${code}: ${stderr}`);
  return stdout
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l));
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`E2E ASSERTION FAILED: ${msg}`);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'shipbox-e2e-'));
const inboxDataDir = join(tempRoot, 'inbox-data');
const fakeRepoDir = join(tempRoot, 'demo-app-repo');
const configPath = join(tempRoot, 'config.json');
const cacheDir = join(tempRoot, 'cache');
mkdirSync(fakeRepoDir, { recursive: true });
mkdirSync(cacheDir, { recursive: true });

const adminToken = crypto.randomUUID();
const ingestKey = 'e2e_public_ingest_key_demo';
const inbox = createInboxApp({
  dataDir: inboxDataDir,
  adminToken,
  widgetBundlePath: join(SHIPBOX_ROOT, 'packages/widget/dist/widget.iife.js'),
  initialApps: [
    {
      appId: 'demo-shop',
      name: '示例业务台',
      ingestKey,
      allowedOrigins: ['http://127.0.0.1:*', 'http://localhost:*'],
    },
  ],
});
const inboxServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: inbox.app.fetch });
const inboxUrl = `http://127.0.0.1:${inboxServer.port}`;

const hostHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>经营总览 · 示例业务台</title>
<style>
@layer reset, components;
:root { --bg: #f0eff0; --card: #ffffff; --ink: #161616; --muted: #666666; --line: #ececec; }
@layer reset { * { box-sizing: border-box; margin: 0; } }
@layer components {
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: var(--bg); color: var(--ink); padding: 24px; }
  .shell { display: grid; grid-template-columns: 204px 1fr; gap: 16px; max-width: 1200px; margin: 0 auto; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 20px; box-shadow: 0 1px 2px rgba(0,0,0,.04); }
  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-top: 16px; }
  .kpi-val { font-size: 26px; font-weight: 600; font-variant-numeric: tabular-nums; margin-top: 6px; }
  .muted { color: var(--muted); font-size: 13px; margin-top: 4px; }
}
</style>
</head>
<body>
  <div class="shell">
    <aside class="card"><strong>示例工作台</strong><p class="muted">总览 · 库存 · 财务</p></aside>
    <main class="card">
      <h1>经营总览</h1>
      <div class="kpis">
        <section class="card" data-testid="kpi-revenue">
          <h2>本月实收金额</h2>
          <div class="kpi-val">¥12,345</div>
          <p class="muted">较上月同期 -4.2%</p>
        </section>
        <section class="card"><h2>已完成订单</h2><div class="kpi-val">64 单</div></section>
        <section class="card"><h2>客单均值</h2><div class="kpi-val">¥192.89</div></section>
      </div>
    </main>
  </div>
  <script defer src="${inboxUrl}/widget.js" data-app="demo-shop" data-key="${ingestKey}" data-mode="pill" data-locale="zh"></script>
  <script>
    window.addEventListener('DOMContentLoaded', () => {
      window.ShipboxFeedback?.setContext({ user: 'Alex', role: 'Manager', group: 'North Team' });
      console.error('Demo runtime warning: /api/orders?token=secret123 and /?rootSecret=xyz999 failed');
      fetch('/api/broken-endpoint?token=secret123').catch(() => {});
    });
  </script>
</body>
</html>`;

const hostServer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/api/broken-endpoint') return new Response('upstream error', { status: 502 });
    return new Response(hostHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  },
});

writeFileSync(
  join(fakeRepoDir, '.shipbox.json'),
  JSON.stringify({ appId: 'demo-shop', inboxUrl }, null, 2),
);
writeFileSync(
  configPath,
  JSON.stringify({
    version: 1,
    currency: 'CNY',
    usdToCny: 6.67,
    updatedAt: '2026-12-06',
    models: [],
    fallbackModel: { label: 'Fallback', inputUsdPer1m: 3, cacheReadUsdPer1m: 0.15, outputUsdPer1m: 15 },
    inbox: { url: inboxUrl, adminToken },
    projects: { 'demo-shop': { repoPath: fakeRepoDir, matchWorkspaces: ['demo-shop'] } },
  }, null, 2),
);

const cliEnv = { SHIPBOX_ADMIN_TOKEN: adminToken, SHIPBOX_INBOX_URL: inboxUrl, SHIPBOX_CONFIG_PATH: configPath, SHIPBOX_CACHE_DIR: cacheDir };
let chrome: ReturnType<typeof spawn> | null = null;

try {
  const cdpPort = 9340;
  chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${join(tempRoot, 'chrome-prof')}`, 'about:blank',
  ], { stdio: 'ignore' });
  const wsUrl = await waitForWs(cdpPort);
  const cdp = new CDP(wsUrl);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
  await cdp.send('Page.navigate', { url: `${hostServer.url.origin}/overview` });
  await Bun.sleep(700);

  const kpiRect = await cdp.evalJs<{ x1: number; y1: number; x2: number; y2: number }>(`(() => {
    const r = document.querySelector('[data-testid="kpi-revenue"]').getBoundingClientRect();
    return { x1: Math.round(r.left - 4), y1: Math.round(r.top - 4), x2: Math.round(r.right + 4), y2: Math.round(r.bottom + 4) };
  })()`);

  const clickedPill = await cdp.evalJs<boolean>(`(() => {
    const host = document.querySelector('[data-shipbox-root="true"]');
    const btn = host?.shadowRoot?.querySelector('button');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert(clickedPill, 'floating pill button not found');
  await Bun.sleep(450);

  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: kpiRect.x1, y: kpiRect.y1, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: kpiRect.x2, y: kpiRect.y2, buttons: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: kpiRect.x2, y: kpiRect.y2, button: 'left', clickCount: 1 });
  await Bun.sleep(200);

  const submitted = await cdp.evalJs<boolean>(`(() => {
    const sr = document.querySelector('[data-shipbox-root="true"]')?.shadowRoot;
    const ta = sr?.querySelector('textarea');
    if (!ta) return false;
    ta.value = '实收金额和昨晚晚报差了200块，帮我核对一下';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const submitBtn = sr.querySelector('button[data-act="send-now"]');
    if (!submitBtn || submitBtn.disabled) return false;
    submitBtn.click();
    return true;
  })()`);
  assert(submitted, 'submit button did not trigger');
  await Bun.sleep(600);

  const hintRegistered = await runCliAsync(['hook-hint', '--cwd', fakeRepoDir], cliEnv);
  assert(hintRegistered.status === 0 && hintRegistered.stdout.includes('demo-shop') && hintRegistered.stdout.includes('1 条'),
    `unexpected registered hook-hint: ${JSON.stringify(hintRegistered.stdout)}`);

  const hintUnregistered = await runCliAsync(['hook-hint', '--cwd', '/tmp'], cliEnv);
  assert(hintUnregistered.status === 0 && hintUnregistered.stdout.trim() === '',
    `unregistered dir must stay silent, got: ${JSON.stringify(hintUnregistered.stdout)}`);

  const mcp1 = await runMcpSession(cliEnv, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'feedback_list', arguments: { cwd: fakeRepoDir, status: 'open' } } },
  ]);
  const tools = mcp1.find(m => m.id === 2)?.result?.tools ?? [];
  assert(tools.length >= 8, `expected >= 8 MCP tools, got ${tools.length}`);
  const listPayload = JSON.parse(mcp1.find(m => m.id === 3)?.result?.content?.[0]?.text || '{}');
  assert(listPayload.items?.length === 1, `expected 1 open item, got ${JSON.stringify(listPayload)}`);
  const fbId = listPayload.items[0].id as string;

  const mcp2 = await runMcpSession(cliEnv, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'feedback_get', arguments: { id: fbId, cwd: fakeRepoDir } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'feedback_update', arguments: { id: fbId, cwd: fakeRepoDir, status: 'resolved', resolutionNote: '已核对完成' } } },
  ]);
  const detail = JSON.parse(mcp2.find(m => m.id === 4)?.result?.content?.[0]?.text || '{}');
  assert(detail.screenshotLocalPath && existsSync(detail.screenshotLocalPath), `missing screenshot: ${detail.screenshotLocalPath}`);
  assert(Array.isArray(detail.anchors) && detail.anchors.some((a: any) => String(a.text).includes('12,345') || String(a.text).includes('本月实收')),
    `expected KPI anchor text, got ${JSON.stringify(detail.anchors)}`);
  assert(detail.context?.user === 'Alex' && detail.context?.group === 'North Team', `unexpected context: ${JSON.stringify(detail.context)}`);
  // Console messages retain the original text. Request paths drop query values.
  assert(detail.diagnostics?.consoleErrors?.some((entry: { message: string }) =>
    entry.message.includes('token=secret123') && entry.message.includes('rootSecret=xyz999')), 'missing original console message');
  assert(detail.diagnostics?.failedRequests?.some((entry: { path: string }) =>
    entry.path === '/api/broken-endpoint'), 'expected a failed request path without the query');
  assert(!JSON.stringify(detail.diagnostics.failedRequests).includes('secret123'), 'query value leaked into request diagnostics');
  copyFileSync(detail.screenshotLocalPath, OUT_SHOT);

  const updated = JSON.parse(mcp2.find(m => m.id === 5)?.result?.content?.[0]?.text || '{}');
  assert(updated.feedback?.status === 'resolved', `expected resolved status, got ${JSON.stringify(updated)}`);

  const hintAfterResolve = await runCliAsync(['hook-hint', '--cwd', fakeRepoDir], cliEnv);
  assert(hintAfterResolve.status === 0 && hintAfterResolve.stdout.trim() === '',
    `expected empty hook-hint after resolve, got: ${JSON.stringify(hintAfterResolve.stdout)}`);

  console.log(JSON.stringify({
    ok: true,
    feedbackId: fbId,
    screenshotOut: OUT_SHOT,
    screenshotBytes: readFileSync(OUT_SHOT).byteLength,
    anchorsCaptured: detail.anchors.slice(0, 5).map((a: any) => `${a.tag}:${a.text.slice(0, 28)}`),
    failedRequests: detail.diagnostics?.failedRequests,
    consoleErrorCount: detail.diagnostics?.consoleErrors?.length ?? 0,
    hookBeforeResolve: hintRegistered.stdout.trim(),
    hookAfterResolve: hintAfterResolve.stdout.trim(),
    hookUnregistered: hintUnregistered.stdout.trim(),
  }, null, 2));
} finally {
  chrome?.kill();
  hostServer.stop();
  inboxServer.stop();
  inbox.close();
  rmSync(tempRoot, { recursive: true, force: true });
}

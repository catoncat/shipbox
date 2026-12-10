import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInboxApp } from '../packages/server/src/app';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const WIDGET_BUNDLE = path.join(REPO_ROOT, 'packages/widget/dist/widget.iife.js');

async function ensureWidgetBuilt(): Promise<void> {
  if (existsSync(WIDGET_BUNDLE)) return;
  console.log('[demo] building widget bundle...');
  const proc = Bun.spawn([process.execPath, 'run', path.join(REPO_ROOT, 'packages/widget/build.ts')], {
    cwd: REPO_ROOT,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`Widget build failed with exit code ${code}`);
  }
}

function buildDemoHtml(inboxUrl: string, ingestKey: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Shipbox 30-Second Interactive Demo</title>
  <style>
    :root { --bg:#f5f5f4; --card:#ffffff; --ink:#171717; --muted:#525252; --line:#e5e5e5; --accent:#18181b; }
    * { box-sizing:border-box; margin:0; }
    body { font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--ink); padding:32px 24px; line-height:1.5; }
    .wrap { max-width:960px; margin:0 auto; display:grid; gap:20px; }
    header { display:flex; justify-content:space-between; align-items:center; gap:16px; flex-wrap:wrap; }
    .badge { font-size:12px; font-weight:600; padding:4px 10px; border-radius:999px; background:#e4e4e7; color:#27272a; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:16px; }
    .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:20px; box-shadow:0 1px 2px rgba(0,0,0,.04); }
    .card h2 { font-size:14px; color:var(--muted); font-weight:500; }
    .metric { font-size:28px; font-weight:700; margin-top:6px; font-variant-numeric:tabular-nums; }
    .sub { font-size:13px; color:var(--muted); margin-top:4px; }
    .actions { display:flex; gap:10px; flex-wrap:wrap; margin-top:14px; }
    button.btn { border:1px solid var(--line); background:var(--card); color:var(--ink); padding:8px 14px; border-radius:8px; font-size:13px; font-weight:500; cursor:pointer; }
    button.btn.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
    code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; background:#f4f4f5; padding:2px 6px; border-radius:5px; }
    #live-inbox { display:grid; gap:10px; margin-top:12px; }
    .fb-item { border:1px solid var(--line); border-radius:8px; padding:12px; font-size:13px; }
    .fb-meta { font-size:12px; color:var(--muted); margin-top:4px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Shipbox Interactive Demo</h1>
        <p class="sub">Click the floating feedback pill in the bottom-right corner to annotate any card and capture a screenshot + DOM anchors + diagnostics.</p>
      </div>
      <span class="badge">demo-app · local SQLite inbox</span>
    </header>

    <div class="grid">
      <section class="card" data-testid="kpi-mrr">
        <h2>Monthly Recurring Revenue</h2>
        <div class="metric">$42,890</div>
        <p class="sub">+12.4% vs last month</p>
      </section>
      <section class="card" data-testid="kpi-orders">
        <h2>Active Workspaces</h2>
        <div class="metric">1,284</div>
        <p class="sub">98.7% uptime over 30d</p>
      </section>
      <section class="card" data-testid="kpi-latency">
        <h2>P95 Checkout Latency</h2>
        <div class="metric">148 ms</div>
        <p class="sub">Try triggering a sample error below</p>
      </section>
    </div>

    <section class="card">
      <h2>Try Diagnostics &amp; Live Inbox</h2>
      <p class="sub">Shipbox automatically captures recent console errors and failed HTTP requests (redacting secrets) alongside your annotated screenshot.</p>
      <div class="actions">
        <button class="btn primary" id="btn-open-widget">Open Feedback Widget</button>
        <button class="btn" id="btn-trigger-err">Simulate Failed Request + Console Error</button>
        <button class="btn" id="btn-refresh-inbox">Refresh Submitted Feedback</button>
      </div>
      <div id="live-inbox"><p class="sub">No feedback submitted yet. Submit one using the widget and click Refresh.</p></div>
    </section>
  </div>

  <script
    defer
    src="${inboxUrl}/widget.js"
    data-app="demo-app"
    data-key="${ingestKey}"
    data-locale="auto"
    data-mode="pill"
  ></script>
  <script>
    window.addEventListener('DOMContentLoaded', () => {
      window.ShipboxFeedback?.setContext({ user: 'Alex', role: 'Product Manager', group: 'Core Team' });
      document.getElementById('btn-open-widget')?.addEventListener('click', () => {
        window.ShipboxFeedback?.open();
      });
      document.getElementById('btn-trigger-err')?.addEventListener('click', () => {
        console.error('Demo checkout error on /api/checkout?token=demo_secret_token');
        fetch('/api/demo-fail?apikey=sk-demo-redacted').catch(() => {});
      });
      async function refreshInbox() {
        const res = await fetch('/demo-api/feedback');
        const data = await res.json();
        const box = document.getElementById('live-inbox');
        if (!box) return;
        if (!data.items || data.items.length === 0) {
          box.innerHTML = '<p class="sub">No feedback submitted yet. Submit one using the widget and click Refresh.</p>';
          return;
        }
        box.innerHTML = data.items.map(it =>
          '<div class="fb-item"><strong>' + String(it.title || it.messagePreview || it.id).replace(/</g, '&lt;') + '</strong>' +
          '<div class="fb-meta">id=<code>' + it.id + '</code> · status=<code>' + it.status + '</code> · route=<code>' + (it.route || '/') + '</code> · screenshot=' + (it.hasScreenshot ? 'yes' : 'no') + '</div></div>'
        ).join('');
      }
      document.getElementById('btn-refresh-inbox')?.addEventListener('click', refreshInbox);
      setInterval(refreshInbox, 3000);
    });
  </script>
</body>
</html>`;
}

async function main(): Promise<void> {
  await ensureWidgetBuilt();

  const port = Number(process.env.DEMO_PORT || 4199);
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-demo-'));
  const adminToken = `demo_admin_${randomBytes(12).toString('hex')}`;
  const ingestKey = `sbk_demo_${randomBytes(10).toString('hex')}`;

  const inbox = createInboxApp({
    dataDir,
    adminToken,
    widgetBundlePath: WIDGET_BUNDLE,
    initialApps: [
      {
        appId: 'demo-app',
        name: 'Shipbox Demo App',
        ingestKey,
        allowedOrigins: ['http://127.0.0.1:*', 'http://localhost:*'],
      },
    ],
  });

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/' || url.pathname === '/demo') {
        return new Response(buildDemoHtml(url.origin, ingestKey), {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url.pathname === '/api/demo-fail') {
        return Response.json({ ok: false, error: 'Simulated 502 upstream error' }, { status: 502 });
      }
      if (url.pathname === '/demo-api/feedback') {
        const items = inbox.store.listFeedback({ appId: 'demo-app', limit: 20 });
        return Response.json({ ok: true, items });
      }
      return inbox.app.fetch(req);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  console.log('');
  console.log('Shipbox 30-second demo is running:');
  console.log(`  Demo Page:   ${baseUrl}/`);
  console.log(`  Inbox API:   ${baseUrl}/health`);
  console.log(`  App ID:      demo-app`);
  console.log(`  Admin Token: ${adminToken}`);
  console.log('');
  console.log('Try inspecting submitted feedback via CLI in another terminal:');
  console.log(`  SHIPBOX_INBOX_URL=${baseUrl} SHIPBOX_ADMIN_TOKEN=${adminToken} bun run packages/cli/src/main.ts feedback list --app demo-app`);
  console.log('');
  console.log('Press Ctrl+C to stop and clean up temporary data.');

  const shutdown = (): void => {
    server.stop(true);
    inbox.close();
    rmSync(dataDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (import.meta.main) {
  main().catch(err => {
    console.error(`[demo] failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

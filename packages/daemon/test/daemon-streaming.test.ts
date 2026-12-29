import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  AcpWorkerManager, bindDaemonRepo, loadDaemonLocalConfig, resolveDaemonConfigPath,
  listLiveSidecarWorkers, resolveDaemonDbPath, runShipboxDaemon, saveDaemonLocalConfig, triggerWorkOrderAcpWorker, type DaemonEvent,
} from '../src/index';
import { discussWorkOrder } from '../src/investigate';
import { DEFAULT_DISPATCH_POLICY } from '../src/policy';
import { ADMIN_TOKEN, createTestHarness, REAL_PNG_BYTES, runBin, SHIPBOX_BIN } from './helpers';
import { attachment, initGitRepo, makeEvent, makeFeedback, report, silentLogger, TestStore } from './worker-fixture';
import type { FeedbackSummaryItem } from '@shipbox/core';

const harness = createTestHarness();
const stops: Array<() => void> = [];
afterEach(() => {
  while (stops.length > 0) stops.pop()!();
  harness.cleanupAll();
});

function reserveFreePort(): number {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn().catch(() => null);
    if (val !== null) return val;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function startMockCloudServer(items: FeedbackSummaryItem[], sseEvents: DaemonEvent[]) {
  const byId = new Map(items.map(it => [it.id, it]));
  const enc = new TextEncoder();
  const srv = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/v1/admin/events') {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            for (const ev of sseEvents) c.enqueue(enc.encode(`id: ${ev.id}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev)}\n\n`));
            req.signal.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname === '/v1/admin/feedback') {
        const [status, appId] = [url.searchParams.get('status'), url.searchParams.get('appId')];
        return Response.json({ ok: true, items: items.filter(it => (!status || it.status === status) && (!appId || it.appId === appId)) });
      }
      const fbMatch = /^\/v1\/admin\/feedback\/([^/]+)$/.exec(url.pathname);
      if (fbMatch) {
        const found = byId.get(decodeURIComponent(fbMatch[1]!));
        return found ? Response.json({ ok: true, feedback: makeFeedback(found.id, found) }) : Response.json({ ok: false }, { status: 404 });
      }
      if (url.pathname.startsWith('/v1/admin/assets/')) {
        return new Response(REAL_PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return Response.json({ ok: false }, { status: 404 });
    },
  });
  stops.push(() => srv.stop(true));
  return { baseUrl: `http://127.0.0.1:${srv.port}` };
}

function startDaemon(homeDir: string, baseUrl: string) {
  const httpPort = reserveFreePort();
  const apiBase = `http://127.0.0.1:${httpPort}`;
  const ac = new AbortController();
  const daemonPromise = runShipboxDaemon({
    baseUrl, adminToken: ADMIN_TOKEN, homeDir, httpPort,
    triageEngine: 'heuristic', noRex: true, logger: silentLogger, signal: ac.signal,
  });
  return { httpPort, apiBase, ac, daemonPromise };
}

test('the streaming daemon accepts a live event, syncs backlog once and persists its cursor at shutdown', async () => {
  const homeDir = harness.makeTempDir('e2e-stream-home');
  const repoDir = path.join(homeDir, 'src', 'shop-web');
  mkdirSync(repoDir, { recursive: true });
  bindDaemonRepo('shop-web', repoDir, resolveDaemonConfigPath(homeDir));

  const cloudItems: FeedbackSummaryItem[] = [
    makeFeedback('fb_live_1', {
      title: 'Checkout modal clipped', hasScreenshot: true, primaryAssetId: 'ast_live_1',
      messages: [report('m1', 'Check this', {
        evidences: [
          { ...attachment('ast_live_1', 'png', { kind: 'screenshot' }), kind: 'frame' },
          attachment('followup', 'png'), attachment('document', 'pdf'),
        ],
      })],
    }),
    makeFeedback('fb_backlog_1', { title: 'Backlog open bug', route: '/orders' }),
    makeFeedback('fb_waiting_1', { status: 'needs_info', title: 'Awaiting repro steps', route: '/cart' }),
    makeFeedback('fb_closed_1', { status: 'resolved', title: 'Already solved' }),
  ];
  const cloud = startMockCloudServer(cloudItems, [makeEvent(1, { threadId: 'fb_live_1', payload: { messageId: 'm1' } })]);
  const { httpPort, apiBase, ac, daemonPromise } = startDaemon(homeDir, cloud.baseUrl);
  try {
    const health = await waitFor(async () => {
      const r = await fetch(`${apiBase}/api/health`);
      if (!r.ok) return null;
      const j = (await r.json()) as { sseConnected: boolean; cursor: number; lastEventAt: string | null };
      return j.sseConnected && j.cursor === 1 ? j : null;
    });
    expect(health).toMatchObject({ sseConnected: true, cursor: 1 });
    expect(health.lastEventAt).toBeTruthy();

    const inbox = (await (await fetch(`${apiBase}/api/inbox`)).json()) as { ok: boolean; items: Array<Record<string, unknown>> };
    expect(inbox.ok).toBe(true);
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({
      workOrderId: 'wo_fb_live_1', route: '/checkout', author: 'alice',
      hasScreenshot: true, screenshotUrl: `${apiBase}/api/assets/ast_live_1`,
    });

    const response = await fetch(`${apiBase}/api/work-orders/wo_fb_live_1`);
    const detail = await response.json() as { screenshotUrls: Array<{ url: string }> };
    expect(detail.screenshotUrls.map(s => s.url)).toEqual([
      `${apiBase}/api/assets/ast_live_1`, `${apiBase}/api/assets/followup`,
    ]);
    const shotRes = await fetch(detail.screenshotUrls[0]!.url);
    expect(shotRes.status).toBe(200);
    expect(new Uint8Array(await shotRes.arrayBuffer())).toEqual(REAL_PNG_BYTES);

    expect(await (await fetch(`${apiBase}/api/policy?app=shop-web`)).json()).toMatchObject({ ok: true, resolved: { mode: 'notify' } });
    const patchRes = await fetch(`${apiBase}/api/policy?app=shop-web`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ triage: { autoCloseNoise: true, model: 'gemini-2.5-flash' }, perApp: { 'shop-web': { mode: 'notify' } } }),
    });
    expect(patchRes.status).toBe(200);
    const pricingRes = await fetch(`${apiBase}/api/pricing`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: [{
        match: 'sample-model', label: 'Sample Model',
        inputUsdPer1m: 0.3, cacheReadUsdPer1m: 0.006, cacheWriteUsdPer1m: 0, outputUsdPer1m: 1.2,
      }] }),
    });
    expect(pricingRes.status).toBe(200);
    expect((await pricingRes.json() as { pricing: { models: Array<Record<string, unknown>> } }).pricing.models[0]).toMatchObject({
      match: 'sample-model', inputUsdPer1m: 0.3, outputUsdPer1m: 1.2,
    });
    const savedGlobal = JSON.parse(readFileSync(path.join(homeDir, '.config', 'shipbox', 'config.json'), 'utf8')) as {
      models: Array<Record<string, unknown>>;
    };
    expect(savedGlobal.models[0]).toMatchObject({ match: 'sample-model', cacheReadUsdPer1m: 0.006 });
    const badPricing = await fetch(`${apiBase}/api/pricing`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: [{ match: 'broken' }] }),
    });
    expect(badPricing.status).toBe(400);
    const persisted = loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir));
    expect(persisted).toMatchObject({
      repoPaths: { 'shop-web': repoDir }, triage: { autoCloseNoise: true, model: 'gemini-2.5-flash' },
      perApp: { 'shop-web': { mode: 'notify' } },
    });

    const sync = async () => {
      const response = await fetch(`${apiBase}/api/sync-inbox`, { method: 'POST' });
      return response.json();
    };
    expect(await sync()).toEqual({ ok: true, imported: 2, triaged: 0, skipped: 1 });
    expect(await sync()).toEqual({ ok: true, imported: 0, triaged: 0, skipped: 3 });

    const statusCli = await runBin(SHIPBOX_BIN, ['daemon', 'status', '--json'], {
      homeDir, extraEnv: { SHIPBOX_DAEMON_HTTP_PORT: String(httpPort) },
    });
    expect(statusCli.exitCode).toBe(0);
    expect(JSON.parse(statusCli.stdout)).toMatchObject({ httpPort, health: { ok: true, sseConnected: true, cursor: 1 } });
  } finally {
    ac.abort();
  }

  expect(await daemonPromise).toEqual({ eventsSeen: 1, cursor: 1 });
  await expect(fetch(`${apiBase}/api/health`)).rejects.toThrow();

  using store = new TestStore(resolveDaemonDbPath(homeDir));
  expect(store.getCursor()).toBe(1);
  expect(store.getWorkOrder('wo_fb_backlog_1')?.status).toBe('needs_human');
  expect(store.getWorkOrder('wo_fb_waiting_1')?.status).toBe('needs_info');
  expect(store.getWorkOrder('wo_fb_closed_1')).toBeNull();
});

test('a restart waits until the AI has answered the question that a person asked', async () => {
  const homeDir = harness.makeTempDir('e2e-restart-question');
  initGitRepo(path.join(homeDir, 'repo'));
  using store = new TestStore(resolveDaemonDbPath(homeDir));
  const workOrder = store.seed('wo_idea', 'collected', { kind: 'requirement' });
  const { apiBase, ac, daemonPromise } = startDaemon(homeDir, startMockCloudServer([], []).baseUrl);
  const answered = Promise.withResolvers<void>();
  try {
    await waitFor(async () => (await fetch(`${apiBase}/api/health`)).ok || null);
    const asked = discussWorkOrder({
      workOrder, question: '导出要包含停用账号吗？', repoRoot: path.join(homeDir, 'repo'), store, dispatch: DEFAULT_DISPATCH_POLICY,
      investigateFn: async ({ model, index }) => {
        await answered.promise;
        return {
          ok: true, text: '现在不包含。', rawText: '现在不包含。', model, accountSlot: null, costCny: 0, headSha: index!.sha,
          mcpCalls: 0, citations: { total: 0, verified: 0, removed: [] },
        };
      },
    });
    const restart = await fetch(`${apiBase}/api/daemon/restart`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ drain: true }),
    });
    expect(restart.ok).toBe(true);
    expect(await Promise.race([daemonPromise.then(() => 'stopped'), Bun.sleep(1000).then(() => 'waiting')])).toBe('waiting');
    answered.resolve();
    expect((await asked).discussion?.answer).toBe('现在不包含。');
    await daemonPromise;
  } finally {
    answered.resolve();
    ac.abort();
    await daemonPromise;
  }
});

test('restart parks orphaned workers but preserves Rex ownership and deduplicates background retries', async () => {
  const homeDir = harness.makeTempDir('e2e-reconcile-home');
  const repoDir = path.join(homeDir, 'src', 'shop-web');
  mkdirSync(repoDir, { recursive: true });
  bindDaemonRepo('shop-web', repoDir, resolveDaemonConfigPath(homeDir));
  {
    using store = new TestStore(resolveDaemonDbPath(homeDir));
    store.seed('wo_orphan_prog', 'in_progress', { acpSessionId: 'dead' });
    store.seed('wo_orphan_queued', 'queued', { triageRoute: 'auto_acp' });
    store.seed('wo_rex_live', 'in_progress', { sessionRef: 'block:rex-live-1' });
    store.seed('wo_non_acp_queued', 'queued', { triageRoute: 'escalate_rex', track: 'B' });
    store.seed('wo_ready_keep', 'ready_review');
  }
  const cloud = startMockCloudServer([], []);
  const { apiBase, ac, daemonPromise } = startDaemon(homeDir, cloud.baseUrl);
  try {
    await waitFor(async () => ((await fetch(`${apiBase}/api/health`)).ok ? true : null));
    const woRes = (await (await fetch(`${apiBase}/api/work-orders`)).json()) as { items: Array<Record<string, unknown>> };
    const byId = new Map(woRes.items.map(it => [String(it.id), it]));
    const interrupted = { status: 'needs_human', workerError: 'Interrupted by previous daemon shutdown; ready to retry' };
    expect(byId.get('wo_orphan_prog')).toMatchObject(interrupted);
    expect(byId.get('wo_orphan_queued')).toMatchObject(interrupted);
    expect(byId.get('wo_rex_live')).toMatchObject({ status: 'in_progress', sessionRef: 'block:rex-live-1', workerError: null });
    expect(byId.get('wo_non_acp_queued')).toMatchObject({ status: 'queued', workerError: null });
    expect(byId.get('wo_ready_keep')).toMatchObject({ status: 'ready_review' });
  } finally {
    ac.abort();
  }
  await daemonPromise;

  using store = new TestStore(resolveDaemonDbPath(homeDir));
  const gate = Promise.withResolvers<void>();
  const workerManager = new AcpWorkerManager({
    homeDir, logger: silentLogger,
    execCmd: async () => {
      await gate.promise;
      return { exitCode: 1, stdout: '', stderr: 'cancelled' };
    },
  });
  const options = { workOrderId: 'wo_orphan_prog', store, homeDir, logger: silentLogger, workerManager, background: true };
  try {
    const first = await triggerWorkOrderAcpWorker(options);
    expect(first).toMatchObject({ started: true, workOrder: { status: 'queued', workerError: null } });
    expect(store.getWorkOrder('wo_orphan_prog')?.status).toBe('queued');
    expect((await triggerWorkOrderAcpWorker(options)).started).toBe(false);
  } finally {
    gate.resolve();
    await workerManager.dispose();
  }
});

test('opening a legacy database preserves linked orders and survives metadata updates and restart', () => {
  const dbPath = path.join(harness.makeTempDir('migrate-db'), 'daemon.db');
  const rawDb = new Database(dbPath, { create: true });
  rawDb.exec(`
    CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE processed_events (
      event_id INTEGER PRIMARY KEY, event_type TEXT NOT NULL, app_id TEXT NOT NULL,
      thread_id TEXT NOT NULL, outcome TEXT NOT NULL, processed_at TEXT NOT NULL
    );
    CREATE TABLE work_orders (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
      track TEXT NOT NULL, worktree_path TEXT, session_ref TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE work_order_threads (
      work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL, PRIMARY KEY (work_order_id, thread_id)
    );
    INSERT INTO work_orders VALUES (
      'wo_legacy', 'shop-web', 'Old checkout bug', 'in_progress', 'A',
      '/tmp/wt-legacy', 'blk:old', '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z'
    );
    INSERT INTO work_order_threads VALUES ('wo_legacy', 'fb_legacy');
  `);
  rawDb.close();
  {
    using store = new TestStore(dbPath);
    const legacy = store.getWorkOrder('wo_legacy')!;
    expect(legacy).toMatchObject({
      status: 'in_progress', worktreePath: '/tmp/wt-legacy', sessionRef: 'blk:old',
      threadIds: ['fb_legacy'], triageCostCny: null, acpSessionId: null, injectedSkills: [],
    });
    store.seed(legacy.id, 'ready_review', {
      acpSessionId: 'acp-sess-1', accountSlot: 11, triageCostCny: 0.18, injectedSkills: ['fix-root'],
    });
    store.seed(legacy.id, 'needs_human', { accountSlot: null, injectedSkills: [] });
  }
  using reopened = new TestStore(dbPath);
  expect(reopened.findOpenWorkOrderForThread('shop-web', 'fb_legacy')).toMatchObject({
    id: 'wo_legacy', status: 'needs_human', acpSessionId: 'acp-sess-1',
    triageCostCny: 0.18, accountSlot: null, injectedSkills: [],
  });
});

test('a shared daemon enforces live per-app and global limits on detached workers', async () => {
  const homeDir = harness.makeTempDir('e2e-worker-limits');
  const repo = path.join(homeDir, 'repo');
  initGitRepo(repo);
  const gate = path.join(homeDir, 'release');
  saveDaemonLocalConfig({
    repoPaths: { alpha: repo, beta: repo, paused: repo },
    mode: 'acp-triage', triage: { autoRunBugfix: true },
    dispatch: {
      maxConcurrentWorkers: 3, runner: 'command',
      runnerCommand: [
        `cat >/dev/null; gate=${Bun.$.escape(gate)}; id=$(basename "$PWD"); n=0`,
        'while [ ! -f "$gate" ] && [ ! -f "$gate.$id" ] && [ "$n" -lt 200 ]; do sleep .05; n=$((n+1)); done',
        'echo ok',
      ].join('; '),
    },
    perApp: {
      alpha: { dispatch: { maxConcurrentWorkers: 1 } }, beta: { dispatch: { maxConcurrentWorkers: 8 } },
      paused: { triage: { enabled: false } },
    },
  }, resolveDaemonConfigPath(homeDir));
  using store = new TestStore(resolveDaemonDbPath(homeDir));
  store.seed('A1', 'queued', { appId: 'alpha', triageRoute: 'auto_acp' });
  store.seed('held', 'queued', { appId: 'paused', triageRoute: 'auto_acp' });
  for (const id of ['A2', 'A3', 'B1', 'B2']) store.seed(id, 'needs_human', { appId: id[0] === 'A' ? 'alpha' : 'beta' });
  const cloud = startMockCloudServer([], []);
  const { apiBase, ac, daemonPromise } = startDaemon(homeDir, cloud.baseUrl);
  const running = () => [...listLiveSidecarWorkers(homeDir, store).keys()].sort();
  const get = async (route: string) => {
    const response = await fetch(apiBase + route);
    expect(response.ok).toBeTrue();
    return response.json();
  };
  const inbox = async (query = '') => (await get('/api/inbox?bucket=active' + query));
  const waitReason = async (id: string) => (await get('/api/work-orders/' + id)).liveProgress?.queueReason;
  try {
    await waitFor(async () => (await fetch(`${apiBase}/api/health`)).ok ? true : null);
    expect(running()).toEqual(['A1']);
    const post = async (id: string) => {
      const res = await fetch(`${apiBase}/api/work-orders/${id}/run-acp`, { method: 'POST' });
      expect(await res.json()).toMatchObject({ started: true });
    };
    await post('A2');
    await post('A3');
    expect(running()).toEqual(['A1']);
    expect(await waitReason('held')).toBeUndefined();
    expect(await waitReason('A2')).toBe('project_limit');
    expect(await waitReason('A3')).toBe('project_limit');
    await post('B1');
    expect(running()).toEqual(['A1', 'B1']);
    const alpha = await inbox('&app=alpha');
    expect(alpha.counts).toMatchObject({ inProgress: 1, queued: 2 });
    expect(alpha.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ workOrderId: 'A2', liveProgress: expect.objectContaining({ queueReason: 'project_limit' }) }),
      expect.objectContaining({ workOrderId: 'A3', liveProgress: expect.objectContaining({ queueReason: 'project_limit' }) }),
    ]));
    const resize = async (maxConcurrentWorkers: number, appId = 'alpha') => {
      const changed = await fetch(`${apiBase}/api/policy`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ perApp: { [appId]: { dispatch: { maxConcurrentWorkers } } } }),
      });
      expect(changed.ok).toBeTrue();
    };
    await resize(2);
    await waitFor(async () => running().includes('A2') ? true : null);
    await post('B2');
    expect(running()).toEqual(['A1', 'A2', 'B1']);
    expect(await waitReason('A3')).toBe('project_limit');
    expect(await waitReason('B2')).toBe('global_limit');
    await resize(1, 'beta');
    expect(await waitReason('B2')).toBe('project_limit');
    await resize(8, 'beta');
    expect(await inbox()).toMatchObject({
      counts: { inProgress: 3, queued: 2 },
      countsByApp: { beta: { inProgress: 1, queued: 1 }, paused: { needsHuman: 1, queued: 0 } },
    });
    expect(await get('/api/health')).toMatchObject({ counts: { inProgress: 3, queued: 2 } });
    await resize(1);
    expect(running()).toEqual(['A1', 'A2', 'B1']);
    await Bun.write(gate + '.A1', 'go');
    await waitFor(async () => running().includes('B2') ? true : null);
    expect(running()).toEqual(['A2', 'B1', 'B2']);
    expect(await waitReason('B2')).toBeUndefined();
    expect(await waitReason('A3')).toBe('project_limit');
  } finally {
    await Bun.write(gate, 'go');
    try {
      await waitFor(async () => {
        const response = await fetch(`${apiBase}/api/health`);
        const { activeWorkers } = await response.json() as { activeWorkers: string[] };
        return !activeWorkers.length ? true : null;
      });
    } finally {
      ac.abort();
      await daemonPromise;
    }
  }
  expect(store.runs.list('held')).toEqual([]);
  for (const id of ['A1', 'A2', 'A3', 'B1', 'B2']) expect(store.runs.list(id)).toMatchObject([{ status: 'ready_review' }]);
}, 12000);

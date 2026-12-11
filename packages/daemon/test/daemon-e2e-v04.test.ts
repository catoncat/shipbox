import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, saveGlobalConfig, type FeedbackDetailRecord, type FeedbackSummaryItem } from '@shipbox/core';
import {
  AcpWorkerManager, bindDaemonRepo, createDaemonLogger, DaemonStore, loadDaemonLocalConfig, resolveDaemonConfigPath,
  resolveDaemonDbPath, runShipboxDaemon, triggerWorkOrderAcpWorker, type DaemonEvent,
} from '../src/index';
import { ADMIN_TOKEN, createTestHarness, REAL_PNG_BYTES, runBin, SHIPBOX_BIN } from './helpers';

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

const makeSummary = (id: string, overrides: Partial<FeedbackSummaryItem> = {}): FeedbackSummaryItem => ({
  id, appId: 'shop-web', status: 'open', title: `Title ${id}`, route: '/checkout', pageTitle: 'Checkout',
  messagePreview: `Preview ${id}`, author: 'alice', hasScreenshot: false, annotationKind: 'none',
  primaryAssetId: null, createdAt: '2026-12-06T12:00:00Z', updatedAt: '2026-12-06T12:00:00Z', ...overrides,
});

const makeDetail = (s: FeedbackSummaryItem): FeedbackDetailRecord => ({
  ...s, message: `Detailed body for ${s.id}`, viewport: { width: 1280, height: 800, dpr: 2 },
  annotation: null, anchors: [], context: null, diagnostics: { consoleErrors: [], failedRequests: [] },
  screenshotExt: s.hasScreenshot ? 'png' : null, resolutionNote: null, resolvedCommit: null, releaseNoteId: null,
  messages: s.primaryAssetId ? [{
    id: `msg_${s.id}`, role: 'reporter', author: s.author, body: `Body ${s.id}`, quickReplies: [], createdAt: s.createdAt,
    evidences: [{
      id: `ev_${s.id}`, kind: 'frame', route: s.route, pageTitle: s.pageTitle, anchorLabel: '', note: 'Annotated frame',
      viewport: null, annotation: null, anchors: [], diagnostics: null, createdAt: s.createdAt,
      asset: { id: s.primaryAssetId, kind: 'screenshot', ext: 'png', mime: 'image/png', originalName: 'shot.png', sizeBytes: REAL_PNG_BYTES.byteLength, createdAt: s.createdAt },
    }],
  }] : [],
});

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
        return found ? Response.json({ ok: true, feedback: makeDetail(found) }) : Response.json({ ok: false }, { status: 404 });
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

describe('shipboxd v0.4 end-to-end streaming daemon, HTTP control API, and CLI subcommands', () => {
  test('streaming daemon consumes live SSE, exposes /api/health + /api/inbox + /api/policy + /api/sync-inbox, and shuts down cleanly', async () => {
    const homeDir = harness.makeTempDir('e2e-stream-home');
    const repoDir = path.join(homeDir, 'src', 'shop-web');
    mkdirSync(repoDir, { recursive: true });
    bindDaemonRepo('shop-web', repoDir, resolveDaemonConfigPath(homeDir));

    const cloudItems: FeedbackSummaryItem[] = [
      makeSummary('fb_live_1', { title: 'Checkout modal clipped', hasScreenshot: true, primaryAssetId: 'ast_live_1' }),
      makeSummary('fb_backlog_1', { title: 'Backlog open bug', route: '/orders' }),
      makeSummary('fb_waiting_1', { status: 'needs_info', title: 'Awaiting repro steps', route: '/cart' }),
      makeSummary('fb_closed_1', { status: 'resolved', title: 'Already solved' }),
    ];
    const liveEvent: DaemonEvent = {
      id: 1, eventType: 'feedback.created', appId: 'shop-web', threadId: 'fb_live_1',
      payload: { title: 'Checkout modal clipped', route: '/checkout', author: 'alice' },
      createdAt: '2026-12-06T12:00:00Z',
    };
    const cloud = startMockCloudServer(cloudItems, [liveEvent]);
    const httpPort = reserveFreePort();
    const apiBase = `http://127.0.0.1:${httpPort}`;
    const ac = new AbortController();

    const daemonPromise = runShipboxDaemon({
      baseUrl: cloud.baseUrl, adminToken: ADMIN_TOKEN, homeDir, httpPort,
      triageEngine: 'heuristic', noRex: true, logger: createDaemonLogger(() => {}), signal: ac.signal,
    });

    try {
      const health = await waitFor(async () => {
        const r = await fetch(`${apiBase}/api/health`);
        if (!r.ok) return null;
        const j = (await r.json()) as { sseConnected: boolean; cursor: number; version: string; lastEventAt: string | null };
        return j.sseConnected && j.cursor === 1 ? j : null;
      });
      expect(health).toMatchObject({ sseConnected: true, cursor: 1, version: '0.5.0' });
      expect(health.lastEventAt).toBeTruthy();

      const inbox = (await (await fetch(`${apiBase}/api/inbox`)).json()) as { ok: boolean; items: Array<Record<string, unknown>> };
      expect(inbox.ok).toBe(true);
      expect(inbox.items).toHaveLength(1);
      expect(inbox.items[0]).toMatchObject({
        workOrderId: 'wo_fb_live_1', route: '/checkout', author: 'alice',
        hasScreenshot: true, screenshotUrl: `${apiBase}/api/assets/ast_live_1`,
      });

      const detail = (await (await fetch(`${apiBase}/api/work-orders/wo_fb_live_1`)).json()) as { ok: boolean; screenshotUrls: Array<{ url: string }> };
      expect(detail.screenshotUrls[0]?.url).toBe(`${apiBase}/api/assets/ast_live_1`);
      const shotRes = await fetch(detail.screenshotUrls[0]!.url);
      expect(shotRes.status).toBe(200);
      expect(new Uint8Array(await shotRes.arrayBuffer())).toEqual(REAL_PNG_BYTES);

      expect(await (await fetch(`${apiBase}/api/policy?app=shop-web`)).json()).toMatchObject({ ok: true, resolved: { mode: 'notify' } });
      const patchRes = await fetch(`${apiBase}/api/policy?app=shop-web`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ triage: { autoCloseNoise: true, model: 'gemini-2.5-flash' }, perApp: { 'shop-web': { mode: 'notify' } } }),
      });
      expect(patchRes.status).toBe(200);
      const persisted = loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir));
      expect(persisted).toMatchObject({ repoPaths: { 'shop-web': repoDir }, triage: { autoCloseNoise: true, model: 'gemini-2.5-flash' }, perApp: { 'shop-web': { mode: 'notify' } } });

      expect(await (await fetch(`${apiBase}/api/sync-inbox`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).toEqual({ ok: true, imported: 2, triaged: 0, skipped: 1 });
      expect(await (await fetch(`${apiBase}/api/sync-inbox`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).toEqual({ ok: true, imported: 0, triaged: 0, skipped: 3 });

      const statusCli = await runBin(SHIPBOX_BIN, ['daemon', 'status', '--json'], { homeDir, extraEnv: { SHIPBOX_DAEMON_HTTP_PORT: String(httpPort) } });
      expect(statusCli.exitCode).toBe(0);
      expect(JSON.parse(statusCli.stdout)).toMatchObject({ httpPort, health: { ok: true, sseConnected: true, cursor: 1 } });
    } finally {
      ac.abort();
    }

    expect(await daemonPromise).toEqual({ eventsSeen: 1, cursor: 1 });
    await expect(fetch(`${apiBase}/api/health`)).rejects.toThrow();

    const store = new DaemonStore(resolveDaemonDbPath(homeDir));
    try {
      expect(store.getWorkOrder('wo_fb_backlog_1')?.status).toBe('needs_human');
      expect(store.getWorkOrder('wo_fb_waiting_1')?.status).toBe('needs_info');
      expect(store.getWorkOrder('wo_fb_closed_1')).toBeNull();
    } finally { store.close(); }
  });

  test('CLI version, daemon policy, daemon sync --triage, and daemon triage work end-to-end against mock cloud', async () => {
    const homeDir = harness.makeTempDir('e2e-cli-v04');
    const repoDir = harness.makeTempDir('e2e-cli-repo');
    const cloud = startMockCloudServer([
      makeSummary('fb_sync_1', { title: 'Sync bug one', route: '/pay' }),
      makeSummary('fb_sync_2', { status: 'needs_info', title: 'Sync waiting', route: '/cart' }),
      makeSummary('fb_direct_1', { status: 'resolved', title: 'Direct cloud triage' }),
    ], []);
    saveGlobalConfig(
      { ...createDefaultGlobalConfig(), inbox: { url: cloud.baseUrl, adminToken: ADMIN_TOKEN } },
      path.join(homeDir, '.config', 'shipbox', 'config.json'),
    );
    bindDaemonRepo('shop-web', repoDir, resolveDaemonConfigPath(homeDir));

    const ver = await runBin(SHIPBOX_BIN, ['--version'], { homeDir });
    expect([ver.exitCode, ver.stdout.trim()]).toEqual([0, '0.5.0']);

    const polDefault = await runBin(SHIPBOX_BIN, ['daemon', 'policy', '--json'], { homeDir });
    expect(JSON.parse(polDefault.stdout)).toMatchObject({ ok: true, updated: false, resolved: { mode: 'notify', httpPort: 4195 } });

    const polUpdate = await runBin(SHIPBOX_BIN, [
      'daemon', 'policy', '--app', 'shop-web', '--mode', 'notify', '--triage-model', 'gemini-2.5-flash',
      '--worker-model', 'claude-opus-4-6', '--economy-worker-model', 'economy-model', '--auto-bugfix', 'false', '--auto-reply', 'false',
      '--auto-close-noise', 'true', '--include-screenshot', 'false', '--autonomous', 'false', '--auto-append-rex', 'false', '--json',
    ], { homeDir });
    expect(polUpdate.exitCode).toBe(0);
    expect(JSON.parse(polUpdate.stdout)).toMatchObject({
      ok: true, updated: true, appId: 'shop-web',
      resolved: {
        mode: 'notify',
        triage: {
          model: 'gemini-2.5-flash', autoRunBugfix: false, autoReplyNeedsInfo: false,
          autoCloseNoise: true, includeScreenshot: false, autonomousDefault: false, autoAppendRex: false,
        },
        dispatch: { economyWorkerModel: 'economy-model', workerModelByTrack: { A: 'claude-opus-4-6' } },
      },
    });
    expect(existsSync(resolveDaemonConfigPath(homeDir))).toBe(true);
    expect((JSON.parse(readFileSync(resolveDaemonConfigPath(homeDir), 'utf8')) as { repoPaths?: Record<string, string> }).repoPaths?.['shop-web']).toBe(repoDir);

    const offlineEnv = { SHIPBOX_DAEMON_TRIAGE_ENGINE: 'heuristic' };
    const syncRes = await runBin(SHIPBOX_BIN, ['daemon', 'sync', '--triage', '--app', 'shop-web', '--json'], { homeDir, extraEnv: offlineEnv });
    expect([syncRes.exitCode, JSON.parse(syncRes.stdout)]).toEqual([0, { ok: true, imported: 2, triaged: 2, skipped: 0, appId: 'shop-web', autoTriage: true }]);

    const syncAgain = await runBin(SHIPBOX_BIN, ['daemon', 'sync', '--app', 'shop-web', '--json'], { homeDir, extraEnv: offlineEnv });
    expect(JSON.parse(syncAgain.stdout)).toMatchObject({ ok: true, imported: 0, triaged: 0, skipped: 2 });

    const triageDirect = await runBin(SHIPBOX_BIN, ['daemon', 'triage', 'fb_direct_1', '--dry-run', '--json'], { homeDir, extraEnv: offlineEnv });
    expect(triageDirect.exitCode).toBe(0);
    expect(JSON.parse(triageDirect.stdout)).toMatchObject({
      ok: true, dryRun: true, workOrder: { id: 'wo_fb_direct_1', appId: 'shop-web' }, verdict: { route: 'needs_human' },
    });
  });

  test('streaming startup reconciles orphaned in_progress/queued WorkOrders to needs_human and background ACP trigger immediately persists queued', async () => {
    const homeDir = harness.makeTempDir('e2e-reconcile-home');
    const repoDir = path.join(homeDir, 'src', 'shop-web');
    mkdirSync(repoDir, { recursive: true });
    bindDaemonRepo('shop-web', repoDir, resolveDaemonConfigPath(homeDir));

    const seedStore = new DaemonStore(resolveDaemonDbPath(homeDir));
    seedStore.upsertWorkOrder({ id: 'wo_orphan_prog', appId: 'shop-web', title: 'Crashed mid-run', status: 'in_progress', track: 'A', acpSessionId: 'acp_dead_1', threadIds: ['fb_o1'] });
    seedStore.upsertWorkOrder({ id: 'wo_orphan_queued', appId: 'shop-web', title: 'Crashed queued', status: 'queued', track: 'A', triageRoute: 'auto_acp', threadIds: ['fb_o2'] });
    seedStore.upsertWorkOrder({ id: 'wo_rex_live', appId: 'shop-web', title: 'Handed off to Rex', status: 'in_progress', track: 'B', sessionRef: 'block:rex-live-1', threadIds: ['fb_o4'] });
    seedStore.upsertWorkOrder({ id: 'wo_non_acp_queued', appId: 'shop-web', title: 'Rex queued without ACP', status: 'queued', track: 'B', triageRoute: 'escalate_rex', threadIds: ['fb_o5'] });
    seedStore.upsertWorkOrder({ id: 'wo_ready_keep', appId: 'shop-web', title: 'Ready review', status: 'ready_review', track: 'A', threadIds: ['fb_o3'] });
    seedStore.close();

    const cloud = startMockCloudServer([], []);
    const httpPort = reserveFreePort();
    const apiBase = `http://127.0.0.1:${httpPort}`;
    const ac = new AbortController();
    const daemonPromise = runShipboxDaemon({
      baseUrl: cloud.baseUrl, adminToken: ADMIN_TOKEN, homeDir, httpPort,
      triageEngine: 'heuristic', noRex: true, logger: createDaemonLogger(() => {}), signal: ac.signal,
    });
    try {
      await waitFor(async () => ((await fetch(`${apiBase}/api/health`)).ok ? true : null));
      const woRes = (await (await fetch(`${apiBase}/api/work-orders`)).json()) as { items: Array<Record<string, unknown>> };
      const byId = new Map(woRes.items.map(it => [String(it.id), it]));
      expect(byId.get('wo_orphan_prog')).toMatchObject({ status: 'needs_human', workerError: 'Interrupted by previous daemon shutdown; ready to retry' });
      expect(byId.get('wo_orphan_queued')).toMatchObject({ status: 'needs_human', workerError: 'Interrupted by previous daemon shutdown; ready to retry' });
      expect(byId.get('wo_rex_live')).toMatchObject({ status: 'in_progress', sessionRef: 'block:rex-live-1', workerError: null });
      expect(byId.get('wo_non_acp_queued')).toMatchObject({ status: 'queued', workerError: null });
      expect(byId.get('wo_ready_keep')).toMatchObject({ status: 'ready_review' });
    } finally {
      ac.abort();
    }
    await daemonPromise;

    const store = new DaemonStore(resolveDaemonDbPath(homeDir));
    let releaseExec!: () => void;
    const execGate = new Promise<void>(r => { releaseExec = r; });
    const hangMgr = new AcpWorkerManager({
      homeDir,
      execCmd: async () => { await execGate; return { exitCode: 1, stdout: '', stderr: 'cancelled' }; },
      logger: createDaemonLogger(() => {}),
    });
    const first = await triggerWorkOrderAcpWorker({
      workOrderId: 'wo_orphan_prog', store, homeDir, logger: createDaemonLogger(() => {}), workerManager: hangMgr, background: true,
    });
    expect([first.started, first.workOrder.status, first.workOrder.workerError, store.getWorkOrder('wo_orphan_prog')?.status])
      .toEqual([true, 'queued', null, 'queued']);
    const second = await triggerWorkOrderAcpWorker({
      workOrderId: 'wo_orphan_prog', store, homeDir, logger: createDaemonLogger(() => {}), workerManager: hangMgr, background: true,
    });
    expect(second.started).toBe(false);
    releaseExec();
    await hangMgr.dispose();
    store.close();
  });
});

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createDaemonHttpApp, DEFAULT_AVAILABLE_MODELS, startDaemonHttpServer,
  type CloudFeedbackDetailLite, type CloudFeedbackSummaryLite, type DaemonHttpServerDeps, type WorkerLiveProgress,
} from '../src/http-api';
import { DaemonStore } from '../src/store';
import type { AcpTriageVerdict, DaemonLocalConfig, WorkOrderRecord } from '../src/types';
import { createTestHarness, REAL_PNG_BYTES, runBin, SHIPBOX_BIN } from './helpers';

const harness = createTestHarness();
const servers: Array<() => void> = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()!();
  harness.cleanupAll();
});

const sampleVerdict: AcpTriageVerdict = {
  route: 'auto_acp', track: 'A', title: 'Checkout crash', reason: 'Null ref on empty cart',
  recommendedSkills: ['auto-fix', 'unslop'], confidence: 0.92,
};

const jsonReq = async <T = Record<string, unknown>>(
  url: string,
  method = 'GET',
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; data: T }> => {
  const initHeaders: Record<string, string> = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers };
  const res = await fetch(url, body !== undefined
    ? { method, headers: initHeaders, body: typeof body === 'string' ? body : JSON.stringify(body) }
    : { method, ...(Object.keys(initHeaders).length > 0 ? { headers: initHeaders } : {}) });
  return { status: res.status, data: (await res.json()) as T };
};

const makeCloudSummary = (id: string, extra: Partial<CloudFeedbackSummaryLite> = {}): CloudFeedbackSummaryLite => ({
  id, appId: 'shop-web', status: 'open', title: id, route: '/home', author: 'user', messagePreview: 'preview',
  hasScreenshot: false, primaryAssetId: null, createdAt: '2026-12-06T01:00:00Z', updatedAt: '2026-12-06T01:00:00Z', ...extra,
});

function startFixture(overrides: Partial<DaemonHttpServerDeps> = {}) {
  const homeDir = harness.makeTempDir('http-home');
  const skillFile = path.join(homeDir, '.agents', 'skills', 'unslop', 'SKILL.md');
  mkdirSync(path.dirname(skillFile), { recursive: true });
  writeFileSync(skillFile, '---\nname: unslop\ndescription: Trim prose.\n---\n', 'utf8');

  const store = new DaemonStore(':memory:');
  let config: DaemonLocalConfig = {
    mode: 'acp-triage',
    repoPaths: { 'shop-web': '/src/shop-web', 'admin-web': '/src/admin-web' },
    triage: { model: 'gemini-2.5-flash', maxSessionTurns: 25, promptAppend: 'keep concise' },
    dispatch: { workerModelByTrack: { A: 'gemini-3.1-pro', B: 'claude-opus-4-6' }, maxConcurrentWorkers: 2 },
    perApp: {
      'shop-web': { mode: 'acp-triage', triage: { autoRunBugfix: true }, dispatch: { workerModelByTrack: { A: 'shop-a' } } },
      'admin-web': { mode: 'notify' },
    },
  };
  const calls = {
    triage: [] as Array<{ id: string; opts?: { model?: string; force?: boolean } }>,
    runAcp: [] as Array<{ id: string; opts?: { model?: string; skills?: readonly string[] } }>,
    attachRex: [] as Array<{ id: string; opts?: { forceNew?: boolean } }>,
    reply: [] as Array<{ threadId: string; input: { body: string; status?: string; quickReplies?: readonly string[] } }>,
    cloudStatus: [] as Array<{ threadId: string; input: { status?: string; resolutionNote?: string | null; progressNote?: string | null; kind?: string } }>,
    savedConfigs: [] as DaemonLocalConfig[],
  };
  const deps: DaemonHttpServerDeps = {
    store, port: 0, homeDir, version: '0.4.1-test',
    getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now() - 5_000, lastEventAt: '2026-12-06T12:00:00Z' }),
    loadConfig: () => config,
    saveConfig: next => { config = next; calls.savedConfigs.push(next); },
    onTriageWorkOrder: async (id, opts) => {
      calls.triage.push({ id, opts });
      const wo = store.getWorkOrder(id)!;
      const workOrder = store.upsertWorkOrder({
        id: wo.id, appId: wo.appId, title: wo.title, status: 'ready_review', track: wo.track,
        triageRoute: sampleVerdict.route, triageReason: sampleVerdict.reason, triageModel: opts?.model ?? 'gemini-2.5-flash', triageCostCny: 0.14,
      });
      return { workOrder, verdict: sampleVerdict, costCny: 0.14 };
    },
    onRunAcpWorker: async (id, opts) => {
      calls.runAcp.push({ id, opts });
      const wo = store.getWorkOrder(id)!;
      const workOrder = store.upsertWorkOrder({
        id: wo.id, appId: wo.appId, title: wo.title, status: 'in_progress', track: wo.track,
        injectedSkills: opts?.skills ?? wo.injectedSkills, acpSessionId: 'acp-live-1',
      });
      return { started: true, workOrder };
    },
    onAttachRex: async (id, opts) => {
      calls.attachRex.push({ id, opts });
      return { outcome: 'resumed_acp', rexBlockId: 'blk-42', rexWindowId: 'win-7', acpSessionId: 'acp-live-1' };
    },
    replyCloudFeedback: async (threadId, input) => { calls.reply.push({ threadId, input }); return true; },
    updateCloudFeedbackStatus: async (threadId, input) => { calls.cloudStatus.push({ threadId, input }); return true; },
    ...overrides,
  };
  const srv = startDaemonHttpServer(deps);
  servers.push(() => { srv.close(); store.close(); });
  return { srv, store, calls, deps };
}

const seedOrder = (store: DaemonStore, partial: Partial<WorkOrderRecord> & Pick<WorkOrderRecord, 'id' | 'appId' | 'title' | 'status'>) =>
  store.upsertWorkOrder({ track: 'A', ...partial });

describe('shipboxd loopback HTTP Control API', () => {
  test('GET /api/health, GET /api/work-orders, standalone app, and JSON safety guards (400 / 413 / 404)', async () => {
    const { srv, store, deps } = startFixture();
    expect(srv.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    store.setCursor(42);
    const statuses = [
      ['wo_1', 'shop-web', 'needs_human'], ['wo_2', 'shop-web', 'ready_review'], ['wo_3', 'shop-web', 'in_progress'],
      ['wo_4', 'shop-web', 'verifying'], ['wo_5', 'shop-web', 'needs_info'], ['wo_6', 'shop-web', 'queued'],
      ['wo_7', 'shop-web', 'triaging'], ['wo_8', 'admin-web', 'shipped'], ['wo_9', 'admin-web', 'dropped'],
    ] as const;
    for (const [id, appId, status] of statuses) seedOrder(store, { id, appId, title: id, status });

    const health = await jsonReq(`${srv.url}/api/health`);
    expect(health.status).toBe(200);
    expect(health.data).toMatchObject({
      ok: true, service: 'shipboxd', version: '0.4.1-test', port: srv.port,
      sseConnected: true, cursor: 42, lastEventAt: '2026-12-06T12:00:00Z',
      counts: { triaging: 1, needsHuman: 1, readyReview: 1, inProgress: 2, needsInfo: 1, queued: 1, dropped: 1, shipped: 1, totalOpen: 7 },
    });
    expect(health.data.uptimeSec as number).toBeGreaterThanOrEqual(4);

    const woList = await jsonReq<{ ok: boolean; items: WorkOrderRecord[]; cursor: number }>(`${srv.url}/api/work-orders`);
    expect(woList.data).toMatchObject({ ok: true, cursor: 42 });
    expect(woList.data.items).toHaveLength(9);

    const standalone = createDaemonHttpApp({ ...deps, port: 4195 });
    const standaloneHealth = await (await standalone.request('http://127.0.0.1:4195/api/health')).json() as { port: number };
    expect(standaloneHealth.port).toBe(4195);

    expect((await jsonReq(`${srv.url}/api/unknown`)).status).toBe(404);
    expect((await jsonReq(`${srv.url}/api/policy`, 'PATCH', '{not-json')).status).toBe(400);
    expect((await jsonReq(`${srv.url}/api/policy`, 'PATCH', '[]')).status).toBe(400);
    expect((await jsonReq(`${srv.url}/api/policy`, 'PATCH', { pad: 'x'.repeat(270 * 1024) })).status).toBe(413);
  });

  test('GET /api/inbox filters buckets, app, search q, enriches cloud metadata, and degrades offline', async () => {
    let cloudOffline = false;
    const cloudRows: CloudFeedbackSummaryLite[] = [
      makeCloudSummary('fb_1', { title: 'Cart blank', route: '/checkout/cart', author: 'alice', hasScreenshot: true, primaryAssetId: 'ast_1' }),
      makeCloudSummary('fb_2', { status: 'in_progress', title: 'Slow pay', route: '/pay', author: 'bob', hasScreenshot: true }),
    ];
    const { srv, store } = startFixture({
      listCloudFeedback: async () => { if (cloudOffline) throw new Error('ECONNREFUSED'); return cloudRows; },
    });
    seedOrder(store, { id: 'wo_act', appId: 'shop-web', title: 'Cart blank', status: 'needs_human', primaryThreadId: 'fb_1', threadIds: ['fb_1'], triageReason: 'repro screenshot' });
    seedOrder(store, { id: 'wo_rev', appId: 'shop-web', title: 'Ready PR', status: 'ready_review', threadIds: ['fb_r'] });
    seedOrder(store, { id: 'wo_run', appId: 'shop-web', title: 'Slow pay', status: 'in_progress', threadIds: ['fb_2'] });
    seedOrder(store, { id: 'wo_wait', appId: 'admin-web', title: 'Ask user', status: 'needs_info', threadIds: ['fb_w'] });
    seedOrder(store, { id: 'wo_done', appId: 'admin-web', title: 'Old fix', status: 'shipped', threadIds: ['fb_d'] });

    const all = await jsonReq<{ ok: boolean; items: Array<Record<string, unknown>>; apps: string[] }>(`${srv.url}/api/inbox`);
    expect(all.data.ok).toBe(true);
    expect(all.data.apps).toEqual(['admin-web', 'shop-web']);
    expect(all.data.items).toHaveLength(5);

    const act = await jsonReq<{ items: Array<Record<string, unknown>> }>(`${srv.url}/api/inbox?bucket=actionable`);
    expect(act.data.items.map(i => i.workOrderId).sort()).toEqual(['wo_act', 'wo_rev']);
    expect(act.data.items.find(i => i.workOrderId === 'wo_act')).toMatchObject({
      workOrderId: 'wo_act', primaryThreadId: 'fb_1', route: '/checkout/cart', author: 'alice',
      hasScreenshot: true, screenshotUrl: `${srv.url}/api/assets/ast_1`, consoleErrorCount: 0,
    });

    const active = await jsonReq<{ items: Array<Record<string, unknown>> }>(`${srv.url}/api/inbox?bucket=active`);
    expect(active.data.items[0]?.screenshotUrl).toBe(`${srv.url}/api/feedback/fb_2/screenshot`);
    expect((await jsonReq<{ items: unknown[] }>(`${srv.url}/api/inbox?bucket=waiting`)).data.items).toHaveLength(1);
    expect((await jsonReq<{ items: unknown[] }>(`${srv.url}/api/inbox?bucket=archived`)).data.items).toHaveLength(1);

    const searched = await jsonReq<{ items: Array<Record<string, unknown>>; apps: string[] }>(`${srv.url}/api/inbox?app=shop-web&q=ALICE`);
    expect(searched.data.items.map(i => i.workOrderId)).toEqual(['wo_act']);
    expect(searched.data.apps).toEqual(['admin-web', 'shop-web']);

    cloudOffline = true;
    const offline = await jsonReq<{ items: Array<Record<string, unknown>> }>(`${srv.url}/api/inbox?bucket=actionable`);
    expect(offline.status).toBe(200);
    expect(offline.data.items.find(i => i.workOrderId === 'wo_act')).toMatchObject({ route: null, author: null, hasScreenshot: false, screenshotUrl: null });
  });

  test('GET /api/work-orders/:id dedupes screenshotUrls (and fallback) + proxies binary assets & screenshots', async () => {
    const details: Record<string, CloudFeedbackDetailLite> = {
      fb_main: {
        ...makeCloudSummary('fb_main', { title: 'Broken modal', route: '/orders', author: 'chen', hasScreenshot: true, primaryAssetId: 'ast_a' }),
        message: 'Modal clipped on save',
        messages: [
          {
            id: 'm1', role: 'reporter', author: 'chen', body: 'Initial', createdAt: '2026-12-06T01:00:00Z',
            evidences: [
              { kind: 'screenshot', assetId: 'ast_a', route: '/orders', note: 'first shot' },
              { kind: 'screenshot', assetId: 'ast_a', route: '/orders', note: 'duplicate ignored' },
            ],
          },
          {
            id: 'm2', role: 'reporter', author: 'chen', body: 'Second', createdAt: '2026-12-06T01:05:00Z',
            evidences: [{ kind: 'screenshot', assetId: 'ast_b', route: '/orders/2', note: 'second shot' }],
          },
        ],
      },
      fb_dup: { ...makeCloudSummary('fb_dup', { title: 'Same modal', route: '/orders', author: 'lin' }), message: 'Me too' },
      fb_legacy: { ...makeCloudSummary('fb_legacy', { route: '/legacy', hasScreenshot: true }), message: 'Legacy shot' },
    };
    const { srv, store } = startFixture({
      getCloudFeedback: async id => details[id] ?? null,
      fetchCloudAsset: async assetId => (assetId === 'ast_a' ? { bytes: REAL_PNG_BYTES, mime: 'image/png' } : null),
      fetchCloudScreenshot: async tid => (tid === 'fb_legacy' ? { bytes: REAL_PNG_BYTES, mime: 'image/png' } : null),
    });
    seedOrder(store, { id: 'wo_det', appId: 'shop-web', title: 'Broken modal', status: 'needs_human', primaryThreadId: 'fb_main', threadIds: ['fb_main', 'fb_dup'] });
    seedOrder(store, { id: 'wo_leg', appId: 'shop-web', title: 'Legacy', status: 'needs_human', threadIds: ['fb_legacy'] });

    expect((await jsonReq(`${srv.url}/api/work-orders/wo_missing`)).status).toBe(404);
    const detail = await jsonReq<{
      ok: boolean; primaryThread: CloudFeedbackDetailLite; linkedThreads: CloudFeedbackDetailLite[];
      screenshotUrls: Array<{ label: string; url: string; note: string | null; route: string | null }>;
    }>(`${srv.url}/api/work-orders/wo_det`);
    expect(detail.data.ok).toBe(true);
    expect(detail.data.primaryThread.id).toBe('fb_main');
    expect(detail.data.linkedThreads.map(t => t.id)).toEqual(['fb_dup']);
    expect(detail.data.screenshotUrls).toEqual([
      { label: 'screenshot #1', url: `${srv.url}/api/assets/ast_a`, note: 'first shot', route: '/orders' },
      { label: 'screenshot #2', url: `${srv.url}/api/assets/ast_b`, note: 'second shot', route: '/orders/2' },
    ]);
    const legacyDetail = await jsonReq<{ screenshotUrls: Array<{ url: string }> }>(`${srv.url}/api/work-orders/wo_leg`);
    expect(legacyDetail.data.screenshotUrls[0]?.url).toBe(`${srv.url}/api/feedback/fb_legacy/screenshot`);

    const assetRes = await fetch(detail.data.screenshotUrls[0]!.url);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toBe('image/png');
    expect(assetRes.headers.get('cache-control')).toBe('private, max-age=300');
    expect(assetRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await assetRes.arrayBuffer())).toEqual(REAL_PNG_BYTES);

    const shotRes = await fetch(legacyDetail.data.screenshotUrls[0]!.url);
    expect(shotRes.status).toBe(200);
    expect(new Uint8Array(await shotRes.arrayBuffer())).toEqual(REAL_PNG_BYTES);
    expect((await jsonReq(`${srv.url}/api/assets/missing`)).status).toBe(404);
    expect((await jsonReq(`${srv.url}/api/feedback/missing/screenshot`)).status).toBe(404);
  });

  test('POST sync-inbox, triage, run-acp, attach-rex, reply, and status mutations + validation', async () => {
    const cloudFeed = [
      makeCloudSummary('fb_new', { title: 'New bug', route: '/new' }),
      makeCloudSummary('fb_existing', { title: 'Tracked', route: '/old' }),
      makeCloudSummary('fb_closed', { status: 'resolved', title: 'Done' }),
    ];
    const { srv, store, calls } = startFixture({ listCloudFeedback: async () => cloudFeed });
    seedOrder(store, { id: 'wo_act', appId: 'shop-web', title: 'Tracked', status: 'needs_human', primaryThreadId: 'fb_existing', threadIds: ['fb_existing', 'fb_linked'] });
    seedOrder(store, { id: 'wo_unlinked', appId: 'shop-web', title: 'No thread', status: 'needs_human', threadIds: [] });

    expect((await jsonReq(`${srv.url}/api/sync-inbox`, 'POST', { autoTriage: true })).data).toEqual({ ok: true, imported: 1, triaged: 1, skipped: 2 });
    expect(store.getWorkOrder('wo_fb_new')?.status).toBe('ready_review');

    expect((await jsonReq(`${srv.url}/api/work-orders/missing/triage`, 'POST', {})).status).toBe(404);
    expect((await jsonReq(`${srv.url}/api/work-orders/missing/run-acp`, 'POST', {})).status).toBe(404);
    expect((await jsonReq(`${srv.url}/api/work-orders/missing/attach-rex`, 'POST', {})).status).toBe(404);

    const triage = await jsonReq(`${srv.url}/api/work-orders/wo_act/triage`, 'POST', { model: 'gemini-3.1-pro', force: true });
    expect(triage.data).toMatchObject({ ok: true, costCny: 0.14, verdict: sampleVerdict });
    expect(calls.triage.at(-1)).toEqual({ id: 'wo_act', opts: { model: 'gemini-3.1-pro', force: true } });

    const runAcp = await jsonReq(`${srv.url}/api/work-orders/wo_act/run-acp`, 'POST', { model: 'claude-opus-4-6', skills: ['auto-fix', 'unslop'] });
    expect(runAcp.data).toMatchObject({ ok: true, started: true });
    expect(calls.runAcp.at(-1)).toEqual({ id: 'wo_act', opts: { model: 'claude-opus-4-6', skills: ['auto-fix', 'unslop'] } });

    const attach = await jsonReq(`${srv.url}/api/work-orders/wo_act/attach-rex`, 'POST', { forceNew: true });
    expect(attach.data).toEqual({ ok: true, outcome: 'resumed_acp', rexBlockId: 'blk-42', rexWindowId: 'win-7', acpSessionId: 'acp-live-1' });
    expect(calls.attachRex.at(-1)).toEqual({ id: 'wo_act', opts: { forceNew: true } });

    expect((await jsonReq(`${srv.url}/api/work-orders/wo_act/reply`, 'POST', { body: '   ' })).status).toBe(400);
    expect((await jsonReq(`${srv.url}/api/work-orders/wo_unlinked/reply`, 'POST', { body: 'hi' })).status).toBe(400);
    const r1 = await jsonReq<{ ok: boolean; workOrder: WorkOrderRecord }>(`${srv.url}/api/work-orders/wo_act/reply`, 'POST', {
      body: 'Share browser version', status: 'needs_info', quickReplies: ['Chrome', 'Safari'],
    });
    expect(r1.data).toMatchObject({ ok: true, workOrder: { status: 'needs_info' } });
    expect(calls.reply.at(-1)).toEqual({ threadId: 'fb_existing', input: { body: 'Share browser version', status: 'needs_info', quickReplies: ['Chrome', 'Safari'] } });

    const r2 = await jsonReq<{ workOrder: WorkOrderRecord }>(`${srv.url}/api/work-orders/wo_act/reply`, 'POST', { body: 'Not repro', status: 'dropped' });
    expect(r2.data.workOrder.status).toBe('dropped');
    expect(calls.reply.at(-1)?.input.status).toBe('wontfix');
    expect(calls.cloudStatus).toEqual([
      { threadId: 'fb_linked', input: { status: 'wontfix', resolutionNote: 'Not repro' } },
    ]);
    calls.cloudStatus.length = 0;

    expect((await jsonReq(`${srv.url}/api/work-orders/wo_act/status`, 'POST', { status: 'bogus' })).status).toBe(400);
    const st = await jsonReq<{ ok: boolean; workOrder: WorkOrderRecord }>(`${srv.url}/api/work-orders/wo_act/status`, 'POST', {
      status: 'shipped', syncCloudStatus: 'resolved', resolutionNote: 'Shipped in v0.4',
    });
    expect(st.data).toMatchObject({ ok: true, workOrder: { status: 'shipped' } });
    expect(calls.cloudStatus).toEqual([
      { threadId: 'fb_existing', input: { status: 'resolved', resolutionNote: 'Shipped in v0.4' } },
      { threadId: 'fb_linked', input: { status: 'resolved', resolutionNote: 'Shipped in v0.4' } },
    ]);
  });

  test('GET /api/policy and PATCH /api/policy deep-merge config, preserve repoPaths, and clamp bounds', async () => {
    const { srv, calls } = startFixture();
    const getRes = await jsonReq<{
      ok: boolean; availableModels: string[]; availableSkills: Array<{ id: string }>;
      resolved: { appId: string; dispatch: { workerModelByTrack: Record<string, string> } };
    }>(`${srv.url}/api/policy?app=shop-web`);
    expect(getRes.data.ok).toBe(true);
    expect(getRes.data.availableModels).toEqual([...DEFAULT_AVAILABLE_MODELS]);
    expect(getRes.data.availableSkills.map(s => s.id)).toContain('unslop');
    expect(getRes.data.resolved.appId).toBe('shop-web');
    expect(getRes.data.resolved.dispatch.workerModelByTrack.A).toBe('shop-a');

    const patchRes = await jsonReq<{
      ok: boolean; config: DaemonLocalConfig;
      resolved: { httpPort: number; triage: { model: string; maxSessionTurns: number; promptAppend: string; autoCloseNoise: boolean; autoRunBugfix: boolean; autoAppendRex: boolean; autonomousDefault: boolean }; dispatch: { maxConcurrentWorkers: number; workerModelByTrack: Record<string, string> } };
    }>(`${srv.url}/api/policy?app=shop-web`, 'PATCH', {
      httpPort: 80,
      triage: { maxSessionTurns: 999, autoCloseNoise: true, autoAppendRex: false, autonomousDefault: false },
      dispatch: { maxConcurrentWorkers: 99, workerModelByTrack: { C: 'track-c-custom' } },
      perApp: { 'shop-web': { triage: { model: 'gemini-3.1-pro' } } },
      unknownField: 'dropped',
    });
    expect(patchRes.data.ok).toBe(true);
    expect(calls.savedConfigs).toHaveLength(1);
    expect(patchRes.data.config.repoPaths).toEqual({ 'shop-web': '/src/shop-web', 'admin-web': '/src/admin-web' });
    expect(patchRes.data.config.perApp?.['admin-web']).toEqual({ mode: 'notify' });
    expect(patchRes.data.config.perApp?.['shop-web']?.dispatch?.workerModelByTrack).toEqual({ A: 'shop-a' });
    expect(patchRes.data.resolved.httpPort).toBe(1024);
    expect(patchRes.data.resolved.triage).toMatchObject({
      model: 'gemini-3.1-pro', maxSessionTurns: 200, promptAppend: 'keep concise',
      autoCloseNoise: true, autoRunBugfix: true, autoAppendRex: false, autonomousDefault: false,
    });
    expect(patchRes.data.resolved.dispatch.maxConcurrentWorkers).toBe(10);
    expect(patchRes.data.resolved.dispatch.workerModelByTrack).toEqual({ A: 'shop-a', B: 'claude-opus-4-6', C: 'track-c-custom' });
  });

  test('POST /api/backlog/analyze-rex returns 503 when unconfigured and delegates appId when configured', async () => {
    const unconfigured = startFixture();
    expect((await jsonReq(`${unconfigured.srv.url}/api/backlog/analyze-rex`, 'POST', {})).status).toBe(503);

    const seenApps: Array<string | undefined> = [];
    const configured = startFixture({
      onAnalyzeBacklogRex: async opts => {
        seenApps.push(opts?.appId);
        return {
          count: 5, briefPath: '/tmp/backlog-brief-1.md',
          sessionId: 'session:shop', windowId: 'window:9', blockId: 'block:9',
        };
      },
    });
    const r1 = await jsonReq(`${configured.srv.url}/api/backlog/analyze-rex`, 'POST', {});
    expect(r1.status).toBe(200);
    expect(r1.data).toEqual({
      ok: true, count: 5, briefPath: '/tmp/backlog-brief-1.md',
      sessionId: 'session:shop', windowId: 'window:9', blockId: 'block:9',
    });
    const r2 = await jsonReq(`${configured.srv.url}/api/backlog/analyze-rex`, 'POST', { appId: 'shop-web' });
    expect(r2.status).toBe(200);
    expect(seenApps).toEqual([undefined, 'shop-web']);
  });

  test('P0-1 loopback mutation guard blocks cross-origin CSRF, non-JSON mutation bodies, and HTTP shipCommand override', async () => {
    const shipCalls: Array<{ id: string; opts?: Record<string, unknown> }> = [];
    const { srv, store, deps } = startFixture({
      onShipWorkOrder: async (id, opts) => {
        shipCalls.push({ id, opts: opts as Record<string, unknown> | undefined });
        const wo = store.upsertWorkOrder({ id, appId: 'shop-web', title: 'Ship me', status: 'shipped', track: 'A' });
        return {
          ok: true, code: 'shipped', message: 'Shipped', workOrder: wo, merged: true, deployed: true,
          deployCommand: 'bun run deploy', worktreeCleaned: true, mainBranch: 'main', outputTail: null,
        };
      },
    });
    seedOrder(store, { id: 'wo_ship', appId: 'shop-web', title: 'Ship me', status: 'ready_review', worktreePath: '/tmp/wt-ship' });

    const rceAttempt = await fetch(`${srv.url}/api/work-orders/wo_ship/ship`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ shipCommand: 'touch /tmp/pwned' }),
    });
    expect(rceAttempt.status).toBe(403);
    expect(await rceAttempt.json()).toMatchObject({ ok: false, code: 'forbidden_origin' });

    for (const badOrigin of ['https://evil.example', 'null', 'https://127.0.0.1:4195', 'http://127.0.0.1.evil.example', 'not-a-url']) {
      const res = await fetch(`${srv.url}/api/work-orders/wo_ship/ship`, {
        method: 'POST',
        headers: { Origin: badOrigin, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, code: 'forbidden_origin' });
    }

    for (const badSite of ['cross-site', 'same-site', '']) {
      const res = await fetch(`${srv.url}/api/work-orders/wo_ship/ship`, {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': badSite, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, code: 'forbidden_origin' });
    }

    for (const method of ['PATCH', 'PUT', 'DELETE'] as const) {
      const res = await fetch(`${srv.url}/api/policy`, {
        method,
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, code: 'forbidden_origin' });
    }

    const plainTextRes = await fetch(`${srv.url}/api/work-orders/wo_ship/ship`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(plainTextRes.status).toBe(415);
    expect(await plainTextRes.json()).toMatchObject({ ok: false, code: 'unsupported_media_type' });

    const standalone = createDaemonHttpApp({ ...deps, port: 4195 });
    const chunkedNoCt = await standalone.request(new Request('http://127.0.0.1:4195/api/work-orders/wo_ship/ship', {
      method: 'POST',
      body: JSON.stringify({ dryRun: true }),
    }));
    expect(chunkedNoCt.status).toBe(415);
    expect(await chunkedNoCt.json()).toMatchObject({ ok: false, code: 'unsupported_media_type' });

    for (const forbiddenBody of [{ shipCommand: 'id' }, { shipCommand: '' }, { shipCommand: null }]) {
      const res = await jsonReq(`${srv.url}/api/work-orders/wo_ship/ship`, 'POST', forbiddenBody);
      expect(res.status).toBe(400);
      expect(res.data).toMatchObject({ ok: false, code: 'ship_command_forbidden' });
    }
    expect(shipCalls).toHaveLength(0);

    expect((await fetch(`${srv.url}/api/health`, { headers: { Origin: 'https://evil.example' } })).status).toBe(200);
    expect((await fetch(`${srv.url}/api/sync-inbox`, { method: 'POST' })).status).toBe(200);

    for (const okOrigin of ['http://127.0.0.1:4195', 'http://localhost:3000', 'http://[::1]:4195']) {
      const res = await fetch(`${srv.url}/api/sync-inbox`, {
        method: 'POST',
        headers: { Origin: okOrigin, 'Sec-Fetch-Site': 'none', 'Content-Type': 'application/json; charset=utf-8' },
        body: '{}',
      });
      expect(res.status).toBe(200);
    }

    const validShip = await jsonReq(`${srv.url}/api/work-orders/wo_ship/ship`, 'POST', {
      dryRun: true, commitDirty: false, resolutionNote: 'Verified release',
    }, { Origin: 'http://127.0.0.1:4195', 'Sec-Fetch-Site': 'same-origin' });
    expect(validShip.status).toBe(200);
    expect(shipCalls).toHaveLength(1);
    expect(shipCalls[0]).toEqual({ id: 'wo_ship', opts: { dryRun: true, commitDirty: false, resolutionNote: 'Verified release' } });
    expect('shipCommand' in (shipCalls[0]!.opts ?? {})).toBe(false);
  });

  test('exposes liveProgress on /api/inbox, /api/work-orders, and /api/work-orders/:id and supports POST /cancel + CLI cancel', async () => {
    const live: WorkerLiveProgress = {
      workOrderId: 'wo_run', phase: 'running', startedAt: '2026-12-07T04:00:00Z', updatedAt: '2026-12-07T04:01:24Z',
      elapsedSec: 84, accountSlot: 3, model: 'gemini-3.1-pro', lastActivity: 'Running bun test packages/cli/test/',
    };
    const cancelledIds: string[] = [];
    const unconfigured = startFixture();
    seedOrder(unconfigured.store, { id: 'wo_u', appId: 'shop-web', title: 'Unconfigured', status: 'in_progress' });
    expect((await jsonReq(`${unconfigured.srv.url}/api/work-orders/wo_u/cancel`, 'POST', {})).status).toBe(503);

    const { srv, store } = startFixture({
      getWorkerProgress: id => (id === 'wo_run' ? live : null),
      onCancelAcpWorker: async id => {
        cancelledIds.push(id);
        const wo = store.upsertWorkOrder({ id, appId: 'shop-web', title: 'Running worker', status: 'needs_human', track: 'A', workerError: 'Cancelled by user' });
        return { cancelled: true, workOrder: wo, message: 'Cancelled active ACP worker' };
      },
    });
    seedOrder(store, { id: 'wo_run', appId: 'shop-web', title: 'Running worker', status: 'in_progress' });
    seedOrder(store, { id: 'wo_idle', appId: 'shop-web', title: 'Idle item', status: 'needs_human' });

    const inbox = await jsonReq<{ items: Array<Record<string, unknown>> }>(`${srv.url}/api/inbox`);
    expect(inbox.data.items.find(i => i.workOrderId === 'wo_run')?.liveProgress).toEqual(live);
    expect(inbox.data.items.find(i => i.workOrderId === 'wo_idle')?.liveProgress).toBeNull();

    const list = await jsonReq<{ items: Array<Record<string, unknown>> }>(`${srv.url}/api/work-orders`);
    expect(list.data.items.find(i => i.id === 'wo_run')?.liveProgress).toEqual(live);
    expect(list.data.items.find(i => i.id === 'wo_idle')?.liveProgress).toBeNull();

    const detail = await jsonReq<{ workOrder: Record<string, unknown>; liveProgress: WorkerLiveProgress | null }>(`${srv.url}/api/work-orders/wo_run`);
    expect(detail.data.liveProgress).toEqual(live);
    expect(detail.data.workOrder.liveProgress).toEqual(live);

    const fallbackList = startFixture({ listWorkerProgress: () => ({ wo_run: live }) });
    seedOrder(fallbackList.store, { id: 'wo_run', appId: 'shop-web', title: 'Fallback list', status: 'in_progress' });
    expect((await jsonReq<{ liveProgress: WorkerLiveProgress | null }>(`${fallbackList.srv.url}/api/work-orders/wo_run`)).data.liveProgress).toEqual(live);

    expect((await jsonReq(`${srv.url}/api/work-orders/missing/cancel`, 'POST', {})).status).toBe(404);
    const emptyBodyCancel = await fetch(`${srv.url}/api/work-orders/wo_run/cancel`, { method: 'POST' });
    expect(emptyBodyCancel.status).toBe(200);
    expect(await emptyBodyCancel.json()).toMatchObject({ ok: true, cancelled: true, message: 'Cancelled active ACP worker', workOrder: { id: 'wo_run', status: 'needs_human' } });
    expect(cancelledIds).toEqual(['wo_run']);

    const cliHome = harness.makeTempDir('cli-cancel-home');
    const cliCancel = await runBin(SHIPBOX_BIN, ['daemon', 'cancel', 'wo_run', '--json'], {
      homeDir: cliHome, extraEnv: { SHIPBOX_DAEMON_HTTP_PORT: String(srv.port) },
    });
    expect(cliCancel.exitCode).toBe(0);
    expect(JSON.parse(cliCancel.stdout)).toMatchObject({ ok: true, cancelled: true, workOrder: { id: 'wo_run', status: 'needs_human' } });
    expect(cancelledIds).toEqual(['wo_run', 'wo_run']);
  });

  test('POST /api/work-orders/:id/reply cleans worktree and syncs secondary threads when closing to shipped or dropped', async () => {
    const closedIds: string[] = [];
    const synced: Array<{ threadId: string; status?: string; resolutionNote?: string | null }> = [];
    const { srv, store } = startFixture({
      onWorkOrderClosed: async wo => {
        closedIds.push(wo.id);
        return store.upsertWorkOrder({ id: wo.id, appId: wo.appId, title: wo.title, status: wo.status, track: wo.track, worktreePath: null });
      },
      updateCloudFeedbackStatus: async (threadId, input) => {
        if (threadId === 'fb_sec_fail') throw new Error('cloud timeout');
        synced.push({ threadId, status: input.status, resolutionNote: input.resolutionNote });
        return true;
      },
    });
    seedOrder(store, {
      id: 'wo_multi', appId: 'shop-web', title: 'Cluster bug', status: 'ready_review',
      worktreePath: '/tmp/wt-multi', primaryThreadId: 'fb_main', threadIds: ['fb_main', 'fb_sec_fail', 'fb_sec_ok'],
    });

    const nonClose = await jsonReq<{ workOrder: WorkOrderRecord }>(`${srv.url}/api/work-orders/wo_multi/reply`, 'POST', {
      body: 'Need logs', status: 'needs_info',
    });
    expect(nonClose.status).toBe(200);
    expect(closedIds).toEqual([]);
    expect(synced).toEqual([]);
    expect(nonClose.data.workOrder.worktreePath).toBe('/tmp/wt-multi');

    const closeRes = await jsonReq<{ workOrder: WorkOrderRecord }>(`${srv.url}/api/work-orders/wo_multi/reply`, 'POST', {
      body: 'Fixed in release v0.5', status: 'resolved',
    });
    expect(closeRes.status).toBe(200);
    expect(closeRes.data.workOrder.status).toBe('shipped');
    expect(closeRes.data.workOrder.worktreePath).toBeNull();
    expect(closedIds).toEqual(['wo_multi']);
    expect(synced).toEqual([{ threadId: 'fb_sec_ok', status: 'resolved', resolutionNote: 'Fixed in release v0.5' }]);
  });
});

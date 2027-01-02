import { afterEach, expect, spyOn, test } from 'bun:test';
import { statSync } from 'node:fs';
import { adminToken, appId, openInbox, origin } from '../../server/test/helpers';
import type { CloudFeedbackSummaryLite, WorkerLiveProgress } from '../src/http-api';
import { createInboxAdminClient } from '../src/inbox-client';
import { toCloudFeedbackDetailLite } from '../src/reconciler';
import { formatLiveNotes } from '../src/operator-notes';
import type { DaemonLocalConfig } from '../src/types';
import { createTestHarness, REAL_PNG_BYTES, runBin, SHIPBOX_BIN } from './helpers';
import { controlApi, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

const makeCloudSummary = (id: string, extra: Partial<CloudFeedbackSummaryLite> = {}): CloudFeedbackSummaryLite => ({
  id, appId: 'shop-web', status: 'open', title: id, route: '/home', author: 'user', messagePreview: 'preview',
  hasScreenshot: false, primaryAssetId: null, createdAt: '2026-12-06T01:00:00Z', updatedAt: '2026-12-06T01:00:00Z', ...extra,
});

test('loopback rejects foreign mutations, invalid bodies and command overrides before invoking ship', async () => {
  using store = new TestStore();
  const order = store.seed('release', 'ready_review');
  const calls: unknown[] = [];
  using api = controlApi(store, {
    onShipWorkOrder: async (id, options) => {
      calls.push({ id, options });
      return {
        ok: true, code: 'shipped', message: 'Shipped', workOrder: order, merged: true, deployed: true,
        deployCommand: 'bun run deploy', worktreeCleaned: true, mainBranch: 'main', outputTail: null,
      };
    },
  });
  const ship = 'work-orders/release/ship';
  const forbidden = { status: 403, data: { code: 'forbidden_origin' } };
  for (const Origin of ['null', 'https://evil.example', 'http://127.0.0.1.evil.example', 'https://127.0.0.1']) {
    expect(await api.request(ship, 'POST', {}, { Origin })).toMatchObject(forbidden);
  }
  for (const site of ['same-site', 'cross-site', '']) {
    expect(await api.request(ship, 'POST', {}, { 'Sec-Fetch-Site': site })).toMatchObject(forbidden);
  }
  expect(await api.request('policy', 'PATCH', {}, { Origin: 'https://evil.example' })).toMatchObject(forbidden);
  expect((await api.request(ship, 'POST', {}, { 'Content-Type': 'text/plain' })).status).toBe(415);
  expect((await api.post(ship, '{')).status).toBe(400);
  expect((await api.post(ship, [])).status).toBe(400);
  expect((await api.post(ship, { pad: 'x'.repeat(270 * 1024) })).status).toBe(413);
  for (const shipCommand of ['id', '', null]) {
    expect(await api.post(ship, { shipCommand })).toMatchObject({ status: 400, data: { code: 'ship_command_forbidden' } });
  }
  expect(calls).toEqual([]);
  const options = { dryRun: true, commitDirty: false, verifyOnly: true, resolutionNote: 'Verified release' };
  const allowed = await api.request(ship, 'POST', options, { Origin: api.url, 'Sec-Fetch-Site': 'same-origin' });
  expect(allowed.status).toBe(200);
  expect(calls).toEqual([{ id: order.id, options }]);
});

test('only a listed Tailscale login may use the console from another device, and never to change commands', async () => {
  using store = new TestStore();
  store.seed('wo', 'needs_human');
  let config: DaemonLocalConfig = {};
  using api = controlApi(store, { homeDir: harness.makeTempDir('remote'), loadConfig: () => config, saveConfig: next => { config = next; } });
  const Host = 'mac.example.ts.net:8447';
  const owner = { Host, 'Tailscale-User-Login': 'owner@example.com', 'X-Forwarded-For': '100.64.0.1' };
  const here = { ...owner, Origin: `https://${Host}`, 'Sec-Fetch-Site': 'same-origin' };
  const read = async (headers: Record<string, string>, path = '/api/inbox') => (await fetch(api.url + path, { headers })).status;
  expect(await read(owner)).toBe(403);

  config = { remoteUsers: ['Owner@example.com'], dispatch: { shipCommand: 'release' }, sourceArchives: { shop: ['/old'] } };
  for (const path of ['/api/inbox', '/console/']) {
    expect(await read(owner, path)).toBe(200);
    expect(await read({ ...owner, 'Tailscale-User-Login': 'other@example.com' }, path)).toBe(403);
    // Tagged devices and public visitors arrive without a login.
    expect(await read({ Host }, path)).toBe(403);
    expect(await read({ 'X-Forwarded-For': '100.64.0.2' }, path)).toBe(403);
  }

  const packed = await fetch(api.url + '/api/policy', { headers: { ...owner, 'Accept-Encoding': 'gzip' } });
  expect(packed.headers.get('content-encoding')).toBe('gzip');
  const view = await packed.json();
  expect(view).toMatchObject({ ok: true });
  expect(JSON.stringify(view)).not.toContain('sourceArchives');

  const patch = (body: object, headers: Record<string, string> = here) => api.request('policy', 'PATCH', body, headers);
  const workers = { dispatch: { maxConcurrentWorkers: 2 } };
  expect((await patch(workers, owner)).status).toBe(403);
  expect((await patch(workers, { ...here, Origin: 'https://evil.example' })).status).toBe(403);
  expect((await patch(workers, { ...here, 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
  const updated = await patch(workers);
  expect(updated.status).toBe(200);
  expect(JSON.stringify(updated.data)).not.toContain('sourceArchives');
  expect(config.sourceArchives).toEqual({ shop: ['/old'] });
  const saved = config;
  expect(saved).toMatchObject({ remoteUsers: ['Owner@example.com'], dispatch: { shipCommand: 'release', maxConcurrentWorkers: 2 } });
  for (const body of [
    ...['shipCommand', 'verifyCommand', 'bootstrapCommand', 'deploymentCheckCommand', 'runnerCommand'].flatMap(name => [
      { dispatch: { [name]: 'id' } }, { perApp: { shop: { dispatch: { [name]: null } } } },
    ]),
    { hooksModule: '/tmp/x.ts' }, { policyModule: '/tmp/x.ts' }, { perApp: { shop: { hooksModule: '/tmp/x.ts' } } },
    { sourceArchives: { shop: ['/tmp'] } },
    { repoPaths: { shop: '/tmp' } }, { selfHeal: { shipboxRepoPath: '/tmp' } }, { httpPort: 5000 }, { remoteUsers: ['other@example.com'] }, { remoteDevices: ['100.64.0.9'] }, { consoleFeedback: true },
  ]) {
    expect([body, await patch(body)]).toMatchObject([body, { status: 403, data: { code: 'local_only_setting' } }]);
  }
  expect(config).toBe(saved);

  config = { ...saved, remoteDevices: ['100.64.0.1', 'fd7a:115c:a1e0::1'] };
  expect(await read(owner)).toBe(200);
  expect(await read({ ...owner, 'X-Forwarded-For': 'fd7a:115c:a1e0::1' })).toBe(200);
  expect(await read({ ...owner, 'X-Forwarded-For': '100.64.0.10' })).toBe(403);
  expect(await read({ Host, 'Tailscale-User-Login': 'owner@example.com' })).toBe(403);
  expect(await read({ ...owner, 'Tailscale-User-Login': 'other@example.com' })).toBe(403);
  expect((await patch(workers, { ...here, 'X-Forwarded-For': '100.64.0.10' })).status).toBe(403);
  expect(await read({})).toBe(200);
});

test('policy updates preserve per-app overrides and clamp worker limits', async () => {
  using store = new TestStore();
  let config: DaemonLocalConfig = {
    repoPaths: { shop: '/src/shop' },
    dispatch: { workerModelByTrack: { A: 'base', B: 'shared' } },
    perApp: { shop: { dispatch: { workerModelByTrack: { A: 'custom' } } }, admin: { mode: 'notify' } },
  };
  using api = controlApi(store, {
    homeDir: harness.makeTempDir('policy'),
    loadConfig: () => config,
    saveConfig: next => { config = next; },
  });
  const patch = await api.request('policy?app=shop', 'PATCH', {
    httpPort: 80, dispatch: { maxConcurrentWorkers: 99, workerModelByTrack: { C: 'new' } },
    perApp: { shop: { triage: { maxSessionTurns: 999 } } }, unknownField: true,
  });
  expect(patch.status).toBe(200);
  expect(config.repoPaths).toEqual({ shop: '/src/shop' });
  expect(config.perApp?.admin).toEqual({ mode: 'notify' });
  expect(config).not.toHaveProperty('unknownField');
  expect((await api.get('policy?app=shop')).data.resolved).toMatchObject({
    httpPort: 1024, triage: { maxSessionTurns: 200 },
    dispatch: { maxConcurrentWorkers: 10, workerModelByTrack: { A: 'custom', B: 'shared', C: 'new' } },
  });
  const cleared = await api.request('policy', 'PATCH', { dispatch: { workerModelByTrack: { A: '' } } });
  expect(cleared.data.resolved).toMatchObject({ dispatch: { workerModelByTrack: { A: '', B: 'shared', C: 'new' } } });
});

test('only unconfirmed assistant-only work leaves the actionable inbox, with its costs and history intact', async () => {
  using store = new TestStore();
  store.seed('legacy', 'ready_review', { threadIds: ['bot'], workerCostCny: 4.25 });
  store.seed('mixed', 'needs_human', { threadIds: ['external', 'staff'] });
  store.seed('verified', 'needs_human', { threadIds: ['confirmed'] });
  const bot = makeCloudSummary('bot', { source: 'agent' });
  using api = controlApi(store, {
    listCloudFeedback: async filter => filter?.source === 'observations' ? [bot] : [
      bot, makeCloudSummary('external', { source: 'external' }), makeCloudSummary('staff', { source: 'delegated' }),
      makeCloudSummary('confirmed', { source: 'agent', confirmedAt: '2026-12-07T00:00:00Z' }),
    ],
  });
  const inbox = (await api.get('inbox?bucket=actionable')).data;
  expect(inbox.items).toHaveLength(2);
  expect(inbox.items).toEqual(expect.arrayContaining(['mixed', 'verified'].map(workOrderId => expect.objectContaining({ workOrderId }))));
  expect(inbox.counts).toMatchObject({ readyReview: 0, needsHuman: 2 });
  expect(inbox.overview).toMatchObject({ totalCostCny: 4.25 });
  expect((await api.get('observations')).data.items).toMatchObject([{ id: 'bot', workOrderId: 'legacy' }]);
  expect(store.getWorkOrder('legacy')?.status).toBe('ready_review');
});

test('health counts live queued workers, manual orders and pending decisions by app', async () => {
  using store = new TestStore();
  const at = store.seed('live', 'queued').createdAt;
  store.seed('manual', 'queued', { manualControl: true });
  store.seed('decision', 'collected', { nextStep: { kind: 'owner', issue: 'Choose', since: at, messageId: '' } });
  store.seed('failed', 'needs_human', { appId: 'admin', workerError: 'failed' });
  store.seed('done', 'shipped', { appId: 'admin' });
  const running = (workOrderId: string): WorkerLiveProgress => ({
    workOrderId, phase: 'running', startedAt: at, updatedAt: at, elapsedSec: 0, accountSlot: null, model: null, lastActivity: null,
  });
  using api = controlApi(store, { listWorkerProgress: () => ({ live: running('live'), manual: running('manual') }) });
  expect((await api.get('health')).data).toMatchObject({
    apps: ['admin', 'shop-web'],
    counts: { totalOpen: 3, needsHuman: 2, decisions: 1, technical: 1, shipped: 1 },
    countsByApp: {
      'shop-web': { inProgress: 1, queued: 1, collected: 1, decisions: 1, totalOpen: 2 },
      admin: { technical: 1, shipped: 1, totalOpen: 1 },
    },
  });
});

test('inbox and detail preserve local progress offline and CLI cancellation reaches the same worker', async () => {
  using store = new TestStore();
  store.seed('wo_run', 'in_progress', { threadIds: ['fb'], accountSlot: 3, workerModel: 'gemini-3.1-pro' });
  store.seed('other', 'needs_human', { appId: 'admin' });
  const live: WorkerLiveProgress = {
    workOrderId: 'wo_run', phase: 'running', startedAt: '2026-12-07T04:00:00Z', updatedAt: '2026-12-07T04:01:24Z',
    elapsedSec: 84, accountSlot: 3, model: 'gemini-3.1-pro', lastActivity: 'Running bun test packages/cli/test/',
  };

  const cloud = makeCloudSummary('fb', {
    status: 'in_progress', hasScreenshot: true, primaryAssetId: 'shot', progressNote: '  feat/checkout  ',
  });
  let offline = false;
  using api = controlApi(store, {
    getWorkerProgress: id => id === live.workOrderId ? live : null,
    listCloudFeedback: async () => {
      if (offline) throw new Error('offline');
      return [cloud];
    },
    getCloudFeedback: async () => {
      if (offline) throw new Error('offline');
      return { ...cloud, message: 'Broken cart' };
    },
    fetchCloudAsset: async id => id === 'shot' ? { bytes: REAL_PNG_BYTES, mime: 'image/png' } : null,
    onCancelAcpWorker: async id => ({ cancelled: true, workOrder: store.seed(id, 'needs_human') }),
  });
  const provenance = { accountSlot: 3, workerModel: live.model, cloudStatus: 'in_progress', cloudProgressNote: 'feat/checkout' };
  const inbox = await api.get('inbox?app=shop-web&bucket=active&q=checkout');
  expect(inbox.data.items).toEqual([expect.objectContaining({ ...provenance, liveProgress: live })]);
  const detail = await api.get('work-orders/wo_run');
  expect(detail.data.workOrder).toMatchObject(provenance);
  const url = api.url + '/api/assets/shot';
  expect(detail.data.screenshotUrls).toMatchObject([{ url }]);
  const asset = await fetch(url);
  expect(asset.headers.get('x-content-type-options')).toBe('nosniff');
  expect(new Uint8Array(await asset.arrayBuffer())).toEqual(REAL_PNG_BYTES);

  offline = true;
  expect((await api.get('inbox?bucket=active')).data.items).toMatchObject([{ liveProgress: live, cloudStatus: null }]);
  expect((await api.get('work-orders/wo_run')).data.workOrder).toMatchObject({
    cloudStatus: null, cloudProgressNote: null, liveProgress: live,
  });
  const cancel = await runBin(SHIPBOX_BIN, ['daemon', 'cancel', 'wo_run', '--json'], {
    homeDir: harness.makeTempDir('cancel'), extraEnv: { SHIPBOX_DAEMON_HTTP_PORT: String(api.port) },
  });
  expect(cancel.exitCode).toBe(0);
  expect(JSON.parse(cancel.stdout)).toMatchObject({ cancelled: true, workOrder: { id: 'wo_run', status: 'needs_human' } });
  expect(store.getWorkOrder('other')?.status).toBe('needs_human');
});

test('a slow or failed cloud read never holds back an inbox that was already read', async () => {
  using store = new TestStore();
  store.seed('wo', 'needs_human', { threadIds: ['fb'] });
  let now = Date.now();
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  try {
    let read = async () => [makeCloudSummary('fb', { topic: 'first' })];
    using api = controlApi(store, { listCloudFeedback: () => read() });
    const items = async () => (await api.get('inbox')).data.items;
    expect(await items()).toMatchObject([{ topic: 'first' }]);

    const slow = Promise.withResolvers<ReturnType<typeof makeCloudSummary>[]>();
    read = () => slow.promise;
    now += 60_000;
    store.seed('wo', 'in_progress', { threadIds: ['fb'] });
    expect(await items()).toMatchObject([{ topic: 'first', status: 'in_progress' }]);
    slow.resolve([makeCloudSummary('fb', { topic: 'second' })]);
    await Bun.sleep(0);
    expect(await items()).toMatchObject([{ topic: 'second' }]);

    read = async () => { throw new Error('offline'); };
    now += 60_000;
    expect(await items()).toMatchObject([{ topic: 'second' }]);
    await Bun.sleep(0);
    expect(await items()).toMatchObject([{ topic: 'second' }]);
  } finally { clock.mockRestore(); }
});

test('sync triages only new work and forwards the chosen runner and handoff options', async () => {
  using store = new TestStore();
  store.seed('old', 'needs_human', { threadIds: ['existing'] });
  const calls: unknown[] = [];
  using api = controlApi(store, {
    listCloudFeedback: async () => [makeCloudSummary('fresh'), makeCloudSummary('existing'), makeCloudSummary('closed', { status: 'resolved' })],
    onTriageWorkOrder: async (id, opts) => {
      calls.push({ id, opts });
      const verdict = { route: 'auto_acp', track: 'A', title: 'Crash', reason: 'Reproduced' } as const;
      return { workOrder: store.seed(id, 'ready_review'), verdict, costCny: 0.14 };
    },
    onRunAcpWorker: async (id, opts) => {
      calls.push({ id, opts });
      return { started: true, workOrder: store.seed(id, 'in_progress') };
    },
    onAttachRex: async (id, opts) => {
      calls.push({ id, opts });
      return { outcome: 'resumed_acp', rexBlockId: 'blk', rexWindowId: 'win', acpSessionId: 'sess' };
    },
  });
  expect((await api.post('sync-inbox', { autoTriage: true })).data).toMatchObject({ imported: 1, triaged: 1, skipped: 2 });
  expect(calls).toMatchObject([{ id: 'wo_fresh' }]);
  const triage = { model: 'gemini-3.1-pro', force: true };
  const worker = { model: 'claude-opus-4-6', skills: ['auto-fix', 'unslop'] };
  expect((await api.post('work-orders/old/triage', triage)).data.costCny).toBe(0.14);
  expect((await api.post('work-orders/old/run-acp', worker)).data.started).toBe(true);
  expect((await api.post('work-orders/old/attach-rex', { forceNew: true })).data.acpSessionId).toBe('sess');
  expect(calls.slice(1)).toEqual([{ id: 'old', opts: triage }, { id: 'old', opts: worker }, { id: 'old', opts: { forceNew: true } }]);
});

test('closing a cluster syncs linked threads and reopening requires a consistent cloud status', async () => {
  using store = new TestStore();
  store.seed('cluster', 'ready_review', { threadIds: ['first', 'second'], primaryThreadId: 'first' });
  const updates: unknown[] = [];
  using api = controlApi(store, {
    replyCloudFeedback: async (id, input) => {
      updates.push({ id, input });
      return true;
    },
    updateCloudFeedbackStatus: async (id, input) => {
      updates.push({ id, input });
      return true;
    },
  });
  const reply = (body: string, status?: string) => api.post('work-orders/cluster/reply', { body, status });
  expect((await reply('   ')).status).toBe(400);
  expect((await reply('Cannot reproduce', 'dropped')).data.workOrder).toMatchObject({ status: 'dropped' });
  expect(updates).toMatchObject([
    { id: 'first', input: { status: 'wontfix' } },
    { id: 'second', input: { status: 'wontfix', resolutionNote: 'Cannot reproduce' } },
  ]);
  expect((await reply('Acknowledged')).data.workOrder).toMatchObject({ status: 'dropped' });
  updates.length = 0;
  const change = (status: string, syncCloudStatus?: string) => api.post('work-orders/cluster/status', { status, syncCloudStatus });
  expect((await change('verifying')).status).toBe(409);
  expect((await change('shipped', 'wontfix')).status).toBe(400);
  expect(store.getWorkOrder('cluster')?.status).toBe('dropped');
  expect(updates).toEqual([]);
  expect((await change('shipped', 'resolved')).data.workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'manual_closed' });
  expect(updates).toMatchObject([
    { id: 'first', input: { status: 'resolved', reopen: true } },
    { id: 'second', input: { status: 'resolved', reopen: true } },
  ]);
  const archived = (await api.get('inbox?bucket=archived')).data;
  expect(archived.items).toMatchObject([{ workOrderId: 'cluster', status: 'shipped' }]);
  expect(archived.overview).toMatchObject({ shippedCount: 1, deployedCount: 0 });
  expect((await reply('Reopen', 'in_progress')).data.workOrder).toMatchObject({ status: 'needs_human' });
});

test('retrying a delivered reply cannot close a reopened order or its linked threads again', async () => {
  using cloud = openInbox();
  using store = new TestStore();
  const { id } = await cloud.create('Missing report');
  const linked = await cloud.create('Missing report as well');
  store.seed('report', 'needs_human', { threadIds: [id, linked.id] });
  const inbox = createInboxAdminClient(origin, adminToken, ((url: string, init: RequestInit) => cloud.app.request(url, init)) as typeof fetch);
  using api = controlApi(store, { replyCloudFeedback: inbox.replyFeedback, updateCloudFeedbackStatus: inbox.updateFeedbackStatus });
  const initial = cloud.store.getFeedback(id)!.messages![0]!.id;
  const send = (key: string, expectedMessageId: unknown) => api.request('work-orders/report/reply', 'POST',
    { body: 'Report restored', status: 'shipped', expectedMessageId }, { 'Idempotency-Key': key });
  const first = await send('send-1', initial);
  expect({ ...first.data }).toMatchObject({ replayed: false, messageId: expect.any(String), workOrder: { status: 'shipped' } });
  expect(cloud.store.getFeedback(id)?.messages?.at(-1)).toMatchObject({ role: 'agent', author: '负责人', body: 'Report restored' });
  await api.post('work-orders/report/status', { status: 'needs_human', syncCloudStatus: 'open' });
  const before = store.listOutbox();
  expect((await send('send-1', initial)).data).toMatchObject({ replayed: true, messageId: first.data.messageId, workOrder: { status: 'needs_human' } });
  expect(await send('send-2', initial)).toMatchObject({ status: 412, data: { code: 'feedback_changed' } });
  expect(store.listOutbox()).toEqual(before);
  expect(cloud.store.getFeedback(linked.id)?.status).toBe('open');
  expect((await send('send-2', first.data.messageId)).data).toMatchObject({ replayed: false, workOrder: { status: 'shipped' } });
  expect(cloud.store.getFeedback(id)?.messages).toHaveLength(3);
});

test('files of a reply reach the reporter, and files of a note stay on this computer', async () => {
  using cloud = openInbox();
  using store = new TestStore();
  const [mia, stranger] = [cloud.reporter('mia'), cloud.reporter('other')];
  const { id } = await cloud.create('Missing report', {}, mia);
  for (const order of ['report', 'another']) store.seed(order, 'needs_human', { appId, threadIds: order === 'report' ? [id] : [] });
  const inbox = createInboxAdminClient(origin, adminToken, ((url: string, init: RequestInit) => cloud.app.request(url, init)) as typeof fetch);
  using api = controlApi(store, {
    homeDir: harness.makeTempDir('note files'), replyCloudFeedback: inbox.replyFeedback, uploadAsset: inbox.uploadAsset,
    getCloudFeedback: async threadId => toCloudFeedbackDetailLite((await inbox.getFeedback(threadId))!),
  });
  const png = REAL_PNG_BYTES, data = Buffer.from(png).toString('base64');

  const { assetId } = (await api.post('assets', { appId, name: '示例.png', data })).data;
  const reply = () => api.request('work-orders/report/reply', 'POST', { body: 'See the example', assetIds: [assetId] }, { 'Idempotency-Key': 'once' });
  expect((await reply()).status).toBe(200);
  expect((await reply()).data).toMatchObject({ replayed: true });
  const messages = cloud.store.getFeedback(id)!.messages!;
  expect(messages).toHaveLength(2);
  expect(messages[1]).toMatchObject({ role: 'agent', evidences: [{ kind: 'file', asset: { id: assetId, originalName: '示例.png' } }] });
  const asset = `me/assets/${assetId}?appId=${appId}`;
  expect([(await cloud.get(asset, mia)).status, (await cloud.get(asset, stranger)).status]).toEqual([200, 404]);

  const upload = (name: string, content = data) => api.post('work-orders/report/note-assets', { name, data: content });
  const saved = (await upload('../目标 "效果".png')).data.assetId as string;
  expect((await upload('../目标 "效果".png')).data.assetId).toBe(saved);
  expect(await upload('run.exe')).toMatchObject({ status: 400, data: { code: 'unsupported_file_type' } });
  expect(await upload('fake.pdf')).toMatchObject({ status: 400, data: { code: 'invalid_asset_magic' } });
  const note = (order: string, file: string) => api.post(`work-orders/${order}/notes`, { body: 'Make it look like this', dispatch: false, assetIds: [file] });
  for (const [order, file] of [['another', saved], ['report', '../../daemon.json'], ['report', saved.slice(0, 13) + '..']] as const) {
    expect(await note(order, file)).toMatchObject({ status: 400, data: { code: 'asset_not_found' } });
  }
  expect(store.operatorNotes.list('report')).toEqual([]);
  expect((await note('report', saved)).status).toBe(200);

  const [file] = store.operatorNotes.list('report')[0]!.files!;
  expect(formatLiveNotes(store.operatorNotes.pending('report'))).toContain(`Make it look like this（附件在本机，先打开查看："${file}"）`);
  expect(new Uint8Array(await Bun.file(file!).arrayBuffer())).toEqual(new Uint8Array(png));
  expect(statSync(file!).mode & 0o077).toBe(0);
  expect(cloud.store.getFeedback(id)!.messages).toHaveLength(2);
  const shots = (await api.get('work-orders/report')).data.screenshotUrls as { url: string; label: string }[];
  expect(shots.map(shot => shot.label)).toEqual(['上传图片 #1', '补充说明图片 #1']);
  const served = await fetch(shots[1]!.url);
  expect([served.status, served.headers.get('content-type')]).toEqual([200, 'image/png']);
  expect((await fetch(shots[1]!.url.replace('/report/', '/another/'))).status).toBe(404);
});

test('inbox supports conditional ETag polling and trims archived prose without breaking search or detail', async () => {
  using store = new TestStore();
  store.seed('done_one', 'shipped', {
    triageSummary: 'Full archived triage digest mentioning invoice-reconcile',
    triageReason: 'Verbose triage reason',
    acceptance: 'Verify invoice totals',
    workerSummary: '### Changes\nUpdated SQL.\n\nUSER_SUMMARY: 已上线：修复发票核对合计。',
  });
  store.seed('open_one', 'needs_human', {
    triageSummary: 'Open triage digest',
    triageReason: 'Needs owner decision',
    acceptance: 'Confirm rounding rule',
  });
  const config: DaemonLocalConfig = { remoteUsers: ['owner@example.com'] };
  using api = controlApi(store, { loadConfig: () => config });

  const first = await fetch(api.url + '/api/inbox');
  expect(first.status).toBe(200);
  expect(first.headers.get('cache-control')).toBe('no-store');
  const etag = first.headers.get('etag');
  expect(etag).toMatch(/^W\/"[a-z0-9]+"$/);
  const body = await first.json() as { items: Array<Record<string, unknown>> };
  const doneItem = body.items.find(i => i.workOrderId === 'done_one');
  const openItem = body.items.find(i => i.workOrderId === 'open_one');
  expect(doneItem).toMatchObject({
    triageSummary: null,
    triageReason: null,
    acceptance: null,
    workerSummary: 'USER_SUMMARY: 修复发票核对合计。',
  });
  expect(openItem).toMatchObject({
    triageSummary: 'Open triage digest',
    triageReason: 'Needs owner decision',
    acceptance: 'Confirm rounding rule',
  });

  // Unchanged poll returns 304 with empty body, including over remote gzip.
  const hit = await fetch(api.url + '/api/inbox', { headers: { 'If-None-Match': etag! } });
  expect(hit.status).toBe(304);
  expect(await hit.text()).toBe('');
  const remoteHit = await fetch(api.url + '/api/inbox', {
    headers: {
      Host: 'mac.example.ts.net:8447',
      'Tailscale-User-Login': 'owner@example.com',
      'Accept-Encoding': 'gzip',
      'If-None-Match': etag!,
    },
  });
  expect(remoteHit.status).toBe(304);
  expect(await remoteHit.text()).toBe('');

  // Search still matches archived triageSummary and detail keeps full prose.
  const searched = await api.get('inbox?q=invoice-reconcile');
  expect(searched.data.items).toEqual([expect.objectContaining({ workOrderId: 'done_one' })]);
  const detail = await api.get('work-orders/done_one');
  expect(detail.data.workOrder).toMatchObject({
    triageSummary: 'Full archived triage digest mentioning invoice-reconcile',
    triageReason: 'Verbose triage reason',
    acceptance: 'Verify invoice totals',
    workerSummary: expect.stringContaining('Updated SQL.'),
  });

  // Any state change produces a fresh ETag and 200.
  store.seed('open_one', 'in_progress');
  const changed = await fetch(api.url + '/api/inbox', { headers: { 'If-None-Match': etag! } });
  expect(changed.status).toBe(200);
  expect(changed.headers.get('etag')).not.toBe(etag);
});

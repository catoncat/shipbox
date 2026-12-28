import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_ASSET_BYTES } from '@shipbox/core';
import { createInboxApp } from '../../server/src/app';
import { createDaemonHttpApp } from '../src/http-api';
import { createInboxAdminClient } from '../src/inbox-client';
import { triageWorkOrderOrFeedback } from '../src/inbox-actions';
import { PluginBus } from '../src/plugin-bus';
import { listCloudFeedbackSummaries, toCloudFeedbackDetailLite } from '../src/reconciler';
import { DaemonStore } from '../src/store';
import type { DaemonEvent } from '../src/types';
import { syncUntrackedFeedback } from '../src/work-order-state';

test('legacy observations, inbox sync and review share one path into dispatch', async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'intake-'));
  const appId = 'demo', origin = 'https://example.test', adminToken = 'local-observations-admin';
  const cloud = createInboxApp({ dataDir: homeDir, adminToken, initialApps: [{ appId, name: appId, allowedOrigins: [origin] }] });
  const store = new DaemonStore(':memory:');
  let unavailable = false;
  const fetchImpl = ((url: string, init?: RequestInit) => unavailable
    ? Promise.resolve(new Response(null, { status: 503 })) : cloud.app.request(url, init)) as typeof fetch;
  const inbox = createInboxAdminClient(origin, adminToken, fetchImpl);
  const logger = { info() {}, warn() {}, error() {} };
  const calls: string[] = [];
  const bus = new PluginBus({ store, logger, inbox, plugins: [{
    name: 'probe',
    async onFeedbackReceived() { calls.push('hook'); },
    async triage(ev) {
      calls.push('triage');
      return { action: 'dispatch', workOrderId: 'wo_' + ev.threadId, title: 'issue', track: 'A', status: 'queued', repoRoot: null };
    },
    async dispatch() { calls.push('dispatch'); },
  }] });
  const events: DaemonEvent[] = [];
  cloud.store.subscribeEvents(e => events.push(e));
  const unused = async () => { throw new Error('unexpected work order action'); };
  const app = createDaemonHttpApp({
    store, port: 0, homeDir, logger, getRuntimeState: () => ({ sseConnected: true, startedAtMs: 0, lastEventAt: null }),
    loadConfig: () => ({}), saveConfig() {}, onTriageWorkOrder: unused, onRunAcpWorker: unused, onAttachRex: unused,
    listCloudFeedback: filter => listCloudFeedbackSummaries(origin, adminToken, filter, fetchImpl),
    getCloudFeedback: async id => toCloudFeedbackDetailLite((await inbox.getFeedback(id))!),
    reviewObservation: inbox.reviewObservation,
  });
  try {
    const reports = [];
    for (const [source, level, message] of [
      ['agent', 'blocked', 'Import table and warehouse totals differ'],
      ['agent', 'blocked', 'Widget argument rejected by console'],
      ['agent', 'awkward', 'Age validation looks at both siblings'],
      ['external', 'blocked', 'External assistant hit a tool error'],
    ]) {
      const response = await cloud.app.request('/v1/feedback', {
        method: 'POST', headers: { Origin: origin, 'X-Shipbox-Key': cloud.store.getApp(appId)!.ingestKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId, route: '/page', message, items: [{ kind: 'text', route: '/page', note: message }],
          context: { extra: { source, level } } }),
      });
      const { id } = await response.json() as { id: string };
      const item = (await inbox.getFeedback(id))!;
      reports.push(toCloudFeedbackDetailLite(item));
      const event: DaemonEvent = { id: reports.length + 100, eventType: 'feedback.created', appId, threadId: id,
        payload: {}, createdAt: item.createdAt };
      if (reports.length === 1) {
        unavailable = true;
        await expect(bus.enqueue(event)).rejects.toThrow('503');
        expect(store.hasProcessedEvent(event.id)).toBe(false);
        expect(calls).toEqual([]);
        unavailable = false;
      }
      await bus.enqueue(event);
    }
    expect(calls).toEqual([]);
    expect(await syncUntrackedFeedback(store, reports, unused)).toEqual({ imported: 0, triaged: 0, skipped: 4 });
    expect(store.listWorkOrders()).toHaveLength(0);
    const id = reports[2]!.id;
    await expect(triageWorkOrderOrFeedback({ store, inbox, homeDir, logger, adminToken, baseUrl: origin, id,
      allowAutoDispatch: true, triageEngine: 'heuristic' })).rejects.toMatchObject({ code: 'observation_unconfirmed' });
    const list = await app.request('/api/observations?app=demo');
    expect((await list.json() as { items: unknown[] }).items).toHaveLength(4);
    const detail = await app.request('/api/observations/' + id);
    expect(await detail.json()).toMatchObject({ item: { message: 'Age validation looks at both siblings' } });
    const review = (decision: string) => app.request('/api/observations/' + id + '/review', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }),
    });
    expect((await review('confirm')).ok).toBe(true);
    expect((await review('confirm')).ok).toBe(true);
    expect(events).toHaveLength(1);
    await bus.enqueue(events[0]!);
    await bus.enqueue(events[0]!);
    expect(calls).toEqual(['hook', 'triage', 'dispatch']);
    const accepted = await listCloudFeedbackSummaries(origin, adminToken, {}, fetchImpl);
    expect(accepted).toMatchObject([{ id, source: 'agent', confirmedAt: expect.any(String) }]);
    expect((await syncUntrackedFeedback(store, accepted)).imported).toBe(1);

    // Old daemons already started some reports. Review must neither hide nor re-dispatch them.
    const legacy = reports[0]!, waiting = reports[1]!;
    cloud.store.updateFeedback(legacy.id, { status: 'in_progress' });
    cloud.store.updateFeedback(waiting.id, { status: 'needs_info' });
    cloud.store.updateFeedback(reports[3]!.id, { status: 'resolved' });
    const pending = await app.request('/api/observations?app=demo');
    expect((await pending.json() as { items: unknown[] }).items).toHaveLength(2);
    expect((await app.request('/api/observations/' + legacy.id)).ok).toBe(true);
    expect(await inbox.reviewObservation!(waiting.id, 'confirm')).toBe(true);
    expect(cloud.store.getFeedback(waiting.id)).toMatchObject({ status: 'needs_info', confirmedAt: expect.any(String) });
    expect(events.filter(e => e.eventType === 'feedback.created')).toHaveLength(1);
    store.upsertWorkOrder({ id: 'wo_' + legacy.id, appId, title: legacy.title, primaryThreadId: legacy.id, track: 'A', status: 'ready_review' });
    expect(await inbox.reviewObservation!(legacy.id, 'dismiss')).toBe(true);
    await bus.enqueue(events.at(-1)!);
    expect(store.getWorkOrder('wo_' + legacy.id)?.status).toBe('dropped');
    expect(calls).toEqual(['hook', 'triage', 'dispatch']);
  } finally {
    store.close();
    cloud.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('an order the owner writes reaches triage once and stays private to admins', async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'owner-order-'));
  const appId = 'demo', origin = 'https://example.test', adminToken = 'local-owner-order-admin';
  const cloud = createInboxApp({ dataDir: homeDir, adminToken, initialApps: [{ appId, name: appId, allowedOrigins: [origin], requireAssertion: true }] });
  const store = new DaemonStore(':memory:');
  const inbox = createInboxAdminClient(origin, adminToken, ((url: string, init?: RequestInit) => cloud.app.request(url, init)) as typeof fetch);
  const events: DaemonEvent[] = [];
  cloud.store.subscribeEvents(e => events.push(e));
  const unused = async () => { throw new Error('unexpected work order action'); };
  const app = createDaemonHttpApp({
    store, port: 0, homeDir, getRuntimeState: () => ({ sseConnected: true, startedAtMs: 0, lastEventAt: null }),
    loadConfig: () => ({}), saveConfig() {}, onTriageWorkOrder: unused, onRunAcpWorker: unused, onAttachRex: unused,
    createFeedback: inbox.createFeedback, uploadAsset: inbox.uploadAsset,
  });
  const upload = (name: string, bytes: Uint8Array) => app.request('/api/assets', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appId, name, data: Buffer.from(bytes).toString('base64') }),
  });
  const create = (body: object, key: string) => app.request('/api/feedback', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body),
  });
  try {
    const largest = new Uint8Array(MAX_ASSET_BYTES).fill(65);
    const uploaded = await upload('现状 1.csv', largest);
    expect(uploaded.status).toBe(201);
    const { assetId } = await uploaded.json() as { assetId: string };
    expect((await inbox.downloadAssetBytes(assetId))!.bytes).toEqual(largest);
    const tooBig = await upload('big.csv', new Uint8Array(MAX_ASSET_BYTES + 1).fill(65));
    expect(await tooBig.json()).toMatchObject({ code: 'payload_too_large' });
    expect(await (await upload('run.exe', largest.slice(0, 9))).json()).toMatchObject({ code: 'unsupported_file_type' });
    expect(await (await upload('fake.png', largest.slice(0, 99))).json()).toMatchObject({ code: 'invalid_asset_magic' });

    const draft = { appId, kind: 'requirement', body: 'Export the monthly report as a spreadsheet', assetIds: [assetId] };
    const first = await (await create(draft, 'draft-1')).json() as { threadId: string; workOrderId: string };
    expect(await (await create(draft, 'draft-1')).json()).toEqual(first as never);
    expect(first.workOrderId).toBe('wo_' + first.threadId);
    expect(store.getWorkOrder(first.workOrderId)).toMatchObject({ status: 'collected', kind: 'requirement' });
    const feedbackRes = await (await create({ appId, kind: 'feedback', body: 'Manual ship button is missing' }, 'draft-fb-1')).json() as { threadId: string; workOrderId: string };
    expect(store.getWorkOrder(feedbackRes.workOrderId)).toMatchObject({ status: 'triaging', kind: 'feedback', title: 'Manual ship button is missing' });
    let triaged = 0;
    const bus = new PluginBus({
      store, inbox, logger: { info() {}, warn() {}, error() {} },
      plugins: [{
        name: 'probe-triage',
        async triage(ev) {
          if (ev.threadId === feedbackRes.threadId) triaged++;
          return { action: 'ignore', workOrderId: feedbackRes.workOrderId, title: 'Manual ship button is missing', track: 'B', status: 'needs_human', repoRoot: null, reason: 'ok' };
        },
      }],
    });
    await bus.enqueue({ id: 99, eventType: 'feedback.created', appId, threadId: feedbackRes.threadId, createdAt: new Date().toISOString(), payload: { kind: 'feedback' } });
    expect(triaged).toBe(1);
    expect(events).toMatchObject([
      { eventType: 'feedback.created', threadId: first.threadId, payload: { kind: 'requirement', author: '负责人' } },
      { eventType: 'feedback.created', threadId: feedbackRes.threadId, payload: { kind: 'feedback', author: '负责人' } },
    ]);
    expect(await inbox.getFeedback(first.threadId)).toMatchObject({ source: 'user', message: draft.body, messages: [{ role: 'reporter', author: '负责人', evidences: [{ kind: 'file', asset: { id: assetId, originalName: '现状 1.csv' } }] }] });
    const visible = (viewScope: 'group' | 'all') => cloud.store.listReporterThreads(appId, 'sub:demo:staff', 50, { scope: 'team', viewScope, allowedShops: ['north'] }).items;
    expect(visible('group')).toHaveLength(0);
    expect(visible('all')).toHaveLength(2);
    const unknown = await create({ ...draft, appId: 'other' }, 'draft-2');
    expect([unknown.status, await unknown.json()]).toMatchObject([502, { code: 'unknown_app' }]);
    expect((await create({ ...draft, kind: 'task' }, 'draft-3')).status).toBe(400);
    expect(events).toHaveLength(2);
  } finally {
    store.close();
    cloud.store.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { signReporterAssertion } from '../../core/src/reporter-auth';
import { createInboxApp, type InboxAppInstance } from '../src/app';
import { InboxStore } from '../src/db';
import { EventRepo, type InboxEventRecord } from '../src/db-events';
import { mountAdminRoutes } from '../src/routes-admin';

const ADMIN_TOKEN = 'test-sse-admin-token-001';
const REAL_PNG_DATA_URL = `data:image/png;base64,${Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
).toString('base64')}`;

const tempDirs: string[] = [];
const activeApps: InboxAppInstance[] = [];
const activeStores: InboxStore[] = [];

function createEnv() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-sse-test-'));
  tempDirs.push(dataDir);
  const instance = createInboxApp({ dataDir, adminToken: ADMIN_TOKEN });
  activeApps.push(instance);
  return { dataDir, instance };
}

function adminHeaders(extra: Record<string, string> = {}) {
  return { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json', ...extra };
}

async function registerApp(instance: InboxAppInstance, appId: string) {
  const res = await instance.app.request('/v1/admin/apps', {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify({ appId, name: `App ${appId}`, allowedOrigins: ['https://app.example.com'] }),
  });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { app: { appId: string; ingestKey: string; reporterSecret: string } };
  return data.app;
}

async function submitFeedback(
  instance: InboxAppInstance,
  app: { appId: string; ingestKey: string; reporterSecret: string },
  overrides: Record<string, unknown> = {},
) {
  const assertion = signReporterAssertion(app.reporterSecret, { appId: app.appId, sub: 'usr_1', name: 'Alice' });
  const res = await instance.app.request('/v1/feedback', {
    method: 'POST',
    headers: {
      Origin: 'https://app.example.com',
      'Content-Type': 'application/json',
      'X-Shipbox-Key': app.ingestKey,
      'X-Shipbox-Assertion': assertion,
    },
    body: JSON.stringify({
      appId: app.appId,
      title: 'Button misaligned',
      message: 'Checkout button overlaps footer on mobile',
      route: '/checkout',
      pageTitle: 'Checkout',
      viewport: { width: 390, height: 844, dpr: 3 },
      ...overrides,
    }),
  });
  return { res, assertion };
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (buf: string) => boolean,
  timeoutMs = 2000,
): Promise<string> {
  const decoder = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + timeoutMs;
  while (!predicate(buf)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for SSE data. Received so far:\n${buf}`);
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE read timeout')), remaining)),
    ]);
    if (result.done) break;
    if (result.value) buf += decoder.decode(result.value, { stream: true });
  }
  return buf;
}

function parseSseFrames(raw: string): Array<{ id: string; event: string; data: InboxEventRecord }> {
  const frames: Array<{ id: string; event: string; data: InboxEventRecord }> = [];
  for (const block of raw.split('\n\n')) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let id = '';
    let event = '';
    let dataStr = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('id: ')) id = line.slice(4);
      else if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) dataStr = line.slice(6);
    }
    if (id && event && dataStr) {
      frames.push({ id, event, data: JSON.parse(dataStr) as InboxEventRecord });
    }
  }
  return frames;
}

afterEach(() => {
  while (activeApps.length > 0) activeApps.pop()?.close();
  while (activeStores.length > 0) activeStores.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Shipbox Durable Event Log & Admin SSE/Poll Endpoints', () => {
  test('Returns 401 when Bearer token is missing or invalid on SSE and poll endpoints', async () => {
    const { instance } = createEnv();

    for (const url of ['/v1/admin/events', '/v1/admin/events/poll']) {
      const noAuth = await instance.app.request(url);
      expect(noAuth.status).toBe(401);

      const badAuth = await instance.app.request(url, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(badAuth.status).toBe(401);
    }

    // Parameter validation returns 400
    expect((await instance.app.request('/v1/admin/events?sinceId=-1', { headers: adminHeaders() })).status).toBe(400);
    expect((await instance.app.request('/v1/admin/events?sinceId=abc', { headers: adminHeaders() })).status).toBe(400);
    expect((await instance.app.request('/v1/admin/events', {
      headers: adminHeaders({ 'Last-Event-ID': 'not-a-number' }),
    })).status).toBe(400);
    expect((await instance.app.request('/v1/admin/events/poll?limit=500', { headers: adminHeaders() })).status).toBe(400);
    expect((await instance.app.request('/v1/admin/events/poll?appId=bad!app', { headers: adminHeaders() })).status).toBe(400);
  });

  test('Lifecycle mutations emit ordered monotonic events; dedup and failed transactions emit zero events', async () => {
    const { instance } = createEnv();
    const app = await registerApp(instance, 'demo-hub');
    const liveReceived: InboxEventRecord[] = [];
    const unsub = instance.store.subscribeEvents((ev) => liveReceived.push(ev));

    // 1. Create feedback with inline screenshot and clientMessageId
    const { res: createRes, assertion } = await submitFeedback(instance, app, {
      clientMessageId: 'cmsg-001',
      screenshotDataUrl: REAL_PNG_DATA_URL,
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    // 2. Deduplicated submit with same clientMessageId -> NO duplicate event
    const { res: dupRes } = await submitFeedback(instance, app, {
      clientMessageId: 'cmsg-001',
      screenshotDataUrl: REAL_PNG_DATA_URL,
    });
    expect(dupRes.status).toBe(200);
    expect(liveReceived).toHaveLength(1);

    // 3. Admin reply -> emits feedback.replied
    const adminReplyRes = await instance.app.request(`/v1/admin/feedback/${created.id}/messages`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ role: 'agent', author: 'AGY', body: 'Can you share device model?', status: 'needs_info' }),
    });
    expect(adminReplyRes.status).toBe(201);

    // 4. Reporter follow-up reply -> emits feedback.replied with role='reporter'
    const repReplyRes = await instance.app.request(`/v1/me/feedback/${created.id}/messages`, {
      method: 'POST',
      headers: {
        Origin: 'https://app.example.com',
        'Content-Type': 'application/json',
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Assertion': assertion,
      },
      body: JSON.stringify({ appId: app.appId, body: 'iPhone 15 Pro iOS 18', clientMessageId: 'rep-msg-1' }),
    });
    expect(repReplyRes.status).toBe(201);

    // 5. Deduplicated reporter reply -> NO duplicate event
    const dupRepRes = await instance.app.request(`/v1/me/feedback/${created.id}/messages`, {
      method: 'POST',
      headers: {
        Origin: 'https://app.example.com',
        'Content-Type': 'application/json',
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Assertion': assertion,
      },
      body: JSON.stringify({ appId: app.appId, body: 'iPhone 15 Pro iOS 18', clientMessageId: 'rep-msg-1' }),
    });
    expect(dupRepRes.status).toBe(201);

    // 6. Status + progressNote update -> emits feedback.updated
    const patchRes = await instance.app.request(`/v1/admin/feedback/${created.id}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ status: 'resolved', progressNote: 'Fixed in v1.2', releaseNoteId: 'rn-2026-12-06' }),
    });
    expect(patchRes.status).toBe(200);

    // 7. Patching resolutionNote, resolvedCommit, or releaseNoteId emits feedback.updated; true no-op emits NO event
    const notePatchRes = await instance.app.request(`/v1/admin/feedback/${created.id}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ resolutionNote: 'Internal note only' }),
    });
    expect(notePatchRes.status).toBe(200);

    const commitPatchRes = await instance.app.request(`/v1/admin/feedback/${created.id}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ resolvedCommit: 'a1b2c3d' }),
    });
    expect(commitPatchRes.status).toBe(200);

    const noopPatchRes = await instance.app.request(`/v1/admin/feedback/${created.id}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ resolvedCommit: 'a1b2c3d' }),
    });
    expect(noopPatchRes.status).toBe(200);

    // 8. Invalid state transition (resolved -> in_progress -> 409) -> emits NO event
    const badTransitionRes = await instance.app.request(`/v1/admin/feedback/${created.id}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ status: 'in_progress' }),
    });
    expect(badTransitionRes.status).toBe(409);

    // 9. Failed create transaction (referencing nonexistent asset) -> emits NO event
    const badAsset = await submitFeedback(instance, app, {
      items: [{ kind: 'frame', assetId: 'ast_nonexistent_0001', note: 'broken' }],
    });
    expect(badAsset.res.status).toBe(400);

    unsub();

    // Verify poll endpoint matches exact 6 committed events with monotonic IDs
    const pollRes = await instance.app.request('/v1/admin/events/poll?sinceId=0', { headers: adminHeaders() });
    expect(pollRes.status).toBe(200);
    const pollBody = (await pollRes.json()) as { ok: boolean; events: InboxEventRecord[]; lastEventId: number };
    expect(pollBody.ok).toBe(true);
    expect(pollBody.events).toHaveLength(6);
    expect(liveReceived).toEqual(pollBody.events);
    expect(pollBody.events.map((e) => e.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(pollBody.lastEventId).toBe(6);

    expect(pollBody.events[0]).toMatchObject({
      eventType: 'feedback.created',
      appId: 'demo-hub',
      threadId: created.id,
      payload: {
        title: 'Button misaligned',
        route: '/checkout',
        pageTitle: 'Checkout',
        author: 'Alice',
        status: 'open',
        evidenceCount: 1,
        hasScreenshot: true,
      },
    });
    expect(pollBody.events[1]).toMatchObject({
      eventType: 'feedback.replied',
      payload: { role: 'agent', author: 'AGY', status: 'needs_info', bodyPreview: 'Can you share device model?' },
    });
    expect(pollBody.events[2]).toMatchObject({
      eventType: 'feedback.replied',
      payload: { role: 'reporter', author: 'Alice', status: 'in_progress', bodyPreview: 'iPhone 15 Pro iOS 18', evidenceCount: 0 },
    });
    expect(pollBody.events[3]).toMatchObject({
      eventType: 'feedback.updated',
      payload: { fromStatus: 'in_progress', status: 'resolved', progressNote: 'Fixed in v1.2', releaseNoteId: 'rn-2026-12-06' },
    });
    expect(pollBody.events[4]).toMatchObject({
      eventType: 'feedback.updated',
      payload: { fromStatus: 'resolved', status: 'resolved', resolutionNote: 'Internal note only' },
    });
    expect(pollBody.events[5]).toMatchObject({
      eventType: 'feedback.updated',
      payload: { fromStatus: 'resolved', status: 'resolved', resolvedCommit: 'a1b2c3d' },
    });

    // Empty poll preserves sinceId as lastEventId
    const emptyPoll = (await (await instance.app.request('/v1/admin/events/poll?sinceId=6', { headers: adminHeaders() })).json()) as {
      events: InboxEventRecord[];
      lastEventId: number;
    };
    expect(emptyPoll.events).toEqual([]);
    expect(emptyPoll.lastEventId).toBe(6);
  });

  test('Rolled-back EventRepo transaction writes 0 rows and notifies 0 subscribers', () => {
    const db = new Database(':memory:');
    const repo = new EventRepo(db);
    repo.initSchema();
    const received: InboxEventRecord[] = [];
    repo.subscribe((ev) => received.push(ev));

    expect(() => {
      repo.runInTransaction((record) => {
        record({
          eventType: 'feedback.created',
          appId: 'demo-app',
          threadId: 'fb_rollback_1',
          payload: { title: 'Should rollback' },
        });
        throw new Error('simulated failure after recordEvent');
      });
    }).toThrow('simulated failure after recordEvent');

    expect(received).toHaveLength(0);
    expect(repo.listEventsSince(0)).toHaveLength(0);

    // Nested runInTransaction: inner commits, outer rolls back -> 0 rows and 0 subscribers notified
    expect(() => {
      repo.runInTransaction((outerRecord) => {
        outerRecord({ eventType: 'feedback.created', appId: 'demo-app', threadId: 'fb_outer', payload: {} });
        repo.runInTransaction((innerRecord) => {
          innerRecord({ eventType: 'feedback.updated', appId: 'demo-app', threadId: 'fb_inner', payload: {} });
        });
        expect(received).toHaveLength(0);
        throw new Error('outer rollback');
      });
    }).toThrow('outer rollback');
    expect(received).toHaveLength(0);
    expect(repo.listEventsSince(0)).toHaveLength(0);

    // Inner savepoint calling outer recorder and rolling back must not leak on outer commit
    repo.runInTransaction((outerRecord) => {
      outerRecord({ eventType: 'feedback.created', appId: 'demo-app', threadId: 'fb_outer_ok', payload: {} });
      try {
        repo.runInTransaction(() => {
          outerRecord({ eventType: 'feedback.updated', appId: 'demo-app', threadId: 'fb_inner_aborted', payload: {} });
          throw new Error('inner savepoint rollback');
        });
      } catch {}
    });
    expect(received.map((e) => e.threadId)).toEqual(['fb_outer_ok']);
    expect(repo.listEventsSince(0).map((e) => e.threadId)).toEqual(['fb_outer_ok']);
    received.length = 0;
    repo.pruneOldEvents(0);

    // External raw db.transaction wrapping runInTransaction is rejected fast
    expect(() => {
      db.transaction(() => {
        repo.runInTransaction((rec) => {
          rec({ eventType: 'feedback.created', appId: 'demo-app', threadId: 'fb_raw_tx', payload: {} });
        });
      })();
    }).toThrow('external raw SQLite transaction');
    expect(received).toHaveLength(0);

    // Committed transaction records and notifies, and pruneOldEvents caps history
    for (let i = 1; i <= 5; i++) {
      repo.runInTransaction((record) => {
        record({ eventType: 'feedback.created', appId: 'demo-app', threadId: `fb_${i}`, payload: { i } });
      });
    }
    expect(received).toHaveLength(5);
    expect(repo.pruneOldEvents(2)).toBe(3);
    const remaining = repo.listEventsSince(0);
    expect(remaining).toHaveLength(2);
    expect(remaining.map((e) => e.threadId)).toEqual(['fb_4', 'fb_5']);
    db.close();
  });

  test('SSE Last-Event-ID replay + live push + appId isolation + clean abort teardown', async () => {
    const { instance } = createEnv();
    const appA = await registerApp(instance, 'app-alpha');
    const appB = await registerApp(instance, 'app-beta');

    // Seed 3 historical events: #1 alpha, #2 beta, #3 alpha
    await submitFeedback(instance, appA, { title: 'Alpha 1' });
    await submitFeedback(instance, appB, { title: 'Beta 1' });
    await submitFeedback(instance, appA, { title: 'Alpha 2' });

    // Open SSE stream for app-alpha with Last-Event-ID: 1 (overrides sinceId=0)
    const ac = new AbortController();
    const res = await instance.app.request('/v1/admin/events?sinceId=0&appId=app-alpha', {
      headers: adminHeaders({ 'Last-Event-ID': '1' }),
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('connection')).toBe('keep-alive');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(instance.store.eventSubscriberCount).toBe(1);

    const reader = res.body!.getReader();
    // Should replay ONLY #3 (Alpha 2), skipping #1 (<= cursor) and #2 (beta)
    const replayedRaw = await readSseUntil(reader, (b) => b.includes('\n\n'));
    const replayed = parseSseFrames(replayedRaw);
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.id).toBe('3');
    expect(replayed[0]!.event).toBe('feedback.created');
    expect(replayed[0]!.data.payload.title).toBe('Alpha 2');
    expect(replayedRaw).toBe(`id: 3\nevent: feedback.created\ndata: ${JSON.stringify(replayed[0]!.data)}\n\n`);

    // Trigger live event on beta (should be ignored) and then live event on alpha (should arrive!)
    await submitFeedback(instance, appB, { title: 'Beta Live' });
    await submitFeedback(instance, appA, { title: 'Alpha Live' });

    const liveRaw = await readSseUntil(reader, (b) => b.includes('Alpha Live'));
    const liveFrames = parseSseFrames(liveRaw);
    expect(liveFrames).toHaveLength(1);
    expect(liveFrames[0]!.id).toBe('5');
    expect(liveFrames[0]!.data.appId).toBe('app-alpha');
    expect(liveFrames[0]!.data.payload.title).toBe('Alpha Live');

    // Abort cleans up subscriber and closes stream cleanly
    ac.abort();
    const end = await reader.read();
    expect(end.done).toBe(true);
    expect(instance.store.eventSubscriberCount).toBe(0);

    // Poll with appId filter isolates app-beta
    const betaPoll = (await (await instance.app.request('/v1/admin/events/poll?sinceId=0&appId=app-beta', {
      headers: adminHeaders(),
    })).json()) as { events: InboxEventRecord[]; lastEventId: number };
    expect(betaPoll.events.map((e) => e.payload.title)).toEqual(['Beta 1', 'Beta Live']);
    expect(betaPoll.lastEventId).toBe(4);
  });

  test('SSE sends keepalive comment on configured interval and replays >200 events across pages', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-sse-ka-'));
    tempDirs.push(dataDir);
    const store = new InboxStore(dataDir);
    activeStores.push(store);
    store.upsertApp({ appId: 'bulk-app', name: 'Bulk App', allowedOrigins: ['*'] });

    const app = new Hono();
    mountAdminRoutes(app, store, ADMIN_TOKEN, { keepaliveIntervalMs: 30 });

    // 1. Test keepalive comment on an idle stream + cleanup via reader.cancel()
    const idleRes = await app.request('/v1/admin/events?sinceId=0', { headers: adminHeaders() });
    expect(idleRes.status).toBe(200);
    expect(store.eventSubscriberCount).toBe(1);
    const idleReader = idleRes.body!.getReader();
    const keepaliveChunk = await readSseUntil(idleReader, (b) => b.includes(': keepalive\n\n'), 1000);
    expect(keepaliveChunk).toContain(': keepalive\n\n');
    await idleReader.cancel();
    expect(store.eventSubscriberCount).toBe(0);

    // 2. Seed 215 events and verify multi-page (>200) SSE replay delivers all 215 in order
    for (let i = 1; i <= 215; i++) {
      store.createFeedback({
        submission: {
          appId: 'bulk-app',
          title: `Issue #${i}`,
          message: `Message ${i}`,
          route: `/item/${i}`,
          viewport: { width: 1280, height: 720, dpr: 1 },
        },
      });
    }
    const ac = new AbortController();
    const replayRes = await app.request('/v1/admin/events?sinceId=0&appId=bulk-app', {
      headers: adminHeaders(),
      signal: ac.signal,
    });
    const replayReader = replayRes.body!.getReader();
    const allRaw = await readSseUntil(replayReader, (b) => b.includes('id: 215\n'), 3000);
    const allFrames = parseSseFrames(allRaw);
    expect(allFrames).toHaveLength(215);
    expect(allFrames[0]!.id).toBe('1');
    expect(allFrames[214]!.id).toBe('215');
    ac.abort();
    await replayReader.cancel();
    expect(store.eventSubscriberCount).toBe(0);
  });
});

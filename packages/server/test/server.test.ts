import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInboxApp, type InboxAppInstance } from '../src/app';

const ADMIN_TOKEN = 'test-admin-secret-token-9f8e7d6c';
const REAL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const REAL_PNG_DATA_URL = `data:image/png;base64,${REAL_PNG_BASE64}`;
const REAL_PNG_BYTES = new Uint8Array(Buffer.from(REAL_PNG_BASE64, 'base64'));

const tempDirs: string[] = [];
const openInstances: InboxAppInstance[] = [];

function createTestEnv(overrides: {
  widgetBundleContent?: string;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
} = {}): { dir: string; instance: InboxAppInstance } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-server-test-'));
  tempDirs.push(dir);
  const widgetBundlePath = path.join(dir, overrides.widgetBundleContent !== undefined ? 'widget.js' : 'missing.js');
  if (overrides.widgetBundleContent !== undefined) {
    writeFileSync(widgetBundlePath, overrides.widgetBundleContent, 'utf8');
  }
  const instance = createInboxApp({
    dataDir: path.join(dir, 'data'),
    adminToken: ADMIN_TOKEN,
    widgetBundlePath,
    rateLimitMax: overrides.rateLimitMax,
    rateLimitWindowMs: overrides.rateLimitWindowMs,
  });
  openInstances.push(instance);
  return { dir, instance };
}

function adminHeaders(token = ADMIN_TOKEN): Record<string, string> {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

async function registerApp(
  instance: InboxAppInstance,
  body: { appId: string; name: string; allowedOrigins: string[]; ingestKey?: string },
) {
  const res = await instance.app.request('/v1/admin/apps', {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify(body),
  });
  expect(res.ok).toBe(true);
  const payload = (await res.json()) as {
    ok: boolean;
    app: { appId: string; name: string; ingestKey: string; allowedOrigins: string[] };
  };
  return payload.app;
}

function submitFeedback(
  instance: InboxAppInstance,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return instance.app.request('/v1/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ viewport: { width: 1280, height: 800, dpr: 1 }, route: '/home', ...body }),
  });
}

afterEach(() => {
  while (openInstances.length > 0) openInstances.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Shipbox Feedback Inbox Server', () => {
  test('GET /health and GET /widget.js', async () => {
    const { instance } = createTestEnv();
    const healthRes = await instance.app.request('/health');
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true, service: 'shipbox-inbox', appsCount: 0 });

    const missingWidget = await instance.app.request('/widget.js');
    expect(missingWidget.status).toBe(404);
    expect(await missingWidget.json()).toMatchObject({ ok: false, code: 'widget_not_built' });

    const built = createTestEnv({ widgetBundleContent: '(() => { window.__SHIPBOX__ = true; })();' });
    const widgetRes = await built.instance.app.request('/widget.js');
    expect(widgetRes.status).toBe(200);
    expect(widgetRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(widgetRes.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await widgetRes.text()).toContain('window.__SHIPBOX__');
  });

  test('Admin routes return 401 when Bearer token is missing or wrong', async () => {
    const { instance } = createTestEnv();
    expect((await instance.app.request('/v1/admin/apps')).status).toBe(401);
    expect((await instance.app.request('/v1/admin/apps', { headers: { Authorization: `Basic ${ADMIN_TOKEN}` } })).status).toBe(401);
    expect((await instance.app.request('/v1/admin/feedback', { headers: adminHeaders('wrong-token') })).status).toBe(401);
    expect((await instance.app.request('/v1/admin/apps', {
      method: 'POST',
      headers: adminHeaders('wrong-token'),
      body: JSON.stringify({ appId: 'app-a', name: 'App A', allowedOrigins: ['*'] }),
    })).status).toBe(401);
  });

  test('Multi-app registration, key preservation on update, and isolation', async () => {
    const { instance } = createTestEnv();
    const appA = await registerApp(instance, { appId: 'app-a', name: 'App Alpha', allowedOrigins: ['https://alpha.example.com'] });
    const appB = await registerApp(instance, { appId: 'app-b', name: 'App Beta', allowedOrigins: ['https://beta.example.com'] });

    expect(appA.ingestKey.startsWith('sbk_')).toBe(true);
    expect(appA.ingestKey).not.toBe(appB.ingestKey);

    const updatedA = await registerApp(instance, {
      appId: 'app-a',
      name: 'App Alpha v2',
      allowedOrigins: ['https://alpha.example.com', 'http://127.0.0.1:*'],
    });
    expect(updatedA.ingestKey).toBe(appA.ingestKey);

    const health = (await (await instance.app.request('/health')).json()) as { appsCount: number };
    expect(health.appsCount).toBe(2);

    expect((await submitFeedback(
      instance,
      { appId: 'app-a', message: 'Alpha issue', route: '/checkout' },
      { Origin: 'https://alpha.example.com', 'X-Shipbox-Key': appA.ingestKey },
    )).status).toBe(201);

    expect((await submitFeedback(
      instance,
      { appId: 'app-b', message: 'Beta issue', route: '/reports' },
      { Origin: 'https://beta.example.com', 'X-Shipbox-Key': appB.ingestKey },
    )).status).toBe(201);

    const listA = (await (await instance.app.request('/v1/admin/feedback?appId=app-a', { headers: adminHeaders() })).json()) as {
      items: Array<{ appId: string; route: string }>;
    };
    expect(listA.items).toHaveLength(1);
    expect(listA.items[0]).toMatchObject({ appId: 'app-a', route: '/checkout' });

    const listB = (await (await instance.app.request('/v1/admin/feedback?appId=app-b', { headers: adminHeaders() })).json()) as {
      items: Array<{ appId: string; route: string }>;
    };
    expect(listB.items).toHaveLength(1);
    expect(listB.items[0]).toMatchObject({ appId: 'app-b', route: '/reports' });

    const countA = await (await instance.app.request('/v1/admin/feedback/count?appId=app-a&status=open', {
      headers: adminHeaders(),
    })).json();
    expect(countA).toEqual({ ok: true, appId: 'app-a', status: 'open', count: 1 });
  });

  test('Origin allowlist allows exact & localhost wildcard and rejects others with 403', async () => {
    const { instance } = createTestEnv();
    const appA = await registerApp(instance, {
      appId: 'app-a',
      name: 'App Alpha',
      allowedOrigins: ['https://alpha.example.com', 'http://127.0.0.1:*'],
    });

    const preflightOk = await instance.app.request('/v1/feedback', {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:5173' },
    });
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
    expect(preflightOk.headers.get('access-control-allow-headers')).toContain('X-Shipbox-Key');
    expect(preflightOk.headers.get('access-control-allow-headers')).toContain('X-Shipbox-Assertion');
    expect(preflightOk.headers.get('access-control-allow-methods')).toContain('POST');
    expect(preflightOk.headers.get('access-control-allow-methods')).toContain('GET');

    const preflightBad = await instance.app.request('/v1/feedback', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(preflightBad.status).toBe(403);
    expect(preflightBad.headers.get('access-control-allow-origin')).toBeNull();

    const allowedLocal = await submitFeedback(
      instance,
      { appId: 'app-a', message: 'Localhost wildcard works' },
      { Origin: 'http://127.0.0.1:4321', 'X-Shipbox-Key': appA.ingestKey },
    );
    expect(allowedLocal.status).toBe(201);
    expect(allowedLocal.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:4321');

    const wrongScheme = await submitFeedback(
      instance,
      { appId: 'app-a', message: 'Wrong protocol' },
      { Origin: 'https://127.0.0.1:4321', 'X-Shipbox-Key': appA.ingestKey },
    );
    expect(wrongScheme.status).toBe(403);
    expect(wrongScheme.headers.get('access-control-allow-origin')).toBeNull();

    const evil = await submitFeedback(
      instance,
      { appId: 'app-a', message: 'Disallowed origin' },
      { Origin: 'https://evil.example.com', 'X-Shipbox-Key': appA.ingestKey },
    );
    expect(evil.status).toBe(403);
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();

    const missingOrigin = await submitFeedback(
      instance,
      { appId: 'app-a', message: 'Missing origin' },
      { 'X-Shipbox-Key': appA.ingestKey },
    );
    expect(missingOrigin.status).toBe(403);
    expect(missingOrigin.headers.get('access-control-allow-origin')).toBeNull();

    let pulledChunks = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(0x61));
        if (pulledChunks >= 20) controller.close();
      },
    });
    const oversizedRes = await instance.app.request('/v1/feedback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://alpha.example.com',
        'X-Shipbox-Key': appA.ingestKey,
      },
      body: oversizedStream,
    });
    expect(oversizedRes.status).toBe(413);
    expect(pulledChunks).toBeLessThanOrEqual(8);
  });

  test('Ingest key mismatch returns 401 and valid body ingestKey fallback succeeds', async () => {
    const { instance } = createTestEnv();
    const appA = await registerApp(instance, { appId: 'app-a', name: 'App Alpha', allowedOrigins: ['https://alpha.example.com'] });

    const badKey = await submitFeedback(
      instance,
      { appId: 'app-a', message: 'Bad key' },
      { Origin: 'https://alpha.example.com', 'X-Shipbox-Key': 'sbk_wrong_key' },
    );
    expect(badKey.status).toBe(401);
    expect(badKey.headers.get('access-control-allow-origin')).toBe('https://alpha.example.com');

    const bodyKeyOk = await submitFeedback(
      instance,
      { appId: 'app-a', ingestKey: appA.ingestKey, message: 'Body key fallback' },
      { Origin: 'https://alpha.example.com' },
    );
    expect(bodyKeyOk.status).toBe(201);
  });

  test('Forged PNG magic bytes rejected with 400 and preserves CORS header', async () => {
    const { instance } = createTestEnv();
    const appA = await registerApp(instance, { appId: 'app-a', name: 'App Alpha', allowedOrigins: ['*'] });
    const forgedBase64 = Buffer.from('this-is-definitely-not-a-valid-png-file').toString('base64');

    const res = await submitFeedback(
      instance,
      { appId: 'app-a', message: 'Forged PNG', screenshotDataUrl: `data:image/png;base64,${forgedBase64}` },
      { Origin: 'https://any.example.com', 'X-Shipbox-Key': appA.ingestKey },
    );
    expect(res.status).toBe(400);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://any.example.com');
    expect(await res.json()).toMatchObject({ ok: false, code: 'invalid_screenshot_magic' });
  });

  test('Valid PNG submission -> summary -> detail -> byte-for-byte screenshot readback', async () => {
    const { instance } = createTestEnv();
    const appA = await registerApp(instance, { appId: 'app-a', name: 'App Alpha', allowedOrigins: ['https://alpha.example.com'] });

    const createRes = await submitFeedback(
      instance,
      {
        appId: 'app-a',
        message: 'Export button overlaps total column on small screens',
        route: '/finance/monthly',
        pageTitle: 'Monthly Finance',
        viewport: { width: 1366, height: 768, dpr: 2 },
        annotation: { kind: 'box', x: 0.1, y: 0.2, w: 0.3, h: 0.15 },
        anchors: [{ tag: 'button', text: 'Export CSV', selector: '#export-btn', heading: 'Monthly Summary' }],
        context: { user: 'alice', role: 'manager', shop: 'west-branch', extra: { tab: 'summary' } },
        diagnostics: {
          consoleErrors: [{ ts: '2026-12-06T04:00:00.000Z', level: 'error', message: 'ResizeObserver loop' }],
          failedRequests: [{ ts: '2026-12-06T04:00:01.000Z', method: 'GET', path: '/api/export?token=secret', status: 500, durationMs: 120 }],
        },
        screenshotDataUrl: REAL_PNG_DATA_URL,
      },
      { Origin: 'https://alpha.example.com', 'X-Shipbox-Key': appA.ingestKey },
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { ok: boolean; id: string; createdAt: string };
    expect(created.id.startsWith('fb_')).toBe(true);

    const listBody = (await (await instance.app.request('/v1/admin/feedback?appId=app-a', { headers: adminHeaders() })).json()) as {
      items: Record<string, unknown>[];
    };
    expect(listBody.items[0]).toMatchObject({
      id: created.id,
      appId: 'app-a',
      status: 'open',
      route: '/finance/monthly',
      pageTitle: 'Monthly Finance',
      author: 'alice',
      hasScreenshot: true,
      annotationKind: 'box',
    });

    const detailBody = (await (await instance.app.request(`/v1/admin/feedback/${created.id}`, { headers: adminHeaders() })).json()) as {
      feedback: { screenshotExt: string; annotation: unknown; anchors: Array<{ selector: string }>; diagnostics: { failedRequests: Array<{ path: string }> } };
    };
    expect(detailBody.feedback.screenshotExt).toBe('png');
    expect(detailBody.feedback.annotation).toEqual({ kind: 'box', x: 0.1, y: 0.2, w: 0.3, h: 0.15 });
    expect(detailBody.feedback.anchors[0]?.selector).toBe('#export-btn');
    expect(detailBody.feedback.diagnostics.failedRequests[0]?.path).toBe('/api/export');

    const shotRes = await instance.app.request(`/v1/admin/feedback/${created.id}/screenshot`, { headers: adminHeaders() });
    expect(shotRes.status).toBe(200);
    expect(shotRes.headers.get('content-type')).toBe('image/png');
    expect(shotRes.headers.get('cache-control')).toBe('private, max-age=3600');
    expect(new Uint8Array(await shotRes.arrayBuffer())).toEqual(REAL_PNG_BYTES);

    const traversalRes = await instance.app.request('/v1/admin/feedback/..%2Finbox.db/screenshot', { headers: adminHeaders() });
    expect(traversalRes.status).toBe(404);
  });

  test('State machine transitions allow open -> in_progress -> resolved -> open and reject resolved -> in_progress with 409', async () => {
    const { instance } = createTestEnv();
    const appA = await registerApp(instance, { appId: 'app-a', name: 'App Alpha', allowedOrigins: ['*'] });
    const { id } = (await (await submitFeedback(
      instance,
      { appId: 'app-a', message: 'Filter resets after saving row' },
      { 'X-Shipbox-Key': appA.ingestKey },
    )).json()) as { id: string };

    const patch = (body: Record<string, unknown>) =>
      instance.app.request(`/v1/admin/feedback/${id}`, {
        method: 'PATCH',
        headers: adminHeaders(),
        body: JSON.stringify(body),
      });

    const toInProgress = await patch({ status: 'in_progress', resolutionNote: 'Investigating' });
    expect(toInProgress.status).toBe(200);
    expect(await toInProgress.json()).toMatchObject({ feedback: { status: 'in_progress', resolutionNote: 'Investigating' } });

    const toResolved = await patch({
      status: 'resolved',
      resolutionNote: 'Fixed filter reset',
      resolvedCommit: 'abc1234',
      releaseNoteId: '2026-12-06-fix-orders-filter',
    });
    expect(toResolved.status).toBe(200);
    expect(await toResolved.json()).toMatchObject({
      feedback: { status: 'resolved', resolvedCommit: 'abc1234', releaseNoteId: '2026-12-06-fix-orders-filter' },
    });

    const illegal = await patch({ status: 'in_progress' });
    expect(illegal.status).toBe(409);
    expect(await illegal.json()).toMatchObject({ ok: false, code: 'invalid_transition' });

    const checkStillResolved = await (await instance.app.request(`/v1/admin/feedback/${id}`, { headers: adminHeaders() })).json();
    expect(checkStillResolved).toMatchObject({ feedback: { status: 'resolved' } });

    const reopen = await patch({ status: 'open' });
    expect(reopen.status).toBe(200);
    expect(await reopen.json()).toMatchObject({ feedback: { status: 'open' } });
  });

  test('Rate limit returns 429 with Retry-After and isolates by IP', async () => {
    const { instance } = createTestEnv({ rateLimitMax: 2, rateLimitWindowMs: 60_000 });
    const appA = await registerApp(instance, { appId: 'app-a', name: 'App Alpha', allowedOrigins: ['https://alpha.example.com'] });

    const sendFrom = (ip: string, message: string) =>
      submitFeedback(
        instance,
        { appId: 'app-a', message },
        { Origin: 'https://alpha.example.com', 'X-Shipbox-Key': appA.ingestKey, 'X-Real-IP': ip },
      );

    expect((await sendFrom('203.0.113.10', 'first')).status).toBe(201);
    expect((await sendFrom('203.0.113.10', 'second')).status).toBe(201);

    const limited = await sendFrom('203.0.113.10', 'third');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(limited.headers.get('access-control-allow-origin')).toBe('https://alpha.example.com');

    expect((await sendFrom('203.0.113.99', 'other-ip')).status).toBe(201);
  });
});

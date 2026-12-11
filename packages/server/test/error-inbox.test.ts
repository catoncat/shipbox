import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BoundaryValidationError,
  canTransitionErrorGroup,
  computeErrorFingerprint,
  extractTopFrame,
  normalizeErrorRoute,
  normalizeMessageTemplate,
  parseErrorEventIngest,
  parseFeedbackSubmission,
  redactErrorText,
  sanitizeErrorStack,
} from '../../core/src/index';
import type { ErrorGroupDetail, ErrorGroupSummary, FeedbackDetailRecord } from '../../core/src/types';
import { createInboxApp, type InboxAppInstance } from '../src/app';

const ADMIN_TOKEN = 'test-error-inbox-admin-token-42';
const tempDirs: string[] = [];
const openInstances: InboxAppInstance[] = [];

function createTestEnv(overrides: { rateLimitMax?: number; rateLimitWindowMs?: number } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-error-inbox-test-'));
  tempDirs.push(dir);
  const instance = createInboxApp({
    dataDir: path.join(dir, 'data'),
    adminToken: ADMIN_TOKEN,
    rateLimitMax: overrides.rateLimitMax,
    rateLimitWindowMs: overrides.rateLimitWindowMs,
  });
  openInstances.push(instance);
  return { dir, instance };
}

const adminHeaders = (token = ADMIN_TOKEN): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
});

async function registerApp(
  instance: InboxAppInstance,
  body: { appId: string; name: string; allowedOrigins: string[] },
) {
  const res = await instance.app.request('/v1/admin/apps', {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify(body),
  });
  expect(res.ok).toBe(true);
  const payload = (await res.json()) as { app: { appId: string; ingestKey: string; allowedOrigins: string[] } };
  return payload.app;
}

function postPublic(
  instance: InboxAppInstance,
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
) {
  return instance.app.request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  while (openInstances.length > 0) openInstances.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Error telemetry redaction, normalization & fingerprinting', () => {
  test('redacts query strings, Bearer tokens, CN mobile phones, and 18-digit ID cards', () => {
    const raw = [
      'Failed GET https://api.shop.test/v1/orders?token=secret_123&sig=xyz',
      'and /api/pay?key=999',
      'with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'phone 13812345678 (keep 99139000011110)',
      'id 11010119900101123X',
      'id2 440300199502145678',
    ].join('   \n  ');

    const clean = redactErrorText(raw, 500);
    expect(clean).not.toContain('secret_123');
    expect(clean).not.toContain('key=999');
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(clean).not.toContain('13812345678');
    expect(clean).not.toContain('11010119900101123X');
    expect(clean).not.toContain('440300199502145678');
    expect(clean).toContain('https://api.shop.test/v1/orders');
    expect(clean).toContain('/api/pay');
    expect(clean).toContain('Bearer <redacted>');
    expect(clean).toContain('138****5678');
    expect(clean).toContain('99139000011110');
    expect(clean).toContain('<id_masked>');
    expect(clean).not.toContain('\n');
  });

  test('sanitizes stacks by stripping noisy frames when app frames exist and falling back otherwise', () => {
    const mixedStack = [
      'TypeError: Failed Bearer top_secret_tok for 15900001234',
      '    at node:internal/process/task_queues:95:5',
      '    at compose (/app/node_modules/hono/dist/compose.js:22:17)',
      '    at run (unknown)',
      '    at calcOrder (https://shop.test/assets/orders.js?v=42:88:12)',
      '    at dispatch (bun:main:1:1)',
      '    at submitOrder (/app/src/orders/submit.ts:19:4)',
    ].join('\n');

    const cleaned = sanitizeErrorStack(mixedStack);
    expect(cleaned).toContain('Bearer <redacted>');
    expect(cleaned).toContain('159****1234');
    expect(cleaned).toContain('calcOrder (https://shop.test/assets/orders.js:88:12)');
    expect(cleaned).toContain('submitOrder (/app/src/orders/submit.ts:19:4)');
    expect(cleaned).not.toContain('node_modules');
    expect(cleaned).not.toContain('node:internal');
    expect(cleaned).not.toContain('bun:main');
    expect(cleaned).not.toContain('?v=42');
    expect(extractTopFrame(mixedStack)).toBe('calcOrder (/assets/orders.js:88:12)');

    const noisyOnly = [
      'Error: SQLITE_BUSY',
      ...Array.from({ length: 15 }, (_, i) => `    at step${i} (/app/node_modules/pkg/index.js:${i + 1}:1)`),
    ].join('\n');
    const fallback = sanitizeErrorStack(noisyOnly);
    expect(fallback.split('\n').length).toBe(12);
    expect(fallback).toContain('Error: SQLITE_BUSY');

    expect(extractTopFrame('handlePay@https://shop.test/src/pay.tsx?t=99:41:9\n')).toBe('handlePay (/src/pay.tsx:41:9)');
    expect(extractTopFrame('plain text without frames')).toBeNull();
  });

  test('normalizes routes, message templates, and computes deterministic SHA-256 fingerprints', () => {
    expect(
      normalizeErrorRoute(
        'https://erp.example.com/api/orders/550e8400-e29b-41d4-a716-446655440000/items/42/doc/deadbeef12/code/SO20261208001?token=abc#top',
      ),
    ).toBe('/api/orders/:id/items/:id/doc/:id/code/:id');
    expect(normalizeErrorRoute('/v1/admin/feedback/')).toBe('/v1/admin/feedback');

    const msgA = "Order 'SO20261208001' for 13812345678 (550e8400-e29b-41d4-a716-446655440000) commit a1b2c3d4 failed after 3012ms Bearer secretA";
    const msgB = "Order 'SO20261209999' for 15999998888 (11111111-2222-3333-4444-555555555555) commit 99887766 failed after 450ms Bearer secretB";
    const tmplA = normalizeMessageTemplate(msgA);
    expect(tmplA).toBe(normalizeMessageTemplate(msgB));
    expect(tmplA).toContain('<uuid>');
    expect(tmplA).toContain('<id>');
    expect(tmplA).toContain('<num>ms');
    expect(tmplA).toContain('Bearer <redacted>');

    const parts = {
      appId: 'erp-web',
      source: 'backend' as const,
      kind: 'http_5xx' as const,
      normalizedRoute: '/api/orders/:id',
      errorName: 'OrderError',
      topFrame: 'saveOrder (/app/src/orders.ts:42:9)',
      messageTemplate: '订单 <id> 保存失败: timeout <num>ms',
    };
    const rawKey = [
      parts.appId, parts.source, parts.kind, parts.normalizedRoute,
      parts.errorName, parts.topFrame, parts.messageTemplate,
    ].join('|');
    const expected = createHash('sha256').update(rawKey, 'utf8').digest('hex').slice(0, 16);
    expect(computeErrorFingerprint(parts)).toBe(expected);
  });

  test('parseErrorEventIngest validates boundaries and parseFeedbackSubmission preserves failedRequests.requestId', () => {
    expect(() => parseErrorEventIngest({
      appId: 'my-app', source: 'invalid_source', kind: 'http_5xx', route: '/orders', errorName: 'Error', message: 'boom',
    })).toThrow(BoundaryValidationError);
    expect(() => parseErrorEventIngest({
      appId: 'my-app', source: 'backend', kind: 'http_5xx', route: '/orders', errorName: 'Error', message: 'boom', ts: 'bad-ts',
    })).toThrow(BoundaryValidationError);

    expect(canTransitionErrorGroup('open', 'resolved')).toBe(true);
    expect(canTransitionErrorGroup('resolved', 'open')).toBe(true);
    expect(canTransitionErrorGroup('resolved', 'ignored')).toBe(false);

    const parsedFeedback = parseFeedbackSubmission({
      appId: 'my-app',
      message: '提交订单报 500',
      route: '/orders/42',
      viewport: { width: 1280, height: 800, dpr: 1 },
      diagnostics: {
        consoleErrors: [],
        failedRequests: [{
          ts: '2026-12-08T08:00:00.000Z',
          method: 'post',
          path: '/api/orders/42?secret=1',
          status: 500,
          durationMs: 250,
          requestId: '  req_trace_999  ',
        }],
      },
    });
    expect(parsedFeedback.diagnostics?.failedRequests[0]).toMatchObject({
      method: 'POST', path: '/api/orders/42', status: 500, requestId: 'req_trace_999',
    });
  });
});

describe('Shipbox Error Inbox HTTP endpoints & SQLite storage', () => {
  test('POST /v1/errors supports JSON and text/plain sendBeacon, enforces Origin, ingestKey, size, and rate limits', async () => {
    const { instance } = createTestEnv({ rateLimitMax: 3, rateLimitWindowMs: 60_000 });
    const app = await registerApp(instance, {
      appId: 'shop-web',
      name: 'Shop Web',
      allowedOrigins: ['https://shop.example.com'],
    });
    const okHeaders = { Origin: 'https://shop.example.com', 'X-Shipbox-Key': app.ingestKey, 'X-Real-IP': '10.0.0.1' };

    const okPreflight = await instance.app.request('/v1/errors?appId=shop-web', {
      method: 'OPTIONS',
      headers: { Origin: 'https://shop.example.com' },
    });
    expect(okPreflight.status).toBe(204);
    expect(okPreflight.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    expect((await instance.app.request('/v1/errors?appId=shop-web', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    })).status).toBe(403);

    const basePayload = {
      appId: 'shop-web',
      source: 'frontend',
      kind: 'unhandled_error',
      release: 'web-2026.12.08',
      route: 'https://shop.example.com/orders/12345?token=secret',
      errorName: 'TypeError',
      message: "Cannot read properties of undefined (reading 'amount') for 13812345678",
      stack: 'TypeError: boom\n    at renderOrder (https://shop.example.com/assets/app.js?v=1:44:9)',
      sessionHash: 'sess-alpha',
    };

    expect((await postPublic(instance, '/v1/errors', basePayload, { Origin: 'https://evil.example.com', 'X-Shipbox-Key': app.ingestKey })).status).toBe(403);
    expect((await postPublic(instance, '/v1/errors', basePayload, { Origin: 'https://shop.example.com', 'X-Shipbox-Key': 'sbk_wrong' })).status).toBe(401);
    expect((await postPublic(instance, '/v1/errors', basePayload, { ...okHeaders, 'Content-Type': 'application/octet-stream' })).status).toBe(415);

    const hugeRes = await postPublic(instance, '/v1/errors', { ...basePayload, message: 'x'.repeat(35 * 1024) }, okHeaders);
    expect(hugeRes.status).toBe(413);
    expect(hugeRes.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');

    const jsonRes = await postPublic(instance, '/v1/errors', basePayload, okHeaders);
    expect(jsonRes.status).toBe(201);
    expect(jsonRes.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    expect(jsonRes.headers.get('x-request-id')).toBeTruthy();
    const jsonBody = (await jsonRes.json()) as { ok: boolean; fingerprint: string; status: string; countTotal: number; regressed: boolean };
    expect(jsonBody).toMatchObject({ ok: true, status: 'open', countTotal: 1, regressed: false });

    const beaconRes = await postPublic(
      instance,
      '/v1/errors',
      {
        ...basePayload,
        ingestKey: app.ingestKey,
        route: 'https://shop.example.com/orders/99999?token=other',
        message: "Cannot read properties of undefined (reading 'amount') for 15999998888",
        sessionHash: 'sess-beta',
      },
      { Origin: 'https://shop.example.com', 'Content-Type': 'text/plain;charset=UTF-8', 'X-Real-IP': '10.0.0.1' },
    );
    expect(beaconRes.status).toBe(200);
    expect(await beaconRes.json()).toMatchObject({
      ok: true, fingerprint: jsonBody.fingerprint, status: 'open', countTotal: 2, regressed: false,
    });

    expect((await postPublic(instance, '/v1/errors', basePayload, okHeaders)).status).toBe(200);
    const limited = await postPublic(instance, '/v1/errors', basePayload, okHeaders);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  test('deduplication, count15m, uniqueSessions15m, 3-sample ring cap, and regression reopening on new release', async () => {
    const { instance } = createTestEnv();
    const now = Date.now();
    const postAdminError = (payload: Record<string, unknown>) =>
      instance.app.request('/v1/admin/errors', { method: 'POST', headers: adminHeaders(), body: JSON.stringify(payload) });

    const base = {
      appId: 'billing-api',
      source: 'backend',
      kind: 'http_5xx',
      release: 'v1.0.0',
      route: '/api/invoices/1001',
      method: 'POST',
      status: 500,
      errorName: 'InvoiceError',
      message: 'Invoice SO20261208001 lock timeout after 1200ms',
      stack: 'InvoiceError: lock timeout\n    at lockInvoice (/app/src/billing.ts:55:11)',
    };

    const r1 = await postAdminError({ ...base, requestId: 'req_inv_1', sessionHash: 's0', ts: new Date(now - 25 * 60_000).toISOString() });
    expect(r1.status).toBe(201);
    const { fingerprint } = (await r1.json()) as { fingerprint: string };

    expect((await postAdminError({ ...base, route: '/api/invoices/1002', message: 'Invoice SO20261208002 lock timeout after 1500ms', requestId: 'req_inv_2', sessionHash: 's1', ts: new Date(now - 5 * 60_000).toISOString() })).status).toBe(200);
    await postAdminError({ ...base, route: '/api/invoices/1003', message: 'Invoice SO20261208003 lock timeout after 1600ms', requestId: 'req_inv_3', sessionHash: 's1', ts: new Date(now - 2 * 60_000).toISOString() });
    await postAdminError({ ...base, route: '/api/invoices/1004', message: 'Invoice SO20261208004 lock timeout after 1700ms', requestId: 'req_inv_4', sessionHash: 's2', ts: new Date(now - 60_000).toISOString() });

    const { group } = (await (await instance.app.request(`/v1/admin/errors/${fingerprint}`, { headers: adminHeaders() })).json()) as { group: ErrorGroupDetail };
    expect(group.countTotal).toBe(4);
    expect(group.count15m).toBe(3);
    expect(group.uniqueSessions15m).toBe(2);
    expect(group.samples.map((s) => s.requestId)).toEqual(['req_inv_4', 'req_inv_3', 'req_inv_2']);

    const viaReq = (await (await instance.app.request('/v1/admin/errors/req_inv_1', { headers: adminHeaders() })).json()) as { group: ErrorGroupDetail };
    expect(viaReq.group.fingerprint).toBe(fingerprint);

    const resolveRes = await instance.app.request(`/v1/admin/errors/${fingerprint}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ status: 'resolved', resolvedInRelease: 'v1.0.1', workOrderId: 'WO-42' }),
    });
    expect(resolveRes.status).toBe(200);
    expect(((await resolveRes.json()) as { group: ErrorGroupDetail }).group).toMatchObject({
      status: 'resolved', resolvedInRelease: 'v1.0.1', workOrderId: 'WO-42',
    });

    expect((await instance.app.request(`/v1/admin/errors/${fingerprint}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ status: 'ignored' }),
    })).status).toBe(409);

    expect(await (await postAdminError({ ...base, release: 'v1.0.1', ts: new Date(now - 30_000).toISOString() })).json()).toMatchObject({
      ok: true, fingerprint, status: 'resolved', countTotal: 5, regressed: false,
    });
    expect(await (await postAdminError({ ...base, release: 'unknown', ts: new Date(now - 20_000).toISOString() })).json()).toMatchObject({
      ok: true, fingerprint, status: 'resolved', countTotal: 6, regressed: false,
    });
    expect(await (await postAdminError({ ...base, release: 'v1.0.2', ts: new Date(now - 10_000).toISOString() })).json()).toMatchObject({
      ok: true, fingerprint, status: 'open', countTotal: 7, regressed: true,
    });

    const afterRegress = (await (await instance.app.request(`/v1/admin/errors/${fingerprint}`, { headers: adminHeaders() })).json()) as { group: ErrorGroupDetail };
    expect(afterRegress.group).toMatchObject({ status: 'open', firstRelease: 'v1.0.0', lastRelease: 'v1.0.2' });
  });

  test('admin error list filtering, auth guard, 404 handling, and 7-day request index pruning', async () => {
    const { instance } = createTestEnv();

    expect((await instance.app.request('/v1/admin/errors')).status).toBe(401);
    expect((await instance.app.request('/v1/admin/errors/missing', { headers: adminHeaders() })).status).toBe(404);
    expect((await instance.app.request('/v1/admin/errors/missing', {
      method: 'PATCH', headers: adminHeaders(), body: JSON.stringify({ status: 'ignored' }),
    })).status).toBe(404);

    const now = Date.now();
    instance.store.ingestErrorEvent({
      appId: 'app-a', source: 'worker', kind: 'unhandled_rejection', route: '/jobs/sync',
      errorName: 'SyncError', message: 'sync failed', requestId: 'req_ancient_8d',
      ts: new Date(now - 8 * 24 * 60 * 60_000).toISOString(),
    });
    instance.store.ingestErrorEvent({
      appId: 'app-a', source: 'backend', kind: 'http_5xx', route: '/api/orders',
      errorName: 'DbError', message: 'deadlock', requestId: 'req_fresh_1',
      ts: new Date(now - 60_000).toISOString(),
    });
    instance.store.ingestErrorEvent({
      appId: 'app-b', source: 'gateway', kind: 'http_5xx', route: '/gw/pay',
      errorName: 'UpstreamError', message: '502 bad gateway',
      ts: new Date(now - 30_000).toISOString(),
    });

    expect(instance.store.getErrorGroupByKey('req_ancient_8d')).toBeNull();
    expect(instance.store.getErrorGroupByKey('req_fresh_1')?.errorName).toBe('DbError');

    const filteredRes = await instance.app.request(
      `/v1/admin/errors?appId=app-a&source=backend&status=open&since=${encodeURIComponent(new Date(now - 5 * 60_000).toISOString())}&limit=10`,
      { headers: adminHeaders() },
    );
    expect(filteredRes.status).toBe(200);
    const { items } = (await filteredRes.json()) as { items: ErrorGroupSummary[] };
    expect(items.length).toBe(1);
    expect(items[0]!.errorName).toBe('DbError');

    const relRes = await instance.app.request('/v1/admin/errors?since=1h', { headers: adminHeaders() });
    expect(((await relRes.json()) as { items: ErrorGroupSummary[] }).items.length).toBe(2);
    expect((await instance.app.request('/v1/admin/errors?limit=999', { headers: adminHeaders() })).status).toBe(400);
  });

  test('GET /v1/admin/feedback/:id enriches correlatedErrors via top-level & evidence requestId and route ±2m fallback', async () => {
    const { instance } = createTestEnv();
    const app = await registerApp(instance, {
      appId: 'erp-app',
      name: 'ERP',
      allowedOrigins: ['https://erp.example.com'],
    });
    const fbHeaders = { Origin: 'https://erp.example.com', 'X-Shipbox-Key': app.ingestKey };
    const now = Date.now();

    const topErr = instance.store.ingestErrorEvent({
      appId: 'erp-app', source: 'backend', kind: 'http_5xx', release: 'v2.4.0', requestId: 'req_top_500',
      route: '/api/orders/777', method: 'POST', status: 500, errorName: 'InventoryError', message: 'SKU stock negative',
      stack: 'InventoryError: SKU stock negative\n    at reserveStock (/app/src/inventory.ts:71:9)',
      ts: new Date(now - 10_000).toISOString(),
    });
    const evErr = instance.store.ingestErrorEvent({
      appId: 'erp-app', source: 'gateway', kind: 'http_5xx', release: 'v2.4.0', requestId: 'req_ev_502',
      route: '/api/payments/888', method: 'POST', status: 502, errorName: 'GatewayTimeout', message: 'Payment upstream timeout',
      ts: new Date(now - 5_000).toISOString(),
    });

    const submitRes = await postPublic(instance, '/v1/feedback', {
      appId: 'erp-app',
      message: '下单和支付都报错了',
      route: '/orders/777',
      viewport: { width: 1280, height: 800, dpr: 1 },
      diagnostics: {
        consoleErrors: [],
        failedRequests: [{ ts: new Date(now - 10_000).toISOString(), method: 'POST', path: '/api/orders/777', status: 500, requestId: 'req_top_500' }],
      },
      items: [{
        kind: 'text',
        route: '/orders/777',
        note: '第二步支付失败',
        diagnostics: {
          consoleErrors: [],
          failedRequests: [{ ts: new Date(now - 5_000).toISOString(), method: 'POST', path: '/api/payments/888', status: 502, requestId: 'req_ev_502' }],
        },
      }],
    }, fbHeaders);
    expect(submitRes.status).toBe(201);
    const { id: threadId } = (await submitRes.json()) as { id: string };

    const { feedback } = (await (await instance.app.request(`/v1/admin/feedback/${threadId}`, { headers: adminHeaders() })).json()) as { feedback: FeedbackDetailRecord };
    expect(feedback.diagnostics.correlatedErrors?.map((e) => e.requestId).sort()).toEqual(['req_ev_502', 'req_top_500']);
    expect(feedback.diagnostics.correlatedErrors?.find((e) => e.requestId === 'req_top_500')?.topFrame).toContain('reserveStock');

    await instance.app.request(`/v1/admin/feedback/${threadId}`, { headers: adminHeaders() });
    expect(instance.store.getErrorGroupByKey(topErr.group.fingerprint)?.linkedThreadIds).toEqual([threadId]);
    expect(instance.store.getErrorGroupByKey(evErr.group.fingerprint)?.linkedThreadIds).toEqual([threadId]);

    for (let i = 1; i <= 4; i += 1) {
      instance.store.ingestErrorEvent({
        appId: 'erp-app', source: 'backend', kind: 'http_5xx', release: 'v2.4.0',
        route: `/checkout/${1000 + i}`, errorName: `CheckoutErr${i}`, message: `checkout failure variant ${i}`,
        ts: new Date(now - i * 15_000).toISOString(),
      });
    }
    instance.store.ingestErrorEvent({
      appId: 'erp-app', source: 'backend', kind: 'http_5xx', release: 'v2.4.0',
      route: '/checkout/999', errorName: 'StaleCheckoutErr', message: 'stale checkout error',
      ts: new Date(now - 10 * 60_000).toISOString(),
    });
    instance.store.ingestErrorEvent({
      appId: 'erp-app', source: 'frontend', kind: 'unhandled_error', release: 'v2.4.0',
      route: '/checkout/999', errorName: 'FrontendCheckoutErr', message: 'frontend click error',
      ts: new Date(now - 5_000).toISOString(),
    });

    const { id: routeThreadId } = (await (await postPublic(instance, '/v1/feedback', {
      appId: 'erp-app', message: '结算页报 500', route: '/checkout/5555', viewport: { width: 1280, height: 800, dpr: 1 },
    }, fbHeaders)).json()) as { id: string };
    const routeDetail = (await (await instance.app.request(`/v1/admin/feedback/${routeThreadId}`, { headers: adminHeaders() })).json()) as { feedback: FeedbackDetailRecord };
    const correlated = routeDetail.feedback.diagnostics.correlatedErrors ?? [];
    expect(correlated.length).toBe(3);
    expect(correlated.every((c) => c.source === 'backend' && c.kind === 'http_5xx')).toBe(true);
    expect(correlated.some((c) => c.errorName === 'StaleCheckoutErr' || c.errorName === 'FrontendCheckoutErr')).toBe(false);

    const { id: cleanThreadId } = (await (await postPublic(instance, '/v1/feedback', {
      appId: 'erp-app', message: '希望加个导出按钮', route: '/reports/export', viewport: { width: 1280, height: 800, dpr: 1 },
    }, fbHeaders)).json()) as { id: string };
    const cleanDetail = (await (await instance.app.request(`/v1/admin/feedback/${cleanThreadId}`, { headers: adminHeaders() })).json()) as { feedback: FeedbackDetailRecord };
    expect(cleanDetail.feedback.diagnostics.correlatedErrors).toBeUndefined();
  });

  test('shipbox-server attaches X-Request-Id and app.onError logs redacted JSON and records 500 into Error Inbox', async () => {
    const { instance } = createTestEnv();
    instance.app.get('/__test/boom/:id', () => {
      throw new TypeError(
        'Upstream crash at https://internal.local/pay?apiKey=secret_abc with Bearer jwt_super_secret for 13812345678',
      );
    });

    const healthRes = await instance.app.request('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('x-request-id')).toMatch(/^req_[0-9a-f]{12}$/);

    const loggedLines: string[] = [];
    const errorSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      loggedLines.push(args.map(String).join(' '));
    });

    try {
      const boomRes = await instance.app.request('/__test/boom/98765', { headers: { 'X-Request-Id': 'req_self_boom_1' } });
      expect(boomRes.status).toBe(500);
      expect(boomRes.headers.get('x-request-id')).toBe('req_self_boom_1');
      expect(await boomRes.json()).toEqual({
        ok: false, code: 'internal_error', error: 'Internal server error', requestId: 'req_self_boom_1',
      });
    } finally {
      errorSpy.mockRestore();
    }

    expect(loggedLines.length).toBe(1);
    const parsedLog = JSON.parse(loggedLines[0]!) as Record<string, unknown>;
    expect(parsedLog).toMatchObject({
      level: 'error', event: 'shipbox_server_error', requestId: 'req_self_boom_1',
      method: 'GET', route: '/__test/boom/:id', status: 500, errorName: 'TypeError',
    });
    expect(String(parsedLog.message)).not.toContain('secret_abc');
    expect(String(parsedLog.message)).not.toContain('jwt_super_secret');
    expect(String(parsedLog.message)).not.toContain('13812345678');
    expect(String(parsedLog.message)).toContain('Bearer <redacted>');
    expect(String(parsedLog.message)).toContain('138****5678');

    const { group } = (await (await instance.app.request('/v1/admin/errors/req_self_boom_1', { headers: adminHeaders() })).json()) as { group: ErrorGroupDetail };
    expect(group).toMatchObject({
      appId: 'shipbox-server', source: 'backend', kind: 'http_5xx', route: '/__test/boom/:id', errorName: 'TypeError', countTotal: 1,
    });
    expect(group.samples[0]?.requestId).toBe('req_self_boom_1');
    expect(group.samples[0]?.message).not.toContain('jwt_super_secret');
    expect(group.samples[0]?.message).not.toContain('secret_abc');
    expect(group.samples[0]?.message).not.toContain('13812345678');
  });
  test('slow_interaction RUM kind: accepted into existing DB without migration, groups by route + metric ignoring ms/counts', async () => {
    const { dir, instance } = createTestEnv();
    const post = (inst: InboxAppInstance, payload: Record<string, unknown>) =>
      inst.app.request('/v1/admin/errors', { method: 'POST', headers: adminHeaders(), body: JSON.stringify(payload) });
    const base = { appId: 'erp-web', source: 'frontend', kind: 'slow_interaction', route: '/orders' };
    const pre = await post(instance, { ...base, kind: 'http_5xx', errorName: 'Error', message: 'pre-existing row' });
    expect(pre.status).toBe(201);
    instance.close();
    openInstances.splice(openInstances.indexOf(instance), 1);

    const reopened = createInboxApp({ dataDir: path.join(dir, 'data'), adminToken: ADMIN_TOKEN });
    openInstances.push(reopened);
    const a = await post(reopened, { ...base, errorName: 'longtask', message: 'longtask 400-800ms: 612ms, nodes=1234, closedPopovers=350' });
    const b = await post(reopened, { ...base, errorName: 'longtask', message: 'longtask 800-1500ms: 901ms, nodes=1300, closedPopovers=350' });
    const c = await post(reopened, { ...base, errorName: 'slow_capture', message: 'slow capture >1500ms: 1800ms, nodes=1234, closedPopovers=350' });
    expect([a.status, b.status, c.status]).toEqual([201, 200, 201]);
    const fpA = ((await a.json()) as { fingerprint: string }).fingerprint;
    expect(((await b.json()) as { fingerprint: string }).fingerprint).toBe(fpA);
    expect(((await c.json()) as { fingerprint: string }).fingerprint).not.toBe(fpA);

    const list = (await (await reopened.app.request('/v1/admin/errors?appId=erp-web', { headers: adminHeaders() })).json()) as { items: ErrorGroupSummary[] };
    expect(list.items.map((g) => g.kind).sort()).toEqual(['http_5xx', 'slow_interaction', 'slow_interaction']);
    expect((await post(reopened, { ...base, kind: 'bogus', errorName: 'x', message: 'm' })).status).toBe(400);
  });

  test('feedback submission preserves diagnostics.captureWarning end-to-end when screenshot capture degrades', async () => {
    const { instance } = createTestEnv();
    const app = await registerApp(instance, {
      appId: 'erp-app',
      name: 'ERP',
      allowedOrigins: ['https://erp.example.com'],
    });
    const submitRes = await postPublic(instance, '/v1/feedback', {
      appId: 'erp-app',
      message: '排档页希望加预案标记',
      route: '/schedule',
      viewport: { width: 1920, height: 992, dpr: 1 },
      diagnostics: {
        consoleErrors: [],
        failedRequests: [],
        captureWarning: 'screenshot_capture_timeout (8012ms)',
      },
    }, { Origin: 'https://erp.example.com', 'X-Shipbox-Key': app.ingestKey });
    expect(submitRes.status).toBe(201);
    const { id } = (await submitRes.json()) as { id: string };
    const detail = (await (await instance.app.request(`/v1/admin/feedback/${id}`, { headers: adminHeaders() })).json()) as {
      feedback: FeedbackDetailRecord;
    };
    expect(detail.feedback.hasScreenshot).toBe(false);
    expect(detail.feedback.diagnostics.captureWarning).toBe('screenshot_capture_timeout (8012ms)');
  });
});

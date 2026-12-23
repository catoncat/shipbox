import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseErrorEventIngest } from '@shipbox/core';
import { createInboxApp } from '../../server/src/app';
import type { ErrorFamily } from '../src/error-families';
import { createInboxAdminClient } from '../src/inbox-client';
import { controlApi, TestStore } from './worker-fixture';

test('one cause is one row across request ids, builds and pages, and closing it closes every occurrence', async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'errors-'));
  const origin = 'https://example.test', adminToken = 'local-errors-admin';
  const cloud = createInboxApp({
    dataDir: homeDir, adminToken, initialApps: ['shop', 'studio'].map(appId => ({ appId, name: appId, allowedOrigins: [origin] })),
  });
  const inbox = createInboxAdminClient(origin, adminToken, ((url: string, init?: RequestInit) => cloud.app.request(url, init)) as typeof fetch);
  using store = new TestStore();
  using api = controlApi(store, { errorInbox: inbox.errors, loadConfig: () => ({ repoPaths: { shop: '/s', studio: '/t' } }) });
  const start = Date.now() - 3600_000;
  let at = 0;
  const report = (appId: string, fields: object) => cloud.store.ingestErrorEvent(parseErrorEventIngest({
    appId, source: 'backend', kind: 'http_5xx', errorName: 'InferenceError', route: '/api/inference', release: 'v1',
    ts: new Date(start + 1000 * at++).toISOString(), ...fields,
  }));
  const job = (i: number, reason: string) => `gpt-image-2 req_${(i * 7919 + 0xf7000).toString(16)}cd${i}e3 #${i} 故事线 ${i % 9} (${i}): ${reason}`;
  const list = async (query = '') => (await api.get('errors' + query)).data as unknown as { items: ErrorFamily[]; partial: boolean };
  try {
    // More occurrences than one inbox page.
    for (let i = 0; i < 300; i++) report('studio', { message: job(i, 'upstream timeout'), kind: i % 2 ? 'network_fail' : 'http_5xx' });
    report('studio', { message: job(1, 'image rejected') });
    const page = { source: 'frontend', kind: 'render_crash', errorName: 'TypeError' };
    report('shop', { ...page, route: '/cart', message: 'Failed to fetch module: /assets/Cart-C5wasU3c.js', stack: 'TypeError: x\n    at a (/assets/main-AAAA1111.js:1:2)' });
    report('shop', { ...page, route: '/home', message: 'Failed to fetch module: /assets/Cart-Dk29sLq1.js', stack: 'TypeError: x\n    at b (/assets/main-BBBB2222.js:9:9)' });
    report('shop', { ...page, route: '/home', message: 'Failed to fetch module: /assets/Menu-Dk29sLq1.js' });
    report('shop', { ...page, kind: 'slow_interaction', route: '/home', message: 'longtask 900ms' });
    for (const status of [502, 503]) report('shop', { source: 'frontend', errorName: 'HTTP ' + status, message: `GET /api/x failed with HTTP ${status}` });
    // The same words from two server operations are two problems.
    for (const route of ['/api/a', '/api/b']) report('shop', { route, message: '请稍后重试' });

    const shop = await list('?app=shop');
    expect(shop.partial).toBe(false);
    expect(shop.items.map(i => [i.title, i.count, i.routes])).toEqual([
      ['请稍后重试', 1, ['/api/b']],
      ['请稍后重试', 1, ['/api/a']],
      ['GET /api/x failed with HTTP 503', 1, ['/api/inference']],
      ['GET /api/x failed with HTTP 502', 1, ['/api/inference']],
      ['Failed to fetch module: /assets/Menu-….js', 1, ['/home']],
      ['Failed to fetch module: /assets/Cart-….js', 2, ['/home', '/cart']],
    ]);

    // A busy project must not push a quiet one off the shared list.
    const all = await list();
    expect(all.partial).toBe(true);
    expect(all.items.map(i => i.appId)).toEqual([...Array(6).fill('shop'), 'studio', 'studio']);
    const timeout = all.items.find(i => i.title.endsWith('upstream timeout'))!;
    expect((await api.get('errors/' + timeout.fingerprint)).data.item).toMatchObject({ message: job(299, 'upstream timeout') });

    expect((await api.post(`errors/${timeout.fingerprint}/resolve`)).data.resolved).toBeGreaterThan(200);
    expect((await list('?app=studio')).items.map(i => i.title)).toEqual(['gpt-image-… …: image rejected']);
    report('studio', { message: job(3, 'upstream timeout'), kind: 'network_fail' });
    expect((await list('?app=studio')).items).toHaveLength(2);
    expect((await api.post('errors/missing/resolve')).status).toBe(404);
  } finally {
    cloud.store.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

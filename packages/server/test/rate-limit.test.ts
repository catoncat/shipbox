import { expect, test } from 'bun:test';
import path from 'node:path';
import { SlidingWindowRateLimiter } from '../src/rate-limit';
import { appId, openInbox, origin } from './helpers';

test('request throttling is per client and expires without retaining idle addresses', async () => {
  using inbox = openInbox({ rateLimitMax: 2, rateLimitWindowMs: 60_000 });
  const report = (forwardedFor: string, peer = '127.0.0.1', headers = {}) => inbox.app.request('/v1/feedback', {
    method: 'POST',
    headers: { ...inbox.visitor, 'Content-Type': 'application/json', 'X-Forwarded-For': forwardedFor, ...headers },
    body: JSON.stringify({ appId, message: 'Page error', route: '/orders', viewport: { width: 1280, height: 800, dpr: 1 } }),
  }, { requestIP: () => ({ address: peer }) });
  for (let i = 0; i < 2; i++) expect((await report('203.0.113.1')).status).toBe(201);
  const blocked = await report('203.0.113.1');
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(blocked.headers.get('access-control-allow-origin')).toBe(origin);
  expect((await report('203.0.113.2')).status).toBe(201);
  // Behind the local proxy, entries and headers the client supplied do not open a new quota.
  expect((await report('198.51.100.1, 203.0.113.1', '::ffff:127.0.0.1', { 'X-Real-IP': '198.51.100.2' })).status).toBe(429);
  // A client that connects directly is counted by its own address, whatever it claims.
  for (let i = 0; i < 2; i++) expect((await report(`198.51.100.${i}`, '192.0.2.7')).status).toBe(201);
  expect((await report('198.51.100.9', '192.0.2.7')).status).toBe(429);
  expect((await report('198.51.100.9', '192.0.2.8')).status).toBe(201);
  // In a container the proxy is not on loopback, and the operator vouches for it.
  process.env.SHIPBOX_TRUST_PROXY = '1';
  try { expect((await report('198.51.100.9, 203.0.113.9', '192.0.2.7')).status).toBe(201); }
  finally { delete process.env.SHIPBOX_TRUST_PROXY; }

  let now = 1_000_000;
  const limiter = new SlidingWindowRateLimiter({ maxRequests: 2, windowMs: 10_000, maxKeys: 16, now: () => now });
  limiter.consume('a');
  now += 2000;
  limiter.consume('a');
  expect(limiter.consume('a')).toMatchObject({ allowed: false, retryAfterSeconds: 8 });
  now += 8001;
  expect(limiter.consume('a').allowed).toBe(true);
  for (let i = 0; i < 20; i++) limiter.consume('client-' + i);
  expect(limiter.size).toBeLessThanOrEqual(16);
  now += 20_000;
  limiter.consume('fresh');
  expect(limiter.size).toBe(1);
});

test('production cannot start without an admin token', () => {
  const proc = Bun.spawnSync([process.execPath, path.resolve(import.meta.dir, '../src/main.ts')], {
    env: { ...process.env, NODE_ENV: 'production', SHIPBOX_ADMIN_TOKEN: '' },
  });
  expect(proc.exitCode).toBe(1);
  expect(proc.stderr.toString()).toContain('SHIPBOX_ADMIN_TOKEN');
});

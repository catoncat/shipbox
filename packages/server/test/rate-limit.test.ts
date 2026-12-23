import { expect, test } from 'bun:test';
import path from 'node:path';
import { SlidingWindowRateLimiter } from '../src/rate-limit';
import { openInbox, origin } from './helpers';

test('request throttling is per client and expires without retaining idle addresses', async () => {
  using inbox = openInbox({ rateLimitMax: 2, rateLimitWindowMs: 60_000 });
  const report = (ip: string) => inbox.submit('Page error', {}, { ...inbox.visitor, 'X-Real-IP': ip });
  for (let i = 0; i < 2; i++) expect((await report('203.0.113.1')).status).toBe(201);
  const blocked = await report('203.0.113.1');
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(blocked.headers.get('access-control-allow-origin')).toBe(origin);
  expect((await report('203.0.113.2')).status).toBe(201);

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

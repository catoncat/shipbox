import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { SlidingWindowRateLimiter } from '../src/rate-limit';

describe('SlidingWindowRateLimiter & server entrypoint guards', () => {
  test('Sliding window expires old hits and auto-prunes stale keys', () => {
    let clock = 1_000_000;
    const limiter = new SlidingWindowRateLimiter({
      maxRequests: 2,
      windowMs: 10_000,
      maxKeys: 16,
      now: () => clock,
    });

    expect(limiter.consume('app-a:1.1.1.1').allowed).toBe(true);
    clock += 2_000;
    expect(limiter.consume('app-a:1.1.1.1').allowed).toBe(true);

    const blocked = limiter.consume('app-a:1.1.1.1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(8);

    clock += 8_001;
    expect(limiter.consume('app-a:1.1.1.1').allowed).toBe(true);

    for (let i = 0; i < 20; i += 1) {
      limiter.consume(`app-a:10.0.0.${i}`);
    }
    expect(limiter.size).toBeLessThanOrEqual(16);

    clock += 20_000;
    limiter.consume('app-a:fresh');
    expect(limiter.size).toBe(1);
  });

  test('Production entrypoint fails fast when SHIPBOX_ADMIN_TOKEN is missing', () => {
    const proc = Bun.spawnSync(['bun', 'run', 'packages/server/src/main.ts'], {
      cwd: path.resolve(import.meta.dir, '../../..'),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        SHIPBOX_ADMIN_TOKEN: '',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain('SHIPBOX_ADMIN_TOKEN');
  });
});

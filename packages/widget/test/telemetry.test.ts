import { expect, test } from 'bun:test';
import { parseErrorEventIngest } from '../../core/src/error-validation';
import { installDiagnosticsCollector, type CriticalErrorEvent } from '../src/diagnostics';
import { createErrorBeacon } from '../src/error-beacon';
import { createPerfObserver } from '../src/perf-observer';
import { browser, event, flush, options, override } from './browser';

function beacons() {
  const sent: Record<string, unknown>[] = [];
  const urls: string[] = [];
  const spy = override(navigator, 'sendBeacon', (url: string, data: string) => {
    urls.push(url);
    sent.push(JSON.parse(data));
    return true;
  });
  return { sent, urls, ...spy };
}

function diagnostics() {
  const events: CriticalErrorEvent[] = [];
  const collector = installDiagnosticsCollector({ onCriticalError: e => events.push(e) });
  return { ...collector, events, [Symbol.dispose]: collector.uninstall };
}

test('diagnostics keep actionable request IDs but only app server failures trigger passive reports', async () => {
  using fx = browser();
  using _quiet = override(console, 'error', () => {});
  const longId = 'r'.repeat(160);
  const replies = [
    ...[200, 302, 304, 400, 502, 500].map(status => new Response(null, { status, headers: { 'X-Request-Id': longId } })),
    new Error('offline'), new DOMException('cancelled', 'AbortError'),
  ];
  const fetch = async () => {
    const next = replies.shift()!;
    if (next instanceof Error) throw next;
    return next;
  };
  using _network = override(fx.window, 'fetch', fetch);
  const original = fx.window.fetch;
  using a = diagnostics();
  using b = diagnostics();
  const seen: CriticalErrorEvent[] = [];
  const unsubscribe = b.subscribeCriticalError(e => seen.push(e));
  for (const url of ['/ok', '/redirect', '/cached', '/bad?token=secret', '/api/orders', '/v1/feedback']) {
    await fx.window.fetch(url);
  }
  await expect(fx.window.fetch('/offline')).rejects.toThrow('offline');
  await expect(fx.window.fetch('/cancelled')).rejects.toThrow('cancelled');
  console.error('GET /api/orders?token=secret failed');
  expect(a.snapshot().failedRequests.map(r => [r.path, r.status])).toEqual([
    ['/bad', 400], ['/api/orders', 502], ['/v1/feedback', 500], ['/offline', 0],
  ]);
  expect(a.snapshot().consoleErrors[0]?.message).toBe('GET /api/orders?token=secret failed');
  expect(a.events).toMatchObject([{ route: '/api/orders', status: 502, requestId: longId.slice(0, 120) }]);
  expect(seen).toEqual(a.events);
  unsubscribe();
  a.uninstall();
  fx.window.dispatchEvent(event('error', { message: 'runtime error', error: new Error('runtime error') }));
  expect(seen).toHaveLength(1);
  expect(a.events).toHaveLength(1);
  expect(b.events).toHaveLength(2);
  b.uninstall();
  expect(fx.window.fetch).toBe(original);
});

test('widget reports critical exceptions and manual crashes with role only, and all payloads validate on intake', async () => {
  using fx = browser();
  using wire = beacons();
  const raw = fx.window.fetch;
  using _network = override(fx.window, 'fetch', async (url: string, init?: RequestInit) => {
    if (!url.startsWith('/api/')) return raw(url, init);
    return new Response(null, { status: 503, headers: { 'X-Request-Id': 'req_503' } });
  });
  const handle = await fx.mount({
    release: 'git_abc', getContext: () => ({ user: 'Alice', role: 'operator', shop: 'East', extra: { phone: '13800138000' } }),
  });
  await fx.window.fetch('/api/orders?token=secret', { method: 'POST' });
  fx.window.dispatchEvent(event('error', { filename: 'https://app.test/main.js?secret', message: 'price not defined', error: new ReferenceError('price not defined') }));
  fx.window.dispatchEvent(event('unhandledrejection', { reason: new Error('Promise boom') }));
  handle.setContext({ user: 'Bob', role: 'store_admin', shop: 'West' });
  handle.reportError(new TypeError('Render failed'), { route: '/schedule/42' });
  const parsed = wire.sent.map(parseErrorEventIngest);
  expect(parsed.map(p => p.kind)).toEqual(['http_5xx', 'unhandled_error', 'unhandled_rejection', 'render_crash']);
  expect(parsed[0]).toMatchObject({ requestId: 'req_503', status: 503, method: 'POST', actorRole: 'operator' });
  expect(parsed[3]).toMatchObject({ actorRole: 'store_admin', release: 'git_abc' });
  expect(new Set(wire.urls)).toEqual(new Set([options.endpoint + '/v1/errors']));
  expect(JSON.stringify(wire.sent)).not.toMatch(/Alice|Bob|East|West|13800138000|secret/);
  expect(fx.requests('/v1/feedback')).toHaveLength(0);
  handle.destroy();
  fx.window.dispatchEvent(event('error', { message: 'after destroy' }));
  expect(wire.sent).toHaveLength(4);
});

test('extension noise and self-endpoint failures are ignored, original reports deduplicate for five minutes', () => {
  using fx = browser();
  using wire = beacons();
  using _storage = override(fx.window, 'sessionStorage', fx.window.localStorage);
  let now = Date.now();
  const beacon = createErrorBeacon({ ...options, now: () => now });
  const crash = { kind: 'unhandled_error' as const, errorName: 'Error', message: 'Crash', route: '/checkout?coupon=vip' };
  for (const protocol of ['chrome-extension', 'moz-extension', 'safari-web-extension', 'safari-extension']) {
    const filename = protocol + '://xyz/hook.js';
    expect(beacon.reportEvent({ ...crash, filename })).toBe(false);
    expect(beacon.reportEvent({ ...crash, stack: 'at inject (' + filename + ':12:4)' })).toBe(false);
  }
  expect(beacon.reportEvent({ ...crash, message: 'Script error.' })).toBe(false);
  for (const route of ['/v1/errors', '/v1/feedback', '/v1/assets']) {
    expect(beacon.reportEvent({ ...crash, kind: 'http_5xx', status: 500, route })).toBe(false);
  }
  expect(wire.sent).toHaveLength(0);
  const report = (token: string) => beacon.reportEvent({
    ...crash,
    message: `GET https://example.test/a?token=${token} Bearer A123456789 13812345678 11010519900101123X`,
    stack: 'Error: bob@corp.io\n    onClick@app.js:12:4\n    at send (https://example.test/main.js?v=secret:99:2)',
  });
  expect(report('secret')).toBe(true);
  now += 299_999;
  expect(report('other')).toBe(false);
  now += 1;
  expect(report('other')).toBe(true);
  const first = wire.sent[0]!;
  expect(first).toMatchObject({ route: '/checkout', sessionHash: fx.localStorage.get('shipbox_err_sid_v1') });
  const [a, b] = wire.sent.map(parseErrorEventIngest);
  expect(a!.message).toBe('GET https://example.test/a?token=secret Bearer A123456789 13812345678 11010519900101123X');
  expect(a!.stack).toBe('Error: bob@corp.io\n    onClick@app.js:12:4\n    at send (https://example.test/main.js?v=secret:99:2)');
  expect(a!.fingerprint).toBe(b!.fingerprint);
  expect(parseErrorEventIngest({ ...first, appId: 'other-app' }).fingerprint).not.toBe(a!.fingerprint);
  expect(parseErrorEventIngest({ ...first, release: 'new-version' }).fingerprint).toBe(a!.fingerprint);

  for (let i = 0; i < 100; i++) beacon.reportEvent({ ...crash, message: 'Distinct failure ' + i });
  expect(report('other')).toBe(true);
  expect(wire.sent).toHaveLength(103);
});

test('blocked session storage and an unavailable beacon fall back to raw keepalive fetch without recursion', async () => {
  using fx = browser();
  Object.defineProperty(fx.window, 'sessionStorage', { get() { throw new Error('blocked'); } });
  const sent: RequestInit[] = [];
  using _network = override(fx.window, 'fetch', async (_url: string, init: RequestInit) => {
    sent.push(init);
    return new Response(null, { status: 503 });
  });
  using collector = diagnostics();
  const beacon = createErrorBeacon({ ...options, getFetch: () => collector.getRawFetch() });
  for (const enabled of [true, false]) {
    using _spy = override(navigator, 'sendBeacon', enabled ? () => false : undefined);
    expect(beacon.reportManualError(new Error('render failure ' + enabled))).toBe(true);
  }
  await flush();
  expect(sent).toHaveLength(2);
  for (const init of sent) {
    expect(init).toMatchObject({ method: 'POST', keepalive: true, headers: { 'content-type': 'text/plain;charset=UTF-8' } });
    expect(parseErrorEventIngest(JSON.parse(String(init.body))).sessionHash).toMatch(/^[0-9a-f]{16}$/);
  }
  expect(collector.snapshot().failedRequests).toHaveLength(0);
});

test('the script embedding contract propagates release but explicitly muted installs cannot report', async () => {
  using fx = browser();
  using wire = beacons();
  const script = fx.document.createElement('script');
  script.src = options.endpoint + '/widget.js';
  Object.assign(script.dataset, { app: options.appId, key: 'key', release: 'rel_42', mode: 'menu' });
  fx.document.currentScript = script as never;
  for (const enabled of [true, false]) {
    script.dataset.errorReporting = String(enabled);
    await import(`../src/auto-script.ts?telemetry-${enabled}`);
    const api = fx.window.ShipboxFeedback!;
    api.reportError(new Error('Global crash ' + enabled), { route: '/settings' });
    api.destroy();
  }
  expect(wire.sent).toMatchObject([{ appId: options.appId, ingestKey: 'key', release: 'rel_42', message: 'Global crash true' }]);
});

test('slow work is bucketed and capped independently from deduplicated capture failures', () => {
  using fx = browser();
  using wire = beacons();
  let now = Date.now();
  const beacon = createErrorBeacon({ ...options, now: () => now });
  let emit: (...ms: number[]) => void;
  let disconnected = false;
  const perf = createPerfObserver({
    beacon,
    observerCtor: class {
      constructor(cb: (list: { getEntries(): { duration: number }[] }) => void) {
        emit = (...durations) => cb({ getEntries: () => durations.map(duration => ({ duration })) });
      }
      observe() {}
      disconnect() { disconnected = true; }
    },
  });
  using _nodes = override(fx.document, 'getElementsByTagName', () => ({ length: 1234 }));
  using _popovers = override(fx.document, 'querySelectorAll', () => ({ length: 350 }));
  emit!(120, 399, 400, 799, 800, 1499, 1500);
  expect(wire.sent.map(item => item.message)).toEqual([
    'longtask 400-800ms: 400ms, nodes=1234, closedPopovers=350',
    'longtask 800-1500ms: 800ms, nodes=1234, closedPopovers=350',
    'longtask >1500ms: 1500ms, nodes=1234, closedPopovers=350',
  ]);
  expect(perf.reportSlowCapture(999, false)).toBe(false);
  expect(perf.reportSlowCapture(1800, false)).toBe(true);
  expect(perf.reportSlowCapture(2500, true)).toBe(true);
  for (let i = 0; i < 3; i++) {
    now += 300_001;
    emit!(500);
  }
  expect(wire.sent).toHaveLength(6);
  perf.disconnect();
  expect(disconnected).toBe(true);
  expect(perf.reportSlowCapture(3000, true)).toBe(false);

  expect(beacon.reportCaptureFailure('timeout', 8012)).toBe(true);
  expect(beacon.reportCaptureFailure('timeout', 8200)).toBe(false);
  expect(beacon.reportCaptureFailure('error', 142, 'SecurityError: tainted')).toBe(true);
  expect(wire.sent.slice(6).map(parseErrorEventIngest).map(p => p.errorName)).toEqual([
    'CaptureTimeoutError', 'CaptureFailedError',
  ]);
});

test('runMuted suppresses widget-owned longtask bursts while preserving slow_capture and resuming host observation', async () => {
  using fx = browser();
  using wire = beacons();
  let now = Date.now();
  const beacon = createErrorBeacon({ ...options, now: () => now });
  let emit: (...ms: number[]) => void = () => {};
  const perf = createPerfObserver({
    beacon,
    observerCtor: class {
      constructor(cb: (list: { getEntries(): { duration: number }[] }) => void) {
        emit = (...durations) => cb({ getEntries: () => durations.map(duration => ({ duration })) });
      }
      observe() {}
      disconnect() {}
    },
  });
  using _nodes = override(fx.document, 'getElementsByTagName', () => ({ length: 700 }));
  using _popovers = override(fx.document, 'querySelectorAll', () => ({ length: 0 }));

  await perf.runMuted(async () => {
    emit(1680);
    expect(perf.reportSlowCapture(1715, false)).toBe(true);
  });
  // Still muted until the post-capture drain macrotask ticks.
  emit(620);
  await new Promise(resolve => setTimeout(resolve, 5));
  now += 300_001;
  emit(540);

  expect(wire.sent.map(item => [item.errorName, item.message])).toEqual([
    ['slow_capture', 'slow capture >1500ms: 1715ms, nodes=700, closedPopovers=0'],
    ['longtask', 'longtask 400-800ms: 540ms, nodes=700, closedPopovers=0'],
  ]);
  perf.disconnect();
});

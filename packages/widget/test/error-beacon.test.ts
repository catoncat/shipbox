import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInboxApp } from '../../server/src/app.ts';
import { installDiagnosticsCollector, type CriticalErrorEvent } from '../src/diagnostics.ts';
import { createErrorBeacon } from '../src/error-beacon.ts';
import { mountShipboxFeedback } from '../src/widget.ts';
import { FakeEvent, FakeScriptElement, installDomEnv, type InstalledDomEnv } from './dom-shim.ts';

interface CapturedBeacon {
  readonly url: string;
  readonly body: string;
  readonly payload: Record<string, unknown>;
}

interface CapturedFetch {
  readonly url: string;
  readonly init?: RequestInit;
}

function makeFakeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, String(v));
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
      clear: () => {
        map.clear();
      },
    },
  };
}

function makeErrorEvent(fields: {
  message?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  error?: unknown;
}): FakeEvent {
  return Object.assign(new FakeEvent('error'), {
    message: fields.message ?? '',
    filename: fields.filename ?? '',
    lineno: fields.lineno ?? 0,
    colno: fields.colno ?? 0,
    error: fields.error,
  });
}

function makeRejectionEvent(reason: unknown): FakeEvent {
  return Object.assign(new FakeEvent('unhandledrejection'), { reason });
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Widget passive error beacon and X-Request-Id diagnostics', () => {
  let env: InstalledDomEnv | null = null;
  const cleanups: Array<() => void> = [];
  let savedSendBeaconDesc: PropertyDescriptor | undefined;

  function installBeaconSpy(returnValue = true): CapturedBeacon[] {
    const captured: CapturedBeacon[] = [];
    savedSendBeaconDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'sendBeacon');
    Object.defineProperty(globalThis.navigator, 'sendBeacon', {
      configurable: true,
      writable: true,
      value: (url: string, data?: BodyInit | null) => {
        const body = typeof data === 'string' ? data : '';
        captured.push({
          url,
          body,
          payload: body ? (JSON.parse(body) as Record<string, unknown>) : {},
        });
        return returnValue;
      },
    });
    return captured;
  }

  function disableSendBeacon(): void {
    savedSendBeaconDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'sendBeacon');
    Object.defineProperty(globalThis.navigator, 'sendBeacon', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  }

  beforeEach(() => {
    cleanups.length = 0;
    savedSendBeaconDesc = undefined;
  });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    if (savedSendBeaconDesc) {
      Object.defineProperty(globalThis.navigator, 'sendBeacon', savedSendBeaconDesc);
    } else if (globalThis.navigator && 'sendBeacon' in globalThis.navigator) {
      try {
        delete (globalThis.navigator as unknown as Record<string, unknown>).sendBeacon;
      } catch {
      }
    }
    env?.uninstall();
    env = null;
  });

  test('diagnostics captures X-Request-Id on >=400 fetch responses, emits critical events only for 5xx/error/rejection, and cleans up ref-counted listeners', async () => {
    const longReqId = `req_${'a'.repeat(160)}`;
    const queue: Array<Response | Error> = [
      new Response('bad request', { status: 400, headers: { 'x-request-id': '  req_400_xyz  ' } }),
      new Response('server boom', { status: 502, headers: { 'X-Request-Id': longReqId } }),
      new Response('no req id', { status: 500 }),
      new Response('self err', { status: 500, headers: { 'x-request-id': 'req_self_err' } }),
      new Response('self fb', { status: 503, headers: { 'x-request-id': 'req_self_fb' } }),
      new TypeError('Failed to fetch'),
      Object.assign(new Error('Aborted'), { name: 'AbortError' }),
    ];
    env = installDomEnv((async () => {
      const next = queue.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }) as unknown as typeof fetch);

    const origConsoleError = console.error;
    console.error = () => {};
    cleanups.push(() => {
      console.error = origConsoleError;
    });

    const eventsA: CriticalErrorEvent[] = [];
    const eventsB: CriticalErrorEvent[] = [];
    const collectorA = installDiagnosticsCollector({ onCriticalError: (ev) => eventsA.push(ev) });
    const collectorB = installDiagnosticsCollector();
    const unsubB = collectorB.subscribeCriticalError((ev) => eventsB.push(ev));
    cleanups.push(() => collectorA.uninstall());
    cleanups.push(() => collectorB.uninstall());

    await env.window.fetch('/api/orders/1?token=secret', { method: 'POST' });
    await env.window.fetch('/api/orders/2');
    await env.window.fetch('/api/no-id');
    await env.window.fetch('https://fb.example.test/v1/errors', { method: 'POST' });
    await env.window.fetch('https://fb.example.test/v1/feedback', { method: 'POST' });
    await expect(env.window.fetch('/api/offline')).rejects.toThrow('Failed to fetch');
    await expect(env.window.fetch('/api/aborted')).rejects.toThrow('Aborted');

    // console.error must stay in passive ring buffer only, never emit critical error
    console.error('noisy log only');

    const snap = collectorA.snapshot();
    expect(snap.failedRequests.map((r) => [r.path, r.status, r.requestId])).toEqual([
      ['/api/orders/1', 400, 'req_400_xyz'],
      ['/api/orders/2', 502, longReqId.slice(0, 120)],
      ['/api/no-id', 500, undefined],
      ['/v1/errors', 500, 'req_self_err'],
      ['/v1/feedback', 503, 'req_self_fb'],
      ['/api/offline', 0, undefined],
    ]);
    expect(snap.consoleErrors.some((e) => e.message.includes('noisy log only'))).toBe(true);

    // Only non-self 5xx emitted critical events (no 400, no status 0, no AbortError, no /v1/errors or /v1/feedback, no console.error)
    expect(eventsA.map((e) => [e.kind, e.route, e.status, e.requestId])).toEqual([
      ['http_5xx', '/api/orders/2', 502, longReqId.slice(0, 120)],
      ['http_5xx', '/api/no-id', 500, undefined],
    ]);
    expect(eventsB).toHaveLength(2);

    // Unsubscribing B and uninstalling A leaves zero leaked listeners while B stays mounted
    unsubB();
    collectorA.uninstall();
    env.window.dispatchEvent(makeErrorEvent({ message: 'After A uninstalled', error: new TypeError('after A') }));
    expect(eventsA).toHaveLength(2);
    expect(eventsB).toHaveLength(2);
  });

  test('error beacon filters extension noise, opaque Script error, and self-endpoint routes, sanitizes PII, and enforces 5-minute throttle', () => {
    const fakeSession = makeFakeStorage();
    env = installDomEnv((async () => new Response('ok', { status: 200 })) as unknown as typeof fetch);
    (env.window as unknown as Record<string, unknown>).sessionStorage = fakeSession.storage;
    const beacons = installBeaconSpy(true);

    let nowMs = Date.parse('2026-12-08T10:00:00.000Z');
    const beacon = createErrorBeacon({
      endpoint: 'https://fb.example.test',
      appId: 'demo-app',
      ingestKey: 'ing_key_123',
      release: 'sha_abc123',
      getActorRole: () => 'shop_manager',
      now: () => nowMs,
    });

    // Extension scripts & opaque Script error dropped
    expect(
      beacon.reportEvent({
        kind: 'unhandled_error',
        errorName: 'TypeError',
        message: 'Extension crash',
        route: '/orders',
        filename: 'chrome-extension://abcdef/content.js',
      }),
    ).toBe(false);
    expect(
      beacon.reportEvent({
        kind: 'unhandled_error',
        errorName: 'Error',
        message: 'Crash in stack',
        stack: 'Error: Crash\n    at inject (moz-extension://xyz/hook.js:12:4)',
        route: '/orders',
      }),
    ).toBe(false);
    expect(
      beacon.reportEvent({
        kind: 'unhandled_error',
        errorName: 'Error',
        message: 'Safari ext',
        filename: 'safari-web-extension://123/script.js',
        route: '/orders',
      }),
    ).toBe(false);
    expect(
      beacon.reportEvent({
        kind: 'unhandled_error',
        errorName: 'Error',
        message: 'Safari legacy ext',
        filename: 'safari-extension://123/script.js',
        route: '/orders',
      }),
    ).toBe(false);
    expect(
      beacon.reportEvent({
        kind: 'unhandled_error',
        errorName: 'Error',
        message: 'Script error.',
        route: '/orders',
      }),
    ).toBe(false);

    // Self-endpoint routes dropped (/v1/errors, /v1/feedback, /v1/assets)
    expect(
      beacon.reportEvent({
        kind: 'http_5xx',
        errorName: 'HTTP 500',
        message: 'POST /v1/errors failed',
        route: '/v1/errors',
        requestUrl: 'https://fb.example.test/v1/errors',
        status: 500,
      }),
    ).toBe(false);
    expect(
      beacon.reportEvent({
        kind: 'http_5xx',
        errorName: 'HTTP 500',
        message: 'POST /v1/feedback failed',
        route: '/v1/feedback',
        requestUrl: 'https://fb.example.test/v1/feedback',
        status: 500,
      }),
    ).toBe(false);
    expect(
      beacon.reportEvent({
        kind: 'http_5xx',
        errorName: 'HTTP 500',
        message: 'POST /v1/assets failed',
        route: '/v1/assets',
        requestUrl: 'https://fb.example.test/v1/assets',
        status: 500,
      }),
    ).toBe(false);
    expect(beacons).toHaveLength(0);

    // Valid event with sensitive tokens/phone/ID is redacted and sent with anonymous 16-hex sessionHash
    const sent1 = beacon.reportEvent({
      kind: 'unhandled_error',
      errorName: 'TypeError',
      message: 'Failed GET https://app.example.com/api/u?token=supersecret Bearer eyJhbGciOiJIUzI1NiJ9 13812345678 11010519900101123X',
      stack: 'TypeError: boom\n    at submit (https://app.example.com/app.js?v=99:42:10)',
      route: '/checkout?coupon=vip',
    });
    expect(sent1).toBe(true);
    expect(beacons).toHaveLength(1);

    const first = beacons[0]!;
    expect(first.url).toBe('https://fb.example.test/v1/errors');
    expect(first.payload).toMatchObject({
      appId: 'demo-app',
      ingestKey: 'ing_key_123',
      source: 'frontend',
      kind: 'unhandled_error',
      release: 'sha_abc123',
      route: '/checkout',
      errorName: 'TypeError',
      actorRole: 'shop_manager',
      ts: '2026-12-08T10:00:00.000Z',
    });
    expect(String(first.payload.message)).not.toContain('supersecret');
    expect(String(first.payload.message)).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(String(first.payload.message)).not.toContain('13812345678');
    expect(String(first.payload.message)).not.toContain('11010519900101123X');
    expect(String(first.payload.message)).toContain('Bearer <redacted>');
    expect(String(first.payload.message)).toContain('138****5678');
    expect(String(first.payload.message)).toContain('<id_masked>');
    expect(String(first.payload.stack)).toContain('https://app.example.com/app.js:42:10');
    expect(String(first.payload.stack)).not.toContain('?v=99');
    expect(String(first.payload.sessionHash)).toMatch(/^[0-9a-f]{16}$/);
    expect(fakeSession.map.get('shipbox_err_sid_v1')).toBe(String(first.payload.sessionHash));

    // Same error within 5 minutes is throttled
    nowMs += 4 * 60 * 1000;
    expect(
      beacon.reportEvent({
        kind: 'unhandled_error',
        errorName: 'TypeError',
        message: 'Failed GET https://app.example.com/api/u?token=other Bearer eyJhbGciOiJIUzI1NiJ9 13812345678 11010519900101123X',
        route: '/checkout',
      }),
    ).toBe(false);
    expect(beacons).toHaveLength(1);

    // After 5 minutes elapsed, same error is allowed again
    nowMs += 60 * 1000 + 1;
    expect(
      beacon.reportEvent({
        kind: 'unhandled_error',
        errorName: 'TypeError',
        message: 'Failed GET https://app.example.com/api/u?token=other Bearer eyJhbGciOiJIUzI1NiJ9 13812345678 11010519900101123X',
        route: '/checkout',
      }),
    ).toBe(true);
    expect(beacons).toHaveLength(2);
    expect(beacons[1]!.payload.sessionHash).toBe(first.payload.sessionHash);

    // Bounded 100-entry throttle cache evicts oldest keys without unbounded memory growth
    for (let i = 0; i < 100; i += 1) {
      expect(
        beacon.reportEvent({
          kind: 'unhandled_error',
          errorName: 'Error',
          message: `Unique failure #${i}`,
          route: '/bulk',
        }),
      ).toBe(true);
    }
    expect(
      beacon.reportEvent({
        kind: 'unhandled_error',
        errorName: 'TypeError',
        message: 'Failed GET https://app.example.com/api/u?token=other Bearer eyJhbGciOiJIUzI1NiJ9 13812345678 11010519900101123X',
        route: '/checkout',
      }),
    ).toBe(true);
    expect(beacons).toHaveLength(103);
  });

  test('falls back to unwrapped fetch with keepalive text/plain when sendBeacon returns false or is missing, and survives throwing sessionStorage', async () => {
    const fetchCalls: CapturedFetch[] = [];
    env = installDomEnv((async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init });
      return new Response('server error', { status: 500 });
    }) as unknown as typeof fetch);

    Object.defineProperty(env.window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError: storage blocked');
      },
    });

    // Install diagnostics so window.fetch is wrapped, verifying beacon calls unwrapped fetch (no recursion!)
    const collector = installDiagnosticsCollector();
    cleanups.push(() => collector.uninstall());
    installBeaconSpy(false);

    const beacon = createErrorBeacon({
      endpoint: 'https://fb.example.test',
      appId: 'demo-app',
      ingestKey: 'ing_key_123',
      getFetch: () => collector.getRawFetch(),
    });

    const sent = beacon.reportManualError(new Error('Boundary failed'));
    expect(sent).toBe(true);
    await flushMicrotasks();

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe('https://fb.example.test/v1/errors');
    expect(fetchCalls[0]!.init?.method).toBe('POST');
    expect(fetchCalls[0]!.init?.keepalive).toBe(true);
    expect(fetchCalls[0]!.init?.headers).toEqual({ 'content-type': 'text/plain;charset=UTF-8' });
    const parsed = JSON.parse(String(fetchCalls[0]!.init?.body)) as Record<string, unknown>;
    expect(parsed.kind).toBe('render_crash');
    expect(String(parsed.sessionHash)).toMatch(/^[0-9a-f]{16}$/);
    // Because beacon used unwrapped fetch, even a 500 from /v1/errors was not recorded in failedRequests
    expect(collector.snapshot().failedRequests).toHaveLength(0);

    // Also test when sendBeacon is completely unavailable
    disableSendBeacon();
    expect(beacon.reportManualError(new Error('Second boundary crash'))).toBe(true);
    await flushMicrotasks();
    expect(fetchCalls).toHaveLength(2);
  });

  test('mountShipboxFeedback wires passive 5xx/error/rejection beacons, handle.reportError, zero-PII actorRole, errorReporting=false, and real server ingestion', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-widget-err-'));
    const inbox = createInboxApp({
      dataDir,
      adminToken: 'admin-tok-widget-test',
      initialApps: [{ appId: 'shop-web', name: 'Shop Web', allowedOrigins: ['*'], ingestKey: 'key_shop' }],
    });
    cleanups.push(() => {
      inbox.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    env = installDomEnv((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/me/feedback')) {
        return new Response(JSON.stringify({ ok: true, items: [], unreadCount: 0 }), { status: 200 });
      }
      if (url.includes('/api/orders/500')) {
        return new Response('internal boom', { status: 500, headers: { 'x-request-id': 'req_trace_500' } });
      }
      return new Response('bad request', { status: 400, headers: { 'x-request-id': 'req_trace_400' } });
    }) as unknown as typeof fetch);
    const beacons = installBeaconSpy(true);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'shop-web',
      ingestKey: 'key_shop',
      release: 'git_9f8e7d6',
      mode: 'menu',
      pollIntervalMs: 0,
      getContext: () => ({ user: '张三 (13800138000)', role: 'operator', shop: '北京旗舰店', extra: { phone: '13800138000' } }),
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();

    // 1) 4xx does not fire beacon; 5xx fires beacon with requestId and role-only context (zero PII)
    await env.window.fetch('/api/orders/400');
    await env.window.fetch('/api/orders/500', { method: 'POST' });

    // 2) window.error + unhandledrejection + handle.reportError (render_crash)
    env.window.dispatchEvent(
      makeErrorEvent({
        message: 'Uncaught ReferenceError: price is not defined',
        filename: 'https://shop.example.com/assets/main.js',
        error: new ReferenceError('price is not defined'),
      }),
    );
    env.window.dispatchEvent(makeRejectionEvent(new Error('Promise boom')));
    handle.setContext({ user: '李四', role: 'store_admin', shop: '上海店' });
    handle.reportError(new TypeError('Cannot render <ScheduleTable />'), { kind: 'render_crash', route: '/schedule/42' });

    expect(beacons).toHaveLength(4);
    expect(beacons.map((b) => b.payload.kind)).toEqual([
      'http_5xx',
      'unhandled_error',
      'unhandled_rejection',
      'render_crash',
    ]);

    // Verify zero PII across every beacon payload
    for (const b of beacons) {
      expect(b.body).not.toContain('张三');
      expect(b.body).not.toContain('李四');
      expect(b.body).not.toContain('北京旗舰店');
      expect(b.body).not.toContain('上海店');
      expect(b.body).not.toContain('13800138000');
      expect(b.payload).not.toHaveProperty('user');
      expect(b.payload).not.toHaveProperty('shop');
      expect(b.payload.release).toBe('git_9f8e7d6');
    }

    expect(beacons[0]!.payload).toMatchObject({
      kind: 'http_5xx',
      route: '/api/orders/500',
      method: 'POST',
      status: 500,
      requestId: 'req_trace_500',
      actorRole: 'operator',
    });
    expect(beacons[3]!.payload).toMatchObject({
      kind: 'render_crash',
      route: '/schedule/42',
      errorName: 'TypeError',
      actorRole: 'store_admin',
    });

    // Wire compatibility check: feed real beacon text/plain bodies into real createInboxApp POST /v1/errors
    for (const b of beacons) {
      const res = await inbox.app.fetch(
        new Request('http://localhost/v1/errors', {
          method: 'POST',
          headers: { 'content-type': 'text/plain;charset=UTF-8', origin: 'https://shop.example.com' },
          body: b.body,
        }),
      );
      expect(res.status).toBe(201);
    }
    const lookedUp = inbox.store.getErrorGroupByKey('req_trace_500');
    expect(lookedUp?.kind).toBe('http_5xx');
    expect(lookedUp?.lastRelease).toBe('git_9f8e7d6');

    handle.destroy();

    // errorReporting: false suppresses both passive and manual beacons
    const countBefore = beacons.length;
    const disabledHandle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'shop-web',
      ingestKey: 'key_shop',
      mode: 'menu',
      pollIntervalMs: 0,
      errorReporting: false,
    });
    cleanups.push(() => disabledHandle.destroy());
    disabledHandle.reportError(new Error('Should not send'));
    await env.window.fetch('/api/orders/500');
    expect(beacons).toHaveLength(countBefore);
  });

  test('auto-script reads data-release, data-error-reporting, and exposes window.ShipboxFeedback.reportError', async () => {
    const loadAutoScript = (tag: string): Promise<unknown> => import(`../src/auto-script.ts?${tag}`);
    env = installDomEnv((async () => new Response(JSON.stringify({ ok: true, items: [], unreadCount: 0 }), { status: 200 })) as unknown as typeof fetch);
    const beacons = installBeaconSpy(true);

    const script = new FakeScriptElement('script', env.document);
    script.src = 'https://fb.example.test/widget.js';
    script.setAttribute('data-app', 'auto-app');
    script.setAttribute('data-key', 'auto_key');
    script.setAttribute('data-mode', 'menu');
    script.setAttribute('data-release', 'rel_2026_12');
    env.document.currentScript = script;

    await loadAutoScript('error-beacon-enabled');
    cleanups.push(() => env?.window.ShipboxFeedback?.destroy());
    await flushMicrotasks();

    env.window.ShipboxFeedback?.reportError(new Error('Global reportError crash'), { route: '/auto-route' });
    expect(beacons).toHaveLength(1);
    expect(beacons[0]!.payload).toMatchObject({
      appId: 'auto-app',
      ingestKey: 'auto_key',
      release: 'rel_2026_12',
      kind: 'render_crash',
      route: '/auto-route',
      message: 'Global reportError crash',
    });

    env.window.ShipboxFeedback?.destroy();

    // data-error-reporting="false" disables reporting
    const scriptOff = new FakeScriptElement('script', env.document);
    scriptOff.src = 'https://fb.example.test/widget.js';
    scriptOff.setAttribute('data-app', 'auto-app');
    scriptOff.setAttribute('data-key', 'auto_key');
    scriptOff.setAttribute('data-error-reporting', 'false');
    env.document.currentScript = scriptOff;

    await loadAutoScript('error-beacon-disabled');
    await flushMicrotasks();

    env.window.ShipboxFeedback?.reportError(new Error('Muted crash'));
    expect(beacons).toHaveLength(1);
  });
});

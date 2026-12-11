import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createErrorBeacon } from '../src/error-beacon.ts';
import { bucketDuration, createPerfObserver } from '../src/perf-observer.ts';
import { installDomEnv, type InstalledDomEnv } from './dom-shim.ts';

type Entry = { duration: number };

class FakeObserver {
  static last: FakeObserver | null = null;
  observed: Array<{ type: string; buffered?: boolean }> = [];
  disconnected = false;
  constructor(private readonly cb: (list: { getEntries(): readonly Entry[] }) => void) {
    FakeObserver.last = this;
  }
  observe(init: { type: string; buffered?: boolean }): void { this.observed.push(init); }
  disconnect(): void { this.disconnected = true; }
  emit(...durations: number[]): void {
    this.cb({ getEntries: () => durations.map((duration) => ({ duration })) });
  }
}

describe('widget RUM slow_interaction beacon', () => {
  let env: InstalledDomEnv;
  let sent: Array<Record<string, unknown>>;
  let nowMs: number;
  let savedBeacon: PropertyDescriptor | undefined;

  const makeBeacon = () => createErrorBeacon({
    endpoint: 'https://fb.example.test', appId: 'demo', ingestKey: 'k', now: () => nowMs,
  });
  const make = (extra: { enabled?: boolean } = {}) =>
    createPerfObserver({ beacon: makeBeacon(), observerCtor: FakeObserver, ...extra });

  beforeEach(() => {
    nowMs = Date.parse('2026-12-08T10:00:00.000Z');
    sent = [];
    FakeObserver.last = null;
    env = installDomEnv((() => Promise.resolve(new Response('{}'))) as unknown as typeof fetch);
    (env.document as unknown as Record<string, unknown>).getElementsByTagName = () => ({ length: 1234 });
    (env.document as unknown as Record<string, unknown>).querySelectorAll = (sel: string) =>
      new Array(sel.includes(':not(') ? 350 : 360).fill(null);
    savedBeacon = Object.getOwnPropertyDescriptor(globalThis.navigator, 'sendBeacon');
    Object.defineProperty(globalThis.navigator, 'sendBeacon', {
      configurable: true, writable: true,
      value: (_url: string, data?: string) => { sent.push(JSON.parse(String(data))); return true; },
    });
  });

  afterEach(() => {
    if (savedBeacon) Object.defineProperty(globalThis.navigator, 'sendBeacon', savedBeacon);
    else delete (globalThis.navigator as unknown as Record<string, unknown>).sendBeacon;
    env.uninstall();
  });

  test('buckets durations', () => {
    expect([400, 799, 800, 1499, 1500].map(bucketDuration)).toEqual(
      ['400-800ms', '400-800ms', '800-1500ms', '800-1500ms', '>1500ms']);
  });

  test('longtask: ignores <400ms, reports >=400ms as slow_interaction with DOM counts and bucket', () => {
    make();
    expect(FakeObserver.last!.observed).toEqual([{ type: 'longtask', buffered: false }]);
    FakeObserver.last!.emit(120, 399);
    expect(sent).toHaveLength(0);
    FakeObserver.last!.emit(612.4);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'slow_interaction', source: 'frontend', errorName: 'longtask' });
    expect(sent[0]!.message).toBe('longtask 400-800ms: 612ms, nodes=1234, closedPopovers=350');
  });

  test('beacon throttles repeats per route + metric + bucket, but new bucket passes', () => {
    make();
    FakeObserver.last!.emit(500, 650, 700);
    expect(sent).toHaveLength(1);
    FakeObserver.last!.emit(900);
    expect(sent).toHaveLength(2);
    nowMs += 5 * 60 * 1000 + 1;
    FakeObserver.last!.emit(510);
    expect(sent).toHaveLength(3);
  });

  test('slow capture: groups under errorName slow_capture, separates timeout, ignores fast non-timeout', () => {
    const perf = make();
    expect(perf.reportSlowCapture(999, false)).toBe(false);
    expect(perf.reportSlowCapture(1800, false)).toBe(true);
    expect(perf.reportSlowCapture(2500, true)).toBe(true);
    expect(sent.map((p) => [p.kind, p.errorName])).toEqual([
      ['slow_interaction', 'slow_capture'], ['slow_interaction', 'slow_capture']]);
    expect(sent[0]!.message).toContain('slow capture >1500ms: 1800ms');
    expect(sent[1]!.message).toContain('slow capture >1500ms timeout: 2500ms');
  });

  test('per-page cap bounds flood even when every bucket/route differs; disconnect stops reporting', () => {
    const perf = make();
    for (let i = 0; i < 20; i += 1) {
      nowMs += 6 * 60 * 1000;
      FakeObserver.last!.emit(500);
    }
    expect(sent).toHaveLength(6);
    perf.disconnect();
    expect(FakeObserver.last!.disconnected).toBe(true);
    expect(perf.reportSlowCapture(3000, true)).toBe(false);
  });

  test('errorReporting disabled: no observer, no reports', () => {
    const perf = make({ enabled: false });
    expect(FakeObserver.last).toBeNull();
    expect(perf.reportSlowCapture(3000, true)).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test('reportCaptureFailure emits high-signal unhandled_error separate from slow_interaction', () => {
    const beacon = makeBeacon();
    expect(beacon.reportCaptureFailure('timeout', 8012)).toBe(true);
    expect(beacon.reportCaptureFailure('error', 142, 'SecurityError: tainted')).toBe(true);
    // Repeated same reason within throttle window is deduplicated
    expect(beacon.reportCaptureFailure('timeout', 8200)).toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      kind: 'unhandled_error',
      source: 'frontend',
      errorName: 'CaptureTimeoutError',
    });
    expect(String(sent[0]!.message)).toContain('screenshot capture timeout: 8012ms, nodes=1234');
    expect(sent[1]).toMatchObject({
      kind: 'unhandled_error',
      source: 'frontend',
      errorName: 'CaptureFailedError',
    });
    expect(String(sent[1]!.message)).toContain('SecurityError: tainted');
  });
});

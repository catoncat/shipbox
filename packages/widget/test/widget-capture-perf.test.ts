import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  CAPTURE_OVERALL_TIMEOUT_MS,
  captureViewportWithMeta,
  createViewportNodeFilter,
  raceWithTimeout,
} from '../src/capture.ts';
import { FakeElement, installDomEnv, type InstalledDomEnv } from './dom-shim.ts';

function withRect(el: FakeElement, rect: { top: number; bottom: number; left?: number; right?: number; width: number; height: number }): FakeElement {
  (el as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => ({
    x: rect.left ?? 0,
    y: rect.top,
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left ?? 0,
    right: rect.right ?? rect.width,
    width: rect.width,
    height: rect.height,
    toJSON: () => ({}),
  });
  return el;
}

describe('widget capture viewport pruning and timeout guard', () => {
  let env: InstalledDomEnv;

  beforeEach(() => {
    env = installDomEnv((() => Promise.resolve(new Response('{}'))) as unknown as typeof fetch);
  });

  afterEach(() => {
    env.uninstall();
  });

  test('raceWithTimeout returns value before deadline and null when hung', async () => {
    expect(await raceWithTimeout(Promise.resolve('ok'), 50)).toBe('ok');
    const never = new Promise<string>(() => {});
    const t0 = Date.now();
    expect(await raceWithTimeout(never, 30)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(300);
  });

  test('createViewportNodeFilter drops hidden, closed popovers, below-fold rows, and above-fold descendants while keeping display:contents and above-fold shells', () => {
    const filter = createViewportNodeFilter(1440, 900);

    const widgetRoot = env.document.createElement('div');
    widgetRoot.setAttribute('data-shipbox-root', 'true');
    expect(filter(widgetRoot as unknown as Node)).toBe(false);

    const hiddenEl = env.document.createElement('div');
    hiddenEl.setAttribute('hidden', '');
    expect(filter(hiddenEl as unknown as Node)).toBe(false);

    const closedPopover = env.document.createElement('div');
    closedPopover.setAttribute('popover', 'manual');
    (closedPopover as unknown as { matches: (s: string) => boolean }).matches = () => false;
    expect(filter(closedPopover as unknown as Node)).toBe(false);

    const openPopover = withRect(env.document.createElement('div'), { top: 40, bottom: 80, width: 120, height: 40 });
    openPopover.setAttribute('popover', 'manual');
    (openPopover as unknown as { matches: (s: string) => boolean }).matches = (s) => s === ':popover-open';
    expect(filter(openPopover as unknown as Node)).toBe(true);

    const displayContents = withRect(env.document.createElement('div'), { top: 0, bottom: 0, width: 0, height: 0 });
    expect(filter(displayContents as unknown as Node)).toBe(true);

    const zeroImg = withRect(env.document.createElement('img'), { top: 0, bottom: 0, width: 0, height: 0 });
    expect(filter(zeroImg as unknown as Node)).toBe(false);

    const aboveRow = withRect(env.document.createElement('div'), { top: -320, bottom: -200, width: 800, height: 120 });
    const aboveChild = withRect(env.document.createElement('span'), { top: -300, bottom: -280, width: 100, height: 20 });
    aboveRow.appendChild(aboveChild);
    expect(filter(aboveRow as unknown as Node)).toBe(true);
    expect(filter(aboveChild as unknown as Node)).toBe(false);

    const visibleRow = withRect(env.document.createElement('div'), { top: 120, bottom: 240, width: 800, height: 120 });
    expect(filter(visibleRow as unknown as Node)).toBe(true);

    const belowRow = withRect(env.document.createElement('div'), { top: 1000, bottom: 1120, width: 800, height: 120 });
    expect(filter(belowRow as unknown as Node)).toBe(false);
  });

  test('CAPTURE_OVERALL_TIMEOUT_MS gives slower desktop CPUs headroom and captureViewportWithMeta classifies failure reason', async () => {
    expect(CAPTURE_OVERALL_TIMEOUT_MS).toBeGreaterThanOrEqual(6000);
    const outcome = await captureViewportWithMeta({ timeoutMs: 50 });
    expect(outcome.canvas).toBeNull();
    expect(outcome.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(outcome.failureReason).not.toBeNull();
    expect(['timeout', 'error', 'empty']).toContain(outcome.failureReason!);
  });
});

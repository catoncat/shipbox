import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { autoSizeTextarea, computePopoverPosition, POPOVER_DEFAULT_WIDTH } from '../src/stage-geometry.ts';
import { installDomEnv, type InstalledDomEnv } from './dom-shim.ts';

mock.module('modern-screenshot', () => ({
  domToCanvas: () => Promise.resolve(null),
}));

const { mountShipboxFeedback } = await import('../src/index.ts');

const okFetch = (async () =>
  new Response(JSON.stringify({ ok: true, items: [], unreadCount: 0 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })) as unknown as typeof fetch;

describe('widget textarea sizing and popover clamping', () => {
  let env: InstalledDomEnv;

  beforeEach(() => {
    env = installDomEnv(okFetch);
  });

  afterEach(() => {
    env.uninstall();
  });

  test('computePopoverPosition keeps tall popover within 393x793 mobile viewport above dock', () => {
    const pos = computePopoverPosition({ x: 0.1, y: 0.85, w: 0.6, h: 0.1 }, 393, 793, 300);
    expect(pos.left).toBeGreaterThanOrEqual(12);
    expect(pos.left + POPOVER_DEFAULT_WIDTH).toBeLessThanOrEqual(393 - 12);
    expect(pos.top).toBeGreaterThanOrEqual(18);
    expect(pos.top + 300).toBeLessThanOrEqual(793 - 64);
  });

  test('autoSizeTextarea expands to scrollHeight capped by maxPx and resets on zero scrollHeight', () => {
    const ta = env.document.createElement('textarea') as unknown as HTMLTextAreaElement & { scrollHeight: number };
    ta.scrollHeight = 180;
    autoSizeTextarea(ta, 240);
    expect(ta.style.height).toBe('180px');

    ta.scrollHeight = 420;
    autoSizeTextarea(ta, 240);
    expect(ta.style.height).toBe('240px');

    ta.scrollHeight = 0;
    autoSizeTextarea(ta, 240);
    expect(ta.style.height).toBe('');
  });

  test('renders taller multi-line textareas for stage popover, followup composer, and cart note', async () => {
    const api = mountShipboxFeedback({
      endpoint: 'https://inbox.example.com',
      appId: 'demo-hub',
      ingestKey: 'key_test',
      mode: 'menu',
    });
    const host = env.document.body.querySelector('[data-shipbox-root="true"]');
    const shadow = host?.shadowRoot;
    expect(shadow).toBeTruthy();

    const popTa = shadow!.querySelector('.sb-pop textarea');
    const fuTa = shadow!.querySelector('.sb-composer-box textarea');
    expect(Number(popTa?.getAttribute('rows'))).toBeGreaterThanOrEqual(5);
    expect(Number(fuTa?.getAttribute('rows'))).toBeGreaterThanOrEqual(4);

    await api.open('cart');
    shadow!.querySelector('[data-act="text"]')?.click();
    const cartTa = shadow!.querySelector('.sb-cart-note');
    expect(Number(cartTa?.getAttribute('rows') || cartTa?.rows)).toBeGreaterThanOrEqual(4);

    api.destroy();
  });
});

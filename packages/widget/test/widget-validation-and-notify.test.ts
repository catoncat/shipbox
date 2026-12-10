import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ReporterThreadDetail, ReporterThreadSummary } from '../../core/src/types.ts';
import { installDiagnosticsCollector } from '../src/diagnostics.ts';
import { FakeElement, FakeEvent, type FakeShadowRoot, installDomEnv, type InstalledDomEnv } from './dom-shim.ts';

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function makePointerEvent(type: string, props: { button?: number; clientX?: number; clientY?: number }): FakeEvent {
  return Object.assign(new FakeEvent(type, { bubbles: true }), props);
}

function makeKeyEvent(key: string, props: { metaKey?: boolean; ctrlKey?: boolean } = {}): FakeEvent {
  return Object.assign(new FakeEvent('keydown', { bubbles: true }), { key, isComposing: false, ...props });
}

mock.module('modern-screenshot', () => ({
  domToCanvas: () => Promise.resolve(null),
}));

const { mountShipboxFeedback } = await import('../src/index.ts');
type FeedbackNotification = import('../src/index.ts').FeedbackNotification;

function mustFind(root: FakeElement | FakeShadowRoot, selector: string): FakeElement {
  const el = root.querySelector(selector);
  if (!el) throw new Error(`Expected element matching ${selector}`);
  return el;
}

function getShadow(env: InstalledDomEnv): FakeShadowRoot {
  const host = env.document.body.querySelector('[data-shipbox-root="true"]');
  if (!host?.shadowRoot) throw new Error('Widget shadowRoot not mounted');
  return host.shadowRoot;
}

function makeSummary(overrides: Partial<ReporterThreadSummary> = {}): ReporterThreadSummary {
  return {
    id: overrides.id ?? 'fb_1',
    status: overrides.status ?? 'needs_info',
    title: overrides.title ?? '排档页拍摄排档显示为 0',
    route: '/schedule',
    pageTitle: '排档与选片',
    excerpt: overrides.excerpt ?? '请问网络店今天原本预计有几单拍摄？',
    progressNote: overrides.progressNote ?? null,
    unread: overrides.unread ?? true,
    messageCount: overrides.messageCount ?? 2,
    evidenceCount: 1,
    thumbAssetId: null,
    thumbAnnotation: null,
    updatedAt: overrides.updatedAt ?? '2026-12-08T02:20:00.000Z',
    createdAt: '2026-12-08T02:16:00.000Z',
    ...(overrides.author !== undefined ? { author: overrides.author } : {}),
    ...(overrides.shop !== undefined ? { shop: overrides.shop } : {}),
    ...(overrides.isMine !== undefined ? { isMine: overrides.isMine } : {}),
  };
}

function makeDetail(summary: ReporterThreadSummary): ReporterThreadDetail {
  return {
    id: summary.id,
    status: summary.status,
    title: summary.title,
    route: summary.route,
    pageTitle: summary.pageTitle,
    progressNote: summary.progressNote,
    resolutionNote: null,
    releaseNoteId: null,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messages: [
      {
        id: 'm_1',
        role: 'reporter',
        author: '婷婷',
        body: '拍摄排档怎么是 0？',
        quickReplies: [],
        evidences: [],
        createdAt: summary.createdAt,
      },
      ...(summary.messageCount > 1
        ? [{
          id: 'm_2',
          role: 'agent' as const,
          author: 'shipboxd',
          body: summary.excerpt,
          quickReplies: ['今天本来有单', '想看历史排档'],
          evidences: [],
          createdAt: summary.updatedAt,
        }]
        : []),
    ],
  };
}

describe('widget diagnostics 304 filter, batch-only submit validation, and notifications', () => {
  let env: InstalledDomEnv;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    cleanups.length = 0;
  });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    env?.uninstall();
  });

  test('diagnostics collector ignores 200/304/302 responses and records >=400 and network errors', async () => {
    const queue: Array<Response | Error> = [
      new Response(null, { status: 200 }),
      new Response(null, { status: 304 }),
      new Response(null, { status: 302 }),
      new Response('not found', { status: 404 }),
      new Response('boom', { status: 500 }),
      new TypeError('Failed to fetch'),
    ];
    env = installDomEnv((async () => {
      const next = queue.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }) as unknown as typeof fetch);

    const collector = installDiagnosticsCollector();
    cleanups.push(() => collector.uninstall());

    await env.window.fetch('/api/ok');
    await env.window.fetch('/api/v2/schedule?shop=net');
    await env.window.fetch('/api/redirect');
    await env.window.fetch('/api/missing?token=secret');
    await env.window.fetch('/api/crash');
    await expect(env.window.fetch('/api/offline')).rejects.toThrow('Failed to fetch');

    const snap = collector.snapshot();
    expect(snap.failedRequests.map(r => [r.path, r.status])).toEqual([
      ['/api/missing', 404],
      ['/api/crash', 500],
      ['/api/offline', 0],
    ]);
  });

  test('stage popover removes direct-send button and Cmd+Enter only saves to cart', async () => {
    let submitCalls = 0;
    env = installDomEnv((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/feedback') && init?.method === 'POST') {
        submitCalls += 1;
        return new Response(JSON.stringify({ ok: true, id: 'fb_x', thread: makeDetail(makeSummary({ id: 'fb_x' })) }), { status: 201 });
      }
      return new Response(JSON.stringify({ ok: true, items: [], unreadCount: 0 }), { status: 200 });
    }) as unknown as typeof fetch);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'demo-hub',
      ingestKey: 'key_1',
      mode: 'menu',
      locale: 'zh',
      pollIntervalMs: 0,
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getShadow(env);
    expect(shadow.querySelector('[data-act="direct"]')).toBeNull();
    expect(mustFind(shadow, '.sb-pop-top').textContent).toContain('存入清单');
    expect(mustFind(shadow, '[data-act="save"]').textContent).toBe('存入清单');

    await handle.open('mark');
    await flushMicrotasks();
    const stageEl = mustFind(shadow, '.sb-stage');
    stageEl.dispatchEvent(makePointerEvent('pointerdown', { button: 0, clientX: 100, clientY: 100 }));
    env.window.dispatchEvent(makePointerEvent('pointermove', { clientX: 260, clientY: 220 }));
    env.window.dispatchEvent(makePointerEvent('pointerup', { clientX: 260, clientY: 220 }));

    const popInput = mustFind(shadow, '.sb-pop textarea');
    popInput.value = '网络店排档数字显示 0';
    popInput.dispatchEvent(makeKeyEvent('Enter', { metaKey: true }));
    await flushMicrotasks();

    expect(submitCalls).toBe(0);
    expect(handle.getState().cartCount).toBe(1);
    expect(mustFind(shadow, '.sb-pop').classList.contains('show')).toBe(false);
  });

  test('blocks empty text / no-note image submissions and strips blank placeholder text cards on batch submit', async () => {
    const submittedPayloads: Array<Record<string, unknown>> = [];
    let assetUploads = 0;
    env = installDomEnv((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/assets') && init?.method === 'POST') {
        assetUploads += 1;
        return new Response(JSON.stringify({ ok: true, asset: { id: `ast_${assetUploads}`, kind: 'attachment', ext: 'png', mime: 'image/png', originalName: 'image.png', sizeBytes: 12, createdAt: '2026-12-08T02:16:00.000Z' } }), { status: 201 });
      }
      if (url.includes('/v1/feedback') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
        submittedPayloads.push(body);
        const s = makeSummary({ id: `fb_${submittedPayloads.length}`, status: 'open', unread: false, messageCount: 1, title: String(body.title || '') });
        return new Response(JSON.stringify({ ok: true, id: s.id, thread: makeDetail(s) }), { status: 201 });
      }
      return new Response(JSON.stringify({ ok: true, items: [], unreadCount: 0 }), { status: 200 });
    }) as unknown as typeof fetch);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'demo-hub',
      ingestKey: 'key_1',
      mode: 'menu',
      locale: 'zh',
      pollIntervalMs: 0,
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();
    const shadow = getShadow(env);

    // 1) Blank "纯文字想法" card cannot be submitted
    await handle.open('cart');
    mustFind(shadow, '[data-act="text"]').click();
    mustFind(shadow, '[data-role="cart-send"]').click();
    await flushMicrotasks();
    expect(submittedPayloads).toHaveLength(0);
    expect(mustFind(shadow, '[data-role="cart-list"] textarea').classList.contains('sb-invalid')).toBe(true);
    expect(mustFind(shadow, '.sb-toast').textContent).toContain('写下具体问题');

    // 2) Blank "纯文字想法" + image.png without any note is ALSO blocked (zero asset upload)
    const fileIn = mustFind(shadow, '[data-role="cart-file"]');
    fileIn.files = [new File(['png-bytes'], 'image.png', { type: 'image/png' })];
    fileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    expect(handle.getState().cartCount).toBe(2);

    mustFind(shadow, '[data-role="cart-send"]').click();
    await flushMicrotasks();
    expect(assetUploads).toBe(0);
    expect(submittedPayloads).toHaveLength(0);
    expect(mustFind(shadow, '.sb-toast').textContent).toContain('至少补充一句说明');

    // 3) Fill note only on image.png -> empty "纯文字想法" card is automatically dropped from submission
    const areas = shadow.querySelectorAll('[data-role="cart-list"] textarea');
    expect(areas).toHaveLength(2);
    areas[1]!.value = '网络店今日和明日拍摄排档全是 0';
    areas[1]!.dispatchEvent(new FakeEvent('input', { bubbles: true }));

    mustFind(shadow, '[data-role="cart-send"]').click();
    await flushMicrotasks();
    expect(assetUploads).toBe(1);
    expect(submittedPayloads).toHaveLength(1);
    const payload = submittedPayloads[0]!;
    expect(payload.message).toBe('网络店今日和明日拍摄排档全是 0');
    expect(String(payload.message)).not.toContain('纯文字想法');
    expect((payload.items as Array<{ kind: string }>).map(i => i.kind)).toEqual(['file']);
    expect(handle.getState().cartCount).toBe(0);

    // 4) Blank text card + overallNote succeeds and promotes overallNote into the text item
    await handle.open('cart');
    mustFind(shadow, '[data-act="text"]').click();
    const overall = mustFind(shadow, '[data-role="overall"]');
    overall.value = '希望增加按摄影师筛选';
    overall.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    mustFind(shadow, '[data-role="cart-send"]').click();
    await flushMicrotasks();
    expect(submittedPayloads).toHaveLength(2);
    expect(submittedPayloads[1]!.message).toBe('希望增加按摄影师筛选');
    expect((submittedPayloads[1]!.items as Array<{ kind: string; note: string }>)[0]!.note).toBe('希望增加按摄影师筛选');
  });

  test('shows deduplicated clickable notification card on unread updates and supports openThread + polling', async () => {
    let items: ReporterThreadSummary[] = [
      makeSummary({ id: 'fb_ask', status: 'needs_info', unread: true, updatedAt: '2026-12-08T02:20:00.000Z', messageCount: 2 }),
    ];
    let listCalls = 0;
    const intervals = new Map<number, () => void>();
    let nextId = 1;

    env = installDomEnv((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/me/feedback/fb_ask')) {
        return new Response(JSON.stringify({ ok: true, thread: makeDetail(items[0]!) }), { status: 200 });
      }
      if (url.includes('/v1/me/feedback?')) {
        listCalls += 1;
        const unreadCount = items.filter(i => i.unread).length;
        return new Response(JSON.stringify({ ok: true, items, unreadCount }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch);

    env.window.setInterval = ((fn: () => void) => {
      const id = nextId++;
      intervals.set(id, fn);
      return id;
    }) as unknown as typeof setInterval;
    env.window.clearInterval = ((id: number) => {
      intervals.delete(id);
    }) as unknown as typeof clearInterval;

    const emitted: FeedbackNotification[] = [];
    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'demo-hub',
      ingestKey: 'key_1',
      mode: 'menu',
      locale: 'zh',
      pollIntervalMs: 30_000,
      onNotification: (n) => emitted.push(n),
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getShadow(env);
    const card = mustFind(shadow, '.sb-notif');
    expect(card.classList.contains('show')).toBe(true);
    expect(mustFind(card, '[data-role="badge"]').textContent).toBe('待你回复');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.threadId).toBe('fb_ask');

    // Keep exact legacy state contract
    expect(handle.getState()).toEqual({ unreadCount: 1, cartCount: 0, threadCount: 1 });

    // Clicking notification opens thread detail directly and hides card
    card.click();
    await flushMicrotasks();
    expect(card.classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '[data-pane="detail"]').classList.contains('active')).toBe(true);
    expect(handle.getState().unreadCount).toBe(0);

    // Close sheet & receive resolved update on next poll cycle
    handle.close();
    items = [
      makeSummary({
        id: 'fb_ask',
        status: 'resolved',
        unread: true,
        progressNote: '已恢复网络店排档同步',
        updatedAt: '2026-12-08T02:35:00.000Z',
        messageCount: 3,
      }),
    ];

    const origNow = Date.now;
    Date.now = () => origNow() + 120_000;
    try {
      expect(intervals.size).toBe(1);
      for (const fn of intervals.values()) fn();
      await flushMicrotasks();
    } finally {
      Date.now = origNow;
    }

    expect(listCalls).toBeGreaterThanOrEqual(2);
    expect(card.classList.contains('show')).toBe(true);
    expect(mustFind(card, '[data-role="badge"]').textContent).toBe('反馈已上线');
    expect(emitted).toHaveLength(2);

    // Explicit openThread API opens detail directly
    handle.close();
    await handle.openThread('fb_ask');
    expect(mustFind(shadow, '[data-pane="detail"]').classList.contains('active')).toBe(true);

    // Destroy cleans up poll interval
    handle.destroy();
    expect(intervals.size).toBe(0);
  });

  test('shows team feedback switcher and shop filter only for shop/all viewScope without polluting self unread badge', async () => {
    const teamItems: ReporterThreadSummary[] = [
      makeSummary({ id: 'fb_net', title: '网络店排档异常', status: 'needs_info', unread: false, author: '婷婷', shop: '网络店', isMine: false }),
      makeSummary({ id: 'fb_pn', title: 'East team average order mismatch', status: 'open', unread: false, author: 'Alice Chen', shop: 'East Team', isMine: false }),
    ];
    let currentViewScope: 'self' | 'all' = 'all';
    const emitted: FeedbackNotification[] = [];

    env = installDomEnv((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/me/feedback/fb_net')) {
        return new Response(JSON.stringify({
          ok: true,
          thread: { ...makeDetail(teamItems[0]!), author: '婷婷', shop: '网络店', isMine: false },
        }), { status: 200 });
      }
      if (url.includes('/v1/me/feedback?') && url.includes('scope=team')) {
        return new Response(JSON.stringify({ ok: true, items: teamItems, unreadCount: 0, viewScope: currentViewScope }), { status: 200 });
      }
      if (url.includes('/v1/me/feedback?')) {
        return new Response(JSON.stringify({ ok: true, items: [], unreadCount: 0, viewScope: currentViewScope }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'demo-hub',
      ingestKey: 'key_1',
      mode: 'menu',
      locale: 'zh',
      pollIntervalMs: 0,
      onNotification: (n) => emitted.push(n),
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getShadow(env);
    await handle.open('history');
    await flushMicrotasks();

    const scopeBar = mustFind(shadow, '[data-role="hist-scope-bar"]');
    expect(scopeBar.style.display).toBe('flex');
    expect(mustFind(shadow, '[data-tab="history"]').textContent).toContain('反馈记录');
    expect(mustFind(shadow, '[data-num="hist"]').textContent).toBe('0');
    expect(mustFind(shadow, '[data-scope="team"]').textContent).toBe('全员');
    const hostEl = env.document.body.querySelector('[data-shipbox-root="true"]');
    expect(hostEl?.hasAttribute('data-sheet-open')).toBe(true);

    // Switch to team scope -> loads all team items, updates header tab count, displays author+shop, exposes shop dropdown
    mustFind(shadow, '[data-scope="team"]').click();
    await flushMicrotasks();
    expect(shadow.querySelectorAll('.sb-hist-row')).toHaveLength(2);
    expect(mustFind(shadow, '[data-num="hist"]').textContent).toBe('2');
    expect(mustFind(shadow, '.sb-hist-author').textContent).toContain('婷婷');
    expect(shadow.querySelectorAll('.sb-hist-row.needs-you')).toHaveLength(0);
    expect(handle.getState()).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 0 });
    expect(emitted).toHaveLength(0);

    // Empty 待发送 (0) tab stays clickable and renders crisp empty state with direct CTA
    const cartTab = mustFind(shadow, '[data-tab="cart"]');
    expect(cartTab.hasAttribute('disabled')).toBe(false);
    cartTab.click();
    expect(mustFind(shadow, '[data-pane="cart"]').classList.contains('active')).toBe(true);
    expect(mustFind(shadow, '[data-role="cart-list"]').textContent).toContain('暂无待发送反馈');
    expect(mustFind(shadow, '[data-role="cart-list"] .sb-empty-action').textContent).toBe('标注当前页');
    mustFind(shadow, '[data-tab="history"]').click();
    await flushMicrotasks();

    const shopSelect = mustFind(shadow, '[data-role="shop-filter"]');
    expect(shopSelect.style.display).toBe('block');
    shopSelect.value = 'East Team';
    shopSelect.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    expect(shadow.querySelectorAll('.sb-hist-row')).toHaveLength(1);

    // Reset filter and open colleague's thread detail -> shows author chip and collaborative reply placeholder
    shopSelect.value = 'all';
    shopSelect.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    mustFind(shadow, '.sb-hist-row').click();
    await flushMicrotasks();
    expect(mustFind(shadow, '.sb-author-chip').textContent).toBe('婷婷 · 网络店');
    expect(mustFind(shadow, '.sb-composer-box textarea').placeholder).toContain('标明你的姓名');

    // Switching to a self-only user hides the scope switcher completely
    currentViewScope = 'self';
    handle.setReporterAssertion('opaque-staff-token');
    await flushMicrotasks();
    expect(scopeBar.style.display).toBe('none');

    handle.close();
    expect(hostEl?.hasAttribute('data-sheet-open')).toBe(false);
  });

  test('blocks default placeholder text ("1. 纯文字想法" / punctuation-only) across cart, requirement intake, and follow-up reply', async () => {
    const submittedFeedbacks: Array<Record<string, unknown>> = [];
    const submittedReplies: Array<Record<string, unknown>> = [];
    const existingSummary = makeSummary({ id: 'fb_existing_1', status: 'needs_info', unread: false });

    env = installDomEnv((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/feedback') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
        submittedFeedbacks.push(body);
        return new Response(JSON.stringify({ ok: true, id: 'fb_ok', thread: makeDetail(existingSummary) }), { status: 201 });
      }
      if (url.includes('/v1/me/feedback/fb_existing_1/messages') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
        submittedReplies.push(body);
        return new Response(JSON.stringify({ ok: true, thread: makeDetail(existingSummary) }), { status: 201 });
      }
      if (url.includes('/v1/me/feedback/fb_existing_1')) {
        return new Response(JSON.stringify({ ok: true, thread: makeDetail(existingSummary) }), { status: 200 });
      }
      if (url.includes('/v1/me/feedback?')) {
        return new Response(JSON.stringify({ ok: true, items: [existingSummary], unreadCount: 0 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'demo-hub',
      ingestKey: 'key_1',
      mode: 'menu',
      locale: 'zh',
      pollIntervalMs: 0,
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();
    const shadow = getShadow(env);

    // Cart blocks "1. 纯文字想法" and punctuation-only "..."
    await handle.open('cart');
    mustFind(shadow, '[data-act="text"]').click();
    const cartTa = mustFind(shadow, '[data-role="cart-list"] textarea');
    cartTa.value = '1. 纯文字想法';
    cartTa.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    mustFind(shadow, '[data-role="cart-send"]').click();
    await flushMicrotasks();
    expect(submittedFeedbacks).toHaveLength(0);

    const overall = mustFind(shadow, '[data-role="overall"]');
    overall.value = '...';
    overall.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    mustFind(shadow, '[data-role="cart-send"]').click();
    await flushMicrotasks();
    expect(submittedFeedbacks).toHaveLength(0);

    // Requirement pane blocks placeholder-only body
    await handle.open('req');
    const reqBody = mustFind(shadow, '[data-role="req-body"]');
    reqBody.value = '1. 纯文字想法';
    reqBody.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    mustFind(shadow, '[data-role="req-send"]').click();
    await flushMicrotasks();
    expect(submittedFeedbacks).toHaveLength(0);

    // Follow-up reply blocks placeholder-only text without attachments
    await handle.openThread('fb_existing_1');
    await flushMicrotasks();
    const fuInput = mustFind(shadow, '.sb-composer-box textarea');
    fuInput.value = '1. 纯文字想法';
    fuInput.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    mustFind(shadow, '[data-role="fu-send"]').click();
    await flushMicrotasks();
    expect(submittedReplies).toHaveLength(0);
    expect(mustFind(shadow, '.sb-toast').textContent).toContain('补充说明');
  });
});

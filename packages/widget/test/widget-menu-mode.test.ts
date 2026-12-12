import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ReporterThreadDetail, ReporterThreadSummary } from '../../core/src/types.ts';
import type { ShipboxFeedbackState } from '../src/index.ts';
import { FakeElement, FakeEvent, FakeShadowRoot, installDomEnv, type InstalledDomEnv } from './dom-shim.ts';

let captureCalls = 0;
let deferCapture = false;
const captureResolvers: Array<() => void> = [];

mock.module('modern-screenshot', () => ({
  domToCanvas: () => {
    captureCalls += 1;
    if (!deferCapture) return Promise.resolve(null);
    return new Promise<null>((resolve) => {
      captureResolvers.push(() => resolve(null));
    });
  },
}));

const { mountShipboxFeedback } = await import('../src/index.ts');

interface MockApiState {
  threads: ReporterThreadSummary[];
  unreadCount: number;
  details: Record<string, ReporterThreadDetail>;
  listCalls: number;
  submitCalls: number;
  seenAssertions: Array<string | null>;
}

function makeThreadSummary(overrides: Partial<ReporterThreadSummary> & { id: string }): ReporterThreadSummary {
  return {
    id: overrides.id,
    title: overrides.title ?? '示例反馈',
    status: overrides.status ?? 'needs_info',
    route: overrides.route ?? '/dashboard',
    pageTitle: overrides.pageTitle ?? '仪表盘',
    createdAt: overrides.createdAt ?? '2026-12-06T10:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-06T10:05:00.000Z',
    unread: overrides.unread ?? false,
    messageCount: overrides.messageCount ?? 2,
    evidenceCount: overrides.evidenceCount ?? 0,
    progressNote: overrides.progressNote ?? null,
    excerpt: overrides.excerpt ?? '请补充一下截图',
    thumbAssetId: overrides.thumbAssetId ?? null,
    thumbAnnotation: overrides.thumbAnnotation ?? null,
  };
}

function makeThreadDetail(summary: ReporterThreadSummary): ReporterThreadDetail {
  return {
    id: summary.id,
    title: summary.title,
    status: summary.status,
    route: summary.route,
    pageTitle: summary.pageTitle,
    progressNote: summary.progressNote,
    releaseNoteId: null,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messages: [
      {
        id: `msg_${summary.id}_1`,
        role: 'reporter',
        author: '我',
        body: summary.excerpt,
        createdAt: summary.createdAt,
        quickReplies: [],
        evidences: [],
      },
    ],
  };
}

function createMockFetch(state: MockApiState): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (method === 'GET' && url.pathname === '/v1/me/feedback') {
      state.listCalls += 1;
      const headers = new Headers(init?.headers);
      state.seenAssertions.push(headers.get('X-Shipbox-Assertion'));
      return new Response(JSON.stringify({ ok: true, items: state.threads, unreadCount: state.unreadCount }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const replyMatch = /^\/v1\/me\/feedback\/([^/]+)\/messages$/.exec(url.pathname);
    if (method === 'POST' && replyMatch) {
      const id = decodeURIComponent(replyMatch[1]!);
      const thread = state.details[id];
      if (!thread) {
        return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404 });
      }
      return new Response(JSON.stringify({ ok: true, thread }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const detailMatch = /^\/v1\/me\/feedback\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && detailMatch) {
      const id = decodeURIComponent(detailMatch[1]!);
      const thread = state.details[id];
      if (!thread) {
        return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404 });
      }
      return new Response(JSON.stringify({ ok: true, thread }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (method === 'POST' && url.pathname === '/v1/assets') {
      return new Response(
        JSON.stringify({
          ok: true,
          asset: {
            id: 'ast_1',
            kind: 'attachment',
            ext: 'log',
            originalName: 'debug.log',
            sizeBytes: 9,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'POST' && url.pathname === '/v1/feedback') {
      state.submitCalls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { title?: string; message?: string; route?: string; pageTitle?: string };
      const id = `th_new_${state.submitCalls}`;
      const summary = makeThreadSummary({
        id,
        title: body.title || '新反馈',
        status: 'open',
        route: body.route || '/dashboard',
        pageTitle: body.pageTitle || '仪表盘',
        unread: false,
        excerpt: body.message || '新反馈',
      });
      const detail = makeThreadDetail(summary);
      state.threads = [summary, ...state.threads];
      state.details[id] = detail;
      return new Response(JSON.stringify({ ok: true, id, thread: detail }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: false, error: `Unhandled ${method} ${url.pathname}` }), { status: 404 });
  }) as unknown as typeof fetch;
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function getWidgetShadow(env: InstalledDomEnv): FakeShadowRoot {
  const host = env.document.body.querySelector('[data-shipbox-root="true"]');
  if (!host?.shadowRoot) {
    throw new Error('Expected mounted shipbox shadow root');
  }
  return host.shadowRoot;
}

function mustFind(root: FakeShadowRoot | FakeElement, selector: string): FakeElement {
  const el = root.querySelector(selector);
  if (!el) throw new Error(`Expected element matching ${selector}`);
  return el;
}

describe('ShipboxFeedback menu mode, open targets, and state subscription', () => {
  let env: InstalledDomEnv;
  let apiState: MockApiState;
  const cleanupHandles: Array<() => void> = [];

  beforeEach(() => {
    captureCalls = 0;
    deferCapture = false;
    captureResolvers.length = 0;
    const t1 = makeThreadSummary({ id: 'th_1', title: '导出按钮错位', status: 'needs_info', unread: true });
    const t2 = makeThreadSummary({ id: 'th_2', title: '筛选加载慢', status: 'in_progress', unread: false });
    apiState = {
      threads: [t1, t2],
      unreadCount: 1,
      details: {
        th_1: makeThreadDetail(t1),
        th_2: makeThreadDetail(t2),
      },
      listCalls: 0,
      submitCalls: 0,
      seenAssertions: [],
    };
    env = installDomEnv(createMockFetch(apiState));
  });

  afterEach(() => {
    deferCapture = false;
    while (captureResolvers.length > 0) {
      captureResolvers.pop()!();
    }
    while (cleanupHandles.length > 0) {
      cleanupHandles.pop()!();
    }
    env.uninstall();
  });

  test('open() defaults to sheet (history) in menu mode without dock or capture, and to mark in pill mode', async () => {
    const menuHandle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-menu',
      ingestKey: 'key-1',
      mode: 'menu',
    });
    cleanupHandles.push(() => menuHandle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    await menuHandle.open();
    await flushMicrotasks();

    expect(captureCalls).toBe(0);
    expect(mustFind(shadow, '.sb-sheet').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '[data-pane="history"]').classList.contains('active')).toBe(true);
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(false);

    mustFind(shadow, '.sb-close-x').click();
    expect(mustFind(shadow, '.sb-sheet').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(false);

    menuHandle.destroy();

    const pillHandle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-pill',
      ingestKey: 'key-1',
      mode: 'pill',
    });
    cleanupHandles.push(() => pillHandle.destroy());
    await flushMicrotasks();

    const pillShadow = getWidgetShadow(env);
    await pillHandle.open();
    await flushMicrotasks();

    expect(captureCalls).toBe(1);
    expect(mustFind(pillShadow, '.sb-dock').classList.contains('show')).toBe(true);
    expect(mustFind(pillShadow, '.sb-stage').classList.contains('show')).toBe(true);
    expect(mustFind(pillShadow, '.sb-sheet').classList.contains('show')).toBe(false);
  });

  test('explicit open targets history, cart, sheet, and mark resolve expected panes and dock state', async () => {
    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-targets',
      ingestKey: 'key-1',
      mode: 'menu',
      locale: 'zh',
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);

    await handle.open('cart');
    expect(mustFind(shadow, '[data-pane="cart"]').classList.contains('active')).toBe(true);
    expect(mustFind(shadow, '[data-role="cart-list"] .sb-empty').textContent).toContain('暂无待发送反馈');
    expect(mustFind(shadow, '[data-role="cart-list"] .sb-empty-action').textContent).toBe('标注当前页');
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(false);

    mustFind(shadow, '[data-act="text"]').click();
    expect(handle.getState().cartCount).toBe(1);

    await handle.open('sheet');
    expect(mustFind(shadow, '[data-pane="history"]').classList.contains('active')).toBe(true);

    apiState.unreadCount = 0;
    apiState.threads = apiState.threads.map((t) => ({ ...t, unread: false }));
    await handle.open('history');
    await flushMicrotasks();
    expect(handle.getState().unreadCount).toBe(0);

    await handle.open('sheet');
    expect(mustFind(shadow, '[data-pane="cart"]').classList.contains('active')).toBe(true);

    await handle.open('history');
    expect(mustFind(shadow, '[data-pane="history"]').classList.contains('active')).toBe(true);

    await handle.open('mark');
    expect(captureCalls).toBe(1);
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(true);

    await handle.open('history');
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '.sb-sheet').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '[data-pane="history"]').classList.contains('active')).toBe(true);
  });

  test('getState and subscribe emit on history load, cart add/remove, thread read, and reset on destroy', async () => {
    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-state',
      ingestKey: 'key-1',
      mode: 'menu',
    });
    cleanupHandles.push(() => handle.destroy());

    const seen: ShipboxFeedbackState[] = [];
    const throwingUnsub = handle.subscribe(() => {
      throw new Error('listener failure must not break siblings');
    });
    const unsub = handle.subscribe((s) => seen.push(s));

    expect(seen).toEqual([{ unreadCount: 0, cartCount: 0, threadCount: 0 }]);

    await flushMicrotasks();
    expect(handle.getState()).toEqual({ unreadCount: 1, cartCount: 0, threadCount: 2 });
    expect(seen[seen.length - 1]).toEqual({ unreadCount: 1, cartCount: 0, threadCount: 2 });

    const shadow = getWidgetShadow(env);
    await handle.open('history');
    await flushMicrotasks();

    mustFind(shadow, '[data-act="hist-text"]').click();
    expect(handle.getState()).toEqual({ unreadCount: 1, cartCount: 1, threadCount: 2 });
    expect(seen[seen.length - 1]).toEqual({ unreadCount: 1, cartCount: 1, threadCount: 2 });

    mustFind(shadow, '[data-role="cart-list"] .sb-link-btn.danger').click();
    expect(handle.getState()).toEqual({ unreadCount: 1, cartCount: 0, threadCount: 2 });
    expect(seen[seen.length - 1]).toEqual({ unreadCount: 1, cartCount: 0, threadCount: 2 });

    await handle.open('history');
    await flushMicrotasks();
    const unreadRow = mustFind(shadow, '[data-role="hist-list"] .sb-hist-row.needs-you');
    unreadRow.click();
    await flushMicrotasks();

    expect(handle.getState()).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 2 });
    expect(seen[seen.length - 1]).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 2 });

    handle.destroy();
    expect(handle.getState()).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 0 });
    expect(seen[seen.length - 1]).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 0 });

    const countAfterDestroy = seen.length;
    handle.destroy();
    expect(seen.length).toBe(countAfterDestroy);

    throwingUnsub();
    unsub();
  });

  test('history footer actions hist-text, hist-file, and hist-mark switch panes cleanly and submit clears dock', async () => {
    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-footer',
      ingestKey: 'key-1',
      mode: 'menu',
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    await handle.open('history');
    await flushMicrotasks();

    mustFind(shadow, '[data-act="hist-text"]').click();
    expect(mustFind(shadow, '[data-pane="cart"]').classList.contains('active')).toBe(true);
    const notes = shadow.querySelectorAll('[data-role="cart-list"] textarea');
    expect(notes.length).toBe(1);
    expect(shadow.activeElement).toBe(notes[0]!);

    await handle.open('history');
    await flushMicrotasks();
    const cartFileIn = mustFind(shadow, '[data-role="cart-file"]');
    const beforeClicks = cartFileIn.clickCount;
    mustFind(shadow, '[data-act="hist-file"]').click();
    expect(cartFileIn.clickCount).toBe(beforeClicks + 1);

    cartFileIn.files = [new File(['hello log'], 'debug.log', { type: 'text/plain' })];
    cartFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    expect(mustFind(shadow, '[data-pane="cart"]').classList.contains('active')).toBe(true);
    expect(handle.getState().cartCount).toBe(2);
    expect(mustFind(shadow, '[data-role="cart-send"]').disabled).toBe(false);

    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '[data-act="hist-mark"]').click();
    await flushMicrotasks();
    expect(captureCalls).toBe(1);
    expect(mustFind(shadow, '.sb-sheet').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(true);

    mustFind(shadow, '[data-act="sheet"]').click();
    expect(mustFind(shadow, '[data-pane="cart"]').classList.contains('active')).toBe(true);
    mustFind(shadow, '[data-role="cart-list"] .sb-link-btn.danger').click();
    expect(handle.getState().cartCount).toBe(1);

    const fileNote = mustFind(shadow, '[data-role="cart-list"] textarea');
    fileNote.value = '附上 debug.log 方便排查';
    fileNote.dispatchEvent(new FakeEvent('input', { bubbles: true }));

    mustFind(shadow, '[data-role="cart-send"]').click();
    await flushMicrotasks();
    expect(apiState.submitCalls).toBe(1);
    expect(handle.getState().cartCount).toBe(0);
    expect(mustFind(shadow, '[data-pane="detail"]').classList.contains('active')).toBe(true);

    mustFind(shadow, '.sb-close-x').click();
    expect(mustFind(shadow, '.sb-sheet').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(false);
  });

  test('window.ShipboxFeedback preserves pre-mount and cross-remount subscriptions and resets on destroy', async () => {
    const tag = 'global-subscriptions';
    await import(`../src/auto-script.ts?${tag}`);
    const globalApi = env.window.ShipboxFeedback;
    expect(globalApi).toBeDefined();
    cleanupHandles.push(() => globalApi!.destroy());

    const seen: ShipboxFeedbackState[] = [];
    const unsub = globalApi!.subscribe((s) => seen.push(s));
    expect(seen).toEqual([{ unreadCount: 0, cartCount: 0, threadCount: 0 }]);
    expect(globalApi!.getState()).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 0 });

    globalApi!.mount({
      endpoint: 'https://fb.example.test',
      appId: 'app-global-1',
      ingestKey: 'key-1',
      mode: 'menu',
    });
    await flushMicrotasks();
    expect(globalApi!.getState()).toEqual({ unreadCount: 1, cartCount: 0, threadCount: 2 });
    expect(seen[seen.length - 1]).toEqual({ unreadCount: 1, cartCount: 0, threadCount: 2 });

    await globalApi!.open('history');
    const shadow1 = getWidgetShadow(env);
    expect(mustFind(shadow1, '[data-pane="history"]').classList.contains('active')).toBe(true);
    expect(captureCalls).toBe(0);

    apiState.threads = [makeThreadSummary({ id: 'th_3', title: '第三条', status: 'open', unread: false })];
    apiState.unreadCount = 0;
    globalApi!.mount({
      endpoint: 'https://fb.example.test',
      appId: 'app-global-2',
      ingestKey: 'key-2',
      mode: 'menu',
    });
    await flushMicrotasks();
    expect(globalApi!.getState()).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 1 });
    expect(seen[seen.length - 1]).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 1 });

    globalApi!.destroy();
    expect(globalApi!.getState()).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 0 });
    expect(seen[seen.length - 1]).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 0 });

    unsub();
  });

  test('never leaves a ghost floating dock after open(), finish-target, clearing drafts, or switching reporter', async () => {
    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-ghost-dock',
      ingestKey: 'key-1',
      mode: 'menu',
      reporterAssertion: 'assert-user-a',
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();
    const shadow = getWidgetShadow(env);

    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '[data-act="hist-mark"]').click();
    await flushMicrotasks();
    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '.sb-close-x').click();
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(false);

    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '[data-role="hist-list"] .sb-hist-row').click();
    await flushMicrotasks();
    mustFind(shadow, '[data-act="fu-mark"]').click();
    await flushMicrotasks();
    mustFind(shadow, '[data-act="finish-target"]').click();
    await flushMicrotasks();
    mustFind(shadow, '.sb-composer-box textarea').value = '已补充复现说明';
    mustFind(shadow, '[data-role="fu-send"]').click();
    await flushMicrotasks();
    mustFind(shadow, '.sb-close-x').click();
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(false);

    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '[data-act="hist-mark"]').click();
    await flushMicrotasks();
    mustFind(shadow, '[data-act="sheet"]').click();
    mustFind(shadow, '[data-act="hist-text"]').click();
    mustFind(shadow, '[data-role="cart-list"] .sb-link-btn.danger').click();
    mustFind(shadow, '.sb-close-x').click();
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(false);

    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '[data-act="hist-mark"]').click();
    await flushMicrotasks();
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(true);
    handle.setReporterAssertion('assert-user-b');
    await flushMicrotasks();
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(false);
  });

  test('3s delay countdown is cancelled when opening sheet and never hijacks Feedback Center', async () => {
    const intervals = new Map<number, () => void>();
    let nextId = 1000;
    env.window.setInterval = ((fn: () => void) => {
      const id = nextId++;
      intervals.set(id, fn);
      return id;
    }) as unknown as typeof setInterval;
    env.window.clearInterval = ((id: number) => {
      intervals.delete(id);
    }) as unknown as typeof clearInterval;

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-delay-cancel',
      ingestKey: 'key-1',
      mode: 'menu',
      pollIntervalMs: 0,
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();
    const shadow = getWidgetShadow(env);

    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '[data-act="hist-mark"]').click();
    await flushMicrotasks();
    const callsBeforeDelay = captureCalls;

    mustFind(shadow, '[data-act="delay"]').click();
    expect(intervals.size).toBe(1);
    expect(mustFind(shadow, '.sb-countdown').classList.contains('show')).toBe(true);

    await handle.open('history');
    await flushMicrotasks();
    expect(intervals.size).toBe(0);
    expect(mustFind(shadow, '.sb-countdown').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '.sb-sheet').classList.contains('show')).toBe(true);

    for (let tick = 0; tick < 3; tick += 1) {
      for (const fn of [...intervals.values()]) fn();
    }
    await flushMicrotasks();

    expect(captureCalls - callsBeforeDelay).toBe(0);
    expect(mustFind(shadow, '.sb-sheet').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(false);
  });

  test('cancelling mid-capture via browse or open() resets mark button and allows immediate re-entry', async () => {
    deferCapture = true;
    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-capture-cancel',
      ingestKey: 'key-1',
      mode: 'menu',
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();
    const shadow = getWidgetShadow(env);

    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '[data-act="hist-mark"]').click();
    expect(mustFind(shadow, '[data-mode="mark"]').disabled).toBe(true);

    mustFind(shadow, '[data-mode="browse"]').click();
    expect(mustFind(shadow, '[data-mode="mark"]').disabled).toBe(false);
    captureResolvers.shift()!();
    await flushMicrotasks();
    expect(mustFind(shadow, '[data-mode="mark"]').disabled).toBe(false);
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(false);

    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '[data-act="hist-mark"]').click();
    await handle.open('history');
    mustFind(shadow, '[data-act="hist-mark"]').click();
    expect(captureResolvers.length).toBe(2);

    const resolveStale = captureResolvers.shift()!;
    const resolveFresh = captureResolvers.shift()!;
    resolveStale();
    await flushMicrotasks();
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '[data-mode="mark"]').disabled).toBe(true);

    resolveFresh();
    await flushMicrotasks();
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '[data-mode="mark"]').disabled).toBe(false);
  });

  test('isolates drafts by reporter scope across remount and in-place switch while preserving sba1 refresh', async () => {
    const makeSba1 = (sub: string, exp: number): string => {
      const payload = Buffer.from(JSON.stringify({ appId: 'app-scope', sub, exp }), 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
      return `sba1.${payload}.sig_${exp}`;
    };

    const userAToken1 = makeSba1('emp_a', 1_700_000_000);
    const userAToken2 = makeSba1('emp_a', 1_700_086_400);
    const userBToken = makeSba1('emp_b', 1_700_086_400);

    apiState.unreadCount = 0;
    apiState.threads = [];

    const handleA = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-scope',
      ingestKey: 'key-1',
      mode: 'menu',
      reporterAssertion: userAToken1,
    });
    cleanupHandles.push(() => handleA.destroy());
    await flushMicrotasks();

    const shadowA = getWidgetShadow(env);
    await handleA.open('sheet');
    mustFind(shadowA, '[data-act="hist-text"]').click();
    const noteA = mustFind(shadowA, '[data-role="cart-list"] textarea');
    noteA.value = '账号 A 的私密草稿';
    noteA.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    expect(handleA.getState().cartCount).toBe(1);

    handleA.setReporterAssertion(userAToken2);
    await flushMicrotasks();
    expect(handleA.getState().cartCount).toBe(1);
    expect(mustFind(shadowA, '[data-role="cart-list"] textarea').value).toBe('账号 A 的私密草稿');

    handleA.setReporterAssertion(userBToken);
    await flushMicrotasks();
    expect(handleA.getState().cartCount).toBe(0);
    expect(shadowA.querySelector('[data-role="cart-list"] textarea')).toBeNull();

    handleA.destroy();

    const handleB = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-scope',
      ingestKey: 'key-1',
      mode: 'menu',
      reporterAssertion: userBToken,
    });
    cleanupHandles.push(() => handleB.destroy());
    await flushMicrotasks();
    await handleB.open('sheet');
    const shadowB = getWidgetShadow(env);
    expect(handleB.getState().cartCount).toBe(0);
    expect(mustFind(shadowB, '[data-pane="history"]').classList.contains('active')).toBe(true);
    handleB.destroy();

    const handleARemount = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-scope',
      ingestKey: 'key-1',
      mode: 'menu',
      reporterAssertion: userAToken2,
    });
    cleanupHandles.push(() => handleARemount.destroy());
    await flushMicrotasks();
    expect(handleARemount.getState().cartCount).toBe(1);
    handleARemount.destroy();

    const opaqueA = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-scope',
      ingestKey: 'key-1',
      mode: 'menu',
      reporterAssertion: 'opaque-token-a',
    });
    cleanupHandles.push(() => opaqueA.destroy());
    await flushMicrotasks();
    await opaqueA.open('cart');
    mustFind(getWidgetShadow(env), '[data-act="text"]').click();
    expect(opaqueA.getState().cartCount).toBe(1);
    opaqueA.setReporterAssertion('opaque-token-b');
    await flushMicrotasks();
    expect(opaqueA.getState().cartCount).toBe(0);
  });

  test('resolveScriptEndpoint preserves reverse-proxy subpath and honors explicit data-endpoint', async () => {
    const { resolveScriptEndpoint } = await import('../src/auto-script.ts');
    expect(
      resolveScriptEndpoint({ src: 'https://203.0.113.10/shipbox/widget.js', dataset: {} as DOMStringMap }, 'https://203.0.113.10/'),
    ).toBe('https://203.0.113.10/shipbox');
    expect(
      resolveScriptEndpoint({ src: 'https://feedback.example.com/widget.js?v=1', dataset: {} as DOMStringMap }, 'https://app.example.com/'),
    ).toBe('https://feedback.example.com');
    expect(
      resolveScriptEndpoint({ src: 'https://cdn.example.com/widget.js', dataset: { endpoint: 'https://203.0.113.10/shipbox/' } as unknown as DOMStringMap }),
    ).toBe('https://203.0.113.10/shipbox');
  });

  test('auto-script handles pre-DOMContentLoaded destroy/open/assertion and clears stale assertion on explicit mount()', async () => {
    const loadAutoScript = (tag: string): Promise<unknown> => import(`../src/auto-script.ts?${tag}`);

    const scriptA = env.document.createElement('script');
    scriptA.src = 'https://fb.example.test/widget.js?v=2';
    scriptA.dataset.app = 'app-auto-a';
    scriptA.dataset.key = 'key-1';
    scriptA.dataset.mode = 'menu';
    scriptA.dataset.assertion = 'assert-logged-out';
    env.document.currentScript = scriptA as never;
    env.document.readyState = 'loading';

    await loadAutoScript('reg-destroy-before-dcl');
    env.window.ShipboxFeedback!.destroy();
    env.document.readyState = 'interactive';
    env.document.dispatchEvent(new FakeEvent('DOMContentLoaded'));
    await flushMicrotasks();
    expect(env.document.body.querySelectorAll('[data-shipbox-root="true"]').length).toBe(0);
    expect(apiState.seenAssertions).toEqual([]);

    const scriptB = env.document.createElement('script');
    scriptB.src = 'https://fb.example.test/widget.js?v=2';
    scriptB.dataset.app = 'app-auto-b';
    scriptB.dataset.key = 'key-1';
    scriptB.dataset.mode = 'menu';
    scriptB.dataset.assertion = 'assert-user-a';
    env.document.currentScript = scriptB as never;
    env.document.readyState = 'loading';

    await loadAutoScript('reg-pre-dcl-open-and-assertion');
    cleanupHandles.push(() => env.window.ShipboxFeedback?.destroy());
    env.window.ShipboxFeedback!.setReporterAssertion('assert-user-b');
    await env.window.ShipboxFeedback!.open('history');
    env.document.readyState = 'interactive';
    env.document.dispatchEvent(new FakeEvent('DOMContentLoaded'));
    await flushMicrotasks();

    expect(apiState.seenAssertions).toEqual(['assert-user-b']);
    expect(mustFind(getWidgetShadow(env), '.sb-sheet').classList.contains('show')).toBe(true);
    env.window.ShipboxFeedback!.destroy();

    apiState.seenAssertions.length = 0;
    env.document.currentScript = null;
    env.document.readyState = 'complete';
    await loadAutoScript('reg-explicit-remount-clears-assertion');
    env.window.ShipboxFeedback!.mount({
      endpoint: 'https://fb.example.test',
      appId: 'app-auto-c',
      ingestKey: 'key-1',
      mode: 'menu',
      reporterAssertion: 'assert-user-a',
    });
    env.window.ShipboxFeedback!.setReporterAssertion('assert-user-a');
    await flushMicrotasks();

    apiState.seenAssertions.length = 0;
    env.window.ShipboxFeedback!.mount({
      endpoint: 'https://fb.example.test',
      appId: 'app-auto-c',
      ingestKey: 'key-1',
      mode: 'menu',
    });
    await flushMicrotasks();
    expect(apiState.seenAssertions).toEqual([null]);
  });
});

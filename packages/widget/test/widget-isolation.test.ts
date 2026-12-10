import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ReporterThreadDetail, ReporterThreadSummary } from '../../core/src/types.ts';
import { FakeElement, FakeEvent, FakeShadowRoot, installDomEnv, type InstalledDomEnv } from './dom-shim.ts';

mock.module('modern-screenshot', () => ({
  domToCanvas: () => Promise.resolve(null),
}));

const { mountShipboxFeedback } = await import('../src/index.ts');

function makeSba1(sub: string, exp: number, appId = 'app-iso'): string {
  const payload = Buffer.from(JSON.stringify({ appId, sub, exp }), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `sba1.${payload}.sig_${sub}_${exp}`;
}

function makeThreadSummary(overrides: Partial<ReporterThreadSummary> & { id: string }): ReporterThreadSummary {
  return {
    id: overrides.id,
    title: overrides.title ?? '示例反馈',
    status: overrides.status ?? 'needs_info',
    route: overrides.route ?? '/orders',
    pageTitle: overrides.pageTitle ?? '订单列表',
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

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function getWidgetShadow(env: InstalledDomEnv): FakeShadowRoot {
  const host = env.document.body.querySelector('[data-shipbox-root="true"]');
  if (!host?.shadowRoot) throw new Error('Expected mounted shipbox shadow root');
  return host.shadowRoot;
}

function mustFind(root: FakeShadowRoot | FakeElement, selector: string): FakeElement {
  const el = root.querySelector(selector);
  if (!el) throw new Error(`Expected element matching ${selector}`);
  return el;
}

interface RecordedRequest {
  method: string;
  path: string;
  assertion: string | null;
}

interface IsolationMockServer {
  byUser: Record<string, { threads: ReporterThreadSummary[]; unreadCount: number; details: Record<string, ReporterThreadDetail> }>;
  requests: RecordedRequest[];
  deferUploads: boolean;
  uploadResolvers: Array<() => void>;
}

function resolveMockUser(assertion: string | null): string {
  if (!assertion) return 'anon';
  const parts = assertion.split('.');
  if (parts.length === 3 && parts[0] === 'sba1') {
    const pad = '='.repeat((4 - (parts[1]!.length % 4)) % 4);
    const decoded = Buffer.from(parts[1]!.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded) as { sub?: string };
    if (parsed.sub) return parsed.sub;
  }
  return assertion;
}

function createIsolationFetch(server: IsolationMockServer): typeof fetch {
  let assetSeq = 0;
  let submitSeq = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const assertion = headers.get('X-Shipbox-Assertion');
    const userKey = resolveMockUser(assertion);
    server.requests.push({ method, path: url.pathname, assertion });

    const bucket = server.byUser[userKey] ?? { threads: [], unreadCount: 0, details: {} };

    if (method === 'GET' && url.pathname === '/v1/me/feedback') {
      return new Response(
        JSON.stringify({ ok: true, items: bucket.threads, unreadCount: bucket.unreadCount }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const replyMatch = /^\/v1\/me\/feedback\/([^/]+)\/messages$/.exec(url.pathname);
    if (method === 'POST' && replyMatch) {
      const id = decodeURIComponent(replyMatch[1]!);
      const thread = bucket.details[id];
      if (!thread) return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404 });
      return new Response(JSON.stringify({ ok: true, thread }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const detailMatch = /^\/v1\/me\/feedback\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && detailMatch) {
      const id = decodeURIComponent(detailMatch[1]!);
      const thread = bucket.details[id];
      if (!thread) return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404 });
      return new Response(JSON.stringify({ ok: true, thread }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (method === 'POST' && url.pathname === '/v1/assets') {
      assetSeq += 1;
      const aid = `ast_${assetSeq}`;
      if (server.deferUploads) {
        await new Promise<void>((resolve) => {
          server.uploadResolvers.push(resolve);
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          asset: {
            id: aid,
            kind: 'attachment',
            ext: 'png',
            mime: 'image/png',
            originalName: `shot-${assetSeq}.png`,
            sizeBytes: 12,
            createdAt: '2026-12-06T10:10:00.000Z',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'POST' && url.pathname === '/v1/feedback') {
      submitSeq += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { title?: string; message?: string };
      const id = `th_new_${submitSeq}`;
      const summary = makeThreadSummary({ id, title: body.title || '新反馈', status: 'open', excerpt: body.message || '新反馈' });
      const detail = makeThreadDetail(summary);
      return new Response(JSON.stringify({ ok: true, id, thread: detail }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: false, error: `Unhandled ${method} ${url.pathname}` }), { status: 404 });
  }) as unknown as typeof fetch;
}

describe('Widget reporter identity isolation, sba1 refresh, and needs_info indicator', () => {
  let env: InstalledDomEnv;
  let server: IsolationMockServer;
  const cleanupHandles: Array<() => void> = [];

  beforeEach(() => {
    const aThread = makeThreadSummary({ id: 'th_a1', title: 'A 的工单', status: 'needs_info', unread: true });
    const bThread = makeThreadSummary({ id: 'th_b1', title: 'B 的工单', status: 'in_progress', unread: false });
    server = {
      byUser: {
        user_a: { threads: [aThread], unreadCount: 1, details: { th_a1: makeThreadDetail(aThread) } },
        user_b: { threads: [bThread], unreadCount: 0, details: { th_b1: makeThreadDetail(bThread) } },
      },
      requests: [],
      deferUploads: false,
      uploadResolvers: [],
    };
    env = installDomEnv(createIsolationFetch(server));
  });

  afterEach(() => {
    while (server.uploadResolvers.length > 0) server.uploadResolvers.pop()!();
    while (cleanupHandles.length > 0) cleanupHandles.pop()!();
    env.uninstall();
  });

  test('mid-upload setReporterAssertion(userB) aborts sendItemsAsThread before submitFeedback, clears overallInput, and closes lightbox', async () => {
    const tokenA = makeSba1('user_a', 1_700_000_000);
    const tokenB = makeSba1('user_b', 1_700_000_000);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-iso',
      ingestKey: 'key-1',
      mode: 'menu',
      locale: 'zh',
      reporterAssertion: tokenA,
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    await handle.open('cart');

    // Attach 2 image files for User A so upload runs in two sequential steps and preview opens lightbox
    const cartFileIn = mustFind(shadow, '[data-role="cart-file"]');
    cartFileIn.files = [
      new File(['img-bytes-1'], 'secret-a-1.png', { type: 'image/png' }),
      new File(['img-bytes-2'], 'secret-a-2.png', { type: 'image/png' }),
    ];
    cartFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    expect(handle.getState().cartCount).toBe(2);

    // Type User A's overall summary and open User A's image in lightbox
    const overallInput = mustFind(shadow, '[data-role="overall"]');
    overallInput.value = '用户 A 的机密整体说明';
    overallInput.dispatchEvent(new FakeEvent('input', { bubbles: true }));

    mustFind(shadow, '[data-role="cart-list"] .sb-thumb').click();
    const lightbox = mustFind(shadow, '.sb-lightbox');
    const lightboxImg = mustFind(lightbox, 'img');
    expect(lightbox.classList.contains('show')).toBe(true);
    expect(lightboxImg.getAttribute('src')).toBeTruthy();

    // Defer asset uploads and kick off User A's submission
    server.deferUploads = true;
    server.requests.length = 0;
    mustFind(shadow, '[data-role="cart-send"]').click();
    await flushMicrotasks();

    expect(server.uploadResolvers).toHaveLength(1);
    expect(server.requests.filter(r => r.path === '/v1/assets')).toEqual([
      { method: 'POST', path: '/v1/assets', assertion: tokenA },
    ]);

    // Switch to User B mid-upload!
    handle.setReporterAssertion(tokenB);

    // Immediately cleared for User B: overallInput emptied, lightbox closed, cart switched, send button not stuck
    expect(overallInput.value).toBe('');
    expect(lightbox.classList.contains('show')).toBe(false);
    expect(lightboxImg.getAttribute('src')).toBeNull();
    expect(handle.getState().cartCount).toBe(0);
    expect(mustFind(shadow, '[data-role="cart-send"]').textContent).toBe('发送全部 (0)');

    // Finish User A's deferred first asset upload -> MUST abort before uploading item 2 and before POST /v1/feedback!
    server.uploadResolvers.shift()!();
    await flushMicrotasks();

    expect(server.uploadResolvers).toHaveLength(0);
    expect(server.requests.filter(r => r.path === '/v1/assets')).toHaveLength(1);
    expect(server.requests.filter(r => r.path === '/v1/feedback')).toHaveLength(0);
    expect(handle.getState()).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 1 });
  });

  test('mid-upload setReporterAssertion(userB) also aborts sendFollowupReply before posting reply under User B', async () => {
    const tokenA = makeSba1('user_a', 1_700_000_000);
    const tokenB = makeSba1('user_b', 1_700_000_000);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-iso',
      ingestKey: 'key-1',
      mode: 'menu',
      locale: 'zh',
      reporterAssertion: tokenA,
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '[data-role="hist-list"] .sb-hist-row').click();
    await flushMicrotasks();

    const fuFileIn = mustFind(shadow, '[data-role="fu-file-in"]');
    fuFileIn.files = [new File(['reply-img'], 'reply-a.png', { type: 'image/png' })];
    fuFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    mustFind(shadow, '.sb-composer-box textarea').value = '用户 A 的追问';

    server.deferUploads = true;
    server.requests.length = 0;
    mustFind(shadow, '[data-role="fu-send"]').click();
    await flushMicrotasks();
    expect(server.uploadResolvers).toHaveLength(1);

    handle.setReporterAssertion(tokenB);
    expect(mustFind(shadow, '[data-pane="history"]').classList.contains('active')).toBe(true);
    expect(mustFind(shadow, '.sb-composer-box textarea').value).toBe('');

    server.uploadResolvers.shift()!();
    await flushMicrotasks();

    expect(server.requests.filter(r => r.path.endsWith('/messages'))).toHaveLength(0);
  });

  test('same-user sba1 token refresh preserves detail view and follow-up draft while using refreshed token for next API call', async () => {
    const tokenA1 = makeSba1('user_a', 1_700_000_000);
    const tokenA2 = makeSba1('user_a', 1_700_086_400);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-iso',
      ingestKey: 'key-1',
      mode: 'menu',
      reporterAssertion: tokenA1,
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    await handle.open('history');
    await flushMicrotasks();
    mustFind(shadow, '[data-role="hist-list"] .sb-hist-row').click();
    await flushMicrotasks();

    expect(mustFind(shadow, '[data-pane="detail"]').classList.contains('active')).toBe(true);
    const replyBox = mustFind(shadow, '.sb-composer-box textarea');
    replyBox.value = '正在输入的补充回复内容';
    replyBox.dispatchEvent(new FakeEvent('input', { bubbles: true }));

    const listCountBefore = server.requests.filter(r => r.method === 'GET' && r.path === '/v1/me/feedback').length;

    // Refresh expiring sba1 JWT for the SAME user
    handle.setReporterAssertion(tokenA2);
    await flushMicrotasks();

    // View and draft are preserved completely without triggering a disruptive reset
    expect(mustFind(shadow, '[data-pane="detail"]').classList.contains('active')).toBe(true);
    expect(replyBox.value).toBe('正在输入的补充回复内容');
    expect(server.requests.filter(r => r.method === 'GET' && r.path === '/v1/me/feedback')).toHaveLength(listCountBefore);

    // Subsequent API call uses the refreshed tokenA2!
    mustFind(shadow, '[data-role="fu-send"]').click();
    await flushMicrotasks();

    const replyReqs = server.requests.filter(r => r.method === 'POST' && r.path === '/v1/me/feedback/th_a1/messages');
    expect(replyReqs).toEqual([
      { method: 'POST', path: '/v1/me/feedback/th_a1/messages', assertion: tokenA2 },
    ]);
  });

  test('switching User A -> User B clears cart, drafts, and history cleanly and restores User A cart on switch back', async () => {
    const tokenA = makeSba1('user_a', 1_700_000_000);
    const tokenB = makeSba1('user_b', 1_700_000_000);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-iso',
      ingestKey: 'key-1',
      mode: 'menu',
      locale: 'zh',
      reporterAssertion: tokenA,
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    await handle.open('cart');
    mustFind(shadow, '[data-act="text"]').click();
    const noteA = mustFind(shadow, '[data-role="cart-list"] textarea');
    noteA.value = 'A 的纯文字草稿';
    noteA.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    mustFind(shadow, '[data-role="overall"]').value = 'A 的总结';
    expect(handle.getState()).toEqual({ unreadCount: 1, cartCount: 1, threadCount: 1 });

    // Switch to User B
    handle.setReporterAssertion(tokenB);
    await flushMicrotasks();
    expect(handle.getState()).toEqual({ unreadCount: 0, cartCount: 0, threadCount: 1 });
    expect(mustFind(shadow, '[data-role="overall"]').value).toBe('');
    expect(shadow.querySelector('[data-role="cart-list"] textarea')).toBeNull();

    await handle.open('history');
    await flushMicrotasks();
    expect(mustFind(shadow, '[data-role="hist-list"]').textContent).toContain('B 的工单');
    expect(mustFind(shadow, '[data-role="hist-list"]').textContent).not.toContain('A 的工单');

    // Switch back to User A -> User A's saved cart & history return cleanly
    handle.setReporterAssertion(tokenA);
    await flushMicrotasks();
    expect(handle.getState()).toEqual({ unreadCount: 1, cartCount: 1, threadCount: 1 });
    expect(mustFind(shadow, '[data-role="hist-list"]').textContent).toContain('A 的工单');
    await handle.open('cart');
    expect(mustFind(shadow, '[data-role="cart-list"] textarea').value).toBe('A 的纯文字草稿');
  });

  test('needs_info filter dot reflects only needs_info threads and does not falsely light up for unread resolved threads', async () => {
    const resolvedUnread = makeThreadSummary({
      id: 'th_resolved',
      title: '已修复的导出问题',
      status: 'resolved',
      unread: true,
    });
    server.byUser.user_c = {
      threads: [resolvedUnread],
      unreadCount: 1,
      details: { th_resolved: makeThreadDetail(resolvedUnread) },
    };

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-iso',
      ingestKey: 'key-1',
      mode: 'pill',
      reporterAssertion: makeSba1('user_c', 1_700_000_000),
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    await handle.open('history');
    await flushMicrotasks();

    // Unread resolved thread lights up launcher/dock/tab dots, NOT the "待回复" (needs_info) filter pill dot!
    expect(mustFind(shadow, '[data-role="l-dot"]').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '[data-role="d-dot"]').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '[data-dot="hist"]').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '[data-fdot="needs_info"]').classList.contains('show')).toBe(false);

    // When a needs_info thread exists (even if already read / unreadCount === 0), the "待回复" dot DOES show
    const needsReplyRead = makeThreadSummary({
      id: 'th_needs',
      title: '请确认筛选范围',
      status: 'needs_info',
      unread: false,
    });
    server.byUser.user_d = {
      threads: [needsReplyRead],
      unreadCount: 0,
      details: { th_needs: makeThreadDetail(needsReplyRead) },
    };
    handle.setReporterAssertion(makeSba1('user_d', 1_700_000_000));
    await flushMicrotasks();

    expect(mustFind(shadow, '[data-dot="hist"]').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '[data-fdot="needs_info"]').classList.contains('show')).toBe(true);
  });
});

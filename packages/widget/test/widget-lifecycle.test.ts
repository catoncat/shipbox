import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ReporterThreadDetail, ReporterThreadSummary } from '../../core/src/types.ts';
import { WidgetApiClient } from '../src/api-client.ts';
import { FakeElement, FakeEvent, FakeShadowRoot, installDomEnv, type InstalledDomEnv } from './dom-shim.ts';

mock.module('modern-screenshot', () => ({
  domToCanvas: () => Promise.resolve(null),
}));

const { mountShipboxFeedback } = await import('../src/index.ts');

function makeSba1(sub: string, exp: number, appId = 'app-life'): string {
  const payload = Buffer.from(JSON.stringify({ appId, sub, exp }), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `sba1.${payload}.sig_${sub}_${exp}`;
}

function makePointerEvent(
  type: string,
  props: { clientX?: number; clientY?: number; button?: number; target?: unknown } = {},
): FakeEvent {
  const ev = new FakeEvent(type, { bubbles: true });
  return Object.assign(ev, {
    clientX: props.clientX ?? 0,
    clientY: props.clientY ?? 0,
    button: props.button ?? 0,
    ...(props.target ? { target: props.target } : {}),
  });
}

function makeKeyEvent(
  key: string,
  props: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; code?: string } = {},
): FakeEvent {
  const ev = new FakeEvent('keydown', { bubbles: true });
  return Object.assign(ev, {
    key,
    code: props.code ?? '',
    metaKey: props.metaKey ?? false,
    ctrlKey: props.ctrlKey ?? false,
    shiftKey: props.shiftKey ?? false,
    altKey: props.altKey ?? false,
  });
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

function makeThreadDetail(id: string, title = '新反馈'): ReporterThreadDetail {
  return {
    id,
    title,
    status: 'open',
    route: '/dashboard',
    pageTitle: 'Test Page',
    progressNote: null,
    releaseNoteId: null,
    createdAt: '2026-12-07T08:00:00.000Z',
    updatedAt: '2026-12-07T08:00:00.000Z',
    messages: [
      {
        id: `msg_${id}_1`,
        role: 'reporter',
        author: '我',
        body: title,
        createdAt: '2026-12-07T08:00:00.000Z',
        quickReplies: [],
        evidences: [],
      },
    ],
  };
}

interface StrictAnonServer {
  readonly requests: Array<{
    method: string;
    path: string;
    assertion: string | null;
    reporterToken: string | null;
  }>;
  readonly assetOwners: Map<string, string>;
  nextTokenSeq: number;
  nextAssetSeq: number;
  nextThreadSeq: number;
  threads: ReporterThreadSummary[];
}

function createStrictAnonFetch(state: StrictAnonServer): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const assertion = headers.get('X-Shipbox-Assertion');
    const reporterToken = headers.get('X-Shipbox-Reporter-Token');
    state.requests.push({ method, path: url.pathname, assertion, reporterToken });

    if (method === 'GET' && url.pathname === '/v1/me/feedback') {
      return new Response(
        JSON.stringify({ ok: true, items: state.threads, unreadCount: 0 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'POST' && url.pathname === '/v1/assets') {
      state.nextAssetSeq += 1;
      const assetId = `ast_${state.nextAssetSeq}`;
      let issuedToken: string | undefined;
      let owner = assertion ? `assert:${assertion}` : reporterToken;
      if (!owner) {
        state.nextTokenSeq += 1;
        issuedToken = `rt_mem_${state.nextTokenSeq}`;
        owner = issuedToken;
      }
      state.assetOwners.set(assetId, owner);
      return new Response(
        JSON.stringify({
          ok: true,
          ...(issuedToken ? { reporterToken: issuedToken } : {}),
          asset: {
            id: assetId,
            kind: 'attachment',
            ext: 'png',
            mime: 'image/png',
            originalName: `upload-${state.nextAssetSeq}.png`,
            sizeBytes: 16,
            createdAt: '2026-12-07T08:00:00.000Z',
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'POST' && url.pathname === '/v1/feedback') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        title?: string;
        items?: Array<{ assetId?: string }>;
      };
      let issuedToken: string | undefined;
      let owner = assertion ? `assert:${assertion}` : reporterToken;
      if (!owner) {
        state.nextTokenSeq += 1;
        issuedToken = `rt_mem_${state.nextTokenSeq}`;
        owner = issuedToken;
      }
      for (const item of body.items ?? []) {
        if (item.assetId) {
          const expectedOwner = state.assetOwners.get(item.assetId);
          if (expectedOwner !== owner) {
            return new Response(
              JSON.stringify({ ok: false, code: 'asset_forbidden', error: 'Asset belongs to a different reporter' }),
              { status: 403, headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
      }
      state.nextThreadSeq += 1;
      const id = `th_${state.nextThreadSeq}`;
      return new Response(
        JSON.stringify({
          ok: true,
          id,
          ...(issuedToken ? { reporterToken: issuedToken } : {}),
          thread: makeThreadDetail(id, body.title || '新反馈'),
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ ok: false, error: `Unhandled ${method} ${url.pathname}` }), { status: 404 });
  }) as unknown as typeof fetch;
}

describe('Widget lifecycle: undo Blob URL ownership, localStorage fallback token, and mid-drag destroy cleanup', () => {
  let env: InstalledDomEnv;
  let server: StrictAnonServer;
  const cleanupHandles: Array<() => void> = [];
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];
  let urlSeq = 0;

  beforeEach(() => {
    createdUrls = [];
    revokedUrls = [];
    urlSeq = 0;
    URL.createObjectURL = (() => {
      urlSeq += 1;
      const url = `blob:test-preview-${urlSeq}`;
      createdUrls.push(url);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      revokedUrls.push(url);
    }) as typeof URL.revokeObjectURL;

    server = {
      requests: [],
      assetOwners: new Map(),
      nextTokenSeq: 0,
      nextAssetSeq: 0,
      nextThreadSeq: 0,
      threads: [],
    };
    env = installDomEnv(createStrictAnonFetch(server));
  });

  afterEach(() => {
    while (cleanupHandles.length > 0) cleanupHandles.pop()!();
    env.uninstall();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  });

  test('removing a file item keeps its Blob URL alive for Undo and revokes it exactly once after permanent submit', async () => {
    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-undo-blob',
      ingestKey: 'key-1',
      mode: 'menu',
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    await handle.open('cart');

    const cartFileIn = mustFind(shadow, '[data-role="cart-file"]');
    cartFileIn.files = [new File(['png-data'], 'bug.png', { type: 'image/png' })];
    cartFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));

    expect(createdUrls).toEqual(['blob:test-preview-1']);
    expect(revokedUrls).toEqual([]);
    expect(mustFind(shadow, '[data-role="cart-list"] .sb-thumb img').getAttribute('src')).toBe('blob:test-preview-1');

    // Remove item -> moved to undoStack -> URL MUST NOT be revoked yet
    mustFind(shadow, '[data-role="cart-list"] .sb-link-btn.danger').click();
    expect(handle.getState().cartCount).toBe(0);
    expect(revokedUrls).toEqual([]);

    // Undo (Cmd+Z) -> item restored with the exact same intact live Blob URL
    env.window.dispatchEvent(makeKeyEvent('z', { metaKey: true }));
    expect(handle.getState().cartCount).toBe(1);
    expect(revokedUrls).toEqual([]);
    expect(mustFind(shadow, '[data-role="cart-list"] .sb-thumb img').getAttribute('src')).toBe('blob:test-preview-1');

    // Lightbox opens using the intact live URL
    mustFind(shadow, '[data-role="cart-list"] .sb-thumb').click();
    expect(mustFind(shadow, '.sb-lightbox img').getAttribute('src')).toBe('blob:test-preview-1');
    mustFind(shadow, '.sb-lightbox').click();

    // Permanent submit -> clears undo/redo history and revokes the Blob URL exactly once
    const undoNote = mustFind(shadow, '[data-role="cart-list"] textarea');
    undoNote.value = '确认提交这张截图说明';
    undoNote.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    mustFind(shadow, '[data-role="cart-send"]').click();
    await flushMicrotasks();
    expect(handle.getState().cartCount).toBe(0);
    expect(revokedUrls).toEqual(['blob:test-preview-1']);

    // Destroy afterwards does NOT double-revoke
    handle.destroy();
    expect(revokedUrls).toEqual(['blob:test-preview-1']);
  });

  test('revokes Blob URLs exactly once on redo discard, undoStack > 50 eviction, identity switch, and destroy()', async () => {
    const tokenA = makeSba1('user_a', 1_700_000_000);
    const tokenB = makeSba1('user_b', 1_700_000_000);
    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-blob-gc',
      ingestKey: 'key-1',
      mode: 'menu',
      reporterAssertion: tokenA,
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    await handle.open('cart');
    const cartFileIn = mustFind(shadow, '[data-role="cart-file"]');

    // 1) Redo discard: add blob-1 -> Undo (now only in redoStack) -> Redo -> Undo -> new edit clears redoStack
    cartFileIn.files = [new File(['1'], 'a.png', { type: 'image/png' })];
    cartFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    const urlA = createdUrls[0]!;

    env.window.dispatchEvent(makeKeyEvent('z', { metaKey: true }));
    expect(handle.getState().cartCount).toBe(0);
    expect(revokedUrls).toEqual([]);

    env.window.dispatchEvent(makeKeyEvent('z', { metaKey: true, shiftKey: true }));
    expect(handle.getState().cartCount).toBe(1);
    expect(revokedUrls).toEqual([]);

    env.window.dispatchEvent(makeKeyEvent('z', { metaKey: true }));
    expect(revokedUrls).toEqual([]);

    // Adding a text item drops redoStack -> urlA is now unreachable and revoked once
    mustFind(shadow, '[data-act="text"]').click();
    expect(revokedUrls).toEqual([urlA]);

    // 2) undoStack > 50 eviction: add blob-2, remove it, push 51 text edits to evict it from undoStack
    cartFileIn.files = [new File(['2'], 'b.png', { type: 'image/png' })];
    cartFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    const urlB = createdUrls[1]!;

    const removeButtons = shadow.querySelectorAll('[data-role="cart-list"] .sb-link-btn.danger');
    removeButtons[removeButtons.length - 1]!.click();
    expect(revokedUrls).toEqual([urlA]);

    for (let i = 0; i < 51; i += 1) {
      mustFind(shadow, '[data-act="text"]').click();
    }
    expect(revokedUrls).toEqual([urlA, urlB]);

    // 3) Identity switch revokes BOTH live cart Blob URL and undoStack-only Blob URL
    cartFileIn.files = [new File(['3'], 'c.png', { type: 'image/png' })];
    cartFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    const urlC = createdUrls[2]!;
    const rmBtns2 = shadow.querySelectorAll('[data-role="cart-list"] .sb-link-btn.danger');
    rmBtns2[rmBtns2.length - 1]!.click(); // urlC now only in undoStack

    cartFileIn.files = [new File(['4'], 'd.png', { type: 'image/png' })];
    cartFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    const urlD = createdUrls[3]!; // urlD live in cart

    expect(revokedUrls).toEqual([urlA, urlB]);
    handle.setReporterAssertion(tokenB);
    await flushMicrotasks();
    expect(revokedUrls).toContain(urlC);
    expect(revokedUrls).toContain(urlD);
    expect(revokedUrls.filter((u) => u === urlC)).toHaveLength(1);
    expect(revokedUrls.filter((u) => u === urlD)).toHaveLength(1);

    // 4) destroy() revokes Blob URL sitting only in User B's undoStack
    await handle.open('cart');
    cartFileIn.files = [new File(['5'], 'e.png', { type: 'image/png' })];
    cartFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    const urlE = createdUrls[4]!;
    mustFind(shadow, '[data-role="cart-list"] .sb-link-btn.danger').click();
    expect(revokedUrls).not.toContain(urlE);

    handle.destroy();
    expect(revokedUrls.filter((u) => u === urlE)).toHaveLength(1);
    expect(revokedUrls).toHaveLength(5);
  });

  test('anonymous upload succeeds when window.localStorage throws SecurityError by keeping reporterToken in memory, and resets memToken on identity switch', async () => {
    Object.defineProperty(env.window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError: The operation is insecure.');
      },
    });

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-priv-mode',
      ingestKey: 'key-1',
      mode: 'menu',
    });
    cleanupHandles.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    await handle.open('cart');
    const cartFileIn = mustFind(shadow, '[data-role="cart-file"]');
    cartFileIn.files = [new File(['img'], 'private-mode.png', { type: 'image/png' })];
    cartFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));

    const privNote = mustFind(shadow, '[data-role="cart-list"] textarea');
    privNote.value = '无痕模式下附件上传说明';
    privNote.dispatchEvent(new FakeEvent('input', { bubbles: true }));

    server.requests.length = 0;
    mustFind(shadow, '[data-role="cart-send"]').click();
    await flushMicrotasks();

    const assetReq = server.requests.find((r) => r.method === 'POST' && r.path === '/v1/assets');
    const submitReq = server.requests.find((r) => r.method === 'POST' && r.path === '/v1/feedback');
    const historyReq = server.requests.find((r) => r.method === 'GET' && r.path === '/v1/me/feedback');

    expect(assetReq).toBeDefined();
    expect(assetReq?.reporterToken).toBeNull();
    expect(submitReq).toBeDefined();
    expect(submitReq?.reporterToken).toBe('rt_mem_1');
    expect(historyReq?.reporterToken).toBe('rt_mem_1');
    // Successful submit emptied cart and opened detail pane instead of failing with 403 asset_forbidden
    expect(handle.getState().cartCount).toBe(0);
    expect(mustFind(shadow, '[data-pane="detail"]').classList.contains('active')).toBe(true);

    // Switching identity resets in-memory token so subsequent anonymous requests do not reuse rt_mem_1
    server.requests.length = 0;
    const tokenA = makeSba1('user_a', 1_700_000_000, 'app-priv-mode');
    handle.setReporterAssertion(tokenA);
    await flushMicrotasks();
    expect(server.requests.some((r) => r.assertion === tokenA && r.reporterToken === null)).toBe(true);

    server.requests.length = 0;
    handle.setReporterAssertion(undefined);
    await flushMicrotasks();
    const anonAfterLogout = server.requests.find((r) => r.method === 'GET' && r.path === '/v1/me/feedback');
    expect(anonAfterLogout).toBeDefined();
    expect(anonAfterLogout?.assertion).toBeNull();
    expect(anonAfterLogout?.reporterToken).toBeNull();
  });

  test('WidgetApiClient keeps memToken when localStorage.setItem throws QuotaExceededError and clears it on clearStoredToken()', () => {
    env.window.localStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('QuotaExceededError');
      },
      clear: () => {},
    };

    const client = new WidgetApiClient({
      endpoint: 'https://fb.example.test',
      appId: 'app-quota',
      ingestKey: 'key-1',
      getAssertion: () => undefined,
    });
    expect(client.getStoredToken()).toBeNull();
    client.setStoredToken('rt_quota_1');
    expect(client.getStoredToken()).toBe('rt_quota_1');
    client.clearStoredToken();
    expect(client.getStoredToken()).toBeNull();
  });

  test('destroy() and hide() mid-drag remove all window drag listeners with zero leaks or callbacks', async () => {
    const activeWindowListeners = new Map<string, Set<unknown>>();
    const origAdd = env.window.addEventListener;
    const origRemove = env.window.removeEventListener;
    env.window.addEventListener = (type, fn, capture) => {
      let set = activeWindowListeners.get(type);
      if (!set) {
        set = new Set();
        activeWindowListeners.set(type, set);
      }
      set.add(fn);
      origAdd(type, fn, capture);
    };
    env.window.removeEventListener = (type, fn, capture) => {
      activeWindowListeners.get(type)?.delete(fn);
      origRemove(type, fn, capture);
    };

    const countListeners = (type: string): number => activeWindowListeners.get(type)?.size ?? 0;

    // Case A: Destroy mid-region draw on stageEl (pointerdown -> pointermove -> destroy without pointerup)
    const handleA = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-drag-a',
      ingestKey: 'key-1',
      mode: 'pill',
    });
    cleanupHandles.push(() => handleA.destroy());
    await flushMicrotasks();

    const shadowA = getWidgetShadow(env);
    await handleA.open('mark');
    await flushMicrotasks();

    const stageElA = mustFind(shadowA, '.sb-stage');
    stageElA.dispatchEvent(makePointerEvent('pointerdown', { clientX: 100, clientY: 100, button: 0, target: stageElA }));
    expect(countListeners('pointermove')).toBe(1);
    expect(countListeners('pointerup')).toBe(1);
    expect(countListeners('pointercancel')).toBe(1);

    env.window.dispatchEvent(makePointerEvent('pointermove', { clientX: 260, clientY: 220 }));
    expect(shadowA.querySelector('.sb-box-preview')).not.toBeNull();

    // Destroy mid-drag WITHOUT pointerup
    handleA.destroy();

    expect(countListeners('pointermove')).toBe(0);
    expect(countListeners('pointerup')).toBe(0);
    expect(countListeners('pointercancel')).toBe(0);
    expect(countListeners('paste')).toBe(0);
    expect(countListeners('keydown')).toBe(0);
    expect(countListeners('focus')).toBe(0);
    expect(countListeners('scroll')).toBe(0);
    expect(countListeners('resize')).toBe(0);
    expect(countListeners('error')).toBe(0);
    expect(countListeners('unhandledrejection')).toBe(0);

    // Subsequent window pointer events must not throw or create items
    expect(() => {
      env.window.dispatchEvent(makePointerEvent('pointermove', { clientX: 300, clientY: 260 }));
      env.window.dispatchEvent(makePointerEvent('pointerup', { clientX: 300, clientY: 260 }));
    }).not.toThrow();
    expect(handleA.getState().cartCount).toBe(0);

    // Case B: Destroy mid-box drag AND switching to browse mid-resize
    const handleB = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-drag-b',
      ingestKey: 'key-1',
      mode: 'pill',
    });
    cleanupHandles.push(() => handleB.destroy());
    await flushMicrotasks();

    const shadowB = getWidgetShadow(env);
    await handleB.open('mark');
    await flushMicrotasks();

    const stageElB = mustFind(shadowB, '.sb-stage');
    // Draw one complete box
    stageElB.dispatchEvent(makePointerEvent('pointerdown', { clientX: 100, clientY: 100, button: 0, target: stageElB }));
    env.window.dispatchEvent(makePointerEvent('pointermove', { clientX: 300, clientY: 260 }));
    env.window.dispatchEvent(makePointerEvent('pointerup', { clientX: 300, clientY: 260 }));
    expect(handleB.getState().cartCount).toBe(1);
    expect(countListeners('pointermove')).toBe(0);
    expect(countListeners('pointerup')).toBe(0);

    // Start resizing box, then switch to browse mode (stage.hide()) mid-drag
    const rzHandle = mustFind(shadowB, '.sb-box .sb-resize-se');
    const boxEl = mustFind(shadowB, '.sb-box');
    boxEl.dispatchEvent(makePointerEvent('pointerdown', { clientX: 300, clientY: 260, button: 0, target: rzHandle }));
    expect(countListeners('pointermove')).toBe(1);
    expect(countListeners('pointerup')).toBe(1);

    mustFind(shadowB, '[data-mode="browse"]').click();
    await flushMicrotasks();
    expect(countListeners('pointermove')).toBe(0);
    expect(countListeners('pointerup')).toBe(0);
    expect(countListeners('pointercancel')).toBe(0);

    // Re-enter mark mode, start dragging box, and destroy() mid-drag
    await handleB.open('mark');
    await flushMicrotasks();
    const boxEl2 = mustFind(shadowB, '.sb-box');
    boxEl2.dispatchEvent(makePointerEvent('pointerdown', { clientX: 150, clientY: 150, button: 0, target: boxEl2 }));
    env.window.dispatchEvent(makePointerEvent('pointermove', { clientX: 200, clientY: 190 }));
    expect(countListeners('pointermove')).toBe(1);

    handleB.destroy();
    expect(countListeners('pointermove')).toBe(0);
    expect(countListeners('pointerup')).toBe(0);
    expect(countListeners('pointercancel')).toBe(0);
    expect(() => {
      env.window.dispatchEvent(makePointerEvent('pointermove', { clientX: 400, clientY: 400 }));
      env.window.dispatchEvent(makePointerEvent('pointerup', { clientX: 400, clientY: 400 }));
    }).not.toThrow();
  });

  test('renders unread indicator on history rows and system status cards for resolutionNote and in_progress progressNote', async () => {
    const threads: Array<ReporterThreadSummary & { messages: ReporterThreadDetail['messages']; resolutionNote: string | null; releaseNoteId: string | null }> = [
      {
        id: 'fb_inprog',
        status: 'in_progress',
        title: '导出 PDF 错位',
        route: '/quotes',
        pageTitle: '报价单',
        excerpt: 'AI 工程师正在修复中…',
        progressNote: 'AI 工程师正在修复中…',
        resolutionNote: null,
        releaseNoteId: null,
        unread: false,
        messageCount: 1,
        evidenceCount: 0,
        thumbAssetId: null,
        thumbAnnotation: null,
        createdAt: '2026-12-07T07:50:00Z',
        updatedAt: '2026-12-07T07:55:00Z',
        messages: [
          { id: 'm1', role: 'reporter', author: '我', body: '导出 PDF 错位', quickReplies: [], evidences: [], createdAt: '2026-12-07T07:50:00Z' },
        ],
      },
      {
        id: 'fb_res',
        status: 'resolved',
        title: '输出排版太长',
        route: '/studio',
        pageTitle: '工作室',
        excerpt: '已上线：改为结论+要点卡片',
        progressNote: null,
        resolutionNote: '已上线：改为结论+要点卡片',
        releaseNoteId: null,
        unread: true,
        messageCount: 1,
        evidenceCount: 0,
        thumbAssetId: null,
        thumbAnnotation: null,
        createdAt: '2026-12-07T03:09:30Z',
        updatedAt: '2026-12-07T03:58:30Z',
        messages: [
          { id: 'm2', role: 'reporter', author: '我', body: '输出排版太长', quickReplies: [], evidences: [], createdAt: '2026-12-07T03:09:30Z' },
        ],
      },
    ];

    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/v1/me/feedback/fb_res')) return Response.json({ ok: true, thread: threads[1] });
      if (url.includes('/v1/me/feedback/fb_inprog')) return Response.json({ ok: true, thread: threads[0] });
      if (url.includes('/v1/me/feedback')) return Response.json({ ok: true, items: threads, unreadCount: 1 });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    env = installDomEnv(fetchImpl);
    const handle = mountShipboxFeedback({
      endpoint: 'https://inbox.example.test',
      appId: 'demo-app',
      ingestKey: 'sb_demo_key',
      mode: 'menu',
    });
    cleanupHandles.push(() => handle.destroy());

    await handle.open('history');
    await flushMicrotasks();

    const shadow = getWidgetShadow(env);
    const rows = shadow.querySelectorAll('.sb-hist-row');
    expect(rows.length).toBe(2);
    expect(rows[0]!.classList.contains('unread-row')).toBe(false);
    expect(rows[1]!.classList.contains('unread-row')).toBe(true);
    expect(rows[1]!.querySelector('.sb-unread-dot')).not.toBeNull();

    rows[1]!.click();
    await flushMicrotasks();
    const resolvedSysBody = shadow.querySelector('.sb-entry.system .sb-sys-body');
    expect(resolvedSysBody?.textContent).toBe('已上线：改为结论+要点卡片');

    mustFind(shadow, '.sb-back').click();
    await flushMicrotasks();
    shadow.querySelectorAll('.sb-hist-row')[0]!.click();
    await flushMicrotasks();
    const inProgSysBody = shadow.querySelector('.sb-entry.system .sb-sys-body');
    expect(inProgSysBody?.textContent).toBe('AI 工程师正在修复中…');
  });
});

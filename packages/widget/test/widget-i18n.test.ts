import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ReporterThreadDetail, ReporterThreadSummary } from '../../core/src/types.ts';
import { formatApiError, WidgetApiError } from '../src/api-client.ts';
import { createErrorBeacon } from '../src/error-beacon.ts';
import {
  createWidgetI18n,
  EN_STRINGS,
  resolveWidgetLocale,
  ZH_STRINGS,
} from '../src/index.ts';
import {
  FakeElement,
  FakeEvent,
  FakeScriptElement,
  type FakeShadowRoot,
  installDomEnv,
  type InstalledDomEnv,
} from './dom-shim.ts';

mock.module('modern-screenshot', () => ({
  domToCanvas: () => Promise.resolve(null),
}));

const { mountShipboxFeedback } = await import('../src/index.ts');

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function getShadow(env: InstalledDomEnv): FakeShadowRoot {
  const host = env.document.body.querySelector('[data-shipbox-root="true"]');
  if (!host?.shadowRoot) throw new Error('Expected mounted shipbox shadow root');
  return host.shadowRoot;
}

function mustFind(root: FakeShadowRoot | FakeElement, selector: string): FakeElement {
  const el = root.querySelector(selector);
  if (!el) throw new Error(`Expected element matching ${selector}`);
  return el;
}

function makeSummary(overrides: Partial<ReporterThreadSummary> & { id: string }): ReporterThreadSummary {
  return {
    id: overrides.id,
    status: overrides.status ?? 'open',
    title: overrides.title ?? 'Checkout totals drift',
    route: overrides.route ?? '/checkout',
    pageTitle: overrides.pageTitle ?? 'Checkout',
    excerpt: overrides.excerpt ?? 'Subtotal mismatch on discount',
    progressNote: overrides.progressNote ?? null,
    unread: overrides.unread ?? false,
    messageCount: overrides.messageCount ?? 2,
    evidenceCount: overrides.evidenceCount ?? 0,
    thumbAssetId: overrides.thumbAssetId ?? null,
    thumbAnnotation: overrides.thumbAnnotation ?? null,
    updatedAt: overrides.updatedAt ?? '2026-12-10T05:00:00.000Z',
    createdAt: overrides.createdAt ?? '2026-12-10T04:00:00.000Z',
    ...(overrides.author !== undefined ? { author: overrides.author } : {}),
    ...(overrides.group !== undefined ? { group: overrides.group } : {}),
    ...(overrides.shop !== undefined ? { shop: overrides.shop } : {}),
    ...(overrides.isMine !== undefined ? { isMine: overrides.isMine } : {}),
    ...(overrides.kind !== undefined ? { kind: overrides.kind } : {}),
    ...(overrides.contributors !== undefined ? { contributors: overrides.contributors } : {}),
  };
}

describe('widget i18n, group scope generalization, and international PII redaction', () => {
  let env: InstalledDomEnv | null = null;
  const cleanups: Array<() => void> = [];
  let savedNavLangDesc: PropertyDescriptor | undefined;
  let savedSendBeaconDesc: PropertyDescriptor | undefined;

  function setNavigatorLanguage(value: string | undefined): void {
    if (!savedNavLangDesc) {
      savedNavLangDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'language');
    }
    Object.defineProperty(globalThis.navigator, 'language', {
      configurable: true,
      writable: true,
      value,
    });
  }

  beforeEach(() => {
    cleanups.length = 0;
    savedNavLangDesc = undefined;
    savedSendBeaconDesc = undefined;
  });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    if (savedNavLangDesc) {
      Object.defineProperty(globalThis.navigator, 'language', savedNavLangDesc);
    } else if (globalThis.navigator && 'language' in globalThis.navigator) {
      try {
        delete (globalThis.navigator as unknown as Record<string, unknown>).language;
      } catch {
      }
    }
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

  test('resolveWidgetLocale honors explicit locale, document.documentElement.lang, and navigator.language fallback', () => {
    env = installDomEnv((async () => Response.json({ ok: true, items: [], unreadCount: 0 })) as unknown as typeof fetch);

    // Explicit options override host language
    env.document.documentElement.lang = 'zh-CN';
    setNavigatorLanguage('zh-CN');
    expect(resolveWidgetLocale('en')).toBe('en');
    expect(resolveWidgetLocale('auto')).toBe('zh');

    env.document.documentElement.lang = 'en-US';
    expect(resolveWidgetLocale('auto')).toBe('en');
    expect(resolveWidgetLocale('zh')).toBe('zh');

    // Empty html lang falls back to navigator.language
    env.document.documentElement.lang = '';
    setNavigatorLanguage('zh-TW');
    expect(resolveWidgetLocale('auto')).toBe('zh');
    expect(resolveWidgetLocale()).toBe('zh');

    setNavigatorLanguage('fr-FR');
    expect(resolveWidgetLocale('auto')).toBe('en');

    setNavigatorLanguage(undefined);
    expect(resolveWidgetLocale('auto')).toBe('en');
  });

  test('formatApiError and relative time formatters match en and zh dictionaries', () => {
    const en = createWidgetI18n('en');
    const zh = createWidgetI18n('zh');

    expect(formatApiError(new WidgetApiError('slow down', 429, 'rate_limited'), en)).toBe(EN_STRINGS.apiErrRateLimited);
    expect(formatApiError(new WidgetApiError('slow down', 429, 'rate_limited'), zh)).toBe(ZH_STRINGS.apiErrRateLimited);
    expect(formatApiError(new WidgetApiError('network', 0, 'network_error'), en)).toBe(EN_STRINGS.apiErrNetwork);
    expect(formatApiError(new WidgetApiError('network', 0, 'network_error'), zh)).toBe(ZH_STRINGS.apiErrNetwork);

    const twoMinsAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    expect(en.formatRelativeTime(twoMinsAgo)).toBe('2m ago');
    expect(en.formatRelativeActionTime(twoMinsAgo, 'updated')).toBe('Updated 2m ago');
    expect(en.formatRelativeActionTime(twoMinsAgo, 'created')).toBe('Submitted 2m ago');
    expect(zh.formatRelativeTime(twoMinsAgo)).toBe('2分钟前');
    expect(zh.formatRelativeActionTime(twoMinsAgo, 'updated')).toBe('2分钟前更新');
    expect(zh.formatRelativeActionTime(twoMinsAgo, 'created')).toBe('2分钟前提交');
  });

  test('renders English by default across launcher, sheet, requirement conversion card, and notifier', async () => {
    const threads: ReporterThreadSummary[] = [
      makeSummary({
        id: 'req_en_1',
        kind: 'requirement',
        status: 'needs_info',
        title: 'Export invoices as CSV',
        unread: true,
        contributors: ['Alice', 'Bob'],
        messageCount: 3,
      }),
    ];
    const detail: ReporterThreadDetail = {
      id: 'req_en_1',
      kind: 'requirement',
      status: 'open',
      title: 'Export invoices as CSV',
      route: '/billing',
      pageTitle: 'Billing',
      progressNote: null,
      releaseNoteId: null,
      author: 'Alice',
      isMine: true,
      createdAt: '2026-12-10T04:00:00.000Z',
      updatedAt: '2026-12-10T05:00:00.000Z',
      messages: [
        {
          id: 'm1',
          role: 'reporter',
          author: 'Alice',
          body: 'Need monthly CSV export.',
          quickReplies: [],
          evidences: [],
          createdAt: '2026-12-10T04:00:00.000Z',
        },
        {
          id: 'm2',
          role: 'system',
          author: 'System',
          body: 'Converted to requirement. Add notes or files here anytime.',
          quickReplies: [],
          evidences: [],
          createdAt: '2026-12-10T05:00:00.000Z',
        },
      ],
    };

    env = installDomEnv((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/me/feedback/req_en_1')) {
        return Response.json({ ok: true, thread: detail });
      }
      return Response.json({ ok: true, items: threads, unreadCount: 1, viewScope: 'self' });
    }) as unknown as typeof fetch);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-en-default',
      ingestKey: 'key-1',
      mode: 'pill',
      pollIntervalMs: 0,
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getShadow(env);
    expect(mustFind(shadow, '[data-act="launcher-mark"]').textContent).toContain('Annotate');
    expect(mustFind(shadow, '[data-act="launcher-req"]').textContent).toContain('Request');
    expect(mustFind(shadow, '[data-act="launcher-sheet"]').textContent).toContain('History');

    // Notifier renders English badge & footer
    const notif = mustFind(shadow, '.sb-notif');
    expect(notif.classList.contains('show')).toBe(true);
    expect(mustFind(notif, '[data-role="badge"]').textContent).toBe('Needs your reply');
    expect(notif.textContent).toContain('View details →');

    // Cart empty state + tabs in English
    await handle.open('cart');
    expect(mustFind(shadow, '[data-tab="cart"]').textContent).toContain('Drafts');
    expect(mustFind(shadow, '[data-tab="req"]').textContent).toContain('Requests');
    expect(mustFind(shadow, '[data-tab="history"]').textContent).toContain('History');
    expect(mustFind(shadow, '[data-role="cart-list"] .sb-empty').textContent).toContain('No draft items');
    expect(mustFind(shadow, '[data-role="cart-send"]').textContent).toBe('Send all (0)');

    // Requirement pane in English
    await handle.openRequirements();
    await flushMicrotasks();
    expect(mustFind(shadow, '.sb-req-banner').textContent).toContain('Saved as a product request');
    expect(mustFind(shadow, '[data-role="req-send"]').textContent).toBe('Submit request');
    const reqRow = mustFind(shadow, '.sb-req-row');
    expect(reqRow.textContent).toContain('Needs detail');
    expect(reqRow.textContent).toContain('2 people');
    expect(reqRow.textContent).toContain('3 notes');

    // Detail view recognizes English 'Converted to requirement' marker & maps author to 'Me'
    reqRow.click();
    await flushMicrotasks();
    expect(mustFind(shadow, '.sb-entry-head strong').textContent).toBe('Me');
    const viewInReqBtn = mustFind(shadow, '[data-act="view-in-requirements"]');
    expect(viewInReqBtn.textContent).toBe('View in requests');
  });

  test('supports custom strings overrides while preserving untouched locale defaults and auto-script data-locale', async () => {
    env = installDomEnv((async () => Response.json({ ok: true, items: [], unreadCount: 0 })) as unknown as typeof fetch);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-custom-strings',
      ingestKey: 'key-1',
      mode: 'pill',
      locale: 'en',
      pollIntervalMs: 0,
      strings: {
        launcherMark: 'Snap & <Tag>',
        tabCart: 'Queue',
        cartSendAll: 'Dispatch',
        cartEmptyTitle: 'Queue is empty',
      },
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getShadow(env);
    expect(mustFind(shadow, '[data-act="launcher-mark"]').textContent).toContain('Snap & <Tag>');
    expect(shadow.querySelector('[data-act="launcher-mark"] tag')).toBeNull();
    expect(mustFind(shadow, '[data-act="launcher-req"]').textContent).toContain('Request');

    await handle.open('cart');
    expect(mustFind(shadow, '[data-tab="cart"]').textContent).toContain('Queue');
    expect(mustFind(shadow, '[data-tab="history"]').textContent).toContain('History');
    expect(mustFind(shadow, '[data-role="cart-list"] .sb-empty').textContent).toContain('Queue is empty');
    expect(mustFind(shadow, '[data-role="cart-send"]').textContent).toBe('Dispatch (0)');
    handle.destroy();

    // auto-script data-locale="zh" mounts Chinese UI even on en/empty document
    const script = new FakeScriptElement('script', env.document);
    script.src = 'https://fb.example.test/widget.js';
    script.dataset.app = 'app-auto-zh';
    script.dataset.key = 'key-1';
    script.dataset.mode = 'pill';
    script.dataset.locale = 'zh';
    env.document.currentScript = script;
    env.document.readyState = 'complete';

    const tag = 'i18n-data-locale-zh';
    await import(`../src/auto-script.ts?${tag}`);
    cleanups.push(() => env?.window.ShipboxFeedback?.destroy());
    await flushMicrotasks();

    const autoShadow = getShadow(env);
    expect(mustFind(autoShadow, '[data-act="launcher-mark"]').textContent).toContain('标注');
    expect(mustFind(autoShadow, '[data-act="launcher-req"]').textContent).toContain('提需求');
  });

  test('supports viewScope "group" and group/shop item filtering in both en and zh locales', async () => {
    const teamItems: ReporterThreadSummary[] = [
      makeSummary({ id: 'fb_west', title: 'West invoice bug', author: 'Maya', group: 'West Region', isMine: false }),
      makeSummary({ id: 'fb_east', title: 'East legacy sync', author: 'Liam', shop: 'East Legacy', isMine: false }),
    ];
    let currentTeamItems: ReporterThreadSummary[] = teamItems;

    env = installDomEnv((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/me/feedback/fb_west')) {
        const detail: ReporterThreadDetail = {
          id: 'fb_west',
          status: 'open',
          title: 'West invoice bug',
          route: '/billing',
          pageTitle: 'Billing',
          progressNote: null,
          releaseNoteId: null,
          author: 'Maya',
          group: 'West Region',
          isMine: false,
          createdAt: '2026-12-10T04:00:00.000Z',
          updatedAt: '2026-12-10T05:00:00.000Z',
          messages: [
            {
              id: 'mw_1',
              role: 'reporter',
              author: 'Maya',
              body: 'Invoice total off by 1 cent.',
              quickReplies: [],
              evidences: [],
              createdAt: '2026-12-10T04:00:00.000Z',
            },
          ],
        };
        return Response.json({ ok: true, thread: detail });
      }
      if (url.includes('/v1/me/feedback?') && url.includes('scope=team')) {
        return Response.json({ ok: true, items: currentTeamItems, unreadCount: 0, viewScope: 'group' });
      }
      return Response.json({ ok: true, items: [], unreadCount: 0, viewScope: 'group' });
    }) as unknown as typeof fetch);

    // 1) English locale with viewScope: 'group'
    const enHandle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-group-en',
      ingestKey: 'key-1',
      mode: 'menu',
      locale: 'en',
      pollIntervalMs: 0,
    });
    cleanups.push(() => enHandle.destroy());
    await flushMicrotasks();

    await enHandle.open('history');
    await flushMicrotasks();
    const enShadow = getShadow(env);

    expect(mustFind(enShadow, '[data-role="hist-scope-bar"]').style.display).toBe('flex');
    expect(mustFind(enShadow, '[data-scope="team"]').textContent).toBe('Group');

    mustFind(enShadow, '[data-scope="team"]').click();
    await flushMicrotasks();

    expect(enShadow.querySelectorAll('.sb-hist-row')).toHaveLength(2);
    const groupSelect = mustFind(enShadow, '[data-role="shop-filter"]');
    expect(groupSelect.style.display).toBe('block');
    expect(groupSelect.getAttribute('aria-label')).toBe('Filter by group');
    const optionTexts = groupSelect.querySelectorAll('option').map(o => o.textContent);
    expect(optionTexts).toEqual(['All groups', 'East Legacy', 'West Region']);

    // Filter by group field ('West Region')
    groupSelect.value = 'West Region';
    groupSelect.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    expect(enShadow.querySelectorAll('.sb-hist-row')).toHaveLength(1);
    expect(mustFind(enShadow, '.sb-hist-author').textContent).toBe('Maya · West Region');

    // Detail author chip uses thread.group
    mustFind(enShadow, '.sb-hist-row').click();
    await flushMicrotasks();
    expect(mustFind(enShadow, '.sb-author-chip').textContent).toBe('Maya · West Region');

    // Filter by legacy shop fallback ('East Legacy')
    mustFind(enShadow, '.sb-back').click();
    await flushMicrotasks();
    groupSelect.value = 'East Legacy';
    groupSelect.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    expect(enShadow.querySelectorAll('.sb-hist-row')).toHaveLength(1);
    expect(mustFind(enShadow, '.sb-hist-author').textContent).toBe('Liam · East Legacy');

    enHandle.destroy();

    // 2) Chinese locale with empty group items shows generalized 本组 / 按分组筛选 copy
    currentTeamItems = [];
    const zhHandle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-group-zh',
      ingestKey: 'key-1',
      mode: 'menu',
      locale: 'zh',
      pollIntervalMs: 0,
    });
    cleanups.push(() => zhHandle.destroy());
    await flushMicrotasks();

    await zhHandle.open('history');
    await flushMicrotasks();
    const zhShadow = getShadow(env);
    expect(mustFind(zhShadow, '[data-scope="team"]').textContent).toBe('本组');
    expect(mustFind(zhShadow, '[data-role="shop-filter"]').getAttribute('aria-label')).toBe('按分组筛选');
    mustFind(zhShadow, '[data-scope="team"]').click();
    await flushMicrotasks();
    expect(mustFind(zhShadow, '[data-role="hist-list"]').textContent).toContain('本组暂无反馈记录');
  });

  test('error-beacon redacts emails, JWTs, and sk-/ghp_/gho_/AIza API keys without breaking stack frames or regular tokens', () => {
    env = installDomEnv((async () => new Response('ok', { status: 200 })) as unknown as typeof fetch);
    const captured: Array<Record<string, unknown>> = [];
    savedSendBeaconDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'sendBeacon');
    Object.defineProperty(globalThis.navigator, 'sendBeacon', {
      configurable: true,
      writable: true,
      value: (_url: string, data?: BodyInit | null) => {
        if (typeof data === 'string') captured.push(JSON.parse(data) as Record<string, unknown>);
        return true;
      },
    });

    const beacon = createErrorBeacon({
      endpoint: 'https://fb.example.test',
      appId: 'demo-app',
      ingestKey: 'ing_key',
      now: () => Date.parse('2026-12-10T05:00:00.000Z'),
    });

    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzQyaSJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const sent = beacon.reportEvent({
      kind: 'unhandled_error',
      errorName: 'Error',
      message:
        `Auth failed for alice.smith+ops@sub.example.com. `
        + `jwt=${fakeJwt} `
        + `openai=sk-proj-1234567890abcdef `
        + `gh1=ghp_1234567890abcdef1234 `
        + `gh2=gho_abcdef123456789012 `
        + `gcp=AIzaSyD1234567890abcdef `
        + `keep=task-1234567890abcdef`,
      stack:
        'Error: Auth failed for bob@corp.io\n'
        + '    onClick@app.js:12:4\n'
        + `    at send (https://app.example.com/main.js?k=secret:99:2)`,
      route: '/settings',
    });

    expect(sent).toBe(true);
    expect(captured).toHaveLength(1);
    const msg = String(captured[0]!.message);
    const stack = String(captured[0]!.stack);

    expect(msg).not.toContain('alice.smith+ops@sub.example.com');
    expect(msg).not.toContain(fakeJwt);
    expect(msg).not.toContain('sk-proj-1234567890abcdef');
    expect(msg).not.toContain('ghp_1234567890abcdef1234');
    expect(msg).not.toContain('gho_abcdef123456789012');
    expect(msg).not.toContain('AIzaSyD1234567890abcdef');

    expect(msg).toContain('Auth failed for <email_masked>.');
    expect(msg).toContain('jwt=<jwt_redacted>');
    expect(msg).toContain('openai=<token_redacted>');
    expect(msg).toContain('gh1=<token_redacted>');
    expect(msg).toContain('gh2=<token_redacted>');
    expect(msg).toContain('gcp=<token_redacted>');
    // Non-secret hyphenated word containing "sk-" substring must stay intact
    expect(msg).toContain('keep=task-1234567890abcdef');

    // Stack email is masked while Firefox/Safari script frame is preserved
    expect(stack).toContain('Auth failed for <email_masked>');
    expect(stack).not.toContain('bob@corp.io');
    expect(stack).toContain('onClick@app.js:12:4');
    expect(stack).toContain('https://app.example.com/main.js:99:2');
  });
});

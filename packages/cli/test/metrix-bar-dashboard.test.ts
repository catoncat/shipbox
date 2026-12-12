import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildBarDashboardSource } from '../../../integrations/metrix-bar/build';

const BAR_PATH = path.resolve(import.meta.dir, '../../../dashboards/shipbox-inbox.bar');

interface VNode {
  readonly type: string;
  readonly key?: string;
  readonly props: Record<string, unknown>;
  readonly children: Array<VNode | string>;
}

interface BarDashboardModule {
  scheduled(env: Record<string, unknown>): Promise<void>;
  event(name: string, payload: unknown, env: Record<string, unknown>): Promise<void>;
  render(env: Record<string, unknown>): {
    tray: { title: string; tooltip: string; menu: Array<{ label?: string; onClick?: () => unknown }> };
    panel: VNode;
    widget: { small: VNode; medium: VNode; large: VNode };
    notch: {
      compact: { leading: VNode; trailing: VNode | null };
      minimal: VNode;
      expanded?: VNode;
      activity?: { id: string; expiresAt: number };
    };
  };
}

function extractBarScript(xml: string): string {
  const m = /<script\b[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/script>/.exec(xml);
  if (!m) throw new Error('Missing <script><![CDATA[...]]></script> in shipbox-inbox.bar');
  return m[1]!;
}

function loadDashboardRuntime(
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  opts: { notchOutput?: 'compact' | 'expanded' | 'minimal' } = {},
) {
  const xml = readFileSync(BAR_PATH, 'utf8');
  const script = extractBarScript(xml);
  const transformed = script.replace(/export\s+default\s+\{/, 'return {');
  const storage = new Map<string, string>();
  let invalidations = 0;
  let notchMode = opts.notchOutput ?? 'expanded';
  const $metrix = {
    invalidate: () => { invalidations += 1; },
    outputs: () => ({ notch: notchMode }),
    panel: { open: async () => {} },
  };
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
  };
  const fn = new Function('$metrix', 'fetch', 'localStorage', 'Notification', 'navigator', transformed) as (
    m: typeof $metrix, f: typeof fetchImpl, ls: typeof localStorage, n: undefined, nav: Record<string, unknown>,
  ) => BarDashboardModule;
  const mod = fn($metrix, fetchImpl, localStorage, undefined, {});
  return {
    mod,
    getInvalidations: () => invalidations,
    setNotchOutput: (next: 'compact' | 'expanded' | 'minimal') => { notchMode = next; },
  };
}

function walkNodes(root: VNode | string | null | undefined, visit: (node: VNode) => void): void {
  if (!root || typeof root !== 'object') return;
  visit(root);
  for (const ch of root.children ?? []) {
    if (ch && typeof ch === 'object') walkNodes(ch, visit);
  }
}

function findNode(root: VNode | null | undefined, pred: (n: VNode) => boolean): VNode | null {
  let found: VNode | null = null;
  walkNodes(root, n => { if (!found && pred(n)) found = n; });
  return found;
}

function collectTexts(root: VNode | null | undefined): string[] {
  const out: string[] = [];
  walkNodes(root, n => {
    for (const ch of n.children ?? []) {
      if (typeof ch === 'string') out.push(ch);
    }
    if (typeof n.props.text === 'string') out.push(n.props.text);
  });
  return out;
}

const jsonResp = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

const splitEnv = (inputs: Record<string, unknown> = {}) => ({
  openMode: 'window',
  viewport: { width: 980, height: 680 },
  inputs: { daemonUrl: 'http://127.0.0.1:4195', notify: false, trayMode: 'count', ...inputs },
});

describe('dashboards/shipbox-inbox.bar structure, bug fixes, and Wave 1 UX', () => {
  test('validates XML structure, JS syntax via Bun.Transpiler, and preserves concurrency selector + notch features', () => {
    const xml = readFileSync(BAR_PATH, 'utf8');
    expect(xml).toContain('<bar protocol-version="0" id="shipbox-inbox"');
    expect(xml).toContain('widget="true"');
    expect(xml).toContain('notch="true"');
    expect(xml).toContain('<permissions>');
    expect(xml).toContain('</bar>');

    const script = extractBarScript(xml);
    const transpiled = new Bun.Transpiler({ loader: 'js' }).transformSync(script);
    expect(transpiled.length).toBeGreaterThan(10_000);
    expect(script).toContain('pol-max-workers');
    expect(script).toContain('concurrencyOptions');
    expect(script).toContain('getNotchActiveItems');
    expect(script).toContain('syncRunningActivity');
    expect((script.match(/\bui\.selectedId\s*=(?!=)/g) ?? []).length).toBe(1);
  });

  test('buildBarDashboardSource() deterministically matches generated dashboards/shipbox-inbox.bar', async () => {
    const built = await buildBarDashboardSource();
    const committed = readFileSync(BAR_PATH, 'utf8');
    expect(built).toBe(committed);
    expect(built).not.toContain('<!--__BAR_SCRIPT__-->');
    expect(extractBarScript(built)).not.toContain(']]>');
  });

  test('Bug (a): quota-warning ready_review promotes headless ACP re-run instead of merge-and-deploy', async () => {
    const items = [
      {
        workOrderId: 'wo_quota', appId: 'shop-web', title: 'Quota hit order', status: 'ready_review', track: 'A',
        worktreePath: '/tmp/wt-quota', acpSessionId: 'acp_1',
        workerSummary: 'Stopped early: Third-party quota reached for model.',
        updatedAt: '2026-12-07T04:00:00Z', createdAt: '2026-12-07T03:00:00Z',
      },
      {
        workOrderId: 'wo_clean', appId: 'shop-web', title: 'Clean fix ready', status: 'ready_review', track: 'A',
        worktreePath: '/tmp/wt-clean', acpSessionId: 'acp_2',
        workerSummary: 'All tests passed and ready to deploy.',
        updatedAt: '2026-12-07T03:50:00Z', createdAt: '2026-12-07T03:00:00Z',
      },
    ];
    const { mod } = loadDashboardRuntime(async url => {
      if (url.endsWith('/api/health')) {
        return jsonResp({ ok: true, sseConnected: true, counts: { triaging: 0, needsHuman: 0, readyReview: 2, inProgress: 0, queued: 0, needsInfo: 0, dropped: 0, shipped: 0, totalOpen: 2 } });
      }
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items, apps: ['shop-web'] });
      if (url.includes('/api/work-orders/wo_quota')) return jsonResp({ ok: true, workOrder: { ...items[0], id: 'wo_quota' }, screenshotUrls: [] });
      if (url.includes('/api/work-orders/wo_clean')) return jsonResp({ ok: true, workOrder: { ...items[1], id: 'wo_clean' }, screenshotUrls: [] });
      return jsonResp({ ok: false }, 404);
    });

    const env = splitEnv();
    await mod.scheduled(env);
    const v1 = mod.render(env);
    const deployQuota = findNode(v1.panel, n => n.key === 'act-deploy');
    const acpQuota = findNode(v1.panel, n => n.key === 'act-acp');
    expect(deployQuota?.type).toBe('Button');
    expect(acpQuota?.type).toBe('PrimaryButton');
    expect(acpQuota?.props.text).toBe('无头 ACP 修复');

    const cleanRow = findNode(v1.panel, n => n.key === 'wo-wo_clean');
    await (cleanRow!.props.onClick as () => Promise<void>)();
    const v2 = mod.render(env);
    const deployClean = findNode(v2.panel, n => n.key === 'act-deploy');
    const acpClean = findNode(v2.panel, n => n.key === 'act-acp');
    expect(deployClean?.type).toBe('PrimaryButton');
    expect(deployClean?.props.text).toBe('合入并部署');
    expect(acpClean).toBeNull();
  });

  test('one-click 派给 Orb dispatches an open work order to the amp-orb runner', async () => {
    const item = {
      workOrderId: 'wo_new', appId: 'shop-web', title: 'Fresh bug', status: 'needs_human', track: 'A',
      updatedAt: '2026-12-07T04:00:00Z', createdAt: '2026-12-07T03:00:00Z',
    };
    const posts: Array<{ url: string; body: string }> = [];
    const { mod } = loadDashboardRuntime(async (url, init) => {
      if (init?.method === 'POST') {
        posts.push({ url, body: String(init.body ?? '') });
        return jsonResp({ ok: true, started: true, workOrder: { ...item, id: 'wo_new', status: 'queued' } });
      }
      if (url.endsWith('/api/health')) {
        return jsonResp({ ok: true, sseConnected: true, counts: { triaging: 0, needsHuman: 1, readyReview: 0, inProgress: 0, queued: 0, needsInfo: 0, dropped: 0, shipped: 0, totalOpen: 1 } });
      }
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items: [item], apps: ['shop-web'] });
      if (url.includes('/api/work-orders/wo_new')) return jsonResp({ ok: true, workOrder: { ...item, id: 'wo_new' }, screenshotUrls: [] });
      return jsonResp({ ok: false }, 404);
    });
    const env = splitEnv();
    await mod.scheduled(env);
    const orb = findNode(mod.render(env).panel, n => n.key === 'act-orb');
    expect(orb?.type).toBe('Button');
    expect(orb?.props.text).toBe('派给 Orb');
    await (orb!.props.onClick as () => Promise<void>)();
    expect(posts.map(p => [p.url.replace('http://127.0.0.1:4195', ''), JSON.parse(p.body)])).toContainEqual(
      ['/api/work-orders/wo_new/run-acp', { runner: 'amp-orb' }],
    );
  });

  test('manual handback requires a fresh confirmation for the selected order and runner', async () => {
    const items = [
      { workOrderId: 'wo_manual', status: 'in_progress', manualControl: true, acpSessionId: 'acp_1' },
      { workOrderId: 'wo_review', status: 'ready_review', manualControl: true, sessionRef: 'block:123', worktreePath: '/tmp/wt' },
      { workOrderId: 'wo_old', status: 'needs_human', manualControl: false, sessionRef: 'block:456' },
    ].map(item => ({ ...item, appId: 'shop-web', title: item.workOrderId, updatedAt: '2026-12-07T04:00:00Z' }));
    const posts: unknown[] = [];
    const { mod } = loadDashboardRuntime(async (url, init) => {
      if (init?.method === 'POST') {
        posts.push([new URL(url).pathname, JSON.parse(String(init.body))]);
        if (posts.length === 1) return jsonResp({ ok: false, error: '请先关闭 Rex 接管窗口' }, 409);
        return jsonResp({ ok: true, started: true });
      }
      if (url.endsWith('/api/health')) return jsonResp({ ok: true, sseConnected: true, counts: {} });
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items, apps: ['shop-web'] });
      const id = url.split('/').pop();
      return jsonResp({ ok: true, workOrder: { ...items.find(item => item.workOrderId === id), id } });
    });
    const env = splitEnv();
    await mod.scheduled(env);
    const node = (key: string) => findNode(mod.render(env).panel, n => n.key === key);
    const click = (key: string) => (node(key)!.props.onClick as () => Promise<void>)();
    const menuItem = (id: string) => (node('act-more')!.props.menu as Array<{ id?: string; label: string; onClick: () => Promise<void> }>).find(m => m.id === id)!;

    expect(collectTexts(mod.render(env).panel)).toContain('人工接管中');
    expect(node('live-progress')).toBeNull();
    expect(node('act-rex')?.props.text).toBe('在 Rex 恢复');
    expect(node('act-cancel')).toBeNull();
    expect(menuItem('act-triage')).toBeUndefined();
    expect(menuItem('act-to-req')).toBeUndefined();
    expect(menuItem('act-acp').label).toContain('交还自动开发');
    await menuItem('act-acp').onClick();
    expect(collectTexts(node('detail-actions'))).toContain('请先关闭 Rex 接管窗口');
    const staleConfirm = node('handback-confirm')!.props.onClick as () => Promise<void>;
    await click('wo-wo_review');
    expect(node('handback-confirm')).toBeNull();
    expect(node('act-rex')?.props.text).toBe('切到 Rex');
    expect(node('act-deploy')?.type).toBe('PrimaryButton');
    expect(menuItem('act-orb').label).toContain('交还自动开发');
    await menuItem('act-orb').onClick();
    await staleConfirm();
    expect(node('handback-confirm')?.props.text).toContain('Amp Orb');
    await click('handback-cancel');
    expect(posts).toEqual([]);
    await menuItem('act-orb').onClick();
    await click('handback-confirm');
    expect(node('handback-confirm')).toBeNull();
    expect(findNode(mod.render(env).panel, n => n.type === 'Toast')?.props.title).toBe('操作失败：请先关闭 Rex 接管窗口');

    await click('wo-wo_manual');
    await staleConfirm();
    await menuItem('act-acp').onClick();
    expect(node('handback-confirm')?.props.text).toContain('ACP');
    await click('handback-confirm');
    await click('wo-wo_old');
    await menuItem('act-acp').onClick();
    expect(posts).toEqual([
      ['/api/work-orders/wo_review/run-acp', { runner: 'amp-orb', handback: true }],
      ['/api/work-orders/wo_manual/run-acp', { handback: true }],
      ['/api/work-orders/wo_old/run-acp', {}],
    ]);
  });

  test('Bug (b): triaging work order is visible in tray/header/widget and never double-counted in notch', async () => {
    const triagingItem = {
      workOrderId: 'wo_tri', appId: 'shop-web', title: 'Triaging checkout report', status: 'triaging', track: 'A',
      updatedAt: '2026-12-07T04:00:00Z', createdAt: '2026-12-07T03:59:00Z',
    };
    let counts = { triaging: 1, needsHuman: 0, readyReview: 0, inProgress: 0, queued: 0, needsInfo: 0, dropped: 0, shipped: 0, totalOpen: 1 };
    let actItems = [triagingItem];
    let activeItems: Array<Record<string, unknown>> = [];
    const { mod } = loadDashboardRuntime(async url => {
      if (url.endsWith('/api/health')) return jsonResp({ ok: true, sseConnected: true, counts });
      if (url.includes('bucket=active')) return jsonResp({ ok: true, items: activeItems, counts, apps: ['shop-web'] });
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items: actItems, counts, apps: ['shop-web'] });
      return jsonResp({ ok: true, workOrder: { ...triagingItem, id: 'wo_tri' }, screenshotUrls: [] });
    });

    await mod.scheduled(splitEnv({ trayMode: 'count' }));
    const countView = mod.render(splitEnv({ trayMode: 'count' }));
    expect(countView.tray.title).toBe('1');
    expect(collectTexts(countView.panel)).toContain('1 待办');
    expect(collectTexts(countView.widget.small)).toContain('1');
    expect(collectTexts(countView.notch.compact.trailing)).toEqual(['1修']);
    expect(countView.notch.activity).toBeDefined();
    const expandedTexts = collectTexts(countView.notch.expanded);
    expect(expandedTexts).toContain('1 进行中');
    expect(expandedTexts.some(t => t.includes('1 待办'))).toBe(false);

    const summaryView = mod.render(splitEnv({ trayMode: 'summary' }));
    expect(summaryView.tray.title).toBe('1修');

    counts = { triaging: 1, needsHuman: 2, readyReview: 0, inProgress: 1, queued: 1, needsInfo: 0, dropped: 0, shipped: 0, totalOpen: 5 };
    actItems = [
      triagingItem,
      { workOrderId: 'wo_nh1', appId: 'shop-web', title: 'Human 1', status: 'needs_human', track: 'A', updatedAt: '2026-12-07T04:00:00Z', createdAt: '2026-12-07T03:00:00Z' },
      { workOrderId: 'wo_nh2', appId: 'shop-web', title: 'Human 2', status: 'needs_human', track: 'A', updatedAt: '2026-12-07T04:00:00Z', createdAt: '2026-12-07T03:00:00Z' },
    ];
    activeItems = [
      { workOrderId: 'wo_ip1', appId: 'shop-web', title: 'Running 1', status: 'in_progress', track: 'A', updatedAt: '2026-12-07T04:00:00Z', createdAt: '2026-12-07T03:00:00Z' },
      { workOrderId: 'wo_q1', appId: 'shop-web', title: 'Queued 1', status: 'queued', track: 'A', updatedAt: '2026-12-07T04:00:00Z', createdAt: '2026-12-07T03:00:00Z' },
    ];
    await mod.scheduled(splitEnv({ trayMode: 'summary' }));
    const mixed = mod.render(splitEnv({ trayMode: 'summary' }));
    expect(mixed.tray.title).toBe('2待·2修');
    expect(collectTexts(mixed.notch.expanded)).toContain('2 进行中 · 1 排队 · 2 待办');
  });

  test('Bug (c): switching WorkOrders via click, refreshAll fallback, or action never leaks ui.replyBody', async () => {
    let items = [
      { workOrderId: 'wo_1', appId: 'shop-web', title: 'First bug', status: 'needs_human', track: 'A', updatedAt: '2026-12-07T04:01:00Z', createdAt: '2026-12-07T03:00:00Z' },
      { workOrderId: 'wo_2', appId: 'shop-web', title: 'Second bug', status: 'needs_human', track: 'A', updatedAt: '2026-12-07T04:00:00Z', createdAt: '2026-12-07T03:00:00Z' },
      { workOrderId: 'wo_3', appId: 'shop-web', title: 'Third bug', status: 'needs_human', track: 'A', updatedAt: '2026-12-07T03:59:00Z', createdAt: '2026-12-07T03:00:00Z' },
    ];
    const { mod } = loadDashboardRuntime(async (url, init) => {
      if (url.endsWith('/api/health')) return jsonResp({ ok: true, sseConnected: true, counts: { triaging: 0, needsHuman: items.length, readyReview: 0, inProgress: 0, queued: 0, needsInfo: 0, dropped: 0, shipped: 0, totalOpen: items.length } });
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items, apps: ['shop-web'] });
      if (url.endsWith('/status') && init?.method === 'POST') {
        items = items.filter(it => !url.includes(it.workOrderId));
        return jsonResp({ ok: true, workOrder: { id: 'wo_2', status: 'dropped' } });
      }
      const id = url.split('/').pop()!;
      const found = items.find(i => i.workOrderId === id) ?? items[0];
      return jsonResp({ ok: true, workOrder: { ...found, id }, screenshotUrls: [] });
    });

    const openChatTab = (panel: VNode) => {
      const chatTab = findNode(panel, n => n.key === 'dtab-chat');
      expect(chatTab).not.toBeNull();
      (chatTab!.props.onClick as () => void)();
    };

    const env = splitEnv();
    await mod.scheduled(env);
    openChatTab(mod.render(env).panel);
    const ta1 = findNode(mod.render(env).panel, n => n.key === 'reply-input-wo_1');
    expect(ta1).not.toBeNull();
    (ta1!.props.onChange as (v: string) => void)('Confidential draft for wo_1');
    expect(findNode(mod.render(env).panel, n => n.key === 'reply-input-wo_1')?.props.value).toBe('Confidential draft for wo_1');

    items = items.filter(it => it.workOrderId !== 'wo_1');
    await mod.scheduled(env);
    openChatTab(mod.render(env).panel);
    const ta2 = findNode(mod.render(env).panel, n => n.key === 'reply-input-wo_2');
    expect(ta2).not.toBeNull();
    expect(ta2?.props.value).toBe('');

    (ta2!.props.onChange as (v: string) => void)('Draft on wo_2 before dropping');
    const moreBtn = findNode(mod.render(env).panel, n => n.key === 'act-more');
    const moreMenu = (moreBtn?.props.menu as Array<{ id?: string; onClick?: () => Promise<void> }>) ?? [];
    const dropItem = moreMenu.find(m => m.id === 'act-drop');
    expect(dropItem).toBeDefined();
    await dropItem!.onClick!();
    openChatTab(mod.render(env).panel);
    const ta3 = findNode(mod.render(env).panel, n => n.key === 'reply-input-wo_3');
    expect(ta3).not.toBeNull();
    expect(ta3?.props.value).toBe('');

    (ta3!.props.onChange as (v: string) => void)('Draft before narrow back');
    const flyoutEnv = { openMode: 'flyout', viewport: { width: 460, height: 620 }, inputs: env.inputs };
    const backBtn = findNode(mod.render(flyoutEnv).panel, n => n.key === 'back-list');
    expect(backBtn).not.toBeNull();
    (backBtn!.props.onClick as () => void)();
    await (findNode(mod.render(flyoutEnv).panel, n => n.key === 'wo-wo_3')!.props.onClick as () => Promise<void>)();
    openChatTab(mod.render(flyoutEnv).panel);
    expect(findNode(mod.render(flyoutEnv).panel, n => n.key === 'reply-input-wo_3')?.props.value).toBe('');
  });

  test('Bug (d): stale cached detail.workOrder never overwrites fresher summary when detail fetch fails', async () => {
    let summary = {
      workOrderId: 'wo_race', appId: 'shop-web', title: 'Checkout fix', status: 'in_progress', track: 'A',
      acpSessionId: 'acp_9', worktreePath: '/tmp/wt-race', workerSummary: null as string | null,
      liveProgress: {
        workOrderId: 'wo_race', phase: 'running', startedAt: '2026-12-07T04:00:00Z', updatedAt: '2026-12-07T04:01:00Z',
        elapsedSec: 60, accountSlot: 2, model: 'gemini-3.1-pro', lastActivity: 'Editing checkout.ts',
      } as Record<string, unknown> | null,
      updatedAt: '2026-12-07T04:01:00Z', createdAt: '2026-12-07T04:00:00Z',
    };
    let failDetail = false;
    const { mod } = loadDashboardRuntime(async url => {
      if (url.endsWith('/api/health')) {
        return jsonResp({
          ok: true, sseConnected: true,
          counts: { triaging: 0, needsHuman: 0, readyReview: summary.status === 'ready_review' ? 1 : 0, inProgress: summary.status === 'in_progress' ? 1 : 0, queued: 0, needsInfo: 0, dropped: 0, shipped: 0, totalOpen: 1 },
        });
      }
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items: [summary], apps: ['shop-web'] });
      if (url.includes('/api/work-orders/wo_race')) {
        if (failDetail) return jsonResp({ ok: false, error: 'temporary failure' }, 500);
        return jsonResp({ ok: true, workOrder: { ...summary, id: 'wo_race' }, liveProgress: summary.liveProgress, screenshotUrls: [] });
      }
      return jsonResp({ ok: false }, 404);
    });

    const env = splitEnv();
    await mod.scheduled(env);
    mod.render(env);
    await mod.scheduled(env);
    expect(collectTexts(mod.render(env).panel)).toContain('后台无头修复中');

    summary = {
      ...summary, status: 'ready_review', workerSummary: 'Fixed cleanly and verified',
      liveProgress: null, updatedAt: '2026-12-07T04:05:00Z',
    };
    failDetail = true;
    await mod.scheduled(env);
    const rendered = mod.render(env);
    const texts = collectTexts(rendered.panel);
    expect(texts).toContain('已修好待上线');
    expect(texts).toContain('Fixed cleanly and verified');
    expect(texts).not.toContain('后台无头修复中');
    expect(findNode(rendered.panel, n => n.key === 'live-progress')).toBeNull();
  });

  test('Wave 1: liveProgress renders in detail header, list row, and notch; cancel button works for in_progress/queued/verifying', async () => {
    const cancelRequests: Array<{ url: string; contentType: string | null }> = [];
    let currentItems: Array<Record<string, unknown>> = [
      {
        workOrderId: 'wo_live', appId: 'shop-web', title: 'Fix payment retry', status: 'in_progress', track: 'A',
        acpSessionId: 'acp_live', accountSlot: 3, workerModel: 'gemini-3.1-pro',
        liveProgress: {
          workOrderId: 'wo_live', phase: 'running', startedAt: '2026-12-07T04:00:00Z', updatedAt: '2026-12-07T04:01:24Z',
          elapsedSec: 84, accountSlot: 3, model: 'gemini-3.1-pro', lastActivity: 'Running bun test packages/cli/test/daemon-http.test.ts',
        },
        updatedAt: '2026-12-07T04:01:24Z', createdAt: '2026-12-07T04:00:00Z',
      },
      {
        workOrderId: 'wo_queued', appId: 'shop-web', title: 'Queued item', status: 'queued', track: 'A',
        liveProgress: {
          workOrderId: 'wo_queued', phase: 'queued', startedAt: '2026-12-07T04:01:00Z', updatedAt: '2026-12-07T04:01:12Z',
          elapsedSec: 12, accountSlot: null, model: null, lastActivity: 'Waiting for worker slot',
        },
        updatedAt: '2026-12-07T04:01:12Z', createdAt: '2026-12-07T04:01:00Z',
      },
      {
        workOrderId: 'wo_verify', appId: 'shop-web', title: 'Verifying item', status: 'verifying', track: 'A',
        updatedAt: '2026-12-07T04:01:05Z', createdAt: '2026-12-07T04:00:30Z',
      },
    ];
    const { mod } = loadDashboardRuntime(async (url, init) => {
      if (url.endsWith('/api/health')) {
        return jsonResp({ ok: true, sseConnected: true, counts: { triaging: 0, needsHuman: 0, readyReview: 0, inProgress: 2, queued: 1, needsInfo: 0, dropped: 0, shipped: 0, totalOpen: 3 } });
      }
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items: currentItems, apps: ['shop-web'] });
      if (url.endsWith('/cancel') && init?.method === 'POST') {
        const ct = new Headers(init.headers).get('content-type');
        cancelRequests.push({ url, contentType: ct });
        currentItems = currentItems.map(it => it.workOrderId === 'wo_live' ? { ...it, status: 'needs_human', liveProgress: null } : it);
        return jsonResp({ ok: true, cancelled: true, message: '已中止后台运行', workOrder: { id: 'wo_live', status: 'needs_human' } });
      }
      const id = url.split('/').pop()!;
      const item = currentItems.find(it => it.workOrderId === id) ?? currentItems[0]!;
      return jsonResp({ ok: true, workOrder: { ...item, id }, liveProgress: item.liveProgress ?? null, screenshotUrls: [] });
    });

    const env = splitEnv();
    await mod.scheduled(env);
    const v1 = mod.render(env);

    const lpNode = findNode(v1.panel, n => n.key === 'live-progress');
    expect(lpNode).not.toBeNull();
    const lpTexts = collectTexts(lpNode);
    expect(lpTexts.some(t => t.includes('AI 修复中') && t.includes('1m 24s') && t.includes('#3'))).toBe(true);
    expect(lpTexts.some(t => t.includes('Running bun test'))).toBe(true);
    const activityTextNode = findNode(lpNode, n => n.type === 'Text' && n.children.some(c => typeof c === 'string' && c.includes('Running bun test')));
    expect(activityTextNode?.props.singleLine).toBe(true);
    expect(activityTextNode?.props.maxLines).toBe(1);

    const listRow = findNode(v1.panel, n => n.key === 'wo-wo_live');
    expect(collectTexts(listRow).some(t => t.includes('AI 修复中') && t.includes('1m 24s') && t.includes('#3'))).toBe(true);
    const notchRow = findNode(v1.notch.expanded, n => n.key === 'nt-wo_live');
    expect(collectTexts(notchRow).some(t => t.includes('AI 修复中') && t.includes('#3'))).toBe(true);
    expect(collectTexts(notchRow)).toContain('1m 24s');

    await (findNode(v1.panel, n => n.key === 'wo-wo_queued')!.props.onClick as () => Promise<void>)();
    expect(findNode(mod.render(env).panel, n => n.key === 'act-cancel')?.props.label).toBe('中止运行');
    await (findNode(v1.panel, n => n.key === 'wo-wo_verify')!.props.onClick as () => Promise<void>)();
    expect(findNode(mod.render(env).panel, n => n.key === 'act-cancel')?.props.label).toBe('中止运行');

    await (findNode(v1.panel, n => n.key === 'wo-wo_live')!.props.onClick as () => Promise<void>)();
    const cancelBtn = findNode(mod.render(env).panel, n => n.key === 'act-cancel');
    expect(cancelBtn?.props.label).toBe('中止运行');
    await (cancelBtn!.props.onClick as () => Promise<void>)();
    expect(cancelRequests).toEqual([{ url: 'http://127.0.0.1:4195/api/work-orders/wo_live/cancel', contentType: 'application/json' }]);
    expect(findNode(mod.render(env).panel, n => n.key === 'act-cancel')).toBeNull();
  });

  test('preserves PolicyView concurrency selector (pol-max-workers) from commit 121a995', async () => {
    const { mod } = loadDashboardRuntime(async url => {
      if (url.endsWith('/api/health')) return jsonResp({ ok: true, sseConnected: true, counts: {} });
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items: [], apps: [] });
      if (url.endsWith('/api/policy')) {
        return jsonResp({
          ok: true,
          availableModels: ['gemini-2.5-flash', 'gemini-3.1-pro'],
          availableSkills: [],
          resolved: {
            mode: 'acp-triage',
            triage: { model: 'gemini-2.5-flash', autonomousDefault: true, autoAppendRex: true, autoCloseNoise: false, autoReplyNeedsInfo: true, autoRunBugfix: true, includeScreenshot: true },
            dispatch: { workerModelByTrack: { A: 'gemini-3.1-pro' }, maxConcurrentWorkers: 5, allowAutoShip: true, injectSkillsByRoute: {} },
          },
        });
      }
      return jsonResp({ ok: true });
    });

    const env = splitEnv();
    await mod.scheduled(env);
    const policyBtn = findNode(mod.render(env).panel, n => n.key === 'btn-policy');
    await (policyBtn!.props.onClick as () => Promise<void>)();
    const sel = findNode(mod.render(env).panel, n => n.key === 'pol-max-workers');
    expect(sel).not.toBeNull();
    expect(sel?.props.value).toBe('5');
    expect(Array.isArray(sel?.props.items)).toBe(true);
  });

  test('displays combined total cost in list rows and triage/worker breakdown in detail view', async () => {
    const items = [
      {
        workOrderId: 'wo_full', appId: 'demo-hub', title: '含开发与子代理费', status: 'shipped', track: 'A',
        triageModel: 'gemini-2.5-flash', triageCostCny: 1.12, workerCostCny: 41.05,
        acpSessionId: '252c72ea-0bc8', workerModel: 'gemini-3.1-pro', accountSlot: 11,
        createdAt: '2026-12-08T03:00:00.000Z', updatedAt: '2026-12-08T04:00:00.000Z',
      },
      {
        workOrderId: 'wo_triage_only', appId: 'demo-hub', title: '仅分诊工单', status: 'needs_info', track: 'C',
        triageModel: 'gemini-2.5-flash', triageCostCny: 0.31, workerCostCny: null,
        createdAt: '2026-12-08T03:00:00.000Z', updatedAt: '2026-12-08T03:05:00.000Z',
      },
    ];
    const { mod } = loadDashboardRuntime(async url => {
      if (url.endsWith('/api/health')) return jsonResp({ ok: true, sseConnected: true, counts: {} });
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items, apps: ['demo-hub'], counts: {} });
      if (url.includes('/api/work-orders/wo_full')) return jsonResp({ ok: true, workOrder: { id: 'wo_full', ...items[0] } });
      if (url.includes('/api/work-orders/wo_triage_only')) return jsonResp({ ok: true, workOrder: { id: 'wo_triage_only', ...items[1] } });
      return jsonResp({ ok: true });
    });

    const env = splitEnv();
    await mod.scheduled(env);
    const view1 = mod.render(env).panel;
    const rowFullTexts = collectTexts(findNode(view1, n => n.key === 'wo-wo_full'));
    const rowTriageTexts = collectTexts(findNode(view1, n => n.key === 'wo-wo_triage_only'));
    expect(rowFullTexts.some(t => t.includes('¥42.17'))).toBe(true);
    expect(rowFullTexts.some(t => t.includes('¥1.12'))).toBe(false);
    expect(rowTriageTexts.some(t => t.includes('分诊 ¥0.31'))).toBe(true);

    const costTileTexts = collectTexts(findNode(view1, n => n.key === 'metric-cost'));
    expect(costTileTexts).toContain('¥42.17');
    expect(costTileTexts.some(t => t.includes('分诊 ¥1.12 + 执行 ¥41.05'))).toBe(true);

    await (findNode(view1, n => n.key === 'wo-wo_triage_only')!.props.onClick as () => Promise<void>)();
    const triageCostTexts = collectTexts(findNode(mod.render(env).panel, n => n.key === 'metric-cost'));
    expect(triageCostTexts).toContain('¥0.31');
    expect(triageCostTexts.some(t => t.includes('仅分诊 ¥0.31'))).toBe(true);
  });

  test('renders live self-heal header pill, per-order healing banner / manual trigger, draining pill, and selfHeal policy toggle', async () => {
    const called: string[] = [];
    const items = [
      {
        workOrderId: 'wo_healing', appId: 'demo-hub', title: '正在自愈的工单', status: 'ready_review', track: 'A',
        workerError: 'deploy exit 1', createdAt: '2026-12-08T07:00:00Z', updatedAt: '2026-12-08T07:10:00Z',
      },
      {
        workOrderId: 'wo_failed', appId: 'demo-hub', title: '待手动自愈的工单', status: 'needs_human', track: 'A',
        workerError: 'unexpected error', createdAt: '2026-12-08T07:00:00Z', updatedAt: '2026-12-08T07:05:00Z',
      },
    ];
    const { mod } = loadDashboardRuntime(async (url, init) => {
      if (init?.method === 'POST') called.push(url);
      if (url.endsWith('/api/health')) {
        return jsonResp({
          ok: true, sseConnected: true, draining: true, counts: {},
          selfHeal: { enabled: false, recentIncidentCount: 2, activeSession: { blockId: 'block:heal-abc', alive: true, workOrderIds: ['wo_healing'] } },
        });
      }
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items, apps: ['demo-hub'], counts: {} });
      if (url.includes('/api/work-orders/wo_healing')) return jsonResp({ ok: true, workOrder: { id: 'wo_healing', ...items[0] } });
      if (url.includes('/api/work-orders/wo_failed')) return jsonResp({ ok: true, workOrder: { id: 'wo_failed', ...items[1] } });
      if (url.endsWith('/api/policy')) return jsonResp({ ok: true, availableModels: [], availableSkills: [], resolved: { mode: 'acp-triage', triage: {}, dispatch: {}, selfHeal: { enabled: false } } });
      return jsonResp({ ok: true, outcome: 'spawned_new' });
    });

    const env = splitEnv();
    await mod.scheduled(env);
    const panel1 = mod.render(env).panel;
    expect(findNode(panel1, n => n.key === 'pill-draining')).not.toBeNull();
    const headerHealBtn = findNode(panel1, n => n.key === 'btn-self-heal-focus');
    expect(headerHealBtn).not.toBeNull();
    expect(findNode(panel1, n => n.key === 'wo-self-heal-banner')).not.toBeNull();
    expect(findNode(panel1, n => n.key === 'btn-wo-heal-start')).toBeNull();

    await (headerHealBtn!.props.onClick as () => Promise<void>)();
    expect(called).toContain('http://127.0.0.1:4195/api/self-heal/focus');

    await (findNode(panel1, n => n.key === 'wo-wo_failed')!.props.onClick as () => Promise<void>)();
    const startBtn = findNode(mod.render(env).panel, n => n.key === 'btn-wo-heal-start');
    expect(startBtn).not.toBeNull();
    await (startBtn!.props.onClick as () => Promise<void>)();
    expect(called).toContain('http://127.0.0.1:4195/api/work-orders/wo_failed/self-heal');

    await (findNode(mod.render(env).panel, n => n.key === 'btn-policy')!.props.onClick as () => Promise<void>)();
    const policyPanel = mod.render(env).panel;
    expect(findNode(policyPanel, n => n.key === 'sw-self-heal-sw')?.props.value).toBe(false);
    expect(findNode(policyPanel, n => n.key === 'sw-append-rex-sw')?.props.value).toBe(false);
  });

  test('renders expanded ActivityTimelineCard for in_progress orders and collapsed Collapsible for shipped orders', async () => {
    const items = [
      {
        workOrderId: 'wo_live', appId: 'demo-hub', title: '执行中的工单', status: 'in_progress', track: 'A',
        createdAt: '2026-12-08T08:00:00Z', updatedAt: '2026-12-08T08:03:00Z',
      },
      {
        workOrderId: 'wo_done', appId: 'demo-hub', title: '已发布的工单', status: 'shipped', track: 'A',
        createdAt: '2026-12-08T07:00:00Z', updatedAt: '2026-12-08T07:20:00Z',
      },
    ];
    const sampleActivity = {
      ok: true,
      found: true,
      steps: [
        { title: 'Locate root cause', status: 'done' },
        { title: 'Patch field.tsx', status: 'in_progress' },
      ],
      milestones: [
        { step: 4, at: '2026-12-08T08:02:00Z', summary: '已定位 SearchInput 高度塌缩原因' },
      ],
      subagents: [
        { sessionId: 'sub-11112222', shortId: 'sub-1111', steps: 6, turns: 3, active: true, durationSec: 42, lastAction: '扫描 kit 组件' },
      ],
      changedFiles: ['M web/src/kit/field.tsx'],
      stats: { turns: 8, activeSubagentCount: 1 },
    };
    const { mod } = loadDashboardRuntime(async url => {
      if (url.endsWith('/api/health')) return jsonResp({ ok: true, sseConnected: true, counts: {} });
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items, apps: ['demo-hub'], counts: {} });
      if (url.includes('/api/work-orders/wo_live/activity')) return jsonResp({ ...sampleActivity, workOrderId: 'wo_live' });
      if (url.includes('/api/work-orders/wo_done/activity')) return jsonResp({ ...sampleActivity, workOrderId: 'wo_done', subagents: [], changedFiles: [], stats: { turns: 13, activeSubagentCount: 0 } });
      if (url.includes('/api/work-orders/wo_live')) return jsonResp({ ok: true, workOrder: { id: 'wo_live', ...items[0] } });
      if (url.includes('/api/work-orders/wo_done')) return jsonResp({ ok: true, workOrder: { id: 'wo_done', ...items[1] } });
      return jsonResp({ ok: true });
    });

    const env = splitEnv();
    await mod.scheduled(env);
    const livePanel = mod.render(env).panel;
    expect(findNode(livePanel, n => n.key === 'activity-timeline-live')).not.toBeNull();
    expect(findNode(livePanel, n => n.key === 'tl-sub-sub-11112222')).not.toBeNull();
    expect(findNode(livePanel, n => n.key === 'tl-f-0')).not.toBeNull();
    const liveTexts = collectTexts(livePanel);
    expect(liveTexts.some(t => t.includes('Patch field.tsx'))).toBe(true);
    expect(liveTexts.some(t => t.includes('已定位 SearchInput 高度塌缩原因'))).toBe(true);

    await (findNode(livePanel, n => n.key === 'wo-wo_done')!.props.onClick as () => Promise<void>)();
    const donePanel = mod.render(env).panel;
    expect(findNode(donePanel, n => n.key === 'activity-timeline-live')).toBeNull();
    const collapsible = findNode(donePanel, n => n.key === 'activity-timeline-wo_done');
    expect(collapsible?.type).toBe('Collapsible');
    expect(collapsible?.props.open).toBe(false);
    expect(String(collapsible?.props.label)).toContain('13 轮');

    (collapsible!.props.onChange as (open: boolean) => void)(true);
    expect(findNode(mod.render(env).panel, n => n.key === 'activity-timeline-wo_done')?.props.open).toBe(true);
  });

  test('hides resolved self-heal pill, shows non-spinning idle menu with dismiss, and renders lead time + rework rounds + overview chart', async () => {
    const called: string[] = [];
    let shState: 'resolved' | 'idle' = 'resolved';
    const item = {
      workOrderId: 'wo_rework', appId: 'demo-hub', title: '重构左下角个人账号二级菜单', status: 'shipped', track: 'B',
      author: 'Alice Chen', route: '/schedule', triageReason: '菜单上下割裂，需要二级收口。',
      triageSummary: '菜单上下割裂，需要二级收口。\n验收：1. 合并多账号到顶部卡。 2. 补充单测。',
      triageCostCny: 0.4, workerCostCny: 18.6,
      workerSummary: '- 重构 [menu.tsx](file:///tmp/wt/menu.tsx) 改为二级结构。\n\n### Verification\n- `bun test` 全绿。\n\nUSER_SUMMARY: 左下角菜单已重构为清晰的二级结构。\n\ngit status:\n## shipbox/wo_rework\n\nworkerCostCny: ¥18.60\n\n[已合入主分支并部署上线 · worktree 已清理]',
      createdAt: '2026-12-09T01:21:31Z', updatedAt: '2026-12-09T02:20:00Z',
      metrics: {
        reportedAt: '2026-12-09T01:21:31Z', firstShippedAt: '2026-12-09T01:34:00Z', shippedAt: '2026-12-09T02:20:00Z',
        totalLeadSec: 3509, firstShipSec: 749, activeWorkSec: 1320, userWaitSec: 2189,
        roundCount: 2, reworkCount: 1, retryCount: 0, followupCount: 1,
      },
    };
    const rounds = [
      {
        round: 1, trigger: 'initial', triggerLabel: '首次反馈',
        startedAt: '2026-12-09T01:21:31Z', dispatchedAt: '2026-12-09T01:21:41Z', endedAt: '2026-12-09T01:34:00Z',
        durationSec: 749, triageSec: 10, waitBeforeSec: null,
        outcome: 'shipped', outcomeLabel: '已上线',
        userNote: '多账号和退出太随意了', resultNote: '首版收口至顶部卡片',
      },
      {
        round: 2, trigger: 'rework', triggerLabel: '上线后返工',
        startedAt: '2026-12-09T02:10:29Z', dispatchedAt: '2026-12-09T02:10:37Z', endedAt: '2026-12-09T02:20:00Z',
        durationSec: 571, triageSec: 8, waitBeforeSec: 2189,
        outcome: 'shipped', outcomeLabel: '已上线',
        userNote: '菜单可以做二级的啊', resultNote: '左下角菜单已重构为清晰的二级结构。',
      },
    ];
    const overview = {
      totalCount: 1, shippedCount: 1, openCount: 0, droppedCount: 0,
      medianLeadSec: 3509, firstShipMedianSec: 749, p90LeadSec: 3509, avgLeadSec: 3509,
      oneShotCount: 0, oneShotRate: 0, reworkOrders: 1, totalRounds: 2,
      totalCostCny: 19, avgCostCny: 19,
      leadBuckets: [
        { label: '≤5m', count: 0 }, { label: '5–15m', count: 0 }, { label: '15–30m', count: 0 },
        { label: '30–60m', count: 1 }, { label: '>1h', count: 0 },
      ],
      highlights: [{
        workOrderId: 'wo_rework', appId: 'demo-hub', title: item.title, status: 'shipped',
        totalLeadSec: 3509, firstShipSec: 749, reportedAt: item.createdAt,
        roundCount: 2, reworkCount: 1, retryCount: 0, costCny: 19,
      }],
    };
    const { mod } = loadDashboardRuntime(async (url, init) => {
      if (init?.method === 'POST') called.push(url);
      if (url.endsWith('/api/health')) {
        return jsonResp({
          ok: true, sseConnected: true,
          counts: { triaging: 0, needsHuman: 0, readyReview: 0, inProgress: 0, queued: 0, needsInfo: 0, dropped: 0, shipped: 1, totalOpen: 0 },
          selfHeal: {
            enabled: false, recentIncidentCount: 1,
            activeSession: {
              blockId: 'block:old-heal', alive: true, running: false, state: shState,
              workOrderIds: ['wo_rework'],
              unresolvedWorkOrderIds: shState === 'idle' ? ['wo_open_err'] : [],
            },
          },
        });
      }
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items: [item], apps: ['demo-hub'], overview });
      if (url.includes('/api/work-orders/wo_rework')) return jsonResp({ ok: true, workOrder: { id: 'wo_rework', ...item }, metrics: item.metrics, rounds });
      return jsonResp({ ok: true, dismissed: true, message: '已清除' });
    });

    const env = splitEnv();
    await mod.scheduled(env);
    const panel = mod.render(env).panel;
    // Resolved self-heal session MUST NOT show any header spinner or idle pill
    expect(findNode(panel, n => n.key === 'btn-self-heal-focus')).toBeNull();
    expect(findNode(panel, n => n.key === 'btn-self-heal-idle')).toBeNull();
    // Row displays lead time and rework pill
    const rowTexts = collectTexts(findNode(panel, n => n.key === 'wo-wo_rework'));
    expect(rowTexts).toContain('返工×1');
    expect(rowTexts).toContain('58m');
    // Overview shows plain USER_SUMMARY and strips raw git status / workerCostCny tail
    const overviewTexts = collectTexts(panel);
    expect(overviewTexts).toContain('左下角菜单已重构为清晰的二级结构。');
    expect(overviewTexts.some(t => t.includes('git status:'))).toBe(false);
    // Deduplicated triage reason appears once (not repeated twice)
    expect(overviewTexts.filter(t => t === '菜单上下割裂，需要二级收口。').length).toBe(1);
    expect(findNode(panel, n => n.key === 'lifecycle-bar')).not.toBeNull();
    expect(findNode(panel, n => n.key === 'rounds-preview')).not.toBeNull();

    // Switch to 返工历程 tab
    (findNode(panel, n => n.key === 'dtab-rounds')!.props.onClick as () => void)();
    const roundsTexts = collectTexts(findNode(mod.render(env).panel, n => n.key === 'rounds-ledger'));
    expect(roundsTexts).toContain('第 1 轮');
    expect(roundsTexts).toContain('第 2 轮');
    expect(roundsTexts).toContain('上线后返工');
    expect(roundsTexts.some(t => t.includes('间隔 36m'))).toBe(true);

    // Switch to 交付概览 tab
    (findNode(mod.render(env).panel, n => n.key === 'btn-overview')!.props.onClick as () => void)();
    const ovPanel = mod.render(env).panel;
    expect(findNode(ovPanel, n => n.key === 'ov-lead-chart')?.type).toBe('Chart');

    // Idle self-heal with unresolved workOrder shows non-spinning PopoverMenuButton with dismiss
    shState = 'idle';
    await mod.scheduled(env);
    const idleBtn = findNode(mod.render(env).panel, n => n.key === 'btn-self-heal-idle');
    expect(idleBtn?.type).toBe('PopoverMenuButton');
    expect(findNode(mod.render(env).panel, n => n.key === 'btn-self-heal-focus')).toBeNull();
    const idleMenu = (idleBtn?.props.menu as Array<{ label?: string; onClick?: () => Promise<void> }>) ?? [];
    await idleMenu.find(m => m.label?.includes('清除'))!.onClick!();
    expect(called).toContain('http://127.0.0.1:4195/api/self-heal/dismiss');
  });

  test('ConversationSection renders inline clickable image previews for uploaded screenshots and strips filename-only body', async () => {
    const item = {
      workOrderId: 'wo_chat_img', appId: 'demo-hub', title: '客情图接入排档', status: 'needs_human', track: 'B',
      updatedAt: '2026-12-09T03:10:00Z', createdAt: '2026-12-09T03:00:00Z',
    };
    const { mod } = loadDashboardRuntime(async url => {
      if (url.endsWith('/api/health')) {
        return jsonResp({ ok: true, sseConnected: true, counts: { triaging: 0, needsHuman: 1, readyReview: 0, inProgress: 0, queued: 0, needsInfo: 0, dropped: 0, shipped: 0, totalOpen: 1 } });
      }
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items: [item], apps: ['demo-hub'] });
      if (url.includes('/api/work-orders/wo_chat_img')) {
        return jsonResp({
          ok: true,
          workOrder: { id: 'wo_chat_img', ...item },
          screenshotUrls: [
            { label: 'file #1', url: 'http://127.0.0.1:4195/api/assets/ast_erp_upload', note: null, route: '/schedule' },
          ],
          primaryThread: {
            id: 'fb_chat_img',
            author: 'Ben Li',
            route: '/schedule',
            messages: [
              {
                id: 'm_u1',
                role: 'reporter',
                author: 'Ben Li',
                body: '1. f4c8d6de-1234-5678-9abc-def012345678.png · 105 KB',
                createdAt: '2026-12-09T03:05:00Z',
                evidences: [
                  {
                    id: 'ev_img_1',
                    kind: 'file',
                    assetId: 'ast_erp_upload',
                    ext: 'png',
                    originalName: 'f4c8d6de-1234-5678-9abc-def012345678.png',
                    sizeBytes: 107_520,
                  },
                  {
                    id: 'ev_pdf_1',
                    kind: 'file',
                    assetId: 'ast_doc_pdf',
                    ext: 'pdf',
                    originalName: '需求说明.pdf',
                    sizeBytes: 24_576,
                  },
                ],
              },
            ],
          },
        });
      }
      return jsonResp({ ok: false }, 404);
    });

    const env = splitEnv();
    await mod.scheduled(env);
    const overviewPanel = mod.render(env).panel;
    // ScreenshotViewer normalizes raw "file #1" -> "上传图片 #1"
    expect(collectTexts(findNode(overviewPanel, n => n.key === 'shot-card'))).toContain('上传图片 #1');

    // Switch to 对话 tab
    (findNode(overviewPanel, n => n.key === 'dtab-chat')!.props.onClick as () => void)();
    const chatPanel = mod.render(env).panel;
    const conv = findNode(chatPanel, n => n.key === 'conv-section');
    expect(conv).not.toBeNull();

    const texts = collectTexts(conv);
    // Redundant raw UUID filename body is stripped
    expect(texts.some(t => t.includes('f4c8d6de-1234-5678-9abc-def012345678.png'))).toBe(false);
    // Clean Chinese caption and non-image attachment chip are present
    expect(texts).toContain('上传图片 · 105 KB');
    expect(texts).toContain('需求说明.pdf · 24 KB');

    // Inline Image node renders for the PNG, NOT for the PDF
    const images: VNode[] = [];
    walkNodes(conv, n => { if (n.type === 'Image') images.push(n); });
    expect(images).toHaveLength(1);
    expect(images[0]!.props.src).toBe('http://127.0.0.1:4195/api/assets/ast_erp_upload');
    expect(images[0]!.props.height).toBe(170);

    // Clicking the inline image card toggles zoom height 170 -> 380
    const evBtn = findNode(conv, n => n.key === 'chat-ev-m_u1-ev_img_1');
    expect(evBtn).not.toBeNull();
    (evBtn!.props.onClick as () => void)();
    const zoomedConv = findNode(mod.render(env).panel, n => n.key === 'conv-section');
    const zoomedImg = findNode(zoomedConv, n => n.type === 'Image');
    expect(zoomedImg?.props.height).toBe(380);
  });

  test('Notch displays unfinished requirements with compact count, activity banner, expanded rows, and clears once completed', async () => {
    let counts = {
      triaging: 0, needsHuman: 0, readyReview: 0, inProgress: 0, queued: 0,
      needsInfo: 0, collected: 2, dropped: 3, shipped: 57, totalOpen: 0,
    };
    let reqItems: Array<Record<string, unknown>> = [
      {
        workOrderId: 'wo_req_low', appId: 'demo-hub', title: '原始低优标题', status: 'collected', kind: 'requirement',
        priority: 'low', topic: null, contributors: ['小王'], messageCount: 1,
        updatedAt: '2026-12-09T08:00:00Z', createdAt: '2026-12-09T07:00:00Z',
      },
      {
        workOrderId: 'wo_req_high', appId: 'demo-hub', title: '我是门店档期部总管，我需要能直接看排名', status: 'collected', kind: 'requirement',
        priority: 'high', topic: '档期部总管工作台', contributors: ['丹丹', 'Alice Chen'], messageCount: 3, evidenceCount: 1,
        updatedAt: '2026-12-09T09:00:00Z', createdAt: '2026-12-09T06:00:00Z',
      },
    ];
    let actItems: Array<Record<string, unknown>> = [];
    let activeItems: Array<Record<string, unknown>> = [];
    let panelOpened = 0;

    const xml = readFileSync(BAR_PATH, 'utf8');
    const script = extractBarScript(xml);
    const transformed = script.replace(/export\s+default\s+\{/, 'return {');
    const storage = new Map<string, string>();
    const $metrix = {
      invalidate: () => {},
      outputs: () => ({ notch: 'expanded' }),
      panel: { open: async () => { panelOpened += 1; } },
    };
    const localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    };
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/api/health')) return jsonResp({ ok: true, sseConnected: true, counts });
      if (url.includes('bucket=requirements')) return jsonResp({ ok: true, items: reqItems, counts, apps: ['demo-hub'] });
      if (url.includes('bucket=actionable')) return jsonResp({ ok: true, items: actItems, counts, apps: ['demo-hub'] });
      if (url.includes('bucket=active')) return jsonResp({ ok: true, items: activeItems, counts, apps: ['demo-hub'] });
      if (url.includes('/api/inbox')) return jsonResp({ ok: true, items: [...activeItems, ...actItems, ...reqItems], counts, apps: ['demo-hub'] });
      if (url.includes('/api/work-orders/wo_req_high')) return jsonResp({ ok: true, workOrder: { id: 'wo_req_high', ...reqItems[1] }, screenshotUrls: [] });
      return jsonResp({ ok: true, workOrder: { id: 'wo_req_low', ...reqItems[0] }, screenshotUrls: [] });
    };
    const fn = new Function('$metrix', 'fetch', 'localStorage', 'Notification', 'navigator', transformed) as (
      m: typeof $metrix, f: typeof fetchImpl, ls: typeof localStorage, n: undefined, nav: Record<string, unknown>,
    ) => BarDashboardModule;
    const mod = fn($metrix, fetchImpl, localStorage, undefined, {});

    const env = splitEnv();
    await mod.scheduled(env);
    const v1 = mod.render(env);

    // Compact wing + minimal icon + activity banner surface unfinished requirements
    expect(v1.notch.compact.leading.props.textColor).toBe('accent');
    expect(v1.notch.minimal.props.textColor).toBe('accent');
    expect(collectTexts(v1.notch.compact.trailing)).toEqual(['2需']);
    expect(v1.notch.activity).toBeDefined();
    const firstActivityId = v1.notch.activity!.id;

    // Expanded notch lists requirements prioritized (high before low) with topic + meta
    const exp1Texts = collectTexts(v1.notch.expanded);
    expect(exp1Texts).toContain('2 需求');
    const reqListNode = findNode(v1.notch.expanded, n => n.key === 'nt-list-req');
    expect(reqListNode).not.toBeNull();
    const rowKeys = reqListNode!.children.map(ch => (typeof ch === 'object' ? ch.key : null));
    expect(rowKeys).toEqual(['nt-wo_req_high', 'nt-wo_req_low']);
    const highTexts = collectTexts(findNode(v1.notch.expanded, n => n.key === 'nt-wo_req_high'));
    expect(highTexts).toContain('档期部总管工作台');
    expect(highTexts.some(t => t.includes('高优') && t.includes('丹丹, Alice Chen') && t.includes('demo-hub'))).toBe(true);
    expect(collectTexts(findNode(v1.notch.expanded, n => n.key === 'nt-wo_req_low'))).toContain('原始低优标题');

    // Refreshing with unchanged requirements preserves the same activity id (respects user dismissal)
    await mod.scheduled(env);
    expect(mod.render(env).notch.activity?.id).toBe(firstActivityId);

    // Clicking a requirement row opens the panel to that work order
    await (findNode(v1.notch.expanded, n => n.key === 'nt-wo_req_high')!.props.onClick as () => Promise<void>)();
    expect(panelOpened).toBe(1);

    // Mixed state: active + pending + >2 requirements truncates with "打开查看" button and avoids double-counting active reqs
    counts = {
      triaging: 0, needsHuman: 1, readyReview: 0, inProgress: 1, queued: 0,
      needsInfo: 0, collected: 3, dropped: 3, shipped: 57, totalOpen: 2,
    };
    activeItems = [
      { workOrderId: 'wo_run', appId: 'demo-hub', title: '修复排档接口', status: 'in_progress', kind: 'requirement', updatedAt: '2026-12-09T09:10:00Z' },
    ];
    actItems = [
      { workOrderId: 'wo_nh', appId: 'demo-hub', title: '待确认缺陷', status: 'needs_human', kind: 'feedback', updatedAt: '2026-12-09T09:05:00Z' },
    ];
    reqItems = [
      activeItems[0]!, // already in activeItems; must NOT be duplicated under requirements
      ...reqItems,
      { workOrderId: 'wo_req_mid', appId: 'demo-hub', title: '中优需求', status: 'collected', kind: 'requirement', priority: 'medium', topic: '客资筛选增强', updatedAt: '2026-12-09T08:30:00Z' },
    ];
    await mod.scheduled(env);
    const vMixed = mod.render(env);
    expect(collectTexts(vMixed.notch.compact.trailing)).toEqual(['1修']);
    const mixedTexts = collectTexts(vMixed.notch.expanded);
    expect(mixedTexts).toContain('1 进行中 · 1 待办 · 3 需求');
    expect(mixedTexts).toContain('进行中 (1)');
    expect(mixedTexts).toContain('待办 (1)');
    expect(mixedTexts).toContain('未完成需求 (3)');
    expect(findNode(vMixed.notch.expanded, n => n.key === 'nt-more-req')).not.toBeNull();
    const mixedReqList = findNode(vMixed.notch.expanded, n => n.key === 'nt-list-req');
    expect(mixedReqList?.children.map(ch => (typeof ch === 'object' ? ch.key : null))).toEqual(['nt-wo_req_high', 'nt-wo_req_mid']);

    // Once all work & requirements finish, notch returns to idle and clears activity
    counts = {
      triaging: 0, needsHuman: 0, readyReview: 0, inProgress: 0, queued: 0,
      needsInfo: 0, collected: 0, dropped: 3, shipped: 60, totalOpen: 0,
    };
    activeItems = [];
    actItems = [];
    reqItems = [];
    await mod.scheduled(env);
    const vIdle = mod.render(env);
    expect(vIdle.notch.compact.leading.props.textColor).toBe('success');
    expect(vIdle.notch.compact.trailing).toBeNull();
    expect(vIdle.notch.activity).toBeUndefined();
    expect(collectTexts(vIdle.notch.expanded)).toContain('空闲');
  });

  test('in-progress requirements render unified status, notch badge, and primary reply-to-resolve flow', async () => {
    const counts = {
      triaging: 0, needsHuman: 0, readyReview: 0, inProgress: 0, queued: 0,
      needsInfo: 0, collected: 1, dropped: 0, shipped: 12, totalOpen: 0,
    };
    const reqItem = {
      workOrderId: 'wo_req_prog', appId: 'demo-hub', title: '跨店排控空位矩阵', status: 'collected',
      kind: 'requirement', priority: 'high', topic: '跨店排控', cloudStatus: 'in_progress',
      cloudProgressNote: '方案已拍板，正在开发中', contributors: ['Alice'], messageCount: 5, evidenceCount: 1,
      updatedAt: '2026-12-09T11:54:00Z', createdAt: '2026-12-09T08:18:00Z',
    };
    const xml = readFileSync(BAR_PATH, 'utf8');
    const script = extractBarScript(xml);
    const transformed = script.replace(/export\s+default\s+\{/, 'return {');
    const storage = new Map<string, string>();
    const $metrix = { invalidate: () => {}, outputs: () => ({ notch: 'expanded' }) };
    const localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    };
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/api/health')) return jsonResp({ ok: true, sseConnected: true, counts });
      if (url.includes('bucket=requirements') || url.includes('/api/inbox')) {
        return jsonResp({ ok: true, items: [reqItem], counts, apps: ['demo-hub'] });
      }
      if (url.includes('/api/work-orders/wo_req_prog')) {
        return jsonResp({
          ok: true,
          workOrder: { id: 'wo_req_prog', ...reqItem },
          primaryThread: { id: 'fb_req_prog', status: 'in_progress', progressNote: '方案已拍板，正在开发中', messages: [] },
          screenshotUrls: [],
        });
      }
      return jsonResp({ ok: true, items: [], counts, apps: ['demo-hub'] });
    };
    const fn = new Function('$metrix', 'fetch', 'localStorage', 'Notification', 'navigator', transformed) as (
      m: typeof $metrix, f: typeof fetchImpl, ls: typeof localStorage, n: undefined, nav: Record<string, unknown>,
    ) => BarDashboardModule;
    const mod = fn($metrix, fetchImpl, localStorage, undefined, {});

    const env = splitEnv();
    await mod.scheduled(env);
    const v1 = mod.render(env);

    // Notch shows "推进中" for in-progress requirement
    const notchTexts = collectTexts(findNode(v1.notch.expanded, n => n.key === 'nt-wo_req_prog'));
    expect(notchTexts.some(t => t.includes('推进中'))).toBe(true);

    // Detail view renders unified "需求推进中" without redundant "云端：推进中" drift chip
    const detailTexts = collectTexts(v1.panel);
    expect(detailTexts).toContain('需求推进中');
    expect(detailTexts).not.toContain('需求资料收录中');
    expect(detailTexts).not.toContain('云端：推进中');

    // Header promotes "回复并结单" to PrimaryButton and clicking it opens chat tab with status pre-set to resolved
    const resolveBtn = findNode(v1.panel, n => n.key === 'act-req-resolve-reply');
    expect(resolveBtn).not.toBeNull();
    expect(resolveBtn!.type).toBe('PrimaryButton');
    expect(resolveBtn!.props.text).toBe('回复并结单');
    (resolveBtn!.props.onClick as () => void)();

    const v2 = mod.render(env);
    const statusSelect = findNode(v2.panel, n => n.key === 'reply-status');
    expect(statusSelect).not.toBeNull();
    expect(statusSelect!.props.value).toBe('resolved');
  });

  test('top-level ProjectBar switches projects cleanly, shows per-app badges, and persists selection', async () => {
    const countsAll = {
      triaging: 0, needsHuman: 1, readyReview: 0, inProgress: 1, queued: 0,
      needsInfo: 0, collected: 0, dropped: 0, shipped: 10, totalOpen: 2,
    };
    const countsByApp = {
      'demo-portal': { triaging: 0, needsHuman: 0, readyReview: 0, inProgress: 1, queued: 0, needsInfo: 0, collected: 0, dropped: 0, shipped: 0, totalOpen: 1 },
      'demo-hub': { triaging: 0, needsHuman: 1, readyReview: 0, inProgress: 0, queued: 0, needsInfo: 0, collected: 0, dropped: 0, shipped: 10, totalOpen: 1 },
    };
    const portalItem = {
      workOrderId: 'wo_portal_1', appId: 'demo-portal', title: 'DemoPortal hotkeys', status: 'in_progress',
      kind: 'feedback', updatedAt: '2026-12-10T04:00:00Z', createdAt: '2026-12-10T03:55:00Z',
    };
    const hubItem = {
      workOrderId: 'wo_hub_1', appId: 'demo-hub', title: 'Hub issue', status: 'needs_human',
      kind: 'feedback', updatedAt: '2026-12-10T03:50:00Z', createdAt: '2026-12-10T03:45:00Z',
    };
    const allItems = [portalItem, hubItem];

    const xml = readFileSync(BAR_PATH, 'utf8');
    const script = extractBarScript(xml);
    const transformed = script.replace(/export\s+default\s+\{/, 'return {');
    const storage = new Map<string, string>();
    const $metrix = { invalidate: () => {}, outputs: () => ({ notch: 'collapsed' }) };
    const localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    };
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/api/health')) {
        return jsonResp({ ok: true, sseConnected: true, apps: ['demo-portal', 'demo-hub'], counts: countsAll, countsByApp });
      }
      if (url.includes('/api/inbox')) {
        const parsed = new URL(url);
        const app = parsed.searchParams.get('app') ?? '';
        const bucket = parsed.searchParams.get('bucket') ?? 'actionable';
        const scoped = app ? allItems.filter(it => it.appId === app) : allItems;
        const filtered = bucket === 'active'
          ? scoped.filter(it => it.status === 'in_progress')
          : bucket === 'actionable'
            ? scoped.filter(it => it.status === 'needs_human')
            : scoped;
        return jsonResp({
          ok: true,
          items: filtered,
          counts: app ? countsByApp[app as keyof typeof countsByApp] : countsAll,
          countsByApp,
          apps: ['demo-portal', 'demo-hub'],
        });
      }
      if (url.includes('/api/work-orders/')) {
        const id = url.split('/').pop()!;
        const hit = allItems.find(it => it.workOrderId === id) ?? hubItem;
        return jsonResp({ ok: true, workOrder: { id: hit.workOrderId, ...hit }, screenshotUrls: [] });
      }
      return jsonResp({ ok: true, items: [], counts: countsAll, countsByApp, apps: ['demo-portal', 'demo-hub'] });
    };
    const fn = new Function('$metrix', 'fetch', 'localStorage', 'Notification', 'navigator', transformed) as (
      m: typeof $metrix, f: typeof fetchImpl, ls: typeof localStorage, n: undefined, nav: Record<string, unknown>,
    ) => BarDashboardModule;
    const mod = fn($metrix, fetchImpl, localStorage, undefined, {});

    const env = splitEnv();
    await mod.scheduled(env);
    const vAll = mod.render(env);

    // Top-level project switcher bar renders pills for 全部, demo-portal, demo-hub
    expect(findNode(vAll.panel, n => n.key === 'proj-tab-__all__')).not.toBeNull();
    const portalPill = findNode(vAll.panel, n => n.key === 'proj-tab-demo-portal');
    expect(portalPill).not.toBeNull();
    expect(findNode(vAll.panel, n => n.key === 'proj-tab-demo-hub')).not.toBeNull();
    // All-projects view displays appId chip prominently on each row
    const hubRowTexts = collectTexts(findNode(vAll.panel, n => n.key === 'wo-wo_hub_1'));
    expect(hubRowTexts).toContain('demo-hub');

    // Click 'demo-portal' pill -> persists to localStorage, auto-picks 'active' bucket (demo-portal has 0 actionable, 1 active), shows wo_portal_1
    await (portalPill!.props.onClick as () => Promise<void>)();
    expect(storage.get('shipbox_inbox_app_v1')).toBe('demo-portal');

    const vPortal = mod.render(env);
    const portalRow = findNode(vPortal.panel, n => n.key === 'wo-wo_portal_1');
    expect(portalRow).not.toBeNull();
    expect(findNode(vPortal.panel, n => n.key === 'wo-wo_hub_1')).toBeNull();
    // Single-project view hides redundant appId chip on list rows
    expect(collectTexts(portalRow)).not.toContain('demo-portal');
  });
});

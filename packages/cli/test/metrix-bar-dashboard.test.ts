import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildBarDashboardSource } from '../../../integrations/metrix-bar/build';
import { workOrderActions, workOrderIssue, workOrderTakeover, type ActionContext } from '../../daemon/src/work-order-eligibility';
import type { WorkOrderRecord } from '../../daemon/src/types';

const bar = readFileSync(new URL('../../../dashboards/shipbox-inbox.bar', import.meta.url), 'utf8');
const script = /<script\b[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/script>/.exec(bar)![1]!;
const load = new Function('$metrix', 'fetch', 'localStorage', 'Notification', 'navigator',
  script.replace(/export\s+default\s+\{/, 'return {'));

interface Node {
  type: string;
  key?: string;
  props: Record<string, unknown>;
  children: Array<Node | string>;
}

interface Runtime {
  scheduled(env: object): Promise<void>;
  render(env: object): {
    tray: { title: string };
    panel: Node;
    widget: { small: Node };
    notch: { compact: { trailing: Node | null }; expanded: Node; activity?: { id: string } };
  };
}

function* nodes(root: Node): Generator<Node> {
  yield root;
  for (const item of root.children ?? []) if (typeof item === 'object') yield* nodes(item);
}

function texts(root: Node) {
  return [...nodes(root)].flatMap(({ children, props }) =>
    [...(children ?? []), props.text].filter((v): v is string => typeof v === 'string'));
}

function order(workOrderId: string, status: string, fields = {}) {
  return { workOrderId, status, appId: 'demo', title: workOrderId, track: 'A', updatedAt: '2026-12-07T04:00:00Z', ...fields };
}

// The daemon derives these fields, so scenarios that edit an order always see the actions it would really accept.
function serialize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(serialize);
  if (!value || typeof value !== 'object') return value;
  const row = Object.fromEntries(Object.entries(value).map(([key, field]) => [key, serialize(field)]));
  if (typeof row.status !== 'string' || !(row.workOrderId || 'track' in row)) return row;
  const wo = { id: row.workOrderId, threadIds: ['fb_' + row.workOrderId], ...row } as unknown as WorkOrderRecord;
  const store = { listChildWorkOrders: () => [], getWorkOrder: () => null, deliveries: { list: () => [] } } as unknown as ActionContext['store'];
  const takeover = workOrderTakeover(wo);
  const actions = workOrderActions({
    store, draining: false, checkEnabled: () => true,
    workerActive: () => ['in_progress', 'queued', 'verifying'].includes(wo.status) && !takeover && !wo.manualControl,
  }, wo);
  return { ...row, availableActions: actions.filter(a => !a.blocked).map(a => a.action), issue: workOrderIssue(wo), takeover };
}

type Row = { workOrderId: string; status: string };
type MenuItem = { id: string; label: string; onClick: () => Promise<void> };
const reply = (data: object, status = 200) => Response.json(serialize(data), { status });

// Run the committed dashboard with the host APIs and daemon responses supplied by each scenario.
async function dashboard(items: Row[], options: {
  health?: object; inbox?: object; inputs?: object;
  handle?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;
} = {}) {
  const env = {
    openMode: 'window', viewport: { width: 980, height: 680 },
    inputs: { daemonUrl: 'http://127.0.0.1:4195', notify: false, trayMode: 'count', ...options.inputs },
  };
  const storage = new Map<string, string>();
  const posts: [string, unknown][] = [];
  const notifications: string[] = [];
  const host = { invalidate() {}, outputs: () => ({ notch: 'expanded' }), panel: { async open() {} } };
  const localStorage = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) };
  class Notification {
    constructor(title: string, { body }: { body: string }) { notifications.push(`${title}\n${body}`); }
  }
  async function fetch(url: string, init?: RequestInit) {
    const request = new URL(url);
    const path = request.pathname;
    if (init?.method === 'POST') posts.push([path, JSON.parse(String(init.body || '{}'))]);
    const response = await options.handle?.(request, init);
    if (response) return response;
    if (path === '/api/health') return reply({ ok: true, sseConnected: true, counts: {}, ...options.health });
    if (path === '/api/inbox') return reply({ ok: true, items, apps: ['demo'], ...options.inbox });
    const row = items.find(o => path === '/api/work-orders/' + o.workOrderId);
    return row ? reply({ ok: true, workOrder: { ...row, id: row.workOrderId } }) : reply({}, 404);
  }
  const mod: Runtime = load(host, fetch, localStorage, Notification, {});
  const refresh = () => mod.scheduled(env);
  const view = () => mod.render(env);
  const node = (key: string) => [...nodes(view().panel)].find(n => n.key === key);
  const click = (key: string) => (node(key)!.props.onClick as () => Promise<void>)();
  const change = (key: string, value: string | boolean) => (node(key)!.props.onChange as (s: string | boolean) => void)(value);
  const inputKey = (id: string) => ['ai', 'user'].map(target => 'reply-input-' + id + '-' + target).find(key => node(key))!;
  const draft = (id: string) => node(inputKey(id));
  const type = (id: string, body: string) => change(inputKey(id), body);
  const menu = (key: string) => (node('act-more')!.props.menu as MenuItem[]).find(i => i.id === key);
  const toast = () => [...nodes(view().panel)].find(n => n.type === 'Toast')?.props.title;
  const text = (key: string) => texts(node(key)!).join(' ');
  await refresh();
  return { env, refresh, view, node, click, change, draft, type, menu, toast, text, posts, storage, notifications };
}

test('generated dashboard matches the committed script', async () => {
  expect(await buildBarDashboardSource()).toBe(bar);
  expect(script).not.toContain(']]>');
});

test('project changes scope lazy observations and a failed review remains actionable', async () => {
  const observations = ['one', 'two'].map(id => ({ id, appId: 'demo', title: id, createdAt: '2026-12-07T04:00:00Z' }));
  const requests: string[] = [];
  const { node, click, storage } = await dashboard([], {
    inbox: { apps: ['demo', 'other'] },
    handle({ pathname, search }, init) {
      if (!pathname.startsWith('/api/observations')) return;
      if (init?.method === 'POST') {
        requests.push(pathname + ' ' + JSON.parse(String(init.body)).decision);
        return requests.length === 3 ? reply({ ok: false, error: '刷新' }, 409) : reply({ ok: true });
      }
      requests.push(pathname + search);
      return reply({ ok: true, items: observations, item: { message: 'original observation' } });
    },
  });
  await click('proj-tab-demo');
  expect(storage.get('shipbox_inbox_app_v1')).toBe('demo');
  expect(requests).toEqual([]);
  await click('btn-observations');
  expect(node('confirm-one')).toBeUndefined();
  await click('inspect-one');
  await click('confirm-one');
  expect(node('inspect-one')).toBeDefined();
  await click('confirm-one');
  expect(node('inspect-one')).toBeUndefined();
  await click('inspect-two');
  await click('dismiss-two');
  expect(node('inspect-two')).toBeUndefined();
  expect(requests).toEqual([
    '/api/observations?app=demo', '/api/observations/one', '/api/observations/one/review confirm',
    '/api/observations/one/review confirm', '/api/observations/two', '/api/observations/two/review dismiss',
  ]);
});

test('errors follow the selected project, open the original text and leave the list only once closed', async () => {
  const requests: string[] = [];
  let refuse = true;
  const { node, click, text } = await dashboard([], {
    inbox: { apps: ['demo', 'other'] },
    handle({ pathname, search }, init) {
      if (!pathname.startsWith('/api/errors')) return;
      requests.push((init?.method ?? 'GET') + ' ' + pathname + search);
      if (init?.method === 'POST') return refuse ? reply({ ok: false, error: '断线' }, 503) : reply({ ok: true, resolved: 9 });
      if (pathname !== '/api/errors') return reply({ ok: true, item: { message: 'timeout for req_1', stack: 'at pay (a.js:1)', release: 'v2' } });
      return reply({ ok: true, partial: false, items: search ? [
        { fingerprint: 'aa', appId: 'demo', source: 'backend', title: 'timeout for …', routes: ['/pay', '/refund'], count: 9, lastSeenAt: '2026-12-07T04:00:00Z' },
      ] : [] });
    },
  });
  await click('btn-errors');
  expect(node('error-aa')).toBeUndefined();
  await click('proj-tab-demo');
  expect(text('error-aa')).toContain('9 次');
  expect(text('error-aa')).toContain('/pay 等 2 处');
  await click('inspect-aa');
  expect(text('error-aa')).toContain('timeout for req_1');
  await click('resolve-aa');
  expect(node('error-aa')).toBeDefined();
  refuse = false;
  await click('resolve-aa');
  expect(node('error-aa')).toBeUndefined();
  expect(requests).toEqual([
    'GET /api/errors', 'GET /api/errors?app=demo', 'GET /api/errors/aa', 'POST /api/errors/aa/resolve', 'POST /api/errors/aa/resolve',
  ]);
});

test('handback confirmation binds the order and runner, including after a refused handback', async () => {
  let blocked = true;
  const { node, click, menu, toast, posts } = await dashboard([
    order('manual', 'in_progress', { manualControl: true, acpSessionId: 'acp_1' }),
    order('review', 'ready_review', { manualControl: true, sessionRef: 'block:123', worktreePath: '/tmp/wt' }),
    order('new', 'needs_human'),
  ], {
    handle(_, init) {
      if (init?.method === 'POST') return blocked ? reply({ error: '请先关闭 Rex 接管窗口' }, 409) : reply({ ok: true, started: true });
    },
  });
  expect(node('act-cancel')).toBeUndefined();
  expect(menu('act-triage')).toBeUndefined();
  expect(menu('act-to-req')).toBeUndefined();
  await menu('act-acp')!.onClick();
  const stale = node('handback-confirm')!.props.onClick as () => Promise<void>;
  await click('wo-review');
  expect(node('handback-confirm')).toBeUndefined();
  await menu('act-orb')!.onClick();
  await stale();
  expect(node('handback-confirm')?.props.text).toContain('Amp Orb');
  await click('handback-cancel');
  expect(posts).toEqual([]);
  await menu('act-orb')!.onClick();
  await click('handback-confirm');
  expect(node('handback-confirm')).toBeUndefined();
  expect(toast()).toContain('请先关闭 Rex 接管窗口');
  blocked = false;
  await click('wo-manual');
  await stale();
  await menu('act-acp')!.onClick();
  expect(node('handback-confirm')?.props.text).toContain('ACP');
  await click('handback-confirm');
  await click('wo-new');
  await click('act-orb');
  expect(posts).toEqual([
    ['/api/work-orders/review/run-acp', { runner: 'amp-orb', handback: true }],
    ['/api/work-orders/manual/run-acp', { handback: true }],
    ['/api/work-orders/new/run-acp', { runner: 'amp-orb' }],
  ]);
});

test('list, detail, and history distinguish closures and show the actual proof version on reuse', async () => {
  const cases = [
    ['merged_only', '已合入未部署'], ['answered_no_code', '已回复，无需改代码'], ['cloud_resolved', '云端已结单'],
    ['manual_closed', '人工已结单'], [null, '已结单'], ['deployed', '已上线'],
  ] as const;
  const items = cases.map(([resolutionKind], i) => ({
    workOrderId: `wo_${i}`, title: `工单 ${i}`, status: 'shipped', resolutionKind, cloudStatus: 'resolved',
    kind: resolutionKind === 'manual_closed' ? 'requirement' : 'feedback',
    workerSummary: 'USER_SUMMARY: 操作说明。\n\n[已合入主分支并部署上线 · worktree 已清理]',
    metrics: { totalLeadSec: 15, roundCount: 1, reworkCount: 0, retryCount: 0, oneShot: false },
  }));
  const { text, click, node } = await dashboard(items, {
    health: { counts: { shipped: items.length } },
    handle({ pathname }) {
      const index = items.findIndex(it => pathname.endsWith('/' + it.workOrderId));
      if (index < 0) return;
      const item = items[index]!;
      const proofCommitSha = item.resolutionKind ? 'efa812340000' : null;
      return reply({
        workOrder: { ...item, proof: { outcome: 'passed', commitSha: proofCommitSha } },
        proofScreenshots: ['1440x900', '390x844'].map(label => ({ label, url: '/proof/' + label + '.png' })),
        rounds: [{
          round: 1, runId: 'run_1', ownerKind: 'manual', trigger: 'initial', triggerLabel: '首次反馈',
          outcome: 'shipped', outcomeLabel: '已上线', resolutionKind: item.resolutionKind,
          deliveries: [
            { candidateSha: 'ddd123450000', label: '已推送，部署未确认' },
            { candidateSha: 'acfe43210000', proofCommitSha, label: cases[index]![1] },
          ],
        }],
      });
    },
  });
  for (const [i, [kind, label]] of cases.entries()) {
    expect(text('wo-wo_' + i)).toContain(label);
    await click('wo-wo_' + i);
    for (const key of ['detail-head', 'delivery-conclusion', 'story-run-1']) expect(text(key)).toContain(label);
    expect(text('delivery-conclusion')).not.toContain('部署上线');
    expect(text('metric-rounds')).not.toContain('一次修好');
    expect(text('story-run-1')).toContain('已推送，部署未确认');
    expect(text('story-run-1')).toContain('候选 acfe4321');
    expect(text('story-run-1')).toContain('尝试交付 2 次');
    expect(text('tech-run-1')).toContain('人工');
    expect(text('proof-card')).toContain(kind ? '验图版本 efa81234' : '验图版本未记录');
    expect(text('proof-card')).not.toContain('acfe4321');
    expect(node('proof-shot-0')?.type).toBe('Column');
    expect(text('proof-shot-1')).toContain('390x844');
    await click('proof-open-1');
    expect(text('image-preview')).toContain('390x844');
    await click('image-close');
    if (kind) expect(text('story-run-1')).toContain('验图 efa81234');
    else expect(text('story-run-1')).not.toContain('已上线');
  }
});

test('one-shot rate uses deployed orders, lead time uses all closures', async () => {
  const overview = {
    totalCount: 10, shippedCount: 8, openCount: 1, droppedCount: 1, deployedCount: 2, mergedOnlyCount: 1, answeredCount: 3,
    medianLeadSec: 60, firstShipMedianSec: 60, p90LeadSec: 90, avgLeadSec: 70, oneShotCount: 1, oneShotRate: 0.5,
    totalCostCny: 8, avgCostCny: 1, reworkOrders: 1, totalRounds: 11, leadBuckets: [{ label: '≤5m', count: 8 }],
    recentDeployments: [
      { workOrderId: 'a', title: '更新一', workerCostCny: 2.004, triageCostCny: 0.15, proofCount: 2 },
      { workOrderId: 'b', title: '更新二', workerCostCny: 3.004, triageCostCny: 0.31, proofCount: 0 },
    ],
    highlights: [{ workOrderId: 'merged', title: '已合入的工单', status: 'shipped', resolutionKind: 'merged_only', roundCount: 1 }],
  };
  const { view, click, text, refresh } = await dashboard([], {
    health: { counts: { shipped: 8, dropped: 1 } }, inbox: { overview },
  });
  expect(texts(view().panel)).toContain('8 单样本');
  await click('btn-inbox');
  expect(texts(view().panel)).toContain('已结单 8 · 已上线 2 · 合入未部署 1 · 无需改代码 3');
  await click('btn-overview');
  expect(text('ov-hl-merged')).toContain('已合入未部署');
  expect(text('recent-deployments')).toContain('执行 ¥5.01 · 分诊 ¥0.46');
  expect(text('recent-deployments')).toContain('已记录 ¥5.47');
  expect(text('recent-a')).toContain('2 张验收图');
  expect(text('kpi-oneshot')).toContain('50%');
  expect(text('kpi-oneshot')).toContain('上线单中 1/2 无返工或重试');
  for (const deployedCount of [0, undefined]) {
    Object.assign(overview, { deployedCount, oneShotRate: 1, oneShotCount: 8 });
    await refresh();
    expect(text('kpi-oneshot')).toContain('暂无上线样本');
    expect(texts(view().panel).join(' ')).not.toContain('已上线 8');
  }
});

test('stale detail and quota warnings cannot promote deployment, receipts reflect the actual action', async () => {
  const items = [order('quota', 'in_progress', { acpSessionId: 'acp_1', worktreePath: '/tmp/wt' })];
  const counts = { inProgress: 1, readyReview: 0 };
  const { refresh, node, toast, click, notifications, menu, view } = await dashboard(items, {
    inputs: { notify: true }, health: { counts },
    handle({ pathname }) {
      if (pathname.endsWith('/quota') && counts.readyReview) return reply({}, 503);
      if (pathname.endsWith('/ship')) {
        return reply({ ok: true, workOrder: { ...items[1], status: 'shipped', resolutionKind: 'merged_only' } });
      }
    },
  });
  expect(texts(view().panel)).toContain('后台无头修复中');
  Object.assign(items[0]!, { status: 'ready_review', cloudProgressNote: '正在修复', workerSummary: 'Third-party quota reached for model.' });
  Object.assign(counts, { inProgress: 0, readyReview: 1 });
  await refresh();
  expect(texts(view().panel)).toContain('待重跑 · 额度不足');
  expect(node('act-acp')?.type).toBe('PrimaryButton');
  expect(node('act-deploy')?.type).toBe('Button');
  expect(node('live-progress')).toBeUndefined();
  expect(node('delivery-conclusion')).toBeUndefined();

  Object.assign(items[0]!, { workerSummary: 'Checking.\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n\ngit status:\n M file.ts' });
  await refresh();
  expect(texts(view().panel)).toContain('开发中断 · 模型服务返回 404');
  expect(node('act-deploy')).toBeUndefined();
  expect(node('act-rex')?.type).toBe('PrimaryButton');
  expect(node('act-acp')?.type).toBe('Button');

  Object.assign(items[0]!, {
    worktreePath: null,
    workerSummary: '⚠ This service has been disabled in this account for violation of Terms of Service.\n\nSubmit Appeal: https://antigravity.google.com/appeal\n\n[worktree 已自动清理]',
  });
  await refresh();
  expect(texts(view().panel)).toContain('待重跑 · 模型账号异常');
  expect(node('act-acp')?.type).toBe('PrimaryButton');

  Object.assign(items[0]!, { status: 'needs_human', workerSummary: null, workerError: 'ACP provider error: service disabled' });
  await refresh();
  expect(node('act-acp')?.type).toBe('PrimaryButton');

  items.push(order('clean', 'ready_review', {
    title: '筛选问题', worktreePath: '/tmp/demo', workerSummary: 'USER_SUMMARY: 筛选项已调整。\n\n[已合入主分支并部署上线]',
  }));
  counts.readyReview++;
  await refresh();
  expect(notifications).toContain('待验收 · demo\n筛选问题\n筛选项已调整。');
  await click('wo-clean');
  expect(node('act-deploy')?.type).toBe('PrimaryButton');
  expect(menu('act-ship')?.label).toBe('人工结单（不部署）');
  await click('act-deploy');
  expect(toast()).toBe('已合入未部署');
});

test('cancelling a running order updates progress across surfaces while preserving its costs', async () => {
  const progress = {
    workOrderId: 'live', phase: 'running', elapsedSec: 84, accountSlot: 3,
    model: 'gemini-3.1-pro', lastActivity: 'Running bun test',
  };
  const live = order('live', 'in_progress', {
    acpSessionId: 'acp_live', liveProgress: progress, triageCostCny: 1.12, workerCostCny: 41.05,
  });
  const rows = [live, order('queued', 'queued'), order('verify', 'verifying')];
  const { node, view, text, click, posts } = await dashboard(rows, {
    health: { counts: { inProgress: 2, queued: 1, totalOpen: 3 } },
    handle({ pathname }, init) {
      if (pathname.endsWith('/live')) return reply({ workOrder: live, liveProgress: live.status === 'in_progress' ? progress : null });
      if (pathname.endsWith('/activity')) return reply({
        ok: true, found: true, workOrderId: 'live', steps: [{ title: 'Patch UI', status: 'in_progress' }],
        subagents: [{ sessionId: 'sub-1', shortId: 'sub', steps: 6, turns: 3, active: true, durationSec: 42 }],
        stats: { turns: 8, activeSubagentCount: 1 },
      });
      if (pathname.endsWith('/cancel')) {
        expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
        Object.assign(live, { status: 'needs_human', liveProgress: null });
        return reply({ ok: true, cancelled: true, workOrder: { ...live, id: 'live' } });
      }
    },
  });
  expect(text('live-progress')).toContain('Running bun test');
  expect(text('wo-live')).toContain('1m 24s');
  expect(texts(view().notch.expanded)).toContain('1m 24s');
  expect(node('tl-sub-sub-1')).toBeDefined();
  expect(text('wo-live')).toContain('¥42.17');
  expect(text('metric-cost')).toContain('分诊 ¥1.12 + 执行 ¥41.05');
  for (const id of ['queued', 'verify', 'live']) {
    await click('wo-' + id);
    expect(node('act-cancel')?.props.label).toBe('中止运行');
  }
  await click('act-cancel');
  expect(posts.map(([path]) => path)).toEqual(['/api/work-orders/live/cancel']);
  expect(node('act-cancel')).toBeUndefined();
  expect(text('metric-cost')).toContain('¥42.17');
});

test('worker admission separates running slots from queued limits across surfaces', async () => {
  const queued = (id: string, reason: string) => ({ workOrderId: id, phase: 'queued', queueReason: reason });
  const items = [
    order('a1', 'queued', { liveProgress: { workOrderId: 'a1', phase: 'worktree' } }),
    order('b1', 'in_progress', { appId: 'other' }),
    order('a2', 'queued', { liveProgress: queued('a2', 'project_limit') }),
    order('b2', 'queued', { appId: 'other', liveProgress: queued('b2', 'global_limit') }),
  ];
  const counts = { inProgress: 2, queued: 2, totalOpen: 4 };
  const { click, node, text, view, refresh } = await dashboard(items, {
    inputs: { trayMode: 'summary' },
    health: { counts },
    inbox: { counts, apps: ['demo', 'other'], countsByApp: { demo: { inProgress: 1, queued: 1 } } },
    handle({ pathname }) {
      const row = items.find(it => pathname === '/api/work-orders/' + it.workOrderId);
      if (row) return reply({ workOrder: row, rounds: [{ outcome: 'queued', outcomeLabel: '排队中', runId: 'run-' + row.workOrderId }] });
    },
  });
  const notchRow = (id: string) => [...nodes(view().notch.expanded)].find(n => n.key === 'nt-' + id)!;
  expect(text('header')).toContain('2 执行中 · 2 排队');
  expect(view().tray.title).toBe('2修·2排');
  expect(text('wo-a1')).toContain('执行中');
  expect(text('wo-a2')).toContain('本项目并发已满');
  expect(text('wo-b2')).toContain('全局并发已满');
  expect([...nodes(notchRow('a1'))].some(n => n.type === 'Spinner')).toBeTrue();
  expect([...nodes(notchRow('a2'))].some(n => n.type === 'Spinner')).toBeFalse();
  await click('wo-a2');
  expect(text('detail-head')).toContain('排队中 · 本项目并发已满');
  expect(node('live-progress')?.props.background).toBe('surfaceHover');
  expect(text('reply-composer')).not.toContain('当前的对话');
  await click('proj-tab-demo');
  expect(text('header')).toContain('1 执行中 · 1 排队');
  Object.assign(items[2]!, { liveProgress: queued('a2', 'unknown_future_reason') });
  await refresh();
  expect(text('wo-a2')).toContain('排队中');
  expect(node('bk-tab-active')?.props.tooltip).toContain('进行中');
});

test('only unresolved healing sessions offer focus or dismissal, policy controls remain explicit', async () => {
  const activeSession = { blockId: 'block:abc', alive: true, workOrderIds: ['busy'] };
  let patch: unknown;
  const { click, node, posts, refresh, change } = await dashboard([
    order('busy', 'ready_review', { workerError: 'deploy exit 1' }),
    order('failed', 'needs_human', { workerError: 'unexpected error' }),
  ], {
    health: { draining: true, selfHeal: { enabled: false, recentIncidentCount: 2, activeSession } },
    handle({ pathname }, init) {
      if (init?.method === 'POST') return reply({ ok: true, outcome: 'spawned_new' });
      if (init?.method === 'PATCH') patch = JSON.parse(String(init.body));
      if (pathname === '/api/policy') return reply({
        ok: true, availableModels: ['foo'], availableSkills: [],
        resolved: {
          mode: 'acp-triage', triage: { model: '' }, dispatch: { maxConcurrentWorkers: 3, workerModelByTrack: { A: 'custom', B: '' } },
          selfHeal: { enabled: init?.method === 'PATCH' },
        },
      });
    },
  });
  expect(node('pill-draining')).toBeDefined();
  expect(node('wo-self-heal-banner')).toBeDefined();
  expect(node('btn-wo-heal-start')).toBeUndefined();
  await click('btn-self-heal-focus');
  await click('wo-failed');
  await click('btn-wo-heal-start');
  Object.assign(activeSession, { running: false, state: 'resolved', unresolvedWorkOrderIds: [] });
  await refresh();
  expect(node('btn-self-heal-focus')).toBeUndefined();
  expect(node('btn-self-heal-idle')).toBeUndefined();
  Object.assign(activeSession, { state: 'idle', unresolvedWorkOrderIds: ['failed'] });
  await refresh();
  const menu = node('btn-self-heal-idle')!.props.menu as MenuItem[];
  await menu.find(item => item.label?.includes('清除'))!.onClick();
  expect(posts.map(([path]) => path)).toEqual([
    '/api/self-heal/focus', '/api/work-orders/failed/self-heal', '/api/self-heal/dismiss',
  ]);
  await click('btn-policy');
  expect(node('pol-max-workers')?.props.value).toBe('3');
  expect(node('sw-self-heal-sw')?.props.value).toBe(false);
  expect(node('sw-append-rex-sw')?.props.value).toBe(false);
  change('sw-self-heal-sw', true);
  await click('save-policy');
  expect(patch).toEqual({ selfHeal: { enabled: true } });
  expect(node('pol-triage-model')?.props.label).toContain('沿用默认模型');
  expect(node('pol-worker-a')?.props.label).toContain('custom');
  expect(node('pol-worker-b')?.props.label).toContain('沿用默认模型');
  await click('pol-worker-a');
  await click('model-opt-default');
  await click('pol-worker-b');
  await click('model-opt-foo');
  change('sw-bugfix-sw', false);
  await click('save-policy');
  expect(patch).toEqual({ triage: { autoRunBugfix: false }, dispatch: { runnerProfiles: { claude: { workerModelByTrack: { A: '', B: 'foo' } } } } });
});

test('policy runner switch keeps each runner model profile separate', async () => {
  let patch: unknown;
  const { click, node, change } = await dashboard([order('busy', 'needs_human')], {
    handle({ pathname }, init) {
      if (init?.method === 'PATCH') patch = JSON.parse(String(init.body));
      if (pathname === '/api/policy') return reply({
        ok: true, availableModels: ['example/sample-model', 'foo'], availableSkills: [],
        resolved: {
          mode: 'acp-triage', triage: { engine: 'runner', model: 'example/sample-model' },
          dispatch: {
            runner: 'pi', maxConcurrentWorkers: 3, highRiskReviewModel: 'example/sample-model',
            workerModelByTrack: { A: 'example/sample-model', B: '', C: '' },
            runnerProfiles: {
              pi: {
                triageModel: 'example/sample-model',
                workerModelByTrack: { A: 'example/sample-model', B: '', C: '' },
                highRiskReviewModel: 'example/sample-model',
              },
              'agy-acp': {
                triageModel: 'gemini-example-low',
                workerModelByTrack: { A: 'gemini-example-medium', B: '', C: '' },
                highRiskReviewModel: '',
              },
            },
          },
          selfHeal: { enabled: false },
        },
      });
    },
  });
  await click('btn-policy');
  expect(node('pol-runner')?.props.value).toBe('pi');
  expect(node('pol-triage-model')?.props.label).toContain('example/');
  await click('pol-triage-model');
  change('model-picker-search', 'example/custom');
  await click('model-opt-custom');
  change('pol-runner', 'agy-acp');
  await click('save-policy');
  expect(patch).toEqual({
    triage: { engine: 'agy-acp' },
    dispatch: {
      runner: 'agy-acp',
      runnerProfiles: { pi: { triageModel: 'example/custom' } },
    },
  });
});

test('policy pricing editor overrides model rates through the daemon pricing API', async () => {
  let pricingPatch: unknown;
  const models = [{
    match: 'sample-model', label: 'Sample Model',
    inputUsdPer1m: 0.15, cacheReadUsdPer1m: 0.003, cacheWriteUsdPer1m: 0, outputUsdPer1m: 0.6,
  }];
  const { click, node, refresh } = await dashboard([order('busy', 'needs_human')], {
    handle({ pathname }, init) {
      if (pathname === '/api/pricing' && init?.method === 'PATCH') {
        pricingPatch = JSON.parse(String(init.body));
        return reply({ ok: true, pricing: { models, usdToCny: 6.67 } });
      }
      if (pathname === '/api/policy') return reply({
        ok: true, availableModels: [], availableSkills: [],
        resolved: {
          mode: 'acp-triage', triage: { engine: 'runner', model: '' },
          dispatch: { maxConcurrentWorkers: 3, workerModelByTrack: { A: '', B: '', C: '' } },
          selfHeal: { enabled: false },
        },
        pricing: { models, usdToCny: 6.67 },
      });
    },
  });
  await click('btn-policy');
  expect(node('pricing-rule-sample-model')).toBeDefined();
  expect(node('pol-pricing-match')?.props.value).toBe('sample-model');
  expect(node('pol-pricing-input')?.props.value).toBe(0.15);
  (node('pol-pricing-input')!.props.onChange as (v: number) => void)(0.3);
  (node('pol-pricing-cache-read')!.props.onChange as (v: number) => void)(0.006);
  (node('pol-pricing-output')!.props.onChange as (v: number) => void)(1.2);
  await click('btn-pricing-save');
  expect(pricingPatch).toEqual({
    models: [{
      match: 'sample-model', label: 'Sample Model',
      inputUsdPer1m: 0.3, cacheReadUsdPer1m: 0.006, cacheWriteUsdPer1m: 0, outputUsdPer1m: 1.2,
    }],
  });
  await refresh();
});

test('policy model catalog uses runner-scoped models, exposes tier/heal slots, supports custom IDs, refresh, and unpriced quick-fill/delete', async () => {
  let policyPatch: unknown;
  let refreshCount = 0;
  const models = [{
    match: 'gemini-example', label: 'Gemini 4 Neon',
    inputUsdPer1m: 3, cacheReadUsdPer1m: 0.3, outputUsdPer1m: 15,
  }, {
    match: 'claude-opus-5-5', label: 'Claude Opus 5.5',
    inputUsdPer1m: 4, cacheReadUsdPer1m: 0.4, cacheWriteUsdPer1m: 5, outputUsdPer1m: 20,
  }];
  const { click, node, change } = await dashboard([order('busy', 'needs_human')], {
    handle({ pathname, searchParams }, init) {
      if (pathname === '/api/policy' && init?.method === 'PATCH') {
        policyPatch = JSON.parse(String(init.body));
        return reply({ ok: true, resolved: { mode: 'acp-triage', triage: { engine: 'agy-acp', model: '' }, dispatch: { runner: 'agy-acp', maxConcurrentWorkers: 3, workerModelByTrack: { A: '', B: '', C: '' }, runnerProfiles: {} }, selfHeal: { enabled: false } } });
      }
      if (pathname === '/api/policy') {
        const isRefresh = searchParams.get('refresh') === '1';
        if (isRefresh) refreshCount += 1;
        return reply({
          ok: true,
          availableModels: ['gemini-2.5-flash', 'gemini-example-low', 'gemini-helium-medium', 'claude-sonnet-5-5-medium'],
          modelLabels: {
            'gemini-example-low': 'Gemini Neon (Low)',
            'gemini-helium-medium': 'Gemini Helium (Medium)',
            'claude-sonnet-5-5-medium': 'Claude Sonnet 5.5 (Medium)',
          },
          modelsByRunner: {
            'agy-acp': isRefresh
              ? ['gemini-example-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-xhigh', 'claude-sonnet-5-5-medium']
              : ['gemini-example-low', 'gemini-helium-medium', 'gemini-helium-high', 'claude-sonnet-5-5-medium'],
          },
          modelDiscovery: {
            agy: { source: 'live', count: isRefresh ? 4 : 3, refreshedAt: '2026-12-19T05:00:00Z', error: null },
          },
          availableSkills: [],
          resolved: {
            mode: 'acp-triage',
            triage: { engine: 'agy-acp', model: 'gemini-example-low' },
            dispatch: {
              runner: 'agy-acp',
              maxConcurrentWorkers: 4,
              economyWorkerModel: 'gemini-helium-medium',
              heavyWorkerModel: 'gemini-example-high',
              workerModelByTrack: { A: 'gemini-example-medium', B: 'gemini-example-medium', C: 'gemini-example-medium' },
              highRiskReviewModel: 'claude-sonnet-5-5-medium',
              runnerProfiles: {
                'agy-acp': {
                  triageModel: 'gemini-example-low',
                  economyWorkerModel: 'gemini-helium-medium',
                  heavyWorkerModel: 'gemini-example-high',
                  workerModelByTrack: { A: 'gemini-example-medium', B: 'gemini-example-medium', C: 'gemini-example-medium' },
                  highRiskReviewModel: 'claude-sonnet-5-5-medium',
                  selfHealModel: 'gemini-example-xhigh',
                },
              },
            },
            selfHeal: { enabled: true, model: 'gemini-example-xhigh' },
          },
          pricing: { models, usdToCny: 6.67 },
        });
      }
    },
  });

  await click('btn-policy');
  expect(node('pol-triage-model')?.props.label).toContain('Gemini Neon');
  expect(node('pol-economy-model')?.props.label).toContain('Gemini Helium');
  expect(node('pol-heavy-model')?.props.label).toContain('Gemini Neon');
  expect(node('pol-heavy-model-effort')?.props.value).toBe('high');
  expect(node('pol-self-heal-model')?.props.label).toContain('Gemini Neon');
  expect(node('pol-self-heal-model-effort')?.props.value).toBe('xhigh');

  // Searchable model picker groups effort variants, supports live filtering, and keeps zero-overflow rows.
  await click('pol-triage-model');
  expect(node('model-picker-search')).toBeDefined();
  expect(node('model-opt-gemini-2.5-flash')).toBeUndefined();
  expect(node('model-opt-gemini-helium')).toBeDefined();
  change('model-picker-search', 'helium');
  expect(node('model-opt-gemini-helium')).toBeDefined();
  expect(node('model-opt-gemini-example')).toBeUndefined();
  await click('model-opt-gemini-helium');
  expect(node('pol-triage-model')?.props.label).toContain('Gemini Helium');

  // Unpriced active models surface one-click quick-fill buttons and searchable rule list.
  expect(node('btn-pricing-fill-gemini-helium')).toBeDefined();
  expect(node('btn-pricing-fill-claude-sonnet-5-5')).toBeDefined();
  await click('btn-pricing-fill-gemini-helium');
  expect(node('pol-pricing-match')?.props.value).toBe('gemini-helium');
  expect(node('btn-pricing-fill-gemini-helium')).toBeUndefined();
  change('pol-pricing-search', 'gemini-helium');
  expect(node('pricing-rule-gemini-helium')).toBeDefined();
  expect(node('pricing-rule-claude-opus-5-5')).toBeUndefined();
  await click('btn-pricing-delete');
  expect(node('btn-pricing-fill-gemini-helium')).toBeDefined();

  // Effort selector switches variants directly while clearing economy tier sends explicit null.
  await click('pol-economy-model');
  await click('model-opt-default');
  await click('btn-refresh-models');
  expect(refreshCount).toBe(1);
  expect(node('pol-economy-model')?.props.label).toContain('按轨道默认');
  await click('pol-triage-model');
  await click('model-opt-gemini-helium');
  expect(node('pol-triage-model-effort')?.props.value).toBe('medium');
  change('pol-triage-model-effort', 'high');

  // Custom model IDs are entered directly via the picker search input.
  await click('pol-self-heal-model');
  change('model-picker-search', 'gemini-custom-xhigh');
  await click('model-opt-custom');

  await click('save-policy');
  expect(policyPatch).toEqual({
    dispatch: {
      runnerProfiles: {
        'agy-acp': {
          triageModel: 'gemini-helium-high',
          economyWorkerModel: null,
          selfHealModel: 'gemini-custom-xhigh',
        },
      },
    },
  });
});

test('policy editor preserves sibling runnerProfiles tracks, leaves heuristic triage intact, backfills schedules, and protects model/pricing edge cases', async () => {
  const { suggestPricingMatch } = await import('../../../integrations/metrix-bar/src/views-settings-pricing');
  const { buildModelFamilies } = await import('../../../integrations/metrix-bar/src/views-settings-models');
  const { policy } = await import('../../../integrations/metrix-bar/src/state');
  expect(suggestPricingMatch('dashscope/qwen-max')).toBe('qwen-max');
  expect(suggestPricingMatch('gemini-helium-high')).toBe('gemini-helium');
  policy.data = {
    modelsByRunner: { 'agy-acp': ['foo', 'foo-high', 'gemini-example-low', 'gemini-example-high'] },
    modelLabels: {},
    resolved: {} as NonNullable<typeof policy.data>['resolved'],
  };
  const families = buildModelFamilies('agy-acp', '');
  expect(families.map(f => f.key)).toEqual(['foo', 'gemini-example']);
  expect(families[0]!.variants.map(v => v.id)).toEqual(['foo', 'foo-high']);

  let policyPatch: unknown;
  let pricingPatch: unknown;
  const scheduledRule = {
    match: 'deepseek-chat',
    label: 'DeepSeek Chat',
    schedules: [{ inputUsdPer1m: 0.27, cacheReadUsdPer1m: 0.07, cacheWriteUsdPer1m: 0, outputUsdPer1m: 1.1 }],
  };
  const { click, node, change } = await dashboard([order('busy', 'needs_human')], {
    handle({ pathname }, init) {
      if (pathname === '/api/policy' && init?.method === 'PATCH') {
        policyPatch = JSON.parse(String(init.body));
        return reply({ ok: true, resolved: { mode: 'acp-triage', triage: { engine: 'heuristic', model: '' }, dispatch: { runner: 'pi', maxConcurrentWorkers: 2, workerModelByTrack: { A: '', B: '', C: '' }, runnerProfiles: {} }, selfHeal: { enabled: false } } });
      }
      if (pathname === '/api/pricing' && init?.method === 'PATCH') {
        pricingPatch = JSON.parse(String(init.body));
        return reply({ ok: true, pricing: { models: [{ match: 'deepseek-chat', label: 'DeepSeek Chat', inputUsdPer1m: 0.5, cacheReadUsdPer1m: 0.07, cacheWriteUsdPer1m: 0, outputUsdPer1m: 1.1 }], usdToCny: 6.67 } });
      }
      if (pathname === '/api/policy') {
        return reply({
          ok: true,
          availableModels: ['foo', 'foo-high', 'gemini-example-low', 'gemini-example-high', 'gemini-helium-high'],
          modelsByRunner: { 'agy-acp': ['foo', 'foo-high', 'gemini-example-low', 'gemini-example-high', 'gemini-helium-high'] },
          availableSkills: [],
          resolved: {
            mode: 'acp-triage',
            triage: { engine: 'heuristic', model: 'gemini-example-low' },
            dispatch: {
              runner: 'agy-acp',
              maxConcurrentWorkers: 2,
              economyWorkerModel: 'gemini-helium-high',
              workerModelByTrack: { A: 'gemini-example-low', B: 'gemini-example-high', C: '' },
              runnerProfiles: {
                'agy-acp': {
                  triageModel: 'gemini-example-low',
                  economyWorkerModel: 'gemini-helium-high',
                  workerModelByTrack: { A: 'gemini-example-low', B: 'gemini-example-high', C: '' },
                },
              },
            },
            selfHeal: { enabled: false },
          },
          pricing: { models: [scheduledRule], usdToCny: 6.67 },
        });
      }
    },
  });

  await click('btn-policy');
  await click('pol-triage-model');
  change('model-picker-search', 'gemini-example-high');
  (node('model-picker-search')!.props.onSubmit as () => void)();
  await click('pol-worker-a');
  await click('model-opt-gemini-helium-high');
  expect(node('pol-worker-b')?.props.label).toContain('gemini-example');
  expect(node('pol-worker-b-effort')?.props.value).toBe('high');
  expect(node('pol-economy-model')?.props.label).toContain('gemini-helium-high');
  change('pol-runner', 'pi');
  await click('save-policy');
  expect(policyPatch).toEqual({
    dispatch: {
      runner: 'pi',
      runnerProfiles: {
        'agy-acp': {
          triageModel: 'gemini-example-high',
          workerModelByTrack: { A: 'gemini-helium-high' },
        },
      },
    },
  });

  (node('pol-pricing-input')!.props.onChange as (v: number) => void)(0.5);
  await click('btn-pricing-save');
  expect(pricingPatch).toEqual({
    models: [{
      match: 'deepseek-chat',
      label: 'DeepSeek Chat',
      inputUsdPer1m: 0.5,
      cacheReadUsdPer1m: 0.07,
      cacheWriteUsdPer1m: 0,
      outputUsdPer1m: 1.1,
    }],
  });
});

test('the notch orders unmet requirements by priority, counts triage once, and clears on completion', async () => {
  const counts = { collected: 2, triaging: 0, totalOpen: 0 };
  const high = order('high', 'collected', { kind: 'requirement', priority: 'high', cloudStatus: 'in_progress', topic: '排班' });
  const low = order('low', 'collected', { kind: 'requirement', priority: 'low' });
  const items = [low, high];
  const { refresh, view, click, node } = await dashboard(items, {
    health: { counts },
    handle({ pathname, searchParams }) {
      const bucket = searchParams.get('bucket');
      if (bucket === 'active' || bucket === 'actionable') {
        return reply({ items: bucket === 'active' ? [] : items.filter(row => row.status === 'triaging'), counts });
      }
      if (bucket === 'requirements') return reply({ items: items.filter(row => row.status === 'collected'), counts });
      if (pathname.endsWith('/high')) return reply({ workOrder: high, primaryThread: { id: 'fb1', status: 'in_progress', messages: [] } });
    },
  });
  const notch = () => view().notch;
  expect(texts(notch().compact.trailing!)).toEqual(['2需']);
  const list = [...nodes(notch().expanded)].find(n => n.key === 'nt-list-req')!;
  expect(list.children.map(row => (row as Node).key)).toEqual(['nt-high', 'nt-low']);
  await click('wo-high');
  expect(node('act-req-resolve-reply')?.type).toBe('PrimaryButton');
  await click('act-req-resolve-reply');
  expect(node('reply-status')?.props.value).toBe('resolved');
  items.splice(0, 2, order('triage', 'triaging'));
  Object.assign(counts, { collected: 0, triaging: 1, totalOpen: 1 });
  await refresh();
  expect(view().tray.title).toBe('1');
  expect(texts(view().widget.small)).toContain('1');
  expect(texts(notch().compact.trailing!)).toEqual(['1修']);
  expect(texts(notch().expanded)).toContain('1 进行中');
  items.pop();
  Object.assign(counts, { triaging: 0, totalOpen: 0 });
  await refresh();
  expect(notch().compact.trailing).toBeNull();
  expect(notch().activity).toBeUndefined();
});

test('attachments and unsent drafts stay with their thread across selection, drop and back', async () => {
  const items = ['one', 'two', 'three'].map(id => order(id, 'needs_human'));
  const filename = 'f4c8d6de-1234-5678-9abc-def012345678.png';
  const message = {
    id: 'msg', role: 'reporter', body: `1. ${filename} · 105 KB`, createdAt: '2026-12-09T03:05:00Z',
    evidences: [
      { id: 'img', kind: 'file', assetId: 'upload', ext: 'png', originalName: filename, sizeBytes: 107520 },
      { id: 'pdf', kind: 'file', assetId: 'doc', ext: 'pdf', originalName: '需求说明.pdf', sizeBytes: 24576 },
    ],
  };
  const { node, click, text, draft, type, menu, env } = await dashboard(items, {
    handle({ pathname }) {
      if (pathname.endsWith('/one')) return reply({ workOrder: items[0], primaryThread: { id: 'fb1', messages: [message] } });
      if (pathname.endsWith('/two/status')) {
        items.splice(1, 1);
        return reply({ ok: true, workOrder: { id: 'two', status: 'dropped' } });
      }
    },
  });
  expect(text('story-msg')).not.toContain(filename);
  expect(text('story-msg')).toContain('需求说明.pdf · 24 KB');
  const image = () => [...nodes(node('story-msg')!)].find(n => n.type === 'Image')!;
  expect(image().props).toMatchObject({ src: 'http://127.0.0.1:4195/api/assets/upload', height: 170 });
  await click('chat-ev-msg-img');
  expect(node('image-preview')?.type).toBe('Modal');
  await click('image-close');
  expect(node('image-preview')).toBeUndefined();

  type('one', 'private');
  expect(draft('one')?.props.value).toBe('private');
  await click('wo-two');
  expect(node('story-msg')).toBeUndefined();
  expect(draft('two')?.props.value).toBe('');
  await click('wo-one');
  expect(draft('one')?.props.value).toBe('private');
  await click('wo-two');
  type('two', 'draft before drop');
  await menu('act-drop')!.onClick();
  expect(draft('three')?.props.value).toBe('');
  type('three', 'draft before back');
  Object.assign(env, { openMode: 'flyout', viewport: { width: 460, height: 620 } });
  await click('back-list');
  await click('wo-three');
  expect(draft('three')?.props.value).toBe('draft before back');
});

test('reply drafts bind to order and recipient across status flips, errors and in-flight edits', async () => {
  const a = order('a', 'in_progress');
  const b = order('b', 'needs_info');
  let attempt = 0;
  const keys: (string | null)[] = [];
  let releaseInFlight!: (res: Response) => void;
  const inFlight = new Promise<Response>(r => { releaseInFlight = r; });
  const { node, click, change, draft, type, refresh, posts } = await dashboard([a, b], {
    handle(_url, init) {
      if (init?.method !== 'POST') return;
      attempt++;
      keys.push(new Headers(init.headers).get('Idempotency-Key'));
      if (attempt === 1) return reply({ ok: false, error: 'try again' }, 500);
      if (attempt === 2) return inFlight;
      return reply({ ok: true });
    },
  });
  await click('bk-tab-all');
  await click('wo-a');
  type('a', 'AI draft');
  a.status = 'needs_info';
  await refresh();
  expect(node('compose-target')?.props.value).toBe('ai');
  change('compose-target', 'user');
  expect(draft('a')?.props.value).toBe('');
  change('reply-status', '');
  type('a', 'First user draft');
  expect(node('send-reply')?.props.text).toBe('回复用户');
  await click('send-reply');
  expect(draft('a')?.props.value).toBe('First user draft');

  const sending = click('send-reply');
  type('a', 'Edited while sending');
  await click('wo-b');
  type('b', 'Other order draft');
  releaseInFlight(reply({ ok: true }));
  await sending;
  await click('wo-a');
  expect(draft('a')?.props.value).toBe('Edited while sending');
  await click('send-reply');
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]!);
  expect(keys[2]).not.toBe(keys[0]!);
  change('compose-target', 'ai');
  expect(draft('a')?.props.value).toBe('AI draft');
  await click('send-reply');
  expect(draft('a')?.props.value).toBe('');
  expect(posts).toEqual([
    ['/api/work-orders/a/reply', { body: 'First user draft', quickReplies: [] }],
    ['/api/work-orders/a/reply', { body: 'First user draft', quickReplies: [] }],
    ['/api/work-orders/a/reply', { body: 'Edited while sending', quickReplies: [] }],
    ['/api/work-orders/a/notes', { body: 'AI draft' }],
  ]);
});

test('a user reply preserves closure while AI rework returns the order to active', async () => {
  const item = order('done', 'shipped', { kind: 'feedback' });
  const { node, click, change, type, posts, menu, toast, view } = await dashboard([item], {
    handle({ pathname, searchParams }, init) {
      if (init?.method === 'POST') {
        const dispatched = pathname.endsWith('/notes');
        if (dispatched) item.status = 'queued';
        return reply({ ok: true, dispatched, delivery: 'dispatched', workOrder: { ...item, id: 'done' } });
      }
      const shipped = item.status === 'shipped';
      if (pathname === '/api/health') return reply({ counts: shipped ? { shipped: 1 } : { queued: 1, totalOpen: 1 } });
      if (pathname === '/api/inbox') {
        const bucket = searchParams.get('bucket');
        const visible = bucket === 'all' || bucket === (shipped ? 'archived' : 'active');
        return reply({ items: visible ? [item] : [] });
      }
    },
  });
  expect(menu('act-triage')).toBeUndefined();
  expect(node('compose-target')?.props.value).toBe('ai');
  change('compose-target', 'user');
  expect(node('reply-status')?.props.value).toBe('');
  type('done', '收到');
  await click('send-reply');
  change('compose-target', 'ai');
  type('done', '补充删除按钮');
  await click('send-reply');
  expect(posts).toEqual([
    ['/api/work-orders/done/reply', { body: '收到', quickReplies: [] }],
    ['/api/work-orders/done/notes', { body: '补充删除按钮' }],
  ]);
  expect(toast()).toContain('返工');
  expect(texts(view().panel)).toContain('排队中');
  expect(menu('act-triage')).toBeUndefined();
});

test('coordinating parents stay visible across active surfaces without direct worker actions', async () => {
  const parent = order('parent', 'coordinating', {
    title: '拆分母单', splitPlan: { version: 1, items: [], appliedKey: 'k', appliedAt: '2026-12-18T12:00:00Z' },
  });
  const child = order('child', 'in_progress', { parentId: 'parent', title: '子单' });
  const items = [parent, child];
  const counts = { inProgress: 2, totalOpen: 2 };
  const { click, node, menu, text, view, refresh } = await dashboard(items, {
    health: { counts },
    inbox: { counts, apps: ['demo'] },
    handle({ pathname, searchParams }) {
      if (pathname === '/api/inbox') {
        const bucket = searchParams.get('bucket') || 'actionable';
        const statuses = bucket === 'active'
          ? new Set(['queued', 'in_progress', 'coordinating', 'verifying'])
          : bucket === 'actionable' ? new Set(['needs_human', 'ready_review', 'triaging']) : null;
        const filtered = statuses ? items.filter(it => statuses.has(it.status)) : items;
        return reply({ ok: true, items: filtered, apps: ['demo'], counts });
      }
      const row = items.find(it => pathname === '/api/work-orders/' + it.workOrderId);
      if (row) return reply({ workOrder: row, rounds: [] });
    },
  });
  const notchRow = (id: string) => [...nodes(view().notch.expanded)].find(n => n.key === 'nt-' + id);
  expect(notchRow('parent')).toBeDefined();
  expect(text('wo-parent')).toContain('协调中');
  await click('wo-parent');
  expect(node('act-acp')).toBeUndefined();
  expect(node('act-orb')).toBeUndefined();
  expect(node('act-rex')).toBeUndefined();
  expect(menu('act-to-req')).toBeUndefined();
  await click('bk-tab-all');
  await refresh();
  expect(notchRow('parent')).toBeDefined();
});

test('closed Rex takeover, timed-out merge conflicts, and pending splits avoid false-red badges and contradictory buttons', async () => {
  const rexClosed = order('rex_closed', 'needs_human', {
    manualControl: true, sessionRef: 'block:99', worktreePath: '/tmp/wt-rex',
    workerError: 'Rex 接管窗口已关闭，请恢复接管或确认交还自动开发。',
  });
  const rexClosedAcp = order('rex_closed_acp', 'needs_human', {
    manualControl: true, sessionRef: 'block:100', acpSessionId: 'acp_100', worktreePath: '/tmp/wt-rex-acp',
    workerError: 'Rex 接管窗口已关闭，请恢复接管或确认交还自动开发。',
  });
  const conflictTimeout = order('conflict_to', 'ready_review', {
    worktreePath: '/tmp/wt-conf',
    workerError: '合入 origin/main 存在文件冲突（a.ts），原会话解冲突失败：ACP request timed out after 300000ms',
  });
  const splitPending = order('split_wait', 'needs_human', {
    acpSessionId: 'acp_split', worktreePath: '/tmp/wt-split',
    splitPlan: { version: 1, items: [{ localKey: 'a', action: 'spawn_ticket', title: '子项 A', acceptance: '通过' }] },
  });
  const rexLive = order('rex_live', 'in_progress', {
    manualControl: true, sessionRef: 'block:live', worktreePath: '/tmp/wt-live',
  });

  const { click, node, menu, text } = await dashboard([rexClosed, rexClosedAcp, conflictTimeout, splitPending, rexLive]);
  const hasDangerText = (key: string) => [...nodes(node(key)!)].some(n => n.props.textColor === 'danger');

  // 1. Closed Rex takeover without ACP session: warning "接管已停", no red danger, no "切到 Rex", no visible deploy.
  expect(text('wo-rex_closed')).toContain('接管已停');
  expect(text('wo-rex_closed')).not.toContain('人工接管');
  expect(text('wo-rex_closed')).not.toContain('执行异常');
  expect(hasDangerText('wo-rex_closed')).toBeFalse();
  await click('wo-rex_closed');
  expect(text('detail-head')).toContain('接管已停 · 待恢复或交还');
  expect(text('wo-alerts')).toContain('Rex 接管窗口已关闭，可重新打开接管或交还自动开发');
  expect(node('act-deploy')).toBeUndefined();
  expect(menu('act-deploy')).toBeDefined();
  expect(node('act-rex')?.type).toBe('PrimaryButton');
  expect(node('act-rex')?.props.text).toBe('重新接管');

  // 2. Closed Rex takeover with ACP session: offers "在 Rex 恢复" instead of "切到 Rex".
  await click('wo-rex_closed_acp');
  expect(node('act-deploy')).toBeUndefined();
  expect(node('act-rex')?.props.text).toBe('在 Rex 恢复');

  // 3. Merge conflict that timed out: single calm warning "合并冲突" (no double-badge red "合并冲突 · 超时").
  expect(text('wo-conflict_to')).toContain('合并冲突');
  expect(text('wo-conflict_to')).not.toContain('超时');
  expect(hasDangerText('wo-conflict_to')).toBeFalse();
  await click('wo-conflict_to');
  expect(text('wo-alerts')).toContain('timed out after 300000ms');

  // 4. Pending split proposal on needs_human with worktree: deploy stays in overflow, never a visible header button.
  await click('wo-split_wait');
  expect(node('act-deploy')).toBeUndefined();
  expect(menu('act-deploy')).toBeDefined();
  expect(node('act-rex')?.type).toBe('PrimaryButton');

  // 5. Active in_progress manual takeover still shows "切到 Rex" and visible deploy button.
  await click('wo-rex_live');
  expect(node('act-rex')?.props.text).toBe('切到 Rex');
  expect(node('act-deploy')?.type).toBe('Button');
});

test('requirement follow-up switches to focus when live, hides duplicate launch when already in progress, and syncs live context menus', async () => {
  const reqOpen = order('req_open', 'collected', { kind: 'requirement', cloudStatus: 'open' });
  const reqLive = order('req_live', 'collected', { kind: 'requirement', cloudStatus: 'in_progress', sessionRef: 'block:req_live' });
  const reqExt = order('req_ext', 'collected', { kind: 'requirement', cloudStatus: 'in_progress' });
  const fbLive = order('fb_live', 'in_progress', { manualControl: true, sessionRef: 'block:fb_live' });
  const items = [reqOpen, reqLive, reqExt, fbLive];

  const { click, node, menu, text, toast, posts } = await dashboard(items, {
    health: { counts: { collected: 3, inProgress: 1, totalOpen: 1 } },
    inbox: { counts: { collected: 3, inProgress: 1, totalOpen: 1 } },
    handle({ pathname }, init) {
      if (pathname === '/api/requirements/analyze-rex' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}'));
        if (body.workOrderId === 'req_live') return reply({ ok: true, outcome: 'woke_existing', briefPath: null, blockId: 'block:req_live' });
        if (body.workOrderId === 'req_open') {
          Object.assign(reqOpen, { sessionRef: 'block:req_open', cloudStatus: 'in_progress' });
          return reply({ ok: true, outcome: 'spawned_new', blockId: 'block:req_open', workOrder: { ...reqOpen, id: 'req_open' } });
        }
        return reply({ ok: true, outcome: 'spawned_new', blockId: 'block:req_ext_new' });
      }
      const row = items.find(it => pathname === '/api/work-orders/' + it.workOrderId);
      if (row) return reply({ ok: true, workOrder: { ...row, id: row.workOrderId } });
    },
  });

  // 1. Untouched requirement shows "在 Rex 跟进" -> opens Rex and refreshes state into "切到 Rex".
  await click('wo-req_open');
  expect(node('act-req-rex')?.type).toBe('PrimaryButton');
  expect(node('act-req-rex')?.props.text).toBe('在 Rex 跟进');
  await click('act-req-rex');
  expect(toast()).toBe('已在 Rex 打开需求跟进对话');
  expect(node('act-req-rex')?.props.text).toBe('切到 Rex');
  expect(text('wo-req_open')).toContain('Rex 跟进');

  // 2. Bound live Rex requirement shows "Rex 跟进" badge and "切到 Rex" in header and row context menu.
  expect(text('wo-req_live')).toContain('Rex 跟进');
  const reqLiveMenu = node('wo-req_live')!.props.contextMenu as Array<{ label?: string }>;
  expect(reqLiveMenu[0]?.label).toBe('切到 Rex');
  await click('wo-req_live');
  expect(node('act-req-rex')?.props.text).toBe('切到 Rex');
  await click('act-req-rex');
  expect(toast()).toBe('已切到当前 Rex 跟进窗口');

  // 3. Unbound cloud in_progress requirement hides top-level "在 Rex 跟进" and puts "在 Rex 新开跟进" in overflow.
  const reqExtMenu = node('wo-req_ext')!.props.contextMenu as Array<{ label?: string }>;
  expect(reqExtMenu[0]?.label).toBe('回复并结单');
  expect(reqExtMenu.some(i => i.label === '在 Rex 新开跟进')).toBeTrue();
  await click('wo-req_ext');
  expect(node('act-req-rex')).toBeUndefined();
  expect(node('act-req-resolve-reply')?.type).toBe('PrimaryButton');
  expect(menu('act-req-rex')?.label).toBe('在 Rex 新开跟进');
  await menu('act-req-rex')!.onClick();

  // 4. Non-requirement live Rex row context menu shows "切到 Rex" instead of "在 Rex 接管".
  const fbLiveMenu = node('wo-fb_live')!.props.contextMenu as Array<{ label?: string }>;
  expect(fbLiveMenu[0]?.label).toBe('切到 Rex');

  expect(posts).toEqual([
    ['/api/requirements/analyze-rex', { appId: 'demo', workOrderId: 'req_open' }],
    ['/api/requirements/analyze-rex', { appId: 'demo', workOrderId: 'req_live' }],
    ['/api/requirements/analyze-rex', { appId: 'demo', workOrderId: 'req_ext', forceNew: true }],
  ]);
});

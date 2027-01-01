import { expect, test } from 'bun:test';
import { CANCELLED_ERROR_TEXT, type InboxItem, type PipelineFault, type WorkOrderActivityTimeline } from '@shipbox/daemon/client';
import { formatErrorTitle, isActionableLead, toDetail, toFault, toLeads, toLive, toOrder, type OrderResponse } from '../src/adapt';
import { answersOf, groupFor } from '../src/answers';

const item = (more: Partial<InboxItem>) => ({
  workOrderId: 'wo', title: 't', appId: 'app', status: 'needs_human', stage: 'triage', contributors: [], relatedIds: [], availableActions: [], metrics: {},
  updatedAt: '2026-01-01T00:00:00.000Z', triageReason: null, triageRoute: null, review: null, ...more,
}) as unknown as InboxItem;

test('an order that waits says whether a switch or a person holds it', () => {
  const gate = (more: Partial<InboxItem>) => toOrder(item(more)).gate;
  expect(gate({ triageRoute: 'needs_human', triageReason: 'Notify-only mode (no autonomous dispatch)' })).toBe('judge');
  expect(gate({ triageRoute: 'auto_acp', triageReason: 'small and clear' })).toBe('fix');
  // Opening the switch for automatic work would not start this one.
  expect(gate({ triageRoute: 'needs_human', triageReason: 'two rules disagree' })).toBe('owner');
  expect(toOrder(item({ triageRoute: 'reply_user', triageReason: '需补充' }))).toMatchObject({ state: 'you', gate: 'owner', question: '需补充' });
  expect(toOrder(item({ triageRoute: 'needs_human', triageReason: '[关联反馈] 我这边还是不行' }))).toMatchObject({ state: 'you', gate: 'owner', question: '我这边还是不行' });
});

test('an order that Shipbox checks by itself does not wait for a person', () => {
  const waiting = { triageRoute: 'needs_human', triageReason: 'two rules disagree' } as const;
  const next = (state: 'scheduled' | 'checking' | 'stopped', action: 'check' | 'start' | null, cause: 'unchecked' | 'provider' = 'unchecked') =>
    toOrder(item({ ...waiting, recovery: { state, action, cause, attempt: 0, nextAt: null } }));
  for (const [state, action] of [['scheduled', 'check'], ['checking', 'check'], ['scheduled', 'start']] as const) {
    const order = next(state, action);
    expect([order.state, order.gate, order.trouble]).toEqual(['ai', undefined, false]);
  }
  expect(next('scheduled', 'check', 'provider')).toMatchObject({ state: 'ai', now: '模型服务异常，稍后重新核实' });
  // A message that the last run did not read starts the next one within seconds.
  expect(toOrder(item({ triageRoute: 'auto_acp', recovery: { state: 'scheduled', action: 'resume', cause: 'new_note', attempt: 1, nextAt: null } })).state).toBe('ai');
  expect(next('stopped', null)).toMatchObject({ state: 'you', gate: 'owner', question: 'two rules disagree' });
});

test('an order that Shipbox did not check says why, not that a switch is off', () => {
  const stopped = (reason: 'daily' | 'stale', more: Partial<InboxItem> = {}) => toOrder(item({
    triageRoute: 'auto_acp', availableActions: ['run'], recovery: { state: 'stopped', cause: 'unchecked', action: null, attempt: 0, nextAt: null, reason }, ...more,
  }));
  expect(stopped('daily')).toMatchObject({ state: 'you', now: '自动处理已达每日上限，额度恢复后继续' });
  expect(answersOf(stopped('daily')).map(a => a.name)).toEqual(['开始处理', '调整费用上限']);
  // The switch is on already.
  expect(answersOf(stopped('stale')).map(a => a.name)).toEqual(['开始处理']);
  // The question can be answered right away.
  expect(stopped('daily', { triageRoute: 'needs_human', triageReason: 'two rules disagree' })).toMatchObject({ gate: 'owner', question: 'two rules disagree' });
});

test('a proposed split waits for a person unless Shipbox applies it by itself', () => {
  const splitPlan: InboxItem['splitPlan'] = { version: 1, items: [{ localKey: 'a', action: 'spawn_ticket', title: 'A' }] };
  const parked = { triageRoute: 'auto_acp', splitPlan } as const;
  expect(toOrder(item(parked))).toMatchObject({ state: 'you', gate: 'owner' });
  const applying = toOrder(item({ ...parked, recovery: { state: 'scheduled', action: 'split', cause: 'split_plan', attempt: 0, nextAt: null } }));
  expect([applying.state, applying.gate]).toEqual(['ai', undefined]);
  expect(toOrder(item({ ...parked, splitPlan: { ...splitPlan, appliedKey: 'k' } }))).toMatchObject({ state: 'you', gate: 'fix' });
});

test('an idea waits for nobody, and says what the AI still wants to know', () => {
  const idea = (triageReason: string | null) => toOrder(item({ status: 'collected', kind: 'requirement', triageReason }));
  expect(idea('Triage disabled; parked for human review')).toMatchObject({ idea: true, state: 'done', now: '暂无讨论' });
  expect(idea('Export several months at once')).toMatchObject({ idea: true, state: 'done', now: 'Export several months at once' });
  expect(idea('Export by month.\n待决策点：\n1. Which months?').now).toBe('1. Which months?');
  // Starting it makes it an order again, and it keeps saying where it came from.
  expect(toOrder(item({ status: 'queued', kind: 'requirement' }))).toMatchObject({ idea: false, state: 'ai', source: '想法' });
});

test('the same question waits for the customer who asked, or for you when the order is yours', () => {
  const question = '请确认以下两点：\n- 是否包含停用账号\n- 是否导出历史数据';
  const asked = { status: 'needs_info', pendingQuestion: { body: question, quickReplies: ['包含', '不包含'] } } as const;
  expect(toOrder(item({ ...asked, contributors: ['林敏'] }))).toMatchObject({ state: 'customer', person: '林敏', question, quickReplies: ['包含', '不包含'] });
  expect(toOrder(item({ ...asked, contributors: ['负责人'] }))).toMatchObject({ state: 'you', person: undefined, question });
  expect(toOrder(item({ ...asked, appId: 'shipbox-console', contributors: ['money'] }))).toMatchObject({ state: 'you', person: undefined });
});

test('a failure needs you only when Shipbox stopped trying, and an order you stopped did not fail', () => {
  const failed = item({ workOrderId: 'wo_f', stage: 'work', issue: { code: 'quota', message: 'limit' } } as Partial<InboxItem>);
  const fault = (state: PipelineFault['state']) => toFault({
    id: 'f', cause: 'quota', message: 'limit', appId: 'app', state, nextAt: null, since: '2026-01-01T00:00:00.000Z', orders: [{ id: 'wo_f', appId: 'app', title: 't', blocked: null }],
  }, new Map([['wo_f', failed]]));
  expect(toOrder(failed, fault('waiting'))).toMatchObject({ state: 'ai', trouble: false, fault: 'f' });
  expect(answersOf(toOrder(failed, fault('waiting')), fault('waiting'))[0]?.name).toBe('立即重试');
  expect(toOrder(failed, fault('stopped'))).toMatchObject({ state: 'you', trouble: true, fault: 'f' });
  const cancelled = item({ workOrderId: 'wo_f', issue: { code: 'interrupted', message: CANCELLED_ERROR_TEXT } } as Partial<InboxItem>);
  expect(toOrder(cancelled, fault('stopped'))).toMatchObject({ state: 'you', trouble: false, fault: undefined });
});

const previewUrl = 'https://github.com/example/project/tree/0123456789abcdef0123456789abcdef01234567#readme';
const documentPreview = { kind: 'preview', url: previewUrl } satisfies InboxItem['review'];
const readyReview = (review: InboxItem['review'], more: Partial<InboxItem> = {}) => toOrder(item({ status: 'ready_review', stage: 'work', review, ...more }));

test('ready review cards distinguish a document preview from a pushed change awaiting verification', () => {
  const preview = readyReview(documentPreview);
  expect(preview).toMatchObject({ now: '预览已就绪', readyToShip: false });
  expect(answersOf(preview)).toEqual([{ name: '查看文档', href: previewUrl, main: true }]);

  const verify = readyReview({ kind: 'verify' }, { availableActions: ['ship'], stage: 'deploy',
    recovery: { state: 'scheduled', action: 'check', cause: 'deploy_unknown', attempt: 0, nextAt: null } });
  expect(verify).toMatchObject({ state: 'ai', now: '改动已推送，待核实上线', readyToShip: false });
  expect(readyReview({ kind: 'verify' })).toMatchObject({ state: 'you', now: '尚未确认改动已上线' });
  expect(answersOf(verify)).toEqual([]);
});

test('ready review offers shipping only for eligible delivery and settings only when auto-ship is off', () => {
  const canShip = { availableActions: ['ship'] } satisfies Partial<InboxItem>;
  const noLink = readyReview({ kind: 'preview', url: null });
  const local = readyReview({ kind: 'local' }, canShip);
  const blocked = readyReview(null, { availableActions: ['run'] });
  expect(noLink.now).toBe('预览链接不可用');
  expect(local.now).toBe('改动仅保存在本机');
  expect(blocked.now).toBe('开发完成，暂无法上线');
  for (const order of [noLink, local, blocked]) {
    expect(order.readyToShip).toBe(false);
    expect(answersOf(order)).toEqual([]);
  }

  const automatic = readyReview({ kind: 'automatic' }, canShip);
  expect(automatic).toMatchObject({ now: '开发完成，自动上线已开启', readyToShip: true });
  expect(answersOf(automatic).map(a => a.name)).toEqual(['上线']);
  expect(answersOf(readyReview(null, canShip)).map(a => a.name)).toEqual(['上线', '自动上线设置']);
});

test('manual handling, active work and delivery issues still take priority over ready review', () => {
  const manual = readyReview(documentPreview, { manualControl: true, availableActions: ['handback', 'ship'] });
  expect(answersOf(manual).map(a => a.name)).toEqual(['交还 AI']);
  const active = readyReview(documentPreview, { startsAfterRestart: true, availableActions: ['ship'] });
  expect(active.state).toBe('ai');
  expect(answersOf(active)).toEqual([]);
  const pending = readyReview({ kind: 'verify' }, { stage: 'deploy', availableActions: ['ship'], issue: { code: 'deploy_unknown', message: '', deliveryAction: 'verify' } });
  expect(answersOf(pending)).toEqual([{ act: 'ship', name: '核实上线', main: true }]);
  expect(pending.readyToShip).toBe(false);
});

test('delivery recovery uses the recorded operation even when a fault offers a group retry', () => {
  const failure = (deliveryAction: 'verify' | 'retry' | 'batch', more: Partial<InboxItem> = {}) => item({
    status: 'ready_review', stage: 'deploy', issue: { code: 'deploy_unknown', message: 'same error', deliveryAction }, availableActions: ['run', 'ship'], ...more,
  });
  const fault = (state: PipelineFault['state']) => toFault({
    id: 'f', cause: 'deploy_unknown', message: '', appId: 'app', state, nextAt: null, since: '', orders: [{ id: 'wo', appId: 'app', title: 't', blocked: null }],
  }, new Map());
  for (const f of [undefined, fault('stopped')]) {
    const actions = (i: InboxItem) => answersOf(toOrder(i, f), f);
    expect(groupFor(toOrder(failure('verify'), f), f)).toBeUndefined();
    expect(actions(failure('verify'))).toEqual([{ act: 'ship', name: '核实上线', main: true }]);
    expect(actions(failure('retry'))).toEqual([{ act: 'ship', name: '重试上线', main: true }]);
    expect(actions(failure('batch'))).toEqual([]);
    expect(toOrder(failure('batch'), f)).toMatchObject({ readyToShip: true });
    expect(toOrder(failure('batch'), f).now).toContain('原来的工单一起上线');
    expect(actions(failure('verify', { availableActions: ['run'] }))).toEqual([]);
    expect(answersOf(toOrder(failure('verify', { issue: { code: 'deploy_unknown', message: 'interrupted' } })))).toEqual([]);
    expect(actions(failure('verify', { recovery: { state: 'scheduled', cause: 'deploy_unknown', action: 'ship', attempt: 1, nextAt: null } }))).toEqual([]);
  }
  const waiting = fault('waiting');
  expect(answersOf(toOrder(failure('retry'), waiting), waiting)).toEqual([]);
});

test('only a development retry restarts development', () => {
  const failed = item({ status: 'needs_human', stage: 'work', issue: { code: 'failed', message: 'error' }, availableActions: ['run', 'ship'] });
  expect(toOrder(failed).now).toBe('开发失败');
  expect(answersOf(toOrder(failed))).toEqual([{ act: 'run', name: '重新开发', main: true }]);
  const stopped = toFault({ id: 'f', cause: 'failed', message: '', appId: 'app', state: 'stopped', nextAt: null, since: '',
    orders: [{ id: failed.workOrderId, appId: 'app', title: 't', blocked: null }] }, new Map([[failed.workOrderId, failed]]));
  expect(answersOf(toOrder(failed, stopped), stopped)[0]).toEqual({ act: 'run', name: '重新开发', main: true });
  expect(answersOf(toOrder({ ...failed, stage: 'triage' }))).toEqual([{ act: 'run', name: '重试', main: true }]);
});

test('the story keeps the customer, you, the AI and private notes apart', () => {
  const thread = {
    createdAt: '2026-01-01T00:00:00Z', message: '', author: '提交人',
    messages: [
      { id: 'm0', role: 'reporter', author: '负责人', body: '新建内容', createdAt: '2025-12-31T23:59:00Z' },
      { id: 'm1', role: 'reporter', author: 'money（Agent 代记）', body: '原始反馈', createdAt: '2026-01-01T00:00:00Z' },
      { id: 'm2', role: 'agent', author: '负责人', body: '回复提交人', createdAt: '2026-01-01T00:01:00Z' },
      { id: 'm3', role: 'agent', author: 'shipboxd', body: '自动回复', createdAt: '2026-01-01T00:02:00Z' },
    ],
  };
  const detail = toDetail({
    workOrder: item({}), actions: [], metrics: {}, linkedThreads: [], splitChildren: [], screenshotUrls: [], rounds: [], primaryThread: thread,
    notes: [{ id: 1, workOrderId: 'wo', body: '补充说明', createdAt: '2026-01-01T00:03:00Z', deliveredAt: null, delivery: null }],
  } as unknown as OrderResponse);
  expect(detail.story.map((e) => e.kind === 'say' ? [e.from, e.channel, e.name] : [e.kind])).toEqual([
    ['owner', 'thread', '你'], ['reporter', 'thread', 'money（Agent 代记）'], ['owner', 'thread', '你'], ['ai', 'thread', 'AI'], ['owner', 'private', '你'],
  ]);
});

test('a missing cost stays unknown, a recorded zero stays zero, and credits are not added to the estimate', () => {
  expect(toOrder(item({ triageCostCny: null, workerCostCny: null })).cost).toBeUndefined();
  expect(toOrder(item({ triageCostCny: null, workerCostCny: 0 })).cost).toBe(0);
  const round = (more: object) => ({ trigger: 'initial', outcome: 'failed', dispatchedAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:01:00Z', ...more });
  const detail = toDetail({
    workOrder: item({ workerCostCny: 3 }), actions: [], metrics: {}, notes: [], primaryThread: null, linkedThreads: [], splitChildren: [], screenshotUrls: [],
    rounds: [
      round({ ownerKind: 'sidecar', costCny: 3, billedUsd: 1.25 }), round({ ownerKind: 'rex', costCny: null }),
      round({ ownerKind: 'manual', costCny: null }), round({ ownerKind: 'sidecar', costCny: null, endedAt: null }),
    ],
  } as unknown as OrderResponse);
  expect(detail).toMatchObject({ unknownCosts: 1, billed: 1.25 });
});

test('stopped faults show the concrete stop reason instead of claiming auto-recover is off', () => {
  const editedItem = item({
    workOrderId: 'wo_ed', appId: 'shipbox-console', stage: 'work',
    issue: { code: 'daemon_restarted', message: 'Interrupted by previous daemon shutdown; ready to retry' },
    recovery: { state: 'stopped', cause: 'daemon_restarted', action: null, attempt: 0, nextAt: null, reason: 'edited' },
  });
  const editedFault: PipelineFault = {
    id: 'f_ed', cause: 'daemon_restarted', message: 'Interrupted by previous daemon shutdown; ready to retry',
    appId: 'shipbox-console', state: 'stopped', nextAt: null, since: '2026-01-01T00:00:00.000Z',
    orders: [{ id: 'wo_ed', appId: 'shipbox-console', title: 't', blocked: { code: 'edited', message: '停下以后有人改过这张单的代码，请单独处理。' } }],
  };
  expect(toFault(editedFault, new Map([['wo_ed', editedItem]]))).toMatchObject({ state: 'stopped', text: '停止后代码有改动，未自动恢复' });

  const unboundItem = item({ workOrderId: 'wo_ub', appId: 'ghost', stage: 'work', issue: { code: 'failed', message: 'boom' } });
  const unboundFault: PipelineFault = {
    id: 'f_ub', cause: 'failed', message: 'boom', appId: 'ghost', state: 'stopped', nextAt: null, since: '2026-01-01T00:00:00.000Z',
    orders: [{ id: 'wo_ub', appId: 'ghost', title: 't', blocked: { code: 'no_repository', message: '这个项目还没有绑定代码仓库。' } }],
  };
  expect(toFault(unboundFault, new Map([['wo_ub', unboundItem]]))).toMatchObject({ state: 'stopped', text: '未绑定代码仓库' });
});

test('auto-collected error titles are summarized for lists while keeping the raw error for details', () => {
  expect(formatErrorTitle('GET /api/models failed with HTTP 500')).toBe('接口报错 500 · /api/models');
  expect(formatErrorTitle('POST /v1beta/models/gemini-2.5-flash:generateContent failed with HTTP 502')).toBe('接口报错 502 · /v1beta/models/gemini-2.5-flash:generateContent');
  expect(formatErrorTitle('GET /api/v2/studio/mini - apps?tab=all failed with HTTP 503')).toBe('接口报错 503 · /api/v2/studio/mini-apps');
  expect(formatErrorTitle('GET /api/models failed with HTTP …')).toBe('接口报错 · /api/models');
  expect(formatErrorTitle('Failed to fetch module: /assets/Cart-….js')).toBe('页面资源加载失败');
  expect(formatErrorTitle('TypeError: Failed to fetch')).toBe('网络请求失败');
  expect(formatErrorTitle("TypeError: Cannot read properties of undefined (reading 'id')")).toBe('页面脚本报错 · TypeError');
  expect(formatErrorTitle('Unhandled promise rejection')).toBe('页面未处理报错');
  expect(formatErrorTitle('gpt-image-… …: upstream timeout')).toBe('gpt-image · upstream timeout');
  expect(formatErrorTitle('请稍后重试')).toBe('请稍后重试');

  const raw = 'GET /api/models failed with HTTP 500';
  const errOrder = toOrder(item({ source: 'error', title: raw }));
  expect(errOrder).toMatchObject({ source: '报错', title: '接口报错 500 · /api/models', rawTitle: raw });

  // User feedback keeps its original title untouched.
  const fbOrder = toOrder(item({ source: 'widget', title: raw }));
  expect(fbOrder).toMatchObject({ source: '反馈', title: raw });
  expect(fbOrder.rawTitle).toBeUndefined();

  const leads = toLeads([], [{
    id: 'fam1', fingerprint: 'fp1', appId: 'app', source: 'frontend', title: raw,
    routes: ['/'], count: 4, firstSeenAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:01:00Z',
  }]);
  expect(leads[0]).toMatchObject({ kind: '报错', title: '接口报错 500 · /api/models', rawTitle: raw });

  const deskLeads = toLeads([], [], [
    {
      id: 'inc1', appId: 'canvas', lane: 'fix', title: '生图接口参数不兼容', cause: '模型不支持 input_fidelity',
      recommendation: '移除该参数', priority: 5, ongoing: true, aiOrganized: true, count: 39, count15m: 6,
      uniqueSessions15m: 3, firstSeenAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:10:00Z', lastRelease: 'v2',
      routes: ['/api/generate'], primaryFingerprint: 'fp_bug', familyIds: ['fam_bug'],
      linkedWorkOrderId: null, linkedWorkOrderTitle: null,
      members: [{ id: 'fam_bug', fingerprint: 'fp_bug', source: 'backend', title: raw, routes: ['/api/generate'], count: 39, count15m: 6, uniqueSessions15m: 3, lastRelease: 'v2', firstSeenAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:10:00Z' }],
    },
    {
      id: 'inc2', appId: 'atlas', lane: 'upstream', title: '上游推理 502 波动', cause: '第三方服务闪断',
      recommendation: '暂不改代码', priority: 30, ongoing: false, aiOrganized: true, count: 12, count15m: 0,
      uniqueSessions15m: 0, firstSeenAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:02:00Z', lastRelease: 'v1',
      routes: ['/api/health', '/api/inference'], primaryFingerprint: 'fp_up', familyIds: ['fam_u1', 'fam_u2'],
      linkedWorkOrderId: null, linkedWorkOrderTitle: null,
      members: [],
    },
    {
      id: 'inc3', appId: 'atlas', lane: 'noise', title: '单次前端断网', cause: '网络抖动',
      recommendation: '已收纳', priority: 90, ongoing: false, aiOrganized: true, count: 1, count15m: 0,
      uniqueSessions15m: 0, firstSeenAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:01:00Z', lastRelease: 'v1',
      routes: ['/'], primaryFingerprint: 'fp_noise', familyIds: ['fam_n'],
      linkedWorkOrderId: null, linkedWorkOrderTitle: null,
      members: [],
    },
  ]);
  expect(deskLeads.filter(isActionableLead).map(l => l.id)).toEqual(['fp_bug']);
});

test('a running order counts from the start of this run, any other from its last change', () => {
  const times = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:10:00.000Z' };
  const running = toOrder(item({ ...times, status: 'in_progress', stage: 'work', liveProgress: { phase: 'running', startedAt: '2026-01-01T00:05:00.000Z', lastActivity: 'working' } } as unknown as Partial<InboxItem>));
  expect(running).toMatchObject({ state: 'ai', live: true, at: Date.parse('2026-01-01T00:05:00.000Z'), updatedAt: Date.parse(times.updatedAt) });
  expect(toOrder(item({ ...times, stage: 'verify' }))).toMatchObject({ live: false, at: Date.parse(times.updatedAt) });
});

test('a closed order shows as working only when Shipbox will start it after the restart', () => {
  const replied = item({ status: 'shipped', resolutionKind: 'answered_no_code', pendingNotes: 1 });
  expect(toOrder(replied)).toMatchObject({ state: 'done', label: '已回复' });
  expect(toOrder({ ...replied, startsAfterRestart: true })).toMatchObject({ state: 'ai', now: '等待 Shipbox 重启后开始' });
});

test('a note written during a run sits between its start and its result, and says which run read it', () => {
  const detail = toDetail({
    workOrder: item({ createdAt: '2026-12-29T00:44:33.000Z' }),
    actions: [], metrics: {}, primaryThread: null, linkedThreads: [], splitChildren: [], screenshotUrls: [],
    notes: [
      { id: 1, workOrderId: 'wo', body: '按推荐处理', createdAt: '2026-12-29T00:50:53.000Z', deliveredAt: '2026-12-29T00:57:26.000Z', delivery: 'next_round' },
      { id: 2, workOrderId: 'wo', body: '进行中追加的说明', createdAt: '2026-12-29T00:59:01.000Z', deliveredAt: '2026-12-29T01:00:37.000Z', delivery: 'live' },
      { id: 3, workOrderId: 'wo', body: '结单尾声发送但未投递', createdAt: '2026-12-29T01:00:50.000Z', deliveredAt: '2026-12-29T01:05:01.000Z', delivery: 'next_round' },
      { id: 4, workOrderId: 'wo', body: '第二轮进行中补发', createdAt: '2026-12-29T01:06:00.000Z', deliveredAt: null, delivery: null },
    ],
    rounds: [
      {
        round: 1, trigger: 'manual', outcome: 'shipped', resolutionKind: 'deployed',
        startedAt: '2026-12-29T00:50:53.500Z', dispatchedAt: '2026-12-29T00:50:53.500Z', endedAt: '2026-12-29T01:00:57.000Z',
        resultNote: '已包含追加说明', decided: '按总分排名',
      },
      {
        round: 2, trigger: 'rework', outcome: 'running',
        startedAt: '2026-12-29T01:05:00.000Z', dispatchedAt: '2026-12-29T01:05:00.000Z', endedAt: null,
      },
    ],
  } as unknown as OrderResponse);

  expect(detail.story.map((e) => e.kind === 'say' ? `${e.text}（${e.seen}）` : e.kind === 'round' ? `第 ${e.n} 轮结果` : e.kind === 'start' ? `开始第 ${e.n} 轮` : e.kind)).toEqual([
    '按推荐处理（AI 已读 · 第 1 轮）',
    '开始第 1 轮',
    '进行中追加的说明（AI 已读 · 第 1 轮）',
    '结单尾声发送但未投递（AI 已读 · 第 2 轮）',
    '第 1 轮结果',
    '开始第 2 轮',
    '第二轮进行中补发（AI 未读）',
  ]);
  // A later run does not carry the choice that an earlier one made.
  expect(detail.story.filter(e => e.kind === 'round').map(e => [e.n, e.decided])).toEqual([[1, '按总分排名']]);
});

test('progress shows the last note in Chinese, not what the agent wrote to itself', () => {
  const said = (...notes: string[]) => toLive({ workOrderId: 'wo', steps: [], changedFiles: [], milestones: notes.map(summary => ({ summary })) } as unknown as WorkOrderActivityTimeline).said;
  expect(said('正在核对排名的算法', 'Waiting for the typecheck to finish.')).toBe('正在核对排名的算法');
  expect(said('Waiting for the typecheck to finish.')).toBeUndefined();
});

test('toLeads preserves prior error work order reference for Error Desk incidents', () => {
  const leads = toLeads([], [], [{
    id: 'inc_1', appId: 'demo-hub', lane: 'noise', title: '旧版页面加载过期分片失败',
    cause: '与此前排查确认的旧版缓存过期同类', recommendation: '自动收纳', priority: 85,
    ongoing: false, aiOrganized: true, count: 1, count15m: 0, uniqueSessions15m: 0,
    firstSeenAt: '2026-12-29T06:00:00Z', lastSeenAt: '2026-12-29T06:00:00Z', lastRelease: 'v1',
    routes: ['/reports'], primaryFingerprint: 'fp_1', familyIds: ['fam_1'],
    linkedWorkOrderId: null, linkedWorkOrderTitle: null,
    priorWorkOrderId: 'wo_err_oldchunk11111111', priorWorkOrderTitle: '旧版页面按需加载分片失败',
    members: [],
  }]);
  expect(leads[0]).toMatchObject({
    id: 'fp_1',
    lane: 'noise',
    priorWorkOrderId: 'wo_err_oldchunk11111111',
    priorWorkOrderTitle: '旧版页面按需加载分片失败',
  });
});

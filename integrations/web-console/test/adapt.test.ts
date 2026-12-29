import { expect, test } from 'bun:test';
import type { InboxItem, PipelineFault } from '@shipbox/daemon/client';
import { formatErrorTitle, toDetail, toFault, toLeads, toNeed, toOrder, type OrderResponse } from '../src/adapt';

const item = (more: Partial<InboxItem>) => ({
  workOrderId: 'wo', title: 't', appId: 'app', status: 'needs_human', stage: 'triage', contributors: [], availableActions: [], metrics: {},
  updatedAt: '2026-01-01T00:00:00.000Z', triageReason: null, triageRoute: null, ...more,
}) as unknown as InboxItem;

test('an order that waits says whether a switch or a person holds it', () => {
  const gate = (more: Partial<InboxItem>) => toOrder(item(more)).gate;
  expect(gate({ triageRoute: 'needs_human', triageReason: 'Notify-only mode (no autonomous dispatch)' })).toBe('judge');
  expect(gate({ triageRoute: 'auto_acp', triageReason: 'small and clear' })).toBe('fix');
  // Opening the switch for automatic work would not start this one.
  expect(gate({ triageRoute: 'needs_human', triageReason: 'two rules disagree' })).toBe('owner');
});

test('an order that Shipbox checks by itself does not wait for a person', () => {
  const waiting = { triageRoute: 'needs_human', triageReason: 'two rules disagree' } as const;
  const next = (state: 'scheduled' | 'checking' | 'stopped', action: 'check' | 'start' | null, cause: 'unchecked' | 'provider' = 'unchecked') =>
    toOrder(item({ ...waiting, recovery: { state, action, cause, attempt: 0, nextAt: null } }));
  expect(next('scheduled', 'check')).toMatchObject({ state: 'queue', label: '等待核实', now: '', gate: undefined });
  expect(next('scheduled', 'check', 'provider')).toMatchObject({ state: 'queue', label: '等待核实', now: '服务异常，将重试核实', gate: undefined });
  expect(next('checking', 'check')).toMatchObject({ state: 'run', label: '核实中', gate: undefined });
  expect(next('scheduled', 'start')).toMatchObject({ state: 'queue', label: '排队中', now: '核实通过', gate: undefined });
  expect(next('stopped', null)).toMatchObject({ state: 'held', gate: 'owner' });
});

test('a proposed split waits for a person unless Shipbox applies it by itself', () => {
  const splitPlan: InboxItem['splitPlan'] = { version: 1, items: [{ localKey: 'a', action: 'spawn_ticket', title: 'A' }] };
  const parked = { triageRoute: 'auto_acp', splitPlan } as const;
  expect(toOrder(item(parked))).toMatchObject({ state: 'held', gate: 'owner', label: '待拆分' });
  expect(toOrder(item({ ...parked, recovery: { state: 'scheduled', action: 'split', cause: 'split_plan', attempt: 0, nextAt: null } }))).toMatchObject({ state: 'queue' });
  expect(toOrder(item({ ...parked, splitPlan: { ...splitPlan, appliedKey: 'k' } }))).toMatchObject({ gate: 'fix' });
});

test('a requirement that nobody has read yet is not ready to start', () => {
  const need = (triageReason: string) => toNeed(item({ status: 'collected', triageReason }));
  expect(need('Triage disabled; parked for human review')).toMatchObject({ state: 'raw', goal: '' });
  expect(need('Export several months at once')).toMatchObject({ state: 'ready', goal: 'Export several months at once' });
  // Both a worker and an automatic check hand over a question this way.
  for (const lead of ['需要先确认：', '需要决定：']) expect(need(lead + 'Which number?')).toMatchObject({ state: 'ask', question: 'Which number?', goal: '' });
  const brief = 'Export by month.\n待决策点：\n1. Which months?\n2. Who may export?';
  expect(need(brief)).toMatchObject({ state: 'ask', question: '1. Which months?\n2. Who may export?', goal: 'Export by month.' });
  expect(need('Export by month。待决策点：1. Which months?')).toMatchObject({ state: 'ask', question: '1. Which months?', goal: 'Export by month。' });
  expect(need('Export by month.\n待决策点：无')).toMatchObject({ state: 'ready' });
  // An answer that waits for the start keeps the questions it refers to on the page.
  expect(toNeed(item({ status: 'collected', triageReason: brief, pendingNotes: 1 }))).toMatchObject({ state: 'ready', goal: brief });
});

test('the story keeps the reporter, the owner, Shipbox and private notes apart', () => {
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
    ['owner', 'report', '负责人'], ['reporter', 'thread', 'money（Agent 代记）'], ['owner', 'thread', '负责人'], ['shipbox', 'thread', 'Shipbox'], ['owner', 'note', '负责人'],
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
});

test('orders preserve update time, report time, and processing duration separately', () => {
  const running = toOrder(item({
    status: 'in_progress', stage: 'work',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:10:00.000Z',
    liveProgress: { phase: 'running', startedAt: '2026-01-01T00:05:00.000Z', lastActivity: 'working' },
    metrics: { reportedAt: '2026-01-01T00:00:00.000Z', firstDispatchedAt: '2026-01-01T00:05:00.000Z', activeWorkSec: 300, totalLeadSec: null, roundCount: 1 },
  } as unknown as Partial<InboxItem>));
  expect(running.at).toBe(Date.parse('2026-01-01T00:05:00.000Z'));
  expect(running.updatedAt).toBe(Date.parse('2026-01-01T00:10:00.000Z'));
  expect(running.reportedAt).toBe(Date.parse('2026-01-01T00:00:00.000Z'));
  expect(running.workSec).toBe(300);
  expect(running.leadSec).toBeUndefined();

  const waiting = toOrder(item({
    status: 'needs_human', stage: 'verify',
    createdAt: '2026-01-01T00:02:00.000Z',
    updatedAt: '2026-01-01T00:08:00.000Z',
    metrics: { reportedAt: '2026-01-01T00:02:00.000Z', firstDispatchedAt: null, activeWorkSec: null, totalLeadSec: null, roundCount: 0 },
  } as unknown as Partial<InboxItem>));
  expect(waiting.updatedAt).toBe(Date.parse('2026-01-01T00:08:00.000Z'));
  expect(waiting.reportedAt).toBe(Date.parse('2026-01-01T00:02:00.000Z'));
  expect(waiting.workSec).toBeUndefined();
});

test('a closed order shows queued only when Shipbox will start it after the restart, and needs_info preserves markdown and quick replies', () => {
  const replied = item({ status: 'shipped', resolutionKind: 'answered_no_code', pendingNotes: 1 });
  expect(toOrder(replied)).toMatchObject({ state: 'done', label: '已回复' });
  expect(toOrder({ ...replied, startsAfterRestart: true })).toMatchObject({ state: 'queue', label: '排队中', now: '等待 Shipbox 重启后开始' });

  const question = '请确认以下两点：\n- 是否包含停用账号\n- 是否导出历史数据';
  const asked = toOrder(item({ status: 'needs_info', pendingQuestion: { body: question, quickReplies: ['包含', '不包含'] } }));
  expect(asked).toMatchObject({ state: 'reply', label: '待补充', note: question, quickReplies: ['包含', '不包含'] });
});

test('story orders messages and rounds strictly chronologically so mid-round notes appear after the round start', () => {
  const detail = toDetail({
    workOrder: item({ createdAt: '2026-12-29T00:44:33.000Z' }),
    actions: [], metrics: {}, primaryThread: null, linkedThreads: [], splitChildren: [], screenshotUrls: [],
    notes: [
      { id: 1, workOrderId: 'wo', body: '按推荐处理', createdAt: '2026-12-29T00:50:53.000Z', deliveredAt: '2026-12-29T00:57:26.000Z', delivery: 'next_round' },
      { id: 2, workOrderId: 'wo', body: '进行中追加的说明', createdAt: '2026-12-29T00:59:01.000Z', deliveredAt: '2026-12-29T01:00:37.000Z', delivery: 'live' },
      { id: 3, workOrderId: 'wo', body: '结单尾声发送但未投递', createdAt: '2026-12-29T01:00:50.000Z', deliveredAt: null, delivery: null },
      { id: 4, workOrderId: 'wo', body: '第二轮进行中补发', createdAt: '2026-12-29T01:06:00.000Z', deliveredAt: null, delivery: null },
    ],
    rounds: [
      {
        round: 1, trigger: 'manual', outcome: 'shipped', resolutionKind: 'deployed',
        startedAt: '2026-12-29T00:50:53.500Z', dispatchedAt: '2026-12-29T00:50:53.500Z', endedAt: '2026-12-29T01:00:57.000Z',
        resultNote: '已包含追加说明',
      },
      {
        round: 2, trigger: 'rework', outcome: 'running',
        startedAt: '2026-12-29T01:05:00.000Z', dispatchedAt: '2026-12-29T01:05:00.000Z', endedAt: null,
      },
    ],
  } as unknown as OrderResponse);

  expect(detail.story.map((e) => e.kind === 'say' ? `note:${e.text}` : e.kind === 'round' ? `round:${e.n}` : e.kind)).toEqual([
    'note:按推荐处理',
    'round:1',
    'note:进行中追加的说明',
    'note:结单尾声发送但未投递',
    'round:2',
    'note:第二轮进行中补发',
  ]);
  const round1 = detail.story.find((e) => e.kind === 'round' && e.n === 1);
  expect(round1?.at).toBe(Date.parse('2026-12-29T00:50:53.500Z'));
});

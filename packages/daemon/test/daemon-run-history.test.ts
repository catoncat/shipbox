import { afterEach, beforeEach, expect, test } from 'bun:test';
import path from 'node:path';
import { computeSingleWorkOrderHistory } from '../src/http-helpers';
import { DaemonStore } from '../src/store';
import type { ResolutionKind, WorkOrderEventRecord, WorkOrderRun } from '../src/types';
import { buildWorkOrderHistory, computeInboxOverviewStats } from '../src/work-order-history';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { readWorkOrderActivityTimeline } from '../src/worker-timeline';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
const at = (sec: number) => new Date(Date.UTC(2026, 11, 1) + sec * 1000).toISOString();
const order = { id: 'job', appId: 'demo', title: 'Order', status: 'queued', track: 'A' } as const;
const run: WorkOrderRun = {
  workOrderId: order.id, runId: 'new', epoch: 1, ownerKind: 'acp', ownerRef: null, trigger: 'initial',
  startedAt: at(60), endedAt: at(90), acpSessionId: 'shared-session', status: 'shipped',
  model: 'worker', accountSlot: 1, error: null, costCny: 2,
};
const event: WorkOrderEventRecord = {
  id: 1, workOrderId: order.id, kind: 'run_started', createdAt: at(2), fromStatus: 'queued', toStatus: 'in_progress',
  model: 'old', accountSlot: 1, acpSessionId: null, error: null, costCny: null, summary: null,
};
let store: DaemonStore;
beforeEach(() => { store = new DaemonStore(':memory:'); });
afterEach(() => {
  store.close();
  harness.cleanupAll();
});

const history = () => computeSingleWorkOrderHistory(store, store.getWorkOrder(order.id)!, null);

test('a row-only legacy closure survives reopen, retry and a late correction without guessing its resolution', () => {
  store.upsertWorkOrder({
    ...order, status: 'shipped', createdAt: at(0), updatedAt: at(30), workerSummary: 'USER_SUMMARY: Old answer',
    workerModel: 'prior', accountSlot: 3, acpSessionId: 'previous', workerCostCny: 7.5,
  });
  const before = history().rounds[0];
  const opened = transitionWorkOrder(store, { ...order, status: 'needs_human' }, { reopen: true });
  expect(history().metrics).toMatchObject({ roundCount: 1, reworkCount: 0, shippedAt: null, firstShippedAt: at(30) });
  const work = claimWorkOrderExecution(store, order.id, {
    ownerKind: 'acp', trigger: 'initial', status: 'in_progress', expectedEpoch: opened.executionEpoch, workerModel: 'new',
  });
  const prompt = store.promptLedger.start(order.id, 'new', 'worker', Date.now(), work.activeRunId!);
  store.promptLedger.post(prompt, undefined, { end: Date.now(), estimate: 4 });
  const failed = transitionWorkOrder(store, { ...order, status: 'ready_review', workerError: 'failed' },
    { expectedEpoch: work.executionEpoch, eventKind: 'ship_failed' });
  const retry = claimWorkOrderExecution(store, order.id, {
    ownerKind: 'manual', trigger: 'manual', expectedEpoch: failed.executionEpoch,
  });
  store.promptLedger.post(prompt, { turns: 1, cny: 1.75 });
  const workOrder = transitionWorkOrder(store, {
    ...order, status: 'shipped', resolutionKind: 'deployed', workerSummary: 'USER_SUMMARY: New answer',
  }, { expectedEpoch: retry.executionEpoch });
  const { rounds, metrics } = history();
  expect(rounds[0]).toEqual(before);
  expect(rounds[0]).toMatchObject({ outcomeLabel: '已结单', resolutionKind: null, resultNote: 'Old answer' });
  expect(rounds.map(r => [r.trigger, r.costCny])).toEqual([['initial', 7.5], ['rework', 1.75], ['retry', null]]);
  expect(metrics).toMatchObject({ firstShippedAt: at(30), roundCount: 3, retryCount: 1, reworkCount: 1 });
  expect(computeInboxOverviewStats([{ workOrder, metrics }])).toMatchObject({ oneShotCount: 0, totalCostCny: 9.25 });
});

test('one row per execution despite hot session, duplicate dispatches, delivery repairs and later Rex inspection', () => {
  transitionWorkOrder(store, { ...order, triageCostCny: 0.25 });
  const worker = { ownerKind: 'acp', status: 'in_progress', acpSessionId: 'hot', workerModel: 'one' } as const;
  const first = claimWorkOrderExecution(store, order.id, { ...worker, expectedEpoch: 0, trigger: 'initial' });
  const parked = transitionWorkOrder(store, {
    ...order, status: 'ready_review', workerError: 'failed to ship', runCostCny: 3,
  }, { expectedEpoch: first.executionEpoch, eventKind: 'ship_failed' });
  const second = claimWorkOrderExecution(store, order.id, {
    ...worker, workerModel: 'two', expectedEpoch: parked.executionEpoch, trigger: 'retry',
  });
  const attempt = {
    workOrderId: order.id, runId: second.activeRunId!, baseRef: 'main', requiredChecks: ['proof'],
    merged: false, pushed: false, deployed: false, deployCommand: null, receipt: null,
    proofCommitSha: 'old', proofOutcome: 'failed_dom', error: 'gate', startedAt: second.updatedAt,
    endedAt: second.updatedAt, status: 'blocked',
  } as const;
  store.deliveries.save({ ...attempt, deliveryId: 'a', candidateSha: 'old' });
  store.deliveries.save({
    ...attempt, deliveryId: 'b', candidateSha: 'final', proofCommitSha: 'verified', proofOutcome: 'passed',
    status: 'succeeded', merged: true, pushed: true, deployed: true, error: null,
  });
  const closed = transitionWorkOrder(store, {
    ...order, status: 'shipped', resolutionKind: 'deployed', workerSummary: 'USER_SUMMARY: Fixed', runCostCny: 4,
  }, { expectedEpoch: second.executionEpoch });
  const workOrder = transitionWorkOrder(store, {
    ...order, status: 'shipped', sessionRef: 'block:inspect',
  }, { eventKind: 'rex_attached' });
  const input = {
    workOrder, runs: store.runs.list(order.id), deliveries: store.deliveries.list(order.id),
    events: store.listWorkOrderEvents(order.id),
    processedEvents: [1, 2, 3].map(eventId => ({
      eventId, eventType: 'feedback.created' as const, appId: 'demo', threadId: 'fb',
      outcome: 'dispatch:acp_started', processedAt: second.updatedAt,
    })),
    messages: [{ role: 'reporter', createdAt: workOrder.updatedAt, body: 'Thanks!' }],
  };
  const { rounds, metrics } = buildWorkOrderHistory(input);
  expect(rounds).toHaveLength(2);
  expect(rounds[0]).toMatchObject({
    runId: first.activeRunId, outcome: 'failed', error: 'failed to ship', costCny: 3, model: 'one', deliveries: [],
  });
  expect(rounds[1]).toMatchObject({
    runId: second.activeRunId, ownerKind: 'acp', startedAt: second.updatedAt, endedAt: closed.updatedAt,
    trigger: 'retry', model: 'two', resolutionKind: 'deployed', outcomeLabel: '已上线', resultNote: 'Fixed',
    costCny: 4, deliveries: [
      { label: '检查未通过', candidateSha: 'old', proofOutcome: 'failed_dom' },
      { label: '已上线', candidateSha: 'final', proofCommitSha: 'verified' },
    ],
  });
  expect(metrics).toMatchObject({ roundCount: 2, retryCount: 1, reworkCount: 0, followupCount: 0, closedAt: closed.updatedAt });
  expect(computeInboxOverviewStats([{ workOrder, metrics }])).toMatchObject({
    totalCostCny: 7.25, deployedCount: 1, oneShotCount: 0, oneShotRate: 0, reworkOrders: 0,
  });
});

test('a failed delivery repaired in the same run is not a first-pass deployment', () => {
  const workOrder = store.upsertWorkOrder({
    ...order, status: 'shipped', resolutionKind: 'deployed', createdAt: at(0), updatedAt: at(90),
  });
  const failure = {
    workOrderId: order.id, runId: run.runId, baseRef: 'main', deliveryId: 'v1', status: 'failed',
    candidateSha: 'one', proofCommitSha: 'one', proofOutcome: 'passed', requiredChecks: ['proof'],
    merged: true, pushed: true, deployed: false, deployCommand: 'private command', receipt: 'private output',
    error: 'lost connection', startedAt: at(62), endedAt: at(63),
  } as const;
  const success = {
    ...failure, deliveryId: 'v2', status: 'succeeded', candidateSha: 'two', proofCommitSha: 'one', deployed: true,
    error: null, startedAt: at(75), endedAt: at(85),
  } as const;
  const { rounds, metrics } = buildWorkOrderHistory({ workOrder, runs: [run], deliveries: [failure, success] });
  expect(metrics).toMatchObject({ roundCount: 1, retryCount: 0 });
  expect(computeInboxOverviewStats([{ workOrder, metrics }])).toMatchObject({ deployedCount: 1, oneShotCount: 0 });
  expect(rounds[0].deliveries).toMatchObject([
    { candidateSha: 'one', pushed: true, deployed: false, label: '已推送，部署未确认' },
    { candidateSha: 'two', proofCommitSha: 'one', deployed: true, label: '已上线' },
  ]);
  expect(JSON.stringify(rounds)).not.toContain('private');
});

test('legacy failure pair deduplicates once, a later dispatch alone counts as a retry', () => {
  const workOrder = store.upsertWorkOrder({
    ...order, status: 'ready_review', createdAt: at(0), updatedAt: at(21), workerError: 'timeout', workerCostCny: 6,
  });
  const failed = { ...event, kind: 'run_failed', id: 2, createdAt: at(10), error: 'timeout', costCny: 3 } as const;
  const events: WorkOrderEventRecord[] = [event, failed, { ...failed, kind: 'ship_failed', id: 3, createdAt: at(20) }];
  const single = buildWorkOrderHistory({ workOrder, events });
  expect(single.rounds[0]).toMatchObject({ endedAt: at(10), costCny: 3, outcome: 'failed' });
  expect(single.metrics).toMatchObject({ roundCount: 1, retryCount: 0, reworkCount: 0 });
  events.push({ ...event, id: 4, createdAt: at(20) }, { ...failed, id: 5, createdAt: at(21) });
  const retried = buildWorkOrderHistory({ workOrder, events });
  expect(retried.metrics).toMatchObject({ roundCount: 2, retryCount: 1, reworkCount: 0 });
  expect(retried.rounds.map(r => r.costCny)).toEqual([3, 3]);
});

test('only deployments contribute to first-time success, all closed orders contribute to lead time', () => {
  const row = (resolutionKind: ResolutionKind | null, id: string) => {
    const workOrder = store.upsertWorkOrder({
      ...order, id, status: 'shipped', resolutionKind, createdAt: at(0), updatedAt: at(60),
    });
    return { workOrder, metrics: buildWorkOrderHistory({ workOrder }).metrics };
  };
  const old = [row('cloud_resolved', 'cloud'), row('manual_closed', 'manual'), row(null, 'old'),
    row('merged_only', 'merge'), row('answered_no_code', 'answer')];
  expect(computeInboxOverviewStats(old)).toMatchObject({
    shippedCount: 5, answeredCount: 1, mergedOnlyCount: 1, deployedCount: 0, oneShotCount: 0, oneShotRate: null,
    medianLeadSec: 60, firstShipMedianSec: 60,
  });
  const shipped = row('deployed', 'deployed');
  const external = row('deployed', 'external');
  const rework = row('deployed', 'reworked');
  const stats = computeInboxOverviewStats([...old, {
    workOrder: { ...shipped.workOrder, triageRoute: 'auto_acp' },
    metrics: buildWorkOrderHistory({ workOrder: shipped.workOrder, runs: [run] }).metrics,
  }, external, {
    workOrder: rework.workOrder,
    metrics: buildWorkOrderHistory({ workOrder: rework.workOrder, runs: [{ ...run, trigger: 'rework' }] }).metrics,
  }]);
  expect(stats).toMatchObject({
    shippedCount: 8, deployedCount: 3, autoDeployedCount: 1, assistedDeployedCount: 2,
    oneShotCount: 1, oneShotRate: 0.333, reworkOrders: 1,
  });
  expect(external.metrics.oneShot).toBe(false);
  expect(stats.highlights.find(item => item.workOrderId === 'merge')?.resolutionKind).toBe('merged_only');
});

test('activity excludes unbound steps and other executions sharing a transcript', async () => {
  const homeDir = harness.makeTempDir('current-run');
  const workOrder = store.upsertWorkOrder({ ...order, acpSessionId: 'previous-session', worktreePath: homeDir });
  const view = (run: WorkOrderRun) => readWorkOrderActivityTimeline({
    workOrder, homeDir, run, execCmd: async () => ({ exitCode: 0, stdout: '?? later.ts\n', stderr: '' }),
  });
  const root = path.join(homeDir, '.gemini/antigravity-cli/brain');
  const file = (sid: string) => path.join(root, sid, '.system_generated/logs/transcript.jsonl');
  const line = (content: string, sec?: number) => JSON.stringify({
    type: 'PLANNER_RESPONSE', content, created_at: sec === undefined ? undefined : at(sec), step_index: 90,
  });
  await Bun.write(file('old-agent'), line('old result', 75));
  await Bun.write(file('current-agent'), [line('first task', 50), line('this task', 75), line('other task', 91)].join('\n'));
  await Bun.write(file(run.acpSessionId!), [
    line(file('old-agent'), 59), line('missing timestamp'), line('started', 60),
    line(file('current-agent'), 76), line('finished', 90), line('next run', 91),
  ].join('\n'));
  const timeline = await view(run);
  expect(timeline.stats).toMatchObject({ totalSteps: 3, turns: 3, subagentCount: 1, lastTranscriptAt: at(90) });
  expect(timeline.subagents[0]).toMatchObject({ lastAction: 'this task', turns: 1, active: false });
  expect(timeline.milestones.map(m => m.at)).toEqual([at(60), at(76), at(90)]);
  expect(timeline.changedFiles).toEqual([]);
  const queued = await view({ ...run, acpSessionId: null, status: 'queued', endedAt: null });
  expect(queued).toMatchObject({ acpSessionId: null, found: false, milestones: [], changedFiles: [] });
  expect((await view({ ...run, status: 'running', endedAt: null })).changedFiles).toEqual(['?? later.ts']);
});

test('reconstructs post-delivery rework from historical events, cloud outbox and replies', () => {
  const wo = store.upsertWorkOrder({
    id: 'wo_rework', appId: 'demo-hub', title: '重构个人账号二级菜单', status: 'in_progress', track: 'B',
    primaryThreadId: 'fb_rw', threadIds: ['fb_rw'], workerModel: 'gemini-3.1-pro', accountSlot: 1,
    triageCostCny: 0.09, workerCostCny: 18.62,
    createdAt: '2026-12-09T01:21:41.000Z', updatedAt: '2026-12-09T02:10:44.000Z',
  });
  const hist = buildWorkOrderHistory({
    workOrder: wo,
    cloudCreatedAt: '2026-12-09T01:21:31.000Z',
    messages: [
      { role: 'reporter', author: 'Alice Chen', body: '这里的多账号设计太随意了', createdAt: '2026-12-09T01:21:31.000Z' },
      { role: 'reporter', author: 'Alice Chen', body: '菜单可以做二级的啊', createdAt: '2026-12-09T02:10:28.000Z' },
    ],
    processedEvents: [
      { eventId: 1, eventType: 'feedback.created', appId: 'demo-hub', threadId: 'fb_rw', outcome: 'dispatch:acp_started', processedAt: '2026-12-09T01:21:41.000Z' },
      { eventId: 2, eventType: 'feedback.updated', appId: 'demo-hub', threadId: 'fb_rw', outcome: 'shipped', processedAt: '2026-12-09T01:34:00.000Z' },
      { eventId: 3, eventType: 'feedback.replied', appId: 'demo-hub', threadId: 'fb_rw', outcome: 'dispatch:acp_started', processedAt: '2026-12-09T02:10:37.000Z' },
    ],
    outbox: [
      {
        id: 10, workOrderId: 'wo_rework', threadId: 'fb_rw', action: 'update_status',
        payload: { status: 'resolved', resolutionNote: '已上线：已收口到顶部账号卡' },
        attempts: 0, maxAttempts: 8, nextAttemptAt: '2026-12-09T01:33:59.000Z', lastError: null, status: 'done',
        createdAt: '2026-12-09T01:33:59.000Z', updatedAt: '2026-12-09T01:33:59.000Z',
      },
    ],
  });

  expect(hist.rounds.length).toBe(2);
  expect(hist.rounds[0]).toMatchObject({
    round: 1, trigger: 'initial', outcome: 'shipped', triageSec: 10, durationSec: 749,
    userNote: '这里的多账号设计太随意了', resultNote: '已收口到顶部账号卡',
  });
  expect(hist.rounds[1]).toMatchObject({
    round: 2, trigger: 'rework', outcome: 'running', triageSec: 9, durationSec: null,
    waitBeforeSec: 2188, userNote: '菜单可以做二级的啊',
  });
  expect(hist.metrics).toMatchObject({
    reportedAt: '2026-12-09T01:21:31.000Z',
    firstShipSec: 749,
    shippedAt: null,
    totalLeadSec: null,
    roundCount: 2,
    reworkCount: 1,
    userWaitSec: 2188,
  });
});

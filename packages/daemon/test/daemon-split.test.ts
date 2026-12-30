import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { initStoreSchema } from '../src/store-schema';
import type { WorkOrderRecord } from '../src/types';
import os from 'node:os';
import path from 'node:path';
import { closeWorkOrderAndSyncCloud } from '../src/cloud-outbox';
import { applySplit, normalizeScopePath, parseSplitProposal, proposeSplit, rollbackSplit, DEFAULT_SPLIT_LIMITS, SplitError } from '../src/work-order-split';
import { attachWorkOrderRex, splitWorkOrderAction, triggerWorkOrderAcpWorker } from '../src/work-order-actions';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { createAcpTriagePlugin } from '../src/plugin-acp-triage';
import { assertExecutionOwner, claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { parseWorkerProtocol } from '../src/worker-protocol';
import { resolveDaemonConfigPath, saveDaemonLocalConfig } from '../src/policy';
import { DaemonReconciler } from '../src/reconciler';
import { runShipboxDaemon } from '../src/runner';
import { mockAcp } from './mock-acp';
import { controlApi, initGitRepo, makeEvent, silentLogger, TestStore } from './worker-fixture';

function seedParent(store: TestStore, fields: Record<string, unknown> = {}) {
  return store.seed('wo_parent', 'ready_review', {
    primaryThreadId: 'fb_parent', threadIds: ['fb_parent'], acceptance: '母单验收',
    triageRoute: 'auto_acp', injectedSkills: ['shipbox-pstack'], ...fields,
  });
}

const spawnItem = (key: string, overrides: Record<string, unknown> = {}) => ({
  localKey: key, action: 'spawn_ticket', title: `修复 ${key}`, acceptance: `${key} 验收`,
  scopePaths: [`src/${key}/`], mergeRejectionReason: '独立模块可单独交付并验证',
  dedupeKey: `parent:${key}`, ...overrides,
});
const backlogItem = (key: string, overrides: Record<string, unknown> = {}) => ({
  localKey: key, action: 'route_to_backlog', title: `策略 ${key}`, brief: '需产品确认口径', ...overrides,
});
const plan = (items: unknown[]) => parseSplitProposal({ items });
const savedHash = (store: TestStore, id: string) => store.getWorkOrder(id)!.splitPlan!.planHash!;

test('split creates silent children, routes backlog, links existing, is idempotent and blocks child cloud writes', async () => {
  using store = new TestStore();
  const parent = seedParent(store);
  const existing = store.seed('wo_existing', 'in_progress', { title: '已有修复', track: 'B' });
  const proposal = plan([
    spawnItem('a'),
    spawnItem('b'),
    backlogItem('c'),
    { localKey: 'd', action: 'link_existing', title: '关联已有修复', targetWorkOrderId: existing.id },
    { localKey: 'e', action: 'drop', title: '忽略项' },
  ]);
  expect(proposeSplit(store, { workOrderId: parent.id, plan: proposal })).toMatchObject({
    status: 'needs_human', splitPlan: { version: 1, planHash: expect.any(String) },
  });
  const result = applySplit(store, { workOrderId: parent.id, idempotencyKey: 'split:parent:1', expectedPlanHash: savedHash(store, parent.id) });
  expect(result.alreadyApplied).toBe(false);
  expect(result.children.map(c => [c.childSeq, c.title, c.status, c.parentId, c.primaryThreadId, c.threadIds.length])).toEqual([
    [1, '修复 a', 'queued', parent.id, null, 0],
    [2, '修复 b', 'queued', parent.id, null, 0],
  ]);
  expect(result.children[0]).toMatchObject({
    acceptance: 'a 验收', splitDedupeKey: 'parent:a', triageRoute: 'auto_acp', scopePaths: ['src/a'],
  });
  expect(result.children[0]!.injectedSkills).toEqual(['shipbox-pstack']);
  expect(result.requirements).toMatchObject([{ kind: 'requirement', track: 'C', status: 'collected', title: '策略 c' }]);
  expect(result.linked.map(o => o.id)).toEqual([existing.id]);
  expect(result.dropped).toEqual(['e']);
  expect(result.parent).toMatchObject({ status: 'coordinating', splitMode: 'sequential', splitPlan: { appliedKey: 'split:parent:1' } });

  const child = result.children[0]!;
  expect(() => store.enqueueOutbox({
    workOrderId: child.id, threadId: 'fb_parent', action: 'reply', payload: { body: 'leak', status: 'resolved' },
  })).toThrow(/cloud_outbox/);
  expect(() => store.linkThreadToWorkOrder(child.id, 'fb_parent')).toThrow(/feedback thread/);
  expect(() => applySplit(store, { workOrderId: parent.id, idempotencyKey: 'different', expectedPlanHash: savedHash(store, parent.id) })).toThrow(SplitError);
  const repeated = applySplit(store, { workOrderId: parent.id, idempotencyKey: 'split:parent:1', expectedPlanHash: savedHash(store, parent.id) });
  expect(repeated.alreadyApplied).toBe(true);
  expect(repeated.children.map(c => c.id)).toEqual(result.children.map(c => c.id));
  expect(repeated.linked.map(o => o.id)).toEqual([existing.id]);
  expect(store.listWorkOrders().filter(w => w.parentId === parent.id)).toHaveLength(2);

  const closed = await closeWorkOrderAndSyncCloud({
    store, workOrder: store.getWorkOrder(child.id)!, status: 'shipped', resolutionKind: 'merged_only',
    updateStatusPayload: { status: 'resolved' }, primaryReplyPayload: { body: 'done', status: 'resolved' },
  });
  expect(closed.threadIds).toEqual([]);
  expect(store.listOutbox()).toEqual([]);
  expect(store.getWorkOrder(parent.id)).toMatchObject({ status: 'coordinating' });

  transitionWorkOrder(store, {
    id: result.children[1]!.id, appId: parent.appId, title: '修复 b', track: 'B', status: 'needs_human',
    workerError: '需要人工',
  }, { expectedEpoch: result.children[1]!.executionEpoch });
  expect(store.getWorkOrder(parent.id)).toMatchObject({ status: 'needs_human' });
  expect(store.getWorkOrder(parent.id)!.workerError).toContain(result.children[1]!.id);

  transitionWorkOrder(store, {
    id: result.children[1]!.id, appId: parent.appId, title: '修复 b', track: 'B', status: 'dropped',
  }, { expectedEpoch: store.getWorkOrder(result.children[1]!.id)!.executionEpoch });
  expect(store.getWorkOrder(parent.id)).toMatchObject({ status: 'ready_review', workerError: null });
});

test('split policy rejects over-splitting, overlap, cycles, duplicate work and parallel dependencies', () => {
  using store = new TestStore();
  const parent = seedParent(store);
  store.seed('wo_dup', 'in_progress', { title: '重复的修复', splitDedupeKey: 'dup' });
  store.seed('wo_same_title', 'in_progress', { title: '同名修复' });

  expect(() => plan([spawnItem('a'), spawnItem('b'), spawnItem('c'), spawnItem('d')])).toThrow(/最多 3/);
  expect(() => plan([backlogItem('a'), backlogItem('b'), backlogItem('c')])).toThrow(/最多 2/);
  expect(() => plan([spawnItem('a')])).toThrow(/伪拆分/);
  expect(() => plan([spawnItem('a', { scopePaths: ['src/shared'] }), spawnItem('b', { scopePaths: ['src/shared/page.ts'] }), backlogItem('c')]))
    .toThrow(/scopePaths 重叠/);
  expect(() => plan([
    spawnItem('a', { scopePaths: ['src/shared'], dependsOn: ['b'] }),
    spawnItem('b', { scopePaths: ['src/shared'], dependsOn: ['a'] }),
  ])).toThrow(/循环/);

  const duplicateKey = plan([spawnItem('a', { dedupeKey: 'dup' }), backlogItem('c')]);
  expect(() => proposeSplit(store, { workOrderId: parent.id, plan: duplicateKey })).toThrow(/已有工单 wo_dup/);
  const duplicateTitle = plan([spawnItem('a', { title: '同名修复' }), backlogItem('c')]);
  expect(() => proposeSplit(store, { workOrderId: parent.id, plan: duplicateTitle })).toThrow(/标题重复/);
  const badTarget = plan([{ localKey: 'a', action: 'link_existing', title: '关联不存在', targetWorkOrderId: 'wo_missing' }]);
  expect(() => proposeSplit(store, { workOrderId: parent.id, plan: badTarget })).toThrow(/目标工单不可关联/);

  const dependent = plan([
    spawnItem('a', { scopePaths: ['src/shared'], dependsOn: ['b'] }),
    spawnItem('b', { scopePaths: ['src/shared'] }),
  ]);
  proposeSplit(store, { workOrderId: parent.id, plan: dependent });
  expect(() => applySplit(store, { workOrderId: parent.id, mode: 'parallel', expectedPlanHash: savedHash(store, parent.id) })).toThrow(/只能顺序执行/);
  expect(() => applySplit(store, { workOrderId: parent.id, expectedPlanHash: 'bad-hash' })).toThrow(/哈希不一致|已变化/);
  const applied = applySplit(store, { workOrderId: parent.id, mode: 'sequential', expectedPlanHash: savedHash(store, parent.id) });
  expect(applied.children).toHaveLength(2);
  expect(DEFAULT_SPLIT_LIMITS.maxTotalItems).toBe(12);
});

test('split rejects active parent and old execution epoch cannot write after split', async () => {
  using store = new TestStore();
  const parent = seedParent(store, { status: 'in_progress' });
  const claimed = claimWorkOrderExecution(store, parent.id, {
    ownerKind: 'acp', trigger: 'initial', expectedEpoch: parent.executionEpoch, status: 'in_progress',
  });
  const proposal = plan([spawnItem('a'), spawnItem('b')]);
  expect(() => proposeSplit(store, { workOrderId: parent.id, plan: proposal })).toThrow(/正在执行/);
  const cancelled = transitionWorkOrder(store, {
    id: parent.id, appId: parent.appId, title: parent.title, track: parent.track,
    status: 'needs_human', workerError: 'cancelled',
  }, { expectedEpoch: claimed.executionEpoch, cancelled: true });
  expect(cancelled.executionEpoch).toBe(claimed.executionEpoch + 1);
  proposeSplit(store, { workOrderId: parent.id, plan: proposal });
  const result = await splitWorkOrderAction({
    workOrderId: parent.id, store, logger: silentLogger, action: 'apply', dispatch: false,
    expectedPlanHash: savedHash(store, parent.id),
  });
  expect(result.children).toHaveLength(2);
  expect(() => assertExecutionOwner(store, parent.id, claimed.executionEpoch)).toThrow();
  expect(result.parent).toMatchObject({ status: 'coordinating' });
});

test('coordinating parent is not claimed by workers or demoted by the reconciler', async () => {
  using store = new TestStore();
  const parent = seedParent(store);
  const proposal = plan([spawnItem('a'), spawnItem('b')]);
  proposeSplit(store, { workOrderId: parent.id, plan: proposal });
  applySplit(store, { workOrderId: parent.id, expectedPlanHash: savedHash(store, parent.id) });
  expect(() => claimWorkOrderExecution(store, parent.id, {
    ownerKind: 'acp', trigger: 'initial', expectedEpoch: store.getWorkOrder(parent.id)!.executionEpoch,
  })).toThrow(/母工单已拆分/);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'split-reconcile-'));
  try {
    const reconciler = new DaemonReconciler({
      store, inbox: null, homeDir: dir, logger: silentLogger, isWorkerActive: () => false, rexGraceMs: 0,
    });
    expect(await reconciler.reconcileOrphanedWorkers(false)).toBe(0);
    expect(store.getWorkOrder(parent.id)).toMatchObject({ status: 'coordinating', workerError: null });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a split parent closes and answers the reporter only when every child is live', async () => {
  for (const [last, allowAutoShip, note, closes] of [
    ['deployed', true, false, true], ['merged_only', true, false, false], ['deployed', false, false, false], ['deployed', true, true, false],
  ] as const) {
    using store = new TestStore();
    const parent = seedParent(store);
    proposeSplit(store, { workOrderId: parent.id, plan: plan([spawnItem('a'), spawnItem('b')]) });
    const { children } = applySplit(store, { workOrderId: parent.id, expectedPlanHash: savedHash(store, parent.id) });
    const reconciler = new DaemonReconciler({ store, inbox: null, homeDir: os.tmpdir(), logger: silentLogger, allowAutoShip: () => allowAutoShip });
    const ship = (index: number, resolutionKind: 'deployed' | 'merged_only') => transitionWorkOrder(store, {
      id: children[index]!.id, appId: parent.appId, title: children[index]!.title, track: 'B', status: 'shipped', resolutionKind,
      workerSummary: `内部细节\nUSER_SUMMARY: 结果 ${index}`,
    });
    ship(0, 'deployed');
    expect(await reconciler.concludeSplitParents()).toBe(0);
    ship(1, last);
    if (note) store.operatorNotes.add(parent.id, '再改一下', new Date().toISOString());
    expect(await reconciler.concludeSplitParents()).toBe(closes ? 1 : 0);
    expect(store.getWorkOrder(parent.id)!.status).toBe(closes ? 'shipped' : 'ready_review');
    expect(store.listOutbox().map(row => [row.threadId, row.payload.status, row.payload.resolutionNote]))
      .toEqual(closes ? [['fb_parent', 'resolved', '结果 0\n结果 1']] : []);
  }
});

test('rollback removes children and split-created requirements but refuses after a child ships', async () => {
  using store = new TestStore();
  const parent = seedParent(store);
  const existing = store.seed('wo_existing', 'in_progress', { title: '已有工单' });
  proposeSplit(store, {
    workOrderId: parent.id,
    plan: plan([
      spawnItem('a'), spawnItem('b'), backlogItem('c'),
      { localKey: 'd', action: 'link_existing', title: '已有工单', targetWorkOrderId: existing.id },
    ]),
  });
  const result = applySplit(store, { workOrderId: parent.id, expectedPlanHash: store.getWorkOrder(parent.id)!.splitPlan!.planHash });
  const childIds = result.children.map(c => c.id);
  const reqIds = result.requirements.map(r => r.id);
  expect(childIds).toHaveLength(2);
  expect(reqIds).toHaveLength(1);
  const rolled = await splitWorkOrderAction({
    workOrderId: parent.id, store, logger: silentLogger, action: 'rollback',
  });
  expect(rolled.parent).toMatchObject({ status: 'ready_review', splitPlan: null, splitMode: null, workerError: null });
  expect([...(rolled.removed ?? [])].sort()).toEqual([...childIds, ...reqIds].sort());
  for (const id of [...childIds, ...reqIds]) expect(store.getWorkOrder(id)).toBeNull();
  expect(store.getWorkOrder(existing.id)).not.toBeNull();

  proposeSplit(store, { workOrderId: parent.id, plan: plan([spawnItem('a'), spawnItem('b')]) });
  const again = applySplit(store, { workOrderId: parent.id, expectedPlanHash: savedHash(store, parent.id) });
  transitionWorkOrder(store, {
    id: again.children[0]!.id, appId: parent.appId, title: again.children[0]!.title, track: 'B',
    status: 'shipped', resolutionKind: 'merged_only',
  }, { expectedEpoch: store.getWorkOrder(again.children[0]!.id)!.executionEpoch });
  expect(() => rollbackSplit(store, { workOrderId: parent.id })).toThrow(/不能回滚/);
});

test('manual control freezes parent convergence and split routes are validated over HTTP', async () => {
  using store = new TestStore();
  const parent = seedParent(store);
  const proposal = plan([spawnItem('a'), spawnItem('b', { dependsOn: ['a'] })]);
  using api = controlApi(store, {
    onSplitWorkOrder: (id, opts) => splitWorkOrderAction({ workOrderId: id, store, logger: silentLogger, ...opts }),
  });
  const status = (status: string) => api.post('work-orders/' + parent.id + '/status', { status });
  expect(await status('coordinating')).toMatchObject({ status: 409, data: { code: 'execution_required' } });
  expect(store.getWorkOrder(parent.id)).toEqual(parent);
  expect(store.listWorkOrderEvents(parent.id)).toEqual([]);
  expect((await api.post(`work-orders/${parent.id}/split/propose`, { items: [] })).status).toBe(400);
  const proposed = await api.post(`work-orders/${parent.id}/split/propose`, proposal);
  expect(proposed.status).toBe(200);
  const planHash = ((proposed.data.parent as { splitPlan?: { planHash?: string } } | undefined)?.splitPlan?.planHash);
  const applied = await api.post(`work-orders/${parent.id}/split/apply`, {
    idempotencyKey: 'api-1', expectedPlanHash: planHash, dispatch: false,
  });
  expect(applied.status).toBe(200);
  const { parent: coordinating, children: [first, second] } = applied.data as {
    parent: WorkOrderRecord; children: [WorkOrderRecord, WorkOrderRecord];
  };
  const childId = first.id;
  expect(await status('collected')).toMatchObject({ status: 409, data: { code: 'kind_required' } });
  expect(await status('shipped')).toMatchObject({ status: 409, data: { code: 'open_children' } });
  expect(await api.post('work-orders/' + second.id + '/kind', { kind: 'feedback', dispatch: true }))
    .toMatchObject({ status: 409, data: { code: 'dependency_not_shipped' } });
  expect(store.getWorkOrder(parent.id)).toEqual(coordinating);
  expect(store.getWorkOrder(second.id)).toEqual(second);
  expect((await api.get(`work-orders/${parent.id}`)).data.splitChildren).toEqual(expect.arrayContaining([expect.objectContaining({ id: childId })]));

  const frozen = transitionWorkOrder(store, {
    id: parent.id, appId: parent.appId, title: parent.title, track: parent.track,
    status: 'coordinating', manualControl: true,
  }, { expectedEpoch: store.getWorkOrder(parent.id)!.executionEpoch });
  transitionWorkOrder(store, {
    id: childId, appId: parent.appId, title: '修复 a', track: 'B', status: 'needs_human', workerError: '卡住',
  }, { expectedEpoch: store.getWorkOrder(childId)!.executionEpoch });
  expect(store.getWorkOrder(parent.id)).toMatchObject({ status: frozen.status, manualControl: true });
  expect(store.getWorkOrder(parent.id)!.workerError).toBeNull();

  const rolledBack = await api.post(`work-orders/${parent.id}/split/rollback`, {});
  expect(rolledBack.status).toBe(200);
  expect(store.getWorkOrder(childId)).toBeNull();
});

test('worker protocol accepts a structured split proposal and rejects invalid items', () => {
  const block = (items: unknown[]) => '调查完成。\n\n```shipbox-worker\n' + JSON.stringify({
    version: 1, action: 'split_proposal', userSummary: '已整理拆分清单', splitItems: items,
  }) + '\n```';
  const valid = parseWorkerProtocol(block([spawnItem('a'), spawnItem('b'), backlogItem('c')]));
  expect(valid.kind).toBe('valid');
  expect(valid.kind === 'valid' && valid.result.action).toBe('split_proposal');
  expect(parseWorkerProtocol(block([spawnItem('a')])).kind).toBe('invalid');
  expect(parseWorkerProtocol(block([spawnItem('a', { scopePaths: [] }), backlogItem('c')])).kind).toBe('invalid');
});

test('split children can run while sibling concurrency and terminal parent guards hold', async () => {
  using store = new TestStore();
  const parent = seedParent(store);
  proposeSplit(store, { workOrderId: parent.id, plan: plan([spawnItem('a'), spawnItem('b')]) });
  const sequential = applySplit(store, { workOrderId: parent.id, expectedPlanHash: savedHash(store, parent.id) });
  const first = claimWorkOrderExecution(store, sequential.children[0]!.id, {
    ownerKind: 'acp', trigger: 'initial', expectedEpoch: sequential.children[0]!.executionEpoch, status: 'in_progress',
  });
  expect(first.status).toBe('in_progress');
  expect(() => claimWorkOrderExecution(store, sequential.children[1]!.id, {
    ownerKind: 'acp', trigger: 'initial', expectedEpoch: sequential.children[1]!.executionEpoch, status: 'in_progress',
  })).toThrow(/顺序拆分子单需等待/);
  expect(() => transitionWorkOrder(store, {
    id: parent.id, appId: parent.appId, title: parent.title, track: parent.track,
    status: 'shipped', resolutionKind: 'manual_closed',
  }, { expectedEpoch: store.getWorkOrder(parent.id)!.executionEpoch })).toThrow(/未结束子单/);

  using parallelStore = new TestStore();
  parallelStore.seed('wo_parallel_parent', 'ready_review', {
    primaryThreadId: 'fb_parallel', threadIds: ['fb_parallel'], acceptance: '并行验收', triageRoute: 'auto_acp',
  });
  proposeSplit(parallelStore, {
    workOrderId: 'wo_parallel_parent',
    plan: plan([spawnItem('a'), spawnItem('b'), spawnItem('c')]),
  });
  const parallel = applySplit(parallelStore, { workOrderId: 'wo_parallel_parent', mode: 'parallel', expectedPlanHash: savedHash(parallelStore, 'wo_parallel_parent') });
  const claimedIds: string[] = [];
  for (const child of parallel.children) {
    claimWorkOrderExecution(parallelStore, child.id, {
      ownerKind: 'acp', trigger: 'initial', expectedEpoch: child.executionEpoch, status: 'in_progress',
    });
    claimedIds.push(child.id);
  }
  expect(claimedIds).toHaveLength(3);
});

test('rollback refuses children with execution evidence and started split requirements', () => {
  using store = new TestStore();
  const parent = seedParent(store);
  proposeSplit(store, { workOrderId: parent.id, plan: plan([spawnItem('a'), spawnItem('b'), backlogItem('c')]) });
  const applied = applySplit(store, { workOrderId: parent.id, expectedPlanHash: savedHash(store, parent.id) });
  const child = applied.children[0]!;
  transitionWorkOrder(store, {
    id: child.id, appId: parent.appId, title: child.title, track: child.track,
    status: 'ready_review', worktreePath: '/tmp/split-child-evidence', workerSummary: '已有改动',
  }, { expectedEpoch: store.getWorkOrder(child.id)!.executionEpoch });
  expect(() => rollbackSplit(store, { workOrderId: parent.id })).toThrow(/已有执行、备注或交付记录/);
  expect(store.getWorkOrder(child.id)).not.toBeNull();
  expect(store.getWorkOrder(applied.requirements[0]!.id)).not.toBeNull();

  using reqStore = new TestStore();
  const reqParent = seedParent(reqStore);
  proposeSplit(reqStore, { workOrderId: reqParent.id, plan: plan([backlogItem('c'), backlogItem('d')]) });
  const reqApplied = applySplit(reqStore, { workOrderId: reqParent.id, expectedPlanHash: savedHash(reqStore, reqParent.id) });
  const requirement = reqApplied.requirements[0]!;
  claimWorkOrderExecution(reqStore, requirement.id, {
    ownerKind: 'acp', trigger: 'initial', expectedEpoch: requirement.executionEpoch, status: 'in_progress',
  });
  expect(() => rollbackSplit(reqStore, { workOrderId: reqParent.id })).toThrow(/已开始处理/);
  expect(reqStore.getWorkOrder(requirement.id)).not.toBeNull();
});

test('apply binds approval to stored plan and idempotency key to request content; stale preflight does not cancel', async () => {
  using store = new TestStore();
  const parent = seedParent(store);
  const existing = store.seed('wo_existing', 'in_progress', { title: '已有修复' });
  const observed = plan([
    { localKey: 'a', action: 'link_existing', title: '已有修复', targetWorkOrderId: existing.id },
    backlogItem('c'),
  ]);
  proposeSplit(store, { workOrderId: parent.id, plan: observed });
  const changed = plan([
    { localKey: 'a', action: 'link_existing', title: '已有修复', targetWorkOrderId: existing.id },
    backlogItem('d'),
  ]);
  expect(() => applySplit(store, { workOrderId: parent.id, items: changed, expectedPlanHash: changed.planHash }))
    .toThrow(/已发生变化/);
  const applied = applySplit(store, { workOrderId: parent.id, idempotencyKey: 'obs-1', expectedPlanHash: observed.planHash });
  expect(applied.alreadyApplied).toBe(false);
  expect(() => applySplit(store, { workOrderId: parent.id, items: changed, idempotencyKey: 'obs-1' }))
    .toThrow(/另一份拆分方案/);
  transitionWorkOrder(store, {
    id: parent.id, appId: parent.appId, title: parent.title, track: parent.track,
    status: 'shipped', resolutionKind: 'manual_closed',
  }, { expectedEpoch: store.getWorkOrder(parent.id)!.executionEpoch });
  const replay = applySplit(store, { workOrderId: parent.id, idempotencyKey: 'obs-1', expectedPlanHash: observed.planHash });
  expect(replay.alreadyApplied).toBe(true);
  expect(replay.linked.map(o => o.id)).toEqual([existing.id]);

  using cancelStore = new TestStore();
  const activeParent = seedParent(cancelStore);
  const activePlan = plan([spawnItem('a'), spawnItem('b')]);
  proposeSplit(cancelStore, { workOrderId: activeParent.id, plan: activePlan });
  claimWorkOrderExecution(cancelStore, activeParent.id, {
    ownerKind: 'acp', trigger: 'initial', expectedEpoch: cancelStore.getWorkOrder(activeParent.id)!.executionEpoch, status: 'in_progress',
  });
  let cancelled = 0;
  const workerManager = {
    isRunning: () => true,
    cancelWorkOrder: async () => { cancelled++; return { cancelled: true, workOrder: null }; },
  } as never;
  await expect(splitWorkOrderAction({
    workOrderId: activeParent.id, store: cancelStore, logger: silentLogger, action: 'apply',
    workerManager, expectedPlanHash: 'stale-hash',
  })).rejects.toThrow(/已变化/);
  expect(cancelled).toBe(0);
  expect(cancelStore.getWorkOrder(activeParent.id)!.activeRunId).toBeTruthy();

  using modeStore = new TestStore();
  const modeParent = seedParent(modeStore);
  const dependentPlan = plan([
    spawnItem('a', { dependsOn: ['b'] }),
    spawnItem('b'),
  ]);
  proposeSplit(modeStore, { workOrderId: modeParent.id, plan: dependentPlan });
  claimWorkOrderExecution(modeStore, modeParent.id, {
    ownerKind: 'acp', trigger: 'initial', expectedEpoch: modeStore.getWorkOrder(modeParent.id)!.executionEpoch, status: 'in_progress',
  });
  let modeCancelled = 0;
  const modeManager = {
    isRunning: () => true,
    cancelWorkOrder: async () => { modeCancelled++; return { cancelled: true, workOrder: null }; },
  } as never;
  await expect(splitWorkOrderAction({
    workOrderId: modeParent.id, store: modeStore, logger: silentLogger, action: 'apply',
    workerManager: modeManager, mode: 'parallel', expectedPlanHash: savedHash(modeStore, modeParent.id),
  })).rejects.toThrow(/只能顺序执行/);
  expect(modeCancelled).toBe(0);
  expect(modeStore.getWorkOrder(modeParent.id)!.activeRunId).toBeTruthy();
});

test('legacy applied split plans can be replayed and rolled back without new mandatory fields', () => {
  using store = new TestStore();
  const legacyPlan = {
    version: 1 as const,
    items: [{ localKey: 'a', action: 'spawn_ticket' as const, title: '旧子单', acceptance: '旧验收' }],
    appliedKey: 'legacy-key',
    appliedAt: '2026-12-18T00:00:00.000Z',
    applied: [{ localKey: 'a', workOrderId: 'wo_legacy_c1' }],
  };
  const parent = store.seed('wo_legacy_parent', 'coordinating', {
    primaryThreadId: 'fb_legacy', threadIds: ['fb_legacy'], splitPlan: legacyPlan, splitMode: 'sequential',
  });
  store.seed('wo_legacy_c1', 'queued', { parentId: parent.id, childSeq: 1, title: '旧子单', acceptance: '旧验收' });
  const replay = applySplit(store, { workOrderId: parent.id, idempotencyKey: 'legacy-key' });
  expect(replay.alreadyApplied).toBe(true);
  expect(replay.children.map(c => c.id)).toEqual(['wo_legacy_c1']);
  const rolled = rollbackSplit(store, { workOrderId: parent.id });
  expect(rolled.removed).toEqual(['wo_legacy_c1']);
  expect(store.getWorkOrder('wo_legacy_c1')).toBeNull();
  expect(store.getWorkOrder(parent.id)).toMatchObject({ status: 'ready_review', splitPlan: null });
});

test('reconciler resumes auto-dispatch queued split children but leaves manual dispatch queued', async () => {
  using store = new TestStore();
  const parent = seedParent(store);
  proposeSplit(store, { workOrderId: parent.id, plan: plan([spawnItem('a'), spawnItem('b')]) });
  const auto = applySplit(store, { workOrderId: parent.id, autoDispatch: true, expectedPlanHash: savedHash(store, parent.id) });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'split-child-resume-'));
  try {
    const resumed: string[] = [];
    const reconciler = new DaemonReconciler({
      store, inbox: null, homeDir: dir, logger: silentLogger, isWorkerActive: () => false, rexGraceMs: 0,
      resumeQueuedWorkOrder: async wo => { resumed.push(wo.id); return true; },
    });
    expect(await reconciler.reconcileOrphanedWorkers(false)).toBe(0);
    expect(resumed).toContain(auto.children[0]!.id);

    using manualStore = new TestStore();
    const manualParent = seedParent(manualStore);
    proposeSplit(manualStore, { workOrderId: manualParent.id, plan: plan([spawnItem('a'), spawnItem('b')]) });
    applySplit(manualStore, { workOrderId: manualParent.id, autoDispatch: false, expectedPlanHash: savedHash(manualStore, manualParent.id) });
    const manualResumed: string[] = [];
    const manualReconciler = new DaemonReconciler({
      store: manualStore, inbox: null, homeDir: dir, logger: silentLogger, isWorkerActive: () => false, rexGraceMs: 0,
      resumeQueuedWorkOrder: async wo => { manualResumed.push(wo.id); return true; },
    });
    expect(await manualReconciler.reconcileOrphanedWorkers(false)).toBe(0);
    expect(manualResumed).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('rollback preserves child operator notes and historical shipped then reopened evidence', () => {
  using store = new TestStore();
  const parent = seedParent(store);
  proposeSplit(store, { workOrderId: parent.id, plan: plan([spawnItem('a'), spawnItem('b')]) });
  const applied = applySplit(store, { workOrderId: parent.id, expectedPlanHash: savedHash(store, parent.id) });
  const child = applied.children[0]!;
  store.operatorNotes.add(child.id, '人工备注需保留');
  expect(() => rollbackSplit(store, { workOrderId: parent.id })).toThrow(/备注或交付记录/);
  expect(store.operatorNotes.list(child.id).map(n => n.body)).toEqual(['人工备注需保留']);

  using reopenedStore = new TestStore();
  const reopenedParent = seedParent(reopenedStore);
  proposeSplit(reopenedStore, { workOrderId: reopenedParent.id, plan: plan([spawnItem('a'), spawnItem('b')]) });
  const reopenedApplied = applySplit(reopenedStore, { workOrderId: reopenedParent.id, expectedPlanHash: savedHash(reopenedStore, reopenedParent.id) });
  const shippedChild = reopenedApplied.children[0]!;
  transitionWorkOrder(reopenedStore, {
    id: shippedChild.id, appId: reopenedParent.appId, title: shippedChild.title, track: shippedChild.track,
    status: 'shipped', resolutionKind: 'merged_only',
  }, { expectedEpoch: reopenedStore.getWorkOrder(shippedChild.id)!.executionEpoch });
  transitionWorkOrder(reopenedStore, {
    id: shippedChild.id, appId: reopenedParent.appId, title: shippedChild.title, track: shippedChild.track,
    status: 'needs_human', workerError: 'reopened',
  }, { expectedEpoch: reopenedStore.getWorkOrder(shippedChild.id)!.executionEpoch, reopen: true });
  expect(() => rollbackSplit(reopenedStore, { workOrderId: reopenedParent.id })).toThrow(/交付记录/);
  expect(reopenedStore.listWorkOrderEvents(shippedChild.id).some(e => e.kind === 'shipped')).toBe(true);
  expect(reopenedStore.getWorkOrder(shippedChild.id)).not.toBeNull();
});

test('terminal parent reply with open children rejects before any cloud callback', async () => {
  using store = new TestStore();
  const parent = seedParent(store);
  proposeSplit(store, { workOrderId: parent.id, plan: plan([spawnItem('a'), spawnItem('b')]) });
  applySplit(store, { workOrderId: parent.id, expectedPlanHash: savedHash(store, parent.id) });
  let cloudCalls = 0;
  using api = controlApi(store, {
    replyCloudFeedback: async () => { cloudCalls++; return true; },
  });
  const reply = await api.post(`work-orders/${parent.id}/reply`, { body: '已完成', status: 'shipped' });
  expect(reply.status).toBe(409);
  expect(cloudCalls).toBe(0);
  expect(store.getWorkOrder(parent.id)).toMatchObject({ status: 'coordinating' });

  const kind = await api.post(`work-orders/${parent.id}/kind`, { kind: 'requirement' });
  expect(kind.status).toBe(409);
  expect(store.getWorkOrder(parent.id)!.kind).toBe('feedback');
});

test('generated and explicit dedupe key collisions reject the whole split atomically', () => {
  using store = new TestStore();
  const parent = seedParent(store);
  const collision = plan([
    spawnItem('a', { dedupeKey: undefined, scopePaths: ['src/a'] }),
    spawnItem('b', { dedupeKey: 'wo_parent:a', scopePaths: ['src/b'] }),
  ]);
  expect(() => proposeSplit(store, { workOrderId: parent.id, plan: collision })).toThrow(/有效去重键/);
  expect(store.listChildWorkOrders(parent.id)).toEqual([]);
  expect(store.getWorkOrder(parent.id)!.splitPlan).toBeNull();
  expect(store.getWorkOrder(parent.id)).toMatchObject({ status: 'ready_review' });
});

test('schema upgrade migrates colliding legacy parent-local split keys before creating unique index', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'split-legacy-keys-'));
  const dbPath = path.join(dir, 'legacy.db');
  try {
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE work_orders (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
      track TEXT NOT NULL, parent_id TEXT, split_dedupe_key TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    const now = '2026-12-18T00:00:00.000Z';
    db.run(`INSERT INTO work_orders (id, app_id, title, status, track, parent_id, split_dedupe_key, created_at, updated_at)
      VALUES ('wo_a','demo','A','queued','B','wo_p1','a',?,?), ('wo_b','demo','B','queued','B','wo_p2','a',?,?)`, [now, now, now, now]);
    initStoreSchema(db);
    const keys = db.query<{ id: string; key: string }, []>('SELECT id, split_dedupe_key AS key FROM work_orders ORDER BY id').all();
    expect(keys).toHaveLength(2);
    expect(new Set(keys.map(row => row.key)).size).toBe(2);
    expect(keys.find(row => row.id === 'wo_a')!.key).toBe('a');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('children questions aggregate only after active siblings quiesce', () => {
  using store = new TestStore();
  const parent = seedParent(store);
  proposeSplit(store, { workOrderId: parent.id, plan: plan([spawnItem('a'), spawnItem('b'), backlogItem('c')]) });
  const applied = applySplit(store, { workOrderId: parent.id, mode: 'parallel', expectedPlanHash: savedHash(store, parent.id) });
  const [first, second] = applied.children;
  claimWorkOrderExecution(store, first!.id, {
    ownerKind: 'acp', trigger: 'initial', expectedEpoch: first!.executionEpoch, status: 'in_progress',
  });
  transitionWorkOrder(store, {
    id: second!.id, appId: parent.appId, title: second!.title, track: second!.track,
    status: 'needs_info', pendingQuestion: { body: '门店范围怎么选？', quickReplies: ['指定门店', '全部门店'] },
    workerSummary: '等待确认',
  }, { expectedEpoch: store.getWorkOrder(second!.id)!.executionEpoch });
  expect(store.getWorkOrder(parent.id)!.status).toBe('coordinating');
  transitionWorkOrder(store, {
    id: first!.id, appId: parent.appId, title: first!.title, track: first!.track, status: 'shipped', resolutionKind: 'manual_closed',
  }, { expectedEpoch: store.getWorkOrder(first!.id)!.executionEpoch });
  const updated = store.getWorkOrder(parent.id)!;
  expect(updated.status).toBe('needs_human');
  expect(updated.coordinationReason).toBe('clarification_ready');
  expect(updated.outboundDraft).toContain('[Q1]');
  expect(updated.outboundDraft).toContain('门店范围怎么选？');
});

test('sequential dispatch pauses on unshipped upstream, surfaces needs_info drafts, and syncs Rex takeover', async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'split-seq-workflow-'));
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  mkdirSync(path.join(homeDir, '.config/shipbox'), { recursive: true });
  const hooksPath = path.join(homeDir, 'hooks.ts');
  writeFileSync(hooksPath, 'export default { onHandoff: async () => ({ handled: true, targetRef: "block:rex1" }) };\n');
  writeFileSync(path.join(homeDir, '.config/shipbox/daemon.json'), JSON.stringify({
    mode: 'acp-triage', repoPaths: { demo: repoRoot }, hooksModule: hooksPath,
    dispatch: { runner: 'agy-acp', allowAutoShip: false, maxConcurrentWorkers: 2 },
  }));
  const started: string[] = [];
  const fake = mockAcp(async ({ cwd }) => {
    const id = path.basename(cwd);
    started.push(id);
    if (id.includes('ask')) {
      return { text: '```shipbox-worker\n{"version":1,"action":"needs_info","needsInfo":{"body":"包含停用账号吗？","quickReplies":["是","否"]}}\n```' };
    }
    writeFileSync(path.join(cwd, `${id}.txt`), `${id}\n`);
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['commit', '-m', id], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.com' } });
    return { text: '```shipbox-worker\n{"version":1,"action":"deliver","userSummary":"已完成"}\n```' };
  });
  using store = new TestStore();
  const mgr = new AcpWorkerManager({ homeDir, store, logger: silentLogger, spawnImpl: fake.spawnImpl, agyBin: '/mock/agy', allowAutoShip: false });
  try {
    const parent = seedParent(store, { id: 'wo_dep', appId: 'demo', primaryThreadId: 'fb_dep', threadIds: ['fb_dep'] });
    proposeSplit(store, {
      workOrderId: parent.id,
      plan: plan([
        spawnItem('a', { scopePaths: ['src/shared'] }),
        spawnItem('b', { scopePaths: ['src/shared'], dependsOn: ['a'] }),
      ]),
    });
    const res = await splitWorkOrderAction({
      workOrderId: parent.id, store, logger: silentLogger, homeDir, action: 'apply',
      mode: 'sequential', dispatch: true, background: false, expectedPlanHash: savedHash(store, parent.id), workerManager: mgr,
    });
    expect(started).toEqual([res.children[0]!.id]);
    expect(store.getWorkOrder(res.children[0]!.id)?.status).toBe('ready_review');
    expect(store.getWorkOrder(res.children[1]!.id)?.status).toBe('queued');

    const askParent = seedParent(store, { id: 'wo_ask', appId: 'demo', primaryThreadId: 'fb_ask', threadIds: ['fb_ask'] });
    proposeSplit(store, { workOrderId: askParent.id, plan: plan([spawnItem('x', { title: '追问子单 X', dedupeKey: 'ask:x' }), spawnItem('y', { title: '排队子单 Y', dedupeKey: 'ask:y' })]) });
    const askApplied = applySplit(store, { workOrderId: askParent.id, mode: 'sequential', autoDispatch: false, expectedPlanHash: savedHash(store, askParent.id) });
    await triggerWorkOrderAcpWorker({ workOrderId: askApplied.children[0]!.id, store, logger: silentLogger, homeDir, workerManager: mgr, background: false });
    expect(store.getWorkOrder(askParent.id)).toMatchObject({ status: 'needs_human', coordinationReason: 'clarification_ready' });
    expect(store.getWorkOrder(askParent.id)?.outboundDraft).toContain('包含停用账号吗？');

    const triage = createAcpTriagePlugin({ homeDir, loadGlobalConfig: createDefaultGlobalConfig, loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { demo: repoRoot } }) });
    await triage.triage!(makeEvent(1, { appId: 'demo', threadId: 'fb_ask', eventType: 'feedback.replied', payload: { bodyPreview: 'Q1 包含' } }), { store, logger: silentLogger, dryRun: false });
    expect(store.getWorkOrder(askParent.id)?.status).toBe('needs_human');
    expect(() => rollbackSplit(store, { workOrderId: askParent.id })).toThrow(/不能回滚/);

    await attachWorkOrderRex({ workOrderId: askApplied.children[0]!.id, store, logger: silentLogger, homeDir, workerManager: mgr });
    expect(store.getWorkOrder(askParent.id)).toMatchObject({ status: 'coordinating', workerError: null });
  } finally {
    await mgr.dispose();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('reverse sequential DAG remains resumable, scope paths normalize idempotently, and duplicate title check ignores case', async () => {
  expect(normalizeScopePath('! /')).toBe('!');
  expect(normalizeScopePath(normalizeScopePath('a /b/'))).toBe('a/b');
  expect(() => normalizeScopePath('a/.. /b')).toThrow(SplitError);

  using store = new TestStore();
  store.seed('wo_case', 'queued', { title: 'Fix Header' });
  const parent = seedParent(store);
  expect(() => proposeSplit(store, {
    workOrderId: parent.id,
    plan: plan([spawnItem('a', { title: 'fix header' }), spawnItem('b', { title: 'Other' })]),
  })).toThrow(/标题重复/);

  proposeSplit(store, {
    workOrderId: parent.id,
    plan: plan([spawnItem('a', { scopePaths: ['src/shared'], dependsOn: ['b'] }), spawnItem('b', { scopePaths: ['src/shared'] })]),
  });
  const applied = applySplit(store, { workOrderId: parent.id, mode: 'sequential', autoDispatch: true, expectedPlanHash: savedHash(store, parent.id) });
  const [first, second] = applied.children;
  transitionWorkOrder(store, { id: second!.id, appId: parent.appId, title: second!.title, track: second!.track, status: 'needs_info', pendingQuestion: { body: '确认？', quickReplies: [] } }, { expectedEpoch: second!.executionEpoch });
  transitionWorkOrder(store, { id: second!.id, appId: parent.appId, title: second!.title, track: second!.track, status: 'queued', pendingQuestion: null }, { expectedEpoch: store.getWorkOrder(second!.id)!.executionEpoch });
  expect(store.getWorkOrder(parent.id)?.status).toBe('coordinating');
  expect(first!.childSeq).toBe(1);
});

test('a daemon that stops or drains leaves the next split child queued for its successor', async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-split-drain-'));
  const repoRoot = path.join(homeDir, 'repo');
  const dbPath = path.join(homeDir, 'daemon.db');
  initGitRepo(repoRoot);
  saveDaemonLocalConfig({
    mode: 'acp-triage', repoPaths: { 'shop-web': repoRoot }, dispatch: { runner: 'agy-acp', allowAutoShip: false },
  }, resolveDaemonConfigPath(homeDir));
  let paused = false;
  const started: string[] = [];
  using store = new TestStore(dbPath);
  const fake = mockAcp(({ cwd }) => {
    const child = store.getWorkOrder(path.basename(cwd))!;
    started.push(child.id);
    // The restart is requested while this child runs, and the child ends before the daemon does.
    paused = true;
    const { id, appId, title, track } = child;
    transitionWorkOrder(store, { id, appId, title, track, status: 'dropped' }, { expectedEpoch: child.executionEpoch });
    return { text: 'Done.' };
  });
  const workerManager = new AcpWorkerManager({ homeDir, store, logger: silentLogger, spawnImpl: fake.spawnImpl, agyBin: '/mock/agy' });
  try {
    const { id: workOrderId } = seedParent(store);
    const { children } = await splitWorkOrderAction({
      workOrderId, store, logger: silentLogger, homeDir, workerManager, action: 'apply', mode: 'sequential',
      plan: plan([spawnItem('a'), spawnItem('b')]), background: false, paused: () => paused,
    });
    expect(store.getWorkOrder(children[0]!.id)?.status).toBe('dropped');
    const waiting = () => ({ started, next: store.getWorkOrder(children[1]!.id)?.status, runs: store.runs.list(children[1]!.id).length });
    const untouched: ReturnType<typeof waiting> = { started: [children[0]!.id], next: 'queued', runs: 0 };
    expect(waiting()).toEqual(untouched);

    await runShipboxDaemon({
      baseUrl: 'http://127.0.0.1:9', adminToken: 'test', homeDir, dbPath, httpPort: 0, noRex: true, logger: silentLogger,
      execCmd: async () => ({ exitCode: 1, stdout: '', stderr: '' }), signal: AbortSignal.abort(),
    });
    expect(waiting()).toEqual(untouched);
  } finally {
    await workerManager.dispose();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

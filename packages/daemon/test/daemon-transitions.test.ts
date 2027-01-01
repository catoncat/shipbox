import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DaemonStore } from '../src/store';
import { closeWorkOrderAndSyncCloud } from '../src/cloud-outbox';
import {
  assertExecutionOwner, claimWorkOrderExecution, ExecutionOwnershipError, transitionWorkOrder, updateWorkOrderMetadata,
} from '../src/work-order-transitions';

const order = { id: 'example', appId: 'demo', title: 'Retry order', status: 'queued', track: 'A' } as const;
const initial = { ownerKind: 'acp', trigger: 'initial', expectedEpoch: 0, status: 'in_progress' } as const;
const stores: DaemonStore[] = [];
const open = (file = ':memory:') => {
  const store = new DaemonStore(file);
  stores.push(store);
  return store;
};
let temp: string | undefined;
afterEach(() => {
  while (stores.length) stores.pop()!.close();
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = undefined;
});

test('two connections cannot claim the same epoch or close and notify after a takeover', async () => {
  temp = mkdtempSync(path.join(tmpdir(), 'shipbox-claim-'));
  const file = path.join(temp, 'test.sqlite');
  const first = open(file), second = open(file);
  const created = transitionWorkOrder(first, { ...order, threadIds: ['a'] });
  const snapshot = second.getWorkOrder(order.id)!;
  const worker = claimWorkOrderExecution(first, order.id, { ...initial, expectedEpoch: created.executionEpoch });
  expect(worker.executionEpoch).toBe(1);
  expect(() => claimWorkOrderExecution(second, order.id, {
    ...initial, ownerKind: 'sidecar', expectedEpoch: snapshot.executionEpoch,
  })).toThrow(ExecutionOwnershipError);
  expect(second.runs.list(order.id)).toHaveLength(1);
  expect(assertExecutionOwner(second, order.id, 1)).toEqual(worker);

  const promptId = first.promptLedger.start(order.id, 'resumed', 'worker', Date.now() - 1000, worker.activeRunId!);
  const rex = claimWorkOrderExecution(second, order.id, {
    ownerKind: 'rex', ownerRef: 'block:1', trigger: 'rex', expectedEpoch: worker.executionEpoch, acpSessionId: 'resumed',
  });
  expect(rex).toMatchObject({ executionEpoch: 2, sessionRef: 'block:1', manualControl: true });
  const boundary = Date.parse(rex.updatedAt);
  expect(first.promptLedger.finishWindow(promptId, boundary + 100)).toBe(boundary - 1);
  expect(first.promptLedger.recent(0, Date.now())).toMatchObject([
    { sessionId: 'resumed', orderId: order.id, start: boundary }, { id: promptId, end: boundary - 1 },
  ]);
  expect(first.runs.get(worker.activeRunId!)).toMatchObject({ status: 'cancelled', endedAt: rex.updatedAt });
  expect(() => assertExecutionOwner(first, order.id, 1)).toThrow(ExecutionOwnershipError);
  expect(() => transitionWorkOrder(first, { ...order, status: 'needs_human' }, { expectedEpoch: 1 })).toThrow(ExecutionOwnershipError);
  expect(() => updateWorkOrderMetadata(first, order.id, { workerModel: 'stale' }, 1)).toThrow(ExecutionOwnershipError);
  expect(() => updateWorkOrderMetadata(first, order.id, { workerError: 'unowned' })).toThrow(ExecutionOwnershipError);
  await expect(closeWorkOrderAndSyncCloud({
    store: first, workOrder: worker, status: 'shipped', resolutionKind: 'deployed',
    updateStatusPayload: { status: 'resolved' },
  })).rejects.toThrow(ExecutionOwnershipError);
  expect(first.listOutbox()).toEqual([]);
  expect(first.getWorkOrder(order.id)).toEqual(rex);
  expect(first.listWorkOrderEvents(order.id).map(e => e.kind)).toEqual(['created', 'run_started', 'rex_attached']);
});

test('terminal resolution is immutable until explicit reopen, including Rex inspection', () => {
  const store = open();
  transitionWorkOrder(store, order);
  expect(() => transitionWorkOrder(store, { ...order, status: 'verifying' })).toThrow(/Invalid/);
  expect(() => transitionWorkOrder(store, { ...order, status: 'shipped' })).toThrow(/resolutionKind/);
  expect(() => transitionWorkOrder(store, { ...order, resolutionKind: 'deployed' })).toThrow(/resolutionKind/);
  const closed = transitionWorkOrder(store, {
    ...order, status: 'shipped', resolutionKind: 'deployed', deliveryGit: 'sha', manualControl: true,
    proof: { commitSha: 'sha', tier: 'L0', outcome: 'passed', route: '/', role: 'user', screenshots: [], verifiedAt: 'now' },
  });
  expect(closed).toMatchObject({ activeRunId: null, manualControl: false, resolutionKind: 'deployed' });
  expect(() => claimWorkOrderExecution(store, order.id, initial)).toThrow(ExecutionOwnershipError);
  expect(() => transitionWorkOrder(store, order)).toThrow(/terminal/);
  expect(() => transitionWorkOrder(store, { ...order, status: 'dropped' }, { reopen: true })).toThrow(/terminal/);
  expect(() => transitionWorkOrder(store, { ...order, status: 'shipped', resolutionKind: 'manual_closed' })).toThrow(/terminal/);
  const inspected = transitionWorkOrder(store, { ...order, status: 'shipped', sessionRef: 'block:inspect' }, { eventKind: 'rex_attached' });
  expect(inspected).toMatchObject({ sessionRef: 'block:inspect', resolutionKind: 'deployed', activeRunId: null });
  expect(store.getDeliveryGit(order.appId, order.id)).toBe('sha');
  const reopened = transitionWorkOrder(store, order, { reopen: true });
  expect(reopened).toMatchObject({ resolutionKind: null, proof: null, activeRunId: null });
  expect(() => transitionWorkOrder(store, { ...order, status: 'dropped' }, { expectedEpoch: closed.executionEpoch }))
    .toThrow(ExecutionOwnershipError);
  transitionWorkOrder(store, { ...order, status: 'shipped', resolutionKind: 'answered_no_code' });
  expect(store.getDeliveryGit(order.appId, order.id)).toBeNull();
  expect(store.listWorkOrderEvents(order.id).map(e => e.kind)).toEqual(['created', 'shipped', 'rex_attached', 'reopened', 'shipped']);
});

test('reopening a dropped work order starts a rework run', () => {
  const store = open();
  const commit = '1'.repeat(40);
  transitionWorkOrder(store, { ...order, summaryCommitSha: commit });
  expect(transitionWorkOrder(store, { ...order, status: 'dropped' }).summaryCommitSha).toBe(commit);
  const reopened = transitionWorkOrder(store, order, { reopen: true });
  expect(reopened.summaryCommitSha).toBeNull();
  const claimed = claimWorkOrderExecution(store, order.id, {
    ownerKind: 'acp', trigger: 'followup', expectedEpoch: reopened.executionEpoch, status: 'in_progress',
  });
  expect(store.runs.list(order.id)).toMatchObject([{ runId: claimed.activeRunId, trigger: 'rework' }]);
});

test('failed outbox insertion rolls back the status, event, run and previously queued threads together', async () => {
  const store = open();
  transitionWorkOrder(store, { ...order, primaryThreadId: 'primary', threadIds: ['primary'] });
  const worker = claimWorkOrderExecution(store, order.id, initial);
  store.linkThreadToWorkOrder(order.id, 'secondary');
  const opts = {
    store, workOrder: worker, status: 'shipped', resolutionKind: 'answered_no_code',
    updateStatusPayload: { status: 'resolved' }, primaryReplyPayload: { body: 'Answered' }, updateStatusSecondaryOnly: true,
  } as const;
  const enqueue = store.enqueueOutbox.bind(store);
  store.enqueueOutbox = input => {
    if (input.threadId === 'secondary') throw new Error('outbox unavailable');
    return enqueue(input);
  };
  await expect(closeWorkOrderAndSyncCloud(opts)).rejects.toThrow('outbox unavailable');
  expect(store.getWorkOrder(order.id)).toMatchObject({ status: 'in_progress', activeRunId: worker.activeRunId });
  expect(store.listOutbox()).toEqual([]);
  expect(store.runs.get(worker.activeRunId!)?.endedAt).toBeNull();
  expect(store.listWorkOrderEvents().map(e => e.kind)).toEqual(['created', 'run_started']);
  store.enqueueOutbox = enqueue;
  const { workOrder, threadIds } = await closeWorkOrderAndSyncCloud(opts);
  expect(workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'answered_no_code', activeRunId: null });
  expect(threadIds).toEqual(['primary', 'secondary']);
  expect(store.listOutbox().map(e => [e.threadId, e.action])).toEqual([['primary', 'reply'], ['secondary', 'update_status']]);
});

test('close retires old progress and reopen retires its undelivered reply', async () => {
  const store = open();
  const worker = transitionWorkOrder(store, { ...order, primaryThreadId: 'fb', threadIds: ['fb'] });
  const progress = store.enqueueOutbox({
    workOrderId: worker.id, threadId: 'fb', action: 'update_status', payload: { status: 'in_progress' },
  });
  const { workOrder } = await closeWorkOrderAndSyncCloud({
    store, workOrder: worker, status: 'shipped', resolutionKind: 'answered_no_code',
    primaryReplyPayload: { body: 'No action required', status: 'resolved' },
  });
  expect(store.claimOutbox(progress, Date.now())).toBeNull();
  expect(store.listDueOutbox().map(r => r.action)).toEqual(['reply']);
  transitionWorkOrder(store, order, { expectedEpoch: workOrder.executionEpoch, reopen: true });
  expect(store.listDueOutbox()).toEqual([]);
  expect(store.listOutbox().map(r => r.status)).toEqual(['superseded', 'superseded']);
});

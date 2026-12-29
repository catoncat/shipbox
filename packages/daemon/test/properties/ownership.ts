import assert from 'node:assert/strict';
import fc from 'fast-check';
import { DaemonReconciler } from '../../src/reconciler';
import { DaemonStore } from '../../src/store';
import { WORK_ORDER_STATUSES, type ResolutionKind } from '../../src/types';
import { applyReportedStatus, canCloudStatusOverwriteLocal, readWorkOrderCycleHistory } from '../../src/work-order-state';
import {
  claimWorkOrderExecution, ExecutionOwnershipError, isTerminalWorkOrderStatus, transitionWorkOrder, updateWorkOrderMetadata,
} from '../../src/work-order-transitions';

const resolutions = ['deployed', 'merged_only', 'answered_no_code', 'cloud_resolved', 'manual_closed'] as const satisfies readonly ResolutionKind[];
const isShippedAs = (kind: ResolutionKind) => (resolutions as readonly ResolutionKind[]).includes(kind);
const step = fc.oneof(
  fc.record({ op: fc.constant('claim' as const), ownerKind: fc.constantFrom(...['acp', 'sidecar', 'rex', 'manual'] as const), queued: fc.boolean() }),
  fc.record({ op: fc.constant('finish' as const), status: fc.constantFrom(...['needs_human', 'ready_review', 'needs_info', 'dropped', 'shipped'] as const),
    resolution: fc.constantFrom(...resolutions), failed: fc.boolean() }),
  fc.record({ op: fc.constant('reported' as const), status: fc.constantFrom(...['shipped', 'dropped', 'needs_info'] as const),
    source: fc.constantFrom(...['manual_closed', 'cloud_resolved'] as const) }),
  fc.record({ op: fc.constant('cloud' as const), status: fc.constantFrom(...['open', 'needs_info', 'resolved', 'wontfix'] as const),
    kind: fc.constantFrom(...['feedback', 'requirement'] as const), pending: fc.boolean() }),
  fc.record({ op: fc.constant('deliver' as const), sameTimestamp: fc.boolean() }),
  fc.record({ op: fc.constant('undo' as const) }),
  fc.record({ op: fc.constant('bill' as const), cents: fc.integer({ min: 1, max: 400 }) }),
  fc.record({ op: fc.constant('stale' as const), status: fc.constantFrom(...WORK_ORDER_STATUSES) }),
);

const order = { id: 'wo_sample', appId: 'demo', title: 'Example', track: 'A' } as const;
const { id, appId } = order;
const thread = 'fb_sample';

function snapshot(store: DaemonStore) {
  return [store.getWorkOrder(id), store.runs.list(id), store.listWorkOrderEvents(id), store.listOutbox(), store.deliveries.list(id)];
}

export async function checkOwnership({ runs, seed }: { runs: number; seed: number }) {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 25 }), async steps => {
    const store = new DaemonStore(':memory:');
    const costs = new Map<string, number>();
    const cycle = new Set<string>(), prior = new Set<string>();
    const stamp = new Date().toISOString();
    let undone = false;
    const current = () => store.getWorkOrder(id)!;
    const claim = () => claimWorkOrderExecution(store, id, {
      expectedEpoch: current().executionEpoch, ownerKind: 'acp', trigger: 'initial', status: 'in_progress', manualControl: false,
    });
    try {
      transitionWorkOrder(store, { ...order, status: 'queued', primaryThreadId: thread, threadIds: [thread] });
      for (const [index, action] of steps.entries()) {
        const before = current();
        const closed = isTerminalWorkOrderStatus(before.status);
        const expectedEpoch = before.executionEpoch;
        if (action.op === 'claim') {
          if (closed) transitionWorkOrder(store, { ...order, status: 'queued', updatedAt: stamp }, { reopen: true });
          const manual = action.ownerKind === 'rex' || action.ownerKind === 'manual';
          claimWorkOrderExecution(store, id, {
            expectedEpoch: current().executionEpoch, ownerKind: action.ownerKind, trigger: 'manual',
            status: !manual && action.queued ? 'queued' : 'in_progress', manualControl: manual,
          });
        } else if (action.op === 'stale' && closed && expectedEpoch === 0) {
          assert.throws(claim, ExecutionOwnershipError);
        } else if (action.op === 'stale') {
          if (expectedEpoch === 0) claim();
          const retired = current().executionEpoch - 1, original = snapshot(store);
          assert.throws(() => claimWorkOrderExecution(store, id, {
            ownerKind: 'acp', trigger: 'manual', expectedEpoch: retired,
          }), ExecutionOwnershipError);
          assert.throws(() => transitionWorkOrder(store, { ...order, status: action.status }, { expectedEpoch: retired }), ExecutionOwnershipError);
          assert.throws(() => updateWorkOrderMetadata(store, id, { workerError: 'late' }, retired), ExecutionOwnershipError);
          assert.deepEqual(snapshot(store), original, 'a retired owner changed the order or ledger');
        } else if (action.op === 'finish') {
          const finish = () => transitionWorkOrder(store, {
            ...order, status: action.status, resolutionKind: action.status === 'shipped' ? action.resolution : null,
          }, { expectedEpoch, cancelled: action.failed && action.status === 'needs_human',
            eventKind: action.failed && action.status === 'ready_review' ? 'ship_failed' : undefined });
          if (closed) assert.throws(finish, /terminal/);
          else finish();
        } else if (action.op === 'undo') {
          const undo = () => transitionWorkOrder(store, { ...order, status: 'dropped', resolutionKind: 'undone' }, { expectedEpoch, correctClosure: true });
          if (before.status === 'shipped' && before.resolutionKind === 'deployed') undo();
          else {
            const original = snapshot(store);
            assert.throws(undo, /Only a deployed change/);
            assert.deepEqual(snapshot(store), original);
          }
        } else if (action.op === 'reported') {
          const report = () => applyReportedStatus(store, before, action.status, action.source, 'note');
          if (closed && action.status !== before.status && isTerminalWorkOrderStatus(action.status) && action.source === 'cloud_resolved') {
            assert.throws(report, /terminal/);
          } else {
            const after = report();
            assert.equal(after.status, action.status);
            assert.deepEqual(applyReportedStatus(store, after, action.status, action.source, 'note'), after, 'echo changed an order');
            if (before.status === action.status) assert.deepEqual(after, before);
          }
        } else if (action.op === 'cloud') {
          if (action.pending && !closed) store.enqueueOutbox({ workOrderId: id, threadId: thread, action: 'update_status', payload: { status: 'in_progress' } });
          const pending = store.listOutbox({ status: 'pending' }).some(row => row.payload.status);
          const item = { id: thread, appId, status: action.status, kind: action.kind };
          const reconciler = new DaemonReconciler({
            store, inbox: null, homeDir: '', appId, isWorkerActive: () => Boolean(before.activeRunId),
            listCloudFeedback: async f => f?.kind === item.kind || f?.status === item.status ? [item] : [],
          });
          await reconciler.reconcileCloudClosedStatus();
          const after = current();
          if (pending || closed) assert.deepEqual(after, before, 'cloud overwrote pending or closed work');
          else if (action.status === 'resolved' || action.status === 'wontfix') assert.equal(after.status, action.status === 'resolved' ? 'shipped' : 'dropped');
          else if (before.status !== after.status) assert(canCloudStatusOverwriteLocal(before.status, after.status, before.kind));
          assert.equal(await reconciler.reconcileCloudClosedStatus(), 0, 'cloud did not converge');
        } else if (!closed) {
          const owner = before.activeRunId ? before : claim();
          const runId = owner.activeRunId!;
          if (action.op === 'bill') {
            const cents = (costs.get(runId) ?? 0) + action.cents;
            costs.set(runId, cents);
            const charge = { ...order, status: owner.status, runCostCny: cents / 100 };
            // Worker reports are cumulative. Replaying a receipt must not charge twice.
            for (let i = 0; i < 2; i++) transitionWorkOrder(store, charge, { expectedEpoch: owner.executionEpoch });
          } else {
            const deliveryId = 'commit-' + index;
            const at = action.sameTimestamp ? stamp : new Date().toISOString();
            store.deliveries.save({ deliveryId, workOrderId: id, runId, candidateSha: deliveryId, baseRef: 'main', requiredChecks: [],
              proofCommitSha: null, proofOutcome: null, merged: true, pushed: false, deployed: false, deployCommand: null,
              receipt: null, status: 'succeeded', error: null, startedAt: at, endedAt: at });
            cycle.add(deliveryId);
          }
        }
        const wo = current();
        // Only an undo leaves this mark, and it stays until the order is opened again.
        if (wo.status !== 'dropped') undone = false;
        else if (action.op === 'undo' && before.status === 'shipped') undone = true;
        if (closed && !isTerminalWorkOrderStatus(wo.status)) {
          for (const sha of cycle) prior.add(sha);
          cycle.clear();
        }
        const history = readWorkOrderCycleHistory(store, id);
        assert.deepEqual(new Set(history.currentCycleDeliveries.map(d => d.deliveryId)), cycle, 'wrong delivery cycle');
        assert.deepEqual(history.priorShippedShas, prior);
        assert(wo.executionEpoch >= expectedEpoch);
        const records = store.runs.list(id), open = records.filter(r => !r.endedAt);
        assert.equal(open.length, wo.activeRunId ? 1 : 0);
        if (wo.activeRunId) {
          assert.equal(open[0].runId, wo.activeRunId);
          assert.equal(open[0].epoch, wo.executionEpoch);
          assert(!isTerminalWorkOrderStatus(wo.status) && wo.status !== 'coordinating');
        }
        if (wo.status === 'shipped') assert(wo.resolutionKind && isShippedAs(wo.resolutionKind));
        else assert.equal(wo.resolutionKind, wo.status === 'dropped' && undone ? 'undone' : null);
        if (isTerminalWorkOrderStatus(wo.status)) assert(!wo.manualControl);
        for (const run of records) assert.equal(Math.round((run.costCny ?? 0) * 100), costs.get(run.runId) ?? 0);
        assert.equal(Math.round((wo.workerCostCny ?? 0) * 100), [...costs.values()].reduce((a, b) => a + b, 0));
      }
    } finally { store.close(); }
  }), { seed, numRuns: runs, examples: [[[
    // The second reopening carries an earlier clock time than the first.
    { op: 'reported', status: 'shipped', source: 'manual_closed' },
    { op: 'reported', status: 'needs_info', source: 'manual_closed' },
    { op: 'deliver', sameTimestamp: false },
    { op: 'reported', status: 'shipped', source: 'manual_closed' },
    { op: 'claim', ownerKind: 'rex', queued: false },
  ]]] });
}

// Exhaust the small failure/target matrix. A rejection must leave no charge, event or ownership change.
export function checkTransitionBoundaries() {
  const store = new DaemonStore(':memory:');
  try {
    for (const event of ['cancelled', 'run_failed', 'ship_failed'] as const) {
      for (const status of WORK_ORDER_STATUSES) {
        const input = { ...order, id: event + '-' + status };
        transitionWorkOrder(store, { ...input, status: 'queued' });
        const execution = claimWorkOrderExecution(store, input.id, { ownerKind: 'acp', trigger: 'initial', expectedEpoch: 0, status: 'in_progress' });
        const options = event === 'cancelled' ? { cancelled: true } : { eventKind: event };
        const apply = () => transitionWorkOrder(store, {
          ...input, status, runCostCny: 1, resolutionKind: status === 'shipped' ? 'deployed' : null,
        }, { ...options, expectedEpoch: execution.executionEpoch });
        if (status === 'needs_human' || (event === 'ship_failed' && status === 'ready_review')) {
          assert.equal(apply().activeRunId, null);
        } else {
          assert.throws(apply, /Interrupted executions|Failed deliveries|coordinating/);
          assert.deepEqual(store.getWorkOrder(input.id), execution);
          assert.equal(store.listWorkOrderEvents(input.id).length, 2);
        }
      }
    }
    transitionWorkOrder(store, { ...order, status: 'queued' });
    const take = { ownerKind: 'acp', trigger: 'manual', expectedEpoch: 0 } as const;
    assert.throws(() => claimWorkOrderExecution(store, id, { ...take, status: 'dropped' }), /Cannot claim/);
    assert.throws(() => transitionWorkOrder(store, { ...order, status: 'verifying' }), /Invalid work order transition/);
    assert.throws(() => transitionWorkOrder(store, { ...order, status: 'shipped' }), /resolutionKind/);
    const manual = claimWorkOrderExecution(store, id, { ...take, ownerKind: 'rex', status: 'in_progress' });
    assert.throws(() => claimWorkOrderExecution(store, id, { ...take, expectedEpoch: manual.executionEpoch }), ExecutionOwnershipError);
    const closed = applyReportedStatus(store, manual, 'shipped', 'manual_closed');
    const inspected = transitionWorkOrder(store, { ...order, status: 'shipped', sessionRef: 'block:read' }, { eventKind: 'rex_attached' });
    assert.equal(inspected.resolutionKind, closed.resolutionKind);
    assert.equal(inspected.executionEpoch, closed.executionEpoch);
    assert.equal(inspected.activeRunId, null);
  } finally { store.close(); }
}

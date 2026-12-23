import { afterEach, describe, expect, test } from 'bun:test';
import path from 'node:path';
import type { CostReport } from '@shipbox/core';
import { DaemonReconciler } from '../src/reconciler';
import { DaemonStore } from '../src/store';
import { reconcileWorkOrderTranscriptCosts, type AggregateCostsFn } from '../src/worker-cost';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

function makeMockAggregate(costsBySession: Readonly<Record<string, number>>): {
  readonly fn: AggregateCostsFn;
  readonly calls: string[][];
} {
  const calls: string[][] = [];
  const fn: AggregateCostsFn = async opts => {
    const ids = [...(opts?.sessionIds ?? [])];
    calls.push(ids);
    const sessions = ids
      .filter(id => costsBySession[id] !== undefined)
      .map(id => ({
        agent: 'agy' as const,
        sessionId: id,
        title: id,
        workspacePaths: [],
        firstDay: '2026-12-08',
        lastDay: '2026-12-08',
        childCount: 1,
        turns: 20,
        inputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500,
        usd: costsBySession[id]! / 7.2,
        cny: costsBySession[id]!,
      }));
    return {
      currency: 'CNY',
      usdToCny: 7.2,
      total: { turns: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, usd: 0, cny: 0 },
      byAgent: {},
      byModel: {},
      byDay: {},
      sessions,
      unmatchedModels: [],
      historicalBaselineCny: 0,
      historicalBaselineNote: '',
      grandTotalCny: 0,
      releaseNoteCost: { costCny: 0, costDetail: { totalTokens: 0, turns: 0, models: [] } },
      warnings: [],
    } as unknown as CostReport;
  };
  return { fn, calls };
}

describe('transcript workerCostCny reconciliation & graceful drain-restart API', () => {
  test('a live CLI session total cannot be added to a worker receipt or replace a retry on the same session', async () => {
    const homeDir = harness.makeTempDir('cli-cost');
    const store = new DaemonStore(':memory:');
    const order = { id: 'cli', appId: 'demo', title: 'CLI', track: 'A' } as const;
    const session = { acpSessionId: 'shared', status: 'in_progress' } as const;
    const totals = { shared: 5 };
    const mock = makeMockAggregate(totals);
    const opts = { store, homeDir, aggregateCostsImpl: mock.fn };
    try {
      let wo = transitionWorkOrder(store, { ...order, ...session });
      const pending = reconcileWorkOrderTranscriptCosts(opts);
      for (const [ownerKind, trigger, cost, expected] of [['acp', 'initial', 6, 6], ['sidecar', 'retry', 2, 8]] as const) {
        const run = claimWorkOrderExecution(store, wo.id, {
          ownerKind, trigger, expectedEpoch: wo.executionEpoch, ...session,
        });
        if (trigger === 'initial') expect(await pending).toBe(0);
        await reconcileWorkOrderTranscriptCosts(opts);
        wo = transitionWorkOrder(store, {
          ...order, status: 'ready_review', runCostCny: cost,
        }, { expectedEpoch: run.executionEpoch });
        expect(wo.workerCostCny).toBe(expected);
        totals.shared = 105;
        expect(await reconcileWorkOrderTranscriptCosts(opts)).toBe(0);
      }
      expect(store.runs.list(wo.id).map(run => run.costCny)).toEqual([6, 2]);
      expect(mock.calls).toEqual([['shared']]);
    } finally {
      store.close();
    }
  });

  test('startup corrects stale AGY estimates in the requested app and credits the original run once', async () => {
    const homeDir = harness.makeTempDir('delayed-cost');
    const db = path.join(homeDir, 'daemon.db');
    const store = new DaemonStore(db);
    const start = Date.now();
    for (const appId of ['demo', 'other']) {
      const order = { id: appId, appId, title: 'Delayed transcript', track: 'A' } as const;
      const wo = transitionWorkOrder(store, { ...order, status: 'queued' });
      const run = claimWorkOrderExecution(store, wo.id, {
        ownerKind: 'acp', trigger: 'initial', expectedEpoch: wo.executionEpoch, status: 'in_progress', acpSessionId: appId,
      });
      const prompt = store.promptLedger.start(wo.id, appId, 'worker', start, run.activeRunId!);
      store.promptLedger.post(prompt, undefined, { end: start + 1000, estimate: 10 });
      transitionWorkOrder(store, {
        ...order, status: 'shipped', resolutionKind: 'deployed',
      }, { expectedEpoch: run.executionEpoch });
      expect(store.getWorkOrder(wo.id)?.workerCostCny).toBe(10);
    }
    store.close();
    await Bun.write(path.join(homeDir, '.config/shipbox/config.json'), JSON.stringify({ usdToCny: 6.4 }));
    for (const appId of ['demo', 'other']) {
      await Bun.write(path.join(homeDir, '.gemini/antigravity-cli/brain', appId, '.system_generated/logs/transcript.jsonl'),
        JSON.stringify({ created_at: new Date(start + 500).toISOString(), model: 'gemini-2.5-pro', input_tokens: 100000 }));
    }
    const reopened = new DaemonStore(db);
    try {
      const opts = { store: reopened, inbox: null, homeDir, appId: 'demo', nowFn: () => start + 15 * 60_000 };
      const reconciler = new DaemonReconciler(opts);
      const synced = await reconciler.reconcileWorkerCosts();
      expect(reopened.getWorkOrder('demo')?.workerCostCny).toBe(0.8);
      expect(reopened.runs.list('demo')[0].costCny).toBe(0.8);
      expect(reopened.listWorkOrderEvents('demo').find(e => e.kind === 'run_started')?.costCny).toBe(0.8);
      expect(reopened.getWorkOrder('other')?.workerCostCny).toBe(10);
      expect(synced).toBe(1);
      expect(await new DaemonReconciler(opts).reconcileWorkerCosts()).toBe(0);
    } finally {
      reopened.close();
    }
  });

  test('keeps old balances and replaces estimates once across restarts, retries, review and shared sessions', async () => {
    const homeDir = harness.makeTempDir('cost-windows');
    const db = path.join(homeDir, 'daemon.db');
    const store = new DaemonStore(db);
    const base = { appId: 'demo', title: 'Example', status: 'shipped', track: 'A' } as const;
    const old = '2020-01-01T00:00:00Z';
    store.upsertWorkOrder({ ...base, id: 'historical', createdAt: old, workerCostCny: 91, acpSessionId: 'old' });
    store.upsertWorkOrder({ ...base, id: 'a', createdAt: old, workerCostCny: 10, acpSessionId: 'shared' });
    store.upsertWorkOrder({ ...base, id: 'b', acpSessionId: 'shared' });
    const now = Date.now();
    const ledger = store.promptLedger;
    const first = ledger.start('a', 'shared', 'worker', now - 9000);
    ledger.post(first, undefined, { end: now - 8000, estimate: 9 });
    const review = ledger.start('a', 'review', 'review', now - 7500);
    ledger.post(review, { turns: 1, cny: 0.75 }, { end: now - 7000, estimate: 1 });
    const retry = ledger.start('a', 'shared', 'repair', now - 6000);
    ledger.post(retry, undefined, { end: now - 5000, estimate: null });
    const other = ledger.start('b', 'shared', 'worker', now - 4000);
    ledger.post(other, undefined, { end: now - 3000, estimate: null });
    expect(store.getWorkOrder('a')?.workerCostCny).toBe(19.75);
    store.close();
    const reopened = new DaemonStore(db);
    const inputs = [[10000, 300000], [8500, 100000], [5500, 50000], [3500, 300000], [1000, 300000]];
    await Bun.write(path.join(homeDir, '.config/shipbox/config.json'), JSON.stringify({ usdToCny: 6.4 }));
    await Bun.write(path.join(homeDir, '.gemini/antigravity-cli/brain/shared/.system_generated/logs/transcript.jsonl'),
      inputs.map(([ago, input_tokens]) => JSON.stringify({ created_at: new Date(now - ago).toISOString(), model: 'gemini-2.5-pro', input_tokens })).join('\n'));
    const mock = makeMockAggregate({ old: 1000, shared: 2000 });
    const opts = { store: reopened, homeDir, includeAllClosed: true, aggregateCostsImpl: mock.fn };
    expect(await reconcileWorkOrderTranscriptCosts(opts)).toBe(2);
    expect(await reconcileWorkOrderTranscriptCosts(opts)).toBe(0);
    expect(mock.calls).toHaveLength(0);
    expect(reopened.getWorkOrder('historical')?.workerCostCny).toBe(91);
    expect(reopened.getWorkOrder('a')?.workerCostCny).toBe(11.95);
    expect(reopened.getWorkOrder('b')?.workerCostCny).toBe(4.8);
    reopened.close();
  });

  test('backfills null Rex-takeover costs, upgrades subagent undercounts, preserves higher multi-run cost, and keeps updatedAt unchanged', async () => {
    const dir = harness.makeTempDir('cost-sync');
    const store = new DaemonStore(path.join(dir, 'daemon.db'));
    const wNull = store.upsertWorkOrder({
      id: 'wo_rex_null', appId: 'demo-hub', title: 'Rex takeover', status: 'shipped', track: 'A',
      acpSessionId: 'sess_rex', triageCostCny: 0.3, workerCostCny: null,
    });
    const wSub = store.upsertWorkOrder({
      id: 'wo_sub_under', appId: 'demo-hub', title: 'With subagents', status: 'shipped', track: 'A',
      acpSessionId: 'sess_sub', triageCostCny: 1.12, workerCostCny: 22.8946,
    });
    const wMulti = store.upsertWorkOrder({
      id: 'wo_multi_higher', appId: 'demo-hub', title: 'Retried worker', status: 'in_progress', track: 'B',
      acpSessionId: 'sess_multi', triageCostCny: 0.4, workerCostCny: 12.0116,
    });
    const wLive = store.upsertWorkOrder({
      id: 'wo_live_run', appId: 'demo-hub', title: 'Live worker', status: 'in_progress', track: 'B',
      acpSessionId: 'sess_live', triageCostCny: 0.31, workerCostCny: null,
    });
    store.upsertWorkOrder({
      id: 'wo_no_acp', appId: 'demo-hub', title: 'Shared Rex', status: 'shipped', track: 'B',
      triageCostCny: 0.41, workerCostCny: null,
    });

    const mock = makeMockAggregate({
      sess_rex: 77.9712,
      sess_sub: 41.0534,
      sess_multi: 8.94,
      sess_live: 5.67,
    });

    const updated = await reconcileWorkOrderTranscriptCosts({
      store, homeDir: dir, includeAllClosed: true, aggregateCostsImpl: mock.fn,
    });
    expect(updated).toBe(3);
    expect(store.getWorkOrder('wo_rex_null')?.workerCostCny).toBe(77.9712);
    expect(store.getWorkOrder('wo_rex_null')?.updatedAt).toBe(wNull.updatedAt);
    expect(store.getWorkOrder('wo_sub_under')?.workerCostCny).toBe(41.0534);
    expect(store.getWorkOrder('wo_sub_under')?.updatedAt).toBe(wSub.updatedAt);
    expect(store.getWorkOrder('wo_multi_higher')?.workerCostCny).toBe(12.0116);
    expect(store.getWorkOrder('wo_multi_higher')?.updatedAt).toBe(wMulti.updatedAt);
    expect(store.getWorkOrder('wo_live_run')?.workerCostCny).toBe(5.67);
    expect(store.getWorkOrder('wo_live_run')?.updatedAt).toBe(wLive.updatedAt);
    expect(store.getWorkOrder('wo_no_acp')?.workerCostCny).toBeNull();

    // DaemonReconciler runs initial full backfill once then throttles by costSyncIntervalMs
    let clock = 1_000_000;
    const recMock = makeMockAggregate({ sess_live: 9.25 });
    const reconciler = new DaemonReconciler({
      store, inbox: null, homeDir: dir,
      nowFn: () => clock, costSyncIntervalMs: 30_000, aggregateCostsImpl: recMock.fn,
    });
    expect((await reconciler.reconcileOnce()).costsSynced).toBe(1);
    expect(store.getWorkOrder('wo_live_run')?.workerCostCny).toBe(9.25);
    clock += 10_000;
    await reconciler.reconcileOnce();
    expect(recMock.calls).toHaveLength(1);
    clock += 25_000;
    await reconciler.reconcileOnce();
    expect(recMock.calls).toHaveLength(2);
    store.close();
  });
});

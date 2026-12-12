import { afterEach, describe, expect, test } from 'bun:test';
import path from 'node:path';
import type { CostReport } from '@shipbox/core';
import { createDaemonHttpApp } from '../src/http-api';
import { DaemonReconciler } from '../src/reconciler';
import { DaemonStore } from '../src/store';
import { reconcileWorkOrderTranscriptCosts, type AggregateCostsFn } from '../src/worker-cost';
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

  test('HTTP /api/daemon/restart exposes draining state on /api/health, blocks run-acp with 409, and supports cancel', async () => {
    const dir = harness.makeTempDir('drain-api');
    const store = new DaemonStore(path.join(dir, 'daemon.db'));
    store.upsertWorkOrder({ id: 'wo_1', appId: 'demo-hub', title: 'Task 1', status: 'needs_human', track: 'A' });
    let draining = false;
    let drainRequestedAt: string | null = null;
    const activeWorkers = ['wo_running'];
    const app = createDaemonHttpApp({
      store, port: 4195, homeDir: dir,
      getRuntimeState: () => ({ sseConnected: !draining, startedAtMs: Date.now() - 5000, lastEventAt: null, draining, drainRequestedAt, activeWorkers }),
      loadConfig: () => ({}),
      saveConfig: () => {},
      onTriageWorkOrder: async () => { throw new Error('unused'); },
      onRunAcpWorker: async id => ({ started: true, workOrder: store.getWorkOrder(id)! }),
      onAttachRex: async () => { throw new Error('unused'); },
      onRequestRestart: opts => {
        if (opts?.cancel) {
          draining = false; drainRequestedAt = null;
          return { state: 'cancelled', draining: false, activeWorkers, requestedAt: null, message: 'cancelled' };
        }
        draining = true; drainRequestedAt = '2026-12-08T07:10:00.000Z';
        return { state: 'draining', draining: true, activeWorkers, requestedAt: drainRequestedAt, message: 'draining' };
      },
    });

    const r1 = await app.request('/api/daemon/restart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ ok: true, state: 'draining', draining: true, activeWorkers: ['wo_running'] });

    const h1 = await (await app.request('/api/health')).json();
    expect(h1).toMatchObject({ ok: true, draining: true, drainRequestedAt: '2026-12-08T07:10:00.000Z', activeWorkers: ['wo_running'] });

    const blocked = await app.request('/api/work-orders/wo_1/run-acp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ ok: false, code: 'daemon_draining' });

    const r2 = await app.request('/api/daemon/restart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"cancel":true}' });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ ok: true, state: 'cancelled', draining: false });

    const allowed = await app.request('/api/work-orders/wo_1/run-acp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(allowed.status).toBe(200);
    store.close();
  });
});

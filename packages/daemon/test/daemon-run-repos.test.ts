import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import path from 'node:path';
import { createTestHarness } from './helpers';
import { TestStore } from './worker-fixture';
import type { UpsertWorkOrderInput, WorkOrderDelivery, WorkOrderRun } from '../src/types';

const startedAt = '2026-12-14T00:01:00.000Z';
const earlier = '2026-12-14T00:00:00.000Z';
const order: UpsertWorkOrderInput = {
  id: 'wo_a', appId: 'demo', title: 'Sample order', track: 'A', status: 'queued',
};

const run: WorkOrderRun = {
  runId: 'run_z', workOrderId: order.id, epoch: 1, ownerKind: 'acp', ownerRef: 'agent-1',
  trigger: 'initial', status: 'running', model: 'model', accountSlot: 1, acpSessionId: 'acp-1',
  costCny: null, billedUsd: null, error: null, startedAt, endedAt: null,
};

const delivery: WorkOrderDelivery = {
  deliveryId: 'del_z', workOrderId: order.id, runId: run.runId, candidateSha: 'candidate', baseRef: 'main',
  requiredChecks: ['release_note', 'high_risk', 'proof'], proofCommitSha: 'verified-candidate', proofOutcome: 'passed',
  merged: false, pushed: false, deployed: false, deployCommand: 'deploy', receipt: null,
  status: 'checking', error: null, startedAt, endedAt: null,
};

const { makeTempDir, cleanupAll } = createTestHarness();
afterEach(cleanupAll);

test('opens an old SQLite schema twice without rewriting history or inventing delivery facts', () => {
  const dbPath = path.join(makeTempDir('runs'), 'daemon.db');
  const oldProof = { tier: 'L1', outcome: 'passed', route: '/', role: 'staff', screenshots: [], verifiedAt: earlier };
  {
    using legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE work_orders (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        track TEXT NOT NULL, worktree_path TEXT, session_ref TEXT, proof_json TEXT, delivery_git TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE work_order_threads (
        work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL, PRIMARY KEY (work_order_id, thread_id)
      );
      CREATE TABLE work_order_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, from_status TEXT, to_status TEXT, model TEXT, account_slot INTEGER, cost_cny REAL,
        acp_session_id TEXT, summary TEXT, error TEXT, created_at TEXT NOT NULL
      );
    `);
    legacy.run(`INSERT INTO work_orders
      (id, app_id, title, status, track, proof_json, delivery_git, created_at, updated_at)
      VALUES (?, ?, ?, 'shipped', ?, ?, ?, ?, ?)`, [
      order.id, order.appId, order.title, order.track, JSON.stringify(oldProof), 'old-merge', earlier, startedAt,
    ]);
    legacy.run(`INSERT INTO work_orders (id, app_id, title, status, track, created_at, updated_at)
      VALUES ('wo_deferred', 'demo', 'Set aside item', 'deferred', 'B', ?, ?)`, [earlier, earlier]);
    legacy.run(`INSERT INTO work_orders (id, app_id, title, status, track, worktree_path, session_ref, created_at, updated_at)
      VALUES ('wo_open', 'demo', 'Active', 'in_progress', 'A', '/tmp/wt-legacy', 'blk:old', ?, ?)`, [earlier, startedAt]);
    legacy.run('INSERT INTO work_order_threads VALUES (?, ?), (?, ?)', [order.id, 'historical-thread', 'wo_open', 'fb_open']);
    legacy.run(`INSERT INTO work_order_events (id, work_order_id, kind, to_status, summary, created_at)
      VALUES (42, ?, 'shipped', 'shipped', 'Historical summary', ?)`, [order.id, startedAt]);
  }

  {
    using store = new TestStore(dbPath);
    expect(store.getWorkOrder(order.id)).toMatchObject({
      resolutionKind: null, executionEpoch: 0, activeRunId: null, status: 'shipped',
      proof: { ...oldProof, commitSha: null }, threadIds: ['historical-thread'], createdAt: earlier, updatedAt: startedAt,
    });
    expect(store.getDeliveryGit(order.appId, order.id)).toBe('old-merge');
    expect(store.getWorkOrder('wo_deferred')).toMatchObject({ status: 'collected', kind: 'requirement', track: 'C' });
    expect(store.runs.list()).toEqual([]);
    expect(store.deliveries.list()).toEqual([]);
    expect(store.getWorkOrder('wo_open')).toMatchObject({
      status: 'in_progress', worktreePath: '/tmp/wt-legacy', sessionRef: 'blk:old',
      threadIds: ['fb_open'], triageCostCny: null, acpSessionId: null, injectedSkills: [],
    });
    store.seed('wo_open', 'ready_review', {
      appId: 'demo', acpSessionId: 'acp-sess-1', accountSlot: 11, triageCostCny: 0.18, injectedSkills: ['fix-root'],
    });
    store.seed('wo_open', 'needs_human', { appId: 'demo', accountSlot: null, injectedSkills: [] });
    store.atomic(() => {
      store.runs.save(run);
      store.deliveries.save(delivery);
      store.upsertWorkOrder({ ...order, status: 'shipped', resolutionKind: 'merged_only', executionEpoch: run.epoch });
    });
  }

  using reopened = new TestStore(dbPath);
  expect(reopened.findOpenWorkOrderForThread('demo', 'fb_open')).toMatchObject({
    id: 'wo_open', status: 'needs_human', acpSessionId: 'acp-sess-1',
    triageCostCny: 0.18, accountSlot: null, injectedSkills: [],
  });
  expect(reopened.getWorkOrder(order.id)).toMatchObject({
    resolutionKind: 'merged_only', executionEpoch: run.epoch, activeRunId: null, proof: { ...oldProof, commitSha: null },
  });
  expect(reopened.getDeliveryGit(order.appId, order.id)).toBe('old-merge');
  expect(reopened.listWorkOrderEvents(order.id)).toMatchObject([{ id: 42, kind: 'shipped', summary: 'Historical summary' }]);
  expect(reopened.runs.list()).toEqual([run]);
  expect(reopened.deliveries.list()).toEqual([delivery]);
});

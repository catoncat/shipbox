import { afterEach, expect, test } from 'bun:test';
import { createDefaultGlobalConfig } from '@shipbox/core';
import path from 'node:path';
import { AcpWorkerManager, createAcpWorkerPlugin } from '../src/plugin-acp-worker';
import { resolvePolicyForApp } from '../src/policy';
import type { DaemonLocalConfig } from '../src/types';
import { claimWorkOrderExecution } from '../src/work-order-transitions';
import { removeSidecarWorkerRecord, writeSidecarWorkerRecord } from '../src/worker-sidecar';
import { createTestHarness } from './helpers';
import { mockAcp } from './mock-acp';
import { initGitRepo, makeEvent, silentLogger as logger, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

function fixture() {
  const homeDir = harness.makeTempDir('limits');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  return { homeDir, repoRoot, logger };
}

const limits: DaemonLocalConfig = {
  dispatch: { runner: 'agy-acp', maxConcurrentWorkers: 3 },
  perApp: { alpha: { dispatch: { maxConcurrentWorkers: 1 } } },
};

test('automatic dispatch skips capped apps, cancels queued work and frees capacity for the next order', async () => {
  using store = new TestStore();
  const options = fixture();
  const started: string[] = [];
  const gate = Promise.withResolvers<void>();
  const fake = mockAcp(async ({ cwd }) => {
    started.push(path.basename(cwd));
    await gate.promise;
    return { text: 'Done.' };
  });
  const workerManager = new AcpWorkerManager({
    ...options, store, spawnImpl: fake.spawnImpl, agyBin: '/mock/agy',
  });
  workerManager.setMaxConcurrentWorkers(resolvePolicyForApp(limits).dispatch.maxConcurrentWorkers, limits.perApp);
  const plugin = createAcpWorkerPlugin({
    ...options, workerManager, loadDaemonConfig: () => limits, loadGlobalConfig: createDefaultGlobalConfig,
  });
  try {
    for (const [i, id] of ['A1', 'A2', 'A3', 'B1'].entries()) {
      await plugin.dispatch!({
        action: 'dispatch', route: 'auto_acp', workOrderId: id, title: id, track: 'A', status: 'queued', repoRoot: options.repoRoot,
      }, makeEvent(i + 1, { appId: id.startsWith('A') ? 'alpha' : 'beta' }), { store, logger, dryRun: false });
    }
    await Bun.sleep(0);
    const queued = () => Object.values(workerManager.listProgress()).filter(p => p.phase === 'queued').map(p => p.workOrderId);
    expect(queued()).toEqual(['A2', 'A3']);
    expect((await workerManager.cancelWorkOrder('A2', store)).cancelled).toBe(true);
    expect(queued()).toEqual(['A3']);
    gate.resolve();
    await workerManager.drain();
    expect(started.sort()).toEqual(['A1', 'A3', 'B1']);
    expect(store.getWorkOrder('A2')?.status).toBe('needs_human');
  } finally {
    gate.resolve();
    await workerManager.dispose();
  }
});

test('one slot rotates among eligible apps and keeps FIFO within each app', async () => {
  using store = new TestStore();
  const options = { ...fixture(), store };
  const started: string[] = [];
  const fake = mockAcp(({ cwd }) => {
    started.push(path.basename(cwd));
    return { text: 'Done.' };
  });
  const manager = new AcpWorkerManager({ ...options, maxConcurrentWorkers: 1, spawnImpl: fake.spawnImpl, agyBin: '/mock/agy' });
  try {
    const jobs = ['A1', 'A2', 'A3', 'B1', 'B2', 'C1'].map(id =>
      manager.runWorkOrder(store.seed(id, 'queued', { appId: id[0] }), options));
    await Promise.all(jobs);
    expect(started).toEqual(['A1', 'B1', 'C1', 'A2', 'B2', 'A3']);
  } finally {
    await manager.dispose();
  }
});

test('a recovered sidecar consumes its own app slot until it exits; stale and manual owners never start', async () => {
  const options = fixture();
  const dbPath = path.join(options.homeDir, 'sandbox.db');
  using store = new TestStore(dbPath);
  const worker = store.seed('old', 'queued', { appId: 'alpha' });
  const run = claimWorkOrderExecution(store, worker.id, {
    ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: worker.executionEpoch,
  });
  const now = new Date().toISOString();
  writeSidecarWorkerRecord(options.homeDir, {
    workOrderId: worker.id, pid: process.pid, runId: run.activeRunId!, executionEpoch: run.executionEpoch,
    phase: 'running', startedAt: now, updatedAt: now, accountSlot: null, model: 'test', lastActivity: null,
  });
  const fake = mockAcp(() => ({ text: 'Done.' }));
  const manager = new AcpWorkerManager({
    ...options, store, detachedWorkers: { dbPath },
    spawnImpl: fake.spawnImpl, agyBin: '/mock/agy',
  });
  manager.setMaxConcurrentWorkers(3, limits.perApp);
  const start = (id: string, appId: string, manualControl = false) => manager.runWorkOrder(
    store.seed(id, 'queued', { appId, manualControl }), { ...options, store });
  try {
    expect((await start('manual', 'alpha', true)).outcome).toBe('already_running');
    const stale = start('stale', 'alpha');
    const next = start('next', 'alpha');
    const owned = store.getWorkOrder('stale')!;
    claimWorkOrderExecution(store, owned.id, {
      ownerKind: 'rex', manualControl: true, trigger: 'rex', expectedEpoch: owned.executionEpoch,
    });
    await start('other', 'beta');
    await stale;
    expect(manager.getProgress('stale')).toBeNull();
    expect(manager.getProgress('next')?.phase).toBe('queued');
    expect(fake.spawns.map(s => path.basename(s.cwd!))).toEqual(['other']);
    removeSidecarWorkerRecord(options.homeDir, worker.id, process.pid, run.activeRunId!);
    await next;
    expect(store.getWorkOrder('stale')?.manualControl).toBeTrue();
    expect(fake.spawns.map(s => path.basename(s.cwd!))).toEqual(['other', 'next']);
  } finally {
    await manager.dispose();
  }
});

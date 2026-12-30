import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startDelivery } from '../src/delivery-attempt';
import { syncCloudFeedbacksToStore } from '../src/inbox-actions';
import { readCurrentMacosGuiSessionId } from '../src/launchd';
import { PluginBus } from '../src/plugin-bus';
import { isPidAlive } from '../src/process-lock';
import { enqueueCloudSync } from '../src/cloud-outbox';
import { DaemonReconciler } from '../src/reconciler';
import { acquireCrossProcessRepoShipLock } from '../src/ship-isolated';
import { consumeSseByteStream } from '../src/sse-client';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { writeSidecarWorkerRecord } from '../src/worker-sidecar';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { git, inbox, initGitRepo, makeEvent, makeFeedback, silentLogger, TestStore, triagePool } from './worker-fixture';

const { makeTempDir, cleanupAll } = createTestHarness();
afterEach(cleanupAll);

test('an independent project may finish first but cannot advance the cursor past earlier work', async () => {
  using store = new TestStore();
  const first = Promise.withResolvers<void>();
  let failed = false;
  const bus = new PluginBus({ store, logger: silentLogger, plugins: [{
    name: 'hold',
    async triage(event) {
      if (event.id === 1) await first.promise;
      if (event.id === 2 && !failed) { failed = true; throw new Error('unavailable'); }
      return { action: 'ignore', workOrderId: event.threadId, title: 'test', track: 'A', status: 'needs_human', repoRoot: null };
    },
  }] });
  const a = bus.enqueue(makeEvent(1));
  const b = bus.enqueue(makeEvent(2));
  await bus.enqueue(makeEvent(3, { appId: 'other' }));
  expect(store.hasProcessedEvent(3)).toBe(true);
  expect(store.getCursor()).toBe(0);
  first.resolve();
  await Promise.all([a, b]);
  expect(store.getCursor()).toBe(1);
  expect(store.hasProcessedEvent(2)).toBe(false);
  await bus.enqueue(makeEvent(2));
  expect(store.getCursor()).toBe(3);
  const scoped = new PluginBus({ store, logger: silentLogger, plugins: [], appIdFilter: 'other' });
  await scoped.enqueue(makeEvent(6, { appId: 'other' }));
  expect(store.getCursor('other')).toBe(6);
  expect(store.getCursor()).toBe(3);
});

test('a failed handler interrupts stream consumption before another event can advance its cursor', async () => {
  const events = [makeEvent(8), makeEvent(9)];
  const stream = new Response(events.map(ev => `data: ${JSON.stringify(ev)}\n\n`).join('')).body!;
  const seen: number[] = [];
  await expect(consumeSseByteStream(stream, async event => {
    seen.push(event.id);
    if (event.id === 8) throw new Error('write failed');
  })).rejects.toThrow('write failed');
  expect(seen).toEqual([8]);
});

test('a report linked during a cloud read invalidates the earlier closure decision', async () => {
  using store = new TestStore();
  store.seed('cluster', 'needs_human', { primaryThreadId: 'first', threadIds: ['first', 'second'] });
  const bus = new PluginBus({ store, plugins: [], logger: silentLogger, inbox: inbox({
    async getFeedback(id) {
      store.tryLinkThreadToWorkOrder('cluster', 'third');
      return makeFeedback(id, { status: 'resolved' });
    },
  }) });
  const update = { eventType: 'feedback.updated', threadId: 'first', payload: { status: 'resolved' } } as const;
  await bus.enqueue(makeEvent(70, update));
  expect(store.getWorkOrder('cluster')).toMatchObject({ threadIds: ['first', 'second', 'third'], status: 'needs_human' });
  await bus.enqueue(makeEvent(71, update));
  expect(store.getWorkOrder('cluster')?.resolutionKind).toBe('cloud_resolved');
});

test('the closure that a reopening undid does not close the order again, and a later one does', async () => {
  using store = new TestStore();
  const closedAt = '2026-12-06T12:00:00.000Z', reopenedAt = '2026-12-06T12:08:00.000Z', later = '2026-12-06T12:20:00.000Z';
  const reopen = (id: string) => {
    const closed = store.seed(id, 'shipped', { primaryThreadId: id, threadIds: [id], resolutionKind: 'deployed', updatedAt: closedAt });
    const queued = transitionWorkOrder(store, {
      id, appId: closed.appId, title: closed.title, track: closed.track, status: 'queued', updatedAt: reopenedAt,
    }, { expectedEpoch: closed.executionEpoch, reopen: true });
    return claimWorkOrderExecution(store, id, { ownerKind: 'sidecar', trigger: 'rework', expectedEpoch: queued.executionEpoch, status: 'queued' });
  };
  // The inbox hears about the reopening only when the worker starts. Until then it still says resolved.
  let updatedAt = closedAt;
  const feedback = (id: string) => makeFeedback(id, { status: 'resolved', updatedAt });

  const polled = reopen('polled'), reconciler = new DaemonReconciler({
    store, inbox: null, homeDir: '', listCloudFeedback: async filter => filter?.status === 'resolved' ? [feedback('polled')] : [],
  });
  expect(await reconciler.reconcileCloudClosedStatus()).toBe(0);
  expect(store.getWorkOrder('polled')).toMatchObject({ status: 'queued', activeRunId: polled.activeRunId });

  const pushed = reopen('pushed'), bus = new PluginBus({ store, plugins: [], logger: silentLogger, inbox: inbox({ getFeedback: async id => feedback(id) }) });
  const update = { eventType: 'feedback.updated', threadId: 'pushed', payload: { status: 'resolved' } } as const;
  await bus.enqueue(makeEvent(80, update));
  expect(store.getWorkOrder('pushed')).toMatchObject({ status: 'queued', activeRunId: pushed.activeRunId });

  updatedAt = later;
  expect(await reconciler.reconcileCloudClosedStatus()).toBe(1);
  await bus.enqueue(makeEvent(81, update));
  expect(['polled', 'pushed'].map(id => store.getWorkOrder(id)?.status)).toEqual(['shipped', 'shipped']);
});

test('a delayed receipt acknowledges its own message even if a later progress note has identical text', () => {
  using store = new TestStore();
  const update = (progressNote: string) => store.enqueueOutbox({
    workOrderId: 'wo', threadId: 'thread', action: 'update_status', payload: { status: 'in_progress', progressNote },
  });
  const now = Date.now() + 100;
  const first = store.claimOutbox(update('验证中'), now)!;
  update('正在修复');
  const current = store.claimOutbox(update('验证中'), now)!;
  expect(update('验证中').id).toBe(current.id);
  store.markOutboxDone(first);
  expect(store.listOutbox({ status: 'pending' }).map(row => row.id)).toEqual([current.id]);
});

test('a slow reply cannot be sent twice and a permanent outage has a retry budget', async () => {
  using store = new TestStore();
  let now = Date.now();
  const nowFn = () => now;
  let replies = 0;
  const client = inbox({
    async replyFeedback() {
      if (++replies === 1) await sync.flushOutboxOnce();
      return false;
    },
  });
  const sync = new DaemonReconciler({ store, inbox: client, homeDir: makeTempDir('outbox'), nowFn });
  await enqueueCloudSync({
    store, inbox: client, workOrderId: 'wo', threadIds: ['thread'], action: 'reply', payload: { body: 'reply' },
    maxAttempts: 3, nowFn,
  });
  for (const delay of [5000, 15000]) {
    expect(store.listOutbox()[0].nextAttemptAt).toBe(new Date(now + delay).toISOString());
    now += delay - 1;
    expect((await sync.flushOutboxOnce()).processed).toBe(0);
    now++;
    expect((await sync.flushOutboxOnce()).processed).toBe(1);
  }
  expect(replies).toBe(3);
  expect(store.listOutbox()).toMatchObject([{ status: 'dead', attempts: 3 }]);
});

test('sync merges a real duplicate and ignores a thread already linked by the event stream', async () => {
  using store = new TestStore();
  store.seed('wo_target', 'in_progress', { primaryThreadId: 'first', threadIds: ['first'], title: 'checkout bug' });
  const pool = triagePool(() => ({ text: JSON.stringify({
    route: 'merge', track: 'A', title: 'Checkout bug', reason: 'Same issue', mergeIntoWorkOrderId: 'wo_target',
  }) }));
  const fetchImpl = (async (url: string) => {
    if (url.endsWith('/fb_dup')) store.tryLinkThreadToWorkOrder('wo_target', 'fb_linked');
    const items = url.includes('status=open') ? ['fb_dup', 'fb_linked'].map(id => makeFeedback(id)) : [];
    return Response.json({ ok: true, items });
  }) as typeof fetch;
  const res = await syncCloudFeedbacksToStore({
    baseUrl: 'http://cloud.test', adminToken: 'tok', store, homeDir: makeTempDir('sync'), logger: silentLogger,
    autoTriage: true, triageEngine: 'agy-acp', triagePool: pool, fetchImpl,
  });
  expect(res).toEqual({ imported: 1, triaged: 1, skipped: 1 });
  expect(store.listWorkOrders()).toMatchObject([{ id: 'wo_target', threadIds: ['first', 'fb_linked', 'fb_dup'] }]);
});

test('restart adopts a live sidecar and Rex, parks lost ownership and preserves interrupted deployment facts', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('restart-');
  const claim = (id: string, ownerKind: 'sidecar' | 'rex' | 'manual') => {
    const wo = store.seed(id, 'ready_review');
    return claimWorkOrderExecution(store, id, {
      ownerKind, trigger: 'initial', expectedEpoch: wo.executionEpoch,
      status: ownerKind === 'manual' ? 'ready_review' : ownerKind === 'sidecar' ? 'queued' : 'in_progress',
    });
  };
  const live = claim('live', 'sidecar');
  const rex = claim('rex', 'rex');
  const lost = claim('lost', 'sidecar');
  const manual = claim('manual', 'manual');
  const attempt = startDelivery(store, manual, 'candidate', 'main', []);
  store.deliveries.save({ ...attempt, merged: true, status: 'deploying', receipt: 'head=commit' });
  const success = claim('published', 'sidecar');
  const published = startDelivery(store, success, 'candidate', 'main', []);
  store.deliveries.save({
    ...published, merged: true, pushed: true, deployed: true, status: 'deploying',
    deployCommand: 'release', receipt: 'head=commit | exitCode=0',
  });
  const reconciler = new DaemonReconciler({
    store, homeDir, inbox: null, isWorkerActive: id => id === live.id, resolveRepoRoot: () => homeDir,
  });
  const lock = await acquireCrossProcessRepoShipLock(homeDir, homeDir, false);
  try {
    expect(await reconciler.reconcileOrphanedWorkers(true)).toBe(1);
    expect(store.getWorkOrder(lost.id)).toMatchObject({ status: 'needs_human', activeRunId: null });
    expect(store.getWorkOrder(manual.id)).toEqual(manual);
    expect(store.getWorkOrder(success.id)).toMatchObject({ status: 'shipped', resolutionKind: 'deployed', activeRunId: null });
    expect(store.deliveries.get(published.deliveryId)).toMatchObject({ status: 'succeeded' });
  } finally { lock!(); }
  expect(await reconciler.reconcileOrphanedWorkers(true)).toBe(1);
  expect(store.getWorkOrder(manual.id)).toMatchObject({ status: 'needs_human', resolutionKind: null });
  expect(store.deliveries.get(attempt.deliveryId)).toMatchObject({ status: 'failed', merged: true, deployed: false, receipt: 'head=commit' });
  expect(store.listWorkOrderEvents(manual.id).map(e => e.kind)).toEqual(['run_started', 'ship_failed']);
  expect(store.listWorkOrderEvents(success.id).filter(e => e.kind === 'shipped')).toHaveLength(1);
  expect(store.getWorkOrder(live.id)).toEqual(live);
  expect(store.getWorkOrder(rex.id)).toEqual(rex);
  expect(await reconciler.reconcileOrphanedWorkers(true)).toBe(0);
});

test('an expired worker is parked only if Rex did not take it during the Git read', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('orphan');
  store.seed('dead', 'in_progress', { acpSessionId: 'old' });
  store.seed('racing', 'in_progress', { worktreePath: homeDir, acpSessionId: 'takeover' });
  const incidents: unknown[] = [];
  let now = Date.now();
  const sync = new DaemonReconciler({
    store, inbox: null, homeDir, rexGraceMs: 30_000, nowFn: () => now, enableCostSync: false,
    isWorkerActive: () => false,
    execCmd: async (_, args) => {
      if (args[0] === 'status') store.seed('racing', 'in_progress', { sessionRef: 'block:rex' });
      return { exitCode: 0, stdout: ' M draft.ts\n', stderr: '' };
    },
    onIncident: incident => { incidents.push(incident); },
  });
  expect(await sync.reconcileOrphanedWorkers()).toBe(0);
  now += 40_000;
  expect(await sync.reconcileOrphanedWorkers()).toBe(1);
  expect(store.getWorkOrder('racing')).toMatchObject({ status: 'in_progress', sessionRef: 'block:rex', workerError: null });
  expect(store.getWorkOrder('dead')?.status).toBe('needs_human');
  expect(incidents).toMatchObject([{ kind: 'worker_failed', workOrderId: 'dead' }]);
});

test('a deploy lock defers both Rex convergence and worktree cleanup', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('lock');
  mkdirSync(path.join(homeDir, '.local/bin'), { recursive: true });
  writeFileSync(path.join(homeDir, '.local/bin/rex'), `#!/bin/sh\necho '{"sessions":[]}'\n`, { mode: 0o755 });
  const repo = path.join(homeDir, 'repo');
  initGitRepo(repo);
  const open = (id: string) => {
    const wt = resolveWorktreePath(homeDir, 'shop-web', id);
    git(repo, 'worktree', 'add', '-b', sanitizeWorktreeBranch(id), wt, 'main');
    return wt;
  };
  const working = open('shipping');
  writeFileSync(path.join(working, 'feature.ts'), 'new');
  git(working, 'add', '.');
  git(working, 'commit', '-m', 'Feature');
  git(repo, 'merge', '--no-ff', sanitizeWorktreeBranch('shipping'), '-m', 'manual merge');
  const closed = open('closed');
  store.seed('shipping', 'in_progress', { sessionRef: 'block:rex', worktreePath: working });
  store.seed('closed', 'shipped', { worktreePath: closed });
  const sync = new DaemonReconciler({ store, inbox: null, homeDir, resolveRepoRoot: () => repo, enableCostSync: false });
  const unlock = await acquireCrossProcessRepoShipLock(repo, homeDir, false);
  try {
    expect(await sync.reconcileOnce()).toMatchObject({ rexConverged: 0, worktreesCleaned: 0 });
    expect([working, closed].every(existsSync)).toBe(true);
  } finally { unlock!(); }
  expect(await sync.reconcileOnce()).toMatchObject({ rexConverged: 1, worktreesCleaned: 1 });
  expect(store.getWorkOrder('shipping')?.resolutionKind).toBe('merged_only');
  expect([working, closed].some(existsSync)).toBe(false);
});

test('startup retires detached sidecars from a stale macOS GUI session while keeping same-session and shipping workers', async () => {
  expect(await readCurrentMacosGuiSessionId({
    uid: 501,
    execCmd: async (_, args) => args[0] === 'managername'
      ? { exitCode: 0, stdout: 'Aqua\n', stderr: '' }
      : { exitCode: 0, stdout: '\tsession = Aqua\n\t\tasid = 131221\n', stderr: '' },
  })).toBe('131221');
  expect(await readCurrentMacosGuiSessionId({
    uid: 501,
    execCmd: async () => ({ exitCode: 0, stdout: 'Background\n', stderr: '' }),
  })).toBeNull();

  using store = new TestStore();
  const homeDir = makeTempDir('stale-gui-session-');
  const spawnIdle = () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { detached: true, stdio: 'ignore' });
    child.unref();
    return child;
  };
  const procs = [spawnIdle(), spawnIdle(), spawnIdle(), spawnIdle()];
  const [staleProc, sameProc, legacyProc, shippingProc] = procs;
  try {
    const seedSidecar = (id: string, pid: number, opts: { guiSessionId?: string; phase?: 'running' | 'shipping' }) => {
      const seeded = store.seed(id, 'queued', { worktreePath: homeDir });
      const claimed = claimWorkOrderExecution(store, id, {
        ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: seeded.executionEpoch, status: 'in_progress',
      });
      const nowIso = new Date().toISOString();
      writeSidecarWorkerRecord(homeDir, {
        workOrderId: id, pid, executionEpoch: claimed.executionEpoch, runId: claimed.activeRunId!,
        startedAt: nowIso, updatedAt: nowIso, phase: opts.phase ?? 'running',
        accountSlot: 11, model: 'gemini-example-medium', lastActivity: 'Running checks',
        ...(opts.guiSessionId ? { guiSessionId: opts.guiSessionId } : {}),
      });
      return claimed;
    };
    const stale = seedSidecar('wo_stale_gui', staleProc.pid!, { guiSessionId: '100001' });
    const same = seedSidecar('wo_same_gui', sameProc.pid!, { guiSessionId: '131221' });
    const legacy = seedSidecar('wo_legacy_gui', legacyProc.pid!, {});
    const shipping = seedSidecar('wo_shipping_gui', shippingProc.pid!, { guiSessionId: '100001', phase: 'shipping' });
    const incidents: unknown[] = [];
    const reconciler = new DaemonReconciler({
      store, homeDir, inbox: null, currentGuiSessionId: '131221',
      isWorkerActive: () => true,
      execCmd: async (_, args) => args[0] === 'status'
        ? { exitCode: 0, stdout: ' M server/domains/schedule-kpi-calc.ts\n', stderr: '' }
        : { exitCode: 0, stdout: '', stderr: '' },
      onIncident: incident => { incidents.push(incident); },
    });
    expect(await reconciler.reconcileOrphanedWorkers(true)).toBe(1);
    expect(isPidAlive(staleProc.pid!)).toBe(false);
    expect(store.getWorkOrder(stale.id)).toMatchObject({ status: 'needs_human', activeRunId: null });
    expect(store.getWorkOrder(stale.id)?.workerError).toContain('macOS 桌面会话已重置');
    expect(store.getWorkOrder(stale.id)?.workerSummary).toContain('schedule-kpi-calc.ts');
    expect(incidents).toEqual([]);

    expect(isPidAlive(sameProc.pid!)).toBe(true);
    expect(store.getWorkOrder(same.id)).toEqual(same);
    expect(isPidAlive(legacyProc.pid!)).toBe(true);
    expect(store.getWorkOrder(legacy.id)).toEqual(legacy);
    expect(isPidAlive(shippingProc.pid!)).toBe(true);
    expect(store.getWorkOrder(shipping.id)).toEqual(shipping);
  } finally {
    for (const proc of procs) {
      try { proc.kill('SIGKILL'); } catch {}
    }
  }
});

test('startup resumes never-started queued auto_acp orders while parking unresumable ones', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('queued-resume-');
  const resumable = store.seed('wo_queued_ok', 'queued', { triageRoute: 'auto_acp' });
  const unresumable = store.seed('wo_queued_unbound', 'queued', { triageRoute: 'auto_acp', appId: 'unbound-app' });
  const resumedIds: string[] = [];
  const reconciler = new DaemonReconciler({
    store, homeDir, inbox: null, isWorkerActive: () => false,
    resumeQueuedWorkOrder: async wo => {
      if (wo.appId === 'unbound-app') return false;
      resumedIds.push(wo.id);
      return true;
    },
  });
  expect(await reconciler.reconcileOrphanedWorkers(true)).toBe(1);
  expect(resumedIds).toEqual([resumable.id]);
  expect(store.getWorkOrder(resumable.id)?.status).toBe('queued');
  expect(store.getWorkOrder(unresumable.id)?.status).toBe('needs_human');
});

test('a queued order without a run goes to a person unless it waits for Rex', async () => {
  using store = new TestStore();
  store.seed('stuck', 'queued');
  store.seed('rex', 'queued', { triageRoute: 'escalate_rex' });
  let now = Date.now();
  const reconciler = new DaemonReconciler({
    store, homeDir: makeTempDir('queued-stuck-'), inbox: null, isWorkerActive: () => false, nowFn: () => now,
  });
  // The worker may be about to start.
  expect(await reconciler.reconcileOrphanedWorkers()).toBe(0);
  now += 60_000;
  expect(await reconciler.reconcileOrphanedWorkers()).toBe(1);
  expect(store.getWorkOrder('stuck')).toMatchObject({ status: 'needs_human', workerError: '工单排队后一直没有开工，已转交人工处理。' });
  expect(store.getWorkOrder('rex')?.status).toBe('queued');
});

test('reopening a manually closed order in Rex within the same second as its merge commit does not re-ship it', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('reopen-same-second-');
  const repo = path.join(homeDir, 'repo');
  initGitRepo(repo);

  const id = 'wo_reopen_same_sec';
  const branch = sanitizeWorktreeBranch(id);
  git(repo, 'checkout', '-b', branch);
  writeFileSync(path.join(repo, 'feature.ts'), 'export const feature = 1;\n');
  git(repo, 'add', 'feature.ts');
  git(repo, 'commit', '-m', 'feature');
  git(repo, 'checkout', 'main');
  git(repo, 'merge', '--no-ff', branch, '-m', `merge ${branch}`);
  const commitSec = Number(git(repo, 'show', '-s', '--format=%ct', 'HEAD'));

  const closedAt = new Date(commitSec * 1000 + 100).toISOString();
  const reopenedAt = new Date(commitSec * 1000 + 500).toISOString();
  const closed = transitionWorkOrder(store, {
    id, appId: 'shop-web', title: 'Same-second reopen', track: 'A',
    status: 'shipped', resolutionKind: 'manual_closed', createdAt: closedAt, updatedAt: closedAt,
  });
  const reopened = transitionWorkOrder(store, {
    id, appId: 'shop-web', title: closed.title, track: closed.track,
    status: 'queued', updatedAt: reopenedAt,
  }, { expectedEpoch: closed.executionEpoch, reopen: true });
  claimWorkOrderExecution(store, id, {
    ownerKind: 'rex', trigger: 'rework', expectedEpoch: reopened.executionEpoch,
    status: 'in_progress', manualControl: true, sessionRef: 'block:rex-reopened',
  });

  const reconciler = new DaemonReconciler({
    store, inbox: null, homeDir, appId: 'shop-web',
    resolveRepoRoot: () => repo, rexBin: null, rexGraceMs: 0,
    nowFn: () => commitSec * 1000 + 600, enableCostSync: false,
  });
  expect(await reconciler.reconcileRexWorkOrders()).toBe(0);
  expect(store.getWorkOrder(id)).toMatchObject({ status: 'in_progress', resolutionKind: null });
});

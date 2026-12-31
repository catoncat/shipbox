import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { detectAcpSoftFailure, QuotaExhaustedError } from '../src/execution';
import { createAcpTriagePlugin } from '../src/plugin-acp-triage';
import { AcpWorkerManager, createAcpWorkerPlugin } from '../src/plugin-acp-worker';
import { PluginBus } from '../src/plugin-bus';
import { createRexAgyCodexPlugin } from '../src/plugin-rex';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { saveDaemonLocalConfig } from '../src/policy';
import { DaemonReconciler } from '../src/reconciler';
import { attachWorkOrderRex, triggerWorkOrderAcpWorker } from '../src/runner';
import { shipWorkOrder } from '../src/ship';
import { reconcileWorkOrderTranscriptCosts } from '../src/worker-cost';
import { DaemonStore } from '../src/store';
import type { DaemonEvent, DaemonLocalConfig } from '../src/types';
import { shareSidecarLoad } from '../src/worker-sidecar-runner';
import { writeSidecarWorkerRecord } from '../src/worker-sidecar';
import { WorkerProgressTracker } from '../src/worker-runtime';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { cleanupWorktreeIfSafe, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { mockAcp } from './mock-acp';
import { git, initGitRepo, silentLogger, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());
const deliver = (userSummary: string) => ['```shipbox-worker', JSON.stringify({ version: 1, action: 'deliver', userSummary }), '```'].join('\n');

function checkout() {
  const homeDir = harness.makeTempDir('acp');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  return { homeDir, repoRoot, logger: silentLogger, workerModel: 'gemini-2.5-pro' };
}

test('simultaneous sidecars publish account load before the next choice and ignore retired owners', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('account-load');
  const choose = async (id: string) => {
    const initial = store.seed(id, 'queued');
    const owner = claimWorkOrderExecution(store,id,{expectedEpoch:initial.executionEpoch, ownerKind:'sidecar',trigger:'initial'});
    const record = { ...new WorkerProgressTracker(id,'demo').current!, pid: process.pid,
      executionEpoch:owner.executionEpoch, runId:owner.activeRunId! };
    writeSidecarWorkerRecord(homeDir,record);
    const select = shareSidecarLoad(homeDir, store, async ({activeSlotCounts: counts}) => {
      await Bun.sleep(10);
      return {slot: (counts?.get(1) ?? 0) > (counts?.get(2) ?? 0) ? 2 : 1};
    }, new AbortController().signal, accountSlot => writeSidecarWorkerRecord(homeDir,{...record, accountSlot}));
    return (await select({workOrderId:id,homeDir,purpose:'worker',model:'demo'}))?.slot;
  };
  const ids = ['a','b','c'];
  const slots = await Promise.all(ids.map(choose));
  expect([...slots].sort()).toEqual([1,1,2]);
  const retired = store.getWorkOrder(ids[slots.indexOf(1)]!)!;
  transitionWorkOrder(store,{id:retired.id,title:retired.title,appId:retired.appId,track:retired.track,
    status:'needs_human'},{expectedEpoch:retired.executionEpoch});
  expect(await choose('d')).toBe(1);
});

test('a quota or account error switches across broken slots, and exhausted slots do not start a worker', async () => {
  using store = new TestStore();
  const options = { ...checkout(), store };
  const tosDisabled = '⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.\n\nSubmit Appeal: https://antigravity.google.com/appeal';
  const fake = mockAcp(({ turn }) => ({
    text: turn === 1 ? tosDisabled
      : turn === 2 ? '⚠ Quota exceeded for Gemini on slot 4.'
      : turn === 3 ? 'Fixed bug cleanly on slot 11.'
      : tosDisabled,
  }));
  expect(detectAcpSoftFailure('Rate limit exceeded toast now displays a countdown timer.')).toBeNull();
  expect(detectAcpSoftFailure('Session expired banner now redirects to /login.')).toBeNull();
  expect(detectAcpSoftFailure('Fixed the access denied toast on /settings.')).toBeNull();
  expect(detectAcpSoftFailure(tosDisabled)).toMatch(/service has been disabled/i);
  expect(detectAcpSoftFailure('Checking files.\n'.repeat(30) + tosDisabled)).toMatch(/service has been disabled/i);
  expect(detectAcpSoftFailure('⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.')).toMatch(/User location is not supported/i);
  const midRunQuotaAbort = 'Implemented the changes.\n'.repeat(40)
    + '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits.';
  expect(detectAcpSoftFailure(midRunQuotaAbort)).toMatch(/Third-party quota reached/i);

  let availableSlots: number[] = [];
  const manager = new AcpWorkerManager({
    ...options, spawnImpl: fake.spawnImpl,
    executionResolver: ({ model, excludeSlots }) => {
      const slot = availableSlots.find(s => !excludeSlots?.has(s));
      if (!slot) return { exhausted: true, exhaustedReason: new QuotaExhaustedError(model, null).message };
      return { bin: '/mock/agy', slot, env: { AGY_ACCOUNT_SLOT: String(slot) } };
    },
  });
  const blocked = await manager.runWorkOrder(store.seed('blocked', 'queued'), options);
  expect(blocked.workOrder.status).toBe('needs_human');
  expect(blocked.workOrder.workerError).toMatch(/quota/i);
  expect(fake.spawns).toHaveLength(0);

  availableSlots = [1, 4, 11];
  const retry = await manager.runWorkOrder(store.seed('retry', 'queued'), options);
  expect(retry.outcome).toBe('completed');
  expect(fake.spawns.map(s => s.env?.AGY_ACCOUNT_SLOT)).toEqual(['1', '4', '11']);
  expect(fake.spawns.every(s => s.env?.SHIPBOX_WORK_ORDER_ID === 'retry')).toBe(true);
  expect(fake.spawns.every(s => s.env?.SHIPBOX_DAEMON_DB === undefined && Boolean(s.env?.SHIPBOX_LEDGER_DB))).toBe(true);
  expect(retry.workOrder.accountSlot).toBe(11);
  expect(fake.prompts[0].promptText).not.toContain('Continuation after a provider interruption');
  expect(fake.prompts[2].promptText).toContain('Resume only the outstanding work');
  expect(fake.prompts[2].promptText.split('Continuation after a provider interruption')).toHaveLength(2);

  availableSlots = [1];
  const onlyBanned = await manager.runWorkOrder(store.seed('banned', 'queued'), options);
  expect(onlyBanned.outcome).toBe('failed');
  expect(onlyBanned.workOrder.status).toBe('needs_human');
  expect(onlyBanned.workOrder.workerError).toMatch(/service has been disabled/i);
  await manager.dispose();
});

test.each(['recovers', 'fails again'])('a 404 continues once in the original session and %s', async outcome => {
  using store = new TestStore();
  const options = { ...checkout(), store, allowAutoShip: true };
  const usage = { inputTokens: 10_000 };
  const fake = mockAcp(({ cwd, turn }) => {
    if (turn === 1) writeFileSync(path.join(cwd, 'wip.ts'), 'export const partial = true;\n');
    if (turn === 2 && outcome === 'recovers') {
      git(cwd, 'add', 'wip.ts');
      git(cwd, 'commit', '-m', 'finish original edit');
      return { text: deliver('已恢复并完成修改。'), usage };
    }
    return { text: 'Waiting for checks.\n⚠ NOT_FOUND (code 404): Requested entity was not found.', usage };
  });
  const manager = new AcpWorkerManager({
    ...options, spawnImpl: fake.spawnImpl, shipCommand: 'test -f wip.ts', executionResolver: () => ({ bin: '/mock/agy', slot: 1 }),
  });
  const result = await manager.runWorkOrder(store.seed('interrupted', 'queued'), options);
  await manager.dispose();
  expect(fake.sessions).toHaveLength(1);
  expect(fake.prompts.map(p => p.sessionId)).toEqual([fake.sessions[0], fake.sessions[0]]);
  expect(fake.prompts[1].promptText).not.toBe(fake.prompts[0].promptText);
  expect(store.runs.list('interrupted')).toHaveLength(1);
  expect(store.promptLedger.recent(0, Date.now())).toHaveLength(2);
  if (outcome === 'recovers') {
    expect(result.workOrder.status).toBe('shipped');
    expect(result.workOrder.workerCostCny).toBeGreaterThan(0);
    expect(result.workOrder.workerCostCny).toBe(result.costCny);
    expect(store.deliveries.list('interrupted')).toHaveLength(1);
  } else {
    expect(result.outcome).toBe('failed');
    expect(result.workOrder.status).toBe('needs_human');
    expect(result.workOrder.workerError).toContain('NOT_FOUND');
    expect(result.workOrder.workerSummary).toContain('wip.ts');
    expect(store.deliveries.list('interrupted')).toHaveLength(0);
  }
});

test('cancel stops queued and running jobs without publishing partial edits', async () => {
  using store = new TestStore();
  const options = { ...checkout(), store, allowAutoShip: true };
  const ready = Promise.withResolvers<void>();
  const fake = mockAcp(async ({ cwd, sendToolCall, sendUpdate }) => {
    writeFileSync(path.join(cwd, 'wip.ts'), 'export const partial = true;\n');
    sendToolCall('edit_file');
    sendUpdate('Patching checkout form...');
    ready.resolve();
    return new Promise<never>(() => {});
  });
  const mgr = new AcpWorkerManager({
    ...options, spawnImpl: fake.spawnImpl, maxConcurrentWorkers: 1,
    executionResolver: () => ({ bin: '/mock/agy', slot: 11, env: { AGY_ACCOUNT_SLOT: '11' } }),
  });
  const running = mgr.runWorkOrder(store.seed('running', 'queued'), options);
  const queued = mgr.runWorkOrder(store.seed('queued', 'queued'), options);
  await ready.promise;
  await Bun.sleep(0);
  expect(mgr.listProgress()).toMatchObject({
    running: { phase: 'running', accountSlot: 11, model: options.workerModel, lastActivity: 'Patching checkout form...' },
    queued: { phase: 'queued' },
  });
  expect((await mgr.cancelWorkOrder('queued', store)).cancelled).toBe(true);
  expect((await queued).outcome).toBe('failed');
  const cancelled = await mgr.cancelWorkOrder('running', store);
  expect(cancelled.workOrder).toMatchObject({ status: 'needs_human', workerError: '已手动中止运行' });
  expect(cancelled.workOrder?.workerSummary).toContain('wip.ts');
  expect((await running).outcome).toBe('failed');
  expect(mgr.listProgress()).toEqual({});
  expect(fake.spawns).toHaveLength(1);
  expect((await mgr.cancelWorkOrder('running', store)).cancelled).toBe(false);
  await mgr.dispose();
});

function rexCheckout() {
  const { homeDir, repoRoot } = checkout();
  const rex = path.join(homeDir, '.local/bin/rex');
  mkdirSync(path.dirname(rex), { recursive: true });
  writeFileSync(rex, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return { homeDir, repoRoot };
}

test('takeover survives restart and cloud needs_info; replies reach only the owner until explicit handback', async () => {
  const { homeDir, repoRoot } = rexCheckout();
  const cfg: DaemonLocalConfig = {
    mode: 'acp-triage', autoWakeRex: true, repoPaths: { demo: repoRoot },
    triage: { autoRunBugfix: true }, dispatch: { runner: 'agy-acp' },
  };
  saveDaemonLocalConfig(cfg, path.join(homeDir, '.config/shipbox/daemon.json'));
  const db = path.join(homeDir, 'daemon.db');
  let store = new DaemonStore(db);
  const order = transitionWorkOrder(store, {
    id: 'wo_owner', appId: 'demo', title: 'Owner', status: 'needs_info', track: 'A',
    primaryThreadId: 'fb_owner', threadIds: ['fb_owner'], acpSessionId: 'old', workerCostCny: 11,
  });
  let live = true;
  const sends: string[][] = [];
  const execCmd: ExecCmdFn = async (_bin, args) => {
    if (args[0] === 'send') sends.push([...args]);
    const json = args[0] === 'ls' ? { sessions: [{ session_id: 'session:1' }] }
      : args[0] === 'block' ? { blocks: live ? [{ block_id: 'block:1' }] : [] } : { block_id: 'block:1' };
    return { exitCode: 0, stdout: JSON.stringify(json), stderr: '' };
  };
  const mock = mockAcp(async () => ({ text: 'NO_CODE_CHANGE: true\nUSER_SUMMARY: done' }));
  const workerManager = new AcpWorkerManager({ homeDir, spawnImpl: mock.spawnImpl, agyBin: '/mock/agy' });
  const opts = { homeDir, execCmd, workOrderId: order.id, workerManager, logger: silentLogger };
  try {
    await attachWorkOrderRex({ ...opts, store });
    store.close();
    store = new DaemonStore(db);
    expect(store.listWorkOrderEvents(order.id).map(e => e.kind)).toEqual(['created', 'rex_attached']);
    const reconciler = new DaemonReconciler({
      store, homeDir, execCmd, rexGraceMs: 0, inbox: null, isWorkerActive: id => workerManager.isRunning(id),
      listCloudFeedback: async f => f?.status === 'needs_info' ? [{ id: 'fb_owner', appId: 'demo', status: 'needs_info' }] : [],
    });
    expect(await reconciler.reconcileCloudClosedStatus()).toBe(0);
    expect(store.getWorkOrder(order.id)).toMatchObject({ manualControl: true, status: 'in_progress', workerCostCny: 11 });
    const config = { homeDir, loadGlobalConfig: createDefaultGlobalConfig, loadDaemonConfig: () => cfg };
    const bus = new PluginBus({ store, logger: silentLogger, plugins: [
      createAcpTriagePlugin(config), createAcpWorkerPlugin({ ...config, workerManager, awaitCompletion: true }),
      createRexAgyCodexPlugin({ ...config, execCmd }),
    ] });
    const reply: DaemonEvent = {
      id: 585, eventType: 'feedback.replied', threadId: 'fb_owner', appId: 'demo',
      payload: { role: 'reporter', bodyPreview: 'detail' }, createdAt: new Date().toISOString(),
    };
    await bus.enqueue(reply);
    await bus.enqueue(reply);
    expect(sends).toHaveLength(1);
    expect(store.getWorkOrder(order.id)).toMatchObject({ manualControl: true, status: 'in_progress' });
    expect(store.runs.list(order.id).map(r => r.trigger)).toEqual(['rex']);
    expect(sends[0]).toContain('block:1');
    expect(sends[0]?.at(-1)).toContain('detail');
    expect((await attachWorkOrderRex({ ...opts, store, forceNew: true })).outcome).toBe('woke_existing');
    await expect(attachWorkOrderRex({ ...opts, store, forceNew: true, execCmd: async (bin, args) =>
      args[0] === 'block' ? { exitCode: 0, stdout: '{}', stderr: '' } : execCmd(bin, args),
    })).rejects.toThrow('无法确认原接管窗口');
    await expect(triggerWorkOrderAcpWorker({ ...opts, store, runner: 'amp-orb' })).rejects.toThrow('人工接管');
    await expect(triggerWorkOrderAcpWorker({ ...opts, store, handback: true })).rejects.toThrow('关闭');
    await expect(triggerWorkOrderAcpWorker({ ...opts, store, handback: true, execCmd: async (bin, args) =>
      args[0] === 'block' ? { exitCode: 0, stdout: '{}', stderr: '' } : execCmd(bin, args),
    })).rejects.toThrow('无法确认');
    expect((await workerManager.runWorkOrder(order, { store, repoRoot, logger: silentLogger })).outcome).toBe('already_running');
    live = false;
    expect(await reconciler.reconcileRexWorkOrders()).toBe(1);
    await bus.enqueue({ ...reply, id: 586 });
    expect(store.getWorkOrder(order.id)).toMatchObject({ status: 'needs_human', manualControl: true, acpSessionId: 'old' });
    expect(sends).toHaveLength(1);
    expect(mock.spawns).toHaveLength(0);
    const run = await triggerWorkOrderAcpWorker({ ...opts, store, handback: true });
    expect(run.started).toBe(true);
    expect(run.result?.outcome).toBe('completed');
    expect(mock.spawns).toHaveLength(1);
    expect(store.getWorkOrder(order.id)?.manualControl).toBe(false);
    await expect(triggerWorkOrderAcpWorker({ ...opts, store, handback: true })).rejects.toThrow('已变化');
  } finally {
    await workerManager.dispose();
    store.close();
  }
});

test.each(['block and window', 'window only', 'unidentified'] as const)(
  'handback requires a confirmed closure of the original Rex owner after restart (%s)', async identity => {
    const { homeDir, repoRoot } = checkout();
    const rex = path.join(homeDir, '.local/bin/rex');
    mkdirSync(path.dirname(rex), { recursive: true });
    writeFileSync(rex, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    saveDaemonLocalConfig({
      mode: 'acp-triage', repoPaths: { demo: repoRoot }, dispatch: { runner: 'agy-acp' },
    }, path.join(homeDir, '.config/shipbox/daemon.json'));
    const db = path.join(homeDir, 'daemon.db');
    let store = new DaemonStore(db);
    const order = transitionWorkOrder(store, { id: 'wo_owner', appId: 'demo', title: 'Manual owner', status: 'needs_human', track: 'A' });
    const blockId = 'block:original', windowId = 'win:original';
    let liveWindow = true, liveBlock = identity === 'block and window';
    let inventoryError: 'unavailable' | 'malformed' | null = null;
    let windowsStarted = 0;
    const respond = (data: object) => ({ exitCode: 0, stdout: JSON.stringify(data), stderr: '' });
    const execCmd: ExecCmdFn = async (bin, args, opts) => {
      if (bin !== rex) return defaultExecCmd(bin, args, opts);
      if (args[0] === 'ls') return respond({ sessions: [{ session_id: 'session:1' }] });
      if (args[0] === 'block' && args[1] === 'ls') {
        return respond({ blocks: liveBlock ? [{ block_id: blockId, window_id: liveWindow ? windowId : 'win:moved' }] : [] });
      }
      if (args[0] === 'window' && args[1] === 'ls') {
        expect(args).toContain('--autostart=false');
        if (inventoryError === 'unavailable') return { exitCode: 1, stdout: '', stderr: 'Rex unavailable' };
        return { exitCode: 0, stdout: inventoryError === 'malformed' ? 'not an ID' : liveWindow ? `${windowId}\n` : '', stderr: '' };
      }
      if ((args[0] === 'window' || args[0] === 'session') && args[1] === 'new') windowsStarted++;
      return respond({ ...(identity !== 'unidentified' && { window_id: windowId }),
        ...(identity === 'block and window' && { block_id: blockId }) });
    };
    const mock = mockAcp(async () => ({ text: 'NO_CODE_CHANGE: true\nUSER_SUMMARY: done' }));
    const workerManager = new AcpWorkerManager({ homeDir, spawnImpl: mock.spawnImpl, agyBin: '/mock/agy' });
    const opts = { homeDir, execCmd, workOrderId: order.id, workerManager, logger: silentLogger };
    try {
      await attachWorkOrderRex({ ...opts, store });
      const manual = store.getWorkOrder(order.id);
      store.close();
      store = new DaemonStore(db);
      const handback = () => triggerWorkOrderAcpWorker({ ...opts, store, handback: true });
      const reconciler = new DaemonReconciler({ store, homeDir, execCmd, rexGraceMs: 0, inbox: null });
      await expect(handback()).rejects.toThrow(identity === 'unidentified' ? '无法确认' : '请先关闭');
      if (identity === 'window only') {
        await expect(attachWorkOrderRex({ ...opts, store, forceNew: true })).rejects.toThrow('原接管窗口仍在');
        expect(windowsStarted).toBe(1);
        const cleanup = await cleanupWorktreeIfSafe({
          homeDir, repoRoot, execCmd, sessionRef: manual?.sessionRef,
          worktreePath: resolveWorktreePath(homeDir, order.appId, order.id),
        });
        expect(cleanup.reason).toBe('kept_in_use');
      }
      if (identity === 'block and window') {
        liveBlock = false;
        expect(await reconciler.reconcileRexWorkOrders()).toBe(0);
        await expect(handback()).rejects.toThrow('请先关闭');
        liveBlock = true;
        liveWindow = false;
        await expect(handback()).rejects.toThrow('请先关闭');
      }
      liveWindow = liveBlock = false;
      inventoryError = 'unavailable';
      await expect(handback()).rejects.toThrow('无法确认');
      inventoryError = 'malformed';
      await expect(handback()).rejects.toThrow('无法确认');
      expect(mock.spawns).toHaveLength(0);
      expect(store.getWorkOrder(order.id)).toEqual(manual);
      inventoryError = null;
      if (identity === 'unidentified') {
        await expect(handback()).rejects.toThrow('无法确认');
        expect(mock.spawns).toHaveLength(0);
      } else {
        expect(await reconciler.reconcileRexWorkOrders()).toBe(1);
        expect(store.getWorkOrder(order.id)).toMatchObject({ manualControl: true, status: 'needs_human' });
        expect((await handback()).started).toBe(true);
        expect(mock.spawns).toHaveLength(1);
        expect(store.getWorkOrder(order.id)?.manualControl).toBe(false);
      }
    } finally {
      await workerManager.dispose();
      store.close();
    }
  },
);

test('handback from a custom terminal requires proof that its exact target closed', async () => {
  const { homeDir, repoRoot } = checkout();
  const hooksModule = path.join(homeDir, 'hooks.ts');
  const statusFile = path.join(homeDir, 'terminal-state');
  writeFileSync(hooksModule, `
    import { readFileSync } from 'node:fs';
    export default {
      onHandoff: () => ({ handled: true, targetRef: 'tmux:shipbox:1' }),
      onHandoffStatus: ({ targetRef }) => targetRef === 'tmux:shipbox:1'
        ? readFileSync(${JSON.stringify(statusFile)}, 'utf8') : 'unknown',
    };
  `);
  saveDaemonLocalConfig({
    mode: 'acp-triage', hooksModule, repoPaths: { demo: repoRoot }, dispatch: { runner: 'agy-acp' },
  }, path.join(homeDir, '.config/shipbox/daemon.json'));
  using store = new TestStore();
  const order = store.seed('custom', 'needs_human', { appId: 'demo' });
  const mock = mockAcp(() => ({ text: 'NO_CODE_CHANGE: true\nUSER_SUMMARY: done' }));
  const workerManager = new AcpWorkerManager({ homeDir, spawnImpl: mock.spawnImpl, agyBin: '/mock/agy' });
  const opts = { homeDir, workOrderId: order.id, workerManager, logger: silentLogger, store };
  try {
    await attachWorkOrderRex(opts);
    const handback = () => triggerWorkOrderAcpWorker({ ...opts, handback: true });
    await expect(handback()).rejects.toThrow('无法确认');
    writeFileSync(statusFile, 'open');
    await expect(handback()).rejects.toThrow('请先关闭');
    expect(mock.spawns).toHaveLength(0);
    writeFileSync(statusFile, 'closed');
    expect((await handback()).started).toBe(true);
    expect(mock.spawns).toHaveLength(1);
  } finally { await workerManager.dispose(); }
});

test('pi takeover launches pi in Rex with its model, thinking level and session', async () => {
  const { homeDir, repoRoot } = rexCheckout();
  const cfg: DaemonLocalConfig = {
    mode: 'acp-triage', repoPaths: { demo: repoRoot }, dispatch: { runner: 'agy-acp' },
  };
  saveDaemonLocalConfig(cfg, path.join(homeDir, '.config/shipbox/daemon.json'));
  using store = new TestStore();
  const order = store.seed('wo_pi_rex', 'needs_info', {
    appId: 'demo', acpSessionId: 'pi-session-1', workerRunner: 'pi',
    workerModel: 'example/sample-model',
  });
  const spawned: string[][] = [];
  const execCmd: ExecCmdFn = async (_bin, args) => {
    if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:1' }] }), stderr: '' };
    if (args[0] === 'window' && args[1] === 'new') {
      spawned.push([...args]);
      return { exitCode: 0, stdout: JSON.stringify({ session_id: 'session:1', window_id: 'window:1', block_id: 'block:1' }), stderr: '' };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  };
  const res = await attachWorkOrderRex({ workOrderId: order.id, store, homeDir, logger: silentLogger, execCmd });
  expect(res).toMatchObject({ outcome: 'resumed_acp', rexWindowId: 'window:1', rexBlockId: 'block:1' });
  const command = spawned[0] ?? [];
  expect(command).toContain('pi');
  expect(command).toContain('--model');
  expect(command[command.indexOf('--model') + 1]).toBe('example/sample-model');
  expect(command[command.indexOf('--thinking') + 1]).toBe('high');
  expect(command).toContain('--approve');
  expect(command[command.indexOf('--session') + 1]).toBe('pi-session-1');
  expect(command).not.toContain('-r');
  expect(command).not.toContain('--settings');
  expect(command).not.toContain('-i');
  expect(command[command.length - 2]).toBe('--');
});

test('fresh pi takeover records a session id and bills the Rex session', async () => {
  const { homeDir, repoRoot } = rexCheckout();
  const cfg: DaemonLocalConfig = {
    mode: 'acp-triage', repoPaths: { demo: repoRoot }, dispatch: { runner: 'agy-acp' },
  };
  saveDaemonLocalConfig(cfg, path.join(homeDir, '.config/shipbox/daemon.json'));
  using store = new TestStore();
  const order = store.seed('wo_pi_rex_new', 'needs_info', {
    appId: 'demo', workerRunner: 'pi',
    workerModel: 'example/sample-model',
  });
  const spawned: string[][] = [];
  const execCmd: ExecCmdFn = async (_bin, args) => {
    if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:1' }] }), stderr: '' };
    if (args[0] === 'window' && args[1] === 'new') {
      spawned.push([...args]);
      return { exitCode: 0, stdout: JSON.stringify({ session_id: 'session:1', window_id: 'window:1', block_id: 'block:1' }), stderr: '' };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  };
  const res = await attachWorkOrderRex({ workOrderId: order.id, store, homeDir, logger: silentLogger, execCmd });
  expect(res.outcome).toBe('spawned_new');
  const sessionId = res.acpSessionId;
  if (!sessionId) throw new Error('fresh pi takeover must record a session id');
  const command = spawned[0] ?? [];
  expect(command[command.indexOf('--session-id') + 1]).toBe(sessionId);
  expect(store.getWorkOrder(order.id)?.acpSessionId).toBe(sessionId);
  expect(store.runs.list(order.id).at(-1)?.acpSessionId).toBe(sessionId);
  const prompts = store.promptLedger.recent(Date.now() - 60_000, Date.now(), 'demo');
  expect(prompts.some(p => p.sessionId === sessionId && p.orderId === order.id)).toBe(true);

  const piDir = path.join(homeDir, '.pi', 'agent', 'sessions', '--repo--');
  mkdirSync(piDir, { recursive: true });
  const rows = [
    { type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: repoRoot },
    { type: 'model_change', timestamp: new Date().toISOString(), provider: 'example', modelId: 'sample-model' },
    {
      type: 'message', id: 'record-1', timestamp: new Date().toISOString(),
      message: {
        role: 'assistant', model: 'example/sample-model', content: [{ type: 'text', text: 'Done' }],
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: 'stop',
      },
    },
  ];
  writeFileSync(path.join(piDir, `2026-12-18T03-18-16-000Z_${sessionId}.jsonl`), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
  await reconcileWorkOrderTranscriptCosts({ store, homeDir, appId: 'demo' });
  expect(store.getWorkOrder(order.id)?.workerCostCny ?? 0).toBeGreaterThan(0);
  expect(store.runs.list(order.id).at(-1)?.costCny ?? 0).toBeGreaterThan(0);
});

test('AGY cannot send an existing session to a different or unidentified account', async () => {
  using store = new TestStore();
  const { homeDir, repoRoot } = checkout();
  const hooksModule = path.join(homeDir, 'hooks.ts');
  writeFileSync(hooksModule, `export default { resolveExecution({ workOrderId }) {
    return { launcherPath: '/mock/agy', slot: workOrderId === 'changed' ? 6 : null };
  } };`);
  saveDaemonLocalConfig({ hooksModule, repoPaths: { demo: repoRoot } }, path.join(homeDir, '.config/shipbox/daemon.json'));
  const attach = (workOrderId: string, forceNew = false) =>
    attachWorkOrderRex({ workOrderId, homeDir, store, forceNew, handoffHost: null, logger: silentLogger });
  for (const id of ['changed', 'unknown']) {
    const original = store.seed(id, 'needs_human', { appId: 'demo', workerRunner: 'agy-acp', accountSlot: 4, acpSessionId: 'private-session' });
    await expect(attach(id)).rejects.toMatchObject({ status: 409, code: 'handoff_account_changed' });
    expect(store.getWorkOrder(id)).toEqual(original);
  }
  const fresh = await attach('changed', true);
  expect(fresh.acpSessionId).toBeNull();
  expect(readFileSync(fresh.terminal!.command.slice(4, -1), 'utf8')).not.toContain('private-session');
});

test('reconciliation waits for Rex handoff, with no false alarm if creating the window fails', async () => {
  using store = new TestStore();
  const { homeDir, repoRoot } = checkout();
  const fakeBin = path.join(homeDir, '.local', 'bin');
  mkdirSync(fakeBin, { recursive: true });
  for (const bin of ['rex', 'agy']) {
    const p = path.join(fakeBin, bin);
    writeFileSync(p, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(p, 0o755);
  }
  const hooksModule = path.join(homeDir, 'hooks.ts');
  writeFileSync(hooksModule, `export default { resolveExecution() { return { launcherPath: '/mock/agy', slot: 11 }; } };`);
  saveDaemonLocalConfig({ hooksModule, repoPaths: { 'shop-web': repoRoot } }, path.join(homeDir, '.config', 'shipbox', 'daemon.json'));

  const mgr = new AcpWorkerManager({ homeDir, logger: silentLogger });
  async function handingOff(id: string) {
    const ready = Promise.withResolvers<void>();
    const fake = mockAcp(() => {
      ready.resolve();
      return new Promise<never>(() => {});
    });
    const wo = store.seed(id, 'queued', { track: 'B', primaryThreadId: 'fb_' + id, threadIds: ['fb_' + id] });
    const runPromise = mgr.runWorkOrder(wo, {
      repoRoot, store, logger: silentLogger, homeDir, spawnImpl: fake.spawnImpl, workerModel: 'gemini-test-medium',
      executionResolver: () => ({
        bin: '/mock/agy', launcherPath: path.join(fakeBin, 'agy'), env: { AGY_ACCOUNT_SLOT: '11' }, slot: 11,
      }),
    });
    await ready.promise;
    return { wo, runPromise };
  }

  const incidents: Array<{ readonly kind: string; readonly workOrderId?: string | null }> = [];
  const reconciler = new DaemonReconciler({
    store, inbox: null, homeDir, rexGraceMs: 30_000, nowFn: () => Date.now() + 120_000, enableCostSync: false,
    isWorkerActive: id => mgr.isRunning(id),
    onIncident: inc => { incidents.push({ kind: inc.kind, workOrderId: inc.workOrderId }); },
  });

  const { wo: wo1, runPromise: p1 } = await handingOff('live');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const blockingRexExec: ExecCmdFn = async (_cmd, args) => {
    const session = { session_id: 'session:shop', label: 'shop-web' };
    if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [session] }), stderr: '' };
    if (args[0] === 'window' && args[1] === 'new') {
      entered.resolve();
      expect(args).toContain('-r');
      expect(args).toContain('acp_sess_1');
      expect(args[args.indexOf('--model') + 1]).toBe('gemini-test-medium');
      await release.promise;
      return { exitCode: 0, stdout: JSON.stringify({ ...session, window_id: 'win:race-1', block_id: 'block:race-1' }), stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  const attachPromise = attachWorkOrderRex({
    workOrderId: wo1.id, store, homeDir, workerManager: mgr, logger: silentLogger, execCmd: blockingRexExec,
  });
  await entered.promise;
  // ACP worker has already exited, while Rex spawn is still in flight
  expect((await p1).outcome).toBe('completed');
  expect(mgr.isRunning(wo1.id)).toBe(true);

  const midReconcile = await reconciler.reconcileOnce();
  expect(midReconcile.orphanedWorkersDemoted).toBe(0);
  expect(incidents).toHaveLength(0);
  expect(store.getWorkOrder(wo1.id)?.status).toBe('in_progress');
  expect(store.getWorkOrder(wo1.id)?.workerError).toBeNull();

  release.resolve();
  const attachRes = await attachPromise;
  expect(attachRes.rexBlockId).toBe('block:race-1');
  const resumed = store.promptLedger.recent(0, Date.now()).filter(p => p.orderId === wo1.id);
  expect(resumed).toHaveLength(2);
  const [handoff, original] = resumed;
  expect(handoff.sessionId).toBe(original.sessionId);
  expect(handoff.start).toBeGreaterThanOrEqual(original.end);
  expect(store.promptLedger.post(handoff.id, { turns: 1, cny: 2.5 })).toBe(true);
  expect(store.promptLedger.post(handoff.id, { turns: 1, cny: 2.5 })).toBe(false);
  expect(store.listWorkOrderEvents(wo1.id).find(e => e.kind === 'rex_attached')?.costCny).toBe(2.5);
  expect(store.getWorkOrder(wo1.id)?.workerCostCny).toBe(2.5);
  expect(mgr.isRunning(wo1.id)).toBe(false);
  expect(store.getWorkOrder(wo1.id)).toMatchObject({ status: 'in_progress', sessionRef: 'block:race-1', workerError: null });
  expect(store.listWorkOrderEvents(wo1.id).some(e => e.kind === 'run_failed')).toBe(false);

  // Case 2: Rex spawn fails after stopping worker -> transitions cleanly to needs_human without orphan false-alarm
  const { wo: wo2, runPromise: p2 } = await handingOff('fail');
  const failingRexExec: ExecCmdFn = async (_cmd, args) => {
    if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [] }), stderr: '' };
    // With no live sessions the spawn is `session new` outside Rex and `window new` inside it (REX_SESSION set).
    if ((args[0] === 'window' || args[0] === 'session') && args[1] === 'new') {
      return { exitCode: 1, stdout: '', stderr: 'rex server unavailable' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  await expect(attachWorkOrderRex({
    workOrderId: wo2.id, store, homeDir, workerManager: mgr, logger: silentLogger, execCmd: failingRexExec,
  })).rejects.toThrow('Rex 未能打开窗口（rex server unavailable）');
  await p2;
  expect(mgr.isRunning(wo2.id)).toBe(false);
  expect(store.getWorkOrder(wo2.id)?.status).toBe('needs_human');
  expect(store.getWorkOrder(wo2.id)?.workerError).toContain('移交 Rex 失败');
  expect((await reconciler.reconcileOnce()).orphanedWorkersDemoted).toBe(0);
  expect(incidents).toHaveLength(0);
  await mgr.dispose();
});

test('reopening a shipped order clears stale execution state and does not falsely re-close on a stale external branch', async () => {
  const { homeDir, repoRoot } = checkout();
  const rex = path.join(homeDir, '.local/bin/rex');
  mkdirSync(path.dirname(rex), { recursive: true });
  writeFileSync(rex, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  saveDaemonLocalConfig({
    mode: 'acp-triage', repoPaths: { demo: repoRoot }, dispatch: { runner: 'agy-acp' },
  }, path.join(homeDir, '.config/shipbox/daemon.json'));

  const id = 'wo_reopen_external';
  const branch = sanitizeWorktreeBranch(id);
  const externalWt = path.join(homeDir, 'external-wt');
  git(repoRoot, 'worktree', 'add', '-b', branch, externalWt, 'main');
  writeFileSync(path.join(externalWt, 'fix.ts'), 'export const fixed = 1;\n');
  git(externalWt, 'add', 'fix.ts');
  git(externalWt, 'commit', '-m', 'first cycle fix');
  const shippedBranchSha = git(externalWt, 'rev-parse', 'HEAD');

  using store = new TestStore();
  const seeded = store.seed(id, 'ready_review', {
    appId: 'demo',
    worktreePath: externalWt,
    acpSessionId: 'old-acp-sess',
    sessionRef: 'old-acp-sess',
    workerRunner: 'agy-acp',
    workerModel: 'gemini-example-medium',
    summaryCommitSha: shippedBranchSha,
  });

  const shipped = await shipWorkOrder({
    workOrder: seeded, repoRoot, store, homeDir, logger: silentLogger,
    shipCommand: 'echo DEPLOYED',
  });
  expect(shipped.ok).toBe(true);
  expect(shipped.workOrder.status).toBe('shipped');
  expect(store.deliveries.list(id).at(-1)?.status).toBe('succeeded');
  expect(git(repoRoot, 'rev-parse', `refs/heads/${branch}`)).toBe(shippedBranchSha);

  const reopened = transitionWorkOrder(store, {
    id, appId: 'demo', title: shipped.workOrder.title, track: shipped.workOrder.track,
    status: 'needs_human',
  }, { expectedEpoch: shipped.workOrder.executionEpoch, reopen: true });

  // A dropped order retains summaryCommitSha across closure; reopen must clear it too.
  const seededSummary = store.seed('wo_reopen_summary', 'ready_review', {
    appId: 'demo', workerSummary: 'prior summary', summaryCommitSha: shippedBranchSha,
  });
  const droppedWithSummary = transitionWorkOrder(store, {
    id: seededSummary.id, appId: 'demo', title: seededSummary.title, track: seededSummary.track,
    status: 'dropped',
  }, { expectedEpoch: seededSummary.executionEpoch });
  expect(droppedWithSummary.summaryCommitSha).toBe(shippedBranchSha);
  const reopenedDropped = transitionWorkOrder(store, {
    id: droppedWithSummary.id, appId: 'demo', title: droppedWithSummary.title, track: droppedWithSummary.track,
    status: 'needs_human',
  }, { expectedEpoch: droppedWithSummary.executionEpoch, reopen: true });

  const execCmd: ExecCmdFn = async (bin, args, opts) => {
    if (path.basename(bin) !== 'rex') return defaultExecCmd(bin, args, opts);
    if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:1' }] }), stderr: '' };
    if (args[0] === 'block' && args[1] === 'ls') {
      return { exitCode: 0, stdout: JSON.stringify({ blocks: [{ block_id: 'block:reopened', window_id: 'win:reopened' }] }), stderr: '' };
    }
    if (args[0] === 'window' && args[1] === 'ls') {
      return { exitCode: 0, stdout: 'win:reopened\n', stderr: '' };
    }
    if (args[0] === 'window' && args[1] === 'new') {
      return { exitCode: 0, stdout: JSON.stringify({ session_id: 'session:1', window_id: 'win:reopened', block_id: 'block:reopened' }), stderr: '' };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  };

  await attachWorkOrderRex({ workOrderId: id, store, homeDir, logger: silentLogger, execCmd });
  expect(store.getWorkOrder(id)).toMatchObject({ status: 'in_progress', sessionRef: 'block:reopened' });

  const reconciler = new DaemonReconciler({
    store, homeDir, execCmd, rexGraceMs: 0, inbox: null,
    resolveRepoRoot: appId => (appId === 'demo' ? repoRoot : null),
  });
  const reconciled = await reconciler.reconcileRexWorkOrders();
  const afterReconcile = store.getWorkOrder(id);

  expect({
    reopened: {
      status: reopened.status,
      acpSessionId: reopened.acpSessionId,
      sessionRef: reopened.sessionRef,
      workerRunner: reopened.workerRunner,
      workerModel: reopened.workerModel,
      summaryCommitSha: reopened.summaryCommitSha,
      worktreePath: reopened.worktreePath,
    },
    reopenedDroppedSummaryCommitSha: reopenedDropped.summaryCommitSha,
    reconciled,
    afterStatus: afterReconcile?.status,
    afterResolutionKind: afterReconcile?.resolutionKind,
  }).toEqual({
    reopened: {
      status: 'needs_human',
      acpSessionId: null,
      sessionRef: null,
      workerRunner: null,
      workerModel: null,
      summaryCommitSha: null,
      worktreePath: null,
    },
    reopenedDroppedSummaryCommitSha: null,
    reconciled: 0,
    afterStatus: 'in_progress',
    afterResolutionKind: null,
  });
});

test('Rex takeover continues a codex session, drops a remote session on AGY and resumes legacy AGY orders under pi policy', async () => {
  const { homeDir, repoRoot } = rexCheckout();

  const resolvedLog = path.join(homeDir, 'resolved-models.jsonl');
  const hooksModule = path.join(homeDir, 'hooks.ts');
  writeFileSync(hooksModule, `
    import { appendFileSync } from 'node:fs';
    export default {
      resolveExecution(ctx) {
        appendFileSync(${JSON.stringify(resolvedLog)}, JSON.stringify(ctx.model) + '\\n');
        return { launcherPath: '/mock/agy' };
      },
    };
  `);
  const cfgPath = path.join(homeDir, '.config/shipbox/daemon.json');
  saveDaemonLocalConfig({
    mode: 'acp-triage', hooksModule, repoPaths: { demo: repoRoot }, dispatch: { runner: 'agy-acp' },
  }, cfgPath);

  const spawned: string[][] = [];
  let windowSeq = 0;
  const execCmd: ExecCmdFn = async (bin, args, opts) => {
    if (path.basename(bin) !== 'rex') return defaultExecCmd(bin, args, opts);
    if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:1' }] }), stderr: '' };
    if (args[0] === 'window' && args[1] === 'new') {
      spawned.push([...args]);
      const n = ++windowSeq;
      return { exitCode: 0, stdout: JSON.stringify({ session_id: 'session:1', window_id: `win:${n}`, block_id: `block:${n}` }), stderr: '' };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  };
  const extractCmd = (raw: readonly string[] = []) => {
    const sep = raw.indexOf('--');
    return sep >= 0 ? raw.slice(sep + 1) : [...raw];
  };

  using store = new TestStore();
  const remoteOrder = store.seed('wo_remote', 'needs_human', {
    appId: 'demo',
    workerRunner: 'amp-orb',
    workerModel: 'openai/gpt-example',
    acpSessionId: 'T-remote-1',
    primaryThreadId: 'fb_remote',
    threadIds: ['fb_remote'],
  });

  const remoteRes = await attachWorkOrderRex({ workOrderId: remoteOrder.id, store, homeDir, logger: silentLogger, execCmd });
  const remoteCmd = extractCmd(spawned[0]);
  expect(remoteCmd).toContain(`SHIPBOX_REX_WORK_ORDER_ID=${remoteOrder.id}`);
  const remotePrompt = remoteCmd.includes('-i') ? remoteCmd[remoteCmd.indexOf('-i') + 1] ?? '' : '';
  const remoteStored = store.getWorkOrder(remoteOrder.id);
  const remoteResolvedModels = readFileSync(resolvedLog, 'utf8')
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string);

  saveDaemonLocalConfig({
    mode: 'acp-triage', hooksModule, repoPaths: { demo: repoRoot }, dispatch: { runner: 'pi' },
  }, cfgPath);
  const legacyOrder = store.seed('wo_agy_legacy', 'needs_human', {
    appId: 'demo',
    workerRunner: null,
    workerModel: 'gemini-example-medium',
    acpSessionId: 'agy-legacy-1',
    primaryThreadId: 'fb_legacy',
    threadIds: ['fb_legacy'],
  });
  const legacyRes = await attachWorkOrderRex({ workOrderId: legacyOrder.id, store, homeDir, logger: silentLogger, execCmd });
  const legacyCmd = extractCmd(spawned[1]);

  expect({
    remoteTakeover: {
      outcome: remoteRes.outcome,
      acpSessionId: remoteRes.acpSessionId,
      hasRemoteModelArg: remoteCmd.includes('openai/gpt-example'),
      hasResumeFlag: remoteCmd.includes('-r'),
      hasRemoteSessionArg: remoteCmd.includes('T-remote-1'),
      resolverSawRemoteModel: remoteResolvedModels.includes('openai/gpt-example'),
      hasFreshFeedbackPrompt: remotePrompt.includes('feedback_get(id="fb_remote")'),
      hasStaleResumePrompt: remotePrompt.includes('后台已停，检查当前进度'),
      stored: {
        acpSessionId: remoteStored?.acpSessionId,
        workerRunner: remoteStored?.workerRunner,
        workerModel: remoteStored?.workerModel,
      },
    },
    legacyAgyTakeover: {
      outcome: legacyRes.outcome,
      acpSessionId: legacyRes.acpSessionId,
      launcher: legacyCmd.slice(0, 5),
      usesPiSessionFlag: legacyCmd.includes('--session'),
      resumeArg: legacyCmd.includes('-r') ? legacyCmd[legacyCmd.indexOf('-r') + 1] : null,
      modelArg: legacyCmd.includes('--model') ? legacyCmd[legacyCmd.indexOf('--model') + 1] : null,
    },
  }).toEqual({
    remoteTakeover: {
      outcome: 'spawned_new',
      acpSessionId: null,
      hasRemoteModelArg: false,
      hasResumeFlag: false,
      hasRemoteSessionArg: false,
      resolverSawRemoteModel: false,
      hasFreshFeedbackPrompt: true,
      hasStaleResumePrompt: false,
      stored: {
        acpSessionId: null,
        workerRunner: 'agy-acp',
        workerModel: null,
      },
    },
    legacyAgyTakeover: {
      outcome: 'resumed_acp',
      acpSessionId: 'agy-legacy-1',
      launcher: ['env', '-u', 'SHIPBOX_DAEMON_DB', `SHIPBOX_LEDGER_DB=${path.join(homeDir, '.config/shipbox/daemon.db')}`, '/mock/agy'],
      usesPiSessionFlag: false,
      resumeArg: 'agy-legacy-1',
      modelArg: 'gemini-example-medium',
    },
  });

  store.seed('wo_codex', 'needs_human', {
    appId: 'demo', workerRunner: 'codex', workerModel: 'gpt-example', acpSessionId: 'codex-1', primaryThreadId: 'fb_codex', threadIds: ['fb_codex'],
  });
  expect(await attachWorkOrderRex({ workOrderId: 'wo_codex', store, homeDir, logger: silentLogger, execCmd }))
    .toMatchObject({ outcome: 'resumed_acp', acpSessionId: 'codex-1', runner: 'codex', model: 'gpt-example' });
  expect(extractCmd(spawned[2]).slice(1, 5)).toEqual(['resume', '-m', 'gpt-example', 'codex-1']);
});

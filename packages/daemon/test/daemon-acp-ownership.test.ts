import { PluginBus } from '../src/plugin-bus';
import { createInboxAdminClient } from '../src/inbox-client';
import { flushCloudOutbox } from '../src/cloud-outbox';
import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { DaemonStore } from '../src/store';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { isPidAlive } from '../src/process-lock';
import { startDelivery } from '../src/delivery-attempt';
import { finalizeWorkerRun, persistWorkerFailure } from '../src/worker-result';
import { getLiveSidecarWorker, matchesSidecarOwner, writeSidecarWorkerRecord } from '../src/worker-sidecar';
import { runWorkerSidecarFromSpec } from '../src/worker-sidecar-runner';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { git as runGit, initGitRepo, silentLogger as logger } from './worker-fixture';

const harness = createTestHarness();
const stores: DaemonStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  harness.cleanupAll();
});

function fixture() {
  const homeDir = harness.makeTempDir('owner');
  const dbPath = path.join(homeDir, 'sandbox.db');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const git = (...args: string[]) => runGit(repoRoot, ...args);
  const store = new DaemonStore(dbPath);
  stores.push(store);
  const wo = transitionWorkOrder(store, {
    id: 'wo_test', appId: 'app', title: 'Test', track: 'A', status: 'queued', primaryThreadId: 'fb_test', threadIds: ['fb_test'],
  });
  const opts = { repoRoot, store, homeDir, logger, runner: 'command' as const };
  return { wo, store, dbPath, opts, git };
}

function result(action: string, fields: object) {
  return ['\x60\x60\x60shipbox-worker', JSON.stringify({ version: 1, action, ...fields }), '\x60\x60\x60'].join('\n');
}

function command(text: string, edit = '') {
  const response = JSON.stringify({ text, sessionId: 'session', costUsd: 0.25 });
  return ["cat >/dev/null", edit, "printf '%s\\n' '" + response + "'"].filter(Boolean).join(' && ');
}

const noCode = result('no_code', { userSummary: '点开筛选即可查看全部记录。' });
const deliver = result('deliver', { userSummary: '已更新列表。' });
const commit = 'echo tested > feature.txt && git add feature.txt && git commit -qm tested';

for (const status of ['resolved', 'needs_info'] as const) {
  test('an early reply event cannot finish the worker before its HTTP receipt: ' + status, async () => {
    const { wo, store, opts } = fixture();
    const manager = new AcpWorkerManager(opts);
    const bus = new PluginBus({ store, logger, plugins: [] });
    const inbox = createInboxAdminClient('https://example.invalid', 'test', (async (_url, init) => {
      if (init?.method === 'POST') await bus.enqueue({
        id: 1, eventType: 'feedback.replied', appId: wo.appId, threadId: wo.primaryThreadId!,
        createdAt: new Date().toISOString(), payload: JSON.parse(String(init.body)),
      });
      return new Response('{}', { status: 200 });
    }) as typeof fetch);
    const text = status === 'resolved' ? noCode : result('needs_info', { needsInfo: { body: '用了哪个筛选？' } });
    try {
      const { workOrder } = await manager.runWorkOrder(wo, { ...opts, inbox, allowAutoShip: true, autoReplyNeedsInfo: true, runnerCommand: command(text) });
      expect(workOrder.status).toBe(status === 'resolved' ? 'shipped' : 'needs_info');
      expect(workOrder.resolutionKind).toBe(status === 'resolved' ? 'answered_no_code' : null);
      expect(workOrder.workerSummary).toContain('筛选');
      expect(store.runs.list(wo.id)).toMatchObject([{ status: workOrder.status, acpSessionId: 'session' }]);
    } finally {
      await manager.dispose();
    }
  });
}

test('an actual detached command shares its parent run and cannot be re-claimed by a second manager', async () => {
  const { wo, store, opts, dbPath } = fixture();
  const config = { ...opts, detachedWorkers: { dbPath } };
  const manager = new AcpWorkerManager(config);
  const restart = new AcpWorkerManager(config);
  const done = manager.runWorkOrder(wo, {
    ...opts, trigger: 'manual', allowAutoShip: true,
    runnerCommand: command('QUESTION: obsolete\nUSER_SUMMARY: obsolete\n' + noCode),
  });
  try {
    const active = store.getWorkOrder(wo.id)!;
    const sidecar = getLiveSidecarWorker(opts.homeDir, wo.id)!;
    expect(matchesSidecarOwner(sidecar, active)).toBe(true);
    expect(sidecar.runId).toBe(active.activeRunId!);
    expect(restart.isRunning(wo.id)).toBe(true);
    expect((await restart.runWorkOrder(active, opts)).outcome).toBe('already_running');
    const { workOrder } = await done;
    // This sidecar has no inbox client. An enqueued attempt is not a delivery receipt.
    expect(workOrder).toMatchObject({ status: 'ready_review', resolutionKind: null, activeRunId: null });
    expect(workOrder.workerSummary).toContain('USER_SUMMARY: 点开筛选即可查看全部记录。');
    expect(workOrder.workerSummary).not.toMatch(/obsolete|shipbox-worker/);
    expect(store.runs.list(wo.id)).toMatchObject([{
      runId: active.activeRunId, epoch: active.executionEpoch, trigger: 'manual', ownerKind: 'sidecar',
      status: 'ready_review', acpSessionId: 'session', costCny: workOrder.workerCostCny,
    }]);
    const replies: string[] = [];
    const inbox = createInboxAdminClient('https://example.invalid', 'test', (async (_url, init) => {
      if (init?.method === 'POST') replies.push(JSON.parse(String(init.body)).body);
      return new Response('{}', { status: 200 });
    }) as typeof fetch);
    await flushCloudOutbox(store.listDueOutbox(), { store, inbox });
    expect(replies).toEqual(['点开筛选即可查看全部记录。']);
    expect(store.getWorkOrder(wo.id)).toMatchObject({ status: 'shipped', resolutionKind: 'answered_no_code' });
    expect(store.runs.list(wo.id)).toMatchObject([{ runId: active.activeRunId, status: 'shipped' }]);
    expect(store.listWorkOrderEvents(wo.id).find(e => e.kind === 'shipped')?.runId).toBe(active.activeRunId);
    expect(workOrder.workerCostCny).toBeGreaterThan(0);
    expect(restart.isRunning(wo.id)).toBe(false);
    expect(store.listWorkOrderEvents(wo.id).filter(event => event.kind === 'run_started')).toHaveLength(1);
  } finally {
    await done;
    await manager.dispose();
    await restart.dispose();
  }
});

test('a restarted daemon can stop a live command for cancellation or takeover', async () => {
  for (const action of ['cancel', 'handoff']) {
    const { wo, store, opts, dbPath } = fixture();
    const config = { ...opts, detachedWorkers: { dbPath, noRex: true } };
    const manager = new AcpWorkerManager(config);
    const restart = new AcpWorkerManager(config);
    const pidFile = path.join(resolveWorktreePath(opts.homeDir, wo.appId, wo.id), 'worker.pid');
    const done = manager.runWorkOrder(wo, { ...opts, runnerCommand: 'echo $$ > worker.tmp && mv worker.tmp worker.pid && exec sleep 15' });
    try {
      for (let i = 0; i < 200 && !existsSync(pidFile); i++) await Bun.sleep(10);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await manager.dispose();
      await done;
      expect(isPidAlive(pid)).toBeTrue();
      expect(restart.isRunning(wo.id)).toBeTrue();
      if (action === 'cancel') {
        const stopped = await restart.cancelWorkOrder(wo.id, store);
        expect(stopped.workOrder).toMatchObject({ status: 'needs_human', activeRunId: null });
        expect(stopped.workOrder?.workerSummary).toContain('worker.pid');
      } else {
        const active = store.getWorkOrder(wo.id)!;
        expect(await restart.handoffWorkOrderToRex(wo.id)).toBeTrue();
        expect(store.getWorkOrder(wo.id)?.activeRunId).toBe(active.activeRunId);
        expect(store.getWorkOrder(wo.id)?.workerError).toBeNull();
      }
      expect(isPidAlive(pid)).toBeFalse();
      expect(restart.isRunning(wo.id)).toBeFalse();
    } finally {
      await manager.dispose();
      if (restart.isRunning(wo.id)) await restart.cancelWorkOrder(wo.id, store);
      await restart.dispose();
    }
  }
});

test('old spec, old sidecar record and late finalization cannot supersede the next execution', async () => {
  const { wo, store, opts, dbPath } = fixture();
  const old = claimWorkOrderExecution(store, wo.id, { ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: wo.executionEpoch });
  const next = claimWorkOrderExecution(store, wo.id, { ownerKind: 'sidecar', trigger: 'retry', expectedEpoch: old.executionEpoch });
  const now = new Date().toISOString();
  const oldRecord = {
    workOrderId: wo.id, executionEpoch: old.executionEpoch, runId: old.activeRunId!, pid: process.pid,
    startedAt: now, updatedAt: now, phase: 'running' as const,
    accountSlot: null, model: 'sandbox', lastActivity: null,
  };
  const { homeDir, repoRoot } = opts;
  const manager = new AcpWorkerManager({ ...opts, detachedWorkers: { dbPath } });
  writeSidecarWorkerRecord(homeDir, oldRecord);
  expect(manager.isRunning(wo.id)).toBe(false);
  expect(manager.getProgress(wo.id)).toBeNull();
  const record = { ...oldRecord, executionEpoch: next.executionEpoch, runId: next.activeRunId! };
  writeSidecarWorkerRecord(homeDir, record);
  const specPath = path.join(homeDir, 'old-spec.json');
  writeFileSync(specPath, JSON.stringify({ ...oldRecord, homeDir, dbPath, repoRoot, runner: 'command', runnerCommand: 'exit 8' }));
  expect(await runWorkerSidecarFromSpec(specPath)).toBe(1);
  expect(getLiveSidecarWorker(homeDir, wo.id)).toEqual(record);
  expect(manager.isRunning(wo.id)).toBe(true);
  const late = await finalizeWorkerRun({
    ...opts, wo: old, modelText: noCode, activeModel: null, activeAccountSlot: null,
    worktreePath: resolveWorktreePath(homeDir, wo.appId, wo.id), branchName: sanitizeWorktreeBranch(wo.id),
    baseMainHead: null, acpSessionId: null, costCny: 2, shipCommand: null,
    primaryThreadId: 'fb_test', allowAutoShip: true, canAutoShipNow: true, inbox: null,
    execCmd: () => { throw new Error('old workers must not run commands'); },
  });
  expect(late.workOrder).toEqual(next);
  expect(store.getWorkOrder(wo.id)).toEqual(next);
  expect(store.runs.list(wo.id)).toHaveLength(2);
  await manager.dispose();
});

test('malformed and contradictory structured results park without falling back to legacy replies or shipping edits', async () => {
  const { wo, store, opts, git } = fixture();
  const manager = new AcpWorkerManager(opts);
  const base = git('rev-parse', 'HEAD');
  const invalid = 'NO_CODE_CHANGE: true\nUSER_SUMMARY: 已经解决了这个问题。\n' + result('no_code', {});
  const first = await manager.runWorkOrder(wo, { ...opts, allowAutoShip: true, runnerCommand: command(invalid) });
  expect(first.workOrder).toMatchObject({ status: 'needs_human', activeRunId: null, resolutionKind: null });
  expect(first.workOrder.workerError).toContain('userSummary');
  const queued = transitionWorkOrder(store, {
    id: wo.id, appId: wo.appId, title: wo.title, status: 'queued', track: wo.track,
  }, { expectedEpoch: first.workOrder.executionEpoch });
  const second = await manager.runWorkOrder(queued, {
    ...opts, trigger: 'retry', runnerCommand: command(noCode, commit), allowAutoShip: true,
  });
  expect(second.workOrder.status).toBe('needs_human');
  expect(existsSync(path.join(second.worktreePath!, 'feature.txt'))).toBe(true);
  expect(git('rev-parse', 'HEAD')).toBe(base);
  expect(store.deliveries.list(wo.id)).toHaveLength(0);
  expect(store.runs.list(wo.id).map(r => r.status)).toEqual(['failed', 'failed']);
  expect(second.workOrder.workerCostCny).toBeCloseTo(first.workOrder.workerCostCny! * 2);
  await manager.dispose();
});

test('cancelling an in-flight deployment revokes ownership synchronously and keeps the late receipt', async () => {
  const { wo, store, opts } = fixture();
  const manager = new AcpWorkerManager(opts);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let calls = 0;
  const execCmd: ExecCmdFn = async (cmd, args, options) => {
    if (cmd !== 'sh' || args.at(-1) !== 'sandbox-deploy') return defaultExecCmd(cmd, args, options);
    calls++;
    started.resolve();
    await finish.promise;
    return { exitCode: 0, stdout: 'sandbox receipt', stderr: '' };
  };
  const done = manager.runWorkOrder(wo, {
    ...opts, runnerCommand: command(deliver, commit), allowAutoShip: true,
    execCmd, highRiskReview: false, shipCommand: 'sandbox-deploy',
  });
  try {
    await Promise.race([started.promise, done.then(r => { throw new Error(r.error || r.workOrder.workerError || r.workOrder.status); })]);
    const cancel = manager.cancelWorkOrder(wo.id, store);
    expect(store.getWorkOrder(wo.id)).toMatchObject({ status: 'needs_human', activeRunId: null });
    expect(store.runs.list(wo.id)[0].status).toBe('cancelled');
    expect((await cancel).message).toContain('无法撤回');
    finish.resolve();
    await done;
    expect(calls).toBe(1);
    expect(store.deliveries.list(wo.id)[0].receipt).toContain('sandbox receipt');
    expect(store.getWorkOrder(wo.id)).toMatchObject({ status: 'needs_human', resolutionKind: null });
  } finally {
    finish.resolve();
    await manager.dispose();
  }
});

test('an unrelated commit after worktree removal is not evidence that this order merged', async () => {
  const { wo, opts, git } = fixture();
  const baseMainHead = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'another order');
  const res = await finalizeWorkerRun({
    ...opts, wo, modelText: deliver, activeModel: null, activeAccountSlot: null,
    worktreePath: resolveWorktreePath(opts.homeDir, wo.appId, wo.id), branchName: sanitizeWorktreeBranch(wo.id),
    baseMainHead, acpSessionId: null, costCny: 1, shipCommand: null,
    primaryThreadId: 'fb_test', allowAutoShip: true, canAutoShipNow: true, inbox: null, execCmd: defaultExecCmd,
  });
  expect(res.workOrder).toMatchObject({ status: 'ready_review', activeRunId: null, resolutionKind: null });
});

test('a detached worker crash during deployment closes only that attempt and preserves the push receipt', async () => {
  const { wo, store } = fixture();
  const active = claimWorkOrderExecution(store, wo.id, {
    ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: wo.executionEpoch, status: 'in_progress',
  });
  const delivery = startDelivery(store, active, 'candidate', 'main', []);
  store.deliveries.save({ ...delivery, status: 'deploying', merged: true, pushed: true, receipt: 'head=origin' });
  const result = await persistWorkerFailure({
    wo: active, store, execCmd: defaultExecCmd, worktreePath: null, wasCancelled: false, errorMsg: 'sidecar stopped',
  });
  expect(result.workOrder).toMatchObject({ status: 'needs_human', resolutionKind: null, activeRunId: null });
  expect(store.listWorkOrderEvents(active.id).at(-1)?.kind).toBe('ship_failed');
  expect(result.workOrder.workerError).toContain('核实合入和部署结果');
  expect(store.deliveries.get(delivery.deliveryId)).toMatchObject({
    status: 'failed', endedAt: expect.any(String), merged: true, pushed: true, deployed: false, receipt: 'head=origin',
  });
  expect(store.listOutbox()).toEqual([]);
});

test('a detached worker recovers a deployment receipt, but does not close over a new instruction', async () => {
  for (const pending of [false, true]) {
    const { wo, store } = fixture();
    const active = claimWorkOrderExecution(store, wo.id, {
      ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: wo.executionEpoch, status: 'in_progress',
    });
    const delivery = startDelivery(store, active, 'candidate', 'main', []);
    store.deliveries.save({ ...delivery, status: 'deploying', merged: true, pushed: true, deployed: true, receipt: 'exit 0' });
    if (pending) store.operatorNotes.add(wo.id, '再确认其他门店');
    const result = await persistWorkerFailure({
      wo: active, store, execCmd: defaultExecCmd, worktreePath: null, wasCancelled: false, errorMsg: 'sidecar stopped',
    });
    expect(result.workOrder.status).toBe(pending ? 'needs_human' : 'shipped');
    expect(result.workOrder.resolutionKind).toBe(pending ? null : 'deployed');
    expect(store.deliveries.get(delivery.deliveryId)).toMatchObject({ receipt: 'exit 0', deployed: true });
    expect(store.listOutbox()).toHaveLength(pending ? 0 : 1);
  }
});

function makeSpyInbox(feedback: { source?: string; author?: string }) {
  const replies: Array<{ url: string; body: Record<string, unknown> }> = [];
  const inbox = createInboxAdminClient('https://example.invalid', 'test', (async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/messages')) {
      replies.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response('{}', { status: 200 });
    }
    return new Response(JSON.stringify({
      feedback: {
        id: 'fb_test', appId: 'app', status: 'open', title: 'Test', message: 'original',
        source: feedback.source ?? 'user', author: feedback.author ?? '张伟',
        createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z', messages: [],
      },
    }), { status: 200 });
  }) as typeof fetch);
  return { inbox, replies };
}

test('needs_info with audience=owner never replies to reporter and parks as needs_human owner decision', async () => {
  const { wo, opts } = fixture();
  const { inbox, replies } = makeSpyInbox({ source: 'user', author: '张伟' });
  const manager = new AcpWorkerManager(opts);
  const text = result('needs_info', { needsInfo: { audience: 'owner', body: '推荐方案 A，是否按此执行？' } });
  try {
    const { workOrder } = await manager.runWorkOrder(wo, {
      ...opts, inbox, allowAutoShip: true, autoReplyNeedsInfo: true, runnerCommand: command(text),
    });
    expect(replies).toHaveLength(0);
    expect(workOrder.status).toBe('needs_human');
    expect(workOrder.nextStep).toMatchObject({ kind: 'owner', issue: '推荐方案 A，是否按此执行？' });
    expect(workOrder.workerSummary).toContain('未发送给提交人');
  } finally {
    await manager.dispose();
  }
});

test('owner note blocks outbound needs_info reply even when Worker omits audience=owner or uses legacy QUESTION', async () => {
  for (const text of [
    result('needs_info', { needsInfo: { audience: 'reporter', body: '你说的平均分配怎么处理？' } }),
    'QUESTION: 你说的平均分配怎么处理？',
  ]) {
    const { wo, store, opts } = fixture();
    store.operatorNotes.add(wo.id, '按人平均分还是自己领？');
    const { inbox, replies } = makeSpyInbox({ source: 'user', author: '张伟' });
    const manager = new AcpWorkerManager(opts);
    try {
      const { workOrder } = await manager.runWorkOrder(wo, {
        ...opts, inbox, allowAutoShip: true, autoReplyNeedsInfo: true, runnerCommand: command(text),
      });
      expect(replies).toHaveLength(0);
      expect(workOrder.status).toBe('needs_human');
      expect(workOrder.nextStep).toMatchObject({ kind: 'owner', issue: '你说的平均分配怎么处理？' });
      expect(workOrder.workerSummary).toContain('未发送给提交人');
    } finally {
      await manager.dispose();
    }
  }
});

test('a question about a named business standard reaches the reporter even after an owner note', async () => {
  const { wo, store, opts } = fixture();
  store.operatorNotes.add(wo.id, '按她的标准做，标准问她本人');
  const { inbox, replies } = makeSpyInbox({ source: 'user', author: '张伟' });
  const manager = new AcpWorkerManager(opts);
  const body = '每单最多能送几张底片？12 月九成的单不超过 5 张。';
  try {
    const { workOrder } = await manager.runWorkOrder(wo, {
      ...opts, inbox, allowAutoShip: true, autoReplyNeedsInfo: true,
      runnerCommand: command(result('needs_info', { needsInfo: { audience: 'reporter', standard: '每单赠送上限', body } })),
    });
    expect(replies.map(r => r.body)).toMatchObject([{ body, status: 'needs_info' }]);
    expect(workOrder).toMatchObject({ status: 'needs_info', pendingQuestion: { body } });
  } finally {
    await manager.dispose();
  }
});

test('manual run blocks outbound needs_info reply for agent or owner-authored threads', async () => {
  for (const feedback of [{ source: 'agent', author: 'bot' }, { source: 'user', author: '负责人' }]) {
    const { wo, opts } = fixture();
    const { inbox, replies } = makeSpyInbox(feedback);
    const manager = new AcpWorkerManager(opts);
    const text = result('needs_info', { needsInfo: { body: '内部需要确认的规则？' } });
    try {
      const { workOrder } = await manager.runWorkOrder(wo, {
        ...opts, inbox, trigger: 'manual', allowAutoShip: true, autoReplyNeedsInfo: true, runnerCommand: command(text),
      });
      expect(replies).toHaveLength(0);
      expect(workOrder.status).toBe('needs_human');
      expect(workOrder.nextStep).toMatchObject({ kind: 'owner', issue: '内部需要确认的规则？' });
    } finally {
      await manager.dispose();
    }
  }
});

test('plain user feedback without owner notes still delivers needs_info and logs the real question in event summary', async () => {
  const { wo, store, opts } = fixture();
  transitionWorkOrder(store, {
    id: wo.id, appId: wo.appId, title: wo.title, track: wo.track, status: wo.status,
    triageReason: '已收录至需求池（免自动派单）',
  });
  store.operatorNotes.add(wo.id, '用户补充截图说明', undefined, 'fb_test');
  const { inbox, replies } = makeSpyInbox({ source: 'user', author: '张伟' });
  const manager = new AcpWorkerManager(opts);
  const text = result('needs_info', { needsInfo: { audience: 'reporter', body: '请问是哪一个列表页看不到按钮？' } });
  try {
    const { workOrder } = await manager.runWorkOrder(store.getWorkOrder(wo.id)!, {
      ...opts, inbox, allowAutoShip: true, autoReplyNeedsInfo: true, runnerCommand: command(text),
    });
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toMatchObject({ body: '请问是哪一个列表页看不到按钮？', status: 'needs_info' });
    expect(workOrder.status).toBe('needs_info');
    expect(workOrder.pendingQuestion).toEqual({ body: '请问是哪一个列表页看不到按钮？', quickReplies: [] });
    const ev = store.listWorkOrderEvents(wo.id).findLast(e => e.kind === 'needs_info');
    expect(ev?.summary).toBe('请问是哪一个列表页看不到按钮？');
  } finally {
    await manager.dispose();
  }
});

test('lingering publishing sidecar is protected from replacement runs and Rex handoff', async () => {
  const { wo, store, opts, dbPath } = fixture();
  const old = claimWorkOrderExecution(store, wo.id, { ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: wo.executionEpoch });
  const parked = transitionWorkOrder(store, {
    id: wo.id, appId: wo.appId, title: wo.title, track: wo.track, status: 'needs_human', workerError: 'cancelled',
  }, { expectedEpoch: old.executionEpoch, cancelled: true });
  const sleeper = Bun.spawn(['sleep', '15'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  const now = new Date().toISOString();
  writeSidecarWorkerRecord(opts.homeDir, {
    workOrderId: wo.id, executionEpoch: old.executionEpoch, runId: old.activeRunId!, pid: sleeper.pid,
    startedAt: now, updatedAt: now, phase: 'shipping', accountSlot: null, model: 'sandbox', lastActivity: 'deploying',
  });
  const manager = new AcpWorkerManager({ ...opts, detachedWorkers: { dbPath, noRex: true } });
  try {
    await expect(manager.handoffWorkOrderToRex(wo.id)).rejects.toThrow(/正在发布/);
    expect(isPidAlive(sleeper.pid)).toBe(true);

    const res = await manager.runWorkOrder(parked, { ...opts, trigger: 'retry', runnerCommand: 'exit 0' });
    expect(res.outcome).toBe('failed');
    expect(res.error).toContain('合入或部署中');
    expect(isPidAlive(sleeper.pid)).toBe(true);
  } finally {
    sleeper.kill('SIGKILL');
    await manager.dispose();
  }
});

test('a detached sidecar aborts promptly when it loses execution ownership in the store', async () => {
  const { wo, store, opts, dbPath } = fixture();
  const config = { ...opts, detachedWorkers: { dbPath, noRex: true } };
  const manager = new AcpWorkerManager(config);
  const pidFile = path.join(resolveWorktreePath(opts.homeDir, wo.appId, wo.id), 'worker.pid');
  const done = manager.runWorkOrder(wo, { ...opts, runnerCommand: 'echo $$ > worker.tmp && mv worker.tmp worker.pid && exec sleep 15' });
  try {
    for (let i = 0; i < 200 && !existsSync(pidFile); i++) await Bun.sleep(10);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(isPidAlive(pid)).toBe(true);

    // Revoke ownership in DB without sending any OS signal to the sidecar.
    const active = store.getWorkOrder(wo.id)!;
    transitionWorkOrder(store, {
      id: wo.id, appId: wo.appId, title: wo.title, track: wo.track, status: 'needs_human', workerError: 'revoked',
    }, { expectedEpoch: active.executionEpoch, cancelled: true });

    for (let i = 0; i < 80 && isPidAlive(pid); i++) await Bun.sleep(50);
    expect(isPidAlive(pid)).toBe(false);
    await done;
  } finally {
    await manager.dispose();
  }
});

test('a running sidecar stays known on a system without ps', () => {
  const { wo, opts } = fixture();
  const now = new Date().toISOString();
  const sleeper = Bun.spawn(['sleep', '15'], { argv0: 'worker-run', stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  const record = {
    workOrderId: wo.id, executionEpoch: 1, runId: 'run', pid: sleeper.pid, processMatch: 'worker-run',
    startedAt: now, updatedAt: now, phase: 'running' as const, accountSlot: null, model: 'sandbox', lastActivity: '',
  };
  const { PATH } = process.env;
  try {
    writeSidecarWorkerRecord(opts.homeDir, record);
    process.env.PATH = opts.homeDir;
    expect(getLiveSidecarWorker(opts.homeDir, wo.id)?.pid).toBe(sleeper.pid);
    process.env.PATH = PATH;
    // The number now belongs to some other program.
    writeSidecarWorkerRecord(opts.homeDir, { ...record, processMatch: 'something-else' });
    expect(getLiveSidecarWorker(opts.homeDir, wo.id)).toBeNull();
  } finally {
    process.env.PATH = PATH;
    sleeper.kill('SIGKILL');
  }
});

import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startDelivery } from '../src/delivery-attempt';
import { newDeploymentReceipt } from '../src/deployment-receipt';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { DEFAULT_SELF_HEAL_POLICY, resolvePolicyForApp } from '../src/policy';
import { WorkRecovery } from '../src/recovery';
import { ShipboxSelfHealer } from '../src/self-heal';
import { readHealState } from '../src/self-heal-state';
import { checkRepair, findRepair, repairedAt, switchToRepair, type DaemonControl } from '../src/self-repair';
import type { SelfHealIncident } from '../src/types';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { git, initGitRepo, silentLogger as logger, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

const exhausted = (workOrderId: string, fault: string): SelfHealIncident =>
  ({ kind: 'recovery_exhausted', appId: 'app', workOrderId, fault, error: 'receipt write failed' });

function shipbox(autoRepair = true) {
  const homeDir = harness.makeTempDir('repair');
  const repoRoot = path.join(homeDir, 'shipbox');
  initGitRepo(repoRoot);
  const write = (root: string, file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const commit = (root: string, message = 'change') => { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); return git(root, 'rev-parse', 'HEAD'); };
  write(repoRoot, 'package.json', JSON.stringify({
    name: 'demo', scripts: {
      typecheck: 'test ! -f broken',
      'verify:state': 'test ! -f broken-state',
      test: 'test ! -f broken-state && test ! -f broken-test',
    },
  }));
  write(repoRoot, 'packages/daemon/package.json', '{"name":"@shipbox/daemon"}');
  write(repoRoot, 'packages/daemon/src/store.ts', 'export const a = 1;\n');
  write(repoRoot, 'packages/daemon/test/a.test.ts', "test('a', () => { expect(1).toBe(1); expect(2).toBe(2); });\n");
  const base = commit(repoRoot);

  const launches: Array<{ cwd?: string; prompt: string }> = [];
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd !== '/mock/rex' && cmd !== '/mock/rex-label') return defaultExecCmd(cmd, args, opts);
    const reply = (value: object) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });
    if (args[0] === 'ls') return reply({ sessions: [{ session_id: 'session:main', label: 'shipbox' }] });
    if (args[0] !== 'window') return reply({ blocks: [] });
    launches.push({ cwd: opts?.cwd, prompt: args.at(-1)! });
    return reply({ session_id: 'session:main', block_id: `block:${launches.length}`, window_id: 'win:1' });
  };
  let now = 1_700_000_000_000;
  const store = new TestStore();
  const healer = new ShipboxSelfHealer({
    homeDir, store, logger, execCmd, rexBin: '/mock/rex', rexLabelBin: '/mock/rex-label', agentBin: '/mock/agent',
    defaultShipboxRepoRoot: repoRoot, nowFn: () => now, isRecovering: () => true,
    getPolicy: () => ({ ...DEFAULT_SELF_HEAL_POLICY, enabled: true, autoRepair }),
  });
  /** A daemon whose next process behaves as told. */
  const daemon = (next: 'healthy' | 'dead' | 'never_drains') => {
    let startedAt = now - 60_000;
    let restartAt = 0;
    let alive = true;
    const kicks: string[] = [];
    const control: DaemonControl = {
      health: async () => {
        if (restartAt && now >= restartAt) { startedAt = restartAt; restartAt = 0; alive = next === 'healthy'; }
        return alive ? { uptimeSec: Math.floor((now - startedAt) / 1000), sseConnected: true, draining: restartAt > 0 && next !== 'never_drains' } : null;
      },
      managed: async () => true,
      drain: async cancel => { restartAt = cancel || next === 'never_drains' ? 0 : now + 5_000; return true; },
      kick: async () => { kicks.push(git(repoRoot, 'rev-parse', 'HEAD')); alive = true; startedAt = now; },
      nowFn: () => now, sleep: async ms => { now += ms; },
    };
    return { control, kicks };
  };
  const start = async (id = 'wo_1', fault = 'fault') => {
    const result = await healer.reportIncident(exhausted(id, fault));
    const { branch, worktreePath } = readHealState(homeDir).repairs.find(repair => repair.fault === fault)!;
    return { result, branch, worktreePath };
  };
  const adopt = (branch: string, control: DaemonControl) => ({ repoRoot, homeDir, branch, exec: execCmd, control, log: () => {} });
  return {
    homeDir, repoRoot, base, write, commit, launches, healer, daemon, start, adopt, store,
    advance: (ms: number) => { now += ms; },
  };
}

test('one stopped order starts one isolated repair, and the same fault is not repaired twice in a week', async () => {
  const s = shipbox();
  using _store = s.store;
  const { result, worktreePath } = await s.start();
  expect(result.outcome).toBe('spawned_new');
  expect(s.launches[0]!.cwd).toBe(worktreePath);
  expect(s.launches[0]!.prompt).toContain('adopt-repair');
  expect(s.launches[0]!.prompt).not.toContain('需要谁做什么');
  expect(s.launches[0]!.prompt).toContain('不要虚构');
  expect(git(s.repoRoot, 'status', '--porcelain')).toBe('');
  expect((await s.healer.reportIncident(exhausted('wo_2', 'fault'))).outcome).toBe('skipped_repaired');
  expect((await s.healer.reportIncident(exhausted('wo_3', 'other'))).outcome).toBe('skipped_busy');
  // Two workers with one error used to start self-heal. Recovery gets to try first.
  s.store.blockedByFailure = () => ['wo_4', 'wo_5'];
  expect((await s.healer.reportIncident({ kind: 'worker_failed', appId: 'app', workOrderId: 'wo_4', error: 'boom' })).outcome).toBe('skipped_excluded');
  s.advance(8 * 24 * 3_600_000);
  expect((await s.healer.reportIncident(exhausted('wo_2', 'fault'))).outcome).toBe('spawned_new');
  expect(s.launches).toHaveLength(2);
});

test('without autoRepair the same incident only starts an investigation', async () => {
  const s = shipbox(false);
  using _store = s.store;
  expect((await s.healer.reportIncident(exhausted('wo_1', 'fault'))).outcome).toBe('spawned_new');
  expect(s.launches[0]).toMatchObject({ cwd: s.repoRoot });
  expect(s.launches[0]!.prompt).toContain('勿改代码');
  expect(git(s.repoRoot, 'branch', '--list', 'shipbox-repair/*')).toBe('');
});

test('a repair cannot loosen checks, change the database or skip the gates', async () => {
  const s = shipbox();
  using _store = s.store;
  const { branch, worktreePath } = await s.start();
  const opts = s.adopt(branch, s.daemon('healthy').control);
  const attempt = async (file: string, text: string | null) => {
    if (text === null) rmSync(path.join(worktreePath, file)); else s.write(worktreePath, file, text);
    s.commit(worktreePath);
    const error = await checkRepair(opts).then(() => 'passed', (e: Error) => e.message);
    git(worktreePath, 'reset', '-q', '--hard', s.base);
    return error;
  };
  expect(await attempt('packages/daemon/test/a.test.ts', null)).toContain('不允许删除测试');
  expect(await attempt('packages/daemon/test/a.test.ts', "test('a', () => { expect(1).toBe(1); });\n")).toContain('检查变少');
  expect(await attempt('packages/daemon/test/a.test.ts', "test.skip('a', () => { expect(1).toBe(1); expect(2).toBe(2); });\ntest('b', () => {});\n")).toContain('跳过了测试');
  expect(await attempt('package.json', '{}')).toContain('不允许修改');
  expect(await attempt('packages/daemon/src/self-repair.ts', '')).toContain('不允许修改');
  expect(await attempt('packages/daemon/src/store.ts', "db.run('ALTER TABLE runs ADD COLUMN x');\n")).toContain('数据库结构');
  expect(await attempt('broken', '')).toContain('typecheck 未通过');
  expect(await attempt('broken-state', '')).toContain('verify:state 未通过');
  expect(await attempt('broken-test', '')).toContain('test 未通过');
  expect(findRepair(s.homeDir, branch)?.checkedCommit).toBeUndefined();
  s.write(worktreePath, 'packages/daemon/src/store.ts', 'export const a = 2;\n');
  s.commit(worktreePath);
  await expect(switchToRepair(opts)).rejects.toThrow('没有通过检查');
  expect(git(s.repoRoot, 'rev-parse', 'HEAD')).toBe(s.base);
});

for (const [next, outcome] of [['healthy', 'adopted'], ['dead', 'rolled_back'], ['never_drains', 'rolled_back']] as const) {
  test(`switching to a repair when the next daemon is ${next} ends as ${outcome}`, async () => {
    const s = shipbox();
    using _store = s.store;
    const { branch, worktreePath } = await s.start();
    s.write(worktreePath, 'packages/daemon/src/store.ts', 'export const a = 2;\n');
    const head = s.commit(worktreePath);
    const { control, kicks } = s.daemon(next);
    const opts = s.adopt(branch, control);
    await checkRepair(opts);
    expect(git(s.repoRoot, 'rev-parse', 'HEAD')).toBe(s.base);
    expect(await switchToRepair(opts)).toBe(outcome);
    expect(git(s.repoRoot, 'rev-parse', 'HEAD')).toBe(outcome === 'adopted' ? head : s.base);
    expect(findRepair(s.homeDir, branch)!.outcome).toBe(outcome);
    expect(repairedAt(s.homeDir, 'fault') !== null).toBe(outcome === 'adopted');
    // Only a dead process is started by force, and only after the old code is back.
    expect(kicks).toEqual(next === 'dead' ? [s.base] : []);
  });
}

test('an order that recovery cannot get past is reported once, then runs once more after a repair', async () => {
  const s = shipbox();
  using store = s.store;
  const order = { id: 'wo_stuck', appId: 'app', title: 'stuck', track: 'A' as const };
  let wo = transitionWorkOrder(store, { ...order, status: 'needs_human' });
  // A day without the model service is no fault of Shipbox.
  const outage = { id: 'wo_outage', appId: 'app', title: 'outage', track: 'A' as const };
  let down = transitionWorkOrder(store, { ...outage, status: 'needs_human' });
  for (let i = 0; i <= 20; i++) {
    down = claimWorkOrderExecution(store, outage.id, { ownerKind: 'acp', trigger: i ? 'recover' : 'initial', expectedEpoch: down.executionEpoch });
    down = transitionWorkOrder(store, { ...outage, status: 'needs_human', workerError: "Runner 'pi' failed: 503 Service Unavailable" }, { expectedEpoch: down.executionEpoch });
  }
  const fail = (trigger: 'initial' | 'recover' | 'rebuild') => {
    wo = claimWorkOrderExecution(store, order.id, { ownerKind: 'acp', trigger, expectedEpoch: wo.executionEpoch });
    wo = transitionWorkOrder(store, { ...order, status: 'needs_human', workerError: 'worker exited 137' }, { expectedEpoch: wo.executionEpoch });
  };
  for (const trigger of ['initial', 'recover', 'recover', 'rebuild'] as const) fail(trigger);
  const reports: SelfHealIncident[] = [];
  let repaired: number | null = null;
  const recovery = new WorkRecovery({
    store, logger, homeDir: s.homeDir, workerManager: new AcpWorkerManager({ store, homeDir: s.homeDir }),
    resolvePolicy: app => resolvePolicyForApp({ dispatch: { autoRecover: true } }, app), resolveRepoRoot: () => s.repoRoot,
    paused: () => false, repairedAt: () => repaired, onExhausted: async incident => { reports.push(incident); return true; },
  });
  for (let i = 0; i < 3; i++) { await recovery.runOnce(); await recovery.settle(); }
  expect(recovery.view(down)).toMatchObject({ state: 'stopped', reason: 'attempts', cause: 'provider' });
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({ kind: 'recovery_exhausted', workOrderId: order.id });
  expect(recovery.view(wo)).toMatchObject({ state: 'stopped', reason: 'attempts' });
  await Bun.sleep(2);
  repaired = Date.now();
  expect(recovery.view(wo)).toMatchObject({ state: 'scheduled', action: 'resume' });
  await Bun.sleep(2);
  fail('recover');
  expect(recovery.view(wo)).toMatchObject({ state: 'stopped', reason: 'attempts' });
});

test('after a self-heal repair, an exhausted deploy_unknown order schedules a guarded republish instead of resuming a worker', async () => {
  const homeDir = harness.makeTempDir('repair-deploy-unknown');
  const repoRoot = path.join(homeDir, 'repo');
  const origin = path.join(homeDir, 'origin.git');
  initGitRepo(repoRoot);
  writeFileSync(path.join(repoRoot, 'base.txt'), 'base\n');
  git(repoRoot, 'add', 'base.txt');
  git(repoRoot, 'commit', '-qm', 'base');
  const base = git(repoRoot, 'rev-parse', 'HEAD');
  git(homeDir, 'init', '--bare', '-b', 'main', origin);
  git(repoRoot, 'remote', 'add', 'origin', origin);
  git(repoRoot, 'push', '-qu', 'origin', 'main');

  const id = 'wo_deploy_unknown_repair';
  const branch = sanitizeWorktreeBranch(id);
  const worktreePath = resolveWorktreePath(homeDir, 'app', id);
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repoRoot, 'worktree', 'add', '-qb', branch, worktreePath, 'main');
  writeFileSync(path.join(worktreePath, 'feature.txt'), 'done\n');
  git(worktreePath, 'add', 'feature.txt');
  git(worktreePath, 'commit', '-qm', 'feature');
  const candidate = git(worktreePath, 'rev-parse', 'HEAD');
  // Dirty main checkout forces isolated publishing, matching the incident setup.
  writeFileSync(path.join(repoRoot, 'local-wip.txt'), 'wip\n');

  const probe = '/mock/observe-live-sha';
  mkdirSync(path.join(homeDir, '.config/shipbox'), { recursive: true });
  writeFileSync(path.join(homeDir, '.config/shipbox/daemon.json'), JSON.stringify({
    repoPaths: { app: repoRoot },
    dispatch: { autoRecover: true, allowAutoShip: true, shipCommand: 'git push origin HEAD:main', deploymentCheckCommand: probe },
  }));
  let live = base;
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === probe) return { exitCode: 0, stdout: `${live}\n`, stderr: '' };
    if (cmd === 'sh') {
      const res = await defaultExecCmd(cmd, args, opts);
      live = git(origin, 'rev-parse', 'main');
      return res;
    }
    return defaultExecCmd(cmd, args, opts);
  };

  using store = new TestStore();
  let wo = transitionWorkOrder(store, { id, appId: 'app', title: 'ship feature', track: 'A', status: 'ready_review', worktreePath });
  const initialRun = claimWorkOrderExecution(store, id, { ownerKind: 'acp', trigger: 'initial', expectedEpoch: wo.executionEpoch });
  store.deliveries.save({
    ...startDelivery(store, initialRun, candidate, base, []),
    status: 'deployment_unknown', merged: false, pushed: false, deployed: false, deployCommand: 'git push origin HEAD:main',
    receipt: JSON.stringify({ ...newDeploymentReceipt('f'.repeat(40)), observedSha: base, exitCode: 1 }),
    error: '发布 fffffff 上线待核实：合入提交未确认落到主分支。保留现场，下次只核对目标版本。',
    endedAt: new Date().toISOString(),
  });
  wo = transitionWorkOrder(store, {
    id, appId: 'app', title: 'ship feature', track: 'A', status: 'ready_review',
    workerError: '发布 fffffff 上线待核实：合入提交未确认落到主分支。保留现场，下次只核对目标版本。',
  }, { expectedEpoch: initialRun.executionEpoch, eventKind: 'ship_failed' });
  for (let i = 0; i < 4; i++) {
    const run = claimWorkOrderExecution(store, id, { ownerKind: 'manual', trigger: 'recover', expectedEpoch: wo.executionEpoch });
    wo = transitionWorkOrder(store, {
      id, appId: 'app', title: 'ship feature', track: 'A', status: 'ready_review',
      workerError: '发布 fffffff 上线待核实：此前合入提交未确认落到主分支，请先核对。',
    }, { expectedEpoch: run.executionEpoch, eventKind: 'ship_failed' });
  }

  let repaired: number | null = null;
  const recovery = new WorkRecovery({
    store, logger, homeDir, execCmd, workerManager: new AcpWorkerManager({ store, homeDir }),
    resolvePolicy: app => resolvePolicyForApp({
      dispatch: {
        autoRecover: true, allowAutoShip: true, shipCommand: 'git push origin HEAD:main', deploymentCheckCommand: probe,
      },
    }, app),
    resolveRepoRoot: () => repoRoot, paused: () => false, repairedAt: () => repaired,
  });

  expect(recovery.view(wo)).toMatchObject({ state: 'stopped', reason: 'attempts', cause: 'deploy_unknown' });
  await Bun.sleep(2);
  repaired = Date.now();
  expect(recovery.view(wo)).toMatchObject({ state: 'scheduled', action: 'ship', cause: 'deploy_unknown' });
  expect(await recovery.runOnce()).toBe(id);
  await recovery.settle();
  expect(store.getWorkOrder(id)).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
});

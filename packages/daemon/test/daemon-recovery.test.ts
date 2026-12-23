import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startDelivery } from '../src/delivery-attempt';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { loadDaemonLocalConfig, resolvePolicyForApp } from '../src/policy';
import { WorkRecovery } from '../src/recovery';
import { planRecovery } from '../src/recovery-plan';
import { prepareRecovery } from '../src/recovery-rebuild';
import { defaultExecCmd } from '../src/exec';
import { DaemonStore } from '../src/store';
import type { DispatchPolicyConfig, WorkOrderRoundTrigger } from '../src/types';
import { errorIssueCode, workOrderIssue } from '../src/work-order-eligibility';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { ensureWorktree, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { git, initGitRepo, silentLogger as logger } from './worker-fixture';

const harness = createTestHarness();
const stores: DaemonStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  harness.cleanupAll();
});

const DAY = 24 * 60 * 60_000;
const policy = { autoRecover: true, recoverBudgetCny: 20, allowAutoShip: true, deploymentCheckCommand: null };

function openStore() {
  const store = new DaemonStore(':memory:');
  stores.push(store);
  return store;
}

/** Record finished runs exactly as workers do, through the ordinary transitions. */
function failedRuns(store: DaemonStore, id: string, runs: ReadonlyArray<readonly [WorkOrderRoundTrigger, string, number?]>) {
  const order = { id, appId: 'app', title: id, track: 'A' as const };
  let wo = transitionWorkOrder(store, { ...order, status: 'needs_human' });
  for (const [trigger, workerError, runCostCny] of runs) {
    wo = claimWorkOrderExecution(store, id, { ownerKind: 'acp', trigger, expectedEpoch: wo.executionEpoch });
    wo = transitionWorkOrder(store, { ...order, status: 'needs_human', workerError, runCostCny }, { expectedEpoch: wo.executionEpoch });
  }
  return wo;
}

test('an outage or an empty quota is told apart from a project that prints the same words', () => {
  for (const [code, text] of [
    ['quota', "Runner 'pi' failed: You exceeded your current quota, please check your plan and billing details."],
    ['quota', 'ACP provider error (gemini-x): Resource has been exhausted (e.g. check quota).'],
    ['quota', "Runner 'pi' failed: 429 {\"error\":{\"type\":\"rate_limit_error\"}}"],
    ['quota', "Runner 'pi' failed: You've hit your usage limit. Try again in 3 hours."],
    ['provider', "Runner 'pi' failed: 529 {\"error\":{\"type\":\"overloaded_error\"}}"],
    ['network', "Runner 'pi' failed (1): TypeError: fetch failed"],
    ['failed', '项目验证失败（退出码 1）\n(fail) shows "quota exceeded" after ECONNRESET'],
    ['deploy_failed', '部署命令 `make ship` 执行失败 (exit 1)\nupstream said: too many requests'],
    ['failed', "Runner 'pi' failed (1): Cannot find module 'x'"],
  ] as const) expect([text, errorIssueCode(text)]).toEqual([text, code]);
  const store = openStore();
  const limited = failedRuns(store, 'wo_429', [['initial', '⚠ RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model.']]);
  expect(workOrderIssue(limited)?.code).toBe('quota');
});

test('the next step follows from the recorded cause, and every chain ends', () => {
  const store = openStore();
  let n = 0;
  const plan = (runs: Parameters<typeof failedRuns>[2], override: Partial<typeof policy> = {}, later = 0) =>
    planRecovery(store, failedRuns(store, `wo_${n++}`, runs), { ...policy, ...override }, Date.now() + later);
  const QUOTA = 'RESOURCE_EXHAUSTED: quota exceeded';
  const RESTART = 'Interrupted by previous daemon shutdown; ready to retry';

  expect(plan([['initial', 'boom']], { autoRecover: false })).toBeNull();
  expect(plan([['initial', 'boom']])).toMatchObject({ action: 'resume', cause: 'failed', attempt: 0 });
  expect(plan([['initial', 'boom'], ['recover', 'boom']])).toMatchObject({ action: 'resume', attempt: 1 });
  expect(plan([['initial', 'boom'], ['recover', 'boom'], ['recover', 'boom']])).toMatchObject({ action: 'rebuild', heavy: true });
  expect(plan([['initial', 'boom'], ['recover', 'boom'], ['recover', 'boom'], ['rebuild', 'boom']]))
    .toMatchObject({ state: 'stopped', action: null, reason: 'attempts' });
  // A person acted, so the count starts again.
  expect(plan([['initial', 'boom'], ['rebuild', 'boom'], ['retry', 'boom']])).toMatchObject({ action: 'resume', attempt: 0 });

  // Waiting for quota is not an attempt at the work, but it still costs money and gets old.
  const waits = Array.from({ length: 9 }, () => ['recover', QUOTA] as const);
  expect(plan([['initial', QUOTA], ...waits])).toMatchObject({ action: 'resume', cause: 'quota' });
  expect(plan([['initial', QUOTA], ['recover', QUOTA, 21]])).toMatchObject({ reason: 'budget' });
  // Money comes first: 'attempts' would hand the order to self-heal for one more paid run.
  expect(plan([['initial', 'boom'], ['recover', 'boom', 21], ['recover', 'boom'], ['rebuild', 'boom']])).toMatchObject({ reason: 'budget' });
  expect(plan([['initial', QUOTA]], {}, 4 * DAY)).toMatchObject({ action: 'resume' });
  expect(plan([['initial', QUOTA]], {}, 11 * DAY)).toMatchObject({ reason: 'stale' });
  expect(plan([['initial', RESTART]], {}, 4 * DAY)).toMatchObject({ reason: 'stale' });

  // Alternating causes cannot reset the overall limit.
  expect(plan([['initial', 'boom'], ...['a', 'b', 'c'].flatMap(() => [['recover', RESTART], ['recover', 'boom']] as const)]))
    .toMatchObject({ reason: 'attempts' });
  expect(plan([['initial', '待主干修复后重试']])).toMatchObject({ state: 'waiting_main' });
});

test('orders that a person controls or that publish without proof are left alone', () => {
  const store = openStore();
  const wo = failedRuns(store, 'wo_manual', [['initial', 'boom']]);
  expect(planRecovery(store, { ...wo, manualControl: true }, policy)).toBeNull();
  expect(planRecovery(store, { ...wo, kind: 'requirement' }, policy)).toBeNull();
  expect(planRecovery(store, { ...wo, status: 'ready_review' }, { ...policy, allowAutoShip: false })).toBeNull();

  const running = claimWorkOrderExecution(store, wo.id, { ownerKind: 'acp', trigger: 'retry', expectedEpoch: wo.executionEpoch });
  const delivery = startDelivery(store, running, 'a'.repeat(40), 'main', []);
  const interrupted = (deployCommand: string | null) => {
    store.deliveries.save({ ...delivery, status: 'failed', merged: true, deployCommand, endedAt: new Date().toISOString() });
    return planRecovery(store, store.getWorkOrder(wo.id)!, policy);
  };
  transitionWorkOrder(store, {
    id: wo.id, appId: 'app', title: wo.title, track: 'A', status: 'needs_human', workerError: '交付过程中断，请核实合入和部署结果再继续。',
  }, { expectedEpoch: running.executionEpoch, eventKind: 'ship_failed' });
  expect(interrupted('deploy')).toMatchObject({ state: 'stopped', reason: 'unverifiable' });
  expect(interrupted(null)).toMatchObject({ action: 'ship' });

  const cancelled = claimWorkOrderExecution(store, wo.id, {
    ownerKind: 'acp', trigger: 'retry', expectedEpoch: store.getWorkOrder(wo.id)!.executionEpoch,
  });
  transitionWorkOrder(store, {
    id: wo.id, appId: 'app', title: wo.title, track: 'A', status: 'needs_human', workerError: 'stopped',
  }, { expectedEpoch: cancelled.executionEpoch, cancelled: true });
  expect(planRecovery(store, store.getWorkOrder(wo.id)!, policy)).toBeNull();
});

const deliver = '```shipbox-worker\n{"version":1,"action":"deliver","userSummary":"已更新列表。"}\n```';
const reply = `printf '%s\\n' '${JSON.stringify({ text: deliver, sessionId: 's', costUsd: 0.1 }).replaceAll("'", "'\\''")}'`;

function pipeline(dispatch: Partial<DispatchPolicyConfig> & { runnerCommand: string }) {
  const homeDir = harness.makeTempDir('recovery');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const configPath = path.join(homeDir, '.config/shipbox/daemon.json');
  mkdirSync(path.dirname(configPath), { recursive: true });
  const configure = (change: Partial<DispatchPolicyConfig>) => writeFileSync(configPath, JSON.stringify({
    repoPaths: { app: repoRoot },
    dispatch: { runner: 'command', autoRecover: true, allowAutoShip: true, highRiskReview: false, ...dispatch, ...change },
  }));
  configure({});
  const store = openStore();
  const workerManager = new AcpWorkerManager({ store, homeDir });
  let clock = 0;
  const recovery = new WorkRecovery({
    store, homeDir, logger, inbox: null, workerManager, resolveRepoRoot: () => repoRoot, paused: () => false,
    resolvePolicy: app => resolvePolicyForApp(loadDaemonLocalConfig(configPath), app), nowFn: () => Date.now() + clock,
  });
  const queue = (id: string) => transitionWorkOrder(store, { id, appId: 'app', title: id, track: 'A', status: 'queued' });
  const run = (id: string) => workerManager.runWorkOrder(queue(id), {
    ...resolvePolicyForApp(loadDaemonLocalConfig(configPath), 'app').dispatch, repoRoot, homeDir, store, logger, inbox: null,
  });
  const step = async (minutes = 3) => {
    clock += minutes * 60_000;
    const started = await recovery.runOnce();
    await recovery.settle();
    return started;
  };
  return { homeDir, repoRoot, store, recovery, configure, run, step };
}

test('an order that keeps conflicting is rebuilt from the latest main, keeps its old commits, and ships', async () => {
  const edit = (text: string) => `cat >/dev/null; echo ${text} > index.ts && git add index.ts && git commit -qm ${text} && ${reply}`;
  const p = pipeline({ runnerCommand: edit('first') });
  const id = 'wo_conflict';
  // Someone else changes the same line while the worker is busy.
  p.configure({ runnerCommand: `${edit('first')}; cd ${p.repoRoot} && echo other > index.ts && git commit -qam other` });
  const first = await p.run(id);
  expect(p.recovery.view(first.workOrder)).toMatchObject({ cause: 'merge_conflict', action: 'rebuild', state: 'scheduled' });
  const oldTip = git(p.repoRoot, 'rev-parse', sanitizeWorktreeBranch(id));

  p.configure({ runnerCommand: edit('second') });
  expect(await p.step(0)).toBeNull();
  expect(await p.step()).toBe(id);
  const done = p.store.getWorkOrder(id)!;
  expect(done).toMatchObject({ status: 'shipped' });
  expect(p.store.runs.list(id).map(run => run.trigger)).toEqual(['initial', 'rebuild']);
  expect(readFileSync(path.join(p.repoRoot, 'index.ts'), 'utf8')).toBe('second\n');
  expect(git(p.repoRoot, 'log', '--format=%s', '--first-parent', '-3').split('\n')).toContain('other');
  expect(git(p.repoRoot, 'for-each-ref', '--format=%(objectname)', 'refs/shipbox/superseded')).toBe(oldTip);
});

test('edits made after the run ended stop recovery, and a revert on main is never overruled', async () => {
  const feature = `cat >/dev/null; echo new > feature.ts && git add feature.ts && git commit -qm feature && ${reply}`;
  const p = pipeline({ runnerCommand: 'cat >/dev/null; exit 7' });
  const touched = (await p.run('wo_touched')).workOrder;
  const file = path.join(touched.worktreePath!, 'mine.ts');
  writeFileSync(file, 'by hand');
  const later = new Date(Date.now() + 2 * 60_000);
  utimesSync(file, later, later);
  expect(await p.step()).toBeNull();
  expect(p.recovery.view(p.store.getWorkOrder(touched.id)!)).toMatchObject({ state: 'stopped', reason: 'edited' });
  expect(p.store.runs.list(touched.id)).toHaveLength(1);

  git(p.repoRoot, 'init', '--bare', '-b', 'main', path.join(p.homeDir, 'origin.git'));
  git(p.repoRoot, 'remote', 'add', 'origin', path.join(p.homeDir, 'origin.git'));
  git(p.repoRoot, 'push', '-q', '-u', 'origin', 'main');
  // The change reaches origin, then the command fails for an unknown reason.
  p.configure({ runnerCommand: feature, shipCommand: 'git push -q origin HEAD:main; echo unusual output; exit 9' });
  await p.run('wo_reverted');
  const merged = git(p.repoRoot, 'rev-parse', 'origin/main');
  git(p.repoRoot, 'reset', '-q', '--hard', 'origin/main');
  git(p.repoRoot, 'revert', '--no-edit', '-m', '1', merged);
  git(p.repoRoot, 'push', '-q', 'origin', 'main');
  expect(await p.step()).toBeNull();
  expect(p.recovery.view(p.store.getWorkOrder('wo_reverted')!)).toMatchObject({ state: 'stopped', reason: 'reverted' });
  expect(p.store.runs.list('wo_reverted')).toHaveLength(1);
});

test('one order probes a shared outage while the others wait for its result', async () => {
  const p = pipeline({ runnerCommand: 'cat >/dev/null; echo "RESOURCE_EXHAUSTED: quota exceeded" >&2; exit 1' });
  const ids = ['wo_a', 'wo_b', 'wo_c'];
  for (const id of ids) failedRuns(p.store, id, [['initial', 'RESOURCE_EXHAUSTED: quota exceeded']]);
  const attempts = () => ids.reduce((sum, id) => sum + p.store.runs.list(id).length - 1, 0);
  expect(await p.step(16)).toBe('wo_a');
  expect(attempts()).toBe(1);
  // The probe failed, so its longer wait now applies to all three.
  expect(await p.step(5)).toBeNull();
  expect(attempts()).toBe(1);
});

test('a branch that was checked against a broken main receives the repair before it is checked again', async () => {
  const store = openStore();
  const homeDir = harness.makeTempDir('main-repair');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const branchName = sanitizeWorktreeBranch('wo_main');
  const worktreePath = path.join(homeDir, 'worktree');
  await ensureWorktree(repoRoot, worktreePath, branchName, defaultExecCmd);
  git(worktreePath, 'commit', '-q', '--allow-empty', '-m', 'work');
  writeFileSync(path.join(repoRoot, 'repair.ts'), 'fixed');
  git(repoRoot, 'add', '.');
  git(repoRoot, 'commit', '-qm', 'repair main');

  const prepare = async (error: string) => {
    const wo = failedRuns(store, 'wo_main', [['initial', error]]);
    const running = claimWorkOrderExecution(store, wo.id, { ownerKind: 'acp', trigger: 'recover', expectedEpoch: wo.executionEpoch });
    return prepareRecovery(store, running, { repoRoot, worktreePath, branchName, workOrderId: wo.id, execCmd: defaultExecCmd });
  };
  expect(await prepare('已跳过自动自修，待主干修复后重试')).toContain('已并入最新主干');
  expect(readFileSync(path.join(worktreePath, 'repair.ts'), 'utf8')).toBe('fixed');
  expect(git(worktreePath, 'log', '--format=%s').split('\n')).toContain('work');
});

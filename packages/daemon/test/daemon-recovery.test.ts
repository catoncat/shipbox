import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startDelivery } from '../src/delivery-attempt';
import { newDeploymentReceipt } from '../src/deployment-receipt';
import { createDaemonHttpApp, type DaemonHttpServerDeps } from '../src/http-api';
import { explainCheckFailure } from '../src/install-failure';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { loadDaemonLocalConfig, resolvePolicyForApp } from '../src/policy';
import { WorkRecovery } from '../src/recovery';
import { planRecovery, readStop, resumeStep } from '../src/recovery-plan';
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
  expect(plan([['initial', 'boom'], ['recover', 'boom'], ['recover', 'boom']])).toMatchObject({ action: 'rebuild', workerTier: 'heavy' });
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

  // Economy orders step up one tier (economy -> standard) on capability failures, not waiting causes.
  const eco = (id: string, runs: Parameters<typeof failedRuns>[2]) => {
    const wo = failedRuns(store, id, runs);
    return planRecovery(store, { ...wo, workerTier: 'economy' }, policy, Date.now());
  };
  expect(eco('wo_eco_fail', [['initial', 'boom']])).toMatchObject({ action: 'resume', workerTier: 'standard' });
  expect(eco('wo_eco_conflict', [['initial', '合并冲突']])).toMatchObject({ action: 'rebuild', workerTier: 'standard' });
  expect(eco('wo_eco_quota', [['initial', QUOTA]])?.workerTier).toBeUndefined();
  expect(eco('wo_eco_restart', [['initial', RESTART]])?.workerTier).toBeUndefined();

  // Standard orders do not blindly escalate to 3x heavy on merge conflicts or once cycle spend already hit recoverBudgetCny.
  const stdConflict = plan([['initial', '合并冲突']]);
  expect(stdConflict).toMatchObject({ action: 'rebuild' });
  expect(stdConflict?.workerTier).toBeUndefined();
  const expensiveRebuild = plan([['initial', '部署命令 `bun run sync` 执行失败 (exit 1)', 25]]);
  expect(expensiveRebuild).toMatchObject({ action: 'rebuild' });
  expect(expensiveRebuild?.workerTier).toBeUndefined();
  const affordableRebuild = plan([['initial', '部署命令 `bun run sync` 执行失败 (exit 1)', 12]]);
  expect(affordableRebuild).toMatchObject({ action: 'rebuild', workerTier: 'heavy' });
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

test('a note that no run has read never replaces the wait for an empty quota', () => {
  const store = openStore();
  const QUOTA = 'RESOURCE_EXHAUSTED: quota exceeded';
  const note = (id: string, seconds: number) => store.operatorNotes.add(id, 'keep the total', new Date(Date.now() + seconds * 1000).toISOString());
  const plan = (id: string) => planRecovery(store, store.getWorkOrder(id)!, policy, Date.now() + 5000);

  // An answered requirement: the note is older than the run, and the run ended before an agent read it.
  note('wo_answered', -60);
  failedRuns(store, 'wo_answered', [['initial', QUOTA], ['recover', QUOTA], ['recover', QUOTA]]);
  expect(plan('wo_answered')).toMatchObject({ cause: 'quota', attempt: 2 });
  expect(Date.parse(plan('wo_answered')!.nextAt!) - Date.now()).toBeGreaterThan(50 * 60_000);
  note('wo_crashed', -60);
  failedRuns(store, 'wo_crashed', [['initial', 'boom'], ['recover', 'boom'], ['recover', 'boom'], ['rebuild', 'boom']]);
  expect(plan('wo_crashed')).toMatchObject({ state: 'stopped', reason: 'attempts' });

  // Written while the run was going: the next run should read it at once, unless the service is what is missing.
  const during = (id: string, error: string | undefined) => {
    failedRuns(store, id, []);
    const { executionEpoch } = claimWorkOrderExecution(store, id, { ownerKind: 'acp', trigger: 'initial', expectedEpoch: store.getWorkOrder(id)!.executionEpoch });
    Bun.sleepSync(3);
    store.operatorNotes.add(id, 'keep the total');
    transitionWorkOrder(store, { id, appId: 'app', title: id, track: 'A', status: 'needs_human', workerError: error }, { expectedEpoch: executionEpoch });
    return plan(id);
  };
  expect(during('wo_held', undefined)).toMatchObject({ cause: 'new_note', action: 'resume' });
  expect(during('wo_late', 'boom')).toMatchObject({ cause: 'new_note', action: 'resume' });
  expect(during('wo_empty', QUOTA)).toMatchObject({ cause: 'quota' });
});

test('a linked secondary note during a manual publish never triggers automatic new_note resume, while a primary note does', () => {
  const store = openStore();
  const afterManualRun = (id: string, noteThreadId: string, workerError?: string) => {
    const base = transitionWorkOrder(store, {
      id, appId: 'app', title: id, track: 'A', status: 'ready_review',
      primaryThreadId: `${id}_p`, threadIds: [`${id}_p`, `${id}_s`],
    });
    const run = claimWorkOrderExecution(store, id, {
      ownerKind: 'manual', trigger: 'manual', expectedEpoch: base.executionEpoch, status: 'ready_review',
    });
    Bun.sleepSync(3);
    store.operatorNotes.add(id, '补充说明', new Date().toISOString(), noteThreadId);
    Bun.sleepSync(3);
    return transitionWorkOrder(store, {
      id, appId: 'app', title: id, track: 'A', status: 'ready_review', workerError,
    }, { expectedEpoch: run.executionEpoch });
  };

  expect(planRecovery(store, afterManualRun('wo_sec_fail', 'wo_sec_fail_s', 'boom'), policy)?.cause).not.toBe('new_note');
  expect(planRecovery(store, afterManualRun('wo_sec_paused', 'wo_sec_paused_s', '本次修改已部署上线，交付期间收到新补充，请核对后继续。'), policy)).toBeNull();
  expect(planRecovery(store, afterManualRun('wo_sec_clean', 'wo_sec_clean_s'), policy)).toBeNull();
  expect(planRecovery(store, afterManualRun('wo_pri_fail', 'wo_pri_fail_p', 'boom'), policy)).toMatchObject({ cause: 'new_note', action: 'resume' });
  expect(planRecovery(store, afterManualRun('wo_pri_paused', 'wo_pri_paused_p', '本次修改已部署上线，交付期间收到新补充，请核对后继续。'), policy)).toMatchObject({ cause: 'new_note', action: 'resume' });
  expect(planRecovery(store, afterManualRun('wo_pri_clean', 'wo_pri_clean_p'), policy)).toMatchObject({ cause: 'new_note', action: 'resume' });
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
    store, homeDir, logger, inbox: null, workerManager,
    resolveRepoRoot: app => loadDaemonLocalConfig(configPath).repoPaths?.[app] ?? null, paused: () => false,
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

  let n = 0;
  const prepare = async (error: string, trigger: 'recover' | 'retry' = 'recover') => {
    const wo = failedRuns(store, `wo_main_${n++}`, [['initial', error]]);
    const running = claimWorkOrderExecution(store, wo.id, { ownerKind: 'acp', trigger, expectedEpoch: wo.executionEpoch });
    return prepareRecovery(store, running, { repoRoot, worktreePath, branchName, workOrderId: wo.id, execCmd: defaultExecCmd });
  };
  expect(await prepare('已跳过自动自修，待主干修复后重试')).toContain('已并入最新主干');
  expect(readFileSync(path.join(worktreePath, 'repair.ts'), 'utf8')).toBe('fixed');
  expect(git(worktreePath, 'log', '--format=%s').split('\n')).toContain('work');

  git(repoRoot, 'commit', '-q', '--allow-empty', '-m', 'second repair');
  expect(await prepare('已跳过自动自修，待主干修复后重试', 'retry')).toContain('已并入最新主干');

  // The branch holds the lockfile that main has repaired since. An outage has nothing to do with main.
  git(repoRoot, 'commit', '-q', '--allow-empty', '-m', 'repair the lockfile');
  expect(await prepare(`${INSTALL}\nconnect ECONNREFUSED 192.0.2.1:443`)).toBeNull();
  expect(await prepare(`${INSTALL}\nERR_PNPM_OUTDATED_LOCKFILE`)).toContain('已并入最新主干');
}, 30_000);

const QUOTA = 'RESOURCE_EXHAUSTED: quota exceeded';
const outOfQuota = `cat >/dev/null; echo "${QUOTA}" >&2; exit 1`;
const finish = `cat >/dev/null; f=$(basename "$PWD").ts; echo done > "$f" && git add "$f" && git commit -qm "$f" && ${reply}`;

test('a joint resume sends one order first and holds the others back while the cause is still there', async () => {
  const p = pipeline({ runnerCommand: outOfQuota, autoRecover: false });
  const ids = ['wo_a', 'wo_b', 'wo_c', 'wo_d'];
  for (const id of ids) failedRuns(p.store, id, [['initial', QUOTA]]);
  const triggers = () => ids.map(id => p.store.runs.list(id).slice(1).map(run => run.trigger).join());
  const [fault] = p.recovery.faults();
  expect(fault).toMatchObject({ cause: 'quota', appId: null, state: 'stopped', message: QUOTA });
  expect(fault!.orders.map(order => order.id).toSorted()).toEqual(ids);
  expect(await p.step(60)).toBeNull();

  expect(p.recovery.resumeFault('gone')).toBeNull();
  expect(p.recovery.resumeFault(fault!.id)!.resumed).toHaveLength(4);
  // Asking twice adds nothing.
  p.recovery.resumeFault(fault!.id);
  expect(p.store.listWorkOrderEvents('wo_b').filter(e => e.kind === 'resume_requested')).toHaveLength(1);
  expect(p.recovery.faults()[0]!.state).toBe('resuming');
  expect(await p.step(0)).toBe('wo_a');
  expect(await p.step(0)).toBeNull();
  expect(triggers()).toEqual(['retry', '', '', '']);
  expect(p.recovery.faults()).toMatchObject([{ id: fault!.id, state: 'stopped' }]);

  // The quota is back. A change of status in between withdraws the request for that order only.
  p.configure({ runnerCommand: finish });
  p.recovery.resumeFault(fault!.id);
  const { appId, title, track } = p.store.getWorkOrder('wo_c')!;
  for (const status of ['needs_info', 'needs_human'] as const) transitionWorkOrder(p.store, { id: 'wo_c', appId, title, track, status });
  const started = [await p.recovery.runOnce()];
  expect(await p.recovery.runOnce()).toBeNull();
  expect(p.recovery.faults()).toMatchObject([{ state: 'trying' }]);
  await p.recovery.settle();
  // The first one got through, so the others need not wait for each other.
  started.push(await p.recovery.runOnce(), await p.recovery.runOnce());
  await p.recovery.settle();
  expect(started.toSorted()).toEqual(['wo_a', 'wo_b', 'wo_d']);
  expect(await p.step(0)).toBeNull();
  expect(ids.map(id => p.store.getWorkOrder(id)!.status)).toEqual(['shipped', 'shipped', 'needs_human', 'shipped']);
});

test('a long run answers an empty quota, but not a failed check that shows at the end', async () => {
  const p = pipeline({ runnerCommand: `sleep 1; ${finish}`, autoRecover: false });
  for (const id of ['wo_check_1', 'wo_check_2']) failedRuns(p.store, id, [['initial', '项目验证失败（退出码 1）\n(fail) cart total']]);
  p.recovery.resumeFault(p.recovery.faults()[0]!.id);
  expect(await p.recovery.runOnce()).toBe('wo_check_1');
  expect(await p.step(11)).toBeNull();
  expect(await p.step(0)).toBe('wo_check_2');

  for (const id of ['wo_quota_1', 'wo_quota_2']) failedRuns(p.store, id, [['initial', QUOTA]]);
  p.recovery.resumeFault(p.recovery.faults()[0]!.id);
  expect(await p.recovery.runOnce()).toBe('wo_quota_1');
  expect(await p.recovery.runOnce()).toBeNull();
  expect(await p.step(11)).toBe('wo_quota_2');
}, 20_000);

test('with recovery on, asking brings the wait forward without giving orders new attempts', async () => {
  const p = pipeline({ runnerCommand: outOfQuota });
  for (const id of ['wo_a', 'wo_b']) failedRuns(p.store, id, [['initial', QUOTA]]);
  const [fault] = p.recovery.faults();
  expect(fault).toMatchObject({ state: 'waiting' });
  expect(fault!.nextAt).not.toBeNull();
  expect(await p.step(0)).toBeNull();
  p.recovery.resumeFault(fault!.id);
  const first = await p.step(0);
  expect(first).not.toBeNull();
  expect(p.store.runs.list(first!).map(run => run.trigger)).toEqual(['initial', 'recover']);
  // It failed again, so the usual wait applies to both.
  expect(await p.step(0)).toBeNull();
  expect(p.recovery.faults()).toMatchObject([{ state: 'waiting' }]);
});

test('orders that the daily limit holds back are not announced as a retry, and asking still starts them', async () => {
  const p = pipeline({ runnerCommand: finish, recoverBudgetCny: 5 });
  // Another order used up what automatic runs may cost in a day.
  failedRuns(p.store, 'wo_costly', [['initial', 'boom'], ['recover', 'boom', 25]]);
  const { id } = failedRuns(p.store, 'wo_a', [['initial', QUOTA]]);
  const fault = () => p.recovery.faults().find(item => item.cause === 'quota')!;
  expect(p.recovery.view(p.store.getWorkOrder(id)!)).toMatchObject({ state: 'stopped', action: null, reason: 'daily' });
  expect(fault()).toMatchObject({ state: 'stopped', nextAt: null });
  expect(await p.step(60)).toBeNull();
  p.recovery.resumeFault(fault().id);
  expect(fault().state).toBe('resuming');
  expect(await p.step(0)).toBe(id);
  expect(p.store.getWorkOrder(id)!.status).toBe('shipped');
});

test('only orders with the same recorded cause form a fault, and none is published on a guess', async () => {
  const p = pipeline({ runnerCommand: finish, autoRecover: false });
  const verify = (name: string, ms: number) => `项目验证失败（退出码 1）\n(fail) ${name} [${ms}.10ms]\n 41 pass`;
  failedRuns(p.store, 'wo_1', [['initial', verify('cart total', 12)]]);
  failedRuns(p.store, 'wo_2', [['initial', verify('cart total', 345)]]);
  failedRuns(p.store, 'wo_3', [['initial', verify('login form', 12)]]);
  failedRuns(p.store, 'wo_4', [['initial', '合并冲突：src/a.ts']]);
  failedRuns(p.store, 'wo_5', [['initial', '合并冲突：src/a.ts']]);
  transitionWorkOrder(p.store, { id: 'wo_question', appId: 'app', title: 'q', track: 'A', status: 'needs_human' });
  const members = () => p.recovery.faults().map(fault => fault.orders.map(order => order.id).toSorted().join()).toSorted();
  expect(members()).toEqual(['wo_1,wo_2', 'wo_3', 'wo_4', 'wo_5']);

  // The publish was interrupted and nothing can tell which version is live.
  const stopped = failedRuns(p.store, 'wo_live', [['initial', 'boom']]);
  const running = claimWorkOrderExecution(p.store, stopped.id, { ownerKind: 'acp', trigger: 'retry', expectedEpoch: stopped.executionEpoch });
  p.store.deliveries.save({
    ...startDelivery(p.store, running, 'a'.repeat(40), 'main', []), status: 'failed', merged: true, deployCommand: 'deploy', endedAt: new Date().toISOString(),
  });
  transitionWorkOrder(p.store, {
    id: stopped.id, appId: 'app', title: stopped.title, track: 'A', status: 'needs_human', workerError: '交付过程中断，请核实合入和部署结果再继续。',
  }, { expectedEpoch: running.executionEpoch, eventKind: 'ship_failed' });
  const live = () => p.recovery.faults().find(fault => fault.cause === 'deploy_unknown')!;
  expect(live().orders).toMatchObject([{ id: 'wo_live', blocked: { code: 'unverifiable' } }]);

  // With a check command recovery looks for itself. Asking must not shorten the waits before a second publish.
  p.store.deliveries.save({
    ...p.store.deliveries.latest(p.store.runs.list('wo_live').at(-1)!)!, receipt: JSON.stringify(newDeploymentReceipt('a'.repeat(40))),
  });
  p.configure({ autoRecover: true, deploymentCheckCommand: '/usr/bin/true' });
  expect(live()).toMatchObject({ state: 'waiting', orders: [{ blocked: { code: 'checking' } }] });
  p.configure({});

  // Every check passed and only the command failed. Publishing again needs the permission to publish.
  const unshipped = failedRuns(p.store, 'wo_ship', [['initial', 'boom']]);
  const shipping = claimWorkOrderExecution(p.store, unshipped.id, { ownerKind: 'acp', trigger: 'retry', expectedEpoch: unshipped.executionEpoch });
  p.store.deliveries.save({
    ...startDelivery(p.store, shipping, 'b'.repeat(40), 'main', []), status: 'failed', endedAt: new Date().toISOString(),
  });
  const failed = transitionWorkOrder(p.store, {
    id: unshipped.id, appId: 'app', title: unshipped.title, track: 'A', status: 'needs_human', workerError: '部署命令 `deploy` 执行失败 (exit 1)\nodd output',
  }, { expectedEpoch: shipping.executionEpoch, eventKind: 'ship_failed' });
  const stop = readStop(p.store, failed, policy)!;
  expect([resumeStep(stop, true), resumeStep(stop, false)]).toMatchObject([{ action: 'ship' }, { action: 'resume' }]);

  const app = createDaemonHttpApp({
    store: p.store, port: 0, getRuntimeState: () => ({ sseConnected: true, startedAtMs: 0, lastEventAt: null }),
    loadConfig: () => ({}), saveConfig: () => {}, listFaults: id => p.recovery.faults(id), onResumeFault: id => p.recovery.resumeFault(id),
    onTriageWorkOrder: async () => { throw new Error('unused'); }, onRunAcpWorker: async () => { throw new Error('unused'); },
    onAttachRex: async () => { throw new Error('unused'); },
  } as DaemonHttpServerDeps);
  const post = (id: string) => app.request(`/api/faults/${id}/resume`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const refused = await post(live().id);
  expect([refused.status, (await refused.json() as { code: string }).code]).toEqual([409, 'unverifiable']);
  expect((await post('gone')).status).toBe(404);
  const listed = await (await app.request('/api/faults?app=other')).json() as { items: unknown[] };
  expect(listed.items).toEqual([]);
  const conflict = p.recovery.faults().find(fault => fault.orders[0]!.id === 'wo_4')!;
  expect(await (await post(conflict.id)).json()).toMatchObject({ resumed: ['wo_4'], blocked: [] });
  expect(await p.step(0)).toBe('wo_4');
  expect(p.store.runs.list('wo_live')).toHaveLength(2);
});

const INSTALL = '依赖安装失败（pnpm install，退出码 1）';
const NO_TOOL = '项目验证失败（退出码 127）\nsh: vitest: command not found';

test('a failed installation is the cause only when the checks miss something', () => {
  for (const [code, check] of [
    ['install_failed', NO_TOOL],
    ['install_failed', '项目验证失败（退出码 1）\nerror: Cannot find package "hono" from "/w/src/app.ts"'],
    // The repair step adds this when every failing file is outside the order's change. The main branch is not at fault here.
    ['install_failed', "项目验证失败（退出码 2）\nsrc/a.ts(1,1): error TS2307: Cannot find module 'hono'（门禁报错仅涉及本工单未修改的文件，待主干修复后重试）"],
    // An optional setup script can fail on every order. A defect in the order's own code must stay visible.
    ['failed', "项目验证失败（退出码 2）\nsrc/a.ts(1,1): error TS2307: Cannot find module './cart'"],
    ['failed', '项目验证失败（退出码 1）\n(fail) cart total [12.10ms]'],
  ] as const) {
    const text = explainCheckFailure(`${INSTALL}\nERR_PNPM_OUTDATED_LOCKFILE`, check);
    expect([check, errorIssueCode(text)]).toEqual([check, code]);
    expect(text).toContain(check);
    expect(text).toContain(INSTALL);
  }
  expect(explainCheckFailure(null, NO_TOOL)).toBe(NO_TOOL);

  const store = openStore();
  let n = 0;
  const plan = (output: string, tries = 0, step = INSTALL) => {
    const error = `${step}\n${output}\n${NO_TOOL}`;
    return planRecovery(store, failedRuns(store, `wo_${n++}`, [['initial', error], ...Array.from({ length: tries }, () => ['recover', error] as const)]), policy);
  };
  const outage = 'ERR_PNPM_RESOLVING_NPM_RESOLVER_NETWORK_ERROR: tcp connect error: Connection refused (os error 61)';
  expect(plan(outage, 6)).toMatchObject({ cause: 'install_failed', action: 'resume', state: 'scheduled' });
  // The check says "command not found" as well. That is a result of the outage and not a missing installer.
  expect(plan('sh: pnpm: command not found', 0, '依赖安装失败（pnpm install，退出码 127）')).toMatchObject({ state: 'stopped', reason: 'environment' });
  expect(plan('ERR_PNPM_OUTDATED_LOCKFILE')).toMatchObject({ action: 'resume' });
  expect(plan('ERR_PNPM_OUTDATED_LOCKFILE', 1)).toMatchObject({ state: 'stopped', reason: 'attempts' });
});

test('orders whose installation fails form one fault, and retries cost nothing until it works', async () => {
  const p = pipeline({ runnerCommand: finish });
  const registry = path.join(p.homeDir, 'registry-up');
  const agentRuns = path.join(p.homeDir, 'agent-runs');
  const down = (output: string, code: number) => `test -e '${registry}' || { echo "$(basename "$PWD"): ${output}" >&2; exit ${code}; }`;
  const commands = {
    runnerCommand: `echo x >> '${agentRuns}'; ${finish.replace('echo done >', 'echo done >>')}`,
    bootstrapCommand: down('connect ECONNREFUSED 192.0.2.1:443', 1), verifyCommand: down('tsc: command not found', 127),
  };
  p.configure(commands);
  const paid = () => readFileSync(agentRuns, 'utf8').length / 2;
  const ids = ['wo_a', 'wo_b'];
  for (const id of ids) await p.run(id);
  failedRuns(p.store, 'wo_other', [['initial', '项目验证失败（退出码 1）\n(fail) cart total']]);
  const fault = () => p.recovery.faults().find(item => item.cause === 'install_failed')!;
  expect(fault()).toMatchObject({ appId: 'app', state: 'waiting' });
  expect(fault().message).toStartWith('依赖安装失败（bootstrapCommand，退出码 1）');
  expect(fault().orders.map(order => order.id).toSorted()).toEqual(ids);
  expect(paid()).toBe(2);

  p.configure({ ...commands, autoRecover: false });
  p.recovery.resumeFault(fault().id);
  expect(await p.step(0)).not.toBeNull();
  expect(await p.step(0)).toBeNull();
  expect(fault().orders).toHaveLength(2);
  expect(paid()).toBe(2);

  writeFileSync(registry, '');
  p.recovery.resumeFault(fault().id);
  expect([await p.step(0), await p.step(0)].toSorted()).toEqual(ids);
  expect(ids.map(id => p.store.getWorkOrder(id)!.status)).toEqual(['shipped', 'shipped']);
  expect(paid()).toBe(4);
});

test('an optional setup script that always fails does not hold an order back', async () => {
  const p = pipeline({ runnerCommand: finish, bootstrapCommand: 'echo "cannot connect to the docker daemon" >&2; exit 1', verifyCommand: 'true' });
  await p.run('wo_docs');
  expect(p.store.getWorkOrder('wo_docs')!.status).toBe('shipped');
  expect(existsSync(path.join(p.repoRoot, 'wo_docs.ts'))).toBe(true);
});

test('faults with only edited or unbound orders report stopped instead of waiting, and /api/inbox separates configuredApps', async () => {
  const p = pipeline({ runnerCommand: 'cat >/dev/null; exit 7' });
  await p.run('wo_edited');
  const wo = p.store.getWorkOrder('wo_edited')!;
  const wtFile = path.join(wo.worktreePath!, 'manual-edit.txt');
  writeFileSync(wtFile, 'edited\n');
  const future = new Date(Date.now() + 2 * 60_000);
  utimesSync(wtFile, future, future);
  expect(await p.step()).toBeNull();
  const editedFault = p.recovery.faults().find(f => f.orders.some(o => o.id === 'wo_edited'))!;
  expect(editedFault).toMatchObject({
    state: 'stopped', nextAt: null,
    orders: [{ id: 'wo_edited', blocked: { code: 'edited' } }],
  });

  // An unbound app's failed order is also stopped (not waiting for automatic retry).
  const ghost = transitionWorkOrder(p.store, { id: 'wo_ghost', appId: 'ghost-app', title: 'Ghost', track: 'A', status: 'needs_human' });
  const ghostRun = claimWorkOrderExecution(p.store, ghost.id, { ownerKind: 'acp', trigger: 'initial', expectedEpoch: ghost.executionEpoch });
  transitionWorkOrder(p.store, {
    id: ghost.id, appId: 'ghost-app', title: 'Ghost', track: 'A', status: 'needs_human', workerError: 'boom',
  }, { expectedEpoch: ghostRun.executionEpoch });
  const ghostFault = p.recovery.faults('ghost-app')[0]!;
  expect(ghostFault).toMatchObject({
    state: 'stopped', nextAt: null,
    orders: [{ id: 'wo_ghost', blocked: { code: 'no_repository' } }],
  });

  const app = createDaemonHttpApp({
    store: p.store, port: 0, getRuntimeState: () => ({ sseConnected: true, startedAtMs: 0, lastEventAt: null }),
    loadConfig: () => ({ repoPaths: { app: p.repoRoot } }), saveConfig: () => {},
    listFaults: id => p.recovery.faults(id), onResumeFault: id => p.recovery.resumeFault(id),
    onTriageWorkOrder: async () => { throw new Error('unused'); }, onRunAcpWorker: async () => { throw new Error('unused'); },
    onAttachRex: async () => { throw new Error('unused'); },
  } as DaemonHttpServerDeps);
  const inbox = await (await app.request('/api/inbox')).json() as { apps: string[]; configuredApps: string[] };
  expect(inbox.apps).toEqual(['app', 'ghost-app']);
  expect(inbox.configuredApps).toEqual(['app']);
});

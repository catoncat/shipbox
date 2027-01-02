import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startDelivery } from '../src/delivery-attempt';
import { newDeploymentReceipt } from '../src/deployment-receipt';
import { readStop } from '../src/recovery-plan';
import { IntakeCheck } from '../src/intake-check';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { resolvePolicyForApp } from '../src/policy';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { controlApi, git, inbox, initGitRepo, silentLogger, TestStore } from './worker-fixture';

function fixture(store: TestStore, rewrite = false, title = 'Show the total') {
  const home = mkdtempSync(path.join(tmpdir(), 'release-review-'));
  const repo = path.join(home, 'repo');
  initGitRepo(repo);
  const run = (...args: string[]) => git(repo, ...args);
  const id = 'review-order', appId = 'shop-web';
  const core = { id, appId, title, track: 'A' } as const;
  run('switch', '-c', 'change');
  const commit = (text: string) => {
    writeFileSync(path.join(repo, 'index.ts'), text + '\n');
    run('commit', '-qam', 'update');
    return run('rev-parse', 'HEAD');
  };
  const sha = commit('export const total = 5;');
  run('switch', 'main');
  run('merge', '--no-ff', '-m', 'merge(shipbox): Show the total (' + id + ')', 'change');
  const merge = run('rev-parse', 'HEAD');
  const live = rewrite ? commit('export const total = 2 + 3;') : merge;
  const probe = path.join(home, 'probe');
  writeFileSync(probe, '#!/bin/sh\ncat "' + home + '/live"\n', { mode: 0o755 });
  writeFileSync(path.join(home, 'live'), live);
  const verdict = { verdict: 'confirmed', title: core.title, track: 'A', acceptance: 'Total is five', summary: 'Total is five',
    changesAccess: false, changesMoney: false, evidence: [{ file: 'index.ts', quote: 'export const total = 2 + 3;' }] };
  const answer = (fields = {}, before = '') => writeFileSync(path.join(home, 'agent'),
    'cat >/dev/null\necho call >> "' + home + '/calls"\n' + before + '\necho \'' + JSON.stringify({ text: JSON.stringify({ ...verdict, ...fields }), costUsd: 0.01 }) + '\'\n');
  answer();
  const initial = store.seed(id, 'ready_review');
  const first = claimWorkOrderExecution(store, id, { ownerKind: 'manual', trigger: 'manual', expectedEpoch: initial.executionEpoch });
  store.deliveries.save({ ...startDelivery(store, first, sha, 'main', []), merged: true, pushed: true, status: 'failed',
    receipt: 'head=' + merge + ' | exitCode=1', endedAt: new Date().toISOString() });
  const stopped = transitionWorkOrder(store, { ...core, status: 'needs_human', workerError: 'deploy failed',
    nextStep: { kind: 'owner', issue: 'Is main ready?', since: new Date().toISOString(), messageId: '' },
    pendingQuestion: { body: 'Is main ready?', quickReplies: ['Continue'] },
  }, { eventKind: 'ship_failed', expectedEpoch: first.executionEpoch });
  const next = claimWorkOrderExecution(store, id, { ownerKind: 'acp', trigger: 'followup', expectedEpoch: stopped.executionEpoch, status: 'in_progress' });
  expect(next.pendingQuestion).toBeNull();
  transitionWorkOrder(store, { ...core, status: 'ready_review', workerSummary: 'USER_SUMMARY: Total is five', summaryCommitSha: live }, { expectedEpoch: next.executionEpoch });
  const checks = new IntakeCheck({
    store, homeDir: home, logger: silentLogger, inbox: inbox(), workerManager: new AcpWorkerManager({ store, homeDir: home }),
    paused: () => false, listApps: () => [appId], resolveRepoRoot: () => repo, listCloudFeedback: async () => [],
    resolvePolicy: () => resolvePolicyForApp({ mode: 'acp-triage', triage: { enabled: true, autoCheck: true }, dispatch: {
      runner: 'command', runnerCommand: 'sh "' + home + '/agent"', deploymentCheckCommand: probe, allowAutoShip: true, autoRecover: true,
    } }, appId),
  });
  return { id, repo, live, merge, home, answer, checks, step: async () => { await checks.runOnce(); await checks.settle(); },
    [Symbol.dispose]() { rmSync(home, { recursive: true, force: true }); } };
}

test('a clean follow-up leaves a single verifier in charge of an uncertain push', async () => {
  using store = new TestStore();
  using f = fixture(store);
  const order = store.getWorkOrder(f.id)!;
  const delivery = store.deliveries.list(f.id)[0]!;
  store.deliveries.save({ ...delivery, status: 'deployment_unknown', receipt: JSON.stringify(newDeploymentReceipt(f.merge)) });
  const config = { dispatch: { allowAutoShip: true, autoRecover: true, deploymentCheckCommand: path.join(f.home, 'probe') } };
  using api = controlApi(store, { resolveRepoRoot: () => f.repo, getRecovery: wo => f.checks.view(wo), loadConfig: () => config });
  expect(readStop(store, order, resolvePolicyForApp(config, order.appId).dispatch)?.facts.cause).toBeUndefined();
  const { workOrder } = (await api.get('work-orders/' + f.id)).data;
  expect(workOrder).toMatchObject({ review: { kind: 'verify' }, issue: null, recovery: { action: 'check', state: 'scheduled' } });
  expect(workOrder).not.toMatchObject({ availableActions: expect.arrayContaining(['ship']) });
  await f.step();
  expect(store.getWorkOrder(f.id)).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
  expect(store.getWorkOrder(f.id)?.summaryCommitSha).toBe(f.merge);
  expect(store.getDeliveryGit('shop-web', f.id)).toContain('live=' + f.live);
  expect(await Bun.file(path.join(f.home, 'calls')).exists()).toBe(false);
  expect(store.deliveries.list(f.id)[0]?.status).toBe('deployment_unknown');
});

test('a preview links to the published commit and stays out of automatic acceptance', async () => {
  using store = new TestStore();
  using f = fixture(store, false, 'Update README');
  git(f.repo, 'remote', 'add', 'origin', 'git@github.com:example/project.git');
  store.discussions.ask({ workOrderId: f.id, question: '/preview' });
  using api = controlApi(store, { resolveRepoRoot: () => f.repo });
  await f.step();
  const review = { kind: 'preview', url: 'https://github.com/example/project/tree/' + f.merge + '#readme' };
  expect((await api.get('work-orders/' + f.id)).data.workOrder).toMatchObject({ review, status: 'ready_review' });
  expect((await api.get('inbox')).data.items).toMatchObject([{ review }]);
});

test('an outstanding owner decision or a new request prevents scheduling the old review', () => {
  using store = new TestStore();
  using f = fixture(store);
  const current = store.getWorkOrder(f.id)!;
  const fields = { id: f.id, appId: current.appId, title: current.title, track: current.track };
  const review = () => f.checks.view(store.getWorkOrder(f.id)!);
  expect(review()?.action).toBe('check');
  transitionWorkOrder(store, { ...fields, status: current.status,
    nextStep: { kind: 'owner', issue: 'Choose a scope', since: current.updatedAt, messageId: '' } });
  expect(review()).toBeNull();
  transitionWorkOrder(store, { ...fields, status: 'shipped', resolutionKind: 'manual_closed' });
  transitionWorkOrder(store, { ...fields, status: 'ready_review', summaryCommitSha: f.live }, { reopen: true });
  expect(review()).toBeNull();
});

for (const variant of ['survived', 'bad quote', 'moved', 'unclear', 'late note', 'reverted'] as const) {
  test('overlapping edits need verified acceptance on a stable release: ' + variant, async () => {
    using store = new TestStore();
    using f = fixture(store, true);
    if (variant === 'bad quote') f.answer({ evidence: [{ file: 'index.ts', quote: 'export const total = 5;' }] });
    if (variant === 'moved') f.answer({}, 'echo ' + f.merge + ' > "' + f.home + '/live"');
    if (variant === 'unclear') f.answer({ verdict: 'unclear' });
    if (variant === 'late note') {
      const save = store.recordWorkOrderEvent.bind(store);
      store.recordWorkOrderEvent = event => {
        if (event.kind === 'check_completed') store.operatorNotes.add(f.id, 'One more correction');
        return save(event);
      };
    }
    if (variant === 'reverted') {
      git(f.repo, 'restore', '--source=' + f.merge + '^1', 'index.ts');
      git(f.repo, 'commit', '-am', 'undo the total');
      writeFileSync(path.join(f.home, 'live'), git(f.repo, 'rev-parse', 'HEAD'));
    }
    await f.step();
    if (variant === 'bad quote') expect(f.checks.view(store.getWorkOrder(f.id)!)).toMatchObject({ state: 'stopped' });
    await f.step();
    expect(store.getWorkOrder(f.id)?.status).toBe(variant === 'survived' ? 'shipped' : 'ready_review');
    const calls = await Bun.file(path.join(f.home, 'calls')).text().catch(() => '');
    expect(calls.trim().split('\n').filter(Boolean).length).toBe(variant === 'reverted' ? 0 : 1);
  });
}

test('cancelIntakeCheck does not cancel release-review or alter its runId + live SHA dedupe', async () => {
  for (const verdict of ['confirmed', 'unclear'] as const) {
    using store = new TestStore();
    using f = fixture(store, true);
    const started = path.join(f.home, 'started');
    const release = path.join(f.home, 'release');
    f.answer({ verdict }, `touch "${started}"; while [ ! -f "${release}" ]; do sleep 0.02; done`);

    const running = f.step();
    while (!existsSync(started)) await Bun.sleep(10);
    expect(f.checks.cancelIntakeCheck(f.id, 'must not cancel release-review')).toBe(false);
    writeFileSync(release, 'go');
    await running;

    expect(store.getWorkOrder(f.id)?.status).toBe(verdict === 'confirmed' ? 'shipped' : 'ready_review');
    await f.step();
    const calls = await Bun.file(path.join(f.home, 'calls')).text();
    expect(calls.trim().split('\n').filter(Boolean)).toHaveLength(1);
    const checkEvents = store.listWorkOrderEvents(f.id).filter(e => e.kind.startsWith('check_')).map(e => e.kind);
    expect(checkEvents).toEqual(['check_started', verdict === 'confirmed' ? 'check_completed' : 'check_failed']);
  }
});

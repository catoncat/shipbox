import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startDelivery } from '../src/delivery-attempt';
import { IntakeCheck } from '../src/intake-check';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { resolvePolicyForApp } from '../src/policy';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { controlApi, git, inbox, initGitRepo, silentLogger, TestStore } from './worker-fixture';

function fixture(store: TestStore, rewrite = false) {
  const home = mkdtempSync(path.join(tmpdir(), 'release-review-'));
  const repo = path.join(home, 'repo');
  initGitRepo(repo);
  const run = (...args: string[]) => git(repo, ...args);
  const id = 'review-order', appId = 'shop-web';
  const core = { id, appId, title: 'Show the total', track: 'A' } as const;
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
  const stopped = transitionWorkOrder(store, { ...core, status: 'ready_review', workerError: 'deploy failed' }, { eventKind: 'ship_failed', expectedEpoch: first.executionEpoch });
  const next = claimWorkOrderExecution(store, id, { ownerKind: 'acp', trigger: 'followup', expectedEpoch: stopped.executionEpoch, status: 'in_progress' });
  transitionWorkOrder(store, { ...core, status: 'ready_review', workerSummary: 'USER_SUMMARY: Total is five', summaryCommitSha: live }, { expectedEpoch: next.executionEpoch });
  const checks = new IntakeCheck({
    store, homeDir: home, logger: silentLogger, inbox: inbox(), workerManager: new AcpWorkerManager({ store, homeDir: home }),
    paused: () => false, listApps: () => [appId], resolveRepoRoot: () => repo, listCloudFeedback: async () => [],
    resolvePolicy: () => resolvePolicyForApp({ mode: 'acp-triage', triage: { enabled: true, autoCheck: true }, dispatch: {
      runner: 'command', runnerCommand: 'sh "' + home + '/agent"', deploymentCheckCommand: probe, allowAutoShip: true, autoRecover: true,
    } }, appId),
  });
  return { id, repo, live, merge, home, answer, step: async () => { await checks.runOnce(); await checks.settle(); },
    [Symbol.dispose]() { rmSync(home, { recursive: true, force: true }); } };
}

test('an idle review verifies a pushed merge against the running version without publishing again', async () => {
  using store = new TestStore();
  using f = fixture(store);
  using api = controlApi(store, { resolveRepoRoot: () => f.repo, loadConfig: () => ({ dispatch: { allowAutoShip: true } }) });
  expect((await api.get('work-orders/' + f.id)).data.workOrder).toMatchObject({ review: { kind: 'verify' } });
  await f.step();
  expect(store.getWorkOrder(f.id)).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
  expect(store.getDeliveryGit('shop-web', f.id)).toContain('live=' + f.live);
  expect(await Bun.file(path.join(f.home, 'calls')).exists()).toBe(false);
  expect(store.deliveries.list(f.id)[0]?.status).toBe('failed');
});

test('a preview links to the published commit and stays out of automatic acceptance', async () => {
  using store = new TestStore();
  using f = fixture(store);
  git(f.repo, 'remote', 'add', 'origin', 'git@github.com:example/project.git');
  store.discussions.ask({ workOrderId: f.id, question: '/preview' });
  using api = controlApi(store, { resolveRepoRoot: () => f.repo });
  await f.step();
  const review = { kind: 'preview', url: 'https://github.com/example/project/tree/' + f.merge + '#readme' };
  expect((await api.get('work-orders/' + f.id)).data.workOrder).toMatchObject({ review, status: 'ready_review' });
  expect((await api.get('inbox')).data.items).toMatchObject([{ review }]);
});

for (const variant of ['survived', 'bad quote', 'moved', 'pending', 'reopened'] as const) {
  test('overlapping edits need verified acceptance on a stable release: ' + variant, async () => {
    using store = new TestStore();
    using f = fixture(store, true);
    if (variant === 'bad quote') f.answer({ evidence: [{ file: 'index.ts', quote: 'export const total = 5;' }] });
    if (variant === 'moved') f.answer({}, 'echo ' + f.merge + ' > "' + f.home + '/live"');
    if (variant === 'pending') store.operatorNotes.add(f.id, 'Wait for another correction');
    if (variant === 'reopened') {
      const fields = { id: f.id, appId: 'shop-web', title: 'new request', track: 'A' } as const;
      transitionWorkOrder(store, { ...fields, status: 'shipped', resolutionKind: 'manual_closed' });
      transitionWorkOrder(store, { ...fields, status: 'ready_review', summaryCommitSha: f.live }, { reopen: true });
    }
    await f.step();
    await f.step();
    expect(store.getWorkOrder(f.id)?.status).toBe(variant === 'survived' ? 'shipped' : 'ready_review');
    const calls = await Bun.file(path.join(f.home, 'calls')).text().catch(() => '');
    expect(calls.trim().split('\n').filter(Boolean).length).toBe(variant === 'pending' || variant === 'reopened' ? 0 : variant === 'bad quote' ? 1 : 2);
  });
}

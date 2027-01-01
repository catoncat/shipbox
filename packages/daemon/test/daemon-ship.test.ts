import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startDelivery } from '../src/delivery-attempt';
import { readDeliveryGit } from '../src/delivery-git';
import { deliveryEvidence, deliveryRevisions, deploymentToReconcile, newDeploymentReceipt } from '../src/deployment-receipt';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { DEFAULT_DISPATCH_POLICY } from '../src/policy';
import { readStopped } from '../src/recovery-faults';
import { planRecovery } from '../src/recovery-plan';
import { shipWorkOrder } from '../src/ship';
import { DaemonStore } from '../src/store';
import type { WorkOrderDelivery } from '../src/types';
import { cleanupWorkOrderWorktreeIfSafe, finalizeWorkerRun } from '../src/worker-result';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
const stores: DaemonStore[] = [];
afterEach(() => {
  while (stores.length) stores.pop()!.close();
  harness.cleanupAll();
});

const order = {
  id: 'wo_versioned', appId: 'test', track: 'A', title: 'Deliver the checked version',
  primaryThreadId: 'thread', threadIds: ['thread'],
} as const;

function fixture(mode: 'local' | 'origin' | 'isolated') {
  const homeDir = harness.makeTempDir('ship-version');
  const repoRoot = path.join(homeDir, 'repo');
  const origin = path.join(homeDir, 'origin.git');
  const env = { HOME: homeDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, env: { ...process.env, ...env }, stdio: 'pipe', encoding: 'utf8',
  }).trim();
  const execCmd: ExecCmdFn = (cmd, args, opts) => defaultExecCmd(cmd, args, { ...opts, env });
  const commit = (cwd: string, name: string, content = name) => {
    writeFileSync(path.join(cwd, name), content);
    git(cwd, 'add', name);
    git(cwd, 'commit', '-m', name);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  mkdirSync(repoRoot);
  git(repoRoot, 'init', '-b', 'main');
  git(repoRoot, 'config', 'user.email', 'test@example.com');
  git(repoRoot, 'config', 'user.name', 'Test');
  const base = commit(repoRoot, 'base');
  if (mode !== 'local') {
    git(homeDir, 'init', '--bare', '-b', 'main', origin);
    git(repoRoot, 'remote', 'add', 'origin', origin);
    git(repoRoot, 'push', '-u', 'origin', 'main');
  }
  const branch = sanitizeWorktreeBranch(order.id);
  const worktreePath = resolveWorktreePath(homeDir, order.appId, order.id);
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repoRoot, 'worktree', 'add', '-b', branch, worktreePath, 'main');
  const candidate = commit(worktreePath, 'checked.ts');
  if (mode === 'isolated') writeFileSync(path.join(repoRoot, 'busy'), 'keep');
  const store = new DaemonStore(':memory:');
  stores.push(store);
  const workOrder = transitionWorkOrder(store, { ...order, status: 'ready_review', worktreePath });
  const options = { store, repoRoot, homeDir, workOrder, execCmd };
  const handoff = () => {
    const worker = claimWorkOrderExecution(store, order.id, {
      ownerKind: 'acp', trigger: 'initial', expectedEpoch: workOrder.executionEpoch, status: 'verifying',
    });
    const delivery = startDelivery(store, worker, candidate, 'main', ['proof']);
    store.deliveries.save({ ...delivery, proofCommitSha: candidate, proofOutcome: 'passed' });
    return { ...options, workOrder: worker, delivery };
  };
  const cancel = () => transitionWorkOrder(store, { ...order, status: 'needs_human', workerError: 'cancelled by user' },
    { expectedEpoch: store.getWorkOrder(order.id)!.executionEpoch, cancelled: true });
  const peer = () => {
    const clone = path.join(homeDir, 'peer');
    git(homeDir, 'clone', origin, clone);
    git(clone, 'config', 'user.name', 'Peer');
    git(clone, 'config', 'user.email', 'peer@example.com');
    return clone;
  };
  const sibling = (id: string) => {
    const wt = resolveWorktreePath(homeDir, order.appId, id);
    git(repoRoot, 'worktree', 'add', '-b', sanitizeWorktreeBranch(id), wt, 'main');
    commit(wt, id + '.ts');
    return transitionWorkOrder(store, {
      ...order, id, primaryThreadId: id, threadIds: [id], status: 'ready_review', worktreePath: wt,
    });
  };
  return { ...options, options, base, branch, worktreePath, git, commit, origin, candidate, handoff, cancel, peer, sibling };
}

test('changing a frozen ref just as merge starts cannot sneak a later commit into main or deployment', async () => {
  const f = fixture('local');
  const opts = f.handoff();
  let mergeArg: string | undefined;
  let deployed = false;
  const result = await shipWorkOrder({
    ...opts, shipCommand: 'echo unexpected',
    execCmd: async (cmd, args, options) => {
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        mergeArg = args[2];
        f.commit(f.worktreePath, 'unchecked.ts');
      }
      if (cmd === 'sh') deployed = true;
      return f.execCmd(cmd, args, options);
    },
  });
  expect(mergeArg).toBe(f.candidate);
  expect(result.code).toBe('worktree_dirty');
  expect(deployed).toBe(false);
  expect(existsSync(path.join(f.repoRoot, 'unchecked.ts'))).toBe(false);
  expect(existsSync(path.join(f.worktreePath, 'unchecked.ts'))).toBe(true);
});

test('a manual ship ignores notes that existed before it started but blocks on a reply that arrives during deployment', async () => {
  const f = fixture('local');
  f.store.operatorNotes.add(order.id, '已合并以下工单到本工单统一处理：', undefined, undefined, [], 'merge');
  f.store.operatorNotes.add(order.id, '之前的补充', undefined, 'fb_old');
  const shipped = await shipWorkOrder({ ...f.options, shipCommand: 'echo DEPLOYED' });
  expect(shipped.code).toBe('shipped');

  const g = fixture('local');
  const result = await shipWorkOrder({
    ...g.options, shipCommand: 'echo DEPLOYED',
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') g.store.operatorNotes.add(order.id, '等一下，还有一个问题', undefined, 'thread');
      return g.execCmd(cmd, args, opts);
    },
  });
  expect(result).toMatchObject({ ok: false, code: 'work_order_active', deployed: true });
  expect(g.store.getWorkOrder(order.id)).toMatchObject({ status: 'ready_review', activeRunId: null, workerError: expect.stringContaining('新补充') });
  expect(g.store.operatorNotes.pending(order.id).some(note => note.body.includes('等一下'))).toBe(true);
  let deploys = 0;
  const again = await shipWorkOrder({
    ...g.options, workOrder: g.store.getWorkOrder(order.id)!, shipCommand: 'echo DEPLOYED',
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') deploys++;
      return g.execCmd(cmd, args, opts);
    },
  });
  expect(again).toMatchObject({ ok: true, code: 'shipped', deployed: true, workOrder: { status: 'shipped', resolutionKind: 'deployed' } });
  expect(deploys).toBe(0);
});

test.each(['conflict', 'stale'])('committed build output is rebuilt from both sources before the checks: %s', async kind => {
  const f = fixture('origin');
  const peer = f.peer();
  f.commit(peer, '.gitattributes', '*.gen linguist-generated\n');
  for (const name of ['a.src', 'b.src', 'out.gen']) f.commit(peer, name, 'old\n');
  f.git(peer, 'push', 'origin', 'main');
  f.git(f.worktreePath, 'pull', '--no-rebase', 'origin', 'main');
  f.commit(peer, 'b.src', 'main\n');
  f.commit(peer, 'out.gen', 'main build\n');
  f.git(peer, 'push', 'origin', 'main');
  f.commit(f.worktreePath, 'a.src', 'order\n');
  if (kind === 'conflict') f.commit(f.worktreePath, 'out.gen', 'order build\n');

  const opts = { ...f.options, verifyCommand: 'cat a.src b.src | cmp - out.gen' };
  if (kind === 'conflict') expect((await shipWorkOrder(f.options)).code).toBe('merge_conflict');
  const retry = { ...opts, workOrder: f.store.getWorkOrder(order.id)! };
  const before = f.git(f.worktreePath, 'rev-parse', 'HEAD');
  const stray = await shipWorkOrder({ ...retry, generateCommand: 'echo changed > a.src' });
  expect(stray).toMatchObject({ ok: false, message: expect.stringContaining('a.src') });
  expect(f.git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(before);
  expect(f.git(f.worktreePath, 'status', '--porcelain')).toBe('');

  const shipped = await shipWorkOrder({
    ...retry, workOrder: f.store.getWorkOrder(order.id)!, generateCommand: 'cat a.src b.src > out.gen',
  });
  expect(shipped.code).toBe('shipped');
  expect(f.git(f.origin, 'show', 'main:out.gen')).toBe('order\nmain');
});

test.each(['local', 'origin'] as const)('what the after-merge command changes is part of the merge, and a failure publishes nothing: %s', async mode => {
  const f = fixture(mode);
  const sha = f.commit(f.worktreePath, '1_order.sql');
  const main = () => f.git(mode === 'origin' ? f.origin : f.repoRoot, 'rev-parse', 'main');
  if (mode === 'origin') {
    const peer = f.peer();
    f.commit(peer, '1_peer.sql');
    f.git(peer, 'push', 'origin', 'main');
  } else f.commit(f.repoRoot, '1_peer.sql');
  const before = main();
  const shipCommand = mode === 'origin' ? 'git push origin main' : 'true';

  const failed = await shipWorkOrder({ ...f.options, shipCommand, afterMergeCommand: 'touch stray; echo "no number left"; exit 3' });
  expect(failed).toMatchObject({ code: 'deploy_failed', outputTail: 'no number left', merged: false });
  expect(main()).toBe(before);
  expect(f.git(f.repoRoot, 'status', '--porcelain')).toBe('');

  const shipped = await shipWorkOrder({
    ...f.options, workOrder: f.store.getWorkOrder(order.id)!, shipCommand,
    afterMergeCommand: 'git cat-file -e HEAD^1:1_peer.sql && mv 1_order.sql 2_order.sql',
  });
  expect(shipped.code).toBe('shipped');
  const repo = mode === 'origin' ? f.origin : f.repoRoot;
  expect(f.git(repo, 'rev-parse', 'main^1', 'main^2').split('\n')).toEqual([before, sha]);
  expect(f.git(repo, 'ls-tree', '--name-only', 'main').split('\n')).toEqual(['1_peer.sql', '2_order.sql', 'base', 'checked.ts']);
});

for (const mode of ['origin', 'isolated'] as const) {
  test(`${mode}: cancellation during a deployment records the actual push and receipt without closing`, async () => {
    const f = fixture(mode);
    const opts = f.handoff();
    const inFlight: WorkOrderDelivery[] = [];
    const result = await shipWorkOrder({
      ...opts, shipCommand: 'git push origin main && echo DEPLOYED',
      execCmd: async (cmd, args, options) => {
        if (cmd !== 'sh') return f.execCmd(cmd, args, options);
        inFlight.push(f.store.deliveries.get(opts.delivery.deliveryId)!);
        if (mode === 'origin') {
          const manual = await shipWorkOrder({ ...f.options, workOrder: f.sibling('parallel'), shipCommand: 'false' });
          expect(manual.code).toBe('already_shipping');
        }
        const res = await f.execCmd(cmd, args, options);
        f.cancel();
        return res;
      },
    });
    expect(inFlight).toHaveLength(1);
    expect(inFlight[0]).toMatchObject({ status: 'deploying', merged: true, deployed: false, endedAt: null });
    expect(result).toMatchObject({ code: 'work_order_closed', merged: true, deployed: true, worktreeCleaned: false });
    expect(f.git(f.origin, 'rev-parse', 'main^2')).toBe(f.candidate);
    expect(f.store.deliveries.list()[0]).toMatchObject({
      status: 'cancelled', merged: true, pushed: true, deployed: true,
      receipt: expect.stringContaining('DEPLOYED'), endedAt: expect.any(String),
    });
    expect(f.store.getWorkOrder(order.id)).toMatchObject({ status: 'needs_human', workerError: 'cancelled by user' });
    expect(f.store.listOutbox()).toEqual([]);
    expect(existsSync(f.worktreePath)).toBe(true);
  });
}

test('a pushed failure ends only the manual run and a plain push retry does not claim deployment', async () => {
  const f = fixture('origin');
  const failed = await shipWorkOrder({ ...f.options, shipCommand: 'git push origin main && echo broken && exit 1' });
  expect(failed).toMatchObject({ code: 'deploy_failed', merged: true, deployed: false, rolledBack: false });
  expect(f.store.runs.list()[0]).toMatchObject({ status: 'failed', endedAt: expect.any(String) });
  expect(f.store.deliveries.list()[0]).toMatchObject({
    candidateSha: f.candidate, merged: true, pushed: true, deployed: false, status: 'failed',
    receipt: expect.stringContaining('broken'), error: expect.stringContaining('已推送'),
  });
  expect(f.store.listWorkOrderEvents().map(e => e.kind)).toEqual(['created', 'run_started', 'ship_failed']);
  const retry = await shipWorkOrder({ ...f.options, workOrder: failed.workOrder, shipCommand: 'git push origin main' });
  expect(retry.workOrder.resolutionKind).toBe('merged_only');
  expect(f.store.deliveries.list().map(d => [d.status, d.pushed, d.deployed])).toEqual([
    ['failed', true, false], ['succeeded', true, false],
  ]);
});

test('deployment of a sibling cannot close a reopened order with a receipt from a previous run', async () => {
  const f = fixture('local');
  const initial = await shipWorkOrder({ ...f.options, shipCommand: 'echo DEPLOYED' });
  expect(initial.workOrder.resolutionKind).toBe('deployed');
  const reopened = transitionWorkOrder(f.store, { ...order, status: 'in_progress' }, {
    expectedEpoch: initial.workOrder.executionEpoch, reopen: true,
  });
  const newRun = claimWorkOrderExecution(f.store, order.id, {
    ownerKind: 'acp', trigger: 'rework', expectedEpoch: reopened.executionEpoch,
  });
  const pending = transitionWorkOrder(f.store, { ...order, status: 'ready_review' }, { expectedEpoch: newRun.executionEpoch });
  const sibling = f.sibling('second');
  const result = await shipWorkOrder({ ...f.options, workOrder: sibling, shipCommand: 'echo DEPLOYED' });
  expect(result.ok).toBe(true);
  expect(f.store.getWorkOrder(order.id)).toEqual(pending);
});

test('a duplicate queued handoff cannot overwrite a finished receipt or deploy twice', async () => {
  const f = fixture('local');
  const opts = { ...f.handoff(), waitForLock: true, shipCommand: 'echo deployed' };
  const [first, duplicate] = await Promise.all([shipWorkOrder(opts), shipWorkOrder(opts)]);
  expect(first.code).toBe('shipped');
  expect(duplicate.code).toBe('work_order_closed');
  expect(f.store.deliveries.list()).toHaveLength(1);
  expect(f.store.deliveries.list()[0]).toMatchObject({ status: 'succeeded', deployed: true, error: null });
  expect(f.store.listOutbox()).toHaveLength(1);
});

test('cleanup stops if the reporter reopens the work order during the Git check', async () => {
  const f = fixture('local');
  f.git(f.repoRoot, 'merge', '--ff-only', f.branch);
  const closed = transitionWorkOrder(f.store, { ...order, status: 'shipped', resolutionKind: 'merged_only' });
  const result = await cleanupWorkOrderWorktreeIfSafe(closed, {
    ...f.options,
    execCmd: async (cmd, args, options) => {
      const res = await f.execCmd(cmd, args, options);
      if (args[0] === 'merge-base') {
        const reopened = transitionWorkOrder(f.store, { ...order, status: 'in_progress' }, { reopen: true });
        claimWorkOrderExecution(f.store, order.id, { ownerKind: 'acp', trigger: 'rework', expectedEpoch: reopened.executionEpoch });
      }
      return res;
    },
  });
  expect(result.workOrder.status).toBe('in_progress');
  expect(result.cleanup).toBeNull();
  expect(existsSync(f.worktreePath)).toBe(true);
});

test('a Rex caller can verify its shipment before the closed worktree is reclaimed', async () => {
  const f = fixture('local');
  const bin = path.join(f.homeDir, '.local/bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'rex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  let live = true;
  const execCmd: ExecCmdFn = (cmd, args, opts) => {
    if (path.basename(cmd) !== 'rex') return f.execCmd(cmd, args, opts);
    const response = args[0] === 'ls' ? { sessions: [{ session_id: 'session:1' }] }
      : { blocks: live ? [{ block_id: 'block:1' }] : [] };
    return Promise.resolve({ exitCode: 0, stdout: JSON.stringify(response), stderr: '' });
  };
  const workOrder = claimWorkOrderExecution(f.store, order.id, {
    ownerKind: 'rex', trigger: 'rex', ownerRef: 'block:1', expectedEpoch: f.workOrder.executionEpoch,
  });
  const options = { ...f.options, workOrder, execCmd };
  const result = await shipWorkOrder(options);
  expect(result).toMatchObject({ ok: true, worktreeCleaned: false });
  await cleanupWorkOrderWorktreeIfSafe(result.workOrder, options);
  expect(existsSync(f.worktreePath)).toBe(true);
  live = false;
  await cleanupWorkOrderWorktreeIfSafe(result.workOrder, options);
  expect(existsSync(f.worktreePath)).toBe(false);
});

test('a retry ships the order on published main without picking up a developer’s unpushed commits', async () => {
  const f = fixture('origin');
  const peer = f.peer();
  const local = f.commit(f.repoRoot, 'local.ts');
  const next = resolveWorktreePath(f.homeDir, order.appId, 'next');
  const checkout = await ensureWorktree(f.repoRoot, next, sanitizeWorktreeBranch('next'), f.execCmd);
  expect(checkout.baseHead).toBe(f.base);
  expect(existsSync(path.join(next, 'local.ts'))).toBe(false);
  const preview = await shipWorkOrder({ ...f.options, dryRun: true });
  expect(preview.message).toContain('origin/main');
  const remote = f.commit(peer, 'remote.ts');
  f.git(peer, 'push');
  const failed = await shipWorkOrder({ ...f.options, shipCommand: 'exit 1' });
  expect(failed.code).toBe('deploy_failed');
  expect(f.git(f.repoRoot, 'rev-parse', 'HEAD')).toBe(local);
  expect(f.store.getDeliveryGit(order.appId, order.id)).toBeNull();
  const retry = await shipWorkOrder({ ...f.options, workOrder: failed.workOrder, shipCommand: 'git push origin main' });
  expect(retry.workOrder.resolutionKind).toBe('merged_only');
  expect(f.git(f.repoRoot, 'rev-parse', 'HEAD')).toBe(local);
  expect(f.git(f.origin, 'rev-parse', 'main^1')).toBe(remote);
  expect(f.git(f.origin, 'rev-parse', 'main^2')).toBe(f.candidate);
  expect(f.git(f.origin, 'ls-tree', '--name-only', 'main')).not.toContain('local.ts');
  expect(f.store.getDeliveryGit(order.appId, order.id)).toContain('files=["checked.ts"]');
});

test('a concurrent edit survives deploy failure with or without an isolated fallback', async () => {
  for (const mode of ['origin', 'local'] as const) {
    const f = fixture(mode);
    const dirty = 'echo wip >base && echo mine >draft && exit 1';
    const result = await shipWorkOrder({
      ...f.options, shipCommand: mode === 'local' ? dirty : `git push origin HEAD:main &&
        if [ "$(pwd -P)" = "$(cd "${f.repoRoot}" && pwd -P)" ]; then ${dirty}; fi
        test -z "$(git status --porcelain)"`,
    });
    expect(result.deployed).toBe(mode === 'origin');
    if (result.deployed) {
      const last = f.store.deliveries.list(result.workOrder.id).at(-1)!;
      const head = f.git(f.origin, 'rev-parse', 'main');
      expect(deliveryEvidence(last)).toMatchObject({ head, observedSha: null });
      expect(deliveryRevisions('output\nhead=' + head)).toEqual({ head: null, observedSha: null });
      expect(deliveryRevisions('head=' + head + 'a').head).toBeNull();
    }
    expect(result.rolledBack).not.toBe(true);
    expect(await Bun.file(path.join(f.repoRoot, 'base')).text()).toBe('wip\n');
    expect(await Bun.file(path.join(f.repoRoot, 'draft')).text()).toBe('mine\n');
    if (mode === 'origin') f.git(f.origin, 'merge-base', '--is-ancestor', f.candidate, 'main');
  }
});

test('the release lock bounds retries while an intervening remote push is preserved', async () => {
  const f = fixture('origin');
  const peer = f.peer();
  const lock = 'Another deploy-cloud.sh is already running (lock: /tmp/test-sync.lock, pid: 77777).';
  let concurrent = '';
  const result = await shipWorkOrder({
    ...f.options, shipCommand: `git push origin main && (test -f concurrent.ts || { echo "${lock}" >&2; exit 1; })`,
    deployRecoveryTiming: {
      checkPidAlive: () => true, checkLockExists: () => !concurrent,
      sleep: async () => {
        if (concurrent) return;
        f.git(peer, 'pull', '--ff-only');
        concurrent = f.commit(peer, 'concurrent.ts');
        f.git(peer, 'push');
      },
    },
  });
  expect(result.deployed).toBe(true);
  expect(concurrent).not.toBe('');
  for (const sha of [f.candidate, concurrent]) f.git(f.origin, 'merge-base', '--is-ancestor', sha, 'main');
  const stuck = await shipWorkOrder({
    ...f.options, workOrder: f.sibling('waiting'), shipCommand: `echo "${lock}" >&2 && exit 1`,
    deployRecoveryTiming: { maxLockWaitMs: 10, checkPidAlive: () => true, checkLockExists: () => true, sleep: async () => {} },
  });
  expect(stuck).toMatchObject({ code: 'deploy_failed', deployed: false, message: expect.stringContaining('77777') });
});

test('a later deployment closes only the clean, previously pushed sibling', async () => {
  const f = fixture('origin');
  const failed = await shipWorkOrder({ ...f.options, shipCommand: 'git push origin main && exit 1' });
  expect(failed).toMatchObject({ code: 'deploy_failed', merged: true, deployed: false });
  const unmerged = f.sibling('unmerged');
  const dirty = f.sibling('dirty');
  f.git(f.repoRoot, 'merge', '--no-ff', sanitizeWorktreeBranch(dirty.id), '-m', 'merge(shipbox): dirty (dirty)');
  writeFileSync(path.join(dirty.worktreePath!, 'draft'), 'wip');
  const result = await shipWorkOrder({
    ...f.options, workOrder: f.sibling('next'), shipCommand: 'git push origin main && echo published',
  });
  expect(result.convergedWorkOrderIds).toEqual([order.id]);
  expect(f.store.getWorkOrder(order.id)).toMatchObject({ resolutionKind: 'deployed', worktreePath: null, workerError: null });
  for (const other of [unmerged, dirty]) {
    expect(f.store.getWorkOrder(other.id)?.status).toBe('ready_review');
    expect(existsSync(other.worktreePath!)).toBe(true);
  }
  expect(f.store.listOutbox().map(r => r.threadId).sort()).toEqual(['next', 'thread']);
});

test('manual delivery requires a clean base and verifies the exact worker edits before merging', async () => {
  const f = fixture('local');
  const draft = path.join(f.repoRoot, 'draft');
  writeFileSync(draft, 'draft');
  expect((await shipWorkOrder(f.options)).code).toBe('repo_dirty');
  f.git(f.repoRoot, 'add', 'draft');
  f.git(f.repoRoot, 'commit', '-m', 'human draft');
  writeFileSync(path.join(f.worktreePath, 'checked.ts'), 'new');
  expect((await shipWorkOrder(f.options)).code).toBe('worktree_dirty');
  const opts = { ...f.options, commitDirty: true, verifyCommand: 'grep -q approved checked.ts' };
  const blocked = await shipWorkOrder(opts);
  expect(blocked).toMatchObject({ code: 'deploy_failed', merged: false });
  expect(existsSync(path.join(f.repoRoot, 'checked.ts'))).toBe(false);
  writeFileSync(path.join(f.worktreePath, 'checked.ts'), 'approved');
  const done = await shipWorkOrder({ ...opts, workOrder: f.store.getWorkOrder(order.id)! });
  expect(done).toMatchObject({ ok: true, deployed: false, merged: true });
  expect(f.git(f.repoRoot, 'show', 'main:checked.ts')).toBe('approved');
});

test('a pushed sibling fast-forwarded to its own merge commit still converges and can redeploy', async () => {
  const f = fixture('origin');
  const failed = await shipWorkOrder({ ...f.options, shipCommand: 'git push origin main && exit 1' });
  expect(failed).toMatchObject({ code: 'deploy_failed', merged: true, deployed: false });
  const mergeSha = f.git(f.repoRoot, 'rev-parse', 'origin/main');
  f.git(f.worktreePath, 'merge', '--ff-only', mergeSha);
  expect(f.git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(mergeSha);

  // Manual dry-run recognizes the order's own merge commit rather than rejecting with no_commits.
  const preview = await shipWorkOrder({ ...f.options, workOrder: failed.workOrder, dryRun: true, shipCommand: 'git push origin main && echo ok' });
  expect(preview.ok).toBe(true);
  expect(preview.code).toBe('dry_run');

  // A subsequent sibling deployment converges and cleans up the fast-forwarded worktree.
  const result = await shipWorkOrder({
    ...f.options, workOrder: f.sibling('next'), shipCommand: 'git push origin main && echo published',
  });
  expect(result.convergedWorkOrderIds).toEqual([order.id]);
  expect(f.store.getWorkOrder(order.id)).toMatchObject({ status: 'shipped', resolutionKind: 'deployed', worktreePath: null });
  expect(existsSync(f.worktreePath)).toBe(false);
});

const fakeDeploymentProbe = '/test/observe-deployment';

test('a confirmed release failure stops immediate retries and shares only the failed target', async () => {
  const f = fixture('origin');
  let publishes = 0;
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    const res = await f.execCmd(cmd, args, opts);
    if (cmd !== 'sh' || res.exitCode) return res;
    const head = f.git(f.origin, 'rev-parse', 'main');
    const phase = ++publishes <= 2 ? 'runtime' : 'widget';
    const target = phase === 'runtime' ? 'daemon' : 'widget';
    return { exitCode: 1, stdout: '', stderr: 'Connection timed out\nSHIPBOX_RELEASE_FAILED ' + JSON.stringify({ phase, target, head }) };
  };
  const keys: string[] = [];
  for (const id of [order.id, 'second', 'third']) {
    const workOrder = id === order.id ? f.workOrder : f.sibling(id);
    const result = await shipWorkOrder({ ...f.options, workOrder, execCmd, shipCommand: 'git push origin main && echo pushed' });
    expect(result.code).toBe('deployment_unknown');
    const policy = { ...DEFAULT_DISPATCH_POLICY, allowAutoShip: true, autoRecover: true };
    const stopped = readStopped(f.store, result.workOrder, policy, Date.now(), () => planRecovery(f.store, result.workOrder, policy));
    expect(stopped).toMatchObject({ shared: true, step: { reason: 'unverifiable', action: null } });
    keys.push(stopped!.key);
    expect(planRecovery(f.store, result.workOrder, { ...policy, deploymentCheckCommand: fakeDeploymentProbe })).toMatchObject({
      cause: 'deploy_unknown', action: 'ship',
    });
  }
  expect(publishes).toBe(3);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[1]).not.toBe(keys[2]);
});

for (const variant of ['clean', 'overwritten', 'preview', 'pending'] as const) {
  test(`a later release checks the observed version before closing a pushed order: ${variant}`, async () => {
    const f = fixture('origin');
    let live = f.base;
    let publishes = 0;
    const execCmd: ExecCmdFn = async (cmd, args, opts) => {
      if (cmd === fakeDeploymentProbe) return { exitCode: 0, stdout: live, stderr: '' };
      const res = await f.execCmd(cmd, args, opts);
      if (cmd !== 'sh' || res.exitCode) return res;
      const head = f.git(f.origin, 'rev-parse', 'main');
      if (++publishes === 1) return {
        exitCode: 1, stdout: '', stderr: 'SHIPBOX_RELEASE_FAILED ' + JSON.stringify({ phase: 'runtime', target: 'daemon', head }),
      };
      live = head;
      if (variant === 'overwritten') {
        const peer = f.peer();
        live = f.commit(peer, 'checked.ts', 'replaced');
        f.git(peer, 'push');
        f.git(f.repoRoot, 'fetch', 'origin');
      }
      return res;
    };
    const opts = { ...f.options, execCmd, shipCommand: 'git push origin main && echo pushed', deploymentCheckCommand: fakeDeploymentProbe };
    const first = await shipWorkOrder(opts);
    expect(first.deployed).toBe(false);
    expect(f.store.deliveries.list(order.id).at(-1)?.pushed).toBe(true);
    if (variant === 'preview') f.store.discussions.ask({ workOrderId: order.id, question: '/preview' });
    if (variant === 'pending') f.store.operatorNotes.add(order.id, 'Please check the change first');
    const second = await shipWorkOrder({ ...opts, workOrder: f.sibling('another') });
    expect(second.deployed, second.message).toBe(true);
    expect(publishes).toBe(2);
    expect(second.convergedWorkOrderIds ?? [], variant).toEqual(variant === 'clean' ? [order.id] : []);
    expect(f.store.getWorkOrder(order.id)?.resolutionKind === 'deployed', variant).toBe(variant === 'clean');
    expect(existsSync(f.worktreePath), variant).toBe(variant !== 'clean');
    if (variant === 'clean') expect(f.store.getDeliveryGit(order.appId, order.id)).toContain('live=' + live);
  });
}

test('a green push stays open until a later ship reads a live revision containing the merge, without pushing twice', async () => {
  const f = fixture('origin');
  const actions: string[] = [];
  let live = f.candidate;
  const execCmd: ExecCmdFn = (cmd, args, opts) => {
    if (cmd === fakeDeploymentProbe) {
      actions.push('probe');
      expect(opts?.cwd).toBe(f.homeDir);
      expect(args).toEqual([]);
      return Promise.resolve({ exitCode: 0, stdout: live + '\n', stderr: '' });
    }
    if (cmd === 'sh') actions.push('publish');
    return f.execCmd(cmd, args, opts);
  };
  const opts = { ...f.options, execCmd, shipCommand: 'git push origin main', deploymentCheckCommand: fakeDeploymentProbe };
  const first = await shipWorkOrder(opts);
  const published = f.git(f.origin, 'rev-parse', 'main');
  expect(first).toMatchObject({ code: 'deployment_unknown', merged: true, deployed: false, worktreeCleaned: false });
  expect(f.store.deliveries.list(order.id)[0]).toMatchObject({
    status: 'deployment_unknown', pushed: true, deployed: false, receipt: expect.stringContaining(published),
  });
  expect(f.store.listOutbox()).toEqual([]);
  const worker = claimWorkOrderExecution(f.store, order.id, {
    ownerKind: 'acp', trigger: 'retry', status: 'in_progress', expectedEpoch: first.workOrder.executionEpoch,
  });
  const retriedWorker = await finalizeWorkerRun({
    ...opts, wo: worker, modelText: 'USER_SUMMARY: done', homeDir: f.homeDir, worktreePath: f.worktreePath,
    branchName: f.branch, baseMainHead: f.base, acpSessionId: 'test', activeAccountSlot: null, activeModel: null,
    costCny: null, allowAutoShip: true, canAutoShipNow: true, primaryThreadId: order.primaryThreadId, inbox: null,
  });
  expect(retriedWorker.workOrder.status).toBe('needs_human');
  expect(f.store.listOutbox()).toEqual([]);
  expect(existsSync(f.worktreePath)).toBe(true);
  const dryRun = await shipWorkOrder({ ...opts, workOrder: retriedWorker.workOrder, dryRun: true });
  expect(dryRun.message).toContain('只核对');
  const stale = await shipWorkOrder({ ...opts, workOrder: retriedWorker.workOrder });
  expect(stale.code).toBe('deployment_unknown');
  expect(f.store.listOutbox()).toEqual([]);

  f.git(f.repoRoot, 'revert', '--no-edit', '-m', '1', published);
  const revertedHead = f.git(f.repoRoot, 'rev-parse', 'HEAD');
  f.git(f.repoRoot, 'push', 'origin', 'main');
  live = revertedHead;
  const revertedCheck = await shipWorkOrder({ ...opts, workOrder: stale.workOrder });
  expect(revertedCheck.code).toBe('deployment_unknown');
  expect(revertedCheck.message).toContain('已被回退');
  expect(f.store.listOutbox()).toEqual([]);

  const changedFiles = f.git(f.repoRoot, 'diff', '--name-only', `${published}^1`, published).split('\n').filter(Boolean);
  const overwrittenHead = f.commit(f.repoRoot, changedFiles[0]!, 'conflicting replacement after revert\n');
  f.git(f.repoRoot, 'push', 'origin', 'main');
  live = overwrittenHead;
  const overwrittenCheck = await shipWorkOrder({ ...opts, workOrder: revertedCheck.workOrder });
  expect(overwrittenCheck.code).toBe('deployment_unknown');
  expect(overwrittenCheck.message).toContain('已被后续提交改写');
  expect(f.store.listOutbox()).toEqual([]);

  f.git(f.repoRoot, 'reset', '--hard', published);
  live = f.commit(f.repoRoot, 'later-sibling.ts');
  f.git(f.repoRoot, 'push', '-f', 'origin', 'main');
  const verified = await shipWorkOrder({ ...opts, verifyOnly: true, verifyCommand: 'exit 1', workOrder: overwrittenCheck.workOrder });
  expect(verified).toMatchObject({ code: 'shipped', deployed: true, workOrder: { resolutionKind: 'deployed' } });
  expect(verified.message).toContain(`后继版本 ${live.slice(0, 7)}`);
  expect(verified.message).toContain(`含本次合入 ${published.slice(0, 7)}`);
  expect(f.store.listOutbox()).toHaveLength(1);
  expect(actions).toEqual(['publish', 'probe', 'probe', 'probe', 'probe', 'probe']);
});

test('a transport error after activation closes from readback, with a single deploy invocation', async () => {
  const f = fixture('local');
  const actions: string[] = [];
  let live = '';
  const opts = {
    ...f.options, shipCommand: 'synthetic-publish', deploymentCheckCommand: fakeDeploymentProbe,
    execCmd: (async (cmd, args, options) => {
      if (cmd === 'sh') {
        actions.push('publish');
        live = f.git(f.repoRoot, 'rev-parse', 'HEAD');
        return { exitCode: 1, stdout: '', stderr: 'ETIMEDOUT' };
      }
      if (cmd === fakeDeploymentProbe) {
        actions.push('probe');
        return { exitCode: 0, stdout: live, stderr: '' };
      }
      return f.execCmd(cmd, args, options);
    }) satisfies ExecCmdFn,
  };
  const result = await shipWorkOrder(opts);
  expect(result).toMatchObject({ code: 'shipped', deployed: true, workOrder: { resolutionKind: 'deployed' } });
  expect(actions).toEqual(['publish', 'probe']);
  const receipt = JSON.parse(f.store.deliveries.list(order.id)[0]!.receipt!);
  expect(receipt).toMatchObject({ head: live, observedSha: live, exitCode: 1 });
});

test('an interrupted publish is repeated once, and only while the live version proves it never took effect', async () => {
  const f = fixture('origin');
  let publishes = 0;
  let live = f.base;
  let exitCode = 1;
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === fakeDeploymentProbe) return { exitCode: 0, stdout: live, stderr: '' };
    if (cmd !== 'sh') return f.execCmd(cmd, args, opts);
    publishes++;
    await f.execCmd(cmd, args, opts);
    return { exitCode, stdout: '', stderr: exitCode ? 'connection reset' : '' };
  };
  const opts = { ...f.options, execCmd, shipCommand: 'git push origin main', deploymentCheckCommand: fakeDeploymentProbe };
  let current = (await shipWorkOrder(opts)).workOrder;
  const check = async (republish: boolean) => {
    const result = await shipWorkOrder({ ...opts, workOrder: current, trigger: 'recover', republish });
    current = result.workOrder;
    return result.code;
  };
  expect(publishes).toBe(1);
  expect(await check(false)).toBe('deployment_unknown');
  // Another line of history is live: somebody published something else.
  live = f.git(f.repoRoot, 'commit-tree', '-m', 'elsewhere', `${f.base}^{tree}`);
  expect(await check(true)).toBe('deployment_unknown');
  expect(current.workerError).toContain(`${live.slice(0, 7)} 不在 origin/main 上`);
  // The change was taken back on main.
  live = f.base;
  const merged = f.git(f.repoRoot, 'rev-parse', 'HEAD');
  f.git(f.repoRoot, 'revert', '--no-edit', '-m', '1', merged);
  f.git(f.repoRoot, 'push', 'origin', 'main');
  expect(await check(true)).toBe('deployment_unknown');
  f.git(f.repoRoot, 'reset', '--hard', merged);
  f.git(f.repoRoot, 'push', '-f', 'origin', 'main');
  expect(publishes).toBe(1);

  expect(await check(true)).toBe('deployment_unknown');
  expect(publishes).toBe(2);
  expect(await check(true)).toBe('deployment_unknown');
  expect(publishes).toBe(2);
  live = merged;
  expect(await check(true)).toBe('shipped');
  expect(publishes).toBe(2);

  const g = fixture('origin');
  exitCode = 0;
  live = g.base;
  const accepted = { ...g.options, execCmd, shipCommand: 'git push origin main', deploymentCheckCommand: fakeDeploymentProbe };
  const first = await shipWorkOrder(accepted);
  publishes = 0;
  await shipWorkOrder({ ...accepted, workOrder: first.workOrder, trigger: 'recover', republish: true });
  expect(publishes).toBe(0);
});

test('a publish that another deployment locked out after its push waits for the lock and runs again', async () => {
  const f = fixture('origin');
  let live = f.base;
  let held = true;
  let publishes = 0;
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === fakeDeploymentProbe) return { exitCode: 0, stdout: live, stderr: '' };
    if (cmd !== 'sh') return f.execCmd(cmd, args, opts);
    publishes++;
    await f.execCmd(cmd, args, opts);
    if (held) return { exitCode: 1, stdout: '', stderr: 'deploy lock already held by pid 89550 (lock=/tmp/app-deploy.lock)' };
    live = f.git(f.origin, 'rev-parse', 'main');
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const opts = { ...f.options, execCmd, shipCommand: 'git push origin main', deploymentCheckCommand: fakeDeploymentProbe };
  const timing = (release: boolean) => ({
    maxLockWaitMs: 10, checkPidAlive: () => true, checkLockExists: () => held,
    sleep: async () => { if (release) held = false; },
  });
  const locked = await shipWorkOrder({ ...opts, deployRecoveryTiming: timing(false) });
  expect(locked).toMatchObject({ code: 'deploy_failed', merged: true, deployed: false });
  expect(locked.message).toContain('并发部署锁占用');
  expect(publishes).toBe(1);
  const shipped = await shipWorkOrder({ ...opts, workOrder: locked.workOrder, trigger: 'recover', deployRecoveryTiming: timing(true) });
  expect(shipped).toMatchObject({ code: 'shipped', deployed: true });
  expect(publishes).toBe(3);
});

test('an uncertain interrupted publish cannot be replayed by removing the configured probe', async () => {
  const f = fixture('origin');
  const actions: string[] = [];
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === 'sh') {
      actions.push('publish');
      const pushed = await f.execCmd(cmd, args, opts);
      f.cancel();
      return pushed;
    }
    if (cmd === fakeDeploymentProbe) {
      actions.push('probe');
      return { exitCode: 0, stdout: f.git(f.origin, 'rev-parse', 'main'), stderr: '' };
    }
    return f.execCmd(cmd, args, opts);
  };
  const opts = { ...f.options, execCmd, shipCommand: 'git push origin main', deploymentCheckCommand: fakeDeploymentProbe };
  const first = await shipWorkOrder(opts);
  expect(first).toMatchObject({ code: 'work_order_closed', merged: true, deployed: false });
  expect(f.store.listOutbox()).toEqual([]);
  const withoutProbe = await shipWorkOrder({ ...opts, workOrder: first.workOrder, deploymentCheckCommand: null });
  expect(withoutProbe.code).toBe('deployment_unknown');
  const verified = await shipWorkOrder({ ...opts, workOrder: withoutProbe.workOrder });
  expect(verified).toMatchObject({ code: 'shipped', deployed: true });
  expect(actions).toEqual(['publish', 'probe']);
});

test('readDeliveryGit appends fileCount only when changed non-ignored files exceed the sample list', async () => {
  const merge = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const tip = 'c'.repeat(40);
  const logLine = `${merge} ${base} ${tip} merge(shipbox): demo (wo_files)`;
  const stubExec = (diffFiles: readonly string[]): ExecCmdFn => async (_cmd, args) => {
    if (args[0] === 'log') return { exitCode: 0, stdout: `${logLine}\n`, stderr: '' };
    if (args[0] === 'diff') return { exitCode: 0, stdout: diffFiles.join('\0'), stderr: '' };
    return { exitCode: 1, stdout: '', stderr: '' };
  };

  const short = await readDeliveryGit('/repo', 'main', 'wo_files', tip, stubExec([
    'src/a.ts', 'src/b.ts', 'release-notes/2026-12-17.json', 'bun.lock',
  ]));
  expect(short).toBe(`merge=${merge} | workerCommit=${tip} | files=["src/a.ts","src/b.ts"]`);

  const truncated = await readDeliveryGit('/repo', 'main', 'wo_files', tip, stubExec([
    'src/1.ts', 'src/2.ts', 'src/3.ts', 'src/4.ts', 'src/5.ts',
    'src/6.ts', 'src/7.ts', 'docs/readme.md', 'release-notes/2026-12-17.json', 'bun.lock',
  ]));
  expect(truncated).toBe(
    `merge=${merge} | workerCommit=${tip} | files=["src/1.ts","src/2.ts","src/3.ts","src/4.ts","src/5.ts"] | fileCount=8`,
  );
});

test('a reopened order cannot zero-commit re-ship an already-merged branch', async () => {
  const f = fixture('local');
  const initial = await shipWorkOrder({ ...f.options, shipCommand: 'echo DEPLOYED' });
  expect(initial).toMatchObject({ ok: true, code: 'shipped' });

  // Simulate the branch still pointing at the previously shipped commit.
  f.git(f.repoRoot, 'branch', f.branch, f.candidate);
  const reopened = transitionWorkOrder(f.store, { ...order, status: 'ready_review' }, {
    expectedEpoch: initial.workOrder.executionEpoch, reopen: true,
  });

  const reship = await shipWorkOrder({ ...f.options, workOrder: reopened, shipCommand: 'echo DEPLOYED' });
  expect(reship).toMatchObject({ ok: false, code: 'no_commits' });
});

test('a prior-cycle deployment_unknown receipt before reopen does not block shipping a new commit', async () => {
  const f = fixture('origin');
  let live = f.base;
  const execCmd: ExecCmdFn = (cmd, args, opts) => {
    if (cmd === fakeDeploymentProbe) {
      return Promise.resolve({ exitCode: 0, stdout: `${live}\n`, stderr: '' });
    }
    return f.execCmd(cmd, args, opts);
  };
  const opts = { ...f.options, execCmd, shipCommand: 'git push origin main', deploymentCheckCommand: fakeDeploymentProbe };
  const first = await shipWorkOrder(opts);
  expect(first).toMatchObject({ ok: false, code: 'deployment_unknown', deployed: false });
  const priorDelivery = f.store.deliveries.list(order.id).at(-1);
  expect(priorDelivery).toMatchObject({ status: 'deployment_unknown', deployed: false });
  expect(JSON.parse(priorDelivery!.receipt!).format).toBe('shipbox-deployment-v1');

  const closed = transitionWorkOrder(f.store, {
    ...order, status: 'shipped', resolutionKind: 'manual_closed',
  }, { expectedEpoch: first.workOrder.executionEpoch });
  const reopened = transitionWorkOrder(f.store, {
    ...order, status: 'in_progress',
  }, { expectedEpoch: closed.executionEpoch, reopen: true });

  f.commit(f.worktreePath, 'reopened-fix.ts');
  const ready = transitionWorkOrder(f.store, {
    ...order, status: 'ready_review', worktreePath: f.worktreePath,
  }, { expectedEpoch: reopened.executionEpoch });

  const second = await shipWorkOrder({
    ...opts,
    workOrder: ready,
    execCmd: (cmd, args, callOpts) => {
      if (cmd === fakeDeploymentProbe) {
        return Promise.resolve({ exitCode: 0, stdout: `${f.git(f.origin, 'rev-parse', 'main')}\n`, stderr: '' });
      }
      return f.execCmd(cmd, args, callOpts);
    },
  });
  expect(second).toMatchObject({ ok: true, code: 'shipped', deployed: true });
});

test('ensureWorktree resets a clean already-merged managed worktree behind main to baseHead', async () => {
  const f = fixture('local');
  f.git(f.repoRoot, 'merge', '--no-ff', f.branch, '-m', 'merge prior work');
  const mainHead = f.commit(f.repoRoot, 'later-on-main.ts');
  expect(f.git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(f.candidate);

  const ensured = await ensureWorktree(f.repoRoot, f.worktreePath, f.branch, f.execCmd);
  expect(ensured.baseHead).toBe(mainHead);
  expect(f.git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(mainHead);
});

test('a dropped fetch is retried, and an unreachable origin is not reported as a conflict', async () => {
  const f = fixture('isolated');
  let dropped = false;
  const flaky: ExecCmdFn = async (cmd, args, opts) => {
    if (args[0] !== 'fetch' || dropped) return f.execCmd(cmd, args, opts);
    dropped = true;
    return { exitCode: 128, stdout: '', stderr: 'fatal: unable to access: Connection reset by peer' };
  };
  f.git(f.repoRoot, 'remote', 'set-url', 'origin', path.join(f.homeDir, 'gone.git'));
  const lost = await shipWorkOrder({ ...f.options, shipCommand: 'git push origin HEAD:main' });
  expect(lost).toMatchObject({ ok: false, code: 'origin_unreachable', merged: false, deployed: false });
  f.git(f.repoRoot, 'remote', 'set-url', 'origin', f.origin);
  const workOrder = f.store.getWorkOrder(order.id)!;
  expect(await shipWorkOrder({ ...f.options, workOrder, execCmd: flaky, shipCommand: 'git push origin HEAD:main' })).toMatchObject({ ok: true });
  expect(dropped).toBe(true);
});

test('a pre-push failure with a configured probe retries transient checks, rolls back local main, and reports deploy_failed', async () => {
  const f = fixture('isolated');
  let calls = 0;
  let live = f.base;
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === fakeDeploymentProbe) return { exitCode: 0, stdout: `${live}\n`, stderr: '' };
    if (cmd !== 'sh') return f.execCmd(cmd, args, opts);
    calls++;
    if (calls === 1) {
      return {
        exitCode: 1, stdout: '',
        stderr: 'error: CDP Runtime.evaluate timed out after 30000ms\nerror: script "check:strict" exited with code 1',
      };
    }
    const pushed = await f.execCmd(cmd, args, opts);
    live = f.git(f.origin, 'rev-parse', 'main');
    return pushed;
  };
  const shipped = await shipWorkOrder({
    ...f.options, execCmd, shipCommand: 'git push origin HEAD:main', deploymentCheckCommand: fakeDeploymentProbe,
  });
  expect(shipped).toMatchObject({ ok: true, code: 'shipped', deployed: true });
  expect(calls).toBe(2);

  // Persistent pre-push failure in isolated mode reports deploy_failed without leaving a pending deployment_unknown receipt.
  const persistent = f.sibling('persistent');
  let probeUnreachable = false;
  const failExec: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === fakeDeploymentProbe) {
      return probeUnreachable ? { exitCode: 1, stdout: '', stderr: 'ssh timeout' } : { exitCode: 0, stdout: `${live}\n`, stderr: '' };
    }
    if (cmd === 'sh') return { exitCode: 1, stdout: '', stderr: 'error TS2345: broken\nerror: script "check:strict" exited with code 1' };
    return f.execCmd(cmd, args, opts);
  };
  const failed = await shipWorkOrder({
    ...f.options, workOrder: persistent, execCmd: failExec, shipCommand: 'git push origin HEAD:main', deploymentCheckCommand: fakeDeploymentProbe,
  });
  expect(failed).toMatchObject({ ok: false, code: 'deploy_failed', merged: false, deployed: false });
  expect(deploymentToReconcile(f.store.deliveries.list(persistent.id))).toBeNull();

  // If the probe itself is unreachable after a failed publish, keep deployment_unknown conservatively.
  const blind = f.sibling('blind');
  probeUnreachable = true;
  const uncertain = await shipWorkOrder({
    ...f.options, workOrder: blind, execCmd: failExec, shipCommand: 'git push origin HEAD:main', deploymentCheckCommand: fakeDeploymentProbe,
  });
  expect(uncertain).toMatchObject({ ok: false, code: 'deployment_unknown', merged: false, deployed: false });
  expect(deploymentToReconcile(f.store.deliveries.list(blind.id))).not.toBeNull();

  // In a clean origin checkout, a confirmed pre-push failure rolls local main back instead of leaving an unpushed merge.
  const clean = fixture('origin');
  const cleanFailed = await shipWorkOrder({
    ...clean.options,
    shipCommand: 'git push origin HEAD:main',
    deploymentCheckCommand: fakeDeploymentProbe,
    execCmd: async (cmd, args, opts) => {
      if (cmd === fakeDeploymentProbe) return { exitCode: 0, stdout: `${clean.base}\n`, stderr: '' };
      if (cmd === 'sh') return { exitCode: 1, stdout: '', stderr: 'error TS2322: bad type\nerror: script "check:strict" exited with code 1' };
      return clean.execCmd(cmd, args, opts);
    },
  });
  expect(cleanFailed).toMatchObject({ ok: false, code: 'deploy_failed', merged: false, deployed: false, rolledBack: true });
  expect(clean.git(clean.repoRoot, 'rev-parse', 'main')).toBe(clean.base);
  expect(deploymentToReconcile(clean.store.deliveries.list(order.id))).toBeNull();
});

test('an unlanded vanished isolated receipt republishes onto newer origin/main, guards unrelated live deploys, and clears on conflict', async () => {
  const f = fixture('isolated');
  const peer = f.peer();
  const newer = f.commit(peer, 'newer.ts', 'from peer\n');
  f.git(peer, 'push');

  const seedUnlanded = (wo: typeof f.workOrder, candidateSha: string, ghostHead: string) => {
    const running = claimWorkOrderExecution(f.store, wo.id, { ownerKind: 'acp', trigger: 'initial', expectedEpoch: wo.executionEpoch });
    f.store.deliveries.save({
      ...startDelivery(f.store, running, candidateSha, f.base, []),
      status: 'deployment_unknown', merged: false, pushed: false, deployed: false, deployCommand: 'git push origin HEAD:main',
      receipt: JSON.stringify({ ...newDeploymentReceipt(ghostHead), observedSha: f.base, exitCode: 1, outputTail: 'CDP timed out' }),
      error: `发布 ${ghostHead.slice(0, 7)} 上线待核实：合入提交未确认落到主分支。保留现场，下次只核对目标版本。`,
      endedAt: new Date().toISOString(),
    });
    return transitionWorkOrder(f.store, {
      id: wo.id, appId: wo.appId, title: wo.title, track: wo.track, status: 'ready_review',
      workerError: `发布 ${ghostHead.slice(0, 7)} 上线待核实：此前合入提交未确认落到主分支，请先核对。`,
    }, { expectedEpoch: running.executionEpoch, eventKind: 'ship_failed' });
  };

  let current = seedUnlanded(f.workOrder, f.candidate, 'f'.repeat(40));
  let live = newer;
  let publishes = 0;
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === fakeDeploymentProbe) return { exitCode: 0, stdout: `${live}\n`, stderr: '' };
    if (cmd !== 'sh') return f.execCmd(cmd, args, opts);
    publishes++;
    const pushed = await f.execCmd(cmd, args, opts);
    live = f.git(f.origin, 'rev-parse', 'main');
    return pushed;
  };
  const opts = { ...f.options, execCmd, shipCommand: 'git push origin HEAD:main', deploymentCheckCommand: fakeDeploymentProbe };

  // Probe-only check still does not republish.
  const checkOnly = await shipWorkOrder({ ...opts, workOrder: current, trigger: 'recover', republish: false });
  expect(checkOnly.code).toBe('deployment_unknown');
  expect(publishes).toBe(0);
  current = checkOnly.workOrder;

  // An unrelated hotfix branch on production still blocks republishing.
  live = f.git(f.repoRoot, 'commit-tree', '-m', 'hotfix', `${f.base}^{tree}`);
  const offMain = await shipWorkOrder({ ...opts, workOrder: current, trigger: 'recover', republish: true });
  expect(offMain.code).toBe('deployment_unknown');
  expect(publishes).toBe(0);
  current = offMain.workOrder;

  // Production running newer origin/main proves the vanished isolated commit never took effect and allows republishing.
  live = newer;
  const shipped = await shipWorkOrder({ ...opts, workOrder: current, trigger: 'recover', republish: true });
  expect(shipped).toMatchObject({ ok: true, code: 'shipped', deployed: true });
  expect(publishes).toBe(1);
  expect(f.git(f.origin, 'merge-base', '--is-ancestor', newer, 'main')).toBe('');
  expect(f.git(f.origin, 'merge-base', '--is-ancestor', f.candidate, 'main')).toBe('');

  // If the new merge hits a conflict after proving the old unlanded receipt never took effect, clear deployment_unknown.
  const conflicting = f.sibling('conflict_unlanded');
  const conflictSha = f.commit(conflicting.worktreePath!, 'newer.ts', 'conflicting edit\n');
  const parkedConflict = seedUnlanded(conflicting, conflictSha, 'e'.repeat(40));
  const conflicted = await shipWorkOrder({ ...opts, workOrder: parkedConflict, trigger: 'recover', republish: true });
  expect(conflicted.code).toBe('merge_conflict');
  expect(deploymentToReconcile(f.store.deliveries.list(conflicting.id))).toBeNull();

  // If someone already merged (or merged and reverted) the candidate on origin/main, refuse to republish it.
  const manual = f.sibling('manual_merged');
  const manualSha = f.git(manual.worktreePath!, 'rev-parse', 'HEAD');
  f.git(peer, 'pull', '--ff-only');
  f.git(peer, 'fetch', f.repoRoot, sanitizeWorktreeBranch(manual.id));
  f.git(peer, 'merge', '--no-ff', 'FETCH_HEAD', '-m', 'manual merge');
  f.git(peer, 'revert', '--no-edit', '-m', '1', 'HEAD');
  live = f.git(peer, 'rev-parse', 'HEAD');
  f.git(peer, 'push');
  const parkedManual = seedUnlanded(manual, manualSha, 'd'.repeat(40));
  const blocked = await shipWorkOrder({ ...opts, workOrder: parkedManual, trigger: 'recover', republish: true });
  expect(blocked.code).toBe('deployment_unknown');
  expect(publishes).toBe(1);
}, 30_000);

test('manual ship deploys a merged_only order without a worktree and upgrades sibling merged_only orders', async () => {
  const f = fixture('origin');
  const first = await shipWorkOrder({ ...f.options, shipCommand: undefined });
  expect(first).toMatchObject({ ok: true, merged: true, deployed: false });
  expect(first.workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'merged_only', worktreePath: null });

  const sibling = f.sibling('second_merged');
  const second = await shipWorkOrder({ ...f.options, workOrder: sibling, shipCommand: undefined });
  expect(second).toMatchObject({ ok: true, merged: true, deployed: false });
  expect(second.workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'merged_only', worktreePath: null });

  const { workOrderActions } = await import('../src/work-order-eligibility');
  const ctx = { store: f.store, draining: false, workerActive: () => false, checkEnabled: () => false };
  expect(workOrderActions(ctx, second.workOrder).find(a => a.action === 'ship')?.blocked).toBeNull();

  // Without a deploy command (only git push), manual ship refuses honestly and keeps merged_only.
  const noCmd = await shipWorkOrder({ ...f.options, workOrder: second.workOrder, shipCommand: undefined });
  expect(noCmd).toMatchObject({ ok: false, code: 'nothing_to_ship', merged: true, deployed: false });
  expect(f.store.getWorkOrder(second.workOrder.id)?.resolutionKind).toBe('merged_only');

  // With a real deploy command, manual ship deploys mainline and upgrades both merged_only orders to deployed.
  const deployed = await shipWorkOrder({ ...f.options, workOrder: second.workOrder, shipCommand: 'echo DEPLOYED' });
  expect(deployed).toMatchObject({ ok: true, code: 'shipped', merged: true, deployed: true });
  expect(deployed.workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
  expect(deployed.convergedWorkOrderIds).toEqual([first.workOrder.id]);
  expect(f.store.getWorkOrder(first.workOrder.id)).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
  expect(workOrderActions(ctx, deployed.workOrder).find(a => a.action === 'ship')?.blocked?.code).toBe('work_order_closed');
});

test('a later normal deploy upgrades earlier merged_only orders unless reverted', async () => {
  const f = fixture('origin');
  const first = await shipWorkOrder({ ...f.options, shipCommand: undefined });
  expect(first.workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'merged_only' });

  const revertedOrder = f.sibling('reverted_merged');
  const second = await shipWorkOrder({ ...f.options, workOrder: revertedOrder, shipCommand: undefined });
  expect(second.workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'merged_only' });
  const revertedHead = f.git(f.repoRoot, 'rev-parse', 'HEAD');
  f.git(f.repoRoot, 'revert', '--no-edit', '-m', '1', revertedHead);
  f.git(f.repoRoot, 'push', 'origin', 'main');

  const later = f.sibling('later_deploy');
  const deployed = await shipWorkOrder({ ...f.options, workOrder: later, shipCommand: 'echo DEPLOYED' });
  expect(deployed).toMatchObject({ ok: true, code: 'shipped', merged: true, deployed: true });
  expect(deployed.convergedWorkOrderIds).toEqual([first.workOrder.id]);

  const upgradedFirst = f.store.getWorkOrder(first.workOrder.id)!;
  expect(upgradedFirst.resolutionKind).toBe('deployed');
  expect(upgradedFirst.updatedAt).toBe(first.workOrder.updatedAt);
  expect(upgradedFirst.workerSummary).toContain(`[已随同仓后续部署（${later.id}）一并上线]`);
  expect(upgradedFirst.workerSummary).not.toContain('[已合入主分支（未配置部署命令）]');

  expect(f.store.getWorkOrder(revertedOrder.id)?.resolutionKind).toBe('merged_only');
});

test('a previously merged delivery reverted on main does not take the early-close shortcut', async () => {
  const f = fixture('origin');
  const first = await shipWorkOrder({
    ...f.options, shipCommand: 'git push origin main && echo DEPLOYED',
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') f.store.operatorNotes.add(order.id, '等一下，再确认下', undefined, 'thread');
      return f.execCmd(cmd, args, opts);
    },
  });
  expect(first).toMatchObject({ ok: false, code: 'work_order_active', merged: true, deployed: true });
  const mergedHead = f.git(f.origin, 'rev-parse', 'main');
  f.git(f.repoRoot, 'revert', '--no-edit', '-m', '1', mergedHead);
  f.git(f.repoRoot, 'push', 'origin', 'main');

  let deploys = 0;
  const second = await shipWorkOrder({
    ...f.options, workOrder: f.store.getWorkOrder(order.id)!, shipCommand: 'git push origin main && echo DEPLOYED',
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') deploys++;
      return f.execCmd(cmd, args, opts);
    },
  });
  expect(second).toMatchObject({ ok: false, code: 'no_commits', message: expect.stringContaining('改动已被回退') });
  expect(deploys).toBe(0);
  expect(f.store.getWorkOrder(order.id)?.status).toBe('ready_review');
  expect(f.store.listOutbox()).toEqual([]);
  expect(existsSync(f.worktreePath)).toBe(true);
});

test('the merged-delivery shortcut verifies the live probe before closing without re-running shipCommand', async () => {
  const f = fixture('origin');
  let live = '';
  let deploys = 0;
  let probes = 0;
  let replied = false;
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === fakeDeploymentProbe) {
      probes++;
      return { exitCode: 0, stdout: `${live}\n`, stderr: '' };
    }
    if (cmd === 'sh') {
      deploys++;
      const res = await f.execCmd(cmd, args, opts);
      live = f.git(f.origin, 'rev-parse', 'main');
      if (!replied) {
        replied = true;
        f.store.operatorNotes.add(order.id, '等一下，再看一眼', undefined, 'thread');
      }
      return res;
    }
    return f.execCmd(cmd, args, opts);
  };
  const baseOpts = {
    ...f.options, execCmd, shipCommand: 'git push origin main', deploymentCheckCommand: fakeDeploymentProbe,
  };
  const first = await shipWorkOrder(baseOpts);
  expect(first).toMatchObject({ ok: false, code: 'work_order_active', merged: true, deployed: true });
  expect(deploys).toBe(1);
  expect(probes).toBe(1);

  deploys = 0;
  probes = 0;
  const dryRun = await shipWorkOrder({ ...baseOpts, workOrder: f.store.getWorkOrder(order.id)!, dryRun: true });
  expect(dryRun).toMatchObject({ ok: true, code: 'dry_run', message: expect.stringContaining('核对目标版本') });
  expect(deploys).toBe(0);
  expect(probes).toBe(0);

  live = f.base;
  const stale = await shipWorkOrder({ ...baseOpts, workOrder: f.store.getWorkOrder(order.id)! });
  expect(stale).toMatchObject({ ok: false, code: 'deployment_unknown', merged: true, deployed: false });
  expect(deploys).toBe(0);
  expect(probes).toBe(1);
  expect(f.store.getWorkOrder(order.id)).toMatchObject({
    status: 'ready_review', activeRunId: null, workerError: expect.stringContaining('上线待核实'),
  });
  expect(f.store.listOutbox()).toEqual([]);
  expect(f.store.deliveries.list(order.id)).toHaveLength(1);

  live = f.commit(f.repoRoot, 'later-on-main.ts');
  f.git(f.repoRoot, 'push', 'origin', 'main');
  const closed = await shipWorkOrder({ ...baseOpts, workOrder: f.store.getWorkOrder(order.id)! });
  expect(closed).toMatchObject({
    ok: true, code: 'shipped', merged: true, deployed: true,
    workOrder: { status: 'shipped', resolutionKind: 'deployed', workerError: null },
  });
  expect(deploys).toBe(0);
  expect(probes).toBe(2);
  expect(f.store.listOutbox()).toHaveLength(1);
});

test('a reply arriving during the merged-delivery shortcut claims manual ownership, blocks closure, and records workerError', async () => {
  const f = fixture('local');
  const first = await shipWorkOrder({
    ...f.options, shipCommand: 'echo DEPLOYED',
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') f.store.operatorNotes.add(order.id, '第一次补充', undefined, 'thread');
      return f.execCmd(cmd, args, opts);
    },
  });
  expect(first).toMatchObject({ ok: false, code: 'work_order_active', deployed: true });

  let deploys = 0;
  const seen: { activeRunId: string | null; ownerKind: string | null } = { activeRunId: null, ownerKind: null };
  let injected = false;
  const second = await shipWorkOrder({
    ...f.options, workOrder: f.store.getWorkOrder(order.id)!, shipCommand: 'echo DEPLOYED',
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') deploys++;
      if (!injected && args[0] === 'diff-tree') {
        injected = true;
        const current = f.store.getWorkOrder(order.id)!;
        seen.activeRunId = current.activeRunId;
        seen.ownerKind = current.activeRunId ? f.store.runs.get(current.activeRunId)?.ownerKind ?? null : null;
        f.store.operatorNotes.add(order.id, '结单途中收到新补充', undefined, 'thread');
      }
      return f.execCmd(cmd, args, opts);
    },
  });
  expect(injected).toBe(true);
  expect(seen.activeRunId).toBeTruthy();
  expect(seen.ownerKind).toBe('manual');
  expect(second).toMatchObject({ ok: false, code: 'work_order_active', merged: true, deployed: true });
  expect(deploys).toBe(0);
  expect(f.store.getWorkOrder(order.id)).toMatchObject({
    status: 'ready_review', activeRunId: null, workerError: expect.stringContaining('新补充'),
  });
  expect(f.store.listOutbox()).toEqual([]);
  expect(f.store.deliveries.list(order.id)).toHaveLength(1);
  expect(existsSync(f.worktreePath)).toBe(true);
});

test('a note arriving during git fetch before claimWorkOrderExecution is not swallowed by noteWatermark', async () => {
  const f = fixture('origin');
  const first = await shipWorkOrder({
    ...f.options, shipCommand: 'git push origin main && echo DEPLOYED',
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') f.store.operatorNotes.add(order.id, '第一次补充', undefined, 'thread');
      return f.execCmd(cmd, args, opts);
    },
  });
  expect(first).toMatchObject({ ok: false, code: 'work_order_active', deployed: true });

  let deploys = 0;
  let injectedShortcut = false;
  const blockedShortcut = await shipWorkOrder({
    ...f.options, workOrder: f.store.getWorkOrder(order.id)!, shipCommand: 'git push origin main && echo DEPLOYED',
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') deploys++;
      if (!injectedShortcut && args[0] === 'fetch') {
        injectedShortcut = true;
        f.store.operatorNotes.add(order.id, 'shortcut fetch 期间补充', undefined, 'thread');
      }
      return f.execCmd(cmd, args, opts);
    },
  });
  expect(injectedShortcut).toBe(true);
  expect(blockedShortcut).toMatchObject({ ok: false, code: 'work_order_active' });
  expect(deploys).toBe(0);
  expect(f.store.getWorkOrder(order.id)?.status).toBe('ready_review');
  expect(f.store.operatorNotes.pending(order.id).some(n => n.body.includes('shortcut fetch 期间补充'))).toBe(true);

  f.git(f.repoRoot, 'reset', '--hard', f.base);
  f.git(f.repoRoot, 'push', '-f', 'origin', 'main');
  let injectedClaim = false;
  const blockedClaim = await shipWorkOrder({
    ...f.options, workOrder: f.store.getWorkOrder(order.id)!, shipCommand: 'git push origin main && echo DEPLOYED',
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') deploys++;
      if (!injectedClaim && args[0] === 'fetch') {
        injectedClaim = true;
        f.store.operatorNotes.add(order.id, 'claim 前 fetch 期间补充', undefined, 'thread');
      }
      return f.execCmd(cmd, args, opts);
    },
  });
  expect(injectedClaim).toBe(true);
  expect(blockedClaim).toMatchObject({ ok: false, code: 'work_order_active' });
  expect(deploys).toBe(0);
  expect(f.store.getWorkOrder(order.id)?.status).toBe('ready_review');
  expect(f.store.listOutbox()).toEqual([]);
  expect(f.store.operatorNotes.pending(order.id).some(n => n.body.includes('claim 前 fetch 期间补充'))).toBe(true);
});

test('a push-only origin repo closes via the merged-delivery shortcut without re-pushing, and rejects a reverted commit', async () => {
  const f = fixture('origin');
  const first = await shipWorkOrder({
    ...f.options,
    execCmd: async (cmd, args, opts) => {
      const res = await f.execCmd(cmd, args, opts);
      if (cmd === 'sh') f.store.operatorNotes.add(order.id, '推完主干时的补充', undefined, 'thread');
      return res;
    },
  });
  expect(first).toMatchObject({ ok: false, code: 'work_order_active', merged: true, deployed: false });

  let pushes = 0;
  const closed = await shipWorkOrder({
    ...f.options, workOrder: f.store.getWorkOrder(order.id)!,
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') pushes++;
      return f.execCmd(cmd, args, opts);
    },
  });
  expect(closed).toMatchObject({ ok: true, code: 'shipped', merged: true, deployed: false, workOrder: { status: 'shipped', resolutionKind: 'merged_only' } });
  expect(pushes).toBe(0);

  const g = fixture('origin');
  const paused = await shipWorkOrder({
    ...g.options,
    execCmd: async (cmd, args, opts) => {
      const res = await g.execCmd(cmd, args, opts);
      if (cmd === 'sh') g.store.operatorNotes.add(order.id, '推完主干时的补充', undefined, 'thread');
      return res;
    },
  });
  expect(paused).toMatchObject({ ok: false, code: 'work_order_active', merged: true, deployed: false });
  const mergedHead = g.git(g.origin, 'rev-parse', 'main');
  g.git(g.repoRoot, 'fetch', 'origin', 'main');
  g.git(g.repoRoot, 'reset', '--hard', 'origin/main');
  g.git(g.repoRoot, 'revert', '--no-edit', '-m', '1', mergedHead);
  g.git(g.repoRoot, 'push', 'origin', 'main');

  let retryPushes = 0;
  const rejected = await shipWorkOrder({
    ...g.options, workOrder: g.store.getWorkOrder(order.id)!,
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'sh') retryPushes++;
      return g.execCmd(cmd, args, opts);
    },
  });
  expect(rejected).toMatchObject({ ok: false, code: 'no_commits', message: expect.stringContaining('改动已被回退') });
  expect(retryPushes).toBe(0);
  expect(g.store.getWorkOrder(order.id)?.status).toBe('ready_review');
  expect(g.store.listOutbox()).toEqual([]);
});

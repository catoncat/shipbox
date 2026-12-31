import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyExternalCommitResolution } from '../src/external-resolution';
import { boundOrderCustomer, orderCustomerBase, orderCustomerPath, prepareOrderCustomer } from '../src/order-customer';
import { DaemonReconciler } from '../src/reconciler';
import { attachWorkOrderRex } from '../src/work-order-actions';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { resolveDaemonConfigPath, saveDaemonLocalConfig } from '../src/policy';
import { cleanupWorkOrderWorktreeIfSafe } from '../src/worker-result';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { git, initGitRepo, silentLogger as logger, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());
const appId = 'north-shop', product = 'checkout', customer = 'north';
const identity = { appId, id: customer, name: 'North', product };
const read = (file: string) => readFileSync(file, 'utf8');

function fixture() {
  const homeDir = realpathSync(harness.makeTempDir('paired-orders'));
  const repoRoot = join(homeDir, 'product'), workspace = join(homeDir, "client's north");
  initGitRepo(repoRoot);
  initGitRepo(workspace);
  writeFileSync(join(workspace, 'customer.json'), JSON.stringify(identity));
  writeFileSync(join(workspace, 'policy.txt'), 'committed');
  writeFileSync(join(repoRoot, 'product.json'), JSON.stringify({ id: product, shipbox: { requireCustomer: true } }));
  writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ scripts: { 'agent:find': 'bun lookup.ts' } }));
  writeFileSync(join(repoRoot, 'lookup.ts'), `
    const args = process.argv.slice(2);
    const workspace = args[args.indexOf('--workspace') + 1];
    const identity = await Bun.file(workspace + '/customer.json').json();
    const title = await Bun.file(workspace + '/policy.txt').text();
    console.log(JSON.stringify({ metadata: { root: process.cwd() }, customer: {
      ...identity, title: identity.name, workspace, cases: [{ title, line: 1, evidence: [] }]
    }}));
  `);
  for (const root of [repoRoot, workspace]) {
    git(root, 'add', '-A');
    git(root, 'commit', '-m', 'project files');
  }
  saveDaemonLocalConfig({
    repoPaths: { [appId]: repoRoot }, agentFind: { [appId]: { workspace, product, customer } },
  }, resolveDaemonConfigPath(homeDir));
  writeFileSync(join(workspace, 'policy.txt'), 'unpublished policy');
  return { homeDir, repoRoot, workspace };
}

test('the worker looks up and commits a customer-only change in its own checkout, retaining both until merged', async () => {
  using store = new TestStore();
  const { homeDir, repoRoot, workspace } = fixture();
  const opts = { homeDir, repoRoot, logger, store, runner: 'command' as const };
  const manager = new AcpWorkerManager(opts);
  const id = 'order-1', promptFile = join(homeDir, 'prompt.txt');
  const paired = orderCustomerPath(homeDir, appId, id);
  const worktreePath = resolveWorktreePath(homeDir, appId, id);
  try {
    const { workOrder } = await manager.runWorkOrder(store.seed(id, 'queued', { appId }), {
      ...opts, allowAutoShip: true,
      runnerCommand: `cat > '${promptFile}' &&
        test "$SHIPBOX_APP_ID" = '${appId}' && cd "$SHIPBOX_CUSTOMER_WORKSPACE" &&
        echo "for this store" > policy.txt && git commit -qam policy &&
        echo '{"sessionId":"worker","text":"Updated policy"}'`,
    });
    const prompt = read(promptFile);
    expect(prompt).not.toContain('unpublished policy');
    expect(prompt).not.toContain(workspace);
    expect(prompt).toContain(paired);
    expect(prompt).toContain('"title":"committed"');
    expect(workOrder).toMatchObject({ status: 'ready_review', worktreePath, workerError: null });
    expect(read(join(workspace, 'policy.txt'))).toBe('unpublished policy');
    expect(read(join(paired, 'policy.txt')).trim()).toBe('for this store');
    expect(git(paired, 'branch', '--show-current')).toBe(sanitizeWorktreeBranch(id));
    expect((await cleanupWorkOrderWorktreeIfSafe(workOrder, opts)).cleanup?.reason).toBe('kept_unmerged');
    git(workspace, 'restore', 'policy.txt');
    git(workspace, 'merge', '--ff-only', sanitizeWorktreeBranch(id));
    expect((await cleanupWorkOrderWorktreeIfSafe(workOrder, opts)).cleanup?.cleaned).toBe(true);
    expect([existsSync(worktreePath), existsSync(paired)]).toEqual([false, false]);
    expect(git(workspace, 'branch', '--list', sanitizeWorktreeBranch(id))).toBe('');
  } finally {
    await manager.dispose();
  }
}, 15000);

test('parallel orders pin their own origin base, resume pending edits and reject a foreign branch, app or repository', async () => {
  const { homeDir, repoRoot, workspace } = fixture();
  const origin = join(homeDir, 'remote.git');
  const original = git(workspace, 'rev-parse', 'HEAD');
  git(homeDir, 'clone', '--bare', workspace, origin);
  git(workspace, 'remote', 'add', 'origin', origin);
  git(workspace, 'commit', '-am', 'local only');
  const prepare = (id: string) => prepareOrderCustomer(homeDir, appId, id, repoRoot);
  const [a, b] = await Promise.all([prepare('a'), prepare('b')]);
  const first = a!.workspace, second = b!.workspace;
  expect(first).not.toBe(second);
  expect(orderCustomerBase(homeDir, appId, 'a')).toBe(original);
  expect(git(first, 'rev-parse', 'HEAD')).toBe(original);
  writeFileSync(join(first, 'policy.txt'), 'saved for a');
  git(first, 'commit', '-am', 'changes for a');
  writeFileSync(join(first, 'draft.txt'), 'unsaved');
  git(workspace, 'push', 'origin', 'main');
  expect((await prepare('a'))?.workspace).toBe(first);
  expect(orderCustomerBase(homeDir, appId, 'a')).toBe(original);
  expect(read(join(first, 'draft.txt'))).toBe('unsaved');
  expect(read(join(first, 'policy.txt'))).toBe('saved for a');
  expect(read(join(second, 'policy.txt'))).toBe('committed');
  const check = () => boundOrderCustomer(homeDir, appId, 'b', repoRoot);
  git(second, 'switch', '--detach');
  expect(check).toThrow('客户工作树');
  git(second, 'switch', sanitizeWorktreeBranch('b'));
  writeFileSync(join(second, 'customer.json'), JSON.stringify({ ...identity, appId: 'south' }));
  await expect(prepare('b')).rejects.toThrow('客户仓');
  git(second, 'restore', 'customer.json');
  const other = join(homeDir, 'other');
  git(homeDir, 'clone', workspace, other);
  saveDaemonLocalConfig({
    repoPaths: { [appId]: repoRoot }, agentFind: { [appId]: { workspace: other, product, customer } },
  }, resolveDaemonConfigPath(homeDir));
  expect(check).toThrow('客户工作树');
}, 15000);

test('a takeover starts in the order pair and merging product code alone does not settle the customer order', async () => {
  using store = new TestStore();
  const { homeDir, repoRoot, workspace } = fixture();
  const id = 'takeover';
  const worktreePath = resolveWorktreePath(homeDir, appId, id);
  const paired = orderCustomerPath(homeDir, appId, id);
  store.seed(id, 'needs_human', { appId, workerRunner: 'codex' });
  const result = await attachWorkOrderRex({ workOrderId: id, store, logger, homeDir, handoffHost: null });
  const command = read(result.terminal!.command.slice(4, -1));
  expect(command).toContain(worktreePath);
  expect(command).toContain('--add-dir');
  expect(command).toContain('SHIPBOX_CUSTOMER_WORKSPACE=' + paired);
  expect(command).not.toContain(workspace);
  const current = store.getWorkOrder(id)!;
  expect(current.worktreePath).toBe(worktreePath);
  writeFileSync(join(worktreePath, 'index.ts'), 'product edit');
  git(worktreePath, 'commit', '-am', 'product edit');
  git(repoRoot, 'merge', '--no-ff', '-m', 'merge product only', sanitizeWorktreeBranch(id));
  const resolvedCommit = git(worktreePath, 'rev-parse', 'HEAD');
  const reconciler = new DaemonReconciler({
    homeDir, store, inbox: null, handoffHost: null, rexGraceMs: 0, resolveRepoRoot: () => repoRoot,
  });
  expect(await reconciler.reconcileRexWorkOrders()).toBe(0);
  expect(store.getWorkOrder(id)?.status).toBe('in_progress');
  expect(await verifyExternalCommitResolution({ homeDir, appId, repoRoot, resolvedCommit, fallback: 'manual_closed' }))
    .toEqual({ resolutionKind: 'manual_closed', observedSha: null, commitSha: null });
  expect((await cleanupWorkOrderWorktreeIfSafe(current, { homeDir, store, repoRoot, handoffHost: null })).cleanup?.reason).toBe('kept_in_use');
  expect(existsSync(paired)).toBe(true);
}, 15000);

test('a no_code reply cannot discard a customer commit, and cleanup preserves pending files', async () => {
  using store = new TestStore();
  const { homeDir, repoRoot } = fixture();
  const opts = { homeDir, repoRoot, logger, store, runner: 'command' as const };
  const manager = new AcpWorkerManager(opts);
  const id = 'unexpected-edit';
  const text = ['\x60\x60\x60shipbox-worker', JSON.stringify({ version: 1, action: 'no_code', userSummary: 'No change.' }), '\x60\x60\x60'].join('\n');
  try {
    const { workOrder } = await manager.runWorkOrder(store.seed(id, 'queued', { appId }), {
      ...opts, runnerCommand: `cat >/dev/null && cd "$SHIPBOX_CUSTOMER_WORKSPACE" &&
        echo changed > policy.txt && git commit -qam edit &&
        echo draft > notes.txt && printf '%s\\n' '${JSON.stringify({ text })}'`,
    });
    expect(workOrder.status).toBe('needs_human');
    expect(workOrder.workerError).toContain('声明无需提交');
    expect((await cleanupWorkOrderWorktreeIfSafe(workOrder, opts)).cleanup?.reason).toBe('kept_dirty');
    const paired = orderCustomerPath(homeDir, appId, id);
    expect(read(join(paired, 'notes.txt')).trim()).toBe('draft');
    expect(read(join(paired, 'policy.txt')).trim()).toBe('changed');
    expect(existsSync(workOrder.worktreePath!)).toBe(true);
  } finally {
    await manager.dispose();
  }
}, 15000);

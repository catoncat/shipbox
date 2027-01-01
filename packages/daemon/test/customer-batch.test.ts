import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shipBatchAction } from '../src/work-order-actions';
import type { CustomerRelease } from '../src/deployment-receipt';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { prepareOrderCustomer } from '../src/order-customer';
import { loadDaemonLocalConfig, resolveDaemonConfigPath, saveDaemonLocalConfig } from '../src/policy';
import { isRepoShipLockHeld } from '../src/ship-isolated';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { controlApi, git, initGitRepo, silentLogger, TestStore } from './worker-fixture';

const h = createTestHarness();
afterEach(() => h.cleanupAll());

const appId = 'shop-one', product = 'hub', customerId = 'one';
const head = (repo: string) => git(repo, 'rev-parse', 'HEAD');
const runtime = (repo: string, sha: string) => createHash('sha256').update(git(repo, 'ls-tree', '-r', sha)).digest('hex');
function edit(repo: string, file: string, text: string) {
  writeFileSync(join(repo, file), text);
  git(repo, 'add', file);
  git(repo, 'commit', '-m', 'edit ' + file);
  return head(repo);
}

function fixture(store: TestStore) {
  const homeDir = realpathSync(h.makeTempDir('batch'));
  const repoRoot = join(homeDir, 'product'), workspace = join(homeDir, 'customer');
  const config = resolveDaemonConfigPath(homeDir), probe = join(homeDir, 'probe');
  const dispatch = { shipCommand: 'bun run customer:adopt', deploymentCheckCommand: probe, verifyCommand: 'verify-both' };
  saveDaemonLocalConfig({
    repoPaths: { [appId]: repoRoot }, agentFind: { [appId]: { workspace, product, customer: customerId } },
    perApp: { [appId]: { dispatch } },
  }, config);
  initGitRepo(repoRoot);
  initGitRepo(workspace);
  edit(repoRoot, 'product.json', JSON.stringify({ id: product, shipbox: { requireCustomer: true } }));
  const revision = edit(repoRoot, 'package.json', JSON.stringify({ scripts: {
    'customer:adopt': 'bun adopt', 'customer:check': 'bun check',
  } }));
  const customerRevision = edit(workspace, 'customer.json', JSON.stringify({ appId, id: customerId, name: 'One', product }));
  for (const repo of [repoRoot, workspace]) {
    git(repo, 'clone', '--bare', '.', repo + '.git');
    git(repo, 'remote', 'add', 'origin', repo + '.git');
  }
  async function order(id: string, shared?: string, local?: string) {
    const worktreePath = resolveWorktreePath(homeDir, appId, id);
    await ensureWorktree(repoRoot, worktreePath, sanitizeWorktreeBranch(id), defaultExecCmd);
    const pair = await prepareOrderCustomer(homeDir, appId, id, repoRoot);
    const directory = pair!.workspace;
    const sha = shared ? edit(worktreePath, shared, id) : head(worktreePath);
    const source = local ? edit(directory, local, id) : head(directory);
    store.seed(id, 'ready_review', { appId, worktreePath, summaryCommitSha: sha });
    return { id, worktreePath, directory, sha, source };
  }

  const original: CustomerRelease = {
    appId, product, customerId, revision, customerRevision, runtimeRevision: runtime(workspace, customerRevision),
    releaseId: '1'.repeat(64), previousReleaseId: null,
  };
  const state = { live: original, busy: false, loseResponse: false, failVerification: false, noteDuringVerification: '', adoptions: 0, driverRevision: '' };
  const verified: string[][] = [];
  const ok = (data: unknown) => ({ exitCode: 0, stdout: JSON.stringify(data), stderr: '' });
  const failed = { exitCode: 1, stdout: '', stderr: 'offline' };
  // Git really merges and advances two local bare remotes. No command reaches a live instance.
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === 'git') return defaultExecCmd(cmd, args, opts);
    if (cmd === probe) return state.loseResponse && state.adoptions ? failed : ok(state.live);
    if (cmd === 'sh' && args[1] === dispatch.verifyCommand) {
      expect(opts?.env?.SHIPBOX_APP_ID).toBe(appId);
      verified.push([head(opts!.cwd!), head(opts!.env!.SHIPBOX_CUSTOMER_WORKSPACE!)]);
      if (state.noteDuringVerification) store.operatorNotes.add(state.noteDuringVerification, '请先核对门店范围');
      return state.failVerification ? failed : ok(true);
    }
    const arg = (name: string) => args[args.indexOf(name) + 1];
    const cwd = arg('--workspace'), sha = arg('--customer-revision');
    if (cmd === 'bun' && args.includes('customer:check')) {
      return ok({ appId, product, id: customerId, customerRevision: sha, runtimeRevision: runtime(cwd, sha) });
    }
    if (cmd === 'bun' && args.includes('customer:adopt')) {
      state.adoptions++;
      state.driverRevision = head(opts!.cwd!);
      expect(isRepoShipLockHeld(repoRoot, homeDir)).toBe(true);
      expect(arg('--app')).toBe(appId);
      const next = arg('--product-revision');
      expect(arg('--runtime-revision')).toBe(runtime(cwd, sha));
      if (next !== state.live.revision) git(opts!.cwd!, 'push', 'origin', next + ':refs/heads/main');
      git(cwd, 'push', 'origin', sha + ':refs/heads/main');
      if (state.busy) return {
        exitCode: 78, stdout: '', stderr: 'SHIPBOX_ACTIVATION_BUSY\nSHIPBOX_ACTIVATION_NOT_STARTED\n',
      };
      state.live = {
        ...original, revision: next, customerRevision: sha, runtimeRevision: runtime(cwd, sha),
        previousReleaseId: state.live.releaseId, releaseId: String(state.adoptions + 1).repeat(64),
      };
      return state.loseResponse ? failed : ok(state.live);
    }
    throw new Error('Unexpected command ' + cmd);
  };
  const serve = (store: TestStore) => controlApi(store, {
    homeDir, loadConfig: () => loadDaemonLocalConfig(config),
    resolveRepoRoot: () => repoRoot, resolveDeploymentCheck: () => probe,
    onShipBatch: ids => shipBatchAction({ store, homeDir, execCmd, logger: silentLogger }, ids),
  });
  const api = serve(store);
  const batch = (...ids: string[]) => api.post('work-orders/ship-batch', { ids });
  return { api, state, batch, order, serve, verified, repoRoot, workspace, original, [Symbol.dispose]: () => api.close() };
}

test('one checked pair releases the selected orders, including product work already on main but not live here', async () => {
  using store = new TestStore();
  using f = fixture(store);
  const shared = await f.order('sales', 'sales.ts');
  const local = await f.order('report', undefined, 'report.ts');
  const untouched = await f.order('unselected', 'another.ts', 'other.ts');
  git(f.repoRoot, 'merge', '--ff-only', shared.sha);
  git(f.repoRoot, 'push', 'origin', 'main');
  expect(head(f.repoRoot + '.git')).not.toBe(f.state.live.revision);
  const ids = [shared.id, local.id];
  const clicks = await Promise.all([f.batch(...ids), f.batch(...ids)]);
  const res = clicks.find(r => r.status === 200);
  expect(res, JSON.stringify(clicks)).toBeDefined();
  for (const click of clicks) expect([200, 409]).toContain(click.status);
  const { live } = f.state;
  expect(res!.data).toMatchObject({ ok: true, ids, deployed: true, releaseId: live.releaseId });
  expect(f.verified).toEqual([[live.revision, live.customerRevision]]);
  expect(git(f.repoRoot + '.git', 'show', live.revision + ':sales.ts')).toBe(shared.id);
  expect(git(f.workspace + '.git', 'show', live.customerRevision + ':report.ts')).toBe(local.id);
  const batches = ids.map(id => {
    expect(store.getWorkOrder(id)).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
    const receipt = JSON.parse(store.deliveries.list(id).at(-1)!.receipt!);
    expect(receipt.releaseId).toBe(live.releaseId);
    expect(receipt.batch.orders).toEqual([shared, local].map(o => ({ id: o.id, product: o.sha, customer: o.source })));
    return receipt.batch.id;
  });
  expect(new Set(batches).size).toBe(1);
  expect(store.getWorkOrder(untouched.id)?.status).toBe('ready_review');
  expect(head(untouched.worktreePath)).toBe(untouched.sha);
  expect(head(untouched.directory)).toBe(untouched.source);
  await f.batch(...ids);
  expect(f.state.adoptions).toBe(1);
  expect(f.verified).toHaveLength(1);
  expect(store.listOutbox()).toEqual([]);
}, 30000);

test('a restarted control API reconciles a lost batch response from disk without deploying again', async () => {
  using store = new TestStore(join(h.makeTempDir('batch-db'), 'orders.db'));
  using f = fixture(store);
  const first = await f.order('east', 'east.ts', 'local-east.ts');
  const second = await f.order('west', 'west.ts', 'local-west.ts');
  const ids = [first.id, second.id];
  f.state.loseResponse = true;
  const lost = await f.batch(...ids);
  expect(lost.status, JSON.stringify(lost.data)).toBe(409);
  expect(f.state.adoptions).toBe(1);
  for (const { id, worktreePath, directory, sha, source } of [first, second]) {
    expect(store.getWorkOrder(id)?.status).toBe('ready_review');
    expect(head(worktreePath)).toBe(sha);
    expect(head(directory)).toBe(source);
  }
  const { revision, customerRevision } = f.state.live;
  for (const item of [first, second]) {
    expect(git(f.repoRoot + '.git', 'merge-base', item.sha, revision)).toBe(item.sha);
    expect(git(f.workspace + '.git', 'merge-base', item.source, customerRevision)).toBe(item.source);
  }
  f.state.loseResponse = false;
  using restored = new TestStore(store.dbPath);
  using restarted = f.serve(restored);
  const retried = await restarted.post('work-orders/ship-batch', { ids: [...ids].reverse() });
  expect(retried.status, JSON.stringify(retried.data)).toBe(200);
  expect(f.state.adoptions).toBe(1);
  expect(f.verified).toEqual([[revision, customerRevision]]);
  for (const id of ids) expect(store.getWorkOrder(id)).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
}, 30000);

test('orders already present in the observed customer release close without deploying it again', async () => {
  using store = new TestStore();
  using f = fixture(store);
  const a = await f.order('sales', 'sales.ts', 'local-sales.ts');
  const b = await f.order('reports', 'reports.ts', 'local-reports.ts');
  for (const repo of [f.repoRoot, f.workspace]) {
    for (const id of [a.id, b.id]) git(repo, 'merge', '--no-ff', '-m', 'already shipped ' + id, sanitizeWorktreeBranch(id));
    git(repo, 'push', 'origin', 'main');
  }
  f.state.live = {
    ...f.original, revision: head(f.repoRoot), customerRevision: head(f.workspace),
    runtimeRevision: runtime(f.workspace, head(f.workspace)), releaseId: 'f'.repeat(64), previousReleaseId: f.original.releaseId,
  };
  const res = await f.batch(a.id, b.id);
  expect(res.status, JSON.stringify(res.data)).toBe(200);
  expect(res.data).toMatchObject({ ok: true, releaseId: f.state.live.releaseId });
  expect(f.state.adoptions).toBe(0);
  for (const id of [a.id, b.id]) expect(store.getWorkOrder(id)).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
}, 30000);

test('an instruction arriving during the combined check stops both orders before either remote advances', async () => {
  using store = new TestStore();
  using f = fixture(store);
  const a = await f.order('first', 'sales.ts');
  const b = await f.order('second', 'reports.ts', 'local.ts');
  f.state.noteDuringVerification = b.id;
  const res = await f.batch(a.id, b.id);
  expect(res.status, JSON.stringify(res.data)).toBe(409);
  expect(f.verified).toHaveLength(1);
  expect(store.operatorNotes.pending(b.id)).toMatchObject([{ body: '请先核对门店范围' }]);
  expect(f.state.adoptions).toBe(0);
  expect(head(f.repoRoot + '.git')).toBe(f.original.revision);
  expect(head(f.workspace + '.git')).toBe(f.original.customerRevision);
  for (const item of [a, b]) {
    expect(store.getWorkOrder(item.id)).toMatchObject({ status: 'ready_review', activeRunId: null });
    expect(head(item.worktreePath)).toBe(item.sha);
    expect(head(item.directory)).toBe(item.source);
  }
}, 30000);

test('a foreign order, dirty checkout, verification error or conflict never publishes a partial batch', async () => {
  using store = new TestStore();
  using f = fixture(store);
  const a = await f.order('first', 'index.ts', 'local.ts');
  const b = await f.order('second', 'index.ts', 'other.ts');
  const c = await f.order('third', 'separate.ts', 'customer.ts');
  store.seed('foreign', 'ready_review', { appId: 'other-app' });
  expect((await f.batch(a.id, 'foreign')).status).toBe(409);
  expect((await f.batch(a.id, b.id)).status).toBe(409);
  f.state.failVerification = true;
  const blocked = await f.batch(a.id, c.id);
  expect(blocked.status, JSON.stringify(blocked.data)).toBe(409);
  expect(f.verified).toHaveLength(1);
  f.state.failVerification = false;
  const file = join(c.directory, 'draft.txt');
  writeFileSync(file, 'keep me');
  expect((await f.batch(a.id, c.id)).status).toBe(409);
  expect(readFileSync(file, 'utf8')).toBe('keep me');
  expect(f.state.adoptions).toBe(0);
  expect(head(f.repoRoot + '.git')).toBe(f.original.revision);
  expect(head(f.workspace + '.git')).toBe(f.original.customerRevision);
  for (const item of [a, b, c]) {
    expect(store.getWorkOrder(item.id)).toMatchObject({ status: 'ready_review', activeRunId: null });
    expect(head(item.worktreePath)).toBe(item.sha);
    expect(head(item.directory)).toBe(item.source);
  }
}, 30000);

test('customer-only orders verify the installed product even if another project advanced product main first', async () => {
  using store = new TestStore();
  using f = fixture(store);
  const another = edit(f.repoRoot, 'unrelated.ts', 'other');
  git(f.repoRoot, 'push', 'origin', 'main');
  const a = await f.order('sales', undefined, 'sales.ts');
  const b = await f.order('report', undefined, 'report.ts');
  const res = await f.batch(a.id, b.id);
  expect(res.status, JSON.stringify(res.data)).toBe(200);
  expect(f.state.adoptions).toBe(1);
  expect(f.verified).toEqual([[f.original.revision, f.state.live.customerRevision]]);
  expect(f.state.live.revision).toBe(f.original.revision);
  expect(head(f.repoRoot + '.git')).toBe(another);
  expect(f.state.driverRevision).toBe(another);
}, 30000);

test('a busy batch can be selected again and verified against the new main before adoption', async () => {
  using store = new TestStore();
  using f = fixture(store);
  const a = await f.order('busy-sales', 'sales.ts');
  const b = await f.order('busy-report', undefined, 'report.ts');
  f.state.busy = true;
  const busy = await f.batch(a.id, b.id);
  expect(busy.status, JSON.stringify(busy.data)).toBe(409);
  expect(f.state.live).toEqual(f.original);
  const pushed = [head(f.repoRoot + '.git'), head(f.workspace + '.git')];
  expect(f.verified).toEqual([pushed]);
  expect(pushed[0]).not.toBe(f.original.revision);
  expect(pushed[1]).not.toBe(f.original.customerRevision);
  for (const { id } of [a, b]) {
    expect(store.getWorkOrder(id)?.status).toBe('ready_review');
    expect(JSON.parse(store.deliveries.list(id).at(-1)!.receipt!)).toMatchObject({ busyBeforeSwitch: true, batch: { orders: [{ id: a.id }, { id: b.id }] } });
    expect((await f.api.get('work-orders/' + id)).data.workOrder).toMatchObject({ issue: { code: 'deploy_busy', deliveryAction: 'batch' } });
  }
  // A second agent lands a non-overlapping product change while this customer is busy.
  git(f.repoRoot, 'merge', '--ff-only', pushed[0]!);
  const advanced = edit(f.repoRoot, 'other.ts', 'parallel');
  git(f.repoRoot, 'push', 'origin', 'main');
  f.state.busy = false;
  const retry = await f.batch(b.id, a.id);
  expect(retry.status, JSON.stringify(retry.data)).toBe(200);
  expect(f.verified).toEqual([pushed, [advanced, pushed[1]]]);
  expect(f.state.adoptions).toBe(2);
  expect(f.state.live).toMatchObject({ revision: advanced, customerRevision: pushed[1], previousReleaseId: f.original.releaseId });
  for (const { id } of [a, b]) expect(store.getWorkOrder(id)?.status).toBe('shipped');
}, 30000);

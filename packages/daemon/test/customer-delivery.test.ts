import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { appendFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createTestHarness } from './helpers';
import { initGitRepo, git, TestStore } from './worker-fixture';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { prepareOrderCustomer } from '../src/order-customer';
import { resolveDaemonConfigPath, saveDaemonLocalConfig } from '../src/policy';
import { shipWorkOrder } from '../src/ship';
import { undoWorkOrder } from '../src/undo';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import type { CustomerRelease } from '../src/deployment-receipt';

const h = createTestHarness();
afterEach(() => h.cleanupAll());

test('release only the approved pair, keep the deployed product for settings and reconcile lost responses', async () => {
  const homeDir = realpathSync(h.makeTempDir('paired'));
  const appId = 'shop-one', product = 'hub', customerId = 'one';
  const workspace = join(homeDir, 'customer'), repoRoot = join(homeDir, 'product');
  const probe = join(homeDir, 'probe');
  const dispatch = { shipCommand: 'bun run customer:adopt', deploymentCheckCommand: probe };
  saveDaemonLocalConfig({
    repoPaths: { [appId]: repoRoot }, agentFind: { [appId]: { product, customer: customerId, workspace } },
    perApp: { [appId]: { dispatch } },
  }, resolveDaemonConfigPath(homeDir));
  function commit(dir: string, file: string, line: string) {
    appendFileSync(join(dir, file), line);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'local edit');
    return git(dir, 'rev-parse', 'HEAD');
  }
  initGitRepo(repoRoot);
  initGitRepo(workspace);
  writeFileSync(join(repoRoot, 'product.json'), JSON.stringify({ id: product, shipbox: { requireCustomer: true } }));
  const revision = commit(repoRoot, 'package.json', JSON.stringify({ scripts: {
    'customer:adopt': 'bun adopt', 'customer:check': 'bun check', 'customer:rollback': 'bun rollback',
  } }));
  const customerRevision = commit(workspace, 'customer.json', JSON.stringify({ appId, id: customerId, name: 'One', product }));
  const original: CustomerRelease = {
    appId, customerId, product, revision, customerRevision, runtimeRevision: 'a'.repeat(64),
    releaseId: '1'.repeat(64), previousReleaseId: null,
  };
  let live = original, releases = 0, undos = 0;
  const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });
  const lost = () => ({ exitCode: 1, stdout: '', stderr: 'connection lost' });
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === probe) return ok(live);
    if (cmd !== 'bun') return defaultExecCmd(cmd, args, opts);
    const arg = (key: string) => args[args.indexOf(key) + 1];
    if (args.includes('customer:check')) {
      const sha = arg('--customer-revision');
      const changed = git(arg('--workspace'), 'diff', '--name-only', customerRevision, sha, '--', 'customer.json');
      return ok({ appId, id: customerId, product, customerRevision: sha, runtimeRevision: (changed ? 'b' : 'a').repeat(64) });
    }
    if (args.includes('customer:adopt')) {
      releases++;
      live = { ...original, revision: arg('--product-revision'), customerRevision: arg('--customer-revision'),
        runtimeRevision: arg('--runtime-revision'), releaseId: '2'.repeat(64), previousReleaseId: original.releaseId };
      return lost();
    }
    if (args.includes('customer:rollback')) {
      expect(arg('--expected-release')).toBe(live.releaseId);
      undos++;
      live = original;
      return lost();
    }
    return defaultExecCmd(cmd, args, opts);
  };

  using store = new TestStore();
  const options = { homeDir, repoRoot, execCmd, store, ...dispatch };
  async function prepare(id: string) {
    const worktreePath = resolveWorktreePath(homeDir, appId, id);
    await ensureWorktree(repoRoot, worktreePath, sanitizeWorktreeBranch(id), execCmd);
    const paired = await prepareOrderCustomer(homeDir, appId, id, repoRoot);
    const workOrder = store.seed(id, 'ready_review', { appId, worktreePath });
    return { workOrder, directory: paired!.workspace, worktreePath };
  }
  const research = await prepare('research');
  commit(research.directory, 'notes.md', 'new evidence');
  const records = await shipWorkOrder({ ...options, workOrder: research.workOrder });
  expect(records.workOrder.resolutionKind).toBe('answered_no_code');
  expect(records.deployed).toBe(false);
  expect(releases).toBe(0);
  const main = commit(repoRoot, 'index.ts', '// unrelated product change');
  const settings = await prepare('settings');
  const stale = await prepare('earlier');
  commit(stale.worktreePath, 'index.ts', '// future fix');
  const next = commit(settings.directory, 'customer.json', '\n');
  const first = await shipWorkOrder({ ...options, workOrder: settings.workOrder });
  expect(first.code).toBe('deployment_unknown');
  expect(live.revision).toBe(revision);
  const retry = await shipWorkOrder({ ...options, workOrder: first.workOrder });
  expect(retry.code, retry.message).toBe('shipped');
  expect(releases).toBe(1);
  expect((await shipWorkOrder({ ...options, workOrder: stale.workOrder })).code).toBe('merge_conflict');
  expect(releases).toBe(1);
  const rollback = () => undoWorkOrder({ ...options, workOrder: retry.workOrder });
  expect((await rollback()).ok).toBe(false);
  expect((await rollback()).ok).toBe(true);
  expect(undos).toBe(1);
  expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(main);
  expect(git(workspace, 'rev-parse', 'HEAD')).toBe(next);
}, 30000);

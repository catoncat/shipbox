import { afterEach, expect, test } from 'bun:test';
import { dirname, join } from 'node:path';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createTestHarness } from './helpers';
import { initGitRepo, git, inbox, TestStore } from './worker-fixture';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { prepareOrderCustomer } from '../src/order-customer';
import type { InboxStatusUpdateInput } from '../src/inbox-client';
import { resolveDaemonConfigPath, saveDaemonLocalConfig } from '../src/policy';
import { shipWorkOrder } from '../src/ship';
import { undoWorkOrder } from '../src/undo';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import type { CustomerRelease } from '../src/deployment-receipt';

const h = createTestHarness();
afterEach(() => h.cleanupAll());

test('customer modules and settings keep the live product, skip unchanged inputs and reconcile lost responses', async () => {
  const homeDir = realpathSync(h.makeTempDir('paired'));
  const appId = 'shop-one', product = 'hub', customerId = 'one';
  const workspace = join(homeDir, 'customer'), repoRoot = join(homeDir, 'product');
  const probe = join(homeDir, 'probe');
  const dispatch = { shipCommand: 'bun run customer:adopt', deploymentCheckCommand: probe };
  saveDaemonLocalConfig({
    repoPaths: { [appId]: repoRoot }, agentFind: { [appId]: { product, customer: customerId, workspace } },
    perApp: { [appId]: { dispatch } },
  }, resolveDaemonConfigPath(homeDir));
  function commit(dir: string, file: string, content: string) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'local edit');
    return git(dir, 'rev-parse', 'HEAD');
  }
  initGitRepo(repoRoot);
  initGitRepo(workspace);
  writeFileSync(join(repoRoot, 'product.json'), JSON.stringify({ id: product, shipbox: { requireCustomer: true } }));
  const revision = commit(repoRoot, 'package.json', JSON.stringify({ scripts: {
    'customer:pages': 'bun pages', 'customer:adopt': 'bun adopt', 'customer:check': 'bun check', 'customer:rollback': 'bun rollback',
  } }));
  const modulePath = 'modules/summary/server.ts';
  commit(workspace, modulePath, 'export default (values: number[]) => values.reduce((a, b) => a + b);');
  const identity = { appId, id: customerId, name: 'One', product };
  const customerRevision = commit(workspace, 'customer.json', JSON.stringify(identity));
  const original: CustomerRelease = {
    appId, customerId, product, revision, customerRevision, runtimeRevision: 'a'.repeat(64),
    releaseId: '1'.repeat(64), previousReleaseId: null,
  };
  let live = original, previous = original, releases = 0, undos = 0;
  const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });
  const lost = () => ({ exitCode: 1, stdout: '', stderr: 'connection lost' });
  let loseScopeProof = true;
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === probe) return ok(live);
    if (cmd !== 'bun') return defaultExecCmd(cmd, args, opts);
    const arg = (key: string) => args[args.indexOf(key) + 1];
    if (args.includes('customer:check')) {
      const sha = arg('--customer-revision');
      const changed = git(arg('--workspace'), 'diff', '--name-only', customerRevision, sha,
        '--', 'customer.json', modulePath);
      const hash = changed.includes('customer.json') ? 'c' : changed ? 'b' : 'a';
      const extra = git(arg('--workspace'), 'diff', '--name-only', customerRevision, sha, '--', 'page-trials.json');
      return ok({ appId, id: customerId, product, customerRevision: sha, runtimeRevision: hash.repeat(64),
        ...(hash === 'c' || extra ? { pageDecision: (hash === 'c' ? 'd' : 'e').repeat(64), pageTrials: [{ page: 'visits', design: '2', state: 'open',
          audience: 'staff', count: 2, compatible: true, expiresAt: null }] } : {}) });
    }
    if (args.includes('customer:pages')) {
      if (loseScopeProof) { loseScopeProof = false; return lost(); }
      expect(arg('--expected-release')).toBe(live.releaseId);
      return ok({ appId, customerId, product, releaseId: live.releaseId, digest: arg('--page-decision'),
        customerRevision: arg('--customer-revision') });
    }
    if (args.includes('customer:adopt')) {
      expect(arg('--app')).toBe(appId);
      previous = live;
      releases++;
      live = { ...original, revision: arg('--product-revision'), customerRevision: arg('--customer-revision'),
        runtimeRevision: arg('--runtime-revision'), releaseId: String(releases + 1).repeat(64), previousReleaseId: previous.releaseId };
      return releases === 1 ? ok(live) : lost();
    }
    if (args.includes('customer:rollback')) {
      expect(arg('--expected-release')).toBe(live.releaseId);
      undos++;
      live = previous;
      return lost();
    }
    return defaultExecCmd(cmd, args, opts);
  };

  using store = new TestStore();
  const updates = new Map<string, InboxStatusUpdateInput>();
  const options = { homeDir, repoRoot, execCmd, store, ...dispatch,
    inbox: inbox({ updateFeedbackStatus: async (id, patch) => { updates.set(id, patch); return true; } }) };
  async function prepare(id: string) {
    const worktreePath = resolveWorktreePath(homeDir, appId, id);
    await ensureWorktree(repoRoot, worktreePath, sanitizeWorktreeBranch(id), execCmd);
    const paired = await prepareOrderCustomer(homeDir, appId, id, repoRoot);
    const workOrder = store.seed(id, 'ready_review', { appId, worktreePath, primaryThreadId: id, threadIds: [id] });
    return { workOrder, directory: paired!.workspace, worktreePath };
  }
  const research = await prepare('research');
  commit(research.directory, 'notes.md', 'new evidence');
  const records = await shipWorkOrder({ ...options, workOrder: research.workOrder });
  expect(records.workOrder.resolutionKind).toBe('answered_no_code');
  expect(records.deployed).toBe(false);
  expect(releases).toBe(0);
  const main = commit(repoRoot, 'release-notes/unrelated.json', '{}');
  const checks = await prepare('tests');
  const tests = commit(checks.directory, 'modules/summary/server.test.ts', `
    import { test, expect } from 'bun:test';
    import sum from './server';
    test('total', () => expect(sum([2, 3])).toBe(5));
  `);
  const skipped = await shipWorkOrder({ ...options, workOrder: checks.workOrder });
  expect(skipped).toMatchObject({ ok: true, deployed: false, merged: true, deployCommand: null });
  expect(skipped.message).toContain('运行内容未变');
  expect(updates.get('tests')).toMatchObject({ status: 'resolved', releaseNoteId: null, resolvedCommit: null });
  expect(git(workspace, 'rev-parse', 'HEAD')).toBe(tests);
  expect(releases).toBe(0);

  const moduleOrder = await prepare('module');
  const moduleSha = commit(moduleOrder.directory, modulePath,
    'export default (values: number[]) => values.reduce((a, b) => a + b, 0);');
  const preview = await shipWorkOrder({ ...options, dryRun: true, workOrder: moduleOrder.workOrder });
  expect(preview.message).toContain('保留当前产品版本');
  expect(preview.deployCommand).toBe(dispatch.shipCommand);
  const staleVerification = await shipWorkOrder({ ...options, verifyOnly: true, workOrder: moduleOrder.workOrder });
  expect(staleVerification.code).toBe('deployment_unknown');
  expect(releases).toBe(0);
  const moduleResult = await shipWorkOrder({ ...options, workOrder: moduleOrder.workOrder });
  expect(moduleResult.workOrder.resolutionKind).toBe('deployed');
  expect(updates.get('module')?.releaseNoteId).toBeNull();
  expect(updates.get('module')?.resolvedCommit).toBe(moduleSha.slice(0, 8));
  expect(live).toMatchObject({ revision, customerRevision: moduleSha, runtimeRevision: 'b'.repeat(64) });
  expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(main);
  expect(git(workspace, 'rev-parse', 'HEAD')).toBe(moduleSha);
  const only = await prepare('audience');
  commit(only.directory, 'page-trials.json', '[]');
  const scopePreview = await shipWorkOrder({ ...options, workOrder: only.workOrder, dryRun: true });
  expect(scopePreview.message).toContain(revision.slice(0, 8));
  const missing = await shipWorkOrder({ ...options, workOrder: only.workOrder });
  expect(missing.code).toBe('deployment_unknown');
  expect(updates.has('audience')).toBe(false);
  const change = await shipWorkOrder({ ...options, workOrder: missing.workOrder });
  expect(change.message).toContain('未重新部署应用');
  expect(change.deployed).toBe(false);
  expect(releases).toBe(1);
  const settings = await prepare('settings');
  const stale = await prepare('earlier');
  commit(stale.worktreePath, 'index.ts', '// future fix');
  commit(settings.directory, 'release-notes/settings.json', '{}');
  const next = commit(settings.directory, 'customer.json', JSON.stringify({ ...identity, locale: 'en' }));
  const scope = await shipWorkOrder({ ...options, workOrder: settings.workOrder, dryRun: true });
  expect(scope.message).toContain('visits v2 · 指定员工 2 人');
  expect(releases).toBe(1);
  const first = await shipWorkOrder({ ...options, workOrder: settings.workOrder });
  expect(first.code).toBe('deployment_unknown');
  expect(live.revision).toBe(revision);
  const verify = await shipWorkOrder({ ...options, verifyOnly: true, workOrder: first.workOrder });
  expect(verify.code).toBe('deployment_unknown');
  expect(releases).toBe(2);
  const retry = await shipWorkOrder({ ...options, workOrder: first.workOrder });
  expect(retry.code, retry.message).toBe('shipped');
  expect(retry.message).toContain('visits v2 · 指定员工 2 人');
  expect(updates.get('settings')).toMatchObject({ status: 'resolved', releaseNoteId: 'settings', resolvedCommit: next.slice(0, 8) });
  expect(releases).toBe(2);
  expect((await shipWorkOrder({ ...options, workOrder: stale.workOrder })).code).toBe('merge_conflict');
  expect(releases).toBe(2);
  const rollback = () => undoWorkOrder({ ...options, workOrder: retry.workOrder });
  expect((await rollback()).ok).toBe(false);
  expect((await rollback()).ok).toBe(true);
  expect(undos).toBe(1);
  expect(live).toMatchObject({ revision, customerRevision: moduleSha, runtimeRevision: 'b'.repeat(64) });
  expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(main);
  expect(git(workspace, 'rev-parse', 'HEAD')).toBe(next);
}, 30000);

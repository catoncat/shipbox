import { afterEach, expect, test } from 'bun:test';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultExecCmd } from '../src/exec';
import { prepareOrderCustomer } from '../src/order-customer';
import { loadDaemonLocalConfig, resolveDaemonConfigPath, saveDaemonLocalConfig } from '../src/policy';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { controlApi, git, initGitRepo, TestStore } from './worker-fixture';

const h = createTestHarness();
afterEach(() => h.cleanupAll());

test('manual confirmation of a combined release requires the exact live product and both reviewed branches', async () => {
  const homeDir = realpathSync(h.makeTempDir('adopted'));
  const repoRoot = join(homeDir, 'product'), workspace = join(homeDir, 'customer');
  const config = resolveDaemonConfigPath(homeDir), probe = join(homeDir, 'probe');
  const appId = 'shop-one', product = 'hub', customerId = 'one';
  const edit = (repo: string, file: string, body: string) => {
    writeFileSync(join(repo, file), body);
    git(repo, 'add', file);
    git(repo, 'commit', '-m', 'add ' + file);
    return git(repo, 'rev-parse', 'HEAD');
  };
  initGitRepo(repoRoot);
  initGitRepo(workspace);
  const before = edit(repoRoot, 'product.json', JSON.stringify({ id: product, shipbox: { requireCustomer: true } }));
  const prior = edit(workspace, 'customer.json', JSON.stringify({ id: customerId, name: 'One', appId, product }));
  writeFileSync(probe, `#!/bin/sh
    test "$1" = --app && test "$2" = '${appId}' && test "$3" = --workspace && test "$4" = "$HOME/customer" &&
      cat "$HOME/live.json"
  `, { mode: 0o700 });
  saveDaemonLocalConfig({
    repoPaths: { [appId]: repoRoot }, agentFind: { [appId]: { workspace, product, customer: customerId } },
    perApp: { [appId]: { dispatch: { shipCommand: 'bun run customer:adopt', deploymentCheckCommand: probe } } },
  }, config);
  using store = new TestStore();
  using api = controlApi(store, {
    homeDir, loadConfig: () => loadDaemonLocalConfig(config),
    resolveRepoRoot: () => repoRoot, resolveDeploymentCheck: () => probe,
  });
  const ids = ['sales', 'reports', 'edited', 'removed'];
  for (const id of ids) {
    const worktreePath = resolveWorktreePath(homeDir, appId, id);
    await ensureWorktree(repoRoot, worktreePath, sanitizeWorktreeBranch(id), defaultExecCmd);
    const pair = await prepareOrderCustomer(homeDir, appId, id, repoRoot);
    const summaryCommitSha = edit(worktreePath, id + '.ts', 'export const shared = true;');
    edit(pair!.workspace, id + '.ts', 'export const local = true;');
    store.seed(id, 'ready_review', { appId, worktreePath, summaryCommitSha });
  }
  for (const dir of [repoRoot, workspace]) {
    for (const id of ids) git(dir, 'merge', '--no-ff', '-m', 'adopt ' + id, sanitizeWorktreeBranch(id));
  }
  const revision = git(repoRoot, 'rev-parse', 'HEAD'), customerRevision = git(workspace, 'rev-parse', 'HEAD');
  const live = { appId, product, customerId, revision, customerRevision, runtimeRevision: 'a'.repeat(64), releaseId: 'b'.repeat(64) };
  const report = (id: string, resolvedCommit: string) => api.post('work-orders/' + id + '/status', { status: 'shipped', resolvedCommit });
  async function confirm(id: string) {
    writeFileSync(join(homeDir, 'live.json'), JSON.stringify(live));
    const { status, data } = await report(id, revision);
    expect(status, JSON.stringify(data)).toBe(200);
    expect(data.workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'deployed', summaryCommitSha: revision });
    expect(store.deliveries.list(id)).toEqual([]);
    expect(store.runs.list(id)).toEqual([]);
  }
  await confirm('sales');
  expect(store.getWorkOrder('reports')?.status).toBe('ready_review');
  for (const [receipt, commit] of [
    [live, before], [live, revision.slice(0, 8)], [{ ...live, revision: before }, before],
    [{ ...live, customerId: 'other' }, revision], [{ ...live, customerRevision: prior }, revision],
  ] as const) {
    writeFileSync(join(homeDir, 'live.json'), JSON.stringify(receipt));
    expect((await report('reports', commit)).status).toBe(409);
    expect(store.getWorkOrder('reports')?.status).toBe('ready_review');
  }
  await confirm('reports');
  const acceptance = 'Verified the original behavior with the added filter.';
  const close = (id: string, resolutionNote?: string, resolvedCommit = git(repoRoot, 'rev-parse', 'HEAD')) =>
    api.post('work-orders/' + id + '/status', { status: 'shipped', resolvedCommit, resolutionNote });
  const edited = edit(repoRoot, 'edited.ts', 'export const shared = true, date = 1;');
  const observe = () => writeFileSync(join(homeDir, 'live.json'), JSON.stringify({ ...live, revision: git(repoRoot, 'rev-parse', 'HEAD') }));
  observe();
  expect((await close('edited')).status).toBe(409);
  expect((await close('edited', '  ')).status).toBe(409);
  expect((await close('edited', acceptance, edited.slice(0, 8))).status).toBe(409);
  expect((await close('edited', acceptance, revision)).status).toBe(409);
  expect((await close('edited', acceptance)).data.workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
  git(repoRoot, 'revert', '--no-edit', sanitizeWorktreeBranch('removed'));
  observe();
  expect((await close('removed', acceptance)).status).toBe(409);
  edit(repoRoot, 'removed.ts', 'export const unrelated = true;');
  observe();
  expect((await close('removed', acceptance)).status).toBe(409);
  expect(store.getWorkOrder('removed')?.status).toBe('ready_review');
  expect(store.listOutbox()).toEqual([]);
}, 15000);

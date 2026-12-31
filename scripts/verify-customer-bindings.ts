// Local acceptance against committed product and customer repositories. No running daemon or inbox needed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, cpSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createDefaultGlobalConfig } from '../packages/core/src/config';
import { defaultExecCmd } from '../packages/daemon/src/exec';
import { projectScripts } from '../packages/daemon/src/package-manager';
import { resolveDaemonConfigPath, sanitizeDaemonConfigPatch, resolvePolicyForApp, saveDaemonLocalConfig } from '../packages/daemon/src/policy';
import { resolveRepoRootForApp } from '../packages/daemon/src/repo';
import { shipWorkOrder } from '../packages/daemon/src/ship';
import { prepareWorkerPromptContext } from '../packages/daemon/src/worker-prompt';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../packages/daemon/src/worktree';
import { git, inbox, makeFeedback, report, TestStore } from '../packages/daemon/test/worker-fixture';

const { values, positionals } = parseArgs({
  options: { query: { type: 'string' }, route: { type: 'string' } }, allowPositionals: true,
});
const [productDir, ...customers] = positionals.map(dir => realpathSync(dir));
if (!productDir || customers.length < 2 || !values.query || !values.route) {
  throw new Error('bun scripts/verify-customer-bindings.ts --query <text> --route <route> <product> <customer1> <customer2> ...');
}
const query = values.query, route = values.route;
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'shipbox-bindings-')));
const repoRoot = join(scratch, 'product');
const homeDir = join(scratch, 'home');
const config = resolveDaemonConfigPath(homeDir);
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

function disposableClone(source: string, path: string) {
  git(scratch, 'clone', '--quiet', '--local', '--shared', source, path);
  git(path, 'remote', 'remove', 'origin');
  assert.equal(git(path, 'remote'), '');
  assert.equal(git(path, 'rev-parse', 'HEAD'), git(source, 'rev-parse', 'HEAD'));
}

async function verify() {
  using store = new TestStore();
  assert.equal(config, join(homeDir, '.config/shipbox/daemon.json'));
  mkdirSync(homeDir);
  Object.assign(process.env, { HOME: homeDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' });
  disposableClone(productDir, repoRoot);
  const { id: product, shipbox } = read(join(repoRoot, 'product.json'));
  assert.equal(shipbox?.requireCustomer, true);
  // A checkout under test can use installed modules, never a developer's .env or local config.
  for (const rel of globSync(['node_modules', '*/node_modules'], { cwd: productDir })) {
    cpSync(join(productDir, rel), join(repoRoot, rel), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  }
  const apps = customers.map((source, i) => {
    const workspace = join(scratch, 'customer ' + i);
    disposableClone(source, workspace);
    const identity = read(join(workspace, 'customer.json'));
    assert.equal(identity.product, product);
    return { appId: String(identity.appId), name: String(identity.name), workspace, customer: String(identity.id), product };
  });
  assert.equal(new Set(apps.map(a => a.appId)).size, apps.length);
  assert.equal(new Set(apps.map(a => a.customer)).size, apps.length);
  const repoPaths = Object.fromEntries(apps.map(a => [a.appId, repoRoot]));
  const agentFind = Object.fromEntries(apps.map(({ appId, workspace, customer }) => [appId, { workspace, customer, product }]));
  const generated = Boolean(projectScripts(repoRoot).script('customer:dispatch'));
  const cfg = generated ? sanitizeDaemonConfigPatch(JSON.parse(execFileSync('bun', [
    '--no-env-file', 'run', '--silent', 'customer:dispatch', ...apps.flatMap(a => ['--app', a.appId, '--workspace', a.workspace]),
  ], { cwd: repoRoot, encoding: 'utf8' }))) : { repoPaths, agentFind };
  assert.deepEqual(cfg.repoPaths, repoPaths);
  assert.deepEqual(cfg.agentFind, agentFind);
  const orders = [];
  for (const [i, current] of apps.entries()) {
    const { appId, workspace, customer, name } = current;
    const next = apps[(i + 1) % apps.length];
    const id = 'wo_' + appId, thread = 'fb_' + appId;
    saveDaemonLocalConfig(cfg, config);
    assert.equal(resolvePolicyForApp(cfg, appId).dispatch.allowAutoShip, false);
    const root = resolveRepoRootForApp(appId, { daemonConfig: cfg, globalConfig: createDefaultGlobalConfig(), homeDir });
    assert.equal(root, repoRoot);
    const worktreePath = resolveWorktreePath(homeDir, appId, id), branchName = sanitizeWorktreeBranch(id);
    const prepared = await ensureWorktree(repoRoot, worktreePath, branchName, defaultExecCmd);
    assert.ok(prepared.created && !prepared.installError, prepared.installError ?? 'checkout failed');
    assert.ok(!existsSync(join(worktreePath, '.env')));
    const wo = store.seed(id, 'ready_review', { appId, title: query, primaryThreadId: thread, threadIds: [thread], worktreePath });
    const prompt = (reportedApp = appId) => prepareWorkerPromptContext({
      wo, repoRoot, homeDir, worktreePath, branchName, allowAutoShip: false, catalog: [], store,
      inbox: inbox({ getFeedback: async key => makeFeedback(key, {
        appId: reportedApp, route, title: query, pageTitle: '', message: query, messagePreview: query,
        messages: [report('note', query)], diagnostics: { consoleErrors: [], failedRequests: [] },
      }) }),
    });
    const { promptText, feedbackRoute } = await prompt();
    const hint = JSON.parse(promptText.split('\n').find(l => l.startsWith('{') && l.includes('"customerId"'))!);
    assert.equal(hint.workspace, workspace);
    assert.equal(hint.customer, name);
    assert.equal(hint.customerId, customer);
    assert.equal(hint.appId, appId);
    assert.equal(hint.product, product);
    for (const other of apps.filter(a => a !== current)) assert.ok(!promptText.includes(other.workspace));
    assert.ok(hint.code?.length && hint.tests?.length && hint.cases?.length, 'choose a query with known product and customer evidence');
    for (const loc of [...hint.code, ...hint.tests]) {
      const [file, line] = loc.split(':');
      assert.ok(+line > 0 && +line <= readFileSync(join(worktreePath, file), 'utf8').split('\n').length);
    }
    const sources: string[] = hint.cases.flatMap((c: { sources: string[] }) => c.sources);
    assert.ok(sources.length && sources.every(source => realpathSync(join(workspace, source)).startsWith(workspace + '/')));
    git(worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'isolated candidate', '--allow-empty');
    const preview = () => shipWorkOrder({ homeDir, store, workOrder: wo, repoRoot, shipCommand: 'bun run sync', dryRun: true });
    assert.equal((await preview()).code, 'nothing_to_ship');
    await assert.rejects(prompt(next.appId), /反馈/);
    saveDaemonLocalConfig({ repoPaths, agentFind: { ...agentFind, [appId]: { ...current, workspace: next.workspace } } }, config);
    await assert.rejects(prompt(), /客户仓/);
    const denied = await preview();
    assert.ok(!denied.ok && !denied.deployed && !denied.deployCommand && denied.message.includes('客户仓'));
    orders.push({
      appId, customer, name, product, branchName, feedbackRoute, operation: hint.operation[0], code: hint.code,
      tests: hint.tests, sources, customerRevision: git(workspace, 'rev-parse', 'HEAD'),
      rejected: ['shared sync', 'foreign feedback', 'foreign workspace', 'switched target'],
    });
  }
  const revision = git(repoRoot, 'rev-parse', 'HEAD');
  assert.equal(revision, git(productDir, 'rev-parse', 'HEAD'));
  return { product, revision, generated, orders, shipped: false };
}

try {
  console.log(JSON.stringify(await verify(), null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

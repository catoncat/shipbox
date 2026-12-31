import { parseGlobalConfig } from '@shipbox/core';
import { afterEach, expect, test } from 'bun:test';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { observeDeployment } from '../src/deployment-receipt';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { assertRemotePolicyPatch } from '../src/http-helpers';
import { resolveDaemonConfigPath, loadDaemonLocalConfig, resolvePolicyForApp, saveDaemonLocalConfig } from '../src/policy';
import { resolveRepoRootForApp } from '../src/repo';
import { shipWorkOrder } from '../src/ship';
import { undoWorkOrder } from '../src/undo';
import { prepareWorkerPromptContext } from '../src/worker-prompt';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { git, inbox, initGitRepo, makeFeedback, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

test('shared product binds feedback, Git checkout, customer evidence, manual adoption and receipt to one app', async () => {
  using store = new TestStore();
  const homeDir = realpathSync(harness.makeTempDir('product'));
  const repoRoot = join(homeDir, 'repo');
  const config = resolveDaemonConfigPath(homeDir);
  const product = 'checkout', appId = 'north-shop', id = 'north';
  const workspace = join(homeDir, "client's north");
  const probe = join(homeDir, 'verify');
  const dispatch = { shipCommand: 'bun run customer:adopt', deploymentCheckCommand: probe };
  const agentFind = { [appId]: { workspace, customer: id, product } };
  const repoPaths = { [appId]: repoRoot };
  const cfg = { agentFind, repoPaths, dispatch: { allowAutoShip: true, shipCommand: 'bun run sync', deploymentCheckCommand: probe } };
  expect(() => assertRemotePolicyPatch(cfg)).toThrow();
  saveDaemonLocalConfig(cfg, config);
  expect(resolvePolicyForApp(loadDaemonLocalConfig(config), appId).dispatch).toMatchObject({
    shipCommand: null, allowAutoShip: false, deploymentCheckCommand: null,
  });
  const stale = { ...cfg, perApp: { [appId]: { dispatch: { deploymentCheckCommand: probe, afterMergeCommand: 'old-hook' } } } };
  expect(resolvePolicyForApp(stale, appId).dispatch).toMatchObject({
    shipCommand: null, allowAutoShip: false, deploymentCheckCommand: null, afterMergeCommand: null,
  });
  initGitRepo(repoRoot);
  const globalConfig = parseGlobalConfig({ currency: 'USD', projects: { [appId]: { appId, repoPath: repoRoot } } });
  expect(resolveRepoRootForApp(appId, { daemonConfig: { agentFind }, globalConfig, homeDir })).toBeNull();
  initGitRepo(workspace);
  const identity = { appId, name: 'Northern Store', id, product };
  writeFileSync(join(workspace, 'customer.json'), JSON.stringify(identity));
  writeFileSync(join(repoRoot, 'product.json'), JSON.stringify({ id: product, shipbox: { requireCustomer: true } }));
  writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ scripts: {
    'agent:find': 'bun lookup.ts', 'customer:adopt': 'bun adopt.ts', sync: 'exit 99',
  } }));
  writeFileSync(join(repoRoot, '.gitignore'), '.env\n.env.local\n');
  writeFileSync(join(repoRoot, '.env'), 'REPORTER=not_for_checkout\n');
  writeFileSync(join(repoRoot, 'lookup.ts'), `
    const args = process.argv.slice(2);
    const workspace = args[args.indexOf('--workspace')+1];
    const identity = await Bun.file(workspace + '/customer.json').json();
    console.log(JSON.stringify({metadata: {root:process.cwd()}, customer:{
      ...identity, appId: args[args.indexOf('--app')+1], title: identity.name, workspace, cases:[]
    }}));
  `);
  writeFileSync(join(repoRoot, 'adopt.ts'), `
    import { execFileSync } from 'node:child_process';
    const args = process.argv.slice(2);
    const target = args[args.indexOf('--workspace')+1];
    const revision = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
    await Bun.write(target + '/adopted.json', JSON.stringify({args, revision}));
  `);
  git(repoRoot, 'add', '-A');
  git(repoRoot, 'commit', '-m', 'product');
  const woId = 'wo-north', branchName = sanitizeWorktreeBranch(woId);
  const worktreePath = resolveWorktreePath(homeDir, appId, woId);
  await ensureWorktree(repoRoot, worktreePath, branchName, defaultExecCmd);
  expect(existsSync(join(worktreePath, '.env'))).toBe(false);
  const wo = store.seed(woId, 'ready_review', { appId, worktreePath, primaryThreadId: 'fb1', threadIds: ['fb1', 'fb2'] });
  let notices = 0;
  const prompt = (linkedAppId = appId, tree = worktreePath) => prepareWorkerPromptContext({
    wo, homeDir, store, repoRoot, worktreePath: tree, branchName, allowAutoShip: true, catalog: [],
    inbox: inbox({
      getFeedback: async thread => makeFeedback(thread, { appId: thread === 'fb1' ? appId : linkedAppId }),
      updateFeedbackStatus: async () => { notices++; return true; },
    }),
  });
  await expect(prompt('south-shop')).rejects.toThrow('反馈');
  await expect(prompt(appId, repoRoot)).rejects.toThrow('工作树');
  expect(notices).toBe(0);
  const { promptText } = await prompt();
  expect(promptText).toContain('Northern Store');
  expect(promptText).toContain('"customerId":"north"');
  writeFileSync(join(worktreePath, 'lookup.ts'), 'console.log(JSON.stringify({customer:{id:"south"}}))');
  await expect(prompt()).rejects.toThrow('索引');
  git(worktreePath, 'restore', 'lookup.ts');
  writeFileSync(join(worktreePath, 'index.ts'), 'export const ok = 2;\n');
  git(worktreePath, 'commit', '-am', 'customer request');
  const base = git(repoRoot, 'rev-parse', 'HEAD');
  const preview = (shipCommand?: string) => shipWorkOrder({
    homeDir, store, workOrder: wo, repoRoot, dryRun: true, ...dispatch, shipCommand,
  });
  expect((await preview()).ok).toBe(false);
  expect((await preview('bun run sync')).ok).toBe(false);
  saveDaemonLocalConfig({ ...cfg, agentFind: {} }, config);
  await expect(prompt()).rejects.toThrow('绑定');
  expect((await preview()).ok).toBe(false);
  saveDaemonLocalConfig({ ...cfg, perApp: { [appId]: { dispatch } } }, config);
  writeFileSync(join(workspace, 'customer.json'), JSON.stringify({ ...identity, appId: 'south-shop' }));
  await expect(prompt()).rejects.toThrow('客户仓');
  expect((await preview(dispatch.shipCommand)).ok).toBe(false);
  writeFileSync(join(workspace, 'customer.json'), JSON.stringify(identity));
  expect((await preview('bun run customer:adopt --app south-shop')).ok).toBe(false);
  expect((await preview(dispatch.shipCommand)).code).toBe('dry_run');
  expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
  const receipt = (app: string, revision: string) => ({ exitCode: 0, stderr: '',
    stdout: JSON.stringify({ appId: app, customerId: id, product, revision }) });
  expect(await observeDeployment(async () => receipt('south-shop', base), probe, homeDir, repoRoot, appId)).toBeNull();
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd !== probe) return defaultExecCmd(cmd, args, opts);
    const data = await Bun.file(join(workspace, 'adopted.json')).json();
    expect(args).toEqual(['--app', appId, '--workspace', workspace]);
    expect(data.args).toEqual(args);
    return receipt(appId, data.revision);
  };
  const result = await shipWorkOrder({ homeDir, store, workOrder: wo, repoRoot, ...dispatch, execCmd });
  expect(result.code, result.message).toBe('shipped');
  expect(result.deployed).toBe(true);
  const landed = git(repoRoot, 'rev-parse', 'HEAD');
  expect(landed).not.toBe(base);
  const undo = await undoWorkOrder({ store, homeDir, repoRoot, workOrder: result.workOrder, ...dispatch });
  expect(undo.ok).toBe(false);
  expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(landed);
}, 20000);

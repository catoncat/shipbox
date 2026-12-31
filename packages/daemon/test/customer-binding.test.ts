import { parseGlobalConfig } from '@shipbox/core';
import { afterEach, expect, test } from 'bun:test';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findWorkerContext } from '../src/agent-find';
import { prepareOrderCustomer } from '../src/order-customer';
import { observeDeployment } from '../src/deployment-receipt';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { assertRemotePolicyPatch } from '../src/http-helpers';
import { resolveDaemonConfigPath, loadDaemonLocalConfig, resolvePolicyForApp, saveDaemonLocalConfig } from '../src/policy';
import { projectResearch, suggestResearch } from '../src/project-research';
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
  const inherited = { ...cfg, hooksModule: 'legacy.ts', autoWakeRex: true, triage: { autoAppendRex: true },
    dispatch: { ...cfg.dispatch, bootstrapCommand: 'old-bootstrap', generateCommand: 'old-generate', verifyCommand: 'old-verify' } };
  expect(resolvePolicyForApp(inherited, appId)).toMatchObject({
    hooksModule: null, autoWakeRex: false, triage: { autoAppendRex: false },
    dispatch: { allowAutoShip: false, bootstrapCommand: null, generateCommand: null, verifyCommand: null },
  });
  expect(resolvePolicyForApp(inherited, 'unrelated')).toMatchObject({
    hooksModule: 'legacy.ts', autoWakeRex: true, triage: { autoAppendRex: true }, dispatch: inherited.dispatch,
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
  git(workspace, 'add', 'customer.json');
  git(workspace, 'commit', '-m', 'customer identity');
  writeFileSync(join(repoRoot, 'product.json'), JSON.stringify({ id: product, shipbox: { requireCustomer: true } }));
  writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ scripts: {
    'agent:find': 'bun lookup.ts', 'customer:modules': 'bun test', 'customer:check': 'bun check.ts', 'customer:adopt': 'bun adopt.ts', sync: 'exit 99',
  } }));
  writeFileSync(join(repoRoot, '.gitignore'), '.env\n.env.local\n');
  writeFileSync(join(repoRoot, '.env'), 'REPORTER=not_for_checkout\n');
  writeFileSync(join(repoRoot, 'lookup.ts'), `
    const args = process.argv.slice(2);
    const workspace = args[args.indexOf('--workspace')+1];
    const identity = await Bun.file(workspace + '/customer.json').json();
    const expected = args.includes('--customer-only') ? 'wo-north' : 'wo-north\\nfb2';
    if (process.env.SHIPBOX_SOURCE_IDS !== expected || process.env.SHIPBOX_FEEDBACK_ID !== 'fb1' || process.env.SHIPBOX_APP_ID !== identity.appId
      || process.env.SHIPBOX_CUSTOMER_WORKSPACE !== workspace) throw Error('missing feedback identity');
    console.log(JSON.stringify({metadata: {root:process.cwd()}, customer:{
      ...identity, appId: args[args.indexOf('--app')+1], title: identity.name, workspace,
      cases:[{title:'Order source', path:'cases/check/source.md', line:7, source:[{text:'raw note'}],
        evidence:[{path:'cases/check/source.sql',fields:['private field']},{path:'missing.tsv',missing:true}]}],
      modules: [{id:'summary', title:'Order summary', path:'modules/summary/report.json', line:1,
        source:'cases/check/orders.tsv', missing:false, snapshot:'private snapshot',
        files:[{path:'modules/summary/index.ts',line:3,text:'raw module'}],
        checks:[{path:'modules/summary/index.test.ts',line:9,text:'raw test'}]}],
      ...(args.includes('--customer-only') ? {} : {raw:'worker only'})
    }}));
  `);
  writeFileSync(join(repoRoot, 'check.ts'), `
    const flags = process.argv.slice(2);
    const workspace = flags[flags.indexOf('--workspace') + 1];
    const identity = await Bun.file(workspace + '/customer.json').json();
    console.log(JSON.stringify({ ...identity, runtimeRevision: 'a'.repeat(64), customerRevision: flags[flags.indexOf('--customer-revision')+1] }));
  `);
  writeFileSync(join(repoRoot, 'adopt.ts'), `
    import { execFileSync } from 'node:child_process';
    const args = process.argv.slice(2);
    const target = args[args.indexOf('--workspace')+1];
    const revision = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
    const c = await Bun.file(target + '/customer.json').json();
    const release = {revision, appId:c.appId, customerId:c.id, product:c.product, releaseId:'b'.repeat(64),
      customerRevision: args[args.indexOf('--customer-revision')+1], runtimeRevision: args[args.indexOf('--runtime-revision')+1]};
    await Bun.write(process.env.HOME + '/adopted.json', JSON.stringify({args, release}));
    console.log(JSON.stringify(release));
  `);
  git(repoRoot, 'add', '-A');
  git(repoRoot, 'commit', '-m', 'product');
  const woId = 'wo-north', branchName = sanitizeWorktreeBranch(woId);
  const worktreePath = resolveWorktreePath(homeDir, appId, woId);
  await ensureWorktree(repoRoot, worktreePath, branchName, defaultExecCmd);
  const pair = await prepareOrderCustomer(homeDir, appId, woId, repoRoot);
  expect(pair?.workspace).not.toBe(workspace);
  expect(existsSync(join(worktreePath, '.env'))).toBe(false);
  const wo = store.seed(woId, 'ready_review', { appId, worktreePath, primaryThreadId: 'fb1', threadIds: ['fb1', 'fb2'] });
  let legacyCalls = 0;
  const hooks = { projectResearch: () => { legacyCalls++; return 'legacy data'; }, suggestResearch: () => { legacyCalls++; } };
  const source = { homeDir, order: wo, hooks, stage: 'triage' as const, feedback: makeFeedback('fb1', { appId }) };
  const pointers = await projectResearch(source);
  expect(pointers).toContain('cases/check/source.md:7');
  expect(pointers).toContain('cases/check/source.sql');
  expect(pointers).not.toMatch(/raw note|private field|missing.tsv|legacy data/);
  await suggestResearch(source, 'More evidence?');
  expect(legacyCalls).toBe(0);
  await expect(projectResearch({ ...source, feedback: makeFeedback('fb1', { appId: 'south-shop' }) })).rejects.toThrow('所属应用');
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
  const { promptText, handback } = await prompt();
  expect(handback.cursor.fields.matchingCustomerCases).toBeTruthy();
  expect(JSON.stringify(handback.cursor)).not.toContain('cases/check/source.md');
  expect(promptText).toContain('Northern Store');
  expect(promptText).toContain('"customerId":"north"');
  expect(promptText).toContain('bun run customer:modules');
  expect(promptText).toContain('modules/summary/report.json:1');
  expect(promptText).toContain('modules/summary/index.ts:3');
  expect(promptText).toContain('modules/summary/index.test.ts:9');
  expect(promptText).toContain('cases/check/orders.tsv');
  expect(promptText).not.toMatch(/private snapshot|raw module|raw test|raw note|private field/);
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
  const staleProbe: ExecCmdFn = async (cmd, args, opts) => cmd === probe ? {
    exitCode: 0, stderr: '', stdout: JSON.stringify({ appId, customerId: id, product, revision: base, customerRevision: base }),
  } : defaultExecCmd(cmd, args, opts);
  expect(await observeDeployment(staleProbe, probe, homeDir, repoRoot, appId)).toBeNull();
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd !== probe) return defaultExecCmd(cmd, args, opts);
    const data = await Bun.file(join(homeDir, 'adopted.json')).json();
    expect(args).toEqual(['--app', appId, '--workspace', workspace]);
    expect(data.args.slice(0, 4)).toEqual(['--app', appId, '--workspace', pair!.workspace]);
    return { exitCode: 0, stderr: '', stdout: JSON.stringify(data.release) };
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

test('a paired worker sees committed corrections and withdrawals without moving its own checkout', async () => {
  const root = realpathSync(harness.makeTempDir('evidence'));
  const workspace = join(root, 'customer');
  const base = initGitRepo(workspace);
  const paired = join(root, 'paired');
  git(workspace, 'worktree', 'add', '-b', 'order', paired, base);
  const customer = { workspace, name: 'Store', appId: 'store-app', product: 'checkout', id: 'store' };
  const bound = { ...customer, workspace: paired };
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { 'agent:find': 'bun lookup.ts' } }));
  writeFileSync(join(root, 'lookup.ts'), `
    const workspace = process.argv[process.argv.indexOf('--workspace')+1];
    if (process.env.SHIPBOX_SOURCE_IDS !== 'order\\nlinked' || process.env.SHIPBOX_FEEDBACK_ID !== 'source-id' || process.env.SHIPBOX_CUSTOMER_WORKSPACE !== workspace
      || process.argv.at(-1) !== 'Record') throw Error('lost feedback identity or changed the search text');
    const cases = await Bun.file(workspace + '/index.ts').exists()
      ? [{title:'Record', path:'index.ts', line:1, evidence:[]}] : [];
    console.log(JSON.stringify({metadata:{root:process.cwd()}, customer:{
      id:'store', product:'checkout', appId:'store-app', title:'Store', workspace, cases,
    }}));
  `);
  const read = async () => (await findWorkerContext({
    appId: customer.appId, homeDir: root, worktreePath: root, title: 'Record',
    sourceIds: ['order', 'linked'], feedback: makeFeedback('source-id', { appId: customer.appId, pageTitle: 'Record', message: 'Record', messages: [] }),
    binding: { bound, setting: undefined, dispatch: undefined }, main: { root, customer, base },
  }))?.update;
  expect(await read()).toBeUndefined();
  writeFileSync(join(workspace, 'index.ts'), 'private correction');
  git(workspace, 'commit', '-am', 'correct');
  const update = await read();
  expect(update).toContain(git(workspace, 'rev-parse', 'HEAD'));
  expect(update).toContain('index.ts:1');
  expect(update).not.toContain('private correction');
  writeFileSync(join(workspace, 'other.md'), 'unrelated');
  expect(await read()).toBeNull();
  git(workspace, 'add', 'other.md');
  git(workspace, 'commit', '-m', 'another investigation');
  expect(await read()).toBe(update);
  git(workspace, 'rm', 'index.ts');
  git(workspace, 'commit', '-m', 'withdraw');
  expect(await read()).toContain('"recheck":["index.ts:1"],"updated":[]');
  expect(git(paired, 'rev-parse', 'HEAD')).toBe(base);
});

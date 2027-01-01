import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRules, writeRules, type PolicyResponse } from '../../../integrations/web-console/src/rules';
import { readDeploymentReceipt, type CustomerRelease } from '../src/deployment-receipt';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { orderCustomerPath, prepareOrderCustomer } from '../src/order-customer';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { loadDaemonLocalConfig, resolveDaemonConfigPath, resolvePolicyForApp, saveDaemonLocalConfig } from '../src/policy';
import { planRecovery, readStop } from '../src/recovery-plan';
import { shipWorkOrder } from '../src/ship';
import { isRepoShipLockHeld } from '../src/ship-isolated';
import { claimWorkOrderExecution, updateWorkOrderMetadata } from '../src/work-order-transitions';
import { finalizeWorkerRun } from '../src/worker-result';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { controlApi, git, initGitRepo, silentLogger, TestStore } from './worker-fixture';

const h = createTestHarness();
afterEach(() => h.cleanupAll());
const modelText = ['```shipbox-worker', JSON.stringify({ version: 1, action: 'deliver', userSummary: '已修正合计。' }), '```'].join('\n');

function commit(dir: string, file: string, content: string) {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', file);
  git(dir, 'commit', '-m', 'change ' + file);
  return git(dir, 'rev-parse', 'HEAD');
}

test('a paired project inherits only the toggle, never a different project’s release commands', () => {
  const agentFind = { shop: { product: 'hub', customer: 'one', workspace: '/customer' } };
  const commands = { shipCommand: 'bun run customer:adopt', deploymentCheckCommand: '/probe' };
  const enabled = (global?: boolean, local?: boolean, adoption: Partial<typeof commands> = commands) =>
    resolvePolicyForApp({
      agentFind, dispatch: { ...commands, allowAutoShip: global },
      perApp: { shop: { dispatch: { ...adoption, allowAutoShip: local } } },
    }, 'shop').dispatch.allowAutoShip;
  expect(enabled()).toBe(false);
  expect(enabled(true)).toBe(true);
  expect(enabled(false, true)).toBe(true);
  expect(enabled(true, false)).toBe(false);
  expect(enabled(true, undefined, { shipCommand: commands.shipCommand })).toBe(false);
  expect(enabled(true, true, { deploymentCheckCommand: commands.deploymentCheckCommand })).toBe(false);
  expect(enabled(true, true, { ...commands, deploymentCheckCommand: 'relative-probe' })).toBe(false);
});

test('the project switch controls paired worker deliveries, including a stop during verification', async () => {
  const homeDir = realpathSync(h.makeTempDir('customer-auto'));
  const repoRoot = join(homeDir, 'product'), workspace = join(homeDir, 'customer');
  const appId = 'shop-one', product = 'hub', customerId = 'one';
  const probe = join(homeDir, 'probe'), verifyCommand = 'check-both';
  const config = resolveDaemonConfigPath(homeDir);
  const loadConfig = () => loadDaemonLocalConfig(config);
  const policy = () => resolvePolicyForApp(loadConfig(), appId).dispatch;
  saveDaemonLocalConfig({
    dispatch: { allowAutoShip: true },
    repoPaths: { [appId]: repoRoot },
    agentFind: { [appId]: { product, customer: customerId, workspace }, pending: { product, customer: 'two', workspace: join(homeDir, 'other') } },
    perApp: { [appId]: { dispatch: { allowAutoShip: false, shipCommand: 'bun run customer:adopt', deploymentCheckCommand: probe, verifyCommand } } },
  }, config);
  using store = new TestStore();
  using api = controlApi(store, { homeDir, loadConfig, saveConfig: cfg => saveDaemonLocalConfig(cfg, config) });
  const rejected = await api.request('policy?app=pending', 'PATCH', { perApp: { pending: { dispatch: { allowAutoShip: true } } } });
  expect(rejected.status).toBe(400);
  expect(loadConfig().perApp?.pending).toBeUndefined();
  async function toggle(autoShip: boolean) {
    const route = 'policy?app=' + appId;
    const before = (await api.get(route)).data as unknown as PolicyResponse;
    const patch = writeRules({ on: { autoShip } }, readRules(before, appId), appId);
    const { data, status } = await api.request(route, 'PATCH', patch);
    expect(status).toBe(200);
    expect(readRules({ ...before, ...data }, appId).on.autoShip).toBe(autoShip);
    expect(policy().allowAutoShip).toBe(autoShip);
  }
  initGitRepo(repoRoot);
  initGitRepo(workspace);
  writeFileSync(join(repoRoot, 'product.json'), JSON.stringify({ id: product, shipbox: { requireCustomer: true } }));
  writeFileSync(join(repoRoot, 'lookup.ts'), `
    const workspace = process.env.SHIPBOX_CUSTOMER_WORKSPACE;
    const customer = await Bun.file(workspace + '/customer.json').json();
    console.log(JSON.stringify({ metadata: { root: process.cwd() }, customer: {
      ...customer, title: customer.name, workspace, cases: [],
    }}));
  `);
  git(repoRoot, 'add', 'product.json', 'lookup.ts');
  const revision = commit(repoRoot, 'package.json', JSON.stringify({ scripts: {
    'customer:adopt': 'bun adopt', 'customer:check': 'bun check', 'agent:find': 'bun lookup.ts',
  } }));
  const customerRevision = commit(workspace, 'customer.json', JSON.stringify({ appId, id: customerId, name: 'One', product }));
  const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD');
  for (const cwd of [repoRoot, workspace]) {
    git(cwd, 'clone', '--bare', '.', cwd + '.git');
    git(cwd, 'remote', 'add', 'origin', cwd + '.git');
  }

  // Only the app driver and the live probe are doubles. Both remotes are local bare repositories.
  const runtime = (cwd: string, sha: string) => createHash('sha256').update(git(cwd, 'show', sha + ':index.ts')).digest('hex');
  let live: CustomerRelease = {
    appId, product, customerId, revision, customerRevision, runtimeRevision: runtime(workspace, customerRevision), releaseId: '1'.repeat(64),
  };
  let stopDuringCheck = false, loseAdoptionResponse = false;
  const verified: string[] = [], deployed: string[] = [];
  const ok = (result: unknown) => ({ exitCode: 0, stdout: JSON.stringify(result), stderr: '' });
  const execCmd: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd === 'git') return defaultExecCmd(cmd, args, opts);
    if (cmd === probe) return ok(live);
    if (cmd === 'sh' && args[1] === verifyCommand) {
      expect(opts?.env?.SHIPBOX_APP_ID).toBe(appId);
      verified.push(head(opts!.cwd!) + ':' + head(opts!.env!.SHIPBOX_CUSTOMER_WORKSPACE!));
      if (stopDuringCheck) await toggle(false);
      return ok(true);
    }
    const arg = (key: string) => args[args.indexOf(key) + 1];
    const sha = arg('--customer-revision');
    if (cmd === 'bun' && args.includes('customer:check')) {
      return ok({ appId, product, id: customerId, customerRevision: sha, runtimeRevision: runtime(arg('--workspace'), sha) });
    }
    if (cmd === 'bun' && args.includes('customer:adopt')) {
      expect(isRepoShipLockHeld(repoRoot, homeDir)).toBe(true);
      expect(arg('--app')).toBe(appId);
      const next = arg('--product-revision');
      deployed.push(next + ':' + sha);
      if (next !== live.revision) git(opts!.cwd!, 'push', 'origin', next + ':refs/heads/main');
      if (sha !== live.customerRevision) git(arg('--workspace'), 'push', 'origin', sha + ':refs/heads/main');
      live = { appId, product, customerId, revision: next, customerRevision: sha, runtimeRevision: arg('--runtime-revision'),
        previousReleaseId: live.releaseId, releaseId: String(deployed.length + 1).repeat(64) };
      if (loseAdoptionResponse) return { exitCode: 1, stdout: '', stderr: 'connection lost' };
      return ok(live);
    }
    throw new Error('Unexpected process ' + cmd);
  };

  async function order(id: string, target: 'product' | 'customer' | 'notes') {
    const branchName = sanitizeWorktreeBranch(id), worktreePath = resolveWorktreePath(homeDir, appId, id);
    const { baseHead } = await ensureWorktree(repoRoot, worktreePath, branchName, execCmd);
    const pair = await prepareOrderCustomer(homeDir, appId, id, repoRoot, execCmd);
    const customerWorkspace = pair!.workspace;
    expect(head(worktreePath)).toBe(head(repoRoot + '.git'));
    expect(head(customerWorkspace)).toBe(head(workspace + '.git'));
    const sha = target === 'notes' ? commit(customerWorkspace, 'notes.md', 'research')
      : commit(target === 'customer' ? customerWorkspace : worktreePath, 'index.ts', 'export const edit = "' + id + '";');
    const queued = store.seed(id, 'queued', { appId, worktreePath });
    const wo = claimWorkOrderExecution(store, id, { expectedEpoch: queued.executionEpoch, ownerKind: 'acp', trigger: 'initial', status: 'in_progress' });
    const { allowAutoShip, shipCommand, deploymentCheckCommand, verifyCommand } = policy();
    const { workOrder } = await finalizeWorkerRun({
      wo, store, repoRoot, homeDir, worktreePath, branchName, baseMainHead: baseHead, customerWorkspace, execCmd,
      allowAutoShip, shipCommand, deploymentCheckCommand, verifyCommand, canAutoShipNow: true,
      primaryThreadId: null, inbox: null, acpSessionId: 'test', activeAccountSlot: null, activeModel: null, costCny: null,
      modelText,
    });
    expect(isRepoShipLockHeld(repoRoot, homeDir)).toBe(false);
    if (workOrder.status === 'shipped' && target !== 'notes') {
      const attempts = store.deliveries.list(id);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({ runId: wo.activeRunId, merged: true, pushed: true, deployed: true, status: 'succeeded' });
      expect(readDeploymentReceipt(attempts[0]!.receipt)).toMatchObject({
        observedSha: live.revision, releaseId: live.releaseId, customer: {
          appId, customerId, product, revision: live.revision, customerRevision: live.customerRevision, runtimeRevision: live.runtimeRevision,
        },
      });
      expect(workOrder.resolutionKind).toBe('deployed');
    }
    return { sha, workOrder };
  }
  expect(policy().allowAutoShip).toBe(false);
  expect((await order('waiting', 'product')).workOrder.status).toBe('ready_review');
  expect(deployed).toHaveLength(0);
  await toggle(true);
  const first = await order('shared', 'product');
  expect(first.workOrder.status, first.workOrder.workerError ?? '').toBe('shipped');
  expect(head(repoRoot)).toBe(first.sha);
  expect(head(repoRoot + '.git')).toBe(first.sha);
  const next = await order('module', 'customer');
  expect(next.workOrder.status, next.workOrder.workerError ?? '').toBe('shipped');
  expect(head(workspace)).toBe(next.sha);
  expect(head(workspace + '.git')).toBe(next.sha);
  expect(deployed).toEqual([first.sha + ':' + customerRevision, first.sha + ':' + next.sha]);
  expect(verified).toEqual(deployed);
  const evidence = await order('research', 'notes');
  expect(evidence.workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'answered_no_code' });
  expect(head(workspace)).toBe(evidence.sha);
  expect(head(workspace + '.git')).toBe(evidence.sha);
  expect(live.customerRevision).toBe(next.sha);
  const old = updateWorkOrderMetadata(store, 'waiting', { workerError: 'connection lost' });
  expect(readStop(store, old, policy())).toBeNull();

  stopDuringCheck = true;
  const stopped = await order('stopped', 'customer');
  expect(stopped.workOrder.status).toBe('ready_review');
  expect(verified.at(-1)).toBe(first.sha + ':' + stopped.sha);
  expect(deployed).toHaveLength(2);
  expect(head(workspace + '.git')).toBe(evidence.sha);

  stopDuringCheck = false;
  loseAdoptionResponse = true;
  await toggle(true);
  expect(readStop(store, stopped.workOrder, policy())).toBeNull();
  const interrupted = await order('interrupted', 'product');
  const retry = () => shipWorkOrder({
    ...policy(), workOrder: interrupted.workOrder, homeDir, store, repoRoot, execCmd, trigger: 'recover', republish: true,
  });
  expect(deployed).toHaveLength(3);
  expect(planRecovery(store, interrupted.workOrder, { ...policy(), autoRecover: true })).toMatchObject({
    action: 'ship', cause: 'deploy_unknown',
  });
  await toggle(false);
  expect(readStop(store, interrupted.workOrder, policy())).toBeNull();
  expect((await retry()).ok).toBe(false);
  await toggle(true);
  const result = await retry();
  expect(result.workOrder.status, result.message).toBe('shipped');
  expect(head(repoRoot)).toBe(interrupted.sha);
  expect(deployed).toHaveLength(3);
  expect(store.deliveries.list('interrupted').map(d => d.status)).toEqual(['deployment_unknown', 'succeeded']);

  loseAdoptionResponse = false;
  const id = 'both', promptPath = join(homeDir, 'worker-prompt.txt');
  const opts = { homeDir, repoRoot, store, logger: silentLogger, execCmd, runner: 'command' as const };
  const manager = new AcpWorkerManager(opts);
  try {
    const response = JSON.stringify({ sessionId: 'both', text: modelText });
    const { workOrder } = await manager.runWorkOrder(store.seed(id, 'queued', { appId }), {
      ...policy(), ...opts, highRiskReview: false,
      runnerCommand: `cat > '${promptPath}' &&
        test "$SHIPBOX_APP_ID" = '${appId}' &&
        echo 'export const shared = true;' > index.ts && git commit -qam product &&
        cd "$SHIPBOX_CUSTOMER_WORKSPACE" &&
        echo 'export const local = true;' > index.ts && git commit -qam customer &&
        printf '%s\\n' '${response}'`,
    });
    expect(workOrder.status, workOrder.workerError ?? '').toBe('shipped');
    const prompt = readFileSync(promptPath, 'utf8');
    expect(prompt).toContain(orderCustomerPath(homeDir, appId, id));
    expect(prompt).toContain('deliver to this customer only');
    expect(prompt).not.toContain('Worktree-only mode');
    expect(deployed).toHaveLength(4);
    expect(deployed.at(-1)).toBe(head(repoRoot) + ':' + head(workspace));
    expect(verified.at(-1)).toBe(deployed.at(-1));
    expect(live).toMatchObject({ revision: head(repoRoot + '.git'), customerRevision: head(workspace + '.git') });
  } finally {
    await manager.dispose();
  }
  expect(store.getWorkOrder('waiting')?.status).toBe('ready_review');
  expect(store.listOutbox()).toEqual([]);
}, 30000);

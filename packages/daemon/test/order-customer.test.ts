import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyExternalCommitResolution } from '../src/external-resolution';
import { boundOrderCustomer, orderCustomerBase, orderCustomerPath, prepareOrderCustomer } from '../src/order-customer';
import { DaemonReconciler } from '../src/reconciler';
import { attachWorkOrderRex } from '../src/work-order-actions';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { resolveDaemonConfigPath, saveDaemonLocalConfig } from '../src/policy';
import { projectResearch } from '../src/project-research';
import { claimWorkOrderExecution } from '../src/work-order-transitions';
import { prepareWorkerPromptContext } from '../src/worker-prompt';
import { cleanupWorkOrderWorktreeIfSafe } from '../src/worker-result';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { defaultExecCmd } from '../src/exec';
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
    const inquiries = await Bun.file(${JSON.stringify(join(homeDir, 'inquiries.json'))}).json().catch(() => undefined);
    const index = await Bun.file(workspace + '/research.json').json().catch(() => ({}));
    console.log(JSON.stringify({ metadata: { root: process.cwd() }, customer: {
      ...identity, title: identity.name, workspace, inquiries, ...index, cases: [{ title, line: 1, evidence: [] }]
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

async function inquirySession(store: TestStore, { homeDir, repoRoot }: ReturnType<typeof fixture>) {
  const id = 'inquiry', worktreePath = resolveWorktreePath(homeDir, appId, id), branchName = sanitizeWorktreeBranch(id);
  await ensureWorktree(repoRoot, worktreePath, branchName, defaultExecCmd);
  await prepareOrderCustomer(homeDir, appId, id, repoRoot);
  store.seed(id, 'queued', { appId, worktreePath });
  const wo = claimWorkOrderExecution(store, id, {
    ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: 0, status: 'in_progress', acpSessionId: 'original',
  });
  const next = async (full = false) => {
    const { handback, promptText } = await prepareWorkerPromptContext({
      homeDir, repoRoot, wo, store, worktreePath, branchName, catalog: [], inbox: null, allowAutoShip: false, resumeWorkerSession: 'original',
    });
    if (full) return promptText;
    store.runs.recordExecution(wo.activeRunId!, {
      runner: 'pi', transport: 'cli', requested: 'test', model: 'test', accountRef: null,
      cwd: worktreePath, mode: 'worker', inputHash: 'input', cursor: handback.cursor, continuity: 'resumed',
    });
    expect(JSON.stringify(handback.cursor)).not.toMatch(/replay\.md|store-check|已关联|private/);
    return handback.delta ? JSON.stringify(handback.delta) : promptText;
  };
  return { next, wo, paired: orderCustomerPath(homeDir, appId, id) };
}

test('paired research and resumed workers see inquiry changes without a Git commit or private replies', async () => {
  using store = new TestStore();
  const setup = fixture();
  const { homeDir } = setup;
  const { next, wo } = await inquirySession(store, setup);
  const file = join(homeDir, 'inquiries.json');
  const pointer = { id: 'store-check', status: '已关联 · 仍有未知', read: 'research/map/replay.md:21' };
  writeFileSync(file, JSON.stringify([
    { ...pointer, reply: 'private response' }, null, { ...pointer, id: 'private id' },
    { ...pointer, read: '../private.md:9' }, { ...pointer, revision: 'private' }, { ...pointer, status: 'private' },
  ]));
  const digest = await projectResearch({ homeDir, order: wo, stage: 'digest' });
  expect(JSON.parse(digest.split('\n')[1]!).inquiries).toEqual([pointer]);
  const prompt = await next();
  expect(prompt).toContain(JSON.stringify(pointer));
  expect(prompt).not.toMatch(/private response|private id|private\.md|"private"/);
  expect(await next()).not.toContain('store-check');
  const updated = { ...pointer, status: '新版本待复核 · 存在冲突', revision: 'a'.repeat(24) };
  const other = { ...pointer, id: 'another-check' };
  writeFileSync(file, JSON.stringify([updated, other]));
  expect(await next()).toContain(updated.status);
  writeFileSync(file, JSON.stringify([other, { ...updated, reply: 'private response' }]));
  expect(await next()).not.toMatch(/store-check|private response|another-check/);
  writeFileSync(file, JSON.stringify([other, { ...updated, revision: 'b'.repeat(24) }]));
  expect(await next()).toContain('b'.repeat(24));
  writeFileSync(file, '[]');
  expect(await next()).toMatch(/recheck prior inquiry/i);
  expect(await next()).not.toMatch(/inquiry status/i);
  writeFileSync(file, JSON.stringify([pointer]));
  expect(await next()).toContain(pointer.status);
  writeFileSync(file, 'null');
  expect(await next()).toMatch(/missing matches do not prove withdrawal/i);
}, 15000);

test('new customer main inquiries replace old branch matches only after verification and point to committed evidence', async () => {
  using store = new TestStore();
  const setup = fixture(), { workspace, homeDir } = setup;
  const save = (file: string, text: string) => {
    writeFileSync(join(workspace, file), text);
    git(workspace, 'add', file);
    git(workspace, 'commit', '-m', file);
    return git(workspace, 'rev-parse', 'HEAD');
  };
  git(workspace, 'restore', 'policy.txt');
  const old = { id: 'check-old', status: '已关联', read: 'replay.md:1' };
  save('replay.md', 'old body');
  const base = save('research.json', JSON.stringify({ inquiries: [old] }));
  const { next, paired, wo } = await inquirySession(store, setup);
  expect(await next()).toContain(old.id);
  save('unrelated.md', 'other');
  expect(await next()).not.toContain(old.id);
  const current = { id: 'check-new', status: '新版本待复核', revision: 'e'.repeat(24), read: 'replay.md:1' };
  save('replay.md', 'new private body');
  const revision = save('research.json', JSON.stringify({ inquiries: [current] }));
  expect(await projectResearch({ homeDir, order: wo, stage: 'digest' })).toContain(current.id);
  for (const text of [await next(), await next(true)]) {
    expect(text).toContain(current.id);
    expect(text).toContain(current.revision);
    expect(text).toContain('replay.md:1');
    expect(text).toContain('git show ' + revision + ':');
    expect(text).not.toMatch(/check-old|new private body|old body/);
  }
  save('unrelated.md', 'unrelated again');
  expect(await next()).not.toMatch(/check-new|replay\.md/);
  writeFileSync(join(workspace, 'unrelated.md'), 'draft');
  expect(await next()).not.toMatch(/check-old|customerInquiries/);
  git(workspace, 'restore', 'unrelated.md');
  expect(await next()).not.toContain(current.id);
  save('research.json', JSON.stringify({ appId: 'south-shop', inquiries: [{ ...current, id: 'wrong-app' }] }));
  expect(await next()).not.toMatch(/check-old|wrong-app|customerInquiries/);
  save('research.json', JSON.stringify({ inquiries: [current] }));
  expect(await next()).not.toContain(current.id);
  const edited = save('replay.md', 'corrected body');
  const correction = await next();
  expect(correction).toContain('replay.md:1');
  expect(correction).toContain(edited);
  const removed = save('research.json', JSON.stringify({ inquiries: [] }));
  const withdrawal = await next();
  expect(withdrawal).toContain(removed);
  expect(withdrawal).toMatch(/missing matches do not prove withdrawal/i);
  expect(await next()).not.toContain('customerInquiries');
  expect(git(paired, 'rev-parse', 'HEAD')).toBe(base);
  expect(read(join(paired, 'replay.md'))).toBe('old body');
}, 15000);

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

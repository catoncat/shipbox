import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultExecCmd } from '../src/exec';
import { QuotaExhaustedError } from '../src/execution';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { createTestHarness } from './helpers';
import { mockAcp } from './mock-acp';
import { controlApi, git, inbox, initGitRepo, makeFeedback, silentLogger, TestStore } from './worker-fixture';

const { makeTempDir, cleanupAll } = createTestHarness();
afterEach(cleanupAll);
const executionResolver = () => ({ slot: 1, bin: 'agy' });
const deliver = (userSummary: string) => ['```shipbox-worker', JSON.stringify({ version: 1, action: 'deliver', userSummary }), '```'].join('\n');

function commit(dir: string, file: string, content: string, merge = false) {
  writeFileSync(path.join(dir, file), content);
  git(dir, 'add', file);
  git(dir, 'commit', ...merge ? ['--no-edit'] : ['-m', file]);
}

test.each(['local', 'isolated', 'unresolved'])('one session owns conflict and release repairs on %s main', async mode => {
  using store = new TestStore();
  const homeDir = makeTempDir('convergence-');
  const repoRoot = path.join(homeDir, 'repo');
  const origin = path.join(homeDir, 'origin.git');
  const isolated = mode === 'isolated';
  const peer = isolated ? path.join(homeDir, 'peer') : repoRoot;
  initGitRepo(repoRoot);
  if (isolated) {
    git(homeDir, 'init', '--bare', '-b', 'main', origin);
    git(repoRoot, 'remote', 'add', 'origin', origin);
    git(repoRoot, 'push', '-u', 'origin', 'main');
    git(homeDir, 'clone', origin, peer);
    git(peer, 'config', 'user.email', 'peer@example.com');
    git(peer, 'config', 'user.name', 'Peer');
    writeFileSync(path.join(repoRoot, 'wip'), 'human draft');
  }
  const fake = mockAcp(({ cwd, turn }) => {
    if (turn === 1) {
      commit(cwd, 'index.ts', 'worker');
      commit(peer, 'index.ts', 'peer');
      if (isolated) git(peer, 'push', 'origin', 'main');
    } else if (turn === 2) {
      expect(readFileSync(path.join(cwd, 'index.ts'), 'utf8')).toContain('<<<<<<<');
      if (mode === 'unresolved') return { text: 'CONFLICT_UNRESOLVED: ask a human to choose' };
      commit(cwd, 'index.ts', 'resolved', true);
    } else {
      commit(cwd, 'release-note.ok', 'ok');
    }
    return { text: deliver('已完成修改。') };
  });
  const mgr = new AcpWorkerManager({
    homeDir, logger: silentLogger, execCmd: defaultExecCmd, spawnImpl: fake.spawnImpl, executionResolver,
    highRiskReview: false, shipCommand: isolated ? 'git push origin main'
      : 'test -f release-note.ok || { echo "FAIL: without a release note"; exit 1; }',
  });
  const order = store.seed('wo_conv', 'queued', { triageRoute: 'auto_acp' });
  const { workOrder } = await mgr.runWorkOrder(order, { repoRoot, store, logger: silentLogger, allowAutoShip: true });
  expect(fake.spawns).toHaveLength(1);
  expect(fake.sessions).toHaveLength(1);
  expect(fake.prompts.map(p => p.sessionId)).toEqual(Array(mode === 'local' ? 3 : 2).fill(fake.sessions[0]));
  if (mode === 'unresolved') {
    expect(workOrder.status).toBe('ready_review');
    expect(workOrder.workerError).toContain('文件冲突');
    expect(existsSync(workOrder.worktreePath!)).toBeTrue();
    expect(git(repoRoot, 'status', '--porcelain')).toBe('');
    expect(git(repoRoot, 'show', 'main:index.ts')).toBe('peer');
    return;
  }
  expect(workOrder).toMatchObject({ status: 'shipped', resolutionKind: isolated ? 'merged_only' : 'deployed' });
  expect(git(isolated ? origin : repoRoot, 'show', 'main:index.ts')).toBe('resolved');
  if (isolated) expect(readFileSync(path.join(repoRoot, 'wip'), 'utf8')).toBe('human draft');
  else expect(git(repoRoot, 'show', 'main:release-note.ok')).toBe('ok');
});

test('a worker reconsiders a question before the owner sees it, and the owner gets its pictures and answers', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('owner-question-');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const picture = path.join(homeDir, 'one.png');
  writeFileSync(picture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
  const ask = (body: string, quickReplies: string[]) => ['```shipbox-worker', JSON.stringify({
    version: 1, action: 'needs_info', needsInfo: { audience: 'owner', body, quickReplies },
  }), '```'].join('\n');
  const fake = mockAcp(({ cwd, turn }) => {
    if (turn === 1) return { text: ask('主干有个旧文档挡住上线，要一并删掉吗？', []) };
    if (turn === 2) {
      commit(cwd, 'index.ts', 'done');
      return { text: deliver('已改好。') };
    }
    return { text: ask(`先看方案，代码没动。\n![方案一](${picture})`, ['用方案一', '用方案二']) };
  });
  const mgr = new AcpWorkerManager({
    homeDir, logger: silentLogger, execCmd: defaultExecCmd, spawnImpl: fake.spawnImpl, executionResolver, highRiskReview: false, shipCommand: 'true',
  });
  const run = async (id: string) => (await mgr.runWorkOrder(
    store.seed(id, 'queued', { triageRoute: 'auto_acp' }), { repoRoot, store, logger: silentLogger, allowAutoShip: true },
  )).workOrder;

  expect(await run('wo_blocked')).toMatchObject({ status: 'shipped' });
  expect(store.listWorkOrderEvents('wo_blocked').some(e => e.kind === 'owner_asked')).toBeFalse();

  const design = await run('wo_design');
  expect(design).toMatchObject({ status: 'needs_human', nextStep: { kind: 'owner' }, pendingQuestion: { quickReplies: ['用方案一', '用方案二'] } });
  expect(fake.prompts).toHaveLength(4);
  rmSync(picture);
  const url = /!\[方案一\]\((\/api\/work-orders\/wo_design\/note-assets\/[^)]+)\)/.exec(design.nextStep!.issue)?.[1];
  using api = controlApi(store, { homeDir });
  const shown = await fetch(api.url + url);
  expect([shown.status, shown.headers.get('content-type')]).toEqual([200, 'image/png']);
  expect((await fetch(`${api.url}/api/work-orders/wo_design/note-assets/..%2F..%2F..%2Frepo/index.ts`)).status).toBe(404);
});

test.each(['note', 'discussion', 'offline', 'other app', 'late instruction'])('a runner switch protects owner context and rechecks the recipient (%s)', async scenario => {
  using store = new TestStore();
  const homeDir = makeTempDir('private-history-');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const order = store.seed('history', 'queued', {
    workerRunner: 'codex', acpSessionId: 'previous', primaryThreadId: 'fb', threadIds: ['fb'],
  });
  const privateText = '核对未公开的分成方案，先报告。';
  if (scenario === 'discussion') store.discussions.ask({ workOrderId: order.id, question: privateText });
  else store.operatorNotes.markDelivered(store.operatorNotes.add(order.id, privateText).id, 'live');
  const needsInfo = {
    body: '分成方案如何计算？', audience: scenario === 'discussion' ? 'owner' : 'reporter',
    standard: scenario === 'note' || scenario === 'discussion' ? undefined : '提成标准',
  };
  const fake = mockAcp(() => ({
    text: ['```shipbox-worker', JSON.stringify({ version: 1, action: 'needs_info', needsInfo }), '```'].join('\n'),
  }));
  let replies = 0;
  const client = inbox({
    getFeedback: async id => {
      if (fake.prompts.length) {
        if (scenario === 'offline') return null;
        if (scenario === 'other app') return makeFeedback(id, { appId: 'elsewhere', source: 'user' });
        if (scenario === 'late instruction') store.operatorNotes.add(order.id, '先别问客户。');
      }
      return makeFeedback(id, { source: 'user' });
    },
    replyFeedback: async () => { replies++; return true; },
  });
  const mgr = new AcpWorkerManager({ homeDir, spawnImpl: fake.spawnImpl, executionResolver });
  try {
    const { workOrder } = await mgr.runWorkOrder(order, {
      repoRoot, store, runner: 'agy-acp', inbox: client, autoReplyNeedsInfo: true, logger: silentLogger,
    });
    expect(fake.prompts[0]?.promptText).toContain(privateText);
    expect(fake.prompts).toHaveLength(1);
    expect(replies).toBe(0);
    expect(workOrder).toMatchObject({ status: 'needs_human', workerRunner: 'agy-acp' });
  } finally {
    await mgr.dispose();
  }
});

test('raising the worker cap wakes queued jobs but never allows concurrent deployments', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('concurrency-');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const first = Promise.withResolvers<void>(), all = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const fake = mockAcp(async ({ cwd, turn, promptText }) => {
    if (turn === 1) first.resolve();
    if (turn === 3) all.resolve();
    await gate.promise;
    for (const name of ['a', 'b']) {
      if (promptText.includes('workOrder=wo_par_' + name + ' ')) commit(cwd, name, name);
    }
    return { text: deliver('已完成修改。') };
  });
  let active = 0, peak = 0, deployments = 0;
  const accountLoads: number[] = [];
  const mgr = new AcpWorkerManager({
    homeDir, logger: silentLogger, highRiskReview: false, maxConcurrentWorkers: 1,
    executionResolver({ activeSlotCounts }) {
      accountLoads.push(activeSlotCounts?.get(1) ?? 0);
      return executionResolver();
    },
    spawnImpl: fake.spawnImpl, shipCommand: 'mock-deploy',
    execCmd: async (cmd, args, opts) => {
      if (cmd !== 'sh' || args[1] !== 'mock-deploy') return defaultExecCmd(cmd, args, opts);
      peak = Math.max(peak, ++active);
      deployments++;
      await Bun.sleep(40);
      active--;
      return { exitCode: 0, stdout: 'deployed', stderr: '' };
    },
  });
  const jobs = ['a', 'b', 'noop'].map(name => mgr.runWorkOrder(
    store.seed('wo_par_' + name, 'queued', { triageRoute: 'auto_acp' }),
    { repoRoot, store, logger: silentLogger, allowAutoShip: true },
  ));
  await first.promise;
  expect(store.getWorkOrder('wo_par_b')?.status).toBe('queued');
  mgr.setMaxConcurrentWorkers(3);
  await all.promise;
  mgr.setMaxConcurrentWorkers(1);
  gate.resolve();
  const orders = (await Promise.all(jobs)).map(r => r.workOrder);
  expect(orders.map(o => o.status)).toEqual(['shipped', 'shipped', 'ready_review']);
  expect(orders.every(o => !o.worktreePath)).toBeTrue();
  expect(accountLoads).toEqual([0, 1, 2]);
  expect([peak, deployments]).toEqual([1, 2]);
  for (const name of ['a', 'b']) expect(git(repoRoot, 'show', 'main:' + name)).toBe(name);
});

test('AGY never associates the old session with a replacement account, even when it cannot start', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('account-switch-');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const order = store.seed('account-switch', 'queued');
  const snapshot = () => {
    const { accountSlot, acpSessionId, sessionRef } = store.getWorkOrder(order.id)!;
    const run = store.runs.list(order.id).at(-1)!;
    return [accountSlot, acpSessionId, sessionRef, run.accountSlot, run.acpSessionId];
  };
  const states: ReturnType<typeof snapshot>[] = [];
  const fake = mockAcp(({ cwd }) => {
    states.push(snapshot());
    writeFileSync(path.join(cwd, 'draft'), 'first account');
    return { text: '⚠ Quota exceeded for Gemini on slot 1.' };
  }, { onNewSession({ spawnIndex }) {
    if (spawnIndex === 1) return null;
    states.push(snapshot());
    return 'second session unavailable';
  } });
  const mgr = new AcpWorkerManager({
    homeDir, logger: silentLogger, spawnImpl: fake.spawnImpl,
    executionResolver: ({ excludeSlots }) => ({ bin: '/mock/agy', slot: excludeSlots?.has(1) ? 2 : 1 }),
  });
  try {
    const { workOrder } = await mgr.runWorkOrder(order, { repoRoot, store, logger: silentLogger, workerModel: 'gemini-test' });
    const first = fake.sessions[0]!;
    expect(first).toBeTruthy();
    expect(states).toEqual([[1, first, first, 1, first], [2, null, null, 2, null]]);
    expect(snapshot()).toEqual([2, null, null, 2, null]);
    expect(workOrder.workerError).toContain('second session unavailable');
    expect(readFileSync(path.join(workOrder.worktreePath!, 'draft'), 'utf8')).toBe('first account');
  } finally {
    await mgr.dispose();
  }
});

test('a quota failure retries only the independent review and its verdict still gates shipping', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('review-');
  const repoRoot = path.join(homeDir, 'repo');
  const original = initGitRepo(repoRoot);
  const fake = mockAcp(({ cwd, turn }) => {
    if (turn === 1) {
      commit(cwd, 'schema.sql', 'ALTER TABLE orders ADD COLUMN note TEXT;');
      return { text: deliver('已新增备注字段。') };
    }
    if (turn === 2) return { text: '⚠ Third-party quota reached. Please switch to Gemini models.' };
    return { text: 'RISK_REVIEW_VERDICT: BLOCK: missing tenant check' };
  });
  const models: string[] = [];
  const mgr = new AcpWorkerManager({
    homeDir, logger: silentLogger, spawnImpl: fake.spawnImpl, highRiskReviewModel: 'claude-sonnet-test',
    executionResolver({ purpose, model }) { models.push(purpose + ':' + model); return executionResolver(); },
  });
  const order = store.seed('review', 'queued', { triageRoute: 'auto_acp' });
  const { workOrder } = await mgr.runWorkOrder(order, {
    repoRoot, store, logger: silentLogger, allowAutoShip: true, workerModel: 'gemini-test',
  });
  expect(models).toEqual(['worker:gemini-test', 'review:claude-sonnet-test', 'review:gemini-test']);
  expect(fake.spawns.map(s => s.cmd.includes('--dangerously-skip-permissions'))).toEqual([true, false, false]);
  expect(new Set(fake.sessions).size).toBe(3);
  expect(fake.prompts[2].promptText).toBe(fake.prompts[1].promptText);
  expect(workOrder.workerError).toContain('missing tenant check');
  expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(original);
});

test('high-risk review fails over across disabled Gemini slots and falls back on quota without re-running worker', async () => {
  const tosDisabled = '⚠ This service has been disabled in this account for violation of Terms of Service.';
  // Case 1: slot 4 disabled for Gemini review model -> retries review on slot 5 and ships cleanly
  {
    using store = new TestStore();
    const homeDir = makeTempDir('review-slot-failover-');
    const repoRoot = path.join(homeDir, 'repo');
    initGitRepo(repoRoot);
    const fake = mockAcp(({ cwd, turn }) => {
      if (turn === 1) {
        commit(cwd, 'schema.sql', 'ALTER TABLE orders ADD COLUMN tag TEXT;');
        return { text: deliver('已新增标签字段。') };
      }
      if (turn === 2) return { text: tosDisabled };
      return { text: 'RISK_REVIEW_VERDICT: PASS' };
    });
    const resolved: string[] = [];
    const mgr = new AcpWorkerManager({
      homeDir, logger: silentLogger, spawnImpl: fake.spawnImpl, highRiskReviewModel: 'gemini-4-carbon-high',
      executionResolver({ purpose, model, excludeSlots }) {
        const candidates = purpose === 'review' ? [4, 5] : [1];
        const slot = candidates.find(s => !excludeSlots?.has(s));
        if (!slot) return { exhausted: true, exhaustedReason: new QuotaExhaustedError(model, null).message };
        resolved.push(`${purpose}:${model}@${slot}`);
        return { slot, bin: 'agy', env: { AGY_ACCOUNT_SLOT: String(slot) } };
      },
    });
    const order = store.seed('review-failover', 'queued', { triageRoute: 'auto_acp' });
    const { workOrder } = await mgr.runWorkOrder(order, {
      repoRoot, store, logger: silentLogger, allowAutoShip: true, workerModel: 'gemini-example-medium',
    });
    expect(resolved).toEqual([
      'worker:gemini-example-medium@1',
      'review:gemini-4-carbon-high@4',
      'review:gemini-4-carbon-high@5',
    ]);
    expect(fake.spawns.map(s => s.cmd.includes('--dangerously-skip-permissions'))).toEqual([true, false, false]);
    expect(workOrder.status).toBe('shipped');
    await mgr.dispose();
  }

  // Case 2: all review slots disabled -> leaves order in ready_review without re-running worker
  {
    using store = new TestStore();
    const homeDir = makeTempDir('review-all-disabled-');
    const repoRoot = path.join(homeDir, 'repo');
    initGitRepo(repoRoot);
    const fake = mockAcp(({ cwd, turn }) => {
      if (turn === 1) {
        commit(cwd, 'schema.sql', 'ALTER TABLE orders ADD COLUMN tag TEXT;');
        return { text: deliver('已新增标签字段。') };
      }
      return { text: tosDisabled };
    });
    const mgr = new AcpWorkerManager({
      homeDir, logger: silentLogger, spawnImpl: fake.spawnImpl, highRiskReviewModel: 'gemini-4-carbon-high',
      executionResolver({ purpose, model, excludeSlots }) {
        const candidates = purpose === 'review' ? [4] : [1];
        const slot = candidates.find(s => !excludeSlots?.has(s));
        if (!slot) return { exhausted: true, exhaustedReason: new QuotaExhaustedError(model, null).message };
        return { slot, bin: 'agy', env: { AGY_ACCOUNT_SLOT: String(slot) } };
      },
    });
    const order = store.seed('review-all-disabled', 'queued', { triageRoute: 'auto_acp' });
    const { workOrder } = await mgr.runWorkOrder(order, {
      repoRoot, store, logger: silentLogger, allowAutoShip: true, workerModel: 'gemini-example-medium',
    });
    expect(fake.spawns.map(s => s.cmd.includes('--dangerously-skip-permissions'))).toEqual([true, false]);
    expect(workOrder.status).toBe('ready_review');
    expect(workOrder.workerSummary).toContain('service has been disabled');
    await mgr.dispose();
  }

  // Case 3: Gemini review model quota exhaustion on single slotless resolver falls back to session model
  {
    using store = new TestStore();
    const homeDir = makeTempDir('review-gemini-quota-fallback-');
    const repoRoot = path.join(homeDir, 'repo');
    initGitRepo(repoRoot);
    const fake = mockAcp(({ cwd, turn }) => {
      if (turn === 1) {
        commit(cwd, 'schema.sql', 'ALTER TABLE orders ADD COLUMN tag TEXT;');
        return { text: deliver('已新增标签字段。') };
      }
      if (turn === 2) return { text: '⚠ Quota exceeded for model.' };
      return { text: 'RISK_REVIEW_VERDICT: PASS' };
    });
    const models: string[] = [];
    const mgr = new AcpWorkerManager({
      homeDir, logger: silentLogger, spawnImpl: fake.spawnImpl, highRiskReviewModel: 'gemini-4-carbon-high',
      executionResolver({ purpose, model }) { models.push(`${purpose}:${model}`); return { slot: null, bin: 'agy' }; },
    });
    const order = store.seed('review-gemini-fallback', 'queued', { triageRoute: 'auto_acp' });
    const { workOrder } = await mgr.runWorkOrder(order, {
      repoRoot, store, logger: silentLogger, allowAutoShip: true, workerModel: 'gemini-test',
    });
    expect(models).toEqual([
      'worker:gemini-test',
      'review:gemini-4-carbon-high',
      'review:gemini-4-carbon-high',
      'review:gemini-test',
    ]);
    expect(workOrder.status).toBe('shipped');
    await mgr.dispose();
  }
});

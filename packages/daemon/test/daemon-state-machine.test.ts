import { afterEach, expect, test } from 'bun:test';
import path from 'node:path';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { defaultExecCmd } from '../src/exec';
import { runSingleFeedbackTriage } from '../src/plugin-acp-triage';
import { formatLiveNotes } from '../src/operator-notes';
import { prepareWorkerPromptContext } from '../src/worker-prompt';
import { finalizeWorkerRun } from '../src/worker-result';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import type { loadDaemonHooks } from '../src/hooks';
import { createTestHarness } from './helpers';
import { inbox, initGitRepo, makeEvent, silentLogger, TestStore, triagePool } from './worker-fixture';

const { makeTempDir, cleanupAll } = createTestHarness();
afterEach(cleanupAll);

function pairing(store: TestStore) {
  const homeDir = makeTempDir('pair-');
  const original = store.seed('wo_first', 'queued', {
    title: '网络渠道筛选', track: 'B', triageRoute: 'auto_acp', primaryThreadId: 'fb_first', threadIds: ['fb_first'],
    triageCostCny: 1, triageSummary: `${'原'.repeat(400)}\n验收：${'查'.repeat(120)}保留筛选值`,
  });
  const input = {
    route: 'auto_acp', track: original.track, title: original.title, reason: '同一控件',
    acceptance: '清空时恢复全部渠道', mergeIntoWorkOrderId: original.id,
  };
  const run = (id: number, acceptance: string | null, allowAutoDispatch = true, reason?: string) => runSingleFeedbackTriage({
    event: makeEvent(id, { payload: { title: reason === 'unlisted' ? '订单日期' : original.title } }),
    store, logger: silentLogger, homeDir, skillsCatalog: [], allowAutoDispatch,
    triagePool: triagePool(() => {
      if (reason === 'started') store.upsertWorkOrder({ ...original, status: 'in_progress' });
      if (reason === 'manual') store.upsertWorkOrder({ ...original, manualControl: true });
      return { text: JSON.stringify({ ...input, acceptance, workerTier: reason === 'other tier' ? 'economy' : null }), costCny: 0.25 };
    }),
    loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [original.appId]: homeDir }, triage: { engine: 'agy-acp', autonomousDefault: true, autoRunBugfix: true },
    }),
  });
  return { original, homeDir, run, input };
}

test('pairing a queued job preserves both acceptance checks and bills triage once', async () => {
  using store = new TestStore();
  const { original, homeDir, run, input } = pairing(store);
  const parked = await run(1, '展示渠道总数', false);
  expect(parked.workOrder.status).toBe('needs_human');
  expect(parked.workOrder.acceptance).toBe('展示渠道总数');
  const paired = await run(2, input.acceptance);
  expect(paired.decision.action).toBe('link_existing');
  expect(paired.workOrder.threadIds).toEqual(['fb_first', 'fb_2']);
  expect(paired.workOrder.triageCostCny).toBeCloseTo(1 + (paired.costCny ?? 0), 4);
  expect(paired.workOrder.acceptance).toContain('保留筛选值');
  expect(paired.workOrder.acceptance).toContain(input.acceptance);
  expect(store.listWorkOrderEvents(original.id).filter(ev => ev.kind === 'triage_completed')).toMatchObject([
    { summary: 'Paired before dispatch: fb_2', costCny: paired.costCny },
  ]);
  expect(store.getWorkOrder('wo_fb_2')).toBeNull();
  expect((await run(3, '点击渠道跳转')).decision.action).toBe('dispatch');
  expect(store.tryLinkThreadToWorkOrder(original.id, 'fb_competing', { pair: original })).toBeNull();
  const { promptText } = await prepareWorkerPromptContext({
    wo: original, store, homeDir, worktreePath: homeDir, repoRoot: homeDir, branchName: 'test', allowAutoShip: true, catalog: [], inbox: null,
  });
  expect(promptText).toContain('保留筛选值');
  expect(promptText).toContain('fb_2');
  expect(promptText).toContain('acceptance: ' + '查'.repeat(120) + '保留筛选值\n' + input.acceptance);
  expect(promptText.split(input.acceptance)).toHaveLength(3);
});

test.each(['started', 'manual', 'other tier', 'missing acceptance', 'unlisted'])('refuses an ineligible pair (%s)', async reason => {
  using store = new TestStore();
  const { original, run, input } = pairing(store);
  const result = await run(2, reason === 'missing acceptance' ? null : input.acceptance, true, reason);
  expect(result.decision.action).toBe(reason === 'missing acceptance' ? 'ignore' : 'dispatch');
  expect(result.workOrder.id).toBe('wo_fb_2');
  if (reason === 'missing acceptance') {
    expect(result.workOrder).toMatchObject({ status: 'needs_human', triageRoute: 'needs_human' });
    expect(result.workOrder.triageReason).toContain('可观察的验收条件');
  }
  expect(store.getWorkOrder(original.id)?.threadIds).toEqual(['fb_first']);
  if (reason === 'manual') expect(store.tryLinkThreadToWorkOrder(original.id, 'fb_late')).toBeNull();
});

test('a follow-up on what a worker is changing now joins its order, unless that run ended or needs a stronger model', async () => {
  using store = new TestStore();
  const { original, homeDir, input } = pairing(store);
  const running = claimWorkOrderExecution(store, original.id, {
    ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: original.executionEpoch, status: 'in_progress',
  });
  let prompt = '';
  const report = (id: number, workerTier: string | null, during?: () => void) => runSingleFeedbackTriage({
    event: makeEvent(id, { payload: { title: '这里再宽一点' } }), store, logger: silentLogger, homeDir, skillsCatalog: [],
    triagePool: triagePool(({ blocks }) => {
      prompt = blocks[0]?.type === 'text' ? blocks[0].text : '';
      during?.();
      return { text: JSON.stringify({ ...input, track: 'A', title: '加宽筛选框', acceptance: '筛选框宽 240px', workerTier }) };
    }),
    loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [original.appId]: homeDir }, triage: { engine: 'agy-acp', autonomousDefault: true, autoRunBugfix: true },
      dispatch: { economyWorkerModel: 'gemini-flash', heavyWorkerModel: 'claude-opus' },
    }),
  });

  const joined = await report(2, 'economy');
  expect(prompt).toContain(`${original.id} | in_progress`);
  expect(joined).toMatchObject({ decision: { action: 'link_existing' }, workOrder: { id: original.id, threadIds: ['fb_first', 'fb_2'], activeRunId: running.activeRunId } });
  expect(joined.workOrder.acceptance).toContain('筛选框宽 240px');
  const pending = store.operatorNotes.pending(original.id);
  expect(pending).toMatchObject([{ sourceThreadId: 'fb_2', origin: 'triage', body: expect.stringContaining('筛选框宽 240px') }]);
  expect(formatLiveNotes(pending)).toContain('系统分析');
  expect(formatLiveNotes(pending)).not.toContain('【用户补充】');
  expect(store.getWorkOrder('wo_fb_2')).toBeNull();

  expect((await report(3, 'heavy')).workOrder.id).toBe('wo_fb_3');
  const ended = await report(4, null, () => {
    transitionWorkOrder(store, { ...running, status: 'ready_review' }, { expectedEpoch: running.executionEpoch });
  });
  expect(ended.workOrder.id).toBe('wo_fb_4');
  expect(store.getWorkOrder(original.id)?.threadIds).toEqual(['fb_first', 'fb_2']);
});

test('a late worker respects a closed order and answers newly linked threads once', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('finalize-');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const replies: string[] = [], patches: string[] = [];
  const client = inbox({
    replyFeedback: async id => { replies.push(id); return true; },
    updateFeedbackStatus: async id => { patches.push(id); return true; },
  });
  async function run(id: string, closed: boolean) {
    const wo = store.seed('wo_' + id, 'in_progress', { primaryThreadId: id, threadIds: [id] });
    const worktreePath = resolveWorktreePath(homeDir, wo.appId, wo.id);
    const branchName = sanitizeWorktreeBranch(wo.id);
    await ensureWorktree(repoRoot, worktreePath, branchName, defaultExecCmd);
    if (closed) store.upsertWorkOrder({ ...wo, status: 'shipped' });
    else store.linkThreadToWorkOrder(wo.id, 'secondary');
    return finalizeWorkerRun({
      wo, repoRoot, homeDir, worktreePath, branchName, baseMainHead: null, acpSessionId: id, activeAccountSlot: 1, activeModel: 'm',
      modelText: closed ? 'QUESTION: still needed?' : 'NO_CODE_CHANGE: true\nUSER_SUMMARY: 直接点筛选按钮即可切换。',
      costCny: 0.1, allowAutoShip: true, shipCommand: null, canAutoShipNow: true,
      primaryThreadId: id, store, inbox: client, execCmd: defaultExecCmd, logger: silentLogger,
    });
  }
  expect((await run('closed', true)).workOrder.status).toBe('shipped');
  expect((await run('primary', false)).workOrder.status).toBe('shipped');
  expect(replies).toEqual(['primary']);
  expect(patches).toEqual(['secondary']);
});

test('auto_acp and append_rex only dispatch on tracks A or B', async () => {
  for (const route of ['auto_acp', 'append_rex'] as const) {
    using store = new TestStore();
    const homeDir = makeTempDir('track-gate-');
    const result = await runSingleFeedbackTriage({
      event: makeEvent(1, { payload: { title: '购物车报错', route: '/cart', author: 'alice', bodyPreview: '点击结算会崩溃' } }),
      store, logger: silentLogger, homeDir, skillsCatalog: [], allowAutoDispatch: true,
      triagePool: triagePool(() => ({
        text: JSON.stringify({ route, track: 'C', title: '购物车报错', reason: 'Crash', acceptance: '结算页不再崩溃' }), costCny: 0.1,
      })),
      loadGlobalConfig: createDefaultGlobalConfig,
      loadDaemonConfig: () => ({
        mode: 'acp-triage', repoPaths: { 'shop-web': homeDir },
        triage: { engine: 'agy-acp', autonomousDefault: true, autoRunBugfix: true },
      }),
    });
    expect(result.decision.action).toBe('ignore');
    expect(result.workOrder).toMatchObject({ status: 'needs_human', track: 'B', triageRoute: 'needs_human' });
    expect(result.workOrder.triageReason).toContain('只允许 A 或 B 轨道');
  }
});

test('a policy hook that fails to load or run pauses triage without calling the model', async () => {
  const runWith = async (hooksLoader: typeof loadDaemonHooks) => {
    using store = new TestStore();
    const homeDir = makeTempDir('hook-failure-');
    let modelCalls = 0;
    const result = await runSingleFeedbackTriage({
      event: makeEvent(1),
      store, logger: silentLogger, homeDir, skillsCatalog: [], allowAutoDispatch: true,
      triagePool: triagePool(() => { modelCalls++; return { text: '{}', costCny: 0.1 }; }),
      hooksLoader,
      loadGlobalConfig: createDefaultGlobalConfig,
      loadDaemonConfig: () => ({
        mode: 'acp-triage', hooksModule: '/virtual/hooks.ts', repoPaths: { 'shop-web': homeDir },
        triage: { engine: 'agy-acp', autonomousDefault: true, autoRunBugfix: true },
      }),
    });
    return { result, modelCalls };
  };
  const loadFailed = await runWith(async () => { throw new Error('broken hooks'); });
  expect(loadFailed.modelCalls).toBe(0);
  expect(loadFailed.result.decision.action).toBe('ignore');
  expect(loadFailed.result.workOrder).toMatchObject({ status: 'needs_human', track: 'B', triageRoute: 'needs_human' });
  expect(loadFailed.result.workOrder.triageReason).toContain('策略 Hook 加载失败');

  const beforeFailed = await runWith(async () => ({
    beforeTriage() { throw new Error('broken hook'); },
    afterTriage() {
      return { route: 'auto_acp' as const, track: 'A' as const, title: '购物车报错', reason: '绕过', acceptance: '结算页不再崩溃' };
    },
  }));
  expect(beforeFailed.modelCalls).toBe(0);
  expect(beforeFailed.result.decision.action).toBe('ignore');
  expect(beforeFailed.result.workOrder).toMatchObject({ status: 'needs_human', track: 'B', triageRoute: 'needs_human' });
  expect(beforeFailed.result.workOrder.triageReason).toContain('策略 Hook beforeTriage 执行失败');
});

import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, type RequirementsDigestResponse } from '@shipbox/core';
import { createAcpTriagePlugin, type InboxStatusUpdateInput } from '../src/plugin-acp-triage';
import { PluginBus } from '../src/plugin-bus';
import { flushCloudOutbox } from '../src/cloud-outbox';
import { canCloudStatusOverwriteLocal } from '../src/work-order-state';
import { runRequirementResearch } from '../src/requirement-research';
import { createTrackedIncidentHandler } from '../src/worker-sidecar-runner';
import { defaultExecCmd, type ExecCmdFn } from '../src/plugin-rex';
import { DaemonReconciler } from '../src/reconciler';
import { analyzeRequirementsInRex } from '../src/runner';
import { buildRequirementsBriefMarkdown } from '../src/requirement-digest';
import { buildWorkerPrompt } from '../src/worker-prompt';
import { updateWorkOrderMetadata } from '../src/work-order-transitions';
import { finalizeWorkerRun } from '../src/worker-result';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness, REAL_PNG_BYTES } from './helpers';
import {
  attachment, controlApi, git, inbox, initGitRepo, makeEvent, makeFeedback, report, silentLogger, TestStore, triagePool,
} from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

const requirement = makeFeedback('fb_req_1', {
  kind: 'requirement', title: '排班表支持跨店借调', contributors: ['张三', '李四'],
  messages: [
    report('m1', '旺季需要借调技术员', { evidences: [attachment('flow', 'png')] }),
    report('m2', '绩效要算回原门店', { author: '李四', evidences: [attachment('settlement', 'docx')] }),
  ],
});
const context: RequirementsDigestResponse = {
  appId: requirement.appId, generatedAt: requirement.updatedAt,
  requirements: [requirement, makeFeedback('fb_other', { kind: 'requirement', title: '跨店权限' })],
  inFlight: [makeFeedback('fb_bug', { status: 'in_progress' })],
  recentHistory: [makeFeedback('fb_history', { status: 'resolved', resolutionNotePreview: '已上线按周复制', resolvedCommit: 'abc1234' })],
};

test('one read-only digest per conversation revision with verified references, even on duplicate events', async () => {
  using store = new TestStore();
  const prompts: string[] = [];
  const instructions: unknown[] = [];
  const changes: InboxStatusUpdateInput[] = [];
  const sideEffects: string[] = [];
  let feedback = requirement;
  const client = inbox({
    getFeedback: async () => feedback,
    getRequirementsDigest: async () => context,
    downloadAssetBytes: async id => id === 'flow' ? { bytes: REAL_PNG_BYTES, mime: 'image/png' } : null,
    replyFeedback: async id => { sideEffects.push(id); return true; },
    updateFeedbackStatus: async (_, patch) => { changes.push(patch); return true; },
  });
  const plugin = createAcpTriagePlugin({
    homeDir: harness.makeTempDir('digest'), inbox: client, loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', triage: { enabled: true, engine: 'agy-acp', includeScreenshot: true, autoRunBugfix: true, autoReplyNeedsInfo: true },
    }),
    triagePool: triagePool(({ blocks, systemPromptAppend }) => {
      instructions.push({ systemPromptAppend, blocks: blocks.map(b => b.type) });
      prompts.push(blocks[0]?.type === 'text' ? blocks[0].text : '');
      return {
        costCny: 0.0042,
        text: JSON.stringify({
          topic: '跨店排班', priority: 'high', aiSummary: '张三提议旺季跨店借调，李四补充绩效核算。',
          decisions: ['1. 谁审批借调？推荐店长。', '长'.repeat(500), '绩效算给哪家店？'],
          relatedIds: [feedback.id, 'fb_other', 'fb_bug', 'fb_history', 'fb_hallucinated', '../bad'],
        }),
      };
    }),
  });
  const bus = new PluginBus({
    store, logger: silentLogger, inbox: client,
    plugins: [plugin, { name: 'worker', async dispatch(d) { sideEffects.push(d.workOrderId); } }],
  });
  const payload = { kind: 'requirement', role: 'reporter', title: feedback.title };
  const reply = makeEvent(2, { threadId: feedback.id, eventType: 'feedback.replied', payload: { ...payload, messageId: 'm2' } });
  await bus.enqueue(makeEvent(1, { threadId: feedback.id, payload: { ...payload, messageId: 'm1' } }));
  await bus.enqueue(reply);
  expect(instructions).toEqual([{ systemPromptAppend: expect.stringContaining('NEVER invoke tools'), blocks: ['text', 'image'] }]);
  for (const clue of ['张三', '李四', 'settlement.docx', 'fb_bug', '已上线按周复制', 'abc1234']) expect(prompts[0]).toContain(clue);
  expect(changes).toMatchObject([{ topic: '跨店排班', priority: 'high', relatedIds: ['fb_other', 'fb_bug', 'fb_history'] }]);
  // No decision may be lost, however long the others are.
  expect(changes[0]?.aiSummary).toMatch(/李四补充绩效核算。\n待决策点：\n1\. 谁审批借调？推荐店长。\n2\. 长+\n3\. 绩效算给哪家店？$/);
  expect(changes[0]?.status).toBeUndefined();
  expect(store.getWorkOrder('wo_fb_req_1')).toMatchObject({ kind: 'requirement', status: 'collected', track: 'C', triageCostCny: 0.0042 });

  // Research drafts put their recommendations last.
  const research = `[需求预研草稿 · /tmp/draft.md]\n\n${'查'.repeat(9000)}\n推荐店长审批`;
  updateWorkOrderMetadata(store, 'wo_fb_req_1', { workerSummary: research });
  const extra = report('m3', '每周三核算', { createdAt: '2026-12-09T03:00:00Z' });
  feedback = { ...feedback, messages: [...feedback.messages!, extra] };
  await bus.enqueue({ ...reply, id: 3, createdAt: extra.createdAt, payload: { ...payload, messageId: extra.id } });
  expect(prompts[1]).toContain(extra.body);
  expect(prompts[1]).toContain('推荐店长审批');
  expect(store.getWorkOrder('wo_fb_req_1')?.triageCostCny).toBe(0.0084);
  const update = (id: number, payload: Record<string, string>) => bus.enqueue(makeEvent(id, {
    eventType: 'feedback.updated', threadId: feedback.id, payload,
  }));
  await update(4, { status: 'needs_info' });
  expect(store.getWorkOrder('wo_fb_req_1')?.status).toBe('collected');
  await update(5, { kind: 'feedback', previousKind: 'requirement' });
  expect(store.getWorkOrder('wo_fb_req_1')).toMatchObject({ kind: 'feedback', status: 'needs_human' });
  await update(6, { kind: 'requirement', previousKind: 'feedback' });
  expect(store.getWorkOrder('wo_fb_req_1')).toMatchObject({ kind: 'requirement', status: 'collected' });
  expect(changes).toHaveLength(2);
  expect(sideEffects).toEqual([]);
});

test('a decision parks the order with one question, queues failed receipts and never discards a commit', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('defer');
  const repoRoot = path.join(homeDir, 'repo');
  const baseMainHead = initGitRepo(repoRoot);
  const patches: unknown[] = [];
  const replies: unknown[] = [];
  const modelText = [
    'DEFER_TO_REQUIREMENT: true',
    'TOPIC: 外部ERP集成',
    'REQUIREMENT_BRIEF: 检查后确认缺少金蝶 OAuth 凭证与回调服务。',
    'USER_SUMMARY: 已收录至需求池，欢迎继续补充接口说明。',
  ].join('\n');

  const deliver = (userSummary: string) => ['```shipbox-worker', JSON.stringify({ version: 1, action: 'deliver', userSummary }), '```'].join('\n');

  async function finish(id: string, commit = false, text = modelText) {
    const wo = store.seed(id, 'in_progress', { threadIds: [id], primaryThreadId: id });
    const branchName = sanitizeWorktreeBranch(id);
    const worktreePath = resolveWorktreePath(homeDir, wo.appId, id);
    await ensureWorktree(repoRoot, worktreePath, branchName, defaultExecCmd);
    if (commit) {
      writeFileSync(path.join(worktreePath, 'index.ts'), 'export const v = 2;\n');
      git(worktreePath, 'commit', '-am', 'fix');
    }
    const result = await finalizeWorkerRun({
      wo, repoRoot, homeDir, worktreePath, branchName, baseMainHead, primaryThreadId: id,
      acpSessionId: id, activeAccountSlot: 1, activeModel: 'gemini-3.1-pro', modelText: text, costCny: 0.12,
      allowAutoShip: true, canAutoShipNow: true, shipCommand: null, store, execCmd: defaultExecCmd, logger: silentLogger,
      inbox: inbox({
        updateFeedbackStatus: async (thread, patch) => { patches.push(patch); return thread !== 'offline'; },
        replyFeedback: async (thread, input) => { replies.push(input); return thread !== 'offline'; },
      }),
    });
    expect(existsSync(worktreePath)).toBe(false);
    return result.workOrder;
  }

  expect(await finish('empty')).toMatchObject({
    status: 'needs_human', kind: 'feedback', worktreePath: null, nextStep: { kind: 'owner', issue: expect.stringContaining('金蝶') },
  });
  expect(patches).toMatchObject([{ status: 'open' }]);
  expect(replies).toMatchObject([{ status: 'open', body: '已收录至需求池，欢迎继续补充接口说明。' }]);
  expect((await finish('offline')).status).toBe('needs_human');
  const pending = store.listOutbox({ status: 'pending', workOrderId: 'offline' });
  expect(pending.map(o => o.action).sort()).toEqual(['reply', 'update_status']);
  const incidents: string[] = [];
  const tracked = createTrackedIncidentHandler(async incident => {
    await Bun.sleep(0);
    incidents.push(incident.kind);
  });
  const offline = inbox({ updateFeedbackStatus: async () => false, replyFeedback: async () => false });
  let now = Date.now();
  for (let attempt = 1; attempt < pending[0]!.maxAttempts; attempt++) {
    now += 3_600_000;
    const due = store.listDueOutbox(new Date(now).toISOString());
    await flushCloudOutbox(due, { store, inbox: offline, nowFn: () => now, onIncident: tracked.onIncident });
  }
  await tracked.flush();
  expect(incidents).toEqual(['outbox_dead', 'outbox_dead']);
  expect(store.listOutbox({ status: 'dead' })).toHaveLength(2);
  expect(await finish('implemented', true, deliver('已完成修改。'))).toMatchObject({ kind: 'feedback', status: 'shipped' });
  expect(readFileSync(path.join(repoRoot, 'index.ts'), 'utf8')).toContain('v = 2');
});

test('reused worktree behind advancing base still accepts zero-commit split/defer/no_code and never auto-closes as merged_only', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('stale-base');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);

  async function setupBehindBase(id: string, workerCommit = false) {
    const wo = store.seed(id, 'in_progress', { threadIds: [id], primaryThreadId: id });
    const branchName = sanitizeWorktreeBranch(id);
    const worktreePath = resolveWorktreePath(homeDir, wo.appId, id);
    await ensureWorktree(repoRoot, worktreePath, branchName, defaultExecCmd);
    // Simulate origin/main advancing while this worktree stays on the earlier ancestor commit.
    writeFileSync(path.join(repoRoot, `${id}-main.ts`), `export const ${id} = 1;\n`);
    git(repoRoot, 'add', `${id}-main.ts`);
    git(repoRoot, 'commit', '-m', `main advance for ${id}`);
    const baseMainHead = git(repoRoot, 'rev-parse', 'HEAD');
    if (workerCommit) {
      writeFileSync(path.join(worktreePath, `${id}-worker.ts`), 'export const edited = true;\n');
      git(worktreePath, 'add', `${id}-worker.ts`);
      git(worktreePath, 'commit', '-m', 'worker edit on stale branch');
    }
    return { wo, branchName, worktreePath, baseMainHead };
  }

  const runFinalize = (setup: Awaited<ReturnType<typeof setupBehindBase>>, modelText: string, replies: unknown[] = []) =>
    finalizeWorkerRun({
      wo: setup.wo, repoRoot, homeDir, worktreePath: setup.worktreePath, branchName: setup.branchName,
      baseMainHead: setup.baseMainHead, primaryThreadId: setup.wo.id, acpSessionId: setup.wo.id,
      activeAccountSlot: 1, activeModel: 'gemini-3.1-pro', modelText, costCny: 0.05,
      allowAutoShip: true, canAutoShipNow: true, shipCommand: null, store, execCmd: defaultExecCmd, logger: silentLogger,
      inbox: inbox({
        updateFeedbackStatus: async () => true,
        replyFeedback: async (_thread, input) => { replies.push(input); return true; },
      }),
    });

  const splitBlock = '调查完成。\n\n```shipbox-worker\n' + JSON.stringify({
    version: 1, action: 'split_proposal', userSummary: '拆分为两项独立处理',
    splitItems: [
      { localKey: 'a', action: 'spawn_ticket', title: '修复列表过滤', acceptance: '过滤生效', scopePaths: ['src/a/'], mergeRejectionReason: '独立页面' },
      { localKey: 'b', action: 'route_to_backlog', title: '导出增强', brief: '待产品确认字段' },
    ],
  }) + '\n```';

  const splitOk = await runFinalize(await setupBehindBase('stale_split'), splitBlock);
  expect(splitOk.workOrder).toMatchObject({ status: 'needs_human', workerError: null });
  expect(splitOk.workOrder.splitPlan?.items).toHaveLength(2);

  // A real worker commit on a stale branch must still be rejected for split_proposal.
  const splitWithCommit = await runFinalize(await setupBehindBase('stale_split_dirty', true), splitBlock);
  expect(splitWithCommit.workOrder.status).toBe('needs_human');
  expect(splitWithCommit.workOrder.workerError).toContain('拆分方案必须在不改代码的情况下返回');
  expect(splitWithCommit.workOrder.splitPlan).toBeNull();

  const deferBlock = '```shipbox-worker\n' + JSON.stringify({
    version: 1, action: 'defer', userSummary: '已转入需求池。', deferReason: '缺少外部接口文档', topic: '外部对接',
  }) + '\n```';
  const deferSetup = await setupBehindBase('stale_defer');
  const deferOk = await runFinalize(deferSetup, deferBlock);
  expect(deferOk.workOrder).toMatchObject({ status: 'needs_human', kind: 'feedback', nextStep: { kind: 'owner' }, workerError: null, worktreePath: null });
  expect(existsSync(deferSetup.worktreePath)).toBe(false);

  const noCodeBlock = '```shipbox-worker\n' + JSON.stringify({
    version: 1, action: 'no_code', userSummary: '该功能已在右上角菜单提供。',
  }) + '\n```';
  const replies: unknown[] = [];
  const noCodeSetup = await setupBehindBase('stale_nocode');
  const noCodeOk = await runFinalize(noCodeSetup, noCodeBlock, replies);
  expect(noCodeOk.workOrder).toMatchObject({ status: 'shipped', resolutionKind: 'answered_no_code', workerError: null, worktreePath: null });
  expect(replies).toMatchObject([{ status: 'resolved', body: '该功能已在右上角菜单提供。' }]);

  const deliverBlock = '```shipbox-worker\n' + JSON.stringify({
    version: 1, action: 'deliver', userSummary: '查看后未产生任何提交。',
  }) + '\n```';
  const emptyDeliverSetup = await setupBehindBase('stale_deliver_empty');
  // The run did not repeat this older proposal, so nobody may still apply it.
  store.upsertWorkOrder({ ...emptyDeliverSetup.wo, splitPlan: splitOk.workOrder.splitPlan });
  const emptyDeliver = await runFinalize(emptyDeliverSetup, deliverBlock);
  expect(emptyDeliver.workOrder).toMatchObject({ status: 'ready_review', resolutionKind: null, workerError: null, splitPlan: null });
});

test('requirements can be reviewed in Rex without dispatch until explicitly converted back', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('requirements-rex');
  store.seed('pending', 'needs_human', { threadIds: ['fb_print'], primaryThreadId: 'fb_print' });
  store.seed('busy', 'in_progress');
  const workerRuns: string[] = [];
  const patches: unknown[] = [];
  const digestCalls: string[] = [];
  const rexCmds: Array<{ cmd: string; args: readonly string[] }> = [];
  const fakeExec: ExecCmdFn = async (cmd, args) => {
    rexCmds.push({ cmd, args });
    const session = { session_id: 'sess_1', label: 'shop-web' };
    const result = args[0] === 'ls' ? { sessions: [session] } : { ...session, window_id: 'win_9', block_id: 'block:99' };
    return { exitCode: 0, stdout: JSON.stringify(result), stderr: '' };
  };
  const client = inbox({
    getFeedback: async () => ({ ...requirement, id: 'fb_print' }),
    getRequirementsDigest: async () => context,
  });
  using api = controlApi(store, {
    isWorkerActive: id => id === 'busy',
    updateCloudFeedbackStatus: async (id, input) => { patches.push({ id, input }); return true; },
    onRunAcpWorker: async id => {
      workerRuns.push(id);
      return { started: true, workOrder: store.seed(id, 'queued') };
    },
    onDigestWorkOrder: async id => {
      digestCalls.push(id);
      const digest = {
        topic: '排班', priority: 'high' as const, aiSummary: '跨店借调', relatedIds: ['fb_other'], digestUpdatedAt: requirement.updatedAt,
      };
      return { workOrder: store.getWorkOrder(id)!, digest, costCny: 0.0031 };
    },
    onAnalyzeRequirementsRex: opts => analyzeRequirementsInRex({
      ...opts, store, inbox: client, homeDir, execCmd: fakeExec,
      rexBin: '/mock/rex', agentBin: '/mock/agent', rexLabelBin: '/mock/rex-label',
    }),
  });
  const convert = (kind: string, dispatch?: boolean) => api.post('work-orders/pending/kind', { kind, dispatch });
  expect((await api.post('work-orders/busy/kind', { kind: 'requirement' })).status).toBe(409);
  expect((await convert('requirement')).data.workOrder).toMatchObject({ kind: 'requirement', status: 'collected' });
  expect(patches).toEqual([{ id: 'fb_print', input: { kind: 'requirement', status: 'open' } }]);
  expect(digestCalls).toEqual(['pending']);
  expect((await api.post('work-orders/pending/digest')).data).toMatchObject({ costCny: 0.0031, digest: { topic: '排班' } });

  const pool = (await api.post('requirements/analyze-rex', { appId: 'shop-web' })).data;
  expect(pool).toMatchObject({ count: 3, sessionId: 'sess_1', blockId: 'block:99' });
  expect(readFileSync(String(pool.briefPath), 'utf8')).toContain('fb_history');
  const focus = (await api.post('requirements/analyze-rex', { workOrderId: 'pending' })).data;
  expect(focus.count).toBe(1);
  const brief = readFileSync(String(focus.briefPath), 'utf8');
  expect(brief).toContain('李四');
  expect(brief).toContain('settlement.docx');
  expect(rexCmds.findLast(c => c.args[0] === 'window')?.args.at(-1)).toContain('不要在未与我确认方案前擅自改代码');
  expect((await convert('feedback', false)).data.workOrder).toMatchObject({ kind: 'feedback', status: 'needs_human' });
  expect(workerRuns).toEqual([]);
  await convert('requirement');
  expect((await convert('feedback', true)).data.workOrder).toMatchObject({ kind: 'feedback', status: 'queued' });
  expect(workerRuns).toEqual(['pending']);
});

test('single requirement Rex follow-up dedupes live panes, serializes spawns, guards unbound in_progress, and reconciles closed panes', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('req-rex-dedupe');
  store.seed('req_live', 'collected', { kind: 'requirement', track: 'C', threadIds: ['fb_req_live'], primaryThreadId: 'fb_req_live' });
  store.seed('req_ext', 'collected', { kind: 'requirement', track: 'C', threadIds: ['fb_req_ext'], primaryThreadId: 'fb_req_ext' });
  let cloudStatus: 'open' | 'in_progress' = 'open';
  let scanComplete = true;
  let spawned = 0;
  let focused = 0;
  const liveBlocks = new Set<string>();
  const fakeExec: ExecCmdFn = async (_cmd, args) => {
    const session = { session_id: 'sess_1', label: 'shop-web' };
    if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [session] }), stderr: '' };
    if (args[0] === 'block' && args[1] === 'ls') {
      if (!scanComplete) return { exitCode: 1, stdout: '', stderr: 'rex offline' };
      const blocks = [...liveBlocks].map(block_id => ({ block_id, window_id: `win_${block_id}` }));
      return { exitCode: 0, stdout: JSON.stringify({ blocks }), stderr: '' };
    }
    if (args[0] === 'block' && args[1] === 'focus') {
      focused++;
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'window' && args[1] === 'new') {
      await Bun.sleep(15);
      spawned++;
      const blockId = `block:req_${spawned}`;
      liveBlocks.add(blockId);
      return { exitCode: 0, stdout: JSON.stringify({ ...session, window_id: `win_${blockId}`, block_id: blockId }), stderr: '' };
    }
    return { exitCode: 0, stdout: JSON.stringify({}), stderr: '' };
  };
  const client = inbox({
    getFeedback: async id => ({ ...requirement, id, status: cloudStatus }),
    getRequirementsDigest: async () => context,
    replyFeedback: async () => true,
  });
  using api = controlApi(store, {
    replyCloudFeedback: async () => true,
    onAnalyzeRequirementsRex: opts => analyzeRequirementsInRex({
      ...opts, store, inbox: client, homeDir, execCmd: fakeExec,
      rexBin: '/mock/rex', agentBin: '/mock/agent', rexLabelBin: '/mock/rex-label',
    }),
  });

  // Concurrent first clicks serialize so only one Rex window spawns and sessionRef is persisted without manualControl.
  const [first, second] = await Promise.all([
    api.post('requirements/analyze-rex', { workOrderId: 'req_live' }),
    api.post('requirements/analyze-rex', { workOrderId: 'req_live' }),
  ]);
  expect(spawned).toBe(1);
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect([first.data.outcome, second.data.outcome].sort()).toEqual(['spawned_new', 'woke_existing']);
  expect(focused).toBe(1);
  expect(second.data.outcome === 'woke_existing' ? second.data.briefPath : first.data.briefPath).toBeNull();
  expect(store.getWorkOrder('req_live')).toMatchObject({
    status: 'collected', manualControl: false, sessionRef: 'block:req_1',
  });
  expect(store.listWorkOrderEvents('req_live').some(e => e.kind === 'rex_attached')).toBe(true);

  // Reply with status=in_progress keeps a Rex-followed requirement in collected locally.
  const replyRes = await api.post('work-orders/req_live/reply', { body: '跟进中', status: 'in_progress' });
  expect(replyRes.status).toBe(200);
  expect(store.getWorkOrder('req_live')?.status).toBe('collected');

  // Incomplete Rex scan rejects safely instead of spawning a duplicate window.
  scanComplete = false;
  const unknownRes = await api.post('requirements/analyze-rex', { workOrderId: 'req_live' });
  expect(unknownRes.status).toBe(409);
  expect(spawned).toBe(1);

  // Closed Rex window is cleared by reconciler without leaving collected or adding an error, allowing clean reopen.
  scanComplete = true;
  liveBlocks.clear();
  const reconciler = new DaemonReconciler({ store, inbox: null, homeDir, execCmd: fakeExec, rexBin: '/mock/rex', rexGraceMs: 0 });
  expect(await reconciler.reconcileRexWorkOrders()).toBe(1);
  expect(store.getWorkOrder('req_live')).toMatchObject({
    status: 'collected', sessionRef: null, workerError: null, manualControl: false,
  });
  const reopened = await api.post('requirements/analyze-rex', { workOrderId: 'req_live' });
  expect(reopened.status).toBe(200);
  expect(reopened.data.outcome).toBe('spawned_new');
  expect(spawned).toBe(2);

  // Unbound cloud in_progress requirement rejects duplicate follow-up unless forceNew=true.
  cloudStatus = 'in_progress';
  const blocked = await api.post('requirements/analyze-rex', { workOrderId: 'req_ext' });
  expect(blocked.status).toBe(409);
  expect(spawned).toBe(2);
  const forced = await api.post('requirements/analyze-rex', { workOrderId: 'req_ext', forceNew: true });
  expect(forced.status).toBe(200);
  expect(forced.data.outcome).toBe('spawned_new');
  expect(spawned).toBe(3);
  expect(store.getWorkOrder('req_ext')?.sessionRef).toBe('block:req_3');
});

test('deferred status hides blocked items from open counts/reconcile and read-only research saves brief without mutating status', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('deferred-research-');
  store.seed('req_defer', 'collected', { kind: 'requirement', track: 'C', threadIds: ['fb_defer'], primaryThreadId: 'fb_defer', title: '小程序认证中' });
  const cloudUpdates: Array<Record<string, unknown>> = [];
  using api = controlApi(store, {
    updateCloudFeedbackStatus: async (_id, patch) => { cloudUpdates.push(patch as Record<string, unknown>); return true; },
    onResearchWorkOrder: async (id, opts) => runRequirementResearch({
      workOrder: store.getWorkOrder(id)!,
      threadId: 'fb_defer',
      feedback: null,
      store,
      runner: 'agy-acp',
      model: opts?.model ?? 'gemini-example-medium',
      cwd: homeDir,
      homeDir,
      focusPrompt: opts?.prompt,
      runPrompt: async () => ({ text: '## 现状与核实\n- 已核实\n## 可行方案对比\n- 方案 A（推荐）', costCny: 0.42 }),
    }),
  });

  // 1. Deferring stores deferReason, excludes from totalOpen & listOpenWorkOrders, and protects against non-terminal cloud overwrite.
  const deferRes = await api.post('work-orders/req_defer/status', { status: 'deferred', reason: '等待小程序主体认证' });
  expect(deferRes.status).toBe(200);
  expect(store.getWorkOrder('req_defer')).toMatchObject({ status: 'deferred', deferReason: '等待小程序主体认证' });
  expect(store.listOpenWorkOrders('shop-web').some(w => w.id === 'req_defer')).toBe(false);
  expect(canCloudStatusOverwriteLocal('deferred', 'collected', 'requirement')).toBe(false);
  expect(canCloudStatusOverwriteLocal('deferred', 'shipped', 'requirement')).toBe(true);
  expect(cloudUpdates.some(u => u.progressNote === '已搁置：等待小程序主体认证')).toBe(true);

  const health = await api.get('health');
  expect(health.data.counts).toMatchObject({ deferred: 1, totalOpen: 0 });
  const reqBucket = await api.get('work-orders?bucket=requirements');
  expect(reqBucket.data.items).toEqual([]);
  const deferredBucket = await api.get('work-orders?bucket=deferred');
  expect(deferredBucket.data.items).toMatchObject([{ id: 'req_defer', status: 'deferred', deferReason: '等待小程序主体认证' }]);
  const deferredDetail = await api.get('work-orders/req_defer');
  expect(deferredDetail.data.rounds).toMatchObject([{ outcome: 'deferred', outcomeLabel: '已搁置', resultNote: '等待小程序主体认证' }]);

  // 2. Wake back to collected clears deferReason, then read-only research saves artifact & event without changing status.
  const wakeRes = await api.post('work-orders/req_defer/status', { status: 'collected' });
  expect(wakeRes.status).toBe(200);
  expect(store.getWorkOrder('req_defer')).toMatchObject({ status: 'collected', deferReason: null });

  const res = await api.post('work-orders/req_defer/research', { prompt: '核查认证前可预做项' });
  expect(res.status).toBe(200);
  expect(res.data.ok).toBe(true);
  const researchPath = String(res.data.researchPath);
  expect(existsSync(researchPath)).toBe(true);
  expect(readFileSync(researchPath, 'utf8')).toContain('## 现状与核实');
  expect(store.getWorkOrder('req_defer')).toMatchObject({ status: 'collected', workerCostCny: 0.42 });
  expect(store.listWorkOrderEvents('req_defer').some(e => e.kind === 'research_completed' && e.costCny === 0.42)).toBe(true);
  const researchedDetail = await api.get('work-orders/req_defer');
  expect(researchedDetail.data.rounds).toMatchObject([
    { round: 1, trigger: 'research', triggerLabel: '需求预研', outcome: 'researched', outcomeLabel: '预研完成', costCny: 0.42 },
  ]);

  // 3. Downstream ACP worker and requirement Rex brief automatically inherit the research brief & file path (even without operatorPrompt).
  const researchedWo = store.getWorkOrder('req_defer')!;
  const workerPrompt = buildWorkerPrompt({
    workOrder: researchedWo,
    feedback: null,
    worktreePath: homeDir,
    skillPrompt: '',
    allowAutoShip: false,
  });
  expect(workerPrompt).toContain('PRIOR RESEARCH BRIEF');
  expect(workerPrompt).toContain(researchPath);
  expect(workerPrompt).toContain('方案 A（推荐）');

  const reqBrief = buildRequirementsBriefMarkdown({
    appId: 'shop-web',
    repoRoot: homeDir,
    focusWorkOrder: researchedWo,
    focusFeedback: null,
    localRequirements: [researchedWo],
    digest: null,
  });
  expect(reqBrief.markdown).toContain('已有只读需求预研草稿');
  expect(reqBrief.markdown).toContain(researchPath);
  expect(reqBrief.markdown).toContain('方案 A（推荐）');
});

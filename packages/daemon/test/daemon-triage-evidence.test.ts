import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, type CorrelatedErrorSummary } from '@shipbox/core';
import { DiagnosticsSection } from '../../../integrations/metrix-bar/src/views-detail-cards';
import { fetchThreadImageBlocks } from '../src/feedback-media';
import { appId, adminToken, json, openInbox, origin } from '../../server/test/helpers';
import { flushCloudOutbox } from '../src/cloud-outbox';
import { createInboxAdminClient } from '../src/inbox-client';
import { PluginBus } from '../src/plugin-bus';
import type { DaemonEvent } from '../src/types';
import { inspectTriage } from '../src/triage-investigation';
import { projectIndex } from '../src/project-evidence';
import { createAcpTriagePlugin, runSingleFeedbackTriage } from '../src/plugin-acp-triage';
import { claimWorkOrderExecution } from '../src/work-order-transitions';
import { defaultExecCmd, type ExecCmdFn } from '../src/plugin-rex';
import { saveDaemonLocalConfig } from '../src/policy';
import { attachWorkOrderRex } from '../src/runner';
import { extractUserFacingResolutionNote, shipWorkOrder } from '../src/ship';
import { buildTriageSystemPrompt, buildTriageUserPrompt } from '../src/triage-prompt';
import { buildWorkerPrompt, prepareWorkerPromptContext } from '../src/worker-prompt';
import { resolveWorkerFileHints } from '../src/route-hints';
import { finalizeWorkerRun } from '../src/worker-result';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness, REAL_PNG_BYTES } from './helpers';
import {
  attachment, git, inbox, initGitRepo, makeEvent, makeFeedback, report, silentLogger, TestStore, triagePool,
} from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

test('review uses the committed project, never upgrades to dispatch, and reports waiting without leaking the brief', async () => {
  using store = new TestStore();
  using cloud = openInbox();
  const homeDir = harness.makeTempDir('snapshot');
  initGitRepo(homeDir);
  writeFileSync(path.join(homeDir, 'README.md'), 'Reporting modules');
  mkdirSync(path.join(homeDir, 'docs'));
  writeFileSync(path.join(homeDir, 'docs/rules.md'), '双号码和手动改渠道\n已有 household lookup');
  writeFileSync(path.join(homeDir, '.env.ts'), '双号码 hidden');
  symlinkSync('.env.ts', path.join(homeDir, 'guide.ts'));
  git(homeDir, 'add', '.');
  git(homeDir, 'commit', '-m', 'rules');
  writeFileSync(path.join(homeDir, 'docs/rules.md'), '双号码 uncommitted');
  const client = createInboxAdminClient(origin, adminToken, ((url: string, init: RequestInit) =>
    cloud.app.request(url, init)) as typeof fetch);
  const events: DaemonEvent[] = [];
  cloud.store.subscribeEvents(e => events.push(e));
  const { id } = await cloud.create('双号码和手动改渠道');
  const event = events[0]!;
  const prompts: string[] = [];
  const investigateCalls: string[] = [];
  const index = await projectIndex(homeDir);
  const firstOnly = await inspectTriage({
    prompt: {
      appId, cwd: homeDir, model: 'test-model', systemPromptAppend: '',
      blocks: [{ type: 'text', text: '双号码和手动改渠道' }],
    },
    pool: triagePool(({ blocks }) => {
      prompts.push(blocks.map(b => b.type === 'text' ? b.text : '').join(' '));
      return { costCny: 0.2, text: JSON.stringify({ route: 'needs_human', track: 'B', title: '渠道', reason: '核对', lookup: ['上门组', '--help'] }) };
    }),
    dispatch: {
      defaultTarget: 'acp-worker', runner: 'agy-acp', runnerCommand: null,
      economyWorkerModel: 'test-inv', heavyWorkerModel: null,
      workerModelByTrack: { A: '', B: '', C: '' }, runnerProfiles: {},
      injectSkillsByRoute: { ignore: [], merge: [], append_rex: [], reply_user: [], needs_human: [], auto_acp: [], escalate_rex: [] },
      maxConcurrentWorkers: 1, workerTimeoutMs: 60_000, allowAutoShip: false, autoRecover: false,
      recoverBudgetCny: 10, shipCommand: null, deploymentCheckCommand: null, verifyCommand: null,
      bootstrapCommand: null, highRiskReview: false, highRiskReviewModel: '',
    },
    homeDir, threadId: id, fallbackTitle: '渠道', maxAttempts: 1, usdToCny: 7.2, logger: silentLogger,
  }, makeFeedback(id, { appId, message: '双号码和手动改渠道' }), client, false, async opts => {
    investigateCalls.push(opts.blocks.map(b => b.type === 'text' ? b.text : '').join(' '));
    expect(opts.model).toBe('test-inv');
    expect(opts.index?.sha).toBe(index.sha);
    return {
      ok: true, text: '内部依据 docs/rules.md:1', rawText: '内部依据 docs/rules.md:1',
      model: 'test-inv', accountSlot: 1, costCny: 0.2, headSha: index.sha,
      mcpCalls: 2, citations: { total: 1, verified: 1, removed: [] },
    };
  });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('Reporting modules');
  expect(investigateCalls).toHaveLength(1);
  expect(firstOnly.verdict.route).toBe('needs_human');
  expect(firstOnly.costCny).toBe(0.4);
  expect(firstOnly.verdict.reason).toContain('内部依据 docs/rules.md:1');
  expect(firstOnly.verdict.reason).not.toMatch(/hidden|uncommitted/);

  // Verify runSingleFeedbackTriage dryRun writes nothing and non-dryRun keeps waiting message private.
  const run = (dryRun: boolean) => runSingleFeedbackTriage({
    event, homeDir, store, logger: silentLogger, dryRun, loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: { engine: 'agy-acp', projectEvidence: false, autoReplyNeedsInfo: true, autonomousDefault: true },
    }),
    inbox: client, triagePool: triagePool(() => ({
      costCny: 0.2, text: JSON.stringify({ route: 'needs_human', track: 'B', title: '渠道', reason: '内部依据 docs/rules.md:1' }),
    })),
  });
  expect((await run(true)).decision.action).toBe('ignore');
  expect(store.listOutbox()).toHaveLength(0);
  expect(store.listWorkOrders({})).toHaveLength(0);
  const result = await run(false);
  expect(result.workOrder).toMatchObject({ status: 'needs_human', activeRunId: null, triageCostCny: 0.2 });
  await flushCloudOutbox(store.listOutbox({ status: 'pending' }), { store, inbox: client });
  const waiting = cloud.store.getFeedback(id)!;
  expect(waiting.status).toBe('open');
  expect(waiting.progressNote).toContain('负责人确认');
  expect(waiting.progressNote).not.toContain('内部依据');
  expect(waiting.messages).toHaveLength(1);
});

test('an apparent cross-store permission leak cannot be closed with a filtering tip', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('privacy');
  const message = '我只负责渠道A渠道，为什么能看到其他门店和渠道的数据？';
    using cloud = openInbox();
  const client = createInboxAdminClient(origin, adminToken, ((url: string, init: RequestInit) =>
    cloud.app.request(url, init)) as typeof fetch);
  const events: DaemonEvent[] = [];
  cloud.store.subscribeEvents(e => events.push(e));
  const staff = cloud.reporter('staff');
  const { id } = await cloud.create(message, {
    context: { user: '小李', role: '渠道专员', shop: '示例一店', extra: { channel: '渠道A' } },
  }, staff);
  let prompt = '';
  const result = await runSingleFeedbackTriage({
    event: events[0]!, homeDir, store, logger: silentLogger, loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: { engine: 'agy-acp', autoRunBugfix: true, autoReplyNeedsInfo: true },
    }),
    inbox: client, triagePool: triagePool(({ blocks }) => {
      prompt = blocks[0]?.type === 'text' ? blocks[0].text : '';
      return {
        text: JSON.stringify({
          route: 'reply_user', track: 'C', title: '其他门店的数据可见', reason: '可切换渠道',
          replyDraft: { body: '你可以在筛选器里选择渠道A。', status: 'resolved' },
        }),
      };
    }),
  });
  expect(prompt).toContain('submitter: user=小李 | role=渠道专员 | shop=示例一店 | channel=渠道A');
  expect(result.workOrder).toMatchObject({ status: 'needs_info', resolutionKind: null });
  const latest = () => cloud.store.getFeedback(id)!.messages!.at(-1)!;
  expect(latest().replyAction).toBe('confirm_resolution');
  let actionFor = latest().id;
  const confirm = (who = staff) => cloud.request('POST', `me/feedback/${id}/messages`,
    { appId, actionFor, body: '已解决', clientMessageId: 'done_' + actionFor }, who);
  expect((await confirm(cloud.reporter('boss', { viewScope: 'all' }))).status).toBe(403);
  await json(cloud.answer(id, '请核对门店范围。', { status: 'needs_info', confirmResolution: true }), 201);
  expect((await confirm()).status).toBe(412);
  expect(events.at(-1)!.payload.status).toBe('needs_info');
  actionFor = latest().id;
  const before = events.length;
  await json(confirm(), 201);
  await json(confirm(), 201);
  expect(events.slice(before)).toMatchObject([{ eventType: 'feedback.updated', payload: { status: 'resolved' } }]);
  const bus = new PluginBus({ store, logger: silentLogger, inbox: client, plugins: [] });
  await bus.enqueue(events.at(-1)!);
  expect(store.getWorkOrder(result.workOrder.id)?.resolutionKind).toBe('cloud_resolved');
});

test('a worker question pauses auto-ship and reaches the reporter only with permission', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('question');
  const sent: unknown[] = [];
  const client = inbox({
    getFeedback: async () => null,
    replyFeedback: async (id, input) => { sent.push({ id, input }); return true; },
  });
  const body = '兼职员工是否计入门店均单值？';
  const finish = (id: string, autoReplyNeedsInfo: boolean) => finalizeWorkerRun({
    wo: store.seed(id, 'in_progress', { threadIds: [id] }),
    store, homeDir, repoRoot: homeDir, worktreePath: homeDir, branchName: 'shipbox/' + id,
    baseMainHead: '000000', acpSessionId: id, activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
    modelText: `QUESTION: ${body}\nQUICK_REPLIES: 计入 | 不计入`,
    costCny: 0.2, allowAutoShip: true, autoReplyNeedsInfo, shipCommand: null, canAutoShipNow: true,
    primaryThreadId: id, inbox: client, execCmd: async () => ({ exitCode: 0, stdout: 'abc1234', stderr: '' }),
    logger: silentLogger,
  });
  expect((await finish('manual', false)).workOrder.status).toBe('needs_human');
  expect(sent).toEqual([]);
  expect((await finish('ask', true)).workOrder.status).toBe('needs_info');
  expect(sent).toMatchObject([{ id: 'ask', input: { status: 'needs_info', body, quickReplies: ['计入', '不计入'] } }]);
});

const backend: CorrelatedErrorSummary = {
  fingerprint: 'fp_order_500',
  source: 'backend',
  kind: 'http_5xx',
  route: '/api/orders',
  errorName: 'TypeError',
  messageTemplate: 'Cannot read properties of undefined (reading stock)',
  topFrame: 'reserveStock (src/orders.ts:42)',
  stack: 'TypeError: Cannot read properties of undefined\n  at reserveStock (src/orders.ts:42)\n  at createOrder (src/orders.ts:88)',
  release: 'v2.4.1',
  requestId: 'req_500_a',
  countTotal: 4,
  lastSeenAt: '2026-12-08T08:00:00.000Z',
};

test('triage, worker and human handoff see the same evidence without counting cache hits as failures', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('diagnostics');
  const rex = path.join(homeDir, '.local/bin/rex');
  mkdirSync(path.dirname(rex), { recursive: true });
  writeFileSync(rex, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  saveDaemonLocalConfig({ repoPaths: { 'shop-web': homeDir } }, path.join(homeDir, '.config/shipbox/daemon.json'));

  const cacheHit = { ts: backend.lastSeenAt, method: 'GET', path: '/api/schedule', status: 304 };
  const failure = { ts: backend.lastSeenAt, method: 'POST', path: '/api/orders', status: 500, requestId: 'req_500_a' };
  const message = '1. 纯文字想法\n2. image.png · 72 KB';
  const feedback = makeFeedback('fb_1', {
    title: '排档与选片反馈', message, messagePreview: message, messages: [report('m1', message)],
    diagnostics: { consoleErrors: [], failedRequests: [cacheHit, failure], correlatedErrors: [backend] },
  });
  expect(DiagnosticsSection({ id: 'fb_cache', diagnostics: { consoleErrors: [], failedRequests: [cacheHit] } })).toBeNull();
  const section = DiagnosticsSection({ id: feedback.id, diagnostics: feedback.diagnostics });
  expect(section?.props.label).toContain('1 失败请求');

  const workOrder = store.seed('bug', 'needs_human', { primaryThreadId: feedback.id, threadIds: [feedback.id] });
  const triage = buildTriageUserPrompt({ event: makeEvent(1), feedback, repoRoot: homeDir });
  const worker = buildWorkerPrompt({ workOrder, worktreePath: homeDir, skillPrompt: '', feedback });
  expect(triage).toContain('userTextStatus: MISSING');

  const prompts: string[] = [];
  const execCmd: ExecCmdFn = async (_, args) => {
    if (args[0] === 'window') prompts.push(args.at(-1)!);
    const session = { session_id: 's:shop', label: 'shop-web' };
    const result = args[0] === 'ls' ? { sessions: [session] } : { ...session, window_id: 'w:1', block_id: 'b:1' };
    return { exitCode: 0, stdout: JSON.stringify(result), stderr: '' };
  };
  const opts = { store, homeDir, execCmd, logger: silentLogger };
  const client = inbox({ getFeedback: async () => feedback });
  const fresh = await attachWorkOrderRex({ ...opts, workOrderId: workOrder.id, inbox: client });
  expect(fresh.outcome).toBe('spawned_new');
  for (const prompt of [triage, worker, prompts[0]]) {
    expect(prompt).not.toContain('-> 304');
    expect(prompt).toContain('POST /api/orders -> 500 (req=req_500_a)');
    expect(prompt).toContain('correlatedStack(fp_order_500):');
  }

  store.seed('offline', 'needs_human', { threadIds: ['unavailable'] });
  const offline = inbox({ getFeedback: async () => { throw new Error('offline'); } });
  const fallback = await attachWorkOrderRex({ ...opts, workOrderId: 'offline', inbox: offline });
  expect(fallback.outcome).toBe('spawned_new');
  expect(prompts[1]).not.toContain('req_500_a');
});

test('triage system/user prompts enforce WORTH GATE, Track A economy examples, and no context.extra duplication; worker prompt keeps full protocol, head+tail messages, and async safe route hints', async () => {
  const sys = buildTriageSystemPrompt('', true, { economy: true, heavy: true });
  expect(sys).toContain('WORTH GATE:');
  expect(sys).toContain('(Track A)');
  expect(sys).toContain('failedRequests/correlatedBackendErrors');
  expect(sys).toContain('upstream/model/provider generation failures');
  expect(sys).toContain('already present in the API/store');
  expect(sys).toContain('display fields needing backend/sync verification');
  expect(sys).toContain('needs_info follow-ups with already-located files on standard');

  const feedback = makeFeedback('fb_extra', {
    route: '/crm/old-customers',
    context: { user: 'Alice', role: 'sales', extra: { shopCode: 'S01', personalApps: '我的报表' } },
  });
  const triageUser = buildTriageUserPrompt({ event: makeEvent(2), feedback, repoRoot: '/tmp/repo' });
  expect(triageUser).toContain('shopCode=S01');
  expect(triageUser).toContain('personalApps=我的报表');
  expect(triageUser).not.toContain('| context=');

  const repoDir = harness.makeTempDir('hints-');
  const outsideDir = harness.makeTempDir('hints-outside-');
  writeFileSync(path.join(outsideDir, 'secret.ts'), 'export const s = 1;\n');
  initGitRepo(repoDir);
  mkdirSync(path.join(repoDir, 'web/src/crm'), { recursive: true });
  writeFileSync(path.join(repoDir, 'web/src/crm/old-customers.tsx'), 'export const Page = () => null;\n');
  mkdirSync(path.join(repoDir, 'server'), { recursive: true });
  writeFileSync(path.join(repoDir, 'server/orders.ts'), 'export const ok = true;\n');
  symlinkSync(path.join(outsideDir, 'secret.ts'), path.join(repoDir, 'server/escape.ts'));
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'add route files');
  const hints = await resolveWorkerFileHints({
    worktreePath: repoDir,
    route: '/crm/old-customers',
    diagnostics: ['correlatedStack(fp_1): Error at server/orders.ts:12 | server/escape.ts:1 | ../outside.ts:1'],
  });
  expect(hints).toEqual(['server/orders.ts', 'web/src/crm/old-customers.tsx']);

  const longFb = makeFeedback('fb_long', {
    route: '/crm/old-customers',
    message: 'FIRST_REPRO_STEP_ORIGINAL',
    messages: [
      { id: 'm1', role: 'reporter', author: 'Alice', body: 'FIRST_REPRO_STEP_ORIGINAL', quickReplies: [], evidences: [], createdAt: '2026-12-19T00:00:00Z' },
      { id: 'm2', role: 'system', author: 'Ops', body: 'MIDDLE_REPLY_2', quickReplies: [], evidences: [], createdAt: '2026-12-19T00:01:00Z' },
      { id: 'm3', role: 'reporter', author: 'Alice', body: 'MIDDLE_REPLY_3', quickReplies: [], evidences: [], createdAt: '2026-12-19T00:02:00Z' },
      { id: 'm4', role: 'system', author: 'Ops', body: 'TAIL_4', quickReplies: [], evidences: [], createdAt: '2026-12-19T00:03:00Z' },
      { id: 'm5', role: 'reporter', author: 'Alice', body: 'TAIL_5', quickReplies: [], evidences: [], createdAt: '2026-12-19T00:04:00Z' },
      { id: 'm6', role: 'reporter', author: 'Alice', body: 'TAIL_6_LATEST', quickReplies: [], evidences: [], createdAt: '2026-12-19T00:05:00Z' },
    ],
  });
  using store = new TestStore();
  const trackA = store.seed('trackA', 'in_progress', {
    primaryThreadId: longFb.id, threadIds: [longFb.id], track: 'A', kind: 'feedback',
    triageSummary: '老客池缺少筛选', acceptance: '页面可见筛选框',
  });
  const compactPrompt = buildWorkerPrompt({
    workOrder: trackA, worktreePath: repoDir, skillPrompt: '', feedback: longFb, fileHints: hints,
  });
  expect(compactPrompt).toContain('RUNTIME OVERRIDE (supersedes only AGENTS.md git-delivery/terminal workflow');
  expect(compactPrompt).toContain('targetFilesHint');
  expect(compactPrompt).toContain('web/src/crm/old-customers.tsx');
  expect(compactPrompt).toContain('splitItems: [{localKey');
  expect(compactPrompt).toContain('FIRST_REPRO_STEP_ORIGINAL');
  expect(compactPrompt).toContain('TAIL_6_LATEST');
  expect(compactPrompt).not.toContain('Heavy-tier budget:');

  const heavyOrder = store.seed('heavyOrder', 'in_progress', {
    primaryThreadId: feedback.id, threadIds: [feedback.id], track: 'B', kind: 'feedback',
    workerTier: 'heavy',
  });
  const heavyPrompt = buildWorkerPrompt({
    workOrder: heavyOrder, worktreePath: repoDir, skillPrompt: '', feedback,
  });
  expect(heavyPrompt).toContain('Heavy-tier budget:');

  const reqOrder = store.seed('reqOrder', 'in_progress', {
    primaryThreadId: feedback.id, threadIds: [feedback.id], track: 'B', kind: 'requirement',
  });
  const fullPrompt = buildWorkerPrompt({
    workOrder: reqOrder, worktreePath: repoDir, skillPrompt: '', feedback,
  });
  expect(fullPrompt).toContain('splitItems: [{localKey');
});

test('the worker keeps the first and latest screenshots, deduplicates copies and sends one release reply', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('evidence');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const feedback = makeFeedback('fb_images', {
    messages: [
      report('initial', '排档页缺少备注', { evidences: [attachment('first', 'png'), attachment('copy', 'png')] }),
      report('followup', '附上最新截图与需求', { evidences: [attachment('latest', 'png'), attachment('spec', 'pdf')] }),
    ],
  });
  const replies: unknown[] = [];
  const latest = new Uint8Array([...REAL_PNG_BYTES, 1]);
  const client = inbox({
    getFeedback: async () => feedback,
    downloadAssetBytes: async id => ({ bytes: id === 'latest' ? latest : REAL_PNG_BYTES, mime: 'image/png' }),
    replyFeedback: async (id, input) => { replies.push({ id, input }); return true; },
  });
  const limited = await fetchThreadImageBlocks(client, feedback.id, feedback, silentLogger, { maxImages: 2 });
  expect(limited.imageBlocks.map(b => b.data)).toEqual([REAL_PNG_BYTES, latest].map(buf => Buffer.from(buf).toString('base64')));
  expect(limited.manifestLines.join('\n')).toContain('exceeded max 2 inline images');
  expect(limited.hasNonInlineAttachments).toBe(true);
  const fallback = await fetchThreadImageBlocks(
    inbox({ downloadScreenshotBytes: async () => ({ bytes: new Uint8Array(2_000_000), mime: 'image/png' }) }),
    'legacy', makeFeedback('legacy', { hasScreenshot: true }), silentLogger,
  );
  expect(fallback.imageBlocks).toHaveLength(0);
  expect(fallback.manifestLines.join('\n')).toContain('exceeds');

  const wo = store.seed('evidence', 'in_progress', { primaryThreadId: feedback.id, threadIds: [feedback.id] });
  const worktreePath = resolveWorktreePath(homeDir, wo.appId, wo.id);
  const branchName = sanitizeWorktreeBranch(wo.id);
  await ensureWorktree(repoRoot, worktreePath, branchName, defaultExecCmd);
  const ctx = await prepareWorkerPromptContext({
    wo, worktreePath, repoRoot, branchName, homeDir, store, inbox: client, logger: silentLogger, catalog: [],
    allowAutoShip: true, operatorPrompt: '完成后向反馈人致歉。',
  });
  expect(ctx.promptBlocks.map(b => b.type)).toEqual(['text', 'image', 'image']);
  expect(ctx.promptText).toContain('附上最新截图与需求');
  expect(ctx.promptText).toContain('spec.pdf');
  expect(ctx.promptText).toContain('完成后向反馈人致歉');

  writeFileSync(path.join(worktreePath, 'feature.ts'), 'export const notes = true;\n');
  git(worktreePath, 'add', 'feature.ts');
  git(worktreePath, 'commit', '-m', 'feat: show notes');
  const body = '非常抱歉让您等了这么久！排档详情现在会显示顾客备注。';
  const result = await shipWorkOrder({
    workOrder: store.seed(wo.id, 'ready_review', { worktreePath }), repoRoot, store, homeDir, inbox: client,
    shipCommand: 'echo ok', replyPrimaryThread: true, logger: silentLogger,
    resolutionNote: extractUserFacingResolutionNote('USER_SUMMARY: ' + body, wo.title, true),
  });
  expect(result.ok).toBe(true);
  expect(store.listOutbox({ workOrderId: wo.id }).at(-1)?.payload).toMatchObject({ resolutionNote: body });
  expect(replies).toMatchObject([{ id: feedback.id, input: { status: 'resolved', body } }]);
});

test('active-run replies and duplicate merges forward attachments and secondary threads without leaking unrelated host skills', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('merged-notes');
  mkdirSync(path.join(homeDir, '.agents/skills/unrelated-hardware'), { recursive: true });
  writeFileSync(path.join(homeDir, '.agents/skills/unrelated-hardware/SKILL.md'), '# Hardware\n');
  mkdirSync(path.join(homeDir, '.agents/skills/web-verify'), { recursive: true });
  writeFileSync(path.join(homeDir, '.agents/skills/web-verify/SKILL.md'), '# Web Verify\n');
  const warnings: string[] = [];
  const warnLogger = { ...silentLogger, warn: (msg: string) => warnings.push(msg) };

  const seeded = store.seed('wo_active', 'queued', { primaryThreadId: 'fb_main', threadIds: ['fb_main'], title: '值班表导出' });
  const active = claimWorkOrderExecution(store, seeded.id, {
    ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: seeded.executionEpoch, status: 'in_progress',
  });
  const replyMsg = report('m_xlsx', '补传原表', { evidences: [attachment('sheet1', 'xlsx')] });
  const mainFb = makeFeedback('fb_main', { title: '值班表导出', messages: [report('m_init', '导出缺列'), replyMsg] });
  const dupFb = makeFeedback('fb_dup', { title: '值班表补充规则', messages: [report('m_dup', '补5条规则', { evidences: [attachment('rules', 'pdf')] })] });
  const client = inbox({ getFeedback: async id => (id === 'fb_dup' ? dupFb : mainFb) });

  const plugin = createAcpTriagePlugin({
    homeDir, inbox: client, loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: { engine: 'agy-acp', autoRunBugfix: true, autonomousDefault: true },
      dispatch: { injectSkillsByRoute: { auto_acp: ['web-verify', 'defunct-skill-name'] } },
    }),
    triagePool: triagePool(() => ({ text: '{}' })),
  });
  const replyRes = await plugin.triage!(makeEvent(10, {
    eventType: 'feedback.replied', threadId: 'fb_main', payload: { role: 'reporter', messageId: 'm_xlsx', bodyPreview: '补传原表' },
  }), { store, logger: warnLogger, dryRun: false, feedback: mainFb });
  expect(replyRes?.action).toBe('ignore');
  const replyNote = store.operatorNotes.pending(active.id).at(-1);
  expect(replyNote?.body).toContain('sheet1.xlsx');
  expect(replyNote?.body).toContain('feedback_get');

  let triagePrompt = '';
  const mergeRes = await runSingleFeedbackTriage({
    event: makeEvent(11, { eventType: 'feedback.created', threadId: 'fb_dup', payload: { title: '值班表补充规则' } }),
    feedback: dupFb, homeDir, store, logger: warnLogger, inbox: client,
    loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: { engine: 'agy-acp', autoRunBugfix: true, autonomousDefault: true },
      dispatch: { injectSkillsByRoute: { auto_acp: ['web-verify', 'defunct-skill-name'] } },
    }),
    triagePool: triagePool(({ blocks }) => {
      triagePrompt = blocks[0]?.type === 'text' ? blocks[0].text : '';
      return { text: JSON.stringify({ route: 'merge', track: 'A', title: '值班表补充规则', reason: '同工单补充', mergeIntoWorkOrderId: active.id }) };
    }),
  });
  expect(mergeRes.decision.action).toBe('link_existing');
  expect(triagePrompt).toContain('web-verify');
  expect(triagePrompt).not.toContain('unrelated-hardware');
  expect(warnings.some(w => w.includes('Configured skills not found on disk'))).toBe(true);
  const mergeNote = store.operatorNotes.pending(active.id).at(-1);
  expect(mergeNote?.sourceThreadId).toBe('fb_dup');
  expect(mergeNote?.body).toContain('rules.pdf');

  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const worktreePath = resolveWorktreePath(homeDir, active.appId, active.id);
  const branchName = sanitizeWorktreeBranch(active.id);
  await ensureWorktree(repoRoot, worktreePath, branchName, defaultExecCmd);
  const promptCtx = await prepareWorkerPromptContext({
    wo: store.getWorkOrder(active.id)!, worktreePath, repoRoot, branchName, homeDir, store, inbox: inbox({
      getFeedback: async id => {
        if (id === 'fb_dup') store.recordThreadMessage(active.id, 'fb_main', 'm_concurrent_newer');
        return id === 'fb_dup' ? dupFb : mainFb;
      },
    }),
    logger: silentLogger, catalog: [], allowAutoShip: true,
  });
  expect(promptCtx.promptText).toContain('linkedThreads:');
  expect(promptCtx.promptText).toContain('fb_dup');
  expect(promptCtx.promptText).toContain('rules.pdf');
  expect(store.lastThreadMessageId(active.id, 'fb_main')).toBe('m_concurrent_newer');
  expect(store.lastThreadMessageId(active.id, 'fb_dup')).toBe('m_dup');
});

test('code-backed triage investigation forwards screenshots, promotes verified bounded work to auto_acp, enforces access/money fences, and strips blind verify replies', async () => {
  using store = new TestStore();
  using cloud = openInbox();
  const homeDir = harness.makeTempDir('unified-triage');
  initGitRepo(homeDir);
  mkdirSync(path.join(homeDir, 'web/src'), { recursive: true });
  mkdirSync(path.join(homeDir, 'server/auth'), { recursive: true });
  writeFileSync(path.join(homeDir, 'web/src/list.tsx'), 'export const header = "最近拍摄";\n');
  writeFileSync(path.join(homeDir, 'server/auth/guard.ts'), 'export const canView = () => false;\n');
  git(homeDir, 'add', '.');
  git(homeDir, 'commit', '-qm', 'init');

  const client = createInboxAdminClient(origin, adminToken, ((url: string, init: RequestInit) =>
    cloud.app.request(url, init)) as typeof fetch);
  const events: DaemonEvent[] = [];
  cloud.store.subscribeEvents(e => events.push(e));
  const staff = cloud.reporter('dandan');

  const blindVerify = JSON.stringify({
    route: 'needs_human', track: 'B', title: '列表列头改为最近拍摄日',
    reason: '仅凭截图无法确认后端口径，需核对。',
    acceptance: '先核实口径再调整。',
    nextStep: { kind: 'verify', issue: '核对最近拍摄列的取数口径' },
    lookup: ['最近拍摄'],
    replyDraft: { body: '收到建议，我们需要先核对当前这一列的取数口径，再确认是否统一调整。' },
  });

  // 1) Verified bounded UI change promotes directly to auto_acp and sends NO premature "先核对" message to reporter.
  const { id: dispatchId } = await cloud.create('这里改成最近拍摄日', {}, staff);
  const index = await projectIndex(homeDir);
  let sawImageBlock = false;
  const dispatchRes = await runSingleFeedbackTriage({
    event: events.at(-1)!,
    homeDir, store, logger: silentLogger,
    loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: {
        enabled: true, engine: 'agy-acp', intakeMode: 'live', projectEvidence: true,
        autoRunBugfix: true, autonomousDefault: true, autoReplyNeedsInfo: true,
      },
    }),
    inbox: client,
    triagePool: triagePool(() => ({ costCny: 0.2, text: blindVerify })),
    investigateFn: async opts => {
      sawImageBlock = opts.blocks.some(b => b.type === 'image');
      const brief = [
        '## 已证实的代码现状',
        '- 入口 `web/src/list.tsx:1` 表头写死为 `最近拍摄`，后端字段已是最终拍摄日。',
        '',
        '```shipbox-investigation',
        JSON.stringify({
          outcome: 'dispatch', changesAccess: false, changesMoney: false,
          track: 'B', workerTier: 'economy', title: '客户列表表头改为最近拍摄日',
          acceptance: '客户列表该列表头显示为「最近拍摄日」，与导出表头一致。',
        }),
        '```',
      ].join('\n');
      return {
        ok: true, text: brief, rawText: brief, model: opts.model, accountSlot: 1, costCny: 0.15,
        headSha: index.sha, mcpCalls: 3, citations: { total: 1, verified: 1, removed: [], files: ['web/src/list.tsx'] },
      };
    },
  });
  expect(dispatchRes.decision.action).toBe('dispatch');
  expect(dispatchRes.workOrder).toMatchObject({
    status: 'queued', triageRoute: 'auto_acp', track: 'B', workerTier: 'economy',
    acceptance: '客户列表该列表头显示为「最近拍摄日」，与导出表头一致。', nextStep: null,
  });
  expect(dispatchRes.workOrder.triageReason).toContain('web/src/list.tsx:1');
  expect(dispatchRes.workOrder.triageReason).not.toContain('shipbox-investigation');
  await flushCloudOutbox(store.listOutbox({ status: 'pending' }), { store, inbox: client, allowIntake: () => true });
  // No blind "先核对" reply sent to the reporter!
  expect(cloud.store.getFeedback(dispatchId)!.messages).toHaveLength(1);
  expect(sawImageBlock).toBe(false);

  // 2) Screenshots from triage input are forwarded into read-only investigation.
  const withImage = await inspectTriage({
    prompt: {
      appId, cwd: homeDir, model: 'test-model', systemPromptAppend: '',
      blocks: [{ type: 'text', text: '看截图' }, { type: 'image', mimeType: 'image/png', data: Buffer.from(REAL_PNG_BYTES).toString('base64') }],
    },
    pool: triagePool(() => ({ costCny: 0.1, text: blindVerify })),
    dispatch: {
      defaultTarget: 'acp-worker', runner: 'agy-acp', runnerCommand: null,
      economyWorkerModel: 'eco', heavyWorkerModel: null, workerModelByTrack: { A: '', B: '', C: '' }, runnerProfiles: {},
      injectSkillsByRoute: { ignore: [], merge: [], append_rex: [], reply_user: [], needs_human: [], auto_acp: [], escalate_rex: [] },
      maxConcurrentWorkers: 1, workerTimeoutMs: 60_000, allowAutoShip: false, autoRecover: false,
      recoverBudgetCny: 10, shipCommand: null, deploymentCheckCommand: null, verifyCommand: null,
      bootstrapCommand: null, highRiskReview: false, highRiskReviewModel: '',
    },
    homeDir, threadId: dispatchId, fallbackTitle: '看截图', maxAttempts: 1, usdToCny: 7.2, logger: silentLogger,
  }, makeFeedback(dispatchId, { appId, message: '看截图' }), client, true, async opts => {
    sawImageBlock = opts.blocks.some(b => b.type === 'image');
    const text = '## 现状\n- `server/auth/guard.ts:1`\n\n```shipbox-investigation\n' + JSON.stringify({
      outcome: 'dispatch', changesAccess: false, changesMoney: false, track: 'A', acceptance: '放开限制',
    }) + '\n```';
    return {
      ok: true, text, rawText: text, model: opts.model, accountSlot: 1, costCny: 0.1,
      headSha: index.sha, mcpCalls: 2, citations: { total: 1, verified: 1, removed: [], files: ['server/auth/guard.ts'] },
    };
  });
  expect(sawImageBlock).toBe(true);
  // Even when the model sets changesAccess=false, citing server/auth/guard.ts programmatically downgrades dispatch to owner_decision.
  expect(withImage.verdict).toMatchObject({
    route: 'needs_human', track: 'B', nextStep: { kind: 'owner', issue: expect.stringContaining('权限或资金') },
  });
  expect(withImage.verdict.replyDraft).toBeUndefined();

  // 3) owner_decision updates nextStep from stale verify -> owner and uses quiet progressNote instead of sending blind "先核对" reply.
  const { id: ownerId } = await cloud.create('这里改成最近拍摄日，就是最后一次拍摄日期', {}, staff);
  const ownerRes = await runSingleFeedbackTriage({
    event: events.at(-1)!,
    homeDir, store, logger: silentLogger,
    loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: {
        enabled: true, engine: 'agy-acp', intakeMode: 'live', projectEvidence: true,
        autoRunBugfix: true, autonomousDefault: true, autoReplyNeedsInfo: true,
      },
    }),
    inbox: client,
    triagePool: triagePool(() => ({ costCny: 0.2, text: blindVerify })),
    investigateFn: async opts => {
      const brief = [
        '## 已证实的代码现状',
        '- `web/src/list.tsx:1` 表头为最近拍摄，后端只按本单统计。',
        '',
        '```shipbox-investigation',
        JSON.stringify({
          outcome: 'owner_decision', changesAccess: false, changesMoney: false,
          ownerIssue: '当前只按未拍单取最近拍摄日，选 A 仅改表头，选 B 改按全部历史订单重算（推荐 A）。',
        }),
        '```',
      ].join('\n');
      return {
        ok: true, text: brief, rawText: brief, model: opts.model, accountSlot: 1, costCny: 0.2,
        headSha: index.sha, mcpCalls: 4, citations: { total: 1, verified: 1, removed: [], files: ['web/src/list.tsx'] },
      };
    },
  });
  expect(ownerRes.workOrder).toMatchObject({
    status: 'needs_human', triageRoute: 'needs_human',
    nextStep: { kind: 'owner', issue: expect.stringContaining('选 A 仅改表头') },
  });
  await flushCloudOutbox(store.listOutbox({ status: 'pending' }), { store, inbox: client, allowIntake: () => true });
  const ownerThread = cloud.store.getFeedback(ownerId)!;
  expect(ownerThread.messages).toHaveLength(1);
  expect(ownerThread.progressNote).toContain('负责人');

  // 4) needs_info asks the reporter directly with quickReplies; factual_answer_draft never auto-closes.
  const { id: askId } = await cloud.create('导出表少一列', {}, staff);
  const askRes = await runSingleFeedbackTriage({
    event: events.at(-1)!,
    homeDir, store, logger: silentLogger,
    loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: {
        enabled: true, engine: 'agy-acp', intakeMode: 'live', projectEvidence: true,
        autoRunBugfix: true, autonomousDefault: true, autoReplyNeedsInfo: true,
      },
    }),
    inbox: client,
    triagePool: triagePool(() => ({ costCny: 0.2, text: blindVerify })),
    investigateFn: async opts => {
      const brief = '## 现状\n- `web/src/list.tsx:1` 有两种导出。\n\n```shipbox-investigation\n' + JSON.stringify({
        outcome: 'needs_info', changesAccess: false, changesMoney: false,
        question: { body: '你说的是明细导出还是汇总导出少了这一列？', quickReplies: ['明细导出', '汇总导出'] },
      }) + '\n```';
      return {
        ok: true, text: brief, rawText: brief, model: opts.model, accountSlot: 1, costCny: 0.1,
        headSha: index.sha, mcpCalls: 2, citations: { total: 1, verified: 1, removed: [], files: ['web/src/list.tsx'] },
      };
    },
  });
  expect(askRes.workOrder).toMatchObject({ status: 'needs_info', triageRoute: 'reply_user' });
  expect(cloud.store.getFeedback(askId)!.messages!.at(-1)?.body).toBe('你说的是明细导出还是汇总导出少了这一列？');

  const { id: draftId } = await cloud.create('为什么没显示已完结单', {}, staff);
  const draftRes = await runSingleFeedbackTriage({
    event: events.at(-1)!,
    homeDir, store, logger: silentLogger,
    loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: {
        enabled: true, engine: 'agy-acp', intakeMode: 'live', projectEvidence: true,
        autoRunBugfix: true, autonomousDefault: true, autoReplyNeedsInfo: true,
      },
    }),
    inbox: client,
    triagePool: triagePool(() => ({ costCny: 0.2, text: blindVerify })),
    investigateFn: async opts => {
      const brief = '## 现状\n- `web/src/list.tsx:1` 按设计只展示未拍单。\n\n```shipbox-investigation\n' + JSON.stringify({
        outcome: 'factual_answer_draft', changesAccess: false, changesMoney: false,
      }) + '\n```';
      return {
        ok: true, text: brief, rawText: brief, model: opts.model, accountSlot: 1, costCny: 0.1,
        headSha: index.sha, mcpCalls: 2, citations: { total: 1, verified: 1, removed: [], files: ['web/src/list.tsx'] },
      };
    },
  });
  expect(draftRes.workOrder).toMatchObject({ status: 'needs_human', nextStep: { kind: 'review' } });
  expect(cloud.store.getFeedback(draftId)!.status).toBe('open');
  expect(cloud.store.getFeedback(draftId)!.messages).toHaveLength(1);
});

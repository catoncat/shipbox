import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { AcpRpcClient } from '../src/acp-client';
import { AcpTriageSessionPool } from '../src/acp-triage-pool';
import { createAcpTriagePlugin, runSingleFeedbackTriage } from '../src/plugin-acp-triage';
import { AcpWorkerManager, createAcpWorkerPlugin } from '../src/plugin-acp-worker';
import { PluginBus } from '../src/index';
import { createRexAgyCodexPlugin, discoverLiveRexTargets, openBacklogAnalysisInRex, type ExecCmdFn } from '../src/plugin-rex';
import { reconcileWorkOrderTranscriptCosts } from '../src/worker-cost';
import type { DaemonLocalConfig } from '../src/types';
import { createTestHarness } from './helpers';
import { mockAcp } from './mock-acp';
import { inbox, initGitRepo, makeEvent, makeFeedback, silentLogger, TestStore, triagePool } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

const request = {
  appId: 'shop-web', cwd: '/tmp', model: 'gemini-2.5-flash',
  blocks: [{ type: 'text', text: 'hi' }], maxSessionTurns: 2,
} as const;

test('ACP denies permission requests, bills streamed UTF-8 once and recovers after session rotation and crash', async () => {
  const fake = mockAcp(async ({ turn, sendPermissionReq, sendUpdate }) => {
    if (turn === 1) {
      sendPermissionReq(901);
      sendUpdate('中文分块');
      sendUpdate('不属于本次会话', 'child-session');
      sendUpdate('回复完成');
      return { usage: { inputTokens: 1200, cachedReadTokens: 10000, outputTokens: 600, thoughtTokens: 400 } };
    }
    if (turn === 5) {
      fake.crashCurrent();
      return {};
    }
    return { text: 'ok' };
  });
  const pool = new AcpTriageSessionPool({ homeDir: harness.makeTempDir('acp-cost-'), agyBin: '/mock/agy', spawnImpl: fake.spawnImpl, logger: silentLogger });
  expect(await pool.prompt(request)).toMatchObject({ text: '中文分块回复完成', sessionId: 'acp_sess_1', costCny: 0.0153 });
  expect(fake.spawns[0]?.cmd).toEqual(['/mock/agy', 'acp', '--disable-telemetry', '--include-default-customizations=false']);
  expect(fake.frames.find(f => f.id === 901)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
  const turns = await Promise.all([pool.prompt(request), pool.prompt(request)]);
  expect(turns.map(r => r.sessionId)).toEqual(['acp_sess_1', 'acp_sess_2']);
  expect(fake.frames.find(f => f.method === 'session/close')?.params?.sessionId).toBe('acp_sess_1');
  const next = { ...request, model: 'gemini-2.5-pro' };
  expect((await pool.prompt(next)).sessionId).toBe('acp_sess_3');
  await expect(pool.prompt(next)).rejects.toThrow(/exited with code 137/i);
  expect((await pool.prompt(next)).sessionId).toBe('acp_sess_4');
  expect(fake.spawns).toHaveLength(2);
  await pool.close();
});

test('a cancelled handshake cannot respawn, and hung ACP workers receive SIGKILL', async () => {
  const init = Promise.withResolvers<void>();
  const slow = mockAcp(() => ({}), { holdInitialize: init.promise });
  const pool = new AcpTriageSessionPool({ spawnImpl: slow.spawnImpl, agyBin: '/mock/agy' });
  const pending = pool.prompt(request);
  await Bun.sleep(5);
  await pool.close();
  init.resolve();
  await expect(pending).rejects.toThrow(/disposed|closed/i);
  expect(slow.spawns).toHaveLength(1);

  const hung = mockAcp(() => ({}), { ignoreSigterm: true });
  const client = new AcpRpcClient({ agyBin: '/mock/agy', spawnImpl: hung.spawnImpl, killGraceMs: 25 });
  await client.openSession(request);
  await client.dispose();
  expect(hung.killSignals).toEqual(['SIGTERM', 'SIGKILL']);
});

test('triage changes accounts after two malformed answers or a failed login, retaining the cause if none remain', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('triage-retry');
  const verdict = { route: 'auto_acp', track: 'A', title: 'Checkout', reason: 'Crash', acceptance: '购物车为空时不再报错' };
  async function run(eventId: number, failure: 'malformed' | 'auth' | 'all') {
    const fake = mockAcp(({ env }) => ({
      text: env?.AGY_ACCOUNT_SLOT === '1' ? 'not a verdict' : JSON.stringify(verdict),
      usage: { inputTokens: 500, outputTokens: 80 },
    }), {
      onNewSession: ({ env }) => failure !== 'malformed' && env?.AGY_ACCOUNT_SLOT === '1' ? 'Authentication required' : null,
    });
    const pool = new AcpTriageSessionPool({
      spawnImpl: fake.spawnImpl, authBootRetries: 1, authBootRetryDelayMs: 0,
      executionResolver: ({ excludeSlots }) => {
        const slot = excludeSlots?.has(1) ? 11 : 1;
        if (slot === 11 && failure === 'all') return { exhausted: true };
        return { slot, bin: '/mock/agy', env: { AGY_ACCOUNT_SLOT: String(slot) } };
      },
    });
    const result = await runSingleFeedbackTriage({
      event: makeEvent(eventId), homeDir, store, logger: silentLogger, triagePool: pool,
      loadGlobalConfig: createDefaultGlobalConfig,
      loadDaemonConfig: () => ({
        mode: 'acp-triage', repoPaths: { 'shop-web': homeDir }, triage: { engine: 'agy-acp', autoRunBugfix: true },
      }),
    });
    await pool.close();
    return { order: result.workOrder, slots: fake.spawns.map(s => s.env?.AGY_ACCOUNT_SLOT) };
  }
  const malformed = await run(1, 'malformed');
  expect(malformed.slots).toEqual(['1', '1', '11']);
  expect(malformed.order.status).toBe('queued');
  const completed = store.listWorkOrderEvents(malformed.order.id).find(e => e.kind === 'triage_completed');
  expect(completed).toMatchObject({ accountSlot: 11, acpSessionId: 'acp_sess_3' });
  const auth = await run(2, 'auth');
  expect(auth.slots).toEqual(['1', '1', '11']);
  expect(auth.order.status).toBe('queued');
  const failed = await run(3, 'all');
  expect(failed.order.status).toBe('needs_human');
  expect(failed.order.triageReason).toMatch(/Authentication required/i);
  const next = await run(4, 'all');
  expect(store.blockedByFailure('shop-web', 'triage_failed', failed.order.workerError!)).toEqual([failed.order.id, next.order.id]);
  expect(store.blockedByFailure('shop-web', 'run_failed', failed.order.workerError!)).toEqual([]);
});

test('a timeout evicts the session before a late chunk can contaminate the next result', async () => {
  const gate = Promise.withResolvers<void>();
  const fake = mockAcp(async ({ turn, sendUpdate }) => {
    if (turn === 1) {
      await gate.promise;
      sendUpdate('stale');
    } else if (turn === 2) gate.resolve();
    else if (turn === 3) throw new Error('context overflow');
    return { text: 'fresh' };
  });
  const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', spawnImpl: fake.spawnImpl });
  await expect(pool.prompt({ ...request, timeoutMs: 25 })).rejects.toThrow(/timed out/i);
  expect(await pool.prompt(request)).toMatchObject({ sessionId: 'acp_sess_2', text: 'fresh' });
  await expect(pool.prompt(request)).rejects.toThrow(/context overflow/i);
  expect(await pool.prompt(request)).toMatchObject({ sessionId: 'acp_sess_3', text: 'fresh' });
  await pool.close();
});

test('billing reconciles live and final costs while a dirty checkout stays intact across queued workers', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('worker');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const dirty = path.join(repoRoot, 'index.ts');
  writeFileSync(dirty, 'uncommitted user edit');
  const wo1 = store.seed('wo_fix_1', 'queued', { title: 'Fix checkout null guard', threadIds: ['fb_fix_1'] });
  const wo2 = store.seed('wo_fix_2', 'queued', { threadIds: ['fb_fix_2'] });
  store.upsertWorkOrder({
    id: 'wo_prior_checkout', appId: 'shop-web', title: 'Checkout null guard', status: 'shipped', track: 'A',
    primaryThreadId: 'fb_prior_checkout', triageSummary: 'Reject empty checkout state',
    workerSummary: 'Implementation log\nUSER_SUMMARY: Checkout handles an empty cart.',
  });
  let promptSeen = '';
  await Bun.write(path.join(homeDir, '.config/shipbox/config.json'), JSON.stringify({ usdToCny: 6.4 }));
  let [activeWorkers, peakWorkers] = [0, 0];
  const midFlight = { status: null as string | null, sessionId: null as string | null };
  const workerMock = mockAcp(async ({ sessionId, cwd, promptText, sendUpdate }) => {
    activeWorkers += 1;
    peakWorkers = Math.max(peakWorkers, activeWorkers);
    if (promptText.includes('workOrder=wo_fix_1 ')) {
      promptSeen = promptText;
      const snap = store.getWorkOrder('wo_fix_1');
      [midFlight.status, midFlight.sessionId] = [snap?.status ?? null, snap?.acpSessionId ?? null];
      const transcript = path.join(homeDir, '.gemini/antigravity-cli/brain', sessionId, '.system_generated/logs/transcript.jsonl');
      const line = (step_index: number) => JSON.stringify({
        model: 'gemini-2.5-pro', step_index, input_tokens: 150000,
        created_at: new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(),
      });
      const first = line(1);
      await Bun.write(transcript, first + '\n');
      await reconcileWorkOrderTranscriptCosts({ store, homeDir });
      expect(store.getWorkOrder('wo_fix_1')?.workerCostCny).toBe(1.2);
      await Bun.write(transcript, first + '\n' + line(2) + '\n');
      writeFileSync(path.join(cwd, 'app.ts'), 'export const ok = true;\n', 'utf8');
    }
    await Bun.sleep(10);
    activeWorkers -= 1;
    sendUpdate(`Fixed in ${sessionId}`);
    return { usage: { inputTokens: 1000, outputTokens: 200 } };
  });
  const manager = new AcpWorkerManager({
    maxConcurrentWorkers: 1, agyBin: '/mock/agy', homeDir, spawnImpl: workerMock.spawnImpl, logger: silentLogger,
  });
  const options = { repoRoot, store, logger: silentLogger, homeDir, workerModel: 'gemini-3.1-pro' };
  const p1 = manager.runWorkOrder(wo1, options);
  expect((await manager.runWorkOrder(wo1, options)).outcome).toBe('already_running');
  const [res1, res2] = await Promise.all([p1, manager.runWorkOrder(wo2, options)]);
  expect([peakWorkers, res1.outcome, res2.outcome]).toEqual([1, 'completed', 'completed']);
  expect(midFlight).toEqual({ status: 'in_progress', sessionId: 'acp_sess_1' });
  expect(promptSeen).toContain('wo_prior_checkout | shipped | threadId=fb_prior_checkout');
  expect(promptSeen).toContain('result=Checkout handles an empty cart.');
  expect(promptSeen).not.toContain('Implementation log');
  const saved1 = store.getWorkOrder('wo_fix_1')!;
  expect(saved1).toMatchObject({ status: 'ready_review', acpSessionId: 'acp_sess_1' });
  expect(saved1.workerCostCny).toBe(2.4);
  expect(res1.costCny).toBe(2.4);
  expect(await reconcileWorkOrderTranscriptCosts({ store, homeDir })).toBe(0);
  expect(saved1.workerSummary).toContain('app.ts');
  expect(existsSync(saved1.worktreePath!)).toBe(true);
  expect(workerMock.spawns[0]?.cmd).toContain('--dangerously-skip-permissions');
  expect(readFileSync(dirty, 'utf8')).toBe('uncommitted user edit');
  await manager.dispose();
});

test('triage links only open work from the same app and sends only explicit escalations to Rex', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('triage');
  const skill = path.join(homeDir, '.agents/skills/fix-root');
  mkdirSync(skill, { recursive: true });
  writeFileSync(path.join(skill, 'SKILL.md'), '---\ndescription: Fix root causes.\n---\n');
  store.seed('existing', 'queued', { threadIds: ['fb_existing'] });
  store.seed('foreign', 'queued', { appId: 'admin', threadIds: ['fb_admin'] });
  store.seed('closed', 'shipped', { threadIds: ['fb_closed'] });
  const replies: unknown[] = [];
  const updates: unknown[] = [];
  const client = inbox({
    replyFeedback: async (id, input) => { replies.push({ id, input }); return true; },
    updateFeedbackStatus: async (id, input) => { updates.push({ id, input }); return true; },
  });
  const cfg: DaemonLocalConfig = {
    mode: 'acp-triage', autoWakeRex: true, repoPaths: { 'shop-web': homeDir },
    triage: { engine: 'agy-acp', autoReplyNeedsInfo: true, autoRunBugfix: true, autoCloseNoise: true },
    dispatch: { injectSkillsByRoute: { auto_acp: ['fix-root', 'missing'], escalate_rex: ['fix-root'] } },
  };
  const options = { homeDir, loadDaemonConfig: () => cfg, loadGlobalConfig: createDefaultGlobalConfig };
  const rex: string[] = [];
  const execCmd: ExecCmdFn = async (_, args) => {
    if (args[0] === 'window') rex.push(args.at(-1)!);
    const session = { session_id: 'shop', label: 'shop-web' };
    const result = args[0] === 'ls' ? { sessions: [session] } : { ...session, window_id: 'w', block_id: 'b' };
    return { exitCode: 0, stdout: JSON.stringify(result), stderr: '' };
  };
  let verdict: object;
  const pool = triagePool(() => ({ text: JSON.stringify({ title: 'Cart', reason: 'Crash', track: 'A', acceptance: '购物车为空时不再报错', ...verdict }) }));
  const bus = new PluginBus({
    store, logger: silentLogger,
    plugins: [
      createAcpTriagePlugin({ ...options, triagePool: pool, inbox: client }),
      createRexAgyCodexPlugin({ ...options, execCmd, rexBin: '/mock/rex', agentBin: '/mock/agent', rexLabelBin: '/mock/rex-label' }),
    ],
  });
  async function submit(id: number, route: string, fields: object = {}) {
    verdict = { route, ...fields };
    await bus.enqueue(makeEvent(id));
    return store.getWorkOrder('wo_fb_' + id);
  }

  expect(await submit(1, 'ignore')).toMatchObject({ status: 'dropped' });
  expect(updates).toMatchObject([{ id: 'fb_1', input: { status: 'wontfix' } }]);
  await submit(2, 'merge', { mergeIntoWorkOrderId: 'existing' });
  expect(store.getWorkOrder('existing')?.threadIds).toEqual(['fb_existing', 'fb_2']);
  expect(await submit(3, 'merge', { mergeIntoWorkOrderId: 'foreign' })).toMatchObject({ status: 'needs_human' });
  expect(await submit(4, 'merge', { mergeIntoWorkOrderId: 'closed' })).toMatchObject({ status: 'needs_human' });
  const replyDraft = { body: '请问哪一步失败？', status: 'needs_info', quickReplies: ['下单', '支付'] };
  expect(await submit(5, 'reply_user', { replyDraft })).toMatchObject({ status: 'needs_info' });
  expect(replies).toMatchObject([{ id: 'fb_5', input: replyDraft }]);
  expect(await submit(6, 'auto_acp')).toMatchObject({ status: 'queued', injectedSkills: ['fix-root'] });
  await submit(7, 'escalate_rex');
  expect(rex).toHaveLength(1);
  expect(rex[0]).toContain('fb_7');
  expect(rex[0]).toContain('fix-root/SKILL.md');

  // A reply to ongoing work is context, even when triage mistakes it for noise.
  verdict = { route: 'ignore', track: 'C', reason: 'noise', title: 'Ignored' };
  await bus.enqueue(makeEvent(8, {
    threadId: 'fb_6', eventType: 'feedback.replied', payload: { role: 'reporter', bodyPreview: 'One more detail' },
  }));
  expect(store.getWorkOrder('wo_fb_6')).toMatchObject({ status: 'queued', title: 'Cart', injectedSkills: ['fix-root'] });
  expect(updates).toHaveLength(1);

  // An agent acknowledgement updates cloud status without starting a second triage.
  const status = (id: number, status: string) => bus.enqueue(makeEvent(id, {
    threadId: 'fb_6', eventType: 'feedback.replied', payload: { role: 'agent', status },
  }));
  await status(9, 'needs_info');
  await status(10, 'in_progress');
  expect(store.getWorkOrder('wo_fb_6')?.status).toBe('needs_info');
  await status(11, 'resolved');
  expect(store.getWorkOrder('wo_fb_6')?.status).toBe('shipped');
  expect(rex).toHaveLength(1);
});

test('Rex can receive a related report only at a discovered live block', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('live-rex');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const calls: Array<readonly string[]> = [];
  const execCmd: ExecCmdFn = async (_, args) => {
    calls.push(args);
    const session = { session_id: 'session:shop', label: 'shop-web' };
    const block = { block_id: 'block:live', window_id: 'win:ui', label: 'Checkout · shop-web' };
    const result = args[0] === 'ls' ? { sessions: [session] }
      : args[0] === 'block' ? { blocks: [block] } : { ...session, ...block };
    return { exitCode: 0, stdout: JSON.stringify(result), stderr: '' };
  };
  const rex = { homeDir, rexBin: '/mock/rex', agentBin: '/mock/agent', rexLabelBin: '/mock/rex-label', execCmd };
  const liveTargets = await discoverLiveRexTargets({ ...rex, appId: 'shop-web', repoRoot: homeDir });
  expect(liveTargets[0]?.blockId).toBe('block:live');
  const cfg: DaemonLocalConfig = {
    mode: 'acp-triage', autoWakeRex: true, repoPaths: { 'shop-web': repoRoot },
    triage: { engine: 'agy-acp', autonomousDefault: true, autoAppendRex: true },
  };
  const options = { homeDir, loadGlobalConfig: createDefaultGlobalConfig, loadDaemonConfig: () => cfg };
  let targetRexBlockId = 'block:live';
  const pool = triagePool(() => ({ text: JSON.stringify({
    route: 'append_rex', track: 'B', title: 'Checkout', reason: 'Related', acceptance: '同一问题不再重复出现',
    targetRexBlockId, targetRexSessionId: 'session:shop',
  }) }));
  const bus = new PluginBus({
    store, logger: silentLogger,
    plugins: [
      createAcpTriagePlugin({ ...options, triagePool: pool, discoverLiveTargets: async () => liveTargets }),
      createRexAgyCodexPlugin({ ...options, ...rex }),
      createAcpWorkerPlugin({
        ...options, awaitCompletion: true,
        spawnImpl: () => { throw new Error('worker unavailable'); },
      }),
    ],
  });
  await bus.enqueue(makeEvent(1));
  expect(store.getWorkOrder('wo_fb_1')).toMatchObject({ status: 'in_progress', sessionRef: 'block:live' });
  expect(calls.find(c => c[0] === 'send')?.at(-1)).toContain('feedback_get(id="fb_1")');
  expect(calls.find(c => c[0] === 'send-key')).toContain('block:live');
  targetRexBlockId = 'block:fake';
  await bus.enqueue(makeEvent(2));
  expect(store.getWorkOrder('wo_fb_2')).toMatchObject({
    status: 'needs_human', triageRoute: 'auto_acp', track: 'B', workerError: 'worker unavailable',
  });
  expect(calls.flat()).not.toContain('block:fake');
  const analysis = await openBacklogAnalysisInRex({
    ...rex, appId: 'shop-web', repoRoot: homeDir, liveTargets, workOrders: store.listOpenWorkOrders('shop-web'),
  });
  const brief = readFileSync(analysis.briefPath, 'utf8');
  expect(brief).toContain('wo_fb_2');
  expect(brief).toContain('block:live');
  expect(calls.find(c => c[0] === 'window')?.at(-1)).toContain(analysis.briefPath);
});

test('mixed intake isolates conversations and dispatches shared work only after saving the personal plan', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('mixed-intake');
  const plan = { title: '晨报草稿', topic: '早报', prompt: '汇总达标情况', pin: true, audience: 'self' };
  const shared = { route: 'auto_acp', track: 'B', title: '公共目标', reason: '门店共用', acceptance: '统一目标' };
  let proposal: unknown = { ...shared, followUp: plan };
  const fake = mockAcp(() => ({ text: JSON.stringify(proposal) }));
  const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', spawnImpl: fake.spawnImpl });
  const saves: string[] = [];
  const replies: string[] = [];
  const client = inbox({
    getFeedback: async id => makeFeedback(id, {
      message: '我习惯另外登记表格，每个月整理方便同事交接，低于标准线的标红，看不到其他门店数据。',
      source: 'user', context: id === 'fb_6' ? null : { extra: { personalApps: '报表' } },
    }),
    replyFeedback: async (_, input) => { replies.push(input.plan?.title ?? input.status!); return true; },
    updateFeedbackStatus: async (id, input) => {
      if (input.followUp) saves.push(input.followUp.title);
      return id !== 'fb_2';
    },
  });
  const run = (id: number) => runSingleFeedbackTriage({
    store, homeDir, event: makeEvent(id), inbox: client, triagePool: pool, logger: silentLogger,
    loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { 'shop-web': homeDir },
      triage: { engine: 'agy-acp', autonomousDefault: true, autoReplyNeedsInfo: true, maxSessionTurns: 25 },
    }),
  });
  expect((await run(1)).decision.action).toBe('dispatch');
  expect((await run(2)).workOrder.status).toBe('needs_human');
  // Identical wording must not change the decision or invent a second task.
  proposal = shared;
  expect((await run(3)).decision.action).toBe('dispatch');
  const direct = { route: 'reply_user', track: 'C', replyDraft: { body: '可以创建晨报', plan } };
  proposal = direct;
  expect((await run(4)).workOrder.status).toBe('needs_info');
  proposal = { ...direct, replyDraft: { body: '当前选择了单店。', confirmResolution: true } };
  expect((await run(5)).workOrder.status).toBe('needs_info');
  proposal = direct;
  expect((await run(6)).workOrder.status).toBe('needs_human');
  expect(saves).toEqual(['晨报草稿', '晨报草稿']);
  expect(replies).toEqual(['晨报草稿', 'needs_info']);
  expect(new Set(fake.prompts.map(p => p.sessionId)).size).toBe(6);
  await pool.close();
});

test('only an outright refusal costs nothing; a server error or a refusal after work stays unknown', async () => {
  const homeDir = harness.makeTempDir('refusal');
  const cost = async (text: string) => {
    const client = new AcpRpcClient({
      agyBin: '/mock/agy', homeDir, spawnImpl: mockAcp(({ sendUpdate }) => { sendUpdate(text); return {}; }).spawnImpl,
    });
    await client.openSession({ cwd: homeDir, model: 'gemini-2.5-pro' });
    const reply = await client.prompt([{ type: 'text', text: 'Fix' }]);
    await client.close();
    return reply.costCny;
  };
  expect(await cost('⚠️ PERMISSION_DENIED (code 403): account disabled')).toBe(0);
  expect(await cost('⚠️ UNAVAILABLE (code 503): try later')).toBeNull();
  expect(await cost('Checking files\n⚠️ PERMISSION_DENIED (code 403): account disabled')).toBeNull();
  expect(await cost('')).toBeNull();
});

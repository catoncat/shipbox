import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { AcpRpcClient, AcpTriageSessionPool, type AcpSpawnFn } from '../src/acp-client';
import { detectAcpSoftFailure, QuotaExhaustedError } from '../src/execution';
import { createDaemonLogger } from '../src/index';
import { createAcpTriagePlugin, runSingleFeedbackTriage, type InboxAdminClient } from '../src/plugin-acp-triage';
import { AcpWorkerManager, createAcpWorkerPlugin } from '../src/plugin-acp-worker';
import { PluginBus } from '../src/plugin-bus';
import { createRexAgyCodexPlugin } from '../src/plugin-rex';
import type { ExecCmdFn } from '../src/exec';
import { saveDaemonLocalConfig } from '../src/policy';
import { DaemonReconciler } from '../src/reconciler';
import { attachWorkOrderRex, triggerWorkOrderAcpWorker } from '../src/runner';
import { shipWorkOrder } from '../src/ship';
import { discoverInstalledSkills, resolveSkillsForRoute } from '../src/skills';
import { DaemonStore } from '../src/store';
import type { DaemonEvent, DaemonLocalConfig } from '../src/types';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
afterEach(() => { harness.cleanupAll(); });

const silentLogger = createDaemonLogger(() => {});
const enc = new TextEncoder();

function initTempGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
  git('init', '-b', 'main'); git('config', 'user.email', 'test@shipbox.dev'); git('config', 'user.name', 'Shipbox Test');
  writeFileSync(path.join(repoDir, 'app.ts'), 'export const ok = false;\n', 'utf8');
  git('add', '.'); git('commit', '-m', 'init');
}

function seedFullSkills(homeDir: string): void {
  const root = path.join(homeDir, '.agents', 'skills');
  const write = (rel: string, content: string) => { const p = path.join(root, rel); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, content, 'utf8'); };
  for (const s of ['fix-root', 'verify-work', 'clean-prose', 'experience-first']) {
    write(`${s}/SKILL.md`, `---\ndescription: ${s}\n---\n`);
  }
}

function makeInteractiveMockAcp(
  onPrompt: (ctx: {
    sessionId: string; cwd?: string; env?: Readonly<Record<string, string | undefined>>;
    promptText: string; sendChunk: (text: string) => void; sendToolCall: (title: string) => void;
  }) => Promise<{ text?: string; usage?: Record<string, unknown> }>,
  opts?: { ignoreSigterm?: boolean; holdInitialize?: Promise<void> },
) {
  const killSignals: Array<string | number | undefined> = [];
  const spawns: Array<{ env?: Readonly<Record<string, string | undefined>> }> = [];
  let seq = 0;
  const spawnImpl: AcpSpawnFn = (_cmd, spawnOpts) => {
    spawns.push({ env: spawnOpts.env });
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(r => { resolveExit = r; });
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
    const send = (obj: unknown) => { try { ctrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); } catch {} };
    const exitNow = () => { try { ctrl.close(); } catch {} resolveExit(0); };
    let buf = '';
    return {
      stdout, exited,
      kill(sig?: number | NodeJS.Signals) {
        killSignals.push(sig);
        if (opts?.ignoreSigterm && sig !== 'SIGKILL') return;
        exitNow();
      },
      stdin: {
        end() { if (!opts?.ignoreSigterm) exitNow(); },
        write(chunk) {
          buf += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const frame = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
            if (frame.method === 'initialize') {
              void Promise.resolve(opts?.holdInitialize).then(() => send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1 } }));
            } else if (frame.method === 'session/new') {
              send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: `s_${++seq}`, models: {} } });
            } else if (frame.method === 'session/set_model' || frame.method === 'session/close') {
              send({ jsonrpc: '2.0', id: frame.id, result: {} });
            } else if (frame.method === 'session/prompt') {
              const sid = String(frame.params?.sessionId ?? '');
              const blocks = (frame.params?.prompt as Array<{ text?: string }>) ?? [];
              const promptText = blocks.map(b => b.text ?? '').join('\n');
              void onPrompt({
                sessionId: sid, cwd: spawnOpts.cwd, env: spawnOpts.env, promptText,
                sendChunk: text => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }),
                sendToolCall: title => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', title, status: 'running' } } }),
              }).then(r => send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn', ...(r.usage ? { usage: r.usage } : {}), ...(r.text ? { text: r.text } : {}) } }))
                .catch(e => send({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: e instanceof Error ? e.message : String(e) } }));
            }
          }
        },
      },
    };
  };
  return { spawnImpl, killSignals, spawns };
}

describe('P0-3 Triage invariants, 2D skill matrix, policy gates, pool fixes, execution-slot hardening, SIGKILL, progress & cancel', () => {
  test('feedback.replied ignore preserves ready_review/in_progress/verifying/queued status, title, summary, worktree, accumulates cost, and skips cloud wontfix', async () => {
    const homeDir = harness.makeTempDir('triage-reply-guard');
    const repoDir = path.join(homeDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const store = new DaemonStore(':memory:');
    const seenPrompts: string[] = [];
    const cloudUpdates: string[] = [];
    try {
      const mock = makeInteractiveMockAcp(async ({ promptText, sendChunk }) => {
        seenPrompts.push(promptText);
        sendChunk(JSON.stringify({ route: 'ignore', track: 'C', title: '收到谢谢', reason: '礼貌性感谢回复' }));
        return { usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 20, thoughtTokens: 0 } };
      });
      const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', spawnImpl: mock.spawnImpl, logger: silentLogger });
      const inbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => { cloudUpdates.push(`${id}:${input.status}`); return true; },
      };

      for (const protectedStatus of ['ready_review', 'in_progress', 'verifying', 'queued'] as const) {
        const woId = `wo_prot_${protectedStatus}`;
        const tid = `fb_prot_${protectedStatus}`;
        store.upsertWorkOrder({
          id: woId, appId: 'shop-web', title: 'Checkout crash fix', status: protectedStatus, track: 'A',
          worktreePath: `/tmp/wt/${woId}`, primaryThreadId: tid, threadIds: [tid, `${tid}_dup`],
          triageCostCny: 0.05, triageSummary: 'Original cluster\n[已聚合 dup] Details', workerSummary: 'Patched checkout.ts',
        });
        const ev: DaemonEvent = {
          id: 1, eventType: 'feedback.replied', appId: 'shop-web', threadId: tid,
          payload: { role: 'reporter', bodyPreview: '收到谢谢！' }, createdAt: '2026-12-07T00:00:00Z',
        };
        const res = await runSingleFeedbackTriage({
          event: ev, store, logger: silentLogger, homeDir, triagePool: pool, inbox,
          loadGlobalConfig: createDefaultGlobalConfig,
          loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { 'shop-web': repoDir }, triage: { engine: 'agy-acp', autoCloseNoise: true } }),
        });
        expect(res.workOrder.status).toBe(protectedStatus);
        expect(res.workOrder.title).toBe('Checkout crash fix');
        expect(res.workOrder.worktreePath).toBe(`/tmp/wt/${woId}`);
        expect(res.workOrder.triageSummary).toBe('Original cluster\n[已聚合 dup] Details');
        expect(res.workOrder.triageCostCny!).toBeGreaterThan(0.05);
      }
      expect(seenPrompts[0]).toContain('existingWorkOrder:');
      expect(seenPrompts[0]).toContain('status=ready_review');
      expect(seenPrompts[0]).toContain('worktree=/tmp/wt/wo_prot_ready_review');
      expect(seenPrompts[0]).toContain('Patched checkout.ts');
      expect(cloudUpdates).toEqual([]);
      await pool.close();
    } finally {
      store.close();
    }
  });

  test('2D (route, track) skill matrix, accurate Track A/B policy gates, and reply_user failure/disabled fallback to needs_human', async () => {
    const homeDir = harness.makeTempDir('triage-matrix');
    const repoDir = path.join(homeDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    seedFullSkills(homeDir);
    const catalog = discoverInstalledSkills(homeDir);
    expect(resolveSkillsForRoute({ route: 'auto_acp', track: 'A', catalog })).toEqual([]);
    expect(resolveSkillsForRoute({ route: 'auto_acp', policySkills: ['fix-root', 'verify-work', 'clean-prose'], catalog }).map(s => s.id)).toEqual([
      'fix-root', 'verify-work', 'clean-prose',
    ]);

    const store = new DaemonStore(':memory:');
    try {
      const verdictsByThread: Record<string, Record<string, unknown>> = {
        fb_a: { route: 'auto_acp', track: 'A', title: 'Bug A', reason: 'Clear NPE' },
        fb_b: { route: 'auto_acp', track: 'B', title: 'Redesign B', reason: 'UI polish' },
        fb_reply_fail: { route: 'reply_user', track: 'C', title: 'Ask user', reason: 'Need repro', replyDraft: { body: '请提供复现步骤' } },
        fb_reply_off: { route: 'reply_user', track: 'C', title: 'Ask user off', reason: 'Need repro', replyDraft: { body: '请提供复现步骤' } },
      };
      const mock = makeInteractiveMockAcp(async ({ promptText, sendChunk }) => {
        const tid = /threadId=([^\s|]+)/.exec(promptText)?.[1] ?? '';
        sendChunk(JSON.stringify(verdictsByThread[tid]));
        return {};
      });
      const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', spawnImpl: mock.spawnImpl, logger: silentLogger });
      const failingInbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => false, updateFeedbackStatus: async () => true,
      };
      const runCase = (threadId: string, cfg: DaemonLocalConfig) => runSingleFeedbackTriage({
        event: { id: 1, eventType: 'feedback.created', appId: 'shop-web', threadId, payload: { title: threadId }, createdAt: '2026-12-07T00:00:00Z' },
        store, logger: silentLogger, homeDir, triagePool: pool, inbox: failingInbox, skillsCatalog: catalog,
        loadGlobalConfig: createDefaultGlobalConfig, loadDaemonConfig: () => cfg,
      });

      // autoRunBugfix: false gates Track A even when autonomousDefault: true; Track B queues!
      const cfgNoBugfix: DaemonLocalConfig = {
        mode: 'acp-triage', repoPaths: { 'shop-web': repoDir },
        triage: { engine: 'agy-acp', autoRunBugfix: false, autonomousDefault: true },
        dispatch: { injectSkillsByRoute: { auto_acp: ['fix-root'] } },
      };
      const resA1 = await runCase('fb_a', cfgNoBugfix);
      const resB1 = await runCase('fb_b', cfgNoBugfix);
      expect(resA1.workOrder.status).toBe('needs_human');
      expect(resA1.workOrder.injectedSkills).toContain('fix-root');
      expect(resB1.workOrder.status).toBe('queued');
      expect(resB1.workOrder.injectedSkills).toContain('fix-root');

      // autonomousDefault: false gates Track B even when autoRunBugfix: true; Track A queues!
      const cfgNoAuto: DaemonLocalConfig = {
        mode: 'acp-triage', repoPaths: { 'shop-web': repoDir },
        triage: { engine: 'agy-acp', autoRunBugfix: true, autonomousDefault: false },
      };
      const resA2 = await runCase('fb_a', cfgNoAuto);
      const resB2 = await runCase('fb_b', cfgNoAuto);
      expect(resA2.workOrder.status).toBe('queued');
      expect(resB2.workOrder.status).toBe('needs_human');

      // Explicit injectSkillsByRoute override still respected
      const cfgCustom: DaemonLocalConfig = {
        mode: 'acp-triage', repoPaths: { 'shop-web': repoDir },
        triage: { engine: 'agy-acp' },
        dispatch: { injectSkillsByRoute: { auto_acp: ['fix-root', 'clean-prose'] } },
      };
      const resCustom = await runCase('fb_b', cfgCustom);
      expect(resCustom.workOrder.injectedSkills).toEqual(['fix-root', 'clean-prose']);

      // reply_user when reply fails or autoReplyNeedsInfo=false stays needs_human (NOT stranded in needs_info!)
      const resFailReply = await runCase('fb_reply_fail', { mode: 'acp-triage', repoPaths: { 'shop-web': repoDir }, triage: { engine: 'agy-acp', autoReplyNeedsInfo: true } });
      const resOffReply = await runCase('fb_reply_off', { mode: 'acp-triage', repoPaths: { 'shop-web': repoDir }, triage: { engine: 'agy-acp', autoReplyNeedsInfo: false } });
      expect(resFailReply.workOrder.status).toBe('needs_human');
      expect(resOffReply.workOrder.status).toBe('needs_human');

      await pool.close();
    } finally {
      store.close();
    }
  });

  test('detectAcpSoftFailure avoids UI prose false positives, worker fails fast on exhausted execution, and retries Gemini on another slot', async () => {
    const homeDir = harness.makeTempDir('execution-hardening');
    const repoDir = path.join(homeDir, 'repo');
    initTempGitRepo(repoDir);

    const exhausted = {
      model: 'gemini-2.5-pro', fallbackFromModel: null, bin: null, launcherPath: null,
      env: undefined, slot: null, source: 'exhausted' as const, exhausted: true,
      exhaustedReason: new QuotaExhaustedError('gemini-2.5-pro', null).message,
    };

    // Tightened detectAcpSoftFailure: no multiline false positives or UI prose false positives
    const longFix = `${'Implemented fixes across components.\n'.repeat(12)}⚠ Session expired banner now redirects cleanly to /login.\nRate limit exceeded toast displays countdown.`;
    expect(detectAcpSoftFailure(longFix)).toBeNull();
    expect(detectAcpSoftFailure('Updated auth UI.\nRate limit exceeded toast now displays a countdown timer.')).toBeNull();
    expect(detectAcpSoftFailure('Rate limit exceeded toast now displays a countdown timer.')).toBeNull();
    expect(detectAcpSoftFailure('Session expired banner now redirects to /login.')).toBeNull();
    expect(detectAcpSoftFailure('⚠ Quota exceeded for gemini-2.5-pro.')).toMatch(/Quota exceeded/i);
    // Mid-run trailing provider quota abort after long partial output MUST still be detected
    const midRunQuotaAbort = `${'Implementation is delegated to one owner with data shape fixed.\n'.repeat(15)}⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 74h30m6s.`;
    expect(detectAcpSoftFailure(midRunQuotaAbort)).toMatch(/Third-party quota reached/i);

    // AcpWorkerManager fails fast into needs_human on exhausted account without spawning ACP
    const store = new DaemonStore(':memory:');
    try {
      let spawnCount = 0;
      const mgrExhausted = new AcpWorkerManager({
        homeDir, logger: silentLogger, skillsCatalog: [],
        spawnImpl: () => { spawnCount += 1; throw new Error('must not spawn'); },
        accountResolver: async () => exhausted,
      });
      const woEx = store.upsertWorkOrder({ id: 'wo_ex', appId: 'shop-web', title: 'Exhausted', status: 'queued', track: 'A', threadIds: ['fb_ex'] });
      const resEx = await mgrExhausted.runWorkOrder(woEx, { repoRoot: repoDir, store, logger: silentLogger, homeDir, workerModel: 'gemini-2.5-pro' });
      expect(resEx.outcome).toBe('failed');
      expect(spawnCount).toBe(0);
      expect(store.getWorkOrder('wo_ex')?.status).toBe('needs_human');
      expect(store.getWorkOrder('wo_ex')?.workerError).toMatch(/quota/i);

      // Gemini soft failure on Slot #1 retries ONCE with bypassCache + excludeSlots:{1} on Slot #11
      const resolverCalls: Array<{ modelId: string; bypassCache?: boolean; excluded: number[] }> = [];
      let gemAttempt = 0;
      const gemMock = makeInteractiveMockAcp(async ({ sendChunk }) => {
        gemAttempt += 1;
        if (gemAttempt === 1) { sendChunk('⚠ Quota exceeded for Gemini on slot 1.'); return {}; }
        sendChunk('Fixed bug cleanly on slot 11.');
        return {};
      });
      const mgrGem = new AcpWorkerManager({
        homeDir, logger: silentLogger, skillsCatalog: [], spawnImpl: gemMock.spawnImpl,
        accountResolver: async (modelId, o) => {
          const excluded = [...(o?.excludeSlots ?? [])];
          resolverCalls.push({ modelId, bypassCache: o?.bypassCache, excluded });
          const slot = excluded.includes(1) ? 11 : 1;
          return {
            model: modelId, fallbackFromModel: null, bin: '/mock/agy',
            launcherPath: `/bin/agent-${slot}`, env: { AGY_ACCOUNT_SLOT: String(slot) },
            slot, source: 'hook',
          };
        },
      });
      const woGem = store.upsertWorkOrder({ id: 'wo_gem_retry', appId: 'shop-web', title: 'Gemini retry', status: 'queued', track: 'A', threadIds: ['fb_gr'] });
      const resGem = await mgrGem.runWorkOrder(woGem, { repoRoot: repoDir, store, logger: silentLogger, homeDir, workerModel: 'gemini-2.5-pro', allowAutoShip: false });
      expect(resGem.outcome).toBe('completed');
      expect(resolverCalls).toEqual([
        { modelId: 'gemini-2.5-pro', bypassCache: undefined, excluded: [] },
        { modelId: 'gemini-2.5-pro', bypassCache: true, excluded: [1] },
      ]);
      expect(gemMock.spawns.map(s => s.env?.AGY_ACCOUNT_SLOT)).toEqual(['1', '11']);
      expect(store.getWorkOrder('wo_gem_retry')?.accountSlot).toBe(11);
    } finally {
      store.close();
    }
  });

  test('AcpRpcClient escalates SIGTERM to SIGKILL, pool.close disposes in-flight handshakes, and pool compares effectiveModel family', async () => {
    const activities: string[] = [];
    const hungMock = makeInteractiveMockAcp(async ({ sendChunk, sendToolCall }) => {
      sendToolCall('read_file');
      sendChunk('Analyzing issue...');
      return {};
    }, { ignoreSigterm: true });

    const client = new AcpRpcClient({ agyBin: '/mock/agy', spawnImpl: hungMock.spawnImpl, killGraceMs: 25, logger: silentLogger });
    await client.initialize();
    const sess = await client.newSession({ cwd: '/tmp' });
    await client.prompt(sess.sessionId, [{ type: 'text', text: 'go' }], { onActivity: a => activities.push(a) });
    expect(activities).toEqual(['工具调用: read_file (running)', 'Analyzing issue...']);
    await client.dispose();
    expect(hungMock.killSignals).toEqual(['SIGTERM', 'SIGKILL']);

    // Pool tracks in-flight openFreshSlot client and disposes it when pool.close() runs mid-handshake
    let releaseInit!: () => void;
    const initGate = new Promise<void>(r => { releaseInit = r; });
    const slowInitMock = makeInteractiveMockAcp(async () => ({}), { holdInitialize: initGate });
    const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', spawnImpl: slowInitMock.spawnImpl, logger: silentLogger });
    const inflight = pool.prompt({ appId: 'shop-web', cwd: '/tmp', model: 'gemini-2.5-flash', blocks: [{ type: 'text', text: 'hi' }] });
    await Bun.sleep(15);
    await pool.close();
    releaseInit();
    await expect(inflight).rejects.toThrow(/disposed|closed/i);
    expect(slowInitMock.killSignals.length).toBeGreaterThanOrEqual(1);

    // Pool checks effectiveModel family (not requested model) when rotating
    const famMock = makeInteractiveMockAcp(async ({ sendChunk }) => { sendChunk('ok'); return {}; });
    let resolveCount = 0;
    const famPool = new AcpTriageSessionPool({
      spawnImpl: famMock.spawnImpl, logger: silentLogger,
      accountResolver: async modelId => {
        resolveCount += 1;
        return {
          model: resolveCount === 1 ? 'gemini-2.5-flash' : modelId,
          fallbackFromModel: resolveCount === 1 ? modelId : null,
          bin: '/mock/agy', launcherPath: '/bin/agy', env: { AGY_ACCOUNT_SLOT: String(resolveCount) },
          slot: resolveCount, source: 'hook',
        };
      },
    });
    await famPool.prompt({ appId: 'shop-web', cwd: '/tmp', model: 'claude-sonnet-4-6', blocks: [{ type: 'text', text: 't1' }] });
    await famPool.prompt({ appId: 'shop-web', cwd: '/tmp', model: 'claude-opus-4-6', blocks: [{ type: 'text', text: 't2' }] });
    expect(resolveCount).toBe(2); // Evicted Gemini fallback slot instead of setting Claude on a Gemini slot!
    await famPool.close();
  });

  test('AcpWorkerManager tracks live WorkerLiveProgress and cancelWorkOrder aborts queued and running jobs cleanly without auto-ship', async () => {
    const homeDir = harness.makeTempDir('worker-progress-cancel');
    const repoDir = path.join(homeDir, 'repo');
    initTempGitRepo(repoDir);
    const store = new DaemonStore(':memory:');
    try {
      let enteredRunning!: () => void;
      const runningReady = new Promise<void>(r => { enteredRunning = r; });
      const mock = makeInteractiveMockAcp(async ({ cwd, sendToolCall, sendChunk }) => {
        writeFileSync(path.join(cwd!, 'wip.ts'), 'export const partial = true;\n', 'utf8');
        sendToolCall('edit_file');
        sendChunk('Patching checkout form...');
        enteredRunning();
        return await new Promise(() => {});
      });

      const mgr = new AcpWorkerManager({
        maxConcurrentWorkers: 1, homeDir, logger: silentLogger, skillsCatalog: [], killGraceMs: 25,
        spawnImpl: mock.spawnImpl,
        accountResolver: async modelId => ({
          model: modelId, fallbackFromModel: null, bin: '/mock/agy', launcherPath: '/bin/agy',
          env: { AGY_ACCOUNT_SLOT: '11' }, slot: 11, source: 'hook',
        }),
      });
      const wo1 = store.upsertWorkOrder({ id: 'wo_live_1', appId: 'shop-web', title: 'Running job', status: 'queued', track: 'A', threadIds: ['fb_l1'] });
      const wo2 = store.upsertWorkOrder({ id: 'wo_live_2', appId: 'shop-web', title: 'Queued job', status: 'queued', track: 'A', threadIds: ['fb_l2'] });

      const p1 = mgr.runWorkOrder(wo1, { repoRoot: repoDir, store, logger: silentLogger, homeDir, workerModel: 'gemini-2.5-pro', allowAutoShip: true });
      const p2 = mgr.runWorkOrder(wo2, { repoRoot: repoDir, store, logger: silentLogger, homeDir, workerModel: 'gemini-2.5-pro', allowAutoShip: true });
      await runningReady;
      for (let i = 0; i < 20 && mgr.getProgress('wo_live_1')?.lastActivity !== 'Patching checkout form...'; i += 1) await Bun.sleep(5);

      const prog1 = mgr.getProgress('wo_live_1');
      const prog2 = mgr.getProgress('wo_live_2');
      const allProg = mgr.listProgress();
      expect(prog1).toMatchObject({
        workOrderId: 'wo_live_1', phase: 'running', accountSlot: 11, model: 'gemini-2.5-pro',
        lastActivity: 'Patching checkout form...',
      });
      expect(prog2).toMatchObject({ workOrderId: 'wo_live_2', phase: 'queued' });
      expect(Object.keys(allProg).sort()).toEqual(['wo_live_1', 'wo_live_2']);

      // Cancel queued worker first
      const cancel2 = await mgr.cancelWorkOrder('wo_live_2', store);
      expect(cancel2.cancelled).toBe(true);
      expect(cancel2.workOrder).toMatchObject({ status: 'needs_human', workerError: '已手动中止运行' });
      expect((await p2).outcome).toBe('failed');

      // Cancel running worker -> kills ACP client, preserves partial edits, sets needs_human, never auto-ships
      const cancel1 = await mgr.cancelWorkOrder('wo_live_1', store);
      expect(cancel1.cancelled).toBe(true);
      expect(cancel1.workOrder).toMatchObject({ status: 'needs_human', workerError: '已手动中止运行' });
      expect(cancel1.workOrder?.workerSummary).toContain('wip.ts');
      expect((await p1).outcome).toBe('failed');
      expect(mgr.getProgress('wo_live_1')).toBeNull();
      expect(mgr.listProgress()).toEqual({});

      // Cancelling non-running job returns cancelled: false gracefully
      const cancelIdle = await mgr.cancelWorkOrder('wo_live_1', store);
      expect(cancelIdle.cancelled).toBe(false);
    } finally {
      store.close();
    }
  });

  test('AcpRpcClient idleTimeoutMs resets on streaming activity and fails fast when silent', async () => {
    const activeMock = makeInteractiveMockAcp(async ({ sendChunk }) => {
      for (let i = 1; i <= 4; i += 1) {
        await Bun.sleep(20);
        sendChunk(`step-${i};`);
      }
      return {};
    });
    const activeClient = new AcpRpcClient({ agyBin: '/mock/agy', spawnImpl: activeMock.spawnImpl, logger: silentLogger });
    await activeClient.initialize();
    const s1 = await activeClient.newSession({ cwd: '/tmp' });
    const okRes = await activeClient.prompt(s1.sessionId, [{ type: 'text', text: 'work' }], { timeoutMs: 5000, idleTimeoutMs: 55 });
    expect(okRes.text).toBe('step-1;step-2;step-3;step-4;');
    await activeClient.dispose();

    const silentMock = makeInteractiveMockAcp(async () => await new Promise(() => {}));
    const silentClient = new AcpRpcClient({ agyBin: '/mock/agy', spawnImpl: silentMock.spawnImpl, killGraceMs: 20, logger: silentLogger });
    await silentClient.initialize();
    const s2 = await silentClient.newSession({ cwd: '/tmp' });
    await expect(
      silentClient.prompt(s2.sessionId, [{ type: 'text', text: 'hang' }], { timeoutMs: 5000, idleTimeoutMs: 45 }),
    ).rejects.toThrow(/ACP prompt stalled \(no activity for 45ms\)/i);
    await silentClient.dispose();
  });

  test('takeover survives restart and cloud needs_info; replies reach only the owner until explicit handback', async () => {
    const homeDir = harness.makeTempDir('manual-owner');
    const repoRoot = path.join(homeDir, 'repo');
    initTempGitRepo(repoRoot);
    const rex = path.join(homeDir, '.local/bin/rex');
    mkdirSync(path.dirname(rex), { recursive: true });
    writeFileSync(rex, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const cfg: DaemonLocalConfig = { mode: 'acp-triage', autoWakeRex: true, repoPaths: { demo: repoRoot }, triage: { autoRunBugfix: true }, dispatch: { runner: 'agy-acp' } };
    saveDaemonLocalConfig(cfg, path.join(homeDir, '.config/shipbox/daemon.json'));
    const db = path.join(homeDir, 'daemon.db');
    let store = new DaemonStore(db);
    const order = store.upsertWorkOrder({
      id: 'wo_owner', appId: 'demo', title: 'Owner', status: 'needs_info', track: 'A',
      primaryThreadId: 'fb_owner', threadIds: ['fb_owner'], acpSessionId: 'old', workerCostCny: 11,
    });
    let live = true;
    const sends: string[][] = [];
    const execCmd: ExecCmdFn = async (_bin, args) => {
      if (args[0] === 'send') sends.push([...args]);
      const json = args[0] === 'ls' ? { sessions: [{ session_id: 'session:1' }] }
        : args[0] === 'block' ? { blocks: live ? [{ block_id: 'block:1' }] : [] } : { block_id: 'block:1' };
      return { exitCode: 0, stdout: JSON.stringify(json), stderr: '' };
    };
    const mock = makeInteractiveMockAcp(async () => ({ text: 'NO_CODE_CHANGE: true\nUSER_SUMMARY: done' }));
    const workerManager = new AcpWorkerManager({ homeDir, spawnImpl: mock.spawnImpl, agyBin: '/mock/agy' });
    const opts = { homeDir, execCmd, workOrderId: order.id, workerManager, logger: silentLogger };
    try {
      await attachWorkOrderRex({ ...opts, store });
      store.close();
      store = new DaemonStore(db);
      expect(store.listWorkOrderEvents(order.id).map(e => e.kind)).toEqual(['created', 'rex_attached']);
      const reconciler = new DaemonReconciler({
        store, homeDir, execCmd, rexGraceMs: 0, inbox: null, isWorkerActive: id => workerManager.isRunning(id),
        listCloudFeedback: async f => f?.status === 'needs_info' ? [{ id: 'fb_owner', appId: 'demo', status: 'needs_info' }] : [],
      });
      expect(await reconciler.reconcileCloudClosedStatus()).toBe(1);
      expect(store.getWorkOrder(order.id)).toMatchObject({ manualControl: true, status: 'needs_info', workerCostCny: 11 });
      const config = { homeDir, loadGlobalConfig: createDefaultGlobalConfig, loadDaemonConfig: () => cfg };
      const bus = new PluginBus({ store, logger: silentLogger, plugins: [
        createAcpTriagePlugin(config), createAcpWorkerPlugin({ ...config, workerManager, awaitCompletion: true }),
        createRexAgyCodexPlugin({ ...config, execCmd }),
      ] });
      const reply: DaemonEvent = { id: 585, eventType: 'feedback.replied', threadId: 'fb_owner', appId: 'demo', payload: { role: 'reporter', bodyPreview: 'detail' }, createdAt: new Date().toISOString() };
      await bus.enqueue(reply);
      await bus.enqueue(reply);
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain('block:1');
      expect(sends[0]?.at(-1)).toContain('detail');
      expect((await attachWorkOrderRex({ ...opts, store, forceNew: true })).outcome).toBe('woke_existing');
      await expect(triggerWorkOrderAcpWorker({ ...opts, store, runner: 'amp-orb' })).rejects.toThrow('人工接管');
      await expect(triggerWorkOrderAcpWorker({ ...opts, store, handback: true })).rejects.toThrow('关闭');
      await expect(triggerWorkOrderAcpWorker({ ...opts, store, handback: true, execCmd: async (bin, args) =>
        args[0] === 'block' ? { exitCode: 0, stdout: '{}', stderr: '' } : execCmd(bin, args),
      })).rejects.toThrow('无法确认');
      expect((await workerManager.runWorkOrder(order, { store, repoRoot, logger: silentLogger })).outcome).toBe('already_running');
      live = false;
      expect(await reconciler.reconcileRexWorkOrders()).toBe(1);
      await bus.enqueue({ ...reply, id: 586 });
      expect(store.getWorkOrder(order.id)).toMatchObject({ status: 'needs_human', manualControl: true, acpSessionId: 'old' });
      expect(sends).toHaveLength(1);
      expect(mock.spawns).toHaveLength(0);
      const run = await triggerWorkOrderAcpWorker({ ...opts, store, handback: true });
      expect(run.started).toBe(true);
      expect(run.result?.outcome).toBe('completed');
      expect(mock.spawns).toHaveLength(1);
      expect(store.getWorkOrder(order.id)?.manualControl).toBe(false);
      await expect(triggerWorkOrderAcpWorker({ ...opts, store, handback: true })).rejects.toThrow('已变化');
    } finally {
      await workerManager.dispose();
      store.close();
    }
  });

  test('attachWorkOrderRex hands off running headless ACP worker seamlessly, auto-continues via agent -r -i, reuses live Rex block, and allows ship', async () => {
    const homeDir = harness.makeTempDir('handoff-rex');
    const repoDir = path.join(homeDir, 'repo');
    initTempGitRepo(repoDir);
    const fakeBin = path.join(homeDir, '.local', 'bin');
    mkdirSync(fakeBin, { recursive: true });
    for (const bin of ['rex', 'agent', 'agent11']) {
      const p = path.join(fakeBin, bin);
      writeFileSync(p, '#!/bin/sh\nexit 0\n', 'utf8');
      chmodSync(p, 0o755);
    }
    saveDaemonLocalConfig({ repoPaths: { 'shop-web': repoDir } }, path.join(homeDir, '.config', 'shipbox', 'daemon.json'));

    const store = new DaemonStore(':memory:');
    try {
      let enteredRunning!: () => void;
      const runningReady = new Promise<void>(r => { enteredRunning = r; });
      const mockAcp = makeInteractiveMockAcp(async ({ cwd, sendChunk }) => {
        writeFileSync(path.join(cwd!, 'app.ts'), 'export const ok = true;\n', 'utf8');
        sendChunk('Modifying app.ts...');
        enteredRunning();
        return await new Promise(() => {});
      });

      const mgr = new AcpWorkerManager({
        maxConcurrentWorkers: 2, homeDir, logger: silentLogger, skillsCatalog: [], killGraceMs: 20,
        spawnImpl: mockAcp.spawnImpl,
        accountResolver: async modelId => ({
          model: modelId, fallbackFromModel: null, bin: '/mock/agy',
          launcherPath: path.join(fakeBin, 'agy'),
          env: { AGY_ACCOUNT_SLOT: '11' }, slot: 11, source: 'hook',
        }),
      });
      const wo = store.upsertWorkOrder({
        id: 'wo_handoff_1', appId: 'shop-web', title: 'Seamless handoff', status: 'queued', track: 'B',
        primaryThreadId: 'fb_h1', threadIds: ['fb_h1'],
      });
      const workerPromise = mgr.runWorkOrder(wo, { repoRoot: repoDir, store, logger: silentLogger, homeDir, allowAutoShip: true });
      await runningReady;
      expect(mgr.isRunning(wo.id)).toBe(true);

      let liveBlocks: Array<{ block_id: string; window_id: string }> = [];
      const rexCalls: Array<{ cmd: string; args: readonly string[] }> = [];
      const mockRexExec: ExecCmdFn = async (cmd, args) => {
        rexCalls.push({ cmd, args });
        if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:shop', label: 'shop-web' }] }), stderr: '' };
        if (args[0] === 'block' && args[1] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ blocks: liveBlocks }), stderr: '' };
        if (args[0] === 'window' && args[1] === 'new') {
          liveBlocks = [{ block_id: 'block:rex-1', window_id: 'win:rex-1' }];
          return { exitCode: 0, stdout: JSON.stringify({ session_id: 'session:shop', window_id: 'win:rex-1', block_id: 'block:rex-1' }), stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      };

      const handoffRes = await attachWorkOrderRex({
        workOrderId: wo.id, store, homeDir, workerManager: mgr, logger: silentLogger, execCmd: mockRexExec,
      });
      const workerResult = await workerPromise;
      expect(workerResult.outcome).toBe('completed');
      expect(mgr.isRunning(wo.id)).toBe(false);
      expect(handoffRes).toEqual({
        outcome: 'resumed_acp', rexWindowId: 'win:rex-1', rexBlockId: 'block:rex-1', acpSessionId: 's_1',
      });
      const spawnCall = rexCalls.find(c => c.args[0] === 'window' && c.args[1] === 'new')!;
      const hDd = spawnCall.args.indexOf('--');
      expect(spawnCall.args[hDd + 1]).toBe('agy');
      expect(spawnCall.args[hDd + 2]).toBe('--settings');
      expect((JSON.parse(spawnCall.args[hDd + 3]!) as { trustedWorkspaces: string[] }).trustedWorkspaces).toContain(path.resolve(store.getWorkOrder(wo.id)!.worktreePath!));
      expect(spawnCall.args.slice(hDd + 4, -1)).toEqual(['-r', 's_1', '-i']);
      expect(spawnCall.args.at(-1)).toContain('无缝切换');

      const afterHandoff = store.getWorkOrder(wo.id)!;
      expect(afterHandoff).toMatchObject({ status: 'in_progress', sessionRef: 'block:rex-1', acpSessionId: 's_1', workerError: null });

      // Second click reuses live Rex block instead of opening a duplicate window
      rexCalls.length = 0;
      const focusRes = await attachWorkOrderRex({
        workOrderId: wo.id, store, homeDir, workerManager: mgr, logger: silentLogger, execCmd: mockRexExec,
      });
      expect(focusRes).toEqual({
        outcome: 'woke_existing', rexWindowId: 'win:rex-1', rexBlockId: 'block:rex-1', acpSessionId: 's_1',
      });
      expect(rexCalls.some(c => c.args[0] === 'block' && c.args[1] === 'focus' && c.args[2] === 'block:rex-1')).toBe(true);
      expect(rexCalls.some(c => c.args[0] === 'window' && c.args[1] === 'new')).toBe(false);

      // Once user commits inside worktree during Rex takeover, shipWorkOrder succeeds without work_order_active block
      execFileSync('git', ['add', 'app.ts'], { cwd: afterHandoff.worktreePath!, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'fix: rex handoff commit'], { cwd: afterHandoff.worktreePath!, stdio: 'pipe' });
      const shipped = await shipWorkOrder({
        workOrder: afterHandoff, repoRoot: repoDir, store, homeDir, shipCommand: 'echo deployed', logger: silentLogger,
      });
      expect(shipped.ok).toBe(true);
      expect(shipped.code).toBe('shipped');
      expect(store.getWorkOrder(wo.id)?.manualControl).toBe(false);
    } finally {
      store.close();
    }
  });

  test('reconcileOrphanedWorkers does not demote or emit self-heal during Rex handoff window, and failed Rex spawn transitions cleanly to needs_human', async () => {
    const homeDir = harness.makeTempDir('handoff-race');
    const repoDir = path.join(homeDir, 'repo');
    initTempGitRepo(repoDir);
    const fakeBin = path.join(homeDir, '.local', 'bin');
    mkdirSync(fakeBin, { recursive: true });
    for (const bin of ['rex', 'agy']) {
      const p = path.join(fakeBin, bin);
      writeFileSync(p, '#!/bin/sh\nexit 0\n', 'utf8');
      chmodSync(p, 0o755);
    }
    saveDaemonLocalConfig({ repoPaths: { 'shop-web': repoDir } }, path.join(homeDir, '.config', 'shipbox', 'daemon.json'));

    const store = new DaemonStore(':memory:');
    try {
      const startHangingWorker = async (woId: string, mgr: AcpWorkerManager) => {
        let enteredRunning!: () => void;
        const ready = new Promise<void>(r => { enteredRunning = r; });
        const mockAcp = makeInteractiveMockAcp(async ({ sendChunk }) => {
          sendChunk('working...');
          enteredRunning();
          return await new Promise(() => {});
        });
        const wo = store.upsertWorkOrder({
          id: woId, appId: 'shop-web', title: `Handoff ${woId}`, status: 'queued', track: 'B',
          primaryThreadId: `fb_${woId}`, threadIds: [`fb_${woId}`],
        });
        const runPromise = mgr.runWorkOrder(wo, {
          repoRoot: repoDir, store, logger: silentLogger, homeDir, spawnImpl: mockAcp.spawnImpl,
          accountResolver: async modelId => ({
            model: modelId, fallbackFromModel: null, bin: '/mock/agy',
            launcherPath: path.join(fakeBin, 'agy'), env: { AGY_ACCOUNT_SLOT: '11' }, slot: 11, source: 'hook',
          }),
        });
        await ready;
        return { wo, runPromise };
      };

      const mgr = new AcpWorkerManager({ maxConcurrentWorkers: 2, homeDir, logger: silentLogger, skillsCatalog: [], killGraceMs: 20 });
      const incidents: Array<{ readonly kind: string; readonly workOrderId?: string | null }> = [];
      const reconciler = new DaemonReconciler({
        store, inbox: null, homeDir, rexGraceMs: 30_000, nowFn: () => Date.now() + 120_000, enableCostSync: false,
        isWorkerActive: id => mgr.isRunning(id),
        onIncident: inc => { incidents.push({ kind: inc.kind, workOrderId: inc.workOrderId }); },
      });

      // Case 1: Reconciler ticks right between worker exit and rex window creation
      const { wo: wo1, runPromise: p1 } = await startHangingWorker('wo_handoff_race_ok', mgr);
      let enteredRexSpawn!: () => void;
      let releaseRexSpawn!: () => void;
      const rexSpawnEntered = new Promise<void>(r => { enteredRexSpawn = r; });
      const rexSpawnGate = new Promise<void>(r => { releaseRexSpawn = r; });
      const blockingRexExec: ExecCmdFn = async (_cmd, args) => {
        if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:shop', label: 'shop-web' }] }), stderr: '' };
        if (args[0] === 'window' && args[1] === 'new') {
          enteredRexSpawn();
          await rexSpawnGate;
          return { exitCode: 0, stdout: JSON.stringify({ session_id: 'session:shop', window_id: 'win:race-1', block_id: 'block:race-1' }), stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      };

      const attachPromise = attachWorkOrderRex({
        workOrderId: wo1.id, store, homeDir, workerManager: mgr, logger: silentLogger, execCmd: blockingRexExec,
      });
      await rexSpawnEntered;
      // ACP worker has already exited, while Rex spawn is still in flight
      expect((await p1).outcome).toBe('completed');
      expect(mgr.isRunning(wo1.id)).toBe(true);

      const midReconcile = await reconciler.reconcileOnce();
      expect(midReconcile.orphanedWorkersDemoted).toBe(0);
      expect(incidents).toHaveLength(0);
      expect(store.getWorkOrder(wo1.id)?.status).toBe('in_progress');
      expect(store.getWorkOrder(wo1.id)?.workerError).toBeNull();

      releaseRexSpawn();
      const attachRes = await attachPromise;
      expect(attachRes.rexBlockId).toBe('block:race-1');
      expect(mgr.isRunning(wo1.id)).toBe(false);
      expect(store.getWorkOrder(wo1.id)).toMatchObject({ status: 'in_progress', sessionRef: 'block:race-1', workerError: null });
      expect(store.listWorkOrderEvents(wo1.id).some(e => e.kind === 'run_failed')).toBe(false);

      // Case 2: Rex spawn fails after stopping worker -> transitions cleanly to needs_human without orphan false-alarm
      const { wo: wo2, runPromise: p2 } = await startHangingWorker('wo_handoff_race_fail', mgr);
      const failingRexExec: ExecCmdFn = async (_cmd, args) => {
        if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [] }), stderr: '' };
        // With no live sessions the spawn is `session new` outside Rex and `window new` inside it (REX_SESSION set).
        if ((args[0] === 'window' || args[0] === 'session') && args[1] === 'new') return { exitCode: 1, stdout: '', stderr: 'rex server unavailable' };
        return { exitCode: 0, stdout: '', stderr: '' };
      };
      await expect(attachWorkOrderRex({
        workOrderId: wo2.id, store, homeDir, workerManager: mgr, logger: silentLogger, execCmd: failingRexExec,
      })).rejects.toThrow('rex attach spawn failed');
      await p2;
      expect(mgr.isRunning(wo2.id)).toBe(false);
      expect(store.getWorkOrder(wo2.id)?.status).toBe('needs_human');
      expect(store.getWorkOrder(wo2.id)?.workerError).toContain('移交 Rex 失败');
      expect((await reconciler.reconcileOnce()).orphanedWorkersDemoted).toBe(0);
      expect(incidents).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  test('AcpWorkerManager retries execution resolution with bypassCache when setModel rejects Unknown model ID on fallback slot', async () => {
    const homeDir = harness.makeTempDir('setmodel-retry');
    const repoDir = path.join(homeDir, 'repo');
    initTempGitRepo(repoDir);
    const store = new DaemonStore(':memory:');
    try {
      let resolveCalls = 0;
      let sawBypassCache = false;
      const seenSlots: Array<string | undefined> = [];

      const spawnImpl: AcpSpawnFn = (_cmd, opts) => {
        const slot = opts.env?.AGY_ACCOUNT_SLOT;
        seenSlots.push(slot);
        let outCtrl!: ReadableStreamDefaultController<Uint8Array>;
        let exitedResolve!: (code: number) => void;
        const stdout = new ReadableStream<Uint8Array>({ start(c) { outCtrl = c; } });
        const exited = new Promise<number>(r => { exitedResolve = r; });
        const send = (obj: unknown) => { try { outCtrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); } catch {} };
        const exitNow = () => { try { outCtrl.close(); } catch {} exitedResolve(0); };
        let buf = '';
        return {
          stdin: {
            write(chunk: string) {
              buf += chunk;
              for (const line of buf.split('\n').slice(0, -1)) {
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
                if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
                else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sid_${slot ?? 'default'}` } });
                else if (msg.method === 'session/set_model') {
                  if (slot !== '11') {
                    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `Unknown model ID: ${String(msg.params?.modelId)}` } });
                  } else {
                    send({ jsonrpc: '2.0', id: msg.id, result: {} });
                  }
                } else if (msg.method === 'session/prompt') {
                  writeFileSync(path.join(opts.cwd!, 'fixed.ts'), 'export const fixed = true;\n', 'utf8');
                  execFileSync('git', ['add', 'fixed.ts'], { cwd: opts.cwd!, stdio: 'pipe' });
                  execFileSync('git', ['commit', '-m', 'fix: recovered on slot 11'], { cwd: opts.cwd!, stdio: 'pipe' });
                  send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
                } else if (msg.id !== undefined) {
                  send({ jsonrpc: '2.0', id: msg.id, result: {} });
                }
              }
              buf = buf.slice(buf.lastIndexOf('\n') + 1);
            },
            flush() {},
            end() { exitNow(); },
          },
          stdout, exited,
          kill() { exitNow(); },
        };
      };

      const mgr = new AcpWorkerManager({
        maxConcurrentWorkers: 1, homeDir, logger: silentLogger, skillsCatalog: [], killGraceMs: 20, spawnImpl,
        accountResolver: async (modelId, opts) => {
          resolveCalls += 1;
          if (opts?.bypassCache) sawBypassCache = true;
          if (resolveCalls === 1) {
            return { model: modelId, fallbackFromModel: null, bin: '/mock/agy', launcherPath: null, env: {} as Record<string, string>, slot: null, source: 'default' };
          }
          return { model: modelId, fallbackFromModel: null, bin: '/mock/agy', launcherPath: null, env: { AGY_ACCOUNT_SLOT: '11' } as Record<string, string>, slot: 11, source: 'hook' };
        },
      });
      const wo = store.upsertWorkOrder({
        id: 'wo_setmodel_retry', appId: 'shop-web', title: 'Recover unknown model', status: 'queued', track: 'B',
        primaryThreadId: 'fb_sm1', threadIds: ['fb_sm1'],
      });
      const res = await mgr.runWorkOrder(wo, {
        repoRoot: repoDir, store, logger: silentLogger, homeDir, workerModel: 'model-pro-high', allowAutoShip: false,
      });
      expect(res.outcome).toBe('completed');
      expect(resolveCalls).toBe(2);
      expect(sawBypassCache).toBe(true);
      expect(seenSlots).toEqual([undefined, '11']);
      expect(store.getWorkOrder(wo.id)).toMatchObject({ status: 'ready_review', accountSlot: 11, workerError: null });
    } finally {
      store.close();
    }
  });
});

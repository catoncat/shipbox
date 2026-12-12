import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, type FeedbackDetailRecord } from '@shipbox/core';
import { AcpRpcClient, AcpTriageSessionPool, computeAcpUsageCostCny, resolveAgyBinary, type AcpProcessLike, type AcpSpawnFn } from '../src/acp-client';
import { createAcpTriagePlugin, createInboxAdminClient, parseAcpTriageVerdict, runSingleFeedbackTriage, type InboxAdminClient } from '../src/plugin-acp-triage';
import { parseAcpTriageVerdictStrict, validateAcpTriageVerdictResponse } from '../src/triage-prompt';
import { AcpWorkerManager, createAcpWorkerPlugin, startWorkOrderAcpWorker } from '../src/plugin-acp-worker';
import { createDaemonLogger, PluginBus } from '../src/index';
import {
  attachWorkOrderInRex, createRexAgyCodexPlugin, discoverLiveRexTargets, openBacklogAnalysisInRex,
  type ExecCmdFn, type LiveRexTarget,
} from '../src/plugin-rex';
import { discoverInstalledSkills } from '../src/skills';
import { DaemonStore } from '../src/store';
import { reconcileWorkOrderTranscriptCosts } from '../src/worker-cost';
import type { DaemonEvent, DaemonLocalConfig, DaemonPolicyHooks, WorkOrderRecord } from '../src/types';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());
const silentLogger = createDaemonLogger(() => {});
const enc = new TextEncoder();

interface PromptCtx {
  sessionId: string; prompt: unknown[]; cwd?: string;
  sendUpdate: (text: string) => void; sendPermissionReq: (id: number) => void; sendRawSplit: (line: string) => void;
}
function createMockAcpHarness(
  onPrompt: (req: PromptCtx) => Promise<{ text?: string; usage?: Record<string, unknown>; stopReason?: string }>,
  harnessOpts?: {
    readonly onNewSession?: (ctx: { spawnIndex: number; env?: Readonly<Record<string, string | undefined>> }) => string | null | void;
  },
) {
  const spawnedCmds: Array<{ cmd: readonly string[]; cwd?: string; env?: Readonly<Record<string, string | undefined>> }> = [];
  const receivedFrames: Array<Record<string, unknown>> = [];
  let sessionSeq = 0;
  let currentExit: ((code: number) => void) | null = null;
  let currentCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const spawnImpl: AcpSpawnFn = (cmd, opts) => {
    const spawnIndex = spawnedCmds.length + 1;
    spawnedCmds.push({ cmd, cwd: opts.cwd, env: opts.env });
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(r => { resolveExit = r; });
    let outCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { outCtrl = c; } });
    [currentExit, currentCtrl] = [resolveExit, outCtrl];
    const emit = (obj: Record<string, unknown>) => { try { outCtrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); } catch {} };
    const sendRawSplit = (line: string) => {
      const b = enc.encode(`${line}\n`);
      const mid = Math.max(1, Math.floor(b.length / 2));
      try { outCtrl.enqueue(b.slice(0, mid)); outCtrl.enqueue(b.slice(mid)); } catch {}
    };
    let buf = '';
    const closeProc = () => { try { outCtrl.close(); } catch {} resolveExit(0); };
    const proc: AcpProcessLike = {
      stdout, exited, kill: closeProc,
      stdin: {
        end: closeProc,
        write(chunk) {
          buf += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const frame = JSON.parse(line) as Record<string, unknown>;
            receivedFrames.push(frame);
            const { id, method } = frame;
            const params = (frame.params ?? {}) as Record<string, unknown>;
            if (method === 'initialize') emit({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } });
            else if (method === 'session/new') {
              const newSessionErr = harnessOpts?.onNewSession?.({ spawnIndex, env: opts.env });
              if (newSessionErr) emit({ jsonrpc: '2.0', id, error: { code: -32000, message: newSessionErr } });
              else emit({ jsonrpc: '2.0', id, result: { sessionId: `acp_sess_${++sessionSeq}`, models: { currentModelId: 'gemini-2.5-flash', availableModels: [] } } });
            }
            else if (method === 'session/set_model' || method === 'session/close') emit({ jsonrpc: '2.0', id, result: {} });
            else if (method === 'session/prompt') {
              const sid = String(params.sessionId ?? '');
              void onPrompt({
                sessionId: sid, prompt: Array.isArray(params.prompt) ? params.prompt : [], cwd: opts.cwd, sendRawSplit,
                sendUpdate: text => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }),
                sendPermissionReq: permId => emit({ jsonrpc: '2.0', id: permId, method: 'session/request_permission', params: { sessionId: sid } }),
              }).then(res => emit({ jsonrpc: '2.0', id, result: { stopReason: res.stopReason ?? 'end_turn', ...(res.usage ? { usage: res.usage } : {}), ...(res.text ? { text: res.text } : {}) } }))
                .catch(err => emit({ jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } }));
            }
          }
        },
      },
    };
    return proc;
  };
  return { spawnedCmds, receivedFrames, spawnImpl, crashCurrent() { try { currentCtrl?.close(); } catch {} currentExit?.(137); } };
}

const makeEvent = (id: number, overrides: Partial<DaemonEvent> = {}): DaemonEvent => ({
  id, eventType: 'feedback.created', appId: 'shop-web', threadId: `fb_${id}`,
  payload: { title: `Issue ${id}`, route: '/checkout', author: 'alice', bodyPreview: 'Button fails' },
  createdAt: '2026-12-06T12:00:00Z', ...overrides,
});
const makeFeedback = (id: string, overrides: Partial<FeedbackDetailRecord> = {}): FeedbackDetailRecord => ({
  id, appId: 'shop-web', status: 'open', title: `Feedback ${id}`, createdAt: '2026-12-06T12:00:00Z', updatedAt: '2026-12-06T12:00:00Z',
  route: '/checkout', pageTitle: 'Checkout', messagePreview: 'Error on click', author: 'alice', hasScreenshot: false, annotationKind: 'none',
  message: 'Clicking submit throws TypeError', viewport: { width: 1280, height: 800, dpr: 2 }, annotation: null, anchors: [], context: null,
  diagnostics: { consoleErrors: [{ ts: '2026-12-06T12:00:00Z', level: 'error', message: 'TypeError: null' }], failedRequests: [] },
  screenshotExt: null, resolutionNote: null, resolvedCommit: null, releaseNoteId: null, ...overrides,
});
function seedSkillHome(homeDir: string): void {
  const root = path.join(homeDir, '.agents', 'skills');
  const write = (rel: string, content: string) => { const p = path.join(root, rel); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, content, 'utf8'); };
  for (const s of ['fix-root', 'verify-work', 'unslop']) write(`${s}/SKILL.md`, `---\ndescription: ${s}.\n---\n`);
}

describe('shipboxd v0.4 ACP client, triage pool, policy hooks, worktree worker, and Rex resume attach', () => {
  test('AcpRpcClient & AcpTriageSessionPool handle handshake, split UTF-8 chunks, costCny, permission auto-cancel, rotation, and crash recovery', async () => {
    const fakeHome = harness.makeTempDir('agy-bin-home');
    const fakeAgy = path.join(fakeHome, '.local', 'bin', 'agy');
    mkdirSync(path.dirname(fakeAgy), { recursive: true });
    writeFileSync(fakeAgy, '#!/bin/sh\n', 'utf8');
    chmodSync(fakeAgy, 0o755);
    expect(resolveAgyBinary(fakeHome)).toBe(fakeAgy);
    let turn = 0;
    const mock = createMockAcpHarness(async ({ sessionId, sendUpdate, sendPermissionReq, sendRawSplit }) => {
      turn += 1;
      if (turn === 1) {
        sendPermissionReq(901);
        sendRawSplit(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '中文分块' } } } }));
        sendUpdate('回复完成');
        return { usage: { inputTokens: 1200, cachedReadTokens: 10000, outputTokens: 600, thoughtTokens: 400 } };
      }
      if (turn === 5) { setTimeout(() => mock.crashCurrent(), 5); return await new Promise(() => {}); }
      sendUpdate(`turn-${turn}`);
      return { usage: { inputTokens: 500, cachedReadTokens: 8000, outputTokens: 100, thoughtTokens: 0 } };
    });
    const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', homeDir: fakeHome, spawnImpl: mock.spawnImpl, logger: silentLogger, requestTimeoutMs: 5000 });
    const baseReq = { appId: 'shop-web', cwd: '/tmp', model: 'gemini-2.5-flash', systemPromptAppend: 'sys-v1', maxSessionTurns: 2 };
    const r1 = await pool.prompt({ ...baseReq, blocks: [{ type: 'text', text: 'hi' }] });
    expect(r1).toMatchObject({ text: '中文分块回复完成', sessionId: 'acp_sess_1', costCny: 0.0153 });
    expect(computeAcpUsageCostCny('gemini-2.5-flash', null)).toBeNull();
    expect(mock.spawnedCmds[0]?.cmd).toEqual(['/mock/agy', 'acp', '--disable-telemetry', '--include-default-customizations=false']);
    expect(mock.receivedFrames.some(f => f.id === 901 && (f.result as { outcome?: { outcome?: string } })?.outcome?.outcome === 'cancelled')).toBe(true);
    const [r2, r3] = await Promise.all([pool.prompt({ ...baseReq, blocks: [{ type: 'text', text: 't2' }] }), pool.prompt({ ...baseReq, blocks: [{ type: 'text', text: 't3' }] })]);
    const r4 = await pool.prompt({ ...baseReq, model: 'gemini-2.5-pro', maxSessionTurns: 5, blocks: [{ type: 'text', text: 'swap' }] });
    expect([r2.sessionId, r3.sessionId, r4.sessionId]).toEqual(['acp_sess_1', 'acp_sess_2', 'acp_sess_3']);
    expect(mock.receivedFrames.some(f => f.method === 'session/close' && (f.params as { sessionId?: string })?.sessionId === 'acp_sess_1')).toBe(true);
    await expect(pool.prompt({ ...baseReq, model: 'gemini-2.5-pro', maxSessionTurns: 5, blocks: [{ type: 'text', text: 'crash' }] })).rejects.toThrow(/exited with code 137/i);
    const r6 = await pool.prompt({ ...baseReq, model: 'gemini-2.5-pro', maxSessionTurns: 5, blocks: [{ type: 'text', text: 'recover' }] });
    expect([r6.sessionId, mock.spawnedCmds.length]).toEqual(['acp_sess_4', 2]);
    await pool.close();
    const c = new AcpRpcClient({ agyBin: '/mock/agy', spawnImpl: mock.spawnImpl, includeDefaultCustomizations: true, dangerouslySkipPermissions: true });
    await c.initialize();
    expect(mock.spawnedCmds[2]?.cmd).toEqual(['/mock/agy', 'acp', '--disable-telemetry', '--dangerously-skip-permissions']);
    await c.dispose();
  });

  test('parseAcpTriageVerdict parses raw JSON, fenced JSON, caps quickReplies at 4, and falls back to needs_human', () => {
    const raw = parseAcpTriageVerdict(JSON.stringify({
      route: 'reply_user', track: 'C', title: 'Clarify repro', reason: 'Missing steps',
      replyDraft: { body: '请提供复现步骤', status: 'needs_info', quickReplies: ['Chrome', 'Safari', 'Edge', 'Mobile', 'Extra'] },
      recommendedSkills: ['unslop', 'unslop'],
    }), 'Fallback');
    expect(raw).toMatchObject({ route: 'reply_user', track: 'C', title: 'Clarify repro', recommendedSkills: ['unslop'] });
    expect(raw.replyDraft?.quickReplies).toEqual(['Chrome', 'Safari', 'Edge', 'Mobile']);
    expect(parseAcpTriageVerdict('Verdict:\n```json\n{"route":"auto_acp","track":"A","title":"Fix NPE","reason":"Stacktrace"}\n```', 'Fallback')).toMatchObject({ route: 'auto_acp', track: 'A', title: 'Fix NPE' });
    expect(parseAcpTriageVerdict('not json', 'Original Title')).toMatchObject({ route: 'needs_human', track: 'B', title: 'Original Title' });
    expect(parseAcpTriageVerdict('{"route":"invented","title":"X","reason":"Y"}', 'Fallback').route).toBe('needs_human');
    expect(validateAcpTriageVerdictResponse('not json')).toMatch(/no JSON object/i);
    expect(validateAcpTriageVerdictResponse('{"route":"invented","title":"X","reason":"Y"}')).toMatch(/invalid route/i);
    expect(() => parseAcpTriageVerdictStrict('not json', 'Fallback')).toThrow(/no JSON object/i);
    expect(parseAcpTriageVerdictStrict('{"route":"auto_acp","track":"A","title":"Fix","reason":"Clear"}', 'Fallback')).toMatchObject({ route: 'auto_acp', track: 'A' });
  });

  test('runSingleFeedbackTriage retries malformed ACP output on a fresh session and excludes a repeatedly bad slot', async () => {
    const homeDir = harness.makeTempDir('triage-malformed-retry');
    const shopRepo = path.join(homeDir, 'src', 'shop-web');
    mkdirSync(shopRepo, { recursive: true });
    const store = new DaemonStore(':memory:');
    let promptCount = 0;
    const mockAcp = createMockAcpHarness(async ({ sendUpdate }) => {
      promptCount += 1;
      if (promptCount <= 2) {
        sendUpdate('subscription expired; no structured verdict');
        return { usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 10, thoughtTokens: 0 } };
      }
      sendUpdate(JSON.stringify({ route: 'auto_acp', track: 'A', title: 'Fix checkout crash', reason: 'Clear reproducible bug' }));
      return { usage: { inputTokens: 500, cachedReadTokens: 1000, outputTokens: 80, thoughtTokens: 0 } };
    });
    const resolverCalls: Array<{ bypassCache: boolean; excluded: number[] }> = [];
    const pool = new AcpTriageSessionPool({
      agyBin: '/mock/agy', spawnImpl: mockAcp.spawnImpl, logger: silentLogger,
      accountResolver: async (modelId, opts) => {
        const excluded = [...(opts?.excludeSlots ?? [])];
        resolverCalls.push({ bypassCache: Boolean(opts?.bypassCache), excluded });
        const slot = excluded.includes(1) ? 11 : 1;
        return {
          model: modelId, fallbackFromModel: null, bin: '/mock/agy', launcherPath: `/bin/agyx${slot}`,
          env: { AGY_ACCOUNT_SLOT: String(slot) }, slot, source: 'hook',
        };
      },
    });
    const daemonCfg: DaemonLocalConfig = {
      mode: 'acp-triage', repoPaths: { 'shop-web': shopRepo },
      triage: { engine: 'agy-acp', autoRunBugfix: true },
    };
    try {
      const res = await runSingleFeedbackTriage({
        event: makeEvent(77), store, logger: silentLogger, homeDir,
        loadGlobalConfig: createDefaultGlobalConfig,
        loadDaemonConfig: () => daemonCfg,
        triagePool: pool,
      });
      expect(res.verdict).toMatchObject({ route: 'auto_acp', track: 'A', title: 'Fix checkout crash' });
      expect(res.workOrder).toMatchObject({ status: 'queued', triageRoute: 'auto_acp' });
      expect(promptCount).toBe(3);
      expect(mockAcp.spawnedCmds).toHaveLength(3);
      expect(resolverCalls).toEqual([
        { bypassCache: false, excluded: [] },
        { bypassCache: true, excluded: [] },
        { bypassCache: true, excluded: [1] },
      ]);
      const events = store.listWorkOrderEvents(res.workOrder.id);
      expect(events.some(ev => ev.kind === 'triage_completed' && ev.accountSlot === 11 && ev.acpSessionId === 'acp_sess_3')).toBe(true);
    } finally {
      await pool.close();
      store.close();
    }
  });

  test('AcpRpcClient respawns on transient cold-boot Authentication required, and triage fails over or preserves real auth error when a slot stays unauthenticated', async () => {
    // 1. Transient cold-boot auth_required race recovers transparently inside AcpRpcClient.newSession
    const transientMock = createMockAcpHarness(
      async ({ sendUpdate }) => {
        sendUpdate('ok-after-respawn');
        return { usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 20, thoughtTokens: 0 } };
      },
      { onNewSession: ({ spawnIndex }) => (spawnIndex <= 2 ? 'Authentication required' : null) },
    );
    const client = new AcpRpcClient({
      agyBin: '/mock/agy', spawnImpl: transientMock.spawnImpl, logger: silentLogger,
      authBootRetries: 2, authBootRetryDelayMs: 0,
    });
    await client.initialize();
    const sess = await client.newSession({ cwd: '/tmp' });
    const promptRes = await client.prompt(sess.sessionId, [{ type: 'text', text: 'ping' }]);
    expect([sess.sessionId, promptRes.text, transientMock.spawnedCmds.length]).toEqual(['acp_sess_1', 'ok-after-respawn', 3]);
    await client.dispose();

    // 2. External dispose() during retry backoff aborts immediately without spawning a zombie process
    const abortMock = createMockAcpHarness(
      async () => ({ text: 'unused' }),
      { onNewSession: () => 'Authentication required' },
    );
    const abortClient = new AcpRpcClient({
      agyBin: '/mock/agy', spawnImpl: abortMock.spawnImpl, logger: silentLogger,
      authBootRetries: 2, authBootRetryDelayMs: 5000,
    });
    await abortClient.initialize();
    const pendingSession = abortClient.newSession({ cwd: '/tmp' });
    setTimeout(() => { void abortClient.dispose(); }, 15);
    await expect(pendingSession).rejects.toThrow(/disposed/i);
    expect(abortMock.spawnedCmds).toHaveLength(1);

    // 3. Persistent auth failure on slot 1 fails over to slot 11 in runSingleFeedbackTriage
    const homeDir = harness.makeTempDir('triage-auth-failover');
    const shopRepo = path.join(homeDir, 'src', 'shop-web');
    mkdirSync(shopRepo, { recursive: true });
    const store = new DaemonStore(':memory:');
    const failoverMock = createMockAcpHarness(
      async ({ sendUpdate }) => {
        sendUpdate(JSON.stringify({ route: 'auto_acp', track: 'A', title: 'Fix slow outreach', reason: 'Reproducible slow interaction' }));
        return { usage: { inputTokens: 200, cachedReadTokens: 0, outputTokens: 40, thoughtTokens: 0 } };
      },
      { onNewSession: ({ env }) => (env?.AGY_ACCOUNT_SLOT === '1' ? 'Authentication required' : null) },
    );
    const resolverCalls: Array<{ bypassCache: boolean; excluded: number[] }> = [];
    const pool = new AcpTriageSessionPool({
      agyBin: '/mock/agy', spawnImpl: failoverMock.spawnImpl, logger: silentLogger,
      authBootRetries: 1, authBootRetryDelayMs: 0,
      accountResolver: async (modelId, opts) => {
        const excluded = [...(opts?.excludeSlots ?? [])];
        resolverCalls.push({ bypassCache: Boolean(opts?.bypassCache), excluded });
        const slot = excluded.includes(1) ? 11 : 1;
        return {
          model: modelId, fallbackFromModel: null, bin: '/mock/agy', launcherPath: `/bin/agyx${slot}`,
          env: { AGY_ACCOUNT_SLOT: String(slot) }, slot, source: 'hook',
        };
      },
    });
    const daemonCfg: DaemonLocalConfig = {
      mode: 'acp-triage', repoPaths: { 'shop-web': shopRepo },
      triage: { engine: 'agy-acp', autoRunBugfix: true },
    };
    try {
      const okRes = await runSingleFeedbackTriage({
        event: makeEvent(78), store, logger: silentLogger, homeDir,
        loadGlobalConfig: createDefaultGlobalConfig, loadDaemonConfig: () => daemonCfg, triagePool: pool,
      });
      expect(okRes.workOrder).toMatchObject({ status: 'queued', triageRoute: 'auto_acp' });
      expect(resolverCalls).toEqual([
        { bypassCache: false, excluded: [] },
        { bypassCache: true, excluded: [1] },
      ]);
      // 2 attempts on slot 1 (1 initial + 1 cold-boot retry) + 1 attempt on slot 11
      expect(failoverMock.spawnedCmds).toHaveLength(3);

      // 4. Single-slot persistent auth failure preserves the real Authentication required error & records accountSlot
      const singleSlotMock = createMockAcpHarness(
        async () => ({ text: 'unused' }),
        { onNewSession: () => 'Authentication required' },
      );
      const singleSlotPool = new AcpTriageSessionPool({
        agyBin: '/mock/agy', spawnImpl: singleSlotMock.spawnImpl, logger: silentLogger,
        authBootRetries: 1, authBootRetryDelayMs: 0,
        accountResolver: async (modelId, opts) => {
          if (opts?.excludeSlots?.has(11)) {
            return {
              model: modelId, fallbackFromModel: null, bin: null, launcherPath: null,
              env: undefined, slot: null, source: 'exhausted', exhausted: true, exhaustedReason: 'quota exhausted',
            };
          }
          return {
            model: modelId, fallbackFromModel: null, bin: '/mock/agy', launcherPath: '/bin/agyx11',
            env: { AGY_ACCOUNT_SLOT: '11' }, slot: 11, source: 'hook',
          };
        },
      });
      try {
        const failRes = await runSingleFeedbackTriage({
          event: makeEvent(79), store, logger: silentLogger, homeDir,
          loadGlobalConfig: createDefaultGlobalConfig, loadDaemonConfig: () => daemonCfg, triagePool: singleSlotPool,
        });
        expect(failRes.workOrder.status).toBe('needs_human');
        expect(failRes.workOrder.triageReason).toMatch(/Authentication required/i);
        expect(failRes.workOrder.triageReason).not.toMatch(/quota exhausted/i);
        const failEvents = store.listWorkOrderEvents(failRes.workOrder.id);
        expect(failEvents.some(ev => ev.kind === 'triage_failed' && ev.accountSlot === 11 && /Authentication required/i.test(ev.error ?? ''))).toBe(true);
      } finally {
        await singleSlotPool.close();
      }
    } finally {
      await pool.close();
      store.close();
    }
  });

  test('runSingleFeedbackTriage & createAcpTriagePlugin handle all 6 routes, screenshots, policyModule hooks, direct-rex fallback, and zero Rex spam', async () => {
    const homeDir = harness.makeTempDir('triage-home');
    const shopRepo = path.join(homeDir, 'src', 'shop-web');
    mkdirSync(shopRepo, { recursive: true });
    seedSkillHome(homeDir);
    const store = new DaemonStore(':memory:');
    store.upsertWorkOrder({ id: 'wo_existing', appId: 'shop-web', title: 'Existing checkout bug', status: 'queued', track: 'A', threadIds: ['fb_0'] });
    const replies: Array<{ id: string; body: string; quickReplies?: readonly string[] }> = [];
    const statusUpdates: Array<{ id: string; status?: string }> = [];
    let oversizedShot = false;
    const inbox: InboxAdminClient = {
      getFeedback: async id => makeFeedback(id, { hasScreenshot: true }),
      downloadAssetBytes: async () => null,
      downloadScreenshotBytes: async () => ({ bytes: oversizedShot ? new Uint8Array(1_600_000) : new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mime: 'image/png' }),
      replyFeedback: async (id, input) => { replies.push({ id, body: input.body, quickReplies: input.quickReplies }); return true; },
      updateFeedbackStatus: async (id, input) => { statusUpdates.push({ id, status: input.status }); return true; },
    };
    const verdicts: Record<string, string> = {
      fb_1: JSON.stringify({ route: 'ignore', track: 'C', title: 'Test noise', reason: '到此一游' }),
      fb_2: JSON.stringify({ route: 'merge', track: 'C', title: 'Dup', reason: 'Same bug', mergeIntoWorkOrderId: 'wo_existing' }),
      fb_3: JSON.stringify({ route: 'reply_user', track: 'C', title: 'Need info', reason: 'XY question', replyDraft: { body: '请问哪一步失败？', status: 'needs_info', quickReplies: ['下单', '支付'] } }),
      fb_4: JSON.stringify({ route: 'needs_human', track: 'B', title: 'UI redesign', reason: 'Visual redesign needs human' }),
      fb_5: JSON.stringify({ route: 'auto_acp', track: 'A', title: 'Fix null guard', reason: 'Clear TypeError on /checkout' }),
      fb_6: JSON.stringify({ route: 'escalate_rex', track: 'B', title: 'Prod outage', reason: 'Needs immediate Rex takeover' }),
    };
    const seenBlockCounts: number[] = [];
    const mockAcp = createMockAcpHarness(async ({ prompt, sendUpdate }) => {
      seenBlockCounts.push(prompt.length);
      const m = /threadId=(fb_\d+)/.exec(String((prompt[0] as { text?: string })?.text ?? ''));
      sendUpdate(verdicts[m?.[1] ?? ''] ?? '{"route":"needs_human","track":"B","title":"?","reason":"?"}');
      return { usage: { inputTokens: 800, cachedReadTokens: 2000, outputTokens: 120, thoughtTokens: 0 } };
    });
    const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', spawnImpl: mockAcp.spawnImpl, logger: silentLogger });
    const daemonCfg: DaemonLocalConfig = {
      mode: 'acp-triage', autoWakeRex: true, repoPaths: { 'shop-web': shopRepo },
      triage: { engine: 'agy-acp', autoCloseNoise: true, autoReplyNeedsInfo: true, autoRunBugfix: true },
      dispatch: { injectSkillsByRoute: { auto_acp: ['fix-root', 'verify-work', 'unslop'], escalate_rex: ['fix-root', 'unslop'] } },
    };
    const globalCfg = createDefaultGlobalConfig();
    const rexCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const mockRexExec: ExecCmdFn = async (cmd, args) => {
      rexCalls.push({ cmd, args });
      if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 's:1', label: 'shop-web' }] }), stderr: '' };
      if (args[0] === 'window' && args[1] === 'new') return { exitCode: 0, stdout: JSON.stringify({ session_id: 's:1', window_id: 'w:1', block_id: 'b:1' }), stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const bus = new PluginBus({
      store, logger: silentLogger,
      plugins: [
        createAcpTriagePlugin({ loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => daemonCfg, triagePool: pool, inbox, homeDir }),
        createRexAgyCodexPlugin({ loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => daemonCfg, homeDir, rexBin: '/mock/rex', agentBin: '/mock/agent', rexLabelBin: '/mock/rex-label', execCmd: mockRexExec }),
      ],
    });
    for (let i = 1; i <= 6; i += 1) await bus.enqueue(makeEvent(i));
    expect([store.getWorkOrder('wo_fb_1')?.status, store.getWorkOrder('wo_fb_3')?.status, store.getWorkOrder('wo_fb_4')?.status, seenBlockCounts[0]]).toEqual(['dropped', 'needs_info', 'needs_human', 2]);
    expect(statusUpdates).toEqual([{ id: 'fb_1', status: 'wontfix' }]);
    expect(store.getWorkOrder('wo_existing')?.threadIds).toEqual(['fb_0', 'fb_2']);
    expect(replies).toEqual([{ id: 'fb_3', body: '请问哪一步失败？', quickReplies: ['下单', '支付'] }]);
    expect(store.getWorkOrder('wo_fb_5')).toMatchObject({ status: 'queued', triageRoute: 'auto_acp', injectedSkills: ['fix-root', 'verify-work', 'unslop'] });
    const windowSpawns = rexCalls.filter(c => c.args[0] === 'window' && c.args[1] === 'new');
    expect(windowSpawns).toHaveLength(1);
    expect(windowSpawns[0]?.args[12]).toContain('fix-root/SKILL.md');
    expect(windowSpawns[0]?.args[12]).toContain('fb_6');
    oversizedShot = true;
    await runSingleFeedbackTriage({ event: makeEvent(9), store, logger: silentLogger, homeDir, loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => daemonCfg, triagePool: pool, inbox });
    expect(seenBlockCounts.at(-1)).toBe(1);
    const customHooks: DaemonPolicyHooks = {
      beforeTriage: () => ({ verdict: { route: 'auto_acp', track: 'A', title: 'Hooked bug', reason: 'From beforeTriage' } }),
      afterTriage: ({ verdict }) => ({ ...verdict, route: 'needs_human', reason: 'Overridden by afterTriage' }),
      selectSkills: () => ['unslop'],
    };
    const hooked = await runSingleFeedbackTriage({
      event: makeEvent(7), store, logger: silentLogger, homeDir,
      loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => ({ ...daemonCfg, policyModule: './custom.ts' }),
      triagePool: pool, inbox, policyModuleLoader: async () => customHooks,
    });
    expect(hooked.workOrder).toMatchObject({ status: 'needs_human', triageRoute: 'needs_human', triageReason: 'Overridden by afterTriage', injectedSkills: ['unslop'] });
    expect(await createAcpTriagePlugin({ loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => ({ mode: 'direct-rex' }), triagePool: pool, homeDir }).triage!(makeEvent(8), { store, logger: silentLogger, dryRun: false })).toBeNull();
    const adminClient = createInboxAdminClient('https://inbox.test/', 'tok', (async (url: RequestInfo | URL) =>
      String(url).includes('/messages') ? new Response('{}', { status: 201 }) : Response.json({ feedback: makeFeedback('fb_http') })
    ) as unknown as typeof fetch);
    expect([((await adminClient.getFeedback('fb_http'))?.id), await adminClient.replyFeedback('fb_http', { body: 'hi', quickReplies: ['ok'] })]).toEqual(['fb_http', true]);
    await pool.close();
    store.close();
  });

  test('AcpWorkerManager creates isolated worktree without touching dirty main tree, saves in_progress -> ready_review, and enforces concurrency + idempotency', async () => {
    const homeDir = harness.makeTempDir('worker-home');
    const repoDir = path.join(homeDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    seedSkillHome(homeDir);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
    git('init', '-b', 'main'); git('config', 'user.email', 'test@shipbox.dev'); git('config', 'user.name', 'Shipbox Test');
    writeFileSync(path.join(repoDir, 'app.ts'), 'export const ok = false;\n', 'utf8');
    git('add', '.'); git('commit', '-m', 'init');
    writeFileSync(path.join(repoDir, 'dirty-local.txt'), 'uncommitted user work\n', 'utf8');

    const store = new DaemonStore(':memory:');
    const wo1 = store.upsertWorkOrder({ id: 'wo_fix_1', appId: 'shop-web', title: 'Fix checkout null guard', status: 'queued', track: 'A', primaryThreadId: 'fb_fix_1', threadIds: ['fb_fix_1'], triageRoute: 'auto_acp', injectedSkills: ['auto-fix', 'unslop'] });
    const wo2 = store.upsertWorkOrder({ id: 'wo_fix_2', appId: 'shop-web', title: 'Fix second bug', status: 'queued', track: 'A', primaryThreadId: 'fb_fix_2', threadIds: ['fb_fix_2'], triageRoute: 'auto_acp' });
    store.upsertWorkOrder({
      id: 'wo_prior_checkout', appId: 'shop-web', title: 'Checkout null guard', status: 'shipped', track: 'A',
      primaryThreadId: 'fb_prior_checkout', triageSummary: 'Reject empty checkout state',
      workerSummary: 'Implementation log\nUSER_SUMMARY: Checkout handles an empty cart.',
    });
    let promptSeen = '';
    await Bun.write(path.join(homeDir, '.config/shipbox/config.json'), JSON.stringify({ usdToCny: 6.4 }));
    let [activeWorkers, peakWorkers] = [0, 0];
    const midFlight = { status: null as string | null, sessionId: null as string | null };
    const workerMock = createMockAcpHarness(async ({ sessionId, cwd, prompt, sendUpdate }) => {
      activeWorkers += 1;
      peakWorkers = Math.max(peakWorkers, activeWorkers);
      if (String((prompt[0] as { text?: string })?.text ?? '').includes('workOrder=wo_fix_1 ')) {
        promptSeen = String((prompt[0] as { text?: string })?.text ?? '');
        const snap = store.getWorkOrder('wo_fix_1');
        [midFlight.status, midFlight.sessionId] = [snap?.status ?? null, snap?.acpSessionId ?? null];
        const transcript = path.join(homeDir, '.gemini/antigravity-cli/brain', sessionId, '.system_generated/logs/transcript.jsonl');
        const line = (step_index: number) => JSON.stringify({ model: 'gemini-2.5-pro', created_at: new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(), step_index, input_tokens: 150000 });
        const first = line(1);
        await Bun.write(transcript, first + '\n');
        await reconcileWorkOrderTranscriptCosts({ store, homeDir });
        expect(store.getWorkOrder('wo_fix_1')?.workerCostCny).toBe(1.2);
        await Bun.write(transcript, first + '\n' + line(2) + '\n');
        writeFileSync(path.join(cwd!, 'app.ts'), 'export const ok = true;\n', 'utf8');
      }
      await Bun.sleep(25);
      activeWorkers -= 1;
      sendUpdate(`Fixed in ${sessionId}`);
      return { usage: { inputTokens: 1000, cachedReadTokens: 0, outputTokens: 200, thoughtTokens: 0 } };
    });

    const manager = new AcpWorkerManager({ maxConcurrentWorkers: 1, agyBin: '/mock/agy', homeDir, spawnImpl: workerMock.spawnImpl, logger: silentLogger, skillsCatalog: discoverInstalledSkills(homeDir) });
    const p1 = manager.runWorkOrder(wo1, { repoRoot: repoDir, store, logger: silentLogger, homeDir, workerModel: 'gemini-3.1-pro' });
    const dup = await manager.runWorkOrder(wo1, { repoRoot: repoDir, store, logger: silentLogger, homeDir });
    const p2 = manager.runWorkOrder(wo2, { repoRoot: repoDir, store, logger: silentLogger, homeDir, workerModel: 'gemini-3.1-pro' });
    expect(dup.outcome).toBe('already_running');
    const [res1, res2] = await Promise.all([p1, p2]);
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
    expect([saved1.workerSummary?.includes('Fixed in acp_sess_1'), saved1.workerSummary?.includes('app.ts'), existsSync(saved1.worktreePath!), workerMock.spawnedCmds[0]?.cmd.includes('--dangerously-skip-permissions')]).toEqual([true, true, true, true]);
    expect([readFileSync(path.join(repoDir, 'dirty-local.txt'), 'utf8'), readFileSync(path.join(repoDir, 'app.ts'), 'utf8')]).toEqual(['uncommitted user work\n', 'export const ok = false;\n']);

    const failPlugin = createAcpWorkerPlugin({ loadGlobalConfig: createDefaultGlobalConfig, loadDaemonConfig: () => ({}), homeDir, awaitCompletion: true, spawnImpl: () => { throw new Error('spawn failed'); } });
    const failRes = await failPlugin.dispatch!({ action: 'dispatch', workOrderId: wo1.id, title: wo1.title, track: 'A', status: 'queued', repoRoot: repoDir, route: 'auto_acp' }, makeEvent(99), { store, logger: silentLogger, dryRun: false });
    expect(failRes?.outcome).toBe('acp_completed');
    expect(store.getWorkOrder(wo1.id)).toMatchObject({ status: 'needs_human', workerError: 'spawn failed' });
    expect(typeof startWorkOrderAcpWorker).toBe('function');
    store.close();
  });

  test('attachWorkOrderInRex runs agent -r <acpSessionId>, falls back to repoRoot on pruned worktree, and tolerates missing rex-label', async () => {
    const wtDir = harness.makeTempDir('wt-shop-web');
    const calls: Array<{ cmd: string; args: readonly string[]; cwd?: string }> = [];
    let failLabel = false;
    const mockExec: ExecCmdFn = async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts?.cwd });
      if (failLabel && cmd === '/mock/rex-label') throw new Error('ENOENT rex-label');
      if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 's:shop', label: 'shop-web' }] }), stderr: '' };
      if (args[0] === 'window' && args[1] === 'new') return { exitCode: 0, stdout: JSON.stringify({ session_id: 's:shop', window_id: 'w:9', block_id: 'b:9' }), stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const baseWo: WorkOrderRecord = {
      id: 'wo_1', appId: 'shop-web', title: 'Fix checkout', status: 'ready_review', track: 'A', worktreePath: wtDir,
      sessionRef: 'acp_sess_42', primaryThreadId: 'fb_1', triageRoute: 'auto_acp', triageReason: 'Clear NPE', triageModel: 'gemini-2.5-flash',
      triageCostCny: 0.05, triageSummary: 'Clear NPE', acpSessionId: 'acp_sess_42', accountSlot: null, workerModel: null, injectedSkills: ['auto-fix'], workerSummary: 'Patched app.ts',
      workerError: null, threadIds: ['fb_1'], createdAt: '2026-12-06T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z',
    };
    const rexOpts = { repoRoot: '/src/shop-web', rexBin: '/mock/rex', agentBin: '/mock/agent', rexLabelBin: '/mock/rex-label', execCmd: mockExec };
    expect(await attachWorkOrderInRex({ ...rexOpts, workOrder: baseWo })).toEqual({ outcome: 'resumed_acp', rexWindowId: 'w:9', rexBlockId: 'b:9', acpSessionId: 'acp_sess_42' });
    expect([calls.find(c => c.args[0] === 'window')?.cwd, calls.find(c => c.cmd === '/mock/rex-label')?.args[0]]).toEqual([wtDir, '接管 · shop-web']);
    const resumedArgs = calls.find(c => c.args[0] === 'window')?.args ?? [];
    const ddIdx = resumedArgs.indexOf('--');
    expect(resumedArgs[ddIdx + 1]).toBe('/mock/agent');
    expect(resumedArgs[ddIdx + 2]).toBe('--settings');
    const trustPayload = JSON.parse(resumedArgs[ddIdx + 3]!) as { trustedWorkspaces: string[] };
    expect(trustPayload.trustedWorkspaces).toContain(path.resolve(wtDir));
    expect(trustPayload.trustedWorkspaces).toContain('/src/shop-web');
    expect(resumedArgs.slice(ddIdx + 4, -1)).toEqual(['-r', 'acp_sess_42', '-i']);
    expect(resumedArgs.at(-1)).toContain('待验收');
    calls.length = 0;
    expect(await attachWorkOrderInRex({ ...rexOpts, workOrder: { ...baseWo, status: 'shipped' } }))
      .toEqual({ outcome: 'resumed_acp', rexWindowId: 'w:9', rexBlockId: 'b:9', acpSessionId: 'acp_sess_42' });
    const shippedArgs = calls.find(c => c.args[0] === 'window')?.args ?? [];
    const shippedDd = shippedArgs.indexOf('--');
    expect([shippedArgs[shippedDd + 1], shippedArgs[shippedDd + 2], ...shippedArgs.slice(-2)]).toEqual(['/mock/agent', '--settings', '-r', 'acp_sess_42']);
    calls.length = 0;
    failLabel = true;
    expect(await attachWorkOrderInRex({ ...rexOpts, autoContinue: false, workOrder: { ...baseWo, worktreePath: path.join(wtDir, 'pruned-missing') } }))
      .toEqual({ outcome: 'resumed_acp', rexWindowId: 'w:9', rexBlockId: 'b:9', acpSessionId: 'acp_sess_42' });
    expect(calls.find(c => c.args[0] === 'window')?.cwd).toBe('/src/shop-web');
    expect(calls.find(c => c.args[0] === 'window')?.args.slice(-3)).toEqual(['/mock/agent', '-r', 'acp_sess_42']);
    calls.length = 0;
    failLabel = false;
    expect(await attachWorkOrderInRex({ ...rexOpts, workOrder: { ...baseWo, acpSessionId: null, worktreePath: null }, skillPrompt: 'Read /skills/worker.md before anything else.' }))
      .toEqual({ outcome: 'spawned_new', rexWindowId: 'w:9', rexBlockId: 'b:9', acpSessionId: null });
    const freshSpawn = calls.find(c => c.args[0] === 'window')!;
    expect([freshSpawn.cwd, ...freshSpawn.args.slice(-3, -1)]).toEqual(['/src/shop-web', '/mock/agent', '-i']);
    expect([freshSpawn.args.at(-1)?.includes('Read /skills/worker.md before anything else.'), freshSpawn.args.at(-1)?.includes('feedback_get(id="fb_1")')]).toEqual([true, true]);
  });

  test('AcpTriageSessionPool evicts & replaces slot on timeout (preventing late chunk bleed) and on RPC errors', async () => {
    let call = 0;
    const mock = createMockAcpHarness(async ({ sendUpdate }) => {
      call += 1;
      if (call === 2) {
        setTimeout(() => sendUpdate('LATE_STALE_CHUNK'), 50);
        return await new Promise(() => {});
      }
      if (call === 4) throw new Error('context overflow');
      sendUpdate(`clean-${call}`);
      return { usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 20, thoughtTokens: 0 } };
    });
    const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', homeDir: harness.makeTempDir('agy-pool-timeout'), spawnImpl: mock.spawnImpl, logger: silentLogger, requestTimeoutMs: 5000 });
    const req = { appId: 'shop-web', cwd: '/tmp', model: 'gemini-2.5-flash', blocks: [{ type: 'text' as const, text: 'hi' }] };
    expect((await pool.prompt(req)).sessionId).toBe('acp_sess_1');
    await expect(pool.prompt({ ...req, timeoutMs: 25 })).rejects.toThrow(/timed out after 25ms/i);
    await Bun.sleep(70);
    const afterTimeout = await pool.prompt(req);
    expect([afterTimeout.sessionId, afterTimeout.text, mock.spawnedCmds.length]).toEqual(['acp_sess_2', 'clean-3', 2]);
    await expect(pool.prompt(req)).rejects.toThrow(/context overflow/i);
    const afterRpcErr = await pool.prompt(req);
    expect([afterRpcErr.sessionId, afterRpcErr.text, mock.spawnedCmds.length]).toEqual(['acp_sess_3', 'clean-5', 3]);
    await pool.close();
  });

  test('mode: notify and triage.enabled: false park WorkOrders in needs_human with zero ACP, Rex, or cloud side effects', async () => {
    const homeDir = harness.makeTempDir('notify-home');
    const repoDir = path.join(homeDir, 'src', 'shop-web');
    mkdirSync(repoDir, { recursive: true });
    const store = new DaemonStore(':memory:');
    store.upsertWorkOrder({ id: 'wo_fb_keep', appId: 'shop-web', title: 'Done work', status: 'ready_review', track: 'A', threadIds: ['fb_keep'] });
    store.upsertWorkOrder({ id: 'wo_fb_info', appId: 'shop-web', title: 'Waiting info', status: 'needs_info', track: 'C', threadIds: ['fb_info'] });
    let [acpCalls, rexCalls, inboxCalls] = [0, 0, 0];
    const mockAcp = createMockAcpHarness(async () => { acpCalls += 1; return {}; });
    const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', spawnImpl: mockAcp.spawnImpl, logger: silentLogger });
    const inbox: InboxAdminClient = {
      getFeedback: async () => { inboxCalls += 1; return null; },
      downloadAssetBytes: async () => { inboxCalls += 1; return null; },
      downloadScreenshotBytes: async () => { inboxCalls += 1; return null; },
      replyFeedback: async () => { inboxCalls += 1; return true; },
      updateFeedbackStatus: async () => { inboxCalls += 1; return true; },
    };
    const mockExec: ExecCmdFn = async () => { rexCalls += 1; return { exitCode: 0, stdout: '', stderr: '' }; };
    let daemonCfg: DaemonLocalConfig = { mode: 'notify', repoPaths: { 'shop-web': repoDir } };
    const globalCfg = createDefaultGlobalConfig();
    const bus = new PluginBus({
      store, logger: silentLogger,
      plugins: [
        createAcpTriagePlugin({ loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => daemonCfg, triagePool: pool, inbox, homeDir }),
        createAcpWorkerPlugin({ loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => daemonCfg, homeDir, spawnImpl: mockAcp.spawnImpl }),
        createRexAgyCodexPlugin({ loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => daemonCfg, homeDir, rexBin: '/mock/rex', execCmd: mockExec }),
      ],
    });
    await bus.enqueue(makeEvent(1, { threadId: 'fb_notify_new' }));
    await bus.enqueue(makeEvent(2, { threadId: 'fb_keep', eventType: 'feedback.replied', payload: { role: 'reporter', bodyPreview: 'ping' } }));
    await bus.enqueue(makeEvent(3, { threadId: 'fb_info', eventType: 'feedback.replied', payload: { role: 'reporter', bodyPreview: 'details' } }));
    daemonCfg = { mode: 'acp-triage', repoPaths: { 'shop-web': repoDir }, triage: { enabled: false } };
    await bus.enqueue(makeEvent(4, { threadId: 'fb_disabled' }));
    expect([acpCalls, mockAcp.spawnedCmds.length, rexCalls, inboxCalls, store.getCursor()]).toEqual([0, 0, 0, 0, 4]);
    expect(store.getWorkOrder('wo_fb_notify_new')).toMatchObject({ status: 'needs_human', triageRoute: 'needs_human', triageReason: 'Notify-only mode (no autonomous dispatch)' });
    expect(store.getWorkOrder('wo_fb_keep')?.status).toBe('ready_review');
    expect(store.getWorkOrder('wo_fb_info')?.status).toBe('needs_human');
    expect(store.getWorkOrder('wo_fb_disabled')).toMatchObject({ status: 'needs_human', triageRoute: 'needs_human', triageReason: 'Triage disabled; parked for human review' });
    await pool.close();
    store.close();
  });

  test('runSingleFeedbackTriage excludes self from prompt, rejects self/cross-app/closed merges, and allowAutoDispatch: false parks as needs_human', async () => {
    const homeDir = harness.makeTempDir('merge-guard-home');
    const repoDir = path.join(homeDir, 'src', 'shop-web');
    mkdirSync(repoDir, { recursive: true });
    const store = new DaemonStore(':memory:');
    store.upsertWorkOrder({ id: 'wo_self', appId: 'shop-web', title: 'Self item', status: 'needs_human', track: 'B', primaryThreadId: 'fb_self', threadIds: ['fb_self'] });
    store.upsertWorkOrder({ id: 'wo_other_app', appId: 'other-app', title: 'Other app bug', status: 'queued', track: 'A', threadIds: ['fb_other'] });
    store.upsertWorkOrder({ id: 'wo_shipped', appId: 'shop-web', title: 'Shipped bug', status: 'shipped', track: 'A', threadIds: ['fb_ship'] });
    store.upsertWorkOrder({ id: 'wo_dropped', appId: 'shop-web', title: 'Dropped bug', status: 'dropped', track: 'C', threadIds: ['fb_drop'] });
    const promptsSeen: Record<string, string> = {};
    const verdicts: Record<string, Record<string, unknown>> = {
      fb_self: { route: 'merge', track: 'C', title: 'Self dup', reason: 'Dup self', mergeIntoWorkOrderId: 'wo_self' },
      fb_cross: { route: 'merge', track: 'C', title: 'Cross dup', reason: 'Dup cross', mergeIntoWorkOrderId: 'wo_other_app' },
      fb_closed_ship: { route: 'merge', track: 'C', title: 'Shipped dup', reason: 'Dup shipped', mergeIntoWorkOrderId: 'wo_shipped' },
      fb_closed_drop: { route: 'merge', track: 'C', title: 'Dropped dup', reason: 'Dup dropped', mergeIntoWorkOrderId: 'wo_dropped' },
      fb_manual_acp: { route: 'auto_acp', track: 'A', title: 'Manual bug', reason: 'Reproducible bug', workerTier: 'economy' },
      fb_complex_acp: { route: 'auto_acp', track: 'A', title: 'Complex bug', reason: 'Uncertain source', workerTier: 'standard' },
      fb_invalid_tier: { route: 'auto_acp', track: 'A', title: 'Unclassified bug', reason: 'Needs investigation', workerTier: 'custom-model' },
      fb_manual_rex: { route: 'escalate_rex', track: 'B', title: 'Manual escalation', reason: 'Urgent' },
    };
    const mockAcp = createMockAcpHarness(async ({ prompt, sendUpdate }) => {
      const text = String((prompt[0] as { text?: string })?.text ?? '');
      const tid = /threadId=([^\s|]+)/.exec(text)?.[1] ?? '';
      promptsSeen[tid] = text;
      sendUpdate(JSON.stringify(verdicts[tid]));
      return {};
    });
    const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', spawnImpl: mockAcp.spawnImpl, logger: silentLogger });
    const baseOpts = {
      store, logger: silentLogger, homeDir, triagePool: pool,
      loadGlobalConfig: createDefaultGlobalConfig,
      loadDaemonConfig: (): DaemonLocalConfig => ({
        mode: 'acp-triage', repoPaths: { 'shop-web': repoDir }, triage: { engine: 'agy-acp', autoRunBugfix: true },
        dispatch: { economyWorkerModel: 'economy-model', workerModelByTrack: { A: 'standard-model' } },
      }),
    };
    const rSelf = await runSingleFeedbackTriage({ ...baseOpts, event: makeEvent(1, { threadId: 'fb_self' }), forceWorkOrderId: 'wo_self' });
    expect(promptsSeen.fb_self).not.toContain('- wo_self |');
    expect(rSelf.workOrder).toMatchObject({ id: 'wo_self', status: 'needs_human', triageRoute: 'needs_human' });
    const rCross = await runSingleFeedbackTriage({ ...baseOpts, event: makeEvent(2, { threadId: 'fb_cross' }) });
    const rShip = await runSingleFeedbackTriage({ ...baseOpts, event: makeEvent(3, { threadId: 'fb_closed_ship', payload: { title: 'Shipped bug still reproduces' } }) });
    expect(promptsSeen.fb_closed_ship).toContain('recentlyShippedWorkOrders:\n- wo_shipped | shipped');
    expect(promptsSeen.fb_closed_ship).not.toContain('- wo_other_app |');
    const rDrop = await runSingleFeedbackTriage({ ...baseOpts, event: makeEvent(4, { threadId: 'fb_closed_drop' }) });
    expect([rCross.workOrder.status, rCross.workOrder.triageRoute, rShip.workOrder.status, rDrop.workOrder.status])
      .toEqual(['needs_human', 'needs_human', 'needs_human', 'needs_human']);
    expect([store.getWorkOrder('wo_other_app')?.threadIds, store.getWorkOrder('wo_shipped')?.threadIds, store.getWorkOrder('wo_dropped')?.threadIds])
      .toEqual([['fb_other'], ['fb_ship'], ['fb_drop']]);
    const rAcp = await runSingleFeedbackTriage({ ...baseOpts, event: makeEvent(5, { threadId: 'fb_manual_acp' }), allowAutoDispatch: false });
    const rRex = await runSingleFeedbackTriage({ ...baseOpts, event: makeEvent(6, { threadId: 'fb_manual_rex' }), allowAutoDispatch: false });
    expect(rAcp.workOrder).toMatchObject({ status: 'needs_human', triageRoute: 'auto_acp' });
    expect(rAcp.decision).toMatchObject({ action: 'ignore', workerModel: 'economy-model' });
    expect(store.getWorkOrder(rAcp.workOrder.id)).toMatchObject({ workerTier: 'economy', workerModel: null });
    const complex = await runSingleFeedbackTriage({ ...baseOpts, event: makeEvent(7, { threadId: 'fb_complex_acp' }) });
    expect(complex.decision).toMatchObject({ action: 'dispatch', workerModel: 'standard-model' });
    const invalid = await runSingleFeedbackTriage({ ...baseOpts, event: makeEvent(8, { threadId: 'fb_invalid_tier' }) });
    expect(invalid.decision).toMatchObject({ action: 'dispatch', workerModel: 'standard-model' });
    expect(store.getWorkOrder(invalid.workOrder.id)?.workerTier).toBeNull();
    expect(rRex.workOrder).toMatchObject({ status: 'needs_human', triageRoute: 'escalate_rex' });
    expect(rRex.decision.action).toBe('ignore');
    await pool.close();
    store.close();
  });

  test('AcpWorkerManager semaphore strictly caps concurrency at 1 across 3+ queued jobs and dispose() cancels waiters before store.close()', async () => {
    const homeDir = harness.makeTempDir('worker-sem-home');
    const repoDir = path.join(homeDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
    git('init', '-b', 'main'); git('config', 'user.email', 'test@shipbox.dev'); git('config', 'user.name', 'Shipbox Test');
    writeFileSync(path.join(repoDir, 'a.ts'), 'export const x = 1;\n', 'utf8');
    git('add', '.'); git('commit', '-m', 'init');

    const store = new DaemonStore(':memory:');
    const mkWo = (id: string) => store.upsertWorkOrder({ id, appId: 'shop-web', title: id, status: 'queued', track: 'A', primaryThreadId: `fb_${id}`, threadIds: [`fb_${id}`], triageRoute: 'auto_acp' });
    let [active, peak] = [0, 0];
    let lateRun: Promise<unknown> | null = null;
    const mock = createMockAcpHarness(async ({ prompt, sendUpdate }) => {
      active += 1;
      peak = Math.max(peak, active);
      await Bun.sleep(20);
      if (String((prompt[0] as { text?: string })?.text ?? '').includes('wo_s1') && !lateRun) {
        lateRun = mgr.runWorkOrder(mkWo('wo_s4'), { repoRoot: repoDir, store, logger: silentLogger, homeDir });
      }
      active -= 1;
      sendUpdate('done');
      return {};
    });
    const mgr = new AcpWorkerManager({ maxConcurrentWorkers: 1, agyBin: '/mock/agy', homeDir, spawnImpl: mock.spawnImpl, logger: silentLogger, skillsCatalog: [] });
    const results = await Promise.all([
      mgr.runWorkOrder(mkWo('wo_s1'), { repoRoot: repoDir, store, logger: silentLogger, homeDir }),
      mgr.runWorkOrder(mkWo('wo_s2'), { repoRoot: repoDir, store, logger: silentLogger, homeDir }),
      mgr.runWorkOrder(mkWo('wo_s3'), { repoRoot: repoDir, store, logger: silentLogger, homeDir }),
    ]);
    await lateRun;
    expect([peak, ...results.map(r => r.outcome), store.getWorkOrder('wo_s4')?.status]).toEqual([1, 'completed', 'completed', 'completed', 'ready_review']);

    let enteredPrompt!: () => void;
    const inPrompt = new Promise<void>(r => { enteredPrompt = r; });
    const hangMock = createMockAcpHarness(async () => { enteredPrompt(); return await new Promise(() => {}); });
    const mgr2 = new AcpWorkerManager({ maxConcurrentWorkers: 1, agyBin: '/mock/agy', homeDir, spawnImpl: hangMock.spawnImpl, logger: silentLogger, skillsCatalog: [] });
    const pActive = mgr2.runWorkOrder(mkWo('wo_d1'), { repoRoot: repoDir, store, logger: silentLogger, homeDir });
    const pQueued = mgr2.runWorkOrder(mkWo('wo_d2'), { repoRoot: repoDir, store, logger: silentLogger, homeDir });
    await inPrompt;
    await mgr2.dispose();
    const [d1, d2] = await Promise.all([pActive, pQueued]);
    expect([d1.outcome, d2.outcome, store.getWorkOrder('wo_d1')?.status, store.getWorkOrder('wo_d2')?.status, mgr2.getActiveWorkOrderIds().length])
      .toEqual(['failed', 'failed', 'needs_human', 'needs_human', 0]);
    store.close();
  });

  test('rex-agy-codex.dispatch returns undefined on auto_acp (preserving retry on acp-worker failure) and honors perApp.autoWakeRex: false', async () => {
    const homeDir = harness.makeTempDir('rex-policy-home');
    const repoDir = path.join(homeDir, 'src', 'shop-web');
    mkdirSync(repoDir, { recursive: true });
    const store = new DaemonStore(':memory:');
    const rexCalls: string[] = [];
    const mockExec: ExecCmdFn = async (cmd, args) => {
      rexCalls.push(`${cmd}:${args[0]}`);
      if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 's:1', label: 'shop-web' }] }), stderr: '' };
      if (args[0] === 'window') return { exitCode: 0, stdout: JSON.stringify({ session_id: 's:1', window_id: 'w:1', block_id: 'b:1' }), stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const globalCfg = createDefaultGlobalConfig();
    const daemonCfg: DaemonLocalConfig = { repoPaths: { 'shop-web': repoDir }, perApp: { 'shop-web': { autoWakeRex: false } } };
    const rexPlugin = createRexAgyCodexPlugin({ loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => daemonCfg, homeDir, rexBin: '/mock/rex', execCmd: mockExec });
    const autoAcpDec = { action: 'dispatch' as const, workOrderId: 'wo_fb_1', title: 'Bug', track: 'A' as const, status: 'queued' as const, repoRoot: repoDir, route: 'auto_acp' as const };
    expect(await rexPlugin.dispatch!(autoAcpDec, makeEvent(1), { store, logger: silentLogger, dryRun: false })).toBeUndefined();

    const bus = new PluginBus({
      store, logger: silentLogger,
      plugins: [
        { name: 'triage', async triage() { return autoAcpDec; } },
        { name: 'failing-acp-worker', async dispatch() { throw new Error('worker dispatch exploded'); } },
        rexPlugin,
      ],
    });
    await bus.enqueue(makeEvent(10));
    expect([store.hasProcessedEvent(10), store.getCursor()]).toEqual([false, 0]);

    const rexRes = await rexPlugin.dispatch!({ ...autoAcpDec, route: 'escalate_rex' }, makeEvent(11), { store, logger: silentLogger, dryRun: false });
    expect([rexRes?.outcome, rexCalls.length]).toEqual(['recorded_only', 0]);
    store.close();
  });

  test('discoverLiveRexTargets, append_rex (valid vs hallucinated blockId), autonomousDefault Track B auto_acp, merge clustering, and openBacklogAnalysisInRex', async () => {
    const homeDir = harness.makeTempDir('autonomous-rex-home');
    const repoDir = path.join(homeDir, 'src', 'shop-web');
    mkdirSync(repoDir, { recursive: true });
    seedSkillHome(homeDir);

    const execCalls: Array<{ cmd: string; args: readonly string[]; cwd?: string }> = [];
    const mockExec: ExecCmdFn = async (cmd, args, opts) => {
      execCalls.push({ cmd, args, cwd: opts?.cwd });
      if (args[0] === 'ls') {
        return {
          exitCode: 0, stderr: '',
          stdout: JSON.stringify({
            sessions: [
              { session_id: 'session:other', label: 'misc' },
              { session_id: 'session:shop', label: 'shop-web' },
            ],
          }),
        };
      }
      if (args[0] === 'block' && (args[1] === 'ls' || args[1] === 'list')) {
        const sidIdx = args.indexOf('-s');
        const sid = sidIdx >= 0 ? args[sidIdx + 1] : '';
        const blocks = sid === 'session:shop'
          ? [{ block_id: 'block:live-ui', window_id: 'win:ui', label: '客档页交互优化 · shop-web' }]
          : [{ block_id: 'block:misc-1', window_id: 'win:m1', label: 'misc shell' }];
        return { exitCode: 0, stdout: JSON.stringify({ blocks }), stderr: '' };
      }
      if (args[0] === 'window' && args[1] === 'new') {
        return { exitCode: 0, stdout: JSON.stringify({ session_id: 'session:shop', window_id: 'win:backlog', block_id: 'block:backlog' }), stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const discovered = await discoverLiveRexTargets({ homeDir, rexBin: '/mock/rex', execCmd: mockExec, appId: 'shop-web', repoRoot: repoDir });
    expect(discovered[0]).toEqual({
      sessionId: 'session:shop', sessionLabel: 'shop-web', blockId: 'block:live-ui', windowId: 'win:ui', label: '客档页交互优化 · shop-web',
    });
    expect(await discoverLiveRexTargets({ homeDir, rexBin: null })).toEqual([]);
    expect(await discoverLiveRexTargets({ homeDir, rexBin: '/mock/rex', execCmd: async () => { throw new Error('rex down'); } })).toEqual([]);

    const store = new DaemonStore(':memory:');
    store.upsertWorkOrder({
      id: 'wo_cluster_base', appId: 'shop-web', title: 'Checkout polish', status: 'needs_human', track: 'B',
      triageReason: 'Initial polish', triageSummary: 'Initial polish', workerError: 'stale error', threadIds: ['fb_base'],
    });
    const liveTargets: LiveRexTarget[] = [discovered[0]!];
    const verdicts: Record<string, Record<string, unknown>> = {
      fb_append_ok: {
        route: 'append_rex', track: 'B', title: '补充客档页跳转细节', reason: '与正在进行的客档页会话高度相关',
        targetRexBlockId: 'block:live-ui', targetRexSessionId: 'session:shop',
      },
      fb_append_fake: {
        route: 'append_rex', track: 'B', title: '伪造 Block ID 回退', reason: 'LLM 幻觉 blockId',
        targetRexBlockId: 'block:hallucinated-999', targetRexSessionId: 'session:shop',
      },
      fb_track_b_auto: {
        route: 'auto_acp', track: 'B', title: '重设计侧边栏密度与配色', reason: 'Track B UI 改进全权限自动推进',
      },
      fb_cluster_add: {
        route: 'merge', track: 'B', title: '同一页面按钮间距', reason: '归并到同一批 UI 优化',
        mergeIntoWorkOrderId: 'wo_cluster_base',
      },
    };
    const seenPrompts: Record<string, string> = {};
    const mockAcp = createMockAcpHarness(async ({ prompt, sendUpdate }) => {
      const text = String((prompt[0] as { text?: string })?.text ?? '');
      const tid = /threadId=([^\s|]+)/.exec(text)?.[1] ?? '';
      seenPrompts[tid] = text;
      sendUpdate(JSON.stringify(verdicts[tid]));
      return { usage: { inputTokens: 400, cachedReadTokens: 0, outputTokens: 80, thoughtTokens: 0 } };
    });
    const pool = new AcpTriageSessionPool({ agyBin: '/mock/agy', spawnImpl: mockAcp.spawnImpl, logger: silentLogger });
    const globalCfg = createDefaultGlobalConfig();
    const daemonCfg: DaemonLocalConfig = {
      mode: 'acp-triage', autoWakeRex: true, repoPaths: { 'shop-web': repoDir },
      triage: { engine: 'agy-acp', autonomousDefault: true, autoAppendRex: true, autoRunBugfix: false },
    };
    const dispatchedAutoAcp: string[] = [];
    const bus = new PluginBus({
      store, logger: silentLogger,
      plugins: [
        createAcpTriagePlugin({
          loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => daemonCfg, triagePool: pool, homeDir,
          discoverLiveTargets: async () => liveTargets,
        }),
        {
          name: 'spy-acp-worker',
          async dispatch(dec) {
            if (dec.route !== 'auto_acp') return;
            dispatchedAutoAcp.push(`${dec.workOrderId}:${dec.track}`);
            return { outcome: 'acp_started', workOrderId: dec.workOrderId };
          },
        },
        createRexAgyCodexPlugin({
          loadGlobalConfig: () => globalCfg, loadDaemonConfig: () => daemonCfg, homeDir,
          rexBin: '/mock/rex', agentBin: '/mock/agent', rexLabelBin: '/mock/rex-label', execCmd: mockExec,
        }),
      ],
    });

    execCalls.length = 0;
    await bus.enqueue(makeEvent(101, { threadId: 'fb_append_ok' }));
    expect(seenPrompts.fb_append_ok).toContain('block:live-ui');
    expect(store.getWorkOrder('wo_fb_append_ok')).toMatchObject({
      status: 'in_progress', triageRoute: 'append_rex', sessionRef: 'block:live-ui', workerError: null,
    });
    const sendCall = execCalls.find(c => c.args[0] === 'send' && c.args.includes('block:live-ui'));
    const enterCall = execCalls.find(c => c.args[0] === 'send-key' && c.args.includes('block:live-ui'));
    expect(Boolean(sendCall && enterCall)).toBe(true);
    expect(sendCall?.args.at(-1)).toContain('[Shipbox 追加相关反馈]');
    expect(sendCall?.args.at(-1)).toContain('feedback_get(id="fb_append_ok")');

    await bus.enqueue(makeEvent(102, { threadId: 'fb_append_fake' }));
    expect(store.getWorkOrder('wo_fb_append_fake')).toMatchObject({ status: 'queued', triageRoute: 'auto_acp', track: 'B' });
    expect(dispatchedAutoAcp).toContain('wo_fb_append_fake:B');
    expect(execCalls.some(c => c.args.includes('block:hallucinated-999'))).toBe(false);

    await bus.enqueue(makeEvent(103, { threadId: 'fb_track_b_auto' }));
    expect(store.getWorkOrder('wo_fb_track_b_auto')).toMatchObject({ status: 'queued', triageRoute: 'auto_acp', track: 'B' });
    expect(dispatchedAutoAcp).toContain('wo_fb_track_b_auto:B');

    await bus.enqueue(makeEvent(104, { threadId: 'fb_cluster_add' }));
    const mergedWo = store.getWorkOrder('wo_cluster_base')!;
    expect(mergedWo.threadIds).toEqual(['fb_base', 'fb_cluster_add']);
    expect(mergedWo.triageSummary).toContain('[已聚合 fb_cluster_add]');

    // Re-triaging a WorkOrder clears stale workerError
    const retried = await runSingleFeedbackTriage({
      event: makeEvent(105, { threadId: 'fb_base' }), forceWorkOrderId: 'wo_cluster_base',
      store, logger: silentLogger, homeDir, loadGlobalConfig: () => globalCfg,
      loadDaemonConfig: () => ({ ...daemonCfg, triage: { engine: 'heuristic' } }),
    });
    expect(retried.workOrder.workerError).toBeNull();

    // openBacklogAnalysisInRex writes markdown brief and spawns focused agent -i Rex tab
    execCalls.length = 0;
    const analysis = await openBacklogAnalysisInRex({
      workOrders: store.listOpenWorkOrders('shop-web'), liveTargets, repoRoot: repoDir, appId: 'shop-web',
      homeDir, rexBin: '/mock/rex', agentBin: '/mock/agent', rexLabelBin: '/mock/rex-label', execCmd: mockExec,
    });
    expect(analysis).toMatchObject({ count: 4, sessionId: 'session:shop', windowId: 'win:backlog', blockId: 'block:backlog' });
    expect(existsSync(analysis.briefPath)).toBe(true);
    const briefText = readFileSync(analysis.briefPath, 'utf8');
    expect(briefText).toContain('wo_cluster_base');
    expect(briefText).toContain('block:live-ui');
    const backlogSpawn = execCalls.find(c => c.args[0] === 'window' && c.args[1] === 'new')!;
    expect(backlogSpawn.args).toContain('--focus=true');
    expect(backlogSpawn.args).toContain('/mock/agent');
    expect(backlogSpawn.args.at(-1)).toContain(analysis.briefPath);
    const backlogLabel = execCalls.find(c => c.cmd === '/mock/rex-label')!;
    expect(backlogLabel.args[0]).toBe('堆积分析 · shop-web');

    await pool.close();
    store.close();
  });
});

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { AcpTriageSessionPool, type AcpProcessLike, type AcpSpawnFn } from '../src/acp-client';
import { createDaemonHttpApp } from '../src/http-api';
import { runSingleFeedbackTriage, type InboxAdminClient } from '../src/plugin-acp-triage';
import { PluginBus } from '../src/plugin-bus';
import { defaultExecCmd } from '../src/plugin-rex';
import { shipWorkOrder } from '../src/ship';
import { DaemonStore } from '../src/store';
import type { DaemonEvent, DaemonLogger } from '../src/types';
import { enqueueCloudSync } from '../src/work-order-state';
import { finalizeWorkerRun, prepareWorkerPromptContext } from '../src/worker-prompt';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';

const silentLogger: DaemonLogger = { info() {}, warn() {}, error() {} };
const harness = createTestHarness();
const enc = new TextEncoder();

afterAll(() => {
  harness.cleanupAll();
});

async function initGitRepoWithOrigin(repoRoot: string, originDir: string): Promise<void> {
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(originDir, { recursive: true });
  await defaultExecCmd('git', ['init', '--bare', originDir], { cwd: originDir });
  await defaultExecCmd('git', ['init', '-b', 'main'], { cwd: repoRoot });
  await defaultExecCmd('git', ['config', 'user.email', 'test@shipbox.dev'], { cwd: repoRoot });
  await defaultExecCmd('git', ['config', 'user.name', 'Shipbox Test'], { cwd: repoRoot });
  writeFileSync(path.join(repoRoot, 'README.md'), '# demo\n', 'utf8');
  await defaultExecCmd('git', ['add', 'README.md'], { cwd: repoRoot });
  await defaultExecCmd('git', ['commit', '-m', 'init'], { cwd: repoRoot });
  await defaultExecCmd('git', ['remote', 'add', 'origin', originDir], { cwd: repoRoot });
  await defaultExecCmd('git', ['push', '-u', 'origin', 'main'], { cwd: repoRoot });
}

function makeSimpleTriagePool(verdictJson: string, onPromptText?: (text: string) => void): AcpTriageSessionPool {
  const spawnImpl: AcpSpawnFn = (): AcpProcessLike => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(r => { resolveExit = r; });
    const send = (obj: unknown) => { try { ctrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); } catch {} };
    const close = () => { try { ctrl.close(); } catch {} resolveExit(0); };
    let buf = '';
    return {
      stdout, exited, kill: close,
      stdin: {
        end: close,
        write(chunk) {
          buf += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const req = JSON.parse(line) as { id?: number; method?: string; params?: { prompt?: Array<{ text?: string }> } };
            if (req.method === 'initialize') send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
            else if (req.method === 'session/new') send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess_sm_1', models: {} } });
            else if (req.method === 'session/set_model' || req.method === 'session/close') send({ jsonrpc: '2.0', id: req.id, result: {} });
            else if (req.method === 'session/prompt') {
              const firstText = req.params?.prompt?.[0]?.text;
              if (firstText) onPromptText?.(firstText);
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_sm_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: verdictJson } } } });
              send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 50, thoughtTokens: 0 } } });
            }
          }
        },
      },
    };
  };
  return new AcpTriageSessionPool({ agyBin: '/mock/agy', spawnImpl, logger: silentLogger });
}

describe('Daemon WorkOrder state machine hardening', () => {
  test('a queued worker receives both acceptance checks once, even with a long original summary', async () => {
    const homeDir = harness.makeTempDir('triage-pair');
    const store = new DaemonStore(':memory:');
    const original = store.upsertWorkOrder({
      id: 'wo_first', appId: 'demo-hub', title: '网络渠道筛选', status: 'queued', track: 'B', triageRoute: 'auto_acp',
      primaryThreadId: 'fb_first', threadIds: ['fb_first'], triageCostCny: 1, triageSummary: `${'原'.repeat(400)}\n验收：${'查'.repeat(120)}保留筛选值`,
    });
    const input = {
      route: 'auto_acp', track: 'B', title: '网络渠道筛选', reason: '同一控件',
      acceptance: '清空时恢复全部渠道', mergeIntoWorkOrderId: original.id,
    };
    const run = async (id: number, acceptance: string, onPrompt?: (text: string) => void, allowAutoDispatch = true) => {
      const triagePool = makeSimpleTriagePool(JSON.stringify({ ...input, acceptance }), onPrompt);
      try {
        return await runSingleFeedbackTriage({
          event: { id, eventType: 'feedback.created', appId: original.appId, threadId: `fb_${id}`, payload: { title: input.title }, createdAt: original.createdAt },
          store, logger: silentLogger, homeDir, triagePool, skillsCatalog: [], allowAutoDispatch,
          loadGlobalConfig: () => createDefaultGlobalConfig(),
          loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { 'demo-hub': homeDir }, triage: { engine: 'agy-acp', autonomousDefault: true } }),
        });
      } finally { await triagePool.close(); }
    };
    try {
      expect((await run(1, '展示渠道总数', undefined, false)).workOrder.status).toBe('needs_human');
      let prompt = '';
      const paired = await run(2, input.acceptance, text => { prompt = text; });
      expect(paired.decision.action).toBe('link_existing');
      expect(prompt).toContain('pairable track=B');
      expect(prompt).toContain('保留筛选值');
      expect(paired.workOrder.threadIds).toEqual(['fb_first', 'fb_2']);
      expect(paired.workOrder.triageCostCny).toBeCloseTo(1 + (paired.costCny ?? 0), 4);
      expect(store.listWorkOrderEvents(original.id).filter(ev => ev.kind === 'triage_completed')).toMatchObject([
        { summary: 'Paired before dispatch: fb_2', costCny: paired.costCny },
      ]);
      expect(store.getWorkOrder('wo_fb_2')).toBeNull();
      expect((await run(3, '点击渠道跳转', text => { prompt = text; })).decision.action).toBe('dispatch');
      expect(prompt).not.toContain('pairable');
      expect(store.tryLinkThreadToWorkOrder(original.id, 'fb_competing', { queuedPairVersion: paired.workOrder.updatedAt })).toBeNull();
      const { promptText } = await prepareWorkerPromptContext({
        wo: original, store, homeDir, worktreePath: homeDir, repoRoot: homeDir, branchName: 'test', allowAutoShip: true, catalog: [], inbox: null,
      });
      expect(promptText).toContain('保留筛选值');
      expect(promptText).toContain('fb_2');
      expect(promptText.split(input.acceptance)).toHaveLength(2);
    } finally { store.close(); }
  });

  test.each(['started', 'manual', 'other tier', 'missing acceptance', 'unlisted'])(
    'dispatches separately if a proposed pair is ineligible: %s', async reason => {
      const homeDir = harness.makeTempDir('triage-pair-fallback');
      const store = new DaemonStore(':memory:');
      const target = store.upsertWorkOrder({
        id: 'wo_first', appId: 'demo-hub', title: '网络渠道筛选', status: 'queued', track: 'A', triageRoute: 'auto_acp',
        primaryThreadId: 'fb_first', threadIds: ['fb_first'], triageSummary: '验收：保留筛选值',
      });
      const triagePool = makeSimpleTriagePool(JSON.stringify({
        route: 'auto_acp', track: 'A', title: '网络渠道筛选', reason: '同一控件', mergeIntoWorkOrderId: target.id,
        acceptance: reason === 'missing acceptance' ? null : '清空时恢复全部渠道', workerTier: reason === 'other tier' ? 'economy' : null,
      }), () => {
        if (reason === 'started') store.upsertWorkOrder({ ...target, status: 'in_progress' });
        if (reason === 'manual') store.upsertWorkOrder({ ...target, manualControl: true });
      });
      try {
        const result = await runSingleFeedbackTriage({
          event: { id: 1, eventType: 'feedback.created', appId: target.appId, threadId: 'fb_new', payload: { title: reason === 'unlisted' ? '订单日期' : target.title }, createdAt: target.createdAt },
          store, logger: silentLogger, homeDir, triagePool, skillsCatalog: [],
          loadGlobalConfig: () => createDefaultGlobalConfig(),
          loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { 'demo-hub': homeDir }, triage: { engine: 'agy-acp', autonomousDefault: true, autoRunBugfix: true } }),
        });
        expect(result.decision.action).toBe('dispatch');
        expect(result.workOrder.id).toBe('wo_fb_new');
        expect(store.getWorkOrder(target.id)?.threadIds).toEqual(['fb_first']);
        if (reason === 'manual') expect(store.tryLinkThreadToWorkOrder(target.id, 'fb_late')).toBeNull();
      } finally { await triagePool.close(); store.close(); }
    },
  );

  test('triage rejects merge into verifying/ready_review, excludes them from prompt candidates, and syncs in_progress on valid merge', async () => {
    const homeDir = harness.makeTempDir('triage-merge-guard');
    const store = new DaemonStore(':memory:');
    try {
      store.upsertWorkOrder({
        id: 'wo_verifying', appId: 'demo-hub', title: '网络渠道筛选正在发布', status: 'verifying', track: 'B',
        primaryThreadId: 'fb_v0', threadIds: ['fb_v0'],
      });
      store.upsertWorkOrder({
        id: 'wo_ready', appId: 'demo-hub', title: '网络渠道标题待验收', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_r0', threadIds: ['fb_r0'],
      });
      store.upsertWorkOrder({
        id: 'wo_running', appId: 'demo-hub', title: '网络平台改名为网络渠道', status: 'in_progress', track: 'A',
        primaryThreadId: 'fb_run0', threadIds: ['fb_run0'],
      });

      const statusPatches: Array<{ id: string; status?: string; progressNote?: string | null }> = [];
      const inbox: InboxAdminClient = {
        getFeedback: async () => null,
        downloadAssetBytes: async () => null,
        downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => {
          statusPatches.push({ id, status: input.status, progressNote: input.progressNote });
          return true;
        },
      };

      const seenPrompts: string[] = [];
      const poolVerifying = makeSimpleTriagePool(
        JSON.stringify({
          route: 'merge', track: 'B', title: 'Rename dropdown labels', reason: 'Same filter bar',
          mergeIntoWorkOrderId: 'wo_verifying',
        }),
        text => seenPrompts.push(text),
      );
      const ev1: DaemonEvent = {
        id: 1, eventType: 'feedback.created', appId: 'demo-hub', threadId: 'fb_new_1',
        payload: { title: '网络各平台修改为网络渠道' }, createdAt: '2026-12-09T08:29:13Z',
      };
      const res1 = await runSingleFeedbackTriage({
        event: ev1, store, logger: silentLogger, homeDir, triagePool: poolVerifying, inbox,
        loadGlobalConfig: () => createDefaultGlobalConfig(),
        loadDaemonConfig: () => ({ mode: 'acp-triage', triage: { engine: 'agy-acp' } }),
      });
      await poolVerifying.close();

      expect(seenPrompts[0]).toContain('wo_running');
      expect(seenPrompts[0]).not.toContain('wo_verifying');
      expect(seenPrompts[0]).not.toContain('wo_ready');
      expect(res1.decision.action).toBe('ignore');
      expect(res1.workOrder.id).toBe('wo_fb_new_1');
      expect(res1.workOrder.status).toBe('needs_human');
      expect(store.getWorkOrder('wo_verifying')?.threadIds).toEqual(['fb_v0']);

      const poolRunning = makeSimpleTriagePool(
        JSON.stringify({
          route: 'merge', track: 'A', title: 'Exact dup', reason: 'Same bug',
          mergeIntoWorkOrderId: 'wo_running',
        }),
      );
      const ev2: DaemonEvent = {
        id: 2, eventType: 'feedback.created', appId: 'demo-hub', threadId: 'fb_dup_running',
        payload: { title: 'Exact dup' }, createdAt: '2026-12-09T08:30:00Z',
      };
      const res2 = await runSingleFeedbackTriage({
        event: ev2, store, logger: silentLogger, homeDir, triagePool: poolRunning, inbox,
        loadGlobalConfig: () => createDefaultGlobalConfig(),
        loadDaemonConfig: () => ({ mode: 'acp-triage', triage: { engine: 'agy-acp' } }),
      });
      await poolRunning.close();

      expect(res2.decision.action).toBe('link_existing');
      expect(store.getWorkOrder('wo_running')?.threadIds).toEqual(['fb_run0', 'fb_dup_running']);
      expect(statusPatches).toEqual([{
        id: 'fb_dup_running', status: 'in_progress', progressNote: '已关联至进行中的修复工单，正在处理中…',
      }]);

      // Atomic store guard also blocks direct tryLinkThreadToWorkOrder against verifying/ready_review/shipped
      expect(store.tryLinkThreadToWorkOrder('wo_verifying', 'fb_late')).toBeNull();
      expect(store.tryLinkThreadToWorkOrder('wo_ready', 'fb_late')).toBeNull();
      expect(store.getWorkOrder('wo_verifying')?.threadIds).toEqual(['fb_v0']);
    } finally {
      store.close();
    }
  });

  test('shipWorkOrder commits local shipped first, resolves fresh threads linked mid-deploy, and blocks re-shipping closed orders', async () => {
    const root = harness.makeTempDir('ship-fresh-threads');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    const originDir = path.join(root, 'origin.git');
    await initGitRepoWithOrigin(repoRoot, originDir);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_race_ship', appId: 'demo-hub', title: 'Refactor outreach filters', status: 'verifying', track: 'B',
        primaryThreadId: 'fb_primary', threadIds: ['fb_primary'],
      });
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
      writeFileSync(path.join(wt, 'filters.ts'), 'export const filters = true;\n', 'utf8');
      await defaultExecCmd('git', ['add', 'filters.ts'], { cwd: wt });
      await defaultExecCmd('git', ['commit', '-m', 'feat: filters'], { cwd: wt });
      const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      const cloudCalls: Array<{ id: string; status?: string; localStatusDuringCall?: string }> = [];
      const inbox: InboxAdminClient = {
        getFeedback: async () => null,
        downloadAssetBytes: async () => null,
        downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => {
          cloudCalls.push({
            id,
            status: input.status,
            localStatusDuringCall: store.getWorkOrder('wo_race_ship')?.status,
          });
          return true;
        },
      };

      // Simulate a thread linked into DB mid-deploy (after shipWorkOrder took its initial snapshot)
      const racingExec = async (cmd: string, args: readonly string[], opts: { readonly cwd?: string } = {}) => {
        const res = await defaultExecCmd(cmd, args, opts);
        if (cmd === 'sh' && args.includes('echo deploy-ok')) {
          store.linkThreadToWorkOrder('wo_race_ship', 'fb_linked_mid_deploy');
        }
        return res;
      };

      const res = await shipWorkOrder({
        workOrder: saved, repoRoot, store, homeDir, inbox,
        shipCommand: 'echo deploy-ok', fromWorkerHandoff: true, execCmd: racingExec, logger: silentLogger,
      });
      expect(res.ok).toBe(true);
      expect(res.code).toBe('shipped');
      expect(cloudCalls.map(c => c.id).sort()).toEqual(['fb_linked_mid_deploy', 'fb_primary']);
      // Local status MUST already be shipped before cloud HTTP fires (eliminating SSE feedback.updated echo race)
      expect(cloudCalls.every(c => c.localStatusDuringCall === 'shipped')).toBe(true);

      // Re-shipping an already shipped order is rejected with work_order_closed
      const dupShip = await shipWorkOrder({
        workOrder: res.workOrder, repoRoot, store, homeDir, inbox,
        shipCommand: 'echo deploy-ok', logger: silentLogger,
      });
      expect(dupShip.ok).toBe(false);
      expect(dupShip.code).toBe('work_order_closed');
    } finally {
      store.close();
    }
  });

  test('isolated dirty-main ship retry detects alreadyMerged against origin/main instead of local HEAD', async () => {
    const root = harness.makeTempDir('ship-iso-already-merged');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    const originDir = path.join(root, 'origin.git');
    await initGitRepoWithOrigin(repoRoot, originDir);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_iso_retry', appId: 'demo-hub', title: 'Isolated retry test', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_iso_retry', threadIds: ['fb_iso_retry'],
      });
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
      writeFileSync(path.join(wt, 'iso.ts'), 'export const iso = 1;\n', 'utf8');
      await defaultExecCmd('git', ['add', 'iso.ts'], { cwd: wt });
      await defaultExecCmd('git', ['commit', '-m', 'feat: iso fix'], { cwd: wt });
      const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      // Dirty the main working tree to force isolated temporary worktree ship
      writeFileSync(path.join(repoRoot, 'README.md'), '# dirty local edit\n', 'utf8');

      // First ship pushes merge commit to origin/main, then deploy fails post-push
      const first = await shipWorkOrder({
        workOrder: saved, repoRoot, store, homeDir,
        shipCommand: 'git push origin HEAD:main && exit 1', logger: silentLogger,
      });
      expect(first.ok).toBe(false);
      expect(first.code).toBe('deploy_failed');
      expect(first.merged).toBe(true);

      // Retry ship: local HEAD still doesn't have the commit, ONLY origin/main does!
      const retry = await shipWorkOrder({
        workOrder: store.getWorkOrder('wo_iso_retry')!, repoRoot, store, homeDir,
        shipCommand: 'echo deploy-recovered', logger: silentLogger,
      });
      expect(retry.ok).toBe(true);
      expect(retry.code).toBe('shipped');
      expect(store.getWorkOrder('wo_iso_retry')?.status).toBe('shipped');
    } finally {
      store.close();
    }
  });

  test('PluginBus ignores stale cloud in_progress / needs_info echoes for verifying and ready_review WorkOrders', async () => {
    const store = new DaemonStore(':memory:');
    try {
      store.upsertWorkOrder({
        id: 'wo_v', appId: 'app-a', title: 'Verifying order', status: 'verifying', track: 'A',
        primaryThreadId: 'fb_v', threadIds: ['fb_v'],
      });
      store.upsertWorkOrder({
        id: 'wo_rr', appId: 'app-a', title: 'Ready review order', status: 'ready_review', track: 'B',
        primaryThreadId: 'fb_rr', threadIds: ['fb_rr'],
      });
      const bus = new PluginBus({ store, plugins: [], logger: silentLogger });

      await bus.enqueue({
        id: 1, eventType: 'feedback.updated', appId: 'app-a', threadId: 'fb_v',
        payload: { status: 'in_progress' }, createdAt: '2026-12-09T09:00:00Z',
      });
      await bus.enqueue({
        id: 2, eventType: 'feedback.updated', appId: 'app-a', threadId: 'fb_v',
        payload: { status: 'needs_info' }, createdAt: '2026-12-09T09:00:01Z',
      });
      await bus.enqueue({
        id: 3, eventType: 'feedback.updated', appId: 'app-a', threadId: 'fb_rr',
        payload: { status: 'in_progress' }, createdAt: '2026-12-09T09:00:02Z',
      });

      expect(store.getWorkOrder('wo_v')?.status).toBe('verifying');
      expect(store.getWorkOrder('wo_rr')?.status).toBe('ready_review');

      // Terminal cloud status still converges cleanly
      await bus.enqueue({
        id: 4, eventType: 'feedback.updated', appId: 'app-a', threadId: 'fb_rr',
        payload: { status: 'resolved' }, createdAt: '2026-12-09T09:00:03Z',
      });
      expect(store.getWorkOrder('wo_rr')?.status).toBe('shipped');
    } finally {
      store.close();
    }
  });

  test('enqueueCloudSync persists all threads in cloud_outbox before awaiting any network delivery', async () => {
    const store = new DaemonStore(':memory:');
    try {
      let outboxCountAtFirstDelivery = 0;
      const inbox: InboxAdminClient = {
        getFeedback: async () => null,
        downloadAssetBytes: async () => null,
        downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async () => {
          if (outboxCountAtFirstDelivery === 0) {
            outboxCountAtFirstDelivery = store.listOutbox({ workOrderId: 'wo_batch' }).length;
          }
          return true;
        },
      };
      const res = await enqueueCloudSync({
        store, inbox, workOrderId: 'wo_batch',
        threadIds: ['fb_1', 'fb_2', 'fb_3'],
        action: 'update_status', payload: { status: 'resolved' }, flushNow: true,
      });
      expect(outboxCountAtFirstDelivery).toBe(3);
      expect(res).toEqual({ enqueued: 3, delivered: 3 });
    } finally {
      store.close();
    }
  });

  test('finalizeWorkerRun respects externally closed status and resolves freshly linked threads on NO_CODE_CHANGE', async () => {
    const root = harness.makeTempDir('finalize-guards');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    const originDir = path.join(root, 'origin.git');
    await initGitRepoWithOrigin(repoRoot, originDir);
    const store = new DaemonStore(':memory:');
    try {
      const woClosed = store.upsertWorkOrder({
        id: 'wo_ext_closed', appId: 'demo-hub', title: 'Closed mid-run', status: 'in_progress', track: 'A',
        primaryThreadId: 'fb_ext', threadIds: ['fb_ext'],
      });
      const wt1 = resolveWorktreePath(homeDir, woClosed.appId, woClosed.id);
      await ensureWorktree(repoRoot, wt1, sanitizeWorktreeBranch(woClosed.id), defaultExecCmd);
      store.upsertWorkOrder({ ...woClosed, status: 'shipped', worktreePath: null, workerError: null });

      const skippedRes = await finalizeWorkerRun({
        wo: woClosed, repoRoot, homeDir, worktreePath: wt1, branchName: sanitizeWorktreeBranch(woClosed.id),
        baseMainHead: null, acpSessionId: 'sess_1', activeAccountSlot: 1, activeModel: 'm',
        modelText: 'QUESTION: still needed?', costCny: 0.1, allowAutoShip: true, shipCommand: null,
        canAutoShipNow: true, primaryThreadId: 'fb_ext', store, inbox: null, execCmd: defaultExecCmd, logger: silentLogger,
      });
      expect(skippedRes.workOrder.status).toBe('shipped');

      // NO_CODE_CHANGE picks up secondary thread linked AFTER worker started
      const woNoCode = store.upsertWorkOrder({
        id: 'wo_nocode_fresh', appId: 'demo-hub', title: 'How-to question', status: 'in_progress', track: 'A',
        primaryThreadId: 'fb_nc_1', threadIds: ['fb_nc_1'],
      });
      const wt2 = resolveWorktreePath(homeDir, woNoCode.appId, woNoCode.id);
      await ensureWorktree(repoRoot, wt2, sanitizeWorktreeBranch(woNoCode.id), defaultExecCmd);
      store.linkThreadToWorkOrder('wo_nocode_fresh', 'fb_nc_2');

      const replies: string[] = [];
      const patches: string[] = [];
      const inbox: InboxAdminClient = {
        getFeedback: async () => null,
        downloadAssetBytes: async () => null,
        downloadScreenshotBytes: async () => null,
        replyFeedback: async id => { replies.push(id); return true; },
        updateFeedbackStatus: async id => { patches.push(id); return true; },
      };
      const ncRes = await finalizeWorkerRun({
        wo: woNoCode, repoRoot, homeDir, worktreePath: wt2, branchName: sanitizeWorktreeBranch(woNoCode.id),
        baseMainHead: null, acpSessionId: 'sess_2', activeAccountSlot: 1, activeModel: 'm',
        modelText: 'NO_CODE_CHANGE: true\nUSER_SUMMARY: 直接点筛选按钮即可切换。',
        costCny: 0.1, allowAutoShip: true, shipCommand: null, canAutoShipNow: true,
        primaryThreadId: 'fb_nc_1', store, inbox, execCmd: defaultExecCmd, logger: silentLogger,
      });
      expect(ncRes.workOrder.status).toBe('shipped');
      expect(replies).toEqual(['fb_nc_1']);
      expect(patches).toEqual(['fb_nc_2']);
    } finally {
      store.close();
    }
  });

  test('HTTP /api/inbox searches triageSummary + linked cloud threads, and /reply & /status use durable outbox', async () => {
    const store = new DaemonStore(':memory:');
    try {
      store.upsertWorkOrder({
        id: 'wo_cluster_search', appId: 'demo-hub', title: '渠道统计重构', status: 'ready_review', track: 'B',
        primaryThreadId: 'fb_p1', threadIds: ['fb_p1', 'fb_s2'],
        triageSummary: '主需求\n[已聚合 fb_s2] 下拉文案调整',
        workerError: 'transient deploy hiccup',
      });
      let failPatch = true;
      const app = createDaemonHttpApp({
        store, port: 0, logger: silentLogger,
        getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null }),
        loadConfig: () => ({}),
        saveConfig: () => {},
        listCloudFeedback: async () => [
          {
            id: 'fb_p1', appId: 'demo-hub', status: 'open', title: '渠道统计重构',
            route: '/outreach', author: '甲', messagePreview: '主反馈',
            hasScreenshot: false, primaryAssetId: null, createdAt: '2026-12-09T08:00:00Z', updatedAt: '2026-12-09T08:00:00Z',
          },
          {
            id: 'fb_s2', appId: 'demo-hub', status: 'open', title: '网络各平台 名称修改为网络渠道',
            route: '/outreach', author: 'Alice', messagePreview: '全部具体渠道修改为二级渠道',
            hasScreenshot: false, primaryAssetId: null, createdAt: '2026-12-09T08:29:00Z', updatedAt: '2026-12-09T08:29:00Z',
          },
        ],
        replyCloudFeedback: async () => true,
        updateCloudFeedbackStatus: async () => {
          if (failPatch) throw new Error('offline');
          return true;
        },
        onTriageWorkOrder: async () => { throw new Error('unused'); },
        onRunAcpWorker: async () => { throw new Error('unused'); },
        onAttachRex: async () => { throw new Error('unused'); },
      });

      // Search by merged thread's cloud title & triageSummary
      const resByCloudTitle = await app.request('/api/inbox?bucket=all&q=' + encodeURIComponent('网络各平台'));
      const json1 = await resByCloudTitle.json() as { items: Array<{ workOrderId: string }> };
      expect(json1.items.map(i => i.workOrderId)).toEqual(['wo_cluster_search']);

      const resByTriageSummary = await app.request('/api/inbox?bucket=all&q=' + encodeURIComponent('下拉文案调整'));
      const json2 = await resByTriageSummary.json() as { items: Array<{ workOrderId: string }> };
      expect(json2.items.map(i => i.workOrderId)).toEqual(['wo_cluster_search']);

      // Reply close clears workerError and queues secondary thread into cloud_outbox when cloud is offline
      const replyRes = await app.request('/api/work-orders/wo_cluster_search/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: '已上线处理完成', status: 'resolved' }),
      });
      expect(replyRes.status).toBe(200);
      expect(store.getWorkOrder('wo_cluster_search')?.status).toBe('shipped');
      expect(store.getWorkOrder('wo_cluster_search')?.workerError).toBeNull();
      const pendingReplyOutbox = store.listOutbox({ status: 'pending', workOrderId: 'wo_cluster_search' });
      expect(pendingReplyOutbox.map(r => r.threadId)).toEqual(['fb_s2']);

      // Manual /status with syncCloudStatus also persists into cloud_outbox
      store.upsertWorkOrder({
        id: 'wo_status_outbox', appId: 'demo-hub', title: 'Manual close', status: 'needs_human', track: 'B',
        primaryThreadId: 'fb_m1', threadIds: ['fb_m1', 'fb_m2'],
      });
      const stRes = await app.request('/api/work-orders/wo_status_outbox/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'dropped', syncCloudStatus: 'wontfix', resolutionNote: '重复反馈' }),
      });
      expect(stRes.status).toBe(200);
      const pendingStatusOutbox = store.listOutbox({ status: 'pending', workOrderId: 'wo_status_outbox' });
      expect(pendingStatusOutbox.map(r => r.threadId).sort()).toEqual(['fb_m1', 'fb_m2']);
      failPatch = false;
    } finally {
      store.close();
    }
  });
});

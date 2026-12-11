import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AcpProcessLike, AcpSpawnFn } from '../src/acp-client';
import { AcpTriageSessionPool } from '../src/acp-client';
import { syncCloudFeedbacksToStore } from '../src/index';
import type { InboxAdminClient } from '../src/plugin-acp-triage';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { attachWorkOrderInRex, buildRexResumePrompt, defaultExecCmd, type ExecCmdFn } from '../src/plugin-rex';
import { computeOutboxBackoffMs, DaemonReconciler, enqueueCloudSync } from '../src/reconciler';
import { acquireCrossProcessRepoShipLock } from '../src/ship-isolated';
import { DaemonStore } from '../src/store';
import type { DaemonLogger } from '../src/types';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) {
    try { rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

const silentLogger: DaemonLogger = { info() {}, warn() {}, error() {} };
const enc = new TextEncoder();

function mkTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function initGitRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await defaultExecCmd('git', ['init', '-b', 'main'], { cwd: dir });
  await defaultExecCmd('git', ['config', 'user.email', 'test@shipbox.local'], { cwd: dir });
  await defaultExecCmd('git', ['config', 'user.name', 'Shipbox Test'], { cwd: dir });
  writeFileSync(path.join(dir, 'index.ts'), 'export const v = 1;\n', 'utf8');
  await defaultExecCmd('git', ['add', '.'], { cwd: dir });
  await defaultExecCmd('git', ['commit', '-m', 'init'], { cwd: dir });
}

function makeSimpleAcpSpawn(replyText: string): AcpSpawnFn {
  return (): AcpProcessLike => {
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
            const req = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
            if (req.method === 'initialize') send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
            else if (req.method === 'session/new') send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess_rec_1', models: {} } });
            else if (req.method === 'session/set_model' || req.method === 'session/close') send({ jsonrpc: '2.0', id: req.id, result: {} });
            else if (req.method === 'session/prompt') {
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_rec_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } } } });
              send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
            }
          }
        },
      },
    };
  };
}

describe('Wave 1 cloud_outbox, DaemonReconciler, worker progressNote sync, wontfix->dropped, and merge-ghost cleanup', () => {
  test('cloud_outbox deduplicates pending status updates, backs off 5s -> 15s -> 45s, and marks dead after maxAttempts', async () => {
    const store = new DaemonStore(':memory:');
    try {
      expect([1, 2, 3].map(a => computeOutboxBackoffMs(a))).toEqual([5_000, 15_000, 45_000]);

      let nowMs = Date.parse('2026-12-07T00:00:00Z');
      // Enqueue in_progress then supersede with resolved while pending -> deduped to 1 row
      await enqueueCloudSync({
        store, inbox: null, workOrderId: 'wo_1', threadIds: ['fb_1'], action: 'update_status',
        payload: { status: 'in_progress', progressNote: 'AI 工程师正在修复中…' }, flushNow: false, maxAttempts: 3, nowFn: () => nowMs,
      });
      await enqueueCloudSync({
        store, inbox: null, workOrderId: 'wo_1', threadIds: ['fb_1'], action: 'update_status',
        payload: { status: 'resolved', resolutionNote: 'Done' }, flushNow: false, maxAttempts: 3, nowFn: () => nowMs,
      });
      const rows = store.listOutbox({ status: 'pending' });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payload).toEqual({ status: 'resolved', resolutionNote: 'Done' });

      const failingInbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => false,
        updateFeedbackStatus: async () => { throw new Error('503 service unavailable'); },
      };
      const reconciler = new DaemonReconciler({ store, inbox: failingInbox, homeDir: '/tmp', logger: silentLogger, nowFn: () => nowMs });

      // Attempt 1 fails -> nextAttemptAt = +5s
      expect(await reconciler.flushOutboxOnce()).toEqual({ processed: 1, delivered: 0, retried: 1, dead: 0 });
      expect(store.listOutbox({ status: 'pending' })[0]?.nextAttemptAt).toBe(new Date(nowMs + 5_000).toISOString());
      // Not due yet at +4s
      nowMs += 4_000;
      expect(await reconciler.flushOutboxOnce()).toEqual({ processed: 0, delivered: 0, retried: 0, dead: 0 });

      // Attempt 2 fails at +5s -> nextAttemptAt = +15s
      nowMs += 1_000;
      expect(await reconciler.flushOutboxOnce()).toEqual({ processed: 1, delivered: 0, retried: 1, dead: 0 });
      expect(store.listOutbox({ status: 'pending' })[0]?.nextAttemptAt).toBe(new Date(nowMs + 15_000).toISOString());

      // Attempt 3 fails -> reaches maxAttempts (3) -> dead
      nowMs += 15_000;
      expect(await reconciler.flushOutboxOnce()).toEqual({ processed: 1, delivered: 0, retried: 0, dead: 1 });
      expect(store.listOutbox({ status: 'dead' })).toHaveLength(1);
      expect(store.listOutbox({ status: 'pending' })).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  test('AcpWorkerManager pushes in_progress + progressNote via outbox on start and maps cloud wontfix to dropped', async () => {
    const root = mkTmpDir('rec-worker-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const statusUpdates: Array<{ id: string; status?: string; progressNote?: string | null }> = [];
      const inbox: InboxAdminClient = {
        getFeedback: async id => ({
          id, appId: 'shop-web', status: 'wontfix', title: 'Cancelled in cloud', createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z',
          route: '/', pageTitle: '', messagePreview: '', author: 'u', hasScreenshot: false, annotationKind: 'none',
          message: '', viewport: { width: 1280, height: 800, dpr: 2 }, annotation: null, anchors: [], context: null,
          diagnostics: { consoleErrors: [], failedRequests: [] },
          screenshotExt: null, resolutionNote: null, resolvedCommit: null, releaseNoteId: null,
        }),
        downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => {
          statusUpdates.push({ id, status: input.status, progressNote: input.progressNote });
          return true;
        },
      };
      const wo = store.upsertWorkOrder({
        id: 'wo_prog_1', appId: 'shop-web', title: 'Fix modal', status: 'queued', track: 'A',
        primaryThreadId: 'fb_prog_1', threadIds: ['fb_prog_1', 'fb_prog_2'], triageRoute: 'auto_acp',
      });
      const mgr = new AcpWorkerManager({
        homeDir, inbox, logger: silentLogger, skillsCatalog: [],
        spawnImpl: makeSimpleAcpSpawn('Checked modal; no code changes needed.'),
      });
      const res = await mgr.runWorkOrder(wo, { repoRoot, store, logger: silentLogger, homeDir, allowAutoShip: false });
      expect(statusUpdates).toEqual([
        { id: 'fb_prog_1', status: 'in_progress', progressNote: 'AI 工程师正在修复中…' },
        { id: 'fb_prog_2', status: 'in_progress', progressNote: 'AI 工程师正在修复中…' },
      ]);
      expect(store.listOutbox({ status: 'done' })).toHaveLength(2);
      // Cloud thread was wontfix -> local WorkOrder MUST become dropped (NEVER shipped!)
      expect(res.workOrder.status).toBe('dropped');
    } finally {
      store.close();
    }
  });

  test('DaemonReconciler converges cloud resolved/wontfix statuses and cleans stale worktrees on closed WorkOrders', async () => {
    const root = mkTmpDir('rec-converge-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const wt1 = resolveWorktreePath(homeDir, 'shop-web', 'wo_stale_shipped');
      await ensureWorktree(repoRoot, wt1, sanitizeWorktreeBranch('wo_stale_shipped'), defaultExecCmd);
      store.upsertWorkOrder({
        id: 'wo_stale_shipped', appId: 'shop-web', title: 'Already shipped', status: 'shipped', track: 'A',
        worktreePath: wt1, primaryThreadId: 'fb_s1', threadIds: ['fb_s1'],
      });
      store.upsertWorkOrder({
        id: 'wo_cloud_res', appId: 'shop-web', title: 'Resolved remotely', status: 'needs_human', track: 'A',
        primaryThreadId: 'fb_r1', threadIds: ['fb_r1'],
      });
      store.upsertWorkOrder({
        id: 'wo_cloud_wf', appId: 'shop-web', title: 'Wontfix remotely', status: 'ready_review', track: 'B',
        primaryThreadId: 'fb_w1', threadIds: ['fb_w1'],
      });

      const reconciler = new DaemonReconciler({
        store, inbox: null, homeDir, logger: silentLogger,
        resolveRepoRoot: () => repoRoot,
        listCloudFeedback: async filter => {
          if (filter?.status === 'resolved') return [{ id: 'fb_r1', appId: 'shop-web', status: 'resolved' }];
          if (filter?.status === 'wontfix') return [{ id: 'fb_w1', appId: 'shop-web', status: 'wontfix' }];
          return [];
        },
      });
      const cycle = await reconciler.reconcileOnce();
      expect(cycle.cloudConverged).toBe(2);
      expect(cycle.worktreesCleaned).toBe(1);
      expect(store.getWorkOrder('wo_cloud_res')?.status).toBe('shipped');
      expect(store.getWorkOrder('wo_cloud_wf')?.status).toBe('dropped');
      expect(store.getWorkOrder('wo_stale_shipped')?.worktreePath).toBeNull();
      expect(existsSync(wt1)).toBe(false);
    } finally {
      store.close();
    }
  });

  test('syncCloudFeedbacksToStore deletes pre-inserted stub when autoTriage merges into an existing WorkOrder (no merge ghost)', async () => {
    const homeDir = mkTmpDir('sync-merge-ghost-');
    const store = new DaemonStore(':memory:');
    try {
      store.upsertWorkOrder({
        id: 'wo_target', appId: 'shop-web', title: 'Existing checkout cluster', status: 'needs_human', track: 'B',
        primaryThreadId: 'fb_orig', threadIds: ['fb_orig'], triageSummary: 'Original checkout bug',
      });
      const pool = new AcpTriageSessionPool({
        agyBin: '/mock/agy', logger: silentLogger,
        spawnImpl: makeSimpleAcpSpawn(JSON.stringify({
          route: 'merge', track: 'B', title: 'Dup checkout report', reason: 'Same checkout issue', mergeIntoWorkOrderId: 'wo_target',
        })),
      });
      const fakeFetch = (async (url: RequestInfo | URL) => {
        const u = String(url);
        if (u.includes('status=open')) {
          return Response.json({
            ok: true,
            items: [{
              id: 'fb_dup', appId: 'shop-web', status: 'open', title: 'Same checkout issue',
              route: '/checkout', author: 'bob', messagePreview: 'Stuck button',
              hasScreenshot: false, primaryAssetId: null, createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z',
            }],
          });
        }
        return Response.json({ ok: true, items: [] });
      }) as unknown as typeof fetch;

      const res = await syncCloudFeedbacksToStore({
        baseUrl: 'http://cloud.test', adminToken: 'tok', store, homeDir, logger: silentLogger,
        autoTriage: true, triageEngine: 'agy-acp', triagePool: pool, fetchImpl: fakeFetch,
      });
      expect(res).toEqual({ imported: 1, triaged: 1, skipped: 0 });
      expect(store.getWorkOrder('wo_fb_dup')).toBeNull();
      expect(store.getWorkOrder('wo_target')?.threadIds).toEqual(['fb_orig', 'fb_dup']);
      expect(store.listWorkOrders({ appId: 'shop-web' }).map(w => w.id)).toEqual(['wo_target']);
      await pool.close();
    } finally {
      store.close();
    }
  });

  test('reconcileRexWorkOrders converges dead Rex blocks, manually merged branches, and ignores untouched ancestors or unreachable Rex', async () => {
    const root = mkTmpDir('reconcile-rex-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const oldIso = new Date(Date.now() - 120_000).toISOString();
      // 1. Dead Rex block with clean commit AND missing worktreePath in DB -> ready_review + backfill worktreePath
      const wtReady = resolveWorktreePath(homeDir, 'demo-hub', 'wo_rex_ready');
      await ensureWorktree(repoRoot, wtReady, sanitizeWorktreeBranch('wo_rex_ready'), defaultExecCmd);
      writeFileSync(path.join(wtReady, 'ready.ts'), 'export const r = 1;\n', 'utf8');
      await defaultExecCmd('git', ['add', 'ready.ts'], { cwd: wtReady });
      await defaultExecCmd('git', ['commit', '-m', 'feat: ready'], { cwd: wtReady });
      store.upsertWorkOrder({
        id: 'wo_rex_ready', appId: 'demo-hub', title: 'Ready zombie', status: 'in_progress', track: 'B',
        sessionRef: 'block:dead-ready', worktreePath: null, updatedAt: oldIso,
      });

      // 2. Dead Rex block with dirty worktree -> needs_human
      const wtDirty = resolveWorktreePath(homeDir, 'demo-hub', 'wo_rex_dirty');
      await ensureWorktree(repoRoot, wtDirty, sanitizeWorktreeBranch('wo_rex_dirty'), defaultExecCmd);
      writeFileSync(path.join(wtDirty, 'wip.ts'), 'export const w = 1;\n', 'utf8');
      store.upsertWorkOrder({
        id: 'wo_rex_dirty', appId: 'demo-hub', title: 'Dirty zombie', status: 'in_progress', track: 'B',
        sessionRef: 'block:dead-dirty', acpSessionId: 'acp-dirty-1', worktreePath: wtDirty, updatedAt: oldIso,
      });

      // 3. Live Rex block with untouched old ancestor branch (main moved forward) -> MUST stay in_progress
      const wtLive = resolveWorktreePath(homeDir, 'demo-hub', 'wo_rex_live');
      await ensureWorktree(repoRoot, wtLive, sanitizeWorktreeBranch('wo_rex_live'), defaultExecCmd);
      store.upsertWorkOrder({
        id: 'wo_rex_live', appId: 'demo-hub', title: 'Live untouched', status: 'in_progress', track: 'B',
        sessionRef: 'block:alive-1', worktreePath: wtLive, updatedAt: oldIso,
      });

      // 4. Manually --no-ff merged branch -> auto shipped + worktree cleaned + outbox resolved
      const wtMerged = resolveWorktreePath(homeDir, 'demo-hub', 'wo_rex_merged');
      const brMerged = sanitizeWorktreeBranch('wo_rex_merged');
      await ensureWorktree(repoRoot, wtMerged, brMerged, defaultExecCmd);
      writeFileSync(path.join(wtMerged, 'merged.ts'), 'export const m = 1;\n', 'utf8');
      await defaultExecCmd('git', ['add', 'merged.ts'], { cwd: wtMerged });
      await defaultExecCmd('git', ['commit', '-m', 'feat: manual'], { cwd: wtMerged });
      await defaultExecCmd('git', ['merge', '--no-ff', brMerged, '-m', 'manual merge'], { cwd: repoRoot });
      store.upsertWorkOrder({
        id: 'wo_rex_merged', appId: 'demo-hub', title: 'Manual merged', status: 'in_progress', track: 'B',
        sessionRef: 'block:alive-1', worktreePath: wtMerged,
        primaryThreadId: 'fb_rex_merged', threadIds: ['fb_rex_merged'],
        workerSummary: 'Done\nUSER_SUMMARY: 手动合并已上线。', updatedAt: oldIso,
      });

      let rexReachable = false;
      const execCmd: ExecCmdFn = async (cmd, args, opts) => {
        if (cmd === '/mock/rex') {
          if (!rexReachable) return { exitCode: 1, stdout: '', stderr: 'socket unavailable' };
          if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 's1', label: 'demo-hub' }] }), stderr: '' };
          if (args[0] === 'block' && args[1] === 'ls') {
            return { exitCode: 0, stdout: JSON.stringify({ blocks: [{ block_id: 'block:alive-1', window_id: 'w1' }] }), stderr: '' };
          }
        }
        return defaultExecCmd(cmd, args, opts);
      };

      const reconciler = new DaemonReconciler({
        store, inbox: null, homeDir, rexBin: '/mock/rex', execCmd, logger: silentLogger,
        resolveRepoRoot: () => repoRoot,
      });

      const c1 = await reconciler.reconcileOnce();
      expect(c1.rexConverged).toBe(1);
      expect(store.getWorkOrder('wo_rex_merged')?.status).toBe('shipped');
      expect(store.getWorkOrder('wo_rex_merged')?.worktreePath).toBeNull();
      expect(existsSync(wtMerged)).toBe(false);
      expect(store.listOutbox({ workOrderId: 'wo_rex_merged', status: 'pending' })).toHaveLength(1);
      expect(store.getWorkOrder('wo_rex_ready')?.status).toBe('in_progress');
      expect(store.getWorkOrder('wo_rex_dirty')?.status).toBe('in_progress');
      expect(store.getWorkOrder('wo_rex_live')?.status).toBe('in_progress');

      rexReachable = true;
      const c2 = await reconciler.reconcileOnce();
      expect(c2.rexConverged).toBe(2);
      const readyWo = store.getWorkOrder('wo_rex_ready')!;
      expect(readyWo.status).toBe('ready_review');
      expect(readyWo.sessionRef).toBeNull();
      expect(readyWo.worktreePath).toBe(wtReady);
      const dirtyWo = store.getWorkOrder('wo_rex_dirty')!;
      expect(dirtyWo.status).toBe('needs_human');
      expect(dirtyWo.sessionRef).toBe('acp-dirty-1');
      expect(dirtyWo.workerError).toContain('未提交改动');
      expect(store.getWorkOrder('wo_rex_live')?.status).toBe('in_progress');
    } finally {
      store.close();
    }
  });

  test('Rex resume and fresh takeover prompts lift ACP no-ship rule and provide shipbox daemon ship command', async () => {
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_prompt_1', appId: 'demo-hub', title: 'Part-time staff', status: 'needs_human', track: 'B',
        acpSessionId: 'acp-p1', workerError: 'ACP prompt stalled',
      });
      const resumedAuto = buildRexResumePrompt(wo, { workOrder: wo, repoRoot: '/repo', allowAutoShip: true })!;
      expect(resumedAuto).toContain('禁止自行合入与部署');
      expect(resumedAuto).toContain('shipbox daemon ship wo_prompt_1');
      expect(resumedAuto).toContain('直接执行');

      const resumedManual = buildRexResumePrompt(wo, { workOrder: wo, repoRoot: '/repo', allowAutoShip: false, handedOffFromWorker: true })!;
      expect(resumedManual).toContain('shipbox daemon ship wo_prompt_1');
      expect(resumedManual).toContain('询问是否执行');

      const freshWo = store.upsertWorkOrder({
        id: 'wo_prompt_fresh', appId: 'demo-hub', title: 'Fresh Rex', status: 'needs_human', track: 'B',
      });
      let spawnedArgs: readonly string[] = [];
      const mockExec: ExecCmdFn = async (_cmd, args) => {
        if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 's1', label: 'demo-hub' }] }), stderr: '' };
        if (args[0] === 'window' && args[1] === 'new') {
          spawnedArgs = args;
          return { exitCode: 0, stdout: JSON.stringify({ session_id: 's1', window_id: 'w1', block_id: 'block:b1' }), stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      };
      await attachWorkOrderInRex({
        workOrder: freshWo, repoRoot: '/repo', rexBin: '/mock/rex', agentBin: '/mock/agent', execCmd: mockExec,
      });
      const promptArg = spawnedArgs[spawnedArgs.indexOf('-i') + 1] ?? '';
      expect(promptArg).toContain('shipbox daemon ship wo_prompt_fresh');
      expect(promptArg).toContain('shipbox/wo_prompt_fresh');
    } finally {
      store.close();
    }
  });

  test('reconcileOrphanedWorkers demotes dead inactive ACP workers and emits self-heal incident while preserving active ones', async () => {
    const homeDir = mkTmpDir('reconciler-orphan-');
    const store = new DaemonStore(':memory:');
    const incidents: Array<{ readonly kind: string; readonly workOrderId?: string | null; readonly error: string }> = [];
    try {
      store.upsertWorkOrder({
        id: 'wo_orphan_dead', appId: 'demo-hub', title: 'Dead sidecar', status: 'in_progress', track: 'B',
        primaryThreadId: 'fb_orphan_dead', threadIds: ['fb_orphan_dead'], acpSessionId: 'acp-dead-1', sessionRef: 'acp-dead-1',
      });
      store.upsertWorkOrder({
        id: 'wo_orphan_live', appId: 'demo-hub', title: 'Live sidecar', status: 'verifying', track: 'A',
        primaryThreadId: 'fb_orphan_live', threadIds: ['fb_orphan_live'], acpSessionId: 'acp-live-1', sessionRef: 'acp-live-1',
      });

      const activeIds = new Set(['wo_orphan_live']);
      let nowMs = Date.now() + 5_000;
      const reconciler = new DaemonReconciler({
        store, inbox: null, homeDir, rexGraceMs: 30_000, nowFn: () => nowMs, enableCostSync: false,
        isWorkerActive: id => activeIds.has(id),
        onIncident: inc => { incidents.push({ kind: inc.kind, workOrderId: inc.workOrderId, error: inc.error }); },
      });

      // Within grace period -> must NOT demote
      const early = await reconciler.reconcileOnce();
      expect(early.orphanedWorkersDemoted).toBe(0);
      expect(store.getWorkOrder('wo_orphan_dead')?.status).toBe('in_progress');

      // Past grace period -> dead worker demoted to needs_human + self-heal incident emitted; active worker untouched
      nowMs += 40_000;
      const late = await reconciler.reconcileOnce();
      expect(late.orphanedWorkersDemoted).toBe(1);
      const deadWo = store.getWorkOrder('wo_orphan_dead')!;
      expect(deadWo.status).toBe('needs_human');
      expect(deadWo.workerError).toContain('意外退出');
      expect(store.getWorkOrder('wo_orphan_live')?.status).toBe('verifying');
      expect(incidents).toHaveLength(1);
      expect(incidents[0]).toMatchObject({ kind: 'worker_failed', workOrderId: 'wo_orphan_dead' });
    } finally {
      store.close();
    }
  });

  test('reconcileOrphanedWorkers aborts demotion when Rex attaches during async worktree summary capture (TOCTOU)', async () => {
    const homeDir = mkTmpDir('reconciler-orphan-toctou-');
    const wtDir = path.join(homeDir, 'wt');
    mkdirSync(wtDir, { recursive: true });
    const store = new DaemonStore(':memory:');
    const incidents: Array<{ readonly kind: string; readonly workOrderId?: string | null }> = [];
    try {
      store.upsertWorkOrder({
        id: 'wo_orphan_toctou', appId: 'demo-hub', title: 'Concurrent Rex attach', status: 'in_progress', track: 'B',
        primaryThreadId: 'fb_orphan_toctou', threadIds: ['fb_orphan_toctou'],
        acpSessionId: 'acp-toctou-1', sessionRef: 'acp-toctou-1', worktreePath: wtDir,
      });

      const racingExec: ExecCmdFn = async (_cmd, args) => {
        if (args[0] === 'status') {
          store.upsertWorkOrder({
            id: 'wo_orphan_toctou', appId: 'demo-hub', title: 'Concurrent Rex attach', status: 'in_progress', track: 'B',
            sessionRef: 'block:rex-toctou-1', workerError: null,
          });
          return { exitCode: 0, stdout: ' M file.ts\n', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      };

      const reconciler = new DaemonReconciler({
        store, inbox: null, homeDir, rexGraceMs: 30_000, nowFn: () => Date.now() + 60_000, enableCostSync: false,
        isWorkerActive: () => false,
        execCmd: racingExec,
        onIncident: inc => { incidents.push({ kind: inc.kind, workOrderId: inc.workOrderId }); },
      });

      const demoted = await reconciler.reconcileOrphanedWorkers();
      expect(demoted).toBe(0);
      expect(incidents).toHaveLength(0);
      expect(store.getWorkOrder('wo_orphan_toctou')).toMatchObject({
        status: 'in_progress',
        sessionRef: 'block:rex-toctou-1',
        workerError: null,
      });
    } finally {
      store.close();
    }
  });

  test('reconcileRexWorkOrders and reconcileClosedWorktrees skip convergence & worktree removal while repo ship lock is held', async () => {
    const root = mkTmpDir('reconciler-ship-lock-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    let releaseShipLock: (() => void) | null = null;
    try {
      const branch = sanitizeWorktreeBranch('wo_shipping_now');
      const wtPath = resolveWorktreePath(homeDir, 'shop-web', 'wo_shipping_now');
      await ensureWorktree(repoRoot, wtPath, branch, defaultExecCmd);
      writeFileSync(path.join(wtPath, 'feature.ts'), 'export const shipped = true;\n', 'utf8');
      await defaultExecCmd('git', ['add', '.'], { cwd: wtPath });
      await defaultExecCmd('git', ['commit', '-m', 'feat: shipping change'], { cwd: wtPath });
      // Simulate shipWorkOrder having merged the branch into main while deploy command is still in flight
      await defaultExecCmd('git', ['merge', '--no-ff', branch, '-m', 'merge(shipbox): shipping (wo_shipping_now)'], { cwd: repoRoot });

      const closedWt = resolveWorktreePath(homeDir, 'shop-web', 'wo_closed_waiting');
      await ensureWorktree(repoRoot, closedWt, sanitizeWorktreeBranch('wo_closed_waiting'), defaultExecCmd);

      store.upsertWorkOrder({
        id: 'wo_shipping_now', appId: 'shop-web', title: 'Shipping in flight', status: 'in_progress', track: 'B',
        sessionRef: 'block:rex-live-ship', worktreePath: wtPath, primaryThreadId: 'fb_ship_1', threadIds: ['fb_ship_1'],
      });
      store.upsertWorkOrder({
        id: 'wo_closed_waiting', appId: 'shop-web', title: 'Closed wt', status: 'shipped', track: 'A',
        worktreePath: closedWt, primaryThreadId: 'fb_closed_1', threadIds: ['fb_closed_1'],
      });

      releaseShipLock = await acquireCrossProcessRepoShipLock(repoRoot, homeDir, false);
      expect(releaseShipLock).not.toBeNull();

      const reconciler = new DaemonReconciler({
        store, inbox: null, homeDir, logger: silentLogger,
        resolveRepoRoot: () => repoRoot,
        rexBin: null,
        rexGraceMs: 60_000,
        enableCostSync: false,
      });

      // While ship lock is held: MUST NOT close work order or delete either worktree
      const duringShip = await reconciler.reconcileOnce();
      expect(duringShip.rexConverged).toBe(0);
      expect(duringShip.worktreesCleaned).toBe(0);
      expect(store.getWorkOrder('wo_shipping_now')?.status).toBe('in_progress');
      expect(existsSync(wtPath)).toBe(true);
      expect(existsSync(closedWt)).toBe(true);

      // Once ship lock releases (e.g. deploy rolled back or finished): reconciler resumes normally
      releaseShipLock!();
      releaseShipLock = null;
      const afterShip = await reconciler.reconcileOnce();
      expect(afterShip.rexConverged).toBe(1);
      expect(afterShip.worktreesCleaned).toBe(1);
      expect(store.getWorkOrder('wo_shipping_now')?.status).toBe('shipped');
      expect(existsSync(wtPath)).toBe(false);
      expect(existsSync(closedWt)).toBe(false);
    } finally {
      releaseShipLock?.();
      store.close();
    }
  });
});

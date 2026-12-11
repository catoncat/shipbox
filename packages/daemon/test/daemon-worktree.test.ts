import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_FALLBACK_MODEL } from '@shipbox/core';
import type { AcpProcessLike, AcpSpawnFn } from '../src/acp-client';
import {
  AcpWorkerManager, buildWorkerPrompt, cleanupWorktreeIfSafe, createAcpWorkerPlugin,
} from '../src/plugin-acp-worker';
import { shipWorkOrder } from '../src/ship';
import { defaultExecCmd } from '../src/plugin-rex';
import { resolvePolicyForApp, sanitizeDaemonConfigPatch } from '../src/policy';
import { DaemonStore } from '../src/store';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import type { DaemonLogger, WorkOrderRecord } from '../src/types';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) {
    try { rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

const silentLogger: DaemonLogger = { info() {}, warn() {}, error() {} };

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
  writeFileSync(path.join(dir, 'README.md'), '# test repo\n', 'utf8');
  await defaultExecCmd('git', ['add', '.'], { cwd: dir });
  await defaultExecCmd('git', ['commit', '-m', 'init'], { cwd: dir });
}

function makeFakeAcpSpawn(onPrompt: (cwd: string, promptText: string) => Promise<string>): AcpSpawnFn {
  return (_cmd, opts): AcpProcessLike => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    const enc = new TextEncoder();
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(r => { resolveExit = r; });
    const send = (obj: unknown) => controller.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
    let buf = '';
    return {
      stdin: {
        write(chunk: string | Uint8Array) {
          buf += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const req = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
            if (req.method === 'initialize') {
              send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
            } else if (req.method === 'session/new') {
              send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-wt-test', models: { currentModelId: 'gemini-3.1-pro', availableModels: [] } } });
            } else if (req.method === 'session/set_model' || req.method === 'session/close') {
              send({ jsonrpc: '2.0', id: req.id, result: {} });
            } else if (req.method === 'session/prompt') {
              const blocks = (req.params?.prompt as Array<{ text?: string }>) ?? [];
              const text = blocks.map(b => b.text ?? '').join('\n');
              void onPrompt(opts.cwd ?? process.cwd(), text).then(reply => {
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-wt-test', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
                send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 } } });
              });
            }
          }
        },
        end() { try { controller.close(); } catch {} resolveExit(0); },
      },
      stdout,
      exited,
      kill() { try { controller.close(); } catch {} resolveExit(0); },
    };
  };
}

describe('direct-to-main allowAutoShip policy and safe worktree auto-cleanup', () => {
  test('allowAutoShip defaults to false (Safe by Default), supports perApp override, and shapes buildWorkerPrompt without hardcoded push/deploy ban', () => {
    const resolvedDefault = resolvePolicyForApp({}, 'demo-hub');
    expect(resolvedDefault.dispatch.allowAutoShip).toBe(false);

    const patch = sanitizeDaemonConfigPatch({ dispatch: { allowAutoShip: false }, perApp: { 'demo-hub': { dispatch: { allowAutoShip: true } } } });
    expect(resolvePolicyForApp(patch, 'other-app').dispatch.allowAutoShip).toBe(false);
    expect(resolvePolicyForApp(patch, 'demo-hub').dispatch.allowAutoShip).toBe(true);

    const wo: WorkOrderRecord = {
      id: 'wo_test_ship', appId: 'demo-hub', title: '修复样式', status: 'queued', track: 'A',
      worktreePath: null, sessionRef: null, primaryThreadId: 'fb_1', threadIds: ['fb_1'],
      triageRoute: 'auto_acp', triageReason: 'clear bug', triageModel: null, triageCostCny: null,
      triageSummary: null, acpSessionId: null, accountSlot: null, workerModel: null,
      injectedSkills: [], workerSummary: null, workerError: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };

    const autoPrompt = buildWorkerPrompt({
      workOrder: wo, worktreePath: '/tmp/wt/wo_test_ship', repoRoot: '/tmp/repo',
      branchName: 'shipbox/wo_test_ship', allowAutoShip: true, skillPrompt: '', feedback: null,
    });
    expect(autoPrompt).toContain('Direct-to-main, no GitHub PR');
    expect(autoPrompt).toContain('AGENTS.md');
    expect(autoPrompt).toContain('remove the temporary worktree');
    expect(autoPrompt).not.toContain('NEVER git push');

    const safePrompt = buildWorkerPrompt({
      workOrder: wo, worktreePath: '/tmp/wt/wo_test_ship', repoRoot: '/tmp/repo',
      branchName: 'shipbox/wo_test_ship', allowAutoShip: false, skillPrompt: '', feedback: null,
    });
    expect(safePrompt).toContain('Worktree-only mode');
    expect(safePrompt).toContain('commit your verified changes');
    expect(safePrompt).toContain('resumes this session interactively in Rex');
  });

  test('cleanupWorktreeIfSafe cleans merged or empty worktrees and protects dirty, unmerged, and unmanaged paths', async () => {
    const root = mkTmpDir('shipbox-wt-clean-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);

    // 1. Refuse unmanaged path outside ~/.local/state/shipbox/worktrees
    const unmanaged = await cleanupWorktreeIfSafe({
      homeDir, repoRoot, worktreePath: repoRoot, branchName: 'main', execCmd: defaultExecCmd, logger: silentLogger,
    });
    expect(unmanaged.cleaned).toBe(false);
    expect(unmanaged.reason).toBe('outside_managed_root');
    expect(existsSync(repoRoot)).toBe(true);

    // 2. Clean untouched empty worktree
    const emptyWt = resolveWorktreePath(homeDir, 'demo-hub', 'wo_empty');
    const emptyBr = sanitizeWorktreeBranch('wo_empty');
    await ensureWorktree(repoRoot, emptyWt, emptyBr, defaultExecCmd);
    expect(existsSync(emptyWt)).toBe(true);
    const emptyRes = await cleanupWorktreeIfSafe({
      homeDir, repoRoot, worktreePath: emptyWt, branchName: emptyBr, execCmd: defaultExecCmd, logger: silentLogger,
    });
    expect(emptyRes).toEqual({ cleaned: true, reason: 'empty_and_cleaned', mergedIntoHead: true });
    expect(existsSync(emptyWt)).toBe(false);
    const emptyBrCheck = await defaultExecCmd('git', ['rev-parse', '--verify', emptyBr], { cwd: repoRoot });
    expect(emptyBrCheck.exitCode).not.toBe(0);

    // 2b. Clean untouched empty worktree even after main advances concurrently when baseHead is passed
    const baseHead = (await defaultExecCmd('git', ['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout.trim();
    const emptyBehindWt = resolveWorktreePath(homeDir, 'demo-hub', 'wo_empty_behind');
    const emptyBehindBr = sanitizeWorktreeBranch('wo_empty_behind');
    await ensureWorktree(repoRoot, emptyBehindWt, emptyBehindBr, defaultExecCmd);
    writeFileSync(path.join(repoRoot, 'sibling.txt'), 'concurrent main change\n', 'utf8');
    await defaultExecCmd('git', ['add', 'sibling.txt'], { cwd: repoRoot });
    await defaultExecCmd('git', ['commit', '-m', 'concurrent main commit'], { cwd: repoRoot });
    const emptyBehindRes = await cleanupWorktreeIfSafe({
      homeDir, repoRoot, worktreePath: emptyBehindWt, branchName: emptyBehindBr, baseHead, execCmd: defaultExecCmd, logger: silentLogger,
    });
    expect(emptyBehindRes).toEqual({ cleaned: true, reason: 'empty_and_cleaned', mergedIntoHead: true });
    expect(existsSync(emptyBehindWt)).toBe(false);

    // 3. Protect dirty worktree & unmerged commits, then clean once merged into main
    const featureWt = resolveWorktreePath(homeDir, 'demo-hub', 'wo_feat');
    const featureBr = sanitizeWorktreeBranch('wo_feat');
    await ensureWorktree(repoRoot, featureWt, featureBr, defaultExecCmd);
    writeFileSync(path.join(featureWt, 'fix.txt'), 'fixed\n', 'utf8');

    const dirtyRes = await cleanupWorktreeIfSafe({
      homeDir, repoRoot, worktreePath: featureWt, branchName: featureBr, execCmd: defaultExecCmd, logger: silentLogger,
    });
    expect(dirtyRes).toEqual({ cleaned: false, reason: 'kept_dirty', mergedIntoHead: false });
    expect(existsSync(featureWt)).toBe(true);

    await defaultExecCmd('git', ['add', 'fix.txt'], { cwd: featureWt });
    await defaultExecCmd('git', ['commit', '-m', 'feat: fix issue'], { cwd: featureWt });

    const unmergedRes = await cleanupWorktreeIfSafe({
      homeDir, repoRoot, worktreePath: featureWt, branchName: featureBr, execCmd: defaultExecCmd, logger: silentLogger,
    });
    expect(unmergedRes).toEqual({ cleaned: false, reason: 'kept_unmerged', mergedIntoHead: false });
    expect(existsSync(featureWt)).toBe(true);

    await defaultExecCmd('git', ['merge', '--no-ff', featureBr, '-m', 'merge fix'], { cwd: repoRoot });
    const mergedRes = await cleanupWorktreeIfSafe({
      homeDir, repoRoot, worktreePath: featureWt, branchName: featureBr, execCmd: defaultExecCmd, logger: silentLogger,
    });
    expect(mergedRes).toEqual({ cleaned: true, reason: 'merged_and_cleaned', mergedIntoHead: true });
    expect(existsSync(featureWt)).toBe(false);
    const featureBrCheck = await defaultExecCmd('git', ['rev-parse', '--verify', featureBr], { cwd: repoRoot });
    expect(featureBrCheck.exitCode).not.toBe(0);
  });

  test('AcpWorkerManager marks shipped + auto-cleans worktree when worker merges to main, and onShipped cleans previously unmerged worktree after merge', async () => {
    const root = mkTmpDir('shipbox-wt-e2e-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const wo1 = store.upsertWorkOrder({
        id: 'wo_auto_merged', appId: 'demo-hub', title: '自动合入主干', status: 'queued', track: 'A',
        primaryThreadId: 'fb_auto_1', threadIds: ['fb_auto_1'], triageRoute: 'auto_acp',
      });
      const br1 = sanitizeWorktreeBranch(wo1.id);
      const wt1 = resolveWorktreePath(homeDir, wo1.appId, wo1.id);

      const manager1 = new AcpWorkerManager({
        homeDir, logger: silentLogger, execCmd: defaultExecCmd,
        accountResolver: async model => ({
          slot: 11, model, bin: 'agy', launcherPath: 'agy', env: { AGY_ACCOUNT_SLOT: '11' },
          fallbackFromModel: null, source: 'hook',
        }),
        spawnImpl: makeFakeAcpSpawn(async (cwd, promptText) => {
          expect(promptText).toContain('Direct-to-main, no GitHub PR');
          writeFileSync(path.join(cwd, 'shipped.txt'), 'ok\n', 'utf8');
          await defaultExecCmd('git', ['add', 'shipped.txt'], { cwd });
          await defaultExecCmd('git', ['commit', '-m', 'fix: shipped'], { cwd });
          await defaultExecCmd('git', ['merge', '--ff-only', br1], { cwd: repoRoot });
          return 'Merged directly to main and verified.';
        }),
      });
      const res1 = await manager1.runWorkOrder(wo1, { repoRoot, store, logger: silentLogger, allowAutoShip: true });
      expect(res1.outcome).toBe('completed');
      expect(res1.workOrder.status).toBe('shipped');
      expect(res1.workOrder.worktreePath).toBeNull();
      expect(res1.workOrder.workerSummary).toContain('[已合入主分支并自动清理 worktree]');
      expect(existsSync(wt1)).toBe(false);

      // Second test: worker leaves unmerged commit (ready_review), later merged + onShipped cleans worktree
      const wo2 = store.upsertWorkOrder({
        id: 'wo_deferred_ship', appId: 'demo-hub', title: '稍后合入主干', status: 'queued', track: 'A',
        primaryThreadId: 'fb_auto_2', threadIds: ['fb_auto_2'], triageRoute: 'auto_acp',
      });
      const br2 = sanitizeWorktreeBranch(wo2.id);
      const wt2 = resolveWorktreePath(homeDir, wo2.appId, wo2.id);
      const manager2 = new AcpWorkerManager({
        homeDir, logger: silentLogger, execCmd: defaultExecCmd,
        accountResolver: async model => ({
          slot: 11, model, bin: 'agy', launcherPath: 'agy', env: { AGY_ACCOUNT_SLOT: '11' },
          fallbackFromModel: null, source: 'hook',
        }),
        spawnImpl: makeFakeAcpSpawn(async cwd => {
          writeFileSync(path.join(cwd, 'later.txt'), 'ok\n', 'utf8');
          await defaultExecCmd('git', ['add', 'later.txt'], { cwd });
          await defaultExecCmd('git', ['commit', '-m', 'fix: later'], { cwd });
          return 'Committed on worktree branch awaiting merge.';
        }),
      });
      const res2 = await manager2.runWorkOrder(wo2, { repoRoot, store, logger: silentLogger, allowAutoShip: false });
      expect(res2.workOrder.status).toBe('ready_review');
      expect(res2.workOrder.worktreePath).toBe(wt2);
      expect(existsSync(wt2)).toBe(true);

      await defaultExecCmd('git', ['merge', '--no-ff', br2, '-m', 'merge later'], { cwd: repoRoot });
      const plugin = createAcpWorkerPlugin({
        homeDir, execCmd: defaultExecCmd,
        loadGlobalConfig: () => ({ version: 1, currency: 'CNY', usdToCny: 7.2, updatedAt: '', rateSource: 'builtin', models: [], fallbackModel: DEFAULT_FALLBACK_MODEL, projects: {} }),
        loadDaemonConfig: () => ({ repoPaths: { 'demo-hub': repoRoot } }),
      });
      const shippedWo2 = store.upsertWorkOrder({ id: wo2.id, appId: wo2.appId, title: wo2.title, status: 'shipped', track: wo2.track });
      await plugin.onShipped!(shippedWo2, { store, logger: silentLogger, dryRun: false });
      expect(existsSync(wt2)).toBe(false);
      expect(store.getWorkOrder(wo2.id)?.worktreePath).toBeNull();
    } finally {
      store.close();
    }
  });

  test('shipWorkOrder guards dirty main, dirty worktree, merge conflicts, and runs merge + deploy + cloud resolve + worktree cleanup', async () => {
    const root = mkTmpDir('shipbox-ship-action-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_ship_e2e', appId: 'demo-hub', title: '一键合入部署测试', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_ship_1', threadIds: ['fb_ship_1'], triageRoute: 'auto_acp',
      });
      const br = sanitizeWorktreeBranch(wo.id);
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, br, defaultExecCmd);
      const woWithWt = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      // 1. Blocks when worktree has uncommitted edits (commitDirty=false)
      writeFileSync(path.join(wt, 'feature.txt'), 'v1\n', 'utf8');
      const dirtyWt = await shipWorkOrder({ workOrder: woWithWt, repoRoot, store, homeDir, shipCommand: 'echo deployed', logger: silentLogger });
      expect(dirtyWt.ok).toBe(false);
      expect(dirtyWt.code).toBe('worktree_dirty');

      // Commit in worktree
      await defaultExecCmd('git', ['add', 'feature.txt'], { cwd: wt });
      await defaultExecCmd('git', ['commit', '-m', 'feat: add feature'], { cwd: wt });

      // 2. Blocks when main repo has dirty edits (protects concurrent swarms)
      writeFileSync(path.join(repoRoot, 'concurrent.tmp'), 'busy\n', 'utf8');
      const dirtyMain = await shipWorkOrder({ workOrder: woWithWt, repoRoot, store, homeDir, shipCommand: 'echo deployed', logger: silentLogger });
      expect(dirtyMain.ok).toBe(false);
      expect(dirtyMain.code).toBe('repo_dirty');
      rmSync(path.join(repoRoot, 'concurrent.tmp'));

      // 3. Dry run reports plan without mutating git
      const dry = await shipWorkOrder({ workOrder: woWithWt, repoRoot, store, homeDir, shipCommand: 'echo deployed', dryRun: true, logger: silentLogger });
      expect(dry.ok).toBe(true);
      expect(dry.code).toBe('dry_run');
      expect(existsSync(wt)).toBe(true);

      // 4. Real ship merges branch, runs deploy script, cleans worktree + branch, resolves cloud thread, marks shipped
      const cloudUpdates: Array<{ id: string; status?: string }> = [];
      const res = await shipWorkOrder({
        workOrder: woWithWt, repoRoot, store, homeDir,
        shipCommand: 'echo "DEPLOY_OK_MARKER"',
        inbox: {
          getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
          replyFeedback: async () => true,
          updateFeedbackStatus: async (id, input) => { cloudUpdates.push({ id, status: input.status }); return true; },
        },
        logger: silentLogger,
      });
      expect(res.ok).toBe(true);
      expect(res.code).toBe('shipped');
      expect(res.merged).toBe(true);
      expect(res.deployed).toBe(true);
      expect(res.worktreeCleaned).toBe(true);
      expect(res.outputTail).toContain('DEPLOY_OK_MARKER');
      expect(res.workOrder.status).toBe('shipped');
      expect(res.workOrder.worktreePath).toBeNull();
      expect(existsSync(wt)).toBe(false);
      expect(existsSync(path.join(repoRoot, 'feature.txt'))).toBe(true);
      expect(cloudUpdates).toEqual([{ id: 'fb_ship_1', status: 'resolved' }]);
    } finally {
      store.close();
    }
  });

  test('AcpWorkerManager supports dynamic concurrency wakeup/lowering, serializes concurrent auto-ship per repo, avoids false shipped on 0-commit worker, and leaves conflicts in ready_review', async () => {
    const root = mkTmpDir('shipbox-concurrent-ship-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      let runningPrompts = 0;
      let peakPrompts = 0;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(r => { releaseFirst = r; });
      let firstRunning!: () => void;
      const firstRunningPromise = new Promise<void>(resolve => { firstRunning = resolve; });
      let threeRunning!: () => void;
      const threeRunningPromise = new Promise<void>(r => { threeRunning = r; });

      let activeDeploys = 0;
      let peakDeploys = 0;
      let deployCount = 0;
      const lockedExec: typeof defaultExecCmd = async (cmd, args, opts) => {
        if (cmd === 'sh' && args[0] === '-lc' && args[1] === 'mock-deploy') {
          activeDeploys += 1;
          peakDeploys = Math.max(peakDeploys, activeDeploys);
          deployCount += 1;
          await Bun.sleep(40);
          activeDeploys -= 1;
          return { exitCode: 0, stdout: `deployed #${deployCount}\n`, stderr: '' };
        }
        return defaultExecCmd(cmd, args, opts);
      };

      const mgr = new AcpWorkerManager({
        maxConcurrentWorkers: 1,
        homeDir,
        logger: silentLogger,
        execCmd: lockedExec,
        shipCommand: 'mock-deploy',
        accountResolver: async model => ({
          slot: 11, model, bin: 'agy', launcherPath: 'agy', env: { AGY_ACCOUNT_SLOT: '11' },
          fallbackFromModel: null, source: 'hook',
        }),
        spawnImpl: makeFakeAcpSpawn(async (cwd, promptText) => {
          runningPrompts += 1;
          peakPrompts = Math.max(peakPrompts, runningPrompts);
          if (runningPrompts === 1) firstRunning();
          if (runningPrompts === 3) threeRunning();
          await firstGate;
          if (promptText.includes('wo_par_a')) {
            writeFileSync(path.join(cwd, 'a.txt'), 'from A\n', 'utf8');
            await defaultExecCmd('git', ['add', 'a.txt'], { cwd });
            await defaultExecCmd('git', ['commit', '-m', 'feat: add a'], { cwd });
          } else if (promptText.includes('wo_par_b')) {
            writeFileSync(path.join(cwd, 'b.txt'), 'from B\n', 'utf8');
            await defaultExecCmd('git', ['add', 'b.txt'], { cwd });
            await defaultExecCmd('git', ['commit', '-m', 'feat: add b'], { cwd });
          }
          // wo_par_noop intentionally makes 0 commits
          runningPrompts -= 1;
          return 'Finished worker run.';
        }),
      });

      const mkWo = (id: string) => store.upsertWorkOrder({
        id, appId: 'demo-hub', title: id, status: 'queued', track: 'A',
        primaryThreadId: `fb_${id}`, threadIds: [`fb_${id}`], triageRoute: 'auto_acp',
      });
      const [woA, woB, woNoop] = [mkWo('wo_par_a'), mkWo('wo_par_b'), mkWo('wo_par_noop')];

      const pA = mgr.runWorkOrder(woA, { repoRoot, store, logger: silentLogger, allowAutoShip: true });
      const pB = mgr.runWorkOrder(woB, { repoRoot, store, logger: silentLogger, allowAutoShip: true });
      const pNoop = mgr.runWorkOrder(woNoop, { repoRoot, store, logger: silentLogger, allowAutoShip: true });

      // Wait for worker A to reach its prompt while the other jobs are held by the cap.
      await Promise.race([firstRunningPromise, pA]);
      expect(peakPrompts).toBe(1);
      expect(store.getWorkOrder('wo_par_b')?.status).toBe('queued');

      // Hot-raise concurrency to 5 -> immediately wakes queued woB and woNoop
      expect(mgr.setMaxConcurrentWorkers(5)).toBe(5);
      await threeRunningPromise;
      expect(peakPrompts).toBe(3);

      // Lowering cap while 3 are running keeps clamp valid and forbids >1 on next wave
      expect(mgr.setMaxConcurrentWorkers(1)).toBe(1);
      releaseFirst();

      const [resA, resB, resNoop] = await Promise.all([pA, pB, pNoop]);
      expect([resA.workOrder.status, resB.workOrder.status, resNoop.workOrder.status]).toEqual(['shipped', 'shipped', 'ready_review']);
      expect([resA.workOrder.worktreePath, resB.workOrder.worktreePath, resNoop.workOrder.worktreePath]).toEqual([null, null, null]);
      expect(peakDeploys).toBe(1);
      expect(deployCount).toBe(2);
      expect(existsSync(path.join(repoRoot, 'a.txt'))).toBe(true);
      expect(existsSync(path.join(repoRoot, 'b.txt'))).toBe(true);

      // Unresolved merge conflict during auto-ship aborts cleanly, keeps worktree intact, and surfaces workerError in ready_review
      const woConflict = mkWo('wo_par_conflict');
      const wtConflict = resolveWorktreePath(homeDir, 'demo-hub', woConflict.id);
      let conflictResolvePrompts = 0;
      const conflictMgr = new AcpWorkerManager({
        homeDir, logger: silentLogger, execCmd: lockedExec, shipCommand: 'mock-deploy',
        accountResolver: async model => ({
          slot: 11, model, bin: 'agy', launcherPath: 'agy', env: { AGY_ACCOUNT_SLOT: '11' },
          fallbackFromModel: null, source: 'hook',
        }),
        spawnImpl: makeFakeAcpSpawn(async (cwd, promptText) => {
          if (promptText.includes('[Shipbox Same-Session Merge-Conflict Resolution]')) {
            conflictResolvePrompts += 1;
            return 'CONFLICT_UNRESOLVED: need human choice between worker edit and main edit';
          }
          writeFileSync(path.join(cwd, 'a.txt'), 'worker edit\n', 'utf8');
          await defaultExecCmd('git', ['add', 'a.txt'], { cwd });
          await defaultExecCmd('git', ['commit', '-m', 'feat: edit a in worktree'], { cwd });
          // Simulate another commit already landed on main touching the same line
          writeFileSync(path.join(repoRoot, 'a.txt'), 'main edit\n', 'utf8');
          await defaultExecCmd('git', ['add', 'a.txt'], { cwd: repoRoot });
          await defaultExecCmd('git', ['commit', '-m', 'chore: edit a on main'], { cwd: repoRoot });
          return 'Edited a.txt.';
        }),
      });
      const conflictRes = await conflictMgr.runWorkOrder(woConflict, { repoRoot, store, logger: silentLogger, allowAutoShip: true });
      expect(conflictResolvePrompts).toBe(1);
      expect(conflictRes.outcome).toBe('completed');
      expect(conflictRes.workOrder.status).toBe('ready_review');
      expect(conflictRes.workOrder.workerError).toContain('文件冲突');
      expect(conflictRes.workOrder.workerSummary).toContain('[待人工合入：');
      expect(conflictRes.workOrder.worktreePath).toBe(wtConflict);
      expect(existsSync(wtConflict)).toBe(true);
      const mainDirty = await defaultExecCmd('git', ['status', '--porcelain'], { cwd: repoRoot });
      expect(mainDirty.stdout.trim()).toBe('');

      // Manual shipWorkOrder without waitForLock still returns already_shipping immediately when a ship holds the lock
      const woManual1 = store.upsertWorkOrder({
        id: 'wo_man_1', appId: 'demo-hub', title: 'wo_man_1', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_wo_man_1', threadIds: ['fb_wo_man_1'], triageRoute: 'auto_acp',
      });
      const wtM1 = resolveWorktreePath(homeDir, 'demo-hub', woManual1.id);
      await ensureWorktree(repoRoot, wtM1, sanitizeWorktreeBranch(woManual1.id), defaultExecCmd);
      writeFileSync(path.join(wtM1, 'm1.txt'), 'm1\n', 'utf8');
      await defaultExecCmd('git', ['add', 'm1.txt'], { cwd: wtM1 });
      await defaultExecCmd('git', ['commit', '-m', 'feat: m1'], { cwd: wtM1 });
      let holdDeploy!: () => void;
      const holdPromise = new Promise<void>(r => { holdDeploy = r; });
      let deployEntered!: () => void;
      const enteredPromise = new Promise<void>(r => { deployEntered = r; });
      const slowShip = shipWorkOrder({
        workOrder: { ...woManual1, worktreePath: wtM1 }, repoRoot, store, homeDir, shipCommand: 'hold', logger: silentLogger,
        execCmd: async (cmd, args, opts) => {
          if (cmd === 'sh' && args[1] === 'hold') {
            deployEntered();
            await holdPromise;
            return { exitCode: 0, stdout: 'ok', stderr: '' };
          }
          return defaultExecCmd(cmd, args, opts);
        },
      });
      await enteredPromise;
      const rejected = await shipWorkOrder({ workOrder: conflictRes.workOrder, repoRoot, store, homeDir, shipCommand: 'echo ok', logger: silentLogger });
      expect(rejected.ok).toBe(false);
      expect(rejected.code).toBe('already_shipping');
      holdDeploy();
      expect((await slowShip).ok).toBe(true);
    } finally {
      store.close();
    }
  });

  test('ensureWorktree auto-runs scripts/ensure-worktree.ts and links gitignored node_modules cleanly without harming main on cleanup', async () => {
    const root = mkTmpDir('shipbox-wt-bootstrap-');
    const homeDir = path.join(root, 'home');
    const repoWithHook = path.join(root, 'repo-hook');
    await initGitRepo(repoWithHook);
    writeFileSync(path.join(repoWithHook, '.gitignore'), 'web/node_modules\nserver/node_modules\n.bootstrapped\n', 'utf8');
    mkdirSync(path.join(repoWithHook, 'scripts'), { recursive: true });
    writeFileSync(
      path.join(repoWithHook, 'scripts', 'ensure-worktree.ts'),
      [
        "import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';",
        "import { dirname, join, resolve } from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        "const wtRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');",
        `const primaryRoot = ${JSON.stringify(repoWithHook)};`,
        "for (const rel of ['web/node_modules', 'server/node_modules']) {",
        "  const src = join(primaryRoot, rel);",
        "  const dst = join(wtRoot, rel);",
        "  if (!existsSync(dst) && existsSync(src)) { mkdirSync(dirname(dst), { recursive: true }); symlinkSync(src, dst, 'dir'); }",
        "}",
        "writeFileSync(join(wtRoot, '.bootstrapped'), 'ok\\n', 'utf8');",
      ].join('\n'),
      'utf8',
    );
    await defaultExecCmd('git', ['add', '.gitignore', 'scripts/ensure-worktree.ts'], { cwd: repoWithHook });
    await defaultExecCmd('git', ['commit', '-m', 'add ensure-worktree hook'], { cwd: repoWithHook });

    mkdirSync(path.join(repoWithHook, 'web', 'node_modules', 'demo-pkg'), { recursive: true });
    writeFileSync(path.join(repoWithHook, 'web', 'node_modules', 'demo-pkg', 'index.js'), 'export const x = 1;\n', 'utf8');

    const wtHook = resolveWorktreePath(homeDir, 'demo-hub', 'wo_hook');
    const brHook = sanitizeWorktreeBranch('wo_hook');
    await ensureWorktree(repoWithHook, wtHook, brHook, defaultExecCmd, silentLogger);

    expect(existsSync(path.join(wtHook, '.bootstrapped'))).toBe(true);
    expect(existsSync(path.join(wtHook, 'web', 'node_modules', 'demo-pkg', 'index.js'))).toBe(true);
    const hookStatus = await defaultExecCmd('git', ['status', '--porcelain'], { cwd: wtHook });
    expect(hookStatus.stdout.trim()).toBe('');

    const cleanedHook = await cleanupWorktreeIfSafe({
      homeDir, repoRoot: repoWithHook, worktreePath: wtHook, branchName: brHook, execCmd: defaultExecCmd, logger: silentLogger,
    });
    expect(cleanedHook.cleaned).toBe(true);
    expect(existsSync(path.join(repoWithHook, 'web', 'node_modules', 'demo-pkg', 'index.js'))).toBe(true);

    // Fallback without scripts/ensure-worktree.ts: links gitignored node_modules, skips non-ignored ones
    const repoFallback = path.join(root, 'repo-fallback');
    await initGitRepo(repoFallback);
    writeFileSync(path.join(repoFallback, '.gitignore'), '/node_modules\n', 'utf8');
    await defaultExecCmd('git', ['add', '.gitignore'], { cwd: repoFallback });
    await defaultExecCmd('git', ['commit', '-m', 'ignore node_modules'], { cwd: repoFallback });
    mkdirSync(path.join(repoFallback, 'node_modules', 'pkg-a'), { recursive: true });
    writeFileSync(path.join(repoFallback, 'node_modules', 'pkg-a', 'index.js'), 'module.exports = 1;\n', 'utf8');
    mkdirSync(path.join(repoFallback, 'unignored', 'node_modules', 'pkg-b'), { recursive: true });

    const wtFallback = resolveWorktreePath(homeDir, 'demo', 'wo_fallback');
    await ensureWorktree(repoFallback, wtFallback, sanitizeWorktreeBranch('wo_fallback'), defaultExecCmd, silentLogger);
    expect(existsSync(path.join(wtFallback, 'node_modules', 'pkg-a', 'index.js'))).toBe(true);
    expect(existsSync(path.join(wtFallback, 'unignored', 'node_modules'))).toBe(false);
    const fbStatus = await defaultExecCmd('git', ['status', '--porcelain'], { cwd: wtFallback });
    expect(fbStatus.stdout.trim()).toBe('');
  });
});

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { InboxAdminClient } from '../src/plugin-acp-triage';
import { defaultExecCmd } from '../src/plugin-rex';
import { DaemonReconciler } from '../src/reconciler';
import { DEFAULT_TRIAGE_POLICY } from '../src/policy';
import { extractUserFacingResolutionNote, shipWorkOrder, summarizeDeployFailure } from '../src/ship';
import { DaemonStore } from '../src/store';
import type { DaemonLogger } from '../src/types';
import { buildWorkOrderContext } from '../src/work-order-context';
import { prepareWorkerPromptContext } from '../src/worker-prompt';
import { ensureWorktree, readGitHead, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';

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
  writeFileSync(path.join(dir, 'README.md'), '# ship test\n', 'utf8');
  await defaultExecCmd('git', ['add', '.'], { cwd: dir });
  await defaultExecCmd('git', ['commit', '-m', 'init'], { cwd: dir });
}

describe('P0-2 shipWorkOrder integrity: rollback on deploy fail, 0-commit guard, active guard, and outbox delivery', () => {
  test('rolls back main to preMergeHead on deploy failure, keeps worktree branch intact, and succeeds on retry', async () => {
    const root = mkTmpDir('ship-rollback-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const preHead = await readGitHead(repoRoot, defaultExecCmd);
      const wo = store.upsertWorkOrder({
        id: 'wo_rb_1', appId: 'shop-web', title: 'Fix checkout', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_rb_1', threadIds: ['fb_rb_1'], triageRoute: 'auto_acp',
      });
      const branch = sanitizeWorktreeBranch(wo.id);
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, branch, defaultExecCmd);
      writeFileSync(path.join(wt, 'fix.ts'), 'export const fixed = true;\n', 'utf8');
      await defaultExecCmd('git', ['add', 'fix.ts'], { cwd: wt });
      await defaultExecCmd('git', ['commit', '-m', 'fix: checkout'], { cwd: wt });
      const woWithWt = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      const cloudCalls: string[] = [];
      const inbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => { cloudCalls.push(`${id}:${input.status}`); return true; },
      };

      const failRes = await shipWorkOrder({
        workOrder: woWithWt, repoRoot, store, homeDir, inbox, logger: silentLogger,
        shipCommand: 'echo "deploy gate failed" >&2; exit 1',
      });
      expect(failRes.ok).toBe(false);
      expect(failRes.code).toBe('deploy_failed');
      expect(failRes.merged).toBe(false);
      expect(failRes.rolledBack).toBe(true);
      expect(failRes.message).toContain(preHead!.slice(0, 7));
      expect(await readGitHead(repoRoot, defaultExecCmd)).toBe(preHead);
      expect(existsSync(path.join(repoRoot, 'fix.ts'))).toBe(false);
      expect(existsSync(wt)).toBe(true);
      expect(store.getWorkOrder('wo_rb_1')?.status).toBe('ready_review');
      expect(cloudCalls).toEqual([]);

      // Retry with passing deploy succeeds cleanly using preserved branch
      const retryRes = await shipWorkOrder({
        workOrder: store.getWorkOrder('wo_rb_1')!, repoRoot, store, homeDir, inbox, logger: silentLogger,
        shipCommand: 'echo "deployed ok"',
      });
      expect(retryRes.ok).toBe(true);
      expect(retryRes.code).toBe('shipped');
      expect(retryRes.merged).toBe(true);
      expect(existsSync(path.join(repoRoot, 'fix.ts'))).toBe(true);
      expect(existsSync(wt)).toBe(false);
      expect(cloudCalls).toEqual(['fb_rb_1:resolved']);
    } finally {
      store.close();
    }
  });

  test('rejects 0-commit branch and non-existent branch with no_commits without marking shipped or resolving cloud', async () => {
    const root = mkTmpDir('ship-nocommit-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const cloudCalls: string[] = [];
      const inbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => { cloudCalls.push(`${id}:${input.status}`); return true; },
      };

      // Case 1: branch exists but 0 commits ahead of main
      const woZero = store.upsertWorkOrder({
        id: 'wo_zero', appId: 'shop-web', title: 'Empty work', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_zero', threadIds: ['fb_zero'],
      });
      const wtZero = resolveWorktreePath(homeDir, woZero.appId, woZero.id);
      await ensureWorktree(repoRoot, wtZero, sanitizeWorktreeBranch(woZero.id), defaultExecCmd);
      const woZeroSaved = store.upsertWorkOrder({ ...woZero, worktreePath: wtZero });

      const zeroRes = await shipWorkOrder({
        workOrder: woZeroSaved, repoRoot, store, homeDir, inbox, shipCommand: 'echo ok', logger: silentLogger,
      });
      expect(zeroRes.ok).toBe(false);
      expect(zeroRes.code).toBe('no_commits');
      expect(store.getWorkOrder('wo_zero')?.status).toBe('ready_review');
      expect(cloudCalls).toEqual([]);

      // Case 2: branch does not exist at all
      const woMissing = store.upsertWorkOrder({
        id: 'wo_missing_br', appId: 'shop-web', title: 'No branch', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_missing', threadIds: ['fb_missing'],
      });
      const missingRes = await shipWorkOrder({
        workOrder: woMissing, repoRoot, store, homeDir, inbox, shipCommand: 'echo ok', logger: silentLogger,
      });
      expect(missingRes.ok).toBe(false);
      expect(missingRes.code).toBe('no_commits');
      expect(store.getWorkOrder('wo_missing_br')?.status).toBe('ready_review');
      expect(cloudCalls).toEqual([]);

      // Case 3: explicit allowNoMerge escape hatch succeeds when shipCommand exists
      const explicitRes = await shipWorkOrder({
        workOrder: woMissing, repoRoot, store, homeDir, inbox, shipCommand: 'echo ok', allowNoMerge: true, logger: silentLogger,
      });
      expect(explicitRes.ok).toBe(true);
      expect(explicitRes.code).toBe('shipped');
      expect(cloudCalls).toEqual(['fb_missing:resolved']);
    } finally {
      store.close();
    }
  });

  test('blocks external shipping of in_progress, queued, and verifying WorkOrders unless fromWorkerHandoff is true', async () => {
    const root = mkTmpDir('ship-active-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      for (const activeStatus of ['in_progress', 'queued', 'verifying'] as const) {
        const wo = store.upsertWorkOrder({
          id: `wo_${activeStatus}`, appId: 'shop-web', title: activeStatus, status: activeStatus, track: 'A',
          primaryThreadId: `fb_${activeStatus}`, threadIds: [`fb_${activeStatus}`],
        });
        const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
        await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
        writeFileSync(path.join(wt, 'wip.ts'), 'export const wip = true;\n', 'utf8');
        const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

        const blocked = await shipWorkOrder({
          workOrder: saved, repoRoot, store, homeDir, commitDirty: true, shipCommand: 'echo ok', logger: silentLogger,
        });
        expect(blocked.ok).toBe(false);
        expect(blocked.code).toBe('work_order_active');
        expect(store.getWorkOrder(wo.id)?.status).toBe(activeStatus);
        // Dirty edits must NOT have been committed by blocked external ship
        const st = await defaultExecCmd('git', ['status', '--porcelain'], { cwd: wt });
        expect(st.stdout).toContain('wip.ts');
      }

      // Trusted handoff from AcpWorkerManager (fromWorkerHandoff: true) succeeds on verifying WorkOrder
      const handoffWo = store.getWorkOrder('wo_verifying')!;
      await defaultExecCmd('git', ['add', 'wip.ts'], { cwd: handoffWo.worktreePath! });
      await defaultExecCmd('git', ['commit', '-m', 'feat: done'], { cwd: handoffWo.worktreePath! });
      const handoffRes = await shipWorkOrder({
        workOrder: handoffWo, repoRoot, store, homeDir, shipCommand: 'echo ok', fromWorkerHandoff: true, logger: silentLogger,
      });
      expect(handoffRes.ok).toBe(true);
      expect(handoffRes.code).toBe('shipped');
    } finally {
      store.close();
    }
  });

  test('enqueues cloud resolution in cloud_outbox when inbox is offline and flushes once cloud recovers', async () => {
    const root = mkTmpDir('ship-outbox-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_outbox_ship', appId: 'shop-web', title: 'Offline cloud ship', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_outbox_1', threadIds: ['fb_outbox_1', 'fb_outbox_2'],
        workerModel: 'previous-agent', workerSummary: 'Root cause: missing retry\n验证：重试用例通过\nUSER_SUMMARY: 已恢复重试。',
      });
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
      writeFileSync(path.join(wt, 'ok.ts'), 'export const ok = 1;\n', 'utf8');
      await defaultExecCmd('git', ['add', 'ok.ts'], { cwd: wt });
      await defaultExecCmd('git', ['commit', '-m', 'feat: ok'], { cwd: wt });
      const tip = await readGitHead(wt, defaultExecCmd);
      const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      let cloudOnline = false;
      const delivered: Array<{ id: string; status?: string }> = [];
      const flakyInbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => {
          if (!cloudOnline) throw new Error('ECONNREFUSED');
          delivered.push({ id, status: input.status });
          return true;
        },
      };

      const res = await shipWorkOrder({
        workOrder: saved, repoRoot, store, homeDir, inbox: flakyInbox, shipCommand: 'echo ok', logger: silentLogger,
      });
      expect(res.ok).toBe(true);
      expect(res.workOrder.status).toBe('shipped');
      const pending = store.listOutbox({ status: 'pending', workOrderId: 'wo_outbox_ship' });
      expect(pending).toHaveLength(2);
      expect(pending.map(p => p.threadId).sort()).toEqual(['fb_outbox_1', 'fb_outbox_2']);
      for (const entry of pending) expect(entry.payload).toEqual({ status: 'resolved', resolutionNote: '已上线：已恢复重试。' });

      const merge = await readGitHead(repoRoot, defaultExecCmd);
      const evidence = `merge=${merge} | workerCommit=${tip} | files=["ok.ts"]`;
      expect(store.getDeliveryGit(wo.appId, wo.id)).toBe(evidence);
      expect(store.getDeliveryGit('other', wo.id)).toBeNull();
      expect(JSON.stringify(res.workOrder)).not.toContain(merge!);
      const triage = buildWorkOrderContext({ store, appId: wo.appId, query: wo.title });
      expect(triage).toContain('result=已恢复重试。');
      expect(triage).not.toMatch(/ok\.ts|missing retry|重试用例通过|workerCommit/);
      const next = store.upsertWorkOrder({
        id: 'wo_next', appId: wo.appId, title: 'Offline cloud retry', status: 'queued', track: 'A', workerModel: 'next-agent',
      });
      const handoffs: unknown[] = [];
      const { promptText } = await prepareWorkerPromptContext({
        store, wo: next, repoRoot, homeDir, worktreePath: repoRoot, branchName: 'next', allowAutoShip: true, catalog: [], inbox: null,
        logger: { ...silentLogger, info(msg, meta) { if (msg === 'Prepared worker handoff') handoffs.push(meta); } },
      });
      expect(handoffs).toEqual([{ appId: wo.appId, workOrderId: next.id, sources: [{ id: wo.id, hasGit: true }] }]);
      expect(promptText).toContain(evidence);
      expect(promptText).toContain('reportedFinding=missing retry');
      expect(promptText).toContain('reportedVerification=重试用例通过');

      // Cloud recovers -> reconciler flushes after backoff window
      cloudOnline = true;
      const reconciler = new DaemonReconciler({
        store, inbox: flakyInbox, homeDir, logger: silentLogger,
        nowFn: () => Date.now() + 60_000,
      });
      const flushed = await reconciler.flushOutboxOnce();
      expect(flushed).toEqual({ processed: 2, delivered: 2, retried: 0, dead: 0 });
      expect(delivered).toEqual([
        { id: 'fb_outbox_1', status: 'resolved' },
        { id: 'fb_outbox_2', status: 'resolved' },
      ]);
      expect(store.listOutbox({ status: 'pending' })).toHaveLength(0);
      expect(store.listOutbox({ status: 'done' })).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  test('extractUserFacingResolutionNote prefers USER_SUMMARY, strips git/test noise, stores worker_cost_cny, and keeps autoCloseNoise safe-off by default', () => {
    expect(DEFAULT_TRIAGE_POLICY.autoCloseNoise).toBe(false);

    const explicit = extractUserFacingResolutionNote(
      'Fixed layout and ran bun test.\nUSER_SUMMARY: 换样片入口改为整屏挑样片，点击即可直接替换并回到当前组。\ngit status:\n## shipbox/wo_1',
      '修复换样片样式',
      true,
    );
    expect(explicit).toBe('已上线：换样片入口改为整屏挑样片，点击即可直接替换并回到当前组。');

    const fallbackFromProse = extractUserFacingResolutionNote(
      'Ran bun run typecheck and tsc --noEmit.\ngit diff --stat:\n 2 files changed\n已将侧边栏默认展开并修复搜索输入卡顿。\nworkerCostCny: ¥1.8500',
      '侧边栏默认展开',
      true,
    );
    expect(fallbackFromProse).toBe('已上线：已将侧边栏默认展开并修复搜索输入卡顿。');

    const pureEnglishNoise = extractUserFacingResolutionNote(
      'Main is clean. Ran bun test on shipbox/wo_99 worktree.\ngit status:\n## main',
      '修复报价单 PDF 导出换行',
      true,
    );
    expect(pureEnglishNoise).toBe('已上线：修复报价单 PDF 导出换行');

    const dir = mkTmpDir('worker-cost-db-');
    const dbPath = path.join(dir, 'daemon.db');
    const s1 = new DaemonStore(dbPath);
    try {
      const saved = s1.upsertWorkOrder({
        id: 'wo_cost_1', appId: 'shop-web', title: 'Cost tracking', status: 'shipped', track: 'B',
        triageCostCny: 0.12, workerCostCny: 2.3456, workerSummary: 'Done\n\nworkerCostCny: ¥2.3456',
      });
      expect(saved.workerCostCny).toBe(2.3456);
      const legacy = s1.upsertWorkOrder({
        id: 'wo_cost_legacy', appId: 'shop-web', title: 'Legacy summary cost', status: 'shipped', track: 'A',
        workerSummary: 'Patched bug\n\nworkerCostCny: ¥0.8750',
      });
      expect(legacy.workerCostCny).toBeNull();
    } finally {
      s1.close();
    }

    // Re-opening store backfills worker_cost_cny from worker_summary automatically
    const s2 = new DaemonStore(dbPath);
    try {
      expect(s2.getWorkOrder('wo_cost_1')?.workerCostCny).toBe(2.3456);
      expect(s2.getWorkOrder('wo_cost_legacy')?.workerCostCny).toBe(0.875);
    } finally {
      s2.close();
    }
  });
});

async function initRepoWithOrigin(root: string): Promise<{ originDir: string; repoRoot: string; peerDir: string }> {
  const originDir = path.join(root, 'origin.git');
  const repoRoot = path.join(root, 'repo');
  const peerDir = path.join(root, 'peer');
  mkdirSync(originDir, { recursive: true });
  await defaultExecCmd('git', ['init', '--bare', '-b', 'main'], { cwd: originDir });
  await initGitRepo(repoRoot);
  await defaultExecCmd('git', ['remote', 'add', 'origin', originDir], { cwd: repoRoot });
  await defaultExecCmd('git', ['push', '-u', 'origin', 'main'], { cwd: repoRoot });
  await defaultExecCmd('git', ['clone', originDir, peerDir], { cwd: root });
  await defaultExecCmd('git', ['config', 'user.email', 'peer@shipbox.local'], { cwd: peerDir });
  await defaultExecCmd('git', ['config', 'user.name', 'Peer Agent'], { cwd: peerDir });
  return { originDir, repoRoot, peerDir };
}

async function commitFile(dir: string, file: string, content: string, msg: string): Promise<void> {
  writeFileSync(path.join(dir, file), content, 'utf8');
  await defaultExecCmd('git', ['add', file], { cwd: dir });
  await defaultExecCmd('git', ['commit', '-m', msg], { cwd: dir });
}

describe('shipWorkOrder origin/main sync & concurrent push recovery', () => {
  test('fast-forwards stale local main to origin/main before merging worktree and pushing', async () => {
    const root = mkTmpDir('ship-sync-ff-');
    const homeDir = path.join(root, 'home');
    const { repoRoot, peerDir } = await initRepoWithOrigin(root);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_ff_1', appId: 'demo-hub', title: 'Add schedule filter', status: 'ready_review', track: 'B',
      });
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
      await commitFile(wt, 'schedule.ts', 'export const filter = true;\n', 'feat: schedule filter');
      const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      await commitFile(peerDir, 'finance.ts', 'export const reconcile = 1;\n', 'feat: finance reconcile');
      await defaultExecCmd('git', ['push', 'origin', 'main'], { cwd: peerDir });

      const res = await shipWorkOrder({
        workOrder: saved, repoRoot, store, homeDir, shipCommand: 'git push origin main', logger: silentLogger,
      });
      expect(res.ok).toBe(true);
      expect(res.code).toBe('shipped');
      expect(existsSync(path.join(repoRoot, 'finance.ts'))).toBe(true);
      expect(existsSync(path.join(repoRoot, 'schedule.ts'))).toBe(true);
      expect(existsSync(wt)).toBe(false);
      await defaultExecCmd('git', ['pull', '--ff-only', 'origin', 'main'], { cwd: peerDir });
      expect(existsSync(path.join(peerDir, 'schedule.ts'))).toBe(true);
    } finally {
      store.close();
    }
  });

  test('losslessly merges diverged main with origin/main, rolls back both merges on deploy failure, and aborts on origin conflict', async () => {
    const root = mkTmpDir('ship-sync-diverge-');
    const homeDir = path.join(root, 'home');
    const { repoRoot, peerDir } = await initRepoWithOrigin(root);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_div_1', appId: 'demo-hub', title: 'Diverged ship', status: 'ready_review', track: 'B',
      });
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
      await commitFile(wt, 'feature.ts', 'export const f = 1;\n', 'feat: feature');
      const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      await commitFile(repoRoot, 'local.ts', 'export const l = 1;\n', 'chore: local commit');
      const preSyncHead = await readGitHead(repoRoot, defaultExecCmd);
      await commitFile(peerDir, 'remote.ts', 'export const r = 1;\n', 'chore: remote commit');
      await defaultExecCmd('git', ['push', 'origin', 'main'], { cwd: peerDir });

      // Deploy failure restores pre-sync unpushed local main without leaving a stray origin merge commit
      const failed = await shipWorkOrder({
        workOrder: saved, repoRoot, store, homeDir, shipCommand: 'echo "gate fail" >&2; exit 1', logger: silentLogger,
      });
      expect(failed.ok).toBe(false);
      expect(failed.code).toBe('deploy_failed');
      expect(failed.rolledBack).toBe(true);
      expect(store.getDeliveryGit(wo.appId, wo.id)).toBeNull();
      expect(await readGitHead(repoRoot, defaultExecCmd)).toBe(preSyncHead);
      expect(existsSync(path.join(repoRoot, 'remote.ts'))).toBe(false);

      // Retry pushes cleanly with local, remote, and worktree commits all preserved
      const okRes = await shipWorkOrder({
        workOrder: store.getWorkOrder('wo_div_1')!, repoRoot, store, homeDir,
        shipCommand: 'git push origin main', logger: silentLogger,
      });
      expect(okRes.ok).toBe(true);
      expect(existsSync(path.join(repoRoot, 'local.ts'))).toBe(true);
      expect(existsSync(path.join(repoRoot, 'remote.ts'))).toBe(true);
      expect(existsSync(path.join(repoRoot, 'feature.ts'))).toBe(true);
      expect(store.getDeliveryGit(wo.appId, wo.id)).toContain('files=["feature.ts"]');

      // Conflicting local main vs origin/main: falls back to isolated worktree when push/deploy is configured (local main untouched)
      await defaultExecCmd('git', ['pull', '--ff-only', 'origin', 'main'], { cwd: peerDir });
      const wo2 = store.upsertWorkOrder({
        id: 'wo_div_conflict', appId: 'demo-hub', title: 'Conflict ship', status: 'ready_review', track: 'B',
      });
      const wt2 = resolveWorktreePath(homeDir, wo2.appId, wo2.id);
      await ensureWorktree(repoRoot, wt2, sanitizeWorktreeBranch(wo2.id), defaultExecCmd);
      await commitFile(wt2, 'other.ts', 'export const o = 1;\n', 'feat: other');
      const saved2 = store.upsertWorkOrder({ ...wo2, worktreePath: wt2 });

      await commitFile(repoRoot, 'README.md', '# local line\n', 'local readme edit');
      const localConflictHead = await readGitHead(repoRoot, defaultExecCmd);
      await commitFile(peerDir, 'README.md', '# remote line\n', 'remote readme edit');
      await defaultExecCmd('git', ['push', 'origin', 'main'], { cwd: peerDir });

      const fallbackRes = await shipWorkOrder({
        workOrder: saved2, repoRoot, store, homeDir, shipCommand: 'git push origin main', logger: silentLogger,
      });
      expect(fallbackRes.ok).toBe(true);
      expect(fallbackRes.code).toBe('shipped');
      expect(await readGitHead(repoRoot, defaultExecCmd)).toBe(localConflictHead);
      const stAfterFallback = await defaultExecCmd('git', ['status', '--porcelain'], { cwd: repoRoot });
      expect(stAfterFallback.stdout.trim()).toBe('');
      expect(existsSync(wt2)).toBe(false);
      await defaultExecCmd('git', ['pull', '--ff-only', 'origin', 'main'], { cwd: peerDir });
      expect(existsSync(path.join(peerDir, 'other.ts'))).toBe(true);
      const isolatedGit = store.getDeliveryGit(wo2.appId, wo2.id);
      expect(isolatedGit).toContain(`merge=${await readGitHead(peerDir, defaultExecCmd)}`);
      expect(isolatedGit).toContain('files=["other.ts"]');

      // When the worktree branch itself also conflicts with origin/main, isolated fallback aborts cleanly with merge_conflict
      const wo3 = store.upsertWorkOrder({
        id: 'wo_div_real_conflict', appId: 'demo-hub', title: 'Branch conflict ship', status: 'ready_review', track: 'B',
      });
      const wt3 = resolveWorktreePath(homeDir, wo3.appId, wo3.id);
      await ensureWorktree(repoRoot, wt3, sanitizeWorktreeBranch(wo3.id), defaultExecCmd);
      await commitFile(wt3, 'README.md', '# branch line\n', 'branch readme edit');
      const saved3 = store.upsertWorkOrder({ ...wo3, worktreePath: wt3 });

      const conflictRes = await shipWorkOrder({
        workOrder: saved3, repoRoot, store, homeDir, shipCommand: 'git push origin main', logger: silentLogger,
      });
      expect(conflictRes.ok).toBe(false);
      expect(conflictRes.code).toBe('merge_conflict');
      expect(conflictRes.conflictTargetRef).toBe('origin/main');
      expect(conflictRes.outputTail).toContain('README.md');
      expect(await readGitHead(repoRoot, defaultExecCmd)).toBe(localConflictHead);
      const st = await defaultExecCmd('git', ['status', '--porcelain'], { cwd: repoRoot });
      expect(st.stdout.trim()).toBe('');
      expect(existsSync(wt3)).toBe(true);
    } finally {
      store.close();
    }
  });

  test('retries once after concurrent non-fast-forward push rejection and rejects branch already merged on origin', async () => {
    const root = mkTmpDir('ship-sync-race-');
    const homeDir = path.join(root, 'home');
    const { repoRoot, peerDir } = await initRepoWithOrigin(root);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_race_1', appId: 'demo-hub', title: 'Race ship', status: 'ready_review', track: 'B',
      });
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
      await commitFile(wt, 'race-fix.ts', 'export const ok = true;\n', 'feat: race fix');
      const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      const marker = path.join(root, 'pushed-once');
      const raceCmd = `if [ ! -f "${marker}" ]; then touch "${marker}" && cd "${peerDir}" && echo "export const peer = 1;" > peer-race.ts && git add peer-race.ts && git commit -m "peer concurrent push" && git push origin main; fi && cd "${repoRoot}" && git push origin main`;
      const raceRes = await shipWorkOrder({
        workOrder: saved, repoRoot, store, homeDir, shipCommand: raceCmd, logger: silentLogger,
      });
      expect(raceRes.ok).toBe(true);
      expect(raceRes.code).toBe('shipped');
      expect(existsSync(path.join(repoRoot, 'peer-race.ts'))).toBe(true);
      expect(existsSync(path.join(repoRoot, 'race-fix.ts'))).toBe(true);

      // Branch already merged into origin/main externally -> returns no_commits after syncing
      const woDup = store.upsertWorkOrder({
        id: 'wo_dup_1', appId: 'demo-hub', title: 'Already merged remotely', status: 'ready_review', track: 'A',
      });
      const branchDup = sanitizeWorktreeBranch(woDup.id);
      const wtDup = resolveWorktreePath(homeDir, woDup.appId, woDup.id);
      await ensureWorktree(repoRoot, wtDup, branchDup, defaultExecCmd);
      await commitFile(wtDup, 'already.ts', 'export const already = 1;\n', 'feat: already');
      await defaultExecCmd('git', ['push', 'origin', `${branchDup}:main`], { cwd: wtDup });
      const savedDup = store.upsertWorkOrder({ ...woDup, worktreePath: wtDup });

      const dupRes = await shipWorkOrder({
        workOrder: savedDup, repoRoot, store, homeDir, shipCommand: 'git push origin main', logger: silentLogger,
      });
      expect(dupRes.ok).toBe(false);
      expect(dupRes.code).toBe('no_commits');
      expect(dupRes.message).toContain('origin/main');
    } finally {
      store.close();
    }
  });

  test('classifies cost-overlap gate failures accurately, skips local rollback if merge was already pushed, and allows retry without allowNoMerge', async () => {
    const root = mkTmpDir('ship-pushed-overlap-');
    const homeDir = path.join(root, 'home');
    const { repoRoot } = await initRepoWithOrigin(root);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_overlap_1', appId: 'demo-hub', title: 'Fix search height', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_overlap_1', threadIds: ['fb_overlap_1'],
      });
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
      await commitFile(wt, 'search.ts', 'export const h = 32;\n', 'fix: search height');
      const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      const cloudCalls: string[] = [];
      const inbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => { cloudCalls.push(`${id}:${input.status}`); return true; },
      };

      const failCmd = 'git push origin main && echo "[0/4] Checking release-notes gate & cost deduplication..." && echo "FAIL: Detected 2 overlapping release note cost window(s)." >&2 && echo "Next step: inspect overlapping release notes with `shipbox release audit`." >&2 && exit 1';
      const failed = await shipWorkOrder({
        workOrder: saved, repoRoot, store, homeDir, inbox, shipCommand: failCmd, logger: silentLogger,
      });
      expect(failed.ok).toBe(false);
      expect(failed.code).toBe('deploy_failed');
      expect(failed.rolledBack).toBe(false);
      expect(failed.merged).toBe(true);
      expect(failed.message).toContain('成本窗口重叠');
      expect(failed.message).not.toContain('缺少发布说明');
      expect(failed.message).toContain('已推送至 origin/main');
      const localHead = await readGitHead(repoRoot, defaultExecCmd);
      const originHead = (await defaultExecCmd('git', ['rev-parse', 'refs/remotes/origin/main'], { cwd: repoRoot })).stdout.trim();
      expect(localHead).toBe(originHead);
      expect(existsSync(wt)).toBe(true);
      expect(cloudCalls).toEqual([]);

      // Retry after fixing overlap succeeds cleanly even though branch is already merged on main
      const retried = await shipWorkOrder({
        workOrder: store.getWorkOrder('wo_overlap_1')!, repoRoot, store, homeDir, inbox,
        shipCommand: 'echo "deployed ok"', logger: silentLogger,
      });
      expect(retried.ok).toBe(true);
      expect(retried.code).toBe('shipped');
      expect(retried.deployed).toBe(true);
      expect(existsSync(wt)).toBe(false);
      expect(cloudCalls).toEqual(['fb_overlap_1:resolved']);
    } finally {
      store.close();
    }
  });

  test('summarizeDeployFailure distinguishes dirty working tree and post-pass failures from missing release notes', () => {
    const dirtyOut = [
      'PASS: Release note updated (release-notes/2026-12-08-update-1548.json).',
      '$ ([ "${SKIP_RELEASE_NOTE:-0}" = 1 ] || shipbox release check) && git push origin main && ./scripts/deploy-cloud.sh',
      '[0/4] ERROR: Working tree is dirty. Deploying a dirty tree can ship uncommitted or un-noted changes from parallel sessions:',
      '?? release-notes/2026-12-08-update-1610.json',
    ].join('\n');
    const dirtyMsg = summarizeDeployFailure('bun run sync', 1, dirtyOut);
    expect(dirtyMsg).toContain('并发未提交改动');
    expect(dirtyMsg).not.toContain('缺少发布说明');

    const postPassOut = [
      'PASS: Release note updated (release-notes/2026-12-08-update-1608.json).',
      '$ shipbox release check && ./scripts/deploy-cloud.sh',
      'ssh: connect to host demo-srv port 22: Operation timed out',
    ].join('\n');
    const postPassMsg = summarizeDeployFailure('bun run sync', 255, postPassOut);
    expect(postPassMsg).toBe('部署命令 `bun run sync` 执行失败 (exit 255)');

    const missingOut = 'FAIL: Changed 2 watched file(s) without adding or updating a release note in release-notes.\nNext step: run `shipbox release write`.';
    expect(summarizeDeployFailure('bun run sync', 1, missingOut)).toContain('缺少发布说明');
  });

  test('falls back to isolated worktree without resetting main when concurrent edits dirty main mid-deploy', async () => {
    const root = mkTmpDir('ship-mid-dirty-');
    const homeDir = path.join(root, 'home');
    const { repoRoot, peerDir } = await initRepoWithOrigin(root);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_mid_dirty_1', appId: 'demo-hub', title: 'Fix overview card', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_mid_dirty_1', threadIds: ['fb_mid_dirty_1'],
      });
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
      await commitFile(wt, 'overview.ts', 'export const breakdown = true;\n', 'feat: overview breakdown');
      const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      // Simulate deploy pushing main, then a parallel session editing tracked + untracked files in repoRoot
      // right before a release-note gate runs; in clean isolated worktree the same check passes.
      const trackedEdit = '# concurrent wip edit\n';
      const untrackedEdit = 'export const foreign = 1;\n';
      const deployScript = [
        'git push origin HEAD:main',
        `if [ "$(pwd -P)" = "$(cd "${repoRoot}" && pwd -P)" ]; then`,
        `  printf '%s' "${trackedEdit}" > README.md`,
        `  printf '%s' "${untrackedEdit}" > foreign-untracked.ts`,
        '  echo "FAIL: Changed 1 watched file(s) without adding or updating a release note in release-notes." >&2',
        '  echo "  - foreign-untracked.ts" >&2',
        '  exit 1',
        'fi',
        'if [ -n "$(git status --porcelain)" ]; then echo "DIRTY_ISOLATED" >&2; exit 1; fi',
        'echo "ISOLATED_DEPLOY_OK"',
      ].join('\n');

      const res = await shipWorkOrder({
        workOrder: saved, repoRoot, store, homeDir, shipCommand: deployScript, logger: silentLogger,
      });
      expect(res.ok).toBe(true);
      expect(res.code).toBe('shipped');
      expect(res.merged).toBe(true);
      expect(res.deployed).toBe(true);
      expect(res.outputTail).toContain('ISOLATED_DEPLOY_OK');
      expect(existsSync(wt)).toBe(false);

      // Concurrent edits in main repoRoot must remain completely intact (never wiped by git reset --hard)
      expect(await Bun.file(path.join(repoRoot, 'README.md')).text()).toBe(trackedEdit);
      expect(await Bun.file(path.join(repoRoot, 'foreign-untracked.ts')).text()).toBe(untrackedEdit);

      // Origin received the merged commit
      await defaultExecCmd('git', ['pull', '--ff-only', 'origin', 'main'], { cwd: peerDir });
      expect(existsSync(path.join(peerDir, 'overview.ts'))).toBe(true);

      // Also verify local-only repo (no origin) skips git reset --hard when dirtied mid-deploy
      const localRoot = mkTmpDir('ship-local-dirty-');
      const localRepo = path.join(localRoot, 'repo');
      await initGitRepo(localRepo);
      const woLocal = store.upsertWorkOrder({
        id: 'wo_mid_dirty_local', appId: 'demo-hub', title: 'Local dirty fail', status: 'ready_review', track: 'A',
      });
      const wtLocal = resolveWorktreePath(homeDir, woLocal.appId, woLocal.id);
      await ensureWorktree(localRepo, wtLocal, sanitizeWorktreeBranch(woLocal.id), defaultExecCmd);
      await commitFile(wtLocal, 'local-fix.ts', 'export const x = 1;\n', 'fix: local');
      const localFail = await shipWorkOrder({
        workOrder: store.upsertWorkOrder({ ...woLocal, worktreePath: wtLocal }),
        repoRoot: localRepo, store, homeDir, logger: silentLogger,
        shipCommand: 'printf "keep-local-wip\\n" > README.md && exit 1',
      });
      expect(localFail.ok).toBe(false);
      expect(localFail.code).toBe('deploy_failed');
      expect(localFail.rolledBack).toBe(false);
      expect(localFail.message).toContain('并发未提交改动');
      expect(await Bun.file(path.join(localRepo, 'README.md')).text()).toBe('keep-local-wip\n');
    } finally {
      store.close();
    }
  });
});

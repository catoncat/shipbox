import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { InboxAdminClient } from '../src/plugin-acp-triage';
import { defaultExecCmd } from '../src/plugin-rex';
import { shipWorkOrder } from '../src/ship';
import { detectDeployLockContention, isRetryableDeployFailure } from '../src/ship-recovery';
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

function mkTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function initRepoWithOrigin(root: string): Promise<{ originDir: string; repoRoot: string }> {
  const originDir = path.join(root, 'origin.git');
  const repoRoot = path.join(root, 'repo');
  mkdirSync(originDir, { recursive: true });
  mkdirSync(repoRoot, { recursive: true });
  await defaultExecCmd('git', ['init', '--bare', '-b', 'main'], { cwd: originDir });
  await defaultExecCmd('git', ['init', '-b', 'main'], { cwd: repoRoot });
  await defaultExecCmd('git', ['config', 'user.email', 'test@shipbox.local'], { cwd: repoRoot });
  await defaultExecCmd('git', ['config', 'user.name', 'Shipbox Test'], { cwd: repoRoot });
  writeFileSync(path.join(repoRoot, 'README.md'), '# recovery test\n', 'utf8');
  await defaultExecCmd('git', ['add', '.'], { cwd: repoRoot });
  await defaultExecCmd('git', ['commit', '-m', 'init'], { cwd: repoRoot });
  await defaultExecCmd('git', ['remote', 'add', 'origin', originDir], { cwd: repoRoot });
  await defaultExecCmd('git', ['push', '-u', 'origin', 'main'], { cwd: repoRoot });
  return { originDir, repoRoot };
}

async function commitFile(dir: string, file: string, content: string, msg: string): Promise<void> {
  writeFileSync(path.join(dir, file), content, 'utf8');
  await defaultExecCmd('git', ['add', file], { cwd: dir });
  await defaultExecCmd('git', ['commit', '-m', msg], { cwd: dir });
}

describe('ship-recovery: transient/flaky deploy retry and sibling piggyback convergence', () => {
  test('isRetryableDeployFailure classifies transient SSH/flaky test failures and excludes deterministic gates', () => {
    expect(isRetryableDeployFailure('1 tests failed:\n(fail) CanvasScope [4.18ms]\nerror: script "check" exited with code 1')).toBe(true);
    expect(isRetryableDeployFailure('失败!  - 失败:     1，通过:    80，总计:    81\nerror: script "check" exited with code 1')).toBe(true);
    expect(isRetryableDeployFailure('ssh: connect to host demo-srv port 22: Operation timed out')).toBe(true);
    expect(isRetryableDeployFailure('rsync error: unexplained error (code 255)')).toBe(true);

    expect(isRetryableDeployFailure('FAIL: Changed watched files without a release note')).toBe(false);
    expect(isRetryableDeployFailure('FAIL: Detected 2 overlapping release note cost window(s)')).toBe(false);
    expect(isRetryableDeployFailure('ERROR: Working tree is dirty.')).toBe(false);
    expect(isRetryableDeployFailure('error TS2339: Property foo does not exist')).toBe(false);
    expect(isRetryableDeployFailure('! [rejected] main -> main (non-fast-forward)')).toBe(false);
    expect(isRetryableDeployFailure('[0/4] ERROR: Another deploy-cloud.sh is already running (lock: /tmp/demo-sync.lock, pid: 69068).')).toBe(false);
    expect(isRetryableDeployFailure('deploy gate failed')).toBe(false);
    expect(isRetryableDeployFailure(null)).toBe(false);

    expect(detectDeployLockContention(
      'To github.com:example/demo-hub.git\n[0/4] ERROR: Another deploy-cloud.sh is already running (lock: /tmp/demo-sync.lock, pid: 69068).\nerror: script "sync" exited with code 1',
    )).toEqual({ holderPid: 69068, lockPath: '/tmp/demo-sync.lock' });
    expect(detectDeployLockContention(
      '[0/4] ERROR: Another deploy-cloud.sh acquired /tmp/demo-sync.lock concurrently (pid: 70012).',
    )).toEqual({ holderPid: 70012, lockPath: '/tmp/demo-sync.lock' });
    expect(detectDeployLockContention('ERROR: deploy lock already held by another process')).toEqual({
      holderPid: null, lockPath: null,
    });
    expect(detectDeployLockContention('ERROR: Working tree is dirty.')).toBeNull();
    expect(detectDeployLockContention(null)).toBeNull();
  });

  test('waits for external deploy lock holder to exit and retries ship cleanly, and resyncs when origin/main advances mid-wait', async () => {
    const root = mkTmpDir('ship-lock-wait-');
    const homeDir = path.join(root, 'home');
    const { originDir, repoRoot } = await initRepoWithOrigin(root);
    const peerClone = path.join(root, 'peer');
    await defaultExecCmd('git', ['clone', originDir, peerClone], { cwd: root });
    await defaultExecCmd('git', ['config', 'user.email', 'peer@shipbox.local'], { cwd: peerClone });
    await defaultExecCmd('git', ['config', 'user.name', 'Peer'], { cwd: peerClone });

    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_lock_1', appId: 'demo-hub', title: 'Finance reconciliation badge', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_lock_1', threadIds: ['fb_lock_1'],
        workerSummary: 'Done.\nUSER_SUMMARY: 财务页已补齐扣小额明细展示。',
      });
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
      await commitFile(wt, 'finance.ts', 'export const gap = 352;\n', 'fix(finance): surface gap');
      const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      const attemptFile = path.join(root, 'deploy-attempts');
      let pidChecks = 0;
      let sleptMs = 0;
      let pushedConcurrent = false;
      const lockCmd = [
        'git push origin main',
        `&& n=$(( $(cat "${attemptFile}" 2>/dev/null || echo 0) + 1 ))`,
        `&& echo "$n" > "${attemptFile}"`,
        '&& if [ "$n" = "1" ]; then echo "[0/4] ERROR: Another deploy-cloud.sh is already running (lock: /tmp/test-sync.lock, pid: 69068)." >&2; exit 1; fi',
        '&& git fetch origin main --quiet',
        '&& if ! git merge-base --is-ancestor origin/main HEAD; then echo "[0/4] ERROR: HEAD does not contain origin/main; refusing to overwrite newer remote commits." >&2; exit 1; fi',
        '&& echo "deployed ok"',
      ].join(' ');

      const res = await shipWorkOrder({
        workOrder: saved,
        repoRoot,
        store,
        homeDir,
        shipCommand: lockCmd,
        logger: silentLogger,
        deployRecoveryTiming: {
          lockPollMs: 100,
          lockPostExitSettleMs: 50,
          maxLockWaitMs: 5_000,
          checkPidAlive: () => {
            pidChecks += 1;
            return pidChecks <= 2;
          },
          checkLockExists: () => pidChecks <= 2,
          sleep: async ms => {
            sleptMs += ms;
            if (!pushedConcurrent && pidChecks >= 2) {
              pushedConcurrent = true;
              await defaultExecCmd('git', ['pull', '--ff-only', 'origin', 'main'], { cwd: peerClone });
              await commitFile(peerClone, 'showcase.ts', 'export const ok = 1;\n', 'fix(showcase): concurrent push');
              await defaultExecCmd('git', ['push', 'origin', 'main'], { cwd: peerClone });
            }
          },
        },
      });
      expect(res.ok).toBe(true);
      expect(res.code).toBe('shipped');
      expect(res.deployed).toBe(true);
      expect(pidChecks).toBeGreaterThanOrEqual(3);
      expect(sleptMs).toBeGreaterThan(0);
      expect(existsSync(wt)).toBe(false);
      expect(store.getWorkOrder('wo_lock_1')?.status).toBe('shipped');

      // Exhausted lock wait fails cleanly with clear Chinese lock message (no infinite hang)
      const wo2 = store.upsertWorkOrder({
        id: 'wo_lock_timeout', appId: 'demo-hub', title: 'Locked deploy', status: 'ready_review', track: 'A',
      });
      const wt2 = resolveWorktreePath(homeDir, wo2.appId, wo2.id);
      await ensureWorktree(repoRoot, wt2, sanitizeWorktreeBranch(wo2.id), defaultExecCmd);
      await commitFile(wt2, 'locked.ts', 'export const locked = true;\n', 'feat: locked');
      const saved2 = store.upsertWorkOrder({ ...wo2, worktreePath: wt2 });

      const stuckRes = await shipWorkOrder({
        workOrder: saved2,
        repoRoot,
        store,
        homeDir,
        shipCommand: 'echo "[0/4] ERROR: Another deploy-cloud.sh is already running (lock: /tmp/test-sync.lock, pid: 77777)." >&2; exit 1',
        logger: silentLogger,
        deployRecoveryTiming: {
          maxLockWaitMs: 200,
          lockPollMs: 50,
          checkPidAlive: () => true,
          checkLockExists: () => true,
          sleep: async () => {},
        },
      });
      expect(stuckRes.ok).toBe(false);
      expect(stuckRes.code).toBe('deploy_failed');
      expect(stuckRes.message).toContain('并发部署锁占用（PID 77777）');
    } finally {
      store.close();
    }
  });

  test('retries once in-place when deploy fails with flaky test signature after push and ships cleanly', async () => {
    const root = mkTmpDir('ship-flaky-retry-');
    const homeDir = path.join(root, 'home');
    const { repoRoot } = await initRepoWithOrigin(root);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_flaky_1', appId: 'demo-hub', title: 'Suxuan care notes', status: 'ready_review', track: 'B',
        primaryThreadId: 'fb_flaky_1', threadIds: ['fb_flaky_1'],
        workerSummary: 'Done.\nUSER_SUMMARY: 排档详情已接入Acme客情分析。',
      });
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
      await commitFile(wt, 'care-notes.ts', 'export const ok = true;\n', 'feat: care notes');
      const saved = store.upsertWorkOrder({ ...wo, worktreePath: wt });

      const resolvedNotes: Array<{ id: string; note?: string | null }> = [];
      const inbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => { resolvedNotes.push({ id, note: input.resolutionNote }); return true; },
      };

      const attemptFile = path.join(root, 'attempt-count');
      const flakyCmd = `git push origin main && if [ ! -f "${attemptFile}" ]; then touch "${attemptFile}"; echo "1 tests failed:"; echo "(fail) CanvasScope [4.18ms]"; echo 'error: script "check" exited with code 1'; exit 1; fi && echo "deployed ok"`;
      const res = await shipWorkOrder({
        workOrder: saved, repoRoot, store, homeDir, inbox, shipCommand: flakyCmd, logger: silentLogger,
      });
      expect(res.ok).toBe(true);
      expect(res.code).toBe('shipped');
      expect(res.deployed).toBe(true);
      expect(existsSync(wt)).toBe(false);
      expect(store.getWorkOrder('wo_flaky_1')?.status).toBe('shipped');
      expect(resolvedNotes).toEqual([{ id: 'fb_flaky_1', note: '已上线：排档详情已接入Acme客情分析。' }]);
    } finally {
      store.close();
    }
  });

  test('converges previously pushed ready_review sibling when a subsequent sibling deploys, while leaving Rex/dirty/unmerged siblings untouched', async () => {
    const root = mkTmpDir('ship-converge-');
    const homeDir = path.join(root, 'home');
    const { repoRoot } = await initRepoWithOrigin(root);
    const store = new DaemonStore(':memory:');
    try {
      const resolvedCalls: Array<{ id: string; note?: string | null }> = [];
      const inbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => { resolvedCalls.push({ id, note: input.resolutionNote }); return true; },
      };

      // 1) wo_1 pushes to origin/main, then fails deploy consistently (stays ready_review with worktree intact)
      const wo1 = store.upsertWorkOrder({
        id: 'wo_prev_1', appId: 'demo-hub', title: 'Care analysis', status: 'ready_review', track: 'B',
        primaryThreadId: 'fb_prev_1', threadIds: ['fb_prev_1'],
        acpSessionId: 'sess-1', sessionRef: 'sess-1',
        workerSummary: 'Done.\nUSER_SUMMARY: Acme客情重点已接入排档详情。',
      });
      const wt1 = resolveWorktreePath(homeDir, wo1.appId, wo1.id);
      await ensureWorktree(repoRoot, wt1, sanitizeWorktreeBranch(wo1.id), defaultExecCmd);
      await commitFile(wt1, 'care.ts', 'export const care = 1;\n', 'feat: care');
      const saved1 = store.upsertWorkOrder({ ...wo1, worktreePath: wt1 });

      const failTwiceCmd = 'git push origin main && echo "1 tests failed:" && echo "error: script \\"check\\" exited with code 1" && exit 1';
      const failed1 = await shipWorkOrder({
        workOrder: saved1, repoRoot, store, homeDir, inbox, shipCommand: failTwiceCmd, logger: silentLogger,
      });
      expect(failed1.ok).toBe(false);
      expect(failed1.code).toBe('deploy_failed');
      expect(failed1.merged).toBe(true);
      expect(existsSync(wt1)).toBe(true);
      expect(store.getWorkOrder('wo_prev_1')?.status).toBe('ready_review');

      // 2) Create 3 safety-guard siblings that MUST NOT be converged:
      // 2a) Active Rex takeover (even if merged)
      const woRex = store.upsertWorkOrder({
        id: 'wo_rex_guard', appId: 'demo-hub', title: 'Rex attached', status: 'ready_review', track: 'A',
        sessionRef: 'block:01a25978-e461-7606-acda-bb6d55a038b9',
        workerError: '部署命令 `bun run sync` 执行失败 (exit 1)（合并提交 1234567 已推送至 origin/main）',
      });
      const wtRex = resolveWorktreePath(homeDir, woRex.appId, woRex.id);
      await ensureWorktree(repoRoot, wtRex, sanitizeWorktreeBranch(woRex.id), defaultExecCmd);
      await commitFile(wtRex, 'rex.ts', 'export const r = 1;\n', 'feat: rex');
      await defaultExecCmd('git', ['merge', '--no-ff', sanitizeWorktreeBranch(woRex.id), '-m', `merge(shipbox): rex (${woRex.id})`], { cwd: repoRoot });
      store.upsertWorkOrder({ ...woRex, worktreePath: wtRex });

      // 2b) Unmerged sibling
      const woUnmerged = store.upsertWorkOrder({
        id: 'wo_unmerged', appId: 'demo-hub', title: 'Unmerged', status: 'ready_review', track: 'A',
      });
      const wtUnmerged = resolveWorktreePath(homeDir, woUnmerged.appId, woUnmerged.id);
      await ensureWorktree(repoRoot, wtUnmerged, sanitizeWorktreeBranch(woUnmerged.id), defaultExecCmd);
      await commitFile(wtUnmerged, 'unmerged.ts', 'export const u = 1;\n', 'feat: unmerged');
      store.upsertWorkOrder({ ...woUnmerged, worktreePath: wtUnmerged });

      // 2c) Dirty worktree sibling (even if earlier commit was merged)
      const woDirty = store.upsertWorkOrder({
        id: 'wo_dirty_guard', appId: 'demo-hub', title: 'Dirty guard', status: 'ready_review', track: 'A',
      });
      const wtDirty = resolveWorktreePath(homeDir, woDirty.appId, woDirty.id);
      await ensureWorktree(repoRoot, wtDirty, sanitizeWorktreeBranch(woDirty.id), defaultExecCmd);
      await commitFile(wtDirty, 'dirty-base.ts', 'export const d = 1;\n', 'feat: dirty base');
      await defaultExecCmd('git', ['merge', '--no-ff', sanitizeWorktreeBranch(woDirty.id), '-m', `merge(shipbox): dirty (${woDirty.id})`], { cwd: repoRoot });
      writeFileSync(path.join(wtDirty, 'wip.ts'), 'export const wip = true;\n', 'utf8');
      store.upsertWorkOrder({ ...woDirty, worktreePath: wtDirty });

      // 3) wo_2 merges on top of wo_1 and deploys cleanly -> converges wo_1 automatically!
      const wo2 = store.upsertWorkOrder({
        id: 'wo_next_2', appId: 'demo-hub', title: 'Schedule search', status: 'ready_review', track: 'B',
        primaryThreadId: 'fb_next_2', threadIds: ['fb_next_2'],
        workerSummary: 'Done.\nUSER_SUMMARY: 排档页新增搜索框。',
      });
      const wt2 = resolveWorktreePath(homeDir, wo2.appId, wo2.id);
      await ensureWorktree(repoRoot, wt2, sanitizeWorktreeBranch(wo2.id), defaultExecCmd);
      await commitFile(wt2, 'search.ts', 'export const s = 1;\n', 'feat: search');
      const saved2 = store.upsertWorkOrder({ ...wo2, worktreePath: wt2 });

      const shipped2 = await shipWorkOrder({
        workOrder: saved2, repoRoot, store, homeDir, inbox,
        shipCommand: 'git push origin main && echo "deployed ok"', logger: silentLogger,
      });
      expect(shipped2.ok).toBe(true);
      expect(shipped2.code).toBe('shipped');
      expect(shipped2.convergedWorkOrderIds).toEqual(['wo_prev_1']);

      // wo_prev_1 is converged to shipped, cleaned, error cleared, and cloud resolved
      const updated1 = store.getWorkOrder('wo_prev_1')!;
      expect(updated1.status).toBe('shipped');
      expect(updated1.worktreePath).toBeNull();
      expect(updated1.workerError).toBeNull();
      expect(updated1.workerSummary).toContain('已随同仓后续部署（wo_next_2）一并上线');
      expect(store.getDeliveryGit(wo1.appId, wo1.id)).toContain('files=["care.ts"]');
      expect(store.getDeliveryGit(wo2.appId, wo2.id)).toContain('files=["search.ts"]');
      expect(existsSync(wt1)).toBe(false);
      expect(resolvedCalls).toEqual([
        { id: 'fb_next_2', note: '已上线：排档页新增搜索框。' },
        { id: 'fb_prev_1', note: '已上线：Acme客情重点已接入排档详情。' },
      ]);

      // All 3 guarded siblings remain untouched in ready_review
      expect(store.getWorkOrder('wo_rex_guard')?.status).toBe('ready_review');
      expect(existsSync(wtRex)).toBe(true);
      expect(store.getWorkOrder('wo_unmerged')?.status).toBe('ready_review');
      expect(existsSync(wtUnmerged)).toBe(true);
      expect(store.getWorkOrder('wo_dirty_guard')?.status).toBe('ready_review');
      expect(existsSync(wtDirty)).toBe(true);
    } finally {
      store.close();
    }
  });
});

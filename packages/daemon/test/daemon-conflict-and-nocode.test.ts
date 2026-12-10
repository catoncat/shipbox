import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describeState, formatWorkerError, hasMergeConflictBlocker } from '../../../integrations/metrix-bar/src/formatters';
import {
  buildConflictResolvePrompt, runWorktreeConflictResolution,
} from '../src/conflict-resolve';
import type { InboxAdminClient } from '../src/plugin-acp-triage';
import { defaultExecCmd } from '../src/plugin-rex';
import { DaemonStore } from '../src/store';
import type { DaemonLogger } from '../src/types';
import { extractNoCodeResolution, finalizeWorkerRun } from '../src/worker-prompt';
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
  writeFileSync(path.join(dir, 'shared.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
  await defaultExecCmd('git', ['add', '.'], { cwd: dir });
  await defaultExecCmd('git', ['commit', '-m', 'init'], { cwd: dir });
}

describe('Zero-token stale-base prevention in ensureWorktree', () => {
  test('fast-forwards clean local main from origin/main before creating worktree, and skips when repo is dirty', async () => {
    const root = mkTmpDir('wt-ff-');
    const bareOrigin = path.join(root, 'origin.git');
    const repoRoot = path.join(root, 'local');
    const peerRepo = path.join(root, 'peer');
    const homeDir = path.join(root, 'home');

    await defaultExecCmd('git', ['init', '--bare', '-b', 'main', bareOrigin], { cwd: root });
    await initGitRepo(repoRoot);
    await defaultExecCmd('git', ['remote', 'add', 'origin', bareOrigin], { cwd: repoRoot });
    await defaultExecCmd('git', ['push', '-u', 'origin', 'main'], { cwd: repoRoot });

    // Peer pushes a newer commit to origin/main while local main stays behind
    await defaultExecCmd('git', ['clone', bareOrigin, peerRepo], { cwd: root });
    await defaultExecCmd('git', ['config', 'user.email', 'peer@shipbox.local'], { cwd: peerRepo });
    await defaultExecCmd('git', ['config', 'user.name', 'Peer'], { cwd: peerRepo });
    writeFileSync(path.join(peerRepo, 'peer.ts'), 'export const peer = 1;\n', 'utf8');
    await defaultExecCmd('git', ['add', '.'], { cwd: peerRepo });
    await defaultExecCmd('git', ['commit', '-m', 'feat: peer update'], { cwd: peerRepo });
    await defaultExecCmd('git', ['push', 'origin', 'main'], { cwd: peerRepo });
    const remoteHead = await readGitHead(peerRepo, defaultExecCmd);

    // Case 1: repoRoot is dirty -> must NOT fast-forward or disturb local edits
    writeFileSync(path.join(repoRoot, 'uncommitted.txt'), 'wip\n', 'utf8');
    const wtDirty = resolveWorktreePath(homeDir, 'app', 'wo_dirty_base');
    await ensureWorktree(repoRoot, wtDirty, sanitizeWorktreeBranch('wo_dirty_base'), defaultExecCmd, silentLogger);
    expect(await readGitHead(repoRoot, defaultExecCmd)).not.toBe(remoteHead);
    expect(readFileSync(path.join(repoRoot, 'uncommitted.txt'), 'utf8')).toBe('wip\n');

    // Case 2: repoRoot is clean -> fast-forwards local main before branching so worktree starts fresh
    rmSync(path.join(repoRoot, 'uncommitted.txt'));
    const wtFresh = resolveWorktreePath(homeDir, 'app', 'wo_fresh_base');
    await ensureWorktree(repoRoot, wtFresh, sanitizeWorktreeBranch('wo_fresh_base'), defaultExecCmd, silentLogger);
    expect(await readGitHead(repoRoot, defaultExecCmd)).toBe(remoteHead);
    expect(await readGitHead(wtFresh, defaultExecCmd)).toBe(remoteHead);
    expect(existsSync(path.join(wtFresh, 'peer.ts'))).toBe(true);
  });
});

describe('Token-optimal auto merge-conflict resolution and ship retry', () => {
  test('auto-resolves real merge_conflict in single lightweight pass, accumulates cost, and ships cleanly', async () => {
    const root = mkTmpDir('auto-conflict-ok-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_mc_ok', appId: 'demo-hub', title: '拖拽分栏', status: 'in_progress', track: 'B',
        primaryThreadId: 'fb_mc_ok', threadIds: ['fb_mc_ok'], triageRoute: 'auto_acp',
      });
      const branch = sanitizeWorktreeBranch(wo.id);
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, branch, defaultExecCmd);
      const baseMainHead = await readGitHead(repoRoot, defaultExecCmd);

      // Worker edits shared.ts on branch
      writeFileSync(path.join(wt, 'shared.ts'), 'export const a = 100;\nexport const b = 2;\n', 'utf8');
      await defaultExecCmd('git', ['add', 'shared.ts'], { cwd: wt });
      await defaultExecCmd('git', ['commit', '-m', 'feat: worker change'], { cwd: wt });

      // Concurrent commit on main touches same line -> guaranteed merge_conflict
      writeFileSync(path.join(repoRoot, 'shared.ts'), 'export const a = 200;\nexport const b = 2;\n', 'utf8');
      await defaultExecCmd('git', ['add', 'shared.ts'], { cwd: repoRoot });
      await defaultExecCmd('git', ['commit', '-m', 'feat: main concurrent change'], { cwd: repoRoot });

      const resolvedThreads: string[] = [];
      const inbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async (id, input) => { resolvedThreads.push(`${id}:${input.status}`); return true; },
      };

      const phases: string[] = [];
      let promptCalls = 0;
      let capturedPrompt = '';

      const res = await finalizeWorkerRun({
        wo, repoRoot, homeDir, worktreePath: wt, branchName: branch, baseMainHead,
        acpSessionId: 'acp_1', activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
        modelText: 'Fixed split handle.\nUSER_SUMMARY: 排档页新增可拖拽调节宽度的分割条。',
        costCny: 2.5, allowAutoShip: true, shipCommand: 'echo deployed-ok', canAutoShipNow: true,
        primaryThreadId: 'fb_mc_ok', store, inbox, execCmd: defaultExecCmd, logger: silentLogger,
        onPhaseChange: (phase) => { phases.push(phase); },
        resolveConflict: async (input) => {
          promptCalls += 1;
          capturedPrompt = input.promptText;
          expect(input.conflictFiles).toEqual(['shared.ts']);
          const raw = readFileSync(path.join(input.worktreePath, 'shared.ts'), 'utf8');
          expect(raw).toContain('<<<<<<<');
          writeFileSync(path.join(input.worktreePath, 'shared.ts'), 'export const a = 300;\nexport const b = 2;\n', 'utf8');
          await defaultExecCmd('git', ['add', 'shared.ts'], { cwd: input.worktreePath });
          await defaultExecCmd('git', ['commit', '--no-edit'], { cwd: input.worktreePath });
          return { text: 'Resolved shared.ts cleanly.', costCny: 0.45 };
        },
      });

      expect(promptCalls).toBe(1);
      expect(capturedPrompt).toContain('[Shipbox Same-Session Merge-Conflict Resolution]');
      expect(phases).toContain('resolving_conflict');
      expect(res.outcome).toBe('completed');
      expect(res.workOrder.status).toBe('shipped');
      expect(res.workOrder.workerError).toBeNull();
      expect(res.workOrder.workerCostCny).toBe(2.95);
      expect(res.costCny).toBe(2.95);
      expect(readFileSync(path.join(repoRoot, 'shared.ts'), 'utf8')).toContain('a = 300');
      expect(existsSync(wt)).toBe(false);
      expect(resolvedThreads).toEqual(['fb_mc_ok:resolved']);
    } finally {
      store.close();
    }
  });

  test('skips conflict resolution without invoking LLM when worktree has uncommitted edits', async () => {
    const root = mkTmpDir('auto-conflict-dirty-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const branch = sanitizeWorktreeBranch('wo_dirty_wt');
    const wt = resolveWorktreePath(homeDir, 'app', 'wo_dirty_wt');
    await ensureWorktree(repoRoot, wt, branch, defaultExecCmd);

    writeFileSync(path.join(wt, 'shared.ts'), 'export const a = 11;\n', 'utf8');

    let called = false;
    const res = await runWorktreeConflictResolution({
      workOrder: { id: 'wo_dirty_wt', appId: 'app', title: 'Dirty worktree' },
      worktreePath: wt, branchName: branch, mainBranch: 'main',
      initialConflictFiles: ['shared.ts'],
      execCmd: defaultExecCmd,
      runPrompt: async () => { called = true; return { text: 'should not run', costCny: 1 }; },
    });

    expect(called).toBe(false);
    expect(res.ok).toBe(false);
    expect(res.method).toBe('skipped');
    expect(res.costCny).toBe(0);
  });

  test('aborts MERGE_HEAD cleanly and persists workerError when conflict resolver returns CONFLICT_UNRESOLVED', async () => {
    const root = mkTmpDir('auto-conflict-fail-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_mc_fail', appId: 'demo-hub', title: 'Ambiguous conflict', status: 'in_progress', track: 'B',
        primaryThreadId: 'fb_mc_fail', threadIds: ['fb_mc_fail'], triageRoute: 'auto_acp',
      });
      const branch = sanitizeWorktreeBranch(wo.id);
      const wt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      await ensureWorktree(repoRoot, wt, branch, defaultExecCmd);
      const baseMainHead = await readGitHead(repoRoot, defaultExecCmd);

      writeFileSync(path.join(wt, 'shared.ts'), 'export const a = 111;\n', 'utf8');
      await defaultExecCmd('git', ['add', '.'], { cwd: wt });
      await defaultExecCmd('git', ['commit', '-m', 'branch edit'], { cwd: wt });

      writeFileSync(path.join(repoRoot, 'shared.ts'), 'export const a = 222;\n', 'utf8');
      await defaultExecCmd('git', ['add', '.'], { cwd: repoRoot });
      await defaultExecCmd('git', ['commit', '-m', 'main edit'], { cwd: repoRoot });

      let attempts = 0;
      const incidents: Array<{ readonly kind: string; readonly shipCode?: string | null; readonly error: string }> = [];
      const res = await finalizeWorkerRun({
        wo, repoRoot, homeDir, worktreePath: wt, branchName: branch, baseMainHead,
        acpSessionId: 'acp_2', activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
        modelText: 'Done.\nUSER_SUMMARY: 调整逻辑。',
        costCny: 1.0, allowAutoShip: true, shipCommand: 'echo ok', canAutoShipNow: true,
        primaryThreadId: 'fb_mc_fail', store, inbox: null, execCmd: defaultExecCmd, logger: silentLogger,
        onIncident: inc => { incidents.push({ kind: inc.kind, shipCode: inc.shipCode, error: inc.error }); },
        resolveConflict: async () => {
          attempts += 1;
          return { text: 'CONFLICT_UNRESOLVED: 需要人工确认业务口径', costCny: 0.2 };
        },
      });

      expect(attempts).toBe(1);
      expect(res.workOrder.status).toBe('ready_review');
      expect(res.workOrder.workerError).toContain('文件冲突');
      expect(res.workOrder.workerError).toContain('shared.ts');
      expect(res.workOrder.workerError).toContain('需要人工确认业务口径');
      expect(res.workOrder.workerCostCny).toBe(1.2);
      expect(incidents).toHaveLength(1);
      expect(incidents[0]).toMatchObject({ kind: 'auto_ship_failed', shipCode: 'merge_conflict' });
      expect(incidents[0]?.error).toContain('需要人工确认业务口径');
      // MERGE_HEAD must be cleanly aborted
      const mh = await defaultExecCmd('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: wt });
      expect(mh.exitCode).not.toBe(0);
    } finally {
      store.close();
    }
  });

  test('buildConflictResolvePrompt includes verify command and release-note collision rule when applicable', () => {
    const prompt = buildConflictResolvePrompt({
      workOrder: { id: 'wo_1', appId: 'demo-hub', title: 'Test' },
      branchName: 'shipbox/wo_1', mainBranch: 'main',
      conflictFiles: ['a.ts', 'release-notes/2026-12-10-update-0313.json'], verifyCmd: 'bun run check:strict',
    });
    expect(prompt).toContain('- a.ts');
    expect(prompt).toContain('git checkout --theirs');
    expect(prompt).toContain('bun run check:strict');
    expect(prompt).toContain('CONFLICT_UNRESOLVED');
  });
});

describe('Zero-token auto-close for pure-investigation (NO_CODE_CHANGE) work orders', () => {
  test('extractNoCodeResolution enforces explicit NO_CODE_CHANGE marker and ignores fenced blocks', () => {
    expect(extractNoCodeResolution('USER_SUMMARY: 已修复按钮问题。')).toBeNull();
    expect(extractNoCodeResolution('```\nNO_CODE_CHANGE: true\nUSER_SUMMARY: 仅测试代码块\n```')).toBeNull();
    expect(extractNoCodeResolution('NO_CODE_CHANGE: true\nUSER_SUMMARY: <placeholder>')).toBeNull();
    expect(
      extractNoCodeResolution('核查完源库无问题。\nNO_CODE_CHANGE: true\nUSER_SUMMARY: 零加选空单按规则隐藏报彩按钮，补录收款同步后会自动显示。'),
    ).toBe('零加选空单按规则隐藏报彩按钮，补录收款同步后会自动显示。');
  });

  test('auto-replies and marks shipped on 0-commit clean run with NO_CODE_CHANGE + USER_SUMMARY, while keeping ready_review without marker', async () => {
    const root = mkTmpDir('nocode-close-');
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    await initGitRepo(repoRoot);
    const store = new DaemonStore(':memory:');
    try {
      const replies: Array<{ id: string; body: string; status?: string }> = [];
      const statusUpdates: Array<{ id: string; status?: string; note?: string | null }> = [];
      const inbox: InboxAdminClient = {
        getFeedback: async () => null, downloadAssetBytes: async () => null, downloadScreenshotBytes: async () => null,
        replyFeedback: async (id, input) => { replies.push({ id, body: input.body, status: input.status }); return true; },
        updateFeedbackStatus: async (id, input) => { statusUpdates.push({ id, status: input.status, note: input.resolutionNote }); return true; },
      };

      // Case 1: explicit NO_CODE_CHANGE + USER_SUMMARY -> auto reply & shipped
      const wo1 = store.upsertWorkOrder({
        id: 'wo_nc_1', appId: 'demo-hub', title: '报彩排查', status: 'in_progress', track: 'A',
        primaryThreadId: 'fb_nc_1', threadIds: ['fb_nc_1', 'fb_nc_1_dup'], triageRoute: 'auto_acp',
      });
      const br1 = sanitizeWorktreeBranch(wo1.id);
      const wt1 = resolveWorktreePath(homeDir, wo1.appId, wo1.id);
      await ensureWorktree(repoRoot, wt1, br1, defaultExecCmd);
      const baseHead = await readGitHead(repoRoot, defaultExecCmd);

      const res1 = await finalizeWorkerRun({
        wo: wo1, repoRoot, homeDir, worktreePath: wt1, branchName: br1, baseMainHead: baseHead,
        acpSessionId: 'acp_nc1', activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
        modelText: 'Checked DB.\nNO_CODE_CHANGE: true\nUSER_SUMMARY: 该单当前二销为 ¥0，零加选空单按规则不显示报彩按钮。',
        costCny: 0.8, allowAutoShip: true, shipCommand: 'echo should-not-deploy', canAutoShipNow: true,
        primaryThreadId: 'fb_nc_1', store, inbox, execCmd: defaultExecCmd, logger: silentLogger,
      });

      expect(res1.workOrder.status).toBe('shipped');
      expect(res1.workOrder.worktreePath).toBeNull();
      expect(res1.workOrder.workerSummary).toContain('[无需改代码 · 已自动回复排查结论并结单]');
      expect(replies).toEqual([{ id: 'fb_nc_1', body: '该单当前二销为 ¥0，零加选空单按规则不显示报彩按钮。', status: 'resolved' }]);
      expect(statusUpdates).toEqual([{ id: 'fb_nc_1_dup', status: 'resolved', note: '该单当前二销为 ¥0，零加选空单按规则不显示报彩按钮。' }]);

      // Case 2: 0 commits WITHOUT NO_CODE_CHANGE -> must NOT auto-close (prevents hallucinated-fix false ship)
      const wo2 = store.upsertWorkOrder({
        id: 'wo_nc_2', appId: 'demo-hub', title: 'Forgot to commit', status: 'in_progress', track: 'A',
        primaryThreadId: 'fb_nc_2', threadIds: ['fb_nc_2'], triageRoute: 'auto_acp',
      });
      const br2 = sanitizeWorktreeBranch(wo2.id);
      const wt2 = resolveWorktreePath(homeDir, wo2.appId, wo2.id);
      await ensureWorktree(repoRoot, wt2, br2, defaultExecCmd);

      const res2 = await finalizeWorkerRun({
        wo: wo2, repoRoot, homeDir, worktreePath: wt2, branchName: br2, baseMainHead: baseHead,
        acpSessionId: 'acp_nc2', activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
        modelText: 'I fixed it.\nUSER_SUMMARY: 已修复该问题。',
        costCny: 0.5, allowAutoShip: true, shipCommand: 'echo ok', canAutoShipNow: true,
        primaryThreadId: 'fb_nc_2', store, inbox, execCmd: defaultExecCmd, logger: silentLogger,
      });

      expect(res2.workOrder.status).toBe('ready_review');
      expect(replies).toHaveLength(1);

      // Case 3: Concurrent commit advances main while 0-commit worker runs NO_CODE_CHANGE -> still auto-closes cleanly
      const wo3 = store.upsertWorkOrder({
        id: 'wo_nc_3', appId: 'demo-hub', title: '前期新单核对', status: 'in_progress', track: 'A',
        primaryThreadId: 'fb_nc_3', threadIds: ['fb_nc_3'], triageRoute: 'auto_acp',
      });
      const br3 = sanitizeWorktreeBranch(wo3.id);
      const wt3 = resolveWorktreePath(homeDir, wo3.appId, wo3.id);
      await ensureWorktree(repoRoot, wt3, br3, defaultExecCmd);
      const baseHead3 = await readGitHead(repoRoot, defaultExecCmd);

      // Simulate another concurrent worker shipping a commit to main before this worker finishes
      writeFileSync(path.join(repoRoot, 'concurrent.txt'), 'shipped by sibling worker\n', 'utf8');
      await defaultExecCmd('git', ['add', 'concurrent.txt'], { cwd: repoRoot });
      await defaultExecCmd('git', ['commit', '-m', 'sibling merge on main'], { cwd: repoRoot });

      const res3 = await finalizeWorkerRun({
        wo: wo3, repoRoot, homeDir, worktreePath: wt3, branchName: br3, baseMainHead: baseHead3,
        acpSessionId: 'acp_nc3', activeAccountSlot: 1, activeModel: 'gemini-2.5-pro',
        modelText: '核对完成，口径一致。\nNO_CODE_CHANGE: true\nUSER_SUMMARY: 口径一致，本月累计包含今日新单。',
        costCny: 0.6, allowAutoShip: true, shipCommand: 'echo should-not-deploy', canAutoShipNow: true,
        primaryThreadId: 'fb_nc_3', store, inbox, execCmd: defaultExecCmd, logger: silentLogger,
      });

      expect(res3.workOrder.status).toBe('shipped');
      expect(res3.workOrder.worktreePath).toBeNull();
      expect(res3.workOrder.workerSummary).toContain('[无需改代码 · 已自动回复排查结论并结单]');
      expect(replies).toHaveLength(2);
      expect(replies[1]).toEqual({ id: 'fb_nc_3', body: '口径一致，本月累计包含今日新单。', status: 'resolved' });
      expect(existsSync(wt3)).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe('Bar Inbox ready_review state clarity', () => {
  test('distinguishes merge_conflict, deploy_failed, no-code review, and clean ready-to-ship states', () => {
    const conflictWo = {
      status: 'ready_review',
      worktreePath: '/tmp/wt',
      workerError: '合入 main 存在文件冲突（a.ts），已自动中止合并',
      workerSummary: '[待人工合入：合入 main 存在文件冲突]',
    };
    expect(hasMergeConflictBlocker(conflictWo)).toBe(true);
    expect(describeState(conflictWo)).toEqual({ label: '合入冲突 · 自动已暂停（需人工）', short: '合并冲突', dot: 'warning' });
    expect(formatWorkerError(conflictWo.workerError)?.short).toBe('合并冲突');

    const deployFailWo = {
      status: 'ready_review',
      worktreePath: '/tmp/wt',
      workerError: '部署命令 `bun run sync` 执行失败 (exit 1)',
    };
    expect(describeState(deployFailWo)).toEqual({ label: '部署失败 · 自动已暂停（需人工）', short: '部署失败', dot: 'danger' });

    const noCodeWo = { status: 'ready_review', worktreePath: null, workerError: null, workerSummary: '纯排查结论' };
    expect(describeState(noCodeWo)).toEqual({ label: '无代码改动 · 待回复结单', short: '待回复', dot: 'accent' });

    const cleanShipWo = { status: 'ready_review', worktreePath: '/tmp/wt', workerError: null, workerSummary: '已修复并验证' };
    expect(describeState(cleanShipWo)).toEqual({ label: '已修好待上线', short: '待上线', dot: 'success' });
  });
});

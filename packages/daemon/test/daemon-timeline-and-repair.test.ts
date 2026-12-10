import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isFixableDeployGateFailure } from '../src/deploy-repair';
import { createDaemonHttpApp } from '../src/http-api';
import { defaultExecCmd } from '../src/rex-live';
import { DaemonStore } from '../src/store';
import { finalizeWorkerRun } from '../src/worker-prompt';
import { readWorkOrderActivityTimeline } from '../src/worker-timeline';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('read-only activity timeline & same-worker deploy-gate self-repair', () => {
  test('reads steps, milestones, child subagents, and live worktree dirty files via /api/work-orders/:id/activity', async () => {
    const homeDir = harness.makeTempDir('tl-home');
    const slotHome = path.join(homeDir, '.agy-11');
    const mainId = '11111111-2222-3333-4444-555555555555';
    const childId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const mainTp = path.join(slotHome, '.gemini', 'antigravity-cli', 'brain', mainId, '.system_generated', 'logs', 'transcript.jsonl');
    const childTp = path.join(slotHome, '.gemini', 'antigravity-cli', 'brain', childId, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(path.dirname(mainTp), { recursive: true });
    mkdirSync(path.dirname(childTp), { recursive: true });

    const now = Date.now();
    const t0 = new Date(now - 60_000).toISOString();
    const t1 = new Date(now - 20_000).toISOString();
    const t2 = new Date(now - 5_000).toISOString();
    writeFileSync(mainTp, [
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: t0,
        content: '开始排查潮州店摄影师过滤逻辑。',
        tool_calls: [{ name: 'update_steps', args: { steps: [{ title: '排查过滤逻辑', status: 'done' }, { title: '编写迁移测试', status: 'in_progress' }] } }],
      }),
      JSON.stringify({
        step_index: 2, type: 'GENERIC', status: 'DONE', created_at: t1,
        content: `spawned file://${slotHome}/.gemini/antigravity-cli/brain/${childId}/.system_generated/logs/transcript.jsonl`,
      }),
      JSON.stringify({
        step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: t1,
        content: '已定位根因：rank_enabled 为 false，等待子代理跑临时 PG 测试。',
      }),
    ].join('\n') + '\n', 'utf8');

    writeFileSync(childTp, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: t1, content: 'run pg test' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: t2, content: '正在运行 PG 红绿测试', tool_calls: [{ name: 'run_command' }] }),
    ].join('\n') + '\n', 'utf8');

    const wtDir = path.join(homeDir, 'wt');
    mkdirSync(wtDir, { recursive: true });
    git(wtDir, 'init', '-b', 'main');
    git(wtDir, 'config', 'user.email', 't@example.com');
    git(wtDir, 'config', 'user.name', 'T');
    writeFileSync(path.join(wtDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
    git(wtDir, 'add', '.');
    git(wtDir, 'commit', '-m', 'init');
    writeFileSync(path.join(wtDir, 'b.ts'), 'export const b = 2;\n', 'utf8');

    const tl = await readWorkOrderActivityTimeline({
      homeDir,
      nowFn: () => now,
      workOrder: { id: 'wo_tl', acpSessionId: mainId, accountSlot: 11, worktreePath: wtDir },
    });
    expect(tl.found).toBe(true);
    expect(tl.steps).toEqual([
      { title: '排查过滤逻辑', status: 'done' },
      { title: '编写迁移测试', status: 'in_progress' },
    ]);
    expect(tl.milestones).toHaveLength(2);
    expect(tl.milestones[1]?.summary).toContain('rank_enabled');
    expect(tl.subagents).toHaveLength(1);
    expect(tl.subagents[0]).toMatchObject({ shortId: 'aaaaaaaa', active: true, turns: 1 });
    expect(tl.changedFiles).toEqual(['?? b.ts']);
    expect(tl.stats).toMatchObject({ turns: 2, subagentCount: 1, activeSubagentCount: 1 });

    const store = new DaemonStore(':memory:');
    store.upsertWorkOrder({ id: 'wo_tl', appId: 'demo-hub', title: 'Test', status: 'in_progress', track: 'A', acpSessionId: mainId, accountSlot: 11, worktreePath: wtDir });
    const app = createDaemonHttpApp({
      store, port: 4195, homeDir,
      getRuntimeState: () => ({ sseConnected: true, startedAtMs: now, lastEventAt: null }),
      loadConfig: () => ({}), saveConfig: () => {},
      onTriageWorkOrder: async () => { throw new Error('unused'); },
      onRunAcpWorker: async () => { throw new Error('unused'); },
      onAttachRex: async () => { throw new Error('unused'); },
    });
    const resp = await app.request('/api/work-orders/wo_tl/activity');
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ ok: true, found: true, stats: { turns: 2, subagentCount: 1 } });
    store.close();
  });

  test('isFixableDeployGateFailure covers both rolled-back and already-pushed fixable gates; finalizeWorkerRun syncs latest main and retries ship after hot-session repair', async () => {
    expect(isFixableDeployGateFailure({ code: 'deploy_failed', merged: false, message: '部署门禁拦截', outputTail: 'FAIL: Changed watched files without a release note' })).toBe(true);
    expect(isFixableDeployGateFailure({ code: 'deploy_failed', merged: false, message: 'exit 1', outputTail: 'error TS2339: Property foo does not exist' })).toBe(true);
    expect(isFixableDeployGateFailure({ code: 'deploy_failed', merged: true, message: 'already pushed', outputTail: 'without a release note' })).toBe(true);
    expect(isFixableDeployGateFailure({ code: 'deploy_failed', merged: true, message: 'already pushed', outputTail: '失败! - 失败: 1\nerror: script "check" exited with code 1' })).toBe(true);
    expect(isFixableDeployGateFailure({ code: 'deploy_failed', merged: false, message: 'dirty', outputTail: 'ERROR: Working tree is dirty.' })).toBe(false);
    expect(isFixableDeployGateFailure({ code: 'deploy_failed', merged: false, message: 'rejected', outputTail: 'non-fast-forward' })).toBe(false);
    expect(isFixableDeployGateFailure({ code: 'deploy_failed', merged: true, message: 'ssh', outputTail: 'ssh: connect to host x: Operation timed out' })).toBe(false);
    expect(isFixableDeployGateFailure({
      code: 'deploy_failed',
      merged: true,
      message: '部署命令 `bun run sync` 执行失败 (exit 1)（合并提交 93f2396 已推送至 origin/main，未回滚本地 main；修复后可直接重试部署）',
      outputTail: [
        'PASS: Release note updated (release-notes/2026-12-10-update-1107-73055a.json).',
        '$ ([ "${SKIP_RELEASE_NOTE:-0}" = 1 ] || shipbox release check) && git push origin main && ./scripts/deploy-cloud.sh',
        'To github.com:example/demo-hub.git',
        '   1c667549..93f2396b  main -> main',
        '[0/4] ERROR: Another deploy-cloud.sh is already running (lock: /tmp/demo-sync.lock, pid: 69068).',
        'error: script "sync" exited with code 1',
      ].join('\n'),
    })).toBe(false);
    expect(isFixableDeployGateFailure({
      code: 'deploy_failed',
      merged: true,
      message: '部署命令 `bun run sync` 执行失败 (exit 1)',
      outputTail: [
        '-0}" = 1 ] || shipbox release check) && git push origin main && ./scripts/deploy-cloud.sh',
        'PASS: Release note updated (release-notes/2026-12-10-update-1107-73055a.json).',
        '[0/4] Checking release-notes gate (presence & schema)...',
        '[2/4] ERROR: remote disk quota exceeded',
        'error: script "sync" exited with code 1',
      ].join('\n'),
    })).toBe(false);
    expect(isFixableDeployGateFailure({
      code: 'deploy_failed',
      merged: true,
      message: '部署命令 `bun run sync` 执行失败 (exit 1)',
      outputTail: '[0/4] ERROR: HEAD (93f2396b) does not contain origin/main (120d8857); refusing to overwrite newer remote commits.',
    })).toBe(false);

    const homeDir = harness.makeTempDir('repair-home');
    const repoRoot = path.join(homeDir, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    git(repoRoot, 'init', '-b', 'main');
    git(repoRoot, 'config', 'user.email', 't@example.com');
    git(repoRoot, 'config', 'user.name', 'T');
    writeFileSync(path.join(repoRoot, 'index.ts'), 'export const x = 1;\n', 'utf8');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-m', 'init');
    const baseMainHead = git(repoRoot, 'rev-parse', 'HEAD');

    const woId = 'wo_rep_1';
    const branchName = sanitizeWorktreeBranch(woId);
    const wtPath = resolveWorktreePath(homeDir, 'app', woId);
    mkdirSync(path.dirname(wtPath), { recursive: true });
    git(repoRoot, 'worktree', 'add', '-b', branchName, wtPath, 'main');
    writeFileSync(path.join(wtPath, 'feature.ts'), 'export const f = 1;\n', 'utf8');
    git(wtPath, 'add', 'feature.ts');
    git(wtPath, 'commit', '-m', 'feat: missing release note');

    // Concurrent commit lands on main while worker ran; repair must sync it into worktree
    writeFileSync(path.join(repoRoot, 'main-contract.txt'), 'v2\n', 'utf8');
    git(repoRoot, 'add', 'main-contract.txt');
    git(repoRoot, 'commit', '-m', 'feat: concurrent main contract');

    const store = new DaemonStore(':memory:');
    const wo = store.upsertWorkOrder({ id: woId, appId: 'app', title: 'Repair test', status: 'in_progress', track: 'A', worktreePath: wtPath });
    let repairCalls = 0;
    let sawConcurrentMainFile = false;
    const res = await finalizeWorkerRun({
      wo, repoRoot, homeDir, worktreePath: wtPath, branchName, baseMainHead,
      acpSessionId: 'sess-hot-1', activeAccountSlot: 11, activeModel: 'gemini-2.5-pro',
      modelText: 'USER_SUMMARY: Added feature.', costCny: 2.0,
      allowAutoShip: true, canAutoShipNow: true,
      shipCommand: 'test -f release-note.txt || { echo "FAIL: without a release note"; exit 1; }',
      primaryThreadId: 'fb_rep_1', store, inbox: null, execCmd: defaultExecCmd,
      repairDeployGate: async input => {
        repairCalls += 1;
        expect(input.promptText).toContain('without a release note');
        expect(input.promptText).toContain('已先将最新主干');
        sawConcurrentMainFile = Bun.file(path.join(wtPath, 'main-contract.txt')).size > 0;
        writeFileSync(path.join(wtPath, 'release-note.txt'), 'ok\n', 'utf8');
        git(wtPath, 'add', 'release-note.txt');
        git(wtPath, 'commit', '-m', 'chore(release): add release note');
        return { text: 'Added missing release note.', costCny: 0.45 };
      },
    });
    expect(repairCalls).toBe(1);
    expect(sawConcurrentMainFile).toBe(true);
    expect(res.workOrder.status).toBe('shipped');
    expect(res.workOrder.workerCostCny).toBe(2.45);
    expect(res.workOrder.workerSummary).toContain('已由原会话自动修复 1 轮并重试部署');
    store.close();
  });

  test('finalizeWorkerRun repairs already-pushed deploy failure by syncing pushed merge into worktree and pushing follow-up fix', async () => {
    const homeDir = harness.makeTempDir('repair-pushed-home');
    const originDir = path.join(homeDir, 'origin.git');
    const repoRoot = path.join(homeDir, 'repo');
    mkdirSync(originDir, { recursive: true });
    mkdirSync(repoRoot, { recursive: true });
    git(originDir, 'init', '--bare', '-b', 'main');
    git(repoRoot, 'init', '-b', 'main');
    git(repoRoot, 'config', 'user.email', 't@example.com');
    git(repoRoot, 'config', 'user.name', 'T');
    writeFileSync(path.join(repoRoot, 'index.ts'), 'export const x = 1;\n', 'utf8');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-m', 'init');
    git(repoRoot, 'remote', 'add', 'origin', originDir);
    git(repoRoot, 'push', '-u', 'origin', 'main');
    const baseMainHead = git(repoRoot, 'rev-parse', 'HEAD');

    const woId = 'wo_rep_pushed';
    const branchName = sanitizeWorktreeBranch(woId);
    const wtPath = resolveWorktreePath(homeDir, 'app', woId);
    mkdirSync(path.dirname(wtPath), { recursive: true });
    git(repoRoot, 'worktree', 'add', '-b', branchName, wtPath, 'main');
    writeFileSync(path.join(wtPath, 'feature.ts'), 'export const f = 1;\n', 'utf8');
    git(wtPath, 'add', 'feature.ts');
    git(wtPath, 'commit', '-m', 'feat: feature');

    // Concurrent commit on main that requires fix-marker.txt after merge
    writeFileSync(path.join(repoRoot, 'concurrent.ts'), 'export const c = 1;\n', 'utf8');
    git(repoRoot, 'add', 'concurrent.ts');
    git(repoRoot, 'commit', '-m', 'feat: concurrent');
    git(repoRoot, 'push', 'origin', 'main');

    const store = new DaemonStore(':memory:');
    const wo = store.upsertWorkOrder({ id: woId, appId: 'app', title: 'Pushed repair test', status: 'in_progress', track: 'B', worktreePath: wtPath });
    let repairCalls = 0;
    const res = await finalizeWorkerRun({
      wo, repoRoot, homeDir, worktreePath: wtPath, branchName, baseMainHead,
      acpSessionId: 'sess-pushed-1', activeAccountSlot: 1, activeModel: 'gemini-3.1-pro',
      modelText: 'USER_SUMMARY: Fixed feature.', costCny: 3.0,
      allowAutoShip: true, canAutoShipNow: true,
      shipCommand: 'git push origin main && (test -f fix-marker.txt || { echo "error TS2339: missing fix-marker"; exit 1; })',
      primaryThreadId: 'fb_rep_pushed', store, inbox: null, execCmd: defaultExecCmd,
      repairDeployGate: async input => {
        repairCalls += 1;
        expect(input.promptText).toContain('合并提交已推送至远端主干');
        expect(Bun.file(path.join(wtPath, 'concurrent.ts')).size).toBeGreaterThan(0);
        writeFileSync(path.join(wtPath, 'fix-marker.txt'), 'fixed\n', 'utf8');
        git(wtPath, 'add', 'fix-marker.txt');
        git(wtPath, 'commit', '-m', 'fix: satisfy post-merge check');
        return { text: 'Committed follow-up fix.', costCny: 0.5 };
      },
    });
    expect(repairCalls).toBe(1);
    expect(res.workOrder.status).toBe('shipped');
    expect(res.workOrder.workerCostCny).toBe(3.5);
    expect(Bun.file(path.join(repoRoot, 'fix-marker.txt')).size).toBeGreaterThan(0);
    store.close();
  });

  test('isolated deploy repair syncs origin/main instead of diverged local main and finishes shipping cleanly', async () => {
    const homeDir = harness.makeTempDir('repair-iso-diverged-home');
    const originDir = path.join(homeDir, 'origin.git');
    const repoRoot = path.join(homeDir, 'repo');
    const checkDir = path.join(homeDir, 'check');
    mkdirSync(originDir, { recursive: true });
    mkdirSync(repoRoot, { recursive: true });
    git(originDir, 'init', '--bare', '-b', 'main');
    git(repoRoot, 'init', '-b', 'main');
    git(repoRoot, 'config', 'user.email', 't@example.com');
    git(repoRoot, 'config', 'user.name', 'T');
    writeFileSync(path.join(repoRoot, 'shared.ts'), 'export const v = 0;\n', 'utf8');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-m', 'init');
    git(repoRoot, 'remote', 'add', 'origin', originDir);
    git(repoRoot, 'push', '-u', 'origin', 'main');
    const baseMainHead = git(repoRoot, 'rev-parse', 'HEAD');

    const woId = 'wo_iso_diverged';
    const branchName = sanitizeWorktreeBranch(woId);
    const wtPath = resolveWorktreePath(homeDir, 'app', woId);
    mkdirSync(path.dirname(wtPath), { recursive: true });
    git(repoRoot, 'worktree', 'add', '-b', branchName, wtPath, 'main');
    writeFileSync(path.join(wtPath, 'shared.ts'), 'export const v = 1;\n', 'utf8');
    git(wtPath, 'add', 'shared.ts');
    git(wtPath, 'commit', '-m', 'feat: worker edit');

    // Main tree is dirty at first ship attempt -> forces isolated worktree push to origin/main
    writeFileSync(path.join(repoRoot, 'shared.ts'), 'export const v = 999;\n', 'utf8');
    writeFileSync(path.join(repoRoot, 'local-unpushed.ts'), 'export const localOnly = true;\n', 'utf8');

    const store = new DaemonStore(':memory:');
    const wo = store.upsertWorkOrder({ id: woId, appId: 'app', title: 'Isolated diverged repair', status: 'in_progress', track: 'A', worktreePath: wtPath });
    let repairCalls = 0;
    let localHeadBeforeRetry = '';
    const res = await finalizeWorkerRun({
      wo, repoRoot, homeDir, worktreePath: wtPath, branchName, baseMainHead,
      acpSessionId: 'sess-iso-1', activeAccountSlot: 1, activeModel: 'gemini-4-neon-medium',
      modelText: 'USER_SUMMARY: Fixed shared logic.', costCny: 1.5,
      allowAutoShip: true, canAutoShipNow: true,
      shipCommand: 'git push origin main && (test -f repair-ok.txt || { echo "FAIL: missing release note"; exit 1; })',
      primaryThreadId: 'fb_iso_div', store, inbox: null, execCmd: defaultExecCmd,
      repairDeployGate: async input => {
        repairCalls += 1;
        // Another session commits its diverged edits onto local main before retry, making repoRoot clean & conflicted with origin/main
        git(repoRoot, 'add', '.');
        git(repoRoot, 'commit', '-m', 'chore: sibling unpushed local commit');
        localHeadBeforeRetry = git(repoRoot, 'rev-parse', 'HEAD');
        expect(input.promptText).toContain('origin/main');
        // Must NOT have pulled unpushed local-only commit into worktree
        expect(Bun.file(path.join(wtPath, 'local-unpushed.ts')).size).toBe(0);
        writeFileSync(path.join(wtPath, 'repair-ok.txt'), 'ok\n', 'utf8');
        git(wtPath, 'add', 'repair-ok.txt');
        git(wtPath, 'commit', '-m', 'chore: add repair marker');
        return { text: 'Added repair marker.', costCny: 0.4 };
      },
    });
    expect(repairCalls).toBe(1);
    expect(res.workOrder.status).toBe('shipped');
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(localHeadBeforeRetry);
    git(homeDir, 'clone', originDir, checkDir);
    expect(Bun.file(path.join(checkDir, 'repair-ok.txt')).size).toBeGreaterThan(0);
    expect(Bun.file(path.join(checkDir, 'local-unpushed.ts')).size).toBe(0);
    store.close();
  });
});

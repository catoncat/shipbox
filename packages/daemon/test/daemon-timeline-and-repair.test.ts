import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { detectFastVerifyCommand, repairTimeouts, runWorktreeConflictResolution } from '../src/conflict-resolve';
import { preflightReleaseNote } from '../src/deploy-repair';
import { defaultExecCmd } from '../src/exec';
import {
  extractGateFailurePaths, findDisallowedRepairInfraPaths, isProtectedInfraPath, isUnrelatedGateFailure,
} from '../src/repair-scope';
import { createDaemonHttpApp } from '../src/http-api';
import { DaemonStore } from '../src/store';
import { readWorkOrderActivityTimeline } from '../src/worker-timeline';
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
        content: '开始排查示例组成员过滤逻辑。',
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

  test('preflightReleaseNote asks for a note only in repos that already gate on release notes', async () => {
    const gate = (check: Record<string, unknown>, noteCount = 3) => async (_cmd: string, args: readonly string[]) =>
      ({ exitCode: check.ok ? 0 : 1, stdout: JSON.stringify(args[1] === 'list' ? { count: noteCount, notes: [] } : check), stderr: '' });
    const missing = { ok: false, changedWatchedFiles: ['web/src/a.tsx'], changedReleaseNotes: [], reason: 'Changed 1 watched file(s) without a release note' };
    const repair = await preflightReleaseNote('/wt', gate(missing));
    expect(repair).toMatchObject({ merged: false, mainBranch: null });
    expect(repair!.outputTail).toContain('web/src/a.tsx');
    // No notes at all: the repo does not use release notes, so the missing-note verdict is a false positive.
    expect(await preflightReleaseNote('/wt', gate(missing, 0))).toBeNull();
    // A note exists but fails other checks: leave it to the deploy gate.
    expect(await preflightReleaseNote('/wt', gate({ ...missing, changedReleaseNotes: ['release-notes/x.json'] }))).toBeNull();
    expect(await preflightReleaseNote('/wt', gate({ ok: true }))).toBeNull();
    expect(await preflightReleaseNote('/wt', async () => { throw new Error('shipbox: command not found'); })).toBeNull();
  });

  test('repair-scope classifies protected infra paths and extracts concrete gate failure paths conservatively', () => {
    expect(isProtectedInfraPath('scripts/publish-nas-release.ts')).toBe(true);
    expect(isProtectedInfraPath('.github/workflows/ci.yml')).toBe(true);
    expect(isProtectedInfraPath('web/verify-kit.mjs')).toBe(true);
    expect(isProtectedInfraPath('packages/web/package.json')).toBe(true);
    expect(isProtectedInfraPath('tsconfig.base.json')).toBe(true);
    expect(isProtectedInfraPath('.oxlintrc.json')).toBe(true);
    expect(isProtectedInfraPath('eslint.config.mjs')).toBe(true);
    expect(isProtectedInfraPath('biome.jsonc')).toBe(true);
    expect(isProtectedInfraPath('web/vite.config.ts')).toBe(true);
    expect(isProtectedInfraPath('vitest.config.mts')).toBe(true);
    expect(isProtectedInfraPath('Makefile')).toBe(true);
    expect(isProtectedInfraPath('Dockerfile.prod')).toBe(true);
    expect(isProtectedInfraPath('.shipbox.json')).toBe(true);
    expect(isProtectedInfraPath('shipbox.json')).toBe(true);
    expect(isProtectedInfraPath('server/finance/ledger.ts')).toBe(false);
    expect(isProtectedInfraPath('release-notes/2026-12-17-fix.json')).toBe(false);

    expect(findDisallowedRepairInfraPaths(
      ['server/finance/ledger.ts', 'web/verify-kit.mjs', 'scripts/publish-nas-release.ts'],
      ['server/finance/ledger.ts', 'scripts/publish-nas-release.ts'],
    )).toEqual(['web/verify-kit.mjs']);

    const verifyAssertionFailure = [
      'Running scripts/verify-finance-calc.ts ... FAILED (46ms)',
      'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
      '    at file:///repo/scripts/verify-finance-calc.ts:142:8',
    ].join('\n');
    expect(findDisallowedRepairInfraPaths(
      ['server/finance/calculator.ts', 'scripts/verify-finance-calc.ts'],
      ['server/finance/calculator.ts'],
      verifyAssertionFailure,
    )).toEqual([]);
    expect(findDisallowedRepairInfraPaths(
      ['scripts/verify-finance-calc.ts', 'scripts/deploy.sh', 'package.json'],
      ['server/finance/calculator.ts'],
      verifyAssertionFailure,
    )).toEqual(['scripts/deploy.sh', 'package.json']);
    expect(findDisallowedRepairInfraPaths(
      ['web/verify-kit.mjs'],
      ['server/finance/ledger.ts'],
      'server/finance/ledger.ts(10,3): error TS2339: missing field',
    )).toEqual(['web/verify-kit.mjs']);

    const intrinsicGateOutput = [
      '[check-repo] violation (--strict-450): 478 server/finance/editions.ts',
      '[registryCheck] AGENTS.md route registry out of sync',
      '[registryCheck] PASS: packages/other/AGENTS.md ok',
    ].join('\n');
    expect(extractGateFailurePaths(intrinsicGateOutput)).toEqual([
      'server/finance/editions.ts',
      'AGENTS.md',
    ]);

    expect(isUnrelatedGateFailure('error: script "check:strict" exited with code 1', ['server/finance/ledger.ts']))
      .toEqual({ unrelated: false, failingPaths: [] });
    expect(isUnrelatedGateFailure(intrinsicGateOutput, ['server/finance/ledger.ts', 'release-notes/2026-12-17.json']).unrelated)
      .toBe(true);
    expect(isUnrelatedGateFailure(intrinsicGateOutput, ['server/finance/editions.ts']).unrelated)
      .toBe(false);

    const downstreamTscAndTestOutput = [
      'tests/billing.test.ts:',
      '✗ rejects negative total [2.4ms]',
      'server/finance/other.ts(42,7): error TS2339: missing prop',
      '[check-repo] violation (--strict-450): 478 server/finance/editions.ts',
    ].join('\n');
    expect(isUnrelatedGateFailure(downstreamTscAndTestOutput, ['server/finance/ledger.ts']).unrelated)
      .toBe(false);

    const truncatedWatchedOutput = [
      'Changed watched files:',
      '  - web/src/shell/NotificationBell.tsx',
      '  - ... and 3 more',
    ].join('\n');
    expect(isUnrelatedGateFailure(truncatedWatchedOutput, ['server/finance/ledger.ts']).unrelated)
      .toBe(false);
  });

  test('conflict resolution prefers fast verification scripts over check:strict and allows a 10-minute budget', async () => {
    const dir = harness.makeTempDir('conflict-verify');
    const writeScripts = (scripts: Record<string, string>) => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts }), 'utf8');
    };

    writeScripts({ 'check:strict': 'echo strict', 'check:changed': 'echo changed', typecheck: 'echo tc', lint: 'echo lint', check: 'echo check', build: 'echo build' });
    expect(detectFastVerifyCommand(dir)).toBe('bun run check:changed');
    expect(detectFastVerifyCommand(dir, 'bun run custom:verify')).toBe('bun run custom:verify');

    writeScripts({ 'check:strict': 'echo strict', typecheck: 'echo tc', lint: 'echo lint', check: 'echo check', build: 'echo build' });
    expect(detectFastVerifyCommand(dir)).toBe('bun run typecheck');

    writeScripts({ 'check:strict': 'echo strict', lint: 'echo lint', check: 'echo check', build: 'echo build' });
    expect(detectFastVerifyCommand(dir)).toBe('bun run lint');

    writeScripts({ 'check:strict': 'echo strict', check: 'echo check', build: 'echo build' });
    expect(detectFastVerifyCommand(dir)).toBe('bun run check');

    writeScripts({ 'check:strict': 'echo strict', build: 'echo build' });
    expect(detectFastVerifyCommand(dir)).toBe('bun run check:strict');

    // End-to-end conflict resolution invocation passes the fast verify script and 600s timeout budget.
    const repo = harness.makeTempDir('conflict-repo');
    const wt = path.join(harness.makeTempDir('conflict-wt'), 'branch');
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
    writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
      scripts: { 'check:strict': 'echo strict', 'check:changed': 'echo fast' },
    }), 'utf8');
    writeFileSync(path.join(repo, 'shared.ts'), 'export const v = 0;\n', 'utf8');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'base');
    git(repo, 'worktree', 'add', '-b', 'shipbox/wo_c', wt, 'main');
    writeFileSync(path.join(wt, 'shared.ts'), 'export const v = 1;\n', 'utf8');
    git(wt, 'commit', '-am', 'worker');
    writeFileSync(path.join(repo, 'shared.ts'), 'export const v = 2;\n', 'utf8');
    git(repo, 'commit', '-am', 'main advance');

    let observed: { timeoutMs: number; idleTimeoutMs: number; promptText: string } | null = null;
    const res = await runWorktreeConflictResolution({
      worktreePath: wt, branchName: 'shipbox/wo_c', mainBranch: 'main',
      workOrder: { id: 'wo_c', appId: 'demo', title: 'conflict test' },
      execCmd: defaultExecCmd,
      runPrompt: async input => {
        observed = { timeoutMs: input.timeoutMs, idleTimeoutMs: input.idleTimeoutMs, promptText: input.promptText };
        writeFileSync(path.join(wt, 'shared.ts'), 'export const v = 3;\n', 'utf8');
        git(wt, 'add', 'shared.ts');
        git(wt, 'commit', '--no-edit');
        return { text: '```shipbox-worker\n{"version":1,"action":"deliver","userSummary":"已解决冲突。"}\n```', costCny: 0.1 };
      },
    });
    expect(res.ok).toBe(true);
    expect(repairTimeouts).toEqual({ timeoutMs: 600_000, idleTimeoutMs: 180_000 });
    expect(observed).toMatchObject({ timeoutMs: 600_000, idleTimeoutMs: 180_000 });
    expect(observed!.promptText).toContain('bun run check:changed');
    expect(observed!.promptText).not.toContain('check:strict');
    expect(observed!.promptText).toContain('```shipbox-worker\n{"version":1,"action":"deliver"');
  });
});

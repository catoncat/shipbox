import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolvePolicyForApp, sanitizeDaemonConfigPatch } from '../src/policy';
import { defaultExecCmd, type ExecCmdFn } from '../src/rex-live';
import {
  buildRiskReviewPrompt, classifyHighRiskDiff, DEFAULT_HIGH_RISK_REVIEW_MODEL, parseRiskReviewVerdict,
  runHighRiskDiffReview, type RiskReviewPromptRunner,
} from '../src/risk-review';
import { DaemonStore } from '../src/store';
import { finalizeWorkerRun, WorkOrderHandedOffError } from '../src/worker-prompt';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

const WO = { id: 'wo_risk', appId: 'app', title: 'Risk test' };
const UI_DIFF = [
  'diff --git a/web/src/views/Home.tsx b/web/src/views/Home.tsx',
  '--- a/web/src/views/Home.tsx',
  '+++ b/web/src/views/Home.tsx',
  '@@ -10,3 +10,3 @@ export function Home() {',
  '-  <h1 class="title">旧标题</h1>',
  '+  <h1 class="title-lg">新标题</h1>',
].join('\n');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function mockExec(files: readonly string[], diff: string, calls: string[][] = []): ExecCmdFn {
  return async (_cmd, args) => {
    calls.push([...args]);
    return { exitCode: 0, stdout: args.includes('--name-only') ? files.join('\n') : diff, stderr: '' };
  };
}

function countingRunner(text: string | Error, costCny = 0.12): { run: RiskReviewPromptRunner; calls: () => number; prompts: string[] } {
  let n = 0;
  const prompts: string[] = [];
  const run: RiskReviewPromptRunner = async input => {
    n += 1;
    prompts.push(input.promptText);
    if (text instanceof Error) throw text;
    return { text, costCny };
  };
  return { run, calls: () => n, prompts };
}

describe('high-risk diff classifier', () => {
  test('routine UI copy/style diff is low risk and never calls the runner', async () => {
    expect(classifyHighRiskDiff(['web/src/views/Home.tsx', 'release-notes/2026-12-08-x.json'], UI_DIFF)).toEqual({ highRisk: false, reasons: [], matchedFiles: [] });
    const runner = countingRunner('RISK_REVIEW_VERDICT: PASS');
    const calls: string[][] = [];
    const res = await runHighRiskDiffReview({
      workOrder: WO, worktreePath: '/tmp/x', baseRef: 'abc123', execCmd: mockExec(['web/src/views/Home.tsx'], UI_DIFF, calls), runPrompt: runner.run,
    });
    expect(res).toMatchObject({ outcome: 'skipped_low_risk', costCny: 0, model: null });
    expect(runner.calls()).toBe(0);
    expect(calls[0]).toEqual(['diff', 'abc123...HEAD', '--name-only']);
  });

  test('each risk category triggers with a distinct reason', () => {
    const cases: Array<[readonly string[], string, string]> = [
      [['package.json'], '', 'dependency-manifest'],
      [['services/gw/Gw.csproj'], '', 'dependency-manifest'],
      [['server/db/migrations/0042_add_col.sql'], '', 'sql-migration'],
      [['server/db/schema.ts'], 'diff --git a/server/db/schema.ts b/server/db/schema.ts\n@@ -1 +1,2 @@\n+  await sql`ALTER TABLE orders ADD COLUMN x int`;', 'sql-migration'],
      [['server/auth/session.ts'], '', 'auth-security'],
      [['shared/rbac-matrix.ts'], '', 'auth-security'],
      [['packages/widget/src/capture.ts'], '', 'heavy-runtime-path'],
      [['web/src/List.tsx'], 'diff --git a/web/src/List.tsx b/web/src/List.tsx\n@@ -5,3 +5,5 @@\n   <For each={rows()}>{row =>\n+    <Cell card={cards().filter(c => c.id === row.cardId)[0]} />\n   }</For>', 'jsx-for-linear-scan'],
    ];
    for (const [files, diff, category] of cases) {
      const res = classifyHighRiskDiff(files, diff);
      expect(res.highRisk).toBe(true);
      expect(res.reasons).toHaveLength(1);
      expect(res.reasons[0]!.startsWith(`${category}: `)).toBe(true);
      expect(res.matchedFiles).toEqual([files[0]!]);
    }
    const combined = classifyHighRiskDiff(['package.json', 'server/auth/a.ts', 'migrations/1.sql', 'src/error-beacon.ts'], '');
    expect(new Set(combined.reasons.map(r => r.split(':')[0])).size).toBe(4);
  });

  test('scan outside a <For> hunk, removed lines, and prose "drop" do not trigger', () => {
    const diff = [
      'diff --git a/web/src/A.tsx b/web/src/A.tsx',
      '@@ -1,2 +1,2 @@',
      '   <For each={rows()}>{r => <Row r={r} />}</For>',
      '@@ -40,2 +40,2 @@',
      '+  const picked = all.filter(x => x.ok);',
      '-  <For each={a}>{x => b.find(y => y === x)}</For>',
      'diff --git a/web/src/B.ts b/web/src/B.ts',
      '@@ -1 +1 @@',
      '+  // drop shadow when dragging; alter table styles',
    ].join('\n');
    expect(classifyHighRiskDiff(['web/src/A.tsx', 'web/src/B.ts', 'docs/migrations/notes.md'], diff).highRisk).toBe(false);
  });

  test('prompt carries the 4-item checklist, verdict contract, and caps the diff', () => {
    const prompt = buildRiskReviewPrompt({
      workOrder: WO, classification: { highRisk: true, reasons: ['dependency-manifest: package.json'], matchedFiles: ['package.json'] },
      diffText: 'x'.repeat(30_000),
    });
    expect(prompt).toContain('O(N×M)');
    expect(prompt).toContain('RISK_REVIEW_VERDICT: BLOCK: <');
    expect(prompt).toContain('diff truncated at 24000 chars');
    expect(prompt.length).toBeLessThan(26_500);
  });
});

describe('verdict parser', () => {
  test('parses PASS / BLOCK, ignores fenced examples and placeholders', () => {
    expect(parseRiskReviewVerdict('Looks fine.\nRISK_REVIEW_VERDICT: PASS')).toEqual({ verdict: 'pass', reason: null });
    expect(parseRiskReviewVerdict('- **RISK_REVIEW_VERDICT: BLOCK: List.tsx filters cards per row (item 1)**')).toEqual({ verdict: 'block', reason: 'List.tsx filters cards per row (item 1)' });
    expect(parseRiskReviewVerdict('```\nRISK_REVIEW_VERDICT: BLOCK: example\n```\nRISK_REVIEW_VERDICT: PASS')).toEqual({ verdict: 'pass', reason: null });
    expect(parseRiskReviewVerdict('```text\nRISK_REVIEW_VERDICT: BLOCK: example only\n```')).toEqual({ verdict: 'inconclusive', reason: null });
    expect(parseRiskReviewVerdict('RISK_REVIEW_VERDICT: BLOCK: <concise reason>')).toEqual({ verdict: 'block', reason: null });
    expect(parseRiskReviewVerdict('I think it is fine')).toEqual({ verdict: 'inconclusive', reason: null });
  });
});

describe('runHighRiskDiffReview outcomes', () => {
  const exec = mockExec(['package.json'], 'diff --git a/package.json b/package.json\n+  "left-pad": "1.0.0"');
  const base = { workOrder: WO, worktreePath: '/tmp/x', baseRef: 'abc', execCmd: exec } as const;

  test('pass / block / inconclusive / throw / timeout / fatal handoff', async () => {
    const pass = countingRunner('RISK_REVIEW_VERDICT: PASS', 0.2);
    expect(await runHighRiskDiffReview({ ...base, runPrompt: pass.run })).toMatchObject({ outcome: 'passed', costCny: 0.2, model: DEFAULT_HIGH_RISK_REVIEW_MODEL });
    expect(pass.prompts[0]).toContain('dependency-manifest: package.json');

    const block = countingRunner('RISK_REVIEW_VERDICT: BLOCK: unpinned dep');
    expect(await runHighRiskDiffReview({ ...base, runPrompt: block.run, model: 'gemini-3.1-pro' })).toMatchObject({ outcome: 'blocked', reason: 'unpinned dep', model: 'gemini-3.1-pro' });

    const vague = countingRunner('maybe ok', 0.05);
    expect(await runHighRiskDiffReview({ ...base, runPrompt: vague.run })).toMatchObject({ outcome: 'error_bypassed', costCny: 0.05 });

    const boom = countingRunner(new Error('ACP provider error: quota'));
    const boomRes = await runHighRiskDiffReview({ ...base, runPrompt: boom.run });
    expect(boomRes.outcome).toBe('error_bypassed');
    expect(boomRes.reason).toContain('quota');

    const timeout = countingRunner(new Error('ACP prompt timed out after 180000ms'));
    expect((await runHighRiskDiffReview({ ...base, runPrompt: timeout.run })).outcome).toBe('error_bypassed');

    const handoff = countingRunner(new WorkOrderHandedOffError());
    await expect(runHighRiskDiffReview({ ...base, runPrompt: handoff.run, isFatalError: e => e instanceof WorkOrderHandedOffError })).rejects.toBeInstanceOf(WorkOrderHandedOffError);

    const gitFail: ExecCmdFn = async () => ({ exitCode: 128, stdout: '', stderr: 'bad revision' });
    const noGit = countingRunner('RISK_REVIEW_VERDICT: PASS');
    expect(await runHighRiskDiffReview({ ...base, execCmd: gitFail, runPrompt: noGit.run })).toMatchObject({ outcome: 'error_bypassed' });
    expect(await runHighRiskDiffReview({ ...base, baseRef: null, runPrompt: noGit.run })).toMatchObject({ outcome: 'error_bypassed' });
    expect(noGit.calls()).toBe(0);
  });
});

describe('finalizeWorkerRun high-risk gate', () => {
  function setup(woId: string, file: string, content: string) {
    const homeDir = harness.makeTempDir('risk-home');
    const repoRoot = path.join(homeDir, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    git(repoRoot, 'init', '-b', 'main');
    git(repoRoot, 'config', 'user.email', 't@example.com');
    git(repoRoot, 'config', 'user.name', 'T');
    writeFileSync(path.join(repoRoot, 'index.ts'), 'export const x = 1;\n', 'utf8');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-m', 'init');
    const baseMainHead = git(repoRoot, 'rev-parse', 'HEAD');
    const branchName = sanitizeWorktreeBranch(woId);
    const wtPath = resolveWorktreePath(homeDir, 'app', woId);
    mkdirSync(path.dirname(wtPath), { recursive: true });
    git(repoRoot, 'worktree', 'add', '-b', branchName, wtPath, 'main');
    mkdirSync(path.dirname(path.join(wtPath, file)), { recursive: true });
    writeFileSync(path.join(wtPath, file), content, 'utf8');
    git(wtPath, 'add', '.');
    git(wtPath, 'commit', '-m', 'feat: change');
    const store = new DaemonStore(':memory:');
    const wo = store.upsertWorkOrder({ id: woId, appId: 'app', title: 'Risk gate', status: 'in_progress', track: 'A', worktreePath: wtPath });
    const run = (reviewHighRisk?: RiskReviewPromptRunner) => finalizeWorkerRun({
      wo, repoRoot, homeDir, worktreePath: wtPath, branchName, baseMainHead,
      acpSessionId: null, activeAccountSlot: null, activeModel: 'gemini-2.5-pro',
      modelText: 'USER_SUMMARY: 已更新。', costCny: 1.0, allowAutoShip: true, canAutoShipNow: true,
      shipCommand: 'true', primaryThreadId: null, store, inbox: null, execCmd: defaultExecCmd,
      ...(reviewHighRisk ? { reviewHighRisk } : {}),
    });
    return { store, repoRoot, wtPath, baseMainHead, run };
  }

  test('BLOCK pauses auto-ship into ready_review with finding; main untouched', async () => {
    const env = setup('wo_risk_block', 'package.json', '{"dependencies":{"heavy":"1"}}\n');
    const runner = countingRunner('Item 2 violated.\nRISK_REVIEW_VERDICT: BLOCK: heavy dep without timeout', 0.3);
    const res = await env.run(runner.run);
    expect(runner.calls()).toBe(1);
    expect(res.workOrder.status).toBe('ready_review');
    expect(res.workOrder.workerError).toContain('heavy dep without timeout');
    expect(res.workOrder.workerSummary).toContain('dependency-manifest: package.json');
    expect(res.workOrder.workerCostCny).toBe(1.3);
    expect(res.costCny).toBe(1.3);
    expect(existsSync(env.wtPath)).toBe(true);
    expect(git(env.repoRoot, 'rev-parse', 'HEAD')).toBe(env.baseMainHead);
    env.store.close();
  });

  test('PASS ships; runner crash degrades to ship; low-risk diff skips the runner', async () => {
    const passEnv = setup('wo_risk_pass', 'server/auth/session.ts', 'export const s = 1;\n');
    const pass = countingRunner('RISK_REVIEW_VERDICT: PASS', 0.25);
    const passRes = await passEnv.run(pass.run);
    expect(pass.calls()).toBe(1);
    expect(passRes.workOrder.status).toBe('shipped');
    expect(passRes.workOrder.workerCostCny).toBe(1.25);
    passEnv.store.close();

    const crashEnv = setup('wo_risk_crash', 'migrations/0001.sql', 'CREATE TABLE t (id int);\n');
    const crash = countingRunner(new Error('ACP prompt stalled'));
    const crashRes = await crashEnv.run(crash.run);
    expect(crash.calls()).toBe(1);
    expect(crashRes.outcome).toBe('completed');
    expect(crashRes.workOrder.status).toBe('shipped');
    crashEnv.store.close();

    const lowEnv = setup('wo_risk_low', 'web/src/Home.tsx', 'export const T = () => <h1>新标题</h1>;\n');
    const low = countingRunner('RISK_REVIEW_VERDICT: BLOCK: should never run');
    const lowRes = await lowEnv.run(low.run);
    expect(low.calls()).toBe(0);
    expect(lowRes.workOrder.status).toBe('shipped');
    expect(lowRes.workOrder.workerCostCny).toBe(1);
    lowEnv.store.close();
  });
});

describe('dispatch policy: highRiskReview', () => {
  test('sanitizes, defaults, and resolves per-app overrides', () => {
    expect(sanitizeDaemonConfigPatch({ dispatch: { highRiskReview: false, highRiskReviewModel: '  gemini-3.1-pro  ' } }).dispatch)
      .toEqual({ highRiskReview: false, highRiskReviewModel: 'gemini-3.1-pro' });
    expect(sanitizeDaemonConfigPatch({ dispatch: { highRiskReview: 'yes', highRiskReviewModel: '   ' } }).dispatch).toBeUndefined();
    expect(sanitizeDaemonConfigPatch({ dispatch: { highRiskReviewModel: 'm'.repeat(300) } }).dispatch?.highRiskReviewModel).toHaveLength(120);

    const defaults = resolvePolicyForApp({}, 'app').dispatch;
    expect(defaults.highRiskReview).toBe(true);
    expect(defaults.highRiskReviewModel).toBe('');

    const resolved = resolvePolicyForApp({
      dispatch: { highRiskReview: false, highRiskReviewModel: 'g-model' },
      perApp: { app: { dispatch: { highRiskReview: true } } },
    }, 'app').dispatch;
    expect(resolved).toMatchObject({ highRiskReview: true, highRiskReviewModel: 'g-model' });
  });
});

import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultExecCmd } from '../src/exec';
import { buildRiskReviewPrompt, classifyHighRiskDiff, parseRiskReviewVerdict, runHighRiskDiffReview } from '../src/risk-review';
import { WorkOrderHandedOffError } from '../src/worker-runtime';
import { createTestHarness } from './helpers';
import { git, initGitRepo } from './worker-fixture';

const harness = createTestHarness();
afterEach(harness.cleanupAll);
const WO = { id: 'wo_risk', appId: 'app', title: 'Risk test' };

test('ordinary list rendering needs no second opinion, unlike dependency and capture changes', () => {
  const diff = 'diff --git a/List.tsx b/List.tsx\n@@ -1,1 +1,2 @@\n+const shown = items.filter(isActive);\n <For each={shown}>';
  expect(classifyHighRiskDiff(['List.tsx'], diff).highRisk).toBe(false);
  expect(classifyHighRiskDiff(['Gw.csproj', 'src/capture.ts'], '').reasons).toEqual([
    'dependency-manifest: Gw.csproj', 'heavy-runtime-path: src/capture.ts',
  ]);
});

test('reviews candidate blobs, including late SQL and permission edits, even when HEAD and disk move', async () => {
  const wt = harness.makeTempDir('risk-ctx');
  initGitRepo(wt);
  const sql = 'server/pg/analytics/views.sql';
  const sqlPath = path.join(wt, sql);
  mkdirSync(path.dirname(sqlPath), { recursive: true });
  const view = [
    'BEGIN;',
    'DROP VIEW IF EXISTS analytics.v_sample_events;',
    'CREATE VIEW analytics.v_sample_events AS',
    'SELECT',
    ...Array.from({ length: 72 }, (_, i) => `  a.col_${i + 1},`),
    '  a.is_success,',
    '  a.is_loss',
    'FROM analytics.sample_events a;',
    ...Array.from({ length: 240 }, (_, i) => `-- other view line ${i + 1}`),
    'REVOKE ALL ON analytics.v_sample_events FROM PUBLIC;',
    'GRANT SELECT ON analytics.v_sample_events TO example_reader;',
    'COMMIT;',
  ].join('\n');
  writeFileSync(sqlPath, view);
  const link = path.join(wt, 'link.sql');
  const removed = path.join(wt, 'removed.sql');
  writeFileSync(link, 'SELECT 1;\n');
  writeFileSync(removed, 'SELECT 2;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-m', 'base');
  const baseRef = git(wt, 'rev-parse', 'HEAD');

  const outside = path.join(harness.makeTempDir('risk-outside'), 'secret');
  writeFileSync(outside, 'OUTSIDE_CONTENT');
  git(wt, 'rm', 'link.sql', 'removed.sql');
  symlinkSync(outside, link);
  writeFileSync(sqlPath, view.replace('a.is_loss', 'a.is_success = 1 AS is_converted,\n  a.is_loss'));
  writeFileSync(path.join(wt, 'binary.sql'), Buffer.from([0, 1, 2]));
  writeFileSync(path.join(wt, 'bun.lock'), 'UNRELATED_LOCKFILE_BODY');
  const bulk = '// ' + 'x'.repeat(30_000) + '\n';
  writeFileSync(path.join(wt, 'schema.ts'), bulk + 'export const ddl = "ALTER TABLE reports ADD COLUMN state int";\n');
  mkdirSync(path.join(wt, 'server/auth'));
  writeFileSync(path.join(wt, 'server/auth/权限.ts'), bulk + 'export const allow = isAdmin(user);\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-m', 'candidate');
  const candidateSha = git(wt, 'rev-parse', 'HEAD');

  writeFileSync(sqlPath, 'WRONG_HEAD_CONTENT');
  git(wt, 'commit', '-am', 'later edit');
  writeFileSync(sqlPath, 'DIRTY_CONTENT');
  writeFileSync(removed, 'RECREATED_ON_DISK');
  let prompt = '';
  const res = await runHighRiskDiffReview({
    workOrder: WO, worktreePath: wt, baseRef, candidateSha, execCmd: defaultExecCmd, runPrompt: async ({ promptText }) => {
      prompt = promptText;
      return { text: 'RISK_REVIEW_VERDICT: PASS', costCny: 0.2 };
    },
  });
  expect(res.outcome).toBe('passed');
  expect(res.classification.matchedFiles).toContain('schema.ts');
  expect(res.classification.matchedFiles).toContain('server/auth/权限.ts');
  expect(res.classification.matchedFiles).toContain('removed.sql');
  expect(res.classification.matchedFiles).not.toContain('bun.lock');
  expect(prompt.length).toBeLessThan(38_000);
  expect(prompt).toContain('ALTER TABLE reports ADD COLUMN');
  expect(prompt).toContain('isAdmin(user)');
  expect(prompt).not.toMatch(/OUTSIDE_CONTENT|WRONG_HEAD_CONTENT|DIRTY_CONTENT|RECREATED_ON_DISK|UNRELATED_LOCKFILE_BODY/);
  const context = prompt.slice(prompt.indexOf('Matched high-risk file context'));
  expect(context.length).toBeLessThanOrEqual(12_000);
  expect(context).not.toMatch(/link\.sql|binary\.sql|removed\.sql/);
  expect(context).toContain(sql);
  expect(context).toContain('DROP VIEW IF EXISTS analytics.v_sample_events;');
  expect(context).toContain('CREATE VIEW analytics.v_sample_events AS');
  expect(context).toContain('is_converted');
  expect(context).toContain('lines omitted');
  expect(context).toContain('GRANT SELECT ON analytics.v_sample_events TO example_reader;');
  expect(context).toContain('COMMIT;');
});

test('handoff interrupts a review while missing inputs and vague verdicts remain inconclusive', async () => {
  const worktreePath = harness.makeTempDir('risk-missing-');
  const baseRef = initGitRepo(worktreePath);
  writeFileSync(path.join(worktreePath, 'package.json'), '{"dependencies":{"left-pad":"1.0.0"}}');
  git(worktreePath, 'add', '.');
  git(worktreePath, 'commit', '-m', 'manifest');
  const opts = {
    workOrder: WO, worktreePath, baseRef, execCmd: defaultExecCmd,
    runPrompt: async () => ({ text: 'maybe ok', costCny: 0.05 }),
  };
  expect(await runHighRiskDiffReview(opts)).toMatchObject({ outcome: 'incomplete', costCny: 0.1 });
  for (const text of [
    'RISK_REVIEW_VERDICT: BLOCK', '{"verdict":"block","reason":""}', '{"verdict":"block","verdict":"pass"}',
    'RISK_REVIEW_VERDICT: PASS\nRISK_REVIEW_VERDICT: BLOCK: 示例',
  ]) {
    const review = await runHighRiskDiffReview({ ...opts, runPrompt: async () => ({ text, costCny: 0.05 }) });
    expect(review).toMatchObject({ outcome: 'incomplete', costCny: 0.1 });
  }
  for (const wrapped of [
    '```json\n{"verdict":"pass","reason":"无风险"}\n```',
    '审查结论如下：\n{"verdict":"PASS","reason":"已核验权限"}',
  ]) {
    const review = await runHighRiskDiffReview({ ...opts, runPrompt: async () => ({ text: wrapped, costCny: 0.05 }) });
    expect(review).toMatchObject({ outcome: 'passed', costCny: 0.05 });
  }
  let calls = 0;
  const retried = await runHighRiskDiffReview({
    ...opts,
    runPrompt: async () => {
      calls += 1;
      if (calls === 1) return { text: 'maybe ok', costCny: 0.04 };
      return { text: '{"verdict":"block","reason":"缺少租户过滤"}', costCny: 0.06 };
    },
  });
  expect(calls).toBe(2);
  expect(retried).toMatchObject({ outcome: 'blocked', reason: '缺少租户过滤', costCny: 0.1 });
  for (const ref of [null, 'bad-ref']) {
    expect(await runHighRiskDiffReview({ ...opts, baseRef: ref })).toMatchObject({ outcome: 'incomplete', costCny: null });
  }
  await expect(runHighRiskDiffReview({
    ...opts, runPrompt: async () => { throw new WorkOrderHandedOffError(); },
    isFatalError: err => err instanceof WorkOrderHandedOffError,
  })).rejects.toBeInstanceOf(WorkOrderHandedOffError);
});

test('skips lockfiles and test/doc files while catching package.json, guards, billing, and destructive writes', () => {
  expect(classifyHighRiskDiff(['bun.lock', 'pnpm-lock.yaml', 'docs/guide.md', 'src/auth/login.test.ts', 'src/__tests__/billing.ts'], '').highRisk).toBe(false);

  const devDepsDiff = [
    'diff --git a/package.json b/package.json',
    '@@ -10,4 +10,5 @@',
    '   "devDependencies": {',
    '     "vitest": "^1.0.0",',
    '+    "oxlint": "^1.0.0"',
    '   }',
  ].join('\n');
  expect(classifyHighRiskDiff(['package.json'], devDepsDiff).reasons).toContain('dependency-manifest: package.json');

  const commentedGuard = 'diff --git a/server/orders.ts b/server/orders.ts\n@@ -1,3 +1,3 @@\n-  await requireAdmin(ctx);\n+  // await requireAdmin(ctx);';
  expect(classifyHighRiskDiff(['server/orders.ts'], commentedGuard).reasons).toContain('security-guard-removal: server/orders.ts');
  const partialGuardRemoval = 'diff --git a/server/orders.ts b/server/orders.ts\n@@ -1,4 +1,3 @@\n-  requireAuth(a);\n-  requireAuth(b);\n+  requireAuth(a);';
  expect(classifyHighRiskDiff(['server/orders.ts'], partialGuardRemoval).reasons).toContain('security-guard-removal: server/orders.ts');
  const movedGuard = 'diff --git a/server/orders.ts b/server/orders.ts\n@@ -1,3 +1,3 @@\n-  await requireAuth(req);\n+  const user = await requireAuth(req);';
  expect(classifyHighRiskDiff(['server/orders.ts'], movedGuard).highRisk).toBe(false);

  expect(classifyHighRiskDiff(['src/billing/invoice.ts'], '').reasons).toContain('billing-money: src/billing/invoice.ts');

  const destructive = 'diff --git a/server/clean.ts b/server/clean.ts\n@@ -1,1 +1,5 @@\n+db.orders.deleteMany({});\n+db.orders.deleteMany();\n+db.orders.deleteMany({ where: {} });\n+await db.$executeRawUnsafe("x");\n+TRUNCATE TABLE sessions;';
  expect(classifyHighRiskDiff(['server/clean.ts'], destructive).reasons).toContain('destructive-write: server/clean.ts');
  expect(classifyHighRiskDiff(['server/clean.ts'], destructive).reasons).toContain('sql-migration: server/clean.ts');
  const multilineUpdate = 'diff --git a/server/clean.ts b/server/clean.ts\n@@ -1,1 +1,2 @@\n+UPDATE users SET active = 0\n+WHERE id = $1;';
  expect(classifyHighRiskDiff(['server/clean.ts'], multilineUpdate).highRisk).toBe(false);

  const manyAuth = ['server/auth/1.ts', 'server/auth/2.ts', 'server/auth/3.ts', 'server/auth/4.ts'];
  expect(classifyHighRiskDiff(manyAuth, '').filePriorities?.['server/auth/4.ts']).toBe(0);
});

test('reviewRisk-only trigger keeps full diff budget and skips retry on thrown errors', async () => {
  const large = `diff --git a/src/page.ts b/src/page.ts\n+${'x'.repeat(10_000)}\nTAIL_OF_REVIEW_RISK`;
  const prompt = buildRiskReviewPrompt({
    workOrder: WO,
    classification: { highRisk: true, reasons: ['开发提示：放宽查询上限'], matchedFiles: [] },
    diffText: [{ file: 'src/page.ts', text: large }],
    maxDiffChars: 24_000,
  });
  expect(prompt).toContain('TAIL_OF_REVIEW_RISK');
  expect(prompt).not.toContain('diff truncated');
  expect(parseRiskReviewVerdict('RISK_REVIEW_VERDICT: BLOCK: 无')).toEqual({ verdict: 'inconclusive', reason: null });

  const worktreePath = harness.makeTempDir('risk-err-');
  const baseRef = initGitRepo(worktreePath);
  writeFileSync(path.join(worktreePath, 'package.json'), '{"dependencies":{"left-pad":"1.0.0"}}');
  git(worktreePath, 'add', '.');
  git(worktreePath, 'commit', '-m', 'manifest');
  let calls = 0;
  const res = await runHighRiskDiffReview({
    workOrder: WO, worktreePath, baseRef, execCmd: defaultExecCmd,
    runPrompt: async () => {
      calls += 1;
      throw new Error('upstream timeout');
    },
  });
  expect(calls).toBe(1);
  expect(res).toMatchObject({ outcome: 'incomplete' });
});

test('water-fills diff budget so tiny matched files stay untruncated alongside a 14KB high-risk diff', () => {
  const big = `diff --git a/server/auth/big.ts b/server/auth/big.ts\n+${'x'.repeat(14_000)}\nEND_OF_BIG`;
  const tinyA = 'diff --git a/server/auth/a.ts b/server/auth/a.ts\n+TINY_A_TAIL';
  const tinyB = 'diff --git a/server/auth/b.ts b/server/auth/b.ts\n+TINY_B_TAIL';
  const prompt = buildRiskReviewPrompt({
    workOrder: WO,
    classification: { highRisk: true, reasons: ['auth-security: server/auth/big.ts'], matchedFiles: ['server/auth/big.ts', 'server/auth/a.ts', 'server/auth/b.ts'] },
    diffText: [
      { file: 'server/auth/big.ts', text: big },
      { file: 'server/auth/a.ts', text: tinyA },
      { file: 'server/auth/b.ts', text: tinyB },
    ],
    maxDiffChars: 24_000,
  });
  expect(prompt).toContain('TINY_A_TAIL');
  expect(prompt).toContain('TINY_B_TAIL');
  expect(prompt).toContain('END_OF_BIG');
  expect(prompt).not.toContain('diff truncated');
});

test('extracts block JSON from prose containing braces and accepts pass without reason', () => {
  expect(parseRiskReviewVerdict('{"verdict":"pass"}')).toEqual({ verdict: 'pass', reason: null });
  expect(parseRiskReviewVerdict('Note {meta:1}\n{"verdict":"block","reason":"server/auth.ts 缺少 {tenantId} 过滤"}')).toEqual({
    verdict: 'block',
    reason: 'server/auth.ts 缺少 {tenantId} 过滤',
  });
  expect(parseRiskReviewVerdict('{"verdict":"block","reason":"无"}')).toEqual({ verdict: 'inconclusive', reason: null });
});

import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, saveGlobalConfig } from '@shipbox/core';
import { createTestHarness, DEV_COST_BIN, runBin, runGit, SHIPBOX_BIN } from './helpers';

const harness = createTestHarness();

afterEach(() => {
  harness.cleanupAll();
});

function seedPaidAgySession(homeDir: string, workspacePath: string, sessionId: string, inputTokens: number, iso: string): void {
  const agyRoot = path.join(homeDir, '.gemini', 'antigravity-cli');
  mkdirSync(agyRoot, { recursive: true });
  const db = new Database(path.join(agyRoot, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT,
      last_modified_time TEXT
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT
    );
  `);
  db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(
    sessionId,
    'Feature Session',
    JSON.stringify([`file://${workspacePath}`]),
    '',
    iso,
  );
  db.close();

  const transcriptPath = path.join(agyRoot, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(path.dirname(transcriptPath), { recursive: true });
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({ model: 'gemini-3.1-pro', input_tokens: inputTokens, cache_read_tokens: 0, output_tokens: 0, created_at: iso })}\n`,
    'utf8',
  );
}

describe('shipbox release write --no-cost', () => {
  test('stamps claimedSessions: [] while preserving watermarkIso and never zeroes subsequent unclaimed cost', async () => {
    const homeDir = harness.makeTempDir('home');
    const repoDir = harness.makeTempDir('repo');
    runGit(repoDir, ['init']);
    mkdirSync(path.join(repoDir, 'web', 'src'), { recursive: true });
    writeFileSync(
      path.join(repoDir, '.shipbox.json'),
      JSON.stringify({
        appId: 'demo-app',
        cost: { matchWorkspaces: [path.basename(repoDir)] },
        releaseNotes: { dir: 'release-notes', watchPaths: ['web/src'] },
      }),
      'utf8',
    );
    writeFileSync(path.join(repoDir, 'web', 'src', 'App.tsx'), 'export const v = 1;\n', 'utf8');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    saveGlobalConfig(
      { ...createDefaultGlobalConfig(), usdToCny: 10 },
      path.join(homeDir, '.config', 'shipbox', 'config.json'),
    );
    // 1,000,500 tokens * $4/1M * 10 = ¥40.02
    seedPaidAgySession(homeDir, repoDir, 'sess-4002', 1_000_500, '2026-12-06T10:15:00Z');

    // Step 1: Write a --no-cost note (e.g. copy tweak or manual changelog)
    const noCostWrite = await runBin(
      SHIPBOX_BIN,
      [
        'release',
        'write',
        '--cwd',
        repoDir,
        '--no-cost',
        '--title',
        'Copy adjustment',
        '--slug',
        'copy-adjustment',
        '--date',
        '2026-12-06',
        '--item',
        'Adjusted button label',
        '--json',
      ],
      { homeDir },
    );
    expect(noCostWrite.exitCode).toBe(0);
    const noCostRes = JSON.parse(noCostWrite.stdout) as {
      filePath: string;
      entry: { costCny?: number; watermarkIso?: string; costDetail?: { claimedSessions?: unknown[] } };
    };
    expect(noCostRes.entry.costCny).toBeUndefined();
    expect(noCostRes.entry.watermarkIso).toBeTruthy();
    expect(noCostRes.entry.costDetail?.claimedSessions).toEqual([]);

    const onDisk = JSON.parse(readFileSync(noCostRes.filePath, 'utf8')) as {
      watermarkIso?: string;
      costDetail?: { claimedSessions?: unknown[] };
    };
    expect(onDisk.watermarkIso).toBeTruthy();
    expect(onDisk.costDetail?.claimedSessions).toEqual([]);

    // Gate passes for git coverage with the --no-cost note present
    const checkAfterNoCost = await runBin(SHIPBOX_BIN, ['release', 'check', '--cwd', repoDir, '--json'], { homeDir });
    expect(checkAfterNoCost.exitCode).toBe(0);

    // Step 1b: dev-cost project --since-last MUST also preserve full ¥40.02 after --no-cost note!
    const costSinceLast = await runBin(DEV_COST_BIN, ['project', '--cwd', repoDir, '--since-last', '--json'], { homeDir });
    expect(costSinceLast.exitCode).toBe(0);
    expect((JSON.parse(costSinceLast.stdout) as { total: { cny: number } }).total.cny).toBe(40.02);

    // Step 2: Appending a paid session onto a --no-cost note MUST NOT synthesize a legacy '*' wildcard cutoff!
    const paidWrite = await runBin(
      SHIPBOX_BIN,
      [
        'release',
        'write',
        '--cwd',
        repoDir,
        '--all-sessions',
        '--title',
        'Real feature launch',
        '--slug',
        'real-feature',
        '--date',
        '2026-12-06',
        '--item',
        'Shipped real feature',
        '--json',
      ],
      { homeDir },
    );
    expect(paidWrite.exitCode).toBe(0);
    const paidRes = JSON.parse(paidWrite.stdout) as {
      entry: { costCny?: number; costDetail?: { claimedSessions?: Array<{ sessionId: string }> } };
    };
    expect(paidRes.entry.costCny).toBe(40.02);
    expect(paidRes.entry.costDetail?.claimedSessions?.map(s => s.sessionId)).toEqual(['sess-4002']);

    // Step 2b: Appending onto the --no-cost note itself must keep claimedSessions clean (no '*' wildcard)
    const appendOntoNoCost = await runBin(
      SHIPBOX_BIN,
      [
        'release',
        'write',
        '--cwd',
        repoDir,
        '--append',
        '--all-sessions',
        '--slug',
        'copy-adjustment',
        '--date',
        '2026-12-06',
        '--item',
        'Extra copy tweak',
        '--json',
      ],
      { homeDir },
    );
    expect(appendOntoNoCost.exitCode).toBe(0);
    const appendedRes = JSON.parse(appendOntoNoCost.stdout) as {
      entry: { costDetail?: { claimedSessions?: Array<{ sessionId: string }> } };
    };
    expect(appendedRes.entry.costDetail?.claimedSessions?.some(s => s.sessionId === '*')).toBe(false);

    // Step 3: Writing a 0-turn note (all sessions already claimed) also stamps claimedSessions: []
    const zeroTurnWrite = await runBin(
      SHIPBOX_BIN,
      [
        'release',
        'write',
        '--cwd',
        repoDir,
        '--all-sessions',
        '--title',
        'Zero turn followup',
        '--slug',
        'zero-turn',
        '--date',
        '2026-12-06',
        '--item',
        'Minor tweak',
        '--json',
      ],
      { homeDir },
    );
    expect(zeroTurnWrite.exitCode).toBe(0);
    const zeroTurnRes = JSON.parse(zeroTurnWrite.stdout) as {
      entry: { costCny?: number; costDetail?: { claimedSessions?: unknown[] } };
    };
    expect(zeroTurnRes.entry.costCny).toBeUndefined();
    expect(zeroTurnRes.entry.costDetail?.claimedSessions).toEqual([]);

    // Audit passes with ¥40.02 total and 0 overlaps
    const audit = await runBin(SHIPBOX_BIN, ['release', 'audit', '--cwd', repoDir, '--json'], { homeDir });
    expect(audit.exitCode).toBe(0);
    expect(JSON.parse(audit.stdout)).toMatchObject({ ok: true, count: 3, totalCostCny: 40.02, overlaps: [] });
  });
});

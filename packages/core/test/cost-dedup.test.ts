import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  aggregateCosts,
  BoundaryValidationError,
  checkReleaseNoteGate,
  createDefaultGlobalConfig,
  detectReleaseCostOverlaps,
  extractClaimedLedger,
  readReleaseNotes,
  type ReleaseNoteEntry,
  upsertReleaseNote,
} from '../src/index';
import { runTestGit, writeJsonl } from './fixtures';

const tempDirs: string[] = [];
const cfg = createDefaultGlobalConfig();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `shipbox-dedup-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function turn(model: string, created_at: string) {
  return { model, input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at };
}

function initAgyDb(agyRoot: string, rows: Array<[string, string, string[], string, string]>): void {
  mkdirSync(agyRoot, { recursive: true });
  const db = new Database(path.join(agyRoot, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, last_modified_time TEXT);
    CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT);
  `);
  const ins = db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
  for (const [id, title, uris, parent, modified] of rows) {
    ins.run(id, title, JSON.stringify(uris), parent, modified);
  }
  db.close();
}

function writeTranscript(agyRoot: string, sessionId: string, rows: readonly unknown[]): void {
  writeJsonl(path.join(agyRoot, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'), rows);
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('session-interval claim ledger and cost deduplication', () => {
  test('two parallel sessions A & B running simultaneously produce zero overlap and exact total cost', async () => {
    const root = makeTempDir('parallel');
    const agyRoot = path.join(root, 'agy-parallel');
    const notesDir = path.join(root, 'release-notes');

    initAgyDb(agyRoot, [
      ['sess-a', 'Parallel A', ['file:///Users/dev/demo-hub'], '', '2026-12-06T10:20:00Z'],
      ['sess-a-child', 'Parallel A Swarm', [], 'sess-a', '2026-12-06T10:15:00Z'],
      ['sess-b', 'Parallel B', ['file:///Users/dev/demo-hub'], '', '2026-12-06T10:25:00Z'],
      ['sess-b-child', 'Parallel B Swarm', [], 'sess-b', '2026-12-06T10:22:00Z'],
    ]);
    // At usdToCny=10, 1M input (>200K tier): gemini-3.1-pro=$4/1M (¥40), gemini-2.5-pro=$2.5/1M (¥25) -> each tree = ¥105, total = ¥210
    writeTranscript(agyRoot, 'sess-a', [turn('gemini-3.1-pro', '2026-12-06T10:00:00Z'), turn('gemini-3.1-pro', '2026-12-06T10:20:00Z')]);
    writeTranscript(agyRoot, 'sess-a-child', [turn('gemini-2.5-pro', '2026-12-06T10:15:00Z')]);
    writeTranscript(agyRoot, 'sess-b', [turn('gemini-3.1-pro', '2026-12-06T10:05:00Z'), turn('gemini-3.1-pro', '2026-12-06T10:25:00Z')]);
    writeTranscript(agyRoot, 'sess-b-child', [turn('gemini-2.5-pro', '2026-12-06T10:22:00Z')]);

    const groundTruth = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      matchWorkspaces: ['demo-hub'],
      adapters: { agy: { rootDirs: [agyRoot] } },
    });
    expect(groundTruth.total.cny).toBe(210);

    // Session A writes note first (conv-scoped, includes its child worker)
    const reportA = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      sessionIds: ['sess-a'],
      includeChildren: true,
      adapters: { agy: { rootDirs: [agyRoot] } },
    });
    expect(reportA.total.cny).toBe(105);
    expect(reportA.releaseNoteCost.costDetail.claimedSessions).toEqual([
      { sessionId: 'sess-a', sinceIso: '2026-12-06T10:00:00.000Z', untilIso: '2026-12-06T10:20:00.000Z' },
      { sessionId: 'sess-a-child', sinceIso: '2026-12-06T10:15:00.000Z', untilIso: '2026-12-06T10:15:00.000Z' },
    ]);
    await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'feature-a',
      time: '18:20',
      title: 'Feature A',
      items: ['Shipped A'],
      costCny: reportA.releaseNoteCost.costCny,
      costDetail: reportA.releaseNoteCost.costDetail,
      watermarkIso: '2026-12-06T10:20:00Z',
    });

    // Session B writes project-wide using claim ledger -> captures all of B, zero of A
    const ledgerAfterA = extractClaimedLedger((await readReleaseNotes(notesDir)).notes);
    expect(ledgerAfterA.legacyWatermarkIso).toBeNull();
    expect(ledgerAfterA.claimedIntervals).toHaveLength(2);

    const reportB = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      matchWorkspaces: ['demo-hub'],
      excludeClaimedIntervals: ledgerAfterA.claimedIntervals,
      excludeLegacyBeforeIso: ledgerAfterA.legacyWatermarkIso ?? undefined,
      adapters: { agy: { rootDirs: [agyRoot] } },
    });
    expect(reportB.total.cny).toBe(105);
    expect(reportB.releaseNoteCost.costDetail.claimedSessions).toEqual([
      { sessionId: 'sess-b', sinceIso: '2026-12-06T10:05:00.000Z', untilIso: '2026-12-06T10:25:00.000Z' },
      { sessionId: 'sess-b-child', sinceIso: '2026-12-06T10:22:00.000Z', untilIso: '2026-12-06T10:22:00.000Z' },
    ]);
    await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'feature-b',
      time: '18:25',
      title: 'Feature B',
      items: ['Shipped B'],
      costCny: reportB.releaseNoteCost.costCny,
      costDetail: reportB.releaseNoteCost.costDetail,
      watermarkIso: '2026-12-06T10:25:00Z',
    });

    const manifest = await readReleaseNotes(notesDir);
    expect(manifest.totalCostCny).toBe(groundTruth.total.cny);
    expect(detectReleaseCostOverlaps(manifest.notes)).toEqual([]);

    // Re-running with no new turns bills ¥0
    const reportEmpty = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      matchWorkspaces: ['demo-hub'],
      excludeClaimedIntervals: extractClaimedLedger(manifest.notes).claimedIntervals,
      adapters: { agy: { rootDirs: [agyRoot] } },
    });
    expect(reportEmpty.total.turns).toBe(0);
    expect(reportEmpty.total.cny).toBe(0);
  });

  test('same session writing two sequential notes bills only incremental turns on the second note', async () => {
    const root = makeTempDir('sequential');
    const agyRoot = path.join(root, 'agy-seq');
    const notesDir = path.join(root, 'release-notes');

    initAgyDb(agyRoot, [['sess-seq', 'Long Session', ['file:///Users/dev/demo'], '', '2026-12-06T11:00:00Z']]);
    const phase1Turns = [
      turn('gemini-3.1-pro', '2026-12-06T10:00:00Z'),
      turn('gemini-3.1-pro', '2026-12-06T10:10:00Z'),
    ];
    writeTranscript(agyRoot, 'sess-seq', phase1Turns);

    const first = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      sessionIds: ['sess-seq'],
      adapters: { agy: { rootDirs: [agyRoot] } },
    });
    expect(first.total.cny).toBe(80);
    await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'phase-1',
      time: '18:10',
      title: 'Phase 1',
      items: ['Part 1'],
      costCny: first.releaseNoteCost.costCny,
      costDetail: first.releaseNoteCost.costDetail,
      watermarkIso: '2026-12-06T10:10:00Z',
    });

    // Session adds a third turn later
    writeTranscript(agyRoot, 'sess-seq', [...phase1Turns, turn('gemini-2.5-pro', '2026-12-06T10:40:00Z')]);
    const ledger = extractClaimedLedger((await readReleaseNotes(notesDir)).notes);
    const second = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      sessionIds: ['sess-seq'],
      excludeClaimedIntervals: ledger.claimedIntervals,
      adapters: { agy: { rootDirs: [agyRoot] } },
    });
    expect(second.total.turns).toBe(1);
    expect(second.total.cny).toBe(25);
    expect(second.releaseNoteCost.costDetail.claimedSessions).toEqual([
      { sessionId: 'sess-seq', sinceIso: '2026-12-06T10:40:00.000Z', untilIso: '2026-12-06T10:40:00.000Z' },
    ]);

    await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'phase-2',
      time: '18:40',
      title: 'Phase 2',
      items: ['Part 2'],
      costCny: second.releaseNoteCost.costCny,
      costDetail: second.releaseNoteCost.costDetail,
      watermarkIso: '2026-12-06T10:40:00Z',
    });
    const manifest = await readReleaseNotes(notesDir);
    expect(manifest.totalCostCny).toBe(105);
    expect(detectReleaseCostOverlaps(manifest.notes)).toEqual([]);
  });

  test('detectReleaseCostOverlaps catches overlapping windows and duplicate session claims while respecting exemptions', async () => {
    const legacyNotes: ReleaseNoteEntry[] = [
      {
        id: '2026-12-06-branch-a',
        date: '2026-12-06',
        title: 'Branch A',
        items: ['A'],
        costCny: 118.42,
        costDetail: { sinceIso: '2026-12-06T10:26:03Z', untilIso: '2026-12-06T10:42:00Z' },
        watermarkIso: '2026-12-06T10:42:00Z',
      },
      {
        id: '2026-12-06-branch-b',
        date: '2026-12-06',
        title: 'Branch B',
        items: ['B'],
        costCny: 150.0,
        costDetail: { sinceIso: '2026-12-06T10:26:03Z', untilIso: '2026-12-06T10:48:00Z' },
        watermarkIso: '2026-12-06T10:48:00Z',
      },
    ];
    const legacyIssues = detectReleaseCostOverlaps(legacyNotes);
    expect(legacyIssues).toHaveLength(1);
    expect(legacyIssues[0]).toMatchObject({
      noteA: '2026-12-06-branch-a',
      noteB: '2026-12-06-branch-b',
      kind: 'window',
      overlapWindow: { sinceIso: '2026-12-06T10:26:03.000Z', untilIso: '2026-12-06T10:42:00.000Z', overlapMs: 957_000 },
    });

    const sessionOverlapNotes: ReleaseNoteEntry[] = [
      {
        id: '2026-12-06-claim-a',
        date: '2026-12-06',
        title: 'Claim A',
        items: ['A'],
        costCny: 90,
        costDetail: { claimedSessions: [{ sessionId: 'sess-shared', sinceIso: '2026-12-06T10:00:00Z', untilIso: '2026-12-06T10:20:00Z' }] },
      },
      {
        id: '2026-12-06-claim-b',
        date: '2026-12-06',
        title: 'Claim B',
        items: ['B'],
        costCny: 90,
        costDetail: { claimedSessions: [{ sessionId: 'sess-shared', sinceIso: '2026-12-06T10:15:00Z', untilIso: '2026-12-06T10:30:00Z' }] },
      },
    ];
    const sessionIssues = detectReleaseCostOverlaps(sessionOverlapNotes);
    expect(sessionIssues).toHaveLength(1);
    expect(sessionIssues[0]).toMatchObject({
      noteA: '2026-12-06-claim-a',
      noteB: '2026-12-06-claim-b',
      kind: 'session',
      sessionId: 'sess-shared',
      overlapWindow: { sinceIso: '2026-12-06T10:15:00.000Z', untilIso: '2026-12-06T10:20:00.000Z', overlapMs: 300_000 },
    });

    // Legacy + new note on overlapping timeframe
    expect(detectReleaseCostOverlaps([legacyNotes[0]!, sessionOverlapNotes[1]!])[0]?.kind).toBe('window');

    // Exemptions: <= 5s overlap, costEstimated: true, zero cost
    const exemptNotes: ReleaseNoteEntry[] = [
      { id: '2026-12-06-a', date: '2026-12-06', title: 'A', items: ['A'], costCny: 20, costDetail: { sinceIso: '2026-12-06T10:00:00Z', untilIso: '2026-12-06T10:10:04Z' } },
      { id: '2026-12-06-b', date: '2026-12-06', title: 'B', items: ['B'], costCny: 20, costDetail: { sinceIso: '2026-12-06T10:10:00Z', untilIso: '2026-12-06T10:20:00Z' } },
      { id: '2026-12-06-est', date: '2026-12-06', title: 'Est', items: ['E'], costCny: 100, costEstimated: true, costDetail: { sinceIso: '2026-12-06T10:00:00Z', untilIso: '2026-12-06T10:30:00Z' } },
      { id: '2026-12-06-zero', date: '2026-12-06', title: 'Zero', items: ['Z'], costCny: 0, costDetail: { sinceIso: '2026-12-06T10:00:00Z', untilIso: '2026-12-06T10:30:00Z' } },
    ];
    expect(detectReleaseCostOverlaps(exemptNotes)).toEqual([]);

    // Validation rejects inverted claimedSessions interval
    const badDir = makeTempDir('bad-claimed');
    await expect(
      upsertReleaseNote(badDir, {
        date: '2026-12-06',
        slug: 'bad-interval',
        title: 'Bad',
        items: ['Oops'],
        costCny: 10,
        costDetail: { claimedSessions: [{ sessionId: 's1', sinceIso: '2026-12-06T10:20:00Z', untilIso: '2026-12-06T10:10:00Z' }] },
      }),
    ).rejects.toBeInstanceOf(BoundaryValidationError);
  });

  test('checkReleaseNoteGate reports uncoveredCommits and enforces overlap checks on changed or strict-cost notes', async () => {
    const repo = makeTempDir('gate-hardening');
    runTestGit(repo, ['init']);
    mkdirSync(path.join(repo, 'web', 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'web', 'src', 'App.tsx'), 'export const v = 1;\n', 'utf8');

    // Seed two pre-existing overlapping legacy notes
    await upsertReleaseNote(path.join(repo, 'release-notes'), {
      date: '2026-12-05',
      slug: 'legacy-a',
      title: 'Legacy A',
      items: ['Initial A'],
      costCny: 50,
      costDetail: { sinceIso: '2026-12-05T08:00:00Z', untilIso: '2026-12-05T09:00:00Z' },
      watermarkIso: '2026-12-05T09:00:00Z',
    });
    await upsertReleaseNote(path.join(repo, 'release-notes'), {
      date: '2026-12-05',
      slug: 'legacy-b',
      title: 'Legacy B',
      items: ['Initial B'],
      costCny: 50,
      costDetail: { sinceIso: '2026-12-05T08:30:00Z', untilIso: '2026-12-05T09:30:00Z' },
      watermarkIso: '2026-12-05T09:30:00Z',
    });
    runTestGit(repo, ['add', '.']);
    runTestGit(repo, ['commit', '-m', 'init with legacy notes']);

    // Default gate ignores unrelated pre-existing historical overlaps; strictCost catches them
    expect((await checkReleaseNoteGate({ repoRoot: repo, dir: 'release-notes', watchPaths: ['web/src'] })).ok).toBe(true);
    const strictFail = await checkReleaseNoteGate({ repoRoot: repo, dir: 'release-notes', watchPaths: ['web/src'], strictCost: true });
    expect(strictFail.ok).toBe(false);
    expect(strictFail.costOverlaps).toHaveLength(1);

    // Add 2 watched commits and 1 unwatched docs commit
    writeFileSync(path.join(repo, 'web', 'src', 'App.tsx'), 'export const v = 2;\n', 'utf8');
    runTestGit(repo, ['add', 'web/src/App.tsx']);
    runTestGit(repo, ['commit', '-m', 'feat: add billing summary']);
    const sha1 = runTestGit(repo, ['rev-parse', 'HEAD']);

    writeFileSync(path.join(repo, 'README.md'), 'docs update\n', 'utf8');
    runTestGit(repo, ['add', 'README.md']);
    runTestGit(repo, ['commit', '-m', 'docs: update readme']);

    writeFileSync(path.join(repo, 'web', 'src', 'App.tsx'), 'export const v = 3;\n', 'utf8');
    runTestGit(repo, ['add', 'web/src/App.tsx']);
    runTestGit(repo, ['commit', '-m', 'fix: align table totals']);
    const sha2 = runTestGit(repo, ['rev-parse', 'HEAD']);

    const uncoveredFail = await checkReleaseNoteGate({ repoRoot: repo, dir: 'release-notes', watchPaths: ['web/src'] });
    expect(uncoveredFail.ok).toBe(false);
    expect(uncoveredFail.uncoveredCommits).toEqual([
      { sha: sha2, subject: 'fix: align table totals' },
      { sha: sha1, subject: 'feat: add billing summary' },
    ]);

    // Adding a NEW note overlapping with legacy-b fails default gate immediately
    await upsertReleaseNote(path.join(repo, 'release-notes'), {
      date: '2026-12-06',
      slug: 'bad-overlap',
      title: 'Overlapping Update',
      items: ['Added billing summary'],
      costCny: 40,
      costDetail: {
        sinceIso: '2026-12-05T09:00:00Z',
        untilIso: '2026-12-06T10:00:00Z',
        claimedSessions: [{ sessionId: 'sess-new', sinceIso: '2026-12-05T09:00:00Z', untilIso: '2026-12-06T10:00:00Z' }],
      },
      watermarkIso: '2026-12-06T10:00:00Z',
    });
    const overlapNewFail = await checkReleaseNoteGate({ repoRoot: repo, dir: 'release-notes', watchPaths: ['web/src'] });
    expect(overlapNewFail.ok).toBe(false);
    expect(overlapNewFail.uncoveredCommits).toEqual([]);
    expect(overlapNewFail.costOverlaps).toHaveLength(1);
    expect(overlapNewFail.costOverlaps[0]?.noteB).toBe('2026-12-06-bad-overlap');
  });

  test('disjoint session claims split around excluded middle turns and legacy append preserves legacy cutoff', async () => {
    const root = makeTempDir('shipbox-dedup-r2-');
    const agyRoot = path.join(root, 'agy');
    const notesDir = path.join(root, 'release-notes');
    const cfg = createDefaultGlobalConfig();

    writeTranscript(agyRoot, 'sess-split', [
      turn('gemini-3.1-pro', '2026-12-06T10:00:00Z'),
      turn('gemini-3.1-pro', '2026-12-06T10:10:00Z'),
      turn('gemini-3.1-pro', '2026-12-06T10:20:00Z'),
      turn('gemini-3.1-pro', '2026-12-06T10:30:00Z'),
    ]);

    const middleClaim = [{ sessionId: 'sess-split', sinceIso: '2026-12-06T10:08:00Z', untilIso: '2026-12-06T10:22:00Z' }];
    const splitReport = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      sessionIds: ['sess-split'],
      excludeClaimedIntervals: middleClaim,
      adapters: { agy: { rootDirs: [agyRoot] } },
    });
    expect(splitReport.total.turns).toBe(2);
    expect(splitReport.releaseNoteCost.costDetail.claimedSessions).toEqual([
      { sessionId: 'sess-split', sinceIso: '2026-12-06T10:00:00.000Z', untilIso: '2026-12-06T10:00:00.000Z' },
      { sessionId: 'sess-split', sinceIso: '2026-12-06T10:30:00.000Z', untilIso: '2026-12-06T10:30:00.000Z' },
    ]);

    await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'mid',
      title: 'Mid',
      items: ['Mid'],
      costCny: 80,
      costDetail: { claimedSessions: middleClaim },
      watermarkIso: '2026-12-06T10:22:00Z',
    });
    await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'edges',
      title: 'Edges',
      items: ['Edges'],
      costCny: splitReport.releaseNoteCost.costCny,
      costDetail: splitReport.releaseNoteCost.costDetail,
      watermarkIso: '2026-12-06T10:30:00Z',
    });
    expect(detectReleaseCostOverlaps((await readReleaseNotes(notesDir)).notes)).toEqual([]);

    // Appending onto a legacy paid note without claimedSessions must keep its legacy cutoff intact
    const legacyDir = path.join(root, 'legacy-notes');
    await upsertReleaseNote(legacyDir, {
      date: '2026-12-06',
      slug: 'legacy-paid',
      title: 'Legacy Paid',
      items: ['Initial'],
      costCny: 50,
      costDetail: { sinceIso: '2026-12-06T09:00:00Z', untilIso: '2026-12-06T09:30:00Z' },
      watermarkIso: '2026-12-06T09:30:00Z',
    });
    const appended = await upsertReleaseNote(legacyDir, {
      date: '2026-12-06',
      slug: 'legacy-paid',
      append: true,
      items: ['Followup'],
      costCny: 25,
      costDetail: {
        sinceIso: '2026-12-06T09:40:00Z',
        untilIso: '2026-12-06T09:50:00Z',
        claimedSessions: [{ sessionId: 'sess-new', sinceIso: '2026-12-06T09:40:00Z', untilIso: '2026-12-06T09:50:00Z' }],
      },
      watermarkIso: '2026-12-06T09:50:00Z',
    });
    expect(appended.entry.costDetail?.claimedSessions).toEqual([
      { sessionId: '*', sinceIso: '2026-12-06T09:00:00.000Z', untilIso: '2026-12-06T09:30:00.000Z' },
      { sessionId: 'sess-new', sinceIso: '2026-12-06T09:40:00.000Z', untilIso: '2026-12-06T09:50:00.000Z' },
    ]);
    const afterAppendLedger = extractClaimedLedger((await readReleaseNotes(legacyDir)).notes);
    expect(afterAppendLedger.legacyWatermarkIso).toBe('2026-12-06T09:30:00.000Z');
    expect(afterAppendLedger.claimedIntervals).toEqual([
      { sessionId: 'sess-new', sinceIso: '2026-12-06T09:40:00.000Z', untilIso: '2026-12-06T09:50:00.000Z' },
    ]);
  });

  test('no-cost notes never act as legacy cutoffs while true legacy paid notes still exclude prior sessions', async () => {
    const root = makeTempDir('no-cost-blackhole');
    const agyRoot = path.join(root, 'agy');
    const notesDir = path.join(root, 'release-notes');

    initAgyDb(agyRoot, [
      ['sess-old', 'Older Paid Work', ['file:///Users/dev/demo'], '', '2026-12-06T08:30:00Z'],
      ['sess-4002', 'Active Feature Work', ['file:///Users/dev/demo'], '', '2026-12-06T10:15:00Z'],
    ]);
    // sess-old: $4/1M * 1M * 10 = ¥40.00 at 08:30Z
    writeTranscript(agyRoot, 'sess-old', [turn('gemini-3.1-pro', '2026-12-06T08:30:00Z')]);
    // sess-4002: $4/1M * 1,000,500 * 10 = ¥40.02 at 10:15Z
    writeTranscript(agyRoot, 'sess-4002', [
      { model: 'gemini-3.1-pro', input_tokens: 1_000_500, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T10:15:00Z' },
    ]);

    // 1) Write a modern --no-cost note with explicit claimedSessions: [] AFTER sess-4002
    const emptyClaimNote = await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'no-cost-explicit',
      time: '19:00',
      title: 'Copy tweak',
      items: ['Adjusted copy'],
      costDetail: { claimedSessions: [] },
      watermarkIso: '2026-12-06T12:00:00Z',
    });
    expect(emptyClaimNote.entry.costDetail?.claimedSessions).toEqual([]);

    // 2) Also include legacy --no-cost shapes: omitted claimedSessions with undefined/0 costCny (and null cast)
    await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'no-cost-legacy-omitted',
      time: '19:05',
      title: 'Legacy no-cost omitted',
      items: ['Docs'],
      watermarkIso: '2026-12-06T12:05:00Z',
    });
    await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'no-cost-legacy-zero',
      time: '19:10',
      title: 'Legacy no-cost zero',
      items: ['Zero cost'],
      costCny: 0,
      costDetail: { turns: 0, untilIso: '2026-12-06T12:10:00Z' },
      watermarkIso: '2026-12-06T12:10:00Z',
    });

    const manifestNoCost = await readReleaseNotes(notesDir);
    expect(manifestNoCost.notes.find(n => n.id === '2026-12-06-no-cost-explicit')?.costDetail?.claimedSessions).toEqual([]);

    const nullCostEntry = {
      id: '2026-12-06-no-cost-null',
      date: '2026-12-06',
      title: 'Legacy null cost',
      items: ['Null cost'],
      costCny: null as unknown as number,
      watermarkIso: '2026-12-06T12:15:00Z',
    } satisfies ReleaseNoteEntry;

    const ledgerNoCost = extractClaimedLedger([...manifestNoCost.notes, nullCostEntry]);
    expect(ledgerNoCost.legacyWatermarkIso).toBeNull();
    expect(ledgerNoCost.legacyNoteIds).toEqual([]);
    expect(ledgerNoCost.claimedIntervals).toEqual([]);

    const preserved = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      sessionIds: ['sess-4002'],
      excludeClaimedIntervals: ledgerNoCost.claimedIntervals,
      excludeLegacyBeforeIso: ledgerNoCost.legacyWatermarkIso ?? undefined,
      adapters: { agy: { rootDirs: [agyRoot] } },
    });
    expect(preserved.total.cny).toBe(40.02);
    expect(preserved.total.turns).toBe(1);

    // 3) True legacy paid note (watermarkIso set, claimedSessions omitted, costCny: 12.5) MUST still act as legacy cutoff
    await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'legacy-paid-cutoff',
      time: '17:00',
      title: 'Historical paid note',
      items: ['Shipped historical work'],
      costCny: 12.5,
      watermarkIso: '2026-12-06T09:00:00Z',
    });

    const manifestWithLegacy = await readReleaseNotes(notesDir);
    const ledgerWithLegacy = extractClaimedLedger(manifestWithLegacy.notes);
    expect(ledgerWithLegacy.legacyWatermarkIso).toBe('2026-12-06T09:00:00.000Z');
    expect(ledgerWithLegacy.legacyNoteIds).toEqual(['2026-12-06-legacy-paid-cutoff']);
    expect(detectReleaseCostOverlaps(manifestWithLegacy.notes)).toEqual([]);

    // Project-wide calculation excludes sess-old (08:30Z <= 09:00Z) and preserves sess-4002 (10:15Z > 09:00Z) = ¥40.02
    const afterLegacyReport = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      matchWorkspaces: ['demo'],
      excludeClaimedIntervals: ledgerWithLegacy.claimedIntervals,
      excludeLegacyBeforeIso: ledgerWithLegacy.legacyWatermarkIso ?? undefined,
      adapters: { agy: { rootDirs: [agyRoot] } },
    });
    expect(afterLegacyReport.total.cny).toBe(40.02);
    expect(afterLegacyReport.sessions.map(s => s.sessionId)).toEqual(['sess-4002']);

    // Legacy note with costCny omitted but positive costDetail.turns also acts as legacy cutoff
    const turnsOnlyLedger = extractClaimedLedger([
      {
        id: '2026-12-06-legacy-turns',
        date: '2026-12-06',
        title: 'Legacy turns',
        items: ['Legacy'],
        costDetail: { turns: 3, untilIso: '2026-12-06T09:30:00Z' },
        watermarkIso: '2026-12-06T09:30:00Z',
      },
    ]);
    expect(turnsOnlyLedger.legacyWatermarkIso).toBe('2026-12-06T09:30:00.000Z');
    expect(turnsOnlyLedger.legacyNoteIds).toEqual(['2026-12-06-legacy-turns']);
  });
});

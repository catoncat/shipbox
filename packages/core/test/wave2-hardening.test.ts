import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  aggregateCosts,
  BoundaryValidationError,
  checkReleaseNoteGate,
  createDefaultGlobalConfig,
  detectReleaseCostOverlaps,
  discoverAgyDirs,
  extractClaimedLedger,
  findLatestWatermark,
  isValidCalendarDate,
  isValidIsoTimestamp,
  matchesWatchPath,
  mergeClaimedSessionIntervals,
  readReleaseNotes,
  upsertReleaseNote,
} from '../src/index';
import { runTestGit, writeJsonl } from './fixtures';

const tempDirs: string[] = [];
const cfg = createDefaultGlobalConfig();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `shipbox-wave2-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function initAgySlot(
  agyRoot: string,
  rows: Array<[string, string, string[], string, string]>,
): void {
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
  const ins = db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
  for (const [id, title, uris, parent, modified] of rows) {
    ins.run(id, title, JSON.stringify(uris), parent, modified);
  }
  db.close();
}

function writeAgyTranscript(agyRoot: string, sessionId: string, rows: readonly unknown[]): void {
  writeJsonl(path.join(agyRoot, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'), rows);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 2 release gate globs, README bypass, and --no-note --strict-cost', () => {
  test('glob watchPaths match zero or more segments for /**/, leading **/, and trailing /**', async () => {
    expect(matchesWatchPath('src/index.ts', ['src/**/*.ts'])).toBe(true);
    expect(matchesWatchPath('src/a/index.ts', ['src/**/*.ts'])).toBe(true);
    expect(matchesWatchPath('src/a/b/c.ts', ['src/**/*.ts'])).toBe(true);
    expect(matchesWatchPath('src/index.js', ['src/**/*.ts'])).toBe(false);
    expect(matchesWatchPath('src-other/index.ts', ['src/**/*.ts'])).toBe(false);
    expect(matchesWatchPath('other/src/index.ts', ['src/**/*.ts'])).toBe(false);

    expect(matchesWatchPath('foo.ts', ['**/*.ts'])).toBe(true);
    expect(matchesWatchPath('a/b/foo.ts', ['**/*.ts'])).toBe(true);
    expect(matchesWatchPath('foo.js', ['**/*.ts'])).toBe(false);

    expect(matchesWatchPath('src/index.ts', ['src/**'])).toBe(true);
    expect(matchesWatchPath('src/a/b.ts', ['src/**'])).toBe(true);
    expect(matchesWatchPath('src-other/index.ts', ['src/**'])).toBe(false);

    expect(matchesWatchPath('packages/core/src/index.ts', ['packages/*/src/**/*.ts'])).toBe(true);
    expect(matchesWatchPath('packages/a/b/src/index.ts', ['packages/*/src/**/*.ts'])).toBe(false);

    const repo = makeTempDir('glob-gate');
    runTestGit(repo, ['init']);
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');
    await upsertReleaseNote(path.join(repo, 'release-notes'), {
      date: '2026-12-06',
      slug: 'init',
      title: 'Init',
      items: ['Initial'],
    });
    runTestGit(repo, ['add', '.']);
    runTestGit(repo, ['commit', '-m', 'init']);

    writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const v = 2;\n', 'utf8');
    runTestGit(repo, ['add', 'src/index.ts']);
    runTestGit(repo, ['commit', '-m', 'feat: update top-level src/index.ts']);

    const fail = await checkReleaseNoteGate({
      repoRoot: repo,
      dir: 'release-notes',
      watchPaths: ['src/**/*.ts'],
    });
    expect(fail.ok).toBe(false);
    expect(fail.changedWatchedFiles).toEqual(['src/index.ts']);
    expect(fail.uncoveredCommits).toHaveLength(1);
  });

  test('same-commit and worktree non-note files under release-notes/ cannot bypass the gate or poison watermark', async () => {
    const repo = makeTempDir('readme-bypass');
    runTestGit(repo, ['init']);
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
    await upsertReleaseNote(path.join(repo, 'release-notes'), {
      date: '2026-12-05',
      slug: 'init',
      title: 'Init',
      items: ['Initial launch'],
    });
    runTestGit(repo, ['add', '.']);
    runTestGit(repo, ['commit', '-m', 'init']);
    const initSha = runTestGit(repo, ['rev-parse', 'HEAD']);

    // Same-commit bypass attempt: touch watched file + release-notes/README.md + nested/hidden files
    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 2;\n', 'utf8');
    writeFileSync(path.join(repo, 'release-notes', 'README.md'), '# Release notes guide\n', 'utf8');
    writeFileSync(path.join(repo, 'release-notes', '.DS_Store'), 'junk', 'utf8');
    mkdirSync(path.join(repo, 'release-notes', 'sub'), { recursive: true });
    writeFileSync(
      path.join(repo, 'release-notes', 'sub', '2026-12-06-nested.json'),
      JSON.stringify({ date: '2026-12-06', title: 'Nested', items: ['x'] }),
      'utf8',
    );
    runTestGit(repo, ['add', '.']);
    runTestGit(repo, ['commit', '-m', 'feat: try bypassing with README.md']);

    const sameCommitFail = await checkReleaseNoteGate({
      repoRoot: repo,
      dir: 'release-notes',
      watchPaths: ['src/**/*.ts'],
    });
    expect(sameCommitFail.ok).toBe(false);
    expect(sameCommitFail.baseCommit).toBe(initSha);
    expect(sameCommitFail.changedWatchedFiles).toEqual(['src/app.ts']);
    expect(sameCommitFail.changedReleaseNotes).toEqual([]);
    expect(sameCommitFail.uncoveredCommits).toHaveLength(1);

    // Worktree README.md edit also cannot satisfy the gate
    writeFileSync(path.join(repo, 'release-notes', 'README.md'), '# Updated guide\n', 'utf8');
    const worktreeFail = await checkReleaseNoteGate({
      repoRoot: repo,
      dir: 'release-notes',
      watchPaths: ['src/**/*.ts'],
    });
    expect(worktreeFail.ok).toBe(false);
    expect(worktreeFail.changedReleaseNotes).toEqual([]);

    // Untracked note without commit field falls back to real note commit, NOT README.md commit
    await upsertReleaseNote(path.join(repo, 'release-notes'), {
      date: '2026-12-06',
      slug: 'real-note',
      title: 'Real Note',
      items: ['Shipped real feature'],
    });
    const wm = await findLatestWatermark(path.join(repo, 'release-notes'), { repoRoot: repo });
    expect(wm?.commit).toBe(initSha);

    const passWithRealNote = await checkReleaseNoteGate({
      repoRoot: repo,
      dir: 'release-notes',
      watchPaths: ['src/**/*.ts'],
    });
    expect(passWithRealNote.ok).toBe(true);
    expect(passWithRealNote.changedReleaseNotes).toEqual(['release-notes/2026-12-06-real-note.json']);

    // Commit real note, then delete it alongside a watched edit -> must still fail
    runTestGit(repo, ['add', '.']);
    runTestGit(repo, ['commit', '-m', 'add real note']);
    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 3;\n', 'utf8');
    unlinkSync(path.join(repo, 'release-notes', '2026-12-06-real-note.json'));
    runTestGit(repo, ['add', '-A']);
    runTestGit(repo, ['commit', '-m', 'delete note with code change']);
    const deleteFail = await checkReleaseNoteGate({
      repoRoot: repo,
      dir: 'release-notes',
      watchPaths: ['src/**/*.ts'],
    });
    expect(deleteFail.ok).toBe(false);

    // Single-commit root repo with watched file + README.md only must fail
    const singleRepo = makeTempDir('single-commit-readme');
    runTestGit(singleRepo, ['init']);
    mkdirSync(path.join(singleRepo, 'src'), { recursive: true });
    mkdirSync(path.join(singleRepo, 'release-notes'), { recursive: true });
    writeFileSync(path.join(singleRepo, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    writeFileSync(path.join(singleRepo, 'release-notes', 'README.md'), 'readme\n', 'utf8');
    runTestGit(singleRepo, ['add', '.']);
    runTestGit(singleRepo, ['commit', '-m', 'root commit without real note']);
    const rootFail = await checkReleaseNoteGate({
      repoRoot: singleRepo,
      dir: 'release-notes',
      watchPaths: ['src/**/*.ts'],
    });
    expect(rootFail.ok).toBe(false);
    expect(rootFail.changedWatchedFiles).toEqual(['src/index.ts']);
  });

  test('noNote with strictCost still enforces cost-overlap detection while bypassing missing-note failure', async () => {
    const repo = makeTempDir('no-note-strict');
    runTestGit(repo, ['init']);
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
    await upsertReleaseNote(path.join(repo, 'release-notes'), {
      date: '2026-12-05',
      slug: 'note-a',
      title: 'Note A',
      items: ['A'],
      costCny: 40,
      costDetail: {
        claimedSessions: [{ sessionId: 'sess-1', sinceIso: '2026-12-05T10:00:00Z', untilIso: '2026-12-05T10:20:00Z' }],
      },
    });
    await upsertReleaseNote(path.join(repo, 'release-notes'), {
      date: '2026-12-05',
      slug: 'note-b',
      title: 'Note B',
      items: ['B'],
      costCny: 40,
      costDetail: {
        claimedSessions: [{ sessionId: 'sess-1', sinceIso: '2026-12-05T10:10:00Z', untilIso: '2026-12-05T10:30:00Z' }],
      },
    });
    runTestGit(repo, ['add', '.']);
    runTestGit(repo, ['commit', '-m', 'init with overlapping notes']);

    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 2;\n', 'utf8');
    runTestGit(repo, ['add', 'src/app.ts']);
    runTestGit(repo, ['commit', '-m', 'internal refactor']);

    const skipOnly = await checkReleaseNoteGate({
      repoRoot: repo,
      dir: 'release-notes',
      watchPaths: ['src/**/*.ts'],
      noNote: true,
      noNoteReason: 'internal refactor',
    });
    expect(skipOnly.ok).toBe(true);
    expect(skipOnly.skipped).toBe(true);

    const strictNoNoteFail = await checkReleaseNoteGate({
      repoRoot: repo,
      dir: 'release-notes',
      watchPaths: ['src/**/*.ts'],
      noNote: true,
      noNoteReason: 'internal refactor',
      strictCost: true,
    });
    expect(strictNoNoteFail.ok).toBe(false);
    expect(strictNoNoteFail.skipped).toBe(true);
    expect(strictNoNoteFail.skipReason).toBe('internal refactor');
    expect(strictNoNoteFail.costOverlaps).toHaveLength(1);
    expect(strictNoNoteFail.uncoveredCommits).toEqual([]);

    // Remove the overlapping note; now noNote + strictCost passes despite watched edit
    unlinkSync(path.join(repo, 'release-notes', '2026-12-05-note-b.json'));
    const strictNoNotePass = await checkReleaseNoteGate({
      repoRoot: repo,
      dir: 'release-notes',
      watchPaths: ['src/**/*.ts'],
      noNote: true,
      noNoteReason: 'internal refactor',
      strictCost: true,
    });
    expect(strictNoNotePass.ok).toBe(true);
    expect(strictNoNotePass.skipped).toBe(true);
    expect(strictNoNotePass.costOverlaps).toEqual([]);
  });
});

describe('Wave 2 multi-slot AGY scanner and symlink discovery', () => {
  test('merges turns across distinct physical slots with colliding conversation_id without double-counting symlinks', async () => {
    const root = makeTempDir('multi-slot-dup');
    const slot1 = path.join(root, 'slot-1');
    const slot2 = path.join(root, 'slot-2');
    const slot3 = path.join(root, 'slot-3');
    const slot1Symlink = path.join(root, 'slot-1-link');

    initAgySlot(slot1, [
      ['conv-shared', '', ['file:///Users/dev/demo-repo'], '', '2026-12-06T10:00:00+08:00'],
    ]);
    writeAgyTranscript(slot1, 'conv-shared', [
      { model: 'gemini-3.1-pro', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T10:00:00+08:00' },
    ]);

    initAgySlot(slot2, [
      ['conv-shared', 'Continued in Slot 2', ['file:///Users/dev/demo-repo-extra'], '', '2026-12-06T03:00:00Z'],
    ]);
    writeAgyTranscript(slot2, 'conv-shared', [
      { model: 'gemini-2.5-pro', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T03:00:00Z' },
    ]);

    // Slot 3 has a symlinked brain dir pointing directly to slot 1's transcript -> must NOT double-count!
    mkdirSync(path.join(slot3, 'brain'), { recursive: true });
    symlinkSync(path.join(slot1, 'brain', 'conv-shared'), path.join(slot3, 'brain', 'conv-shared'));
    // Symlink to slot 1 root -> must NOT double-count!
    symlinkSync(slot1, slot1Symlink);

    const report = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      matchWorkspaces: ['demo-repo'],
      adapters: { agy: { rootDirs: [slot1, slot2, slot3, slot1Symlink] } },
    });

    // Slot 1: gemini-3.1-pro 1M (>200K: $4 * 10 = ¥40) + Slot 2: gemini-2.5-pro 1M (>200K: $2.5 * 10 = ¥25) = ¥65, 2 turns
    expect(report.total.turns).toBe(2);
    expect(report.total.cny).toBe(65);
    expect(report.sessions).toHaveLength(1);
    expect(report.sessions[0]?.title).toBe('Continued in Slot 2');
    expect(report.sessions[0]?.workspacePaths).toEqual(['/Users/dev/demo-repo', '/Users/dev/demo-repo-extra']);
    expect(report.releaseNoteCost.costDetail.sinceIso).toBe('2026-12-06T02:00:00.000Z');
    expect(report.releaseNoteCost.costDetail.untilIso).toBe('2026-12-06T03:00:00.000Z');
    expect(report.releaseNoteCost.costDetail.claimedSessions).toEqual([
      { sessionId: 'conv-shared', sinceIso: '2026-12-06T02:00:00.000Z', untilIso: '2026-12-06T03:00:00.000Z' },
    ]);
  });

  test('discoverAgyDirs follows symlinked ~/.agy-* dirs and deduplicates identical realpaths', async () => {
    const root = makeTempDir('symlink-slots');
    const fakeHome = path.join(root, 'home');
    const externalSlot = path.join(root, 'external-vol', 'agy-11');
    const regularFile = path.join(root, 'not-a-dir.txt');
    mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
    mkdirSync(path.join(externalSlot, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(regularFile, 'hi', 'utf8');

    initAgySlot(path.join(fakeHome, '.gemini', 'antigravity-cli'), [
      ['sess-default', 'Default Slot', ['file:///Users/dev/demo'], '', '2026-12-06T01:00:00Z'],
    ]);
    writeAgyTranscript(path.join(fakeHome, '.gemini', 'antigravity-cli'), 'sess-default', [
      { model: 'gemini-3.1-pro', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T01:00:00Z' },
    ]);

    initAgySlot(path.join(externalSlot, '.gemini', 'antigravity-cli'), [
      ['sess-ext', 'External Slot', ['file:///Users/dev/demo'], '', '2026-12-06T02:00:00Z'],
    ]);
    writeAgyTranscript(path.join(externalSlot, '.gemini', 'antigravity-cli'), 'sess-ext', [
      { model: 'gemini-2.5-pro', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T02:00:00Z' },
    ]);

    symlinkSync(externalSlot, path.join(fakeHome, '.agy-11'));
    symlinkSync(externalSlot, path.join(fakeHome, '.agy-12-dup'));
    symlinkSync(fakeHome, path.join(fakeHome, '.agy-loop-default'));
    symlinkSync(path.join(root, 'does-not-exist'), path.join(fakeHome, '.agy-broken'));
    symlinkSync(regularFile, path.join(fakeHome, '.agy-file'));

    const discovered = discoverAgyDirs(undefined, fakeHome);
    expect(discovered.map(d => d.slot)).toEqual(['default', 'agy-11']);

    const report = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      matchWorkspaces: ['demo'],
      adapters: { agy: { homeDir: fakeHome } },
    });
    expect(report.total.turns).toBe(2);
    expect(report.total.cny).toBe(65);
    expect(report.sessions.map(s => s.sessionId).sort()).toEqual(['sess-default', 'sess-ext']);
  });
});

describe('Wave 2 mixed-timezone ISO normalization and strict calendar date validation', () => {
  test('mixed-timezone turns across AGY/Claude/Codex preserve chronological sinceIso <= untilIso in canonical UTC', async () => {
    const root = makeTempDir('mixed-tz');
    const claudeDir = path.join(root, 'claude');
    const codexDir = path.join(root, 'codex');

    writeJsonl(path.join(claudeDir, 'proj', 'claude-tz.jsonl'), [
      { type: 'user', cwd: '/Users/dev/tz-app', sessionId: 'claude-tz', timestamp: '2026-12-06T10:00:00+08:00', message: { role: 'user', content: 'TZ test' } },
      {
        type: 'assistant',
        cwd: '/Users/dev/tz-app',
        sessionId: 'claude-tz',
        timestamp: '2026-12-06T10:00:00+08:00',
        message: { id: 'msg_1', model: 'claude-opus-4-6', usage: { input_tokens: 500_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } },
      },
      {
        type: 'assistant',
        cwd: '/Users/dev/tz-app',
        sessionId: 'claude-tz',
        timestamp: '2026-12-06T03:00:00Z',
        message: { id: 'msg_1', model: 'claude-opus-4-6', usage: { input_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } },
      },
    ]);

    writeJsonl(path.join(codexDir, '2026', '12', '06', 'rollout-tz.jsonl'), [
      { type: 'session_meta', timestamp: '2026-12-06T09:30:00+08:00', payload: { id: 'codex-tz', cwd: '/Users/dev/tz-app' } },
      { type: 'turn_context', timestamp: '2026-12-06T09:30:01+08:00', payload: { cwd: '/Users/dev/tz-app', model: 'gpt-5' } },
      {
        type: 'event_msg',
        timestamp: '2026-12-06T09:30:05+08:00',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 } } },
      },
    ]);

    const report = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['claude', 'codex'],
      matchWorkspaces: ['tz-app'],
      adapters: { claude: { projectsDir: claudeDir }, codex: { sessionsDir: codexDir } },
    });

    // codex 09:30:05+08:00 = 01:30:05Z (earliest), claude 03:00:00Z (latest)
    expect(report.releaseNoteCost.costDetail.sinceIso).toBe('2026-12-06T01:30:05.000Z');
    expect(report.releaseNoteCost.costDetail.untilIso).toBe('2026-12-06T03:00:00.000Z');
    expect(report.releaseNoteCost.costDetail.claimedSessions).toEqual([
      { sessionId: 'claude-tz', sinceIso: '2026-12-06T03:00:00.000Z', untilIso: '2026-12-06T03:00:00.000Z' },
      { sessionId: 'codex-tz', sinceIso: '2026-12-06T01:30:05.000Z', untilIso: '2026-12-06T01:30:05.000Z' },
    ]);

    // Release note upsert/merge/ledger normalize mixed-TZ timestamps and reject inverted ones
    const notesDir = makeTempDir('tz-notes');
    const created = await upsertReleaseNote(notesDir, {
      date: '2026-12-06',
      slug: 'tz-note',
      title: 'TZ Note',
      items: ['A'],
      costCny: 40,
      costDetail: {
        sinceIso: '2026-12-06T10:00:00+08:00',
        untilIso: '2026-12-06T03:00:00Z',
        claimedSessions: [
          { sessionId: 's1', sinceIso: '2026-12-06T10:00:00+08:00', untilIso: '2026-12-06T03:00:00Z' },
        ],
      },
      watermarkIso: '2026-12-06T11:00:00+08:00',
    });
    expect(created.entry.costDetail?.sinceIso).toBe('2026-12-06T02:00:00.000Z');
    expect(created.entry.costDetail?.untilIso).toBe('2026-12-06T03:00:00.000Z');
    expect(created.entry.watermarkIso).toBe('2026-12-06T03:00:00.000Z');
    expect(created.entry.costDetail?.claimedSessions).toEqual([
      { sessionId: 's1', sinceIso: '2026-12-06T02:00:00.000Z', untilIso: '2026-12-06T03:00:00.000Z' },
    ]);

    await expect(
      upsertReleaseNote(notesDir, {
        date: '2026-12-06',
        slug: 'inverted-tz',
        title: 'Inverted',
        items: ['Bad'],
        costCny: 10,
        costDetail: {
          sinceIso: '2026-12-06T12:00:00+08:00', // 04:00Z
          untilIso: '2026-12-06T03:00:00Z',      // 03:00Z -> inverted!
        },
      }),
    ).rejects.toBeInstanceOf(BoundaryValidationError);

    const merged = mergeClaimedSessionIntervals([
      { sessionId: 's1', sinceIso: '2026-12-06T10:00:00+08:00', untilIso: '2026-12-06T02:30:00Z' },
      { sessionId: 's1', sinceIso: '2026-12-06T10:20:00+08:00', untilIso: '2026-12-06T03:00:00Z' },
    ]);
    expect(merged).toEqual([
      { sessionId: 's1', sinceIso: '2026-12-06T02:00:00.000Z', untilIso: '2026-12-06T03:00:00.000Z' },
    ]);

    const ledger = extractClaimedLedger((await readReleaseNotes(notesDir)).notes);
    expect(ledger.claimedIntervals).toEqual([
      { sessionId: 's1', sinceIso: '2026-12-06T02:00:00.000Z', untilIso: '2026-12-06T03:00:00.000Z' },
    ]);
    expect(
      detectReleaseCostOverlaps([
        created.entry,
        {
          id: '2026-12-06-tz-other',
          date: '2026-12-06',
          title: 'Other',
          items: ['B'],
          costCny: 20,
          costDetail: {
            claimedSessions: [
              { sessionId: 's1', sinceIso: '2026-12-06T10:30:00+08:00', untilIso: '2026-12-06T11:30:00+08:00' },
            ],
          },
        },
      ]),
    ).toHaveLength(1);
  });

  test('strictly enforces zero-padded YYYY-MM-DD calendar dates and rejects rolled-over timestamps', async () => {
    expect(isValidCalendarDate('2026-01-05')).toBe(true);
    expect(isValidCalendarDate('2024-02-29')).toBe(true);
    expect(isValidCalendarDate('2026-12-31')).toBe(true);

    expect(isValidCalendarDate('2026-1-5')).toBe(false);
    expect(isValidCalendarDate('2026-01-5')).toBe(false);
    expect(isValidCalendarDate('2026-1-05')).toBe(false);
    expect(isValidCalendarDate('26-01-05')).toBe(false);
    expect(isValidCalendarDate('2026-02-29')).toBe(false);
    expect(isValidCalendarDate('2026-02-30')).toBe(false);
    expect(isValidCalendarDate('2026-04-31')).toBe(false);
    expect(isValidCalendarDate('2026-00-10')).toBe(false);
    expect(isValidCalendarDate('2026-13-01')).toBe(false);
    expect(isValidCalendarDate('0000-01-01')).toBe(false);

    expect(isValidIsoTimestamp('2026-12-06T10:00:00+08:00')).toBe(true);
    expect(isValidIsoTimestamp('2026-12-06T02:00:00.000Z')).toBe(true);
    expect(isValidIsoTimestamp('2026-02-30T10:00:00Z')).toBe(false);
    expect(isValidIsoTimestamp('2026-1-5')).toBe(false);
    expect(isValidIsoTimestamp('2026-1-5T10:00:00Z')).toBe(false);
    expect(isValidIsoTimestamp('Dec 6, 2026')).toBe(false);

    const dir = makeTempDir('strict-date');
    await expect(
      upsertReleaseNote(dir, { date: '2026-1-5', slug: 'unpadded', title: 'Bad', items: ['x'] }),
    ).rejects.toBeInstanceOf(BoundaryValidationError);
    await expect(
      upsertReleaseNote(dir, { date: '2026-02-30', slug: 'feb30', title: 'Bad', items: ['x'] }),
    ).rejects.toBeInstanceOf(BoundaryValidationError);
    await expect(
      upsertReleaseNote(dir, {
        date: '2026-12-06',
        slug: 'bad-wm',
        title: 'Bad WM',
        items: ['x'],
        watermarkIso: '2026-02-30T10:00:00Z',
      }),
    ).rejects.toBeInstanceOf(BoundaryValidationError);
  });
});

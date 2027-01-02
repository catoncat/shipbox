import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  aggregateCosts, BoundaryValidationError, computeTurnUsd, createDefaultGlobalConfig,
  detectReleaseCostOverlaps, discoverAgyDirs, extractClaimedLedger, isoToLocalDay,
  mergeClaimedSessionIntervals, readReleaseNotes, resolvePrice, upsertReleaseNote,
  type AggregateCostsOptions, type ReleaseNoteEntry,
} from '../src/index';
import { date, note, sandbox } from './fixtures';

// Cost fixtures must never enumerate the developer's archived accounts.
const archiveDirs = process.env.AGY_COST_EXTRA_DIRS;
beforeAll(() => { delete process.env.AGY_COST_EXTRA_DIRS; });
afterAll(() => {
  if (archiveDirs !== undefined) process.env.AGY_COST_EXTRA_DIRS = archiveDirs;
});

const config = createDefaultGlobalConfig();
const utc = (time: string) => `${date}T${time}:00.000Z`;
const windowAt = (start: string, end = start) => ({ sinceIso: utc(start), untilIso: utc(end) });
const claim = (sessionId: string, start: string, end = start) => ({ sessionId, ...windowAt(start, end) });

function jsonl(file: string, rows: object[]) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

function turn(time: string, model = 'gemini-3.1-pro', input_tokens = 1_000_000) {
  const created_at = time.includes('T') ? time : utc(time);
  return { created_at, model, input_tokens, cache_read_tokens: 0, output_tokens: 0 };
}

type Session = { id: string; turns: ReturnType<typeof turn>[]; parent?: string; workspace?: string };

function slot(root: string, sessions: Session[], parents: [string, string][] = []) {
  mkdirSync(root, { recursive: true });
  const db = new Database(path.join(root, 'conversation_summaries.db'));
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
        parent_conversation_id TEXT, last_modified_time TEXT);
      CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT);
    `);
    const insert = db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
    for (const { id, turns, parent = '', workspace = parent ? '' : 'demo' } of sessions) {
      const paths = workspace ? [`file:///home/dev/${encodeURIComponent(workspace)}`] : [];
      insert.run(id, id, JSON.stringify(paths), parent, turns.at(-1)!.created_at);
      jsonl(path.join(root, 'brain', id, '.system_generated/logs/transcript.jsonl'), turns);
    }
    for (const pair of parents) db.query('INSERT INTO conversation_parents VALUES (?, ?)').run(...pair);
  } finally {
    db.close();
  }
}

test('billing applies the active schedule and includes cache reads and writes in the long-context threshold', () => {
  const opus = resolvePrice('gateway/auto-claude-opus-4-6', date, config);
  const usage = { inputTokens: 100_000, cacheReadTokens: 50_000, cacheWriteTokens: 50_000, outputTokens: 100_000 };
  expect(computeTurnUsd(usage, opus)).toBeCloseTo(3.3375, 6);
  expect(computeTurnUsd({ ...usage, inputTokens: 100_001 }, opus)).toBeCloseTo(5.42501, 6);
  const schedule = (effectiveFrom: string, rate: number) => ({
    effectiveFrom, inputUsdPer1m: rate, cacheReadUsdPer1m: rate / 10, outputUsdPer1m: rate * 5,
    longContextThreshold: 200_000, longContextInputUsdPer1m: rate * 2, longContextOutputUsdPer1m: rate * 7.5,
  });
  const schedules = [schedule('2026-01-01', 2), schedule('2026-12-01', 4)];
  const custom = { ...config, models: [{ match: 'scheduled', label: 'Scheduled', schedules }] };
  const price = (time: string) => resolvePrice('scheduled-pro', isoToLocalDay(time), custom);
  expect(price('2026-11-30T15:59:59Z')).toMatchObject({ inputUsdPer1m: 2, longContextOutputUsdPer1m: 15 });
  expect(price('2026-11-30T16:00:00Z')).toMatchObject({ inputUsdPer1m: 4, longContextOutputUsdPer1m: 30 });
});

test('one project combines descendants and distinct provider streams once, with a UTC watermark and one baseline', async () => {
  using fx = sandbox();
  slot(fx.file('agy'), [
    { id: 'root', workspace: 'demo app', turns: [turn('2026-11-30T15:00:00Z'), turn('2026-11-30T16:30:00Z')] },
    { id: 'child', parent: 'root', turns: [turn('02:00', 'gemini-2.5-pro')] },
    { id: 'grand', workspace: '', turns: [turn('04:00', 'mystery')] },
  ], [['grand', 'child']]);
  fx.write('broken/conversation_summaries.db', 'not sqlite');
  const cwd = '/home/dev/demo app';
  const claude = (timestamp: string, output_tokens: number) => ({
    type: 'assistant', sessionId: 'claude', cwd, timestamp,
    message: {
      id: 'stream1', model: 'gateway/auto/claude-opus-4-6',
      usage: { input_tokens: 500_000, cache_creation_input_tokens: 1_000_000, output_tokens },
    },
  });
  jsonl(fx.file('claude/project/claude.jsonl'), [
    { type: 'user', cwd, sessionId: 'claude', timestamp: utc('03:00'), message: { content: 'Build billing' } },
    claude('2026-12-06T03:05:00Z', 100_000), claude('2026-12-06T03:05:02Z', 200_000),
  ]);
  const usage = { input_tokens: 1_500_000, cached_input_tokens: 500_000, reasoning_output_tokens: 200_000 };
  const payload = { type: 'token_count', info: { last_token_usage: usage, total_token_usage: usage } };
  jsonl(fx.file('codex/2026/12/06/rollout-1.jsonl'), [
    { type: 'session_meta', timestamp: utc('03:10'), payload: { id: 'codex', cwd } },
    { type: 'turn_context', timestamp: utc('03:11'), payload: { cwd, model: 'gpt-5-codex' } },
    { type: 'event_msg', timestamp: '2026-12-06T11:15:00+08:00', payload },
    { type: 'event_msg', timestamp: '2026-12-06T11:15:01+08:00', payload },
  ]);
  const report = (extra: AggregateCostsOptions = {}) => aggregateCosts({
    config, usdToCny: 10, matchWorkspaces: ['demo app'], historicalBaselineCny: 50, ...extra,
    adapters: {
      agy: { rootDirs: [fx.file('agy'), fx.file('broken')] },
      claude: { projectsDir: fx.file('claude') }, codex: { sessionsDir: fx.file('codex') }, pi: { sessionsDir: fx.file('pi') },
    },
  });
  const full = await report();
  expect(full.byAgent).toMatchObject({
    agy: { turns: 4, usd: 16.5 },
    claude: { turns: 1, outputTokens: 200_000, cacheWriteTokens: 1_000_000, usd: 25 },
    codex: { turns: 1, inputTokens: 1_000_000, cacheReadTokens: 500_000, usd: 4.625 },
  });
  expect(full.unmatchedModels).toEqual(['mystery']);
  expect(full.warnings.length).toBeGreaterThan(0);
  expect(full.grandTotalCny).toBe(511.25);
  expect(full.releaseNoteCost.costDetail.models?.map(m => m.cny)).toEqual([250, 80, 60, 46.25, 25]);
  expect(full.releaseNoteCost.costDetail.claimedSessions).toContainEqual(claim('codex', '03:15'));
  const delta = await report({ sinceIso: '2026-12-06T03:05:02Z' });
  expect(delta).toMatchObject({ total: { turns: 2, usd: 10.625 }, historicalBaselineCny: 0, grandTotalCny: 106.25 });
  const parent = await report({ agents: ['agy'], sessionIds: ['root'], includeChildren: false });
  expect(parent.total).toMatchObject({ turns: 2, usd: 8 });
});

test('release costs distinguish unmatched models and keep unsafe identifiers out of model names', async () => {
  using fx = sandbox();
  const pathModel = '/private/test/PrivateModel';
  const urlModel = 'https://user:password@example.test/PrivateModel';
  const tokenModel = 'sk-test-credential';
  slot(fx.file('agy'), [{ id: 'session', turns: [
    turn('01:00', 'Mystery-XL-2027', 100_000),
    turn('01:01', 'Mystery-XL-2027', 100_000),
    turn('01:02', 'mystery-v2', 100_000),
    turn('01:03', 'gpt-5-preview', 100_000),
    turn('01:04', 'unknown', 100_000),
    turn('01:05', pathModel, 100_000),
    turn('01:06', urlModel, 100_000),
    turn('01:07', tokenModel, 100_000),
    turn('01:08', '', 100_000),
  ] }]);
  const report = (pricing = config) => aggregateCosts({
    config: pricing, usdToCny: 10, agents: ['agy'], adapters: { agy: { rootDirs: [fx.file('agy')] } },
  });
  const result = await report();
  expect(result.unmatchedModels).toEqual([pathModel, 'Mystery-XL-2027', urlModel, 'mystery-v2', tokenModel, 'unknown']);
  expect(result.releaseNoteCost.costCny).toBe(23.5);
  const notes = fx.file('release-notes');
  await upsertReleaseNote(notes, { ...note('estimated-models'), ...result.releaseNoteCost });
  expect((await readReleaseNotes(notes)).notes[0]?.costDetail?.models).toEqual([
    { name: 'Unspecified model (Estimated)', cny: 12 },
    { name: 'Mystery-XL-2027 (Estimated)', cny: 6 },
    { name: 'mystery-v2 (Estimated)', cny: 3 },
    { name: 'GPT-5', cny: 2.5 },
  ]);

  const custom = { ...config, fallbackModel: { ...config.fallbackModel, label: 'Custom rate', inputUsdPer1m: 5 } };
  const customResult = await report(custom);
  expect(customResult.releaseNoteCost.costDetail.models).toEqual([
    { name: 'Custom rate', cny: 35 },
    { name: 'GPT-5', cny: 2.5 },
  ]);
  expect(customResult.unmatchedModels).toEqual(result.unmatchedModels);
  expect(resolvePrice('mystery-v2', date, custom)).toMatchObject({ label: 'Custom rate', matched: false });
  expect(resolvePrice('gpt-5-preview', date, custom)).toMatchObject({ label: 'GPT-5', matched: true });
});

test('retired and linked accounts merge copies, retaining distinct turns and explicitly selected children', async () => {
  using fx = sandbox();
  const homeDir = fx.file('home');
  const archive = fx.file('archive');
  const shared = { ...turn('01:00'), step_index: 1 };
  slot(fx.file('home/.gemini/antigravity-cli'), [
    { id: 'shared', turns: [shared] },
    { id: '6cd0c024-full', workspace: 'sandbox', turns: [turn('02:00')] },
    { id: 'worker', parent: '6cd0c024-full', turns: [turn('02:05', 'gemini-2.5-pro')] },
  ]);
  slot(fx.file('archive/agy-2/.gemini/antigravity-cli'), [
    { id: 'shared', workspace: 'demo-extra', turns: [shared, { ...turn('01:05'), step_index: 2 }] },
  ]);
  slot(fx.file('outside/.gemini/antigravity-cli'), [{ id: 'other', turns: [turn('01:15')] }]);
  for (const alias of ['.agy-11', '.agy-12']) symlinkSync(fx.file('outside'), fx.file('home', alias));
  symlinkSync(homeDir, fx.file('home/.agy-loop'));
  symlinkSync(fx.file('missing'), fx.file('home/.agy-broken'));
  expect(discoverAgyDirs(undefined, homeDir, [archive]).map(d => d.slot)).toEqual(['default', 'agy-11', 'archive:agy-2']);
  const report = await aggregateCosts({
    config: { ...config, agyExtraDirs: [archive] }, usdToCny: 10, agents: ['agy'],
    matchWorkspaces: ['demo'], excludeWorkspaces: ['sandbox'], includeSessions: ['6cd0c024'],
    adapters: { agy: { homeDir } },
  });
  expect(report.total).toMatchObject({ turns: 5, cny: 185 });
  expect(report.sessions.find(s => s.sessionId === 'shared')).toMatchObject({
    workspacePaths: ['/home/dev/demo', '/home/dev/demo-extra'], turns: 2,
  });
  expect(report.sessions.find(s => s.sessionId === '6cd0c024-full')?.childCount).toBe(1);
});

test('Amp exports only named threads, with independent cache prices and incremental claims', async () => {
  const id = 'T-11111111-2222-7333-8444-555555555555';
  const usage = (model: string, time: string, input: number, read: number, write: number, output: number) => ({
    role: 'assistant', usage: {
      model, timestamp: utc(time), inputTokens: input, cacheReadInputTokens: read,
      cacheCreationInputTokens: write, outputTokens: output,
    },
  });
  const messages = [
    usage('claude-opus-4-6', '10:00', 1000, 100_000, 20_000, 5000),
    usage('codex/gpt-5', '10:30', 2000, 40_000, 0, 1000),
  ];
  const calls: string[] = [];
  const options: AggregateCostsOptions = {
    config, agents: ['amp'], adapters: { amp: { exportThread: threadId => {
      calls.push(threadId);
      const trees = [{ uri: 'file:///home/dev/demo', repository: { url: 'https://github.com/acme/hub.git' } }];
      return { id, title: 'setup', env: { initial: { trees } }, messages };
    } } },
  };
  expect((await aggregateCosts(options)).total.turns).toBe(0);
  const first = await aggregateCosts({ ...options, sessionIds: [id, 'not-amp'] });
  expect(calls).toEqual([id]);
  expect(first.total).toMatchObject({ turns: 2, usd: 0.33 });
  expect(first.sessions[0]?.workspacePaths).toContain('https://github.com/acme/hub');
  const claims = first.releaseNoteCost.costDetail.claimedSessions;
  expect(claims).toEqual([claim(id, '10:00', '10:30')]);
  messages.push(usage('claude-opus-4-6', '11:00', 0, 0, 0, 1000));
  const second = await aggregateCosts({ ...options, sessionIds: [id], excludeClaimedIntervals: claims });
  expect(second.total).toMatchObject({ turns: 1, usd: 0.025 });
});

function ledgerFixture(root: string) {
  const notes = path.join(root, 'release-notes');
  const manifest = () => readReleaseNotes(notes);
  const ledger = async () => extractClaimedLedger((await manifest()).notes);
  async function unclaimed(sessionIds?: string[]) {
    const { claimedIntervals, legacyWatermarkIso } = await ledger();
    return aggregateCosts({
      config, usdToCny: 10, agents: ['agy'], adapters: { agy: { rootDirs: [root] } },
      sessionIds,
      excludeClaimedIntervals: claimedIntervals, excludeLegacyBeforeIso: legacyWatermarkIso ?? undefined,
    });
  }
  return { notes, manifest, ledger, unclaimed };
}

test('overlapping releases partition by session, including children and late turns in an existing session', async () => {
  using fx = sandbox();
  const { notes, manifest, unclaimed } = ledgerFixture(fx.dir);
  const first = { id: 'session-a', turns: [turn('10:00'), turn('10:20')] };
  slot(fx.dir, [
    first,
    { id: 'child-a', parent: first.id, turns: [turn('10:15', 'gemini-2.5-pro')] },
    { id: 'session-b', turns: [turn('10:05'), turn('10:25')] },
    { id: 'child-b', parent: 'session-b', turns: [turn('10:22', 'gemini-2.5-pro')] },
  ]);
  expect((await unclaimed()).total.cny).toBe(210);
  const a = await unclaimed([first.id]);
  expect(a.releaseNoteCost.costDetail.claimedSessions).toEqual([
    claim('child-a', '10:15'), claim('session-a', '10:00', '10:20'),
  ]);
  await upsertReleaseNote(notes, { ...note('a'), ...a.releaseNoteCost, watermarkIso: utc('10:20') });
  const b = await unclaimed();
  expect(b.total).toMatchObject({ cny: 105, turns: 3 });
  await upsertReleaseNote(notes, { ...note('b'), ...b.releaseNoteCost });
  expect((await unclaimed()).total.turns).toBe(0);

  jsonl(fx.file('brain', first.id, '.system_generated/logs/transcript.jsonl'), [...first.turns, turn('10:40')]);
  const late = await unclaimed();
  expect(late.releaseNoteCost.costDetail.claimedSessions).toEqual([claim(first.id, '10:40')]);
  await upsertReleaseNote(notes, { ...note('late'), ...late.releaseNoteCost });
  const result = await manifest();
  expect(result.totalCostCny).toBe(250);
  expect(detectReleaseCostOverlaps(result.notes)).toEqual([]);
});

test('a claimed middle interval splits billing on both sides; free notes never advance the paid cutoff', async () => {
  using fx = sandbox();
  const { notes, ledger, unclaimed } = ledgerFixture(fx.dir);
  const id = 'session';
  slot(fx.dir, [{ id: 'old', turns: [turn('08:30')] }]);
  // A fresh transcript may exist before the provider indexes it in SQLite.
  jsonl(fx.file('brain', id, '.system_generated/logs/transcript.jsonl'), [
    turn('10:00'), turn('10:10'), turn('10:20'), turn('10:30', 'gemini-3.1-pro', 1_000_500),
  ]);
  await upsertReleaseNote(notes, { ...note('free'), costDetail: { claimedSessions: [] }, watermarkIso: utc('12:00') });
  await upsertReleaseNote(notes, { ...note('zero'), costCny: 0, costDetail: { turns: 0, untilIso: utc('12:10') } });
  expect(await ledger()).toEqual({ legacyWatermarkIso: null, claimedIntervals: [], legacyNoteIds: [], claimedNoteIds: [] });
  expect((await unclaimed()).total.cny).toBe(200.02);
  await upsertReleaseNote(notes, { ...note('paid'), costCny: 40, watermarkIso: utc('09:30') });
  const middle = claim(id, '10:08', '10:22');
  await upsertReleaseNote(notes, { ...note('middle'), costCny: 80, costDetail: { claimedSessions: [middle] } });
  expect(await ledger()).toMatchObject({ legacyWatermarkIso: utc('09:30'), claimedIntervals: [middle] });
  const result = await unclaimed();
  expect(result.total).toMatchObject({ turns: 2, cny: 80.02 });
  expect(result.releaseNoteCost.costDetail.claimedSessions).toEqual([claim(id, '10:00'), claim(id, '10:30')]);
  await upsertReleaseNote(notes, { ...note('split'), ...result.releaseNoteCost });
  expect((await unclaimed()).total.turns).toBe(0);
});

test('claim audit distinguishes real overlaps from adjacent times, estimates and different sessions', async () => {
  const paid = (id: string, start: string, end: string, sessionId?: string): ReleaseNoteEntry => ({
    id, date, title: id, items: [id], costCny: 10,
    costDetail: sessionId ? { claimedSessions: [claim(sessionId, start, end)] } : windowAt(start, end),
  });
  const a = paid('a', '10:00', '10:20', 'shared');
  const b = paid('b', '10:15', '10:30', 'shared');
  const old = paid('old', '10:15', '10:30');
  expect(detectReleaseCostOverlaps([a, b])).toMatchObject([
    { kind: 'session', sessionId: 'shared', overlapWindow: { overlapMs: 300_000 } },
  ]);
  expect(detectReleaseCostOverlaps([a, old])[0]?.kind).toBe('window');
  const free = { ...old, costCny: undefined, costDetail: { ...old.costDetail, claimedSessions: [] } };
  expect(detectReleaseCostOverlaps([a, { ...b, costEstimated: true }, { ...old, costCny: 0 }, free])).toEqual([]);
  expect(detectReleaseCostOverlaps([a, paid('c', '10:00', '10:30', 'other')])).toEqual([]);
  const edge = {
    ...paid('edge', '10:00', '10:15'),
    costDetail: { sinceIso: utc('10:00'), untilIso: '2026-12-06T10:15:04Z' },
  };
  expect(detectReleaseCostOverlaps([edge, old])).toEqual([]);
  const zoned = { ...claim('s', '02:00', '02:30'), sinceIso: '2026-12-06T10:00:00+08:00' };
  expect(mergeClaimedSessionIntervals([zoned, claim('s', '02:20', '03:00')])).toEqual([claim('s', '02:00', '03:00')]);
  using fx = sandbox();
  const invalid = { ...zoned, untilIso: utc('01:30') };
  await expect(upsertReleaseNote(fx.dir, {
    ...note('inverted'), costCny: 1, costDetail: { claimedSessions: [invalid] },
  })).rejects.toBeInstanceOf(BoundaryValidationError);
});

test('Codex switches workspaces and project assignments without claiming the intervening turns', async () => {
  using fx = sandbox();
  const sessionId = 'move';
  jsonl(fx.file('codex/move.jsonl'), [
    { type: 'session_meta', payload: { id: sessionId, cwd: '/first' } },
    ...['first', 'shared', 'first', 'first'].flatMap((dir, i) => [
      { type: 'turn_context', payload: { cwd: `/${dir}`, model: 'gpt-5' } },
      { timestamp: utc(`0${i}:00`), usage: { input_tokens: 1000 } },
    ]),
  ]);
  const opts: AggregateCostsOptions = {
    agents: ['codex'], adapters: { codex: { sessionsDir: fx.file('codex') } },
    config: { ...config, projectWindows: [{ ...claim(sessionId, '02:00'), project: 'second' }] },
  };
  const project = (name: string) => aggregateCosts({ ...opts, project: name, matchWorkspaces: [name] });
  const first = await project('first');
  expect(first.total.turns).toBe(2);
  expect(first.releaseNoteCost.costDetail.claimedSessions).toEqual([claim(sessionId, '00:00'), claim(sessionId, '03:00')]);
  expect((await project('shared')).total.turns).toBe(1);
  expect((await project('second')).total.turns).toBe(1);
  expect((await aggregateCosts({ ...opts, sessionIds: [sessionId] })).total.turns).toBe(4);
});

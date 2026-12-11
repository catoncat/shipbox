import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  aggregateCosts,
  BoundaryValidationError,
  checkReleaseNoteGate,
  computeTurnUsd,
  createDefaultGlobalConfig,
  createShipboxReleaseNotesPlugin,
  discoverAgyDirs,
  findLatestWatermark,
  findRepoConfig,
  isoToLocalDay,
  loadGlobalConfig,
  normalizeModelName,
  readReleaseNotes,
  resolvePrice,
  resolveProjectBinding,
  SHIPBOX_DEV_NOTES_PATH,
  upsertReleaseNote,
} from '../src/index';
import { Database } from 'bun:sqlite';
import { buildMultiAgentFixtures, runTestGit, writeJsonl } from './fixtures';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `shipbox-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('pricing and model normalization', () => {
  const cfg = createDefaultGlobalConfig();

  test('strips gateway prefixes and prices cache write tokens on Claude models', () => {
    expect(normalizeModelName('custom-gateway/auto/claude-opus-4-6')).toBe('claude-opus-4-6');
    expect(normalizeModelName('proxy-route/claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
    expect(normalizeModelName('group/auto-claude-opus-4-6')).toBe('claude-opus-4-6');

    const opus = resolvePrice('custom-gateway/auto/claude-opus-4-6', '2026-12-06', cfg);
    expect(opus).toEqual({
      label: 'Claude Opus 4.6',
      inputUsdPer1m: 5.0,
      cacheReadUsdPer1m: 0.5,
      cacheWriteUsdPer1m: 6.25,
      outputUsdPer1m: 25.0,
      longContextThreshold: 200_000,
      longContextInputUsdPer1m: 10.0,
      longContextCacheReadUsdPer1m: 1.0,
      longContextCacheWriteUsdPer1m: 12.5,
      longContextOutputUsdPer1m: 37.5,
      matched: true,
    });
    expect(resolvePrice('proxy-route/claude-sonnet-4-6', '2026-12-06', cfg).label).toBe('Claude Sonnet 4.6');
    // Standard tier (prompt = 200K <= 200K)
    expect(
      computeTurnUsd(
        { inputTokens: 100_000, cacheReadTokens: 50_000, cacheWriteTokens: 50_000, outputTokens: 100_000 },
        opus,
      ),
    ).toBeCloseTo(3.3375, 6);
    // Long-context tier (prompt = 3M > 200K: 2x input/cache, 1.5x output)
    expect(
      computeTurnUsd(
        { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 1_000_000 },
        opus,
      ),
    ).toBeCloseTo(61.0, 6);
  });

  test('applies date-scheduled pricing before/after effectiveFrom dates', () => {
    const scheduledCfg = {
      ...cfg,
      models: [
        {
          match: 'scheduled-pro',
          label: 'Scheduled Pro',
          schedules: [
            {
              effectiveFrom: '2026-01-01',
              inputUsdPer1m: 2,
              cacheReadUsdPer1m: 0.2,
              outputUsdPer1m: 10,
              longContextThreshold: 200_000,
              longContextInputUsdPer1m: 4,
              longContextCacheReadUsdPer1m: 0.4,
              longContextOutputUsdPer1m: 15,
            },
            {
              effectiveFrom: '2026-12-01',
              inputUsdPer1m: 4,
              cacheReadUsdPer1m: 0.4,
              outputUsdPer1m: 20,
              longContextThreshold: 200_000,
              longContextInputUsdPer1m: 8,
              longContextCacheReadUsdPer1m: 0.8,
              longContextOutputUsdPer1m: 30,
            },
          ],
        },
        {
          match: 'scheduled-flash',
          label: 'Scheduled Flash',
          schedules: [
            { effectiveFrom: '2026-01-01', inputUsdPer1m: 0.75, cacheReadUsdPer1m: 0.08, outputUsdPer1m: 4.5 },
            { effectiveFrom: '2027-01-01', inputUsdPer1m: 1.5, cacheReadUsdPer1m: 0.15, outputUsdPer1m: 9.0 },
          ],
        },
      ],
    };
    const before = resolvePrice('scheduled-pro-high', '2026-11-30', scheduledCfg);
    const after = resolvePrice('scheduled-pro-high', '2026-12-01', scheduledCfg);
    expect([before.inputUsdPer1m, before.cacheReadUsdPer1m, before.outputUsdPer1m]).toEqual([2, 0.2, 10]);
    expect([before.longContextInputUsdPer1m, before.longContextCacheReadUsdPer1m, before.longContextOutputUsdPer1m]).toEqual([4, 0.4, 15]);
    expect([after.inputUsdPer1m, after.cacheReadUsdPer1m, after.outputUsdPer1m]).toEqual([4, 0.4, 20]);
    expect([after.longContextInputUsdPer1m, after.longContextCacheReadUsdPer1m, after.longContextOutputUsdPer1m]).toEqual([8, 0.8, 30]);

    expect(resolvePrice('scheduled-flash-high', '2026-12-06', scheduledCfg).inputUsdPer1m).toBe(0.75);
    expect(resolvePrice('scheduled-flash-high', '2027-01-01', scheduledCfg).inputUsdPer1m).toBe(1.5);
    expect(isoToLocalDay('2026-11-30T15:59:59Z')).toBe('2026-11-30');
    expect(isoToLocalDay('2026-11-30T16:00:00Z')).toBe('2026-12-01');
  });
});

describe('global config store and project binding', () => {
  test('auto-migrates legacy agy-cost pricing.json and enforces 0600 perms', () => {
    const root = makeTempDir('config');
    const configPath = path.join(root, 'shipbox', 'config.json');
    const legacyPath = path.join(root, 'agy-cost', 'pricing.json');
    mkdirSync(path.dirname(legacyPath), { recursive: true });
    writeFileSync(
      legacyPath,
      JSON.stringify({
        version: 1,
        currency: 'CNY',
        usd_to_cny: 7.12,
        updated_at: '2026-12-05',
        rate_source: 'legacy-test',
        models: [
          { match: 'claude-opus-4-6', label: 'Claude Opus 4.6', input_usd_per_1m: 5, cache_read_usd_per_1m: 0.5, output_usd_per_1m: 25 },
        ],
        projects: {
          'acme-hub': {
            match_workspaces: ['acme-hub', 'order-platform'],
            match_titles: ['Acme Hub'],
            exclude_workspaces: ['sandbox'],
            historical_baseline_cny: 1300,
            historical_baseline_note: 'pre-migration',
          },
        },
      }),
      'utf8',
    );

    expect(createDefaultGlobalConfig().currency).toBe('USD');
    const cfg = loadGlobalConfig({ configPath, agyCostPath: legacyPath });
    expect(cfg.currency).toBe('CNY');
    expect(cfg.usdToCny).toBe(7.12);
    expect(cfg.projects['acme-hub']?.matchWorkspaces).toEqual(['acme-hub', 'order-platform']);
    expect(cfg.projects['acme-hub']?.historicalBaselineCny).toBe(1300);
    expect(cfg.models.find(m => m.match === 'claude-opus-4-6')?.cacheWriteUsdPer1m).toBe(6.25);
    expect(cfg.models.some(m => m.match === 'gpt-5')).toBe(true);
    expect(cfg.models.some(m => m.match === 'claude-sonnet-4-6')).toBe(true);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  test('findRepoConfig stops at git root and resolveProjectBinding stays silent outside registered repos', () => {
    const outer = makeTempDir('binding');
    writeFileSync(path.join(outer, '.shipbox.json'), JSON.stringify({ appId: 'outer-app' }), 'utf8');

    const unregisteredRepo = path.join(outer, 'random-repo');
    mkdirSync(path.join(unregisteredRepo, '.git'), { recursive: true });
    mkdirSync(path.join(unregisteredRepo, 'src', 'nested'), { recursive: true });

    const registeredRepo = path.join(outer, 'demo-app');
    mkdirSync(path.join(registeredRepo, '.git'), { recursive: true });
    mkdirSync(path.join(registeredRepo, 'web', 'src'), { recursive: true });
    writeFileSync(
      path.join(registeredRepo, '.shipbox.json'),
      JSON.stringify({ appId: 'demo-app', inboxUrl: 'https://inbox.demo.test' }),
      'utf8',
    );

    const pathOnlyRepo = path.join(outer, 'path-only-app');
    mkdirSync(path.join(pathOnlyRepo, '.git'), { recursive: true });
    mkdirSync(path.join(pathOnlyRepo, 'sub'), { recursive: true });

    const globalCfg = {
      ...createDefaultGlobalConfig(),
      inbox: { url: 'https://inbox.global.test', adminToken: 'secret-token' },
      projects: {
        'demo-app': { matchWorkspaces: ['demo-app'], matchTitles: [], excludeWorkspaces: [], historicalBaselineCny: 200, historicalBaselineNote: 'seed' },
        'random-repo': { matchWorkspaces: ['random-repo'], matchTitles: [], excludeWorkspaces: [], historicalBaselineCny: 0, historicalBaselineNote: '' },
        'path-only': { repoPath: pathOnlyRepo, matchWorkspaces: ['path-only-app'], matchTitles: [], excludeWorkspaces: [], historicalBaselineCny: 0, historicalBaselineNote: '' },
      },
    };

    expect(findRepoConfig(path.join(unregisteredRepo, 'src', 'nested'))).toBeNull();
    expect(resolveProjectBinding(path.join(unregisteredRepo, 'src', 'nested'), globalCfg)).toBeNull();

    const bound = resolveProjectBinding(path.join(registeredRepo, 'web', 'src'), globalCfg);
    expect(bound?.appId).toBe('demo-app');
    expect(bound?.repoRoot).toBe(registeredRepo);
    expect(bound?.inboxUrl).toBe('https://inbox.demo.test');
    expect(bound?.projectPreset?.historicalBaselineCny).toBe(200);

    const pathBound = resolveProjectBinding(path.join(pathOnlyRepo, 'sub'), globalCfg);
    expect(pathBound?.appId).toBe('path-only');
    expect(pathBound?.inboxUrl).toBe('https://inbox.global.test');
  });
});

describe('multi-agent cost accounting engine', () => {
  test('aggregates AGY + Claude + Codex, deduplicates streams, expands descendants, and computes watermark deltas', async () => {
    const fx = buildMultiAgentFixtures(makeTempDir('cost-fixtures'));
    const cfg = createDefaultGlobalConfig();

    const full = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      matchWorkspaces: ['demo app'],
      historicalBaselineCny: 50,
      historicalBaselineNote: 'legacy',
      adapters: { agy: { rootDirs: [fx.agyRoot, fx.agyCorrupt] }, claude: { projectsDir: fx.claudeDir }, codex: { sessionsDir: fx.codexDir } },
    });

    expect(full.byAgent.agy?.turns).toBe(4);
    expect(full.byAgent.agy?.usd).toBeCloseTo(16.5, 4);
    expect(full.unmatchedModels).toEqual(['mystery-custom-model']);
    expect(full.warnings.length).toBeGreaterThan(0);

    expect(full.byAgent.claude?.turns).toBe(1);
    expect(full.byAgent.claude?.outputTokens).toBe(200_000);
    expect(full.byAgent.claude?.cacheWriteTokens).toBe(1_000_000);
    expect(full.byAgent.claude?.usd).toBeCloseTo(25, 4);

    expect(full.byAgent.codex?.turns).toBe(1);
    expect(full.byAgent.codex?.inputTokens).toBe(1_000_000);
    expect(full.byAgent.codex?.cacheReadTokens).toBe(500_000);
    expect(full.byAgent.codex?.usd).toBeCloseTo(4.625, 4);

    expect(full.total.usd).toBeCloseTo(46.125, 4);
    expect(full.total.cny).toBe(461.25);
    expect(full.grandTotalCny).toBe(511.25);
    expect(full.releaseNoteCost.costDetail.agents).toEqual(['agy', 'claude', 'codex']);
    expect(full.releaseNoteCost.costDetail.models).toEqual([
      { name: 'Claude Opus 4.6', cny: 250 },
      { name: 'Gemini 3.1 Pro', cny: 80 },
      { name: 'Unknown Model (Fallback)', cny: 60 },
      { name: 'GPT-5', cny: 46.25 },
      { name: 'Gemini 2.5 Pro', cny: 25 },
    ]);

    const delta = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      matchWorkspaces: ['demo app'],
      sinceIso: '2026-12-06T03:05:02Z',
      historicalBaselineCny: 50,
      adapters: { agy: { rootDirs: [fx.agyRoot] }, claude: { projectsDir: fx.claudeDir }, codex: { sessionsDir: fx.codexDir } },
    });
    expect(delta.total.turns).toBe(2);
    expect(delta.total.usd).toBeCloseTo(10.625, 4);
    expect(delta.historicalBaselineCny).toBe(0);
    expect(delta.grandTotalCny).toBe(106.25);

    const rootOnly = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      sessionIds: ['root-1'],
      includeChildren: false,
      adapters: { agy: { rootDirs: [fx.agyRoot] } },
    });
    expect(rootOnly.total.turns).toBe(2);
    expect(rootOnly.total.usd).toBeCloseTo(8, 4);

    const missingCodex = await aggregateCosts({
      config: cfg,
      agents: ['codex'],
      adapters: { codex: { sessionsDir: path.join(fx.codexDir, 'does-not-exist') } },
    });
    expect(missingCodex.total.turns).toBe(0);
  });

  test('expands agyExtraDirs archive folders, deduplicates copied cross-slot transcripts, and honors includeSessions', async () => {
    const root = makeTempDir('archive-dedupe');
    const fakeHome = path.join(root, 'home');
    const defaultSlot = path.join(fakeHome, '.gemini', 'antigravity-cli');
    const archiveParent = path.join(root, 'agy-retired-accounts');
    const retiredSlot = path.join(archiveParent, 'agy-2', '.gemini', 'antigravity-cli');

    const seedSlot = (
      slotDir: string,
      rows: Array<[string, string, string[], string, string]>,
      transcripts: Record<string, unknown[]>,
    ) => {
      mkdirSync(slotDir, { recursive: true });
      const db = new Database(path.join(slotDir, 'conversation_summaries.db'));
      db.exec(`
        CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, last_modified_time TEXT);
        CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT);
      `);
      const ins = db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
      for (const [id, title, uris, parent, mod] of rows) {
        ins.run(id, title, JSON.stringify(uris), parent, mod);
      }
      db.close();
      for (const [sid, turns] of Object.entries(transcripts)) {
        writeJsonl(path.join(slotDir, 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl'), turns);
      }
    };

    const sharedTurn = {
      step_index: 1,
      model: 'gemini-2.5-pro',
      input_tokens: 100_000,
      cache_read_tokens: 0,
      output_tokens: 0,
      created_at: '2026-12-06T01:00:00Z',
    };
    const extraTurn = {
      step_index: 2,
      model: 'gemini-2.5-pro',
      input_tokens: 100_000,
      cache_read_tokens: 0,
      output_tokens: 0,
      created_at: '2026-12-06T01:05:00Z',
    };

    // Same session copied into both defaultSlot and retiredSlot (with an extra turn in retiredSlot),
    // plus a home-launched root session ("6cd0c024-full-id") with a child worker excluded by default workspace rules.
    seedSlot(
      defaultSlot,
      [
        ['sess-copied-1', 'Portal Init', ['file:///Users/dev/demo-portal'], '', '2026-12-06T01:00:00Z'],
        ['6cd0c024-full-id', 'Home launched', ['file:///Users/dev/sandbox'], '', '2026-12-06T02:00:00Z'],
        ['subagent-aaaa1111', 'Sub worker', [], '6cd0c024-full-id', '2026-12-06T02:05:00Z'],
      ],
      {
        'sess-copied-1': [sharedTurn],
        '6cd0c024-full-id': [{ step_index: 1, model: 'gemini-3.1-pro', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T02:00:00Z' }],
        'subagent-aaaa1111': [{ step_index: 1, model: 'gemini-2.5-pro', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T02:05:00Z' }],
      },
    );
    seedSlot(
      retiredSlot,
      [['sess-copied-1', 'Portal Init', ['file:///Users/dev/demo-portal'], '', '2026-12-06T01:05:00Z']],
      { 'sess-copied-1': [sharedTurn, extraTurn] },
    );

    const discovered = discoverAgyDirs(undefined, fakeHome, [archiveParent]);
    expect(discovered.map(d => d.slot)).toEqual(['default', 'archive:agy-2']);

    const cfg = { ...createDefaultGlobalConfig(), agyExtraDirs: [archiveParent] };
    const report = await aggregateCosts({
      config: cfg,
      usdToCny: 10,
      agents: ['agy'],
      matchWorkspaces: ['/Users/dev/demo-portal'],
      excludeWorkspaces: ['/Users/dev/sandbox'],
      includeSessions: ['6cd0c024'],
      adapters: { agy: { homeDir: fakeHome } },
    });

    // sess-copied-1: sharedTurn counted ONCE + extraTurn = 2 turns ($0.125 + $0.125 = $0.25)
    // 6cd0c024-full-id (prefix matched, exempt from excludeWorkspaces): 1 turn ($0.20)
    // subagent-aaaa1111 (descendant expanded): 1 turn ($0.125)
    expect(report.total.turns).toBe(4);
    expect(report.total.usd).toBeCloseTo(0.575, 4);
    expect(report.total.cny).toBe(5.75);
    expect(report.sessions.map(s => s.sessionId).sort()).toEqual([
      '6cd0c024-full-id',
      'sess-copied-1',
    ]);
    expect(report.sessions.find(s => s.sessionId === '6cd0c024-full-id')?.childCount).toBe(1);
  });
});

describe('Amp thread cost source', () => {
  const threadId = 'T-01a26560-c47f-77f5-8ed5-96eabb3bcb1c';
  const usage = (model: string, timestamp: string, input: number, cacheRead: number, cacheWrite: number, output: number) => ({
    role: 'assistant',
    usage: { model, timestamp, inputTokens: input, cacheReadInputTokens: cacheRead, cacheCreationInputTokens: cacheWrite, outputTokens: output },
  });
  const makeThread = (extra: unknown[] = []) => ({
    id: threadId,
    title: 'orb setup',
    env: { initial: { trees: [{ uri: 'file:///home/user/workspace/repo', repository: { url: 'https://github.com/acme/hub.git' } }] } },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      usage('claude-opus-4-6', '2026-12-11T10:00:00.000Z', 1_000, 100_000, 20_000, 5_000),
      usage('codex/gpt-5', '2026-12-11T10:30:00.000Z', 2_000, 40_000, 0, 1_000),
      ...extra,
    ],
  });

  test('bills only named T- threads, prices cache reads and writes separately, and dedups via the claim ledger', async () => {
    const exported: string[] = [];
    let thread = makeThread();
    const exportThread = (id: string) => { exported.push(id); return thread; };
    const config = createDefaultGlobalConfig();

    const swept = await aggregateCosts({ config, agents: ['amp'], matchWorkspaces: ['hub'], adapters: { amp: { exportThread } } });
    expect(swept.total.turns).toBe(0);
    expect(exported).toEqual([]);

    const first = await aggregateCosts({
      config, agents: ['amp'], sessionIds: [threadId, 'agy-session-1'], adapters: { amp: { exportThread } },
    });
    expect(exported).toEqual([threadId]);
    // opus-4-6: 1k*5 + 100k*0.5 + 20k*6.25 + 5k*25 = $0.305; gpt-5: 2k*2.5 + 40k*0.25 + 1k*10 = $0.025
    expect(first.total.usd).toBeCloseTo(0.33, 6);
    expect(first.byAgent.amp?.turns).toBe(2);
    expect(first.sessions[0]?.workspacePaths).toContain('https://github.com/acme/hub');
    const detail = first.releaseNoteCost.costDetail;
    expect(detail.agents).toEqual(['amp']);
    expect(detail.claimedSessions).toEqual([
      { sessionId: threadId, sinceIso: '2026-12-11T10:00:00.000Z', untilIso: '2026-12-11T10:30:00.000Z' },
    ]);

    thread = makeThread([usage('claude-opus-4-6', '2026-12-11T11:00:00.000Z', 0, 0, 0, 1_000)]);
    const second = await aggregateCosts({
      config, agents: ['amp'], sessionIds: [threadId], excludeClaimedIntervals: detail.claimedSessions,
      adapters: { amp: { exportThread } },
    });
    expect(second.total.turns).toBe(1);
    expect(second.total.usd).toBeCloseTo(0.025, 6);
  });
});

describe('release notes toolkit, gate, and Vite plugin', () => {
  test('upserts new notes, merges costs in --append mode, and rejects invalid dates', async () => {
    const dir = makeTempDir('release-notes');

    const created = await upsertReleaseNote(dir, {
      date: '2026-12-06',
      slug: 'morning-launch',
      time: '10:00',
      title: '上午发布',
      items: ['新增门店日报'],
      costCny: 40.5,
      costDetail: {
        usd: 6.07,
        rate: 6.67,
        turns: 12,
        inputTokens: 100_000,
        cacheReadTokens: 500_000,
        outputTokens: 20_000,
        models: [{ name: 'Gemini 3.1 Pro', cny: 30.5 }, { name: 'Gemini 2.5 Pro', cny: 10 }],
        agents: ['agy'],
        sinceIso: '2026-12-06T01:00:00Z',
        untilIso: '2026-12-06T02:00:00Z',
      },
      commit: 'aaaaaaa',
      watermarkIso: '2026-12-06T02:00:00Z',
    });
    expect(created.mode).toBe('created');

    await expect(
      upsertReleaseNote(dir, { date: '2026-12-06', slug: 'morning-launch', title: '重复', items: ['x'] }),
    ).rejects.toBeInstanceOf(BoundaryValidationError);

    const appended = await upsertReleaseNote(dir, {
      date: '2026-12-06',
      append: true,
      time: '16:30',
      items: ['新增门店日报', '补充午后导出优化'],
      costCny: 25.25,
      costDetail: {
        usd: 3.79,
        rate: 6.67,
        turns: 8,
        inputTokens: 50_000,
        cacheReadTokens: 200_000,
        cacheWriteTokens: 40_000,
        outputTokens: 15_000,
        models: [{ name: 'Gemini 3.1 Pro', cny: 15.25 }, { name: 'Claude Opus 4.6', cny: 10 }],
        agents: ['claude'],
        sinceIso: '2026-12-06T02:00:00Z',
        untilIso: '2026-12-06T08:30:00Z',
      },
      commit: 'bbbbbbb',
      watermarkIso: '2026-12-06T08:30:00Z',
    });

    expect(appended.mode).toBe('appended');
    expect(appended.entry.items).toEqual(['新增门店日报', '补充午后导出优化']);
    expect(appended.entry.costCny).toBe(65.75);
    expect(appended.entry.costDetail?.usd).toBe(9.86);
    expect(appended.entry.costDetail?.turns).toBe(20);
    expect(appended.entry.costDetail?.cacheWriteTokens).toBe(40_000);
    expect(appended.entry.costDetail?.agents).toEqual(['agy', 'claude']);
    expect(appended.entry.costDetail?.models).toEqual([
      { name: 'Gemini 3.1 Pro', cny: 45.75 },
      { name: 'Claude Opus 4.6', cny: 10 },
      { name: 'Gemini 2.5 Pro', cny: 10 },
    ]);
    expect(appended.entry.commit).toBe('bbbbbbb');
    expect(appended.entry.watermarkIso).toBe('2026-12-06T08:30:00.000Z');

    const manifest = await readReleaseNotes(dir);
    expect(manifest.totalCostCny).toBe(65.75);
    expect(await findLatestWatermark(dir)).toEqual({
      noteId: '2026-12-06-morning-launch',
      date: '2026-12-06',
      commit: 'bbbbbbb',
      watermarkIso: '2026-12-06T08:30:00.000Z',
    });

    writeFileSync(path.join(dir, '2026-02-31-bad-date.json'), JSON.stringify({ date: '2026-02-31', title: 'Bad', items: ['x'] }), 'utf8');
    await expect(readReleaseNotes(dir)).rejects.toBeInstanceOf(BoundaryValidationError);
  });

  test('checkReleaseNoteGate enforces notes on watched paths across commits and working tree', async () => {
    const repo = makeTempDir('gate-repo');
    runTestGit(repo, ['init']);
    mkdirSync(path.join(repo, 'web', 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'web', 'src', 'App.tsx'), 'export const v = 1;\n', 'utf8');
    await upsertReleaseNote(path.join(repo, 'release-notes'), {
      date: '2026-12-05',
      slug: 'initial-release',
      title: 'Initial',
      items: ['Initial launch'],
    });
    runTestGit(repo, ['add', '.']);
    runTestGit(repo, ['commit', '-m', 'init']);
    const c1 = runTestGit(repo, ['rev-parse', 'HEAD']);

    const wm = await findLatestWatermark(path.join(repo, 'release-notes'), { repoRoot: repo });
    expect(wm?.commit).toBe(c1);
    expect(wm?.watermarkIso).toBeTruthy();

    writeFileSync(path.join(repo, 'README.md'), 'docs only\n', 'utf8');
    runTestGit(repo, ['add', 'README.md']);
    runTestGit(repo, ['commit', '-m', 'docs']);
    expect((await checkReleaseNoteGate({ repoRoot: repo, dir: 'release-notes', watchPaths: ['web/src'] })).ok).toBe(true);

    writeFileSync(path.join(repo, 'web', 'src', 'App.tsx'), 'export const v = 2;\n', 'utf8');
    runTestGit(repo, ['add', 'web/src/App.tsx']);
    runTestGit(repo, ['commit', '-m', 'feat without note']);
    const fail1 = await checkReleaseNoteGate({ repoRoot: repo, dir: 'release-notes', watchPaths: ['web/src'] });
    expect(fail1.ok).toBe(false);
    expect(fail1.changedWatchedFiles).toEqual(['web/src/App.tsx']);

    await upsertReleaseNote(path.join(repo, 'release-notes'), {
      date: '2026-12-06',
      slug: 'v2-update',
      title: 'V2',
      items: ['Shipped v2'],
      commit: c1,
    });
    const passWorktree = await checkReleaseNoteGate({ repoRoot: repo, dir: 'release-notes', watchPaths: ['web/src'] });
    expect(passWorktree.ok).toBe(true);
    expect(passWorktree.changedReleaseNotes).toEqual(['release-notes/2026-12-06-v2-update.json']);

    runTestGit(repo, ['add', '.']);
    runTestGit(repo, ['commit', '-m', 'add v2 note']);
    writeFileSync(path.join(repo, 'web', 'src', 'App.tsx'), 'export const v = 3;\n', 'utf8');
    runTestGit(repo, ['add', 'web/src/App.tsx']);
    runTestGit(repo, ['commit', '-m', 'feat v3 without note']);
    expect((await checkReleaseNoteGate({ repoRoot: repo, dir: 'release-notes', watchPaths: ['web/src'] })).ok).toBe(false);
  });

  test('Vite plugin emits hashed bundle, serves dev middleware, and injects meta only into index.html', async () => {
    const dir = makeTempDir('vite-plugin');
    await upsertReleaseNote(dir, {
      date: '2026-12-06',
      slug: 'plugin-check',
      title: 'Plugin Check',
      items: ['Works cleanly'],
      costCny: 12.5,
    });

    const plugin = createShipboxReleaseNotesPlugin({ dir, metaPrefix: 'shipbox', commit: '1234567' });
    plugin.configResolved({ command: 'build', base: '/app/', build: { assetsDir: 'assets' } });
    await plugin.buildStart();

    const emitted: Array<{ type: 'asset'; fileName: string; source: string }> = [];
    plugin.generateBundle.call({ emitFile: asset => emitted.push(asset) });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.fileName).toMatch(/^assets\/release-notes-[0-9a-f]{10}\.json$/);
    expect(JSON.parse(emitted[0]!.source).totalCostCny).toBe(12.5);

    const idxRes = plugin.transformIndexHtml.handler('<html></html>', { filename: '/web/index.html' });
    expect(typeof idxRes === 'object' ? idxRes.tags : []).toEqual([
      { tag: 'meta', attrs: { name: 'shipbox-build', content: '1234567' }, injectTo: 'head' },
      { tag: 'meta', attrs: { name: 'shipbox-release-notes', content: `/app/${emitted[0]!.fileName}` }, injectTo: 'head' },
    ]);
    expect(plugin.transformIndexHtml.handler('<html>deck</html>', { filename: '/web/public-deck.html' })).toBe('<html>deck</html>');

    const devPlugin = createShipboxReleaseNotesPlugin({ dir, commit: 'abcdef1' });
    devPlugin.configResolved({ command: 'serve', base: '/' });
    await devPlugin.buildStart();
    let routeHit = '';
    let devBody = '';
    await new Promise<void>(resolve => {
      devPlugin.configureServer({
        middlewares: {
          use: (route, handler) => {
            routeHit = route;
            handler({}, { statusCode: 200, setHeader() {}, end: body => { devBody = body; resolve(); } });
          },
        },
      });
    });
    expect(routeHit).toBe(SHIPBOX_DEV_NOTES_PATH);
    expect(JSON.parse(devBody).notes[0].id).toBe('2026-12-06-plugin-check');

    const stored = JSON.parse(readFileSync(path.join(dir, '2026-12-06-plugin-check.json'), 'utf8')) as Record<string, unknown>;
    expect('id' in stored).toBe(false);
  });
});

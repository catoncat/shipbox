import { expect, test } from 'bun:test';
import { unlinkSync } from 'node:fs';
import {
  BoundaryValidationError, buildPublicReleaseNotes, buildReleaseCostSummary, checkReleaseNoteGate,
  createShipboxReleaseNotesPlugin, extractClaimedLedger, findLatestWatermark, matchesWatchPath,
  readReleaseNotes, SHIPBOX_DEV_NOTES_PATH, upsertReleaseNote, type ReleaseNoteGateOptions,
} from '../src/index';
import { date, note, sandbox } from './fixtures';

const dir = 'release-notes';
const entryData = (title: string) => ({ date, title, items: [title] });
const noteFile = (name: string) => `${dir}/${date}-${name}.json`;
const reason = 'The old navigation hid the most recent alerts.';
const usage = ['Open alerts from the status bar.'];

function project(fx: ReturnType<typeof sandbox>, prefix = '') {
  fx.init();
  const entry = prefix + 'src/apps/index.ts';
  fx.write(entry, 'export const a = 1;\n');
  fx.write(prefix + `${dir}/2026-12-01-init.json`, { date: '2026-12-01', title: 'Init', items: ['Initial'] });
  const base = fx.commit('init');
  const check = (extra: Partial<ReleaseNoteGateOptions> = {}) => checkReleaseNoteGate({
    repoRoot: fx.file(prefix), dir, watchPaths: ['src/**'], ...extra,
  });
  return { entry, base, check };
}

test('release tiers follow changed views and shell controls, with one complete decision per release', async () => {
  using fx = sandbox();
  const { entry, check } = project(fx);
  const gate = () => check({
    detailPaths: ['src/apps', 'src/shell'], l2Paths: ['src/shell'],
    screenshotPaths: ['src/apps/**/*.tsx', 'src/shell/**/*.tsx'],
  });
  const change = entryData('panel');
  fx.write(entry, 'export const a = 2;\n');
  fx.write(noteFile('panel'), change);
  expect(await gate()).toMatchObject({ ok: true, requiredTier: 'L0' });
  fx.write('src/apps/calc.ts', 'compute();\n'.repeat(30));
  fx.write(noteFile('panel'), { ...change, tier: 'L0' });
  expect(await gate()).toMatchObject({ ok: true, requiredTier: 'L1' });
  fx.write('src/apps/calc.ts', 'compute();\n'.repeat(60));
  const helper = await gate();
  expect(helper).toMatchObject({ ok: false, requiredTier: 'L1', needsScreenshot: false });
  expect(helper.decisionIssues?.join()).toContain('--why');
  fx.write(noteFile('panel'), { ...change, why: reason });
  expect((await gate()).ok).toBe(true);

  fx.write('src/apps/Panel.tsx', 'export const Panel = () => null;\n');
  const panel = await gate();
  expect(panel.needsScreenshot).toBe(true);
  expect(panel.decisionIssues?.join()).toContain('--public-screenshot');
  const screenshot = '/updates/0123456789abcdef01234567.png';
  fx.write(noteFile('panel'), { ...change, why: reason, screenshot });
  expect((await gate()).ok).toBe(true);
  fx.write('src/shell/Bar.tsx', 'render();\n'.repeat(10));
  fx.write(noteFile('other'), { ...entryData('other'), usage });
  const split = await gate();
  expect(split).toMatchObject({ ok: false, requiredTier: 'L2' });
  fx.write(noteFile('panel'), { ...change, why: reason, usage, screenshot });
  expect(await gate()).toMatchObject({ ok: true, requiredTier: 'L2' });
}, 30_000);

test('a note referring to HEAD cannot hide a pending release, even in a follow-up commit', async () => {
  using fx = sandbox();
  using remote = sandbox();
  const { check } = project(fx);
  remote.git('init', '--bare', '-b', 'main');
  fx.git('remote', 'add', 'origin', remote.dir);
  fx.git('push', '-u', 'origin', 'main');
  const gate = (checkHead = false) => check({
    l2Paths: ['src/shell'], detailPaths: ['src/shell'], screenshotPaths: ['src/shell/**/*.tsx'], checkHead,
  });
  fx.write('src/shell/Bar.tsx', 'render();\n'.repeat(30));
  const bar = { ...entryData('bar'), commit: fx.commit('feat: status bar') };
  fx.write(noteFile('bar'), bar);
  expect((await gate()).decisionIssues).toHaveLength(3);
  fx.commit('chore(release): initial note');
  expect(await gate()).toMatchObject({ ok: false, requiredTier: 'L2', needsScreenshot: true });
  fx.write(noteFile('bar'), { ...bar, why: reason });
  fx.commit('chore(release): include motivation');
  expect((await gate()).decisionIssues).toHaveLength(2);
  fx.write(noteFile('bar'), { ...bar, why: reason, usage, screenshotOmittedReason: 'Internal verification only' });
  expect((await gate()).ok).toBe(true);
  const manifest = await readReleaseNotes(fx.file(dir));
  expect(buildPublicReleaseNotes(manifest).notes[0]).not.toHaveProperty('screenshotOmittedReason');
  fx.commit('chore(release): complete decision');
  fx.git('push', 'origin', 'main');
  expect((await gate()).ok).toBe(true);
  expect(await gate(true)).toMatchObject({ ok: true, requiredTier: 'L2' });
}, 30_000);

test('a root commit with only a README in the notes directory still needs a release', async () => {
  using fx = sandbox();
  fx.init();
  fx.write('src/index.ts', 'run();');
  fx.write(dir + '/README.md', 'How to publish');
  const sha = fx.commit('first release');
  const result = await checkReleaseNoteGate({ repoRoot: fx.dir, dir, watchPaths: ['src/**/*.ts'] });
  expect(result).toMatchObject({ ok: false, changedWatchedFiles: ['src/index.ts'], changedReleaseNotes: [] });
  expect(result.uncoveredCommits?.[0]?.sha).toBe(sha);
});

test('README edits, deletion and unstaged notes cannot bypass the audit of watched commits', async () => {
  using fx = sandbox();
  const { check, base, entry } = project(fx);
  fx.write(entry, 'export const a = 2;\n');
  fx.write('release-notes/README.md', 'not a note');
  const first = fx.commit('first change');
  fx.write('README.md', 'unrelated');
  fx.commit('docs');
  fx.write('src/index.ts', 'export * from "./apps";');
  const last = fx.commit('second change');
  fx.write('release-notes/draft.txt', 'not a note either');
  const uncovered = await check({ watchPaths: ['src/**/*.ts'] });
  expect(uncovered).toMatchObject({ ok: false, baseCommit: base, changedReleaseNotes: [] });
  expect(uncovered.uncoveredCommits).toEqual([
    { sha: last, subject: 'second change' }, { sha: first, subject: 'first change' },
  ]);
  fx.write(noteFile('changes'), { ...entryData('changes'), commit: base });
  expect((await check({ committedOnly: true })).ok).toBe(false);
  expect(await check()).toMatchObject({ ok: true, changedReleaseNotes: [noteFile('changes')] });
  expect((await check({ sinceCommit: 'no-such-ref' })).reason).toContain('Invalid --since');
  unlinkSync(fx.file(noteFile('changes')));
  unlinkSync(fx.file(dir, '2026-12-01-init.json'));
  expect((await check()).ok).toBe(false);
});

test('a commit that undoes a live change needs no note, and hides no other change', async () => {
  using fx = sandbox();
  const { check, entry } = project(fx);
  fx.write(entry, 'export const a = 2;\n');
  fx.write(noteFile('change'), entryData('change'));
  fx.commit('change');
  unlinkSync(fx.file(noteFile('change')));
  fx.write(entry, 'export const a = 1;\n');
  fx.commit('undo(shipbox): change (wo_1)\n\nShipbox-Undo: wo_1');
  expect(await check()).toMatchObject({ ok: true, uncoveredCommits: [] });
  fx.write(entry, 'export const a = 3;\n');
  expect((await check()).ok).toBe(false);
  expect((await check({ committedOnly: true })).ok).toBe(true);
  const later = fx.commit('Shipbox-Undo is only named in the subject');
  expect(await check()).toMatchObject({ ok: false, uncoveredCommits: [{ sha: later }] });
});

test('monorepo watch paths and release directories stay inside the app even with sibling changes', async () => {
  using fx = sandbox();
  const { entry, check } = project(fx, 'apps/web/');
  fx.write(entry, 'export const a = 2;');
  fx.write('apps/mobile/src/index.ts', 'sibling');
  fx.write('apps/mobile/' + noteFile('mobile'), entryData('mobile'));
  expect(await check()).toMatchObject({ ok: false, changedWatchedFiles: [entry] });
  const correct = 'apps/web/' + noteFile('web');
  fx.write(correct, entryData('web'));
  expect(await check()).toMatchObject({ ok: true, changedReleaseNotes: [correct] });
  const pattern = ['packages/*/src/**/*.ts'];
  expect(matchesWatchPath('packages/core/src/index.ts', pattern)).toBe(true);
  expect(matchesWatchPath('packages/core/nested/src/index.ts', pattern)).toBe(false);
});

test('strict cost still detects historical overlaps on exempt changes, new overlaps always block', async () => {
  using fx = sandbox();
  const paid = (slug: string, from: string, to: string) => ({
    ...entryData(slug), costCny: 25, costDetail: { sinceIso: `${date}T${from}:00Z`, untilIso: `${date}T${to}:00Z` },
  });
  fx.write(noteFile('a'), paid('a', '08:00', '09:00'));
  fx.write(noteFile('b'), paid('b', '08:30', '09:30'));
  const { entry, check } = project(fx);
  expect((await check()).ok).toBe(true);
  expect((await check({ strictCost: true })).costOverlaps).toHaveLength(1);
  fx.write(entry, 'export const a = 3;');
  const exemption = { noNote: true, noNoteReason: 'internal work' };
  expect(await check(exemption)).toMatchObject({ ok: true, skipped: true });
  const strict = await check({ ...exemption, strictCost: true });
  expect(strict).toMatchObject({ ok: false, skipped: true, skipReason: 'internal work', uncoveredCommits: [] });
  expect(strict.costOverlaps).toHaveLength(1);
  unlinkSync(fx.file(noteFile('b')));
  expect((await check({ ...exemption, strictCost: true })).ok).toBe(true);
  fx.write(noteFile('replacement'), paid('replacement', '08:45', '09:45'));
  const newOverlap = await check();
  expect(newOverlap).toMatchObject({ ok: false, uncoveredCommits: [] });
  expect(newOverlap.costOverlaps).toHaveLength(1);
});

test('appending a measured release to older spending preserves totals and both types of claim without leaking them', async () => {
  using fx = sandbox();
  const release = note('launch');
  const sinceIso = `${date}T10:00:00+08:00`;
  const untilIso = `${date}T03:00:00Z`;
  const watermarkIso = `${date}T04:00:00.000Z`;
  await upsertReleaseNote(fx.dir, {
    ...release, costCny: 40.5, commit: 'aaaaaaa', watermarkIso: untilIso,
    costDetail: { usd: 6, turns: 12, sinceIso, untilIso, agents: ['agy'], models: [{ name: 'A', cny: 40.5 }] },
  });
  await expect(upsertReleaseNote(fx.dir, release)).rejects.toBeInstanceOf(BoundaryValidationError);
  const { entry, mode } = await upsertReleaseNote(fx.dir, {
    date, append: true, items: [...release.items, 'Export reports'], costCny: 25.25, watermarkIso, commit: 'bbbbbbb',
    costDetail: {
      usd: 4, turns: 8, cacheWriteTokens: 40_000, agents: ['claude'], sinceIso: untilIso, untilIso: watermarkIso,
      models: [{ name: 'A', cny: 15.25 }, { name: 'B', cny: 10 }],
      claimedSessions: [{ sessionId: 'private-session', sinceIso: untilIso, untilIso: watermarkIso }],
    },
  });
  expect(mode).toBe('appended');
  expect(entry).toMatchObject({
    items: [...release.items, 'Export reports'], costCny: 65.75, commit: 'bbbbbbb', watermarkIso,
    costDetail: { usd: 10, turns: 20, agents: ['agy', 'claude'], cacheWriteTokens: 40_000 },
  });
  const manifest = await readReleaseNotes(fx.dir);
  const ledger = extractClaimedLedger(manifest.notes);
  expect(ledger.legacyWatermarkIso).toBe(`${date}T03:00:00.000Z`);
  expect(ledger.claimedIntervals).toEqual([{ sessionId: 'private-session', sinceIso: `${date}T03:00:00.000Z`, untilIso: watermarkIso }]);
  expect(await findLatestWatermark(fx.dir)).toMatchObject({ noteId: entry.id, watermarkIso, commit: 'bbbbbbb' });
  const pub = buildPublicReleaseNotes(manifest);
  expect(pub).toEqual(buildPublicReleaseNotes(manifest));
  expect(pub).toMatchObject({ latestCommit: 'bbbbbbb', latestNoteId: entry.id });
  expect(JSON.stringify(pub.notes)).not.toMatch(/costCny|costDetail|commit|watermark|private-session/);
  const costs = buildReleaseCostSummary(manifest);
  expect(costs.byModel).toEqual([{ name: 'A', cny: 55.75 }, { name: 'B', cny: 10 }]);
  expect(costs.byMonth).toMatchObject([{ month: '2026-12', measuredCny: 65.75, count: 1 }]);
  expect(JSON.stringify(costs)).not.toContain('private-session');
});

test('Vite publishes a hashed release artifact under the app base and serves the same note in dev', async () => {
  using fx = sandbox();
  await upsertReleaseNote(fx.dir, { ...note('plugin'), costCny: 12.5 });
  const plugin = createShipboxReleaseNotesPlugin({ dir: fx.dir, commit: '1234567' });
  plugin.configResolved({ command: 'build', base: '/app/', build: { assetsDir: 'assets' } });
  await plugin.buildStart();
  const emitted: Array<{ fileName: string; source: string }> = [];
  plugin.generateBundle.call({ emitFile: asset => emitted.push(asset) });
  const [asset] = emitted;
  expect(asset.fileName).toMatch(/^assets\/release-notes-[0-9a-f]{10}\.json$/);
  const transform = (filename: string) => plugin.transformIndexHtml.handler('<html/>', { filename });
  const index = transform('/web/index.html');
  expect(index).toMatchObject({ tags: [{ attrs: { content: '1234567' } }, { attrs: { content: '/app/' + asset.fileName } }] });
  expect(transform('/web/other.html')).toBe('<html/>');

  const dev = createShipboxReleaseNotesPlugin({ dir: fx.dir, commit: 'abcdef1' });
  dev.configResolved({ command: 'serve', base: '/' });
  await dev.buildStart();
  const body = await new Promise<string>(resolve => dev.configureServer({
    middlewares: { use(route, handler) {
      expect(route).toBe(SHIPBOX_DEV_NOTES_PATH);
      handler({}, { statusCode: 200, setHeader() {}, end: resolve });
    } },
  }));
  expect(JSON.parse(body).notes).toEqual(JSON.parse(asset.source).notes);
  expect(JSON.parse(body).totalCostCny).toBe(12.5);
});

import { expect, test } from 'bun:test';
import { mkdirSync, statSync } from 'node:fs';
import {
  BoundaryValidationError, findRepoConfig, generateReporterSecret, loadGlobalConfig, resolveProjectBinding, mimeForAssetExt, normalizeAssetExt,
  parseFeedbackSubmission, parseRelatedIds, readReleaseNotes, parseRepoShipboxConfig, parseRequirementPriority,
  signReporterAssertion, signServerErrorAuth, upsertReleaseNote, verifyAssetBytes,
  verifyReporterAssertion, verifyServerErrorAuth,
} from '../src/index';
import { date, note, sandbox } from './fixtures';

test('a migrated preset does not bind nested repos or allow exports and links beyond their authorized roots', () => {
  using fx = sandbox();
  fx.write('legacy/pricing.json', {
    version: 1, currency: 'CNY', usd_to_cny: 7.12,
    models: [{
      match: 'claude-opus-4-6', label: 'Opus', input_usd_per_1m: 4.8, cache_read_usd_per_1m: 0.5, output_usd_per_1m: 25,
    }],
    projects: { demo: { match_workspaces: ['demo'], historical_baseline_cny: 1300 } },
  });
  const configPath = fx.file('shipbox/config.json');
  const config = loadGlobalConfig({ configPath, agyCostPath: fx.file('legacy/pricing.json') });
  expect(config.usdToCny).toBe(7.12);
  expect(config.models.find(m => m.match === 'claude-opus-4-6')).toMatchObject({
    inputUsdPer1m: 4.8, cacheWriteUsdPer1m: 6.25,
  });
  expect(statSync(configPath).mode & 0o777).toBe(0o600);

  fx.write('.shipbox.json', { appId: 'outer' });
  const repo = fx.file('demo');
  mkdirSync(fx.file('demo/.git'), { recursive: true });
  mkdirSync(fx.file('demo/src'));
  expect(findRepoConfig(fx.file('demo/src'))).toBeNull();
  expect(resolveProjectBinding(repo, config)).toBeNull();
  const preset = { ...config.projects.demo!, repoPath: repo };
  const registered = { ...config, projects: { demo: preset } };
  expect(resolveProjectBinding(fx.file('demo/src'), registered)?.appId).toBe('demo');
  const shared = { ...config, projects: { demo: preset, other: { ...preset, appId: 'other' } } };
  expect(resolveProjectBinding(fx.file('demo/src'), shared)).toBeNull();
  const base = { appId: 'demo', inboxUrl: 'https://inbox.example.test' };
  const releaseNotes = { dir: 'notes', watchPaths: ['src'], exports: { public: 'out/news.json', costs: 'out/costs.json' } };
  fx.write('demo/.shipbox.json', { ...base, releaseNotes, worktree: { linkIgnoredPaths: ['.env.local'] } });
  expect(resolveProjectBinding(fx.file('demo/src'), config)).toMatchObject({
    ...base, repoRoot: repo, projectPreset: { historicalBaselineCny: 1300 },
  });
  expect(() => parseRepoShipboxConfig({
    ...base, releaseNotes: { ...releaseNotes, exports: { public: 'notes/news.json' } },
  })).toThrow(/must not be inside/);
  expect(() => parseRepoShipboxConfig({ ...base, worktree: { linkIgnoredPaths: ['../outside'] } })).toThrow(/inside the repository/);
});

test('signed membership stays separate from viewing privileges and cannot be replayed across apps or payloads', () => {
  const secret = generateReporterSecret();
  const now = Date.parse(`${date}T02:00:00Z`);
  const appId = 'demo';
  const reporter = { appId, sub: 'staff-1', ttlSeconds: 60 };
  const token = signReporterAssertion(secret, {
    ...reporter, viewScope: 'group', groups: ['north', 'north', 'south'], memberOf: ['north'],
  }, now);
  expect(verifyReporterAssertion(token, secret, appId, now)).toMatchObject({
    sub: 'staff-1', viewScope: 'group', groups: ['north', 'south'], memberOf: ['north'],
  });
  const empty = signReporterAssertion(secret, { ...reporter, viewScope: 'group', memberOf: [] }, now);
  expect(verifyReporterAssertion(empty, secret, appId, now)?.memberOf).toEqual([]);
  expect(verifyReporterAssertion(empty, secret, appId, now)?.viewScope).toBeUndefined();
  expect(verifyReporterAssertion(token, secret, 'other', now)).toBeNull();
  expect(verifyReporterAssertion(token, secret, appId, now + 600_000)).toBeNull();
  const [, encoded, signature] = token.split('.');
  const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...payload, viewScope: 'all' })).toString('base64url');
  expect(verifyReporterAssertion(`sba1.${forged}.${signature}`, secret, appId, now)).toBeNull();

  const body = JSON.stringify({ appId, source: 'backend', message: 'error' });
  const auth = signServerErrorAuth(secret, appId, body, now);
  expect(verifyServerErrorAuth(auth, secret, appId, body, now + 60_000)).toBe(true);
  expect(verifyServerErrorAuth(auth, secret, appId, body + ' ', now)).toBe(false);
  expect(verifyServerErrorAuth(auth, secret, 'other', body, now)).toBe(false);
  expect(verifyServerErrorAuth(auth, secret, appId, body, now + 400_000)).toBe(false);
});

test('feedback accepts actual evidence, rejects placeholder batches and normalizes the requirement references', () => {
  const appId = 'demo';
  const report = parseFeedbackSubmission({
    appId, kind: 'requirement', adminsOnly: true,
    items: [{ kind: 'text', note: 'Please export the monthly summary', route: '/orders' }],
  });
  expect(report).toMatchObject({ kind: 'requirement', adminsOnly: true, route: '/orders' });
  expect(report.message).toContain('monthly summary');
  for (const bad of [{ kind: 'idea', message: 'new idea' }, { message: '1. 纯文字想法' }, { items: Array(21).fill({}) }]) {
    expect(() => parseFeedbackSubmission({ appId, ...bad })).toThrow(BoundaryValidationError);
  }
  expect(parseRelatedIds([' fb_abc1 ', 'fb_abc1', 'fb_def2'])).toEqual(['fb_abc1', 'fb_def2']);
  for (const ids of [['bad id!'], [42], Array.from({ length: 21 }, (_, i) => 'fb_id' + i)]) {
    expect(() => parseRelatedIds(ids)).toThrow(BoundaryValidationError);
  }
  expect(parseRequirementPriority('high')).toBe('high');
  expect(() => parseRequirementPriority('urgent')).toThrow(BoundaryValidationError);
});

test('an attachment cannot masquerade as a screenshot, an Office archive, or Markdown text', () => {
  const zip = Uint8Array.of(0x50, 0x4b, 3, 4, 0x14, 0, 6, 0);
  for (const ext of ['docx', 'pptx'] as const) {
    expect(() => verifyAssetBytes(zip, ext, 'attachment')).not.toThrow();
    expect(() => verifyAssetBytes(zip, ext, 'screenshot')).toThrow(BoundaryValidationError);
    expect(() => verifyAssetBytes(Buffer.from('<html>'), ext, 'attachment')).toThrow(BoundaryValidationError);
    expect(mimeForAssetExt(ext)).toStartWith('application/vnd.openxmlformats-');
  }
  expect(normalizeAssetExt('.MD')).toBe('md');
  expect(() => verifyAssetBytes(Buffer.from('# Notes'), 'md', 'attachment')).not.toThrow();
  expect(() => verifyAssetBytes(Buffer.from('#\0A'), 'md', 'attachment')).toThrow(BoundaryValidationError);
});

test('calendar and timezone boundaries reject invalid release dates instead of rolling them forward', async () => {
  using fx = sandbox();
  for (const invalid of ['2026-1-5', '2026-02-29', '2026-04-31', '2026-13-01']) {
    await expect(upsertReleaseNote(fx.dir, { ...note('bad'), date: invalid })).rejects.toBeInstanceOf(BoundaryValidationError);
  }
  await expect(upsertReleaseNote(fx.dir, {
    ...note('bad'), watermarkIso: '2026-02-30T10:00:00Z',
  })).rejects.toBeInstanceOf(BoundaryValidationError);
  const leap = await upsertReleaseNote(fx.dir, { ...note('leap'), date: '2024-02-29' });
  expect(leap.entry.date).toBe('2024-02-29');

  const entry = { date, title: 'Check dates', items: ['Check release'] };
  fx.write(`${date}-bad-cost.json`, {
    ...entry, costDetail: { sinceIso: `${date}T01:00:00Z`, untilIso: `${date}T08:59:59+08:00` },
  });
  fx.write(`${date}-bad-date.json`, { ...entry, date: '2026-12-07' });
  fx.write(`${date}-bad-nav.json`, { ...entry, nav: 'admin' });
  await expect(readReleaseNotes(fx.dir, { allowedNavKeys: ['reports'] }))
    .rejects.toThrow(/bad-cost.*sinceIso.*untilIso[\s\S]*bad-date.*calendar[\s\S]*bad-nav.*reports/);
});

import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildPublicReleaseNotes,
  buildReleaseCostSummary,
  checkReleaseNoteGate,
  parseRepoShipboxConfig,
  readReleaseNotes,
  signServerErrorAuth,
  verifyServerErrorAuth,
} from '../src/index';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('release export & repo config validation', () => {
  test('buildPublicReleaseNotes strips all cost/internal fields and stays deterministic', async () => {
    const dir = makeTmp('shipbox-export-');
    writeFileSync(
      path.join(dir, '2026-11-15-launch.json'),
      JSON.stringify({
        date: '2026-11-15',
        title: '初始上线',
        items: ['上线核心功能'],
        costEstimated: true,
        costDetail: { note: '历史构建早于日志统计' },
      }),
    );
    writeFileSync(
      path.join(dir, '2026-12-07-upgrade.json'),
      JSON.stringify({
        date: '2026-12-07',
        time: '18:30',
        title: '4K 无损管线升级',
        items: ['新增无损 PNG 管线', '新增跨页模板'],
        nav: 'layout-studio',
        costCny: 31.11,
        costDetail: {
          usd: 4.66,
          rate: 6.67,
          turns: 46,
          inputTokens: 451727,
          cacheReadTokens: 12630459,
          outputTokens: 94245,
          models: [{ name: 'Gemini 4 Neon', cny: 31.11 }],
          agents: ['agy'],
          claimedSessions: [{ sessionId: 's1', sinceIso: '2026-12-07T09:00:00Z', untilIso: '2026-12-07T09:30:00Z' }],
        },
        commit: 'f9e0f34',
        watermarkIso: '2026-12-07T09:35:00.000Z',
      }),
    );

    const manifest = await readReleaseNotes(dir);
    const pub1 = buildPublicReleaseNotes(manifest);
    const pub2 = buildPublicReleaseNotes(manifest);
    expect(JSON.stringify(pub1)).toBe(JSON.stringify(pub2));
    expect(pub1.latestNoteId).toBe('2026-12-07-upgrade');
    expect(pub1.latestCommit).toBe('f9e0f34');
    expect(pub1.notes).toHaveLength(2);
    for (const note of pub1.notes) {
      const rec = note as unknown as Record<string, unknown>;
      expect(rec.costCny).toBeUndefined();
      expect(rec.costEstimated).toBeUndefined();
      expect(rec.costDetail).toBeUndefined();
      expect(rec.claimedSessions).toBeUndefined();
      expect(rec.commit).toBeUndefined();
    }

    const costs = buildReleaseCostSummary(manifest);
    expect(costs.totalNotes).toBe(2);
    expect(costs.costedNotes).toBe(1);
    expect(costs.totalCostCny).toBe(31.11);
    expect(costs.measuredCostCny).toBe(31.11);
    expect(costs.estimatedCostCny).toBe(0);
    expect(costs.byMonth).toEqual([{ month: '2026-12', costCny: 31.11, measuredCny: 31.11, estimatedCny: 0, count: 1 }]);
    expect(costs.byModel).toEqual([{ name: 'Gemini 4 Neon', cny: 31.11 }]);
    expect((costs.notes[0]?.costDetail as unknown as Record<string, unknown>)?.claimedSessions).toBeUndefined();
  });

  test('parseRepoShipboxConfig validates exports and worktree paths', () => {
    const valid = parseRepoShipboxConfig({
      appId: 'demo-portal',
      releaseNotes: {
        dir: 'release-notes',
        watchPaths: ['src'],
        exports: { public: 'generated/public.json', costs: 'generated/costs.json' },
      },
      worktree: { linkIgnoredPaths: ['.env.local'] },
    });
    expect(valid.releaseNotes?.exports?.public).toBe('generated/public.json');
    expect(valid.worktree?.linkIgnoredPaths).toEqual(['.env.local']);

    expect(() =>
      parseRepoShipboxConfig({
        appId: 'demo-portal',
        releaseNotes: { dir: 'release-notes', exports: { public: 'release-notes/manifest.json' } },
      }),
    ).toThrow(/must not be inside/);

    expect(() =>
      parseRepoShipboxConfig({
        appId: 'demo-portal',
        worktree: { linkIgnoredPaths: ['../outside'] },
      }),
    ).toThrow(/inside the repository/);
  });

  test('checkReleaseNoteGate works for monorepo subdirectory .shipbox.json', async () => {
    const gitRoot = makeTmp('shipbox-mono-');
    const appDir = path.join(gitRoot, 'apps', 'web');
    mkdirSync(path.join(appDir, 'src'), { recursive: true });
    mkdirSync(path.join(appDir, 'release-notes'), { recursive: true });

    const git = (args: string[]) => execFileSync('git', args, { cwd: gitRoot, stdio: 'pipe' });
    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);

    writeFileSync(path.join(appDir, 'src', 'index.ts'), 'export const v = 1;\n');
    writeFileSync(
      path.join(appDir, 'release-notes', '2026-12-01-init.json'),
      JSON.stringify({ date: '2026-12-01', title: 'Init', items: ['Initial'] }),
    );
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    writeFileSync(path.join(appDir, 'src', 'index.ts'), 'export const v = 2;\n');
    const blocked = await checkReleaseNoteGate({
      repoRoot: appDir,
      dir: 'release-notes',
      watchPaths: ['src'],
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.changedWatchedFiles).toEqual(['apps/web/src/index.ts']);

    writeFileSync(
      path.join(appDir, 'release-notes', '2026-12-10-bump.json'),
      JSON.stringify({ date: '2026-12-10', title: 'Bump', items: ['Updated v2'] }),
    );
    const passed = await checkReleaseNoteGate({
      repoRoot: appDir,
      dir: 'release-notes',
      watchPaths: ['src'],
    });
    expect(passed.ok).toBe(true);
    expect(passed.changedReleaseNotes).toEqual(['apps/web/release-notes/2026-12-10-bump.json']);
  });

  test('sbs1 server error signature binds appId, timestamp, and raw body hash', () => {
    const secret = 'sbs_test_secret_1234567890abcdef';
    const body = JSON.stringify({ appId: 'demo-portal', source: 'backend', message: 'boom' });
    const nowMs = Date.parse('2026-12-10T02:00:00.000Z');
    const hdr = signServerErrorAuth(secret, 'demo-portal', body, nowMs);

    expect(verifyServerErrorAuth(hdr, secret, 'demo-portal', body, nowMs + 60_000)).toBe(true);
    expect(verifyServerErrorAuth(hdr, secret, 'demo-portal', `${body} `, nowMs + 60_000)).toBe(false);
    expect(verifyServerErrorAuth(hdr, secret, 'other-app', body, nowMs + 60_000)).toBe(false);
    expect(verifyServerErrorAuth(hdr, secret, 'demo-portal', body, nowMs + 400_000)).toBe(false);
  });
});

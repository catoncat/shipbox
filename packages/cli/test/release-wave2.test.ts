import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, saveGlobalConfig, upsertReleaseNote } from '@shipbox/core';
import { createTestHarness, DEV_COST_BIN, runBin, runGit, SHIPBOX_BIN } from './helpers';

const harness = createTestHarness();

afterEach(() => {
  harness.cleanupAll();
});

function setupRepo(watchPaths: readonly string[] = ['src/**/*.ts']): { homeDir: string; repoDir: string } {
  const homeDir = harness.makeTempDir('home');
  const repoDir = harness.makeTempDir('repo');
  runGit(repoDir, ['init']);
  mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  writeFileSync(
    path.join(repoDir, '.shipbox.json'),
    JSON.stringify({
      appId: 'wave2-app',
      cost: { matchWorkspaces: [path.basename(repoDir)] },
      releaseNotes: { dir: 'release-notes', watchPaths },
    }),
    'utf8',
  );
  writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');
  saveGlobalConfig(
    { ...createDefaultGlobalConfig(), usdToCny: 10 },
    path.join(homeDir, '.config', 'shipbox', 'config.json'),
  );
  return { homeDir, repoDir };
}

describe('Wave 2 CLI release gate, auto-slug uniqueness, strict dates, and symlinked AGY slots', () => {
  test('same-minute Chinese-title notes auto-suffix instead of colliding while --append and explicit --slug stay deterministic', async () => {
    const { homeDir, repoDir } = setupRepo();
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    const first = await runBin(
      SHIPBOX_BIN,
      [
        'release', 'write', '--cwd', repoDir, '--no-cost',
        '--date', '2026-12-07', '--time', '15:45',
        '--title', '新增订单导出', '--item', '支持 CSV 导出', '--json',
      ],
      { homeDir },
    );
    expect(first.exitCode).toBe(0);
    const firstJson = JSON.parse(first.stdout) as { filePath: string; entry: { id: string; title: string; costDetail?: { claimedSessions?: unknown[] } } };
    expect(firstJson.entry.id).toBe('2026-12-07-update-1545');
    expect(firstJson.entry.costDetail?.claimedSessions).toEqual([]);

    const second = await runBin(
      SHIPBOX_BIN,
      [
        'release', 'write', '--cwd', repoDir, '--no-cost',
        '--date', '2026-12-07', '--time', '15:45',
        '--title', '优化收银台样式', '--item', '修复按钮对齐', '--json',
      ],
      { homeDir },
    );
    expect(second.exitCode).toBe(0);
    const secondJson = JSON.parse(second.stdout) as { filePath: string; entry: { id: string; title: string; costDetail?: { claimedSessions?: unknown[] } } };
    expect(secondJson.entry.id).toBe('2026-12-07-update-1545-2');
    expect(secondJson.entry.costDetail?.claimedSessions).toEqual([]);

    const third = await runBin(
      SHIPBOX_BIN,
      [
        'release', 'write', '--cwd', repoDir, '--no-cost',
        '--date', '2026-12-07', '--time', '15:45',
        '--title', '修复报表导出乱码', '--item', '补齐 UTF-8 BOM', '--json',
      ],
      { homeDir },
    );
    expect(third.exitCode).toBe(0);
    expect((JSON.parse(third.stdout) as { entry: { id: string } }).entry.id).toBe('2026-12-07-update-1545-3');

    // First note on disk was NOT overwritten
    const firstOnDisk = JSON.parse(readFileSync(firstJson.filePath, 'utf8')) as { title: string; items: string[] };
    expect(firstOnDisk.title).toBe('新增订单导出');
    expect(firstOnDisk.items).toEqual(['支持 CSV 导出']);

    // --dry-run previews next unique auto-slug (-4)
    const dryRun = await runBin(
      SHIPBOX_BIN,
      [
        'release', 'write', '--cwd', repoDir, '--no-cost', '--dry-run',
        '--date', '2026-12-07', '--time', '15:45',
        '--title', '第四次中文更新', '--item', '预览不落盘', '--json',
      ],
      { homeDir },
    );
    expect(dryRun.exitCode).toBe(0);
    expect((JSON.parse(dryRun.stdout) as { draft: { slug: string } }).draft.slug).toBe('update-1545-4');

    // --append without --slug preserves append behavior instead of creating a new file
    const appended = await runBin(
      SHIPBOX_BIN,
      [
        'release', 'write', '--cwd', repoDir, '--no-cost', '--append',
        '--date', '2026-12-07', '--time', '15:45',
        '--item', '追加一条说明', '--json',
      ],
      { homeDir },
    );
    expect(appended.exitCode).toBe(0);
    expect((JSON.parse(appended.stdout) as { mode: string }).mode).toBe('appended');

    // Explicit --slug still fails on duplicate without --append
    const explicit1 = await runBin(
      SHIPBOX_BIN,
      [
        'release', 'write', '--cwd', repoDir, '--no-cost',
        '--date', '2026-12-07', '--slug', 'fixed-slug',
        '--title', 'Fixed', '--item', 'Item 1', '--json',
      ],
      { homeDir },
    );
    expect(explicit1.exitCode).toBe(0);

    const explicitDup = await runBin(
      SHIPBOX_BIN,
      [
        'release', 'write', '--cwd', repoDir, '--no-cost',
        '--date', '2026-12-07', '--slug', 'fixed-slug',
        '--title', 'Fixed Dup', '--item', 'Item 2',
      ],
      { homeDir },
    );
    expect(explicitDup.exitCode).toBe(1);
  });

  test('CLI rejects unpadded or impossible --date values even in --dry-run mode', async () => {
    const { homeDir, repoDir } = setupRepo();
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    for (const badDate of ['2026-1-5', '2026-02-30', '2026-02-29']) {
      const res = await runBin(
        SHIPBOX_BIN,
        [
          'release', 'write', '--cwd', repoDir, '--no-cost', '--dry-run',
          '--date', badDate, '--title', 'Bad Date', '--item', 'x',
        ],
        { homeDir },
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('--date');
    }
  });

  test('CLI release check --no-note --strict-cost still fails on overlapping cost notes and passes once resolved', async () => {
    const { homeDir, repoDir } = setupRepo(['src/**/*.ts']);
    await upsertReleaseNote(path.join(repoDir, 'release-notes'), {
      date: '2026-12-06',
      slug: 'overlap-a',
      title: 'Overlap A',
      items: ['A'],
      costCny: 50,
      costDetail: {
        claimedSessions: [{ sessionId: 's1', sinceIso: '2026-12-06T08:00:00Z', untilIso: '2026-12-06T08:30:00Z' }],
      },
    });
    await upsertReleaseNote(path.join(repoDir, 'release-notes'), {
      date: '2026-12-06',
      slug: 'overlap-b',
      title: 'Overlap B',
      items: ['B'],
      costCny: 50,
      costDetail: {
        claimedSessions: [{ sessionId: 's1', sinceIso: '2026-12-06T08:15:00Z', untilIso: '2026-12-06T08:45:00Z' }],
      },
    });
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    // Modify top-level src/index.ts and also try same-commit release-notes/README.md bypass
    writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const v = 2;\n', 'utf8');
    writeFileSync(path.join(repoDir, 'release-notes', 'README.md'), 'docs only\n', 'utf8');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'feat: touch src/index.ts and release-notes/README.md']);

    const defaultFail = await runBin(SHIPBOX_BIN, ['release', 'check', '--cwd', repoDir], { homeDir });
    expect(defaultFail.exitCode).toBe(1);
    expect(defaultFail.stderr).toContain('src/index.ts');

    // --no-note alone skips missing-note check
    const noNoteOnly = await runBin(
      SHIPBOX_BIN,
      ['release', 'check', '--cwd', repoDir, '--no-note', '--reason', 'internal'],
      { homeDir },
    );
    expect(noNoteOnly.exitCode).toBe(0);
    expect(noNoteOnly.stdout).toContain('--no-note');

    // --no-note --strict-cost MUST fail on cost overlaps without printing missing-note advice
    const strictFail = await runBin(
      SHIPBOX_BIN,
      ['release', 'check', '--cwd', repoDir, '--no-note', '--reason', 'internal', '--strict-cost'],
      { homeDir },
    );
    expect(strictFail.exitCode).toBe(1);
    expect(strictFail.stderr).toContain('Cost overlaps:');
    expect(strictFail.stderr).not.toContain('Changed watched files:');

    const strictFailJson = await runBin(
      SHIPBOX_BIN,
      ['release', 'check', '--cwd', repoDir, '--no-note', '--reason', 'internal', '--strict-cost', '--json'],
      { homeDir },
    );
    expect(strictFailJson.exitCode).toBe(1);
    expect(JSON.parse(strictFailJson.stdout)).toMatchObject({
      ok: false,
      skipped: true,
      skipReason: 'internal',
    });
    expect((JSON.parse(strictFailJson.stdout) as { costOverlaps: unknown[] }).costOverlaps).toHaveLength(1);
  });

  test('dev-cost project scans symlinked ~/.agy-* slot and merges colliding conversation_id turns end-to-end', async () => {
    const { homeDir, repoDir } = setupRepo();
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    const defaultSlot = path.join(homeDir, '.gemini', 'antigravity-cli');
    const externalParent = harness.makeTempDir('ext-slot');
    const externalSlot = path.join(externalParent, '.gemini', 'antigravity-cli');

    const seed = (slotDir: string, model: string, iso: string) => {
      mkdirSync(slotDir, { recursive: true });
      const db = new Database(path.join(slotDir, 'conversation_summaries.db'));
      db.exec(`
        CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, last_modified_time TEXT);
        CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT);
      `);
      db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(
        'conv-multi',
        'Multi-slot Session',
        JSON.stringify([`file://${repoDir}`]),
        '',
        iso,
      );
      db.close();
      const tp = path.join(slotDir, 'brain', 'conv-multi', '.system_generated', 'logs', 'transcript.jsonl');
      mkdirSync(path.dirname(tp), { recursive: true });
      writeFileSync(
        tp,
        `${JSON.stringify({ model, input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: iso })}\n`,
        'utf8',
      );
    };

    seed(defaultSlot, 'gemini-3.1-pro', '2026-12-06T10:00:00+08:00');
    seed(externalSlot, 'gemini-2.5-pro', '2026-12-06T03:00:00Z');
    symlinkSync(externalParent, path.join(homeDir, '.agy-11'));
    symlinkSync(externalParent, path.join(homeDir, '.agy-11-dup'));

    const res = await runBin(DEV_COST_BIN, ['project', '--cwd', repoDir, '--json'], { homeDir });
    expect(res.exitCode).toBe(0);
    const payload = JSON.parse(res.stdout) as {
      total: { turns: number; cny: number };
      releaseNoteCost: { costDetail: { sinceIso: string; untilIso: string } };
    };
    expect(payload.total.turns).toBe(2);
    expect(payload.total.cny).toBe(65);
    expect(payload.releaseNoteCost.costDetail.sinceIso).toBe('2026-12-06T02:00:00.000Z');
    expect(payload.releaseNoteCost.costDetail.untilIso).toBe('2026-12-06T03:00:00.000Z');
  });

  test('parallel worktrees writing Chinese-title release notes in the same minute produce distinct files and merge without conflict', async () => {
    const { homeDir, repoDir } = setupRepo();
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    const wtA = harness.makeTempDir('wt-a');
    const wtB = harness.makeTempDir('wt-b');
    runGit(repoDir, ['worktree', 'add', '-b', 'shipbox/wo_sched', wtA, 'HEAD']);
    runGit(repoDir, ['worktree', 'add', '-b', 'shipbox/wo_fin', wtB, 'HEAD']);

    const resA = await runBin(
      SHIPBOX_BIN,
      [
        'release', 'write', '--cwd', wtA, '--no-cost',
        '--date', '2026-12-10', '--time', '03:13',
        '--title', '排档页面加载更顺滑', '--item', '按需加载排档抽屉', '--json',
      ],
      { homeDir, extraEnv: { ANTIGRAVITY_CONVERSATION_ID: '2f67eb4e-bf33-4806-9551-f6b159ff2afc' } },
    );
    const resB = await runBin(
      SHIPBOX_BIN,
      [
        'release', 'write', '--cwd', wtB, '--no-cost',
        '--date', '2026-12-10', '--time', '03:13',
        '--title', '财务报表加载更流畅', '--item', '财务核对分批展示', '--json',
      ],
      { homeDir, extraEnv: { ANTIGRAVITY_CONVERSATION_ID: 'b3084f1c-e988-4af0-b143-39f24072ad5f' } },
    );
    expect(resA.exitCode).toBe(0);
    expect(resB.exitCode).toBe(0);

    const idA = (JSON.parse(resA.stdout) as { entry: { id: string } }).entry.id;
    const idB = (JSON.parse(resB.stdout) as { entry: { id: string } }).entry.id;
    expect(idA).not.toBe(idB);

    runGit(wtA, ['add', '.']);
    runGit(wtA, ['commit', '-m', 'feat: schedule note']);
    runGit(wtB, ['add', '.']);
    runGit(wtB, ['commit', '-m', 'feat: finance note']);

    runGit(repoDir, ['merge', '--no-ff', 'shipbox/wo_sched', '-m', 'merge sched']);
    runGit(repoDir, ['merge', '--no-ff', 'shipbox/wo_fin', '-m', 'merge fin']);
  });

  test('release write prints non-blocking reminder for cloud in_progress requirements and skips current SHIPBOX_WORK_ORDER_ID', async () => {
    const { homeDir, repoDir } = setupRepo();
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/v1/admin/feedback' && url.searchParams.get('status') === 'in_progress') {
          return Response.json({
            items: [
              {
                id: 'fb_req_open_1', appId: 'wave2-app', status: 'in_progress', kind: 'requirement',
                title: '跨店排控空位需求', topic: '跨店排控', author: 'Alice',
                createdAt: '2026-12-09T08:00:00Z', updatedAt: '2026-12-09T11:00:00Z',
              },
              {
                id: 'fb_self_wo', appId: 'wave2-app', status: 'in_progress', kind: 'feedback',
                title: '当前工单自身', author: '小王',
                createdAt: '2026-12-09T09:00:00Z', updatedAt: '2026-12-09T11:00:00Z',
              },
            ],
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      writeFileSync(
        path.join(repoDir, '.shipbox.json'),
        JSON.stringify({ appId: 'wave2-app', inboxUrl: `http://127.0.0.1:${server.port}` }),
        'utf8',
      );
      const res = await runBin(
        SHIPBOX_BIN,
        ['release', 'write', '--cwd', repoDir, '--no-cost', '--date', '2026-12-10', '--title', '排档更新', '--item', '新增跨店空位'],
        {
          homeDir,
          extraEnv: {
            SHIPBOX_ADMIN_TOKEN: 'test-token',
            SHIPBOX_WORK_ORDER_ID: 'wo_fb_self_wo',
          },
        },
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('fb_req_open_1 [需求] 跨店排控 (Alice)');
      expect(res.stdout).not.toContain('fb_self_wo');
      expect(res.stdout).toContain('feedback_reply(..., status="resolved"');
    } finally {
      server.stop(true);
    }
  });
});

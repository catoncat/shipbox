import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DaemonStore, defaultExecCmd, loadDaemonLocalConfig,
  resolveDaemonConfigPath, resolveDaemonDbPath, resolveWorktreePath,
  saveDaemonLocalConfig, startDaemonHttpServer,
} from '@shipbox/daemon';
import { runDaemonCommand } from '../src/cmd-daemon';

const tmpDirs: string[] = [];
const prevHome = process.env.HOME;

afterEach(() => {
  process.env.HOME = prevHome;
  while (tmpDirs.length > 0) {
    try { rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

async function initRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await defaultExecCmd('git', ['init', '-b', 'main'], { cwd: dir });
  await defaultExecCmd('git', ['config', 'user.email', 'test@shipbox.local'], { cwd: dir });
  await defaultExecCmd('git', ['config', 'user.name', 'Shipbox Test'], { cwd: dir });
  writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  await defaultExecCmd('git', ['add', '.'], { cwd: dir });
  await defaultExecCmd('git', ['commit', '-m', 'init'], { cwd: dir });
}

async function captureStdout(fn: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  let out = '';
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await fn(), stdout: out };
  } finally {
    process.stdout.write = orig;
  }
}

describe('shipbox daemon ship CLI', () => {
  test('proxies through shipboxd HTTP API with waitForLock and resolutionNote when daemon is running', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cli-ship-http-'));
    tmpDirs.push(root);
    const homeDir = path.join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    process.env.HOME = homeDir;

    const store = new DaemonStore(resolveDaemonDbPath(homeDir));
    const wo = store.upsertWorkOrder({
      id: 'wo_cli_http', appId: 'demo-hub', title: 'CLI proxy test', status: 'in_progress', track: 'B',
      sessionRef: 'block:rex-1',
    });
    const received: Array<{ id: string; opts: Record<string, unknown> }> = [];
    const cfgPath = resolveDaemonConfigPath(homeDir);
    const baseCfg = loadDaemonLocalConfig(cfgPath);
    const srv = startDaemonHttpServer({
      store, port: 0, homeDir, version: '0.4.0-test',
      getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null }),
      loadConfig: () => baseCfg, saveConfig: () => {},
      onTriageWorkOrder: async () => { throw new Error('unused'); },
      onRunAcpWorker: async () => { throw new Error('unused'); },
      onAttachRex: async () => { throw new Error('unused'); },
      onShipWorkOrder: async (id, opts) => {
        received.push({ id, opts: { ...(opts ?? {}) } });
        return {
          ok: true, code: 'shipped', message: 'proxied ok', workOrder: { ...wo, status: 'shipped' },
          merged: true, deployed: true, deployCommand: 'echo ok', worktreeCleaned: true, mainBranch: 'main', outputTail: null,
        };
      },
    });
    try {
      saveDaemonLocalConfig({ ...baseCfg, httpPort: srv.port }, cfgPath);
      const run = await captureStdout(() =>
        runDaemonCommand(['ship', 'wo_cli_http', '--commit-dirty', '--resolution-note', '已上线：筛选已加好', '--json']),
      );
      expect(run.code).toBe(0);
      expect(JSON.parse(run.stdout)).toMatchObject({ ok: true, code: 'shipped', message: 'proxied ok' });
      expect(received).toEqual([{
        id: 'wo_cli_http',
        opts: { commitDirty: true, dryRun: false, waitForLock: true, resolutionNote: '已上线：筛选已加好' },
      }]);

      const noWaitRun = await captureStdout(() => runDaemonCommand(['ship', 'wo_cli_http', '--no-wait', '--dry-run', '--json']));
      expect(noWaitRun.code).toBe(0);
      expect(received[1]).toEqual({
        id: 'wo_cli_http',
        opts: { commitDirty: false, dryRun: true, waitForLock: false },
      });
    } finally {
      srv.close();
      store.close();
    }
  });

  test('falls back to local shipWorkOrderAction when shipboxd HTTP API is disabled/stopped', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cli-ship-local-'));
    tmpDirs.push(root);
    const homeDir = path.join(root, 'home');
    const repoRoot = path.join(root, 'repo');
    mkdirSync(homeDir, { recursive: true });
    await initRepo(repoRoot);
    process.env.HOME = homeDir;

    const cfgPath = resolveDaemonConfigPath(homeDir);
    saveDaemonLocalConfig({
      ...loadDaemonLocalConfig(cfgPath),
      httpPort: 0,
      repoPaths: { 'demo-hub': repoRoot },
    }, cfgPath);
    const store = new DaemonStore(resolveDaemonDbPath(homeDir));
    try {
      const wt = resolveWorktreePath(homeDir, 'demo-hub', 'wo_cli_local');
      mkdirSync(path.dirname(wt), { recursive: true });
      await defaultExecCmd('git', ['worktree', 'add', '-B', 'shipbox/wo_cli_local', wt, 'HEAD'], { cwd: repoRoot });
      writeFileSync(path.join(wt, 'feat.ts'), 'export const x = 1;\n', 'utf8');
      await defaultExecCmd('git', ['add', 'feat.ts'], { cwd: wt });
      await defaultExecCmd('git', ['commit', '-m', 'feat: local'], { cwd: wt });
      store.upsertWorkOrder({
        id: 'wo_cli_local', appId: 'demo-hub', title: 'Offline fallback', status: 'ready_review', track: 'B',
        worktreePath: wt,
      });
    } finally {
      store.close();
    }

    const dry = await captureStdout(() => runDaemonCommand(['ship', 'wo_cli_local', '--dry-run', '--json']));
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ ok: true, code: 'dry_run' });
  });

  test('work-orders supports progressive pagination, compact previews, filtering, and --id full inspection', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cli-wo-page-'));
    tmpDirs.push(root);
    const homeDir = path.join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    process.env.HOME = homeDir;

    const store = new DaemonStore(resolveDaemonDbPath(homeDir));
    const longSummary = `DETAIL_START ${'很长的交付摘要内容。'.repeat(40)} DETAIL_END`;
    try {
      store.upsertWorkOrder({
        id: 'wo_fb_req_1', appId: 'demo-hub', title: '跨店排控空位需求', status: 'collected',
        kind: 'requirement', track: 'C', primaryThreadId: 'fb_req_1', workerSummary: longSummary,
      });
      store.upsertWorkOrder({
        id: 'wo_fb_bug_1', appId: 'demo-hub', title: '修复财务卡顿', status: 'shipped',
        kind: 'feedback', track: 'A', primaryThreadId: 'fb_bug_1', workerSummary: 'short',
      });
      store.upsertWorkOrder({
        id: 'wo_fb_bug_2', appId: 'demo-hub', title: '排档筛选异常', status: 'needs_human',
        kind: 'feedback', track: 'B', primaryThreadId: 'fb_bug_2', workerSummary: longSummary,
      });
    } finally {
      store.close();
    }

    const page1 = await captureStdout(() =>
      runDaemonCommand(['work-orders', '--app', 'demo-hub', '--open', '--limit', '1', '--offset', '0', '--json']),
    );
    expect(page1.code).toBe(0);
    const p1 = JSON.parse(page1.stdout) as {
      total: number; count: number; hasMore: boolean; nextOffset: number | null; compact: boolean;
      items: Array<Record<string, unknown>>;
    };
    expect(p1).toMatchObject({ total: 2, count: 1, hasMore: true, nextOffset: 1, compact: true });
    expect(p1.items[0]?.workerSummary).toBeUndefined();
    expect(p1.items[0]?.workerSummaryTruncated).toBe(true);
    expect(String(p1.items[0]?.workerSummaryPreview ?? '')).not.toContain('DETAIL_END');

    const page2 = await captureStdout(() =>
      runDaemonCommand(['work-orders', '--app', 'demo-hub', '--open', '--limit', '1', '--offset', '1', '--json']),
    );
    const p2 = JSON.parse(page2.stdout) as { count: number; hasMore: boolean; nextOffset: number | null };
    expect(p2).toMatchObject({ count: 1, hasMore: false, nextOffset: null });

    const reqOnly = await captureStdout(() =>
      runDaemonCommand(['work-orders', '--app', 'demo-hub', '--kind', 'requirement', '--q', '排控', '--json']),
    );
    const r = JSON.parse(reqOnly.stdout) as { total: number; items: Array<{ id: string }> };
    expect(r.total).toBe(1);
    expect(r.items[0]?.id).toBe('wo_fb_req_1');

    const byThread = await captureStdout(() =>
      runDaemonCommand(['work-orders', '--id', 'fb_req_1', '--json']),
    );
    expect(byThread.code).toBe(0);
    const detail = JSON.parse(byThread.stdout) as { workOrder: { id: string; workerSummary: string } };
    expect(detail.workOrder.id).toBe('wo_fb_req_1');
    expect(detail.workOrder.workerSummary).toContain('DETAIL_END');
  });
});

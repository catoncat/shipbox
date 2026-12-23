import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  DaemonStore, loadDaemonLocalConfig, resolveDaemonConfigPath, resolveDaemonDbPath,
  resolveWorktreePath, createDaemonLogger, runShipboxDaemon, saveDaemonLocalConfig, startDaemonHttpServer,
} from '@shipbox/daemon';
import { runDaemonCommand } from '../src/cmd-daemon';
import { ADMIN_TOKEN, project, runGit } from './helpers';

async function daemon(homeDir: string, ...args: string[]) {
  const previous = process.env.HOME;
  const write = process.stdout.write;
  let stdout = '';
  process.env.HOME = homeDir;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    return true;
  }) as typeof write;
  try {
    expect(await runDaemonCommand([...args, '--json'])).toBe(0);
    return JSON.parse(stdout);
  } finally {
    process.stdout.write = write;
    process.env.HOME = previous;
  }
}

test('shipping proxies lock options to the daemon, then falls back to the local worktree offline', async () => {
  using ctx = project();
  const { homeDir, repoDir, git } = ctx;
  const appId = 'demo-hub';
  const id = 'wo_cli';
  const cfgPath = resolveDaemonConfigPath(homeDir);
  const config = { ...loadDaemonLocalConfig(cfgPath), repoPaths: { [appId]: repoDir } };
  const worktreePath = resolveWorktreePath(homeDir, appId, id);
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'init');
  const before = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-b', 'shipbox/' + id, worktreePath, 'HEAD');
  writeFileSync(path.join(worktreePath, 'feat.ts'), 'export const x = 1;\n');
  runGit(worktreePath, ['add', 'feat.ts']);
  runGit(worktreePath, ['commit', '-m', 'feat: local']);

  const store = new DaemonStore(resolveDaemonDbPath(homeDir));
  const workOrder = store.upsertWorkOrder({ id, appId, worktreePath, title: 'Filter', status: 'ready_review', track: 'B' });
  const received: unknown[] = [];
  const unused = async () => { throw new Error('unexpected dispatch'); };
  const srv = startDaemonHttpServer({
    store, port: 0, homeDir, version: 'test',
    getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null }),
    loadConfig: () => config, saveConfig() {},
    onTriageWorkOrder: unused, onRunAcpWorker: unused, onAttachRex: unused,
    onShipWorkOrder: async (key, opts) => {
      received.push({ key, ...opts });
      return {
        ok: true, code: 'shipped', message: 'proxied', workOrder: { ...workOrder, status: 'shipped' },
        merged: true, deployed: true, deployCommand: 'echo ok', worktreeCleaned: true, mainBranch: 'main', outputTail: null,
      };
    },
  });
  const ship = (...flags: string[]) => daemon(homeDir, 'ship', id, ...flags);
  try {
    saveDaemonLocalConfig({ ...config, httpPort: srv.port }, cfgPath);
    const resolutionNote = '筛选已加好';
    expect(await ship('--commit-dirty', '--resolution-note', resolutionNote)).toMatchObject({ code: 'shipped', message: 'proxied' });
    await ship('--no-wait', '--dry-run');
    expect(received).toEqual([
      { key: id, commitDirty: true, dryRun: false, waitForLock: true, resolutionNote },
      { key: id, commitDirty: false, dryRun: true, waitForLock: false },
    ]);
  } finally {
    srv.close();
    store.close();
  }
  saveDaemonLocalConfig({ ...config, httpPort: 0 }, cfgPath);
  expect(await ship('--dry-run')).toMatchObject({ ok: true, code: 'dry_run' });
  expect(git('rev-parse', 'HEAD')).toBe(before);
});

test('open work orders page by compact preview while thread lookup returns the full summary', async () => {
  using ctx = project();
  const appId = 'demo-hub';
  const workerSummary = `DETAIL_START ${'很长的交付摘要内容。'.repeat(40)} DETAIL_END`;
  const store = new DaemonStore(resolveDaemonDbPath(ctx.homeDir));
  try {
    store.upsertWorkOrder({
      id: 'wo_req', appId, title: '跨店排控空位需求', status: 'collected', kind: 'requirement',
      track: 'C', primaryThreadId: 'fb_req', workerSummary,
    });
    store.upsertWorkOrder({ id: 'wo_done', appId, title: '财务卡顿', status: 'shipped', track: 'A' });
    store.upsertWorkOrder({ id: 'wo_bug', appId, title: '筛选异常', status: 'needs_human', track: 'B', workerSummary });
  } finally {
    store.close();
  }
  const list = (...args: string[]) => daemon(ctx.homeDir, 'work-orders', '--app', appId, ...args);
  const first = await list('--open', '--limit', '1');
  expect(first).toMatchObject({ total: 2, count: 1, hasMore: true, nextOffset: 1, compact: true });
  expect(first.items[0].workerSummary).toBeUndefined();
  expect(first.items[0].workerSummaryTruncated).toBe(true);
  expect(first.items[0].workerSummaryPreview).not.toContain('DETAIL_END');
  const second = await list('--open', '--limit', '1', '--offset', String(first.nextOffset));
  expect(second).toMatchObject({ count: 1, hasMore: false, nextOffset: null });
  expect([first.items[0].id, second.items[0].id].sort()).toEqual(['wo_bug', 'wo_req']);
  expect(await list('--kind', 'requirement', '--q', '排控')).toMatchObject({ total: 1, items: [{ id: 'wo_req' }] });
  expect(await list('--id', 'fb_req')).toMatchObject({ workOrder: { id: 'wo_req', workerSummary } });
});

test('cancelling a drain mid-feedback resumes SSE after that event without replaying it', async () => {
  using ctx = project();
  const { baseUrl, instance } = ctx.startInboxServer();
  const appId = 'demo';
  instance.store.upsertApp({ appId, name: 'Demo', allowedOrigins: ['*'] });
  const submit = (message: string) => instance.store.createFeedback({
    submission: { appId, message, route: '/demo', viewport: { width: 1200, height: 800, dpr: 1 } },
  }).id;
  const first = submit('first report');
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const httpPort = probe.port!;
  probe.stop(true);
  const restart = (flag: string) => ctx.json(['daemon', 'restart', flag], {
    extraEnv: { SHIPBOX_DAEMON_HTTP_PORT: String(httpPort) },
  });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const next = Promise.withResolvers<string>();
  const stop = new AbortController();
  const deadline = AbortSignal.timeout(4000);
  const done = runShipboxDaemon({
    baseUrl, adminToken: ADMIN_TOKEN, homeDir: ctx.homeDir, httpPort, noRex: true,
    signal: AbortSignal.any([stop.signal, deadline]), logger: createDaemonLogger(() => {}),
    extraPlugins: [{
      name: 'hold-first',
      async onFeedbackReceived(event) {
        if (event.threadId !== first) return next.resolve(event.threadId);
        started.resolve();
        await release.promise;
      },
    }],
  });
  try {
    await Promise.race([started.promise, done]);
    expect((await restart('--drain')).state).toBe('draining');
    expect((await restart('--cancel')).state).toBe('cancelled');
    release.resolve();
    const second = submit('second report');
    expect(await Promise.race([next.promise, done])).toBe(second);
    expect((await restart('--drain')).state).toBe('draining');
    expect(await done).toEqual({ eventsSeen: 2, cursor: 2 });
    expect(deadline.aborted).toBe(false);
  } finally {
    release.resolve();
    stop.abort();
    await done;
  }
});

test('daemon policy --max-workers validates bounds, persists config, prints the limit, and nudges a live daemon', async () => {
  using ctx = project();
  const cfgPath = resolveDaemonConfigPath(ctx.homeDir);
  const store = new DaemonStore(resolveDaemonDbPath(ctx.homeDir));
  let reloaded = 0;
  const unused = async () => { throw new Error('unexpected dispatch'); };
  const srv = startDaemonHttpServer({
    store, port: 0, homeDir: ctx.homeDir, version: 'test',
    getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null }),
    loadConfig: () => { reloaded += 1; return loadDaemonLocalConfig(cfgPath); },
    saveConfig() {},
    onTriageWorkOrder: unused, onRunAcpWorker: unused, onAttachRex: unused, onShipWorkOrder: unused,
  });
  try {
    saveDaemonLocalConfig({ httpPort: srv.port }, cfgPath);
    const updated = await daemon(ctx.homeDir, 'policy', '--max-workers', '4');
    expect(updated).toMatchObject({ ok: true, updated: true, resolved: { dispatch: { maxConcurrentWorkers: 4 } } });
    expect(reloaded).toBe(1);
    expect(loadDaemonLocalConfig(cfgPath).dispatch?.maxConcurrentWorkers).toBe(4);

    // Human-readable output includes the concurrency limit.
    const previous = process.env.HOME;
    const write = process.stdout.write;
    let text = '';
    process.env.HOME = ctx.homeDir;
    process.stdout.write = ((chunk: string | Uint8Array) => { text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(); return true; }) as typeof write;
    try {
      expect(await runDaemonCommand(['policy'])).toBe(0);
    } finally {
      process.stdout.write = write;
      process.env.HOME = previous;
    }
    expect(text).toContain('maxWorkers=4');

    for (const bad of ['0', '11', '2.5', 'abc']) {
      await expect(daemon(ctx.homeDir, 'policy', '--max-workers', bad)).rejects.toThrow('--max-workers must be an integer between 1 and 10');
    }
    expect(loadDaemonLocalConfig(cfgPath).dispatch?.maxConcurrentWorkers).toBe(4);
  } finally {
    srv.close();
    store.close();
  }
});

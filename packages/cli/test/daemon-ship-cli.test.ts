import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  applySplit, proposeSplit, rollbackSplit, DaemonStore, loadDaemonLocalConfig, resolveDaemonConfigPath, resolveDaemonDbPath,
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
  expect(await list('--id', 'fb_req')).toMatchObject({ workOrder: { id: 'wo_req', workerSummary }, deliveries: [] });
  for (const id of ['wo_req', 'fb_req']) {
    await expect(daemon(ctx.homeDir, 'work-orders', '--app', 'other-hub', '--id', id)).rejects.toThrow('WorkOrder not found');
  }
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

test('a restart that a running daemon does not confirm never starts the service over it', async () => {
  using ctx = project();
  let answer = () => Promise.resolve(new Response('busy', { status: 503 }));
  using srv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => answer() });
  saveDaemonLocalConfig({ httpPort: srv.port }, resolveDaemonConfigPath(ctx.homeDir));
  await expect(daemon(ctx.homeDir, 'restart', '--drain')).rejects.toThrow('did not confirm the request (HTTP 503)');
  await expect(daemon(ctx.homeDir, 'restart', '--cancel')).rejects.toThrow('did not confirm the request (HTTP 503)');
  answer = () => new Promise(() => {});
  await expect(daemon(ctx.homeDir, 'restart', '--drain')).rejects.toThrow('did not confirm the request');
}, 15_000);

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

test('an agent runs the actions the daemon publishes through MCP and the CLI', async () => {
  using ctx = project();
  const store = new DaemonStore(resolveDaemonDbPath(ctx.homeDir));
  const add = (id: string, status: 'needs_human' | 'ready_review' | 'in_progress' | 'collected') => store.upsertWorkOrder({
    id, appId: 'demo', title: id, status, track: 'B', worktreePath: '/tmp/' + id, ...(status === 'collected' && { kind: 'requirement' as const }),
  });
  for (const id of ['wo_kind', 'wo_close', 'wo_note']) add(id, 'needs_human');
  add('wo_ship', 'ready_review');
  add('wo_busy', 'in_progress');
  add('wo_digest', 'collected');
  add('wo_split', 'needs_human');
  const cfgPath = resolveDaemonConfigPath(ctx.homeDir);
  const reviewed: string[] = [];
  const shipped: string[] = [];
  const unused = async () => { throw new Error('unexpected dispatch'); };
  const srv = startDaemonHttpServer({
    store, port: 0, homeDir: ctx.homeDir, version: 'test',
    getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null }),
    loadConfig: () => loadDaemonLocalConfig(cfgPath), saveConfig: config => saveDaemonLocalConfig(config, cfgPath), onTriageWorkOrder: unused, onAttachRex: unused,
    reviewObservation: async (id, decision) => { reviewed.push(id + ' ' + decision); return true; },
    onSplitWorkOrder: async (workOrderId, { action, plan, dispatch, ...opts }) => ({
      children: [], requirements: [], linked: [], dropped: [], alreadyApplied: false, dispatched: [],
      ...(action === 'propose' ? { parent: proposeSplit(store, { workOrderId, plan: plan! }) }
        : action === 'apply' ? applySplit(store, { workOrderId, autoDispatch: dispatch, ...opts }) : rollbackSplit(store, { workOrderId })),
    }),
    onRunAcpWorker: async id => ({ started: true, workOrder: store.getWorkOrder(id)! }),
    onDigestWorkOrder: async id => ({ workOrder: store.getWorkOrder(id)!, digest: null, costCny: null, error: 'model offline' }),
    onShipWorkOrder: async id => {
      shipped.push(id);
      return {
        ok: true, code: 'shipped', message: 'Shipped', workOrder: store.getWorkOrder(id)!, merged: true, deployed: true,
        deployCommand: null, worktreeCleaned: false, mainBranch: 'main', outputTail: null,
      };
    },
  });
  const mcp = async (...calls: [string, object][]) => {
    const stdin = calls.map(([name, args], id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n').join('');
    const { stdout } = await ctx.run(['mcp'], { stdin });
    return stdout.trim().split('\n').map(line => {
      const { isError, content } = JSON.parse(line).result;
      return isError ? { error: content[0].text as string } : JSON.parse(content[0].text);
    });
  };
  try {
    saveDaemonLocalConfig({ httpPort: srv.port }, cfgPath);
    const [matched, outside] = await mcp(
      ['order_get', { id: 'wo_ship', appId: 'demo' }],
      ['order_get', { id: 'wo_ship', appId: 'other-hub' }],
    );
    expect(matched).toMatchObject({ order: { id: 'wo_ship', appId: 'demo' }, deliveries: [] });
    expect(outside.error).toContain('not found');
    // The app moved. Inspect the actual target from a named archive, never the
    // process cwd, another app's binding, or the parent of a missing checkout.
    ctx.git('init', '-b', 'main');
    ctx.git('commit', '--allow-empty', '-m', 'base');
    const base = ctx.git('rev-parse', 'HEAD');
    ctx.git('commit', '--allow-empty', '-m', 'target');
    const head = ctx.git('rev-parse', 'HEAD');
    const when = new Date().toISOString();
    const workOrderId = 'wo_history';
    store.upsertWorkOrder({ id: workOrderId, appId: 'demo', title: 'Earlier', status: 'shipped', track: 'B', primaryThreadId: 'fb_earlier' });
    store.runs.save({ runId: 'prior', workOrderId, epoch: 1, trigger: 'initial', ownerKind: 'sidecar', ownerRef: null,
      status: 'shipped', accountSlot: null, acpSessionId: null, model: null, costCny: null, error: null, startedAt: when, endedAt: when });
    store.deliveries.save({ deliveryId: 'earlier', runId: 'prior', workOrderId, candidateSha: base, baseRef: 'main',
      requiredChecks: [], proofCommitSha: null, proofOutcome: null, merged: true, pushed: true, deployed: true, deployCommand: null,
      receipt: 'head=' + head + ' | exitCode=0', status: 'succeeded', error: null, startedAt: when, endedAt: when });
    const subdir = path.join(ctx.repoDir, 'nested');
    mkdirSync(subdir);
    const args = ['daemon', 'work-orders', '--app', 'demo', '--id', workOrderId];
    const settings = { httpPort: srv.port, repoPaths: { demo: subdir } };
    saveDaemonLocalConfig({ ...settings, sourceArchives: { another: [ctx.repoDir] } }, cfgPath);
    const prior = (await ctx.json(args)).deliveries[0];
    expect(prior.head).toBe(head);
    expect(prior.localSources).toBeUndefined();
    saveDaemonLocalConfig({ ...settings, sourceArchives: { demo: [ctx.repoDir] } }, cfgPath);
    const [history] = await mcp(['order_get', { id: workOrderId, appId: 'demo' }]);
    expect(history.deliveries[0]).toEqual({ ...prior, localSources: [{ repo: ctx.repoDir, parents: [base] }] });
    expect((await ctx.json(args)).deliveries).toEqual(history.deliveries);
    expect((await ctx.run(args)).stdout).toContain(ctx.repoDir);

    const start = '2026-01-02T12:00:00.000Z';
    const later = '2026-01-02T12:00:12.000Z';
    const question = '背景'.repeat(300) + '是否改用另一种计费方式？';
    store.recordWorkOrderEvent({
      workOrderId, kind: 'owner_asked', summary: question, createdAt: start,
      fromStatus: null, toStatus: null, model: null, accountSlot: null, costCny: null, acpSessionId: null, error: null,
    });
    store.operatorNotes.add(workOrderId, '同意', start);
    store.operatorNotes.addFeedback(workOrderId, 'fb', { body: '员工建议', origin: 'reporter' });
    store.operatorNotes.add(workOrderId, '合并说明', later, undefined, [], 'merge');
    const correction = store.operatorNotes.add(workOrderId, '原因'.repeat(150) + '点错了，别切换', later);
    store.operatorNotes.markSending([correction], true);
    const params = { id: workOrderId, appId: 'demo', ownerHistoryOnly: true };
    const [conversation, wrongApp, unscoped] = await mcp(['order_get', params],
      ['order_get', { ...params, appId: 'other-hub' }], ['order_get', { id: workOrderId, ownerHistoryOnly: true }]);
    expect(wrongApp.error).toContain('not found');
    expect(unscoped.error).toContain('appId');
    expect(conversation).toEqual(await ctx.json([...args, '--owner-history']));
    expect(conversation.threadIds).toEqual(['fb_earlier']);
    expect(conversation.ownerHistory).toMatchObject([
      { kind: 'questionToOwner', text: question },
      { kind: 'operatorNote', text: '同意', createdAt: start },
      { kind: 'merge', createdAt: later },
      { kind: 'operatorNote', text: correction.body, createdAt: later, deliveredAt: null, unconfirmed: true },
    ]);
    expect(conversation.ownerHistory).toHaveLength(4);
    expect(JSON.stringify(conversation)).not.toMatch(/员工建议|合并说明/);
    expect(conversation.deliveries).toBeUndefined();

    const [list, ship, close, note, busy, digest, typo, stray] = await mcp(
      ['orders_list', { q: 'wo_ship' }],
      ['order_act', { id: 'wo_ship', action: 'ship' }],
      ['order_act', { id: 'wo_close', action: 'close' }],
      ['order_act', { id: 'wo_note', action: 'note', text: '先看导出' }],
      ['order_act', { id: 'wo_busy', action: 'ship' }],
      ['order_act', { id: 'wo_digest', action: 'digest' }],
      ['order_act', { id: 'wo_note', action: 'shipp' }],
      ['order_act', { id: 'wo_note', action: 'drop', text: '下周再说' }],
    );
    expect(list).toMatchObject({ total: 1, items: [{ id: 'wo_ship', availableActions: expect.arrayContaining(['ship', 'close']) }] });
    expect(ship).toMatchObject({ ok: true, message: 'Shipped' });
    expect(shipped).toEqual(['wo_ship']);
    expect(close).toMatchObject({ ok: true, order: { status: 'shipped', resolutionKind: 'manual_closed' } });
    expect(note.ok).toBe(true);
    expect(store.operatorNotes.list('wo_note').map(n => n.body)).toEqual(['先看导出']);
    expect(busy.error).toContain('work_order_active');
    expect(digest.error).toContain('model offline');
    expect(typo.error).toContain('Expected one of');
    // Text that an action cannot carry is refused, not dropped.
    expect(stray.error).toContain('takes no text');
    expect(store.getWorkOrder('wo_note')!.status).toBe('needs_human');

    const part = (key: string, more = {}) => ({
      localKey: key, action: 'spawn_ticket', title: 'Part ' + key, acceptance: key + ' works', scopePaths: ['src/' + key], mergeRejectionReason: 'ships alone', ...more,
    });
    const [alone, split, again, undo, set, global] = await mcp(
      ['order_split', { id: 'wo_split', items: [part('a')] }],
      ['order_split', { id: 'wo_split', items: [part('a'), part('b', { dependsOn: ['a'] })] }],
      ['order_split', { id: 'wo_split', items: [part('c'), part('d')] }],
      ['order_act', { id: 'wo_split', action: 'unsplit' }],
      ['settings_update', { appId: 'demo', change: { dispatch: { maxConcurrentWorkers: 99, autoRecover: true, autoRecovr: true } } }],
      ['settings_get', {}],
      ['lead_review', { id: 'fb_1', decision: 'confirm' }],
    );
    expect(alone.error).toContain('trivial_split');
    expect(split).toMatchObject({ ok: true, children: [{ title: 'Part a' }, { title: 'Part b' }], order: { status: 'coordinating' } });
    expect(split.order.availableActions).toContain('unsplit');
    expect(again.error).toContain('already_split');
    expect(undo).toMatchObject({ ok: true, order: { status: 'ready_review' } });
    expect(store.listChildWorkOrders('wo_split')).toEqual([]);
    // A misspelt name and a number over the limit must not look saved.
    expect(set).toMatchObject({ ok: false, resolved: { dispatch: { autoRecover: true } } });
    expect(set.notSaved.map((n: { setting: string }) => n.setting)).toEqual(['dispatch.maxConcurrentWorkers', 'dispatch.autoRecovr']);
    expect(global).toMatchObject({ resolved: { dispatch: { autoRecover: false } }, stored: { httpPort: srv.port } });
    expect(reviewed).toEqual(['fb_1 confirm']);

    expect(await ctx.json(['daemon', 'do', 'wo_kind', 'to_requirement'])).toMatchObject({ ok: true, order: { status: 'collected' } });
    expect((await ctx.run(['daemon', 'do', 'wo_kind'])).stdout).toContain('+ develop');
    expect((await ctx.run(['daemon', 'do', 'wo_busy', 'ship'], { code: 1 })).stderr).toContain('work_order_active');
  } finally {
    srv.close();
    store.close();
  }
  expect((await mcp(['orders_list', {}]))[0].error).toContain('not running');
});

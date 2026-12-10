import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, saveGlobalConfig } from '@shipbox/core';
import {
  buildLaunchAgentPlist, computeBackoffMs, createDaemonLogger, createRexAgyCodexPlugin, createSseClient,
  DaemonStore, getLaunchAgentStatus, installLaunchAgent, LAUNCH_AGENT_LABEL, PluginBus, readDaemonLogs,
  resolveRepoRootForApp, startLaunchAgent, stopLaunchAgent, uninstallLaunchAgent,
  type DaemonEvent, type DaemonPlugin, type ExecCmdFn,
} from '../src/index';
import { ADMIN_TOKEN, createTestHarness, runBin, SHIPBOX_BIN } from './helpers';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());
const silentLogger = createDaemonLogger(() => {});

function makeEvent(overrides: Partial<DaemonEvent> & { id: number }): DaemonEvent {
  return {
    eventType: 'feedback.created',
    appId: 'shop-web',
    threadId: `fb_000${overrides.id}`,
    payload: { title: 'Checkout button stuck', route: '/checkout', author: 'alice' },
    createdAt: '2026-12-06T12:00:00Z',
    ...overrides,
  };
}

describe('shipboxd M3 local daemon, 4-hook plugin bus, SQLite store, Rex orchestrator, and launchd', () => {
  test('DaemonStore enforces 0700/0600 perms, cursor & processed_events durability, M:N WorkOrder links, and cascade delete', () => {
    const dbPath = path.join(harness.makeTempDir('daemon-store'), 'cfg', 'daemon.db');
    const s1 = new DaemonStore(dbPath);
    expect(statSync(path.dirname(dbPath)).mode & 0o777).toBe(0o700);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    expect(s1.getCursor()).toBe(0);

    s1.setCursor(19);
    s1.markEventProcessed({ eventId: 19, eventType: 'feedback.created', appId: 'shop-web', threadId: 'fb_1', outcome: 'dispatch:spawned_new' });
    const wo1 = s1.upsertWorkOrder({
      id: 'wo_1', appId: 'shop-web', title: 'Fix checkout', status: 'in_progress', track: 'A',
      worktreePath: '/tmp/wt-1', sessionRef: 'block:1', threadIds: ['fb_1', 'fb_2'],
    });
    expect(wo1.threadIds).toEqual(['fb_1', 'fb_2']);
    const wo2 = s1.upsertWorkOrder({ id: 'wo_2', appId: 'shop-web', title: 'Add export', status: 'queued', track: 'B', threadIds: ['fb_1'] });
    s1.linkThreadToWorkOrder('wo_2', 'fb_3');
    expect(s1.listWorkOrders({ appId: 'shop-web' }).find(w => w.id === wo2.id)?.threadIds).toEqual(['fb_1', 'fb_3']);
    s1.upsertOrchestrator({ appId: 'shop-web', repoRoot: '/src/shop-web', rexWindowId: 'win:1', rexBlockId: 'blk:1', lastDispatchedAt: '2026-12-06T12:00:00Z' });
    s1.close();

    const s2 = new DaemonStore(dbPath);
    expect(s2.getCursor()).toBe(19);
    expect(s2.hasProcessedEvent(19)).toBe(true);
    expect(s2.hasProcessedEvent(20)).toBe(false);
    expect(s2.getOrchestrator('shop-web')?.rexBlockId).toBe('blk:1');
    expect(s2.deleteWorkOrder('wo_2')).toBe(true);
    expect(s2.listWorkOrders({ appId: 'shop-web' }).map(w => ({ id: w.id, threads: w.threadIds }))).toEqual([{ id: 'wo_1', threads: ['fb_1', 'fb_2'] }]);
    s2.close();
  });

  test('SseClient handles split multi-byte UTF-8 & CRLF frames, keepalive comments, exponential backoff, Last-Event-ID, and pollOnce', async () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(a => computeBackoffMs(a, 1000, 30_000))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);

    const ev1 = makeEvent({ id: 11, payload: { title: '按钮错位🐛测试', route: '/orders' } });
    const ev2 = makeEvent({ id: 12, eventType: 'feedback.replied', payload: { role: 'reporter', bodyPreview: '补充复现步骤' } });
    const rawSse1 = `: keepalive\r\n\r\nid: 11\r\nevent: feedback.created\r\ndata: ${JSON.stringify(ev1)}\r\n\r\n`;
    const bytes1 = new TextEncoder().encode(rawSse1);
    const byteSplit = new TextEncoder().encode(rawSse1.slice(0, rawSse1.indexOf('按钮'))).length + 1;
    const crSplit = bytes1.indexOf(13, byteSplit) + 1;

    const seenHeaders: Array<Record<string, string>> = [];
    const sleeps: number[] = [];
    const received: DaemonEvent[] = [];
    let [cursor, callCount] = [10, 0];
    const ac = new AbortController();

    const client = createSseClient({
      baseUrl: 'https://inbox.example.test/',
      adminToken: ADMIN_TOKEN,
      logger: silentLogger,
      sleepImpl: async ms => { sleeps.push(ms); if (sleeps.length >= 3) ac.abort(); },
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        seenHeaders.push({ url: String(url), auth: h.get('authorization') ?? '', lastId: h.get('last-event-id') ?? '' });
        if (String(url).includes('/events/poll')) return Response.json({ ok: true, events: [ev1, ev2], lastEventId: 12 });
        callCount += 1;
        if (callCount === 1) {
          const s = new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(bytes1.slice(0, byteSplit)); c.enqueue(bytes1.slice(byteSplit, crSplit)); c.enqueue(bytes1.slice(crSplit)); c.close(); },
          });
          return new Response(s, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (callCount === 2) return new Response('bad gateway', { status: 502 });
        const s2 = new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(new TextEncoder().encode(`id: 12\nevent: feedback.replied\ndata: ${JSON.stringify(ev2)}\n\n`)); c.close(); },
        });
        return new Response(s2, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }) as unknown as typeof fetch,
    });

    const polled = await client.pollOnce(10, { appId: 'shop-web' });
    expect(polled.lastEventId).toBe(12);
    expect(polled.events.map(e => e.id)).toEqual([11, 12]);

    await client.connectStream({
      getCursor: () => cursor,
      signal: ac.signal,
      onEvent: async ev => { received.push(ev); cursor = ev.id; },
    });
    expect(received.map(e => e.id)).toEqual([11, 12]);
    expect(received[0]?.payload.title).toBe('按钮错位🐛测试');
    expect(seenHeaders[1]).toEqual({ url: 'https://inbox.example.test/v1/admin/events', auth: `Bearer ${ADMIN_TOKEN}`, lastId: '10' });
    expect(seenHeaders[2]?.lastId).toBe('11');
    expect(sleeps).toEqual([1000, 2000, 1000]);
  });

  test('PluginBus serializes same-project events, runs cross-project in parallel, ignores self-replies, isolates errors, and fires onShipped', async () => {
    const store = new DaemonStore(':memory:');
    const timeline: string[] = [];
    const shippedIds: string[] = [];

    const faultyPlugin: DaemonPlugin = { name: 'faulty', async onFeedbackReceived() { throw new Error('boom'); } };
    const workerPlugin: DaemonPlugin = {
      name: 'tracker',
      async triage(ev, ctx) {
        timeline.push(`start:${ev.appId}:${ev.id}`);
        if (ev.appId === 'app-a' && ev.id === 1) await Bun.sleep(25);
        timeline.push(`end:${ev.appId}:${ev.id}`);
        const wo = ctx.store.upsertWorkOrder({ id: `wo_${ev.threadId}`, appId: ev.appId, title: 'T', status: 'queued', track: 'A', threadIds: [ev.threadId] });
        return { action: 'dispatch', workOrderId: wo.id, title: wo.title, track: 'A', status: 'queued', repoRoot: null };
      },
      async dispatch(dec) { timeline.push(`dispatch:${dec.workOrderId}`); return { outcome: 'recorded_only', workOrderId: dec.workOrderId }; },
      async onShipped(wo) { shippedIds.push(wo.id); },
    };

    const bus = new PluginBus({ store, plugins: [faultyPlugin, workerPlugin], logger: silentLogger });
    await Promise.all([
      bus.enqueue(makeEvent({ id: 1, appId: 'app-a', threadId: 't_a1' })),
      bus.enqueue(makeEvent({ id: 2, appId: 'app-a', threadId: 't_a2' })),
      bus.enqueue(makeEvent({ id: 3, appId: 'app-b', threadId: 't_b1' })),
    ]);

    expect(timeline.indexOf('end:app-b:3')).toBeLessThan(timeline.indexOf('end:app-a:1'));
    expect(timeline.indexOf('end:app-a:1')).toBeLessThan(timeline.indexOf('start:app-a:2'));

    await bus.enqueue(makeEvent({ id: 1, appId: 'app-a', threadId: 't_a1' }));
    await bus.enqueue(makeEvent({ id: 4, appId: 'app-a', threadId: 't_a1', eventType: 'feedback.replied', payload: { role: 'agent' } }));
    await bus.enqueue(makeEvent({ id: 5, appId: 'app-a', threadId: 't_a1', eventType: 'feedback.replied', payload: { role: 'system' } }));
    expect(timeline.filter(x => x.startsWith('dispatch:'))).toHaveLength(3);
    expect(store.getCursor()).toBe(5);

    await bus.enqueue(makeEvent({ id: 6, appId: 'app-a', threadId: 't_a1', eventType: 'feedback.replied', payload: { role: 'reporter' } }));
    expect(timeline.filter(x => x.startsWith('dispatch:'))).toHaveLength(4);

    await bus.enqueue(makeEvent({ id: 7, appId: 'app-a', threadId: 't_a1', eventType: 'feedback.updated', payload: { status: 'resolved' } }));
    expect(shippedIds).toEqual(['wo_t_a1']);
    expect(store.listWorkOrders({ appId: 'app-a' }).find(w => w.id === 'wo_t_a1')?.status).toBe('shipped');
    store.close();
  });

  test('plugin-rex-agy-codex resolves repos, spawns new Rex tab via agent + rex-label, reuses live pane, debounces 5s, and respawns dead pane', async () => {
    const homeDir = harness.makeTempDir('rex-home');
    const repoDir = path.join(homeDir, 'src', 'catoncat', 'shop-web');
    mkdirSync(repoDir, { recursive: true });
    const globalCfg = {
      ...createDefaultGlobalConfig(),
      projects: { 'shop-web': { matchWorkspaces: ['shop-web'], matchTitles: [], excludeWorkspaces: [], historicalBaselineCny: 0, historicalBaselineNote: '' } },
    };
    expect(resolveRepoRootForApp('shop-web', { globalConfig: globalCfg, daemonConfig: {}, homeDir })).toBe(repoDir);

    const store = new DaemonStore(':memory:');
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    let liveBlocks = new Set<string>();
    let [spawnSeq, nowMs] = [0, 10_000];

    const mockExec: ExecCmdFn = async (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:1', label: 'shop-web' }] }), stderr: '' };
      if (args[0] === 'block' && args[1] === 'list') return { exitCode: 0, stdout: JSON.stringify({ blocks: [...liveBlocks].map(id => ({ block_id: id })) }), stderr: '' };
      if (args[0] === 'window' && args[1] === 'new') {
        spawnSeq += 1;
        const blk = `block:orch-${spawnSeq}`;
        liveBlocks.add(blk);
        return { exitCode: 0, stdout: JSON.stringify({ session_id: 'session:1', window_id: `window:orch-${spawnSeq}`, block_id: blk }), stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const plugin = createRexAgyCodexPlugin({
      loadGlobalConfig: () => globalCfg,
      loadDaemonConfig: () => ({ autoWakeRex: true }),
      homeDir,
      rexBin: '/mock/bin/rex',
      agentBin: '/tmp/test-bin/agent',
      rexLabelBin: '/tmp/test-bin/rex-label',
      execCmd: mockExec,
      nowFn: () => nowMs,
    });
    const bus = new PluginBus({ store, plugins: [plugin], logger: silentLogger });

    await bus.enqueue(makeEvent({ id: 1, threadId: 'fb_cold' }));
    const spawnCall = calls.find(c => c.args[0] === 'window' && c.args[1] === 'new')!;
    expect(spawnCall.args.slice(0, 9)).toEqual(['window', 'new', '-s', 'session:1', '--cwd', repoDir, '--keep-open', '--focus=false', '--json']);
    expect([spawnCall.args[10], spawnCall.args[11]]).toEqual(['/tmp/test-bin/agent', '-i']);
    expect(spawnCall.args[12]).toContain('feedback_get(id="fb_cold")');
    expect(spawnCall.args[12]).toContain('feedback_reply');
    expect(spawnCall.args[12]).toContain('git worktree');
    const labelCall = calls.find(c => c.cmd === '/tmp/test-bin/rex-label')!;
    expect(labelCall.args).toEqual(['反馈总控 · shop-web', '-s', 'session:1', '-b', 'block:orch-1', '-w', 'window:orch-1', '--cwd', repoDir, '--no-dir']);
    expect(store.getOrchestrator('shop-web')?.rexBlockId).toBe('block:orch-1');

    // Same-thread burst within 5s is debounced; distinct thread within 5s wakes live pane
    const countAfterCold = calls.length;
    nowMs += 2000;
    await bus.enqueue(makeEvent({ id: 2, threadId: 'fb_cold', eventType: 'feedback.replied', payload: { role: 'reporter', bodyPreview: 'burst' } }));
    expect(calls.length).toBe(countAfterCold);

    nowMs += 1000;
    await bus.enqueue(makeEvent({ id: 3, threadId: 'fb_rapid' }));
    expect(spawnSeq).toBe(1);
    expect(store.listWorkOrders({ appId: 'shop-web' })).toHaveLength(2);
    const rapidSend = calls.slice(-2);
    expect(rapidSend[0]?.args.slice(0, 6)).toEqual(['send', '-s', 'session:1', '-b', 'block:orch-1', '--']);
    expect(rapidSend[0]?.args[6]).toContain('fb_rapid');

    nowMs += 4000;
    await bus.enqueue(makeEvent({ id: 4, threadId: 'fb_warm' }));
    expect(spawnSeq).toBe(1);
    const recent = calls.slice(-2);
    expect(recent[0]?.args.slice(0, 6)).toEqual(['send', '-s', 'session:1', '-b', 'block:orch-1', '--']);
    expect(recent[0]?.args[6]).toContain('fb_warm');
    expect(recent[1]?.args).toEqual(['send-key', '-s', 'session:1', '-b', 'block:orch-1', 'enter']);

    // Dead pane respawns fresh tab
    liveBlocks = new Set();
    nowMs += 6000;
    await bus.enqueue(makeEvent({ id: 5, threadId: 'fb_respawn' }));
    expect(spawnSeq).toBe(2);
    expect(store.getOrchestrator('shop-web')?.rexBlockId).toBe('block:orch-2');

    // Rebinding appId to a new repoDir must NOT reuse the old repo's live block
    const repoDirB = path.join(homeDir, 'src', 'catoncat', 'shop-web-v2');
    mkdirSync(repoDirB, { recursive: true });
    let boundRepo = repoDirB;
    const pluginRebound = createRexAgyCodexPlugin({
      loadGlobalConfig: () => globalCfg,
      loadDaemonConfig: () => ({ autoWakeRex: true, repoPaths: { 'shop-web': boundRepo } }),
      homeDir,
      rexBin: '/mock/bin/rex',
      agentBin: '/tmp/test-bin/agent',
      rexLabelBin: '/tmp/test-bin/rex-label',
      execCmd: mockExec,
      nowFn: () => nowMs,
    });
    const busRebound = new PluginBus({ store, plugins: [pluginRebound], logger: silentLogger });
    nowMs += 6000;
    await busRebound.enqueue(makeEvent({ id: 6, threadId: 'fb_rebound' }));
    expect(spawnSeq).toBe(3);
    expect(store.getOrchestrator('shop-web')?.repoRoot).toBe(repoDirB);
    expect(store.getOrchestrator('shop-web')?.rexBlockId).toBe('block:orch-3');

    // Failed dispatch holds cursor behind failed event even if a later event succeeds, then jumps once retried
    const flakyFailures = new Set([7]);
    const flakyPlugin: DaemonPlugin = {
      name: 'flaky-dispatch',
      async triage(ev) {
        return { action: 'dispatch', workOrderId: `wo_${ev.threadId}`, title: ev.threadId, track: 'A', status: 'triaging', repoRoot: repoDirB };
      },
      async dispatch(_d, ev) {
        if (flakyFailures.has(ev.id)) throw new Error('rex unreachable');
        return { outcome: 'spawned_new', workOrderId: `wo_${ev.threadId}` };
      },
    };
    const flakyBus = new PluginBus({ store, plugins: [flakyPlugin], logger: silentLogger });
    await flakyBus.enqueue(makeEvent({ id: 7, threadId: 'fb_retry' }));
    await flakyBus.enqueue(makeEvent({ id: 8, threadId: 'fb_after_fail' }));
    expect(store.hasProcessedEvent(7)).toBe(false);
    expect(store.hasProcessedEvent(8)).toBe(true);
    expect(store.getCursor()).toBe(6);
    flakyFailures.delete(7);
    await flakyBus.enqueue(makeEvent({ id: 7, threadId: 'fb_retry' }));
    expect(store.hasProcessedEvent(7)).toBe(true);
    expect(store.getCursor()).toBe(8);

    // App-scoped cursor does not advance global cursor past unseen events
    const scopedBus = new PluginBus({ store, plugins: [flakyPlugin], logger: silentLogger, appIdFilter: 'app-a' });
    await scopedBus.enqueue(makeEvent({ id: 11, appId: 'app-a', threadId: 'fb_scoped' }));
    expect(store.getCursor('app-a')).toBe(11);
    expect(store.getCursor()).toBe(8);
    store.close();
  });

  test('LaunchAgent plist passes plutil -lint and CLI bind-repo, run --once, and work-orders work end-to-end', async () => {
    const homeDir = harness.makeTempDir('cli-daemon-home');
    const repoDir = harness.makeTempDir('bound-app');
    let isLoaded = false;
    const mockLaunchctl: ExecCmdFn = async (_cmd, args) => {
      if (args[0] === 'bootstrap') isLoaded = true;
      if (args[0] === 'bootout') isLoaded = false;
      if (args[0] === 'print') return isLoaded ? { exitCode: 0, stdout: 'state = running\n\tpid = 4242\n', stderr: '' } : { exitCode: 113, stdout: '', stderr: 'not found' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const defaultPlistXml = buildLaunchAgentPlist({ homeDir });
    expect(defaultPlistXml).toContain(`<string>${SHIPBOX_BIN}</string>`);

    const plistXml = buildLaunchAgentPlist({ bunPath: '/opt/bun', cliMainPath: '/opt/shipbox/main.ts', homeDir, username: 'dev' });
    expect(plistXml).toContain(`<string>${LAUNCH_AGENT_LABEL}</string>`);
    expect(plistXml).toContain('<string>/opt/bun</string>\n    <string>/opt/shipbox/main.ts</string>\n    <string>daemon</string>\n    <string>run</string>');
    expect(plistXml).toContain('<key>KeepAlive</key>\n  <true/>');
    expect(plistXml).toContain('/Users/dev/.local/bin:/Users/dev/.bun/bin:/opt/homebrew/bin');

    const inst = await installLaunchAgent({ bunPath: '/opt/bun', cliMainPath: '/opt/shipbox/main.ts', homeDir, uid: 501, execCmd: mockLaunchctl });
    expect(existsSync(inst.plistPath)).toBe(true);
    if (process.platform === 'darwin') expect(() => execFileSync('plutil', ['-lint', inst.plistPath], { stdio: 'pipe' })).not.toThrow();
    expect((await getLaunchAgentStatus({ homeDir, uid: 501, execCmd: mockLaunchctl })).pid).toBe(4242);
    await stopLaunchAgent({ homeDir, uid: 501, execCmd: mockLaunchctl });
    expect((await getLaunchAgentStatus({ homeDir, uid: 501, execCmd: mockLaunchctl })).running).toBe(false);
    await startLaunchAgent({ homeDir, uid: 501, execCmd: mockLaunchctl });
    expect((await getLaunchAgentStatus({ homeDir, uid: 501, execCmd: mockLaunchctl })).running).toBe(true);

    writeFileSync(path.join(homeDir, '.local', 'state', 'shipbox', 'shipboxd.log'), 'l1\nl2\nl3\n', 'utf8');
    expect(readDaemonLogs({ homeDir, tail: 2 }).stdoutLines).toEqual(['l2', 'l3']);
    expect((await uninstallLaunchAgent({ homeDir, uid: 501, execCmd: mockLaunchctl })).removed).toBe(true);

    const pollEvents = [makeEvent({ id: 1, appId: 'shop-web', threadId: 'fb_e2e_1' })];
    const mockSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const since = Number(new URL(req.url).searchParams.get('sinceId') ?? '0');
        return Response.json({ ok: true, events: pollEvents.filter(e => e.id > since), lastEventId: 1 });
      },
    });
    try {
      saveGlobalConfig(
        { ...createDefaultGlobalConfig(), inbox: { url: `http://127.0.0.1:${mockSrv.port}`, adminToken: ADMIN_TOKEN } },
        path.join(homeDir, '.config', 'shipbox', 'config.json'),
      );
      const bindRes = await runBin(SHIPBOX_BIN, ['daemon', 'bind-repo', 'shop-web', repoDir, '--json'], { homeDir });
      expect(bindRes.exitCode).toBe(0);
      const daemonCfgPath = path.join(homeDir, '.config', 'shipbox', 'daemon.json');
      expect(statSync(daemonCfgPath).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(daemonCfgPath, 'utf8')).repoPaths['shop-web']).toBe(repoDir);

      // Dry run previews events without advancing cursor or mutating WorkOrders
      const offlineEnv = { SHIPBOX_DAEMON_TRIAGE_ENGINE: 'heuristic' };
      const dry1 = await runBin(SHIPBOX_BIN, ['daemon', 'run', '--once', '--dry-run', '--json'], { homeDir, extraEnv: offlineEnv });
      expect(JSON.parse(dry1.stdout)).toMatchObject({ ok: true, eventsSeen: 1, cursor: 0, once: true, dryRun: true });
      const woBefore = await runBin(SHIPBOX_BIN, ['daemon', 'work-orders', '--app', 'shop-web', '--json'], { homeDir });
      expect(JSON.parse(woBefore.stdout)).toMatchObject({ count: 0, cursor: 0 });

      // Live --no-rex run persists WorkOrder and advances cursor idempotently
      const run1 = await runBin(SHIPBOX_BIN, ['daemon', 'run', '--once', '--no-rex', '--json'], { homeDir, extraEnv: offlineEnv });
      expect(JSON.parse(run1.stdout)).toMatchObject({ ok: true, eventsSeen: 1, cursor: 1, once: true, dryRun: false });
      const run2 = await runBin(SHIPBOX_BIN, ['daemon', 'run', '--once', '--no-rex', '--json'], { homeDir, extraEnv: offlineEnv });
      expect(JSON.parse(run2.stdout)).toMatchObject({ ok: true, eventsSeen: 0, cursor: 1 });

      const woRes = await runBin(SHIPBOX_BIN, ['daemon', 'work-orders', '--app', 'shop-web', '--json'], { homeDir });
      expect(JSON.parse(woRes.stdout)).toMatchObject({ count: 1, items: [{ id: 'wo_fb_e2e_1', threadIds: ['fb_e2e_1'] }] });

      const badBind = await runBin(SHIPBOX_BIN, ['daemon', 'bind-repo', 'shop-web', path.join(homeDir, 'missing-repo')], { homeDir });
      expect(badBind.exitCode).toBe(1);
      expect(badBind.stderr).toContain('Error: Repository path does not exist or is not a directory');

      const dryInstall = await runBin(SHIPBOX_BIN, ['daemon', 'install', '--dry-run', '--json'], { homeDir });
      expect(dryInstall.exitCode).toBe(0);
      const dryPayload = JSON.parse(dryInstall.stdout) as { plistXml?: string; unit?: string };
      if (process.platform === 'darwin') {
        expect(dryPayload.plistXml).toContain(`<string>${SHIPBOX_BIN}</string>`);
      } else {
        expect(dryPayload.unit).toContain(SHIPBOX_BIN);
      }

      // LaunchAgent install rejects shell-only inbox env vars when config.json lacks inbox
      const emptyHome = harness.makeTempDir('cli-no-inbox-home');
      const badInstall = await runBin(SHIPBOX_BIN, ['daemon', 'install'], {
        homeDir: emptyHome,
        extraEnv: { SHIPBOX_INBOX_URL: `http://127.0.0.1:${mockSrv.port}`, SHIPBOX_ADMIN_TOKEN: ADMIN_TOKEN },
      });
      expect(badInstall.exitCode).not.toBe(0);
      expect(badInstall.stderr).toContain('config.json');
    } finally {
      mockSrv.stop(true);
    }
  });
});

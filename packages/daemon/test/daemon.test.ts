import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDefaultGlobalConfig, saveGlobalConfig } from '@shipbox/core';
import {
  buildLaunchAgentPlist, computeBackoffMs, createRexAgyCodexPlugin, createSseClient, DaemonStore, DEFAULT_DAEMON_HTTP_PORT, defaultExecCmd,
  getLaunchAgentStatus, installLaunchAgent, LAUNCH_AGENT_LABEL, PluginBus, readDaemonLogs,
  resolveDaemonConfigPath, resolveDaemonDbPath, resolveDaemonHttpPort, resolveDaemonLedgerDbPath, resolveGlobalConfigPath,
  resolveHomeDir, resolveLaunchAgentPaths, resolveRepoRootForApp, saveDaemonLocalConfig, spawnAgent, startLaunchAgent, stopLaunchAgent, uninstallLaunchAgent,
  writeSidecarWorkerRecord,
  type DaemonEvent, type ExecCmdFn,
} from '../src/index';
import { saveHealState } from '../src/self-heal-state';
import { acquireProcessLock } from '../src/process-lock';
import { ADMIN_TOKEN, buildIsolatedEnv, createTestHarness, runBin, SHIPBOX_BIN } from './helpers';
import { makeEvent, makeFeedback, silentLogger, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(harness.cleanupAll);

test('SseClient handles split multi-byte UTF-8 & CRLF frames, keepalive comments, exponential backoff, Last-Event-ID, and pollOnce', async () => {
  expect([0, 1, 2, 3, 4, 5, 6].map(a => computeBackoffMs(a, 1000, 30_000))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);

  const ev1 = makeEvent(11, { payload: { title: '按钮错位🐛测试', route: '/orders' } });
  const ev2 = makeEvent(12, { eventType: 'feedback.replied', payload: { role: 'reporter', bodyPreview: '补充复现步骤' } });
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

test('SseClient resets backoff after a long-lived stream is reset mid-read', async () => {
  const sleeps: number[] = [];
  const ac = new AbortController();
  let now = Date.parse('2026-12-16T00:00:00Z');
  let calls = 0;
  // Calls 1-2 live for an hour before ECONNRESET; call 3 dies at once.
  const lifetimes = [3_600_000, 3_600_000, 0];
  setSystemTime(new Date(now));
  try {
    const client = createSseClient({
      baseUrl: 'https://inbox.example.test',
      adminToken: ADMIN_TOKEN,
      logger: silentLogger,
      sleepImpl: async ms => { sleeps.push(ms); if (sleeps.length >= 3) ac.abort(); },
      fetchImpl: (async () => {
        const lifetime = lifetimes[calls++] ?? 0;
        const body = new ReadableStream<Uint8Array>({
          pull(c) { now += lifetime; setSystemTime(new Date(now)); c.error(new Error('ECONNRESET')); },
        }, { highWaterMark: 0 });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }) as unknown as typeof fetch,
    });
    await client.connectStream({ getCursor: () => 0, signal: ac.signal, onEvent: async () => {} });
  } finally {
    setSystemTime();
  }
  expect(sleeps).toEqual([1000, 1000, 2000]);
});

test('Rex replays a rapid follow-up once and replaces the pane on exit or repository rebind', async () => {
  const homeDir = harness.makeTempDir('rex-home');
  const repoDir = path.join(homeDir, 'src', 'catoncat', 'shop-web');
  mkdirSync(repoDir, { recursive: true });
  const globalCfg = {
    ...createDefaultGlobalConfig(),
    projects: { 'shop-web': { matchWorkspaces: ['shop-web'], matchTitles: [], excludeWorkspaces: [], historicalBaselineCny: 0, historicalBaselineNote: '' } },
  };
  expect(resolveRepoRootForApp('shop-web', { globalConfig: globalCfg, daemonConfig: {}, homeDir })).toBe(repoDir);

  using store = new TestStore();
  const calls: Array<{ cmd: string; args: readonly string[] }> = [];
  const liveBlocks = new Set<string>();
  let spawnSeq = 0;
  let repo = repoDir;

  const mockExec: ExecCmdFn = async (cmd, args) => {
    calls.push({ cmd, args });
    if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:1', label: 'shop-web' }] }), stderr: '' };
    if (args[0] === 'block' && args[1] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ blocks: [...liveBlocks].map(id => ({ block_id: id })) }), stderr: '' };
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
    loadDaemonConfig: () => ({ autoWakeRex: true, repoPaths: { 'shop-web': repo } }),
    homeDir,
    rexBin: '/mock/bin/rex',
    agentBin: '/tmp/test-bin/agent',
    rexLabelBin: '/tmp/test-bin/rex-label',
    execCmd: mockExec,
  });
  const bus = new PluginBus({ store, plugins: [plugin], logger: silentLogger });

  await bus.enqueue(makeEvent(1, { threadId: 'fb_cold' }));
  const spawnCall = calls.find(c => c.args[0] === 'window' && c.args[1] === 'new')!;
  expect(spawnCall.args.slice(0, 9)).toEqual(['window', 'new', '-s', 'session:1', '--cwd', repoDir, '--keep-open', '--focus=false', '--json']);
  expect([spawnCall.args[10], spawnCall.args[11]]).toEqual(['/tmp/test-bin/agent', '-i']);
  expect(store.getOrchestrator('shop-web')?.rexBlockId).toBe('block:orch-1');
  const extra = makeEvent(2, { threadId: 'fb_cold', eventType: 'feedback.replied', payload: { role: 'reporter', bodyPreview: 'burst' } });
  await bus.enqueue(extra);
  await bus.enqueue(extra);
  const delivered = calls.filter(c => c.args[0] === 'send' && c.args.at(-1)?.includes('burst'));
  expect(delivered).toHaveLength(1);

  await bus.enqueue(makeEvent(3));
  expect(spawnSeq).toBe(1);
  expect(calls.at(-1)?.args).toEqual(['send-key', '-s', 'session:1', '-b', 'block:orch-1', 'enter']);
  liveBlocks.clear();
  await bus.enqueue(makeEvent(4));
  expect(store.getOrchestrator('shop-web')?.rexBlockId).toBe('block:orch-2');
  repo = harness.makeTempDir('rebound');
  await bus.enqueue(makeEvent(5));
  expect(store.getOrchestrator('shop-web')).toMatchObject({ repoRoot: repo, rexBlockId: 'block:orch-3' });
});

test('LaunchAgent plist, service status and logs agree through a stop/start cycle', async () => {
  const homeDir = harness.makeTempDir('cli-daemon-home');
  let isLoaded = false;
  const mockLaunchctl: ExecCmdFn = async (_cmd, args) => {
    if (args[0] === 'bootstrap') isLoaded = true;
    if (args[0] === 'bootout') isLoaded = false;
    if (args[0] === 'print') return isLoaded ? { exitCode: 0, stdout: 'state = running\n\tpid = 4242\n', stderr: '' } : { exitCode: 113, stdout: '', stderr: 'not found' };
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  const launch = { homeDir, uid: 501, execCmd: mockLaunchctl };
  await installLaunchAgent({ definition: buildLaunchAgentPlist({ bunPath: '/opt/bun', cliMainPath: '/opt/shipbox/main.ts', homeDir }), ...launch });
  const { plistPath } = resolveLaunchAgentPaths(homeDir);
  expect(readFileSync(plistPath, 'utf8')).toContain(LAUNCH_AGENT_LABEL);
  if (process.platform === 'darwin') expect(() => execFileSync('plutil', ['-lint', plistPath], { stdio: 'pipe' })).not.toThrow();
  expect((await getLaunchAgentStatus(launch)).pid).toBe(4242);
  await stopLaunchAgent(launch);
  expect((await getLaunchAgentStatus(launch)).running).toBe(false);
  await startLaunchAgent(launch);
  expect((await getLaunchAgentStatus(launch)).running).toBe(true);

  writeFileSync(path.join(homeDir, '.local', 'state', 'shipbox', 'shipboxd.log'), 'l1\nl2\nl3\n', 'utf8');
  expect(readDaemonLogs({ homeDir, tail: 2 }).stdoutLines).toEqual(['l2', 'l3']);
  expect((await uninstallLaunchAgent(launch)).removed).toBe(true);

});

test('daemon CLI previews one event, persists it once, and installs only with durable configuration', async () => {
  const homeDir = harness.makeTempDir('cli-daemon');
  const repoDir = harness.makeTempDir('repo');
  const pollEvents = [makeEvent(1, { appId: 'shop-web', threadId: 'fb_e2e_1' })];
  const mockSrv = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/v1/admin/feedback/fb_e2e_1') {
        return Response.json({ ok: true, feedback: makeFeedback('fb_e2e_1', { appId: 'shop-web' }) });
      }
      const since = Number(url.searchParams.get('sinceId') ?? '0');
      return Response.json({ ok: true, events: pollEvents.filter(e => e.id > since), lastEventId: 1 });
    },
  });
  try {
    saveGlobalConfig(
      { ...createDefaultGlobalConfig(), inbox: { url: `http://127.0.0.1:${mockSrv.port}`, adminToken: ADMIN_TOKEN } },
      path.join(homeDir, '.config', 'shipbox', 'config.json'),
    );
    async function cli(...args: string[]) {
      const result = await runBin(SHIPBOX_BIN, ['daemon', ...args, '--json'], {
        homeDir, extraEnv: { SHIPBOX_DAEMON_TRIAGE_ENGINE: 'heuristic' },
      });
      expect(result.exitCode).toBe(0);
      return JSON.parse(result.stdout);
    }
    await cli('bind-repo', 'shop-web', repoDir);
    const daemonCfgPath = path.join(homeDir, '.config', 'shipbox', 'daemon.json');
    expect(statSync(daemonCfgPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(daemonCfgPath, 'utf8')).repoPaths['shop-web']).toBe(repoDir);

    const orders = () => cli('work-orders', '--app', 'shop-web');
    expect(await cli('run', '--once', '--dry-run')).toMatchObject({ eventsSeen: 1, cursor: 0, dryRun: true });
    expect(await orders()).toMatchObject({ count: 0, cursor: 0 });
    const run = () => cli('run', '--once', '--no-rex');
    expect(await run()).toMatchObject({ eventsSeen: 1, cursor: 1 });
    expect(await run()).toMatchObject({ eventsSeen: 0, cursor: 1 });
    expect(await orders()).toMatchObject({ count: 1, items: [{ id: 'wo_fb_e2e_1', threadIds: ['fb_e2e_1'] }] });
    const dry = await cli('install', '--dry-run');
    expect(dry.definition).toContain(SHIPBOX_BIN);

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

test('explicit isolated homeDir ignores ambient SHIPBOX_* path/port overrides and test preload strips them', async () => {
  expect(process.env.SHIPBOX_DAEMON_DB).toBeUndefined();
  expect(process.env.SHIPBOX_WORK_ORDER_ID).toBeUndefined();

  const isolatedHome = harness.makeTempDir('isolated-home');
  const keys = ['SHIPBOX_DAEMON_DB', 'SHIPBOX_LEDGER_DB', 'SHIPBOX_DAEMON_CONFIG_PATH', 'SHIPBOX_CONFIG_PATH', 'SHIPBOX_DAEMON_HTTP_PORT'] as const;
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  process.env.SHIPBOX_DAEMON_DB = '/live/state/daemon.db';
  process.env.SHIPBOX_LEDGER_DB = '/live/state/ledger.db';
  process.env.SHIPBOX_DAEMON_CONFIG_PATH = '/live/state/daemon.json';
  process.env.SHIPBOX_CONFIG_PATH = '/live/state/config.json';
  process.env.SHIPBOX_DAEMON_HTTP_PORT = '4999';
  try {
    expect(resolveDaemonDbPath(isolatedHome)).toBe(path.join(isolatedHome, '.config', 'shipbox', 'daemon.db'));
    expect(resolveDaemonLedgerDbPath(isolatedHome)).toBe(path.join(isolatedHome, '.config', 'shipbox', 'daemon.db'));
    expect(resolveDaemonConfigPath(isolatedHome)).toBe(path.join(isolatedHome, '.config', 'shipbox', 'daemon.json'));
    expect(resolveGlobalConfigPath(isolatedHome)).toBe(path.join(isolatedHome, '.config', 'shipbox', 'config.json'));
    expect(resolveDaemonHttpPort(isolatedHome)).toBe(DEFAULT_DAEMON_HTTP_PORT);

    // Default/ambient homeDir still honors explicit SHIPBOX_* overrides; ledger reads SHIPBOX_LEDGER_DB without affecting DaemonStore.
    expect(resolveDaemonDbPath()).toBe('/live/state/daemon.db');
    expect(resolveDaemonDbPath(resolveHomeDir())).toBe('/live/state/daemon.db');
    expect(resolveDaemonLedgerDbPath()).toBe('/live/state/ledger.db');
    delete process.env.SHIPBOX_DAEMON_DB;
    expect(resolveDaemonDbPath()).toBe(path.join(resolveHomeDir(), '.config', 'shipbox', 'daemon.db'));
    expect(resolveDaemonLedgerDbPath()).toBe('/live/state/ledger.db');
    expect(resolveDaemonConfigPath()).toBe('/live/state/daemon.json');
    expect(resolveGlobalConfigPath()).toBe('/live/state/config.json');
    expect(resolveDaemonHttpPort()).toBe(4999);

    // spawnAgent and defaultExecCmd both strip ambient daemon-scoped path/port overrides unless explicitly provided.
    process.env.SHIPBOX_DAEMON_DB = '/live/state/daemon.db';
    const envProbe = 'console.log(JSON.stringify({ db: process.env.SHIPBOX_DAEMON_DB ?? null, cfg: process.env.SHIPBOX_DAEMON_CONFIG_PATH ?? null, gcfg: process.env.SHIPBOX_CONFIG_PATH ?? null, port: process.env.SHIPBOX_DAEMON_HTTP_PORT ?? null, ledger: process.env.SHIPBOX_LEDGER_DB ?? null }))';
    const proc = spawnAgent([process.execPath, '-e', envProbe], {
      cwd: isolatedHome,
      env: { SHIPBOX_LEDGER_DB: '/live/state/readonly-ledger.db' },
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(JSON.parse(out.trim())).toEqual({
      db: null,
      cfg: null,
      gcfg: null,
      port: null,
      ledger: '/live/state/readonly-ledger.db',
    });

    const execRes = await defaultExecCmd(process.execPath, ['-e', envProbe], { cwd: isolatedHome });
    expect(execRes.exitCode).toBe(0);
    expect(JSON.parse(execRes.stdout.trim())).toEqual({
      db: null,
      cfg: null,
      gcfg: null,
      port: null,
      ledger: '/live/state/ledger.db',
    });

    // Fail-closed test guard blocks direct and symlinked writes to real user Shipbox state.
    const realHome = os.homedir();
    expect(() => new DaemonStore(path.join(realHome, '.config', 'shipbox', 'daemon.db'))).toThrow(/Refusing to touch live Shipbox state/);
    expect(() => saveDaemonLocalConfig({}, path.join(realHome, '.config', 'shipbox', 'daemon.json'))).toThrow(/Refusing to touch live Shipbox state/);
    expect(() => writeSidecarWorkerRecord(realHome, {
      workOrderId: 'wo_guard_test', executionEpoch: 1, runId: 'run_1', pid: process.pid,
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      phase: 'running', accountSlot: null, model: 'test', lastActivity: 'test',
    })).toThrow(/Refusing to touch live Shipbox state/);
    expect(() => saveHealState(realHome, {
      activeSession: null, launchTimestampsMs: [], cooldownByKey: {}, repairs: [],
    })).toThrow(/Refusing to touch live Shipbox state/);
    await expect(acquireProcessLock(path.join(realHome, '.local', 'state', 'shipbox', 'locks', 'test.lock'), false)).rejects.toThrow(/Refusing to touch live Shipbox state/);
    const symlinkHome = harness.makeTempDir('symlink-slot-home');
    symlinkSync(path.join(realHome, '.config'), path.join(symlinkHome, '.config'));
    expect(() => new DaemonStore(path.join(symlinkHome, '.config', 'shipbox', 'daemon.db'))).toThrow(/Refusing to touch live Shipbox state/);

    const env = buildIsolatedEnv(isolatedHome, { SHIPBOX_DAEMON_HTTP_PORT: '5123' });
    expect(env.HOME).toBe(isolatedHome);
    expect(env.SHIPBOX_DAEMON_DB).toBeUndefined();
    expect(env.SHIPBOX_LEDGER_DB).toBeUndefined();
    expect(env.SHIPBOX_DAEMON_CONFIG_PATH).toBeUndefined();
    expect(env.SHIPBOX_CONFIG_PATH).toBeUndefined();
    expect(env.SHIPBOX_DAEMON_HTTP_PORT).toBe('5123');
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

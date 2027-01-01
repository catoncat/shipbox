import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  awaitInbox, resolveDaemonConfigPath, runShipboxDaemon, type ExecCmdFn,
} from '../src/index';
import { readStartupRevision } from '../src/startup-revision';
import { ADMIN_TOKEN, createTestHarness, runBin, SHIPBOX_BIN } from './helpers';
import { git, initGitRepo, silentLogger } from './worker-fixture';

const harness = createTestHarness();
const stops: Array<() => void> = [];
afterEach(() => {
  while (stops.length > 0) stops.pop()!();
  harness.cleanupAll();
});

function reserveFreePort(): number {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn().catch(() => null);
    if (val !== null) return val;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function startIdleInboxServer() {
  const srv = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/v1/admin/events') {
        const stream = new ReadableStream<Uint8Array>({
          start(c) { req.signal.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname === '/v1/admin/feedback') return Response.json({ ok: true, items: [] });
      return Response.json({ ok: true });
    },
  });
  stops.push(() => srv.stop(true));
  return `http://127.0.0.1:${srv.port}`;
}

function addCommit(repoDir: string, message: string) {
  writeFileSync(path.join(repoDir, 'index.ts'), `export const ok = ${JSON.stringify(message)};\n`);
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', message);
  return git(repoDir, 'rev-parse', 'HEAD');
}

test('startup revision comes from the source checkout root and stays fixed after HEAD moves', async () => {
  const homeDir = harness.makeTempDir('startup-revision-home');
  const repoDir = harness.makeTempDir('startup-revision-src');
  const first = initGitRepo(repoDir);
  expect(first).toMatch(/^[0-9a-f]{40}$/);

  const httpPort = reserveFreePort();
  const apiBase = `http://127.0.0.1:${httpPort}`;
  const ac = new AbortController();
  stops.push(() => ac.abort());
  const daemonPromise = runShipboxDaemon({
    baseUrl: startIdleInboxServer(), adminToken: ADMIN_TOKEN, homeDir, httpPort,
    triageEngine: 'heuristic', noRex: true, logger: silentLogger, signal: ac.signal,
    startupRevisionRoot: repoDir,
  });
  try {
    const health = await waitFor(async () => {
      const r = await fetch(`${apiBase}/api/health`);
      return r.ok ? await r.json() as Record<string, unknown> : null;
    });
    expect(health.runtimeRevision).toBe(first);

    const second = addCommit(repoDir, 'second');
    expect(second).not.toBe(first);
    const later = await (await fetch(`${apiBase}/api/health`)).json() as Record<string, unknown>;
    expect(later.runtimeRevision).toBe(first);
    expect(JSON.stringify(later)).not.toContain(repoDir);

    const statusCli = await runBin(SHIPBOX_BIN, ['daemon', 'status', '--json'], {
      homeDir, extraEnv: { SHIPBOX_DAEMON_HTTP_PORT: String(httpPort) },
    });
    expect(statusCli.exitCode).toBe(0);
    const status = JSON.parse(statusCli.stdout) as { health: Record<string, unknown> };
    expect(status.health.runtimeRevision).toBe(first);
    expect(statusCli.stdout).not.toContain(repoDir);
  } finally {
    ac.abort();
  }
  await daemonPromise;
});

test('setup health reports the startup revision captured when the server starts', async () => {
  const homeDir = harness.makeTempDir('startup-revision-setup-home');
  const repoDir = harness.makeTempDir('startup-revision-setup-src');
  const first = initGitRepo(repoDir);
  const port = reserveFreePort();
  mkdirSync(path.dirname(resolveDaemonConfigPath(homeDir)), { recursive: true });
  writeFileSync(resolveDaemonConfigPath(homeDir), JSON.stringify({ httpPort: port }));
  const stop = new AbortController();
  stops.push(() => stop.abort());
  const connected = awaitInbox({ homeDir, signal: stop.signal, startupRevisionRoot: repoDir });
  const base = `http://127.0.0.1:${port}/api`;
  const health = await waitFor(async () => {
    const r = await fetch(`${base}/health`);
    return r.ok ? await r.json() as Record<string, unknown> : null;
  });
  expect(health.runtimeRevision).toBe(first);
  const second = addCommit(repoDir, 'moved');
  expect(second).not.toBe(first);
  expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ runtimeRevision: first });
  expect(await (await fetch(`${base}/health`)).text()).not.toContain(repoDir);
  stop.abort();
  expect(await connected).toBeNull();
});

test('readStartupRevision returns null outside a source checkout and never reads the current directory', async () => {
  const installed = harness.makeTempDir('startup-revision-installed');
  writeFileSync(path.join(installed, 'release.json'), JSON.stringify({ version: '1.0.0' }));
  mkdirSync(path.join(installed, 'packages'), { recursive: true });
  let gitCalls = 0;
  const spy: ExecCmdFn = async () => { gitCalls++; return { exitCode: 0, stdout: 'should not be used\n', stderr: '' }; };
  expect(await readStartupRevision({ root: installed, execCmd: spy })).toBeNull();
  expect(gitCalls).toBe(0);

  const plain = harness.makeTempDir('startup-revision-plain');
  expect(await readStartupRevision({ root: plain })).toBeNull();

  const repoDir = harness.makeTempDir('startup-revision-repo');
  const head = initGitRepo(repoDir);
  const nested = path.join(repoDir, 'packages', 'daemon');
  mkdirSync(nested, { recursive: true });
  expect(await readStartupRevision({ root: nested })).toBeNull();
  expect(await readStartupRevision({ root: repoDir })).toBe(head);
});

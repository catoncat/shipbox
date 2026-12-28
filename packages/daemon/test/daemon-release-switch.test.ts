import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DaemonStore, resolveDaemonDbPath, switchRelease, type DaemonService } from '../src/index';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
afterEach(harness.cleanupAll);

/** Version 1 runs as a service. `scripts/verify-install.ts` covers real services and failed starts. */
function installed() {
  const homeDir = harness.makeTempDir('switch-home');
  const prefix = path.join(homeDir, 'shipbox');
  for (const version of ['1', '2']) mkdirSync(path.join(prefix, 'versions', version), { recursive: true });
  const current = path.join(prefix, 'current');
  symlinkSync('versions/1', current);
  new DaemonStore(resolveDaemonDbPath(homeDir)).close();
  const file = path.join(homeDir, 'service');
  writeFileSync(file, 'run --no-rex');
  const state = { running: true, version: '1', seconds: 0, workers: [] as string[], drained: false, starts: 0, onStop: () => {}, onSleep: () => {} };
  const service: DaemonService = {
    name: 'test', file, installed: () => true, define: opts => `run 2${opts?.noRex ? ' --no-rex' : ''}`,
    write: async text => writeFileSync(file, text), install: async () => null, uninstall: async () => true,
    start: async () => { Object.assign(state, { running: true, seconds: 0, drained: false, version: path.basename(readlinkSync(current)) }); state.starts++; },
    stop: async () => { state.running = false; state.onStop(); },
    status: async () => ({ loaded: state.running, running: state.running, pid: null }),
  };
  const abort = new AbortController();
  const upgrade = () => switchRelease({
    prefix, version: '2', homeDir, service, log: () => {}, signal: abort.signal, liveWorkers: () => state.workers,
    health: async () => state.running ? { version: state.version, uptimeSec: state.seconds, sseConnected: true } : null,
    drain: async cancel => { state.drained = !cancel; return true; },
    sleep: async () => { state.seconds++; state.onSleep(); },
  });
  return { state, file, homeDir, abort, upgrade, version: () => path.basename(readlinkSync(current)) };
}

test('an upgrade waits for running orders and keeps the service options', async () => {
  const app = installed();
  app.state.workers = ['wo_1'];
  let stoppedWith: string[] | null = null;
  app.state.onSleep = () => { if (app.state.seconds === 3) app.state.workers = []; };
  // The service manager restarts an idle daemon, which can start a waiting order before it is stopped.
  app.state.onStop = () => {
    stoppedWith ??= [...app.state.workers];
    if (app.state.starts) return;
    app.state.workers = ['wo_2'];
    app.state.onSleep = () => { if (app.state.seconds > 2) app.state.workers = []; };
  };
  const result = await app.upgrade();
  expect(stoppedWith!).toEqual([]);
  expect(app.state.workers).toEqual([]);
  expect(result).toMatchObject({ outcome: 'upgraded', previous: '1' });
  expect(app.state.starts).toBe(2);
  expect([app.version(), app.state.version, readFileSync(app.file, 'utf8')]).toEqual(['2', '2', 'run 2 --no-rex']);
  if (result.outcome === 'upgraded') expect(existsSync(path.join(result.backup!, 'daemon.db'))).toBe(true);
});

test('giving up while an order runs leaves the old version working', async () => {
  const app = installed();
  app.state.workers = ['wo_1'];
  app.state.onSleep = () => app.abort.abort();
  await expect(app.upgrade()).rejects.toThrow('Nothing changed');
  expect(app.state).toMatchObject({ running: true, version: '1', drained: false, starts: 0 });
  expect([app.version(), readFileSync(app.file, 'utf8')]).toEqual(['1', 'run --no-rex']);
  expect(existsSync(path.join(app.homeDir, '.local/bin/shipbox'))).toBe(false);
});

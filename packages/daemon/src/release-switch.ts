import { Database } from 'bun:sqlite';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { errMsg, resolveGlobalConfigPath } from './env';
import { resolveLaunchAgentPaths } from './launchd';
import { resolveDaemonConfigPath } from './policy';
import { acquireProcessLock } from './process-lock';
import type { DaemonService } from './service';
import { resolveDaemonDbPath } from './store';

const SECOND = 1_000;
const START_LIMIT_MS = 60 * SECOND;
const STEADY_CHECKS = 5;
const KEPT_BACKUPS = 5;
const COMMANDS = { shipbox: 'packages/cli/src/main.ts', 'dev-cost': 'packages/cli/src/dev-cost-bin.ts' };

export interface SwitchHealth {
  readonly version: string; readonly uptimeSec: number; readonly sseConnected: boolean; readonly activeWorkers?: readonly string[];
}

export interface SwitchOptions {
  readonly prefix: string; readonly version: string; readonly homeDir: string;
  readonly service: DaemonService;
  readonly health: () => Promise<SwitchHealth | null>;
  /** Ask the daemon to take no new work and exit when idle, or withdraw that request. False when it cannot. */
  readonly drain: (cancel?: boolean) => Promise<boolean>;
  /** Orders whose worker process is alive, whether or not a daemon runs. */
  readonly liveWorkers: () => readonly string[];
  readonly log: (message: string) => void;
  /** Aborting gives up while orders are still running. Later it has no effect. */
  readonly signal?: AbortSignal;
  readonly sleep?: (ms: number) => Promise<unknown>;
}

export type SwitchResult =
  | { readonly outcome: 'installed' | 'upgraded'; readonly previous: string | null; readonly backup?: string }
  | { readonly outcome: 'rolled_back'; readonly previous: string | null; readonly backup?: string; readonly reason: string; readonly recovered: boolean };

function replaceLink(link: string, target: string) {
  const next = `${link}.${process.pid}`;
  rmSync(next, { force: true });
  symlinkSync(target, next);
  renameSync(next, link);
}

function writeCommands(homeDir: string, prefix: string) {
  const dir = path.join(homeDir, '.local/bin');
  mkdirSync(dir, { recursive: true });
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  for (const [name, entry] of Object.entries(COMMANDS)) {
    const file = path.join(dir, name);
    writeFileSync(`${file}.tmp`, `#!/bin/sh\nexec ${quote(path.join(prefix, 'current/bin/bun'))} ${quote(path.join(prefix, 'current', entry))} "$@"\n`);
    chmodSync(`${file}.tmp`, 0o755);
    renameSync(`${file}.tmp`, file);
  }
}

const dataFiles = (homeDir: string) => [resolveDaemonDbPath(homeDir), resolveDaemonConfigPath(homeDir), resolveGlobalConfigPath(homeDir)];

/** Copy the orders and settings while no daemon writes to them. */
function backUp(homeDir: string, from: string): string {
  const root = path.join(resolveLaunchAgentPaths(homeDir).stateDir, 'backups');
  const dir = path.join(root, `${new Date().toISOString().replaceAll(/[:.]/g, '-')}-${from}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const file of dataFiles(homeDir)) {
    if (!existsSync(file)) continue;
    const copy = path.join(dir, path.basename(file));
    if (!file.endsWith('.db')) { copyFileSync(file, copy); continue; }
    const db = new Database(file);
    try { db.run('PRAGMA busy_timeout = 10000'); db.run('VACUUM INTO ?', [copy]); } finally { db.close(); }
  }
  for (const old of readdirSync(root).sort().slice(0, -KEPT_BACKUPS)) rmSync(path.join(root, old), { recursive: true, force: true });
  return dir;
}

function restore(homeDir: string, backup: string) {
  for (const file of dataFiles(homeDir)) {
    const copy = path.join(backup, path.basename(file));
    if (!existsSync(copy)) continue;
    if (file.endsWith('.db')) for (const suffix of ['-wal', '-shm']) rmSync(file + suffix, { force: true });
    copyFileSync(copy, file);
  }
}

/** Launchd returns before the process is gone, and until then it still holds the database and the port. */
async function stop({ service, sleep = Bun.sleep }: SwitchOptions) {
  await service.stop();
  for (let waited = 0; (await service.status()).running; waited += SECOND) {
    if (waited >= 30 * SECOND) throw new Error('The daemon did not stop within 30 seconds.');
    await sleep(SECOND);
  }
}

/** Stop the daemon once no order is running. The service manager restarts an idle daemon, so check again after it stops. */
async function stopWhenIdle(opts: SwitchOptions) {
  const { service, health, drain, liveWorkers, log, signal, sleep = Bun.sleep } = opts;
  let shown = '';
  for (;;) {
    if (await health()) await drain().catch(() => false);
    for (;;) {
      const active = [...new Set([...liveWorkers(), ...(await health())?.activeWorkers ?? []])];
      if (!active.length) break;
      if (signal?.aborted) {
        await drain(true).catch(() => false);
        throw new Error('Stopped waiting. Nothing changed.');
      }
      const waiting = active.join(', ');
      if (waiting !== shown) log(`Waiting for ${active.length} running order(s) to finish: ${waiting}. Press Ctrl+C to give up.`);
      shown = waiting;
      await sleep(SECOND);
    }
    await stop(opts);
    if (!liveWorkers().length) return;
    await service.start();
  }
}

/** Null once one process of the expected version answers steadily, otherwise why it did not. */
async function settle({ health, sleep = Bun.sleep }: SwitchOptions, version: string | null, needStream: boolean): Promise<string | null> {
  let steady = 0;
  let uptime = -1;
  let last: SwitchHealth | null = null;
  for (let waited = 0; waited < START_LIMIT_MS; waited += SECOND) {
    await sleep(SECOND);
    const now = await health();
    last = now ?? last;
    const good = now && (!version || now.version === version) && (now.sseConnected || !needStream) && now.uptimeSec >= uptime;
    steady = good ? steady + 1 : 0;
    uptime = now?.uptimeSec ?? -1;
    if (steady >= STEADY_CHECKS) return null;
  }
  if (!last) return 'the daemon did not answer';
  if (version && last.version !== version) return `the daemon answered as version ${last.version}`;
  return last.sseConnected || !needStream ? 'the daemon kept restarting' : 'the daemon did not reconnect to the inbox';
}

/** Point the installation at an unpacked version. With a running service: wait, stop, back up, start, check, and go back on failure. */
export async function switchRelease(opts: SwitchOptions): Promise<SwitchResult> {
  const release = await acquireProcessLock(path.join(opts.prefix, 'switch.lock'), false);
  if (!release) throw new Error('Another installation or upgrade is running.');
  try { return await change(opts); } finally { release(); }
}

async function change(opts: SwitchOptions): Promise<SwitchResult> {
  const { prefix, version, homeDir, service, log } = opts;
  const current = path.join(prefix, 'current');
  const target = path.join('versions', version);
  const old = existsSync(current) ? readlinkSync(current) : null;
  const previous = old && path.basename(old);
  const finish = () => {
    writeCommands(homeDir, prefix);
    for (const name of readdirSync(path.join(prefix, 'versions'))) {
      if (name !== version && name !== previous) rmSync(path.join(prefix, 'versions', name), { recursive: true, force: true });
    }
  };

  const definition = service.installed() ? readFileSync(service.file, 'utf8') : null;
  if (!definition || !(await service.status()).running) {
    const backup = existsSync(resolveDaemonDbPath(homeDir)) && previous !== version ? backUp(homeDir, previous ?? 'source') : undefined;
    replaceLink(current, target);
    if (definition) await service.write(service.define({ noRex: definition.includes('--no-rex') }));
    finish();
    return { outcome: old ? 'upgraded' : 'installed', previous, backup };
  }

  const before = await opts.health();
  if (!before) throw new Error('The daemon runs but does not answer, so a failed upgrade could not be recognized. Run `shipbox daemon restart --force` first.');
  try { await stopWhenIdle(opts); } catch (error) {
    if (!(await service.status()).running) await service.start();
    throw error;
  }
  let backup: string | undefined;
  let reason: string | null;
  try {
    backup = backUp(homeDir, before.version);
    log(`Backed up orders and settings to ${backup}`);
    replaceLink(current, target);
    await service.write(service.define({ noRex: definition.includes('--no-rex') }));
    await service.start();
    log(`Started ${version}, checking that it works`);
    reason = await settle(opts, version, before.sseConnected);
  } catch (error) { reason = errMsg(error); }
  if (!reason) {
    finish();
    return { outcome: 'upgraded', previous: previous ?? before.version, backup };
  }

  log(`${version} did not start: ${reason}. Going back to ${before.version}`);
  await stop(opts).catch(() => {});
  if (old) replaceLink(current, old);
  else rmSync(current, { force: true });
  await service.write(definition);
  await service.start();
  // The new version may already have taken orders or sent replies. Undo its data only if the old version cannot use it.
  let recovered = await settle(opts, before.version, false) === null;
  if (!recovered && backup) {
    log(`${before.version} cannot use the changed data, restoring the backup`);
    await stop(opts).catch(() => {});
    restore(homeDir, backup);
    await service.start();
    recovered = await settle(opts, before.version, false) === null;
  }
  return { outcome: 'rolled_back', previous, backup, reason, recovered };
}

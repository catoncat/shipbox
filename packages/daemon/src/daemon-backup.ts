import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { resolveGlobalConfigPath } from './env';
import { resolveLaunchAgentPaths } from './launchd';
import { resolveDaemonConfigPath } from './policy';
import { resolveDaemonDbPath } from './store';

const KEPT = 7;
const DAY_MS = 86_400_000;
const NAME = /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z-/;

const root = (homeDir: string) => path.join(resolveLaunchAgentPaths(homeDir).stateDir, 'backups');
const dataFiles = (homeDir: string) => [resolveDaemonDbPath(homeDir), resolveDaemonConfigPath(homeDir), resolveGlobalConfigPath(homeDir)];

/** Backups of the orders and settings on this computer, newest first. */
export function listDaemonBackups(homeDir: string): { readonly name: string; readonly at: string; readonly dir: string }[] {
  const dir = root(homeDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().reverse().flatMap(name => {
    const [, hour, minute, second, ms] = NAME.exec(name) ?? [];
    return hour ? [{ name, at: `${hour}:${minute}:${second}.${ms}Z`, dir: path.join(dir, name) }] : [];
  });
}

export function backUpDaemon(homeDir: string, label: string): string {
  const dir = path.join(root(homeDir), `${new Date().toISOString().replaceAll(/[:.]/g, '-')}-${label}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const file of dataFiles(homeDir)) {
    if (!existsSync(file)) continue;
    const copy = path.join(dir, path.basename(file));
    if (!file.endsWith('.db')) { copyFileSync(file, copy); continue; }
    const db = new Database(file);
    try { db.run('PRAGMA busy_timeout = 10000'); db.run('VACUUM INTO ?', [copy]); } finally { db.close(); }
  }
  return dir;
}

export function pruneDaemonBackups(homeDir: string) {
  for (const { dir } of listDaemonBackups(homeDir).slice(KEPT)) rmSync(dir, { recursive: true, force: true });
}

export function backUpDaemonIfDue(homeDir: string, label: string) {
  const [last] = listDaemonBackups(homeDir);
  if (last && Date.now() - Date.parse(last.at) < DAY_MS) return;
  backUpDaemon(homeDir, label);
  pruneDaemonBackups(homeDir);
}

/** No daemon may be running. */
export function restoreDaemon(homeDir: string, dir: string) {
  for (const file of dataFiles(homeDir)) {
    const copy = path.join(dir, path.basename(file));
    if (!existsSync(copy)) continue;
    if (file.endsWith('.db')) for (const suffix of ['-wal', '-shm']) rmSync(file + suffix, { force: true });
    copyFileSync(copy, file);
  }
}

import type { DaemonLogger } from './types';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type GlobalShipboxConfig, loadGlobalConfig } from '@shipbox/core';
import { version } from '../package.json';

export const DAEMON_VERSION = version;

/** Daemon-scoped path/port overrides that must never leak from process.env into child agents. */
export const DAEMON_SCOPED_ENV_KEYS = [
  'SHIPBOX_DAEMON_DB',
  'SHIPBOX_DAEMON_CONFIG_PATH',
  'SHIPBOX_CONFIG_PATH',
  'SHIPBOX_DAEMON_HTTP_PORT',
] as const;

export const TEST_LIVE_STATE_GUARD_ENV = 'SHIPBOX_TEST_GUARD_REAL_HOME';

/** Build child process env stripping ambient daemon-scoped path/port overrides unless explicitly set. */
export function buildSanitizedChildEnv(
  extraEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const childEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of DAEMON_SCOPED_ENV_KEYS) delete childEnv[key];
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) delete childEnv[key];
      else childEnv[key] = value;
    }
  }
  return childEnv as Record<string, string>;
}

function canonicalPath(targetPath: string): string {
  let current = path.resolve(targetPath);
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(targetPath);
    tail.push(path.basename(current));
    current = parent;
  }
  try { current = realpathSync(current); } catch { /* fall back to lexical path */ }
  return tail.length ? path.join(current, ...tail.reverse()) : current;
}

/** Fail closed if a test process attempts to open or mutate the real user's live Shipbox state. */
export function assertNotLiveStateInTest(targetPath: string): void {
  const rawHomes = process.env[TEST_LIVE_STATE_GUARD_ENV]?.trim();
  if (!rawHomes || targetPath === ':memory:') return;
  const resolvedTarget = canonicalPath(targetPath);
  const homes = rawHomes.split(path.delimiter).map(h => h.trim()).filter(Boolean);
  for (const realHome of homes) {
    const liveRoots = [
      path.resolve(realHome, '.config', 'shipbox'),
      path.resolve(realHome, '.local', 'state', 'shipbox', 'workers'),
      path.resolve(realHome, '.local', 'state', 'shipbox', 'locks'),
      path.resolve(realHome, '.local', 'state', 'shipbox', 'incidents'),
      path.resolve(realHome, '.local', 'state', 'shipbox', 'self-heal-state.json'),
    ].map(canonicalPath);
    for (const root of liveRoots) {
      if (resolvedTarget === root || resolvedTarget.startsWith(root + path.sep)) {
        throw new Error(
          `Refusing to touch live Shipbox state (${resolvedTarget}) during tests; pass ':memory:' or an isolated temp homeDir.`,
        );
      }
    }
  }
}

export const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class DaemonUsageError extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
    this.name = 'DaemonUsageError';
  }
}

export function resolveHomeDir(explicitHome?: string): string {
  return path.resolve(explicitHome?.trim() || process.env.HOME?.trim() || os.homedir());
}

/** Honor process-wide SHIPBOX_* path/port overrides only when targeting the ambient homeDir. */
export function resolveHomeScopedEnv(envName: string, homeDir?: string): string | undefined {
  const explicit = homeDir?.trim();
  if (explicit && path.resolve(explicit) !== resolveHomeDir()) return undefined;
  return process.env[envName]?.trim() || undefined;
}

export function resolveGlobalConfigPath(homeDir?: string): string {
  const override = resolveHomeScopedEnv('SHIPBOX_CONFIG_PATH', homeDir);
  return override ? path.resolve(override) : path.join(resolveHomeDir(homeDir), '.config', 'shipbox', 'config.json');
}

export function resolveLegacyAgyCostPath(homeDir?: string): string {
  return path.join(resolveHomeDir(homeDir), '.config', 'agy-cost', 'pricing.json');
}

export function loadDaemonGlobalConfig(writeIfMissing = false, homeDir?: string): GlobalShipboxConfig {
  const configPath = resolveGlobalConfigPath(homeDir);
  if (writeIfMissing) assertNotLiveStateInTest(configPath);
  return loadGlobalConfig({
    configPath,
    agyCostPath: resolveLegacyAgyCostPath(homeDir),
    writeIfMissing,
  });
}

export function createDaemonLogger(writeLine: (line: string) => void = line => process.stderr.write(`${line}\n`)): DaemonLogger {
  const emit = (level: 'info' | 'warn' | 'error', msg: string, meta?: Readonly<Record<string, unknown>>) =>
    writeLine(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(meta ?? {}) }));
  return { info: (m, x) => emit('info', m, x), warn: (m, x) => emit('warn', m, x), error: (m, x) => emit('error', m, x) };
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

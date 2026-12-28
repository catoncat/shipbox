import type { DaemonLogger } from './types';
import os from 'node:os';
import path from 'node:path';
import { type GlobalShipboxConfig, loadGlobalConfig } from '@shipbox/core';

export const DAEMON_VERSION = '0.5.0';

/** Daemon-scoped path/port overrides that must never leak from process.env into child agents. */
export const DAEMON_SCOPED_ENV_KEYS = [
  'SHIPBOX_DAEMON_DB',
  'SHIPBOX_DAEMON_CONFIG_PATH',
  'SHIPBOX_CONFIG_PATH',
  'SHIPBOX_DAEMON_HTTP_PORT',
] as const;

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
  return loadGlobalConfig({
    configPath: resolveGlobalConfigPath(homeDir),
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

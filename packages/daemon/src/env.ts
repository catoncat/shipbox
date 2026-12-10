import os from 'node:os';
import path from 'node:path';
import { type GlobalShipboxConfig, loadGlobalConfig } from '@shipbox/core';

export const DAEMON_VERSION = '0.5.0';

export class DaemonUsageError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = 'DaemonUsageError';
    this.exitCode = exitCode;
  }
}

export function resolveHomeDir(explicitHome?: string): string {
  const explicit = explicitHome?.trim();
  if (explicit) return path.resolve(explicit);
  const fromEnv = process.env.HOME?.trim();
  return fromEnv ? path.resolve(fromEnv) : os.homedir();
}

export function resolveGlobalConfigPath(homeDir?: string): string {
  const override = process.env.SHIPBOX_CONFIG_PATH?.trim();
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

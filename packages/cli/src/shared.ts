import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  type AgentSource,
  type GlobalShipboxConfig,
  loadGlobalConfig,
  type ProjectBinding,
  resolveProjectBinding,
  saveGlobalConfig,
} from '@shipbox/core';
import { version } from '../package.json';

export const CLI_VERSION = version;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const VALID_AGENTS = new Set<string>(['agy', 'claude', 'codex', 'amp', 'pi']);

export class CliUsageError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = 'CliUsageError';
    this.exitCode = exitCode;
  }
}

export function resolveHomeDir(): string {
  const fromEnv = process.env.HOME?.trim();
  return fromEnv ? path.resolve(fromEnv) : os.homedir();
}

export function resolveConfigPath(): string {
  const override = process.env.SHIPBOX_CONFIG_PATH?.trim();
  return override ? path.resolve(override) : path.join(resolveHomeDir(), '.config', 'shipbox', 'config.json');
}

export function resolveLegacyAgyCostPath(): string {
  return path.join(resolveHomeDir(), '.config', 'agy-cost', 'pricing.json');
}

export function resolveShotCacheDir(customDir?: string): string {
  if (customDir?.trim()) return path.resolve(customDir.trim());
  const override = process.env.SHIPBOX_CACHE_DIR?.trim();
  return override ? path.resolve(override) : path.join(resolveHomeDir(), '.cache', 'shipbox', 'shots');
}

export function loadCliGlobalConfig(writeIfMissing = true): GlobalShipboxConfig {
  return loadGlobalConfig({
    configPath: resolveConfigPath(),
    agyCostPath: resolveLegacyAgyCostPath(),
    writeIfMissing,
  });
}

export function saveCliGlobalConfig(config: GlobalShipboxConfig): void {
  saveGlobalConfig(config, resolveConfigPath());
}

export function runGitOutput(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

export function getGitHead(cwd: string): string | null {
  return runGitOutput(cwd, ['rev-parse', 'HEAD']);
}

export function getGitRoot(cwd: string): string | null {
  return runGitOutput(cwd, ['rev-parse', '--show-toplevel']);
}

export function todayShanghai(now = new Date()): string {
  return new Date(now.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function timeShanghai(now = new Date()): string {
  return new Date(now.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(11, 16);
}

export function fmtCny(cny: number): string {
  return `¥${cny.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function parsePositiveNumber(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new CliUsageError(`${flagName} must be a positive number (got '${raw}')`);
  }
  return n;
}

export function parsePositiveInt(raw: string | undefined, flagName: string, max?: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || (max !== undefined && n > max)) {
    const range = max !== undefined ? `between 1 and ${max}` : '>= 1';
    throw new CliUsageError(`${flagName} must be an integer ${range} (got '${raw}')`);
  }
  return n;
}

export function parseAgentList(rawValues: readonly string[] | undefined): AgentSource[] | undefined {
  if (!rawValues || rawValues.length === 0) return undefined;
  const out: AgentSource[] = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    for (const piece of raw.split(',')) {
      const normalized = piece.trim().toLowerCase();
      if (!normalized) continue;
      if (!VALID_AGENTS.has(normalized)) {
        throw new CliUsageError(`Invalid --agent '${piece}'. Expected one of: agy, claude, codex, amp, pi`);
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized as AgentSource);
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

export interface InboxConnection {
  readonly baseUrl: string;
  readonly adminToken: string;
  readonly binding: ProjectBinding | null;
}

export function resolveInboxConnection(
  cwd: string,
  globalCfg: GlobalShipboxConfig,
  requireBinding = false,
): InboxConnection | null {
  const binding = resolveProjectBinding(cwd, globalCfg);
  if (requireBinding && !binding) return null;
  const baseUrl = (binding?.inboxUrl ?? process.env.SHIPBOX_INBOX_URL?.trim() ?? globalCfg.inbox?.url ?? '').trim();
  const adminToken = (process.env.SHIPBOX_ADMIN_TOKEN?.trim() || globalCfg.inbox?.adminToken || '').trim();
  if (!baseUrl || !adminToken) return null;
  return { baseUrl, adminToken, binding };
}

export function writeJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

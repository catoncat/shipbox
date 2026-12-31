import { ampCatalog, claudeCatalog, codexCatalog } from './native-models';
import { resolveAgyBinary } from './acp-client';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { errMsg } from './env';
import type { ExecutionResolverFn } from './execution';
import { listPiModels } from './pi-models';
import { isModelCompatibleWithRunner } from './policy';
import type { AgentRunnerKind } from './types';

export interface ModelOptionEntry {
  readonly id: string;
  readonly label: string;
}

export interface RunnerModelDiscoveryStatus {
  readonly source: 'live' | 'cache' | 'fallback';
  readonly count: number;
  readonly refreshedAt: string | null;
  readonly error: string | null;
}

export interface AvailableModelsSnapshot {
  readonly availableModels: readonly string[];
  readonly modelLabels: Readonly<Record<string, string>>;
  readonly modelsByRunner: Readonly<Partial<Record<AgentRunnerKind, readonly string[]>>>;
  readonly modelDiscovery: Readonly<{ readonly agy: RunnerModelDiscoveryStatus; codex?: RunnerModelDiscoveryStatus; claude?: RunnerModelDiscoveryStatus; 'amp-orb'?: RunnerModelDiscoveryStatus }>;
}

export interface ModelCatalogOptions {
  readonly homeDir: string;
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly execCmd?: ExecCmdFn;
  readonly resolveAgyBin?: (homeDir: string) => string | null;
  readonly listPi?: (homeDir: string) => string[];
  readonly fallbackModels?: readonly string[];
  readonly defaultPiModel?: string;
  readonly ttlMs?: number;
  readonly errorTtlMs?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

const DEFAULT_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_ERROR_TTL_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const OSC_ESCAPE_RE = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, 'g');
const ANSI_ESCAPE_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const MODEL_LINE_RE = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:\s{2,}|\t+)(.+)$/;
const MODEL_ID_ONLY_RE = /^((?:gemini|claude|gpt|o1|o3|o4|codex|deepseek|qwen|glm|llama|mistral)[a-zA-Z0-9._:/-]*)$/i;
const TABLE_HEADER_OR_SEP_RE = /^(?:[-=─━\s]+|(?:id|model|name|status|account)\b)/i;

function stripTerminalEscapes(text: string): string {
  return text.replace(OSC_ESCAPE_RE, '').replace(ANSI_ESCAPE_RE, '');
}

/** Parse `agy models` stdout while ignoring spinner frames, headers, and ANSI/OSC sequences. */
export function parseAgyModelsOutput(stdout: string): ModelOptionEntry[] {
  const seen = new Set<string>();
  const out: ModelOptionEntry[] = [];
  const cleaned = stripTerminalEscapes(stdout);
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = (rawLine.split('\r').at(-1) ?? '').trim();
    if (!line || /^fetching\b/i.test(line) || TABLE_HEADER_OR_SEP_RE.test(line)) continue;
    const match = MODEL_LINE_RE.exec(line);
    if (match) {
      const id = match[1]!.trim();
      const label = match[2]!.trim();
      if (id.endsWith(':')) continue;
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ id, label });
      }
      continue;
    }
    const idOnly = MODEL_ID_ONLY_RE.exec(line);
    if (idOnly) {
      const id = idOnly[1]!.trim();
      if (id.endsWith(':')) continue;
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ id, label: id });
      }
    }
  }
  return out;
}

interface AgyCache {
  entries: ModelOptionEntry[];
  refreshedAtMs: number;
  refreshedAtIso: string | null;
  error: string | null;
  errorAtMs: number | null;
}

export function createModelCatalog(opts: ModelCatalogOptions) {
  const execCmd = opts.execCmd ?? defaultExecCmd;
  const resolveAgyBin = opts.resolveAgyBin ?? resolveAgyBinary;
  const listPi = opts.listPi ?? listPiModels;
  const fallbackModels = opts.fallbackModels ?? [];
  const defaultPiModel = opts.defaultPiModel ?? '';
  const ttlMs = opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const errorTtlMs = opts.errorTtlMs ?? DEFAULT_ERROR_TTL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const now = opts.now ?? Date.now;

  let cache: AgyCache | null = null;
  let inFlight: Promise<{ entries: ModelOptionEntry[]; status: RunnerModelDiscoveryStatus }> | null = null;

  const amp = ampCatalog(execCmd, now, ttlMs, errorTtlMs, timeoutMs);
  const compat = (runner: AgentRunnerKind, list: readonly string[]) =>
    [...new Set(list.filter(m => isModelCompatibleWithRunner(runner, m)))];

  async function probeAgy(): Promise<{ entries: ModelOptionEntry[]; status: RunnerModelDiscoveryStatus }> {
    try {
      let bin: string | null = null;
      let env: Readonly<Record<string, string | undefined>> | undefined;
      if (opts.executionResolver) {
        const chosen = await opts.executionResolver({
          purpose: 'triage',
          model: '',
          homeDir: opts.homeDir,
        });
        if (chosen?.exhausted) {
          throw new Error(chosen.exhaustedReason || 'No logged-in AGY account available');
        }
        bin = chosen?.bin ?? null;
        env = chosen?.env;
      }
      if (!bin) bin = resolveAgyBin(opts.homeDir);
      if (!bin) throw new Error('agy binary not found');

      const res = await execCmd(bin, ['models'], { env, timeoutMs });
      if (res.exitCode !== 0) {
        const detail = stripTerminalEscapes(res.stderr || res.stdout).trim().slice(0, 200);
        throw new Error(`agy models exited with ${res.exitCode}${detail ? `: ${detail}` : ''}`);
      }
      const entries = parseAgyModelsOutput(res.stdout);
      if (entries.length === 0) {
        throw new Error('agy models returned no recognizable model entries');
      }
      const ts = now();
      const iso = new Date(ts).toISOString();
      cache = { entries, refreshedAtMs: ts, refreshedAtIso: iso, error: null, errorAtMs: null };
      return {
        entries,
        status: { source: 'live', count: entries.length, refreshedAt: iso, error: null },
      };
    } catch (err) {
      const message = errMsg(err);
      const ts = now();
      if (cache && cache.entries.length > 0) {
        cache = { ...cache, error: message, errorAtMs: ts };
        return {
          entries: cache.entries,
          status: { source: 'cache', count: cache.entries.length, refreshedAt: cache.refreshedAtIso, error: message },
        };
      }
      cache = { entries: [], refreshedAtMs: ts, refreshedAtIso: null, error: message, errorAtMs: ts };
      return {
        entries: [],
        status: { source: 'fallback', count: 0, refreshedAt: null, error: message },
      };
    }
  }

  async function resolveAgy(refresh: boolean, wait: boolean): Promise<{ entries: ModelOptionEntry[]; status: RunnerModelDiscoveryStatus }> {
    const ts = now();
    const inErrorCooldown = cache?.errorAtMs != null && ts - cache.errorAtMs < errorTtlMs;
    if (!refresh && cache) {
      if (cache.entries.length > 0 && (ts - cache.refreshedAtMs < ttlMs || inErrorCooldown)) {
        return {
          entries: cache.entries,
          status: { source: 'cache', count: cache.entries.length, refreshedAt: cache.refreshedAtIso, error: cache.error },
        };
      }
      if (cache.entries.length === 0 && inErrorCooldown) {
        return {
          entries: [],
          status: { source: 'fallback', count: 0, refreshedAt: null, error: cache.error },
        };
      }
    }
    if (!inFlight && (refresh || !inErrorCooldown)) {
      inFlight = probeAgy().finally(() => { inFlight = null; });
    }
    if (!wait) {
      if (cache && cache.entries.length > 0) {
        return {
          entries: cache.entries,
          status: { source: 'cache', count: cache.entries.length, refreshedAt: cache.refreshedAtIso, error: cache.error },
        };
      }
      return {
        entries: [],
        status: { source: 'fallback', count: 0, refreshedAt: null, error: cache?.error ?? null },
      };
    }
    return inFlight ?? probeAgy();
  }

  async function load(loadOpts?: { refresh?: boolean; wait?: boolean }): Promise<AvailableModelsSnapshot> {
    const refresh = Boolean(loadOpts?.refresh), wait = loadOpts?.wait ?? true;
    const [agy, orb] = await Promise.all([resolveAgy(refresh, wait), amp(refresh, wait)]);
    const codex = codexCatalog(opts.homeDir), claude = claudeCatalog(opts.homeDir);
    const piModels = listPi(opts.homeDir);
    const agyIds = agy.entries.map(e => e.id);
    const agyOptions = agyIds.length > 0 ? [...new Set(agyIds)] : compat('agy-acp', fallbackModels);
    const piOptions = compat('pi', [defaultPiModel, ...piModels]);
    const ampOrbOptions = orb.ids;
    const claudeOptions = claude.ids;
    const codexOptions = codex.ids;
    const modelLabels: Record<string, string> = {};
    for (const entry of agy.entries) {
      if (entry.label && entry.label !== entry.id) modelLabels[entry.id] = entry.label;
    }
    const availableModels = [...new Set([
      ...agyIds,
      ...fallbackModels,
      ...(defaultPiModel ? [defaultPiModel] : []),
      ...piModels, ...codexOptions, ...claudeOptions, ...ampOrbOptions,
    ])];
    return {
      availableModels,
      modelLabels,
      modelsByRunner: {
        'agy-acp': agyOptions,
        pi: piOptions,
        'amp-orb': ampOrbOptions,
        claude: claudeOptions,
        codex: codexOptions,
      },
      modelDiscovery: {
        agy: agy.status, codex: codex.status, claude: claude.status, 'amp-orb': orb.status,
      },
    };
  }

  return { load };
}

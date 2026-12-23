import { realpathSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { QuotaExhaustedError, resolveExecution, type ExecutionResolverFn } from './execution';
import { normalizeRunnerModel } from './policy';

/** Which agent runs inside a handoff window. The window's program only receives the finished command. */
export interface InteractiveAgentOptions {
  readonly homeDir?: string;
  readonly agentBin?: string;
  readonly executionResolver?: ExecutionResolverFn | null;
}

interface AgyLaunch {
  readonly appId?: string;
  readonly workOrderId?: string;
  readonly model?: string | null;
  /** A self-heal session stops when every account is out of quota. A person may still open a takeover. */
  readonly selfHeal?: boolean;
}

export async function agyLauncher(opts: InteractiveAgentOptions, { appId = '', workOrderId, model, selfHeal }: AgyLaunch = {}): Promise<string> {
  if (opts.agentBin?.trim()) return opts.agentBin.trim();
  const agyModel = normalizeRunnerModel('agy-acp', model);
  const resolved = opts.executionResolver && await resolveExecution({
    homeDir: opts.homeDir ?? resolveHomeDir(), model: agyModel,
    ...(selfHeal ? { purpose: 'self_heal' } : { purpose: 'handoff', appId, workOrderId }),
  }, opts.executionResolver);
  if (selfHeal && resolved?.exhausted) {
    throw new QuotaExhaustedError(agyModel, resolved.fallbackFromModel, resolved.exhaustedReason);
  }
  return resolved?.launcherPath || resolved?.bin || process.env.SHIPBOX_REX_AGENT_BIN?.trim() || 'agy';
}

export const piCommand = (model?: string | null): string[] =>
  [process.env.SHIPBOX_PI_BIN?.trim() || 'pi', ...(model ? ['--model', model] : []), '--thinking', 'high', '--approve'];

export function buildAgyTrustedWorkspaceArgs(paths: readonly (string | null | undefined)[]): string[] {
  const unique = new Set<string>();
  for (const raw of paths) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    unique.add(resolved);
    try { unique.add(realpathSync(resolved)); } catch {}
  }
  return unique.size > 0 ? ['--settings', JSON.stringify({ trustedWorkspaces: [...unique] })] : [];
}

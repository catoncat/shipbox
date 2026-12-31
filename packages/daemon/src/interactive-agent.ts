import { interactiveAmp } from './amp-local';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { QuotaExhaustedError, resolveExecution, type ExecutionResolverFn } from './execution';
import { HttpApiError } from './http-helpers';
import { normalizeRunnerModel, type RexInteractiveRunner } from './policy';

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
  readonly resumeSlot?: number | null;
  /** A self-heal session stops when every account is out of quota. A person may still open a takeover. */
  readonly selfHeal?: boolean;
}

export async function agyLauncher(opts: InteractiveAgentOptions, { appId = '', workOrderId, model, resumeSlot, selfHeal }: AgyLaunch = {}): Promise<string> {
  const override = opts.agentBin?.trim();
  const agyModel = normalizeRunnerModel('agy-acp', model);
  const resolved = !override && opts.executionResolver ? await resolveExecution({
    homeDir: opts.homeDir ?? resolveHomeDir(), model: agyModel,
    ...(resumeSlot !== undefined && { requiredSlot: resumeSlot }),
    ...(selfHeal ? { purpose: 'self_heal' } : { purpose: 'handoff', appId, workOrderId }),
  }, opts.executionResolver) : null;
  if (resumeSlot !== undefined && (resolved?.slot ?? null) !== resumeSlot) {
    throw new HttpApiError(409, 'handoff_account_changed', '无法确认接管时使用的是原 AGY 账号。请核对账号后重试，或新开会话。');
  }
  if (selfHeal && resolved?.exhausted) {
    throw new QuotaExhaustedError(agyModel, resolved.fallbackFromModel, resolved.exhaustedReason);
  }
  return override || resolved?.launcherPath || resolved?.bin || process.env.SHIPBOX_REX_AGENT_BIN?.trim() || 'agy';
}

export const piCommand = (model?: string | null): string[] =>
  [process.env.SHIPBOX_PI_BIN?.trim() || 'pi', ...(model ? ['--model', model] : []), '--thinking', 'high', '--approve'];

interface CliAgentStart {
  readonly model?: string | null;
  readonly resume?: string | null;
  readonly prompt?: string;
  readonly customerWorkspace?: string;
}

/** Interactive agents keep their own permission questions here, because a person is there to answer them. */
export function cliAgentCommand(runner: 'claude' | 'codex' | 'amp', { model, resume, prompt, customerWorkspace }: CliAgentStart): string[] {
  if (runner === 'amp') return interactiveAmp(model ?? undefined, resume, prompt);
  const last = prompt ? ['--', prompt] : [];
  const extra = customerWorkspace ? ['--add-dir', customerWorkspace] : [];
  if (runner === 'claude') {
    return [process.env.SHIPBOX_CLAUDE_BIN?.trim() || 'claude', ...(model ? ['--model', model] : []), ...(resume ? ['--resume', resume] : []), ...extra, ...last];
  }
  // Keep a handoff from the local ACP server in the same environment, outside the shared daemon.
  const local = resume && process.env.SHIPBOX_CODEX_ACP_BIN?.trim();
  return [process.env.SHIPBOX_CODEX_BIN?.trim() || 'codex', ...(resume ? ['resume'] : []), ...(local ? ['--no-daemon'] : []), ...(model ? ['-m', model] : []),
    ...extra, ...(resume ? [resume] : []), ...last];
}

/** A new conversation about a prepared brief. */
export async function conversationCommand(opts: InteractiveAgentOptions, runner: RexInteractiveRunner, appId: string, prompt: string): Promise<string[]> {
  if (runner === 'pi') return [...piCommand(), '--', prompt];
  if (runner === 'agy-acp') return [await agyLauncher(opts, { appId }), '-i', prompt];
  return cliAgentCommand(runner, { prompt });
}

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

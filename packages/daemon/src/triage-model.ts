import type { GlobalShipboxConfig } from '@shipbox/core';
import type { AcpTriagePoolPromptInput, AcpTriageSessionPool } from './acp-triage-pool';
import { runCliAgentPrompt, type CliRunnerSpawnFn } from './agent-runner';
import {
  AgentResponseFailureError, detectAcpSoftFailure, QuotaExhaustedError, resolveHarnessExecution, sumCostCny, type ExecutionResolverFn,
} from './execution';
import { triageRunner } from './intake-step';
import { normalizeRunnerModel } from './policy';
import { readTriageVerdict } from './triage-prompt';
import type { AcpTriageVerdict, DaemonLogger, ResolvedDaemonPolicy } from './types';

interface TriagePrompt {
  readonly prompt: AcpTriagePoolPromptInput;
  readonly pool?: AcpTriageSessionPool | null;
  readonly policy: ResolvedDaemonPolicy;
  readonly homeDir: string;
  readonly pricing: GlobalShipboxConfig;
  readonly resolveExecution?: ExecutionResolverFn;
  readonly cliSpawnImpl?: CliRunnerSpawnFn;
  readonly logger: DaemonLogger;
}

export interface TriageModelInput extends TriagePrompt {
  readonly threadId: string;
  readonly fallbackTitle: string;
  readonly maxAttempts: number;
}

export interface TriageModelResult {
  readonly verdict: AcpTriageVerdict;
  readonly costCny: number | null;
  readonly model: string;
  readonly sessionId: string | null;
  readonly accountSlot: number | null;
  readonly failure?: { message: string; diagnostic: string; attempts: number };
}

const TRIAGE_TIMEOUT_MS = 240_000;
const IDLE_TIMEOUT_MS = 90_000;

/** Reports, reporter replies and requirement digests share the same read-only intake channel. */
export async function promptTriage(input: TriagePrompt) {
  const { prompt, policy } = input;
  if (policy.triage.engine === 'heuristic') throw new Error('AI triage disabled');
  const runner = triageRunner(policy);
  if (runner === 'agy-acp') {
    if (!input.pool) throw new Error('ACP triage pool unavailable');
    return input.pool.prompt({ timeoutMs: TRIAGE_TIMEOUT_MS, idleTimeoutMs: IDLE_TIMEOUT_MS, ...prompt });
  }
  const requestedModel = normalizeRunnerModel(runner, prompt.model);
  const execution = await resolveHarnessExecution(runner, {
    purpose: 'triage', model: requestedModel, appId: prompt.appId, homeDir: input.homeDir, excludeSlots: prompt.excludeSlots,
  }, input.resolveExecution);
  if (execution.exhausted || execution.source === 'exhausted') {
    throw new QuotaExhaustedError(requestedModel, null, execution.exhaustedReason);
  }
  const result = await runCliAgentPrompt({
    runner, runnerCommand: policy.dispatch.runnerCommand, cwd: prompt.cwd,
    blocks: prompt.blocks, systemPrompt: prompt.systemPromptAppend, usdToCny: input.pricing.usdToCny, pricing: input.pricing, homeDir: input.homeDir,
    tools: 'none',
    model: execution.model || null, thinkingLevel: runner === 'pi' ? 'low' : undefined,
    bin: execution.bin, env: execution.env, timeoutMs: prompt.timeoutMs ?? TRIAGE_TIMEOUT_MS,
    idleTimeoutMs: ['pi','claude','amp','amp-orb'].includes(runner) ? IDLE_TIMEOUT_MS : undefined,
    allowWrite: false, logger: input.logger, spawnImpl: input.cliSpawnImpl,
  });
  return { ...result, effectiveModel: execution.model, accountSlot: execution.slot };
}

async function attemptTriage(input: TriageModelInput, excludeSlots: ReadonlySet<number>) {
  // ACP must see a malformed verdict before releasing the session back to the pool.
  let verdict: AcpTriageVerdict | undefined;
  const validate = (text: string) => {
    const parsed = readTriageVerdict(text, input.fallbackTitle);
    if (typeof parsed === 'string') return parsed;
    verdict = parsed;
    return null;
  };
  const res = await promptTriage({
    ...input, prompt: { ...input.prompt, excludeSlots, validateResponse: r => validate(r.text) },
  });
  const model = res.effectiveModel || input.prompt.model || triageRunner(input.policy);
  const { accountSlot, sessionId, costCny } = res;
  if (!verdict) {
    const soft = detectAcpSoftFailure(res.text);
    const failure = soft ?? validate(res.text);
    if (failure) throw new AgentResponseFailureError(soft ? 'soft_failure' : 'malformed_response', failure, model, accountSlot, res);
  }
  return { verdict: verdict!, model, sessionId, accountSlot, costCny };
}

export async function runTriageModel(input: TriageModelInput): Promise<TriageModelResult> {
  const excludeSlots = new Set<number>();
  const failures = new Map<number, number>();
  const context = { appId: input.prompt.appId, threadId: input.threadId };
  let lastFailure: AgentResponseFailureError | undefined;
  let costCny: number | null = null;
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await attemptTriage(input, excludeSlots);
      return { ...result, costCny: sumCostCny(costCny, result.costCny) };
    } catch (error) {
      if (error instanceof AgentResponseFailureError) {
        costCny = sumCostCny(costCny, error.costCny);
        lastFailure = error;
        const slot = error.accountSlot;
        if (slot !== null) {
          const count = (failures.get(slot) ?? 0) + 1;
          failures.set(slot, count);
          if (error.kind === 'soft_failure' || count >= 2) excludeSlots.add(slot);
        }
        if (attempt < input.maxAttempts) {
          input.logger.warn('Retrying unusable triage response', { ...context, attempt, error: error.message, accountSlot: slot });
          continue;
        }
      }
      // Quota lookup itself has no cost. Keep the provider's last paid failure for diagnosis.
      const cause = error instanceof QuotaExhaustedError && lastFailure ? lastFailure : error;
      const message = cause instanceof Error ? cause.message : String(cause);
      const diagnostic = cause instanceof AgentResponseFailureError
        ? [message, 'kind=' + cause.kind, cause.model && 'model=' + cause.model,
          cause.accountSlot && 'accountSlot=' + cause.accountSlot, cause.sessionId && 'session=' + cause.sessionId,
          cause.stopReason && 'stopReason=' + cause.stopReason, cause.responsePreview && 'responsePreview=' + cause.responsePreview]
          .filter(Boolean).join('; ')
        : message;
      input.logger.error('Triage failed; requesting human review', { ...context, error: diagnostic });
      return {
        verdict: { route: 'needs_human', track: 'B', title: input.fallbackTitle, reason: 'ACP triage unavailable: ' + message.slice(0, 220) },
        costCny, model: lastFailure?.model ?? input.prompt.model,
        sessionId: lastFailure?.sessionId ?? null, accountSlot: lastFailure?.accountSlot ?? null,
        failure: { message, diagnostic, attempts: attempt },
      };
    }
  }
}

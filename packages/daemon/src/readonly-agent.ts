import { AcpRpcClient, type AcpContentBlock } from './acp-client';
import { runCliAgentPrompt } from './agent-runner';
import { loadDaemonGlobalConfig } from './env';
import {
  AgentResponseFailureError, defaultExecution, detectAcpSoftFailure, QuotaExhaustedError, resolveExecution, type ExecutionResolverFn,
} from './execution';
import { normalizeRunnerModel } from './policy';
import type { AgentRunnerKind, DaemonLogger } from './types';

export interface ReadOnlyAgentInput {
  readonly runner: AgentRunnerKind;
  readonly runnerCommand?: string | null;
  readonly model: string;
  readonly appId: string;
  readonly cwd: string;
  readonly homeDir: string;
  readonly blocks: readonly AcpContentBlock[];
  readonly systemPrompt: string;
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly logger?: DaemonLogger;
}

export interface ReadOnlyAgentReply {
  readonly text: string;
  readonly costCny: number | null;
  readonly model: string;
  readonly accountSlot: number | null;
  readonly sessionId: string | null;
}

/** One agent run that may read the working directory and nothing else. `command` and `amp-orb` cannot enforce that. */
export async function runReadOnlyAgent(input: ReadOnlyAgentInput): Promise<ReadOnlyAgentReply> {
  const { runner, cwd, homeDir, blocks, systemPrompt, timeoutMs, idleTimeoutMs, signal, logger } = input;
  const requested = normalizeRunnerModel(runner, input.model);
  const account = runner === 'pi' || runner === 'amp-orb' ? defaultExecution(requested)
    : await resolveExecution({ purpose: 'triage', model: requested, appId: input.appId, homeDir }, input.executionResolver ?? undefined);
  if (account.exhausted || account.source === 'exhausted') throw new QuotaExhaustedError(requested, null, account.exhaustedReason);
  const model = account.model || requested;
  let reply: { text: string; costCny: number | null; sessionId: string | null };
  if (runner === 'agy-acp') {
    const client = new AcpRpcClient({ writable: false, agyBin: account.bin ?? undefined, env: account.env, homeDir, logger });
    const abort = () => void client.dispose('Read-only run aborted');
    signal?.addEventListener('abort', abort, { once: true });
    try {
      signal?.throwIfAborted();
      await client.openSession({ cwd, model, systemPromptAppend: systemPrompt });
      reply = await client.prompt(blocks, { timeoutMs, idleTimeoutMs });
    } finally {
      signal?.removeEventListener('abort', abort);
      await client.dispose();
    }
  } else {
    const pricing = loadDaemonGlobalConfig(false, homeDir);
    reply = await runCliAgentPrompt({
      runner, runnerCommand: input.runnerCommand, cwd, blocks, systemPrompt, model: model || null, bin: account.bin, env: account.env,
      tools: 'readonly', allowWrite: false, usdToCny: pricing.usdToCny, pricing, homeDir, timeoutMs, idleTimeoutMs, signal, logger,
    });
  }
  const failure = detectAcpSoftFailure(reply.text) ?? (reply.text.trim() ? null : 'empty reply');
  if (failure) throw new AgentResponseFailureError('soft_failure', failure, model, account.slot, reply);
  return { text: reply.text, costCny: reply.costCny, sessionId: reply.sessionId, model, accountSlot: account.slot };
}

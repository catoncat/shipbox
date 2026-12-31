import { AcpRpcClient, isAcpAuthRequiredError, type AcpRpcClientOptions, type AcpContentBlock, type AcpPromptResult, type AcpTriagePromptResult } from './acp-client';
import { errMsg, resolveHomeDir } from './env';
import {
  AgentResponseFailureError, classifyModelFamily, detectAcpSoftFailure, QuotaExhaustedError, resolveExecution,
  type ExecutionResolverFn, type ResolvedExecution,
} from './execution';
import { DEFAULT_TRIAGE_MODEL, normalizeRunnerModel } from './policy';

export interface AcpTriagePoolOptions extends Pick<AcpRpcClientOptions,
  'agyBin' | 'homeDir' | 'requestTimeoutMs' | 'authBootRetries' | 'authBootRetryDelayMs' | 'logger' | 'spawnImpl'> {
  readonly executionResolver?: ExecutionResolverFn | null;
}
export interface AcpTriagePoolPromptInput {
  readonly appId: string; readonly cwd: string; readonly model: string;
  readonly systemPromptAppend?: string; readonly maxSessionTurns?: number;
  readonly blocks: readonly AcpContentBlock[]; readonly timeoutMs?: number; readonly idleTimeoutMs?: number;
  readonly validateResponse?: (res: AcpPromptResult) => string | null;
  readonly excludeSlots?: ReadonlySet<number>;
}

interface PoolSlot {
  client: AcpRpcClient;
  model: string;
  effectiveModel: string;
  accountSlot: number | null;
  systemPromptAppend: string;
  cwd: string;
  turnCount: number;
  isolated?: boolean;
}

export class AcpTriageSessionPool {
  private readonly slots = new Map<string, PoolSlot>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly bypassNextCache = new Set<string>();
  private closed = false;

  constructor(private readonly opts: AcpTriagePoolOptions = {}) {}

  prompt(input: AcpTriagePoolPromptInput): Promise<AcpTriagePromptResult> {
    if (this.closed) return Promise.reject(new Error('AcpTriageSessionPool closed'));
    const { appId } = input;
    const run = (this.queues.get(appId) ?? Promise.resolve()).then(() => this.run(input));
    const done = () => { if (this.queues.get(appId) === tail) this.queues.delete(appId); };
    const tail = run.then(done, done);
    this.queues.set(appId, tail);
    return run;
  }

  private async open(input: AcpTriagePoolPromptInput, reuse?: PoolSlot): Promise<PoolSlot> {
    const { appId, cwd, systemPromptAppend = '', excludeSlots } = input;
    const model = normalizeRunnerModel('agy-acp', input.model);
    const { agyBin, executionResolver, homeDir } = this.opts;
    let account: ResolvedExecution | undefined;
    if (!reuse && !agyBin && executionResolver) {
      account = await resolveExecution({
        purpose: 'triage', model, appId, homeDir: homeDir ?? resolveHomeDir(), fallbackModel: DEFAULT_TRIAGE_MODEL,
        bypassCache: this.bypassNextCache.delete(appId), excludeSlots,
      }, executionResolver);
      if (account.exhausted) throw new QuotaExhaustedError(model, DEFAULT_TRIAGE_MODEL, account.exhaustedReason);
    }
    if (this.closed) throw new Error('AcpTriageSessionPool closed');
    const client = reuse?.client ?? new AcpRpcClient({
      ...this.opts, agyBin: agyBin ?? account?.bin ?? undefined, env: account?.env,
    });
    const effectiveModel = reuse?.model === model ? reuse.effectiveModel : account?.model ?? model;
    const slot: PoolSlot = {
      client, model, effectiveModel, systemPromptAppend, cwd, turnCount: 0,
      accountSlot: reuse?.accountSlot ?? account?.slot ?? null,
    };
    // Publish before the handshake so close() also stops a wedged initialize.
    this.slots.set(appId, slot);
    try {
      await client.openSession({ cwd, model: effectiveModel, systemPromptAppend });
      return slot;
    } catch (err) {
      this.slots.delete(appId);
      await client.dispose();
      if (reuse && !this.closed) return this.open(input);
      if (!this.closed && isAcpAuthRequiredError(err)) {
        this.bypassNextCache.add(appId);
        throw new AgentResponseFailureError('soft_failure', errMsg(err), effectiveModel, slot.accountSlot);
      }
      throw err;
    }
  }

  private async ensureSlot(input: AcpTriagePoolPromptInput) {
    if (this.closed) throw new Error('AcpTriageSessionPool closed');
    const { appId, systemPromptAppend = '', cwd, maxSessionTurns = 25 } = input;
    const model = normalizeRunnerModel('agy-acp', input.model);
    const slot = this.slots.get(appId);
    if (!slot) return this.open(input);
    const excluded = slot.accountSlot != null && input.excludeSlots?.has(slot.accountSlot);
    if (!slot.client.closed && !excluded) {
      if (!slot.isolated && slot.turnCount < maxSessionTurns && slot.model === model &&
          slot.systemPromptAppend === systemPromptAppend && slot.cwd === cwd) return slot;
      if (classifyModelFamily(slot.effectiveModel) === classifyModelFamily(model)) return this.open(input, slot);
    }
    this.slots.delete(appId);
    await slot.client.dispose();
    return this.open(input);
  }

  private async run(input: AcpTriagePoolPromptInput) {
    const slot = await this.ensureSlot(input);
    const { client, effectiveModel, accountSlot } = slot;
    try {
      const res = await client.prompt(input.blocks, { timeoutMs: input.timeoutMs, idleTimeoutMs: input.idleTimeoutMs });
      const soft = detectAcpSoftFailure(res.text);
      const failure = soft ?? input.validateResponse?.(res);
      if (failure) {
        this.bypassNextCache.add(input.appId);
        throw new AgentResponseFailureError(soft ? 'soft_failure' : 'malformed_response', failure, effectiveModel, accountSlot, res);
      }
      slot.isolated = input.maxSessionTurns === 1;
      slot.turnCount++;
      return { ...res, effectiveModel, accountSlot };
    } catch (err) {
      this.slots.delete(input.appId);
      await client.dispose();
      throw err;
    }
  }

  async close() {
    this.closed = true;
    const shuttingDown = [...this.slots.values()].map(({ client }) => client.close());
    this.slots.clear();
    await Promise.allSettled(shuttingDown);
  }
}

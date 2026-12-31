import { isAcpAuthRequiredError } from './acp-client';
import { classifyModelFamily, QUOTA_ERR_RE, QuotaExhaustedError, resolveHarnessExecution, type ExecutionResolveContext, type ResolvedExecution } from './execution';
import type { StartWorkOrderAcpWorkerOptions } from './plugin-acp-worker';
import { DEFAULT_WORKER_MODELS, normalizeRunnerModel } from './policy';
import type { AgentRunnerKind, WorkOrderRecord } from './types';

export function resolveWorkerModel(runner: AgentRunnerKind, model: string | undefined, track: WorkOrderRecord['track']): string {
  return normalizeRunnerModel(runner, model) || DEFAULT_WORKER_MODELS[track];
}

export type WorkerOptions = StartWorkOrderAcpWorkerOptions & {
  readonly homeDir: string;
  readonly runner: AgentRunnerKind;
  readonly workerModel: string;
};

type Selection = Pick<ExecutionResolveContext, 'model' | 'fallbackModel' | 'excludeSlots' | 'bypassCache' | 'requiredSlot'> & {
  purpose?: 'worker' | 'review';
};
interface Context {
  wo: WorkOrderRecord;
  opts: WorkerOptions;
  accounts: WorkerAccounts;
  check: () => void;
}

/** Serialize selection only. The slot stays counted through all repair turns. */
export class WorkerAccounts {
  private readonly active = new Map<number, number>();
  private tail = Promise.resolve();

  reserve({ wo, opts, check }: Context, request: Selection) {
    const { model, fallbackModel } = request;
    const reservation = this.tail.then(async () => {
      check();
      const normalizedModel = normalizeRunnerModel(opts.runner, model);
      const account = await resolveHarnessExecution(opts.runner, {
        purpose: 'worker', ...request, model: normalizedModel, appId: wo.appId, workOrderId: wo.id, homeDir: opts.homeDir,
        binOverride: opts.agyBin, activeSlotCounts: new Map(this.active),
      }, opts.executionResolver);
      check();
      if (account.exhausted) throw new QuotaExhaustedError(model, fallbackModel ?? null, account.exhaustedReason);
      // Older hooks may ignore the requested slot. Never pass a thread to a different account.
      if (request.requiredSlot !== undefined && account.slot !== request.requiredSlot) {
        throw new Error('无法确认接管时使用的是原 AGY 账号。请核对账号后重试，或新开会话。');
      }
      if (account.slot !== null) this.active.set(account.slot, (this.active.get(account.slot) ?? 0) + 1);
      return account;
    });
    this.tail = reservation.then(() => {}, () => {});
    return reservation;
  }

  release(slot: number | null): void {
    if (slot === null) return;
    const remaining = (this.active.get(slot) ?? 0) - 1;
    if (remaining <= 0) this.active.delete(slot);
    else this.active.set(slot, remaining);
  }
}

const UNSUPPORTED_MODEL = /unknown model id|unsupported model|model not found|model\b[^.\n]*\bnot available|does not support model/i;
const MAX_SLOT_FAILOVERS = 4;
export class WorkerProviderError extends Error {}

export interface AccountPickerOptions {
  readonly purpose?: 'worker' | 'review';
  readonly model?: string;
  readonly fallbackModel?: string;
}

export function workerAccountPicker(ctx: Context, override?: AccountPickerOptions) {
  const { runner } = ctx.opts;
  const purpose = override?.purpose ?? 'worker';
  const resume = purpose === 'worker' && runner === 'agy-acp' && ctx.opts.resumeWorkerSession;
  const model = override?.model ?? ctx.opts.workerModel;
  const fallbackModel = override && 'fallbackModel' in override
    ? override.fallbackModel
    : (process.env.SHIPBOX_FALLBACK_MODEL?.trim() || undefined);
  let triedFallbackModel = false;
  let slotFailovers = 0;
  const failedSlots = new Set<number>();

  return async (failure?: { account: ResolvedExecution; error: unknown }) => {
    if (resume) {
      if (failure) throw failure.error;
      return ctx.accounts.reserve(ctx, { purpose, model, requiredSlot: ctx.opts.resumeAccountSlot ?? null });
    }
    if (!failure) return ctx.accounts.reserve(ctx, { purpose, model, fallbackModel });
    const { account, error } = failure;
    const reason = error instanceof WorkerProviderError ? classifyModelFamily(account.model)
      : isAcpAuthRequiredError(error) ? 'auth'
      : UNSUPPORTED_MODEL.test(String(error)) ? 'model' : null;
    if (runner !== 'agy-acp' || !reason) throw error;
    const accountBroken = reason === 'auth'
      || (error instanceof WorkerProviderError && !QUOTA_ERR_RE.test(error.message));
    const tryFallbackModel = () => {
      if (accountBroken || !fallbackModel || fallbackModel === account.model || triedFallbackModel) return null;
      triedFallbackModel = true;
      return ctx.accounts.reserve(ctx, { purpose, fallbackModel, model: fallbackModel, bypassCache: true });
    };
    if (reason === 'claude' && !accountBroken) {
      const fallback = tryFallbackModel();
      if (!fallback) throw error;
      return fallback;
    }
    if (reason !== 'gemini' && reason !== 'claude' && reason !== 'auth' && reason !== 'model') throw error;
    if (slotFailovers >= MAX_SLOT_FAILOVERS || (account.slot === null && slotFailovers > 0)) {
      const fallback = tryFallbackModel();
      if (!fallback) throw error;
      return fallback;
    }
    slotFailovers += 1;
    if (account.slot !== null) failedSlots.add(account.slot);
    const excludeSlots = new Set(failedSlots);
    const keepAccountModel = reason === 'gemini' || (reason === 'claude' && accountBroken);
    const request: Selection = { purpose, model: keepAccountModel ? account.model : model, excludeSlots };

    let next: ResolvedExecution;
    try {
      next = await ctx.accounts.reserve(ctx, { fallbackModel, ...request, bypassCache: true });
    } catch (err) {
      if (err instanceof QuotaExhaustedError) {
        const fallback = tryFallbackModel();
        if (fallback) return fallback;
        if (accountBroken) throw error;
      }
      throw err;
    }
    const repeated = keepAccountModel
      ? next.slot === null || failedSlots.has(next.slot)
      : next.slot !== null ? failedSlots.has(next.slot) : next.model === account.model;
    if (!repeated) return next;
    ctx.accounts.release(next.slot);
    const fallback = tryFallbackModel();
    if (fallback) return fallback;
    throw error;
  };
}

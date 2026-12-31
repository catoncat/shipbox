import { resolveEffectiveWorkerTier, selectWorkerModel } from './policy';
import { CONTINUING_RUNNERS, isModelCompatibleWithRunner } from './runner-models';
import type { AgentRunnerKind, DispatchPolicyConfig, ModelTarget, WorkOrderRecord } from './types';

type Order = Pick<WorkOrderRecord, 'track' | 'workerTier'> & Partial<Pick<WorkOrderRecord, 'workerModel' | 'workerRunner' | 'acpSessionId' | 'accountSlot'>>;
interface Override { runner?: AgentRunnerKind; model?: string; handback?: boolean }

/** Resolve a role once before claiming the order. A session belongs to its original adapter. */
export function planWorker(d: DispatchPolicyConfig, order: Order, override: Override = {}) {
  const routes = d.modelRoutes;
  const tier = order.workerTier === 'heavy' ? routes?.heavy : order.workerTier === 'economy' ? routes?.light : undefined;
  const track = order.track === 'A' ? routes?.bug : order.track === 'B' ? routes?.improve : null;
  const legacyTier = order.workerTier === 'heavy' ? d.heavyWorkerModel : order.workerTier === 'economy' ? d.economyWorkerModel : null;
  const role = tier ?? (!legacyTier ? track : null);
  const previous = override.handback && order.workerRunner ? order.workerRunner : null;
  const runner = override.runner ?? previous ?? role?.runner ?? d.runner;
  const requested = override.model?.trim();
  const same = previous === runner;
  const resumeWorkerSession = same && CONTINUING_RUNNERS.has(runner) && (!requested || requested === order.workerModel)
    ? order.acpSessionId ?? undefined : undefined;
  const workerModel = requested || (same ? order.workerModel ?? '' : role?.runner === runner
    ? role.model : selectWorkerModel(d, order, runner));
  const review: ModelTarget = routes?.review ?? {
    runner: d.runner, model: d.highRiskReviewModel,
  };
  return {
    runner, workerModel: workerModel === runner ? '' : workerModel,
    workerTier: resolveEffectiveWorkerTier(d, order, workerModel, runner),
    highRiskReviewModel: review.model, reviewRunner: review.runner,
    resumeWorkerSession,
    ...(runner === 'agy-acp' && resumeWorkerSession && { resumeAccountSlot: order.accountSlot ?? null }),
  };
}

export function validModel(target: ModelTarget) {
  return !target.model || isModelCompatibleWithRunner(target.runner, target.model);
}

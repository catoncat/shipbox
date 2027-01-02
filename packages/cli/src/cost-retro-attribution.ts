export interface CostRetroNonWorkerBreakdown {
  readonly triage: number;
  readonly intakeCheck: number;
  readonly releaseReview: number;
  readonly discussion: number;
  readonly failedCheck: number;
  readonly unclassified: number;
}

export const EMPTY_NON_WORKER_BREAKDOWN: CostRetroNonWorkerBreakdown = {
  triage: 0,
  intakeCheck: 0,
  releaseReview: 0,
  discussion: 0,
  failedCheck: 0,
  unclassified: 0,
};

export const NON_WORKER_EVENT_KINDS_SQL = "'triage_completed','triage_failed','check_completed','check_failed','check_cancelled','discussion_completed','discussion_failed'";

export interface RoundTierPolicy {
  readonly runner?: string;
  readonly economyWorkerModel: string | null;
  readonly heavyWorkerModel: string | null;
  readonly workerModelByTrack: Readonly<Record<string, string>>;
  readonly modelRoutes?: Readonly<Partial<Record<string, { readonly runner: string; readonly model: string } | null>>>;
  readonly runnerProfiles?: Readonly<Partial<Record<string, {
    readonly economyWorkerModel: string | null;
    readonly heavyWorkerModel: string | null;
    readonly workerModelByTrack: Readonly<Record<string, string>>;
  }>>>;
}

export interface NonWorkerEventRow {
  readonly id: number;
  readonly work_order_id: string;
  readonly kind: string;
  readonly run_id: string | null;
  readonly cost_cny: number;
  readonly summary: string | null;
  readonly created_at: string;
}

export interface DiscussionCostRow {
  readonly id: number;
  readonly work_order_id: string;
  readonly cost_cny: number;
  readonly created_at: string;
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

function stripFirstProviderSegment(model: string): string | null {
  const slash = model.indexOf('/');
  return slash > 0 && slash < model.length - 1 ? model.slice(slash + 1) : null;
}

export function parseExecutionRunner(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { runner?: unknown };
    return typeof parsed.runner === 'string' && parsed.runner.trim() ? parsed.runner.trim() : null;
  } catch {
    return null;
  }
}

function collectPolicyModels(policy: RoundTierPolicy, runner: string | null) {
  const profile = (runner && policy.runnerProfiles?.[runner]) || policy;
  const effectiveRunner = runner ?? policy.runner ?? null;
  const add = (list: string[], value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) list.push(trimmed);
  };
  const economy: string[] = [];
  const heavy: string[] = [];
  const standard: string[] = [];
  add(economy, profile.economyWorkerModel);
  add(heavy, profile.heavyWorkerModel);
  for (const m of Object.values(profile.workerModelByTrack)) add(standard, m);
  if (effectiveRunner && policy.modelRoutes) {
    if (policy.modelRoutes.light?.runner === effectiveRunner) add(economy, policy.modelRoutes.light.model);
    if (policy.modelRoutes.heavy?.runner === effectiveRunner) add(heavy, policy.modelRoutes.heavy.model);
    if (policy.modelRoutes.bug?.runner === effectiveRunner) add(standard, policy.modelRoutes.bug.model);
    if (policy.modelRoutes.improve?.runner === effectiveRunner) add(standard, policy.modelRoutes.improve.model);
  }
  return { economy, heavy, standard, all: [...new Set([...economy, ...heavy, ...standard])] };
}

function resolveProviderlessPiPromptModel(input: {
  readonly promptModel: string;
  readonly runModel: string | null;
  readonly eventModel: string | null;
  readonly policyModels: readonly string[];
}): string | null {
  if (input.runModel && stripFirstProviderSegment(input.runModel) === input.promptModel) {
    return input.runModel;
  }
  if (input.eventModel && stripFirstProviderSegment(input.eventModel) === input.promptModel) {
    return input.eventModel;
  }
  const policyMatches = input.policyModels.filter(m => stripFirstProviderSegment(m) === input.promptModel);
  return policyMatches.length === 1 ? policyMatches[0]! : null;
}

export function resolveRoundModelAndTier(input: {
  readonly promptModel: string | null;
  readonly runModel: string | null;
  readonly eventModel: string | null;
  readonly runner: string | null;
  readonly woModel: string | null;
  readonly woTier: string | null;
  readonly policy: RoundTierPolicy;
}): { readonly model: string | null; readonly tier: string | null } {
  const promptModel = input.promptModel?.trim() || null;
  const runModel = input.runModel?.trim() || null;
  const eventModel = input.eventModel?.trim() || null;
  const rawModel = promptModel ?? runModel ?? eventModel;
  if (!rawModel) return { model: null, tier: null };

  const woModel = input.woModel?.trim() || null;
  const models = collectPolicyModels(input.policy, input.runner);
  const matchExactTier = (candidate: string): string | null => {
    if (woModel && candidate === woModel && input.woTier) return input.woTier;
    if (models.economy.includes(candidate)) return 'economy';
    if (models.heavy.includes(candidate)) return 'heavy';
    if (models.standard.includes(candidate)) return 'standard';
    return null;
  };

  const exactTier = matchExactTier(rawModel);
  if (exactTier) return { model: rawModel, tier: exactTier };

  if (input.runner === 'pi' && promptModel) {
    const resolved = resolveProviderlessPiPromptModel({
      promptModel,
      runModel,
      eventModel,
      policyModels: models.all,
    });
    if (resolved) return { model: resolved, tier: matchExactTier(resolved) ?? 'unknown' };
  }

  return { model: rawModel, tier: 'unknown' };
}

function isReleaseReviewCheck(event: Pick<NonWorkerEventRow, 'run_id' | 'summary'>): boolean {
  return Boolean(event.run_id) || (event.summary?.startsWith('live=') ?? false);
}

function isIncludedInTriageCostColumn(event: Pick<NonWorkerEventRow, 'kind' | 'run_id' | 'summary'>): boolean {
  if (event.kind === 'check_cancelled') return false;
  if (event.kind === 'check_failed') return isReleaseReviewCheck(event);
  return true;
}

export function classifyOrderNonWorkerCosts(input: {
  readonly events: readonly NonWorkerEventRow[];
  readonly discussions: readonly DiscussionCostRow[];
  readonly sinceIso: string;
  readonly untilIso: string;
  readonly createdInWindow: boolean;
  readonly updatedAt: string;
  readonly lifetimeTriageCostCny: number | null;
}): {
  readonly breakdown: CostRetroNonWorkerBreakdown;
  readonly orderTriageCny: number | null;
} {
  const matchedEventIds = new Set<number>();
  const unmatchedDiscussions: DiscussionCostRow[] = [];
  for (const d of input.discussions) {
    const dMs = Date.parse(d.created_at);
    const match = input.events.find(e => {
      if (e.kind !== 'discussion_completed' || matchedEventIds.has(e.id)) return false;
      if (Math.abs(e.cost_cny - d.cost_cny) > 1e-6) return false;
      if (e.created_at < d.created_at) return false;
      const eMs = Date.parse(e.created_at);
      return Number.isFinite(dMs) && Number.isFinite(eMs) ? eMs - dMs <= 7_200_000 : true;
    });
    if (match) matchedEventIds.add(match.id);
    else unmatchedDiscussions.push(d);
  }

  let triage = 0;
  let intakeCheck = 0;
  let releaseReview = 0;
  let discussion = 0;
  let failedCheck = 0;
  let billedIntoTriageCol = 0;
  let inWindowBilledCount = 0;
  let hasOutOfWindow = false;

  for (const e of input.events) {
    if (e.created_at < input.sinceIso || e.created_at > input.untilIso) {
      hasOutOfWindow = true;
      continue;
    }
    inWindowBilledCount += 1;
    if (e.kind === 'triage_completed' || e.kind === 'triage_failed') {
      triage += e.cost_cny;
      billedIntoTriageCol += e.cost_cny;
    } else if (e.kind === 'check_completed') {
      if (isReleaseReviewCheck(e)) releaseReview += e.cost_cny;
      else intakeCheck += e.cost_cny;
      billedIntoTriageCol += e.cost_cny;
    } else if (e.kind === 'check_failed' || e.kind === 'check_cancelled') {
      failedCheck += e.cost_cny;
      if (isIncludedInTriageCostColumn(e)) billedIntoTriageCol += e.cost_cny;
    } else if (e.kind === 'discussion_completed' || e.kind === 'discussion_failed') {
      discussion += e.cost_cny;
      billedIntoTriageCol += e.cost_cny;
    }
  }

  for (const d of unmatchedDiscussions) {
    if (d.created_at < input.sinceIso || d.created_at > input.untilIso) {
      hasOutOfWindow = true;
      continue;
    }
    inWindowBilledCount += 1;
    discussion += d.cost_cny;
    billedIntoTriageCol += d.cost_cny;
  }

  const whollyInWindow = input.createdInWindow && input.updatedAt <= input.untilIso && !hasOutOfWindow;
  const unclassified = whollyInWindow && typeof input.lifetimeTriageCostCny === 'number' && Number.isFinite(input.lifetimeTriageCostCny)
    ? Math.max(0, round4(input.lifetimeTriageCostCny - billedIntoTriageCol))
    : 0;
  const breakdown: CostRetroNonWorkerBreakdown = {
    triage: round4(triage),
    intakeCheck: round4(intakeCheck),
    releaseReview: round4(releaseReview),
    discussion: round4(discussion),
    failedCheck: round4(failedCheck),
    unclassified,
  };
  const hasTriageSpend = inWindowBilledCount > 0 || (whollyInWindow && input.lifetimeTriageCostCny !== null);
  const orderTriageCny = hasTriageSpend
    ? round4(
      breakdown.triage
      + breakdown.intakeCheck
      + breakdown.releaseReview
      + breakdown.discussion
      + breakdown.failedCheck
      + breakdown.unclassified,
    )
    : null;
  return { breakdown, orderTriageCny };
}

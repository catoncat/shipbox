import type { WorkOrderIssueCode, WorkOrderRecovery, WorkOrderRecoveryStop } from './client';
import { classifyDeployFailure } from './deploy-classifier';
import { deploymentToReconcile } from './deployment-receipt';
import { isRexHandoffRef } from './rex-live';
import type { DaemonStoreApi, DispatchPolicyConfig, WorkOrderRecord, WorkOrderRun } from './types';
import { errorIssueCode, workOrderIssue } from './work-order-eligibility';
import { isSplitParent, splitExecutionBlocker } from './work-order-split-schedule';
import { readWorkOrderCycleHistory } from './work-order-state';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_WAIT_MS = 120 * MINUTE;
const MAX_WORKING_RUNS = 6;
/** All orders together may spend this many times the per-order budget in 24 hours. */
export const DAILY_BUDGET_FACTOR = 5;

/**
 * The cause is outside Shipbox and the order. One order probes, the others wait for its result.
 * Waiting is not an attempt at the work, and no repair of Shipbox helps.
 */
export const WAITING_CAUSES: ReadonlySet<WorkOrderRecovery['cause']> = new Set(['quota', 'provider', 'interrupted', 'network', 'main_broken']);

type Policy = Pick<DispatchPolicyConfig, 'autoRecover' | 'recoverBudgetCny' | 'allowAutoShip' | 'deploymentCheckCommand'>;

export interface RecoveryStep extends WorkOrderRecovery {
  /** Publish again if the check command proves that the previous publish never took effect. */
  readonly republish?: boolean;
  /** Use the heavy model from the rebuild on. */
  readonly heavy?: boolean;
}

export const isAutomaticRun = (run: Pick<WorkOrderRun, 'trigger'>) => run.trigger === 'recover' || run.trigger === 'rebuild';
/** Null when the run ended without an error text, for example after a provider warning in the reply. */
const runCause = (run: WorkOrderRun) => run.error ? errorIssueCode(run.error) : null;

/** The same fault in another order, or in a later run, has the same key. */
export function faultKey(appId: string, step: Pick<RecoveryStep, 'cause'>, error: string | null) {
  const line = (error ?? '').trim().split('\n', 1)[0]!.toLowerCase()
    .replace(/\bwo_[\w-]+/g, '<order>').replace(/(?:\/[\w.@-]+){2,}/g, '<path>').replace(/\b[0-9a-f]{7,64}\b/g, '#').replace(/\d+/g, '#');
  return JSON.stringify([appId, step.cause, line.slice(0, 200)]);
}

export const sharedCause = (step: RecoveryStep) => WAITING_CAUSES.has(step.cause);

interface Facts {
  readonly cause: WorkOrderRecovery['cause'];
  /** Automatic runs in a row that ended with this same cause. */
  readonly tried: number;
  readonly rebuilt: boolean;
  /** The last run only shipped. No agent looked at the failure. */
  readonly shipOnly: boolean;
  /** Every check passed on the candidate that failed to ship. */
  readonly checked: boolean;
  readonly output: string;
  readonly probe: boolean;
  readonly publishStarted: boolean;
}

interface Step { action: WorkOrderRecovery['action']; waitMs: number; limit?: number; republish?: boolean }

function nextStep(f: Facts): Step | WorkOrderRecoveryStop {
  const again = f.checked ? 'ship' : 'resume';
  const redo = (): Step | WorkOrderRecoveryStop => f.shipOnly ? { action: 'resume', waitMs: 0 }
    : f.rebuilt ? 'attempts' : { action: 'rebuild', waitMs: MINUTE };
  const failure = classifyDeployFailure({ message: f.output });
  const refused = failure.kind === 'transient_env' && failure.recovery === 'none';
  switch (f.cause) {
    case 'split_plan':
    case 'new_note': return { action: f.cause === 'split_plan' ? 'split' : 'resume', waitMs: 0, limit: 3 };
    case 'quota': return { action: 'resume', waitMs: 15 * MINUTE };
    case 'main_broken': return { action: again, waitMs: 15 * MINUTE };
    case 'daemon_restarted': return { action: 'resume', waitMs: f.tried ? MINUTE : 0, limit: 8 };
    case 'interrupted': return { action: 'resume', waitMs: MINUTE, limit: 8 };
    // The wait grows to two hours, so 20 covers an outage of about a day.
    case 'provider': return { action: 'resume', waitMs: MINUTE, limit: 20 };
    case 'network': return refused ? 'environment' : { action: again, waitMs: MINUTE, limit: 20 };
    case 'review_incomplete': return { action: 'resume', waitMs: 5 * MINUTE, limit: 3 };
    case 'reverted': return 'reverted';
    case 'deploy_unknown':
      if (!f.probe) return f.publishStarted ? 'unverifiable' : { action: 'ship', waitMs: MINUTE, limit: 2 };
      // Two checks first: the interrupted command may still be running.
      return { action: 'ship', waitMs: MINUTE, limit: 4, republish: f.tried > 1 };
    case 'merge_conflict':
    case 'review_blocked': return redo();
    case 'deploy_failed':
      if (refused) return 'environment';
      if (failure.recovery === 'retry_environment' || failure.recovery === 'wait_for_lock') return { action: again, waitMs: MINUTE, limit: 8 };
      if (failure.recovery !== 'none') return redo();
      // Unknown output: publish once more, then let an agent read it. Repeating a publish that fails can hurt production.
      return f.checked && !f.tried ? { action: 'ship', waitMs: MINUTE } : redo();
    default:
      if (refused) return 'environment';
      if (f.rebuilt) return 'attempts';
      return f.tried < 2 ? { action: 'resume', waitMs: MINUTE } : redo();
  }
}

/** What stopped the order, or null when it is waiting for a person or for nothing. */
function recoveryCause(store: DaemonStoreApi, wo: WorkOrderRecord, last: WorkOrderRun, unknownPublish: boolean): WorkOrderRecovery['cause'] | null {
  if (wo.status === 'needs_human' && last.status === 'open' && wo.splitPlan && !wo.splitPlan.appliedKey) return 'split_plan';
  if (unknownPublish) return last.error && errorIssueCode(last.error) === 'reverted' ? 'reverted' : 'deploy_unknown';
  if (store.operatorNotes.pending(wo.id).some(note => note.createdAt <= last.endedAt!)) return 'new_note';
  const code: WorkOrderIssueCode | undefined = workOrderIssue(wo)?.code;
  return !code || code === 'takeover_closed' ? null : code;
}

/**
 * The next automatic step for a stopped order. Reads recorded facts only, so the scheduler and every console agree.
 * Null means that automatic recovery does not apply. See docs/auto-recovery.md for the rules and their reasons.
 */
export function planRecovery(store: DaemonStoreApi, wo: WorkOrderRecord, policy: Policy, now = Date.now()): RecoveryStep | null {
  if (!policy.autoRecover || wo.activeRunId || wo.manualControl || isRexHandoffRef(wo.sessionRef) || wo.kind === 'requirement') return null;
  if (wo.status !== 'needs_human' && !(wo.status === 'ready_review' && policy.allowAutoShip)) return null;
  const runs = store.runs.list(wo.id);
  const last = runs.at(-1);
  if (!last?.endedAt || last.status === 'cancelled' || last.ownerKind === 'rex' || last.trigger === 'research') return null;
  if (isSplitParent(store, wo) || splitExecutionBlocker(store, wo)) return null;

  const cycle = readWorkOrderCycleHistory(store, wo.id);
  const pending = deploymentToReconcile(cycle.currentCycleDeliveries);
  const delivery = store.deliveries.latest(last);
  const cause = recoveryCause(store, wo, last, Boolean(pending));
  if (!cause) return null;
  if (cause === 'deploy_unknown' && !policy.allowAutoShip) return null;

  const chain = runs.slice(runs.findLastIndex(run => !isAutomaticRun(run)) + 1);
  const other = chain.findLastIndex(run => run !== last && (runCause(run) ?? cause) !== cause);
  const tried = chain.length - 1 - other;
  const rebuilt = chain.some(run => run.trigger === 'rebuild');
  const step = nextStep({
    cause, tried, rebuilt, shipOnly: last.ownerKind === 'manual',
    checked: Boolean(delivery?.candidateSha) && store.listWorkOrderEvents(wo.id).some(e => e.runId === last.runId && e.kind === 'ship_failed'),
    // A failure message quotes the whole command. Only its output says what went wrong.
    output: delivery?.receipt?.includes('exitCode=') ? delivery.receipt : wo.workerError ?? '',
    probe: Boolean(pending && policy.deploymentCheckCommand?.trim()),
    publishStarted: Boolean(pending || delivery?.deployCommand),
  });
  const common = { cause, attempt: chain.length };
  const stop = (reason: WorkOrderRecoveryStop): RecoveryStep => ({ ...common, state: 'stopped', action: null, nextAt: null, reason });
  const spent = chain.reduce((sum, run) => sum + Math.max(0, run.costCny ?? 0), 0);
  // Checked first: an order that used up its money gets no repair and no extra run either.
  if (spent >= policy.recoverBudgetCny && !(typeof step === 'object' && step.action === 'ship')) return stop('budget');
  if (typeof step === 'string') return stop(step);
  if (tried >= (step.limit ?? Infinity)) return stop('attempts');
  if (chain.filter(run => !WAITING_CAUSES.has(runCause(run) ?? 'failed')).length >= MAX_WORKING_RUNS) return stop('attempts');
  const endedAt = Date.parse(last.endedAt);
  if (now - endedAt > (WAITING_CAUSES.has(cause) ? 10 : 3) * DAY) return stop('stale');
  return {
    ...common, action: step.action, state: cause === 'main_broken' ? 'waiting_main' : 'scheduled',
    nextAt: new Date(endedAt + Math.min(MAX_WAIT_MS, step.waitMs * 2 ** tried)).toISOString(),
    ...(step.republish ? { republish: true } : {}),
    ...(rebuilt || step.action === 'rebuild' ? { heavy: true } : {}),
  };
}

export function recoveryView(step: RecoveryStep | null): WorkOrderRecovery | null {
  if (!step) return null;
  const { republish: _republish, heavy: _heavy, ...view } = step;
  return view;
}

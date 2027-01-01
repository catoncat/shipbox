import type { WorkOrderIssueCode, WorkOrderRecovery, WorkOrderRecoveryStop } from './client';
import { classifyDeployFailure } from './deploy-classifier';
import { deploymentIssue, deploymentToReconcile } from './deployment-receipt';
import { pendingRelease } from './order-review';
import { isHandoffRef } from './handoff-window';
import { CUSTOMER_ADOPT } from './package-manager';
import { installOutlook } from './install-failure';
import type { DaemonStoreApi, DispatchPolicyConfig, WorkOrderRecord, WorkOrderRun, WorkerTier } from './types';
import { errorIssueCode, workOrderIssue } from './work-order-eligibility';
import { isSplitParent, splitExecutionBlocker } from './work-order-split-schedule';
import { deliveryScope } from './delivery-scope';
import { isLinkedSecondary, readWorkOrderCycleHistory } from './work-order-state';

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
export const WAITING_CAUSES: ReadonlySet<WorkOrderRecovery['cause']> = new Set(['quota', 'provider', 'interrupted', 'network', 'main_broken', 'install_failed', 'deploy_busy']);

/** The runner's service or account is the cause, whichever app the order belongs to. */
export const RUNNER_CAUSES: ReadonlySet<WorkOrderRecovery['cause']> = new Set(['quota', 'provider', 'interrupted']);

/** A run meets these within minutes. Any other cause, such as a failed check, can still show at the very end of a run. */
export const EARLY_CAUSES: ReadonlySet<WorkOrderRecovery['cause']> = new Set([...RUNNER_CAUSES, 'network']);

type Policy = Pick<DispatchPolicyConfig, 'autoRecover' | 'recoverBudgetCny' | 'allowAutoShip' | 'deploymentCheckCommand'> & { shipCommand?: string | null };

export interface RecoveryStep extends WorkOrderRecovery {
  /** Publish again if the check command proves that the previous publish never took effect. */
  readonly republish?: boolean;
  /** Escalated worker tier for this recovery step (economy -> standard -> heavy). */
  readonly workerTier?: WorkerTier;
}

const NON_CAPABILITY_CAUSES: ReadonlySet<WorkOrderRecovery['cause']> = new Set([
  ...WAITING_CAUSES, 'daemon_restarted', 'deploy_unknown', 'split_plan', 'new_note', 'review_incomplete',
]);

function escalatedTier(
  wo: Pick<WorkOrderRecord, 'workerTier'>,
  cause: WorkOrderRecovery['cause'],
  action: WorkOrderRecovery['action'],
  rebuilt: boolean,
  heavyBudgetExceeded = false,
): WorkerTier | undefined {
  if (action === 'ship' || action === 'split' || !action) return undefined;
  if (wo.workerTier === 'economy') return NON_CAPABILITY_CAUSES.has(cause) ? undefined : 'standard';
  if (cause === 'merge_conflict' || heavyBudgetExceeded) return undefined;
  return rebuilt || action === 'rebuild' ? 'heavy' : undefined;
}

export const isAutomaticRun = (run: Pick<WorkOrderRun, 'trigger'>) => run.trigger === 'recover' || run.trigger === 'rebuild';
/** Null when the run ended without an error text, for example after a provider warning in the reply. */
const runCause = (run: WorkOrderRun) => run.error ? errorIssueCode(run.error) : null;

const withoutIds = (text: string) => text.toLowerCase()
  .replace(/\bwo_[\w-]+/g, '<order>').replace(/(?:\/[\w.@-]+){2,}/g, '<path>').replace(/\b[0-9a-f]{7,64}\b/g, '#').replace(/\d+/g, '#');

/** Self-heal repairs a fault once a week. Only the first line counts, so that similar failures share one paid attempt. */
export function faultKey(appId: string, step: Pick<RecoveryStep, 'cause'>, error: string | null) {
  return JSON.stringify([appId, step.cause, withoutIds((error ?? '').trim().split('\n', 1)[0]!).slice(0, 200)]);
}

/**
 * Orders with the same key stopped for the same reason. The whole error counts, because every failed check starts with
 * the same line. An order whose own change is the reason, such as a conflict, never shares a key.
 */
export function stopKey(wo: WorkOrderRecord, cause: WorkOrderRecovery['cause'], runner: string) {
  if (RUNNER_CAUSES.has(cause)) return `runner:${wo.workerRunner ?? runner}`;
  switch (cause) {
    case 'network':
    case 'main_broken':
    case 'install_failed':
    case 'daemon_restarted':
    case 'deploy_busy':
    case 'deploy_unknown': return `${wo.appId}:${cause}`;
    case 'failed':
    case 'deploy_failed':
    case 'review_incomplete':
      return JSON.stringify([wo.appId, cause, withoutIds(wo.workerError ?? '').split('\n').map(line => line.trim()).filter(Boolean)]);
    default: return `order:${wo.id}`;
  }
}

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
    case 'install_failed': {
      const outlook = installOutlook(f.output);
      // During an outage a retry only repeats the installation. Otherwise a worker reads the error, and a second one would know no more.
      return outlook === 'refused' ? 'environment' : { action: 'resume', waitMs: MINUTE, limit: outlook === 'outage' ? 20 : 1 };
    }
    case 'review_incomplete': return { action: 'resume', waitMs: 5 * MINUTE, limit: 3 };
    case 'reverted': return 'reverted';
    case 'deploy_busy': return f.probe ? { action: 'ship', waitMs: MINUTE, limit: 4 } : 'unverifiable';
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
  const code: WorkOrderIssueCode | undefined = workOrderIssue(wo)?.code;
  // A run that failed before it read an older note failed for its own reason, and the next run takes the note along.
  // Counting the note as the cause would skip the wait and repeat the run every few seconds. A run that only ships reads no notes.
  const unread = store.operatorNotes.pending(wo.id).some(note => (!note.sourceThreadId || !isLinkedSecondary(wo, note.sourceThreadId))
    && note.createdAt <= last.endedAt!
    && (!last.error || last.ownerKind === 'manual' || note.createdAt > last.startedAt));
  if (unread && !(code && WAITING_CAUSES.has(code))) return 'new_note';
  if (/交付期间收到新补充/.test(wo.workerError ?? '')) return null;
  return !code || code === 'takeover_closed' ? null : code;
}

/** An order that the pipeline left standing. Orders that wait for a person's decision have none. */
export interface Stop {
  readonly last: WorkOrderRun;
  readonly chain: readonly WorkOrderRun[];
  readonly workingRuns: number;
  /** Total cost of the triggering run plus any automatic recovery runs in this cycle. */
  readonly cycleSpent: number;
  readonly facts: Facts;
}

/** Reads recorded facts only. The answer does not depend on whether automatic recovery is on. */
export function readStop(store: DaemonStoreApi, wo: WorkOrderRecord, policy: Policy): Stop | null {
  if (wo.activeRunId || wo.manualControl || isHandoffRef(wo.sessionRef) || wo.kind === 'requirement') return null;
  if (wo.status !== 'needs_human' && !(wo.status === 'ready_review' && policy.allowAutoShip)) return null;
  if (deliveryScope(store, wo.id) !== 'ship') return null;
  const runs = store.runs.list(wo.id);
  const last = runs.at(-1);
  if (!last?.endedAt || last.status === 'cancelled' || last.ownerKind === 'rex' || last.trigger === 'research') return null;
  if (isSplitParent(store, wo) || splitExecutionBlocker(store, wo)) return null;

  const cycle = readWorkOrderCycleHistory(store, wo.id);
  const pending = deploymentToReconcile(cycle.currentCycleDeliveries);
  if (pending && (wo.nextStep || wo.outboundDraft || store.operatorNotes.pending(wo.id).length || pendingRelease(store, wo))) return null;
  // Enabling a customer must never dispatch an existing manual review. Product SHA alone
  // cannot authorize a second adoption. Only check an interrupted automatic receipt.
  if (policy.shipCommand === CUSTOMER_ADOPT && (wo.status === 'ready_review' || pending)) {
    if (!pending?.receipt.customer || !pending.receipt.automatic || !policy.allowAutoShip) return null;
  }
  const delivery = store.deliveries.latest(last);
  const releaseCauses = new Map(cycle.currentCycleDeliveries.map(d => [d.runId, deploymentIssue(d)]));
  const recordedCause = (run: WorkOrderRun, detected: WorkOrderRecovery['cause'] | null = runCause(run)) => {
    const release = releaseCauses.get(run.runId);
    if (release === 'deploy_busy' || release === 'deploy_unknown' && detected !== 'reverted') return release;
    return detected === 'failed' && release ? release : detected;
  };
  const cause = pending && deploymentIssue(pending.delivery, pending.receipt) === 'deploy_busy'
    ? 'deploy_busy' : recordedCause(last, recoveryCause(store, wo, last, Boolean(pending)));
  if (!cause) return null;
  if ((cause === 'deploy_unknown' || cause === 'deploy_busy' || cause === 'deploy_failed') && !policy.allowAutoShip) return null;

  const chainStart = runs.findLastIndex(run => !isAutomaticRun(run));
  const chain = runs.slice(chainStart + 1);
  const cycleRuns = chainStart >= 0 ? runs.slice(chainStart) : runs;
  const cycleSpent = cycleRuns.reduce((sum, run) => sum + Math.max(0, run.costCny ?? 0), 0);
  const other = chain.findLastIndex(run => run !== last && (recordedCause(run) ?? cause) !== cause);
  return {
    last, chain, cycleSpent, workingRuns: chain.filter(run => !WAITING_CAUSES.has(recordedCause(run) ?? 'failed')).length,
    facts: {
      cause, tried: chain.length - 1 - other, rebuilt: chain.some(run => run.trigger === 'rebuild'),
      shipOnly: last.ownerKind === 'manual',
      checked: Boolean(delivery?.candidateSha) && store.listWorkOrderEvents(wo.id).some(e => e.runId === last.runId && e.kind === 'ship_failed'),
      // A failure message quotes the whole command. Only its output says what went wrong.
      output: delivery?.receipt?.includes('exitCode=') ? delivery.receipt : wo.workerError ?? '',
      probe: Boolean(pending && policy.deploymentCheckCommand?.trim()),
      publishStarted: Boolean(pending || delivery?.deployCommand),
    },
  };
}

/**
 * The step after a person asked to resume, for an order without an automatic step of its own.
 * It continues the existing work, never resets a branch, and publishes only where automatic delivery is allowed.
 * A string means that this order needs its own decision.
 */
export function resumeStep({ facts }: Stop, allowShip: boolean): RecoveryStep | 'unverifiable' | 'reverted' {
  const step = nextStep({ ...facts, tried: 0, rebuilt: false });
  if (step === 'unverifiable' || step === 'reverted') return step;
  const ship = typeof step === 'object' ? step.action === 'ship' : facts.checked;
  const action = ship && allowShip ? 'ship' : 'resume';
  return { state: 'scheduled', cause: facts.cause, action, attempt: 0, nextAt: null, ...(facts.rebuilt ? { workerTier: 'heavy' } : {}) };
}

/**
 * The next automatic step for a stopped order. Reads recorded facts only, so the scheduler and every console agree.
 * Null means that automatic recovery does not apply. See docs/auto-recovery.md for the rules and their reasons.
 */
export function planRecovery(
  store: DaemonStoreApi, wo: WorkOrderRecord, policy: Policy, now = Date.now(), known?: Stop,
): RecoveryStep | null {
  if (!policy.autoRecover) return null;
  const stopped = known ?? readStop(store, wo, policy);
  if (!stopped) return null;
  const { last, chain, cycleSpent, facts } = stopped;
  const { cause, tried, rebuilt } = facts;
  const step = nextStep(facts);
  const common = { cause, attempt: chain.length };
  const stop = (reason: WorkOrderRecoveryStop): RecoveryStep => ({ ...common, state: 'stopped', action: null, nextAt: null, reason });
  const spent = chain.reduce((sum, run) => sum + Math.max(0, run.costCny ?? 0), 0);
  // Checked first: an order that used up its money gets no repair and no extra run either.
  if (spent >= policy.recoverBudgetCny && !(typeof step === 'object' && step.action === 'ship')) return stop('budget');
  if (typeof step === 'string') return stop(step);
  if (tried >= (step.limit ?? Infinity)) return stop('attempts');
  if (stopped.workingRuns >= MAX_WORKING_RUNS) return stop('attempts');
  const endedAt = Date.parse(last.endedAt!);
  if (now - endedAt > (WAITING_CAUSES.has(cause) ? 10 : 3) * DAY) return stop('stale');
  const workerTier = escalatedTier(wo, cause, step.action, rebuilt, cycleSpent >= policy.recoverBudgetCny);
  return {
    ...common, action: step.action, state: cause === 'main_broken' ? 'waiting_main' : 'scheduled',
    nextAt: new Date(endedAt + Math.min(MAX_WAIT_MS, step.waitMs * 2 ** tried)).toISOString(),
    ...(step.republish ? { republish: true } : {}),
    ...(workerTier ? { workerTier } : {}),
  };
}

/** What a person should see of a step that the daily limit holds back. The scheduler keeps the step itself. */
export const heldByDailyLimit = <T extends WorkOrderRecovery>(step: T): T => ({ ...step, state: 'stopped', action: null, nextAt: null, reason: 'daily' });

export function recoveryView(step: RecoveryStep | null): WorkOrderRecovery | null {
  if (!step) return null;
  const { republish: _republish, workerTier: _workerTier, ...view } = step;
  return view;
}

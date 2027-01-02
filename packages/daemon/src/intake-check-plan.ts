import type { WorkOrderRecovery } from './client';
import { isHandoffRef } from './handoff-window';
import { WAITING_CAUSES } from './recovery-plan';
import type { DaemonStoreApi, ResolvedDaemonPolicy, WorkOrderEventRecord, WorkOrderRecord } from './types';
import { errorIssueCode } from './work-order-eligibility';
import { isSplitParent } from './work-order-split-schedule';
import { readWorkOrderCycleHistory, isSecondaryReopened, resolvePrimaryThreadId, sameExecution } from './work-order-state';

const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
const MAX_WAIT_MS = 120 * MINUTE;
/** The existing triage retry and follow-up check give up after ten minutes. */
const INTAKE_TURN_MS = 15 * MINUTE;
const MAX_ATTEMPTS = 3;
/** An input that waited longer than this before its first check stays with a person. */
export const MAX_AGE_MS = 3 * DAY;
/** As in automatic recovery, a long outage ends with a person. */
const MAX_OUTAGE_MS = 10 * DAY;
export const DAILY_CHECKS = 20;
export const DAILY_ERROR_CHECKS = 10;
/** Checks stop at this share of the daily limit for automatic work. Recovery of started work keeps the rest. */
export const CHECK_BUDGET_SHARE = 0.5;
export const ERROR_ORDER_PREFIX = 'wo_err_';
export const STALE_CHECK_REASON = '核查期间工单或对话有更新，结论作废';
const LEGACY_STALE_CHECK_RE = /^核查期间(?:工单或对话|目标工单)有更新，结论作废/;

/** These say nothing about the input. Every check on the same runner waits, and nothing is counted. */
export const isOutage = (error: string) => WAITING_CAUSES.has(errorIssueCode(error));
export const isStaleCheckCancel = (event: Pick<WorkOrderEventRecord, 'kind' | 'error'>) =>
  event.kind === 'check_cancelled'
  || (event.kind === 'check_failed' && LEGACY_STALE_CHECK_RE.test(event.error ?? ''));

export interface CheckOrderSnapshot {
  readonly order: WorkOrderRecord;
  readonly lastNoteId: number;
  readonly lastMessageId: string | undefined;
}

function latestNoteId(store: DaemonStoreApi, workOrderId: string): number {
  const { operatorNotes } = store;
  return Math.max(operatorNotes.list(workOrderId).at(-1)?.id ?? 0, operatorNotes.pending(workOrderId).at(-1)?.id ?? 0);
}

function latestMessageId(store: DaemonStoreApi, order: WorkOrderRecord): string | undefined {
  const threadId = resolvePrimaryThreadId(order);
  return threadId ? store.lastThreadMessageId(order.id, threadId) : undefined;
}

export function captureCheckOrderSnapshot(store: DaemonStoreApi, order: WorkOrderRecord): CheckOrderSnapshot {
  return { order, lastNoteId: latestNoteId(store, order.id), lastMessageId: latestMessageId(store, order) };
}

export function hasOrderChangedSinceCheck(
  store: DaemonStoreApi, snapshot: CheckOrderSnapshot, latest: WorkOrderRecord | null,
): boolean {
  const { order } = snapshot;
  if (!sameExecution(order, latest) || latest.updatedAt !== order.updatedAt) return true;
  if (latest.manualControl !== order.manualControl || latest.kind !== order.kind || latest.title !== order.title
    || latest.triageRoute !== order.triageRoute || latest.triageReason !== order.triageReason
    || latest.triageSummary !== order.triageSummary || latest.acceptance !== order.acceptance
    || latest.nextStep?.kind !== order.nextStep?.kind || latest.nextStep?.since !== order.nextStep?.since
    || latest.nextStep?.claimedAt !== order.nextStep?.claimedAt) return true;
  return latestMessageId(store, order) !== snapshot.lastMessageId || latestNoteId(store, order.id) !== snapshot.lastNoteId;
}

export const checksEnabled = ({ mode, triage }: Pick<ResolvedDaemonPolicy, 'mode' | 'triage'>) =>
  mode === 'acp-triage' && triage.enabled && triage.autoCheck;
export const mayStart = ({ triage }: Pick<ResolvedDaemonPolicy, 'triage'>, wo: Pick<WorkOrderRecord, 'track'>) =>
  wo.track === 'A' ? triage.autoRunBugfix : wo.track === 'B' && triage.autonomousDefault;

/** Doubles with each failure in a row. */
export const waitAfter = (error: string, failures: number) =>
  Math.min(MAX_WAIT_MS, (errorIssueCode(error) === 'quota' ? 15 : 1) * MINUTE * 2 ** Math.max(0, failures - 1));

export const isCheckEvent = (event: WorkOrderEventRecord) => event.kind.startsWith('check_');

/** A worker had this order since it was last opened. From then on automatic recovery decides. */
function workerRan(store: DaemonStoreApi, wo: WorkOrderRecord) {
  const runs = store.runs.list(wo.id);
  if (!runs.length) return false;
  const { lastReopenedAt } = readWorkOrderCycleHistory(store, wo.id);
  return runs.some(run => !lastReopenedAt || run.startedAt >= lastReopenedAt);
}

/**
 * The next automatic step for an order that waits for a person before any worker ran.
 * Reads recorded facts only, so the scheduler and every console agree. See docs/auto-check.md.
 */
export function planCheck(
  store: DaemonStoreApi, wo: WorkOrderRecord, policy: ResolvedDaemonPolicy, now = Date.now(),
): WorkOrderRecovery | null {
  if (!checksEnabled(policy) || wo.status !== 'needs_human' || wo.kind === 'requirement' || wo.activeRunId || wo.manualControl
    || wo.parentId || wo.splitPlan || isHandoffRef(wo.sessionRef) || isSplitParent(store, wo) || workerRan(store, wo)
    || isSecondaryReopened(wo)) return null;
  const changedAt = Date.parse(wo.updatedAt);
  // A new message, an edit or a reopening makes earlier checks obsolete.
  const history = store.listWorkOrderEvents(wo.id);
  const checks = history.slice(history.findLastIndex(event => event.kind === 'reopened') + 1)
    .filter(event => isCheckEvent(event) && Date.parse(event.createdAt) >= changedAt);
  const last = checks.at(-1);
  if (last?.kind === 'check_completed') {
    if (wo.triageRoute !== 'auto_acp' || !mayStart(policy, wo)) return null;
    const step = { cause: 'confirmed', attempt: 0 } as const;
    return now - changedAt > MAX_AGE_MS ? { ...step, state: 'stopped', action: null, nextAt: null, reason: 'stale' }
      : { ...step, state: 'scheduled', action: 'start', nextAt: last.createdAt };
  }
  const relevant: WorkOrderEventRecord[] = [];
  for (const event of checks) {
    if (isStaleCheckCancel(event)) {
      if (relevant.at(-1)?.kind === 'check_started') relevant.pop();
      continue;
    }
    relevant.push(event);
  }
  const lastRelevant = relevant.at(-1);
  const failed = relevant.filter(event => event.kind === 'check_failed');
  // A check that never ended still counts. It may be what stopped the daemon.
  const attempt = Math.max(0, relevant.filter(event => event.kind === 'check_started').length
    - failed.filter(event => isOutage(event.error ?? '') || errorIssueCode(event.error ?? '') === 'daemon_restarted').length);
  const cause = failed.length ? errorIssueCode(failed.at(-1)!.error ?? '') : 'unchecked';
  const stop = (reason: 'attempts' | 'stale'): WorkOrderRecovery =>
    ({ state: 'stopped', cause, action: null, attempt, nextAt: null, reason });
  if (attempt >= MAX_ATTEMPTS) return stop('attempts');
  if (now - changedAt > (lastRelevant ? MAX_OUTAGE_MS : MAX_AGE_MS)) return stop('stale');
  const step = wo.nextStep;
  const at = lastRelevant ? Date.parse(lastRelevant.createdAt) + waitAfter(lastRelevant.error ?? '', failed.length)
    : step && step.kind !== 'review' && step.kind !== 'owner' ? Date.parse(step.since) + INTAKE_TURN_MS : changedAt;
  return { state: 'scheduled', cause, action: 'check', attempt, nextAt: new Date(at).toISOString() };
}

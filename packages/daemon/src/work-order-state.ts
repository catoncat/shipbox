import { randomUUID } from 'node:crypto';
import { isClosedFeedbackStatus, isUnconfirmedObservation, type FeedbackKind } from '@shipbox/core';
import { errMsg } from './env';
import type { InboxAdminClient } from './inbox-client';
import type { CloudFeedbackSummaryLite } from './http-api';
import type {
  DaemonLogger, DaemonStoreApi,
  ResolutionKind,
  WorkOrderDelivery, WorkOrderEventRecord,
  WorkOrderRecord,
  WorkOrderStatus,
} from './types';
import { canUpgradeResolution, isTerminalWorkOrderStatus, transitionWorkOrder } from './work-order-transitions';

export { isTerminalWorkOrderStatus, TERMINAL_WORK_ORDER_STATUSES } from './work-order-transitions';

export function collectWorkOrderThreadIds(
  wo: Pick<WorkOrderRecord, 'primaryThreadId' | 'threadIds'>,
): string[] {
  const threads = [wo.primaryThreadId, ...wo.threadIds].map(id => id?.trim() ?? '');
  return [...new Set(threads.filter(Boolean))];
}

export function resolvePrimaryThreadId(
  wo: Pick<WorkOrderRecord, 'primaryThreadId' | 'threadIds'>,
): string | null {
  return collectWorkOrderThreadIds(wo)[0] ?? null;
}

export const isLinkedSecondary = (
  wo: Pick<WorkOrderRecord, 'primaryThreadId' | 'threadIds'>, threadId: string,
): boolean => collectWorkOrderThreadIds(wo).length > 1 && resolvePrimaryThreadId(wo) !== threadId;

export const SECONDARY_REPLY_MARK = '[关联反馈 ';
export const SECONDARY_REOPEN_MARK = '[关联反馈]';
export const isSecondaryReopened = (wo: Pick<WorkOrderRecord, 'triageReason'>): boolean =>
  /^\[关联反馈(?: |\])/.test(wo.triageReason ?? '');

/**
 * Only pre-completion feedback work orders can safely accept newly merged threads.
 * `verifying` and `ready_review` have already finished coding (or are mid-deploy),
 * so silently attaching a new feedback there either drops it or races with ship closure.
 */
export const MERGEABLE_WORK_ORDER_STATUSES: ReadonlySet<WorkOrderStatus> = new Set<WorkOrderStatus>([
  'queued',
  'in_progress',
  'needs_human',
  'needs_info',
]);

export const isMergeableWorkOrder = (
  wo: Pick<WorkOrderRecord, 'status' | 'kind' | 'manualControl'> & { readonly parentId?: string | null },
): boolean => !wo.manualControl && !wo.parentId && wo.kind !== 'requirement' && MERGEABLE_WORK_ORDER_STATUSES.has(wo.status);

/** Placeholder created on intake so a new order is visible in the console before triage finishes. */
export function isPendingInitialIntake(wo: WorkOrderRecord): boolean {
  if (wo.activeRunId || wo.manualControl || wo.executionEpoch !== 0 || wo.triageRoute || wo.triageReason) return false;
  return wo.status === 'triaging' || (wo.kind === 'requirement' && wo.status === 'collected');
}

export function canCloudStatusOverwriteLocal(
  current: WorkOrderStatus,
  target: WorkOrderStatus,
  kind: FeedbackKind = 'feedback',
): boolean {
  if (isTerminalWorkOrderStatus(current)) return false;
  if (isTerminalWorkOrderStatus(target)) return true;
  if (kind === 'requirement' && current === 'collected' && target === 'needs_info') return false;
  // A run sets this itself. Its echo can arrive after the run already stopped with a question.
  if (target === 'in_progress') return false;
  if (target === 'needs_info' && current === 'verifying') return false;
  return true;
}

// A cloud read covers only the execution and reports that were present at its start.
export function sameExecution(before: WorkOrderRecord, after: WorkOrderRecord | null): after is WorkOrderRecord {
  return !!after && before.executionEpoch === after.executionEpoch && before.activeRunId === after.activeRunId
    && before.status === after.status && before.sessionRef === after.sessionRef
    && before.primaryThreadId === after.primaryThreadId && before.threadIds.length === after.threadIds.length
    && before.threadIds.every((id, i) => id === after.threadIds[i]);
}

export function clusterResolution(statuses: readonly unknown[]): 'shipped' | 'dropped' | null {
  if (!statuses.length || !statuses.every(isClosedFeedbackStatus)) return null;
  return statuses.includes('resolved') ? 'shipped' : 'dropped';
}

export async function resolveCloudClosure(
  store: DaemonStoreApi, wo: WorkOrderRecord, inbox: Pick<InboxAdminClient, 'getFeedback'> | null,
  event?: { threadId: string; status: unknown },
): Promise<'shipped' | 'dropped' | null> {
  const states: { status?: string; updatedAt?: string }[] = [];
  for (const id of collectWorkOrderThreadIds(wo)) {
    const state = id === event?.threadId ? { status: String(event.status) } : await inbox?.getFeedback(id).catch(() => null);
    if (!isClosedFeedbackStatus(state?.status)) return null;
    states.push(state!);
  }
  return isUndoneClosure(store, wo.id, states) ? null : clusterResolution(states.map(state => state.status));
}

/**
 * Whether the inbox still shows the closure that a reopening undid. It hears about a reopening only when the worker
 * starts, which can take minutes while other orders run. A closure from after the reopening counts.
 */
export function isUndoneClosure(store: DaemonStoreApi, workOrderId: string, states: readonly { readonly updatedAt?: string }[]): boolean {
  const { lastReopenedAt } = readWorkOrderCycleHistory(store, workOrderId);
  return lastReopenedAt !== null && states.every(state => Date.parse(state.updatedAt ?? '') <= Date.parse(lastReopenedAt));
}

export async function resolveCloudClosureCommit(
  threads: readonly string[], inbox: Pick<InboxAdminClient, 'getFeedback'> | null,
  primaryCommit?: string | null,
): Promise<string | null> {
  if (primaryCommit?.trim()) return primaryCommit.trim();
  if (!inbox) return null;
  for (const id of threads) {
    const fb = await inbox.getFeedback(id).catch(() => null);
    if (fb?.resolvedCommit?.trim()) return fb.resolvedCommit.trim();
  }
  return null;
}

export function importCloudFeedback(store: DaemonStoreApi, fb: CloudFeedbackSummaryLite): WorkOrderRecord {
  const requirement = fb.kind === 'requirement';
  return transitionWorkOrder(store, {
    id: `wo_${fb.id}`, appId: fb.appId, title: fb.title || fb.messagePreview || fb.id,
    kind: requirement ? 'requirement' : 'feedback', track: requirement ? 'C' : 'B',
    status: requirement ? 'collected' : fb.status === 'needs_info' ? 'needs_info' : 'needs_human',
    primaryThreadId: fb.id, threadIds: [fb.id], createdAt: fb.createdAt, updatedAt: fb.updatedAt,
  });
}

export async function syncUntrackedFeedback(
  store: DaemonStoreApi, feedbacks: Iterable<CloudFeedbackSummaryLite>,
  triage?: (fb: CloudFeedbackSummaryLite) => Promise<unknown> | undefined, logger?: DaemonLogger,
) {
  let imported = 0, triaged = 0, skipped = 0;
  for (const fb of feedbacks) {
    if (isClosedFeedbackStatus(fb.status) || isUnconfirmedObservation(fb) || store.findWorkOrderForThread(fb.appId, fb.id)) {
      skipped++;
      continue;
    }
    imported++;
    try {
      const task = triage?.(fb);
      if (task) {
        await task;
        triaged++;
        continue;
      }
    } catch (err) {
      logger?.warn('Auto-triage failed during cloud sync', { threadId: fb.id, error: errMsg(err) });
      if (store.findWorkOrderForThread(fb.appId, fb.id)) continue;
    }
    importCloudFeedback(store, fb);
  }
  return { imported, triaged, skipped };
}

// Status echoes must never replace an existing delivery receipt or start another run.
export function applyReportedStatus(
  store: DaemonStoreApi, wo: WorkOrderRecord, status: WorkOrderStatus, source: 'manual_closed' | 'cloud_resolved',
  resolutionNote?: string | null,
  opts?: { readonly resolutionKind?: ResolutionKind; readonly commitSha?: string | null; readonly verifyClosure?: boolean },
): WorkOrderRecord {
  const nextKind = status === 'shipped' ? (opts?.resolutionKind ?? source) : undefined;
  const upgrading = Boolean(opts?.verifyClosure && wo.status === 'shipped' && status === 'shipped'
    && canUpgradeResolution(wo.resolutionKind, nextKind));
  if (wo.status === status && !upgrading) return wo;
  const closed = isTerminalWorkOrderStatus(wo.status);
  return transitionWorkOrder(store, {
    id: wo.id, appId: wo.appId, title: wo.title, track: wo.track, status,
    ...(status === 'shipped' ? {
      resolutionKind: nextKind,
      workerError: null,
      ...(opts?.commitSha ? { summaryCommitSha: opts.commitSha } : {}),
    } : {}),
    ...(upgrading ? { updatedAt: wo.updatedAt } : {}),
  }, {
    expectedEpoch: wo.executionEpoch, resolutionNote,
    reopen: closed && !isTerminalWorkOrderStatus(status),
    correctClosure: closed && isTerminalWorkOrderStatus(status) && !upgrading && source === 'manual_closed',
    verifyClosure: upgrading,
  });
}

/** A person wrote to this order while the daemon drained, and nothing has run or closed it since. */
export function awaitsRestart(store: DaemonStoreApi, wo: WorkOrderRecord): boolean {
  if (wo.activeRunId || wo.manualControl) return false;
  for (const { kind, summary, fromStatus, toStatus } of store.listWorkOrderEvents(wo.id).toReversed()) {
    if (kind === 'resume_requested' && summary === 'note') return true;
    if (kind === 'run_started' || (fromStatus !== toStatus && ['shipped', 'dropped', 'collected'].includes(toStatus!))) return false;
  }
  return false;
}

export interface WorkOrderCycleHistory {
  readonly lastReopenedAt: string | null;
  readonly currentCycleDeliveries: readonly WorkOrderDelivery[];
  readonly priorShippedShas: ReadonlySet<string>;
}

export function readWorkOrderCycleHistory(store: DaemonStoreApi, workOrderId: string): WorkOrderCycleHistory {
  return workOrderCycleHistory(store.listWorkOrderEvents(workOrderId), store.deliveries.list(workOrderId));
}

export function workOrderCycleHistory(
  events: readonly WorkOrderEventRecord[], deliveries: readonly WorkOrderDelivery[],
): WorkOrderCycleHistory {
  // Clocks can move backwards. Event ids keep the order in which reopenings happened.
  const lastReopen = events.filter(e => e.kind === 'reopened').sort((a, b) => a.id - b.id).at(-1) ?? null;
  if (!lastReopen) {
    return { lastReopenedAt: null, currentCycleDeliveries: deliveries, priorShippedShas: new Set() };
  }
  const postReopenRunIds = new Set(events.filter(e => e.id > lastReopen.id && e.runId).map(e => e.runId!));
  const priorRunIds = new Set(events.filter(e => e.id < lastReopen.id && e.runId).map(e => e.runId!));
  const currentCycleDeliveries: WorkOrderDelivery[] = [];
  const priorShippedShas = new Set<string>();
  for (const d of deliveries) {
    const isCurrent = postReopenRunIds.has(d.runId) || (!priorRunIds.has(d.runId) && d.startedAt >= lastReopen.createdAt);
    if (isCurrent) {
      currentCycleDeliveries.push(d);
    } else if (d.candidateSha && (d.merged || d.status === 'succeeded')) {
      priorShippedShas.add(d.candidateSha);
    }
  }
  return { lastReopenedAt: lastReopen.createdAt, currentCycleDeliveries, priorShippedShas };
}

export function recordMergedOnlyDelivery(
  store: DaemonStoreApi, workOrder: WorkOrderRecord, candidateSha: string, baseRef: string,
): void {
  if (!workOrder.activeRunId || !candidateSha) return;
  const run = store.runs.get(workOrder.activeRunId);
  if (!run || run.workOrderId !== workOrder.id) return;
  const now = new Date().toISOString();
  store.deliveries.save({
    deliveryId: randomUUID(),
    workOrderId: workOrder.id,
    runId: workOrder.activeRunId,
    candidateSha,
    baseRef,
    requiredChecks: [],
    proofCommitSha: null,
    proofOutcome: null,
    merged: true,
    pushed: false,
    deployed: false,
    deployCommand: null,
    receipt: null,
    status: 'succeeded',
    error: null,
    startedAt: now,
    endedAt: now,
  });
}

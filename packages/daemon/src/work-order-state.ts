import type { FeedbackKind, FeedbackStatus, RequirementPriority } from '@shipbox/core';
import type { InboxAdminClient, InboxStatusUpdateInput } from './plugin-acp-triage';
import type {
  CloudOutboxAction,
  CloudOutboxRecord,
  DaemonLogger,
  DaemonStoreApi,
  SelfHealIncidentHandler,
  WorkOrderRecord,
  WorkOrderStatus,
  WorkOrderTrack,
} from './types';

export const DEFAULT_OUTBOX_BASE_BACKOFF_MS = 5_000;
export const DEFAULT_OUTBOX_MAX_BACKOFF_MS = 30 * 60_000;

export const TERMINAL_WORK_ORDER_STATUSES: ReadonlySet<WorkOrderStatus> = new Set<WorkOrderStatus>([
  'shipped',
  'dropped',
]);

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

export const isTerminalWorkOrderStatus = (status: WorkOrderStatus): boolean =>
  TERMINAL_WORK_ORDER_STATUSES.has(status);

export const isMergeableWorkOrder = (wo: Pick<WorkOrderRecord, 'status' | 'kind' | 'manualControl'>): boolean =>
  !wo.manualControl && wo.kind !== 'requirement' && MERGEABLE_WORK_ORDER_STATUSES.has(wo.status);

export function canCloudStatusOverwriteLocal(
  current: WorkOrderStatus,
  target: WorkOrderStatus,
  kind: FeedbackKind = 'feedback',
): boolean {
  if (isTerminalWorkOrderStatus(current)) return false;
  if (isTerminalWorkOrderStatus(target)) return true;
  if (kind === 'requirement' && current === 'collected' && target === 'needs_info') return false;
  if (target === 'in_progress' && (current === 'verifying' || current === 'ready_review')) return false;
  if (target === 'needs_info' && current === 'verifying') return false;
  return true;
}

export function collectWorkOrderThreadIds(
  wo: Pick<WorkOrderRecord, 'primaryThreadId' | 'threadIds'>,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (raw: string | null | undefined) => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };
  push(wo.primaryThreadId);
  for (const tid of wo.threadIds) push(tid);
  return ordered;
}

export function resolvePrimaryThreadId(
  wo: Pick<WorkOrderRecord, 'primaryThreadId' | 'threadIds'>,
): string | null {
  return collectWorkOrderThreadIds(wo)[0] ?? null;
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function computeOutboxBackoffMs(
  attemptsAfterFail: number,
  baseMs = DEFAULT_OUTBOX_BASE_BACKOFF_MS,
  maxMs = DEFAULT_OUTBOX_MAX_BACKOFF_MS,
): number {
  return Math.min(maxMs, Math.round(baseMs * Math.pow(3, Math.max(0, Math.trunc(attemptsAfterFail) - 1))));
}

export async function deliverCloudOutboxPayload(
  inbox: InboxAdminClient,
  threadId: string,
  action: CloudOutboxAction,
  payload: Readonly<Record<string, unknown>>,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  try {
    if (action === 'update_status') {
      const patch: InboxStatusUpdateInput = {
        ...(typeof payload.status === 'string' ? { status: payload.status as FeedbackStatus } : {}),
        ...(payload.resolutionNote !== undefined ? { resolutionNote: payload.resolutionNote as string | null } : {}),
        ...(payload.progressNote !== undefined ? { progressNote: payload.progressNote as string | null } : {}),
        ...(payload.kind === 'feedback' || payload.kind === 'requirement' ? { kind: payload.kind } : {}),
        ...(payload.topic !== undefined ? { topic: payload.topic as string | null } : {}),
        ...(payload.priority !== undefined ? { priority: payload.priority as RequirementPriority | null } : {}),
        ...(payload.aiSummary !== undefined ? { aiSummary: payload.aiSummary as string | null } : {}),
        ...(payload.relatedIds !== undefined ? { relatedIds: payload.relatedIds as readonly string[] | null } : {}),
        ...(payload.digestUpdatedAt !== undefined ? { digestUpdatedAt: payload.digestUpdatedAt as string | null } : {}),
      };
      if (Object.keys(patch).length === 0) {
        return { ok: false, error: 'Missing status or patch fields in update_status outbox payload' };
      }
      const ok = await inbox.updateFeedbackStatus(threadId, patch);
      return ok ? { ok: true } : { ok: false, error: `Cloud updateFeedbackStatus(${patch.status ?? patch.kind ?? 'patch'}) returned false` };
    }
    if (action === 'reply') {
      const body = typeof payload.body === 'string' ? payload.body : '';
      if (!body.trim()) return { ok: false, error: 'Missing body in reply outbox payload' };
      const quickReplies = Array.isArray(payload.quickReplies)
        ? payload.quickReplies.filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
        : undefined;
      const ok = await inbox.replyFeedback(threadId, {
        body,
        ...(typeof payload.status === 'string' ? { status: payload.status as FeedbackStatus } : {}),
        ...(quickReplies && quickReplies.length > 0 ? { quickReplies } : {}),
      });
      return ok ? { ok: true } : { ok: false, error: 'Cloud replyFeedback returned false' };
    }
    return { ok: false, error: `Unsupported outbox action: ${String(action)}` };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

export interface EnqueueCloudSyncOptions {
  readonly store: DaemonStoreApi;
  readonly inbox?: InboxAdminClient | null;
  readonly workOrderId: string;
  readonly threadIds: readonly string[];
  readonly action: CloudOutboxAction;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly flushNow?: boolean;
  readonly maxAttempts?: number;
  readonly logger?: DaemonLogger;
  readonly nowFn?: () => number;
  readonly baseBackoffMs?: number;
  readonly onIncident?: SelfHealIncidentHandler;
}

interface PendingCloudSyncEntry {
  readonly threadId: string;
  readonly action: CloudOutboxAction;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly row: CloudOutboxRecord | null;
}

async function flushQueuedCloudSyncEntries(
  entries: readonly PendingCloudSyncEntry[],
  opts: {
    readonly store: DaemonStoreApi;
    readonly inbox?: InboxAdminClient | null;
    readonly workOrderId: string;
    readonly flushNow: boolean;
    readonly logger?: DaemonLogger;
    readonly nowFn: () => number;
    readonly baseBackoffMs?: number;
  },
): Promise<number> {
  if (!opts.flushNow || !opts.inbox) return 0;
  let delivered = 0;
  for (const entry of entries) {
    const res = await deliverCloudOutboxPayload(opts.inbox, entry.threadId, entry.action, entry.payload);
    if (res.ok) {
      if (entry.row) opts.store.markOutboxDone?.(entry.row.id);
      delivered += 1;
    } else {
      if (entry.row && opts.store.markOutboxRetry) {
        const delayMs = computeOutboxBackoffMs(entry.row.attempts + 1, opts.baseBackoffMs);
        opts.store.markOutboxRetry(entry.row.id, new Date(opts.nowFn() + delayMs).toISOString(), res.error);
      }
      opts.logger?.warn('Cloud sync delivery failed; queued in outbox for retry', {
        workOrderId: opts.workOrderId, threadId: entry.threadId, action: entry.action, error: res.error,
      });
    }
  }
  return delivered;
}

/**
 * Persists ALL target threads into `cloud_outbox` synchronously BEFORE any network
 * I/O begins, then flushes sequentially when `flushNow` is enabled.
 */
export async function enqueueCloudSync(
  opts: EnqueueCloudSyncOptions,
): Promise<{ readonly enqueued: number; readonly delivered: number }> {
  const uniqueThreads = [...new Set(opts.threadIds.map(t => t.trim()).filter(Boolean))];
  if (uniqueThreads.length === 0) return { enqueued: 0, delivered: 0 };
  const nowFn = opts.nowFn ?? Date.now;
  const flushNow = opts.flushNow ?? true;
  const nowIso = new Date(nowFn()).toISOString();

  const entries: PendingCloudSyncEntry[] = [];
  let enqueued = 0;
  for (const threadId of uniqueThreads) {
    let row: CloudOutboxRecord | null = null;
    if (opts.store.enqueueOutbox) {
      row = opts.store.enqueueOutbox({
        workOrderId: opts.workOrderId, threadId, action: opts.action, payload: opts.payload,
        maxAttempts: opts.maxAttempts, nextAttemptAt: nowIso,
      });
      enqueued += 1;
    }
    entries.push({ threadId, action: opts.action, payload: opts.payload, row });
  }

  const delivered = await flushQueuedCloudSyncEntries(entries, {
    store: opts.store, inbox: opts.inbox, workOrderId: opts.workOrderId,
    flushNow, logger: opts.logger, nowFn, baseBackoffMs: opts.baseBackoffMs,
  });
  return { enqueued, delivered };
}

export interface CloseWorkOrderAndSyncCloudOptions {
  readonly store: DaemonStoreApi;
  readonly workOrderId: string;
  readonly fallbackWorkOrder: WorkOrderRecord;
  readonly status: 'shipped' | 'dropped' | 'collected';
  readonly kind?: FeedbackKind;
  readonly track?: WorkOrderTrack;
  readonly worktreePath?: string | null;
  readonly sessionRef?: string | null;
  readonly acpSessionId?: string | null;
  readonly accountSlot?: number | null;
  readonly workerModel?: string | null;
  readonly workerCostCny?: number | null;
  readonly triageSummary?: string | null;
  readonly workerSummary?: string | null;
  readonly deliveryGit?: string | null;
  readonly workerError?: string | null;
  readonly updatedAt?: string;
  readonly inbox?: InboxAdminClient | null;
  readonly updateStatusPayload?: Readonly<Record<string, unknown>> | null;
  readonly primaryReplyPayload?: Readonly<Record<string, unknown>> | null;
  readonly updateStatusSecondaryOnly?: boolean;
  readonly flushNow?: boolean;
  readonly logger?: DaemonLogger;
  readonly nowFn?: () => number;
  readonly baseBackoffMs?: number;
}

/**
 * Canonical terminal/park transition for WorkOrders:
 * 1) Re-reads the freshest WorkOrder from SQLite (never trusts stale pre-deploy snapshots).
 * 2) Commits the local WorkOrder status FIRST in SQLite so `saved.threadIds` reflects every
 *    thread linked up to the exact closure transaction, eliminating both ship/merge races
 *    and cloud SSE feedback.updated echo races.
 * 3) Synchronously enqueues ALL cloud_outbox rows before flushing any network requests.
 */
export async function closeWorkOrderAndSyncCloud(
  opts: CloseWorkOrderAndSyncCloudOptions,
): Promise<{ readonly workOrder: WorkOrderRecord; readonly threadIds: readonly string[] }> {
  const current = opts.store.getWorkOrder(opts.workOrderId) ?? opts.fallbackWorkOrder;
  const saved = opts.store.upsertWorkOrder({
    id: current.id,
    appId: current.appId,
    title: current.title,
    status: opts.status,
    track: opts.track ?? current.track,
    ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
    ...(opts.worktreePath !== undefined ? { worktreePath: opts.worktreePath } : {}),
    ...(opts.sessionRef !== undefined ? { sessionRef: opts.sessionRef } : {}),
    ...(opts.acpSessionId !== undefined ? { acpSessionId: opts.acpSessionId } : {}),
    ...(opts.accountSlot !== undefined ? { accountSlot: opts.accountSlot } : {}),
    ...(opts.workerModel !== undefined ? { workerModel: opts.workerModel } : {}),
    ...(opts.workerCostCny !== undefined ? { workerCostCny: opts.workerCostCny } : {}),
    ...(opts.triageSummary !== undefined ? { triageSummary: opts.triageSummary } : {}),
    ...(opts.workerSummary !== undefined ? { workerSummary: opts.workerSummary } : {}),
    ...(opts.deliveryGit !== undefined ? { deliveryGit: opts.deliveryGit } : {}),
    ...(opts.workerError !== undefined ? { workerError: opts.workerError } : (opts.status === 'shipped' ? { workerError: null } : {})),
    ...(opts.updatedAt !== undefined ? { updatedAt: opts.updatedAt } : {}),
  });

  const threadIds = collectWorkOrderThreadIds(saved);
  const primaryTid = resolvePrimaryThreadId(saved);
  if (threadIds.length === 0 || (!opts.inbox && !opts.store.enqueueOutbox)) {
    return { workOrder: saved, threadIds };
  }

  const nowFn = opts.nowFn ?? Date.now;
  const flushNow = opts.flushNow ?? Boolean(opts.inbox);
  const nowIso = new Date(nowFn()).toISOString();
  const entries: PendingCloudSyncEntry[] = [];

  const queueItem = (threadId: string, action: CloudOutboxAction, payload: Readonly<Record<string, unknown>>) => {
    const row = opts.store.enqueueOutbox
      ? opts.store.enqueueOutbox({
        workOrderId: saved.id, threadId, action, payload, nextAttemptAt: nowIso,
      })
      : null;
    entries.push({ threadId, action, payload, row });
  };

  if (opts.updateStatusSecondaryOnly && opts.primaryReplyPayload && primaryTid) {
    queueItem(primaryTid, 'reply', opts.primaryReplyPayload);
    if (opts.updateStatusPayload) {
      for (const tid of threadIds) {
        if (tid !== primaryTid) queueItem(tid, 'update_status', opts.updateStatusPayload);
      }
    }
  } else {
    if (opts.updateStatusPayload) {
      for (const tid of threadIds) queueItem(tid, 'update_status', opts.updateStatusPayload);
    }
    if (opts.primaryReplyPayload && primaryTid) {
      queueItem(primaryTid, 'reply', opts.primaryReplyPayload);
    }
  }

  await flushQueuedCloudSyncEntries(entries, {
    store: opts.store, inbox: opts.inbox, workOrderId: saved.id,
    flushNow, logger: opts.logger, nowFn, baseBackoffMs: opts.baseBackoffMs,
  });
  return { workOrder: saved, threadIds };
}

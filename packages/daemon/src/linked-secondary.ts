import { flushCloudOutbox } from './cloud-outbox';
import type { FeedbackDetail } from './triage-prompt';
import { cleanOneLine, formatReporterNoteBody } from './feedback-media';
import type { InboxAdminClient } from './inbox-client';
import type { DaemonEvent, DaemonLogger, DaemonStoreApi, WorkOrderRecord } from './types';
import { isTerminalWorkOrderStatus, transitionWorkOrder, updateWorkOrderMetadata } from './work-order-transitions';
import { collectWorkOrderThreadIds, resolvePrimaryThreadId, SECONDARY_REOPEN_MARK, SECONDARY_REPLY_MARK } from './work-order-state';

export function reporterMessageFor(feedback: FeedbackDetail | null | undefined, event: DaemonEvent) {
  const messages = feedback?.messages ?? [];
  const pointed = typeof event.payload.messageId === 'string' ? messages.find(m => m.id === event.payload.messageId) : undefined;
  return pointed ?? messages.findLast(m => m.role === 'reporter');
}

export function reporterMessageId(feedback: FeedbackDetail | null | undefined, event: DaemonEvent): string | undefined {
  return reporterMessageFor(feedback, event)?.id ?? (typeof event.payload.messageId === 'string' ? event.payload.messageId : undefined);
}

export function reporterNoteFor(feedback: FeedbackDetail | null | undefined, event: DaemonEvent): string {
  const message = reporterMessageFor(feedback, event);
  const body = message?.body ?? String(event.payload.bodyPreview ?? '');
  return formatReporterNoteBody(body, message?.evidences).trim();
}

export function keepSecondaryContext(opts: {
  readonly store: DaemonStoreApi; readonly wo: WorkOrderRecord; readonly event: DaemonEvent;
  readonly feedback: FeedbackDetail | null | undefined; readonly threadId: string;
  readonly expectedMessageId?: string; readonly reason?: string; readonly note?: boolean; readonly dryRun: boolean;
}): WorkOrderRecord {
  const { store, wo, event, feedback, threadId, expectedMessageId, reason, note = true, dryRun } = opts;
  if (dryRun) return wo;
  const body = reporterNoteFor(feedback, event);
  const line = `${SECONDARY_REPLY_MARK}${threadId}] ${cleanOneLine(reason || body, 200) || '有新补充'}`;
  return store.atomic(() => {
    if (note && body) store.operatorNotes.add(wo.id, body, event.createdAt, threadId);
    if (expectedMessageId) store.recordThreadMessage(wo.id, threadId, expectedMessageId);
    const latest = store.getWorkOrder(wo.id) ?? wo;
    const prev = latest.triageSummary?.trim() ?? '';
    const updatedAt = new Date().toISOString();
    return updateWorkOrderMetadata(store, wo.id, {
      ...(prev.includes(line) ? {} : { triageSummary: [prev, line].filter(Boolean).join('\n') }), updatedAt,
    }, latest.executionEpoch);
  });
}

export function keepDuringManualRun(opts: {
  readonly store: DaemonStoreApi; readonly wo: WorkOrderRecord; readonly event: DaemonEvent;
  readonly feedback: FeedbackDetail | null | undefined; readonly threadId: string;
  readonly expectedMessageId?: string; readonly reason?: string; readonly dryRun: boolean;
}): WorkOrderRecord | null {
  const { store, wo, event, feedback, threadId, expectedMessageId, reason, dryRun } = opts;
  const activeManual = (order: WorkOrderRecord | null) => {
    const run = order?.activeRunId ? store.runs.get(order.activeRunId) : null;
    return run?.ownerKind === 'manual' && run.endedAt === null;
  };
  if (dryRun) return activeManual(wo) ? wo : null;
  const body = reporterNoteFor(feedback, event);
  const line = `[交付期间补充] ${cleanOneLine(reason || body, 200) || '有新补充'}`;
  return store.atomic(() => {
    const latest = store.getWorkOrder(wo.id);
    if (!latest || !activeManual(latest)) return null;
    if (!body) return latest;
    if (expectedMessageId && store.lastThreadMessageId(wo.id, threadId) === expectedMessageId) {
      return latest;
    }
    store.operatorNotes.add(wo.id, body, event.createdAt, threadId);
    if (expectedMessageId) store.recordThreadMessage(wo.id, threadId, expectedMessageId);
    const prev = latest.triageSummary?.trim() ?? '';
    const updatedAt = new Date().toISOString();
    return updateWorkOrderMetadata(store, wo.id, {
      ...(prev.includes(line) ? {} : { triageSummary: [prev, line].filter(Boolean).join('\n') }), updatedAt,
    }, latest.executionEpoch);
  });
}

export async function reopenForSecondaryReply(opts: {
  readonly store: DaemonStoreApi; readonly wo: WorkOrderRecord; readonly threadId: string;
  readonly reason: string; readonly dryRun: boolean;
  readonly inbox?: InboxAdminClient | null; readonly logger?: DaemonLogger;
}): Promise<WorkOrderRecord> {
  const { store, wo, threadId, reason, dryRun, inbox, logger } = opts;
  if (dryRun || wo.activeRunId) return wo;
  const line = `${SECONDARY_REOPEN_MARK} ${reason.trim() || '有新补充'}`;
  const { saved, rows } = store.atomic(() => {
    const latest = store.getWorkOrder(wo.id) ?? wo;
    if (latest.activeRunId) return { saved: latest, rows: [] };
    const reopen = isTerminalWorkOrderStatus(latest.status);
    const primary = resolvePrimaryThreadId(latest);
    const next = transitionWorkOrder(store, {
      id: latest.id, appId: latest.appId, title: latest.title, track: latest.track, status: 'needs_human',
      triageRoute: 'needs_human', triageReason: line, workerError: null,
      ...(reopen && primary ? { pendingQuestion: null } : {}),
    }, { expectedEpoch: latest.executionEpoch, ...(reopen ? { reopen: true } : {}) });
    const entries = reopen && !next.parentId
      ? collectWorkOrderThreadIds(next).filter(tid => tid !== threadId).map(tid =>
        store.enqueueOutbox({ workOrderId: next.id, threadId: tid, action: 'update_status', payload: { status: 'open', reopen: true } }))
      : [];
    return { saved: next, rows: entries };
  });
  if (rows.length && inbox) await flushCloudOutbox(rows, { store, inbox, logger, flushNow: true });
  return saved;
}

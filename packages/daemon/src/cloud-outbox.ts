import { errMsg } from './env';
import { FeedbackChangedError, type InboxAdminClient, type InboxStatusUpdateInput, type InboxReplyInput } from './inbox-client';
import { emitSelfHealIncident } from './self-heal';
import type {
  CloudOutboxAction, CloudOutboxRecord, CloudPayload, DaemonLogger, DaemonStoreApi, ResolutionKind,
  SelfHealIncidentHandler, WorkOrderRecord, WorkOrderRun,
} from './types';
import { updateWorkOrderMetadata, transitionWorkOrder, type TransitionWorkOrderInput } from './work-order-transitions';

export const DEFAULT_OUTBOX_BASE_BACKOFF_MS = 5_000;
export const DEFAULT_OUTBOX_MAX_BACKOFF_MS = 30 * 60_000;

export function computeOutboxBackoffMs(
  attemptsAfterFail: number,
  baseMs = DEFAULT_OUTBOX_BASE_BACKOFF_MS,
  maxMs = DEFAULT_OUTBOX_MAX_BACKOFF_MS,
): number {
  return Math.min(maxMs, Math.round(baseMs * Math.pow(3, Math.max(0, Math.trunc(attemptsAfterFail) - 1))));
}

async function send(inbox: InboxAdminClient, row: CloudOutboxRecord, onReceipt?: (id: string) => void): Promise<boolean> {
  const { threadId, action, payload } = row;
  const { intake: _, answerRunId: _run, ...external } = payload;
  if (action === 'update_status') return inbox.updateFeedbackStatus(threadId, external);
  if (action !== 'reply' || !external.body?.trim()) throw new Error('Invalid outbox reply');
  const { body, ...message } = external;
  return inbox.replyFeedback(threadId, { ...message, body, ...(onReceipt && {onReceipt}), idempotencyKey: `shipbox-${row.id}-${row.createdAt}` });
}

export interface EnqueueCloudSyncOptions extends CloudSyncOptions {
  readonly workOrderId: string;
  readonly threadIds: readonly string[];
  readonly action: CloudOutboxAction;
  readonly payload: CloudPayload;
  readonly maxAttempts?: number;
}

export interface CloudSyncOptions {
  readonly store: DaemonStoreApi;
  readonly inbox?: InboxAdminClient | null;
  readonly flushNow?: boolean;
  readonly logger?: DaemonLogger;
  readonly nowFn?: () => number;
  readonly baseBackoffMs?: number;
  readonly allowIntake?: (appId: string) => boolean;
  readonly onIncident?: SelfHealIncidentHandler;
}

export interface FlushOutboxResult {
  readonly processed: number; readonly delivered: number; readonly retried: number; readonly dead: number;
}

// Immediate sends and the daemon's retry loop compete for the same pending row.
function currentIntake(store: DaemonStoreApi, row: CloudOutboxRecord) {
  const token = row.payload.intake;
  const wo = store.getWorkOrder(row.workOrderId);
  if (!token || !wo || wo.activeRunId || wo.manualControl || wo.parentId || wo.threadIds.length !== 1
    || wo.splitPlan || store.listChildWorkOrders(wo.id).length || !wo.threadIds.includes(row.threadId)
    || !['needs_human', 'collected'].includes(wo.status) || store.operatorNotes.pending(wo.id).length
    || wo.executionEpoch !== token.epoch || wo.nextStep?.since !== token.since
    || wo.nextStep.messageId !== token.messageId
    || store.lastThreadMessageId(wo.id,row.threadId) !== row.payload.expectedMessageId) return;
  return wo;
}

function recordReceipt(store: DaemonStoreApi, row: CloudOutboxRecord, receipt: string) {
  store.atomic(() => {
    const wo = currentIntake(store,row);
    if (wo) {
      store.recordThreadMessage(wo.id,row.threadId,receipt);
      const nextStep = { ...wo.nextStep!, receipt, acknowledged: row.payload.body };
      if (row.payload.status === 'needs_info' && wo.kind !== 'requirement') {
        transitionWorkOrder(store,{id:wo.id, appId:wo.appId, title:wo.title, track:wo.track,
          status:'needs_info',nextStep},{expectedEpoch:wo.executionEpoch});
      } else updateWorkOrderMetadata(store,wo.id,{nextStep},wo.executionEpoch);
    }
    store.markOutboxDone(row);
  });
}

export async function flushCloudOutbox(
  rows: readonly CloudOutboxRecord[], opts: CloudSyncOptions,
): Promise<FlushOutboxResult> {
  const { store, inbox, nowFn = Date.now, logger } = opts;
  const result = { processed: 0, delivered: 0, retried: 0, dead: 0 };
  if (!inbox || opts.flushNow === false) return result;
  const queue = [...rows];
  for (const pending of queue) {
    const row = store.claimOutbox(pending, nowFn());
    if (!row) continue;
    result.processed++;
    if (row.payload.answerRunId && !answerOwner(store, row)) {
      store.markOutboxDone(row, 'superseded');
      continue;
    }
    let error;
    let receipt: string | undefined;
    const track = row.payload.intake && row.action === 'reply';
    if (row.payload.intake) {
      const wo = currentIntake(store,row);
      if (!wo || opts.allowIntake?.(wo.appId) === false) {
        store.markOutboxDone(row,'superseded');
        continue;
      }
    }
    try {
      if (!await send(inbox, row, track ? id => { receipt = id; } : undefined) || (track && !receipt)) throw new Error(`Cloud ${row.action} returned false`);
    } catch (err) {
      if (err instanceof FeedbackChangedError) {
        const owner = row.payload.intake && currentIntake(store,row);
        if (owner) updateWorkOrderMetadata(store,owner.id,{
          nextStep:{ ...owner.nextStep!,kind:'review',issue:'对话已有更新，已撤销旧回复。请核实最新消息。' },
        },owner.executionEpoch);
        store.markOutboxDone(row, 'superseded');
        continue;
      }
      error = errMsg(err);
    }
    if (error === undefined) {
      if (receipt) recordReceipt(store,row,receipt);
      else if (row.payload.answerRunId) queue.push(...confirmAnswer(store, row));
      else store.markOutboxDone(row);
      result.delivered++;
      continue;
    }
    const delay = computeOutboxBackoffMs(row.attempts + 1, opts.baseBackoffMs);
    const updated = store.markOutboxRetry(row, new Date(nowFn() + delay).toISOString(), error);
    if (!updated) continue;
    if (updated.status === 'dead') {
      result.dead++;
      const failed = row.payload.intake && currentIntake(store, row);
      if (failed) updateWorkOrderMetadata(store, failed.id, {
        nextStep: { ...failed.nextStep!, kind: 'review', issue: '发送失败，需核对原对话后再跟进。' + failed.nextStep!.issue },
      }, failed.executionEpoch);
      logger?.error('Cloud outbox retries exhausted', { outboxId: row.id, error });
      const wo = store.getWorkOrder(row.workOrderId);
      emitSelfHealIncident(opts.onIncident, {
        kind: 'outbox_dead', appId: wo?.appId ?? 'unknown',
        workOrderId: row.workOrderId, threadId: row.threadId, title: wo?.title ?? null,
        error: `Cloud outbox ${row.action} exhausted ${row.maxAttempts} retries: ${error}`,
      }, logger);
    } else {
      result.retried++;
      logger?.warn('Cloud outbox retry scheduled', { outboxId: row.id, attempts: updated.attempts, delay, error });
    }
  }
  return result;
}

export async function enqueueCloudSync(
  opts: EnqueueCloudSyncOptions,
): Promise<{ readonly enqueued: number; readonly delivered: number }> {
  const { store, workOrderId, action, payload, maxAttempts } = opts;
  if (store.getWorkOrder(workOrderId)?.parentId) return { enqueued: 0, delivered: 0 };
  const threads = [...new Set(opts.threadIds.map(t => t.trim()).filter(Boolean))];
  const nextAttemptAt = new Date((opts.nowFn ?? Date.now)()).toISOString();
  const rows = store.atomic(() => threads.map(threadId =>
    store.enqueueOutbox({ workOrderId, threadId, action, payload, maxAttempts, nextAttemptAt })));
  const { delivered } = await flushCloudOutbox(rows, opts);
  return { enqueued: rows.length, delivered };
}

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

type CloseWorkOrderAndSyncCloudOptions = CloudSyncOptions & (
  | { readonly status: 'shipped'; readonly resolutionKind: ResolutionKind }
  | { readonly status: 'dropped' | 'collected'; readonly resolutionKind?: never }
) & {
  readonly workOrder: WorkOrderRecord;
  readonly updateStatusPayload?: InboxStatusUpdateInput | null;
  readonly primaryReplyPayload?: InboxReplyInput | null;
  readonly updateStatusSecondaryOnly?: boolean;
  readonly beforeClose?: () => void;
} & Partial<Pick<TransitionWorkOrderInput,
  'kind' | 'track' | 'worktreePath' | 'sessionRef' | 'acpSessionId' | 'accountSlot' | 'workerModel'
  | 'runCostCny' | 'triageSummary' | 'workerSummary' | 'deliveryGit' | 'workerError' | 'updatedAt'>>;

// Persist the terminal fact and every linked thread's outbox entry together. Network I/O follows commit.
export async function closeWorkOrderAndSyncCloud(
  opts: CloseWorkOrderAndSyncCloudOptions,
): Promise<{ readonly workOrder: WorkOrderRecord; readonly threadIds: readonly string[] }> {
  const { workOrder, threadIds, entries } = recordClosure(opts);
  await flushCloudOutbox(entries, opts);
  return { workOrder, threadIds };
}

function recordClosure(opts: CloseWorkOrderAndSyncCloudOptions, answeredRun?: WorkOrderRun) {
  const { store, workOrder: current, nowFn = Date.now } = opts;
  const workOrderId = current.id;
  return store.atomic(() => {
    opts.beforeClose?.();
    const workOrder = transitionWorkOrder(store, {
      id: workOrderId, appId: current.appId, title: current.title, track: opts.track ?? current.track,
      status: opts.status, kind: opts.kind, updatedAt: opts.updatedAt,
      resolutionKind: opts.resolutionKind,
      worktreePath: opts.worktreePath, sessionRef: opts.sessionRef, acpSessionId: opts.acpSessionId,
      accountSlot: opts.accountSlot, workerModel: opts.workerModel, runCostCny: opts.runCostCny,
      triageSummary: opts.triageSummary, workerSummary: opts.workerSummary, deliveryGit: opts.deliveryGit,
      workerError: opts.workerError === undefined && opts.status === 'shipped' ? null : opts.workerError,
    }, { expectedEpoch: current.executionEpoch, answeredRun });

    const threadIds = collectWorkOrderThreadIds(workOrder);
    if (workOrder.parentId) return { workOrder, threadIds: [], entries: [] };
    const [primary] = threadIds;
    const entries: CloudOutboxRecord[] = [];
    const nextAttemptAt = new Date(nowFn()).toISOString();
    const queue = (threadId: string, action: CloudOutboxAction, payload: CloudPayload) => {
      const expectedMessageId = store.lastThreadMessageId(workOrderId, threadId);
      entries.push(store.enqueueOutbox({
        workOrderId, threadId, action, nextAttemptAt,
        payload: expectedMessageId ? { ...payload, expectedMessageId } : payload,
      }));
    };
    const replyFirst = opts.updateStatusSecondaryOnly && opts.primaryReplyPayload;
    if (primary && replyFirst) queue(primary, 'reply', replyFirst);
    if (opts.updateStatusPayload) {
      for (const tid of threadIds) {
        if (tid !== primary || !opts.updateStatusSecondaryOnly) queue(tid, 'update_status', opts.updateStatusPayload);
      }
    }
    if (primary && opts.primaryReplyPayload && !replyFirst) queue(primary, 'reply', opts.primaryReplyPayload);
    return { workOrder, threadIds, entries };
  });
}

// A retry may acknowledge an answer after its worker has finished. A newer run
// or an operator taking control invalidates the old answer.
function answerOwner(store: DaemonStoreApi, row: CloudOutboxRecord) {
  const wo = store.getWorkOrder(row.workOrderId);
  const run = store.runs.get(String(row.payload.answerRunId));
  if (!wo || !run || wo.manualControl || store.operatorNotes.pending(wo.id).length) return null;
  const parked = wo.status === 'ready_review' && wo.executionEpoch === run.epoch + 1;
  return wo.activeRunId === run.runId || parked ? { wo, run } : null;
}

function confirmAnswer(store: DaemonStoreApi, row: CloudOutboxRecord): CloudOutboxRecord[] {
  return store.atomic(() => {
    store.markOutboxDone(row);
    const owner = answerOwner(store, row);
    if (!owner) return [];
    const { wo, run } = owner;
    return recordClosure({
      store, workOrder: wo, status: 'shipped', resolutionKind: 'answered_no_code',
      workerSummary: [wo.workerSummary, '[无需改代码 · 已自动回复排查结论并结单]'].filter(Boolean).join('\n\n'),
      updateStatusPayload: { status: 'resolved', resolutionNote: row.payload.body }, updateStatusSecondaryOnly: true,
    }, run).entries;
  });
}

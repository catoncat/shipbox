import { reporterNote } from '@shipbox/core';
import { closeWorkOrderAndSyncCloud, type CloseWorkOrderAndSyncCloudOptions, type CloudSyncOptions, enqueueCloudSync } from './cloud-outbox';
import { keepPictures } from './operator-notes';
import { askOwner, readRequirementBrief } from './requirement-brief';
import type { WorkOrderRecord } from './types';
import { resolvePrimaryThreadId } from './work-order-state';
import { transitionWorkOrder } from './work-order-transitions';
import type { readWorkerDirectives } from './worker-directives';

export interface RequirementBrief {
  readonly brief: string;
  readonly topic?: string;
  /** Sent to the reporter. Omit it when the decision is an internal one. */
  readonly userSummary?: string;
  /** Answers the owner can pick. */
  readonly quickReplies?: readonly string[];
}

/** Only these reports have somebody who can answer a question. */
export const isPersonReport = ({ source }: { readonly source?: string | null }) => source === 'user' || source === 'delegated';

type Directives = Pick<ReturnType<typeof readWorkerDirectives>, 'question' | 'defer'>;

/** A decision the pipeline may not make. A question nobody received is one too. */
export const requirementFrom = ({ question, defer }: Directives): RequirementBrief | null =>
  defer ?? (question ? { brief: `需要先确认：${question.body}`, quickReplies: question.quickReplies } : null);

/**
 * Stop the order with one question for the owner. It stays an open order, and any commits stay on its branch.
 * Only the owner moves an order to the requirements pool.
 */
export async function parkForOwner(
  opts: Omit<Extract<CloseWorkOrderAndSyncCloudOptions, { status: 'dropped' | 'needs_human' }>, 'status' | 'nextStep' | 'pendingQuestion'>,
  need: RequirementBrief, homeDir?: string,
): Promise<WorkOrderRecord> {
  const nowIso = new Date().toISOString();
  const brief = askOwner(homeDir ? keepPictures(homeDir, opts.workOrder.id, need.brief) : need.brief);
  const issue = readRequirementBrief(brief).question!;
  const threadId = resolvePrimaryThreadId(opts.workOrder);
  const { workOrder } = await closeWorkOrderAndSyncCloud({
    ...opts, status: 'needs_human', updatedAt: nowIso, triageSummary: brief, triageRoute: 'needs_human',
    nextStep: {
      kind: 'owner', issue, since: nowIso,
      messageId: (threadId && opts.store.lastThreadMessageId(opts.workOrder.id, threadId)) ?? '',
    },
    pendingQuestion: need.quickReplies?.length ? { body: issue, quickReplies: need.quickReplies } : null,
    updateStatusPayload: { status: 'open', progressNote: reporterNote('intakeOwner') },
    ...(need.userSummary ? { primaryReplyPayload: { body: need.userSummary, status: 'open' as const } } : {}),
  });
  return workOrder;
}

/**
 * A question reached the reporter after the order closed. The order waits for the answer.
 * A requirement becomes feedback, because an answer to a requirement only returns it to the pool.
 */
export async function reopenForAnswer(
  { workOrder: wo, threadId, question, ...sync }: CloudSyncOptions & {
    readonly workOrder: WorkOrderRecord; readonly threadId: string; readonly question: NonNullable<WorkOrderRecord['pendingQuestion']>;
  },
): Promise<WorkOrderRecord> {
  const saved = transitionWorkOrder(sync.store, {
    id: wo.id, appId: wo.appId, title: wo.title, track: wo.track, status: 'needs_info', kind: 'feedback', pendingQuestion: question,
  }, { expectedEpoch: wo.executionEpoch, reopen: true });
  if (wo.kind === 'requirement') {
    await enqueueCloudSync({ ...sync, workOrderId: wo.id, threadIds: [threadId], action: 'update_status', payload: { kind: 'feedback' } });
  }
  return saved;
}

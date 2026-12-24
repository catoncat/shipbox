import { reporterNote } from '@shipbox/core';
import { closeWorkOrderAndSyncCloud, type CloseWorkOrderAndSyncCloudOptions } from './cloud-outbox';
import { askOwner } from './requirement-brief';
import type { WorkOrderRecord } from './types';
import type { readWorkerDirectives } from './worker-directives';

export interface RequirementBrief {
  readonly brief: string;
  readonly topic?: string;
  /** Sent to the reporter. Omit it when the decision is an internal one. */
  readonly userSummary?: string;
}

/** Only these reports have somebody who can answer a question. */
export const isPersonReport = ({ source }: { readonly source?: string | null }) => source === 'user' || source === 'delegated';

type Directives = Pick<ReturnType<typeof readWorkerDirectives>, 'question' | 'defer'>;

/** A decision the pipeline may not make. A question nobody received is one too. */
export const requirementFrom = ({ question, defer }: Directives): RequirementBrief | null =>
  defer ?? (question ? { brief: `需要先确认：${question.body}` } : null);

/** Hand the order to the owner as a requirement. Any commits stay on its branch. */
export async function collectRequirement(
  opts: Omit<Extract<CloseWorkOrderAndSyncCloudOptions, { status: 'dropped' | 'collected' }>, 'status'>, need: RequirementBrief,
): Promise<WorkOrderRecord> {
  const nowIso = new Date().toISOString();
  const brief = askOwner(need.brief);
  const { workOrder } = await closeWorkOrderAndSyncCloud({
    ...opts, status: 'collected', kind: 'requirement', track: 'C', updatedAt: nowIso, triageSummary: brief,
    updateStatusPayload: {
      kind: 'requirement', status: 'open', aiSummary: brief, digestUpdatedAt: nowIso,
      ...(need.topic ? { topic: need.topic } : {}), progressNote: reporterNote('requirementSaved'),
    },
    ...(need.userSummary ? { primaryReplyPayload: { body: need.userSummary, status: 'open' as const } } : {}),
  });
  return workOrder;
}

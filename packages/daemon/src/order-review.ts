import { githubCommit } from './branch-preview';
import { deliveryScope } from './delivery-scope';
import { deliveryRevisions, readDeploymentReceipt } from './deployment-receipt';
import { defaultExecCmd } from './exec';
import { isHandoffRef } from './handoff-window';
import type { DaemonStoreApi, DispatchPolicyConfig, WorkOrderDelivery, WorkOrderRecord } from './types';
import { readWorkOrderCycleHistory } from './work-order-state';
import { Git } from './worktree-git';

export type OrderReview =
  | { kind: 'preview'; url: string | null }
  | { kind: 'local' | 'verify' | 'automatic' };

function pushedHead(last?: WorkOrderDelivery) {
  return last?.merged && last.pushed ? deliveryRevisions(last.receipt).head : null;
}

export function availableForClosure(store: DaemonStoreApi, order: WorkOrderRecord) {
  return !order.activeRunId && !order.manualControl && !isHandoffRef(order.sessionRef)
    && !order.nextStep && !order.outboundDraft && !order.splitPlan && !order.coordinationReason
    && !store.operatorNotes.pending(order.id).length && deliveryScope(store, order.id) === 'ship';
}

// A clean follow-up can end on a newer main than the commit that carried the order.
export function pendingRelease(store: DaemonStoreApi, wo: WorkOrderRecord) {
  if (wo.status !== 'ready_review' || wo.worktreePath || wo.workerError || !wo.summaryCommitSha
    || !availableForClosure(store, wo)) return null;
  const last = readWorkOrderCycleHistory(store, wo.id).currentCycleDeliveries.at(-1);
  const head = pushedHead(last);
  if (!head || !last || last.deployed || readDeploymentReceipt(last.receipt)?.customer) return null;
  const run = store.runs.list(wo.id).at(-1);
  if (run?.status !== 'ready_review' || run.epoch + 1 !== wo.executionEpoch || run.runId === last.runId) return null;
  return { head, delivery: last, reviewed: wo.summaryCommitSha, run };
}

async function previewUrl(last: WorkOrderDelivery | undefined, root?: string | null) {
  if (!last) return null;
  if (last.receipt?.startsWith('{')) {
    const preview = JSON.parse(last.receipt);
    if (preview?.format === 'shipbox-preview-v1' && preview.sha === last.candidateSha) return preview.url;
  }
  const head = pushedHead(last);
  if (!root || !head) return null;
  const origin = await new Git(root, defaultExecCmd).origin();
  return origin ? githubCommit(origin, head) : null;
}

export async function orderReview(store: DaemonStoreApi, wo: WorkOrderRecord, dispatch: DispatchPolicyConfig,
  resolveRepoRoot?: (app: string) => string | null): Promise<OrderReview | null> {
  const scope = deliveryScope(store, wo.id);
  if (scope === 'local') return { kind: 'local' };
  if (scope === 'preview') {
    const last = readWorkOrderCycleHistory(store, wo.id).currentCycleDeliveries.at(-1);
    const url = await previewUrl(last, resolveRepoRoot?.(wo.appId));
    return { kind: 'preview', url: url && /readme/i.test(wo.title) ? url + '#readme' : url };
  }
  if (pendingRelease(store, wo)) return { kind: 'verify' };
  return dispatch.allowAutoShip ? { kind: 'automatic' } : null;
}

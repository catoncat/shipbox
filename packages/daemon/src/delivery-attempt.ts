import { assertExecutionOwner } from './work-order-transitions';
import type { DaemonStoreApi, DeliveryCheck, WorkOrderDelivery, WorkOrderRecord } from './types';

export const newDelivery = (
  workOrderId: string, runId: string, candidateSha: string, baseRef: string, requiredChecks: readonly DeliveryCheck[] = [],
): WorkOrderDelivery => ({
  deliveryId: crypto.randomUUID(), workOrderId, runId,
  candidateSha, baseRef, requiredChecks, proofCommitSha: null, proofOutcome: null,
  merged: false, pushed: false, deployed: false, deployCommand: null, receipt: null,
  status: 'checking', error: null, startedAt: new Date().toISOString(), endedAt: null,
});

/** One attempt per candidate. A retry after editing starts a new record. */
export function startDelivery(
  store: DaemonStoreApi, owner: WorkOrderRecord, candidateSha: string, baseRef: string,
  requiredChecks: readonly DeliveryCheck[],
): WorkOrderDelivery {
  const delivery = newDelivery(owner.id, owner.activeRunId!, candidateSha, baseRef, requiredChecks);
  store.atomic(() => {
    assertExecutionOwner(store, owner.id, owner.executionEpoch);
    store.deliveries.save(delivery);
  });
  return delivery;
}

type DeliveryEffects = Partial<Pick<WorkOrderDelivery,
  'status' | 'merged' | 'pushed' | 'deployed' | 'deployCommand' | 'receipt' | 'error' | 'endedAt'>>;

/** Only the effects change after the gates. A command already started can finish after cancellation. */
export class DeliveryAttempt {
  /** Without a store the record lives only as long as this attempt. */
  constructor(private readonly store: DaemonStoreApi | null, private current: WorkOrderDelivery) {}

  get record(): WorkOrderDelivery { return this.current; }

  save(effects: DeliveryEffects): void {
    this.current = { ...this.current, ...effects };
    this.store?.deliveries.save(this.current);
  }

  finish(status: 'failed' | 'cancelled' | 'deployment_unknown', error: string): void {
    this.save({ status, error, endedAt: new Date().toISOString() });
  }
}

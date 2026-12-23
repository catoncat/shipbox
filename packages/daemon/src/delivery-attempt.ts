import { assertExecutionOwner } from './work-order-transitions';
import type { DaemonStoreApi, DeliveryCheck, WorkOrderDelivery, WorkOrderRecord } from './types';

/** One attempt per candidate. A retry after editing starts a new record. */
export function startDelivery(
  store: DaemonStoreApi, owner: WorkOrderRecord, candidateSha: string, baseRef: string,
  requiredChecks: readonly DeliveryCheck[],
): WorkOrderDelivery {
  const delivery: WorkOrderDelivery = {
    deliveryId: crypto.randomUUID(), workOrderId: owner.id, runId: owner.activeRunId!,
    candidateSha, baseRef, requiredChecks, proofCommitSha: null, proofOutcome: null,
    merged: false, pushed: false, deployed: false, deployCommand: null, receipt: null,
    status: 'checking', error: null, startedAt: new Date().toISOString(), endedAt: null,
  };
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
  constructor(private readonly store: DaemonStoreApi, private current: WorkOrderDelivery) {}

  get record(): WorkOrderDelivery { return this.current; }

  save(effects: DeliveryEffects): void {
    this.current = { ...this.current, ...effects };
    this.store.deliveries.save(this.current);
  }

  finish(status: 'failed' | 'cancelled' | 'deployment_unknown', error: string): void {
    this.save({ status, error, endedAt: new Date().toISOString() });
  }
}

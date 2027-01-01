import { confirmedReleaseFault } from './release-fault';
import { deploymentToReconcile } from './deployment-receipt';
import { readWorkOrderCycleHistory } from './work-order-state';
import { createHash } from 'node:crypto';
import type { PipelineFault, WorkOrderIssueCode } from './client';
import { readStop, resumeStep, RUNNER_CAUSES, stopKey, WAITING_CAUSES, type RecoveryStep, type Stop } from './recovery-plan';
import type { DaemonStoreApi, DispatchPolicyConfig, WorkOrderRecord } from './types';
import { workOrderIssue } from './work-order-eligibility';

/** A request that could not start in this time no longer says what the person wants. */
const REQUEST_MS = 24 * 60 * 60_000;

export interface StoppedOrder {
  readonly wo: WorkOrderRecord;
  readonly dispatch: DispatchPolicyConfig;
  readonly stop: Stop;
  /** The automatic step, or null while automatic recovery is off. */
  readonly step: RecoveryStep | null;
  readonly key: string;
  /** The cause is outside the order, so orders with this key share one wait. */
  readonly shared: boolean;
  readonly endedAt: number;
  /** A person asked to resume this order together with the others. Event ids give the order, because clocks can move backwards. */
  readonly asked: { readonly event: number; readonly at: number } | null;
  /** The event that started the last run. */
  readonly started: number;
}

export type BlockedReason = 'unverifiable' | 'reverted' | 'edited' | 'checking' | 'no_repository';

export const BLOCKED: Record<BlockedReason, string> = {
  unverifiable: '无法确认上次发布有没有成功。请设置核对线上版本的命令，或核实后单独上线。',
  reverted: '这张单的改动已被回退，不会自动重新发布。',
  edited: '停下以后有人改过这张单的代码，请单独处理。',
  checking: '正在核对线上版本，会按时继续。',
  no_repository: '这个项目还没有绑定代码仓库。',
};

/** A new note or a split plan is a next step, not a fault. */
export const isFault = (order: StoppedOrder) => order.stop.facts.cause !== 'new_note' && order.stop.facts.cause !== 'split_plan';

export const faultId = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12);

export function readStopped(
  store: DaemonStoreApi, wo: WorkOrderRecord, dispatch: DispatchPolicyConfig, now: number,
  plan: (stop: Stop) => RecoveryStep | null,
): StoppedOrder | null {
  const stop = readStop(store, wo, dispatch);
  if (!stop) return null;
  const { cause } = stop.facts;
  const pending = cause === 'deploy_unknown' && deploymentToReconcile(readWorkOrderCycleHistory(store, wo.id).currentCycleDeliveries);
  const fault = pending && confirmedReleaseFault(pending.delivery.pushed, pending.receipt);
  const key = fault ? JSON.stringify([wo.appId, cause, fault.target, fault.phase]) : stopKey(wo, cause, dispatch.runner);
  // A run, a status change or any other event after the request replaces it.
  const events = store.listWorkOrderEvents(wo.id).toSorted((a, b) => a.id - b.id);
  const latest = events.at(-1);
  const at = latest?.kind === 'resume_requested' ? Date.parse(latest.createdAt) : -Infinity;
  return {
    wo, dispatch, stop, step: plan(stop), key, shared: Boolean(fault) || WAITING_CAUSES.has(cause),
    endedAt: Date.parse(stop.last.endedAt!), asked: now - at < REQUEST_MS ? { event: latest!.id, at } : null,
    started: events.find(event => event.runId === stop.last.runId)?.id ?? 0,
  };
}

/** Group by cause. A request ends when a run that started after it stopped for the same cause again. */
export function groupByFault(orders: readonly StoppedOrder[]): Map<string, StoppedOrder[]> {
  const groups = new Map<string, StoppedOrder[]>();
  for (const order of orders) groups.set(order.key, [...groups.get(order.key) ?? [], order]);
  for (const [key, members] of groups) {
    const lastTry = Math.max(...members.map(order => order.started));
    groups.set(key, members.map(order => order.asked && lastTry > order.asked.event ? { ...order, asked: null } : order));
  }
  return groups;
}

/** What a joint request does with this order: its own automatic step now, or one step on behalf of the person. */
export function requestedStep({ step, stop, dispatch }: StoppedOrder): { readonly step: RecoveryStep; readonly person: boolean } | BlockedReason {
  if (step?.action) {
    // The interrupted command may still be running. These waits are what prevents a second publish.
    return step.cause === 'deploy_unknown' ? 'checking' : { step, person: false };
  }
  if (step?.reason === 'edited' || step?.reason === 'reverted') return step.reason;
  const next = resumeStep(stop, dispatch.allowAutoShip);
  return typeof next === 'string' ? next : { step: next, person: true };
}

export function describeFault(
  members: readonly StoppedOrder[], trying: boolean, blocked: (order: StoppedOrder) => BlockedReason | null,
): PipelineFault {
  const newest = members.reduce((a, b) => b.endedAt > a.endedAt ? b : a);
  const { cause } = newest.stop.facts;
  const orders = members.map(order => ({ order, reason: blocked(order) }));
  const planned = orders.flatMap(({ order: { step }, reason }) =>
    (!reason || reason === 'checking') && step?.action && step.nextAt ? [step.nextAt] : [],
  ).sort();
  const resuming = orders.some(({ order, reason }) => order.asked && !reason);
  return {
    id: faultId(newest.key), cause: cause as WorkOrderIssueCode,
    message: workOrderIssue(newest.wo)?.message ?? '',
    appId: RUNNER_CAUSES.has(cause) ? null : newest.wo.appId,
    state: trying ? 'trying' : resuming ? 'resuming' : planned.length ? 'waiting' : 'stopped',
    // One wait covers a shared cause, so the last member sets the time.
    nextAt: resuming || trying ? null : (newest.shared ? planned.at(-1) : planned[0]) ?? null,
    since: new Date(Math.min(...members.map(order => order.endedAt))).toISOString(),
    orders: orders.map(({ order, reason }) => ({
      id: order.wo.id, appId: order.wo.appId, title: order.wo.title, blocked: reason && { code: reason, message: BLOCKED[reason] },
    })),
  };
}

import { CANCELLED_ERROR_TEXT } from './resolution';
import type { WorkerLiveProgress, WorkOrderRecord } from './types';

export interface AcpWorkerRunResult {
  readonly outcome: 'completed' | 'failed' | 'already_running';
  readonly workOrderId: string; readonly workOrder: WorkOrderRecord;
  readonly worktreePath: string | null; readonly acpSessionId: string | null;
  readonly costCny: number | null; readonly error?: string;
}

export interface CancelWorkOrderResult {
  readonly cancelled: boolean; readonly workOrder: WorkOrderRecord | null; readonly message: string;
}

export class WorkOrderCancelledError extends Error {
  constructor() { super(CANCELLED_ERROR_TEXT); this.name = 'WorkOrderCancelledError'; }
}

export class WorkOrderHandedOffError extends Error {
  constructor() { super('已无缝转交 Rex 接管'); this.name = 'WorkOrderHandedOffError'; }
}

export type WorkerProgress = Omit<WorkerLiveProgress, 'elapsedSec'>;

export function liveProgress(entry: WorkerProgress, now = Date.now()): WorkerLiveProgress {
  const elapsedSec = Math.max(0, Math.floor((now - Date.parse(entry.startedAt)) / 1000));
  const { workOrderId, phase, startedAt, updatedAt, accountSlot, model, lastActivity } = entry;
  return { workOrderId, phase, startedAt, updatedAt, accountSlot, model, lastActivity, elapsedSec };
}

export class WorkerProgressTracker {
  current: WorkerProgress | null;

  constructor(workOrderId: string, model: string) {
    const now = new Date().toISOString();
    this.current = {
      workOrderId, phase: 'queued', startedAt: now, updatedAt: now,
      accountSlot: null, model, lastActivity: '排队等待执行槽位',
    };
  }

  update(patch: Partial<Pick<WorkerProgress, 'phase' | 'accountSlot' | 'model' | 'lastActivity'>>) {
    if (!this.current) return;
    const next = { ...this.current, ...patch };
    const text = next.lastActivity?.replace(/\s+/g, ' ').trim();
    next.lastActivity = text && text.length > 180 ? text.slice(0, 179) + '…' : text || null;
    this.current = { ...next, updatedAt: new Date().toISOString() };
  }
}

export function workerResult(
  workOrder: WorkOrderRecord, outcome: AcpWorkerRunResult['outcome'] = 'completed',
  costCny: number | null = null, error?: string,
): AcpWorkerRunResult {
  return {
    outcome, workOrderId: workOrder.id, workOrder,
    worktreePath: workOrder.worktreePath, acpSessionId: workOrder.acpSessionId, costCny,
    ...(error ? { error } : {}),
  };
}

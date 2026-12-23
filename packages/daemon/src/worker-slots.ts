import { DEFAULT_MAX_CONCURRENT_WORKERS, MAX_CONCURRENT_WORKERS_LIMIT } from './policy';
import type { DaemonLocalConfig, DaemonStoreApi, WorkerQueueReason, WorkOrderRecord } from './types';
import { assertExecutionOwner } from './work-order-transitions';
import { listLiveSidecarWorkers } from './worker-sidecar';

const cap = (n: number) => Math.max(1, Math.min(MAX_CONCURRENT_WORKERS_LIMIT, Math.trunc(n)));

interface Waiter {
  readonly owner: WorkOrderRecord;
  readonly store: DaemonStoreApi;
  readonly grant: () => void;
  readonly fail: (error: unknown) => void;
}

function sameLimits(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

export class WorkerSlots {
  private readonly activeAppByRunId = new Map<string, string>();
  private readonly waiting = new Map<string, Set<Waiter>>();
  private readonly blocked = new Map<string, WorkerQueueReason>();
  private perAppLimits = new Map<string, number>();
  private lastApp?: string;
  private timer?: ReturnType<typeof setInterval>;
  private total = DEFAULT_MAX_CONCURRENT_WORKERS;

  constructor(max: number | undefined, private readonly sidecarHome?: string) {
    if (max !== undefined && Number.isFinite(max)) this.total = cap(max);
  }

  queueReason(runId: string | null) { return runId ? this.blocked.get(runId) : undefined; }

  configure(max: number, perApp?: DaemonLocalConfig['perApp']) {
    if (!Number.isFinite(max)) return;
    const nextTotal = cap(max);
    let nextPerApp = this.perAppLimits;
    if (perApp !== undefined) {
      nextPerApp = new Map<string, number>();
      for (const [appId, cfg] of Object.entries(perApp)) {
        const limit = cfg?.dispatch?.maxConcurrentWorkers;
        if (limit !== undefined && Number.isFinite(limit)) nextPerApp.set(appId, cap(limit));
      }
    }
    if (nextTotal === this.total && sameLimits(nextPerApp, this.perAppLimits)) return;
    this.total = nextTotal;
    this.perAppLimits = nextPerApp;
    this.pump();
  }

  /** A slot is free and no other order waits for one. */
  hasRoom(appId: string, store: DaemonStoreApi) {
    if (this.waiting.size) return false;
    const apps = this.occupied(store);
    return apps.length < this.total && apps.filter(id => id === appId).length < (this.perAppLimits.get(appId) ?? Infinity);
  }

  acquire(owner: WorkOrderRecord, store: DaemonStoreApi, signal: AbortSignal) {
    signal.throwIfAborted();
    const { appId, activeRunId } = owner;
    const group = this.waiting.get(appId) ?? new Set<Waiter>();
    const ready = Promise.withResolvers<void>();
    const remove = () => {
      signal.removeEventListener('abort', abort);
      this.blocked.delete(activeRunId!);
      group.delete(waiter);
      if (!group.size) this.waiting.delete(appId);
      if (!this.waiting.size) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    };
    const abort = () => waiter.fail(signal.reason);
    const waiter: Waiter = {
      owner, store,
      grant: () => { remove(); this.activeAppByRunId.set(activeRunId!, appId); ready.resolve(); },
      fail: error => { remove(); ready.reject(error); },
    };
    group.add(waiter);
    this.waiting.set(appId, group);
    signal.addEventListener('abort', abort, { once: true });
    this.pump();
    // Immediate grant returns null synchronously so detached sidecar records land on disk before ack or hot-restart.
    return this.activeAppByRunId.has(activeRunId!) ? null : ready.promise;
  }

  release(wo: WorkOrderRecord) {
    if (this.activeAppByRunId.delete(wo.activeRunId!)) this.pump();
  }

  private occupied(store: DaemonStoreApi) {
    const apps = [...this.activeAppByRunId.values()];
    if (this.sidecarHome) {
      for (const { runId, workOrderId } of listLiveSidecarWorkers(this.sidecarHome, store).values()) {
        if (this.activeAppByRunId.has(runId)) continue;
        const order = store.getWorkOrder(workOrderId);
        if (order?.activeRunId === runId) apps.push(order.appId);
      }
    }
    return apps;
  }

  private blockReason(next: Waiter, apps: readonly string[]): WorkerQueueReason | undefined {
    const { appId } = next.owner;
    const limit = this.perAppLimits.get(appId);
    if (limit !== undefined && apps.filter(id => id === appId).length >= limit) return 'project_limit';
    if (apps.length >= this.total) return 'global_limit';
  }

  private pump() {
    const first = this.waiting.values().next().value?.values().next().value;
    if (!first) return;
    let apps: string[];
    try { apps = this.occupied(first.store); }
    catch (error) {
      for (const group of this.waiting.values()) for (const waiter of group) waiter.fail(error);
      return;
    }
    while (apps.length < this.total && this.waiting.size) {
      const last = this.lastApp;
      const previous = last && this.waiting.get(last);
      if (last && previous) {
        this.waiting.delete(last);
        this.waiting.set(last, previous);
      }
      let granted = false;
      for (const [appId, group] of this.waiting) {
        const next = group.values().next().value!;
        if (this.blockReason(next, apps)) continue;
        next.grant();
        this.lastApp = appId;
        apps.push(appId);
        granted = true;
        break;
      }
      if (!granted) break;
    }
    this.blocked.clear();
    for (const group of this.waiting.values()) for (const waiter of group) {
      const reason = this.blockReason(waiter, apps);
      if (reason) this.blocked.set(waiter.owner.activeRunId!, reason);
    }
    if (this.sidecarHome && this.waiting.size && !this.timer) {
      this.timer = setInterval(() => {
        for (const group of this.waiting.values()) for (const waiter of group) {
          try { assertExecutionOwner(waiter.store, waiter.owner.id, waiter.owner.executionEpoch); }
          catch (error) { waiter.fail(error); }
        }
        this.pump();
      }, 250);
      this.timer.unref?.();
    }
  }
}

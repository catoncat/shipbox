import type { InboxAdminClient } from './plugin-acp-triage';
import { emitSelfHealIncident } from './self-heal';
import { canCloudStatusOverwriteLocal } from './work-order-state';
import type {
  DaemonEvent,
  DaemonLogger,
  DaemonPlugin,
  DaemonPluginContext,
  DaemonStoreApi,
  SelfHealIncidentHandler,
  TriageDecision,
  WorkOrderRecord,
  WorkOrderStatus,
} from './types';

export interface PluginBusOptions {
  readonly store: DaemonStoreApi;
  readonly plugins: readonly DaemonPlugin[];
  readonly logger: DaemonLogger;
  readonly dryRun?: boolean;
  readonly appIdFilter?: string;
  readonly inbox?: Pick<InboxAdminClient, 'getFeedback'> | null;
  readonly onIncident?: SelfHealIncidentHandler;
}

function mapFeedbackToWorkOrderStatus(raw: unknown): WorkOrderStatus | null {
  if (raw === 'needs_info') return 'needs_info';
  if (raw === 'in_progress') return 'in_progress';
  if (raw === 'resolved') return 'shipped';
  if (raw === 'wontfix') return 'dropped';
  return null;
}

export class PluginBus {
  private readonly store: DaemonStoreApi;
  private readonly plugins: readonly DaemonPlugin[];
  private readonly logger: DaemonLogger;
  private readonly dryRun: boolean;
  private readonly appIdFilter?: string;
  private readonly inbox: Pick<InboxAdminClient, 'getFeedback'> | null;
  private readonly onIncident?: SelfHealIncidentHandler;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly inFlightCounts = new Map<number, number>();
  private readonly failedEventIds = new Set<number>();
  private readonly completedEventIds = new Set<number>();

  constructor(options: PluginBusOptions) {
    this.store = options.store;
    this.plugins = [...options.plugins];
    this.logger = options.logger;
    this.dryRun = options.dryRun ?? false;
    this.appIdFilter = options.appIdFilter?.trim() || undefined;
    this.inbox = options.inbox ?? null;
    this.onIncident = options.onIncident;
  }

  private get ctx(): DaemonPluginContext {
    return { store: this.store, logger: this.logger, dryRun: this.dryRun };
  }

  enqueue(ev: DaemonEvent): Promise<void> {
    if (!this.dryRun) {
      this.inFlightCounts.set(ev.id, (this.inFlightCounts.get(ev.id) ?? 0) + 1);
    }
    const prev = this.queues.get(ev.appId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => this.runTrackedEvent(ev));
    const tracked = next.finally(() => {
      if (this.queues.get(ev.appId) === tracked) this.queues.delete(ev.appId);
    });
    this.queues.set(ev.appId, tracked);
    return next;
  }

  private async runTrackedEvent(ev: DaemonEvent): Promise<void> {
    try {
      await this.processEvent(ev);
    } finally {
      if (!this.dryRun) {
        const cur = this.inFlightCounts.get(ev.id) ?? 0;
        if (cur <= 1) this.inFlightCounts.delete(ev.id);
        else this.inFlightCounts.set(ev.id, cur - 1);
        this.advanceCursorIfSafe();
      }
    }
  }

  async drain(): Promise<void> {
    while (this.queues.size > 0) {
      await Promise.allSettled([...this.queues.values()]);
    }
  }

  private async callHook<T>(
    pluginName: string,
    hook: string,
    meta: Readonly<Record<string, unknown>>,
    fn: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.error('Plugin hook failed', {
        plugin: pluginName,
        hook,
        ...meta,
        error,
      });
      return { ok: false, error: `${pluginName}.${hook}: ${error}` };
    }
  }

  async notifyShipped(wo: WorkOrderRecord): Promise<void> {
    for (const p of this.plugins) {
      if (p.onShipped) {
        await this.callHook(p.name, 'onShipped', { workOrderId: wo.id, appId: wo.appId }, () => p.onShipped!(wo, this.ctx));
      }
    }
  }

  private advanceCursorIfSafe(): void {
    if (this.dryRun) return;
    let minIncomplete = Number.POSITIVE_INFINITY;
    for (const id of this.inFlightCounts.keys()) {
      if (id < minIncomplete) minIncomplete = id;
    }
    for (const fid of this.failedEventIds) {
      if (fid < minIncomplete) minIncomplete = fid;
    }
    let safeMax = 0;
    for (const cid of this.completedEventIds) {
      if (cid < minIncomplete && cid > safeMax) safeMax = cid;
    }
    const currentCursor = this.store.getCursor(this.appIdFilter);
    if (safeMax > currentCursor) {
      this.store.setCursor(safeMax, this.appIdFilter);
    }
    const pruneUpTo = Math.max(currentCursor, safeMax);
    for (const cid of this.completedEventIds) {
      if (cid <= pruneUpTo) this.completedEventIds.delete(cid);
    }
  }

  private finishEvent(ev: DaemonEvent, outcome: string): void {
    if (this.dryRun) return;
    this.store.markEventProcessed({
      eventId: ev.id,
      eventType: ev.eventType,
      appId: ev.appId,
      threadId: ev.threadId,
      outcome,
    });
    this.failedEventIds.delete(ev.id);
    this.completedEventIds.add(ev.id);
  }

  private async resolveClusterCloseStatus(
    existing: WorkOrderRecord,
    evThreadId: string,
    mapped: 'shipped' | 'dropped',
  ): Promise<'shipped' | 'dropped' | null> {
    if (!this.inbox) return null;
    const otherThreads = [...new Set(existing.threadIds)].filter(tid => tid !== evThreadId);
    if (otherThreads.length === 0) return mapped;
    let sawResolved = mapped === 'shipped';
    for (const tid of otherThreads) {
      try {
        const detail = await this.inbox.getFeedback(tid);
        if (!detail || (detail.status !== 'resolved' && detail.status !== 'wontfix')) return null;
        if (detail.status === 'resolved') sawResolved = true;
      } catch {
        return null;
      }
    }
    return sawResolved ? 'shipped' : 'dropped';
  }

  private async syncCloudStatusEvent(
    ev: DaemonEvent,
    mapped: WorkOrderStatus | null,
    ignoreOutcome: string | null,
    skipUnchanged = false,
  ): Promise<boolean> {
    const existing = mapped ? this.store.findOpenWorkOrderForThread(ev.appId, ev.threadId) : null;
    if (!mapped || !existing) {
      if (ignoreOutcome) this.finishEvent(ev, ignoreOutcome);
      return false;
    }
    const primaryThreadId = existing.primaryThreadId ?? existing.threadIds[0] ?? null;
    const isSecondary = existing.threadIds.length > 1 && primaryThreadId !== null && ev.threadId !== primaryThreadId;
    let targetStatus: WorkOrderStatus = mapped;
    if (isSecondary) {
      if (mapped === 'shipped' || mapped === 'dropped') {
        const allClosedStatus = await this.resolveClusterCloseStatus(existing, ev.threadId, mapped);
        if (!allClosedStatus) {
          if (ignoreOutcome) this.finishEvent(ev, 'ignored:secondary_thread_closed');
          return false;
        }
        targetStatus = allClosedStatus;
      } else {
        if (ignoreOutcome) this.finishEvent(ev, 'ignored:secondary_thread_updated');
        return false;
      }
    }
    if (!canCloudStatusOverwriteLocal(existing.status, targetStatus, existing.kind ?? 'feedback')) {
      if (ignoreOutcome) this.finishEvent(ev, ignoreOutcome);
      return false;
    }
    if (skipUnchanged && existing.status === targetStatus) return false;
    const updated = this.store.upsertWorkOrder({
      id: existing.id,
      appId: existing.appId,
      title: existing.title,
      status: targetStatus,
      track: existing.track,
      ...(targetStatus === 'shipped' ? { workerError: null } : {}),
    });
    if (targetStatus === 'shipped') await this.notifyShipped(updated);
    this.finishEvent(ev, targetStatus === 'shipped' ? 'shipped' : `synced:${targetStatus}`);
    return true;
  }

  private async processEvent(ev: DaemonEvent): Promise<void> {
    if (this.store.hasProcessedEvent(ev.id)) {
      if (!this.dryRun) {
        this.failedEventIds.delete(ev.id);
        this.completedEventIds.add(ev.id);
      }
      return;
    }

    if (ev.eventType === 'feedback.created') {
      const alreadyProcessedCreated = this.store.hasProcessedThreadEvent?.('feedback.created', ev.appId, ev.threadId) ?? false;
      const existingOrder = alreadyProcessedCreated
        ? null
        : (this.store.findWorkOrderForThread?.(ev.appId, ev.threadId) ?? this.store.findOpenWorkOrderForThread(ev.appId, ev.threadId));
      if (alreadyProcessedCreated || existingOrder) {
        this.logger.info('Skipping duplicate feedback.created event for thread', {
          eventId: ev.id,
          appId: ev.appId,
          threadId: ev.threadId,
          existingWorkOrderId: existingOrder?.id ?? null,
        });
        this.finishEvent(ev, 'ignored:duplicate_created');
        return;
      }
    }

    if (ev.eventType === 'feedback.updated') {
      if (this.dryRun) return;
      const evKind = ev.payload.kind === 'requirement' || ev.payload.kind === 'feedback' ? ev.payload.kind : null;
      const prevKind = ev.payload.previousKind === 'requirement' || ev.payload.previousKind === 'feedback' ? ev.payload.previousKind : null;
      const mapped = mapFeedbackToWorkOrderStatus(ev.payload.status);
      if (evKind === 'requirement' && mapped !== 'shipped' && mapped !== 'dropped') {
        const existing = this.store.findOpenWorkOrderForThread(ev.appId, ev.threadId);
        if (existing) {
          const nextStatus: WorkOrderStatus = existing.status === 'in_progress' ? 'in_progress' : 'collected';
          this.store.upsertWorkOrder({
            id: existing.id, appId: existing.appId, title: existing.title,
            kind: 'requirement', status: nextStatus, track: 'C', workerError: null,
          });
          this.finishEvent(ev, 'synced:collected');
          return;
        }
      }
      if (evKind === 'feedback' && prevKind === 'requirement' && mapped !== 'shipped' && mapped !== 'dropped') {
        const existing = this.store.findOpenWorkOrderForThread(ev.appId, ev.threadId);
        if (existing) {
          const nextStatus: WorkOrderStatus = mapped ?? (existing.status === 'collected' ? 'needs_human' : existing.status);
          this.store.upsertWorkOrder({
            id: existing.id, appId: existing.appId, title: existing.title,
            kind: 'feedback', status: nextStatus, track: existing.track === 'C' ? 'B' : existing.track,
          });
          this.finishEvent(ev, `synced:feedback:${nextStatus}`);
          return;
        }
      }
      await this.syncCloudStatusEvent(ev, mapped, 'ignored:updated');
      return;
    }

    if (ev.eventType === 'feedback.replied' && ev.payload.role !== 'reporter') {
      const mapped = mapFeedbackToWorkOrderStatus(ev.payload.status);
      if (!this.dryRun && (mapped === 'needs_info' || mapped === 'shipped' || mapped === 'dropped')) {
        const synced = await this.syncCloudStatusEvent(ev, mapped, null, true);
        if (synced) return;
      }
      this.finishEvent(ev, `ignored:reply_role_${String(ev.payload.role ?? 'non_reporter')}`);
      return;
    }

    const meta = { eventId: ev.id, appId: ev.appId, threadId: ev.threadId };
    let triageErrors = 0;

    for (const p of this.plugins) {
      if (!p.onFeedbackReceived) continue;
      await this.callHook(p.name, 'onFeedbackReceived', meta, () => p.onFeedbackReceived!(ev, this.ctx));
    }

    let decision: TriageDecision | null = null;
    let lastTriageErr = '';
    for (const p of this.plugins) {
      if (!p.triage) continue;
      const res = await this.callHook(p.name, 'triage', meta, () => p.triage!(ev, this.ctx));
      if (!res.ok) { triageErrors += 1; lastTriageErr = res.error; }
      else if (res.value) { decision = res.value; break; }
    }

    if (!decision && triageErrors > 0) {
      if (!this.dryRun) {
        this.failedEventIds.add(ev.id);
        emitSelfHealIncident(this.onIncident, {
          kind: 'plugin_hook_failed', appId: ev.appId, threadId: ev.threadId,
          error: lastTriageErr || 'Triage hook failed',
        }, this.logger);
      }
      this.logger.warn('Triage hook failed; leaving event unacknowledged for retry', meta);
      return;
    }

    let outcome = decision ? `triage:${decision.action}` : 'no_decision';
    if (decision && decision.action === 'dispatch') {
      let dispatchErrors = 0;
      let dispatchSucceeded = false;
      let lastDispatchErr = '';
      for (const p of this.plugins) {
        if (!p.dispatch) continue;
        const res = await this.callHook(p.name, 'dispatch', meta, () => p.dispatch!(decision, ev, this.ctx));
        if (!res.ok) {
          dispatchErrors += 1;
          lastDispatchErr = res.error;
        } else if (res.value && typeof res.value === 'object' && res.value.outcome) {
          dispatchSucceeded = true;
          outcome = `dispatch:${res.value.outcome}`;
        }
      }
      if (!dispatchSucceeded && dispatchErrors > 0) {
        if (!this.dryRun) {
          this.failedEventIds.add(ev.id);
          emitSelfHealIncident(this.onIncident, {
            kind: 'plugin_hook_failed', appId: ev.appId, workOrderId: decision.workOrderId,
            threadId: ev.threadId, title: decision.title, targetRepoRoot: decision.repoRoot,
            error: lastDispatchErr || 'Dispatch hook failed',
          }, this.logger);
        }
        this.logger.warn('Dispatch failed; leaving event unacknowledged for retry', meta);
        return;
      }
    }

    this.finishEvent(ev, outcome);
  }
}

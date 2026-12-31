import { errMsg } from './env';
import { isClosedFeedbackStatus, isUnconfirmedObservation } from '@shipbox/core';
import { isTerminalWorkOrderStatus, transitionWorkOrder } from './work-order-transitions';
import { isSplitParent } from './work-order-split-schedule';
import { DAEMON_REPLY_AUTHOR, OWNER_REPLY_AUTHOR, type InboxAdminClient } from './inbox-client';
import { rememberDeletion } from './forget';
import { reopenForAnswer } from './requirement-handoff';
import { emitSelfHealIncident } from './self-heal';
import { applyReportedStatus, canCloudStatusOverwriteLocal, collectWorkOrderThreadIds, isPendingInitialIntake, resolveCloudClosure, resolveCloudClosureCommit, sameExecution } from './work-order-state';
import { verifyExternalCommitResolution } from './external-resolution';
import type { ExecCmdFn } from './exec';
import { resolveHomeDir } from './env';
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
  readonly homeDir?: string;
  readonly execCmd?: ExecCmdFn;
  readonly resolveRepoRoot?: (appId: string) => string | null;
  readonly resolveDeploymentCheck?: (appId: string) => string | null;
  readonly inbox?: InboxAdminClient | null;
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
  private readonly queues = new Map<string, Promise<void>>();
  private readonly received = new Map<number, boolean>();
  private readonly ctx: DaemonPluginContext;

  constructor(private readonly opts: PluginBusOptions) {
    this.ctx = { store: opts.store, logger: opts.logger, dryRun: !!opts.dryRun };
  }

  enqueue(event: DaemonEvent): Promise<void> {
    const { id, appId } = event;
    if (!this.ctx.dryRun) this.received.set(id, false);
    const previous = this.queues.get(appId) ?? Promise.resolve();
    const task = previous.then(() => this.process(event));
    // The caller observes failures. The next item on this app's queue may still run.
    const tail = task.catch(() => {}).finally(() => {
      if (this.queues.get(appId) === tail) this.queues.delete(appId);
    });
    this.queues.set(appId, tail);
    return task;
  }

  async drain(): Promise<void> {
    while (this.queues.size) await Promise.all(this.queues.values());
  }

  private async process(event: DaemonEvent) {
    const { store, dryRun } = this.ctx;
    const { id, eventType, appId, threadId } = event;
    if (!store.hasProcessedEvent(id)) {
      const outcome = await this.handle(event);
      if (dryRun || !outcome) return;
      store.markEventProcessed({ eventId: id, eventType, appId, threadId, outcome });
    }
    if (dryRun) return;
    // Only acknowledge the completed prefix. A thrown exception leaves its original
    // entry pending. A replay updates that same entry, including across app queues.
    this.received.set(id, true);
    let firstPending = Infinity;
    for (const [n, done] of this.received) if (!done && n < firstPending) firstPending = n;
    const cursor = store.getCursor(this.opts.appIdFilter);
    let next = cursor;
    for (const n of this.received.keys()) {
      if (n >= firstPending) continue;
      this.received.delete(n);
      if (n > next) next = n;
    }
    if (next > cursor) store.setCursor(next, this.opts.appIdFilter);
  }

  private async call<T>(plugin: DaemonPlugin, hook: keyof DaemonPlugin, invoke: () => Promise<T>, errors?: string[]) {
    try { return await invoke(); }
    catch (error) {
      const message = `${plugin.name}.${hook}: ${errMsg(error)}`;
      this.ctx.logger.error('Plugin hook failed', { error: message });
      errors?.push(message);
    }
  }

  async notifyShipped(wo: WorkOrderRecord): Promise<void> {
    for (const p of this.opts.plugins) {
      if (p.onShipped) await this.call(p, 'onShipped', () => p.onShipped!(wo, this.ctx));
    }
  }

  private async syncStatus(ev: DaemonEvent): Promise<string> {
    const { store, dryRun } = this.ctx;
    const { threadId, payload } = ev;
    const reply = ev.eventType === 'feedback.replied';
    const ignored = reply ? `ignored:reply_role_${payload.role ?? 'non_reporter'}` : 'ignored:updated';
    // Our own reply event can precede HTTP 201. Its sender records the outcome.
    if (dryRun || (reply && (payload.author === DAEMON_REPLY_AUTHOR || payload.author === OWNER_REPLY_AUTHOR))) return ignored;
    const wo = store.findOpenWorkOrderForThread(ev.appId, threadId);
    if (!wo) return reply && payload.role === 'agent' && payload.status === 'needs_info' ? this.reopenAsked(ev, ignored) : ignored;
    const mapped = mapFeedbackToWorkOrderStatus(payload.status);
    const children = store.listChildWorkOrders(wo.id);
    if (!reply && payload.kind === 'requirement' && isSplitParent(store, wo, children)) return 'ignored:split_parent';
    const hasOpenChildren = children.some(child => !isTerminalWorkOrderStatus(child.status));
    const threads = collectWorkOrderThreadIds(wo);
    let target = mapped;
    if (target === 'needs_info' && (wo.status === 'coordinating' || hasOpenChildren)) return 'ignored:split_parent';
    if (mapped === 'shipped' || mapped === 'dropped') {
      if (hasOpenChildren) return 'ignored:split_parent';
      // Replayed events can predate a new execution. Recheck all the threads before ending it.
      const inbox = this.opts.inbox ?? null;
      const hint = inbox && wo.executionEpoch ? undefined : { threadId, status: payload.status };
      target = await resolveCloudClosure(store, wo, inbox, hint);
      if (!target || !sameExecution(wo, store.getWorkOrder(wo.id))) return 'ignored:still_open';
    } else if (threadId !== threads[0]) {
      return 'ignored:secondary_thread_updated';
    } else if (!reply && (payload.kind === 'requirement'
      || (payload.kind === 'feedback' && payload.previousKind === 'requirement'))) {
      const requirement = payload.kind === 'requirement';
      const status = requirement
        ? (wo.status === 'in_progress' ? wo.status : 'collected')
        : mapped ?? (wo.status === 'collected' ? 'needs_human' : wo.status);
      transitionWorkOrder(store, {
        id: wo.id, appId: wo.appId, title: wo.title, status,
        kind: requirement ? 'requirement' : 'feedback', track: requirement ? 'C' : wo.track === 'C' ? 'B' : wo.track,
        workerError: requirement ? null : undefined,
      }, { expectedEpoch: wo.executionEpoch });
      return requirement ? `synced:${status}` : `synced:feedback:${status}`;
    }
    if (!target || (reply && (target === 'in_progress' || target === wo.status))) return ignored;
    if (!canCloudStatusOverwriteLocal(wo.status, target, wo.kind)) return ignored;
    let verified: { resolutionKind?: import('./types').ResolutionKind; commitSha?: string | null } | undefined;
    if (target === 'shipped') {
      const payloadCommit = typeof payload.resolvedCommit === 'string' ? payload.resolvedCommit : null;
      const resolvedCommit = await resolveCloudClosureCommit(threads, this.opts.inbox ?? null, payloadCommit);
      const res = await verifyExternalCommitResolution({
        appId: wo.appId,
        repoRoot: this.opts.resolveRepoRoot?.(wo.appId) ?? null,
        resolvedCommit,
        deploymentCheckCommand: this.opts.resolveDeploymentCheck?.(wo.appId) ?? null,
        homeDir: this.opts.homeDir ?? resolveHomeDir(),
        execCmd: this.opts.execCmd,
        fallback: 'cloud_resolved',
      });
      if (!sameExecution(wo, store.getWorkOrder(wo.id))) return 'ignored:still_open';
      verified = res;
    }
    const updated = applyReportedStatus(store, wo, target, 'cloud_resolved', undefined, verified);
    if (target === 'shipped') await this.notifyShipped(updated);
    return target === 'shipped' ? 'shipped' : `synced:${target}`;
  }

  /** Someone asked the reporter a question about finished work, from the CLI or MCP. */
  private async reopenAsked({ appId, threadId }: DaemonEvent, ignored: string): Promise<string> {
    const { store, logger } = this.ctx;
    const inbox = this.opts.inbox ?? null;
    const wo = store.findWorkOrderForThread(appId, threadId);
    if (!wo || !isTerminalWorkOrderStatus(wo.status) || wo.parentId || collectWorkOrderThreadIds(wo)[0] !== threadId
      || store.listChildWorkOrders(wo.id).length) return ignored;
    // A replayed event can predate a later closure.
    const feedback = await inbox?.getFeedback(threadId);
    const question = feedback?.messages?.findLast(m => m.role === 'agent');
    if (!feedback || isClosedFeedbackStatus(feedback.status) || !question || !sameExecution(wo, store.getWorkOrder(wo.id))) return ignored;
    await reopenForAnswer({
      store, inbox, logger, flushNow: true, workOrder: wo, threadId, question: { body: question.body, quickReplies: question.quickReplies ?? [] },
    });
    return 'synced:needs_info';
  }

  private async handle(ev: DaemonEvent): Promise<string | null> {
    const { eventType, payload, appId, threadId } = ev;
    const { store, logger, dryRun } = this.ctx;
    const { plugins, inbox } = this.opts;
    if (eventType === 'feedback.deleted') {
      if (!dryRun) rememberDeletion(store, ev);
      return 'deleted';
    }
    if (eventType === 'feedback.updated' || (eventType === 'feedback.replied' && payload.role !== 'reporter')) {
      return this.syncStatus(ev);
    }
    if (eventType === 'feedback.created') {
      const confirmed = !!payload.confirmedAt;
      if (!confirmed && store.hasProcessedThreadEvent(eventType, appId, threadId)) return 'ignored:duplicate_created';
      const existing = store.findWorkOrderForThread(appId, threadId);
      if (confirmed && existing?.status === 'dropped' && payload.source === 'delegated') {
        // A human claimed a dismissed legacy thread. Keep prior work for review.
        if (!dryRun) applyReportedStatus(store, existing, 'needs_human', 'cloud_resolved');
        return 'synced:needs_human';
      }
      if (existing && !isPendingInitialIntake(existing)) return 'ignored:duplicate_created';
    }

    // Legacy events have no source. On transport errors the stream replays from the last acknowledged event.
    const feedback = await inbox?.getFeedback(threadId);
    if (inbox && !feedback) return 'ignored:missing_feedback';
    if (isUnconfirmedObservation(feedback ?? payload)) return 'ignored:observation';
    const latest = feedback?.messages?.at(-1);
    const superseded = latest && (payload.messageId ? payload.messageId !== latest.id
      : Date.parse(latest.createdAt) > Date.parse(ev.createdAt));
    // Live workers receive individual replies. New triage reads the whole conversation once.
    const forward = superseded && eventType === 'feedback.replied' && store.findOpenWorkOrderForThread(appId, threadId)?.activeRunId;
    if (isClosedFeedbackStatus(feedback?.status) || (superseded && !forward)) return 'ignored:superseded_message';

    const ctx = { ...this.ctx, feedback };
    for (const p of plugins) {
      if (p.onFeedbackReceived) await this.call(p, 'onFeedbackReceived', () => p.onFeedbackReceived!(ev, ctx));
    }

    const errors: string[] = [];
    const retry = (decision?: TriageDecision) => {
      if (!dryRun) emitSelfHealIncident(this.opts.onIncident, {
        kind: 'plugin_hook_failed', appId, threadId, workOrderId: decision?.workOrderId,
        title: decision?.title, targetRepoRoot: decision?.repoRoot, error: errors.at(-1)!,
      }, logger);
      return null;
    };
    let decision: TriageDecision | null | undefined;
    for (const p of plugins) {
      if (!p.triage) continue;
      decision = await this.call(p, 'triage', () => p.triage!(ev, ctx), errors);
      if (decision) break;
    }
    if (!decision) return errors.length ? retry() : 'no_decision';
    if (decision.action !== 'dispatch') return `triage:${decision.action}`;

    errors.length = 0;
    let outcome: string | undefined;
    for (const p of plugins) {
      if (!p.dispatch) continue;
      const result = await this.call(p, 'dispatch', () => p.dispatch!(decision, ev, ctx), errors);
      if (result?.outcome) outcome = `dispatch:${result.outcome}`;
    }
    return outcome ?? (errors.length ? retry(decision) : 'triage:dispatch');
  }
}

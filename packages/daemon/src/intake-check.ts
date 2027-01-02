import { projectResearch } from './project-research';
import { RELEASE_INSTRUCTIONS, reviewRelease, reviewTarget, withCheckCheckout } from './release-review';
import { isClosedFeedbackStatus, isUnconfirmedObservation, reporterNote } from '@shipbox/core';
import type { WorkOrderRecovery } from './client';
import { closeWorkOrderAndSyncCloud } from './cloud-outbox';
import { errMsg } from './env';
import { listErrorFamilies, type ErrorFamily } from './error-families';
import { extractErrorConclusion, formatErrorPrecedentsBlock, listErrorPrecedents } from './error-precedents';
import { defaultExecCmd } from './exec';
import { AgentResponseFailureError, sumCostCny, type ExecutionResolverFn } from './execution';
import { cleanOneLine, fetchThreadImageBlocks } from './feedback-media';
import { queueLinkedFeedback } from './linked-secondary';
import { formatReporterNotes, noteText } from './operator-notes';
import type { InboxAdminClient } from './inbox-client';
import {
  captureCheckOrderSnapshot, CHECK_BUDGET_SHARE, checksEnabled, DAILY_CHECKS, DAILY_ERROR_CHECKS, DAY,
  hasOrderChangedSinceCheck, isCheckEvent, isOutage, MAX_AGE_MS, planCheck, STALE_CHECK_REASON, waitAfter,
  type CheckOrderSnapshot,
} from './intake-check-plan';
import {
  asWork, buildCheckPrompt, CHECK_INSTRUCTIONS, combineVerdicts, evidenceHolds, formatEvidence, needsSecondCheck, readCheckVerdict,
  type CheckSubject, type CheckVerdict,
} from './intake-check-protocol';
import { claimInput, errorFamilyId, errorOrders, isErrorOrder, scanInputs, type IntakeSourcesOptions, type NewInput } from './intake-sources';
import { safeText } from './intake-step';
import type { AcpWorkerManager } from './plugin-acp-worker';
import { selectWorkerModel } from './policy';
import { runReadOnlyAgent, type ReadOnlyAgentUsage } from './readonly-agent';
import { DAILY_BUDGET_FACTOR, faultKey, heldByDailyLimit } from './recovery-plan';
import { parkForOwner, isPersonReport } from './requirement-handoff';
import { languageRule } from './worker-protocol';
import type { ResolvedDaemonPolicy, SelfHealIncident, WorkOrderEventKind, WorkOrderRecord } from './types';
import { triggerWorkOrderAcpWorker, type OrderAction } from './work-order-actions';
import { collectWorkOrderThreadIds, isMergeableWorkOrder, resolvePrimaryThreadId, sameExecution } from './work-order-state';
import { ExecutionOwnershipError, transitionWorkOrder, updateWorkOrderMetadata } from './work-order-transitions';
import { Git, resolveLatestMainTarget } from './worktree';

const MINUTE = 60_000;
const SCAN_MS = 5 * MINUTE;
const TIMEOUT_MS = 8 * MINUTE;
const IDLE_MS = 3 * MINUTE;
const MAX_OPEN_ORDERS = 40;
const MAX_OTHER_ERRORS = 40;
const REPRODUCE = '先复现问题。能复现就修复并验证，不能复现就说明依据，不改代码。';

export interface IntakeCheckOptions extends Omit<OrderAction, 'workOrderId' | 'inbox'>, Omit<IntakeSourcesOptions, 'store' | 'logger'> {
  readonly homeDir: string;
  readonly inbox: InboxAdminClient;
  readonly listApps: () => readonly string[];
  readonly workerManager: AcpWorkerManager;
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly resolvePolicy: (appId: string) => ResolvedDaemonPolicy;
  readonly resolveRepoRoot: (appId: string) => string | null;
  /** True while the daemon stops or drains. */
  readonly paused: () => boolean;
  /** Self-heal. Resolves to false if it wants to hear about the order again later. */
  readonly onExhausted?: (incident: SelfHealIncident) => Promise<boolean>;
  /** When Shipbox was last repaired for this fault. */
  readonly repairedAt?: (fault: string) => number | null;
}

type Due = { readonly rank: number; readonly at: number; readonly appId: string }
  & ({ readonly order: WorkOrderRecord; readonly action: 'check' | 'start' | 'verify' } | { readonly input: NewInput });
type Reply = { readonly model: string; readonly accountSlot: number | null; readonly sessionId: string | null; readonly costCny: number | null };
type ActiveCheck = { readonly snapshot: CheckOrderSnapshot; readonly controller: AbortController };

/** The order or its conversation moved on while the agent was reading. The answer belongs to the old state. */
class InputChangedError extends Error {}

export class IntakeCheck {
  private job: { readonly id: string; readonly done: Promise<void> } | null = null;
  private readonly abort = new AbortController();
  private readonly activeChecks = new Map<string, ActiveCheck>();
  private readonly inputs = new Map<string, readonly NewInput[]>();
  private scannedAt = -Infinity;
  private readonly heldUntil = new Map<string, number>();
  private readonly outages = new Map<string, { until: number; failures: number }>();
  private readonly reported = new Set<string>();
  private readonly unsubStore: () => void;

  constructor(private readonly opts: IntakeCheckOptions) {
    this.unsubStore = opts.store.onWorkOrderChange(id => this.handleOrderChange(id));
  }

  /** Cancel an in-flight regular intake check for this order without touching release-review checks. */
  cancelOrder(workOrderId: string, reason = STALE_CHECK_REASON): boolean {
    const active = this.activeChecks.get(workOrderId);
    if (!active || active.controller.signal.aborted) return false;
    active.controller.abort(new InputChangedError(reason));
    return true;
  }

  private handleOrderChange(workOrderId: string): void {
    const active = this.activeChecks.get(workOrderId);
    if (!active || active.controller.signal.aborted) return;
    if (hasOrderChangedSinceCheck(this.opts.store, active.snapshot, this.opts.store.getWorkOrder(workOrderId))) {
      this.cancelOrder(workOrderId, STALE_CHECK_REASON);
    }
  }

  /** The next step as a console should show it. */
  view(wo: WorkOrderRecord): WorkOrderRecovery | null {
    if (wo.status !== 'needs_human' && wo.status !== 'ready_review') return null;
    const policy = this.opts.resolvePolicy(wo.appId);
    if (wo.status === 'ready_review') {
      const target = reviewTarget(this.opts, wo);
      if (!target) return null;
      const active = this.job?.id === wo.id;
      const failed = this.opts.store.listWorkOrderEvents(wo.id).findLast(e => e.runId === target.run.runId && isCheckEvent(e))?.kind === 'check_failed';
      const step: WorkOrderRecovery = { cause: 'deploy_unknown', action: 'check', attempt: 0, nextAt: null, state: active ? 'checking' : 'scheduled' };
      if (!active && failed) return { ...step, state: 'stopped', action: null, reason: 'unverifiable' };
      return !active && this.overDailyLimit(wo.appId, policy, 'other') ? heldByDailyLimit(step) : step;
    }
    const step = this.plan(wo, policy);
    if (step?.action === 'check' && this.job?.id === wo.id) return { ...step, state: 'checking', nextAt: null };
    return step?.action && this.overDailyLimit(wo.appId, policy, step.action === 'check' && (isErrorOrder(wo) ? 'error' : 'other')) ? heldByDailyLimit(step) : step;
  }

  /** `check` is what the next check would look at, or false if the order was checked and only has to start. */
  private overDailyLimit(appId: string, { dispatch }: ResolvedDaemonPolicy, check: 'error' | 'other' | false) {
    const { runs } = this.opts.store;
    const since = new Date(Date.now() - DAY).toISOString();
    if (runs.automaticCostSince(since) >= dispatch.recoverBudgetCny * DAILY_BUDGET_FACTOR * CHECK_BUDGET_SHARE) return true;
    const checks = check ? runs.checksSince(appId, since) : [];
    return checks.length >= DAILY_CHECKS || (check === 'error' && checks.filter(id => isErrorOrder({ id })).length >= DAILY_ERROR_CHECKS);
  }

  /** A repair of Shipbox gives each order that gave up with that fault one more check. */
  private plan(wo: WorkOrderRecord, policy: ResolvedDaemonPolicy): WorkOrderRecovery | null {
    const { store, repairedAt } = this.opts;
    const step = planCheck(store, wo, policy, Date.now());
    if (step?.reason !== 'attempts' || !repairedAt) return step;
    const last = store.listWorkOrderEvents(wo.id).at(-1)!;
    const at = repairedAt(faultKey(wo.appId, step, last.error));
    const { reason: _reason, ...rest } = step;
    return at && at > Date.parse(last.createdAt) ? { ...rest, state: 'scheduled', action: 'check', nextAt: new Date(at).toISOString() } : step;
  }

  /** Start at most one check or one confirmed order. It continues in the background, so the reconcile cycle never waits for it. */
  async runOnce(): Promise<string | null> {
    const { store, workerManager, paused, resolvePolicy, resolveRepoRoot } = this.opts;
    if (paused() || this.job) return null;
    const apps = this.opts.listApps().filter(app => checksEnabled(resolvePolicy(app)) && resolveRepoRoot(app));
    if (!apps.length) return null;
    if (Date.now() - this.scannedAt >= SCAN_MS) {
      this.scannedAt = Date.now();
      this.inputs.clear();
      for (const app of apps) this.inputs.set(app, await scanInputs(this.opts, app, Date.now()));
    }
    for (const item of this.due(apps)) {
      const { appId } = item;
      const policy = resolvePolicy(appId);
      const starts = 'order' in item && item.action === 'start';
      if (!workerManager.canStart(appId, store)) continue;
      if (!starts && (this.outages.get(policy.dispatch.runner)?.until ?? 0) > Date.now()) continue;
      const error = 'order' in item ? isErrorOrder(item.order) : item.input.kind === 'error';
      if (this.overDailyLimit(appId, policy, !starts && (error ? 'error' : 'other'))) continue;
      const order = 'order' in item ? item.order : await this.claim(item.input);
      // The claim took time. Someone may have acted on the order since.
      if (!order || paused() || this.job || !sameExecution(order, store.getWorkOrder(order.id))) continue;
      const work = starts ? this.start(order) : 'order' in item && item.action === 'verify'
        ? this.verifyRelease(order) : this.check(order);
      const done = work.catch(error => {
        this.heldUntil.set(order.id, Date.now() + 10 * MINUTE);
        this.opts.logger.warn('Automatic check could not finish', { workOrderId: order.id, error: errMsg(error) });
      }).finally(() => { this.job = null; });
      this.job = { id: order.id, done };
      return order.id;
    }
    return null;
  }

  async settle() { await this.job?.done; }

  async dispose() {
    this.unsubStore();
    this.abort.abort(new Error('Interrupted by previous daemon shutdown'));
    await this.settle();
  }

  private due(apps: readonly string[]): Due[] {
    const { store, resolvePolicy } = this.opts;
    const now = Date.now();
    const found: Due[] = [];
    for (const appId of apps) {
      const policy = resolvePolicy(appId);
      let errorWaits = false;
      for (const order of store.listOpenWorkOrders(appId)) {
        if ((this.heldUntil.get(order.id) ?? 0) > now) continue;
        if (reviewTarget(this.opts, order)) {
          found.push({ order, action: 'verify', appId, at: Date.parse(order.updatedAt), rank: 0 });
          continue;
        }
        const step = this.plan(order, policy);
        if (step?.reason === 'attempts') this.escalate(order, step);
        errorWaits ||= step?.action === 'check' && isErrorOrder(order);
        if (step?.action !== 'check' && step?.action !== 'start') continue;
        const at = Date.parse(step.nextAt!);
        if (at <= now) found.push({ order, action: step.action, appId, at, rank: step.action === 'start' ? 0 : isErrorOrder(order) ? 3 : 1 });
      }
      for (const input of this.inputs.get(appId) ?? []) {
        // Its check may show that the next error has the same cause. Until then that error gets no order.
        if (input.kind === 'error' && errorWaits) continue;
        found.push({ input, appId, at: input.at, rank: input.kind === 'finding' ? 2 : 3 });
      }
    }
    return found.sort((a, b) => a.rank - b.rank || a.at - b.at);
  }

  private async claim(input: NewInput) {
    this.inputs.set(input.appId, (this.inputs.get(input.appId) ?? []).filter(item => item !== input));
    return claimInput(this.opts, input).catch(error => {
      this.opts.logger.warn('Could not open an order for a new input', { appId: input.appId, error: errMsg(error) });
      return null;
    });
  }

  private escalate(wo: WorkOrderRecord, step: WorkOrderRecovery) {
    const { onExhausted, store, resolveRepoRoot, logger } = this.opts;
    const last = store.listWorkOrderEvents(wo.id).at(-1);
    const key = `${wo.id}:${last?.id}`;
    if (!onExhausted || this.reported.has(key) || (this.heldUntil.get(wo.id) ?? 0) > Date.now()) return;
    this.reported.add(key);
    void onExhausted({
      kind: 'recovery_exhausted', appId: wo.appId, workOrderId: wo.id, threadId: wo.primaryThreadId, title: wo.title,
      targetRepoRoot: resolveRepoRoot(wo.appId), error: last?.error ?? '自动核查未成功', fault: faultKey(wo.appId, step, last?.error ?? null),
    }).catch(error => {
      logger.warn('Self-heal could not take over a check', { workOrderId: wo.id, error: errMsg(error) });
      return false;
    }).then(accepted => {
      if (accepted) return;
      this.reported.delete(key);
      this.heldUntil.set(wo.id, Date.now() + 30 * MINUTE);
    });
  }

  private async start(order: WorkOrderRecord) {
    const { started } = await triggerWorkOrderAcpWorker({
      ...this.opts, workOrderId: order.id, trigger: 'check', background: true,
    });
    if (!started) throw new Error('The worker did not start');
  }

  private record(order: WorkOrderRecord, kind: WorkOrderEventKind, reply: Reply | null, fields: { summary?: string; error?: string } = {}) {
    if (!this.opts.store.getWorkOrder(order.id)) return;
    this.opts.store.recordWorkOrderEvent({
      workOrderId: order.id, kind, fromStatus: order.status, toStatus: order.status, model: reply?.model ?? null,
      accountSlot: reply?.accountSlot ?? null, acpSessionId: reply?.sessionId ?? null, costCny: reply?.costCny ?? null,
      summary: fields.summary?.slice(0, 600) ?? null, error: fields.error?.slice(0, 600) ?? null, createdAt: new Date().toISOString(),
    });
  }

  private async verifyRelease(order: WorkOrderRecord) {
    this.heldUntil.set(order.id, Date.now() + SCAN_MS);
    const subject = await this.subject(order);
    if (subject) await reviewRelease(this.opts, order,
      (cwd, context) => this.ask(subject, cwd, context), () => this.assertUnchanged(order, subject));
  }

  private throwIfAborted(signal: AbortSignal) {
    if (!signal.aborted) return;
    if (signal.reason instanceof InputChangedError) throw signal.reason;
    if (this.abort.signal.aborted) throw this.abort.signal.reason ?? new Error('Interrupted by previous daemon shutdown');
    throw new InputChangedError(STALE_CHECK_REASON);
  }

  private async check(order: WorkOrderRecord) {
    const { resolvePolicy, resolveRepoRoot, logger } = this.opts;
    const { dispatch } = resolvePolicy(order.appId);
    const repoRoot = resolveRepoRoot(order.appId);
    if (!repoRoot) throw new Error('No repository is bound to this app');
    const controller = new AbortController();
    const onShutdown = () => controller.abort(this.abort.signal.reason ?? new Error('Interrupted by previous daemon shutdown'));
    if (this.abort.signal.aborted) onShutdown();
    else this.abort.signal.addEventListener('abort', onShutdown, { once: true });
    const active: ActiveCheck = { snapshot: captureCheckOrderSnapshot(this.opts.store, order), controller };
    this.activeChecks.set(order.id, active);
    try {
      const subject = await this.subject(order);
      // Closed in the inbox. The reconciler ends the order.
      if (!subject) return void this.heldUntil.set(order.id, Date.now() + 10 * MINUTE);
      if (controller.signal.aborted || hasOrderChangedSinceCheck(this.opts.store, active.snapshot, this.opts.store.getWorkOrder(order.id))) return;
      let reply: Reply | null = null;
      const mergeUsage = (usage: ReadOnlyAgentUsage) => {
        reply = {
          model: usage.model || reply?.model || '',
          accountSlot: usage.accountSlot ?? reply?.accountSlot ?? null,
          sessionId: usage.sessionId ?? reply?.sessionId ?? null,
          costCny: sumCostCny(reply?.costCny, usage.costCny),
        };
      };
      this.record(order, 'check_started', null);
      logger.info('Automatic check started', { workOrderId: order.id, appId: order.appId });
      try {
        const repo = new Git(repoRoot, this.opts.execCmd ?? defaultExecCmd);
        const target = await resolveLatestMainTarget(repo, await repo.main(await repo.branch() ?? ''));
        if (!target) throw new Error('Cannot find the main branch');
        this.throwIfAborted(controller.signal);
        const sha = target.sha;
        const verdict = await withCheckCheckout(repo, this.opts.homeDir, order.id, sha, async checkout => {
          const ask = async () => {
            this.throwIfAborted(controller.signal);
            const answer = await this.ask(subject, checkout.cwd, undefined, controller.signal, mergeUsage);
            mergeUsage(answer);
            this.throwIfAborted(controller.signal);
            if (await checkout.status() !== '' || await checkout.rev() !== sha) throw new Error('核查时改动了代码副本，结论作废');
            const found = readCheckVerdict(answer.text);
            const held = found.verdict !== 'rejected'
              || await evidenceHolds(found.evidence, file => checkout.output('cat-file', 'blob', `${sha}:${file}`));
            return held ? found : asWork(found);
          };
          const first = await ask();
          if (!needsSecondCheck(first)) return first;
          await this.assertUnchanged(order, subject, active);
          return combineVerdicts(first, await ask());
        });
        await this.assertUnchanged(order, subject, active);
        if (this.activeChecks.get(order.id) === active) this.activeChecks.delete(order.id);
        await this.apply(order, subject, verdict, reply!);
        this.outages.delete(dispatch.runner);
      } catch (error) {
        if (error instanceof AgentResponseFailureError) {
          mergeUsage({ model: error.model, accountSlot: error.accountSlot, sessionId: error.sessionId, costCny: error.costCny });
        }
        const staleCancel = controller.signal.reason instanceof InputChangedError
          || error instanceof InputChangedError
          || error instanceof ExecutionOwnershipError;
        if (staleCancel) {
          const reason = controller.signal.reason instanceof InputChangedError ? errMsg(controller.signal.reason)
            : error instanceof InputChangedError ? errMsg(error) : STALE_CHECK_REASON;
          this.record(order, 'check_cancelled', reply, { summary: reason });
          logger.info('Automatic check cancelled', { workOrderId: order.id, reason });
          return;
        }
        const message = this.abort.signal.aborted ? errMsg(this.abort.signal.reason) : errMsg(error);
        this.record(order, 'check_failed', reply, { error: message });
        if (isOutage(message)) {
          const failures = (this.outages.get(dispatch.runner)?.failures ?? 0) + 1;
          this.outages.set(dispatch.runner, { failures, until: Date.now() + waitAfter(message, failures) });
        }
        logger.warn('Automatic check failed', { workOrderId: order.id, error: message });
      }
    } finally {
      this.abort.signal.removeEventListener('abort', onShutdown);
      if (this.activeChecks.get(order.id) === active) this.activeChecks.delete(order.id);
    }
  }

  /** What the agent gets to see, or null if the input is already settled in the inbox. */
  private async subject(order: WorkOrderRecord): Promise<CheckSubject | null> {
    const { store, inbox } = this.opts;
    const threadId = resolvePrimaryThreadId(order);
    const shared = {
      order,
      notes: store.operatorNotes.list(order.id).slice(-5).map(note =>
        (note.origin === 'merge' ? '系统合并记录：' : '负责人补充：') + noteText({ ...note, body: cleanOneLine(note.body, 500) })),
      reporterNotes: formatReporterNotes(store.operatorNotes.pending(order.id).filter(note => note.sourceThreadId).slice(-5)
        .map(note => ({ ...note, body: cleanOneLine(note.body, 500) }))),
      // An order that nobody has checked yet may turn out to be wrong, and would take this one with it.
      openOrders: store.listOpenWorkOrders(order.appId).filter(o => o.id !== order.id && isMergeableWorkOrder(o)
        && (o.triageRoute === 'auto_acp' || store.runs.list(o.id).length > 0)).slice(0, MAX_OPEN_ORDERS),
    };
    if (isErrorOrder(order)) {
      const familyId = errorFamilyId(order);
      const { items, partial } = await listErrorFamilies(inbox.errors!, [order.appId]);
      const family = items.find(item => item.id === familyId);
      if (!family) {
        if (partial) throw new Error('The error list is incomplete');
        transitionWorkOrder(store, { ...head(order), status: 'dropped', triageReason: '错误已在收件箱关闭' }, { expectedEpoch: order.executionEpoch });
        return null;
      }
      const previous = errorOrders(store, familyId).filter(o => o.id !== order.id).slice(-3);
      const priorSet = listErrorPrecedents(store, order.appId, {
        excludeWorkOrderId: order.id,
        excludeFamilyId: familyId,
        query: [order.title, family.title, family.errorName, ...family.routes].filter(Boolean).join(' '),
        maxPrecedents: 10,
        maxMutes: 8,
      });
      const priorErrorCases = formatErrorPrecedentsBlock(priorSet, {
        heading: '同类报错的既往处理记录（同项目其他报错，代码可能已变，请先对照再看码核实）：',
      });
      return {
        ...shared, feedback: null, error: { family, detail: await inbox.errors!.getError(family.fingerprint) },
        otherErrors: this.uncheckedErrors(order.appId, items.filter(item => item.id !== familyId)),
        earlier: previous.map(o => [o.status, extractErrorConclusion(o) || o.triageSummary].filter(Boolean).join(' · ')),
        priorErrorCases: priorErrorCases || undefined,
      };
    }
    const feedback = threadId ? await inbox.getFeedback(threadId) : null;
    if (threadId && !feedback) throw new Error('The report is not in the inbox');
    if (isClosedFeedbackStatus(feedback?.status)) return null;
    return {
      ...shared, feedback,
      earlier: store.listWorkOrderEvents(order.id).filter(e => e.kind === 'check_completed' || e.kind === 'shipped').slice(-3).flatMap(e => e.summary ?? []),
    };
  }

  private uncheckedErrors(appId: string, families: readonly ErrorFamily[]) {
    const policy = this.opts.resolvePolicy(appId);
    return families.filter(family => Date.now() - Date.parse(family.lastSeenAt) <= MAX_AGE_MS).flatMap(family => {
      const order = errorOrders(this.opts.store, family.id).at(-1) ?? null;
      const step = order && this.plan(order, policy);
      return !order || (step && step.cause !== 'confirmed') ? [{ family, order }] : [];
    }).slice(0, MAX_OTHER_ERRORS);
  }

  private async ask(
    { order, ...rest }: CheckSubject,
    cwd: string,
    release?: string,
    signal: AbortSignal = this.abort.signal,
    onPartialUsage?: (usage: ReadOnlyAgentUsage) => void,
  ) {
    const { homeDir, inbox, logger, executionResolver } = this.opts;
    const { dispatch, triage, hooksModule } = this.opts.resolvePolicy(order.appId);
    signal.throwIfAborted();
    const evidence = release ?? await projectResearch({ stage: 'check', homeDir, order, feedback: rest.feedback, hooksModule, logger });
    signal.throwIfAborted();
    const media = triage.includeScreenshot && rest.feedback
      ? await fetchThreadImageBlocks(inbox, rest.feedback.id, rest.feedback, logger, { maxImages: 4 }).catch(() => null) : null;
    signal.throwIfAborted();
    return runReadOnlyAgent({
      runner: dispatch.runner, runnerCommand: dispatch.runnerCommand, appId: order.appId, cwd, homeDir, executionResolver,
      model: selectWorkerModel(dispatch, { track: 'B', workerTier: 'standard' }), systemPrompt: `${release ? RELEASE_INSTRUCTIONS : CHECK_INSTRUCTIONS}\n${languageRule(dispatch.language)}`,
      blocks: [{ type: 'text', text: [buildCheckPrompt({ order, ...rest }), evidence].filter(Boolean).join('\n\n') }, ...(media?.imageBlocks ?? [])],
      timeoutMs: TIMEOUT_MS, idleTimeoutMs: IDLE_MS, signal, onPartialUsage, logger,
    });
  }

  private async assertUnchanged(before: WorkOrderRecord, { feedback }: CheckSubject, active?: ActiveCheck) {
    if (active) this.throwIfAborted(active.controller.signal);
    const { store, inbox } = this.opts;
    const fresh = feedback && await inbox.getFeedback(feedback.id);
    const latest = store.getWorkOrder(before.id);
    const lastMessage = (thread: typeof feedback | undefined) => thread?.messages?.findLast(message => message.role !== 'system')?.id;
    const localChanged = active
      ? hasOrderChangedSinceCheck(store, active.snapshot, latest)
      : !sameExecution(before, latest) || latest.updatedAt !== before.updatedAt;
    if (localChanged
      || (feedback && (fresh?.status !== feedback.status || fresh.confirmedAt !== feedback.confirmedAt || lastMessage(fresh) !== lastMessage(feedback)))) {
      throw new InputChangedError(STALE_CHECK_REASON);
    }
  }

  private async apply(order: WorkOrderRecord, { feedback, openOrders, otherErrors = [] }: CheckSubject, answer: CheckVerdict, reply: Reply) {
    const { store, inbox, logger } = this.opts;
    // A person vouched for it, or it was closed before and came back. A worker looks at it.
    const vouched = Boolean(feedback?.confirmedAt) || store.listWorkOrderEvents(order.id).some(event => event.kind === 'reopened');
    const target = answer.verdict === 'duplicate' && openOrders.find(o => o.id === answer.duplicateOf);
    const found = (answer.verdict === 'rejected' && vouched) || (answer.verdict === 'duplicate' && !target) ? asWork(answer) : answer;
    const evidence = formatEvidence(found.evidence);
    const facts = {
      nextStep: null, workerError: null, triageModel: reply.model,
      triageCostCny: sumCostCny(order.triageCostCny, reply.costCny), updatedAt: new Date().toISOString(),
    };
    /** The verdict, its cost and its evidence are stored together with the change it causes. */
    const conclude = (label: string, patch: Parameters<typeof updateWorkOrderMetadata>[2]) => store.atomic(() => {
      const covering = target || order;
      if (target && isErrorOrder(order)) store.coverError(errorFamilyId(order), target.id);
      const joined = otherErrors.filter(other => found.sameCause.includes(other.family.id) && this.cover(other, covering));
      // The last scan still lists them as errors without an order.
      if (joined.length) this.scannedAt = -Infinity;
      const triageReason = `[核查] ${label}：${found.summary}${joined.length ? `（另有 ${joined.length} 种报错同因，已并入）` : ''}`;
      const saved = updateWorkOrderMetadata(store, order.id, { ...facts, triageReason, ...patch }, order.executionEpoch);
      this.record(order, 'check_completed', reply, { summary: [triageReason, evidence].filter(Boolean).join('\n') });
      return saved;
    });
    const close = { store, inbox, flushNow: true, logger };
    const accept = async () => {
      // If this fails, the next scan repeats it.
      if (feedback && isUnconfirmedObservation(feedback)) await inbox.reviewObservation?.(feedback.id, 'confirm').catch(() => false);
    };

    if (found.verdict === 'rejected') {
      const note = feedback && isPersonReport(feedback) ? safeText(found.reply ?? undefined) ?? reporterNote('checkedNoChange') : `${found.summary}\n${evidence}`.slice(0, 2000);
      await closeWorkOrderAndSyncCloud({
        ...close, workOrder: order, status: 'dropped', triageSummary: `${found.summary}\n${evidence}`,
        beforeClose: () => { conclude('不属实', { triageRoute: 'ignore' }); },
        updateStatusPayload: { status: 'wontfix', resolutionNote: note },
      });
      return;
    }
    if (found.verdict === 'decision') {
      const brief = [
        `需要决定：${found.question}`, ...found.options.map((option, i) => `${i + 1}. ${option}`),
        found.recommendation && `建议：${found.recommendation}`, `背景：${found.summary}`, evidence,
      ].filter(Boolean).join('\n').slice(0, 2000);
      await parkForOwner({
        ...close, workOrder: { ...order, title: found.title }, beforeClose: () => { conclude('需要决定', {}); },
      }, { brief });
      return accept();
    }
    if (target) {
      if (this.link(order, target, feedback, () => conclude(`与 ${target.id} 重复`, { triageRoute: 'merge' }))) return accept();
      throw new InputChangedError('核查期间目标工单有更新，结论作废');
    }
    const confirmed = found.verdict === 'confirmed';
    conclude(confirmed ? '属实' : '未能证实，先复现', {
      title: found.title, track: found.track, triageRoute: 'auto_acp', workerTier: 'standard',
      triageSummary: [found.summary, evidence].filter(Boolean).join('\n'),
      acceptance: [!confirmed && REPRODUCE, found.acceptance].filter(Boolean).join('\n'),
    });
    await accept();
  }

  /** Let one order handle another error too. False if someone acted on that error's own order meanwhile. */
  private cover({ family, order }: NonNullable<CheckSubject['otherErrors']>[number], covering: WorkOrderRecord) {
    const { store } = this.opts;
    if (order) {
      const latest = store.getWorkOrder(order.id);
      if (!sameExecution(order, latest) || latest.updatedAt !== order.updatedAt) return false;
      transitionWorkOrder(store, {
        ...head(order), status: 'dropped', triageRoute: 'merge', triageReason: `[核查] 与 ${covering.id} 同因`, triageSummary: `已并入 ${covering.id}`,
      }, { expectedEpoch: order.executionEpoch });
    }
    store.coverError(family.id, covering.id);
    return true;
  }

  /** Move the report to the order that already covers it. False if that order moved on meanwhile. */
  private link(order: WorkOrderRecord, target: WorkOrderRecord, feedback: CheckSubject['feedback'], conclude: () => WorkOrderRecord) {
    const { store } = this.opts;
    try {
      store.atomic(() => {
        const note = `[已聚合 ${order.id}] ${conclude().triageReason}`;
        transitionWorkOrder(store, { ...head(order), status: 'dropped', triageSummary: `已并入 ${target.id}` }, { expectedEpoch: order.executionEpoch });
        for (const threadId of collectWorkOrderThreadIds(order)) {
          const linked = store.tryLinkThreadToWorkOrder(target.id, threadId, {
            appendTriageSummary: note, messageId: store.lastThreadMessageId(order.id, threadId) ?? undefined,
          });
          if (!linked) throw new InputChangedError('The target order moved on');
          if (linked.activeRunId) queueLinkedFeedback(store, linked, threadId, { feedback, summary: note });
        }
      });
      return true;
    } catch (error) {
      if (error instanceof InputChangedError) return false;
      throw error;
    }
  }
}

const head = ({ id, appId, title, track }: WorkOrderRecord) => ({ id, appId, title, track });

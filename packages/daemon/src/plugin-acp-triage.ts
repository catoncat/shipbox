import { isTerminalWorkOrderStatus, transitionWorkOrder, updateWorkOrderMetadata, type TransitionWorkOrderInput } from './work-order-transitions';
import { isClosedFeedbackStatus, sourceLabels, type GlobalShipboxConfig, reporterNote } from '@shipbox/core';
import { resolveHomeDir } from './env';
import type { AcpTriageSessionPool } from './acp-triage-pool';
import type { CliRunnerSpawnFn } from './agent-runner';
import { sumCostCny } from './execution';
import { eligibleIntake, enqueueStep, intakeEnabled, intakeEngine, makeIntakeStep, safeDraft, triageTimedOut } from './intake-step';
import { enqueueCloudSync, flushCloudOutbox } from './cloud-outbox';
import { classify } from './triage-classification';
import { routeSplitParentReply } from './triage-split-reply';
import { checksEnabled } from './intake-check-plan';
import { isPersonReport } from './requirement-handoff';
import { isSplitParent } from './work-order-split-schedule';
import { isLinkedSecondary, isPendingInitialIntake } from './work-order-state';
import { keepDuringManualRun, keepSecondaryContext, reporterMessageFor, reporterMessageId, reopenForSecondaryReply } from './linked-secondary';
import { formatFeedbackAttachmentsLines, formatReporterNoteBody } from './feedback-media';
import type { loadDaemonHooks } from './hooks';
import type { discoverLiveRexTargets } from './handoff-host';
import { planWorker } from './model-plan';
import { resolvePolicyForApp } from './policy';
import { resolveRepoRootForApp } from './repo';
import { runRequirementDigest } from './requirement-digest';
import { emitSelfHealIncident } from './self-heal';
import type { InstalledSkill } from './skills';
import { cleanOneLine } from './triage-prompt';
import type {
  AcpTriageVerdict, DaemonEvent, DaemonLocalConfig, DaemonLogger,
  DaemonPlugin, DaemonPluginContext, DaemonStoreApi,
  SelfHealIncidentHandler, TriageDecision,
  WorkOrderRecord, WorkOrderStatus,
  WorkerTier,
} from './types';
import { WORKER_TIERS } from './types';

export {
  buildTriageSystemPrompt, buildTriageUserPrompt, formatFeedbackDiagnosticsLines, readTriageVerdict,
  type FeedbackDetail,
} from './triage-prompt';

import type { InboxAdminClient } from './inbox-client';
export { createInboxAdminClient, type InboxAdminClient, type InboxReplyInput, type InboxStatusUpdateInput } from './inbox-client';

export interface AcpTriagePluginOptions {
  readonly loadGlobalConfig: () => GlobalShipboxConfig; readonly loadDaemonConfig: () => DaemonLocalConfig;
  readonly triagePool?: AcpTriageSessionPool | null; readonly cliSpawnImpl?: CliRunnerSpawnFn; readonly inbox?: InboxAdminClient | null;
  readonly homeDir?: string; readonly workspaceSearchDirs?: readonly string[]; readonly dryRun?: boolean;
  readonly hooksLoader?: typeof loadDaemonHooks;
  readonly skillsCatalog?: readonly InstalledSkill[];
  readonly discoverLiveTargets?: typeof discoverLiveRexTargets;
  readonly onIncident?: SelfHealIncidentHandler;
}
export interface RunSingleFeedbackTriageOptions extends AcpTriagePluginOptions {
  readonly feedback?: DaemonPluginContext['feedback'];
  readonly event: DaemonEvent; readonly store: DaemonStoreApi; readonly logger: DaemonLogger;
  readonly continuation?: 'check' | 'retry';
  readonly forceWorkOrderId?: string; readonly allowAutoDispatch?: boolean;
}
export interface RunSingleFeedbackTriageResult {
  readonly decision: TriageDecision; readonly workOrder: WorkOrderRecord;
  readonly verdict: AcpTriageVerdict; readonly costCny: number | null;
}

const PROTECTED_REPLY_STATUSES = new Set<WorkOrderStatus>(['shipped', 'dropped', 'ready_review', 'in_progress', 'verifying', 'queued']);
const tierRank = (tier: WorkerTier | null | undefined) => WORKER_TIERS.indexOf(tier ?? 'standard');
const ACTIVE_WORKER_STATUSES = new Set<WorkOrderStatus>(['in_progress', 'verifying']);

function summaryFor(wo: WorkOrderRecord | null, verdict: AcpTriageVerdict, reply: boolean): string {
  const line = [verdict.reason, verdict.acceptance && '验收：' + verdict.acceptance].filter(Boolean).join('\n');
  const prev = wo?.triageSummary?.trim();
  if (!wo || !prev || (!reply && wo.threadIds.length <= 1 && !prev.includes('[已聚合 '))) return line;
  return (reply && verdict.route === 'ignore') || prev.includes(line) ? prev : prev + '\n' + line;
}

function result(
  workOrder: WorkOrderRecord, verdict: AcpTriageVerdict, repoRoot: string | null, costCny: number | null,
  details: Partial<TriageDecision> = {},
): RunSingleFeedbackTriageResult {
  const { id, title, track, status } = workOrder;
  return {
    workOrder, verdict, costCny,
    decision: { action: 'ignore', workOrderId: id, title, track, status, repoRoot, reason: verdict.reason, ...details },
  };
}

function manual(wo: WorkOrderRecord, ev: DaemonEvent, repoRoot: string | null, costCny: number | null = null) {
  const forward = ev.eventType === 'feedback.replied' && ev.payload.role === 'reporter';
  const verdict: AcpTriageVerdict = { route: 'needs_human', title: wo.title, track: wo.track, reason: '工单已由人工接管' };
  return result(wo, verdict, repoRoot, costCny, { route: verdict.route, action: forward ? 'dispatch' : 'ignore' });
}

function intake(opts: RunSingleFeedbackTriageOptions) {
  const { event, store, forceWorkOrderId } = opts;
  const { appId, threadId } = event;
  const daemonConfig = opts.loadDaemonConfig();
  const policy = resolvePolicyForApp(daemonConfig, appId);
  const existing = (forceWorkOrderId ? store.getWorkOrder(forceWorkOrderId) : null) ?? store.findWorkOrderForThread(appId, threadId);
  if (typeof daemonConfig.agentFind?.[appId] === 'object' && existing && existing.appId !== appId) throw new Error('反馈与工单所属应用不一致。');
  const id = existing?.id ?? forceWorkOrderId ?? 'wo_' + threadId;
  return { ...opts, existing, appId, threadId, id, daemonConfig, policy, homeDir: opts.homeDir ?? resolveHomeDir() };
}

export type Intake = ReturnType<typeof intake>;

function saveOrder(ctx: Intake, fields: TransitionWorkOrderInput, resolutionNote?: string, current = ctx.existing): WorkOrderRecord {
  const { store, threadId, event, feedback } = ctx;
  const primaryThreadId = current?.primaryThreadId ?? threadId;
  const createdAt = current?.createdAt ?? feedback?.createdAt ?? event.createdAt;
  if (!ctx.dryRun) {
    return transitionWorkOrder(store, { ...fields, createdAt, primaryThreadId, threadIds: [threadId] }, {
      expectedEpoch: current?.executionEpoch, reopen: !!current && isTerminalWorkOrderStatus(current.status), resolutionNote,
    });
  }
  return {
    executionEpoch: 0, activeRunId: null, sessionRef: null, worktreePath: null,
    triageReason: null, triageRoute: null, triageCostCny: null, triageModel: null, triageSummary: null, acceptance: null,
    acpSessionId: null, accountSlot: null, workerModel: null, workerSummary: null, workerError: null,
    ...current, resolutionKind: null, ...fields, primaryThreadId, createdAt, updatedAt: new Date().toISOString(),
    threadIds: [...new Set([...(current?.threadIds ?? []), threadId])],
    injectedSkills: [...(fields.injectedSkills ?? current?.injectedSkills ?? [])],
  };
}

type IntakeMode = 'triage' | 'notify' | 'direct-rex';

async function collect(ctx: Intake, title: string, repoRoot: string | null, requirement: boolean, mode: IntakeMode) {
  const { id, appId, threadId, existing, policy, triagePool, feedback, store, inbox, logger, homeDir } = ctx;
  const splitExisting = existing && isSplitParent(store, existing);
  if (!requirement) {
    const direct = mode === 'direct-rex' && !splitExisting;
    const keep = existing && !isPendingInitialIntake(existing) && !isTerminalWorkOrderStatus(existing.status) && existing.status !== 'needs_info';
    const status = keep ? existing.status : direct ? 'triaging' : 'needs_human';
    const track = existing?.track ?? (direct ? 'A' : 'B');
    const reason = policy.mode === 'notify' ? 'Notify-only mode (no autonomous dispatch)' : 'Triage disabled; parked for human review';
    const order = saveOrder(ctx, {
      id, appId, title, status, track, kind: 'feedback',
      ...(!direct && { triageRoute: 'needs_human', triageReason: reason }),
    });
    return result(order, { route: direct ? 'escalate_rex' : 'needs_human', track, title, reason: direct ? '' : reason },
      repoRoot, null, direct ? { action: 'dispatch', reason: undefined } : { route: 'needs_human' });
  }
  if (splitExisting && existing) {
    return result(existing, { route: 'needs_human', track: existing.track, title, reason: '拆分工单不能转入需求池' },
      repoRoot, null, { route: 'needs_human' });
  }
  const reason = '已收录至需求池（免自动派单）';
  const verdict: AcpTriageVerdict = { route: 'ignore', track: 'C', title, reason };
  const order = saveOrder(ctx, {
    id, appId, title, status: existing?.status === 'in_progress' ? 'in_progress' : 'collected',
    track: 'C', kind: 'requirement', triageRoute: null, triageReason: reason, workerError: null,
  });
  if (mode !== 'triage' || ctx.dryRun || policy.triage.engine === 'heuristic') return result(order, verdict, repoRoot, null);
  const digest = await runRequirementDigest({
    policy, homeDir, loadGlobalConfig: ctx.loadGlobalConfig, cliSpawnImpl: ctx.cliSpawnImpl,
    workOrder: order, threadId, feedback, store, inbox, triagePool, cwd: repoRoot ?? homeDir, logger,
  });
  return result(digest.workOrder, verdict, repoRoot, digest.costCny);
}

async function runIntake(ctx: Intake, mode: IntakeMode = 'triage'): Promise<RunSingleFeedbackTriageResult> {
  const { store, id, appId, threadId, homeDir, logger, policy, daemonConfig, dryRun, event, inbox } = ctx;
  let { existing } = ctx;
  const { triage } = policy;
  const globalConfig = ctx.loadGlobalConfig();
  const repoRoot = resolveRepoRootForApp(appId, { globalConfig, daemonConfig, store, homeDir, workspaceSearchDirs: ctx.workspaceSearchDirs });
  if (existing?.manualControl) return manual(existing, event, repoRoot);
  if (mode === 'triage' && ctx.feedback === undefined && inbox) {
    ctx.feedback = await inbox.getFeedback(threadId).catch(err => {
      logger.warn('Failed to fetch feedback detail for triage', { threadId, error: String(err) });
      return null;
    });
    if (existing) {
      existing = store.getWorkOrder(existing.id) ?? existing;
      if (existing.manualControl) return manual(existing, event, repoRoot);
    }
  }
  const { feedback } = ctx;
  if (typeof daemonConfig.agentFind?.[appId] === 'object' && feedback && (feedback.appId !== appId || feedback.id !== threadId)) {
    throw new Error('反馈与应用或会话不一致，已停止分诊。');
  }
  if (event.eventType === 'feedback.replied' && existing && isSplitParent(store, existing)) {
    const body = feedback?.messages?.findLast(m => m.role !== 'system')?.body
      ?? (typeof event.payload.bodyPreview === 'string' ? event.payload.bodyPreview : '')
      ?? (typeof event.payload.body === 'string' ? event.payload.body : '');
    const routed = routeSplitParentReply(ctx, existing, String(body || '').trim(), undefined, repoRoot);
    if (routed) return routed;
  }
  const manualRun = existing?.activeRunId ? store.runs.get(existing.activeRunId) : null;
  if (existing && manualRun?.ownerKind === 'manual' && manualRun.endedAt === null) {
    if (event.eventType !== 'feedback.replied') {
      const verdict: AcpTriageVerdict = { route: 'needs_human', track: existing.track, title: existing.title, reason: '人工发布进行中' };
      return result(existing, verdict, repoRoot, null, { route: 'needs_human', action: 'ignore' });
    }
    const replyText = cleanOneLine(reporterMessageFor(feedback, event)?.body, 200) || cleanOneLine(event.payload.bodyPreview, 200);
    const reason = replyText || '有新补充';
    const verdict: AcpTriageVerdict = { route: 'needs_human', track: existing.track, title: existing.title, reason };
    const kept = keepDuringManualRun({
      store, wo: existing, event, feedback, threadId, reason: replyText || undefined,
      expectedMessageId: reporterMessageId(feedback, event), dryRun: Boolean(ctx.dryRun),
    });
    if (kept) return result(kept, verdict, repoRoot, null, { route: 'needs_human', action: 'ignore' });
    existing = store.getWorkOrder(existing.id) ?? existing;
    if (existing.manualControl) return manual(existing, event, repoRoot);
  }
  const kind = feedback?.kind ?? event.payload.kind ?? existing?.kind;
  const requirement = kind === 'requirement' && !isClosedFeedbackStatus(feedback?.status);
  if (existing && isLinkedSecondary(existing, threadId) && (mode !== 'triage' || feedback?.kind === 'requirement' || requirement)) {
    const reason = cleanOneLine(reporterMessageFor(feedback, event)?.body, 200)
      || cleanOneLine(event.payload.bodyPreview, 200)
      || cleanOneLine(feedback?.title, 200)
      || cleanOneLine(feedback?.messagePreview, 200)
      || '有新补充';
    const verdict: AcpTriageVerdict = { route: 'needs_human', track: existing.track, title: existing.title, reason };
    const kept = keepSecondaryContext({
      store, wo: existing, event, feedback, threadId, expectedMessageId: reporterMessageId(feedback, event),
      reason, dryRun: Boolean(ctx.dryRun),
    });
    const terminal = isTerminalWorkOrderStatus(kept.status) || kept.status === 'ready_review';
    const finalOrder = terminal
      ? await reopenForSecondaryReply({ store, wo: kept, threadId, reason, dryRun: Boolean(ctx.dryRun), inbox, logger })
      : kept;
    return result(finalOrder, verdict, repoRoot, null, { route: 'needs_human', action: 'ignore' });
  }
  const proposedTitle = mode === 'direct-rex' ? event.payload.title || event.payload.bodyPreview : existing?.title;
  const title = cleanOneLine(proposedTitle || feedback?.title || existing?.title || event.payload.title || event.payload.bodyPreview, 140) || 'Feedback ' + threadId;
  const last = feedback?.messages?.findLast(m => m.role !== 'system');
  const checking = existing?.kind === 'requirement' && existing.status === 'collected' && intakeEnabled(policy)
    && (ctx.continuation === 'check' || (!!existing.nextStep && event.eventType === 'feedback.replied'))
    && mode === 'triage' && eligibleIntake(feedback, existing);
  const retry = ctx.continuation === 'retry';
  const asked = event.id === 0 && !ctx.continuation;
  const timeoutRetry = retry && triageTimedOut(existing?.workerError);
  const priorWork = retry && !!existing && store.runs.list(existing.id).length > 0;
  if (retry && (!existing || existing.status !== 'needs_human' || existing.nextStep?.kind !== 'retry'
    || !existing.nextStep.claimedAt || last?.id !== existing.nextStep.messageId || (priorWork && !timeoutRetry)
    || !eligibleIntake(feedback, existing) || !intakeEnabled(policy, timeoutRetry))) throw new Error('恢复条件已变化');
  if (ctx.continuation === 'check' && !checking) throw new Error('须为已收录、可核查且有提交人新消息的需求');
  // Only a replayed event repeats finished work. A person who asks again gets a new answer.
  if (existing?.nextStep && !retry && (event.id > 0 || ctx.continuation) && (triage.intakeMode === 'live' || existing.nextStep.attempt != null)
    && (last?.id === existing.nextStep.messageId || last?.id === existing.nextStep.receipt)) {
    return result(existing, { route: 'needs_human', title, track: existing.track, reason: '本轮反馈已有处理记录' }, repoRoot, null);
  }
  if ((requirement && !checking) || mode !== 'triage') {
    return collect({ ...ctx, existing }, requirement ? cleanOneLine(feedback?.title, 140) || title : title, repoRoot, requirement, mode);
  }

  const pendingInitial = !!existing && isPendingInitialIntake(existing);
  const prior = pendingInitial ? null : existing;
  const placeholder = !existing && !dryRun
    ? saveOrder(ctx, { id, appId, title, status: 'triaging', track: 'B', kind: 'feedback' })
    : pendingInitial ? existing : null;
  const baseline = placeholder ?? existing;
  const plan = await classify({ ...ctx, existing: pendingInitial ? null : existing }, title, globalConfig, repoRoot);
  const { modelResult, injectedSkills, duplicate, pairCandidates, rex, ownerAlive } = plan;
  let { verdict, route, track } = plan;
  // Keep the project's normal incident handling. A design suggestion alone does not authorize new work.
  if (feedback?.context?.extra?.pageState === 'trial' && track !== 'A' && !prior?.activeRunId
      && (route === 'auto_acp' || route === 'escalate_rex' || route === 'append_rex')) {
    route = 'needs_human';
    verdict = { ...verdict, route, reason: '请评估试用建议。' + verdict.reason };
  }
  if (checking && (verdict.route !== 'reply_user' && verdict.route !== 'needs_human' || verdict.replyDraft?.plan)) {
    route = 'needs_human';
    verdict = { title, track: 'C', route, reason: '需求核查不能转为开发，请复核。' + verdict.reason };
  }
  if (priorWork && (route !== 'reply_user' && route !== 'needs_human' || verdict.replyDraft?.plan)) {
    route = 'needs_human';
    verdict = { title, track, route, reason: '已有执行记录，保留原成果，请核对最新回复后续办。' + verdict.reason };
  }
  if (retry && (route === 'escalate_rex' || route === 'append_rex')) route = 'needs_human';
  const costCny = modelResult?.costCny ?? null;
  const expectedMessageId = feedback?.messages?.findLast(m => m.role !== 'system')?.id
    ?? (typeof event.payload.messageId === 'string' ? event.payload.messageId : undefined);
  const reply = event.eventType === 'feedback.replied';
  const closed = !!prior && isTerminalWorkOrderStatus(prior.status);
  const splitParent = prior && isSplitParent(store, prior);
  const finish = (wo: WorkOrderRecord, fields: Partial<TriageDecision> = {}) =>
    result(wo, verdict, repoRoot, costCny, { route, verdict, injectedSkills, ...fields });

  function record(wo: WorkOrderRecord, fromStatus: WorkOrderStatus | null, summary?: string) {
    if (!modelResult) return;
    const { failure, model, accountSlot, sessionId } = modelResult;
    const live = triage.intakeMode === 'live' ? ' · ' + [intakeEngine(policy), wo.nextStep?.kind ?? route].join(' · ') : '';
    store.recordWorkOrderEvent({
      workOrderId: wo.id, kind: failure ? 'triage_failed' : 'triage_completed',
      fromStatus, toStatus: wo.status, model, accountSlot, costCny, acpSessionId: sessionId,
      summary: (failure ? `ACP triage failed after ${failure.attempts} attempt(s)` : summary ?? `ACP triage completed: ${route}`) + live,
      error: failure?.diagnostic ?? null,
    });
  }

  // A paid triage still counts when it must leave another owner's decision alone.
  const charges = (order: WorkOrderRecord | null) => ({
    triageCostCny: sumCostCny(order?.triageCostCny, costCny), triageModel: modelResult?.model ?? order?.triageModel ?? null,
  });
  function preserve(wo: WorkOrderRecord, reason?: string) {
    if (dryRun || !modelResult) return wo;
    return store.atomic(() => {
      const saved = updateWorkOrderMetadata(store, wo.id, { ...charges(wo), updatedAt: wo.updatedAt }, wo.executionEpoch);
      record(saved, wo.status, reason);
      return saved;
    });
  }
  function preserveSecondary(wo: WorkOrderRecord) {
    if (dryRun || !modelResult) return wo;
    return store.atomic(() => {
      const saved = updateWorkOrderMetadata(store, wo.id, { ...charges(wo), updatedAt: wo.updatedAt }, wo.executionEpoch);
      record(saved, wo.status, 'Linked secondary reply kept as context');
      return saved;
    });
  }
  function takeover() {
    const latest = store.getWorkOrder(id);
    if (!latest || (!latest.manualControl && baseline?.executionEpoch === latest.executionEpoch && baseline.status === latest.status && latest.nextStep?.since === baseline.nextStep?.since && latest.nextStep?.claimedAt === baseline.nextStep?.claimedAt)) return;
    const replyMessageId = reporterMessageId(feedback, event);
    const activeManual = latest.activeRunId ? store.runs.get(latest.activeRunId) : null;
    if (reply && activeManual?.ownerKind === 'manual' && activeManual.endedAt === null
      && (!replyMessageId || store.lastThreadMessageId(latest.id, threadId) !== replyMessageId)) {
      const replyText = cleanOneLine(reporterMessageFor(feedback, event)?.body, 200) || cleanOneLine(event.payload.bodyPreview, 200);
      const kept = keepDuringManualRun({
        store, wo: latest, event, feedback, threadId, reason: replyText || undefined,
        expectedMessageId: replyMessageId, dryRun: Boolean(dryRun),
      });
      if (kept) return finish(preserve(kept), { reason: '分诊期间开始人工发布，已保留新补充。' });
    }
    const order = preserve(latest, 'Preserved the in-flight work order change');
    return order.manualControl ? manual(order, event, repoRoot, costCny)
      : finish(order, { reason: '分诊期间工单已变化，保留当前处理结果。' });
  }
  const changed = takeover();
  if (changed) return changed;

  if (retry && existing && inbox) {
    const fresh = await inbox.getFeedback(threadId);
    const changed = takeover();
    if (changed) return changed;
    if (fresh?.id !== threadId || fresh.appId !== appId || fresh.source !== feedback?.source
      || !eligibleIntake(fresh, existing) || store.operatorNotes.pendingInstructions(id).length
      || fresh.messages?.findLast(m => m.role !== 'system')?.id !== expectedMessageId)
      return finish(preserve(existing,'用户在恢复期间有更新，原任务作废'));
  }

  if (existing && isLinkedSecondary(existing, threadId)) {
    const reason = (modelResult?.failure ? '' : verdict.reason) || '有新补充';
    const kept = keepSecondaryContext({
      store, wo: existing, event, feedback, threadId, expectedMessageId: reporterMessageId(feedback, event) ?? expectedMessageId,
      reason, note: route !== 'ignore', dryRun: Boolean(dryRun),
    });
    const charged = preserveSecondary(kept);
    const finished = isTerminalWorkOrderStatus(charged.status) || charged.status === 'ready_review';
    if (finished && route !== 'ignore') {
      const reopened = await reopenForSecondaryReply({ store, wo: charged, threadId, reason, dryRun: Boolean(dryRun), inbox, logger });
      return finish(reopened, { injectedSkills: existing.injectedSkills, action: 'ignore' });
    }
    return finish(charged, { injectedSkills: existing.injectedSkills, action: 'ignore' });
  }
  const dispatch = !checking && ctx.allowAutoDispatch !== false;
  let canRun = dispatch && route === 'auto_acp' && (track === 'A' || track === 'B')
    && !!verdict.acceptance && !!repoRoot && (track === 'A' ? triage.autoRunBugfix : triage.autonomousDefault);
  const proposed = canRun && verdict.acceptance && verdict.mergeIntoWorkOrderId && pairCandidates?.get(verdict.mergeIntoWorkOrderId);
  // A running worker already has its model and skills, so only a heavier follow-up needs a run of its own.
  const pair = proposed && (proposed.status === 'in_progress'
    ? tierRank(verdict.workerTier) <= tierRank(proposed.workerTier)
    : proposed.track === track && tierRank(proposed.workerTier) === tierRank(verdict.workerTier)
      && injectedSkills.every(skill => proposed.injectedSkills.includes(skill))) ? proposed : null;
  const target = checking ? null : duplicate ?? pair;
  if (target) {
    const note = `[已聚合 ${threadId}] ${verdict.title}: ${verdict.reason}` + (pair ? '\n验收：' + verdict.acceptance : '');
    if (dryRun) {
      return finish({
        ...target, threadIds: [...new Set([...target.threadIds, threadId])],
        acceptance: pair ? [target.acceptance, verdict.acceptance].filter(Boolean).join('\n') : target.acceptance,
        triageSummary: [target.triageSummary, note].filter(Boolean).join('\n'), triageCostCny: sumCostCny(target.triageCostCny, costCny),
      }, { action: 'link_existing', route: 'merge' });
    }
    const linked = store.atomic(() => {
      const order = store.tryLinkThreadToWorkOrder(target.id, threadId, {
        pair: pair ?? undefined, appendTriageSummary: note, messageId: expectedMessageId, triageCostDeltaCny: costCny,
        appendAcceptance: pair ? verdict.acceptance : undefined,
      });
      if (order) {
        if (placeholder && order.id !== placeholder.id) store.deleteWorkOrder(placeholder.id);
        if (order.activeRunId && order.status !== 'queued') {
          const atts = formatFeedbackAttachmentsLines(feedback).join('；');
          store.operatorNotes.add(order.id, [note, atts && `${atts}（请用 feedback_get 读取附件）`].filter(Boolean).join('\n'), event.createdAt, threadId);
        }
        record(order, order.status, (!pair ? 'Linked duplicate: ' : order.status === 'queued' ? 'Paired before dispatch: ' : 'Added to the running order: ') + threadId);
      }
      return order;
    });
    if (linked) {
      if (linked.status === 'in_progress') {
        await enqueueCloudSync({
          store, inbox, workOrderId: linked.id, threadIds: [threadId], action: 'update_status', flushNow: !!inbox, logger,
          payload: { status: 'in_progress', progressNote: reporterNote('orderLinked') },
        });
      }
      return finish(linked, { action: 'link_existing', route: 'merge' });
    }
    if (duplicate) { route = 'needs_human'; track = 'B'; }
  }

  // A courtesy reply cannot discard ongoing work or a previous delivery.
  if (reply && existing && route === 'ignore' && PROTECTED_REPLY_STATUSES.has(existing.status)) {
    return finish(preserve(existing), { injectedSkills: existing.injectedSkills });
  }

  // The reporter has not answered the last question yet, so asking again changes nothing.
  if (existing?.status === 'needs_info' && route === 'reply_user' && last?.role === 'agent') return finish(preserve(existing));

  const followUp = canRun && !splitParent ? verdict.followUp : null;
  // An agent or a monitor will not answer. The order parks, and an automatic check takes it from there.
  const answerable = !checksEnabled(policy) || !feedback || isPersonReport(feedback);
  const draft = route === 'reply_user' && triage.autoReplyNeedsInfo && !splitParent && answerable ? verdict.replyDraft : null;
  const timeout = triageTimedOut(modelResult?.failure?.message);
  const live = triage.intakeMode === 'live';
  const trackFailure = !!modelResult?.failure && (timeout || timeoutRetry) && intakeEnabled(policy,true);
  const tracked = !!((live || trackFailure) && (dispatch || checking) && modelResult && !splitParent
    && !closed && expectedMessageId && feedback?.id === threadId && feedback.appId === appId
    && eligibleIntake(feedback, prior, asked));
  const allowSend = !ctx.continuation || intakeEnabled(resolvePolicyForApp(ctx.loadDaemonConfig(), appId), timeoutRetry);
  if (!allowSend && existing) return finish(preserve(existing, '跟进已停用'));
  const queueQuestion = !!(live && tracked && draft?.body && !draft.plan);
  let answered = false;
  if (followUp) {
    // The cloud offers a staged plan to the reporter as soon as shared work resolves.
    canRun = triage.autoReplyNeedsInfo && (!!dryRun || !!await inbox?.updateFeedbackStatus(threadId, {
      expectedMessageId, followUp, progressNote: reporterNote('followUpAfterPlatform', { title: followUp.title }),
    }).catch(() => false));
    if (!canRun) {
      route = 'needs_human';
      const reason = triage.autoReplyNeedsInfo ? '个人方案暂存失败' : '自动回复已关闭';
      verdict = { ...verdict, route, reason: reason + '，请核对公共需求与个人方案。' + verdict.reason };
    }
  } else if (draft?.body && !queueQuestion && (!checking && (triage.intakeMode !== 'live' || tracked || draft.plan || closed || !dispatch))) {
    answered = !!dryRun || !!await inbox?.replyFeedback(threadId, {
      ...draft, expectedMessageId, status: 'needs_info',
    }).catch(error => {
      logger.warn('Auto-reply failed; parking WorkOrder in needs_human instead of needs_info', { threadId, error: String(error) });
      return false;
    });
  }
  if (!dryRun && (draft || followUp)) {
    const changed = takeover();
    if (changed) return changed;
  }

  const canAppend = dispatch && route === 'append_rex' && triage.autoAppendRex && !!rex;
  const runnable = canRun || canAppend || (dispatch && route === 'escalate_rex');
  const active = existing && ACTIVE_WORKER_STATUSES.has(existing.status);
  let status: WorkOrderStatus = 'needs_human';
  if (route === 'ignore') status = 'dropped';
  else if (answered) status = 'needs_info';
  else if (runnable) status = active && existing ? existing.status : 'queued';
  if (splitParent && existing) {
    status = closed ? (route === 'ignore' ? 'dropped' : 'needs_human') : existing.status;
  }

  if (existing && ((closed && status === 'dropped') || (answered && closed))) {
    return finish(preserve(existing));
  }
  const source = feedback?.source ? '[' + (sourceLabels[feedback.source] || feedback.source) + '] ' : '';
  const category = verdict.followUp ? '[公共＋个人] ' : verdict.replyDraft?.plan ? '[个人定制] ' : '';
  const waiting = (dispatch || checking) && triage.autoReplyNeedsInfo && status === 'needs_human' && modelResult && !splitParent
    && !active && !existing?.activeRunId && !existing?.parentId && expectedMessageId
    && (feedback?.source === 'user' || feedback?.source === 'delegated') && !isClosedFeedbackStatus(feedback.status)
    && (asked || last?.role === 'reporter');
  // Clear work that only waits for a switch has no open question.
  let nextStep = tracked && status === 'needs_human' && (route !== 'auto_acp' || modelResult?.failure)
    ? makeIntakeStep(verdict, expectedMessageId!, !!modelResult?.failure, policy, queueQuestion, existing?.nextStep) : null;
  const preserved = existing && (priorWork || (timeout && store.runs.list(id).length > 0)) ? existing : null;
  const publicDraft = nextStep ? safeDraft(verdict, feedback) : undefined;
  if (queueQuestion && !publicDraft && nextStep) {
    nextStep = { ...nextStep, kind: 'review', issue: '问题重复或不适合自动发送，请核对最新补充。' };
  }
  let pending: ReturnType<typeof enqueueStep> | undefined;
  const order = store.atomic(() => {
    const saved = saveOrder(ctx, {
      id, appId, kind: checking ? 'requirement' : 'feedback', status: checking ? 'collected' : status, track: preserved?.track ?? (checking ? 'C' : track),
      injectedSkills: preserved?.injectedSkills ?? injectedSkills, nextStep, ...charges(prior),
      title: preserved?.title ?? (reply && prior && route === 'ignore' ? prior.title : verdict.title),
      triageRoute: route, triageReason: source + category + verdict.reason, triageSummary: summaryFor(prior, verdict, reply),
      acceptance: preserved ? preserved.acceptance : verdict.acceptance ?? prior?.acceptance ?? null,
      workerTier: preserved ? preserved.workerTier : route === 'auto_acp' || route === 'needs_human' ? verdict.workerTier ?? 'standard' : null,
      workerError: status === 'needs_human' ? modelResult?.failure?.message ?? null : null,
    }, verdict.replyDraft?.body, baseline);
    if (!dryRun) {
      if (expectedMessageId) store.recordThreadMessage(saved.id, threadId, expectedMessageId);
      record(saved, baseline?.status ?? null);
      if (waiting && nextStep && live) pending = enqueueStep(store,saved,threadId,publicDraft,expectedMessageId!);
      else if (waiting) store.enqueueOutbox({
        workOrderId: saved.id, threadId, action: 'update_status',
        payload: { expectedMessageId, status: 'open', progressNote: nextStep?.kind === 'retry'
          ? reporterNote('intakeRetry') : reporterNote('waitingOwner') },
      });
    }
    return saved;
  });
  if (pending && inbox) {
    await flushCloudOutbox([pending], {store,inbox,logger,allowIntake: app => {
      const p = resolvePolicyForApp(ctx.loadDaemonConfig(),app);
      return intakeEnabled(p);
    }});
  }
  if (!dryRun && modelResult?.failure && !(timeout && nextStep?.kind === 'retry' && !checking)) {
    emitSelfHealIncident(ctx.onIncident, {
      kind: 'triage_failed', appId, workOrderId: id, threadId, title: order.title, targetRepoRoot: repoRoot,
      workerModel: modelResult.model, error: modelResult.failure.message, detail: modelResult.failure.diagnostic,
    }, logger);
  }
  if (!dryRun && !checking && route === 'ignore' && triage.autoCloseNoise && !splitParent) {
    await enqueueCloudSync({
      store, inbox, workOrderId: id, threadIds: [threadId], action: 'update_status', flushNow: !!inbox, logger,
      payload: { expectedMessageId, status: 'wontfix', resolutionNote: verdict.reason },
    });
  }
  const block = existing?.sessionRef;
  const forward = reply && canAppend && block?.startsWith('block:') && (rex?.blockId === block || !ownerAlive);
  return finish(pending ? store.getWorkOrder(order.id) ?? order : order, {
    action: !splitParent && runnable && (!active || forward) ? 'dispatch' : 'ignore',
    trigger: closed ? 'rework' : existing?.status === 'needs_info' ? 'followup' : 'initial',
    ...(rex && { targetRexBlockId: rex.blockId, targetRexSessionId: rex.sessionId }),
    workerModel: planWorker(policy.dispatch, order).workerModel,
  });
}

export function runSingleFeedbackTriage(opts: RunSingleFeedbackTriageOptions): Promise<RunSingleFeedbackTriageResult> {
  return runIntake(intake(opts));
}

export async function triageDirectRex(options: AcpTriagePluginOptions, event: DaemonEvent, ctx: DaemonPluginContext): Promise<TriageDecision> {
  const input = intake({ ...options, event, store: ctx.store, feedback: ctx.feedback, logger: ctx.logger, dryRun: ctx.dryRun || options.dryRun });
  return (await runIntake(input, 'direct-rex')).decision;
}

export function createAcpTriagePlugin(options: AcpTriagePluginOptions): DaemonPlugin {
  return {
    name: 'acp-triage',
    async triage(event, ctx) {
      const { feedback, store, logger } = ctx;
      const dryRun = ctx.dryRun || options.dryRun;
      const input = intake({ ...options, event, feedback, store, logger, dryRun });
      const { policy, existing: owner, threadId } = input;
      if (!owner?.manualControl && event.eventType === 'feedback.replied' && owner?.activeRunId) {
        const message = feedback?.messages?.find(m => event.payload.messageId ? m.id === event.payload.messageId
          : m.role === 'reporter' && m.createdAt === event.createdAt);
        const body = formatReporterNoteBody(message?.body ?? String(event.payload.bodyPreview ?? ''), message?.evidences);
        const queued = dryRun
          ? (() => { const r = store.runs.get(owner.activeRunId); return r?.ownerKind === 'acp' || r?.ownerKind === 'sidecar'; })()
          : store.atomic(() => {
            const live = store.getWorkOrder(owner.id);
            const run = live?.activeRunId ? store.runs.get(live.activeRunId) : null;
            if (!live || live.manualControl || (run?.ownerKind !== 'acp' && run?.ownerKind !== 'sidecar')) return false;
            store.operatorNotes.add(live.id, body, event.createdAt, threadId);
            if (message) store.recordThreadMessage(live.id, threadId, message.id);
            return true;
          });
        if (queued) {
          return { action: 'ignore', workOrderId: owner.id, title: owner.title, track: owner.track, status: owner.status,
            repoRoot: null, reason: '已将用户补充排入当前会话' };
        }
      }
      if (policy.mode === 'direct-rex' && !owner?.manualControl) return null;
      return (await runIntake(input, policy.mode === 'notify' || !policy.triage.enabled ? 'notify' : 'triage')).decision;
    },
  };
}

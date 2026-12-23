import { randomUUID } from 'node:crypto';
import { readDeploymentReceipt } from './deployment-receipt';
import {
  WORK_ORDER_STATUSES,
  type AgentRunnerKind,
  type DaemonStoreApi,
  type ResolutionKind,
  type RunOwnerKind,
  type UpsertWorkOrderInput,
  type WorkOrderEventKind,
  type WorkOrderRecord,
  type WorkOrderRoundOutcome,
  type WorkOrderRoundTrigger,
  type WorkOrderRun,
  type WorkOrderStatus,
} from './types';
import { clipHistoryText, extractConciseResolution } from './work-order-overview';
import { evaluateSplitSchedule } from './work-order-split-schedule';

export const TERMINAL_WORK_ORDER_STATUSES: ReadonlySet<WorkOrderStatus> = new Set(['shipped', 'dropped']);
export const isTerminalWorkOrderStatus = (status: WorkOrderStatus): boolean =>
  TERMINAL_WORK_ORDER_STATUSES.has(status);

const resolutions: ReadonlySet<ResolutionKind> = new Set([
  'deployed', 'merged_only', 'answered_no_code', 'cloud_resolved', 'manual_closed',
]);
const runOutcomes: Record<WorkOrderStatus, WorkOrderRoundOutcome> = {
  queued: 'queued', in_progress: 'running', verifying: 'running', coordinating: 'open',
  needs_info: 'needs_info', ready_review: 'ready_review', shipped: 'shipped', dropped: 'dropped',
  triaging: 'open', needs_human: 'open', collected: 'open', deferred: 'open',
};
const startsWork = (s: WorkOrderStatus) => s === 'queued' || s === 'in_progress';

export class ExecutionOwnershipError extends Error {
  constructor(readonly workOrderId: string, readonly expectedEpoch?: number) {
    super(`Work order ${workOrderId} no longer belongs to execution epoch ${expectedEpoch ?? '(missing)'}`);
    this.name = 'ExecutionOwnershipError';
  }
}

export type TransitionWorkOrderInput = Omit<UpsertWorkOrderInput, 'executionEpoch' | 'activeRunId'> & {
  /** Cumulative for this run only, when prompt-level billing is unavailable. */
  readonly runCostCny?: number | null;
};
export interface TransitionWorkOrderOptions {
  readonly expectedEpoch?: number;
  readonly eventKind?: 'run_failed' | 'ship_failed' | 'rex_attached';
  readonly resolutionNote?: string | null;
  readonly answeredRun?: WorkOrderRun;
  readonly reopen?: boolean;
  readonly correctClosure?: boolean;
  readonly cancelled?: boolean;
  readonly skipParentSync?: boolean;
}

export interface ClaimWorkOrderExecutionOptions {
  readonly ownerKind: RunOwnerKind;
  readonly ownerRef?: string | null;
  readonly trigger: WorkOrderRoundTrigger;
  readonly expectedEpoch: number;
  readonly status?: WorkOrderStatus;
  readonly sessionRef?: string | null;
  readonly manualControl?: boolean;
  readonly workerModel?: string | null;
  readonly workerRunner?: AgentRunnerKind | null;
  readonly accountSlot?: number | null;
  readonly acpSessionId?: string | null;
}

const reservedMetadata = [
  'id', 'appId', 'createdAt', 'status', 'executionEpoch', 'activeRunId', 'resolutionKind',
  'manualControl', 'sessionRef', 'deliveryGit',
] as const;
export type WorkOrderMetadataPatch = Partial<Omit<UpsertWorkOrderInput, typeof reservedMetadata[number]>>;

function checkEpoch(current: WorkOrderRecord | null, id: string, expected?: number): void {
  if ((expected !== undefined && current?.executionEpoch !== expected) || (current?.activeRunId && expected === undefined)) {
    throw new ExecutionOwnershipError(id, expected);
  }
}

function activeRun(store: DaemonStoreApi, current: WorkOrderRecord): WorkOrderRun | null {
  if (!current.activeRunId) return null;
  const run = store.runs.get(current.activeRunId);
  if (!run || run.workOrderId !== current.id || run.epoch !== current.executionEpoch || run.endedAt !== null) {
    throw new ExecutionOwnershipError(current.id, current.executionEpoch);
  }
  return run;
}

// Claims and releases update activeRunId and epoch together. A read never needs the writer lock.
export function assertExecutionOwner(store: DaemonStoreApi, id: string, expectedEpoch: number): WorkOrderRecord {
  const current = store.getWorkOrder(id);
  if (!current?.activeRunId || current.executionEpoch !== expectedEpoch) {
    throw new ExecutionOwnershipError(id, expectedEpoch);
  }
  return current;
}

const core = ({ id, appId, title, status, track }: WorkOrderRecord) => ({ id, appId, title, status, track });

function delta(amount: number | null | undefined, prev: number | null | undefined): number | null {
  if (amount == null) return null;
  const value = Math.round((amount - (prev ?? 0)) * 10_000) / 10_000;
  return value > 0 ? value : null;
}

function recordFact(
  store: DaemonStoreApi, kind: WorkOrderEventKind, before: WorkOrderRecord | null, saved: WorkOrderRecord,
  run: WorkOrderRun | null, costCny: number | null = null, resolutionNote?: string | null,
): void {
  const source = kind === 'reopened' && before ? before : saved;
  const summary = kind === 'rex_attached' ? saved.sessionRef
    : kind === 'shipped' && resolutionNote !== undefined ? resolutionNote
    : kind === 'shipped' || kind === 'ready_review' ? extractConciseResolution(saved.workerSummary)
    : kind === 'created' ? saved.triageReason || saved.title
    : kind === 'needs_info' || kind === 'reopened' || kind === 'followup_started' ? saved.triageReason : null;
  store.recordWorkOrderEvent({
    runId: run?.runId, resolutionKind: kind === 'shipped' ? saved.resolutionKind : null,
    workOrderId: saved.id, kind, fromStatus: before?.status ?? null, toStatus: saved.status,
    model: run ? run.model : source.workerModel ?? source.triageModel,
    accountSlot: run ? run.accountSlot : source.accountSlot,
    acpSessionId: run ? run.acpSessionId : source.acpSessionId,
    costCny, summary: clipHistoryText(summary, 240),
    error: kind === 'run_failed' || kind === 'ship_failed' ? clipHistoryText(saved.workerError, 240) : null,
    createdAt: kind === 'created' ? saved.createdAt : saved.updatedAt,
  });
}

// Some older orders have only a terminal row. Keep its timestamp before a
// reopen replaces it. A receipt or an existing event already dates the close.
function preserveLegacyClosure(store: DaemonStoreApi, wo: WorkOrderRecord): void {
  if (wo.executionEpoch || (wo.status !== 'shipped' && wo.status !== 'dropped')) return;
  if (store.listWorkOrderEvents(wo.id).some(e => e.kind === wo.status)) return;
  const status = wo.status === 'shipped' ? 'resolved' : 'wontfix';
  if (store.listOutbox({ workOrderId: wo.id }).some(o => o.payload.status === status)) return;
  const threads = [...wo.threadIds, wo.primaryThreadId ?? ''];
  if (wo.status === 'shipped' && store.listProcessedEventsForThreads(threads).some(e => e.outcome === 'shipped')) return;
  recordFact(store, wo.status, null, wo, null);
}

function executionTrigger(store: DaemonStoreApi, wo: WorkOrderRecord, requested: WorkOrderRoundTrigger): WorkOrderRoundTrigger {
  if (wo.activeRunId) return requested;
  const last = store.listWorkOrderEvents(wo.id).findLast(e =>
    e.runId || e.kind === 'reopened' || e.kind === 'run_failed' || e.kind === 'ship_failed');
  if (last?.kind === 'reopened') return 'rework';
  if ((requested === 'manual' || requested === 'initial') && (last?.kind === 'ship_failed' || last?.kind === 'run_failed')) {
    return 'retry';
  }
  return requested;
}

export function claimWorkOrderExecution(
  store: DaemonStoreApi, id: string, options: ClaimWorkOrderExecutionOptions,
): WorkOrderRecord {
  return store.atomic(() => {
    const current = store.getWorkOrder(id);
    if (!current || current.executionEpoch !== options.expectedEpoch || isTerminalWorkOrderStatus(current.status)) {
      throw new ExecutionOwnershipError(id, options.expectedEpoch);
    }
    const status = options.status ?? current.status;
    validateTransition(current, { ...core(current), status }, {});
    if (isTerminalWorkOrderStatus(status)) {
      throw new Error(`Cannot claim execution in status ${status}`);
    }
    const rex = options.ownerKind === 'rex';
    if (current.manualControl && !rex && options.ownerKind !== 'manual' && options.manualControl !== false) {
      throw new ExecutionOwnershipError(id, options.expectedEpoch);
    }
    if (current.status === 'coordinating' || current.splitPlan?.appliedKey || store.listChildWorkOrders(id).length > 0) {
      throw new Error('母工单已拆分，不能直接领取执行');
    }
    if (current.parentId) {
      const parent = store.getWorkOrder(current.parentId);
      const plan = parent?.splitPlan;
      const localKey = plan?.applied?.find(a => a.workOrderId === id)?.localKey;
      const item = plan?.items?.find(entry => entry.localKey === localKey);
      const appliedMap = new Map((plan?.applied ?? []).map(a => [a.localKey, a.workOrderId]));
      for (const depKey of item?.dependsOn ?? []) {
        const depId = appliedMap.get(depKey);
        const dep = depId ? store.getWorkOrder(depId) : null;
        if (!dep || dep.status === 'dropped') {
          throw new Error(`前置子单 ${depId ?? depKey} 未交付或已忽略，不能开始`);
        }
        if (dep.status !== 'shipped') {
          throw new Error(`前置子单 ${depId} 未交付（${dep.status}），不能开始`);
        }
      }
      if (parent?.splitMode !== 'parallel') {
        const runningSiblings = store.listChildWorkOrders(current.parentId).filter(child =>
          child.id !== id && (child.activeRunId || child.status === 'in_progress' || child.status === 'verifying'));
        if (runningSiblings.length >= 1) throw new Error('顺序拆分子单需等待前一个子单结束');
      }
    }
    const previous = activeRun(store, current);
    const startedAt = new Date().toISOString();
    if (previous) saveRun(store, { ...previous, status: 'cancelled', endedAt: startedAt });
    const run: WorkOrderRun = {
      runId: randomUUID(), workOrderId: id, epoch: current.executionEpoch + 1,
      ownerKind: options.ownerKind, ownerRef: options.ownerRef ?? (rex ? options.sessionRef : null) ?? null,
      trigger: executionTrigger(store, current, options.trigger),
      status: status === 'queued' ? 'queued' : 'running', startedAt, endedAt: null,
      model: options.workerModel ?? null, accountSlot: options.accountSlot ?? null,
      acpSessionId: options.acpSessionId ?? null, costCny: null, error: null,
    };
    store.runs.save(run);
    const saved = store.upsertWorkOrder({
      ...core(current), status, nextStep: null, executionEpoch: run.epoch, activeRunId: run.runId, updatedAt: startedAt,
      manualControl: options.manualControl ?? (rex || current.manualControl),
      sessionRef: options.sessionRef === undefined && rex ? run.ownerRef : options.sessionRef,
      workerModel: options.workerModel, workerRunner: options.workerRunner, accountSlot: options.accountSlot, acpSessionId: options.acpSessionId,
      workerError: null, proof: startsWork(status) ? null : undefined,
    });
    const kind = rex ? 'rex_attached' : run.trigger === 'followup' ? 'followup_started' : 'run_started';
    recordFact(store, kind, current, saved, run);
    if (rex && run.acpSessionId) store.promptLedger.trackRexResume(run.runId, previous?.runId);
    if (saved.parentId) syncParentFromChild(store, saved);
    return saved;
  });
}

function runOutcome(status: WorkOrderStatus, options: TransitionWorkOrderOptions): WorkOrderRoundOutcome {
  if (options.cancelled) return 'cancelled';
  if (options.eventKind === 'run_failed' || options.eventKind === 'ship_failed') return 'failed';
  return runOutcomes[status];
}

function saveRun(store: DaemonStoreApi, run: WorkOrderRun, resolution?: ResolutionKind | null): void {
  store.runs.save(run);
  if (!run.endedAt) return;
  const attempt = store.deliveries.latest(run);
  if (!attempt || attempt.endedAt) return;
  // Commit the delivery, run, order and cloud outbox together. Cancellation
  // leaves an in-flight command free to record its actual exit status.
  if (resolution === 'deployed' || resolution === 'merged_only') {
    store.deliveries.save({ ...attempt, status: 'succeeded', error: null, endedAt: run.endedAt });
  } else if (run.status === 'failed') {
    const status = !attempt.deployed && readDeploymentReceipt(attempt.receipt) ? 'deployment_unknown' : 'failed';
    store.deliveries.save({ ...attempt, status, error: run.error, endedAt: run.endedAt });
  } else if (attempt.status === 'checking') {
    store.deliveries.save({ ...attempt, status: 'cancelled', endedAt: run.endedAt });
  }
}

function syncRun(
  store: DaemonStoreApi, run: WorkOrderRun | null, saved: WorkOrderRecord,
  input: WorkOrderMetadataPatch, costDelta: number | null, outcome?: WorkOrderRoundOutcome,
): WorkOrderRun | null {
  if (!run) return null;
  const updated: WorkOrderRun = {
    ...run,
    status: outcome ?? run.status,
    endedAt: saved.activeRunId ? null : run.endedAt ?? saved.updatedAt,
    model: input.workerModel === undefined ? run.model : saved.workerModel,
    accountSlot: input.accountSlot === undefined ? run.accountSlot : saved.accountSlot,
    acpSessionId: input.acpSessionId === undefined ? run.acpSessionId : saved.acpSessionId,
    error: input.workerError === undefined ? run.error : saved.workerError,
    // The prompt ledger may have already posted this run's share of the cumulative order cost.
    costCny: costDelta === null ? run.costCny : Math.round(((run.costCny ?? 0) + costDelta) * 10_000) / 10_000,
  };
  saveRun(store, updated, saved.resolutionKind);
  return updated;
}

function validateTransition(
  current: WorkOrderRecord | null, input: TransitionWorkOrderInput, options: TransitionWorkOrderOptions,
): void {
  const { status, resolutionKind } = input;
  if (!WORK_ORDER_STATUSES.includes(status)) throw new Error(`Invalid work order status ${status}`);
  if (status === 'shipped' && (!resolutionKind || !resolutions.has(resolutionKind))) {
    throw new Error('A shipped work order requires a valid resolutionKind');
  }
  if (status !== 'shipped' && resolutionKind != null) throw new Error('Only shipped work orders have a resolutionKind');
  const closed = current && isTerminalWorkOrderStatus(current.status);
  if (closed && isTerminalWorkOrderStatus(status) && options.correctClosure && current.status !== status) return;
  if (closed && (!options.reopen || isTerminalWorkOrderStatus(status))) {
    throw new Error(`Cannot transition a terminal work order from ${current.status} to ${status} without a valid reopen`);
  }
  if (options.reopen && !closed) throw new Error('Only terminal orders can be reopened');
  if (status === 'verifying' && current && !['in_progress', 'ready_review', 'verifying'].includes(current.status)) {
    throw new Error(`Invalid work order transition ${current.status} -> ${status}`);
  }
  if (status === 'coordinating') {
    if (!current || current.parentId || current.kind === 'requirement') {
      throw new Error('Only top-level feedback work orders can enter coordinating');
    }
    if (isTerminalWorkOrderStatus(current.status)) throw new Error('Closed work orders cannot enter coordinating');
  }
  if (current?.status === 'coordinating' && status === 'in_progress') {
    throw new Error('A coordinating parent cannot start a worker');
  }
  if ((options.cancelled || options.eventKind === 'run_failed') && status !== 'needs_human') {
    throw new Error('Interrupted executions must park for human review');
  }
  if (options.eventKind === 'ship_failed' && status !== 'ready_review' && status !== 'needs_human') {
    throw new Error('Failed deliveries must return to review');
  }
}

function transitionFact(
  current: WorkOrderRecord | null, status: WorkOrderStatus, options: TransitionWorkOrderOptions,
): WorkOrderEventKind | null {
  if (options.reopen) return 'reopened';
  if (isTerminalWorkOrderStatus(status)) return status === 'shipped' ? 'shipped' : 'dropped';
  if (options.eventKind) return options.eventKind;
  if (!current || current.status === status) return null;
  if (status === 'needs_info' || status === 'ready_review') return status;
  return 'status_changed';
}

export function transitionWorkOrder(
  store: DaemonStoreApi, input: TransitionWorkOrderInput, options: TransitionWorkOrderOptions = {},
): WorkOrderRecord {
  if (options.skipParentSync) return transitionWorkOrderAtomic(store, input, options);
  return store.atomic(() => {
    const saved = transitionWorkOrderAtomic(store, input, options);
    if (saved.parentId) syncParentFromChild(store, saved);
    return saved;
  });
}

function transitionWorkOrderAtomic(
  store: DaemonStoreApi, input: TransitionWorkOrderInput, options: TransitionWorkOrderOptions,
): WorkOrderRecord {
  return store.atomic(() => {
    const current = store.getWorkOrder(input.id);
    checkEpoch(current, input.id, options.expectedEpoch);
    if ('executionEpoch' in input || 'activeRunId' in input) throw new Error('Execution ownership can only be claimed');
    if (current?.parentId) {
      const parent = store.getWorkOrder(current.parentId);
      if (parent && isTerminalWorkOrderStatus(parent.status)) {
        throw new Error('母工单已结单，不能重新打开或变更子单');
      }
    }
    if (current && input.appId !== current.appId) throw new Error('Cannot change work order appId');
    if (current && input.kind === 'requirement' && current.kind !== 'requirement'
      && (current.status === 'coordinating' || store.listChildWorkOrders(current.id).length > 0)) {
      throw new Error('拆分工单不能转入需求池，请先回滚拆分');
    }
    // Inspecting a closed worktree in Rex records only its handle. It cannot replace the resolution or start a run.
    if (current && isTerminalWorkOrderStatus(current.status) && input.status === current.status && options.eventKind === 'rex_attached') {
      const saved = store.upsertWorkOrder({ ...core(current), sessionRef: input.sessionRef, resolutionKind: current.resolutionKind });
      recordFact(store, 'rex_attached', current, saved, null);
      return saved;
    }
    validateTransition(current, input, options);
    if (current && isTerminalWorkOrderStatus(input.status) && !isTerminalWorkOrderStatus(current.status)) {
      const openChildren = store.listChildWorkOrders(current.id).filter(child => !isTerminalWorkOrderStatus(child.status));
      if (openChildren.length > 0) {
        throw new Error(`母工单仍有未结束子单，不能直接结单：${openChildren.map(child => child.id).join(', ')}`);
      }
    }
    if (options.reopen && current) preserveLegacyClosure(store, current);
    if (options.reopen || isTerminalWorkOrderStatus(input.status)) store.supersedePendingStatus(input.id);
    const run = current ? activeRun(store, current) : null;
    const reopened = Boolean(options.reopen);
    const handback = run?.ownerKind === 'rex' && input.manualControl === false;
    const outcome = handback || (reopened && run) ? 'cancelled' : runOutcome(input.status, options);
    const release = Boolean(run && (reopened || options.correctClosure || (outcome !== 'running' && outcome !== 'queued')));
    const runDelta = delta(input.runCostCny, run?.costCny);
    const reported = input.resolutionKind === 'manual_closed' || input.resolutionKind === 'cloud_resolved';
    const saved = store.upsertWorkOrder({
      ...input,
      nextStep: input.nextStep !== undefined ? input.nextStep
        : current?.status !== input.status || input.manualControl || (input.kind && current?.kind !== input.kind) || reopened ? null : undefined,
      workerCostCny: runDelta === null ? input.workerCostCny : (current?.workerCostCny ?? 0) + runDelta,
      resolutionKind: input.resolutionKind ?? null,
      executionEpoch: (current?.executionEpoch ?? 0) + (release || reopened || options.correctClosure ? 1 : 0),
      activeRunId: release ? null : run?.runId ?? null,
      manualControl: isTerminalWorkOrderStatus(input.status) ? false : input.manualControl,
      deliveryGit: input.status === 'shipped' ? input.deliveryGit : null,
      proof: reopened || (startsWork(input.status) && input.proof === undefined) ? null : input.proof,
      workerSummary: reported ? input.workerSummary ?? null : input.workerSummary,
      workerError: reopened ? input.workerError ?? null : input.workerError,
      acpSessionId: reopened ? input.acpSessionId ?? null : input.acpSessionId,
      sessionRef: reopened ? input.sessionRef ?? null : input.sessionRef,
      accountSlot: reopened ? input.accountSlot ?? null : input.accountSlot,
      workerRunner: reopened ? input.workerRunner ?? null : input.workerRunner,
      workerModel: reopened ? input.workerModel ?? null : input.workerModel,
      summaryCommitSha: reopened ? input.summaryCommitSha ?? null : input.summaryCommitSha,
      worktreePath: reopened ? input.worktreePath ?? null : input.worktreePath,
    });
    const cost = delta(saved.workerCostCny, current?.workerCostCny);
    // Delayed confirmations belong to the original run without extending its working time.
    const updated = syncRun(store, run ?? options.answeredRun ?? null, saved, input, cost, outcome);
    if (!current) recordFact(store, 'created', null, saved, null);
    const kind = transitionFact(current, saved.status, options);
    if (kind) recordFact(store, kind, current, saved, updated, cost, options.resolutionNote);
    return saved;
  });
}

export function updateWorkOrderMetadata(
  store: DaemonStoreApi, id: string, patch: WorkOrderMetadataPatch, expectedEpoch?: number,
): WorkOrderRecord {
  return store.atomic(() => {
    for (const field of reservedMetadata) {
      if (field in patch) throw new Error(`Cannot update ${field} as work order metadata`);
    }
    const current = store.getWorkOrder(id);
    checkEpoch(current, id, expectedEpoch);
    if (!current) throw new Error(`Unknown work order ${id}`);
    const run = activeRun(store, current);
    const saved = store.upsertWorkOrder({ ...core(current), ...patch });
    syncRun(store, run, saved, patch, delta(saved.workerCostCny, current.workerCostCny));
    return saved;
  });
}

function mergeChildQuestions(children: readonly WorkOrderRecord[]): string {
  const waiting = children.filter(c => c.status === 'needs_info' && c.pendingQuestion);
  const lines = ['子工单合并追问草稿（请核对后一次性回复提报人）：'];
  waiting.forEach((child, index) => {
    const q = child.pendingQuestion!;
    lines.push(`[Q${index + 1}] 「${child.title}」${q.body}`);
    if (q.quickReplies.length) lines.push('  可选回复：' + q.quickReplies.map((reply, idx) => `${idx + 1}. ${reply}`).join(' / '));
  });
  return lines.join('\n');
}

function syncParentFromChild(store: DaemonStoreApi, child: WorkOrderRecord): void {
  if (!child.parentId) return;
  const parent = store.getWorkOrder(child.parentId);
  if (!parent || parent.manualControl || isTerminalWorkOrderStatus(parent.status)) return;
  const { orderedChildren, evaluations } = evaluateSplitSchedule(store, parent);
  if (!orderedChildren.length) return;
  const evals = orderedChildren.map(c => evaluations.get(c.id)!);
  const done = orderedChildren.filter(c => c.status === 'shipped').length;
  const excluded = orderedChildren.filter(c => c.status === 'dropped').length;
  const active = evals.filter(e => e.state === 'running' || e.state === 'ready').map(e => e.child);
  const blockedInternal = evals.filter(e => e.state === 'blocked_human' || e.state === 'dependency_dropped').map(e => e.child);
  const waitingInfo = evals.filter(e => e.state === 'waiting_info').map(e => e.child);
  const base = `子工单进度：${done + excluded}/${orderedChildren.length} 已结束（完成 ${done}，忽略/转出 ${excluded}）`;
  let status: WorkOrderStatus;
  let workerError: string | null = null;
  let workerSummary: string;
  let outboundDraft: string | null = null;
  let coordinationReason: string | null = null;
  if (active.length > 0) {
    status = 'coordinating';
    workerSummary = base;
  } else if (blockedInternal.length > 0) {
    status = 'needs_human';
    workerError = `子工单待人工处理：${blockedInternal.map(c => `${c.id} ${c.status}`).join('；')}`.slice(0, 600);
    workerSummary = `${base}\n待处理：${blockedInternal.map(c => `${c.id}「${c.title}」`).join('；')}`;
  } else if (waitingInfo.length > 0) {
    status = 'needs_human';
    if (waitingInfo.some(c => c.pendingQuestion)) {
      outboundDraft = mergeChildQuestions(waitingInfo);
      coordinationReason = 'clarification_ready';
      workerError = `子工单待补充信息：${waitingInfo.map(c => c.id).join('、')}；已生成合并追问草稿`;
      workerSummary = `${base}\n${outboundDraft}`;
    } else {
      workerError = `子工单待补充信息：${waitingInfo.map(c => c.id).join('、')}`;
      workerSummary = base;
    }
  } else {
    status = 'ready_review';
    coordinationReason = 'completion_ready';
    const lines = orderedChildren.map(c => `- ${c.id}「${c.title}」：${c.status === 'shipped' ? '已交付' : '已忽略/转出'}`);
    outboundDraft = ['子工单汇总结单草稿：', base, ...lines].join('\n');
    workerSummary = `${outboundDraft}\n全部子工单已结束，等待汇总验收。`;
  }
  if (parent.status === status && (parent.workerError ?? null) === workerError && parent.workerSummary === workerSummary
    && (parent.outboundDraft ?? null) === outboundDraft && (parent.coordinationReason ?? null) === coordinationReason) return;
  transitionWorkOrder(store, {
    id: parent.id, appId: parent.appId, title: parent.title, track: parent.track,
    status, workerError, workerSummary, outboundDraft, coordinationReason,
  }, { expectedEpoch: parent.executionEpoch });
}

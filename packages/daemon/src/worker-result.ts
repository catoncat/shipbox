import { existsSync } from 'node:fs';
import { deliveryScope } from './delivery-scope';
import { runDeliveryPipeline, type DeliveryPipelineInput } from './delivery-pipeline';
import { deploymentToReconcile } from './deployment-receipt';
import { localBinding } from './customer-binding';
import { boundOrderCustomer, orderCustomerBase } from './order-customer';
import { resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { extractUserFacingResolutionNote } from './ship';
import { emitSelfHealIncident } from './self-heal';
import type { HandoffHost } from './handoff-window';
import type { DaemonLogger, DaemonStoreApi, SelfHealIncidentHandler, SplitProposal, WorkOrderRecord } from './types';
import { parseSplitProposal, planFingerprint, SplitError, validateSplitPlanForStore } from './work-order-split';
import { closeWorkOrderAndSyncCloud, flushCloudOutbox } from './cloud-outbox';
import {
  isTerminalWorkOrderStatus, readWorkOrderCycleHistory, recordMergedOnlyDelivery,
  resolveCloudClosure, resolvePrimaryThreadId, sameExecution,
} from './work-order-state';
import {
  assertExecutionOwner, claimWorkOrderExecution, ExecutionOwnershipError, transitionWorkOrder, updateWorkOrderMetadata,
} from './work-order-transitions';
import { formatWorkerSummary, readWorkerDirectives } from './worker-directives';
import { parkForOwner, isPersonReport, requirementFrom } from './requirement-handoff';
import { OWNER_REPLY_AUTHOR } from './inbox-client';
import { workerResult, WorkOrderCancelledError, type AcpWorkerRunResult } from './worker-runtime';
import {
  capturePartialWorktreeSummary, cleanupWorktreeIfSafe, Git, readGitHead, sanitizeWorktreeBranch, type WorktreeCleanupResult,
} from './worktree';

type FinalizeWorkerOptions = Omit<DeliveryPipelineInput, 'expectedEpoch' | 'rawSummary'> & { customerWorkspace?: string };

function finalizationOwner(opts: FinalizeWorkerOptions): WorkOrderRecord {
  const { store, wo } = opts;
  if (wo.activeRunId) {
    const current = assertExecutionOwner(store, wo.id, wo.executionEpoch);
    if (current.activeRunId !== wo.activeRunId || current.manualControl) throw new ExecutionOwnershipError(wo.id, wo.executionEpoch);
    return current;
  }
  // Standalone finalization starts its own run only from the caller's original snapshot.
  return claimWorkOrderExecution(store, wo.id, {
    expectedEpoch: wo.executionEpoch, ownerKind: 'acp', trigger: 'initial', status: 'in_progress',
    workerModel: opts.activeModel, accountSlot: opts.activeAccountSlot, acpSessionId: opts.acpSessionId,
  });
}

export async function finalizeWorkerRun(opts: FinalizeWorkerOptions): Promise<AcpWorkerRunResult> {
  const { store, wo } = opts;
  const current = store.getWorkOrder(wo.id);
  if (current && (isTerminalWorkOrderStatus(current.status) || current.manualControl
    || current.executionEpoch !== wo.executionEpoch || current.activeRunId !== wo.activeRunId)) {
    return workerResult(current);
  }
  try {
    return await dispatchWorkerResult(opts, finalizationOwner(opts));
  } catch (error) {
    if (!(error instanceof ExecutionOwnershipError)) throw error;
    return workerResult(store.getWorkOrder(wo.id) ?? wo);
  }
}

async function dispatchWorkerResult(opts: FinalizeWorkerOptions, wo: WorkOrderRecord): Promise<AcpWorkerRunResult> {
  const { store, repoRoot, homeDir, worktreePath, branchName, baseMainHead, execCmd, costCny, inbox, logger, modelText } = opts;
  const expectedEpoch = wo.executionEpoch;
  const owner = () => {
    if (opts.isAborted?.()) throw new WorkOrderCancelledError();
    return assertExecutionOwner(store, wo.id, expectedEpoch);
  };
  const { protocol, question, defer, noCode } = readWorkerDirectives(modelText);
  let rawSummary = formatWorkerSummary(modelText, protocol);
  const details = {
    acpSessionId: opts.acpSessionId, sessionRef: opts.acpSessionId,
    accountSlot: opts.activeAccountSlot, workerModel: opts.activeModel,
    runCostCny: opts.costsPosted ? undefined : costCny, workerError: null,
  };
  const keptPath = () => existsSync(worktreePath) ? worktreePath : null;
  const park = (
    status: 'needs_info' | 'needs_human' | 'ready_review', workerSummary: string,
    { error, commit, splitPlan, pendingQuestion }: {
      error?: string; commit?: string | null; splitPlan?: SplitProposal | null;
      pendingQuestion?: { body: string; quickReplies: readonly string[] } | null;
    } = {},
  ) => {
    const { id, appId, title, track } = owner();
    const updated = transitionWorkOrder(store, {
      id, appId, title, track, status, ...details, worktreePath: keptPath(), workerSummary, summaryCommitSha: commit,
      // A run that did not propose a split replaces an older plan nobody applied.
      workerError: error ?? null, splitPlan: splitPlan ?? null,
      ...(pendingQuestion !== undefined ? { pendingQuestion } : {}),
    }, { expectedEpoch, eventKind: error ? 'run_failed' : undefined });
    return workerResult(updated, error ? 'failed' : 'completed', costCny, error);
  };
  const cycle = readWorkOrderCycleHistory(store, wo.id);
  const pendingDeployment = deploymentToReconcile(cycle.currentCycleDeliveries);
  if (pendingDeployment) {
    return park('needs_human', rawSummary, {
      error: `发布 ${pendingDeployment.receipt.head.slice(0, 7)} 上线待核实，请从发布入口核对目标版本。`,
    });
  }
  const invalid = (reason: string) => park('needs_human', rawSummary, { error: '无法确认 Worker 结果，已暂停发布。' + reason });
  const awaitingInput = () => store.operatorNotes.pending(wo.id).length;
  const hold = () => park('needs_human', rawSummary + '\n\n[还有新补充未处理，已暂停交付]');
  const paired = boundOrderCustomer(homeDir, wo.appId, wo.id, repoRoot);
  if (opts.customerWorkspace && paired?.workspace !== opts.customerWorkspace) return invalid('本工单的客户工作树已变更。');
  const autoShip = opts.allowAutoShip && opts.canAutoShipNow;
  const pairedDelivery = paired && autoShip && localBinding(homeDir, wo.appId, repoRoot).autoShip;
  const canDeferNotesToDelivery = Boolean(!paired && autoShip && opts.consumePendingNotes && protocol.kind !== 'invalid' && !question && !defer && !noCode);
  if (awaitingInput() && !canDeferNotesToDelivery) return hold();
  if (protocol.kind === 'invalid') return invalid(protocol.reason);
  if (protocol.kind === 'valid' && protocol.result.action === 'deliver' && protocol.result.decided) store.recordWorkOrderEvent({
    workOrderId: wo.id, runId: wo.activeRunId, kind: 'decided', fromStatus: wo.status, toStatus: wo.status, summary: protocol.result.decided,
    model: opts.activeModel, accountSlot: opts.activeAccountSlot, acpSessionId: opts.acpSessionId, costCny: null, error: null,
  });

  // Nobody watches an order that a check started, so a decision may not wait here either.
  const unattended = opts.autoRecover || store.listWorkOrderEvents(wo.id).some(event => event.kind === 'check_completed');
  if (question) {
    if (wo.parentId) {
      return park('needs_info', rawSummary + '\n\n[子单提出业务追问，等待母单汇总：' + question.body + ']', {
        pendingQuestion: question,
      });
    }
    const threadId = resolvePrimaryThreadId(owner()) ?? opts.primaryThreadId;
    // After the owner wrote to the worker, a question may quote that conversation. Only one about a named business standard goes out.
    const asked = 'audience' in question ? question : null;
    const ownerOnly = asked?.audience === 'owner' || Boolean(opts.hasOwnerInstructions && !asked?.standard);
    let delivered = false;
    if (!ownerOnly && (opts.autoReplyNeedsInfo ?? true) && inbox && threadId) {
      const expectedMessageId = store.lastThreadMessageId(wo.id, threadId);
      const source = await inbox.getFeedback(threadId).catch(() => null);
      const latest = owner();
      if (awaitingInput()) return hold();
      // A named standard can cross the private conversation boundary only for a verified recipient.
      const recipient = source
        ? source.id === threadId && source.appId === wo.appId && isPersonReport(source) && source.author !== OWNER_REPLY_AUTHOR
        : !opts.hasOwnerInstructions && !asked?.standard && !paired;
      if (recipient && (resolvePrimaryThreadId(latest) ?? opts.primaryThreadId) === threadId) {
        delivered = await inbox.replyFeedback(threadId, {
          body: question.body, status: 'needs_info', expectedMessageId,
          ...(question.quickReplies.length ? { quickReplies: question.quickReplies } : {}),
        }).catch(error => {
          logger?.warn('Worker question delivery failed', { workOrderId: wo.id, threadId, error: String(error) });
          return false;
        });
      }
    }
    if (!delivered) {
      const workOrder = await parkForOwner({
        store, workOrder: owner(), ...details, worktreePath: keptPath(), inbox, flushNow: Boolean(inbox), logger,
        workerSummary: rawSummary + (ownerOnly ? '\n\n[等待负责人决定，未发送给提交人]' : '\n\n[业务追问未能送达用户，等待负责人决定]'),
      }, requirementFrom({ question, defer: null })!, homeDir);
      return workerResult(workOrder, 'completed', costCny);
    }
    return park('needs_info', rawSummary + '\n\n[Worker 提出业务追问，已暂停发布并发送给用户：' + question.body + ']', {
      pendingQuestion: { body: question.body, quickReplies: question.quickReplies },
    });
  }

  const head = await readGitHead(worktreePath, execCmd);
  const base = baseMainHead ?? await readGitHead(repoRoot, execCmd);
  const customer = paired && new Git(paired.workspace, execCmd);
  const customerBase = customer && orderCustomerBase(homeDir, wo.appId, wo.id);
  const customerHead = customer && await customer.rev();
  const customerUnchanged = !customer || customerHead === customerBase;
  const zeroCommits = customerUnchanged && Boolean(head && base && (head === base || await new Git(worktreePath, execCmd).contains(head, base)));
  if (defer && protocol.kind === 'valid' && !zeroCommits) {
    const workOrder = await parkForOwner({
      store, workOrder: owner(), ...details, worktreePath: keptPath(), inbox, flushNow: Boolean(inbox), logger,
      workerSummary: rawSummary + '\n\n[需要负责人决定 · 分支上的提交已保留]',
    }, defer, homeDir);
    return workerResult(workOrder, 'completed', costCny);
  }
  const requiresEmpty = protocol.kind === 'valid' && (defer || noCode);
  if (requiresEmpty && !zeroCommits) return invalid('声明无需提交，但无法确认工作区与起点一致。');
  if (protocol.kind === 'valid' && protocol.result.action === 'split_proposal') {
    if (wo.parentId) return invalid('子工单不能再次拆分');
    if (!zeroCommits) return invalid('拆分方案必须在不改代码的情况下返回');
    const dirty = await execCmd('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: worktreePath });
    if (dirty.exitCode !== 0 || dirty.stdout.trim() || (customer && await customer.status() !== '')) return invalid('拆分方案必须在不改代码的情况下返回');
    try {
      const parsed = parseSplitProposal({ version: 1, items: protocol.result.splitItems });
      validateSplitPlanForStore(store, wo, parsed);
      const splitPlan: SplitProposal = { ...parsed, planHash: planFingerprint(parsed.items) };
      return park('needs_human', rawSummary + `\n\n[拆分方案待确认：${splitPlan.items.length} 项]`, { splitPlan });
    } catch (error) {
      if (error instanceof SplitError) return invalid(error.message);
      throw error;
    }
  }

  owner();
  // Even an already-merged customer change may still need to be adopted. Keep the pair until review.
  const cleanup: WorktreeCleanupResult = customerUnchanged ? await cleanupWorktreeIfSafe({
    order: wo, homeDir, repoRoot, worktreePath, branchName, baseHead: base, logger,
    execCmd, assertOwner: owner, expectedHead: head,
  }) : { cleaned: false, reason: 'kept_unmerged', mergedIntoHead: false };
  const fresh = owner();
  if (cleanup.dirtyStatus) rawSummary += '\n\ngit status:\n' + cleanup.dirtyStatus.slice(0, 500);
  if (awaitingInput() && !(canDeferNotesToDelivery && cleanup.reason === 'kept_unmerged')) return hold();
  const empty = zeroCommits && cleanup.cleaned && cleanup.reason !== 'already_removed';
  if (requiresEmpty && !empty) return invalid('工作区仍有改动或未能确认已清理。');
  const close = {
    store, workOrder: fresh,
    ...details, worktreePath: keptPath(), inbox, flushNow: Boolean(inbox), logger,
  };
  if (defer && empty) {
    const workOrder = await parkForOwner({
      ...close, workerSummary: rawSummary + '\n\n[需要负责人决定 · 0 提交]',
    }, defer, homeDir);
    return workerResult(workOrder, 'completed', costCny);
  }

  if (pairedDelivery && customer && cleanup.reason === 'kept_unmerged') {
    if (!customerBase || !customerHead || !head || await customer.cleanHead(branchName) !== customerHead) {
      return invalid('客户工作树仍有未提交的改动或无法核对提交。');
    }
    // A product-only repair or late-note continuation cannot certify both checkouts.
    return runDeliveryPipeline({
      ...opts, wo: fresh, expectedEpoch, rawSummary,
      paired: { workspace: customer.cwd, base: customerBase, revision: customerHead, product: head },
      repairDeployGate: undefined, consumePendingNotes: undefined, resolveConflict: undefined, maxShipRecoveryRounds: 0,
    }, protocol);
  }
  if (!paired && autoShip && cleanup.reason === 'kept_unmerged') {
    return runDeliveryPipeline({ ...opts, wo: fresh, expectedEpoch, rawSummary }, protocol);
  }
  if (!paired && autoShip && noCode && empty) {
    const threadId = resolvePrimaryThreadId(fresh);
    if (!threadId && unattended && !wo.parentId) {
      // A captured error has no reporter to answer, and there is nothing to deliver.
      const { workOrder } = await closeWorkOrderAndSyncCloud({
        ...close, status: 'shipped', resolutionKind: 'answered_no_code', workerSummary: rawSummary + '\n\n[无需改代码 · 已结单]',
      });
      return workerResult(workOrder, 'completed', costCny);
    }
    if (!threadId) return park('ready_review', rawSummary);
    const row = store.atomic(() => {
      const { id, appId, title, track, status, activeRunId } = owner();
      transitionWorkOrder(store, {
        id, appId, title, track, status, ...details, worktreePath: null, workerSummary: rawSummary,
      }, { expectedEpoch });
      store.supersedePendingStatus(id);
      return store.enqueueOutbox({
        workOrderId: id, threadId, action: 'reply',
        payload: { body: noCode, status: 'resolved', resolutionNote: noCode,
          answerRunId: activeRunId, expectedMessageId: store.lastThreadMessageId(id, threadId) },
      });
    });
    const sent = await flushCloudOutbox([row], { store, inbox, logger });
    const current = store.getWorkOrder(wo.id)!;
    if (current.activeRunId !== wo.activeRunId) return workerResult(current, 'completed', costCny);
    if (sent.processed && !sent.retried) return hold();
    return park('ready_review', rawSummary);
  }

  const closed = await resolveCloudClosure(store, fresh, inbox ?? null);
  const latest = owner();
  if (awaitingInput()) return hold();
  if (!sameExecution(fresh, latest)) return park('ready_review', rawSummary);
  const merged = Boolean(!paired && autoShip && deliveryScope(store, wo.id) === 'ship' && head && base && head !== base && !zeroCommits && !cycle.priorShippedShas.has(head)
    && cleanup.cleaned && cleanup.mergedIntoHead && cleanup.reason !== 'already_removed');
  const note = merged ? '[已合入主分支并自动清理 worktree]' : cleanup.cleaned ? '[worktree 已自动清理]' : '';
  const workerSummary = note ? rawSummary + '\n\n' + note : rawSummary;
  if (closed) {
    const { workOrder } = await closeWorkOrderAndSyncCloud({
      ...close, workerSummary,
      ...(closed === 'dropped' ? { status: 'dropped' } : { status: 'shipped', resolutionKind: 'cloud_resolved' }),
    });
    return workerResult(workOrder, 'completed', costCny);
  }
  if (merged && head) {
    const { workOrder } = await closeWorkOrderAndSyncCloud({
      ...close, workerSummary, status: 'shipped', resolutionKind: 'merged_only',
      beforeClose: () => recordMergedOnlyDelivery(store, fresh, head, 'main'),
      updateStatusPayload: { status: 'resolved', resolutionNote: extractUserFacingResolutionNote(rawSummary, fresh.title, false) },
    });
    return workerResult(workOrder, 'completed', costCny);
  }
  return park('ready_review', workerSummary, { commit: head });
}

interface InterruptedRun {
  store: DaemonStoreApi; wo: WorkOrderRecord; errorMsg: string;
  worktreePath?: string | null; workerSummary?: string; runCostCny?: number | null;
  wasCancelled?: boolean; inbox?: DeliveryPipelineInput['inbox']; logger?: DaemonLogger;
  repoRoot?: string | null; onIncident?: SelfHealIncidentHandler;
}

// The worker and the next daemon can observe the same exit. Only the owner records and reports it.
export async function settleInterruptedRun(opts: InterruptedRun): Promise<AcpWorkerRunResult> {
  const { store, wo, worktreePath, runCostCny, wasCancelled } = opts;
  const { id, appId, title, track } = wo;
  const run = wo.activeRunId && store.runs.get(wo.activeRunId);
  const delivery = run ? store.deliveries.latest(run) : null;
  const publishing = delivery?.status === 'merging' || delivery?.status === 'deploying';
  // A push alone does not prove deployment. An exit receipt survives a crash before cleanup.
  if (publishing && delivery.deployed && !wasCancelled && !store.operatorNotes.pending(id).length) {
    const { workOrder } = await closeWorkOrderAndSyncCloud({
      store, workOrder: wo, worktreePath, runCostCny, status: 'shipped', resolutionKind: 'deployed',
      inbox: opts.inbox, logger: opts.logger,
      updateStatusPayload: { status: 'resolved', resolutionNote: extractUserFacingResolutionNote(wo.workerSummary, title, true) },
    });
    return workerResult(workOrder);
  }
  const error = !publishing ? opts.errorMsg : delivery.deployed
    ? '部署已成功，请核对后续指示再结单。' : '交付过程中断，请核实合入和部署结果再继续。';
  const parked = transitionWorkOrder(store, {
    id, appId, title, track, status: 'needs_human', workerError: error, runCostCny,
    worktreePath, workerSummary: opts.workerSummary,
  }, { expectedEpoch: wo.executionEpoch, cancelled: wasCancelled, eventKind: publishing ? 'ship_failed' : wasCancelled ? undefined : 'run_failed' });
  if (!publishing && !wasCancelled && opts.onIncident) {
    const kind = /ACP prompt stalled/i.test(error) ? 'worker_stalled' : /timed out after/i.test(error) ? 'worker_timeout' : 'worker_failed';
    emitSelfHealIncident(opts.onIncident, {
      kind, appId, workOrderId: id, threadId: resolvePrimaryThreadId(parked), title, targetRepoRoot: opts.repoRoot,
      worktreePath, acpSessionId: parked.acpSessionId, accountSlot: parked.accountSlot, workerModel: parked.workerModel, error,
    }, opts.logger);
  }
  return workerResult(parked, 'failed', null, error);
}

export async function persistWorkerFailure(opts: InterruptedRun & { execCmd: ExecCmdFn }): Promise<AcpWorkerRunResult> {
  const { wo, store, execCmd, worktreePath, errorMsg, wasCancelled } = opts;
  const current = store.getWorkOrder(wo.id) ?? wo;
  if (current.executionEpoch !== wo.executionEpoch || isTerminalWorkOrderStatus(current.status)) {
    return wasCancelled ? workerResult(current, 'failed', null, errorMsg) : workerResult(current);
  }
  const path = worktreePath && existsSync(worktreePath) ? worktreePath : null;
  const summary = path ? await capturePartialWorktreeSummary(path, execCmd) : null;
  try {
    const latest = assertExecutionOwner(store, wo.id, wo.executionEpoch);
    return await settleInterruptedRun({ ...opts, wo: latest, worktreePath: path ?? undefined, workerSummary: summary ?? undefined });
  } catch (error) {
    if (!(error instanceof ExecutionOwnershipError)) throw error;
    return workerResult(store.getWorkOrder(wo.id) ?? wo);
  }
}

export async function cleanupWorkOrderWorktreeIfSafe(
  wo: WorkOrderRecord,
  opts: {
    readonly repoRoot: string; readonly store: DaemonStoreApi; readonly homeDir?: string; readonly execCmd?: ExecCmdFn; readonly logger?: DaemonLogger;
    readonly handoffHost?: HandoffHost | null;
  },
): Promise<{ readonly workOrder: WorkOrderRecord; readonly cleanup: WorktreeCleanupResult | null }> {
  const { store } = opts;
  const assertOwner = () => {
    const current = store.getWorkOrder(wo.id);
    if (!sameExecution(wo, current) || current.worktreePath !== wo.worktreePath) {
      throw new ExecutionOwnershipError(wo.id, wo.executionEpoch);
    }
    return current;
  };
  try {
    const current = assertOwner();
    if (!wo.worktreePath) return { workOrder: current, cleanup: null };
    const cleanup = await cleanupWorktreeIfSafe({
      order: wo, homeDir: opts.homeDir ?? resolveHomeDir(), repoRoot: opts.repoRoot, worktreePath: wo.worktreePath, sessionRef: wo.sessionRef, assertOwner,
      branchName: sanitizeWorktreeBranch(wo.id), execCmd: opts.execCmd ?? defaultExecCmd, logger: opts.logger, handoffHost: opts.handoffHost,
    });
    const workOrder = cleanup.cleaned
      ? updateWorkOrderMetadata(store, wo.id, { worktreePath: null }, wo.executionEpoch) : current;
    return { workOrder, cleanup };
  } catch (error) {
    if (!(error instanceof ExecutionOwnershipError)) throw error;
    return { workOrder: store.getWorkOrder(wo.id) ?? wo, cleanup: null };
  }
}

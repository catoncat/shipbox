import { planWorker, validModel } from './model-plan';
import { reporterNote } from '@shipbox/core';
import { claimWorkOrderExecution, isTerminalWorkOrderStatus, transitionWorkOrder } from './work-order-transitions';
import { evaluateSplitSchedule, splitExecutionBlocker, type SplitSchedule } from './work-order-split-schedule';
import { errMsg, loadDaemonGlobalConfig, resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { loadDaemonHooks } from './hooks';
import { HttpApiError } from './http-helpers';
import { handoffProbe, hostOf, sendToHandoff, takeoverHost } from './handoff-host';
import { isTerminalRef, terminalState } from './handoff-terminal';
import { handoffWindowRef, isHandoffRef, latestHandoffOwnerRef, takesMessages, type HandoffHost } from './handoff-window';
import { enqueueCloudSync } from './cloud-outbox';
import { awaitsRestart, collectWorkOrderThreadIds, resolvePrimaryThreadId } from './work-order-state';
import type { InboxAdminClient } from './inbox-client';
import { checkProduct, usesCustomer } from './customer-binding';
import { prepareCustomerHandoff } from './order-handoff';
import { boundOrderCustomer } from './order-customer';
import { formatFeedbackDiagnosticsLines } from './triage-prompt';
import { formatOrderHistory } from './work-order-discussions';
import type { AcpWorkerManager, AcpWorkerRunResult } from './plugin-acp-worker';
import { attachWorkOrderInRex, buildRexNotesPrompt, type AttachWorkOrderInRexResult } from './plugin-rex';
import {
  resolveHooksExecution, loadDaemonLocalConfig, resolveDaemonConfigPath,
  resolvePolicyForApp, resolveRexTakeoverTarget,
} from './policy';
import { existingDirectory, resolveRepoRootForApp } from './repo';
import { canTransferToOrb, checkCustomerWorktree, Git, ORB_LOCAL_WORK, resolveWorktreePath, sanitizeWorktreeBranch } from './worktree';
import { isRexContextBloated } from './prompt-cost';
import { shipWorkOrder, type ShipWorkOrderOptions } from './ship';
import { isUndoing, undoWorkOrder } from './undo';
import { UNDO_ACTIVE } from './work-order-eligibility';
import { buildSkillInjectionPrompt, discoverInstalledSkills, resolveSkillsForRoute } from './skills';
import type { AgentRunnerKind, DispatchPolicyConfig, DaemonLogger, DaemonStoreApi, WorkOrderRecord, WorkOrderRoundTrigger, WorkerTier } from './types';

export interface OrderAction {
  readonly workOrderId: string; readonly store: DaemonStoreApi; readonly logger: DaemonLogger;
  readonly homeDir?: string; readonly inbox?: InboxAdminClient | null; readonly execCmd?: ExecCmdFn;
  readonly handoffHost?: HandoffHost | null;
}

export interface TriggerWorkOrderAcpWorkerOptions extends OrderAction {
  readonly workerManager: AcpWorkerManager; readonly background?: boolean; readonly handback?: boolean;
  readonly runner?: AgentRunnerKind; readonly model?: string; readonly workerTier?: WorkerTier; readonly skills?: readonly string[];
  readonly prompt?: string; readonly replyOnShip?: boolean;
  /** Set by automatic recovery. */
  readonly trigger?: WorkOrderRoundTrigger;
}

export interface AttachWorkOrderRexOptions extends OrderAction {
  readonly workerManager?: AcpWorkerManager; readonly forceNew?: boolean;
  readonly prompt?: string; readonly autoContinue?: boolean;
}

export type ShipWorkOrderActionOptions = OrderAction &
  Pick<ShipWorkOrderOptions, 'commitDirty' | 'dryRun' | 'waitForLock' | 'resolutionNote' | 'shipCommand' | 'trigger' | 'republish'>;

function orderContext(opts: OrderAction, wo: WorkOrderRecord) {
  const homeDir = resolveHomeDir(opts.homeDir);
  const cfgPath = resolveDaemonConfigPath(homeDir);
  const daemonConfig = loadDaemonLocalConfig(cfgPath);
  const repoRoot = resolveRepoRootForApp(wo.appId, {
    globalConfig: loadDaemonGlobalConfig(false, homeDir), daemonConfig, store: opts.store, homeDir,
  });
  return { homeDir, cfgPath, repoRoot, policy: resolvePolicyForApp(daemonConfig, wo.appId) };
}

function resolveWorkOrderRepo(opts: OrderAction, allowWorktree = false) {
  const wo = opts.store.getWorkOrder(opts.workOrderId);
  if (!wo) throw new Error(`WorkOrder '${opts.workOrderId}' not found`);
  const ctx = orderContext(opts, wo);
  const repoRoot = ctx.repoRoot ?? (allowWorktree ? wo.worktreePath : null);
  if (!repoRoot) throw new Error(`No repository bound for app '${wo.appId}'. Run 'shipbox daemon bind-repo ${wo.appId} <path>'.`);
  return { ...ctx, wo, repoRoot };
}

function resolveOrderSkills(
  wo: WorkOrderRecord, dispatch: DispatchPolicyConfig, homeDir: string,
  fallback: 'auto_acp' | 'escalate_rex', override?: readonly string[],
) {
  const catalog = discoverInstalledSkills(homeDir);
  const route = wo.triageRoute ?? fallback;
  const policySkills = override ?? (wo.injectedSkills.length ? wo.injectedSkills : dispatch.injectSkillsByRoute[route]);
  return { catalog, skills: resolveSkillsForRoute({ route, track: wo.track, catalog, policySkills }) };
}

function assertExecutionEligible(store: OrderAction['store'], wo: WorkOrderRecord) {
  const blocker = isUndoing(wo.id) ? UNDO_ACTIVE : splitExecutionBlocker(store, wo);
  if (blocker) throw new HttpApiError(409, blocker.code, blocker.message);
  if (wo.activeRunId && store.runs.get(wo.activeRunId)?.ownerKind === 'manual') {
    throw new HttpApiError(409, 'worker_active', '工单正在发布，请完成后再转交。');
  }
}

function assertHandoffDirectory(wo: WorkOrderRecord, homeDir: string, handback = false) {
  if (!wo.worktreePath) return;
  const path = existingDirectory(wo.worktreePath, homeDir);
  if (!path || (handback && path !== resolveWorktreePath(homeDir, wo.appId, wo.id))) {
    throw new HttpApiError(409, 'worktree_changed', '无法确认原工作区，请先核对工单的工作目录。');
  }
}

/** A handback must reuse the exact pair. A new checkout would hide the person's edits. */
function heldCustomer(wo: WorkOrderRecord, homeDir: string, repoRoot: string) {
  const paired = boundOrderCustomer(homeDir, wo.appId, wo.id, repoRoot);
  if (!paired && usesCustomer(homeDir, wo.appId, repoRoot)) throw new Error('无法确认原客户工作树，请先核对工单目录。');
  return paired;
}

const EXPLICIT_HEAVY_TIER_RE = /(?:高思考|深度思考|高配模型|重型模型|升[级档].{0,4}(?:高配|重型|heavy)|(?:use|switch\s+to|escalate\s+to)\s+(?:a\s+)?(?:heavy|high[- ]?(?:thinking|effort|reasoning))|heavy[\s-]?tier|high[\s-]?(?:thinking|effort)\s+model)/gi;
/** Words right before or after a match that turn it into a refusal. "级别" and "特别" only end in a refusing word. */
const REFUSED_BEFORE = /(?:不用|不要|不必|不需要|不想|无需|无须|没必要|禁止|(?<![特级分区个类判])别)(?:再|去|给我|任何|使用|用|开启|启用|开|切换到|切到|换成|换|上|走|选|做|搞|进行){0,3}\s*$|\b(?:don['’]?t|do not|not|never|no|without|avoid)(?:\s+(?:need|want|to|use|using|switch|escalate|a|the|any)){0,4}\s+$/i;
const REFUSED_AFTER = /^(?:模型|模式|度)?(?:就|都)?(?:不用|不要|不必|不需要|没必要)了?(?:$|[\s，,。.；;！!])/;

/** Detects an explicit operator request for the heavy/high-thinking tier in free-text notes or prompts. */
export function inferRequestedWorkerTier(texts: readonly (string | null | undefined)[]): WorkerTier | undefined {
  for (const text of texts) {
    for (const match of text?.matchAll(EXPLICIT_HEAVY_TIER_RE) ?? []) {
      const end = match.index + match[0].length;
      if (!REFUSED_BEFORE.test(text!.slice(0, match.index)) && !REFUSED_AFTER.test(text!.slice(end))) return 'heavy';
    }
  }
  return undefined;
}

export async function triggerWorkOrderAcpWorker(opts: TriggerWorkOrderAcpWorkerOptions): Promise<{
  readonly started: boolean; readonly workOrder: WorkOrderRecord; readonly result?: AcpWorkerRunResult;
}> {
  const { wo, repoRoot, homeDir, policy } = resolveWorkOrderRepo(opts);
  const { dispatch, triage } = policy;
  if (wo.manualControl && !opts.handback) {
    throw new HttpApiError(409, 'manual_control', '工单已由人工接管。请先关闭接管窗口，再确认交还自动开发（--handback）。');
  }
  if (opts.handback && !wo.manualControl) throw new HttpApiError(409, 'work_order_changed', '工单已变化，请刷新后再确认交还。');
  if (wo.activeRunId && !opts.handback) return { started: false, workOrder: wo };
  assertExecutionEligible(opts.store, wo);
  const requestedTier = opts.workerTier ?? (
    !opts.model?.trim() && (dispatch.heavyWorkerModel || dispatch.modelRoutes?.heavy)
      ? inferRequestedWorkerTier([opts.prompt, ...opts.store.operatorNotes.pending(wo.id).map(n => n.body)])
      : undefined
  );
  const plan = planWorker(dispatch, {
    ...wo, track: wo.track === 'C' ? 'B' : wo.track, workerTier: requestedTier ?? wo.workerTier,
  }, opts);
  if (!validModel({ runner: plan.runner, model: plan.workerModel })) {
    throw new HttpApiError(400, 'invalid_model', '所选模型与当前工具不匹配。');
  }
  if (plan.runner === 'amp-orb' && usesCustomer(homeDir, wo.appId, repoRoot)) {
    throw new HttpApiError(409, 'local_work', '分户工单需要本机客户工作树，请改用本地执行器。');
  }
  if (opts.handback) {
    assertHandoffDirectory(wo, homeDir, true);
    try {
      const paired = heldCustomer(wo, homeDir, repoRoot);
      if (paired) {
        if (!wo.worktreePath) throw new Error('无法确认原产品工作树，请先核对工单目录。');
        checkProduct(wo.worktreePath, paired.product);
        await checkCustomerWorktree(new Git(repoRoot, opts.execCmd ?? defaultExecCmd), wo.worktreePath, sanitizeWorktreeBranch(wo.id));
      }
    } catch (error) {
      throw new HttpApiError(409, 'worktree_changed', errMsg(error));
    }
    const ownerRef = latestHandoffOwnerRef(opts.store, wo.id);
    const host = hostOf(wo.sessionRef, { ...opts, homeDir });
    const probe = () => handoffProbe(host, homeDir)(wo.sessionRef, ownerRef);
    let windowState = await probe();
    if (windowState === 'open' && takesMessages(wo.sessionRef)) {
      const windows = host!.connect(repoRoot, wo.appId);
      if (windows.close) {
        const { target } = await windows.find(wo.sessionRef);
        if (target && (await windows.close(target)).ok) windowState = await probe();
      }
    }
    const targetRef = wo.sessionRef ?? ownerRef;
    const state = windowState ?? (targetRef ? await loadDaemonHooks(policy.hooksModule, repoRoot)
      .then(hooks => hooks?.onHandoffStatus?.({ workOrder: wo, targetRef, repoRoot, policy }))
      .catch(error => opts.logger.warn('Cannot verify the handoff owner', { workOrderId: wo.id, error: errMsg(error) })) : undefined);
    if (state !== 'closed') {
      throw new HttpApiError(409, 'manual_control', state === 'open'
        ? '请先关闭该工单的接管窗口，再交还自动开发。'
        : '无法确认接管窗口已关闭。请核对原接管窗口及连接后重试。');
    }
    const latest = opts.store.getWorkOrder(wo.id);
    if (!latest?.manualControl || latest.sessionRef !== wo.sessionRef || latest.executionEpoch !== wo.executionEpoch) {
      throw new HttpApiError(409, 'work_order_changed', '工单已变化，请刷新后再确认交还。');
    }
  }
  const { catalog, skills } = resolveOrderSkills(wo, dispatch, homeDir, 'auto_acp', opts.skills);
  const resolvedSkillIds = opts.skills === undefined && wo.injectedSkills.length > 0 ? wo.injectedSkills : skills.map(s => s.id);
  const parentOrder = wo.parentId ? opts.store.getWorkOrder(wo.parentId) : null;
  const splitPrompt = parentOrder ? splitChildPrompt(parentOrder, wo) : '';
  const operatorPrompt = [
    opts.handback ? '人工已交还开发。先检查当前分支的提交和未提交改动，保留已有成果，结合最新反馈继续。' : '',
    splitPrompt, opts.prompt?.trim(),
  ].filter(Boolean).join('\n');
  const reopen = isTerminalWorkOrderStatus(wo.status);
  const requirement = wo.kind === 'requirement';
  if (plan.runner === 'amp-orb' && (opts.handback || wo.worktreePath)) {
    const safe = wo.worktreePath && await canTransferToOrb(wo.worktreePath, sanitizeWorktreeBranch(wo.id), opts.execCmd ?? defaultExecCmd);
    if (!safe) throw new HttpApiError(409, 'local_work', ORB_LOCAL_WORK);
  }
  // A takeover can start while the window or Git checks are awaiting a reply.
  if (opts.workerManager.isRunning(wo.id)) return { started: false, workOrder: opts.store.getWorkOrder(wo.id) ?? wo };
  const targetWo = transitionWorkOrder(opts.store, {
    id: wo.id, appId: wo.appId, title: wo.title, status: 'queued', track: wo.track === 'C' ? 'B' : wo.track,
    ...(requirement ? { kind: 'feedback' as const } : {}),
    injectedSkills: resolvedSkillIds, workerError: null,
    ...(requestedTier ? { workerTier: requestedTier } : {}),
    ...(opts.handback || isHandoffRef(wo.sessionRef) ? { manualControl: false, sessionRef: reopen ? null : wo.acpSessionId } : {}),
  }, { expectedEpoch: wo.executionEpoch, reopen });
  if (requirement) {
    await enqueueCloudSync({
      store: opts.store, inbox: opts.inbox ?? null, workOrderId: wo.id, threadIds: collectWorkOrderThreadIds(targetWo),
      action: 'update_status', payload: { kind: 'feedback' }, flushNow: Boolean(opts.inbox), logger: opts.logger,
    });
  }
  const job = opts.workerManager.runWorkOrder(targetWo, {
    trigger: opts.trigger ?? (reopen ? 'rework' : wo.status === 'needs_info' ? 'followup' : wo.workerError ? 'retry' : 'manual'),
    ...dispatch, repoRoot, homeDir, store: opts.store, logger: opts.logger, inbox: opts.inbox ?? null,
    ...plan,
    promptTimeoutMs: dispatch.workerTimeoutMs, autoReplyNeedsInfo: triage.autoReplyNeedsInfo,
    skillsCatalog: catalog, operatorPrompt: operatorPrompt || undefined, replyOnShip: opts.replyOnShip,
  });
  if (opts.background) {
    void job.catch(err => opts.logger.error('Background ACP worker error', { workOrderId: wo.id, error: errMsg(err) }));
    return { started: true, workOrder: opts.store.getWorkOrder(wo.id) ?? targetWo };
  }
  const result = await job;
  return { started: result.outcome !== 'already_running', workOrder: result.workOrder, result };
}

/** Start the orders whose owner replied while the daemon could not take new work. */
export async function startAnsweredOrders(
  opts: Omit<TriggerWorkOrderAcpWorkerOptions, 'workOrderId'>,
): Promise<readonly string[]> {
  const { store, logger } = opts;
  const started: string[] = [];
  for (const id of store.operatorNotes.waiting().keys()) {
    const wo = store.getWorkOrder(id);
    // Recovery serves the requests without a note. It checks the last deployment first.
    if (!wo || !awaitsRestart(store, wo)) continue;
    try {
      if ((await triggerWorkOrderAcpWorker({ ...opts, workOrderId: id, background: true })).started) started.push(id);
    } catch (error) {
      logger.warn('Could not start an answered order', { workOrderId: id, error: errMsg(error) });
    }
  }
  return started;
}

interface RexTakeoverMeta {
  readonly worktreePath?: string | null;
  readonly acpSessionId?: string | null;
  readonly workerRunner?: AgentRunnerKind | null;
  readonly workerModel?: string | null;
}

function takeRexControl(
  store: DaemonStoreApi, wo: WorkOrderRecord, sessionRef: string | null, reopen: boolean,
  ownerRef = sessionRef, meta?: RexTakeoverMeta,
) {
  return store.atomic(() => {
    const { id, appId, title, track, status, executionEpoch: expectedEpoch } = wo;
    if (isTerminalWorkOrderStatus(status) && !reopen) {
      return transitionWorkOrder(store, { id, appId, title, track, status, sessionRef }, { expectedEpoch, eventKind: 'rex_attached' });
    }
    const order = reopen
      ? transitionWorkOrder(store, { id, appId, title, track, status: 'in_progress', worktreePath: meta?.worktreePath }, { expectedEpoch, reopen })
      : wo;
    if (order.activeRunId && order.manualControl && order.sessionRef === sessionRef) return order;
    return claimWorkOrderExecution(store, id, {
      ownerKind: 'rex', ownerRef, sessionRef, trigger: reopen ? 'rework' : 'rex', expectedEpoch: order.executionEpoch,
      status: status === 'ready_review' ? status : 'in_progress', manualControl: true,
      acpSessionId: meta?.acpSessionId !== undefined ? meta.acpSessionId : order.acpSessionId,
      ...(meta?.workerRunner !== undefined ? { workerRunner: meta.workerRunner } : {}),
      ...(meta?.workerModel !== undefined ? { workerModel: meta.workerModel } : {}),
    });
  });
}

async function reopenInRex(
  opts: OrderAction, wo: WorkOrderRecord, sessionRef: string | null, ownerRef = sessionRef, meta?: RexTakeoverMeta,
) {
  const updated = takeRexControl(opts.store, wo, sessionRef, true, ownerRef, meta);
  await enqueueCloudSync({
    store: opts.store, inbox: opts.inbox ?? null, workOrderId: wo.id, threadIds: collectWorkOrderThreadIds(updated),
    action: 'update_status', payload: { status: 'in_progress', reopen: true, progressNote: reporterNote('takenOver') },
    flushNow: Boolean(opts.inbox), logger: opts.logger,
  });
  return updated;
}

export async function forwardOperatorNoteToRex(opts: OrderAction & { readonly body: string }) {
  const wo = opts.store.getWorkOrder(opts.workOrderId);
  if (!wo || !takesMessages(wo.sessionRef)) return { delivered: false };
  assertExecutionEligible(opts.store, wo);
  const { homeDir, repoRoot, policy } = orderContext(opts, wo);
  if (!repoRoot) return { delivered: false };
  const paired = boundOrderCustomer(homeDir, wo.appId, wo.id, repoRoot);
  if (!paired && usesCustomer(homeDir, wo.appId, repoRoot)) return { delivered: false };
  const baseLine = buildRexNotesPrompt(wo, [{ body: opts.body }], policy.dispatch.allowAutoShip);
  if (!baseLine) return { delivered: false };
  const liveRex = opts.store.promptLedger.liveRexUsage(wo.id);
  const bloatHint = liveRex && isRexContextBloated(liveRex.turns, liveRex.cny)
    ? ` （提示：当前接管会话已 ${liveRex.turns} 轮，均价 ¥${(liveRex.cny / liveRex.turns).toFixed(2)}/轮，建议先 /compact 或新开会话以控成本）`
    : '';
  const line = baseLine + bloatHint;
  if (!await sendToHandoff({ ...opts, homeDir, repoRoot, ref: wo.sessionRef, line })) return { delivered: false };
  const updatedWo = isTerminalWorkOrderStatus(wo.status)
    ? await reopenInRex(opts, wo, wo.sessionRef, wo.sessionRef, paired ? { worktreePath: wo.worktreePath } : undefined)
    : opts.store.getWorkOrder(wo.id) ?? wo;
  return { delivered: true, workOrder: updatedWo };
}

const rexAttachQueues = new Map<string, Promise<unknown>>();

export function attachWorkOrderRex(opts: AttachWorkOrderRexOptions): Promise<AttachWorkOrderInRexResult> {
  const initial = opts.store.getWorkOrder(opts.workOrderId);
  const key = initial?.parentId ?? opts.workOrderId;
  const previous = rexAttachQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => attachWorkOrderRexLocked(opts));
  rexAttachQueues.set(key, next);
  return next.finally(() => {
    if (rexAttachQueues.get(key) === next) rexAttachQueues.delete(key);
  });
}

async function attachWorkOrderRexLocked(opts: AttachWorkOrderRexOptions): Promise<AttachWorkOrderInRexResult> {
  const { wo, repoRoot, homeDir, cfgPath, policy } = resolveWorkOrderRepo(opts, true);
  assertExecutionEligible(opts.store, wo);
  const releaseHandoff = opts.workerManager?.beginRexHandoff(wo.id);
  let handedOffFromWorker = false;
  try {
    handedOffFromWorker = opts.workerManager ? await opts.workerManager.handoffWorkOrderToRex(wo.id) : false;
    const current = opts.store.getWorkOrder(wo.id) ?? wo;
    if (current.executionEpoch !== wo.executionEpoch) assertExecutionEligible(opts.store, current);
    const owner = current.activeRunId && opts.store.runs.get(current.activeRunId)?.ownerKind;
    if ((owner === 'acp' || owner === 'sidecar') && (!handedOffFromWorker || current.activeRunId !== wo.activeRunId)) {
      throw new HttpApiError(409, 'worker_active', '后台任务尚未停止，请稍后再接管');
    }
    assertHandoffDirectory(current, homeDir);
    if (current.manualControl) heldCustomer(current, homeDir, repoRoot);
    const paired = await prepareCustomerHandoff(opts, current, homeDir, repoRoot, policy.dispatch.bootstrapCommand);
    const latestWo = paired?.order ?? current;
    const existingTerminal = isTerminalRef(latestWo.sessionRef) && terminalState(homeDir, latestWo.sessionRef) === 'open';
    const quiet = !opts.prompt?.trim() && (opts.autoContinue === false || existingTerminal);
    const { pendingNotes, discussionBrief } = opts.store.atomic(() => ({
      pendingNotes: quiet ? [] : opts.store.operatorNotes.pending(latestWo.id),
      discussionBrief: formatOrderHistory(opts.store, latestWo.id, 8_000),
    }));
    const notePrompt = buildRexNotesPrompt(latestWo, pendingNotes, policy.dispatch.allowAutoShip);
    const effectivePrompt = [opts.prompt?.trim(), notePrompt].filter(Boolean).join(' ') || undefined;
    const takeControl = async (sessionRef: string | null, ownerRef = sessionRef, meta?: RexTakeoverMeta) => {
      if (isTerminalWorkOrderStatus(latestWo.status) && effectivePrompt) {
        await reopenInRex(opts, latestWo, sessionRef, ownerRef, paired ? { ...meta, worktreePath: latestWo.worktreePath } : meta);
      } else {
        takeRexControl(opts.store, latestWo, sessionRef, false, ownerRef, meta);
      }
      // A command handed to a person may never be run. Reconcile those notes on handback.
      if (isTerminalRef(sessionRef)) opts.store.operatorNotes.markSending(pendingNotes, true);
      else for (const n of pendingNotes) opts.store.operatorNotes.markDelivered(n.id, 'live');
    };

    const hooks = await loadDaemonHooks(policy.hooksModule, repoRoot).catch(() => null);
    const handoff = await hooks?.onHandoff?.({
      workOrder: latestWo, repoRoot, worktreePath: latestWo.worktreePath,
      prompt: effectivePrompt, forceNew: opts.forceNew, autoContinue: opts.autoContinue, policy,
    });
    if (handoff?.handled) {
      const rexBlockId = handoff.targetRef ?? null;
      await takeControl(rexBlockId, rexBlockId, { acpSessionId: latestWo.acpSessionId });
      return { outcome: 'spawned_new', rexWindowId: null, rexBlockId, acpSessionId: latestWo.acpSessionId };
    }

    const { skills } = resolveOrderSkills(latestWo, policy.dispatch, homeDir, 'escalate_rex');
    const threadId = resolvePrimaryThreadId(latestWo);
    const target = resolveRexTakeoverTarget(latestWo, policy.dispatch, Boolean(opts.forceNew));
    const diagnosticLines = paired ? formatFeedbackDiagnosticsLines(paired.feedback)
      : !target.resumeSessionId && opts.inbox && threadId
      ? await opts.inbox.getFeedback(threadId).then(formatFeedbackDiagnosticsLines).catch(err => {
        opts.logger.warn('Failed to fetch feedback diagnostics for the takeover', {
          workOrderId: latestWo.id, threadId, error: errMsg(err),
        });
        return [];
      }) : undefined;
    const res = await attachWorkOrderInRex({
      workOrder: latestWo, repoRoot, homeDir, forceNew: opts.forceNew, customerWorkspace: paired?.customerWorkspace,
      takeoverTarget: target,
      ownerRef: latestWo.manualControl ? latestHandoffOwnerRef(opts.store, latestWo.id) : null,
      resumePrompt: effectivePrompt, autoContinue: opts.autoContinue, handedOffFromWorker,
      allowAutoShip: policy.dispatch.allowAutoShip,
      discussionBrief,
      diagnosticLines,
      skillPrompt: buildSkillInjectionPrompt(skills),
      executionResolver: ctx => resolveHooksExecution(cfgPath, latestWo.appId, ctx, opts.logger),
      execCmd: opts.execCmd, handoffHost: opts.handoffHost,
    });
    const windowRef = handoffWindowRef(res.rexWindowId);
    const rexMeta = res.outcome === 'woke_existing'
      ? undefined
      : { acpSessionId: res.acpSessionId, workerRunner: res.runner, workerModel: res.model ?? null };
    await takeControl(res.rexBlockId ?? windowRef, windowRef ?? res.rexBlockId, rexMeta);
    return res;
  } catch (err) {
    if (handedOffFromWorker) {
      const current = opts.store.getWorkOrder(wo.id);
      if (current && current.executionEpoch === wo.executionEpoch && (current.status === 'in_progress' || current.status === 'verifying') && !isHandoffRef(current.sessionRef)) {
        transitionWorkOrder(opts.store, {
          id: current.id, appId: current.appId, title: current.title, status: 'needs_human', track: current.track,
          workerError: `移交 ${takeoverHost({ ...opts, homeDir }).name} 失败：${errMsg(err)}`,
        }, { expectedEpoch: wo.executionEpoch, eventKind: 'run_failed' });
      }
    }
    throw err;
  } finally {
    releaseHandoff?.();
  }
}

export async function shipWorkOrderAction(opts: ShipWorkOrderActionOptions) {
  const { wo, repoRoot, homeDir, policy } = resolveWorkOrderRepo(opts);
  return shipWorkOrder({
    workOrder: wo, repoRoot, store: opts.store, homeDir, logger: opts.logger,
    shipCommand: opts.shipCommand ?? policy.dispatch.shipCommand, verifyCommand: policy.dispatch.verifyCommand,
    generateCommand: policy.dispatch.generateCommand, afterMergeCommand: policy.dispatch.afterMergeCommand,
    deploymentCheckCommand: policy.dispatch.deploymentCheckCommand,
    commitDirty: opts.commitDirty, dryRun: opts.dryRun, waitForLock: opts.waitForLock, resolutionNote: opts.resolutionNote,
    inbox: opts.inbox ?? null, execCmd: opts.execCmd, trigger: opts.trigger, republish: opts.republish,
  });
}

/** Refuses at once when the project is not set up. Everything after that is reported on the order. */
export function undoWorkOrderAction(opts: OrderAction) {
  const { wo, repoRoot, homeDir, policy: { dispatch } } = resolveWorkOrderRepo(opts);
  return undoWorkOrder({
    workOrder: wo, repoRoot, homeDir, store: opts.store, logger: opts.logger, inbox: opts.inbox ?? null, execCmd: opts.execCmd,
    shipCommand: dispatch.shipCommand, verifyCommand: dispatch.verifyCommand, generateCommand: dispatch.generateCommand,
    deploymentCheckCommand: dispatch.deploymentCheckCommand, bootstrapCommand: dispatch.bootstrapCommand,
  });
}

export interface SplitWorkOrderActionOptions extends OrderAction {
  readonly workerManager?: AcpWorkerManager;
  readonly mode?: import('./types').SplitMode;
  readonly idempotencyKey?: string;
  readonly dispatch?: boolean;
  readonly background?: boolean;
}

export interface SplitWorkOrderActionResult {
  readonly parent: WorkOrderRecord;
  readonly children: readonly WorkOrderRecord[];
  readonly requirements: readonly WorkOrderRecord[];
  readonly linked: readonly WorkOrderRecord[];
  readonly dropped: readonly string[];
  readonly alreadyApplied: boolean;
  readonly dispatched: readonly string[];
  readonly removed?: readonly string[];
}

export function splitChildPrompt(parent: WorkOrderRecord, child: WorkOrderRecord): string {
  const scope = child.scopePaths?.length ? `\n允许改动范围：${child.scopePaths.join(', ')}` : '';
  return [
    `这是母工单 ${parent.id}「${parent.title}」拆出的独立子工单 ${child.id}。`,
    '只处理本单标题与验收范围，完成并提交后按 shipbox-worker 协议 deliver。',
    '不要回复提报人，不要修改云端状态；母工单统一对外汇报。',
  ].join('\n') + scope;
}

export async function splitWorkOrderAction(opts: OrderAction & {
  action: 'propose' | 'apply' | 'rollback';
  plan?: import('./types').SplitProposal;
  workerManager?: AcpWorkerManager;
  mode?: import('./types').SplitMode;
  idempotencyKey?: string;
  expectedPlanHash?: string;
  dispatch?: boolean;
  background?: boolean;
  /** Later children stay queued while the daemon drains or stops. */
  paused?: () => boolean;
}): Promise<SplitWorkOrderActionResult> {
  const { store, logger } = opts;
  const {
    proposeSplit, applySplit, rollbackSplit, validateSplitApply,
  } = await import('./work-order-split');
  const initial = store.getWorkOrder(opts.workOrderId);
  if (!initial) throw new HttpApiError(404, 'not_found', `WorkOrder '${opts.workOrderId}' not found`);
  if (opts.action === 'propose') {
    if (!opts.plan) throw new HttpApiError(400, 'invalid_split', '拆分方案为空');
    const parent = proposeSplit(store, { workOrderId: initial.id, plan: opts.plan });
    return { parent, children: [], requirements: [], linked: [], dropped: [], alreadyApplied: false, dispatched: [] };
  }
  if (opts.action === 'rollback') {
    const rolled = rollbackSplit(store, { workOrderId: initial.id });
    return {
      parent: rolled.parent, children: [], requirements: [], linked: [], dropped: [],
      alreadyApplied: false, dispatched: [], removed: rolled.removed,
    };
  }
  let parent = store.getWorkOrder(initial.id)!;
  const applyOptions = {
    workOrderId: parent.id, items: opts.plan, idempotencyKey: opts.idempotencyKey,
    expectedPlanHash: opts.expectedPlanHash, mode: opts.mode, autoDispatch: opts.dispatch !== false,
  };
  if (parent.activeRunId && opts.workerManager?.isRunning(parent.id)) {
    const preflight = validateSplitApply(store, applyOptions, true);
    if (!preflight.replay) {
      await opts.workerManager.cancelWorkOrder(parent.id, store);
      parent = store.getWorkOrder(initial.id)!;
      validateSplitApply(store, { ...applyOptions, workOrderId: parent.id }, true);
    }
  }
  const result = applySplit(store, applyOptions);
  const dispatched: string[] = [];
  if (!result.alreadyApplied && opts.dispatch !== false && opts.workerManager && result.children.length > 0) {
    const failDroppedDeps = (schedule: SplitSchedule) => {
      for (const child of schedule.orderedChildren) {
        const ev = schedule.evaluations.get(child.id);
        if (ev?.state !== 'dependency_dropped') continue;
        const latest = store.getWorkOrder(child.id);
        if (!latest || latest.status !== 'queued' || latest.activeRunId) continue;
        transitionWorkOrder(store, {
          id: latest.id, appId: latest.appId, title: latest.title, track: latest.track,
          status: 'needs_human', workerError: `前置子单 ${ev.blockingDepId ?? ev.blockingDepKey} 未交付（${ev.blockingDepStatus}）`,
        }, { expectedEpoch: latest.executionEpoch });
      }
    };
    const runChild = async (child: WorkOrderRecord) => {
      let latest = store.getWorkOrder(child.id);
      if (!latest || latest.status !== 'queued' || latest.activeRunId) return;
      try {
        const started = await triggerWorkOrderAcpWorker({
          ...opts, workOrderId: child.id, workerManager: opts.workerManager!,
          background: false, prompt: splitChildPrompt(result.parent, child),
        });
        if (started.started) dispatched.push(child.id);
      } catch (err) {
        logger.warn('Split child dispatch failed', { parentId: result.parent.id, childId: child.id, error: errMsg(err) });
        latest = store.getWorkOrder(child.id);
        if (latest && latest.status === 'queued' && !latest.activeRunId) {
          transitionWorkOrder(store, {
            id: latest.id, appId: latest.appId, title: latest.title, track: latest.track,
            status: 'needs_human', workerError: `拆分派发失败：${errMsg(err).slice(0, 300)}`,
          }, { expectedEpoch: latest.executionEpoch });
        }
      }
    };
    const mode = opts.mode ?? result.parent.splitMode ?? 'sequential';
    const runChildren = async () => {
      if (mode !== 'parallel') {
        while (!opts.paused?.()) {
          const latestParent = store.getWorkOrder(result.parent.id);
          if (!latestParent || latestParent.manualControl || isTerminalWorkOrderStatus(latestParent.status)) break;
          const schedule = evaluateSplitSchedule(store, latestParent);
          failDroppedDeps(schedule);
          const next = schedule.orderedChildren.find(c => schedule.evaluations.get(c.id)?.state === 'ready');
          if (!next) break;
          await runChild(next);
          const afterParent = store.getWorkOrder(result.parent.id);
          if (!afterParent || evaluateSplitSchedule(store, afterParent).evaluations.get(next.id)?.state === 'ready') break;
        }
        return;
      }
      const latestParent = store.getWorkOrder(result.parent.id);
      if (!latestParent || latestParent.manualControl || isTerminalWorkOrderStatus(latestParent.status)) return;
      const schedule = evaluateSplitSchedule(store, latestParent);
      failDroppedDeps(schedule);
      await Promise.all(
        schedule.orderedChildren.filter(c => schedule.evaluations.get(c.id)?.state === 'ready').map(runChild),
      );
    };
    if (opts.background === false) await runChildren();
    else void runChildren();
  }
  return { ...result, dispatched };
}

import type {
  WorkOrderAction, WorkOrderActionInfo, WorkOrderIssue, WorkOrderIssueCode, WorkOrderTakeover,
} from './client';
import { detectAcpSoftFailure, NETWORK_ERR_RE, QUOTA_ERR_RE, terminalAcpError } from './execution';
import { DEPLOYMENT_UNKNOWN, readDeploymentReceipt } from './deployment-receipt';
import { deliveryScope, PREVIEW_ONLY } from './delivery-scope';
import { pendingRelease } from './order-review';
import { isHandoffRef } from './handoff-window';
import { resolvePrimaryThreadId } from './work-order-state';
import { SplitError, validateSplitApply, validateSplitRollback } from './work-order-split';
import {
  closedParentBlocker, isSplitParent, splitClosureBlocker, splitExecutionBlocker, type Blocker,
} from './work-order-split-schedule';
import { isTerminalWorkOrderStatus, type DaemonStoreApi, type WorkOrderRecord } from './types';

export interface ActionContext {
  readonly store: DaemonStoreApi;
  readonly draining: boolean;
  readonly workerActive: (id: string) => boolean;
  readonly discussionActive?: (id: string) => boolean;
  readonly undoing?: (id: string) => boolean;
  readonly checkEnabled: (appId: string) => boolean;
}

const block = (code: string, message: string): Blocker<string> => ({ code, message });
const manualControl = (wo: WorkOrderRecord) => wo.manualControl ? block('manual_control', '工单已由人工接管，请先交还自动开发。') : null;

export const drainBlocker = (draining: boolean) => draining
  ? block('daemon_draining', '守护进程正在等待进行中任务完成后自动重启，暂不接受新 ACP 任务') : null;

/** Work that starts now would be based on code that is about to change, and would end the undo halfway. */
export const UNDO_ACTIVE = block('undo_active', '正在撤回本次改动，请稍候。');

function undoBlocker(ctx: ActionContext, wo: WorkOrderRecord) {
  if (wo.status !== 'shipped' || wo.resolutionKind !== 'deployed') return block('not_deployed', '工单没有已上线的改动。');
  if (wo.parentId) return block('child_order', '子工单的改动不能单独撤回');
  if (isSplitParent(ctx.store, wo)) return block('split_parent', '拆分工单包含多处改动，不能自动撤回');
  const deliveries = ctx.store.deliveries.list(wo.id);
  if (readDeploymentReceipt(deliveries.findLast(d => d.deployed)?.receipt ?? null)?.batch) {
    return block('batch_release', '多条工单一起上线，不能单独撤回其中一条。');
  }
  return drainBlocker(ctx.draining) ?? (deliveries.some(d => d.merged) ? null
    : block('no_delivery', '没有本工单的合并记录，不能自动撤回。'));
}

export function triageBlocker(wo: WorkOrderRecord) {
  if (wo.manualControl) return manualControl(wo);
  if (wo.activeRunId || ['in_progress', 'verifying', 'queued'].includes(wo.status)) {
    return block('work_order_active', '工单正在处理中，不能重新分诊。可以补充要求或先中止运行。');
  }
  return isTerminalWorkOrderStatus(wo.status) ? block('work_order_closed', '工单已结束，如需继续处理请发起返工。') : null;
}

export function followUpBlocker(wo: WorkOrderRecord) {
  if (isTerminalWorkOrderStatus(wo.status)) return block('work_order_closed', '该工单已结束，无需再发起跟进。');
  return wo.activeRunId && !isHandoffRef(wo.sessionRef) ? block('worker_active', '该工单正在后台执行中，暂不能重复跟进。') : null;
}

export function shipBlocker(store: DaemonStoreApi, wo: WorkOrderRecord) {
  if (isTerminalWorkOrderStatus(wo.status) && !(wo.status === 'shipped' && wo.resolutionKind === 'merged_only')) {
    return block('work_order_closed', '工单已结束，不能再次合入部署。');
  }
  if (deliveryScope(store, wo.id) !== 'ship') return block('preview_only', PREVIEW_ONLY);
  if (pendingRelease(store, wo)) return block('deployment_unknown', '改动已推送，等待核实正在运行的版本。');
  const takenOver = wo.status === 'in_progress' && (wo.manualControl || isHandoffRef(wo.sessionRef));
  return ['in_progress', 'queued', 'verifying'].includes(wo.status) && !takenOver
    ? block('work_order_active', `工单 ${wo.id} 当前处于 ${wo.status} 状态，已禁止外部合入部署以防干扰正在运行的 Worker。`) : splitExecutionBlocker(store, wo);
}

function splitBlocker(validate: () => unknown) {
  try {
    validate();
    return null;
  } catch (error) {
    if (error instanceof SplitError) return block(error.code, error.message);
    throw error;
  }
}

const statusAfter = (action: 'close' | 'drop') => ({ close: 'shipped', drop: 'dropped' } as const)[action];
const repeats = (wo: WorkOrderRecord, action: 'close' | 'drop') => wo.status === statusAfter(action);

/** Why the daemon would refuse this action now. Request handlers and the published action list share these rules. */
export function actionBlocker(ctx: ActionContext, wo: WorkOrderRecord, action: WorkOrderAction): Blocker<string> | null {
  const { store } = ctx;
  // Words are kept for later. The daemon starts them once the undo has ended.
  if (!['note', 'reply', 'cancel', 'digest'].includes(action) && ctx.undoing?.(wo.id)) return UNDO_ACTIVE;
  switch (action) {
    case 'triage': return triageBlocker(wo) ?? drainBlocker(ctx.draining);
    case 'check':
      return wo.kind === 'requirement' && wo.status === 'collected' && !wo.manualControl && !wo.activeRunId && !wo.nextStep
        && ctx.checkEnabled(wo.appId)
        ? null : block('check_unavailable', '仅可核查已收录、尚未处理且已启用核查的需求。');
    case 'run':
    case 'develop':
      return manualControl(wo) ?? splitExecutionBlocker(store, wo) ?? drainBlocker(ctx.draining);
    case 'handback':
      return wo.manualControl ? splitExecutionBlocker(store, wo) ?? drainBlocker(ctx.draining)
        : block('not_taken_over', '工单未由人工接管，无需交还。');
    case 'takeover': return splitExecutionBlocker(store, wo);
    case 'follow_up': return followUpBlocker(wo);
    case 'ship': return shipBlocker(store, wo);
    case 'reply':
      if (wo.parentId) return block('child_order', '子工单不直接回复提报人，请在母工单处理');
      return resolvePrimaryThreadId(wo) ? null : block('no_linked_thread', 'WorkOrder has no linked feedback thread');
    case 'close':
    case 'drop':
      return repeats(wo, action) ? null : closedParentBlocker(store, wo) ?? splitClosureBlocker(store, wo);
    case 'to_requirement':
      if (isSplitParent(store, wo)) return block('split_parent', '拆分工单不能转入需求池，请先回滚拆分');
      return closedParentBlocker(store, wo) ?? manualControl(wo) ?? (ctx.workerActive(wo.id)
        ? block('worker_active', '该工单正在后台执行，请先中止运行后再转入需求池') : null);
    case 'research':
      return ctx.workerActive(wo.id) ? block('worker_active', '该工单正在后台执行，不能同时发起预研') : null;
    case 'discuss':
      if (wo.manualControl) return manualControl(wo);
      if (wo.activeRunId || ctx.workerActive(wo.id) || ['in_progress', 'verifying', 'queued', 'triaging'].includes(wo.status)) {
        return block('worker_active', '工单正在处理中，暂不能同时问 AI。');
      }
      return ctx.discussionActive?.(wo.id) ? block('discussion_active', '当前工单正在问 AI，请稍候。') : null;
    case 'to_feedback': return closedParentBlocker(store, wo);
    case 'split':
      return drainBlocker(ctx.draining)
        ?? splitBlocker(() => validateSplitApply(store, { workOrderId: wo.id, expectedPlanHash: wo.splitPlan?.planHash }));
    case 'unsplit': return splitBlocker(() => validateSplitRollback(store, wo.id));
    case 'undo': return undoBlocker(ctx, wo);
    case 'cancel':
    case 'note':
    case 'digest': return null;
  }
}

const isRequirement = (wo: WorkOrderRecord) => wo.kind === 'requirement' || wo.status === 'collected';

// Repeating one of these stays harmless, so handlers accept a retry. Clients need not offer it.
function notApplicable(ctx: ActionContext, wo: WorkOrderRecord, action: WorkOrderAction): boolean {
  switch (action) {
    case 'triage': return !resolvePrimaryThreadId(wo);
    case 'run': return Boolean(wo.activeRunId) || ctx.workerActive(wo.id);
    case 'cancel': return wo.manualControl || !ctx.workerActive(wo.id);
    case 'close':
    case 'drop': return repeats(wo, action) || isTerminalWorkOrderStatus(wo.status);
    case 'split': return Boolean(wo.splitPlan?.appliedKey);
    case 'to_requirement': return isRequirement(wo) || wo.status === 'shipped';
    case 'takeover': return isTerminalWorkOrderStatus(wo.status);
    case 'ship': return !wo.worktreePath && !ctx.store.deliveries.list(wo.id).length
      && !(wo.status === 'shipped' && wo.resolutionKind === 'merged_only');
    case 'check':
    case 'develop':
    case 'digest':
    case 'follow_up':
    case 'to_feedback': return !isRequirement(wo);
    default: return false;
  }
}

function request(wo: WorkOrderRecord, action: WorkOrderAction, delivery?: WorkOrderIssue['deliveryAction']): Pick<WorkOrderActionInfo, 'path' | 'body' | 'input'> {
  const at = (route: string, body: Record<string, unknown> = {}, input?: readonly string[]) =>
    ({ path: `/api/work-orders/${encodeURIComponent(wo.id)}/${route}`, body, ...(input ? { input } : {}) });
  switch (action) {
    case 'check': return at('triage', { check: true });
    case 'run': return at('run-acp');
    case 'handback': return at('run-acp', { handback: true });
    case 'takeover': return at('attach-rex');
    case 'follow_up': return { path: '/api/requirements/analyze-rex', body: { appId: wo.appId, workOrderId: wo.id } };
    case 'reply': return at('reply', {}, ['body']);
    case 'note': return at('notes', {}, ['body']);
    case 'discuss': return at('discuss', {}, ['body']);
    case 'close': return at('status', { status: statusAfter(action), syncCloudStatus: 'resolved' });
    case 'drop': return at('status', { status: statusAfter(action), syncCloudStatus: 'wontfix' });
    case 'to_requirement': return at('kind', { kind: 'requirement' });
    case 'to_feedback': return at('kind', { kind: 'feedback', dispatch: false });
    case 'develop': return at('kind', { kind: 'feedback', dispatch: true });
    case 'split': return at('split/apply', { expectedPlanHash: wo.splitPlan?.planHash });
    case 'unsplit': return at('split/rollback');
    case 'triage': return at(action, { dispatch: true });
    case 'ship': return at(action, delivery === 'verify' ? { verifyOnly: true } : {});
    case 'cancel':
    case 'undo':
    case 'digest':
    case 'research': return at(action);
  }
}

const ACTIONS = Object.keys({
  triage: 1, check: 1, run: 1, handback: 1, cancel: 1, takeover: 1, follow_up: 1, ship: 1, reply: 1, note: 1, discuss: 1, close: 1, drop: 1,
  to_requirement: 1, to_feedback: 1, develop: 1, digest: 1, research: 1, split: 1, unsplit: 1, undo: 1,
} satisfies Record<WorkOrderAction, 1>) as WorkOrderAction[];

export function workOrderActions(ctx: ActionContext, wo: WorkOrderRecord, delivery?: WorkOrderIssue['deliveryAction']): WorkOrderActionInfo[] {
  return ACTIONS.map(action => {
    const blocked = actionBlocker(ctx, wo, action)
      ?? (notApplicable(ctx, wo, action) ? block('not_applicable', '当前状态无需执行此操作。') : null);
    return { action, ...request(wo, action, delivery), blocked };
  });
}

/** "<program> 接管窗口已关闭", as the reconciler writes it. "无法确认原接管窗口已关闭" proves nothing. */
const TAKEOVER_CLOSED = /\S 接管窗口已关闭/;

export function workOrderTakeover(wo: WorkOrderRecord): WorkOrderTakeover | null {
  if (isTerminalWorkOrderStatus(wo.status)) return null;
  if (TAKEOVER_CLOSED.test(wo.workerError ?? '')) return 'closed';
  return isHandoffRef(wo.sessionRef) ? 'open' : null;
}

const ERROR_CODES: ReadonlyArray<readonly [WorkOrderIssueCode, RegExp]> = [
  // These quote a project command. Its output can mention a quota or a refused connection of its own.
  ['install_failed', /^依赖安装失败/],
  ['main_broken', /待主干修复后重试/],
  ['failed', /^项目验证失败/],
  ['deploy_failed', /^部署命令 `/],
  ['quota', new RegExp(QUOTA_ERR_RE.source + '|insufficient[_ ]?quota|rate[_ ]?limit', 'i')],
  ['takeover_closed', TAKEOVER_CLOSED],
  ['reverted', /改动已被回退/],
  ['deploy_unknown', DEPLOYMENT_UNKNOWN],
  ['network', /拉取 origin\/\S+ 失败/],
  ['review_incomplete', /高风险语义审查未完成/],
  ['merge_conflict', /合并冲突|修改了相同的位置|存在文件冲突|merge_conflict|拉取合并\s+origin\/.+存在冲突/i],
  ['network', NETWORK_ERR_RE],
  ['timeout', /timed?\s*out(?:\s+after\s+\d+\s*ms)?|prompt\s+stalled/i],
  ['deploy_failed', /自动部署失败|部署命令.*执行失败|部署门禁拦截|推送被远端拒绝|deploy_failed/i],
  ['daemon_restarted', /Interrupted by previous daemon shutdown/i],
  ['review_blocked', /高风险语义审查拦截|待人工复核/],
  ['provider', /^(?:ACP provider|Agent provider|Runner) error|overloaded|internal server error|bad gateway|service unavailable/i],
];

export const errorIssueCode = (error: string): WorkOrderIssueCode =>
  ERROR_CODES.find(([, pattern]) => pattern.test(error))?.[0] ?? (terminalAcpError(error) ? 'interrupted' : 'failed');

/** Classify provider and worker text once so clients never have to read it. */
export function workOrderIssue(wo: WorkOrderRecord): WorkOrderIssue | null {
  if (isTerminalWorkOrderStatus(wo.status)) return null;
  const error = wo.workerError?.trim();
  const summary = (wo.workerSummary ?? '').split('\n\ngit status:\n', 1)[0]!
    .replace(/\n*\[(?:worktree 已自动清理|已合入主分支[^\]]*)\]\s*$/, '').trim();
  if (wo.status === 'ready_review' || wo.status === 'needs_human') {
    const interrupted = terminalAcpError(error || summary);
    if (interrupted && !QUOTA_ERR_RE.test(interrupted[1]!)) return { code: 'interrupted', message: interrupted[1]!, providerStatus: Number(interrupted[2]) };
  }
  if (error) return { code: errorIssueCode(error), message: error };
  const failure = detectAcpSoftFailure(summary);
  return failure ? { code: QUOTA_ERR_RE.test(failure) ? 'quota' : 'provider', message: failure } : null;
}

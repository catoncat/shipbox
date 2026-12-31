import { AcpRpcClient } from './acp-client';
import { HttpApiError } from './http-helpers';
import { existsSync } from 'node:fs';
import { checkProduct, localBinding, readLinkedFeedback, usesCustomer } from './customer-binding';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { boundOrderCustomer, prepareOrderCustomer } from './order-customer';
import { errMsg } from './env';
import { handoffProbe, hostOf } from './handoff-host';
import { isTerminalRef } from './handoff-terminal';
import { latestHandoffOwnerRef, takesMessages } from './handoff-window';
import { loadDaemonHooks } from './hooks';
import type { planWorker } from './model-plan';
import { existingDirectory } from './repo';
import type { ResolvedDaemonPolicy, WorkOrderRecord } from './types';
import type { OrderAction } from './work-order-actions';
import { collectWorkOrderThreadIds, sameExecution } from './work-order-state';
import { ExecutionOwnershipError, updateWorkOrderMetadata } from './work-order-transitions';
import { checkCustomerWorktree, ensureWorktree, Git, resolveWorktreePath, sanitizeWorktreeBranch } from './worktree';

/** A person can take over before the first worker has started. Never open the shared checkout for that order. */
export async function prepareCustomerHandoff(
  opts: OrderAction, wo: WorkOrderRecord, homeDir: string, repoRoot: string, bootstrapCommand: string | null,
) {
  const { id, appId, executionEpoch } = wo;
  const { bound } = localBinding(homeDir, appId, repoRoot);
  if (!bound) return;
  const worktreePath = resolveWorktreePath(homeDir, appId, id);
  if (wo.worktreePath && wo.worktreePath !== worktreePath) throw new Error('接管目录与本工单不一致。');
  const branch = sanitizeWorktreeBranch(id);
  const check = () => {
    if (!sameExecution(wo, opts.store.getWorkOrder(id))) throw new ExecutionOwnershipError(id, executionEpoch);
  };
  const exec: ExecCmdFn = (...args) => { check(); return (opts.execCmd ?? defaultExecCmd)(...args); };
  const { feedback } = await readLinkedFeedback(opts.inbox, collectWorkOrderThreadIds(wo), appId);
  if (!existsSync(worktreePath)) {
    await ensureWorktree(repoRoot, worktreePath, branch, exec, opts.logger, { bootstrapCommand });
  }
  checkProduct(worktreePath, bound.product);
  await checkCustomerWorktree(new Git(repoRoot, exec), worktreePath, branch);
  const paired = await prepareOrderCustomer(homeDir, appId, id, repoRoot, exec);
  if (!paired) throw new Error('未能核实本工单的客户工作树。');
  check();
  return {
    order: wo.worktreePath ? wo : updateWorkOrderMetadata(opts.store, id, { worktreePath }, executionEpoch),
    feedback, customerWorkspace: paired.workspace,
  };
}

/** Only a session recorded by this order and tool may inherit its native workspace. */
export async function checkNativeHandoff(
  opts: OrderAction, order: WorkOrderRecord, target: { rexRunner: string; resumeSessionId: string | null },
  customerWorkspace?: string,
) {
  if (!target.resumeSessionId) return;
  const prior = opts.store.runs.executionForSession(order.id, target.resumeSessionId);
  if (!prior && target.rexRunner === 'amp') throw new HttpApiError(409, 'worktree_changed', '无法核实本工单的 Amp 会话。');
  if (!prior) return; // Native CLI sessions created before run snapshots have no binding to compare.
  if (prior.runner !== target.rexRunner || prior.cwd !== order.worktreePath || prior.customerWorkspace !== customerWorkspace) {
    throw new HttpApiError(409, 'worktree_changed', '工单工作目录或客户工作树已变化，无法继续原会话。');
  }
  if (prior.runner === 'codex' && prior.transport === 'acp' && !await AcpRpcClient.verifyCodexLogin(prior.cwd, prior.accountRef)) {
    throw new HttpApiError(409, 'handoff_account_changed', '无法确认原 Codex 账号和工作目录。请核对登录后继续，或明确选择新会话。');
  }
  if (!sameExecution(order, opts.store.getWorkOrder(order.id))) throw new ExecutionOwnershipError(order.id, order.executionEpoch);
}

export function assertHandoffDirectory(wo: WorkOrderRecord, homeDir: string, handback = false) {
  if (!wo.worktreePath) return;
  const path = existingDirectory(wo.worktreePath, homeDir);
  if (!path || (handback && path !== resolveWorktreePath(homeDir, wo.appId, wo.id))) {
    throw new HttpApiError(409, 'worktree_changed', '无法确认原工作区，请先核对工单的工作目录。');
  }
}

/** A handback must reuse the exact pair. A new checkout would hide the person's edits. */
export function heldCustomer(wo: WorkOrderRecord, homeDir: string, repoRoot: string) {
  const paired = boundOrderCustomer(homeDir, wo.appId, wo.id, repoRoot);
  if (!paired && usesCustomer(homeDir, wo.appId, repoRoot)) throw new Error('无法确认原客户工作树，请先核对工单目录。');
  return paired;
}

export async function prepareHandback(
  opts: OrderAction, wo: WorkOrderRecord, homeDir: string, repoRoot: string,
  policy: ResolvedDaemonPolicy, plan: ReturnType<typeof planWorker>,
) {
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
  const session = plan.resumeWorkerSession;
  const binding = session && opts.store.runs.executionForSession(wo.id, session);
  if (binding && plan.runner === 'agy-acp') {
    // Reopening a closed order can clear its slot. Only the original workers knew it.
    const slots = new Set(opts.store.runs.list(wo.id)
      .filter(run => run.acpSessionId === session && (run.ownerKind === 'acp' || run.ownerKind === 'sidecar'))
      .map(run => run.accountSlot));
    if (wo.accountSlot != null) slots.add(wo.accountSlot);
    if (slots.size !== 1) throw new HttpApiError(409, 'handoff_account_changed', '无法确认接管时使用的是原 AGY 账号。请核对账号后重试，或新开会话。');
    plan.resumeAccountSlot = [...slots][0]!;
  }
  if (binding && plan.runner === 'codex' && binding.transport === 'acp' && !process.env.SHIPBOX_CODEX_ACP_BIN?.trim()) {
    throw new HttpApiError(409, 'handoff_account_changed', '无法确认原 Codex 账号和工作目录。请核对登录后继续，或明确选择新会话。');
  }
  const ownerRef = latestHandoffOwnerRef(opts.store, wo.id);
  const host = hostOf(wo.sessionRef, { ...opts, homeDir });
  const probe = () => handoffProbe(host, homeDir)(wo.sessionRef, ownerRef);
  let windowState = await probe();
  if (windowState === 'open' && takesMessages(wo.sessionRef)) {
    const windows = host!.connect(repoRoot, wo.appId);
    if (windows.close) {
      const { target } = await windows.find(wo.sessionRef);
      if (target && (await windows.close(target)).ok) {
        // A successful withdrawal wins the race with the shell. A UUID reserved
        // by an unused Pi command has no session unless a prior run owned it.
        if (isTerminalRef(wo.sessionRef) && plan.runner === 'pi' && session && !binding &&
          !opts.store.runs.list(wo.id).some(run => run.runId !== wo.activeRunId && run.acpSessionId === session)) {
          plan.resumeWorkerSession = undefined;
        }
        windowState = await probe();
      }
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

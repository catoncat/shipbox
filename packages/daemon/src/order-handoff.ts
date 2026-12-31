import { existsSync } from 'node:fs';
import { checkProduct, localBinding, readLinkedFeedback } from './customer-binding';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { prepareOrderCustomer } from './order-customer';
import type { WorkOrderRecord } from './types';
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

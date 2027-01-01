import { reporterNote } from '@shipbox/core';
import type { WorkOrderIssueCode } from './client';
import { flushCloudOutbox } from './cloud-outbox';
import { customerArgs, localBinding } from './customer-binding';
import { digest, observeCustomer, parseCustomerRelease, readDeploymentReceipt } from './deployment-receipt';
import { CUSTOMER_ADOPT, projectScripts } from './package-manager';
import { DeliveryAttempt, newDelivery } from './delivery-attempt';
import { verifyCandidate } from './delivery-checks';
import { errMsg } from './env';
import { defaultExecCmd } from './exec';
import { onlyGenerated, regenerate, takeSide } from './generated-files';
import type { ShipWorkOrderOptions } from './ship';
import { resolveShipCommand, ShipFailure } from './ship-command';
import { executeShip } from './ship-execute';
import { acquireCrossProcessRepoShipLock } from './ship-isolated';
import { prepareCheckout } from './ship-main';
import { deployMain } from './ship-merged';
import type { DaemonStoreApi, WorkOrderEventRecord, WorkOrderRecord } from './types';
import { collectWorkOrderThreadIds } from './work-order-state';
import { errorIssueCode } from './work-order-eligibility';
import { ExecutionOwnershipError, transitionWorkOrder } from './work-order-transitions';
import { discardWorktree, ensureWorktree, Git, resolveWorktreePath, sanitizeWorktreeBranch } from './worktree';

export interface UndoWorkOrderOptions extends Pick<ShipWorkOrderOptions,
  'workOrder' | 'repoRoot' | 'store' | 'shipCommand' | 'verifyCommand' | 'generateCommand' | 'deploymentCheckCommand'
  | 'inbox' | 'execCmd' | 'logger' | 'deployRecoveryTiming'> {
  readonly homeDir: string;
  readonly bootstrapCommand?: string | null;
}

export interface OrderUndo {
  readonly state: 'running' | 'failed';
  readonly at: string;
  /** Why the change could not be taken back, and the same as a code. */
  readonly error: string | null;
  readonly code: WorkOrderIssueCode | null;
}

const active = new Map<string, string>();
export const isUndoing = (workOrderId: string): boolean => active.has(workOrderId);
/** A restart waits for these. They live in this process until they are complete. */
export const hasActiveUndos = (): boolean => active.size > 0;

export function orderUndo(workOrderId: string, events: readonly WorkOrderEventRecord[] = []): OrderUndo | null {
  const startedAt = active.get(workOrderId);
  if (startedAt) return { state: 'running', at: startedAt, error: null, code: null };
  const last = events.findLast(e => e.kind === 'undo_failed' || e.kind === 'reopened' || e.kind === 'dropped');
  if (last?.kind !== 'undo_failed') return null;
  return { state: 'failed', at: last.createdAt, error: last.error, code: errorIssueCode(last.error ?? '') };
}

/**
 * What the order merged since it was last undone. The receipt is no help here: a publish without new commits
 * records the tip of main, which belongs to somebody else.
 */
export function mergedCandidates(store: DaemonStoreApi, workOrderId: string): ReadonlySet<string> {
  const events = store.listWorkOrderEvents(workOrderId);
  const undone = events.findLast(e => e.resolutionKind === 'undone')?.id ?? 0;
  const earlier = new Set(events.filter(e => e.id < undone && e.runId).map(e => e.runId!));
  return new Set(store.deliveries.list(workOrderId).filter(d => d.merged && !earlier.has(d.runId)).map(d => d.candidateSha));
}

/** Newest first, so that each one is taken back from the state it created. */
async function mergesOf(git: Git, candidates: ReadonlySet<string>): Promise<string[]> {
  const left = new Set(candidates);
  const merges: string[] = [];
  for (const line of (await git.output('rev-list', '--merges', '--parents', '--topo-order', 'HEAD'))?.split('\n') ?? []) {
    const [merge, , ...merged] = line.split(' ');
    const found = merged.filter(sha => left.delete(sha));
    if (found.length) merges.push(merge!);
  }
  if (!merges.length || left.size) throw new ShipFailure('no_commits', '主分支上找不到本工单的全部合并提交，无法自动撤回。');
  return merges;
}

/** Leaves the reverse change as one commit. Returns false when main no longer carries the change. */
async function commitUndo(git: Git, merges: readonly string[], { id, title }: WorkOrderRecord, generateCommand?: string | null) {
  const command = generateCommand?.trim();
  for (const merge of merges) {
    const res = await git.run('revert', '--no-commit', '-m', '1', merge);
    if (!res.exitCode) continue;
    const files = await git.conflicts();
    if (!files.length) throw new ShipFailure('deploy_failed', `撤回提交失败：${(res.stderr || res.stdout).trim().slice(-300)}`);
    if (!command || !await onlyGenerated(git, files)) {
      throw new ShipFailure('merge_conflict', `之后的改动修改了相同的位置，无法自动撤回：${files.slice(0, 5).join(', ')}`, { conflictFiles: files });
    }
    await takeSide(git, files, 'HEAD');
  }
  const changed = async () => (await git.run('diff', '--cached', '--quiet')).exitCode !== 0;
  if (!await changed()) return false;
  if (command) {
    const { error } = await regenerate(git, [], 'HEAD', command);
    if (error) throw new ShipFailure('deploy_failed', error);
    if (!await changed()) return false;
  }
  const subject = `undo(shipbox): ${title.replace(/\s+/g, ' ').trim().slice(0, 68)} (${id})`;
  // The release note gate knows by this line that the commit takes a change away and needs no note of its own.
  const saved = await git.run('commit', '--no-verify', '-m', subject, '-m', `Shipbox-Undo: ${id}`);
  if (saved.exitCode) throw new ShipFailure('deploy_failed', `撤回提交失败：${(saved.stderr || saved.stdout).trim().slice(-300)}`);
  return true;
}

async function publishUndo(opts: UndoWorkOrderOptions, assertOwner: () => WorkOrderRecord) {
  const { workOrder, repoRoot, store, homeDir, logger, execCmd = defaultExecCmd } = opts;
  const { bound, dispatch } = localBinding(homeDir, workOrder.appId, repoRoot);
  if (bound) {
    const probe = dispatch?.deploymentCheckCommand;
    const prior = store.deliveries.list(workOrder.id).findLast(d => d.deployed && d.status === 'succeeded');
    const receipt = readDeploymentReceipt(prior?.receipt ?? null);
    if (!prior || receipt?.batch || !probe || probe !== opts.deploymentCheckCommand || opts.shipCommand !== CUSTOMER_ADOPT ||
        dispatch.shipCommand !== CUSTOMER_ADOPT || !projectScripts(repoRoot).script('customer:rollback') ||
        !digest(receipt?.releaseId) || !digest(receipt?.previousReleaseId) ||
        receipt.customer?.appId !== bound.appId || receipt.customer.customerId !== bound.id ||
        receipt.customer.product !== bound.product) {
      throw new ShipFailure('nothing_to_ship', '缺少本工单可回退的分户制品记录。');
    }
    const release = await acquireCrossProcessRepoShipLock(repoRoot, homeDir, true, assertOwner);
    if (!release) throw new ShipFailure('already_shipping', '其他工单正在交付，请稍后重试。');
    try {
      const observe = () => observeCustomer(execCmd, probe, homeDir, repoRoot, bound.appId);
      const live = await observe();
      if (receipt.rollbackRequested && live?.releaseId === receipt.previousReleaseId) {
        assertOwner();
        return;
      }
      if (live?.releaseId !== receipt.releaseId || live.previousReleaseId !== receipt.previousReleaseId) {
        throw new ShipFailure('deployment_unknown', '本户已切换版本，不能用旧工单撤回后续交付。');
      }
      assertOwner();
      store.deliveries.save({ ...prior, receipt: JSON.stringify({ ...receipt, rollbackRequested: true }) });
      const result = await execCmd('bun', [
        '--no-env-file', 'run', '--silent', 'customer:rollback', ...customerArgs(bound), '--expected-release', live.releaseId,
      ], { cwd: repoRoot, env: { HOME: homeDir } });
      const restored = parseCustomerRelease(result.stdout, bound);
      const actual = await observe();
      if (result.exitCode || restored?.releaseId !== receipt.previousReleaseId ||
          actual?.releaseId !== restored.releaseId || actual.revision !== restored.revision ||
          actual.runtimeRevision !== restored.runtimeRevision || actual.customerRevision !== restored.customerRevision) {
        throw new ShipFailure('deployment_unknown', '未核实本户上一份制品，已保留工单。');
      }
      assertOwner();
      return;
    } finally { release(); }
  }
  const key = `undo-${workOrder.id}`;
  const repo = new Git(repoRoot, execCmd);
  const branch = sanitizeWorktreeBranch(key), cwd = resolveWorktreePath(homeDir, workOrder.appId, key);
  const release = await acquireCrossProcessRepoShipLock(repoRoot, homeDir, true, assertOwner);
  try {
    const main = await repo.main(await repo.branch() ?? '');
    const { cmd, deploys } = await resolveShipCommand(repoRoot, opts.shipCommand, main, Boolean(await repo.origin()));
    // Merging without a deployment would leave main and the live version apart.
    if (!cmd || !deploys) throw new ShipFailure('nothing_to_ship', '未配置部署命令，无法撤回线上的改动。');
    // An interrupted undo can leave its checkout behind. Nobody else writes there.
    await discardWorktree(repoRoot, cwd, branch, execCmd);
    await ensureWorktree(repoRoot, cwd, branch, execCmd, logger, { bootstrapCommand: opts.bootstrapCommand });
    assertOwner();
    const git = new Git(cwd, execCmd);
    const changed = await commitUndo(git, await mergesOf(git, mergedCandidates(store, workOrder.id)), workOrder, opts.generateCommand);
    const verify = opts.verifyCommand?.trim();
    if (changed && verify) {
      const failed = await verifyCandidate(cwd, verify, execCmd, homeDir, key);
      if (failed) throw new ShipFailure('deploy_failed', failed.message);
    }
    const shipping: ShipWorkOrderOptions = { ...opts, workOrder: { ...workOrder, id: key, title: `撤回「${workOrder.title}」` } };
    const plan = await prepareCheckout(shipping, repo, cwd);
    const probe = opts.deploymentCheckCommand?.trim();
    // Main lost the change earlier, for example when a deployment failed after the push. Only the deployment is missing.
    if (!changed) return void await deployMain(plan, shipping, homeDir, cmd, probe, null, assertOwner);
    const attempt = new DeliveryAttempt(null, newDelivery(key, '', plan.sha, plan.base));
    await executeShip(plan, shipping, homeDir, attempt, assertOwner, probe, null);
    if (!attempt.record.deployed) throw new ShipFailure('deployment_unknown', '撤回已合并到主分支，未确认上线。');
  } finally {
    await discardWorktree(repoRoot, cwd, branch, execCmd).catch(error =>
      logger?.warn('Could not remove the checkout of an undo', { workOrderId: workOrder.id, error: errMsg(error) }));
    release?.();
  }
}

/** Takes the change of a deployed order off the live site, without an agent. A failure is recorded on the order, which stays deployed. */
export async function undoWorkOrder(opts: UndoWorkOrderOptions): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const { store, logger, workOrder: { id, executionEpoch } } = opts;
  if (active.has(id)) return { ok: false, error: '正在撤回' };
  const assertOwner = () => {
    const current = store.getWorkOrder(id);
    if (current?.appId !== opts.workOrder.appId || current.executionEpoch !== executionEpoch || current.status !== 'shipped' || current.resolutionKind !== 'deployed') {
      throw new ExecutionOwnershipError(id, executionEpoch);
    }
    return current;
  };
  active.set(id, new Date().toISOString());
  try {
    await publishUndo(opts, assertOwner);
    const rows = store.atomic(() => {
      const { appId, title, track } = assertOwner();
      const order = transitionWorkOrder(store, { id, appId, title, track, status: 'dropped', resolutionKind: 'undone' },
        { expectedEpoch: executionEpoch, correctClosure: true });
      return order.parentId ? [] : collectWorkOrderThreadIds(order).map(threadId => store.enqueueOutbox({
        workOrderId: id, threadId, action: 'update_status',
        payload: { status: 'wontfix', reopen: true, resolutionNote: reporterNote('undone'), resolvedCommit: null, releaseNoteId: null },
      }));
    });
    await flushCloudOutbox(rows, { store, inbox: opts.inbox ?? null, logger });
    return { ok: true };
  } catch (err) {
    const error = err instanceof ExecutionOwnershipError ? '撤回期间工单有新的变化，请确认线上版本后重试。'
      : [errMsg(err), err instanceof ShipFailure ? err.details.outputTail?.slice(-300) : ''].filter(Boolean).join('\n').slice(0, 1000);
    logger?.warn('Undo failed', { workOrderId: id, error });
    const { status = null } = store.getWorkOrder(id) ?? {};
    store.recordWorkOrderEvent({
      workOrderId: id, kind: 'undo_failed', fromStatus: status, toStatus: status,
      model: null, accountSlot: null, costCny: null, acpSessionId: null, summary: null, error,
    });
    return { ok: false, error };
  } finally {
    active.delete(id);
    // What the owner wrote meanwhile starts with the next pass of the reconciler.
    if (store.operatorNotes.waiting().has(id)) {
      const { status = null } = store.getWorkOrder(id) ?? {};
      store.recordWorkOrderEvent({
        workOrderId: id, kind: 'resume_requested', fromStatus: status, toStatus: status,
        model: null, accountSlot: null, costCny: null, acpSessionId: null, summary: 'note', error: null,
      });
    }
  }
}

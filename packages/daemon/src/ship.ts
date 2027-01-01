import path from 'node:path';
import { localBinding } from './customer-binding';
import { shipCustomerOrder } from './ship-customer';
import { verifyCandidate } from './delivery-checks';
import { DeliveryAttempt, startDelivery } from './delivery-attempt';
import { deliveryRevisions, deploymentToReconcile, observeDeployment } from './deployment-receipt';
import { resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import type { InboxAdminClient } from './inbox-client';
import type { ReviewedPair } from './order-customer';
import { resolveOrderShipCommand, ShipFailure } from './ship-command';
import { executeShip, pendingCommits } from './ship-execute';
import { acquireCrossProcessRepoShipLock } from './ship-isolated';
import { syncBeforeChecks } from './generated-files';
import { finishShipment, type DeployRecoveryTimingOptions } from './ship-recovery';
import type { DaemonLogger, DaemonStoreApi, WorkOrderDelivery, WorkOrderRecord } from './types';
import { changedBranch, prepareCheckout } from './ship-main';
import { deliveryScope, PREVIEW_ONLY } from './delivery-scope';
import { shipMergedOnly } from './ship-merged';
import { shipBlocker } from './work-order-eligibility';
import { readWorkOrderCycleHistory } from './work-order-state';
import {
  assertExecutionOwner, claimWorkOrderExecution, ExecutionOwnershipError, isTerminalWorkOrderStatus, transitionWorkOrder, updateWorkOrderMetadata,
} from './work-order-transitions';
import { Git, liveRevisionMatch } from './worktree';

export { extractUserFacingResolutionNote, resolveShipCommand, summarizeDeployFailure } from './ship-command';

export type ShipWorkOrderCode =
  | 'shipped'
  | 'dry_run'
  | 'already_shipping'
  | 'work_order_active'
  | 'work_order_closed'
  | 'not_git_repo'
  | 'wrong_branch'
  | 'repo_dirty'
  | 'worktree_dirty'
  | 'no_commits'
  | 'nothing_to_ship'
  | 'merge_conflict'
  | 'origin_unreachable'
  | 'deployment_unknown'
  | 'deploy_failed';

export interface ShipWorkOrderOptions {
  readonly workOrder: WorkOrderRecord;
  readonly repoRoot: string;
  readonly store: DaemonStoreApi;
  readonly homeDir?: string;
  readonly shipCommand?: string | null;
  readonly deploymentCheckCommand?: string | null;
  readonly verifyCommand?: string | null;
  readonly generateCommand?: string | null;
  readonly afterMergeCommand?: string | null;
  readonly commitDirty?: boolean;
  readonly dryRun?: boolean;
  readonly verifyOnly?: boolean;
  readonly waitForLock?: boolean;
  readonly trigger?: 'manual' | 'recover';
  /** Publish again when the check command proves that an interrupted publish never took effect. */
  readonly republish?: boolean;
  readonly delivery?: WorkOrderDelivery;
  readonly paired?: ReviewedPair;
  readonly isAborted?: () => boolean;
  readonly replyPrimaryThread?: boolean;
  readonly resolutionNote?: string;
  readonly inbox?: InboxAdminClient | null;
  readonly execCmd?: ExecCmdFn;
  readonly logger?: DaemonLogger;
  readonly deployRecoveryTiming?: DeployRecoveryTimingOptions;
}

export interface ShipWorkOrderResult extends Pick<WorkOrderDelivery, 'merged' | 'deployed' | 'deployCommand'> {
  readonly ok: boolean;
  readonly code: ShipWorkOrderCode;
  readonly message: string;
  readonly workOrder: WorkOrderRecord;
  readonly rolledBack?: boolean;
  readonly worktreeCleaned: boolean;
  readonly mainBranch: string | null;
  readonly outputTail: string | null;
  /** Holds everything the failed command printed. */
  readonly outputFile?: string;
  readonly conflictFiles?: readonly string[];
  readonly conflictTargetRef?: string;
  readonly convergedWorkOrderIds?: readonly string[];
  readonly shippedHead?: string;
  readonly shippedIsolated?: boolean;
  readonly shippedBranchSha?: string;
}

async function mergedCommitMatch(repo: Git, main: string, origin: string | null, head: string) {
  if (origin && (await repo.fetch(main)).exitCode !== 0) return false;
  const tip = await repo.rev(origin ? `refs/remotes/origin/${main}` : main);
  return tip ? liveRevisionMatch(repo, head, tip) : false;
}

export async function shipWorkOrder(opts: ShipWorkOrderOptions): Promise<ShipWorkOrderResult> {
  if (deliveryScope(opts.store, opts.workOrder.id) !== 'ship') {
    return { ok: false, code: 'work_order_active', message: PREVIEW_ONLY, workOrder: opts.workOrder, mainBranch: null,
      deployed: false, merged: false, deployCommand: null, outputTail: null, worktreeCleaned: false };
  }
  if (!opts.verifyOnly && !opts.delivery && opts.workOrder.status === 'shipped' && opts.workOrder.resolutionKind === 'merged_only') {
    return shipMergedOnly(opts);
  }
  const { repoRoot, store, workOrder: initial } = opts;
  const { id } = initial;
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const repo = new Git(repoRoot, opts.execCmd ?? defaultExecCmd);
  let epoch = initial.executionEpoch;
  const noteWatermark = store.operatorNotes.pending(id).at(-1)?.id ?? 0;
  let ownsRun = false;
  let attempt: DeliveryAttempt | undefined;
  let shortcutState: Pick<WorkOrderDelivery, 'merged' | 'deployed' | 'deployCommand'> | null = null;
  let releaseLock: (() => void) | null = null;
  let mainBranch: string | null = null;
  let shippedInfo: Pick<ShipWorkOrderResult, 'shippedHead' | 'shippedIsolated' | 'shippedBranchSha' | 'conflictTargetRef'> = {};

  const assertEpochOwnership = (): WorkOrderRecord => {
    if (opts.isAborted?.()) throw new ExecutionOwnershipError(id, epoch);
    if (deliveryScope(store, id) !== 'ship') throw new ShipFailure('work_order_active', PREVIEW_ONLY);
    if (ownsRun || opts.delivery) return assertExecutionOwner(store, id, epoch);
    const current = store.getWorkOrder(id);
    if (!current || current.executionEpoch !== epoch || isTerminalWorkOrderStatus(current.status)) {
      throw new ExecutionOwnershipError(id, epoch);
    }
    return current;
  };

  const assertOwner = (): WorkOrderRecord => {
    const shippingStarted = Boolean(
      attempt && (attempt.record.merged || attempt.record.pushed || attempt.record.deployed || attempt.record.status === 'deploying'),
    );
    if (!shippingStarted && (opts.delivery || opts.verifyOnly
      ? store.operatorNotes.pending(id).length
      : store.operatorNotes.pending(id, noteWatermark).length)) {
      throw new ShipFailure('work_order_active', '交付期间收到新补充，请核对后继续。');
    }
    const current = assertEpochOwnership();
    if (ownsRun || opts.delivery) return current;
    const blocker = shipBlocker(store, current);
    if (blocker) throw new ShipFailure('work_order_active', blocker.message);
    return current;
  };

  const pendingDelivery = (current: WorkOrderRecord) => {
    if (!opts.delivery) return null;
    const saved = store.deliveries.get(opts.delivery.deliveryId);
    if (!saved || saved.endedAt || saved.status !== 'checking' || saved.workOrderId !== id
      || saved.runId !== current.activeRunId || saved.candidateSha !== opts.delivery.candidateSha
      || store.runs.get(saved.runId)?.epoch !== epoch) return null;
    return saved;
  };

  try {
    releaseLock = await acquireCrossProcessRepoShipLock(repoRoot, homeDir, Boolean(opts.waitForLock), assertOwner);
    const wo = assertOwner();
    if (wo.appId !== initial.appId) throw new ShipFailure('deploy_failed', '工单应用已变化，已停止发布。');
    if (!releaseLock) {
      throw new ShipFailure('already_shipping', `仓库 ${path.basename(repoRoot)} 正在执行另一次合入部署，请稍候。`);
    }
    // Bind only after waiting. Another queued call may already have finished the same delivery.
    if (opts.delivery) {
      const saved = pendingDelivery(wo);
      if (!saved) throw new ExecutionOwnershipError(id, epoch);
      if (!opts.dryRun) attempt = new DeliveryAttempt(store, saved);
    }
    const { bound } = localBinding(homeDir, wo.appId, repoRoot);
    if (opts.paired && !bound) throw new ShipFailure('worktree_dirty', '分户绑定已变化，已停止自动交付。');
    if (bound) {
      mainBranch = 'main';
      return await shipCustomerOrder(opts, homeDir, repo, bound, assertOwner, sha => {
        assertOwner();
        if (attempt) return attempt;
        epoch = claimWorkOrderExecution(store, id, { ownerKind: 'manual', trigger: opts.trigger ?? 'manual', expectedEpoch: epoch }).executionEpoch;
        ownsRun = true;
        attempt = new DeliveryAttempt(store, startDelivery(store, assertOwner(), sha, 'main', opts.verifyCommand ? ['verify'] : []));
        return attempt;
      }, noteWatermark);
    }
    const plan = await prepareCheckout(opts, repo, wo.worktreePath);
    const { branch, base, worker, changes, isolated } = plan;
    mainBranch = plan.main;
    const current = assertOwner();
    const probe = opts.deploymentCheckCommand?.trim();
    const cycle = readWorkOrderCycleHistory(store, id);
    const reconcile = deploymentToReconcile(cycle.currentCycleDeliveries, attempt?.record.deliveryId);
    if (opts.verifyOnly && (!reconcile || reconcile.receipt.customer || opts.republish)) {
      throw new ShipFailure('deployment_unknown', '没有可单独核实的发布回执，未执行上线。');
    }
    if (reconcile && (changes || !probe || reconcile.delivery.candidateSha !== plan.sha)) {
      throw new ShipFailure('deployment_unknown', '候选提交或核对入口已变更，请先核对此前发布。');
    }
    if (probe && !path.isAbsolute(probe)) {
      throw new ShipFailure('deploy_failed', '上线核对入口需配置为本机可信可执行文件的绝对路径。');
    }
    const { cmd, deploys } = await resolveOrderShipCommand(opts, homeDir, repoRoot, mainBranch, Boolean(plan.origin));
    const priorMerged = !changes && !opts.delivery && !reconcile
      ? cycle.currentCycleDeliveries.findLast(d => d.candidateSha === plan.sha && d.merged)
      : undefined;
    const { head: mergedHead } = deliveryRevisions(priorMerged?.receipt ?? null);
    const mergedMatch = mergedHead ? await mergedCommitMatch(repo, mainBranch, plan.origin, mergedHead) : false;
    if (priorMerged && mergedHead && (mergedMatch === 'reverted' || mergedMatch === 'overwritten')) {
      const detail = mergedMatch === 'reverted'
        ? `合入提交 ${mergedHead.slice(0, 7)} 的改动已被回退`
        : `合入提交 ${mergedHead.slice(0, 7)} 的改动已被后续提交改写`;
      throw new ShipFailure('no_commits', `${detail}，工单分支没有新提交，无法直接结单。`);
    }
    const mergedDelivery = priorMerged && priorMerged.status === 'succeeded' && (priorMerged.deployed || (!deploys && !probe))
      ? priorMerged : undefined;
    if (mergedDelivery && mergedHead && (mergedMatch === 'exact' || mergedMatch === 'descendant')) {
      if (opts.dryRun) {
        return {
          ok: true, code: 'dry_run', workOrder: assertOwner(), merged: true, deployed: mergedDelivery.deployed,
          worktreeCleaned: false, deployCommand: mergedDelivery.deployCommand, mainBranch, outputTail: null,
          message: mergedDelivery.deployed && probe
            ? '预检通过：候选提交已上线，将先核对目标版本再直接结单。'
            : `预检通过：候选提交已${mergedDelivery.deployed ? '上线' : '合入主分支'}，将直接结单。`,
        };
      }
      assertOwner();
      epoch = claimWorkOrderExecution(store, id, { ownerKind: 'manual', trigger: opts.trigger ?? 'manual', expectedEpoch: epoch }).executionEpoch;
      ownsRun = true;
      shortcutState = { merged: true, deployed: false, deployCommand: mergedDelivery.deployCommand };
      let observedSha: string | null = null;
      if (mergedDelivery.deployed && probe) {
        observedSha = await observeDeployment(repo.exec, probe, homeDir, repo.cwd, opts.workOrder.appId);
        const liveMatch = observedSha ? await liveRevisionMatch(repo, mergedHead, observedSha) : false;
        if (liveMatch !== 'exact' && liveMatch !== 'descendant') {
          const detail = liveMatch === 'reverted' ? `目标运行 ${observedSha!.slice(0, 7)}，但合入提交 ${mergedHead.slice(0, 7)} 的改动已被回退`
            : liveMatch === 'overwritten' ? `目标运行 ${observedSha!.slice(0, 7)}，但合入提交 ${mergedHead.slice(0, 7)} 的改动已被后续提交改写`
            : !observedSha ? '目标版本不可读取'
            : `目标仍报告 ${observedSha.slice(0, 7)}`;
          throw new ShipFailure('deployment_unknown', `发布 ${mergedHead.slice(0, 7)} 上线待核实：${detail}。`);
        }
      }
      shortcutState = { merged: true, deployed: mergedDelivery.deployed, deployCommand: mergedDelivery.deployCommand };
      shippedInfo = {
        conflictTargetRef: plan.isolated ? `origin/${mainBranch}` : mainBranch,
        shippedHead: mergedHead, shippedIsolated: plan.isolated, shippedBranchSha: plan.sha,
      };
      const { modeNote, ...closed } = await finishShipment(
        opts, repo, homeDir, mergedHead, plan.isolated, mergedDelivery.deployed, plan.sha, assertOwner, true, noteWatermark, undefined, observedSha,
      );
      return {
        ok: true, code: 'shipped', ...closed, merged: true, deployed: mergedDelivery.deployed,
        deployCommand: mergedDelivery.deployCommand, mainBranch, outputTail: null,
        message: mergedDelivery.deployed
          ? `已合入 ${mainBranch}${modeNote} 并执行 ${mergedDelivery.deployCommand ?? '部署'} 上线，已结单。`
          : `已合入 ${mainBranch}${modeNote}（未配置部署命令），已结单。`,
      };
    }
    if (opts.dryRun) {
      if (reconcile) {
        return {
          ok: true, code: 'dry_run', workOrder: assertOwner(), deployed: false, merged: reconcile.delivery.merged,
          mainBranch, worktreeCleaned: false, deployCommand: null, outputTail: null,
          message: `只核对此前发布 ${reconcile.receipt.head.slice(0, 7)} 的目标版本，不重复执行发布命令。`,
        };
      }
      const count = changes ? 0 : await pendingCommits(plan, opts, repo, base);
      if (!changes && !count && !cmd) throw new ShipFailure('nothing_to_ship', '没有待合入提交，也没有部署命令。');
      const label = changes ? `将提交并合入 ${branch} 到 ${base}`
        : count ? `将合入 ${branch} (${count} 提交) 到 ${base}` : `${base} 无需合并`;
      return {
        ok: true, code: 'dry_run', workOrder: assertOwner(), merged: false, deployed: false, worktreeCleaned: false,
        message: `预检通过：${label}${isolated ? '（隔离 worktree，主目录未动）' : ''}${cmd ? '，并执行 ' + cmd : ''}${cmd && probe ? '，再核对目标版本' : ''}`,
        deployCommand: cmd || null, mainBranch, outputTail: null,
      };
    }

    if (!attempt) {
      assertOwner();
      epoch = claimWorkOrderExecution(store, id, { ownerKind: 'manual', trigger: opts.trigger ?? 'manual', expectedEpoch: epoch }).executionEpoch;
      ownsRun = true;
      if (changes && worker) {
        for (const args of [['add', '-A'], ['commit', '-m', `chore(shipbox): commit worktree edits for ${id}`]]) {
          assertOwner();
          const res = await worker.run(...args);
          if (res.exitCode) throw new ShipFailure('worktree_dirty', `提交 worktree 改动失败：${res.stderr || res.stdout}`);
        }
        const sha = await worker.rev();
        if (!sha) throw changedBranch(branch);
        plan.sha = sha;
      }
      if ((current.summaryCommitSha && current.summaryCommitSha !== plan.sha)
        || (current.proof && current.proof.commitSha !== plan.sha)) {
        updateWorkOrderMetadata(store, id, { proof: null, workerSummary: null }, epoch);
      }
      const generate = opts.generateCommand?.trim();
      if (generate && worker && !reconcile) {
        const synced = await syncBeforeChecks(worker, branch, plan.main, generate);
        assertOwner();
        if (synced.error) throw new ShipFailure('deploy_failed', synced.error);
        plan.sha = await worker.rev() ?? plan.sha;
      }
      const candidate = plan.sha;
      const verify = opts.verifyOnly ? undefined : opts.verifyCommand?.trim();
      attempt = new DeliveryAttempt(store, startDelivery(store, assertOwner(), candidate, base, verify ? ['verify'] : []));
      if (verify) {
        if (!worker || await worker.rev() !== candidate) {
          throw new ShipFailure('worktree_dirty', '找不到对应的工单工作区，无法验证待合入提交。');
        }
        assertOwner();
        const failed = await verifyCandidate(worker.cwd, verify, repo.exec, homeDir, id);
        if (failed) throw new ShipFailure('deploy_failed', failed.message);
      }
    }

    const result = await executeShip(
      plan, opts, homeDir, attempt, assertOwner, probe,
      reconcile && probe ? { ...reconcile, probe } : null, assertEpochOwnership,
    );
    const { deployed, merged, deployCommand } = attempt.record;
    shippedInfo = {
      conflictTargetRef: result.isolated ? `origin/${mainBranch}` : mainBranch,
      shippedHead: result.head, shippedIsolated: result.isolated, shippedBranchSha: plan.sha,
    };
    if (opts.delivery && store.operatorNotes.pending(id).length) {
      attempt.save({ status: deployed || merged ? 'succeeded' : 'cancelled', error: null, endedAt: new Date().toISOString() });
      return {
        ok: false, code: 'work_order_active', workOrder: assertOwner(),
        merged, deployed, deployCommand, mainBranch, worktreeCleaned: false, outputTail: result.outputTail,
        message: deployed ? '本次修改已部署上线，交付期间收到新补充，请核对后继续。' : '本次修改已合入主分支，交付期间收到新补充，请核对后继续。',
        ...shippedInfo,
      };
    }
    const { modeNote, ...closed } = await finishShipment(
      opts, repo, homeDir, result.head, result.isolated, deployed, plan.sha, assertOwner, true,
      opts.delivery ? undefined : noteWatermark, undefined, 'observedSha' in result ? result.observedSha : null,
    );
    const target = result.isolated ? `origin/${mainBranch}` : mainBranch;
    return {
      ok: true, code: 'shipped', ...closed, merged, deployed, deployCommand, mainBranch, outputTail: result.outputTail,
      message: 'observedSha' in result && result.match === 'descendant'
        ? `已核对目标运行后继版本 ${result.observedSha.slice(0, 7)}（含本次合入 ${result.head.slice(0, 7)}），已结单。`
        : 'reconciled' in result ? `已核对目标实际运行 ${result.head.slice(0, 7)}，已结单。`
        : `已合入 ${target}${modeNote}${deployed ? ' 并执行 ' + deployCommand + ' 上线' : '（未配置部署命令）'}${closed.worktreeCleaned ? '，已自动清理 worktree' : ''}`,
    };
  } catch (err) {
    const current = store.getWorkOrder(id) ?? initial;
    const cancelled = err instanceof ExecutionOwnershipError || opts.isAborted?.()
      || current.executionEpoch !== epoch || isTerminalWorkOrderStatus(current.status);
    const failure = cancelled ? new ShipFailure('work_order_closed', `工单 ${id} 已取消、已结束或已被接管，已停止后续操作。`)
      : err instanceof ShipFailure ? err : new ShipFailure('deploy_failed', err instanceof Error ? err.message : String(err));
    const { code, message, details } = failure;
    const error = [message, details.outputTail?.slice(-300)].filter(Boolean).join('\n').slice(0, 1000);
    if (!attempt && (cancelled || code === 'work_order_active') && !opts.dryRun) {
      const pending = pendingDelivery(current);
      if (pending) attempt = new DeliveryAttempt(store, pending);
    }
    if (attempt && !attempt.record.endedAt) {
      if (code === 'work_order_active' && (attempt.record.merged || attempt.record.deployed)) {
        attempt.save({ status: 'succeeded', error: null, endedAt: new Date().toISOString() });
      } else {
        attempt.finish(cancelled || code === 'work_order_active' ? 'cancelled'
          : code === 'deployment_unknown' && attempt.record.status === 'deployment_unknown' ? 'deployment_unknown' : 'failed', error);
      }
    }
    let workOrder = current;
    if (ownsRun && current.executionEpoch === epoch && !isTerminalWorkOrderStatus(current.status)) {
      try {
        workOrder = transitionWorkOrder(store, {
          id, appId: current.appId, title: current.title, track: current.track,
          status: cancelled ? 'needs_human' : 'ready_review', workerError: error,
        }, cancelled ? { expectedEpoch: epoch, cancelled: true } : { expectedEpoch: epoch, eventKind: 'ship_failed' });
      } catch (transitionError) {
        if (!(transitionError instanceof ExecutionOwnershipError)) throw transitionError;
        workOrder = store.getWorkOrder(id) ?? current;
      }
    }
    return {
      ok: false, code, message, workOrder, mainBranch, worktreeCleaned: false, outputTail: null,
      merged: attempt?.record.merged ?? shortcutState?.merged ?? false,
      deployed: attempt?.record.deployed ?? shortcutState?.deployed ?? false,
      deployCommand: attempt?.record.deployCommand ?? shortcutState?.deployCommand ?? null, ...shippedInfo, ...details,
    };
  } finally {
    releaseLock?.();
  }
}

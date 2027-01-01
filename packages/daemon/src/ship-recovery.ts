import { isPidAlive } from './process-lock';
import { existsSync } from 'node:fs';
import { readDeliveryGit } from './delivery-git';
import { deliveryScope } from './delivery-scope';
import { confirmedReleaseFault } from './release-fault';
import { readDeploymentReceipt } from './deployment-receipt';
import { detectDeployLockContention, isRetryableDeployFailure } from './deploy-classifier';
import { isHandoffRef } from './handoff-window';
import type { InboxAdminClient } from './inbox-client';
import type { ShipWorkOrderOptions } from './ship';
import { extractUserFacingResolutionNote, ShipFailure } from './ship-command';
import type { DaemonLogger, DaemonStoreApi, WorkOrderRecord } from './types';
import { closeWorkOrderAndSyncCloud, enqueueCloudSync } from './cloud-outbox';
import { collectWorkOrderThreadIds, sameExecution } from './work-order-state';
import { ExecutionOwnershipError, transitionWorkOrder, updateWorkOrderMetadata } from './work-order-transitions';
import { cleanupWorktreeIfSafe, Git, liveRevisionMatch, sanitizeWorktreeBranch } from './worktree';

export { detectDeployLockContention, isRetryableDeployFailure };

export interface DeployRecoveryTimingOptions {
  maxLockWaitMs?: number;
  lockPollMs?: number;
  lockPostExitSettleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  checkPidAlive?: (pid: number) => boolean;
  checkLockExists?: (path: string) => boolean;
}

/** Lock retries share one wait budget. A flaky failure can retry once without changing the checkout. */
export async function runDeployWithRecovery(
  git: Git, isolated: boolean, timing: DeployRecoveryTimingOptions = {}, assertOwner: () => void,
  run: () => Promise<{ exitCode: number; outputTail: string | null }>,
) {
  const { checkPidAlive = isPidAlive, checkLockExists = existsSync, sleep = Bun.sleep,
    lockPostExitSettleMs = 400, lockPollMs = 1000 } = timing;
  let remaining = timing.maxLockWaitMs ?? 180_000;
  let retries = 2;
  let retried = false;
  const pause = async (ms: number) => {
    const delay = Math.min(remaining, Math.max(0, ms));
    if (delay > 0) await sleep(delay);
    assertOwner();
    remaining -= delay;
  };
  for (;;) {
    const result = await run();
    if (!result.exitCode) return result;
    const lock = detectDeployLockContention(result.outputTail);
    if (lock) {
      if (retries-- <= 0 || remaining <= 0) return result;
      const { holderPid, lockPath } = lock;
      if (!holderPid && !lockPath) await pause(5_000);
      while (lockPath ? checkLockExists(lockPath) : holderPid && checkPidAlive(holderPid)) {
        if (remaining <= 0) return result;
        if (lockPath && holderPid && !checkPidAlive(holderPid)) {
          await pause(5_000);
          if (checkLockExists(lockPath)) return result;
          break;
        }
        await pause(Math.max(10, lockPollMs));
      }
      if (holderPid) await pause(lockPostExitSettleMs);
      continue;
    }
    if (retried || !isRetryableDeployFailure(result.outputTail)) return result;
    if (!isolated && await git.status() !== '') return result;
    retried = true;
  }
}

export function mergedCommitSha(store: DaemonStoreApi, wo: WorkOrderRecord): string | null {
  const deliveries = store.deliveries.list(wo.id);
  const delivery = deliveries.findLast(d => d.deployed) ?? deliveries.findLast(d => d.merged);
  if (delivery) {
    const parsed = readDeploymentReceipt(delivery.receipt);
    if (parsed?.head) return parsed.head;
    const headMatch = /\bhead=([0-9a-f]{7,40})\b/i.exec(delivery.receipt ?? '');
    if (headMatch) return headMatch[1]!;
    if (delivery.candidateSha) return delivery.candidateSha;
  }
  const gitMatch = /\b(?:merge|commit)=([0-9a-f]{7,40})\b/i.exec(store.getDeliveryGit(wo.appId, wo.id) ?? '');
  if (gitMatch) return gitMatch[1]!;
  return wo.summaryCommitSha?.trim() || null;
}

export async function upgradeMergedOnlyOrder(opts: {
  readonly store: DaemonStoreApi;
  readonly target: WorkOrderRecord;
  readonly head: string;
  readonly badge: string;
  readonly resolutionNote?: string | null;
  readonly preserveUpdatedAt?: boolean;
  readonly inbox?: InboxAdminClient | null;
  readonly logger?: DaemonLogger;
}): Promise<WorkOrderRecord> {
  const { store, target, head, badge, inbox, logger } = opts;
  const note = opts.resolutionNote?.trim()
    || extractUserFacingResolutionNote(target.workerSummary, target.title, true);
  const cleanedSummary = (target.workerSummary ?? '').replace(/\n*\[已合入主分支（未配置部署命令）\]\s*$/, '').trim();
  const updated = transitionWorkOrder(store, {
    id: target.id, appId: target.appId, title: target.title, track: target.track,
    status: 'shipped', resolutionKind: 'deployed',
    workerSummary: [cleanedSummary, badge].filter(Boolean).join('\n\n'),
    workerError: null,
    ...(opts.preserveUpdatedAt ? { updatedAt: target.updatedAt } : {}),
  }, { expectedEpoch: target.executionEpoch, verifyClosure: true, resolutionNote: note });
  const threadIds = collectWorkOrderThreadIds(updated);
  if (!updated.parentId && threadIds.length) {
    await enqueueCloudSync({
      store, inbox: inbox ?? null, workOrderId: updated.id, threadIds,
      action: 'update_status', flushNow: Boolean(inbox), logger,
      payload: { status: 'resolved', resolutionNote: note, resolvedCommit: head.slice(0, 8) },
    });
  }
  return updated;
}

/** Upgrade already-closed `merged_only` orders whose merged commit is live in `head`. */
export async function upgradeMergedOnlySiblings(opts: {
  readonly store: DaemonStoreApi;
  readonly repo: Git;
  readonly appId: string;
  readonly head: string;
  readonly excludeId?: string;
  readonly badge: string;
  readonly inbox?: InboxAdminClient | null;
  readonly logger?: DaemonLogger;
}): Promise<string[]> {
  const { store, repo, appId, head, excludeId, badge, inbox, logger } = opts;
  const converged: string[] = [];
  for (const sibling of store.listWorkOrders({ appId, status: 'shipped' })) {
    if (sibling.id === excludeId || sibling.resolutionKind !== 'merged_only' || sibling.activeRunId || sibling.manualControl) continue;
    const siblingSha = mergedCommitSha(store, sibling);
    if (!siblingSha) continue;
    const match = await liveRevisionMatch(repo, siblingSha, head);
    if (match !== 'exact' && match !== 'descendant') continue;
    try {
      const fresh = store.getWorkOrder(sibling.id);
      if (!sameExecution(sibling, fresh) || fresh.resolutionKind !== 'merged_only' || !available(store, fresh)) continue;
      await upgradeMergedOnlyOrder({ store, target: fresh, head, badge, preserveUpdatedAt: true, inbox, logger });
      converged.push(sibling.id);
    } catch (error) {
      logger?.warn('Could not upgrade sibling merged_only work order', { workOrderId: sibling.id, error: String(error) });
    }
  }
  return converged;
}

function available(store: DaemonStoreApi, order: WorkOrderRecord) {
  return !order.activeRunId && !order.manualControl && !isHandoffRef(order.sessionRef)
    && !order.pendingQuestion && !order.outboundDraft && !order.splitPlan && !order.coordinationReason
    && !store.operatorNotes.pending(order.id).length && deliveryScope(store, order.id) === 'ship';
}

/** A later real deployment may include other orders whose push succeeded but deployment failed. */
const RELEASE_NOTE_PATH_RE = /(?:^|\/)release-notes\/([^/]+)\.json$/i;

async function detectShippedReleaseNoteId(repo: Git, head: string, sha: string | null): Promise<string | null> {
  const candidates = [sha, head].filter((v): v is string => Boolean(v?.trim()));
  for (const rev of candidates) {
    const res = await repo.run('diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--first-parent', '--diff-filter=AM', rev);
    if (res.exitCode !== 0) continue;
    const ids = res.stdout
      .split(/\r?\n/)
      .map(line => RELEASE_NOTE_PATH_RE.exec(line.trim())?.[1] ?? '')
      .filter(Boolean)
      .sort();
    if (ids.length > 0) return ids.at(-1)!;
  }
  return null;
}

export async function finishShipment(
  opts: ShipWorkOrderOptions, repo: Git, homeDir: string, head: string, isolated: boolean,
  deployed: boolean, branchSha: string, assertOwner: () => WorkOrderRecord,
  guardPendingNotes = Boolean(opts.delivery),
  noteWatermark?: number,
  customerDelivery?: { sourceCommit: string; releaseNoteId: string | null },
  observedHead?: string | null,
) {
  const { store, inbox, logger, workOrder: { id, appId } } = opts;
  const modeNote = isolated ? '（隔离 worktree，主目录未动）' : '';
  const close = async (owner: () => WorkOrderRecord, sha: string | null, deliveryGit: string | null) => {
    const { id: orderId, worktreePath, sessionRef } = owner();
    const primary = orderId === id;
    const branchName = sanitizeWorktreeBranch(orderId);
    const guardNotes = !primary || guardPendingNotes;
    const checkNotes = () => {
      owner();
      const pending = !primary || noteWatermark === undefined
        ? store.operatorNotes.pending(orderId).length
        : store.operatorNotes.pending(orderId, noteWatermark).length;
      if (pending) {
        throw new ShipFailure('work_order_active', deployed
          ? '本次修改已部署上线，交付期间收到新补充，请核对后继续。'
          : '本次修改已合入主分支，交付期间收到新补充，请核对后继续。');
      }
    };
    const cleanupWorkspace = async (checkOwner: () => WorkOrderRecord): Promise<boolean> => {
      if (worktreePath) {
        const result = await cleanupWorktreeIfSafe({
          homeDir, order: { appId, id: orderId }, repoRoot: repo.cwd, worktreePath, branchName, sessionRef, expectedHead: sha, assertOwner: checkOwner, execCmd: repo.exec, logger,
        });
        return result.cleaned;
      }
      if (sha && await repo.rev(`refs/heads/${branchName}`) === sha) {
        checkOwner();
        await repo.run('branch', isolated && deliveryGit ? '-D' : '-d', branchName);
      }
      return false;
    };
    let worktreeCleaned = false;
    if (!guardNotes) worktreeCleaned = await cleanupWorkspace(owner);

    const current = owner();
    const sourceOnly = customerDelivery && !deployed;
    const note = sourceOnly ? (opts.resolutionNote?.trim() || '已完成核对，无需更新应用。') : (primary && deployed && opts.resolutionNote?.trim())
      || extractUserFacingResolutionNote(current.workerSummary, current.title, deployed);
    const badge = primary ? `已合入主分支并部署上线${modeNote}` : `已随同仓后续部署（${id}）一并上线`;
    const formatSummary = (cleaned: boolean) => sourceOnly ? '[已合入本户改动，运行内容未变，无需发布]' : deployed
      ? `[${badge}${cleaned ? ' · worktree 已清理' : ''}]`
      : '[已合入主分支（未配置部署命令）]';
    const reply = primary && opts.replyPrimaryThread;
    // A reopened thread retains old fields when the API omits them. Clear stale customer links explicitly.
    const releaseNoteId = customerDelivery ? null : await detectShippedReleaseNoteId(repo, head, sha);
    const closureExtra = customerDelivery ? {
      resolvedCommit: deployed ? customerDelivery.sourceCommit.slice(0, 8) : null,
      releaseNoteId: customerDelivery.releaseNoteId,
    } : {
      ...(head ? { resolvedCommit: head.slice(0, 8) } : {}),
      ...(releaseNoteId ? { releaseNoteId } : {}),
    };
    let { workOrder } = await closeWorkOrderAndSyncCloud({
      store, workOrder: current, status: 'shipped', resolutionKind: sourceOnly ? 'answered_no_code' : deployed ? 'deployed' : 'merged_only',
      deliveryGit, workerError: null, worktreePath: worktreeCleaned ? null : worktreePath,
      workerSummary: [current.workerSummary?.trim(), formatSummary(worktreeCleaned)].filter(Boolean).join('\n\n'),
      inbox, updateStatusPayload: { status: 'resolved', resolutionNote: note, ...closureExtra },
      primaryReplyPayload: reply ? { body: note, status: 'resolved', resolutionNote: note, ...closureExtra } : null,
      updateStatusSecondaryOnly: reply, flushNow: Boolean(inbox), logger,
      beforeClose: guardNotes ? checkNotes : undefined,
    });
    if (guardNotes) {
      const closedEpoch = workOrder.executionEpoch;
      const assertClosed = () => {
        const latest = store.getWorkOrder(orderId);
        if (!latest || latest.executionEpoch !== closedEpoch) throw new ExecutionOwnershipError(orderId, closedEpoch);
        return latest;
      };
      worktreeCleaned = await cleanupWorkspace(assertClosed).catch(err => {
        if (err instanceof ExecutionOwnershipError) return false;
        throw err;
      });
      if (worktreeCleaned) {
        workOrder = store.atomic(() => {
          const latest = store.getWorkOrder(orderId);
          if (!latest || latest.executionEpoch !== closedEpoch) return latest ?? workOrder;
          return updateWorkOrderMetadata(store, orderId, {
            worktreePath: null,
            workerSummary: [current.workerSummary?.trim(), formatSummary(true)].filter(Boolean).join('\n\n'),
          }, closedEpoch);
        });
      }
    }
    return { workOrder, worktreeCleaned };
  };

  const evidence = (key: string, sha: string | null) => readDeliveryGit(repo.cwd, head, key, sha, repo.exec);
  const primary = await close(assertOwner, branchSha, await evidence(id, branchSha));
  if (customerDelivery) return { ...primary, modeNote };
  const convergedWorkOrderIds: string[] = [];
  const live = observedHead ?? head;
  const waiting = deployed ? store.listWorkOrders({ appId, status: 'ready_review' }) : [];
  if (deployed && observedHead) waiting.push(...store.listWorkOrders({ appId, status: 'needs_human' }));
  for (const order of waiting) {
    if (order.id === id || !available(store, order)) continue;
    try {
      const { worktreePath, executionEpoch } = order;
      if (worktreePath && existsSync(worktreePath) && await new Git(worktreePath, repo.exec).status() !== '') continue;
      const tip = await repo.rev(`refs/heads/${sanitizeWorktreeBranch(order.id)}`);
      const previous = store.deliveries.list(order.id).at(-1);
      if (executionEpoch > 0 && (!previous?.merged || previous.deployed
        || (previous.status !== 'failed' && previous.status !== 'deployment_unknown')
        || store.runs.get(previous.runId)?.epoch !== executionEpoch - 1)) continue;
      const prior = readDeploymentReceipt(previous?.receipt ?? null);
      if (prior && !observedHead) continue;
      if (order.status === 'needs_human') {
        if (!previous || !confirmedReleaseFault(previous.pushed, prior)) continue;
        const run = store.runs.get(previous.runId);
        if (!run || run.status !== 'failed' || !run.error || run.error !== order.workerError
          || !store.listWorkOrderEvents(order.id).some(e => e.runId === run.runId && e.kind === 'ship_failed')) continue;
      }
      const expectedSha = previous?.candidateSha ?? tip;
      const receipt = await readDeliveryGit(repo.cwd, live, order.id, expectedSha, repo.exec);
      const merge = /^merge=([0-9a-f]+) /.exec(receipt ?? '')?.[1];
      if (!receipt || !merge || (prior && prior.head !== merge)) continue;
      const match = await liveRevisionMatch(repo, merge, live);
      if (match !== 'exact' && match !== 'descendant') continue;
      const mergedTip = tip && receipt.startsWith(`merge=${tip} |`);
      if (executionEpoch > 0 && tip && tip !== previous?.candidateSha && !mergedTip) continue;
      const sha = tip ?? expectedSha;
      if (worktreePath && existsSync(worktreePath) && await new Git(worktreePath, repo.exec).cleanHead(sanitizeWorktreeBranch(order.id)) !== sha) continue;
      await close(() => {
        const current = store.getWorkOrder(order.id);
        if (!sameExecution(order, current) || current.worktreePath !== worktreePath || current.workerError !== order.workerError
          || !available(store, current) || previous?.deliveryId !== store.deliveries.list(order.id).at(-1)?.deliveryId) {
          throw new ExecutionOwnershipError(order.id, executionEpoch);
        }
        return current;
      }, sha, observedHead ? `${receipt} | live=${observedHead}` : receipt);
      convergedWorkOrderIds.push(order.id);
    } catch (error) {
      logger?.warn('Could not close previously merged work order', { workOrderId: order.id, error: String(error) });
    }
  }
  if (deployed) {
    convergedWorkOrderIds.push(...await upgradeMergedOnlySiblings({
      store, repo, appId, head: live, excludeId: id,
      badge: `[已随同仓后续部署（${id}）一并上线]`,
      inbox, logger,
    }));
  }
  return { ...primary, modeNote, ...(convergedWorkOrderIds.length ? { convergedWorkOrderIds } : {}) };
}

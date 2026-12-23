import { isPidAlive } from './process-lock';
import { existsSync } from 'node:fs';
import { readDeliveryGit } from './delivery-git';
import { detectDeployLockContention, isRetryableDeployFailure } from './deploy-classifier';
import { isRexHandoffRef } from './rex-live';
import type { ShipWorkOrderOptions } from './ship';
import { extractUserFacingResolutionNote, ShipFailure } from './ship-command';
import type { WorkOrderRecord } from './types';
import { closeWorkOrderAndSyncCloud } from './work-order-state';
import { ExecutionOwnershipError, updateWorkOrderMetadata } from './work-order-transitions';
import { cleanupWorktreeIfSafe, Git, sanitizeWorktreeBranch } from './worktree';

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

function available(order: WorkOrderRecord) {
  return order.status === 'ready_review' && !order.activeRunId && !order.manualControl && !isRexHandoffRef(order.sessionRef);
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
) {
  const { store, inbox, logger, workOrder: { id, appId } } = opts;
  const modeNote = isolated ? '（隔离 worktree，主目录未动）' : '';
  const close = async (owner: () => WorkOrderRecord, sha: string | null, deliveryGit: string | null) => {
    const { id: orderId, worktreePath, sessionRef } = owner();
    const primary = orderId === id;
    const branchName = sanitizeWorktreeBranch(orderId);
    const guardNotes = primary && guardPendingNotes;
    const checkNotes = () => {
      if (store.operatorNotes.pending(orderId).length) {
        throw new ShipFailure('work_order_active', deployed
          ? '本次修改已部署上线，交付期间收到新补充，请核对后继续。'
          : '本次修改已合入主分支，交付期间收到新补充，请核对后继续。');
      }
    };
    const cleanupWorkspace = async (checkOwner: () => WorkOrderRecord): Promise<boolean> => {
      if (worktreePath) {
        const result = await cleanupWorktreeIfSafe({
          homeDir, repoRoot: repo.cwd, worktreePath, branchName, sessionRef, expectedHead: sha, assertOwner: checkOwner, execCmd: repo.exec, logger,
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
    const note = (primary && deployed && opts.resolutionNote?.trim())
      || extractUserFacingResolutionNote(current.workerSummary, current.title, deployed);
    const badge = primary ? `已合入主分支并部署上线${modeNote}` : `已随同仓后续部署（${id}）一并上线`;
    const formatSummary = (cleaned: boolean) => deployed
      ? `[${badge}${cleaned ? ' · worktree 已清理' : ''}]`
      : '[已合入主分支（未配置部署命令）]';
    const reply = primary && opts.replyPrimaryThread;
    const releaseNoteId = await detectShippedReleaseNoteId(repo, head, sha);
    const resolvedCommit = head ? head.slice(0, 8) : undefined;
    const closureExtra = {
      ...(resolvedCommit ? { resolvedCommit } : {}),
      ...(releaseNoteId ? { releaseNoteId } : {}),
    };
    let { workOrder } = await closeWorkOrderAndSyncCloud({
      store, workOrder: current, status: 'shipped', resolutionKind: deployed ? 'deployed' : 'merged_only',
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
  const convergedWorkOrderIds: string[] = [];
  for (const order of deployed ? store.listWorkOrders({ appId, status: 'ready_review' }) : []) {
    if (order.id === id || !available(order)) continue;
    try {
      const { worktreePath, executionEpoch } = order;
      if (worktreePath && existsSync(worktreePath) && await new Git(worktreePath, repo.exec).status() !== '') continue;
      const tip = await repo.rev(`refs/heads/${sanitizeWorktreeBranch(order.id)}`);
      const previous = store.deliveries.list(order.id).at(-1);
      if (executionEpoch > 0 && (!previous?.merged || previous.deployed
        || (previous.status !== 'failed' && previous.status !== 'deployment_unknown')
        || store.runs.get(previous.runId)?.epoch !== executionEpoch - 1)) continue;
      const expectedSha = previous?.candidateSha ?? tip;
      const receipt = await evidence(order.id, expectedSha);
      if (!receipt) continue;
      const mergedTip = tip && receipt.startsWith(`merge=${tip} |`);
      if (executionEpoch > 0 && tip && tip !== previous!.candidateSha && !mergedTip) continue;
      const sha = tip ?? expectedSha;
      await close(() => {
        const current = store.getWorkOrder(order.id);
        if (!current || current.executionEpoch !== executionEpoch || !available(current)) {
          throw new ExecutionOwnershipError(order.id, executionEpoch);
        }
        return current;
      }, sha, receipt);
      convergedWorkOrderIds.push(order.id);
    } catch (error) {
      logger?.warn('Could not close previously merged work order', { workOrderId: order.id, error: String(error) });
    }
  }
  return { ...primary, modeNote, ...(convergedWorkOrderIds.length ? { convergedWorkOrderIds } : {}) };
}

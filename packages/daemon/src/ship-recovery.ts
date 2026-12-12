import { existsSync } from 'node:fs';
import { readDeliveryGit } from './delivery-git';
import type { InboxAdminClient } from './plugin-acp-triage';
import type { ExecCmdFn } from './exec';
import type { DaemonLogger, DaemonStoreApi } from './types';
import { closeWorkOrderAndSyncCloud } from './work-order-state';
import { cleanupWorktreeIfSafe, isWorkOrderMergedIntoMain, sanitizeWorktreeBranch } from './worktree';

const NON_RETRYABLE_DEPLOY_RE =
  /working tree is dirty|uncommitted changes|主目录存在未提交改动|without a release note|without adding or updating a release note|missing release note|uncovered commits:|shipbox release write|overlapping release note cost|cost overlaps:|claimed by both|shipbox release audit|non-fast-forward|fetch first|does not contain origin\/|refusing to overwrite newer remote commits|error ts\d+|syntaxerror|permission denied \(publickey\)|authentication failed|command not found/i;

const TRANSIENT_OR_FLAKY_DEPLOY_RE =
  /\b(?:econnreset|etimedout|econnrefused|epipe|ehostunreach|enetunreach)\b|connection timed out|operation timed out|connection reset|connection refused|broken pipe|could not resolve host|temporary failure|tls handshake timeout|unexpected eof|ssh:|rsync error|502 bad gateway|503 service unavailable|504 gateway timeout|\b[1-9]\d*\s+tests?\s+failed\b|failed!\s*-\s*failed:\s*[1-9]\d*|失败!\s*-\s*失败:\s*[1-9]\d*|\b[1-9]\d*\s+fail\b[\s\S]{0,120}\bexpect\(\)|\(fail\)\s+.+\[\d+(?:\.\d+)?m?s\]|error:\s+script\s+"check"\s+exited/i;

const DEPLOY_LOCK_CONTENTION_RE =
  /another\s+\S+\s+is\s+already\s+running|another\s+\S+\s+acquired\s+\S+\s+concurrently|(?:deploy|sync|release)[\s_-]*lock\b[^\n]*(?:already|held|busy|running|in use|failed to acquire|cannot acquire|unable to acquire)|\b(?:lock|flock)\b[^\n]*(?:already\s+(?:held|locked|running|acquired)|held\s+by\s+pid|in\s+use\s+by\s+pid|concurrently)|already\s+running\s*\([^)]*(?:lock|pid)\s*[:=]/i;

const DEFAULT_MAX_LOCK_RETRIES = 2;
const DEFAULT_MAX_LOCK_WAIT_MS = 180_000;
const DEFAULT_LOCK_POLL_MS = 1_000;
const DEFAULT_LOCK_FALLBACK_WAIT_MS = 5_000;
const DEFAULT_LOCK_POST_EXIT_SETTLE_MS = 400;

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export interface DeployLockContentionInfo {
  readonly holderPid: number | null;
  readonly lockPath: string | null;
}

export interface DeployRecoveryTimingOptions {
  readonly maxLockRetries?: number;
  readonly maxLockWaitMs?: number;
  readonly lockPollMs?: number;
  readonly lockFallbackWaitMs?: number;
  readonly lockPostExitSettleMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly checkPidAlive?: (pid: number) => boolean;
  readonly checkLockExists?: (lockPath: string) => boolean;
}

export interface RunDeployWithRecoveryOptions {
  readonly workOrderId: string;
  readonly cmd: string;
  readonly cwd: string;
  readonly isolated?: boolean;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
  readonly recoveryTiming?: DeployRecoveryTimingOptions;
}

export interface RunDeployWithRecoveryResult {
  readonly exitCode: number;
  readonly outputTail: string | null;
  readonly attempts: number;
  readonly lockRetries: number;
  readonly flakyRetries: number;
}

/**
 * Detects external concurrent deploy-lock contention (e.g. a deploy script holding
 * `/tmp/deploy-sync.lock`) and extracts optional holder PID and lock path.
 */
export function detectDeployLockContention(outputTail: string | null): DeployLockContentionInfo | null {
  const text = outputTail?.trim() ?? '';
  if (!text || !DEPLOY_LOCK_CONTENTION_RE.test(text)) return null;
  const pidMatch = text.match(/\bpid\s*[:=#]\s*(\d+)\b/i) ?? text.match(/\bheld\s+by\s+(?:pid\s+)?(\d+)\b/i);
  const parsedPid = pidMatch?.[1] ? Number.parseInt(pidMatch[1], 10) : Number.NaN;
  const holderPid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
  const lockMatch = text.match(/\block\s*[:=]\s*([^\s,)'"]+)/i)
    ?? text.match(/\bacquired\s+([^\s,)'"]+)\s+concurrently\b/i);
  const lockPath = lockMatch?.[1]?.trim() || null;
  return { holderPid, lockPath };
}

export async function waitForExternalDeployLock(
  info: DeployLockContentionInfo,
  timing?: DeployRecoveryTimingOptions,
): Promise<{ readonly waitedMs: number; readonly released: boolean }> {
  const sleep = timing?.sleep ?? (ms => Bun.sleep(ms));
  const checkPidAlive = timing?.checkPidAlive ?? isPidAlive;
  const checkLockExists = timing?.checkLockExists ?? existsSync;
  const maxWaitMs = Math.max(0, timing?.maxLockWaitMs ?? DEFAULT_MAX_LOCK_WAIT_MS);
  const pollMs = Math.max(10, timing?.lockPollMs ?? DEFAULT_LOCK_POLL_MS);
  const fallbackWaitMs = Math.max(0, timing?.lockFallbackWaitMs ?? DEFAULT_LOCK_FALLBACK_WAIT_MS);
  const settleMs = Math.max(0, timing?.lockPostExitSettleMs ?? DEFAULT_LOCK_POST_EXIT_SETTLE_MS);
  let waitedMs = 0;

  const sleepCapped = async (ms: number): Promise<void> => {
    const step = Math.min(ms, Math.max(0, maxWaitMs - waitedMs));
    if (step <= 0) return;
    await sleep(step);
    waitedMs += step;
  };

  if (info.holderPid !== null) {
    const pidWasAlive = checkPidAlive(info.holderPid);
    while (waitedMs < maxWaitMs && checkPidAlive(info.holderPid)) {
      if (info.lockPath && !checkLockExists(info.lockPath)) break;
      await sleepCapped(pollMs);
    }
    const stillLocked = checkPidAlive(info.holderPid) && (!info.lockPath || checkLockExists(info.lockPath));
    if (stillLocked) return { waitedMs, released: false };
    if (info.lockPath && checkLockExists(info.lockPath)) {
      const deadline = Math.min(maxWaitMs, waitedMs + Math.max(settleMs, fallbackWaitMs));
      while (waitedMs < deadline && checkLockExists(info.lockPath)) {
        await sleepCapped(Math.min(pollMs, Math.max(50, settleMs)));
      }
      return { waitedMs, released: !checkLockExists(info.lockPath) };
    }
    if (pidWasAlive && settleMs > 0 && waitedMs < maxWaitMs) {
      await sleepCapped(settleMs);
    }
    return { waitedMs, released: true };
  }

  if (info.lockPath) {
    while (waitedMs < maxWaitMs && checkLockExists(info.lockPath)) {
      await sleepCapped(pollMs);
    }
    return { waitedMs, released: !checkLockExists(info.lockPath) };
  }

  await sleepCapped(fallbackWaitMs);
  return { waitedMs, released: true };
}

/**
 * Returns true when a deploy command failed due to a transient transport/SSH
 * glitch or a potentially flaky test-runner failure rather than a deterministic
 * release-note, dirty-tree, auth, or typecheck gate.
 */
export function isRetryableDeployFailure(outputTail: string | null): boolean {
  const text = outputTail?.trim() ?? '';
  if (!text) return false;
  if (detectDeployLockContention(text)) return false;
  if (NON_RETRYABLE_DEPLOY_RE.test(text)) return false;
  return TRANSIENT_OR_FLAKY_DEPLOY_RE.test(text);
}

/**
 * Executes a ship/deploy command with bounded recovery for:
 * 1) external concurrent deploy locks (waits for holder PID/lock clearance before retrying), and
 * 2) transient transport/flaky-test failures (retries once in-place).
 */
export async function runDeployWithRecovery(
  opts: RunDeployWithRecoveryOptions,
): Promise<RunDeployWithRecoveryResult> {
  const { workOrderId, cmd, cwd, isolated, execCmd, logger, recoveryTiming } = opts;
  const maxLockRetries = Math.max(0, recoveryTiming?.maxLockRetries ?? DEFAULT_MAX_LOCK_RETRIES);
  let remainingLockWaitMs = Math.max(0, recoveryTiming?.maxLockWaitMs ?? DEFAULT_MAX_LOCK_WAIT_MS);
  let attempts = 0;
  let lockRetries = 0;
  let flakyRetries = 0;
  const label = isolated ? 'Isolated deploy' : 'Deploy';

  while (true) {
    attempts += 1;
    const res = await execCmd('sh', ['-lc', cmd], { cwd });
    const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
    const outputTail = combined ? combined.slice(-1000) : null;
    if (res.exitCode === 0) {
      return { exitCode: 0, outputTail, attempts, lockRetries, flakyRetries };
    }

    const lockInfo = detectDeployLockContention(outputTail);
    if (lockInfo && lockRetries < maxLockRetries && remainingLockWaitMs > 0) {
      logger?.warn(`${label} blocked by concurrent deploy lock; waiting before retry`, {
        workOrderId, cmd, exitCode: res.exitCode,
        holderPid: lockInfo.holderPid, lockPath: lockInfo.lockPath, attempt: lockRetries + 1,
      });
      const waitRes = await waitForExternalDeployLock(lockInfo, {
        ...recoveryTiming,
        maxLockWaitMs: remainingLockWaitMs,
      });
      remainingLockWaitMs = Math.max(0, remainingLockWaitMs - waitRes.waitedMs);
      if (!waitRes.released) {
        logger?.warn(`${label} concurrent deploy lock did not clear before wait budget exhausted`, {
          workOrderId, cmd, holderPid: lockInfo.holderPid, lockPath: lockInfo.lockPath, waitedMs: waitRes.waitedMs,
        });
        return { exitCode: res.exitCode, outputTail, attempts, lockRetries, flakyRetries };
      }
      lockRetries += 1;
      continue;
    }

    if (flakyRetries < 1 && isRetryableDeployFailure(outputTail)) {
      if (!isolated) {
        const st = await execCmd('git', ['status', '--porcelain'], { cwd }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
        if (st.exitCode === 0 && st.stdout.trim().length > 0) {
          return { exitCode: res.exitCode, outputTail, attempts, lockRetries, flakyRetries };
        }
      }
      logger?.warn(`${label} failed with transient/flaky signature; retrying once in-place`, {
        workOrderId, cmd, exitCode: res.exitCode,
      });
      flakyRetries += 1;
      continue;
    }

    return { exitCode: res.exitCode, outputTail, attempts, lockRetries, flakyRetries };
  }
}

export interface ConvergeMergedPendingOptions {
  readonly shippedWorkOrderId: string;
  readonly appId: string;
  readonly repoRoot: string;
  readonly homeDir: string;
  readonly deployedRef: string;
  readonly useIsolatedWorktree: boolean;
  readonly store: DaemonStoreApi;
  readonly inbox?: InboxAdminClient | null;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
  readonly extractResolutionNote: (
    rawText: string | null | undefined,
    fallbackTitle: string,
    deployed: boolean,
  ) => string;
}

/**
 * When a WorkOrder deploys cleanly, converge any sibling `ready_review`
 * WorkOrders for the same app whose commits were already merged into the
 * deployed branch (e.g. pushed earlier before a flaky deploy failed).
 */
export async function convergeMergedPendingWorkOrders(
  opts: ConvergeMergedPendingOptions,
): Promise<string[]> {
  const {
    shippedWorkOrderId, appId, repoRoot, homeDir, deployedRef,
    useIsolatedWorktree, store, inbox, execCmd, logger, extractResolutionNote,
  } = opts;
  const candidates = store.listWorkOrders({ appId, status: 'ready_review' });
  const convergedIds: string[] = [];

  for (const cand of candidates) {
    if (cand.id === shippedWorkOrderId) continue;
    if (cand.manualControl || cand.sessionRef?.startsWith('block:')) continue;
    try {
      if (cand.worktreePath && existsSync(cand.worktreePath)) {
        const st = await execCmd('git', ['status', '--porcelain'], { cwd: cand.worktreePath })
          .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
        if (st.exitCode !== 0 || st.stdout.trim().length > 0) continue;
      }

      const candBranch = sanitizeWorktreeBranch(cand.id);
      const rev = await execCmd('git', ['rev-parse', '--verify', candBranch], { cwd: repoRoot })
        .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
      const candSha = rev.exitCode === 0 ? (rev.stdout.trim() || null) : null;
      const hasDeployFailureSignal = Boolean(
        (cand.workerError && /已推送至\s+origin\/|部署命令|部署门禁/i.test(cand.workerError))
        || (cand.workerSummary && /\[自动部署失败|已推送至\s+origin\//i.test(cand.workerSummary)),
      );
      if (!candSha && !hasDeployFailureSignal) continue;

      const mergedIntoDeployed = await isWorkOrderMergedIntoMain(
        repoRoot, cand.id, candSha, execCmd, deployedRef,
      );
      if (!mergedIntoDeployed) continue;

      const deliveryGit = await readDeliveryGit(repoRoot, deployedRef, cand.id, candSha, execCmd);
      const freshCand = store.getWorkOrder(cand.id);
      if (!freshCand || freshCand.status !== 'ready_review' || freshCand.manualControl || freshCand.sessionRef?.startsWith('block:')) continue;

      let cleaned = false;
      if (freshCand.worktreePath) {
        const cleanRes = await cleanupWorktreeIfSafe({
          homeDir, repoRoot, worktreePath: freshCand.worktreePath, branchName: candBranch, execCmd, logger,
        });
        cleaned = cleanRes.cleaned;
      } else if (candSha) {
        await execCmd('git', ['branch', useIsolatedWorktree ? '-D' : '-d', candBranch], { cwd: repoRoot })
          .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
      }

      const note = extractResolutionNote(freshCand.workerSummary, freshCand.title, true);
      const badge = `[已随同仓后续部署（${shippedWorkOrderId}）一并上线${cleaned ? ' · worktree 已清理' : ''}]`;
      const nextSummary = freshCand.workerSummary?.trim() ? `${freshCand.workerSummary.trim()}\n\n${badge}` : badge;
      await closeWorkOrderAndSyncCloud({
        store,
        workOrderId: freshCand.id,
        fallbackWorkOrder: freshCand,
        status: 'shipped',
        worktreePath: cleaned ? null : freshCand.worktreePath,
        workerSummary: nextSummary,
        deliveryGit,
        workerError: null,
        inbox: inbox ?? null,
        updateStatusPayload: { status: 'resolved', resolutionNote: note },
        flushNow: Boolean(inbox),
        logger,
      });
      convergedIds.push(freshCand.id);
      logger?.info('Converged previously merged ready_review WorkOrder after sibling deploy', {
        workOrderId: cand.id, shippedBy: shippedWorkOrderId, deployedRef, worktreeCleaned: cleaned,
      });
    } catch (err) {
      logger?.warn('Failed to converge previously merged WorkOrder after sibling deploy', {
        workOrderId: cand.id, shippedBy: shippedWorkOrderId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return convergedIds;
}

import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import type { ExecCmdFn } from './exec';
import type { DaemonLogger } from './types';
import { isPidAlive, runDeployWithRecovery, type DeployRecoveryTimingOptions } from './ship-recovery';
import {
  abortMergeWithConflicts, bootstrapWorktreeDependencies, isCommitOnOrigin, isWorkOrderMergedIntoMain, readGitHead,
} from './worktree';

const LOCK_STALE_MS = 30 * 60_000;
const LOCK_POLL_MS = 80;
const activeRepos = new Set<string>();
const repoShipWaiters = new Map<string, Array<() => void>>();

export { isPidAlive };

function resolveShipLockPath(homeDir: string, repoKey: string): string {
  const hash = createHash('sha1').update(path.resolve(repoKey)).digest('hex').slice(0, 12);
  return path.join(path.resolve(homeDir), '.local', 'state', 'shipbox', 'locks', `ship-${hash}.lock`);
}

function isLockFileHeld(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const holderPid = Number.parseInt(raw.split(/\r?\n/)[0]?.trim() ?? '', 10);
    const st = statSync(lockPath);
    const isStale = (Number.isInteger(holderPid) && holderPid > 0 && !isPidAlive(holderPid))
      || (Date.now() - st.mtimeMs > LOCK_STALE_MS);
    return !isStale;
  } catch {
    return false;
  }
}

export function isRepoShipLockHeld(repoKey: string, homeDir: string): boolean {
  const resolvedKey = path.resolve(repoKey);
  if (activeRepos.has(resolvedKey) || activeRepos.has(repoKey)) return true;
  return isLockFileHeld(resolveShipLockPath(homeDir, resolvedKey));
}

function tryAcquireFileLock(lockPath: string): boolean {
  mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const payload = `${process.pid}\n${Date.now()}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try { writeSync(fd, payload); } finally { closeSync(fd); }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
      try {
        const raw = readFileSync(lockPath, 'utf8');
        const holderPid = Number.parseInt(raw.split(/\r?\n/)[0]?.trim() ?? '', 10);
        const st = statSync(lockPath);
        const isStale = (Number.isInteger(holderPid) && holderPid > 0 && !isPidAlive(holderPid))
          || (Date.now() - st.mtimeMs > LOCK_STALE_MS);
        if (!isStale) return false;
        unlinkSync(lockPath);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function releaseFileLock(lockPath: string): void {
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const holderPid = Number.parseInt(raw.split(/\r?\n/)[0]?.trim() ?? '', 10);
    if (holderPid === process.pid || !Number.isInteger(holderPid)) {
      unlinkSync(lockPath);
    }
  } catch {}
}

export async function acquireCrossProcessRepoShipLock(
  repoKey: string,
  homeDir: string,
  waitForLock: boolean,
): Promise<(() => void) | null> {
  if (activeRepos.has(repoKey)) {
    if (!waitForLock) return null;
    await new Promise<void>(resolve => {
      const list = repoShipWaiters.get(repoKey) ?? [];
      list.push(resolve);
      repoShipWaiters.set(repoKey, list);
    });
  } else {
    activeRepos.add(repoKey);
  }

  const lockPath = resolveShipLockPath(homeDir, repoKey);
  const releaseMemoryLock = () => {
    const list = repoShipWaiters.get(repoKey);
    const next = list?.shift();
    if (list && list.length === 0) repoShipWaiters.delete(repoKey);
    if (next) queueMicrotask(next);
    else activeRepos.delete(repoKey);
  };

  while (!tryAcquireFileLock(lockPath)) {
    if (!waitForLock) {
      releaseMemoryLock();
      return null;
    }
    await Bun.sleep(LOCK_POLL_MS);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseFileLock(lockPath);
    releaseMemoryLock();
  };
}

function rewritePushToHead(cmd: string, mainBranch: string): string {
  const escaped = mainBranch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(\\bgit\\s+push\\s+origin\\s+)${escaped}(?=$|[\\s;&|])`, 'g');
  return cmd.replace(re, `$1HEAD:${mainBranch}`);
}

export function resolveIsolatedDeployCommand(
  repoRoot: string,
  cmd: string,
  source: 'policy' | 'package_sync' | 'package_deploy' | 'git_push' | 'none',
  mainBranch: string,
): string {
  if (!cmd) return '';
  if (source === 'git_push') return `git push origin HEAD:${mainBranch}`;
  if (source === 'package_sync') {
    const pkgPath = path.join(repoRoot, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> };
        const rawSync = typeof pkg.scripts?.sync === 'string' ? pkg.scripts.sync.trim() : '';
        if (rawSync) {
          const rewritten = rewritePushToHead(rawSync, mainBranch);
          if (rewritten !== rawSync) return rewritten;
        }
      } catch {}
    }
  }
  return rewritePushToHead(cmd, mainBranch);
}

async function hydrateIgnoredRuntimeLinks(
  repoRoot: string,
  tmpDir: string,
  execCmd: ExecCmdFn,
  logger?: DaemonLogger,
): Promise<void> {
  await bootstrapWorktreeDependencies(repoRoot, tmpDir, execCmd, logger);
}

export async function detectOriginMainBranch(repoRoot: string, currentBranch: string, execCmd: ExecCmdFn): Promise<string> {
  if (currentBranch === 'main' || currentBranch === 'master') return currentBranch;
  const sym = await execCmd('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  const detected = sym.exitCode === 0 ? sym.stdout.trim().replace(/^origin\//, '') : '';
  if (detected === 'main' || detected === 'master') return detected;
  const checkMain = await execCmd('git', ['rev-parse', '--verify', 'refs/remotes/origin/main'], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (checkMain.exitCode === 0) return 'main';
  const checkMaster = await execCmd('git', ['rev-parse', '--verify', 'refs/remotes/origin/master'], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  return checkMaster.exitCode === 0 ? 'master' : 'main';
}

export interface IsolatedShipAttemptResult {
  readonly ok: boolean;
  readonly code: 'shipped' | 'no_commits' | 'merge_conflict' | 'deploy_failed';
  readonly merged: boolean;
  readonly deployed: boolean;
  readonly deployCommand: string;
  readonly outputTail: string | null;
  readonly message: string;
  readonly conflictFiles?: readonly string[];
  readonly conflictSource?: 'branch_merge' | 'origin_sync';
  readonly conflictTargetRef?: string;
}

export async function runIsolatedWorktreeShip(opts: {
  readonly homeDir: string;
  readonly repoRoot: string;
  readonly workOrderId: string;
  readonly title: string;
  readonly branchName: string;
  readonly branchSha: string | null;
  readonly mainBranch: string;
  readonly deployCmd: string;
  readonly allowNoMerge?: boolean;
  readonly isNonFastForward: (tail: string | null) => boolean;
  readonly summarizeDeployFailure: (cmd: string, exitCode: number, tail: string) => string;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
  readonly deployRecoveryTiming?: DeployRecoveryTimingOptions;
}): Promise<IsolatedShipAttemptResult> {
  const { homeDir, repoRoot, workOrderId, title, branchName, branchSha, mainBranch, deployCmd, execCmd, logger } = opts;
  const safeId = workOrderId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  const tmpDir = path.join(path.resolve(homeDir), '.local', 'state', 'shipbox', 'ship-tmp', `${safeId}-${Date.now()}`);
  const originRef = `origin/${mainBranch}`;

  const fetch0 = await execCmd('git', ['fetch', '--no-tags', 'origin', mainBranch], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: 'git fetch failed' }));
  if (fetch0.exitCode !== 0) {
    return {
      ok: false, code: 'merge_conflict', merged: false, deployed: false, deployCommand: deployCmd,
      outputTail: (fetch0.stderr.trim() || fetch0.stdout.trim()).slice(0, 600) || null,
      message: `拉取 ${originRef} 失败，无法创建隔离发布 worktree。`,
      conflictSource: 'origin_sync',
    };
  }

  mkdirSync(path.dirname(tmpDir), { recursive: true, mode: 0o700 });
  const addRes = await execCmd('git', ['worktree', 'add', '--detach', tmpDir, originRef], { cwd: repoRoot })
    .catch(err => ({ exitCode: 1, stdout: '', stderr: String(err) }));
  if (addRes.exitCode !== 0) {
    return {
      ok: false, code: 'deploy_failed', merged: false, deployed: false, deployCommand: deployCmd,
      outputTail: (addRes.stderr.trim() || addRes.stdout.trim()).slice(0, 600) || null,
      message: `创建临时发布 worktree 失败（主目录保持未动）。`,
    };
  }

  try {
    await hydrateIgnoredRuntimeLinks(repoRoot, tmpDir, execCmd, logger);
    logger?.info('Shipping WorkOrder via isolated temporary worktree (main tree untouched)', {
      workOrderId, repoRoot, tmpDir, mainBranch,
    });

    let pushedEarlier = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        const reFetch = await execCmd('git', ['fetch', '--no-tags', 'origin', mainBranch], { cwd: tmpDir })
          .catch(() => ({ exitCode: 1, stdout: '', stderr: 'git fetch failed' }));
        if (reFetch.exitCode !== 0) {
          return {
            ok: false, code: 'merge_conflict', merged: false, deployed: false, deployCommand: deployCmd,
            outputTail: (reFetch.stderr.trim() || reFetch.stdout.trim()).slice(0, 600) || null,
            message: `重试拉取 ${originRef} 失败（主目录未受影响）。`,
            conflictSource: 'origin_sync',
          };
        }
        await execCmd('git', ['reset', '--hard', originRef], { cwd: tmpDir });
      }

      const revList = await execCmd('git', ['rev-list', '--count', `HEAD..${branchName}`], { cwd: tmpDir })
        .catch(() => ({ exitCode: 1, stdout: '0', stderr: '' }));
      const aheadCount = Number.parseInt(revList.stdout.trim(), 10) || 0;
      const alreadyMerged = aheadCount === 0 && await isWorkOrderMergedIntoMain(tmpDir, workOrderId, branchSha, execCmd, 'HEAD');
      if (!opts.allowNoMerge && aheadCount === 0 && !alreadyMerged) {
        return {
          ok: false, code: 'no_commits', merged: false, deployed: false, deployCommand: deployCmd,
          outputTail: null, message: `分支 ${branchName} 的提交已包含在 ${originRef} 中，无需重复合入。`,
        };
      }

      let merged = false;
      let postMergeHead: string | null = null;
      if (aheadCount > 0) {
        const mergeMsg = `merge(shipbox): ${title.replace(/\s+/g, ' ').trim().slice(0, 68)} (${workOrderId})`;
        const mergeRes = await execCmd('git', ['merge', '--no-ff', branchName, '-m', mergeMsg], { cwd: tmpDir });
        if (mergeRes.exitCode !== 0) {
          const { detail, conflictFiles } = await abortMergeWithConflicts(tmpDir, mergeRes.stderr.trim() || mergeRes.stdout.trim(), execCmd, true);
          const filesHint = conflictFiles.length > 0
            ? `（${conflictFiles.slice(0, 3).join(', ')}${conflictFiles.length > 3 ? ` 等 ${conflictFiles.length} 个文件` : ''}）`
            : '';
          return {
            ok: false, code: 'merge_conflict', merged: false, deployed: false, deployCommand: deployCmd,
            outputTail: detail.slice(0, 600) || null,
            message: `隔离合入 ${originRef} 存在文件冲突${filesHint}，已清理临时 worktree（主目录未受影响）。`,
            conflictFiles, conflictSource: 'branch_merge', conflictTargetRef: originRef,
          };
        }
        merged = true;
        postMergeHead = await readGitHead(tmpDir, execCmd);
      }

      const deployRes = await runDeployWithRecovery({
        workOrderId,
        cmd: deployCmd,
        cwd: tmpDir,
        isolated: true,
        execCmd,
        logger,
        recoveryTiming: opts.deployRecoveryTiming,
      });
      const { outputTail } = deployRes;
      if (deployRes.exitCode === 0) {
        await execCmd('git', ['fetch', '--no-tags', 'origin', mainBranch], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
        return {
          ok: true, code: 'shipped', merged: merged || pushedEarlier, deployed: true, deployCommand: deployCmd, outputTail,
          message: `已通过隔离 worktree 合入并推送 ${originRef} 完成部署（主目录未受影响）`,
        };
      }

      const alreadyPushed = (merged && postMergeHead
        ? await isCommitOnOrigin(tmpDir, mainBranch, postMergeHead, execCmd)
        : false) || pushedEarlier;
      if (alreadyPushed) pushedEarlier = true;
      if (attempt === 0 && opts.isNonFastForward(outputTail)) {
        logger?.info('Retrying isolated worktree ship after concurrent remote update', {
          workOrderId, mainBranch, alreadyPushed,
        });
        continue;
      }
      const baseErr = opts.summarizeDeployFailure(deployCmd, deployRes.exitCode, outputTail ?? '');
      const suffix = alreadyPushed && postMergeHead
        ? `（隔离合并提交 ${postMergeHead.slice(0, 7)} 已推送至 ${originRef}，主目录未动；修复后可直接重试部署）`
        : '（已在隔离临时 worktree 中执行并清理，主目录未受影响）';
      return {
        ok: false, code: 'deploy_failed', merged: alreadyPushed, deployed: false, deployCommand: deployCmd,
        outputTail, message: `${baseErr}${suffix}`,
        conflictTargetRef: originRef,
      };
    }

    return {
      ok: false, code: 'deploy_failed', merged: false, deployed: false, deployCommand: deployCmd,
      outputTail: null, message: '隔离 worktree 发布重试次数耗尽（主目录未受影响）',
      conflictTargetRef: originRef,
    };
  } finally {
    await execCmd('git', ['worktree', 'remove', '--force', tmpDir], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (existsSync(tmpDir)) {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
    await execCmd('git', ['worktree', 'prune'], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  }
}

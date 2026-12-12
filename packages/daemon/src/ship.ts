import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { readDeliveryGit } from './delivery-git';
import { resolveHomeDir } from './env';
import { detectPackageManager, formatRunScriptCommand } from './package-manager';
import type { InboxAdminClient } from './plugin-acp-triage';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import {
  acquireCrossProcessRepoShipLock, detectOriginMainBranch, resolveIsolatedDeployCommand, runIsolatedWorktreeShip,
} from './ship-isolated';
import {
  convergeMergedPendingWorkOrders, detectDeployLockContention, runDeployWithRecovery,
  type DeployRecoveryTimingOptions,
} from './ship-recovery';
import type { DaemonLogger, DaemonStoreApi, WorkOrderRecord, WorkOrderStatus } from './types';
import { closeWorkOrderAndSyncCloud, isTerminalWorkOrderStatus } from './work-order-state';
import {
  abortMergeWithConflicts, cleanupWorktreeIfSafe, isCommitOnOrigin, isWorkOrderMergedIntoMain,
  readGitHead, rollbackMainIfAt, sanitizeWorktreeBranch, syncMainWithOrigin, type OriginSyncResult,
} from './worktree';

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
  | 'deploy_failed';

export interface ResolvedShipCommand {
  readonly cmd: string;
  readonly source: 'policy' | 'package_sync' | 'package_deploy' | 'git_push' | 'none';
}

export interface ShipWorkOrderOptions {
  readonly workOrder: WorkOrderRecord;
  readonly repoRoot: string;
  readonly store: DaemonStoreApi;
  readonly homeDir?: string;
  readonly shipCommand?: string | null;
  readonly commitDirty?: boolean;
  readonly dryRun?: boolean;
  readonly waitForLock?: boolean;
  readonly allowNoMerge?: boolean;
  readonly fromWorkerHandoff?: boolean;
  readonly replyPrimaryThread?: boolean;
  readonly resolutionNote?: string;
  readonly inbox?: InboxAdminClient | null;
  readonly execCmd?: ExecCmdFn;
  readonly logger?: DaemonLogger;
  readonly deployRecoveryTiming?: DeployRecoveryTimingOptions;
}

export interface ShipWorkOrderResult {
  readonly ok: boolean;
  readonly code: ShipWorkOrderCode;
  readonly message: string;
  readonly workOrder: WorkOrderRecord;
  readonly merged: boolean;
  readonly rolledBack?: boolean;
  readonly deployed: boolean;
  readonly deployCommand: string | null;
  readonly worktreeCleaned: boolean;
  readonly mainBranch: string | null;
  readonly outputTail: string | null;
  readonly conflictFiles?: readonly string[];
  readonly conflictSource?: 'branch_merge' | 'origin_sync';
  readonly conflictTargetRef?: string;
  readonly convergedWorkOrderIds?: readonly string[];
}

const DEFAULT_MAIN_BRANCHES = new Set(['main', 'master']);
const ACTIVE_SHIP_BLOCKED_STATUSES = new Set<WorkOrderStatus>(['in_progress', 'queued', 'verifying']);
const isActiveBlockedForShip = (wo: WorkOrderRecord): boolean =>
  ACTIVE_SHIP_BLOCKED_STATUSES.has(wo.status) && !(wo.status === 'in_progress' && (wo.manualControl || wo.sessionRef?.startsWith('block:')));

const INTERNAL_SUMMARY_LINE_RE =
  /^(?:git\s+(?:status|diff)|main\s+HEAD:|workerCostCny:|\[已合入|\[自动部署|\[worktree|\[待人工|[-*#>\s]*(?:bun\s+(?:run|test)|tsc|npm|pnpm|yarn|next\s+build|cargo|pytest|go\s+test|git\s)|##\s)/i;

export function extractUserFacingResolutionNote(
  rawText: string | null | undefined,
  fallbackTitle: string,
  deployed: boolean,
): string {
  const prefix = deployed ? '已上线：' : '已修复：';
  const cleanFallback = `${prefix}${fallbackTitle.trim() || '问题已修复并更新'}`;
  const raw = rawText?.trim() ?? '';
  if (!raw) return cleanFallback;

  const explicit = raw.match(/(?:^|\n)\s*USER_SUMMARY\s*[:：]\s*(.+)/i);
  if (explicit && explicit[1]?.trim()) {
    const body = explicit[1].trim().replace(/`/g, '').slice(0, 400);
    if (/^(?:已上线|已修复|已优化|已调整|非常抱歉|实在抱歉|抱歉)/.test(body)) return body;
    return /[\u4e00-\u9fff]/.test(body) ? `${prefix}${body}` : body;
  }

  const baseCleaned = raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !INTERNAL_SUMMARY_LINE_RE.test(l) && !/^[a-f0-9]{7,40}\s/.test(l))
    .filter(l => !/\b(?:worktree|shipbox\/wo_|bun run|pnpm run|npm run|next build|tsc --noEmit|typecheck)\b/i.test(l));

  const cjkLines = baseCleaned.filter(l => /[\u4e00-\u9fff]/.test(l));
  const chosenLines = cjkLines.length > 0
    ? cjkLines
    : baseCleaned.filter(l => /[a-zA-Z]{3,}/.test(l) && !/^[{[\]}]$/.test(l));

  const candidate = chosenLines
    .slice(-3)
    .join(' ')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!candidate || candidate.length < 6) {
    return cleanFallback;
  }
  const clipped = candidate.length > 240 ? `${candidate.slice(0, 239)}…` : candidate;
  if (/^(?:已上线|已修复|已优化|已调整)/.test(clipped)) return clipped;
  return /[\u4e00-\u9fff]/.test(clipped) ? `${prefix}${clipped}` : clipped;
}

async function hasOriginRemote(repoRoot: string, execCmd: ExecCmdFn): Promise<boolean> {
  const res = await execCmd('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  return res.exitCode === 0 && Boolean(res.stdout.trim());
}

export async function resolveShipCommand(
  repoRoot: string,
  configured: string | null | undefined,
  mainBranch: string,
  execCmd: ExecCmdFn = defaultExecCmd,
): Promise<ResolvedShipCommand> {
  if (configured?.trim()) return { cmd: configured.trim(), source: 'policy' };
  const pkgPath = path.join(repoRoot, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> };
      const scripts = parsed?.scripts;
      if (scripts && typeof scripts.sync === 'string' && scripts.sync.trim()) {
        return { cmd: formatRunScriptCommand(detectPackageManager(repoRoot), 'sync'), source: 'package_sync' };
      }
      if (scripts && typeof scripts.deploy === 'string' && scripts.deploy.trim()) {
        return { cmd: formatRunScriptCommand(detectPackageManager(repoRoot), 'deploy'), source: 'package_deploy' };
      }
    } catch {}
  }
  if (await hasOriginRemote(repoRoot, execCmd)) {
    return { cmd: `git push origin ${mainBranch}`, source: 'git_push' };
  }
  return { cmd: '', source: 'none' };
}

const isNonFastForwardOutput = (outputTail: string | null): boolean => {
  if (!outputTail) return false;
  const lower = outputTail.toLowerCase();
  return lower.includes('non-fast-forward')
    || lower.includes('fetch first')
    || lower.includes('does not contain origin/')
    || lower.includes('refusing to overwrite newer remote commits');
};

export function summarizeDeployFailure(cmd: string, exitCode: number, outputTail: string): string {
  const lower = outputTail.toLowerCase();
  const lockContention = detectDeployLockContention(outputTail);
  if (lockContention) {
    const pidNote = lockContention.holderPid ? `（PID ${lockContention.holderPid}）` : '';
    return `并发部署锁占用${pidNote}（等待重试仍未释放，请待另一次部署结束后重试）`;
  }
  if (lower.includes('working tree is dirty') || lower.includes('uncommitted changes')) {
    return '部署门禁拦截（工作区存在并发未提交改动，请待并行会话提交后再重试部署）';
  }
  const hasCostOverlap =
    lower.includes('overlapping release note cost') || lower.includes('cost overlaps:')
    || lower.includes('shipbox release audit') || lower.includes('claimed by both');
  const hasMissingNote =
    lower.includes('without a release note') || lower.includes('without adding or updating a release note')
    || lower.includes('shipbox release write') || lower.includes('missing release note')
    || lower.includes('uncovered commits:');
  if (hasCostOverlap && hasMissingNote) {
    return '部署门禁拦截（缺少发布说明且存在成本窗口重叠，请补齐发布说明并运行 shipbox release audit 去重后重试）';
  }
  if (hasCostOverlap) {
    return '部署门禁拦截（发布说明成本窗口重叠，请运行 shipbox release audit 去重 claimedSessions 后重试部署）';
  }
  if (hasMissingNote) {
    return '部署门禁拦截（缺少发布说明，请先运行 shipbox release write 或点「在 Rex 接管」由 Agent 补齐并上线）';
  }
  if (isNonFastForwardOutput(outputTail) || lower.includes('rejected')) {
    return '推送被远端拒绝（远端主分支已有新提交，请先拉取合并后再部署）';
  }
  return `部署命令 \`${cmd}\` 执行失败 (exit ${exitCode})`;
}

export async function shipWorkOrder(opts: ShipWorkOrderOptions): Promise<ShipWorkOrderResult> {
  const { repoRoot, store, logger } = opts;
  const wo = store.getWorkOrder(opts.workOrder.id) ?? opts.workOrder;
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const execCmd = opts.execCmd ?? defaultExecCmd;
  const repoKey = path.resolve(repoRoot);
  const fail = (
    code: ShipWorkOrderCode,
    message: string,
    extra: Partial<Pick<ShipWorkOrderResult, 'merged' | 'rolledBack' | 'deployCommand' | 'mainBranch' | 'outputTail' | 'workOrder' | 'conflictFiles' | 'conflictSource' | 'conflictTargetRef'>> = {},
  ): ShipWorkOrderResult => ({
    ok: false, code, message, workOrder: extra.workOrder ?? wo,
    merged: extra.merged ?? false,
    ...(extra.rolledBack !== undefined ? { rolledBack: extra.rolledBack } : {}),
    deployed: false,
    deployCommand: extra.deployCommand ?? null, worktreeCleaned: false,
    mainBranch: extra.mainBranch ?? null, outputTail: extra.outputTail ?? null,
    ...(extra.conflictFiles !== undefined ? { conflictFiles: extra.conflictFiles } : {}),
    ...(extra.conflictSource !== undefined ? { conflictSource: extra.conflictSource } : {}),
    ...(extra.conflictTargetRef !== undefined ? { conflictTargetRef: extra.conflictTargetRef } : {}),
  });

  if (isTerminalWorkOrderStatus(wo.status)) {
    return fail('work_order_closed', `工单 ${wo.id} 已处于终态 ${wo.status}，无需重复合入部署。`);
  }
  if (!opts.fromWorkerHandoff && isActiveBlockedForShip(wo)) {
    return fail('work_order_active', `工单 ${wo.id} 当前处于 ${wo.status} 状态，已禁止外部合入部署以防干扰正在运行的 Worker。`);
  }

  const releaseLock = await acquireCrossProcessRepoShipLock(repoKey, homeDir, Boolean(opts.waitForLock));
  if (!releaseLock) {
    return fail('already_shipping', `仓库 ${path.basename(repoKey)} 正在执行另一次合入部署，请稍候。`);
  }

  try {
    const latestWo = store.getWorkOrder(wo.id) ?? wo;
    if (isTerminalWorkOrderStatus(latestWo.status)) {
      return fail('work_order_closed', `工单 ${wo.id} 已处于终态 ${latestWo.status}，无需重复合入部署。`, {
        workOrder: latestWo,
      });
    }
    if (!opts.fromWorkerHandoff && isActiveBlockedForShip(latestWo)) {
      return fail('work_order_active', `工单 ${wo.id} 当前处于 ${latestWo.status} 状态，已禁止外部合入部署以防干扰正在运行的 Worker。`, {
        workOrder: latestWo,
      });
    }

    const branchRes = await execCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (branchRes.exitCode !== 0 || !branchRes.stdout.trim()) {
      return fail('not_git_repo', `目录不是有效的 Git 仓库：${repoRoot}`);
    }
    const currentBranch = branchRes.stdout.trim();
    const isMainBranch = DEFAULT_MAIN_BRANCHES.has(currentBranch);
    const repoStatus = await execCmd('git', ['status', '--porcelain'], { cwd: repoRoot })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    const repoDirty = repoStatus.exitCode !== 0 || repoStatus.stdout.trim().length > 0;
    const hasOrigin = await hasOriginRemote(repoRoot, execCmd);
    const mainBranch = isMainBranch ? currentBranch : await detectOriginMainBranch(repoRoot, currentBranch, execCmd);
    const shipCmd = await resolveShipCommand(repoRoot, opts.shipCommand, mainBranch, execCmd);
    const useIsolatedWorktree = (repoDirty || !isMainBranch) && hasOrigin && Boolean(shipCmd.cmd);

    if (!isMainBranch && !useIsolatedWorktree) {
      return fail('wrong_branch', `主目录当前不在 main/master 分支（当前为 ${currentBranch}），已拦截合并部署。`, { mainBranch: currentBranch });
    }
    if (repoDirty && !useIsolatedWorktree) {
      return fail('repo_dirty', '主目录存在未提交改动（可能有其他 Agent 正在工作），已拦截合并部署以防覆盖。', {
        mainBranch, outputTail: repoStatus.stdout.trim().slice(0, 600) || null,
      });
    }

    const branchName = sanitizeWorktreeBranch(wo.id);
    let pendingDryRunDirtyCommit = false;
    if (latestWo.worktreePath && existsSync(latestWo.worktreePath)) {
      const wtStatus = await execCmd('git', ['status', '--porcelain'], { cwd: latestWo.worktreePath })
        .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
      if (wtStatus.exitCode === 0 && wtStatus.stdout.trim().length > 0) {
        if (!opts.commitDirty) {
          return fail('worktree_dirty', 'worktree 存在未提交改动，请点「在 Rex 接管」确认并提交后再合入部署。', {
            mainBranch, outputTail: wtStatus.stdout.trim().slice(0, 600),
          });
        }
        if (opts.dryRun) {
          pendingDryRunDirtyCommit = true;
        } else {
          const addRes = await execCmd('git', ['add', '-A'], { cwd: latestWo.worktreePath });
          if (addRes.exitCode !== 0) {
            return fail('worktree_dirty', `提交 worktree 改动失败：${addRes.stderr.trim() || addRes.stdout.trim()}`, { mainBranch });
          }
          const commitRes = await execCmd('git', ['commit', '-m', `chore(shipbox): commit worktree edits for ${wo.id}`], { cwd: latestWo.worktreePath });
          if (commitRes.exitCode !== 0) {
            return fail('worktree_dirty', `提交 worktree 改动失败：${commitRes.stderr.trim() || commitRes.stdout.trim()}`, { mainBranch });
          }
        }
      }
    }

    const branchVerify = await execCmd('git', ['rev-parse', '--verify', branchName], { cwd: repoRoot })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    const branchExists = branchVerify.exitCode === 0;
    const branchSha = branchExists ? (branchVerify.stdout.trim() || null) : null;
    const baseCompareRef = useIsolatedWorktree ? `origin/${mainBranch}` : mainBranch;
    if (useIsolatedWorktree) {
      await execCmd('git', ['fetch', '--no-tags', 'origin', mainBranch], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    }
    let aheadCount = 0;
    if (branchExists) {
      const revList = await execCmd('git', ['rev-list', '--count', `${baseCompareRef}..${branchName}`], { cwd: repoRoot })
        .catch(() => ({ exitCode: 1, stdout: '0', stderr: '' }));
      aheadCount = Number.parseInt(revList.stdout.trim(), 10) || 0;
    }

    const alreadyMerged = aheadCount === 0 && !pendingDryRunDirtyCommit && Boolean(shipCmd.cmd)
      && await isWorkOrderMergedIntoMain(repoRoot, wo.id, branchSha, execCmd, baseCompareRef);

    if (!opts.allowNoMerge && !pendingDryRunDirtyCommit && !alreadyMerged && (!branchExists || aheadCount === 0)) {
      return fail(
        'no_commits',
        branchExists
          ? `分支 ${branchName} 没有领先 ${mainBranch} 的待合入提交，已阻止空发布。`
          : `未找到工单分支 ${branchName}，已阻止空发布。`,
        { mainBranch },
      );
    }

    if (aheadCount === 0 && !pendingDryRunDirtyCommit && !shipCmd.cmd) {
      return fail('nothing_to_ship', `分支 ${branchName} 没有领先 ${mainBranch} 的待合入提交，且未检测到可用部署脚本。`, { mainBranch });
    }

    let usedIsolatedWorktree = useIsolatedWorktree;
    let effectiveBaseRef = baseCompareRef;
    let effectiveDeployCmd = useIsolatedWorktree
      ? resolveIsolatedDeployCommand(repoRoot, shipCmd.cmd, shipCmd.source, mainBranch)
      : shipCmd.cmd;

    if (opts.dryRun) {
      const modeHint = usedIsolatedWorktree ? '（隔离 worktree，主目录未动）' : '';
      const mergeLabel = aheadCount > 0
        ? `将合入 ${branchName} (${aheadCount} 提交) 到 ${effectiveBaseRef}${modeHint}`
        : (pendingDryRunDirtyCommit ? `将提交并合入 ${branchName} 到 ${effectiveBaseRef}${modeHint}` : `${effectiveBaseRef} 无需合并${modeHint}`);
      return {
        ok: true, code: 'dry_run',
        message: `预检通过：${mergeLabel}${effectiveDeployCmd ? `，并执行 \`${effectiveDeployCmd}\`` : ''}`,
        workOrder: latestWo, merged: false, deployed: false,
        deployCommand: effectiveDeployCmd || null, worktreeCleaned: false, mainBranch, outputTail: null,
      };
    }

    let merged = false;
    let deployed = false;
    let outputTail: string | null = null;
    const executeIsolatedShip = async (): Promise<ShipWorkOrderResult | null> => {
      usedIsolatedWorktree = true;
      effectiveBaseRef = `origin/${mainBranch}`;
      effectiveDeployCmd = resolveIsolatedDeployCommand(repoRoot, shipCmd.cmd, shipCmd.source, mainBranch);
      const iso = await runIsolatedWorktreeShip({
        homeDir, repoRoot, workOrderId: wo.id, title: latestWo.title,
        branchName, branchSha, mainBranch, deployCmd: effectiveDeployCmd,
        allowNoMerge: opts.allowNoMerge, isNonFastForward: isNonFastForwardOutput,
        summarizeDeployFailure, execCmd, logger,
        deployRecoveryTiming: opts.deployRecoveryTiming,
      });
      if (!iso.ok) {
        if (iso.code === 'deploy_failed') {
          const curWo = store.getWorkOrder(wo.id) ?? latestWo;
          const failedWo = isTerminalWorkOrderStatus(curWo.status)
            ? curWo
            : store.upsertWorkOrder({
              id: curWo.id, appId: curWo.appId, title: curWo.title, status: curWo.status, track: curWo.track,
              workerError: `${iso.message}${iso.outputTail ? `\n${iso.outputTail.slice(-300)}` : ''}`.slice(0, 1000),
            });
          return fail('deploy_failed', iso.message, {
            workOrder: failedWo, merged: merged || iso.merged, rolledBack: false,
            deployCommand: iso.deployCommand, mainBranch, outputTail: iso.outputTail,
            ...(iso.conflictTargetRef ? { conflictTargetRef: iso.conflictTargetRef } : {}),
          });
        }
        return fail(iso.code, iso.message, {
          mainBranch, outputTail: iso.outputTail, deployCommand: iso.deployCommand,
          ...(iso.conflictFiles ? { conflictFiles: iso.conflictFiles } : {}),
          ...(iso.conflictSource ? { conflictSource: iso.conflictSource } : {}),
          ...(iso.conflictTargetRef ? { conflictTargetRef: iso.conflictTargetRef } : {}),
        });
      }
      merged = merged || iso.merged;
      deployed = iso.deployed;
      outputTail = iso.outputTail;
      return null;
    };

    if (usedIsolatedWorktree) {
      const isoFailure = await executeIsolatedShip();
      if (isoFailure) return isoFailure;
    } else {
    let pendingSync: OriginSyncResult | null = hasOrigin
      ? await syncMainWithOrigin(repoRoot, mainBranch, execCmd, logger)
      : { ok: true, method: 'none', beforeHead: null, afterHead: null, remoteBehind: 0, remoteSha: null };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const syncRes: OriginSyncResult = pendingSync ?? await syncMainWithOrigin(repoRoot, mainBranch, execCmd, logger);
      pendingSync = null;
      if (!syncRes.ok) {
        if (hasOrigin && Boolean(shipCmd.cmd)) {
          logger?.info('Local main conflicts with origin; falling back to isolated worktree ship (main tree untouched)', {
            workOrderId: wo.id, mainBranch,
          });
          const isoFailure = await executeIsolatedShip();
          if (isoFailure) return isoFailure;
          break;
        }
        return fail('merge_conflict', `拉取合并 origin/${mainBranch} 存在冲突或失败，已自动中止合并，请点「在 Rex 接管」处理。`, {
          mainBranch, outputTail: syncRes.detail.slice(0, 600) || null, conflictSource: 'origin_sync',
        });
      }
      if (branchExists && syncRes.method !== 'none') {
        const revList = await execCmd('git', ['rev-list', '--count', `${mainBranch}..${branchName}`], { cwd: repoRoot })
          .catch(() => ({ exitCode: 1, stdout: '0', stderr: '' }));
        aheadCount = Number.parseInt(revList.stdout.trim(), 10) || 0;
        const mergedAfterSync = aheadCount === 0 && Boolean(shipCmd.cmd)
          && await isWorkOrderMergedIntoMain(repoRoot, wo.id, branchSha, execCmd);
        if (!opts.allowNoMerge && aheadCount === 0 && !mergedAfterSync) {
          if (syncRes.method === 'merge') {
            await rollbackMainIfAt(repoRoot, syncRes.beforeHead, syncRes.afterHead, execCmd, logger, wo.id);
          }
          return fail('no_commits', `分支 ${branchName} 的提交已包含在 origin/${mainBranch} 中，无需重复合入。`, { mainBranch });
        }
      }

      merged = false;
      const preMergeHead = syncRes.method === 'merge' ? syncRes.beforeHead : (syncRes.afterHead ?? await readGitHead(repoRoot, execCmd));
      let postMergeHead: string | null = null;
      if (aheadCount > 0) {
        const mergeMsg = `merge(shipbox): ${latestWo.title.replace(/\s+/g, ' ').trim().slice(0, 68)} (${wo.id})`;
        const mergeRes = await execCmd('git', ['merge', '--no-ff', branchName, '-m', mergeMsg], { cwd: repoRoot });
        if (mergeRes.exitCode !== 0) {
          const { detail, conflictFiles } = await abortMergeWithConflicts(repoRoot, mergeRes.stderr.trim() || mergeRes.stdout.trim(), execCmd, true);
          if (syncRes.method === 'merge') {
            await rollbackMainIfAt(repoRoot, syncRes.beforeHead, syncRes.afterHead, execCmd, logger, wo.id);
          }
          const filesHint = conflictFiles.length > 0
            ? `（${conflictFiles.slice(0, 3).join(', ')}${conflictFiles.length > 3 ? ` 等 ${conflictFiles.length} 个文件` : ''}）`
            : '';
          return fail('merge_conflict', `合入 ${mainBranch} 存在文件冲突${filesHint}，已自动中止合并，请点「在 Rex 接管」处理冲突。`, {
            mainBranch, outputTail: detail.slice(0, 600) || null, conflictFiles, conflictSource: 'branch_merge', conflictTargetRef: mainBranch,
          });
        }
        merged = true;
        postMergeHead = await readGitHead(repoRoot, execCmd);
      }

      if (!shipCmd.cmd) break;
      const deployRes = await runDeployWithRecovery({
        workOrderId: wo.id,
        cmd: shipCmd.cmd,
        cwd: repoRoot,
        execCmd,
        logger,
        recoveryTiming: opts.deployRecoveryTiming,
      });
      outputTail = deployRes.outputTail;
      if (deployRes.exitCode === 0) {
        deployed = true;
        break;
      }

      const postDeployStatus = await execCmd('git', ['status', '--porcelain'], { cwd: repoRoot })
        .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
      const dirtiedDuringDeploy = postDeployStatus.exitCode === 0 && postDeployStatus.stdout.trim().length > 0;

      const baseErrMessage = dirtiedDuringDeploy
        ? '部署门禁拦截（部署期间主目录出现并发未提交改动，已跳过回滚以防覆盖）'
        : summarizeDeployFailure(shipCmd.cmd, deployRes.exitCode, outputTail ?? '');
      const expectedHead = merged ? postMergeHead : syncRes.afterHead;
      const alreadyPushed = hasOrigin && (merged || syncRes.method === 'merge')
        ? await isCommitOnOrigin(repoRoot, mainBranch, expectedHead, execCmd)
        : false;
      const shouldRollback = (merged || syncRes.method === 'merge') && !alreadyPushed && !dirtiedDuringDeploy;
      const rolledBack = shouldRollback
        ? await rollbackMainIfAt(repoRoot, preMergeHead, expectedHead, execCmd, logger, wo.id)
        : false;
      if (rolledBack) merged = false;

      if (dirtiedDuringDeploy && hasOrigin && Boolean(shipCmd.cmd)) {
        logger?.warn('Main working tree became dirty during deploy; retrying in isolated worktree (main tree untouched)', {
          workOrderId: wo.id, mainBranch, alreadyPushed,
        });
        const isoFailure = await executeIsolatedShip();
        if (isoFailure) return isoFailure;
        break;
      }

      if (attempt === 0 && hasOrigin && isNonFastForwardOutput(outputTail) && (rolledBack || !shouldRollback)) {
        const resync = await syncMainWithOrigin(repoRoot, mainBranch, execCmd, logger, syncRes.remoteSha);
        if (!resync.ok) {
          if (shipCmd.cmd) {
            logger?.info('Post-rejection origin sync conflicted with local main; falling back to isolated worktree ship', {
              workOrderId: wo.id, mainBranch,
            });
            const isoFailure = await executeIsolatedShip();
            if (isoFailure) return isoFailure;
            break;
          }
          return fail('merge_conflict', `推送冲突后拉取合并 origin/${mainBranch} 存在冲突，已自动中止合并，请点「在 Rex 接管」处理。`, {
            mainBranch, outputTail: resync.detail.slice(0, 600) || null, conflictSource: 'origin_sync',
          });
        }
        if (resync.remoteBehind > 0) {
          logger?.info('Retrying ship after concurrent remote branch update', {
            workOrderId: wo.id, mainBranch, remoteBehind: resync.remoteBehind, method: resync.method,
          });
          pendingSync = resync;
          continue;
        }
      }

      const errMessage = rolledBack
        ? `${baseErrMessage}（已自动回滚 ${mainBranch} 至 ${preMergeHead!.slice(0, 7)}，worktree 分支已保留可重试）`
        : alreadyPushed && expectedHead
          ? `${baseErrMessage}（合并提交 ${expectedHead.slice(0, 7)} 已推送至 origin/${mainBranch}，未回滚本地 ${mainBranch}；修复后可直接重试部署）`
          : baseErrMessage;
      logger?.error('WorkOrder deploy failed', {
        workOrderId: wo.id, cmd: shipCmd.cmd, exitCode: deployRes.exitCode, rolledBack, preMergeHead,
      });
      const curWo = store.getWorkOrder(wo.id) ?? latestWo;
      const failedWo = isTerminalWorkOrderStatus(curWo.status)
        ? curWo
        : store.upsertWorkOrder({
          id: curWo.id, appId: curWo.appId, title: curWo.title, status: curWo.status, track: curWo.track,
          workerError: `${errMessage}${outputTail ? `\n${outputTail.slice(-300)}` : ''}`.slice(0, 1000),
        });
      return fail('deploy_failed', errMessage, {
        workOrder: failedWo, merged, rolledBack, deployCommand: shipCmd.cmd, mainBranch, outputTail,
        conflictTargetRef: alreadyPushed && hasOrigin ? `origin/${mainBranch}` : mainBranch,
      });
    }
    }

    const deliveryGit = await readDeliveryGit(repoRoot, effectiveBaseRef, wo.id, branchSha, execCmd);
    const freshWo = store.getWorkOrder(wo.id) ?? latestWo;
    let worktreeCleaned = false;
    if (freshWo.worktreePath) {
      const cleanRes = await cleanupWorktreeIfSafe({
        homeDir, repoRoot, worktreePath: freshWo.worktreePath, branchName, execCmd, logger,
      });
      worktreeCleaned = cleanRes.cleaned;
    } else if (merged) {
      await execCmd('git', ['branch', usedIsolatedWorktree ? '-D' : '-d', branchName], { cwd: repoRoot })
        .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    }

    const note = opts.resolutionNote?.trim()
      || extractUserFacingResolutionNote(freshWo.workerSummary, freshWo.title, deployed);
    const modeNote = usedIsolatedWorktree ? '（隔离 worktree，主目录未动）' : '';
    const badge = worktreeCleaned
      ? `[已合入主分支并部署上线${modeNote} · worktree 已清理]`
      : `[已合入主分支并部署上线${modeNote}]`;
    const nextSummary = freshWo.workerSummary?.trim() ? `${freshWo.workerSummary.trim()}\n\n${badge}` : badge;
    const { workOrder: updated } = await closeWorkOrderAndSyncCloud({
      store,
      workOrderId: freshWo.id,
      fallbackWorkOrder: freshWo,
      status: 'shipped',
      worktreePath: worktreeCleaned ? null : freshWo.worktreePath,
      workerSummary: nextSummary,
      deliveryGit,
      workerError: null,
      inbox: opts.inbox ?? null,
      updateStatusPayload: { status: 'resolved', resolutionNote: note },
      primaryReplyPayload: opts.replyPrimaryThread ? { body: note, status: 'resolved' } : null,
      flushNow: Boolean(opts.inbox),
      logger,
    });
    const convergedWorkOrderIds = deployed
      ? await convergeMergedPendingWorkOrders({
        shippedWorkOrderId: updated.id,
        appId: updated.appId,
        repoRoot,
        homeDir,
        deployedRef: effectiveBaseRef,
        useIsolatedWorktree: usedIsolatedWorktree,
        store,
        inbox: opts.inbox ?? null,
        execCmd,
        logger,
        extractResolutionNote: extractUserFacingResolutionNote,
      })
      : [];
    return {
      ok: true, code: 'shipped',
      message: `${merged ? `已合入 ${effectiveBaseRef}` : effectiveBaseRef}${modeNote}${deployed ? ` 并执行 \`${effectiveDeployCmd}\` 上线` : ''}${worktreeCleaned ? '，已自动清理 worktree' : ''}`,
      workOrder: updated, merged, deployed,
      deployCommand: effectiveDeployCmd || null, worktreeCleaned, mainBranch, outputTail,
      ...(convergedWorkOrderIds.length > 0 ? { convergedWorkOrderIds } : {}),
    };
  } finally {
    releaseLock();
  }
}

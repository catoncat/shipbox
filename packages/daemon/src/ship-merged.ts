import path from 'node:path';
import { enqueueCloudSync } from './cloud-outbox';
import { saveFailedOutput } from './delivery-checks';
import { observeDeployment, readDeploymentReceipt } from './deployment-receipt';
import { resolveHomeDir } from './env';
import { defaultExecCmd } from './exec';
import type { ShipWorkOrderOptions, ShipWorkOrderResult } from './ship';
import { extractUserFacingResolutionNote, resolveShipCommand, ShipFailure, summarizeDeployFailure } from './ship-command';
import { liveRevisionMatch } from './ship-execute';
import { acquireCrossProcessRepoShipLock } from './ship-isolated';
import { onMainline, type ShipPlan } from './ship-main';
import { runDeployWithRecovery } from './ship-recovery';
import type { DaemonStoreApi, WorkOrderRecord } from './types';
import { collectWorkOrderThreadIds } from './work-order-state';
import { ExecutionOwnershipError, transitionWorkOrder } from './work-order-transitions';
import { Git, sanitizeWorktreeBranch } from './worktree';

function mergedCommitSha(store: DaemonStoreApi, wo: WorkOrderRecord): string | null {
  const delivery = store.deliveries.list(wo.id).findLast(d => d.merged);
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

/** Manually deploy a work order that is already merged on mainline (`resolutionKind === 'merged_only'`). */
export async function shipMergedOnly(opts: ShipWorkOrderOptions): Promise<ShipWorkOrderResult> {
  const { repoRoot, store, workOrder: initial } = opts;
  const { id, appId } = initial;
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const repo = new Git(repoRoot, opts.execCmd ?? defaultExecCmd);
  const epoch = initial.executionEpoch;
  let releaseLock: (() => void) | null = null;
  let mainBranch: string | null = null;
  let deployCommand: string | null = null;

  const assertMergedOwner = (): WorkOrderRecord => {
    if (opts.isAborted?.()) throw new ExecutionOwnershipError(id, epoch);
    const current = store.getWorkOrder(id);
    if (!current || current.executionEpoch !== epoch || current.status !== 'shipped'
      || current.resolutionKind !== 'merged_only' || current.activeRunId || current.manualControl) {
      throw new ExecutionOwnershipError(id, epoch);
    }
    return current;
  };

  try {
    releaseLock = await acquireCrossProcessRepoShipLock(repoRoot, homeDir, Boolean(opts.waitForLock), assertMergedOwner);
    const wo = assertMergedOwner();
    if (!releaseLock) {
      throw new ShipFailure('already_shipping', `仓库 ${path.basename(repoRoot)} 正在执行另一次合入部署，请稍候。`);
    }
    const currentBranch = await repo.branch();
    if (!currentBranch) throw new ShipFailure('not_git_repo', `目录不是有效的 Git 仓库：${repo.cwd}`);
    const main = await repo.main(currentBranch);
    mainBranch = main;
    const origin = await repo.origin();
    const status = await repo.status();
    const isolated = currentBranch !== main || status !== ''
      || (!!origin && !await repo.contains('HEAD', `refs/remotes/origin/${main}`));
    if (isolated && !origin) {
      if (currentBranch !== main) throw new ShipFailure('wrong_branch', `主目录当前不在 main/master 分支（${currentBranch}）。`);
      throw new ShipFailure('repo_dirty', '主目录存在未提交改动，已拦截部署。', { outputTail: status?.slice(0, 600) });
    }
    const { cmd, deploys } = await resolveShipCommand(repoRoot, opts.shipCommand, main, Boolean(origin));
    deployCommand = cmd || null;
    if (!cmd || !deploys) {
      throw new ShipFailure('nothing_to_ship', '未配置部署命令，无法执行手动上线。请在流程设置或 package.json 中配置部署命令。');
    }
    const probe = opts.deploymentCheckCommand?.trim();
    if (probe && !path.isAbsolute(probe)) {
      throw new ShipFailure('deploy_failed', '上线核对入口需配置为本机可信可执行文件的绝对路径。');
    }
    if (opts.dryRun) {
      return {
        ok: true, code: 'dry_run', workOrder: assertMergedOwner(), merged: true, deployed: false,
        worktreeCleaned: false, deployCommand: cmd, mainBranch: main, outputTail: null,
        message: `预检通过：已合入 ${main}${isolated ? '（隔离 worktree，主目录未动）' : ''}，将执行 ${cmd}${probe ? '，再核对目标版本' : ''}`,
      };
    }

    const expectedSha = mergedCommitSha(store, wo);
    const plan: ShipPlan = {
      repo, main, origin, branch: sanitizeWorktreeBranch(id), sha: expectedSha ?? '',
      isolated, worker: null, changes: '', base: isolated ? `origin/${main}` : main,
    };

    const result = await onMainline(plan, homeDir, isolated, assertMergedOwner, async ({ git, start }) => {
      if (expectedSha && !await git.contains(expectedSha, start)) {
        throw new ShipFailure('deploy_failed', `未在 ${isolated ? `origin/${main}` : main} 上找到合入提交 ${expectedSha.slice(0, 7)}，已停止上线。`);
      }
      let outputFile: string | undefined;
      const { exitCode, outputTail } = await runDeployWithRecovery(git, git !== repo, opts.deployRecoveryTiming, assertMergedOwner, async () => {
        const res = await git.exec('sh', ['-lc', cmd], { cwd: git.cwd })
          .catch(error => ({ exitCode: 1, stdout: '', stderr: String(error) }));
        const saved = saveFailedOutput(homeDir, id, res);
        outputFile = saved.outputFile;
        return { exitCode: res.exitCode, outputTail: saved.output.slice(-1000) || null };
      });
      if (exitCode !== 0) {
        throw new ShipFailure('deploy_failed', summarizeDeployFailure(cmd, exitCode, outputTail ?? ''), { outputTail, outputFile });
      }
      if (probe) {
        const observedSha = await observeDeployment(repo.exec, probe, homeDir);
        const match = observedSha ? await liveRevisionMatch(repo, expectedSha ?? start, observedSha) : false;
        if (match !== 'exact' && match !== 'descendant') {
          const detail = !observedSha ? '目标版本不可读取' : `目标仍报告 ${observedSha.slice(0, 7)}`;
          throw new ShipFailure('deployment_unknown', `发布 ${(expectedSha ?? start).slice(0, 7)} 上线待核实：${detail}。`, { outputTail });
        }
      }
      return { head: start, isolated: git !== repo, outputTail };
    }, opts.logger);

    const upgradeOrder = async (target: WorkOrderRecord, primary: boolean): Promise<WorkOrderRecord> => {
      const note = (primary && opts.resolutionNote?.trim())
        || extractUserFacingResolutionNote(target.workerSummary, target.title, true);
      const badge = primary ? `[已手动部署上线：${cmd}]` : `[已随同仓手动上线（${id}）一并上线]`;
      const cleanedSummary = (target.workerSummary ?? '').replace(/\n*\[已合入主分支（未配置部署命令）\]\s*$/, '').trim();
      const updated = transitionWorkOrder(store, {
        id: target.id, appId: target.appId, title: target.title, track: target.track,
        status: 'shipped', resolutionKind: 'deployed',
        workerSummary: [cleanedSummary, badge].filter(Boolean).join('\n\n'),
        workerError: null,
      }, { expectedEpoch: target.executionEpoch, verifyClosure: true, resolutionNote: note });
      const threadIds = collectWorkOrderThreadIds(updated);
      if (!updated.parentId && threadIds.length) {
        await enqueueCloudSync({
          store, inbox: opts.inbox ?? null, workOrderId: updated.id, threadIds,
          action: 'update_status', flushNow: Boolean(opts.inbox), logger: opts.logger,
          payload: { status: 'resolved', resolutionNote: note, resolvedCommit: result.head.slice(0, 8) },
        });
      }
      return updated;
    };

    const updated = await upgradeOrder(assertMergedOwner(), true);
    const convergedWorkOrderIds: string[] = [];
    for (const sibling of store.listWorkOrders({ appId, status: 'shipped' })) {
      if (sibling.id === id || sibling.resolutionKind !== 'merged_only' || sibling.activeRunId || sibling.manualControl) continue;
      const siblingSha = mergedCommitSha(store, sibling);
      if (!siblingSha || !await repo.contains(siblingSha, result.head)) continue;
      try {
        const fresh = store.getWorkOrder(sibling.id);
        if (!fresh || fresh.executionEpoch !== sibling.executionEpoch || fresh.status !== 'shipped' || fresh.resolutionKind !== 'merged_only') continue;
        await upgradeOrder(fresh, false);
        convergedWorkOrderIds.push(sibling.id);
      } catch (error) {
        opts.logger?.warn('Could not upgrade sibling merged_only work order', { workOrderId: sibling.id, error: String(error) });
      }
    }
    return {
      ok: true, code: 'shipped', workOrder: updated, merged: true, deployed: true, deployCommand: cmd,
      mainBranch: main, worktreeCleaned: false, outputTail: result.outputTail,
      shippedHead: result.head, shippedIsolated: result.isolated,
      ...(convergedWorkOrderIds.length ? { convergedWorkOrderIds } : {}),
      message: `已执行 ${cmd} 部署上线`,
    };
  } catch (err) {
    const current = store.getWorkOrder(id) ?? initial;
    const ownershipLost = err instanceof ExecutionOwnershipError || opts.isAborted?.()
      || current.executionEpoch !== epoch || current.status !== 'shipped' || current.resolutionKind !== 'merged_only';
    const failure = ownershipLost
      ? new ShipFailure('work_order_closed', `工单 ${id} 状态已变化，已停止后续操作。`)
      : err instanceof ShipFailure ? err : new ShipFailure('deploy_failed', err instanceof Error ? err.message : String(err));
    return {
      ok: false, code: failure.code, message: failure.message, workOrder: current,
      merged: true, deployed: false, deployCommand, mainBranch, worktreeCleaned: false, outputTail: null,
      ...failure.details,
    };
  } finally {
    releaseLock?.();
  }
}

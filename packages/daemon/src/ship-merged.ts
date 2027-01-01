import path from 'node:path';
import { saveFailedOutput } from './delivery-checks';
import { deliveryScope, PREVIEW_ONLY } from './delivery-scope';
import { observeDeployment } from './deployment-receipt';
import { resolveHomeDir } from './env';
import { defaultExecCmd } from './exec';
import type { ShipWorkOrderOptions, ShipWorkOrderResult } from './ship';
import { resolveOrderShipCommand, runShipCommand, ShipFailure, summarizeDeployFailure } from './ship-command';
import { liveRevisionMatch } from './ship-execute';
import { acquireCrossProcessRepoShipLock } from './ship-isolated';
import { onMainline, type ShipPlan } from './ship-main';
import { mergedCommitSha, runDeployWithRecovery, upgradeMergedOnlyOrder, upgradeMergedOnlySiblings } from './ship-recovery';
import type { WorkOrderRecord } from './types';
import { ExecutionOwnershipError } from './work-order-transitions';
import { Git, sanitizeWorktreeBranch } from './worktree';

/** Runs the deployment for main as it is. `expectedSha` names a commit that has to be part of it. */
export function deployMain(
  plan: ShipPlan, opts: Pick<ShipWorkOrderOptions, 'workOrder' | 'repoRoot' | 'shipCommand' | 'deploymentCheckCommand' | 'deployRecoveryTiming' | 'logger'>, homeDir: string,
  cmd: string, probe: string | undefined, expectedSha: string | null, assertOwner: () => void,
) {
  const { repo, main, isolated } = plan;
  return onMainline(plan, homeDir, isolated, assertOwner, async ({ git, start }) => {
    if (expectedSha) {
      const match = await liveRevisionMatch(git, expectedSha, start);
      if (match !== 'exact' && match !== 'descendant') {
        throw new ShipFailure('deploy_failed', `无法确认 ${isolated ? `origin/${main}` : main} 仍包含合入提交 ${expectedSha.slice(0, 7)} 的改动，已停止上线。`);
      }
    }
    let outputFile: string | undefined;
    const { exitCode, outputTail } = await runDeployWithRecovery(git, git !== repo, opts.deployRecoveryTiming, assertOwner, async () => {
      const res = await runShipCommand(opts, homeDir, git, cmd);
      const saved = saveFailedOutput(homeDir, opts.workOrder.id, res);
      outputFile = saved.outputFile;
      return { exitCode: res.exitCode, outputTail: saved.output.slice(-1000) || null };
    });
    if (exitCode !== 0) {
      throw new ShipFailure('deploy_failed', summarizeDeployFailure(cmd, exitCode, outputTail ?? ''), { outputTail, outputFile });
    }
    let observedSha: string | null = null;
    if (probe) {
      observedSha = await observeDeployment(repo.exec, probe, homeDir, repo.cwd, opts.workOrder.appId);
      const match = observedSha ? await liveRevisionMatch(repo, expectedSha ?? start, observedSha) : false;
      if (match !== 'exact' && match !== 'descendant') {
        const detail = !observedSha ? '目标版本不可读取' : `目标仍报告 ${observedSha.slice(0, 7)}`;
        throw new ShipFailure('deployment_unknown', `发布 ${(expectedSha ?? start).slice(0, 7)} 上线待核实：${detail}。`, { outputTail });
      }
    }
    return { head: observedSha ?? start, isolated: git !== repo, outputTail };
  }, opts.logger);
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
    if (deliveryScope(store, id) !== 'ship') throw new ShipFailure('work_order_active', PREVIEW_ONLY);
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
    if (wo.appId !== initial.appId) throw new ShipFailure('deploy_failed', '工单应用已变化，已停止发布。');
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
    const { cmd, deploys } = await resolveOrderShipCommand(opts, homeDir, repoRoot, main, Boolean(origin));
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

    const result = await deployMain(plan, opts, homeDir, cmd, probe, expectedSha, assertMergedOwner);

    const updated = await upgradeMergedOnlyOrder({
      store, target: assertMergedOwner(), head: result.head,
      badge: `[已手动部署上线：${cmd}]`, resolutionNote: opts.resolutionNote,
      inbox: opts.inbox, logger: opts.logger,
    });
    const convergedWorkOrderIds = await upgradeMergedOnlySiblings({
      store, repo, appId, head: result.head, excludeId: id,
      badge: `[已随同仓手动上线（${id}）一并上线]`,
      inbox: opts.inbox, logger: opts.logger,
    });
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

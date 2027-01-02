import type { DeliveryAttempt } from './delivery-attempt';
import { saveFailedOutput } from './delivery-checks';
import { readDeliveryGit } from './delivery-git';
import { newDeploymentReceipt, type deploymentToReconcile, observeDeployment, type DeploymentReceipt, unlandedReceipt } from './deployment-receipt';
import { detectDeployLockContention, isNonFastForwardOutput } from './deploy-classifier';
import type { ShipWorkOrderOptions } from './ship';
import { resolveOrderShipCommand, runShipCommand, ShipFailure, summarizeDeployFailure } from './ship-command';
import { changedBranch, onMainline, type Checkout, type ShipPlan } from './ship-main';
import { confirmedReleaseFault } from './release-fault';
import { runDeployWithRecovery } from './ship-recovery';
import { readWorkOrderCycleHistory } from './work-order-state';
import { liveRevisionMatch, type Git } from './worktree';

export { liveRevisionMatch };

export async function pendingCommits(plan: ShipPlan, opts: ShipWorkOrderOptions, git: Git, base: string) {
  const { sha, main, origin } = plan;
  const raw = await git.output('rev-list', '--count', `${base}..${sha}`);
  if (!raw || !/^\d+$/.test(raw)) throw new ShipFailure('merge_conflict', `无法核验相对 ${base} 的提交。`);
  if (!Number(raw)) {
    const cycle = readWorkOrderCycleHistory(opts.store, opts.workOrder.id);
    const canRedeploy = !cycle.priorShippedShas.has(sha)
      && (!cycle.lastReopenedAt || cycle.currentCycleDeliveries.some(d => d.candidateSha === sha && d.merged && !d.deployed))
      && Boolean(await readDeliveryGit(git.cwd, base, opts.workOrder.id, sha, git.exec));
    if (!canRedeploy) {
      throw new ShipFailure('no_commits', `工单分支没有领先 ${origin ? 'origin/' : ''}${main} 的提交，已阻止空发布。`);
    }
  }
  return Number(raw);
}

async function pushedToOrigin({ repo, origin, main }: ShipPlan, git: Git, head: string) {
  if (!origin) return false;
  const ref = `refs/remotes/origin/${main}`;
  if (repo === git && await repo.contains(head, ref)) return true;
  const fetched = await repo.fetch(main);
  return (fetched.exitCode ? git : repo).contains(head, ref);
}

/** A checkout has exactly one pinned candidate, one rollback point and one deployment receipt. */
export async function executeShip(
  plan: ShipPlan, opts: ShipWorkOrderOptions, homeDir: string, attempt: DeliveryAttempt,
  assertOwner: () => void, probe: string | undefined,
  reconcile: (NonNullable<ReturnType<typeof deploymentToReconcile>> & { readonly probe: string }) | null,
  assertEpochOwnership: () => void = assertOwner,
) {
  const { repo, main, branch, sha, origin } = plan;
  const { id, title } = opts.workOrder;
  const afterMerge = opts.afterMergeCommand?.trim();
  const checkCandidate = async () => {
    const tip = await repo.rev(`refs/heads/${branch}`);
    assertOwner();
    if (tip !== sha) throw changedBranch(branch);
  };

  const unknown = (head: string, message: string, outputTail?: string | null) =>
    new ShipFailure('deployment_unknown', `发布 ${head.slice(0, 7)} 上线待核实：${message}`, { outputTail });

  const confirmDeployment = async (
    executable: string, receipt: DeploymentReceipt, landed: boolean, isolated: boolean, knownObservedSha?: string | null,
  ) => {
    const observedSha = knownObservedSha !== undefined ? knownObservedSha : await observeDeployment(repo.exec, executable, homeDir, repo.cwd, opts.workOrder.appId);
    const match = landed && observedSha ? await liveRevisionMatch(repo, receipt.head, observedSha) : false;
    const deployed = match === 'exact' || match === 'descendant';
    attempt.save({
      status: deployed ? 'deploying' : 'deployment_unknown', deployed,
      receipt: JSON.stringify({ ...receipt, observedSha }),
    });
    assertOwner();
    if (!deployed) {
      const detail = !landed ? '合入提交未确认落到主分支'
        : match === 'reverted' ? `目标运行 ${observedSha!.slice(0, 7)}，但合入提交 ${receipt.head.slice(0, 7)} 的改动已被回退`
        : match === 'overwritten' ? `目标运行 ${observedSha!.slice(0, 7)}，但合入提交 ${receipt.head.slice(0, 7)} 的改动已被后续提交改写`
        : !observedSha ? '目标版本不可读取'
        : origin && !await repo.contains(observedSha, `refs/remotes/origin/${main}`)
          ? `目标运行的 ${observedSha.slice(0, 7)} 不在 origin/${main} 上，直接发布会覆盖它。请先把它合入 origin/${main} 再上线`
        : `目标仍报告 ${observedSha.slice(0, 7)}`;
      const fault = confirmedReleaseFault(attempt.record.pushed, receipt);
      const reason = fault ? `推送成功，更新 ${fault.target} 失败，${detail}` : detail;
      throw unknown(receipt.head, `${reason}。保留现场，下次只核对目标版本。`, receipt.outputTail);
    }
    await checkCandidate();
    return { head: receipt.head, observedSha: observedSha!, match, isolated, outputTail: receipt.outputTail };
  };

  /** The previous command did not finish, an older commit on the same line is live, and nobody took the change back. */
  const neverTookEffect = async (receipt: DeploymentReceipt, landed: boolean, pushed: boolean) => {
    if (!opts.republish || !probe || receipt.republished || receipt.exitCode === 0) return false;
    const live = await observeDeployment(repo.exec, probe, homeDir, repo.cwd, opts.workOrder.appId);
    if (!live || live === receipt.head) return false;
    if (origin && (await repo.fetch(main)).exitCode) return false;
    const refs = [`refs/heads/${main}`, ...(origin ? [`refs/remotes/origin/${main}`] : [])];
    if (!landed) {
      if ((await Promise.all(refs.map(ref => repo.contains(receipt.head, ref)))).some(Boolean)) return false;
      const tip = await repo.rev(refs.at(-1)!);
      if (!tip || !await repo.contains(live, tip)) return false;
      return !await repo.contains(sha, live) && !await repo.contains(sha, tip);
    }
    if (!await repo.contains(live, receipt.head)) return false;
    const tip = await repo.rev(pushed || plan.isolated ? refs.at(-1)! : refs[0]!);
    const match = tip && await liveRevisionMatch(repo, receipt.head, tip);
    if (confirmedReleaseFault(pushed, receipt)) return match === 'exact';
    return match === 'exact' || match === 'descendant';
  };

  // A lost deploy response or daemon crash must probe the target instead of re-running the deploy command.
  let republished = false;
  let previousLanded = false;
  let clearedUnlanded = false;
  if (reconcile) {
    const { delivery: previous, receipt, probe: reconcileProbe } = reconcile;
    const pushed = previous.pushed || await pushedToOrigin(plan, repo, receipt.head);
    const landed = pushed || (!plan.isolated && await repo.contains(receipt.head, `refs/heads/${main}`));
    previousLanded = landed;
    republished = await neverTookEffect(receipt, landed, pushed);
    if (!republished) {
      if (!landed) throw unknown(receipt.head, '此前合入提交未确认落到主分支，请先核对。');
      await checkCandidate();
      attempt.save({
        status: 'deploying', merged: true, pushed, deployCommand: previous.deployCommand,
        receipt: JSON.stringify(receipt),
      });
      const result = await confirmDeployment(reconcileProbe, receipt, landed, plan.isolated);
      return { ...result, reconciled: true as const };
    }
    clearedUnlanded = !landed;
    if (clearedUnlanded) attempt.save({ receipt: unlandedReceipt(receipt.head) });
    opts.logger?.warn('Publishing again: the interrupted publish never took effect', { workOrderId: id, head: receipt.head });
  }

  const publish = async ({ git, start }: Checkout) => {
    let outputFile: string | undefined;
    const isolated = git !== repo;
    const target = isolated ? `origin/${main}` : main;
    const priorMerged = attempt.record.merged;
    let head = start;
    const rollback = async () => {
      if (isolated || attempt.record.pushed || attempt.record.deployed || head === start || await git.cleanHead(main) !== head) return false;
      assertEpochOwnership();
      if ((await git.run('reset', '--keep', start)).exitCode) return false;
      attempt.save({ merged: priorMerged });
      return true;
    };

    try {
      const count = await pendingCommits(plan, opts, git, start);
      if (count) {
        if (await git.cleanHead(main) !== start) throw new ShipFailure('repo_dirty', '主分支在合入前发生变化，已停止合并。');
        await checkCandidate();
        const message = `merge(shipbox): ${title.replace(/\s+/g, ' ').trim().slice(0, 68)} (${id})`;
        const result = await git.run('merge', '--no-ff', attempt.record.candidateSha, '-m', message);
        if (result.exitCode) {
          const files = await git.conflicts();
          await git.run('merge', '--abort');
          assertOwner();
          if (!files.length) {
            const detail = (result.stderr || result.stdout).trim().slice(-600) || `git merge exited with ${result.exitCode}`;
            throw new ShipFailure('deploy_failed', `合入 ${target} 失败：${detail.split('\n')[0]}`, { outputTail: detail });
          }
          const hint = `（${files.slice(0, 3).join(', ')}）`;
          throw new ShipFailure('merge_conflict', `合入 ${target} 存在文件冲突${hint}，已中止合并，请点「在 Rex 接管」处理。`, {
            outputTail: files.join('\n').slice(0, 600),
            conflictFiles: files, conflictTargetRef: target,
          });
        }
        if (afterMerge) {
          head = await git.rev() ?? head;
          assertOwner();
          const done = await git.exec('sh', ['-lc', afterMerge], { cwd: git.cwd })
            .catch(error => ({ exitCode: 1, stdout: '', stderr: String(error) }));
          const failed = done.exitCode || await git.status() === '' ? done
            : [await git.run('add', '-A'), await git.run('commit', '--amend', '--no-edit')].find(step => step.exitCode);
          if (failed?.exitCode) {
            // Without a remote this is the project folder itself. It was clean before the merge.
            if (!isolated) {
              await git.run('add', '-A');
              await git.run('reset', '--hard', start);
            }
            throw new ShipFailure('deploy_failed', `合并后命令失败（退出码 ${failed.exitCode}）`, {
              outputTail: [failed.stdout, failed.stderr].join('\n').trim().slice(-600), conflictTargetRef: target,
            });
          }
        }
        const merged = await git.rev();
        if (!merged) throw new ShipFailure('deploy_failed', '无法读取合入后的提交。');
        head = merged;
      }
      const { cmd, deploys } = await resolveOrderShipCommand(opts, homeDir, git.cwd, main, Boolean(origin));
      if (!cmd && !count) throw new ShipFailure('nothing_to_ship', '没有待合入提交，也没有部署命令。');
      attempt.save({ merged: true, receipt: cmd && clearedUnlanded ? unlandedReceipt(head) : `head=${head}` });
      if (!cmd) {
        await checkCandidate();
        return { head, isolated, outputTail: null };
      }

      const run = async (receipt?: DeploymentReceipt) => {
        if (await git.cleanHead(main) !== head) throw new ShipFailure('repo_dirty', '主分支在部署前发生变化，已停止发布。');
        await checkCandidate();
        attempt.save({
          status: 'deploying', deployCommand: cmd,
          ...(receipt ? { receipt: JSON.stringify(receipt) } : {}),
        });
        assertOwner();
        const res = await runShipCommand(opts, homeDir, git, cmd);
        const saved = saveFailedOutput(homeDir, id, res);
        outputFile = saved.outputFile;
        const outputTail = saved.output.slice(-1000) || null;
        const pushed = await pushedToOrigin(plan, git, head);
        return { res, outputTail, pushed };
      };

      let exitCode: number;
      let outputTail: string | null;
      if (probe) {
        let confirmed: Awaited<ReturnType<typeof confirmDeployment>> | null = null;
        ({ exitCode, outputTail } = await runDeployWithRecovery(git, isolated, opts.deployRecoveryTiming, assertOwner, async () => {
          const receipt = { ...newDeploymentReceipt(head), ...(republished ? { republished } : {}) };
          const { res, outputTail: tail, pushed } = await run(receipt);
          const landed = pushed || (!isolated && await git.contains(head, `refs/heads/${main}`));
          const withExit = { ...receipt, exitCode: res.exitCode, outputTail: tail };
          attempt.save({ pushed, receipt: JSON.stringify(withExit) });
          assertOwner();
          const observedSha = await observeDeployment(repo.exec, probe, homeDir, repo.cwd, opts.workOrder.appId);
          // A non-zero exit before pushing to origin is a normal failure once the live target proves this merge never activated.
          const unpushedFailure = res.exitCode !== 0 && Boolean(origin) && !pushed
            && !(republished && previousLanded)
            && Boolean(observedSha) && observedSha !== head && !await git.contains(head, observedSha!);
          // Another deployment held the lock, so this command stopped before it touched the target. Wait and run it again.
          const lockedOut = res.exitCode !== 0 && landed && !confirmedReleaseFault(pushed, withExit) && detectDeployLockContention(tail)
            && Boolean(observedSha) && !await git.contains(head, observedSha!);
          if (lockedOut) {
            attempt.save({ deployed: false, receipt: `head=${head} | exitCode=${res.exitCode}\n${tail}` });
            assertOwner();
            return { exitCode: res.exitCode, outputTail: tail };
          }
          if (!unpushedFailure) {
            confirmed = await confirmDeployment(probe, withExit, landed, isolated, observedSha);
            return { exitCode: 0, outputTail: tail };
          }
          attempt.save({
            pushed: false, deployed: false,
            receipt: unlandedReceipt(head, `exitCode=${res.exitCode}${tail ? '\n' + tail : ''}`),
          });
          assertOwner();
          return { exitCode: res.exitCode, outputTail: tail };
        }));
        if (confirmed) return confirmed;
      } else {
        ({ exitCode, outputTail } = await runDeployWithRecovery(git, isolated, opts.deployRecoveryTiming, assertOwner, async () => {
          const { res, outputTail: tail, pushed } = await run();
          const landed = pushed || (!isolated && deploys);
          const receipt = { ...newDeploymentReceipt(head), exitCode: res.exitCode, outputTail: tail };
          const fault = confirmedReleaseFault(pushed, receipt);
          if (fault) {
            attempt.save({ status: 'deployment_unknown', pushed, deployed: false, receipt: JSON.stringify(receipt) });
            assertOwner();
            throw unknown(head, `推送成功，更新 ${fault.target} 失败，需核对运行版本。`, tail);
          }
          // A command may finish after takeover. Save its actual effects before checking ownership.
          attempt.save({
            pushed: pushed || attempt.record.pushed, deployed: !res.exitCode && landed && deploys,
            receipt: `head=${head} | exitCode=${res.exitCode}${tail ? '\n' + tail : ''}`,
          });
          assertOwner();
          if (!res.exitCode && !landed) {
            throw new ShipFailure('deploy_failed', `合并提交 ${head.slice(0, 7)} 未推送至 origin/${main}，已保留工单分支。`, {
              outputTail: tail, conflictTargetRef: `origin/${main}`,
            });
          }
          return { exitCode: res.exitCode, outputTail: tail };
        }));
        if (!exitCode) {
          await checkCandidate();
          return { head, isolated, outputTail };
        }
      }

      const dirty = !isolated && await git.cleanHead(main) !== head;
      const pushed = attempt.record.pushed;
      const rolledBack = !dirty && await rollback();
      const reason = dirty ? '部署期间主目录出现并发未提交改动，已跳过回滚以防覆盖'
        : summarizeDeployFailure(cmd, exitCode, outputTail ?? '');
      const suffix = rolledBack ? `（已自动回滚 ${main} 至 ${start.slice(0, 7)}）`
        : pushed ? `（合并提交 ${head.slice(0, 7)} 已推送至 origin/${main}，修复后可重试部署）` : '';
      const failure = new ShipFailure('deploy_failed', reason + suffix, {
        rolledBack, outputTail, outputFile, conflictTargetRef: pushed || isolated ? `origin/${main}` : main,
      });
      if (origin && dirty) return { failure, retryIsolated: true };
      if (origin && isNonFastForwardOutput(outputTail) && (rolledBack || isolated || pushed || head === start)) {
        return { failure, retryIsolated: false };
      }
      throw failure;
    } catch (error) {
      if (error instanceof ShipFailure && error.code !== 'deploy_failed' && error.code !== 'deployment_unknown') await rollback();
      throw error;
    } finally {
      if (isolated && !attempt.record.pushed && attempt.record.merged !== priorMerged) attempt.save({ merged: priorMerged });
    }
  };

  // Its changes are committed as a whole, so nobody else may be writing in that checkout.
  let isolated = plan.isolated || Boolean(afterMerge && origin);
  let resynced = false;
  for (;;) {
    await checkCandidate();
    attempt.save({ status: 'merging' });
    const result = await onMainline(plan, homeDir, isolated, assertOwner, publish, opts.logger);
    if (!('failure' in result)) return result;
    if (result.retryIsolated) isolated = true;
    else if (!resynced) resynced = true;
    else throw result.failure;
  }
}

import { trialSummary } from './trial-summary';
import path from 'node:path';
import { checkProduct, customerArgs, type CustomerBinding, localBinding } from './customer-binding';
import { type DeliveryAttempt } from './delivery-attempt';
import { saveFailedOutput } from './delivery-checks';
import {
  type CustomerCandidate, type CustomerRelease, type DeploymentReceipt, digest, newDeploymentReceipt, observeCustomer,
  parseCustomerRelease, readDeploymentReceipt,
} from './deployment-receipt';
import { boundOrderCustomer, orderCustomerBase } from './order-customer';
import { CUSTOMER_ADOPT, projectScripts } from './package-manager';
import type { ShipWorkOrderOptions, ShipWorkOrderResult } from './ship';
import { ShipFailure } from './ship-command';
import { finishShipment } from './ship-recovery';
import type { WorkOrderRecord } from './types';
import { readWorkOrderCycleHistory } from './work-order-state';
import { Git, resolveWorktreePath, sanitizeWorktreeBranch } from './worktree';

type Owner = () => WorkOrderRecord;
type Start = (sha: string) => DeliveryAttempt;
const mismatch = () => new ShipFailure('worktree_dirty', '产品或客户工作树已变化，请重新核对本工单的两份提交。');

export async function mainTip(git: Git) {
  const remote = await git.origin();
  if (remote && (await git.fetch('main')).exitCode) throw new ShipFailure('origin_unreachable', '无法核对远端主分支。');
  const tip = await git.rev(remote ? 'refs/remotes/origin/main' : 'refs/heads/main');
  if (!tip) throw new ShipFailure('no_commits', '无法读取交付基线。');
  return { remote, tip };
}

export async function runtimeAt(worker: Git, binding: CustomerBinding, sha: string, home: string) {
  const checked = await worker.exec('bun', [
    '--no-env-file', 'run', '--silent', 'customer:check', ...customerArgs(binding), '--customer-revision', sha,
  ], { cwd: worker.cwd, env: { HOME: home }, timeoutMs: 30_000 });
  if (!checked.exitCode) {
    const c = JSON.parse(checked.stdout);
    if (c.id === binding.id && c.appId === binding.appId && c.product === binding.product &&
        c.customerRevision === sha && digest(c.runtimeRevision)
        && (c.pageDecision === undefined || digest(c.pageDecision))) {
      return { revision: c.runtimeRevision, trials: trialSummary(c.pageTrials), decision: c.pageDecision as string | undefined };
    }
  }
  throw new ShipFailure('deploy_failed', '请用本工单的产品和客户快照核实运行内容。', { outputTail: checked.stderr.slice(-500) });
}

// A remote is advanced by the application after matching its locally approved revisions.
// Source-only edits never invoke an application driver. A dirty local checkout is left alone.
export async function land(root: Git, sha: string, sourceOnly: boolean, owner: Owner) {
  const { remote, tip } = await mainTip(root);
  if (remote && sourceOnly && !await root.contains(sha, tip)) {
    owner();
    const push = await root.run('push', 'origin', sha + ':refs/heads/main');
    if (push.exitCode) throw new ShipFailure('merge_conflict', '客户主干已有其他提交，请先在配对工作树合入。');
  } else if (remote && !await root.contains(sha, tip)) {
    throw new ShipFailure('deployment_unknown', '尚未在远端主干核实交付提交。');
  }
  if (await root.contains(sha, 'refs/heads/main')) return;
  const local = await root.cleanHead('main');
  if (local && await root.contains(local, sha)) {
    owner();
    const merged = await root.run('merge', '--ff-only', sha);
    if (!merged.exitCode) return;
  }
  if (!remote) throw new ShipFailure('repo_dirty', '主目录有本地工作，未覆盖，已保留工单提交。');
}

function matches(c: CustomerCandidate, live: CustomerRelease | null) {
  return !!live && c.appId === live.appId && c.product === live.product && c.customerId === live.customerId &&
    c.customerRevision === live.customerRevision && c.runtimeRevision === live.runtimeRevision && c.revision === live.revision;
}

// Customer release notes are packaged from the customer repository. A product commit may
// belong to another order, and multiple notes do not uniquely identify this change.
export async function customerReleaseNote(customer: Git, base: string, revision: string) {
  const diff = await customer.output('diff', '--name-only', '-z', '--no-renames', '--diff-filter=AM', base, revision, '--', 'release-notes/');
  const notes = diff?.split('\0').flatMap(file => /^release-notes\/([^/\x00-\x1f]{1,120})\.json$/.exec(file)?.slice(1) ?? []);
  return notes?.length === 1 ? notes[0] : null;
}

// A lost response only permits a probe. Only an explicit pre-switch refusal allows another attempt.
export async function adoptPair(input: {
  repo: Git; worker: Git; paired: CustomerBinding; candidate: CustomerCandidate; receipt: DeploymentReceipt;
  reconcile: boolean; attempt: Pick<DeliveryAttempt, 'save'>; observe: () => Promise<CustomerRelease | null>;
  env: Record<string, string>; home: string; id: string;
}) {
  const { repo, worker, paired, candidate, reconcile, attempt, observe, env, home, id } = input;
  // Consume the refusal before starting another activation. A lost reply now only permits a probe.
  const { busyBeforeSwitch, ...receipt } = input.receipt;
  const { revision, customerRevision, runtimeRevision } = candidate;
  attempt.save({ status: 'deploying', deployCommand: CUSTOMER_ADOPT, receipt: JSON.stringify(receipt) });
  let reported: CustomerRelease | null = null;
  let exitCode = receipt.exitCode;
  let detail: string | undefined;
  if (!reconcile) {
    const res = await repo.exec('bun', [
      '--no-env-file', 'run', '--silent', 'customer:adopt', ...customerArgs(paired),
      '--product-revision', revision, '--customer-revision', customerRevision, '--runtime-revision', runtimeRevision,
      ...(busyBeforeSwitch && receipt.previousReleaseId ? ['--expected-release', receipt.previousReleaseId] : []),
    ], { cwd: worker.cwd, env }).catch(error => ({ exitCode: 1, stdout: '', stderr: String(error) }));
    exitCode = res.exitCode;
    reported = parseCustomerRelease(res.stdout, paired);
    if (exitCode) {
      detail = saveFailedOutput(home, id, res).outputFile;
      if (res.exitCode === 78 && res.stderr.split('\n').includes('SHIPBOX_ACTIVATION_NOT_STARTED')) {
        if (digest(receipt.previousReleaseId) && res.stderr.split('\n').includes('SHIPBOX_ACTIVATION_BUSY')) {
          // A manual batch is reassembled and verified from its selected orders on the next request.
          attempt.save({ status: 'failed', receipt: JSON.stringify({ ...receipt, busyBeforeSwitch: true }) });
          throw new ShipFailure('deploy_failed', '当前版本仍在使用，尚未切换，可稍后重试。', { outputFile: detail });
        }
        attempt.save({ receipt: null, status: 'failed' });
        throw new ShipFailure('deploy_failed', '未进入实例切换，请核对装配与远端后重试。', { outputFile: detail });
      }
    }
  }
  const live = await observe();
  const confirmed = matches(candidate, live) && (reported ? reported.releaseId === live?.releaseId && matches(candidate, reported)
    : reconcile ? !receipt.releaseId || receipt.releaseId === live?.releaseId : false);
  const proof = { ...receipt, observedSha: live?.revision ?? null, exitCode,
    releaseId: reported?.releaseId ?? receipt.releaseId,
    previousReleaseId: receipt.previousReleaseId ?? (confirmed ? live?.previousReleaseId : null) };
  attempt.save({ status: 'deployment_unknown', receipt: JSON.stringify(proof) });
  if (!confirmed || !live || live.releaseId === receipt.previousReleaseId ||
      (receipt.previousReleaseId && live.previousReleaseId !== receipt.previousReleaseId)) {
    throw new ShipFailure('deployment_unknown', '本户制品或运行内容未核实。再次交付只核对回执。', { outputFile: detail });
  }
  return { ...proof, releaseId: live.releaseId };
}

// Shared products cannot use the single-repo merge/deploy or descendant-based completion shortcuts.
export async function shipCustomerOrder(
  opts: ShipWorkOrderOptions, home: string, repo: Git, binding: CustomerBinding, owner: Owner, start: Start, watermark: number,
): Promise<ShipWorkOrderResult> {
  const { id, appId, worktreePath } = owner();
  const automatic = !!opts.delivery || opts.trigger === 'recover';
  const requirePermission = () => {
    if (!automatic) return;
    const { autoShip, dispatch, bound } = localBinding(home, appId, repo.cwd);
    if (!autoShip || bound?.workspace !== binding.workspace || dispatch?.shipCommand !== opts.shipCommand ||
        dispatch?.deploymentCheckCommand !== opts.deploymentCheckCommand ||
        (dispatch?.verifyCommand ?? null) !== (opts.verifyCommand ?? null)) {
      throw new ShipFailure('nothing_to_ship', '自动交付已关闭或分户配置已变化。');
    }
  };
  requirePermission();
  if (worktreePath !== resolveWorktreePath(home, appId, id)) throw mismatch();
  const paired = boundOrderCustomer(home, appId, id, repo.cwd);
  if (!paired) throw new ShipFailure('worktree_dirty', '请在本工单恢复配对工作树后交付。');
  const worker = new Git(worktreePath, repo.exec);
  const root = new Git(binding.workspace, repo.exec);
  const customer = new Git(paired.workspace, repo.exec);
  const branch = sanitizeWorktreeBranch(id);
  const [sha, customerRevision] = await Promise.all([worker.cleanHead(branch), customer.cleanHead(branch)]);
  if (!sha || !customerRevision || await repo.rev('refs/heads/' + branch) !== sha ||
      await worker.output('rev-parse', '--path-format=absolute', '--git-common-dir') !==
      await repo.output('rev-parse', '--path-format=absolute', '--git-common-dir')) throw mismatch();
  checkProduct(worker.cwd, paired.product);
  const previous = readWorkOrderCycleHistory(opts.store, id).currentCycleDeliveries
    .findLast(d => readDeploymentReceipt(d.receipt)?.customer);
  const prior = readDeploymentReceipt(previous?.receipt ?? null);
  const base = orderCustomerBase(home, appId, id);
  if (opts.delivery && (opts.delivery.candidateSha !== sha || opts.paired?.workspace !== paired.workspace ||
      opts.paired.base !== base || opts.paired.product !== sha || opts.paired.revision !== customerRevision)) throw mismatch();
  const customerChanged = base !== customerRevision;
  if (!await customer.contains(base, customerRevision)) throw mismatch();
  const productMain = await mainTip(repo);
  const changed = !await repo.contains(sha, productMain.tip);
  // A new operator note can arrive after deployment but before the order closes.
  const samePair = previous?.candidateSha === sha && prior?.customer?.customerRevision === customerRevision;
  const reconcile = prior?.customer && (samePair || (!previous?.deployed && !prior.busyBeforeSwitch)) ? prior : null;
  if (opts.verifyOnly && (!reconcile || previous?.deployed || reconcile.busyBeforeSwitch)) {
    throw new ShipFailure('deployment_unknown', '没有可单独核实的发布回执，未执行上线。');
  }
  if (prior?.batch && !previous?.deployed) {
    throw new ShipFailure('deployment_unknown', '上次一起上线的工单仍待核对，请重新选中原批次。');
  }
  if (opts.trigger === 'recover' && (!reconcile?.automatic || previous?.deployed)) {
    throw new ShipFailure('nothing_to_ship', '自动恢复只能核对本次分户发布回执。');
  }
  if (reconcile && (previous?.candidateSha !== sha || reconcile.customer?.customerRevision !== customerRevision)) {
    throw new ShipFailure('deployment_unknown', '上次交付仍待核对，工单版本已经变更。');
  }
  if (!changed && !customerChanged && !reconcile) throw new ShipFailure('no_commits', '工单两仓均无新提交。');
  if (changed && !await repo.contains(productMain.tip, sha)) {
    throw new ShipFailure('merge_conflict', '产品主干已更新，请在工单中合入并重新验收。');
  }
  const { revision: runtimeRevision, trials, decision } = await runtimeAt(worker, paired, customerRevision, home);
  const before = customerChanged ? await runtimeAt(worker, paired, base, home) : null;
  const sourceOnly = !changed && !reconcile && runtimeRevision === before?.revision;
  const pages = !!before && decision !== before.decision;
  if (opts.verifyOnly && pages) throw new ShipFailure('deployment_unknown', '页面范围需要单独确认，未执行上线。');
  if (automatic && pages) throw new ShipFailure('nothing_to_ship', '页面试用范围变更需要人工确认。');
  if (pages && (!decision || !trials || !projectScripts(worker.cwd).script('customer:pages'))) {
    throw new ShipFailure('nothing_to_ship', '请明确结束或调整范围，并核对本产品的页面发布入口。');
  }
  if (!reconcile) {
    const { tip } = await mainTip(root);
    if (!await customer.contains(tip, customerRevision)) {
      // Parallel research may advance the source commit without changing any deployed bytes.
      if (customerChanged || !await customer.contains(customerRevision, tip) ||
          runtimeRevision !== (await runtimeAt(worker, paired, tip, home)).revision) {
        throw new ShipFailure('merge_conflict', '本户主干已更新，请在客户工作树合入最新提交后验收。');
      }
    }
  }
  const { dispatch } = localBinding(home, appId, repo.cwd);
  const probe = opts.deploymentCheckCommand ?? '';
  if ((!sourceOnly || pages) && (opts.shipCommand !== CUSTOMER_ADOPT || dispatch?.shipCommand !== CUSTOMER_ADOPT ||
      !path.isAbsolute(probe) || dispatch.deploymentCheckCommand !== probe || !projectScripts(worker.cwd).script('customer:adopt'))) {
    throw new ShipFailure('nothing_to_ship', '本应用尚未配置独立的采用和版本核对入口。');
  }
  const observe = () => observeCustomer(repo.exec, probe, home, repo.cwd, appId);
  const current = (sourceOnly && !pages) || (reconcile && !reconcile.busyBeforeSwitch) ? null : await observe();
  const retry = reconcile?.busyBeforeSwitch === true && digest(reconcile.previousReleaseId) &&
    current?.releaseId === reconcile.previousReleaseId;
  if (reconcile?.busyBeforeSwitch && !current) throw new ShipFailure('deploy_failed', '尚未核实当前版本，稍后再试。');
  if (automatic && !sourceOnly && !reconcile && !current) {
    throw new ShipFailure('nothing_to_ship', '未能核实本户当前版本，已暂停自动交付。');
  }
  if (pages && sourceOnly && (!current || current.runtimeRevision !== runtimeRevision || current.customerId !== paired.id || current.appId !== appId || current.product !== paired.product))
    throw new ShipFailure('deployment_unknown', '在役应用与本次范围决定不匹配。');
  const revision = reconcile?.head ?? (changed || (sourceOnly && !pages) ? sha : current?.revision);
  if (!revision) throw new ShipFailure('deployment_unknown', '无法核实本户运行版本，本户更新不会顺带升级产品。');
  const candidate: CustomerCandidate = {
    appId, product: binding.product, customerId: binding.id, revision, customerRevision, runtimeRevision,
  };
  if (reconcile && reconcile.customer?.runtimeRevision !== runtimeRevision) throw mismatch();
  if (reconcile?.busyBeforeSwitch && !retry && !matches(candidate, current))
    throw new ShipFailure('merge_conflict', '本户已换版，请合入最新主干后重新验收。');
  const description = pages && sourceOnly ? '仅更新页面范围，无需重新部署' : sourceOnly ? '合入本户改动，运行内容未变，无需发布' : retry ? '按已核实的原版重新采用' : reconcile ? '核对上次交付，不重复发布'
    : changed ? '采用产品和本户运行内容' : '仅更新本户运行内容，保留当前产品版本';
  const command = sourceOnly ? (pages ? 'bun run customer:pages' : null) : CUSTOMER_ADOPT;
  const result = { mainBranch: 'main', deployCommand: command, outputTail: null };
  owner();
  if (opts.dryRun) return {
    ...result, ok: true, code: 'dry_run', workOrder: owner(), merged: false, deployed: false,
    worktreeCleaned: false, message: description + ' · ' + revision.slice(0, 8) + ' / ' + customerRevision.slice(0, 8) + (pages ? trials : ''),
  };

  requirePermission();
  if (retry) {
    const source = (await mainTip(root)).tip;
    if (!await repo.contains(revision, productMain.tip) || !await customer.contains(customerRevision, source))
      throw new ShipFailure('merge_conflict', '重试的提交已不在主干。');
  }
  const attempt = start(sha);
  const env = { HOME: home, SHIPBOX_APP_ID: appId, SHIPBOX_CUSTOMER_WORKSPACE: paired.workspace };
  if (opts.verifyCommand?.trim() && !reconcile) {
    const check = await repo.exec('sh', ['-lc', opts.verifyCommand], { cwd: worker.cwd, env });
    if (check.exitCode) {
      const { outputFile, output } = saveFailedOutput(home, id, check);
      throw new ShipFailure('deploy_failed', '本工单组合验收失败。', { outputFile, outputTail: output.slice(-600) });
    }
  }
  const assertPair = async () => {
    if (boundOrderCustomer(home, appId, id, repo.cwd)?.workspace !== paired.workspace ||
        await worker.cleanHead(branch) !== sha || await customer.cleanHead(branch) !== customerRevision) throw mismatch();
    owner();
  };
  const applyPages = async (releaseId: string) => {
    if (!pages) return;
    await assertPair();
    const result = await repo.exec('bun', [
      '--no-env-file', 'run', '--silent', 'customer:pages', ...customerArgs(paired),
      '--customer-revision', customerRevision, '--page-decision', decision!,
      '--previous-decision', before?.decision ?? 'none', '--expected-release', releaseId,
    ], { cwd: worker.cwd, env }).catch(() => null);
    if (result && !result.exitCode) {
      try {
        const ack = JSON.parse(result.stdout);
        if (ack.appId === appId && ack.customerId === paired.id && ack.product === paired.product &&
            ack.customerRevision === customerRevision && ack.releaseId === releaseId && ack.digest === decision) return;
      } catch { /* missing proof below */ }
    }
    throw new ShipFailure('deployment_unknown', '本户提交已合入，页面范围尚未核实。核对原决定后再继续。');
  };
  await assertPair();
  requirePermission();
  if (sourceOnly) {
    await land(root, customerRevision, true, () => { requirePermission(); return owner(); });
    if (pages) await applyPages(current!.releaseId);
    attempt.save({ status: 'succeeded', merged: true, pushed: !!await root.origin(), endedAt: new Date().toISOString(),
      receipt: JSON.stringify({ format: 'shipbox-knowledge-v1', ...candidate, ...(pages ? { pageDecision: decision, pageSummary: trials } : {}) }) });
  } else {
    const receipt = reconcile ?? { ...newDeploymentReceipt(revision), customer: candidate, ...(pages ? { pageDecision: decision } : {}), ...(automatic ? { automatic: true } : {}), previousReleaseId: current?.releaseId ?? null };
    const proof = await adoptPair({
      repo, worker, paired, candidate, receipt, reconcile: !!reconcile && !retry, attempt, observe, env, home, id,
    });
    await land(repo, revision, false, owner);
    await land(root, customerRevision, false, owner);
    await applyPages(proof.releaseId);
    attempt.save({ status: 'deploying', merged: true, deployed: true, pushed: !!productMain.remote,
      receipt: JSON.stringify({ ...proof, ...(pages ? { pageDecision: decision, pageSummary: trials } : {}) }) });
  }
  await assertPair();
  const closed = await finishShipment(opts, repo, home, revision, false, !sourceOnly, sha, owner, true, watermark, {
    sourceCommit: customerChanged ? customerRevision : revision,
    releaseNoteId: customerChanged && !sourceOnly ? await customerReleaseNote(customer, base, customerRevision) : null,
  });
  return { ...result, ...closed, ok: true, code: 'shipped', merged: true, deployed: !sourceOnly, message:
    pages && sourceOnly ? '已核实页面范围，未重新部署应用。' + trials
      : sourceOnly ? '本户改动已合入，运行内容未变，未发布应用。' : '本户已上线并核实产品、本户运行内容和制品版本。' + (pages ? trials : '') };
}

import { mkdtempSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { flushCloudOutbox, recordClosure } from './cloud-outbox';
import { carries, reviewedOrder } from './customer-adopted';
import { checkProduct, localBinding, readCustomer } from './customer-binding';
import { deliveryScope } from './delivery-scope';
import { DeliveryAttempt, startDelivery } from './delivery-attempt';
import { saveFailedOutput } from './delivery-checks';
import { readDeliveryGit } from './delivery-git';
import { deploymentToReconcile, newDeploymentReceipt, observeCustomer, type DeploymentReceipt } from './deployment-receipt';
import { defaultExecCmd } from './exec';
import { isHandoffRef } from './handoff-window';
import { CUSTOMER_ADOPT, projectScripts } from './package-manager';
import type { ShipWorkOrderOptions } from './ship';
import { adoptPair, customerReleaseNote, land, mainTip, runtimeAt } from './ship-customer';
import { extractUserFacingResolutionNote, ShipFailure } from './ship-command';
import { acquireCrossProcessRepoShipLock } from './ship-isolated';
import { shipBlocker } from './work-order-eligibility';
import { readWorkOrderCycleHistory } from './work-order-state';
import { assertExecutionOwner, claimWorkOrderExecution, transitionWorkOrder } from './work-order-transitions';
import { bootstrapWorktreeDependencies, Git } from './worktree';

type Options = Pick<ShipWorkOrderOptions, 'repoRoot' | 'store' | 'logger' | 'inbox' | 'execCmd' |
  'verifyCommand' | 'shipCommand' | 'deploymentCheckCommand'> & { homeDir: string; ids: string[] };
type Selection = NonNullable<Awaited<ReturnType<typeof reviewedOrder>>>;
type Claim = { id: string; epoch: number; attempt: DeliveryAttempt };
const changed = () => new ShipFailure('worktree_dirty', '产品或客户工作树已变化，请重新核对本工单的两份提交。');
const pending = () => new ShipFailure('deployment_unknown', '上次一起上线的工单仍待核对，请重新选中原批次。');

async function assemble(root: Git, cwd: string, tip: string, orders: Selection[], key: 'head' | 'source') {
  if ((await root.run('worktree', 'add', '--detach', cwd, tip)).exitCode) throw changed();
  const checkout = new Git(cwd, root.exec);
  for (const order of orders) {
    if (await checkout.contains(order[key])) continue;
    const merged = await checkout.run('merge', '--no-ff', '-m', 'merge(shipbox): batch (' + order.id + ')', order[key]);
    if (merged.exitCode) {
      const conflictFiles = await checkout.conflicts();
      await checkout.run('merge', '--abort');
      throw new ShipFailure('merge_conflict', '工单改动存在合并冲突，请先处理冲突再一起上线。', { conflictFiles });
    }
  }
  return checkout;
}

// A customer-only order can start on a product mainline newer than this
// customer's installed version. Only a branch still at its original tip can
// omit that unrelated product update. Any worker commit must remain covered.
async function customerOnly(o: Selection, main: string) {
  if (o.base === o.source || !await o.product.contains(o.head, main)) return false;
  const first = await o.product.output('reflog', 'show', '--format=%H %gs', 'refs/heads/' + o.branch);
  return first?.startsWith(o.head + ' branch: Created from ') && !first.includes('\n');
}

async function containsOrders(repo: Git, root: Git, orders: Selection[], revision: string, source: string, requiresProduct: Set<string>) {
  for (const order of orders) {
    if ((requiresProduct.has(order.id) && !await carries(repo, revision, order.head)) || !await carries(root, source, order.source, order.source !== order.base)) return false;
  }
  return true;
}

// Select only the orders named in this request. A manual batch neither merges
// their conversations nor uses an earlier product merge as a deployment receipt.
export async function shipCustomerBatch(opts: Options) {
  const { store, ids, homeDir: home, repoRoot, verifyCommand, deploymentCheckCommand: probe } = opts;
  const repo = new Git(repoRoot, opts.execCmd ?? defaultExecCmd);
  const initial = ids.map(id => store.getWorkOrder(id));
  const appId = initial[0]?.appId;
  if (!appId || ids.length < 2 || ids.length !== new Set(ids).size || initial.some(wo =>
    !wo || wo.appId !== appId || wo.status !== 'ready_review' || wo.activeRunId || wo.manualControl ||
    isHandoffRef(wo.sessionRef) || shipBlocker(store, wo))) {
    throw new ShipFailure('nothing_to_ship', '请只选择同一项目中待上线的工单。');
  }
  const { bound, dispatch } = localBinding(home, appId, repoRoot);
  if (!bound || opts.shipCommand !== CUSTOMER_ADOPT || dispatch?.shipCommand !== CUSTOMER_ADOPT ||
      !probe || !path.isAbsolute(probe) || probe !== dispatch.deploymentCheckCommand ||
      !verifyCommand?.trim() || verifyCommand !== dispatch.verifyCommand) {
    throw new ShipFailure('nothing_to_ship', '请先为此项目设置验收、上线和版本查询命令。');
  }
  const observe = () => observeCustomer(repo.exec, probe, home, repoRoot, appId);
  const root = new Git(bound.workspace, repo.exec);
  const release = await acquireCrossProcessRepoShipLock(repoRoot, home, false);
  if (!release) throw new ShipFailure('already_shipping', '其他工单正在交付，请稍后重试。');
  const claims: Claim[] = [];
  let scratch: string | undefined;
  try {
    const orders: Selection[] = [];
    for (const wo of initial) {
      const order = await reviewedOrder(home, repo, wo!);
      if (!order || order.root.cwd !== root.cwd) throw changed();
      orders.push(order);
    }
    const previous = ids.map(id => deploymentToReconcile(readWorkOrderCycleHistory(store, id).currentCycleDeliveries)?.receipt);
    const prior = previous.find(Boolean);
    if (prior && (!prior.batch || !prior.customer || previous.some(r => r?.batch?.id !== prior.batch!.id) ||
        prior.batch.orders.length !== ids.length || orders.some(o => !prior.batch!.orders.some(old =>
          old.id === o.id && old.product === o.head && old.customer === o.source)))) throw pending();

    function owner() {
      const { bound: now, dispatch: config } = localBinding(home, appId!, repoRoot);
      if (now?.workspace !== root.cwd || now.id !== bound!.id || now.product !== bound!.product ||
          config?.shipCommand !== CUSTOMER_ADOPT || config.deploymentCheckCommand !== probe || config.verifyCommand !== verifyCommand) throw changed();
      const active = claims.map(({ id, epoch }, i) => {
        const wo = assertExecutionOwner(store, id, epoch);
        if (deliveryScope(store, id) !== 'ship' || wo.status !== 'ready_review' || wo.appId !== appId || wo.summaryCommitSha !== orders[i].head ||
            wo.worktreePath !== orders[i].product.cwd || wo.manualControl || isHandoffRef(wo.sessionRef)) throw changed();
        if (store.operatorNotes.pending(id).length) throw new ShipFailure('work_order_active', '交付期间收到新补充，请核对后继续。');
        return wo;
      });
      return active[0]!;
    }
    const checkOriginals = async () => {
      for (const o of orders) {
        if (await o.product.cleanHead(o.branch) !== o.head || await o.customer.cleanHead(o.branch) !== o.source) throw changed();
      }
      owner();
    };
    store.atomic(() => {
      for (const [i, order] of orders.entries()) {
        const { id, head } = order;
        const wo = claimWorkOrderExecution(store, id, { ownerKind: 'manual', trigger: 'manual', expectedEpoch: initial[i]!.executionEpoch });
        claims.push({ id, epoch: wo.executionEpoch, attempt: new DeliveryAttempt(store, startDelivery(store, wo, head, 'main', ['verify'])) });
      }
      owner();
    });
    const attempt: Pick<DeliveryAttempt, 'save'> = {
      save: patch => store.atomic(() => { for (const c of claims) c.attempt.save(patch); }),
    };
    const [main, customerMain, live] = await Promise.all([mainTip(repo), mainTip(root), observe()]);
    if (!live || !await repo.contains(live.revision, main.tip) || !await root.contains(live.customerRevision, customerMain.tip)) {
      throw new ShipFailure('deployment_unknown', '无法核实当前版本和两个仓库的主分支，请先检查上线记录。');
    }
    const batch = prior?.batch ?? {
      id: crypto.randomUUID(), orders: orders.map(o => ({ id: o.id, product: o.head, customer: o.source })),
    };
    const env = { HOME: home, SHIPBOX_APP_ID: appId, SHIPBOX_CUSTOMER_WORKSPACE: bound.workspace };
    const requiresProduct = new Set<string>();
    for (const o of orders) {
      if (!await customerOnly(o, main.tip)) requiresProduct.add(o.id);
    }
    const productOrders = orders.filter(o => requiresProduct.has(o.id));
    const covered = await Promise.all(productOrders.map(o => carries(repo, live.revision, o.head)));
    const productTip = covered.every(Boolean) ? live.revision : main.tip;
    const already = await containsOrders(repo, root, orders, live.revision, live.customerRevision, requiresProduct);
    let proof: DeploymentReceipt = { ...newDeploymentReceipt(live.revision), batch, customer: live, observedSha: live.revision,
      releaseId: live.releaseId, previousReleaseId: live.previousReleaseId };
    let deployed = false;
    let sourceOnly = false;
    if (prior?.busyBeforeSwitch && prior.previousReleaseId !== live.releaseId && !already) throw changed();
    if (prior?.customer && !prior.busyBeforeSwitch) {
      if (!already) throw new ShipFailure('deployment_unknown', '本户制品或运行内容未核实。再次交付只核对回执。');
      owner();
      proof = await adoptPair({
        repo, worker: repo, paired: bound, receipt: prior, candidate: prior.customer, reconcile: true,
        attempt, observe: async () => live, env, home, id: ids[0],
      });
    } else if (!already) {
      scratch = mkdtempSync(path.join(home, '.shipbox-batch-'));
      const worker = await assemble(repo, path.join(scratch, 'product'), productTip, productOrders, 'head');
      const customer = await assemble(root, path.join(scratch, 'customer'), customerMain.tip, orders, 'source');
      const paired = readCustomer(customer.cwd, appId, { product: bound.product, customer: bound.id });
      checkProduct(worker.cwd, bound.product);
      // Validate the installed product when this is a customer-only release.
      // Packaging still needs the current deployment tools from product main.
      const driver = productTip === live.revision && productTip !== main.tip
        ? await assemble(repo, path.join(scratch, 'driver'), main.tip, [], 'head') : worker;
      checkProduct(driver.cwd, bound.product);
      if (!projectScripts(driver.cwd).script('customer:adopt')) throw changed();
      for (const tree of new Set([worker, driver])) {
        const install = await bootstrapWorktreeDependencies(repoRoot, tree.cwd, repo.exec, opts.logger);
        if (install) throw new ShipFailure('deploy_failed', '依赖安装失败，请检查后重试。');
      }
      const revision = await worker.cleanHead('(detached)');
      const customerRevision = await customer.cleanHead('(detached)');
      if (!revision || !customerRevision || !await containsOrders(repo, root, orders, revision, customerRevision, requiresProduct)) throw changed();
      const runtime = await runtimeAt(driver, paired, customerRevision, home);
      const before = await runtimeAt(driver, paired, live.customerRevision, home);
      if (runtime.decision !== before.decision) throw new ShipFailure('nothing_to_ship', '请单独核对并上线页面试用范围变更。');
      env.SHIPBOX_CUSTOMER_WORKSPACE = customer.cwd;
      owner();
      const check = await repo.exec('sh', ['-lc', verifyCommand], { cwd: worker.cwd, env });
      if (check.exitCode) {
        const { outputFile } = saveFailedOutput(home, ids[0], check);
        throw new ShipFailure('deploy_failed', '本工单组合验收失败。', { outputFile });
      }
      if (await worker.cleanHead('(detached)') !== revision || await customer.cleanHead('(detached)') !== customerRevision ||
          (driver !== worker && await driver.cleanHead('(detached)') !== main.tip) ||
          (await mainTip(repo)).tip !== main.tip || (await mainTip(root)).tip !== customerMain.tip ||
          (await observe())?.releaseId !== live.releaseId) throw changed();
      await checkOriginals();
      const candidate = { appId, revision, customerRevision, product: bound.product, customerId: bound.id, runtimeRevision: runtime.revision };
      sourceOnly = revision === live.revision && runtime.revision === live.runtimeRevision;
      if (sourceOnly) {
        await land(root, customerRevision, true, owner);
      } else {
        proof = await adoptPair({
          repo, worker: driver, paired, candidate, receipt: { ...newDeploymentReceipt(revision), batch, customer: candidate, previousReleaseId: live.releaseId, busyBeforeSwitch: prior?.busyBeforeSwitch },
          reconcile: false, attempt, observe, env, home, id: ids[0],
        });
        deployed = true;
      }
    }
    if (!sourceOnly) {
      await land(repo, proof.head, false, owner);
      await land(root, proof.customer!.customerRevision, false, owner);
    }
    const evidence = await Promise.all(orders.map(async o => ({
      deliveryGit: await readDeliveryGit(repoRoot, proof.head, o.id, o.head, repo.exec),
      releaseNoteId: o.source === o.base || sourceOnly ? null : await customerReleaseNote(root, o.base, o.source),
    })));
    await checkOriginals();
    // Every closure and its status update become visible in one SQLite transaction.
    const entries = store.atomic(() => {
      owner();
      attempt.save({ status: 'succeeded', merged: true, pushed: !!main.remote, deployed: !sourceOnly,
        endedAt: new Date().toISOString(), receipt: JSON.stringify(sourceOnly ? { format: 'shipbox-knowledge-v1', batch } : proof) });
      return claims.flatMap(({ id, epoch }, i) => {
        const wo = assertExecutionOwner(store, id, epoch);
        const { deliveryGit, releaseNoteId } = evidence[i];
        const resolutionNote = sourceOnly ? '已完成核对，无需更新应用。' : extractUserFacingResolutionNote(wo.workerSummary, wo.title, true);
        return recordClosure({
          store, workOrder: wo, deliveryGit, status: 'shipped', resolutionKind: sourceOnly ? 'answered_no_code' : 'deployed',
          updateStatusPayload: { status: 'resolved', resolutionNote, releaseNoteId,
            resolvedCommit: sourceOnly ? null : (orders[i].source === orders[i].base ? proof.head : orders[i].source).slice(0, 8) },
        }).entries;
      });
    });
    await flushCloudOutbox(entries, { store, inbox: opts.inbox, logger: opts.logger, flushNow: !!opts.inbox });
    return { ok: true, ids, deployed, releaseId: proof.releaseId! };
  } catch (error) {
    const failure = error instanceof ShipFailure ? error : new ShipFailure('deploy_failed', '本次上线未完成，请核对工单和当前版本后重试。');
    store.atomic(() => {
      for (const { id, epoch } of claims) {
        const current = store.getWorkOrder(id);
        if (!current?.activeRunId || current.executionEpoch !== epoch) continue;
        transitionWorkOrder(store, {
          id, appId, title: current.title, track: current.track, status: 'ready_review', workerError: failure.message,
        }, { expectedEpoch: epoch, eventKind: 'ship_failed' });
      }
    });
    throw failure;
  } finally {
    if (scratch) {
      for (const [git, key] of [[repo, 'product'], [root, 'customer'], [repo, 'driver']] as const) {
        await git.run('worktree', 'remove', path.join(scratch, key));
      }
      try { rmdirSync(scratch); } catch { opts.logger?.warn('Batch worktree left for inspection', { scratch }); }
    }
    release();
  }
}

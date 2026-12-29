import { statSync } from 'node:fs';
import path from 'node:path';
import type { PipelineFault, PipelineFaultResumed, WorkOrderRecovery, WorkOrderRecoveryStop } from './client';
import { failedOutputSince } from './delivery-checks';
import { readDeploymentReceipt } from './deployment-receipt';
import { errMsg } from './env';
import { defaultExecCmd } from './exec';
import type { AcpWorkerManager } from './plugin-acp-worker';
import { selectWorkerModel } from './policy';
import {
  BLOCKED, describeFault, faultId, groupByFault, isFault, readStopped, requestedStep, type BlockedReason, type StoppedOrder,
} from './recovery-faults';
import {
  DAILY_BUDGET_FACTOR, EARLY_CAUSES, faultKey, heldByDailyLimit, isAutomaticRun, WAITING_CAUSES, planRecovery, readStop, recoveryView, type RecoveryStep, type Stop,
} from './recovery-plan';
import { liveRevisionMatch } from './ship-execute';
import type { DispatchPolicyConfig, ResolvedDaemonPolicy, SelfHealIncident, WorkOrderRecord } from './types';
import { shipWorkOrderAction, splitWorkOrderAction, triggerWorkOrderAcpWorker, type OrderAction } from './work-order-actions';
import { readWorkOrderCycleHistory, sameExecution } from './work-order-state';
import { OWNER_DECISION_RULE } from './worker-protocol';
import { Git, resolveLatestMainTarget, sanitizeWorktreeBranch } from './worktree';

const MINUTE = 60_000;
/** A worker's child processes may write for a moment after the run ended. */
const SETTLE_MS = MINUTE;
/** The main branch may have moved while the failed run was still going. Try once after this long. */
const MAIN_WAIT_MS = 6 * 60 * MINUTE;
/** A probe that lasted this long has not hit the shared failure, so the others may follow. */
const PROBE_MS = 10 * MINUTE;

export interface WorkRecoveryOptions extends Omit<OrderAction, 'workOrderId'> {
  readonly homeDir: string;
  readonly appId?: string;
  readonly workerManager: AcpWorkerManager;
  readonly resolvePolicy: (appId: string) => ResolvedDaemonPolicy;
  readonly resolveRepoRoot: (appId: string) => string | null;
  /** True while the daemon stops or drains. */
  readonly paused: () => boolean;
  readonly nowFn?: () => number;
  /** Self-heal. Resolves to false if it wants to hear about the order again later. */
  readonly onExhausted?: (incident: SelfHealIncident) => Promise<boolean>;
  /** When Shipbox was last repaired for this fault. */
  readonly repairedAt?: (fault: string) => number | null;
}

interface Due extends Pick<StoppedOrder, 'wo' | 'dispatch' | 'endedAt'> {
  readonly step: RecoveryStep;
  readonly at: number;
  /** Set when one order tries first and the others wait for its result. */
  readonly group: string | null;
  /** A person asked for this step. */
  readonly asked: boolean;
  /** The step is the person's own retry, so it starts a new chain. */
  readonly person: boolean;
}

export class WorkRecovery {
  private readonly running = new Map<string, { group: string | null; early: boolean; startedAt: number; job: Promise<void> }>();
  /** When an order last got past this cause. Until it returns, the others need not wait for each other. */
  private readonly passed = new Map<string, number>();
  private turn: Promise<unknown> = Promise.resolve();
  private readonly heldUntil = new Map<string, number>();
  /** Reasons found in Git just before a step would have started. Valid for that run only. */
  private readonly stopped = new Map<string, { runId: string; reason: WorkOrderRecoveryStop }>();
  /** Runs that self-heal already knows about. */
  private readonly reported = new Set<string>();

  constructor(private readonly opts: WorkRecoveryOptions) {}

  private now() { return (this.opts.nowFn ?? Date.now)(); }

  private hold(id: string, ms: number) { this.heldUntil.set(id, this.now() + ms); }

  /** The next step as a console should show it. */
  view(wo: WorkOrderRecord): WorkOrderRecovery | null {
    if (wo.status !== 'needs_human' && wo.status !== 'ready_review') return null;
    const { dispatch } = this.opts.resolvePolicy(wo.appId);
    return recoveryView(this.shown(this.plan(wo, dispatch), dispatch));
  }

  private shown(step: RecoveryStep | null, dispatch: DispatchPolicyConfig) {
    return (step?.action === 'resume' || step?.action === 'rebuild') && this.overDailyLimit(dispatch) ? heldByDailyLimit(step) : step;
  }

  private overDailyLimit(dispatch: DispatchPolicyConfig) {
    return this.opts.store.runs.automaticCostSince(new Date(this.now() - 24 * 60 * MINUTE).toISOString()) >= dispatch.recoverBudgetCny * DAILY_BUDGET_FACTOR;
  }

  /** A repair of Shipbox gives each stopped order with that fault one more run. */
  private plan(wo: WorkOrderRecord, dispatch: DispatchPolicyConfig, stop?: Stop): RecoveryStep | null {
    const { store, repairedAt } = this.opts;
    let step = planRecovery(store, wo, dispatch, this.now(), stop);
    if (repairedAt && isExhausted(step)) {
      const at = repairedAt(faultKey(wo.appId, step, wo.workerError));
      const endedAt = Date.parse(store.runs.list(wo.id).at(-1)!.endedAt!);
      const { reason: _reason, ...rest } = step;
      if (at && at > endedAt) {
        const next = step.cause === 'deploy_unknown'
          ? { action: 'ship' as const, ...(dispatch.deploymentCheckCommand?.trim() ? { republish: true } : {}) }
          : { action: 'resume' as const };
        step = { ...rest, state: 'scheduled', ...next, nextAt: new Date(at).toISOString() };
      }
    }
    const found = this.stopped.get(wo.id);
    const last = stop?.last ?? store.runs.list(wo.id).at(-1);
    return step?.action && found && found.runId === last?.runId
      ? { ...step, state: 'stopped', action: null, nextAt: null, reason: found.reason } : step;
  }

  /** Hand one order that recovery cannot get past to self-heal. */
  private escalate(wo: WorkOrderRecord, step: RecoveryStep) {
    const { onExhausted, store } = this.opts;
    const last = store.runs.list(wo.id).at(-1)!;
    if (!onExhausted || this.reported.has(last.runId) || (this.heldUntil.get(wo.id) ?? 0) > this.now()) return false;
    this.reported.add(last.runId);
    const job = onExhausted({
      kind: 'recovery_exhausted', appId: wo.appId, workOrderId: wo.id, threadId: wo.primaryThreadId, title: wo.title,
      targetRepoRoot: this.opts.resolveRepoRoot(wo.appId), worktreePath: wo.worktreePath, acpSessionId: wo.acpSessionId,
      accountSlot: wo.accountSlot, workerModel: wo.workerModel, error: wo.workerError?.trim() || '自动恢复未成功',
      fault: faultKey(wo.appId, step, wo.workerError), detail: this.earlierErrors(wo.id).join('\n'),
    }).catch(error => {
      this.opts.logger.warn('Self-heal could not take over', { workOrderId: wo.id, error: errMsg(error) });
      return false;
    }).then(accepted => {
      if (accepted) return;
      this.reported.delete(last.runId);
      this.hold(wo.id, 30 * MINUTE);
    }).finally(() => this.running.delete(wo.id));
    this.running.set(wo.id, { group: null, early: false, startedAt: this.now(), job });
    return true;
  }

  private readOrders(): StoppedOrder[] {
    const { store, appId, resolvePolicy } = this.opts;
    const policies = new Map<string, DispatchPolicyConfig>();
    return store.listOpenWorkOrders(appId).flatMap(wo => {
      if ((wo.status !== 'needs_human' && wo.status !== 'ready_review') || this.running.has(wo.id)) return [];
      const dispatch = policies.get(wo.appId) ?? resolvePolicy(wo.appId).dispatch;
      policies.set(wo.appId, dispatch);
      const order = readStopped(store, wo, dispatch, this.now(), stop => this.plan(wo, dispatch, stop));
      return order ? [order] : [];
    });
  }

  /** Whether one order is finding out if this cause is gone. Where the cause shows early, a run that lasts has answered that. */
  private trying(key: string) {
    const tries = [...this.running.values()].filter(entry => entry.group === key);
    return tries.length > 0 && !tries.some(entry => entry.early && entry.startedAt <= this.now() - PROBE_MS);
  }

  private isOpen(key: string, members: readonly StoppedOrder[]) {
    return (this.passed.get(key) ?? 0) > Math.max(...members.map(order => order.endedAt));
  }

  private blocked(order: StoppedOrder): BlockedReason | null {
    if (!this.opts.resolveRepoRoot(order.wo.appId)) return 'no_repository';
    const found = this.stopped.get(order.wo.id);
    if (found?.runId === order.stop.last.runId && (found.reason === 'edited' || found.reason === 'reverted')) return found.reason;
    const next = requestedStep(order);
    return typeof next === 'string' ? next : null;
  }

  /** Stopped orders by cause, the ones that need a person first. */
  faults(appId?: string): PipelineFault[] {
    const orders = this.readOrders().filter(isFault).map(order => ({ ...order, step: this.shown(order.step, order.dispatch) }));
    return [...groupByFault(orders)].filter(([, members]) => !appId || members.some(order => order.wo.appId === appId))
      .map(([key, members]) => describeFault(members, this.trying(key), order => this.blocked(order)))
      .sort((a, b) => Number(b.state === 'stopped') - Number(a.state === 'stopped') || b.orders.length - a.orders.length || a.since.localeCompare(b.since));
  }

  /** Record that a person wants these orders to continue. `runOnce` starts one of them, and the others follow once it gets past the cause. */
  resumeFault(id: string): PipelineFaultResumed | null {
    const members = [...groupByFault(this.readOrders().filter(isFault))].find(([key]) => faultId(key) === id)?.[1];
    if (!members) return null;
    const { store } = this.opts;
    const resumed: string[] = [];
    const blocked: PipelineFaultResumed['blocked'][number][] = [];
    store.atomic(() => {
      for (const order of members) {
        const { wo } = order;
        const reason = this.blocked(order);
        if (reason) {
          blocked.push({ id: wo.id, code: reason, message: BLOCKED[reason] });
          continue;
        }
        resumed.push(wo.id);
        this.heldUntil.delete(wo.id);
        if (!order.asked) {
          store.recordWorkOrderEvent({
            workOrderId: wo.id, kind: 'resume_requested', fromStatus: wo.status, toStatus: wo.status,
            model: null, accountSlot: null, costCny: null, acpSessionId: null, summary: null, error: null,
          });
        }
      }
    });
    return { resumed, blocked };
  }

  private due(): Due[] {
    const now = this.now();
    const found: Due[] = [];
    let escalated = false;
    for (const [key, members] of groupByFault(this.readOrders())) {
      const planned = members.flatMap(order => {
        const block = this.blocked(order);
        return (!block || block === 'checking') && order.step?.action && order.step.nextAt ? [Date.parse(order.step.nextAt)] : [];
      });
      const waiting = this.trying(key) && !this.isOpen(key, members);
      for (const order of members) {
        const { wo, dispatch, endedAt, step, asked, shared } = order;
        const block = this.blocked(order);
        const next = !asked || block ? null : requestedStep(order);
        if (next && typeof next === 'object') {
          if (!waiting) found.push({ wo, dispatch, endedAt, ...next, at: asked!.at, group: key, asked: true });
          continue;
        }
        if (!escalated && isExhausted(step)) escalated = this.escalate(wo, step);
        if (!step?.action || !step.nextAt || (shared && waiting) || (block && block !== 'checking')) continue;
        found.push({
          wo, dispatch, endedAt, step, at: shared ? Math.max(...planned) : Date.parse(step.nextAt),
          group: shared ? key : null, asked: false, person: false,
        });
      }
    }
    return found.filter(item => item.at <= now && (this.heldUntil.get(item.wo.id) ?? 0) <= now)
      .sort((a, b) => Number(b.asked) - Number(a.asked) || a.endedAt - b.endedAt);
  }

  /** Start at most one step. Calls from the reconciler and from a person take turns, so one cause never gets two first tries. */
  runOnce(): Promise<string | null> {
    const next = this.turn.then(() => this.startNext());
    this.turn = next.catch(() => {});
    return next;
  }

  /** The step continues in the background so that the reconcile cycle never waits for it. */
  private async startNext(): Promise<string | null> {
    const { store, workerManager, paused } = this.opts;
    if (paused()) return null;
    // The same check would fail for the rest of the group, and a fetch can be slow. Look again in the next cycle.
    const notReady = new Set<string>();
    for (const item of this.due()) {
      const { wo, step, dispatch, group, asked } = item;
      if (group && notReady.has(group)) continue;
      if (step.action === 'resume' || step.action === 'rebuild') {
        if (!workerManager.canStart(wo.appId, store)) continue;
        if (!asked && this.overDailyLimit(dispatch)) continue;
      }
      if (!await this.ready(item)) {
        this.hold(wo.id, 5 * MINUTE);
        if (group && !this.stopped.has(wo.id)) notReady.add(group);
        continue;
      }
      // The checks above took time. Someone may have acted on the order since.
      if (paused() || !sameExecution(wo, store.getWorkOrder(wo.id))) continue;
      const job = this.execute(item).catch(error => {
        this.hold(wo.id, 10 * MINUTE);
        this.opts.logger.warn('Automatic recovery could not start', { workOrderId: wo.id, action: step.action, error: errMsg(error) });
      }).finally(() => {
        this.running.delete(wo.id);
        if (group && this.gotPast(wo.id, dispatch)) this.passed.set(group, this.now());
      });
      this.running.set(wo.id, { group, early: EARLY_CAUSES.has(step.cause), startedAt: this.now(), job });
      this.opts.logger.info('Automatic recovery started', { workOrderId: wo.id, action: step.action, cause: step.cause, attempt: step.attempt + 1, asked });
      return wo.id;
    }
    return null;
  }

  /** Only a run that ended without any fault proves that the cause is gone. A cancelled one proves nothing. */
  private gotPast(id: string, dispatch: DispatchPolicyConfig) {
    const { store } = this.opts;
    const wo = store.getWorkOrder(id);
    const last = store.runs.list(id).at(-1);
    return Boolean(wo && last?.endedAt && last.status !== 'cancelled' && last.ownerKind !== 'rex' && !readStop(store, wo, dispatch));
  }

  async settle() { await Promise.all([...this.running.values()].map(entry => entry.job)); }

  private async ready(item: Due) {
    const { wo, step, endedAt, asked } = item;
    const repoRoot = this.opts.resolveRepoRoot(wo.appId);
    if (!repoRoot) return false;
    const exec = this.opts.execCmd ?? defaultExecCmd;
    const repo = new Git(repoRoot, exec);
    const reason = wo.worktreePath && await changedSince(new Git(wo.worktreePath, exec), endedAt + SETTLE_MS) ? 'edited' as const
      : await this.takenBack(item, repo);
    if (reason) {
      this.stopped.set(wo.id, { runId: this.opts.store.runs.list(wo.id).at(-1)!.runId, reason });
      return false;
    }
    this.stopped.delete(wo.id);
    if (asked || step.state !== 'waiting_main' || this.now() >= endedAt + MAIN_WAIT_MS) return true;
    const target = await resolveLatestMainTarget(repo, await repo.main(await repo.branch() ?? ''));
    return Boolean(target) && await lastMoved(repo, target!.ref) > endedAt;
  }

  /** Someone reverted what this order already merged. Publishing or writing it again would overrule them. */
  private async takenBack({ wo }: Due, repo: Git): Promise<'reverted' | null> {
    const merged = readWorkOrderCycleHistory(this.opts.store, wo.id).currentCycleDeliveries.findLast(d => d.merged);
    const head = readDeploymentReceipt(merged?.receipt ?? null)?.head ?? /^head=([0-9a-f]{40,64})/.exec(merged?.receipt ?? '')?.[1];
    if (!head) return null;
    const target = await resolveLatestMainTarget(repo, await repo.main(await repo.branch() ?? ''));
    return target && await liveRevisionMatch(repo, head, target.sha) === 'reverted' ? 'reverted' : null;
  }

  private async execute({ wo, step, dispatch, person }: Due) {
    const { store, workerManager } = this.opts;
    const action = { ...this.opts, workOrderId: wo.id };
    const output = failedOutputSince(this.opts.homeDir, wo.id, store.runs.list(wo.id).at(-1)!.startedAt);
    const work = (trigger: 'recover' | 'rebuild' | 'retry', note = wo.workerError ?? '') => triggerWorkOrderAcpWorker({
      ...action, workerManager, trigger, prompt: recoveryPrompt(note, trigger === 'rebuild' ? this.earlierErrors(wo.id) : [], output),
      ...(step.heavy ? { model: selectWorkerModel(dispatch, { track: wo.track, workerTier: 'heavy' }) } : {}),
    });
    if (step.action === 'split') {
      const { planHash } = wo.splitPlan!;
      try {
        await splitWorkOrderAction({
          ...action, workerManager, action: 'apply', expectedPlanHash: planHash,
          idempotencyKey: `recover:${wo.id}:${planHash}`, dispatch: true, background: true,
        });
      } catch (error) {
        await work('recover', `拆分方案无法执行：${errMsg(error)}。请直接完成本单，或给出可执行的方案。`);
      }
      return;
    }
    if (step.action === 'ship' && (step.cause === 'deploy_unknown' || await this.sameCandidate(wo))) {
      const before = store.runs.list(wo.id).length;
      const shipped = await shipWorkOrderAction({ ...action, trigger: person ? 'manual' : 'recover', republish: step.republish, waitForLock: true });
      if (!shipped.ok && store.runs.list(wo.id).length === before) throw new Error(shipped.message);
      return;
    }
    await work(person ? 'retry' : step.action === 'rebuild' ? 'rebuild' : 'recover');
  }

  /** Reviews and checks passed on this exact commit. Anything else needs a new run. */
  private async sameCandidate(wo: WorkOrderRecord) {
    const candidate = this.opts.store.deliveries.latest(this.opts.store.runs.list(wo.id).at(-1)!)?.candidateSha;
    if (!candidate || !wo.worktreePath) return false;
    return await new Git(wo.worktreePath, this.opts.execCmd ?? defaultExecCmd).cleanHead(sanitizeWorktreeBranch(wo.id)) === candidate;
  }

  private earlierErrors(id: string) {
    const runs = this.opts.store.runs.list(id);
    const chain = runs.slice(Math.max(0, runs.findLastIndex(run => !isAutomaticRun(run))));
    return chain.flatMap(run => run.error ? [run.error.split('\n', 1)[0]!.slice(0, 200)] : []);
  }
}

/** Recovery had its chances, or the environment refused. An outage, a person's edit, a revert or an empty budget is no fault of Shipbox. */
function isExhausted(step: RecoveryStep | null): step is RecoveryStep {
  return step?.state === 'stopped' && !WAITING_CAUSES.has(step.cause) && (step.reason === 'attempts' || step.reason === 'environment');
}

function recoveryPrompt(note: string, earlier: readonly string[], output: string | null) {
  return [
    note && `上次处理停在：${note.slice(0, 600)}`,
    output && `失败命令的完整输出在 ${output}，先从里面找到真正失败的那一步。`,
    earlier.length > 1 && `之前几次的结果：\n${[...new Set(earlier)].map(line => '- ' + line).join('\n')}`,
    '先核对 git status、分支上的提交、还在运行的检查，以及之前已经对外执行的操作（数据迁移、发送消息、创建资源）。已经做过的不要重复执行。',
    earlier.length ? '' : '保留已有成果，只做没完成的部分。',
    OWNER_DECISION_RULE,
  ].filter(Boolean).join('\n');
}

/** When a ref last moved in this checkout. A fetch that brings nothing new does not count. */
async function lastMoved(git: Git, ref: string) {
  const entry = await git.output('log', '-g', '-1', '--date=unix', '--format=%gd', ref, '--');
  return Number(/@\{(\d+)\}/.exec(entry ?? '')?.[1] ?? 0) * 1000;
}

async function changedSince(git: Git, since: number) {
  if (!await git.rev().catch(() => null)) return false;
  if (await lastMoved(git, 'HEAD') > since) return true;
  const status = await git.output('status', '--porcelain', '-z', '--untracked-files=all');
  return (status ?? '').split('\0').some(entry => {
    const file = entry.length > 3 && statSync(path.join(git.cwd, entry.slice(3)), { throwIfNoEntry: false });
    return Boolean(file && file.mtimeMs > since);
  });
}

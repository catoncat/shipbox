import { statSync } from 'node:fs';
import path from 'node:path';
import type { WorkOrderRecovery, WorkOrderRecoveryStop } from './client';
import { readDeploymentReceipt } from './deployment-receipt';
import { PRODUCT_DECISION_RULE } from './deploy-repair';
import { errMsg } from './env';
import { defaultExecCmd } from './exec';
import type { AcpWorkerManager } from './plugin-acp-worker';
import { selectWorkerModel } from './policy';
import { DAILY_BUDGET_FACTOR, faultKey, isAutomaticRun, WAITING_CAUSES, planRecovery, recoveryView, sharedCause, type RecoveryStep } from './recovery-plan';
import { liveRevisionMatch } from './ship-execute';
import type { DispatchPolicyConfig, ResolvedDaemonPolicy, SelfHealIncident, WorkOrderRecord } from './types';
import { shipWorkOrderAction, splitWorkOrderAction, triggerWorkOrderAcpWorker, type OrderAction } from './work-order-actions';
import { readWorkOrderCycleHistory, sameExecution } from './work-order-state';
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

interface Due {
  readonly wo: WorkOrderRecord;
  readonly step: RecoveryStep;
  readonly dispatch: DispatchPolicyConfig;
  readonly endedAt: number;
  readonly group: string | null;
  at: number;
}

/** Orders that failed for the same outside reason share one wait. */
function sharedGroup(wo: WorkOrderRecord, step: RecoveryStep, dispatch: DispatchPolicyConfig) {
  if (!sharedCause(step)) return null;
  return step.cause === 'network' || step.cause === 'main_broken'
    ? `${wo.appId}:${step.cause}` : `runner:${wo.workerRunner ?? dispatch.runner}`;
}

export class WorkRecovery {
  private readonly running = new Map<string, { group: string | null; startedAt: number; job: Promise<void> }>();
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
    const { store, resolvePolicy } = this.opts;
    const last = store.runs.list(wo.id).at(-1);
    const view = recoveryView(this.plan(wo, resolvePolicy(wo.appId).dispatch));
    const found = this.stopped.get(wo.id);
    return view?.action && found && found.runId === last?.runId
      ? { ...view, state: 'stopped', action: null, nextAt: null, reason: found.reason } : view;
  }

  /** A repair of Shipbox gives each stopped order with that fault one more run. */
  private plan(wo: WorkOrderRecord, dispatch: DispatchPolicyConfig): RecoveryStep | null {
    const { store, repairedAt } = this.opts;
    const step = planRecovery(store, wo, dispatch, this.now());
    if (!repairedAt || !isExhausted(step)) return step;
    const at = repairedAt(faultKey(wo.appId, step, wo.workerError));
    const endedAt = Date.parse(store.runs.list(wo.id).at(-1)!.endedAt!);
    const { reason: _reason, ...rest } = step;
    return at && at > endedAt ? { ...rest, state: 'scheduled', action: 'resume', nextAt: new Date(at).toISOString() } : step;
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
    this.running.set(wo.id, { group: null, startedAt: this.now(), job });
    return true;
  }

  private due(): Due[] {
    const { store, appId, resolvePolicy } = this.opts;
    const now = this.now();
    const policies = new Map<string, DispatchPolicyConfig>();
    const found: Due[] = [];
    let escalated = false;
    for (const wo of store.listOpenWorkOrders(appId)) {
      if (wo.status !== 'needs_human' && wo.status !== 'ready_review') continue;
      if (this.running.has(wo.id)) continue;
      const dispatch = policies.get(wo.appId) ?? resolvePolicy(wo.appId).dispatch;
      policies.set(wo.appId, dispatch);
      const step = this.plan(wo, dispatch);
      if (!escalated && isExhausted(step)) escalated = this.escalate(wo, step);
      if (!step?.action || !step.nextAt) continue;
      found.push({
        wo, step, dispatch, at: Date.parse(step.nextAt), group: sharedGroup(wo, step, dispatch),
        endedAt: Date.parse(store.runs.list(wo.id).at(-1)!.endedAt!),
      });
    }
    const latest = new Map<string, number>();
    for (const { group, at } of found) if (group) latest.set(group, Math.max(at, latest.get(group) ?? 0));
    for (const item of found) if (item.group) item.at = latest.get(item.group)!;
    const probing = new Set([...this.running.values()].filter(entry => entry.startedAt > now - PROBE_MS).map(entry => entry.group));
    return found.filter(item => item.at <= now && (this.heldUntil.get(item.wo.id) ?? 0) <= now
      && !(item.group && probing.has(item.group))).sort((a, b) => a.endedAt - b.endedAt);
  }

  /** Start at most one step. It continues in the background so that the reconcile cycle never waits for it. */
  async runOnce(): Promise<string | null> {
    const { store, workerManager, paused } = this.opts;
    if (paused()) return null;
    const since = new Date(this.now() - 24 * 60 * MINUTE).toISOString();
    let spent: number | undefined;
    // The same check would fail for the rest of the group, and a fetch can be slow. Look again in the next cycle.
    const notReady = new Set<string>();
    for (const item of this.due()) {
      const { wo, step, dispatch, group } = item;
      if (group && notReady.has(group)) continue;
      if (step.action === 'resume' || step.action === 'rebuild') {
        if (!workerManager.canStart(wo.appId, store)) continue;
        spent ??= store.runs.automaticCostSince(since);
        if (spent >= dispatch.recoverBudgetCny * DAILY_BUDGET_FACTOR) continue;
      }
      if (!await this.ready(item)) {
        this.hold(wo.id, 5 * MINUTE);
        if (group) notReady.add(group);
        continue;
      }
      // The checks above took time. Someone may have acted on the order since.
      if (paused() || !sameExecution(wo, store.getWorkOrder(wo.id))) continue;
      const job = this.execute(item).catch(error => {
        this.hold(wo.id, 10 * MINUTE);
        this.opts.logger.warn('Automatic recovery could not start', { workOrderId: wo.id, action: step.action, error: errMsg(error) });
      }).finally(() => this.running.delete(wo.id));
      this.running.set(wo.id, { group, startedAt: this.now(), job });
      this.opts.logger.info('Automatic recovery started', { workOrderId: wo.id, action: step.action, cause: step.cause, attempt: step.attempt + 1 });
      return wo.id;
    }
    return null;
  }

  async settle() { await Promise.all([...this.running.values()].map(entry => entry.job)); }

  private async ready(item: Due) {
    const { wo, step, endedAt } = item;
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
    if (step.state !== 'waiting_main' || this.now() >= endedAt + MAIN_WAIT_MS) return true;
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

  private async execute({ wo, step, dispatch }: Due) {
    const { store, workerManager } = this.opts;
    const action = { ...this.opts, workOrderId: wo.id };
    const work = (trigger: 'recover' | 'rebuild', note = wo.workerError ?? '') => triggerWorkOrderAcpWorker({
      ...action, workerManager, trigger, prompt: recoveryPrompt(note, trigger === 'rebuild' ? this.earlierErrors(wo.id) : []),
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
      const shipped = await shipWorkOrderAction({ ...action, trigger: 'recover', republish: step.republish, waitForLock: true });
      if (!shipped.ok && store.runs.list(wo.id).length === before) throw new Error(shipped.message);
      return;
    }
    await work(step.action === 'rebuild' ? 'rebuild' : 'recover');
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

function recoveryPrompt(note: string, earlier: readonly string[]) {
  return [
    note && `上次处理停在：${note.slice(0, 600)}`,
    earlier.length > 1 && `之前几次的结果：\n${[...new Set(earlier)].map(line => '- ' + line).join('\n')}`,
    '先核对 git status、分支上的提交、还在运行的检查，以及之前已经对外执行的操作（数据迁移、发送消息、创建资源）。已经做过的不要重复执行。',
    earlier.length ? '' : '保留已有成果，只做没完成的部分。',
    PRODUCT_DECISION_RULE,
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

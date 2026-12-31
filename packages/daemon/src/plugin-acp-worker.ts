import { planWorker } from './model-plan';
import type { GlobalShipboxConfig } from '@shipbox/core';
import { resolveWorkerModel, WorkerAccounts, type WorkerOptions } from './acp-worker-accounts';
import { launchAndWatchDetachedSidecar, runAcpWorker } from './acp-worker-run';
import type { CliRunnerSpawnFn } from './agent-runner';
import { errMsg, resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import type { ExecutionResolverFn } from './execution';
import type { InboxAdminClient } from './inbox-client';
import { resolvePolicyForApp } from './policy';
import { resolveRepoRootForApp } from './repo';
import type { InstalledSkill } from './skills';
import type {
  AgentRunnerKind, DaemonEvent, DaemonLocalConfig, DaemonLogger, DaemonPlugin, DaemonPluginContext,
  DaemonStoreApi, DispatchResult, OwnerLanguage, SelfHealIncidentHandler, TriageDecision, WorkerLiveProgress, WorkerTier, WorkOrderRecord, WorkOrderRoundTrigger,
} from './types';
import {
  claimWorkOrderExecution, isTerminalWorkOrderStatus, transitionWorkOrder, updateWorkOrderMetadata,
} from './work-order-transitions';
import { CANCELLED_ERROR_TEXT } from './resolution';
import { cleanupWorkOrderWorktreeIfSafe } from './worker-result';
import {
  liveProgress, workerResult, WorkOrderCancelledError, WorkOrderHandedOffError, WorkerProgressTracker,
  type AcpWorkerRunResult, type CancelWorkOrderResult,
} from './worker-runtime';
import {
  getLiveSidecarWorker, isSidecarPublishing, listLiveSidecarWorkers, matchesSidecarOwner, signalSidecarWorker, type DetachedWorkerConfig,
} from './worker-sidecar';
import { WorkerSlots } from './worker-slots';
import { capturePartialWorktreeSummary } from './worktree';

export type { AcpWorkerRunResult };
export { resolveWorktreePath } from './worktree';

export interface AcpWorkerManagerOptions {
  readonly store?: DaemonStoreApi;
  readonly maxConcurrentWorkers?: number; readonly homeDir?: string; readonly agyBin?: string;
  readonly runner?: AgentRunnerKind; readonly runnerCommand?: string | null;
  readonly execCmd?: ExecCmdFn; readonly spawnImpl?: CliRunnerSpawnFn;
  readonly inbox?: InboxAdminClient | null;
  readonly logger?: DaemonLogger; readonly promptTimeoutMs?: number; readonly idleTimeoutMs?: number; readonly orphanedTaskSettleMs?: number; readonly killGraceMs?: number;
  readonly allowAutoShip?: boolean; readonly autoRecover?: boolean; readonly autoReplyNeedsInfo?: boolean; readonly shipCommand?: string | null;
  readonly deploymentCheckCommand?: string | null;
  readonly verifyCommand?: string | null; readonly bootstrapCommand?: string | null; readonly generateCommand?: string | null; readonly afterMergeCommand?: string | null; readonly language?: OwnerLanguage;
  readonly reviewRunner?: AgentRunnerKind; readonly resumeWorkerSession?: string;
  readonly resumeAccountSlot?: number | null;
  readonly highRiskReview?: boolean; readonly highRiskReviewModel?: string;
  readonly skillsCatalog?: readonly InstalledSkill[];
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly onIncident?: SelfHealIncidentHandler;
  readonly detachedWorkers?: DetachedWorkerConfig | false;
}

export interface StartWorkOrderAcpWorkerOptions extends Omit<AcpWorkerManagerOptions, 'maxConcurrentWorkers'> {
  readonly repoRoot: string; readonly store: DaemonStoreApi; readonly logger: DaemonLogger;
  readonly workerModel?: string; readonly workerTier?: WorkerTier; readonly operatorPrompt?: string; readonly replyOnShip?: boolean;
  readonly trigger?: WorkOrderRoundTrigger;
}

export interface AcpWorkerPluginOptions extends AcpWorkerManagerOptions {
  readonly loadGlobalConfig: () => GlobalShipboxConfig; readonly loadDaemonConfig: () => DaemonLocalConfig;
  readonly workspaceSearchDirs?: readonly string[]; readonly dryRun?: boolean;
  readonly awaitCompletion?: boolean; readonly workerManager?: AcpWorkerManager;
}

interface WorkerJob {
  readonly owner: WorkOrderRecord;
  readonly controller: AbortController;
  readonly done: Promise<AcpWorkerRunResult>;
  readonly progress: WorkerProgressTracker;
}

const defined = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, value]) => value !== undefined)) as Partial<T>;

export class AcpWorkerManager {
  private readonly slots: WorkerSlots;
  private disposed = false;
  private readonly jobs = new Map<string, WorkerJob>();
  private readonly sidecarHome?: string;
  private readonly rexHandoffs = new Set<string>();
  private readonly accounts = new WorkerAccounts();

  constructor(private readonly opts: AcpWorkerManagerOptions = {}) {
    if (opts.detachedWorkers) this.sidecarHome = resolveHomeDir(opts.homeDir);
    this.slots = new WorkerSlots(opts.maxConcurrentWorkers, this.sidecarHome);
  }

  private liveSidecar(id: string, store = this.opts.store) {
    return this.sidecarHome ? getLiveSidecarWorker(this.sidecarHome, id, store) : null;
  }

  private liveSidecars(): ReturnType<typeof listLiveSidecarWorkers> {
    return this.sidecarHome ? listLiveSidecarWorkers(this.sidecarHome, this.opts.store) : new Map();
  }

  getInProcessActiveWorkOrderIds(): string[] {
    return [...this.jobs.values()].filter(job => job.progress.current).map(job => job.owner.id);
  }

  getLiveSidecarWorkOrderIds(): string[] {
    return [...this.liveSidecars().keys()];
  }

  beginRexHandoff(workOrderId: string): () => void {
    if (this.rexHandoffs.has(workOrderId)) throw new Error('正在转交 Rex，请稍候');
    this.rexHandoffs.add(workOrderId);
    return () => this.rexHandoffs.delete(workOrderId);
  }
  isRunning(workOrderId: string, store = this.opts.store): boolean {
    if (this.rexHandoffs.has(workOrderId)) return true;
    const job = this.jobs.get(workOrderId);
    if (job && (job.progress.current || !store || store.getWorkOrder(workOrderId)?.activeRunId === job.owner.activeRunId)) return true;
    return this.liveSidecar(workOrderId, store) !== null;
  }
  getActiveWorkOrderIds(): string[] {
    return [...new Set([...this.getInProcessActiveWorkOrderIds(), ...this.getLiveSidecarWorkOrderIds()])];
  }
  private jobProgress(job?: WorkerJob): WorkerLiveProgress | null {
    const progress = job?.progress.current;
    if (!progress) return null;
    const reason = progress.phase === 'queued' && this.slots.queueReason(job.owner.activeRunId);
    const live = liveProgress(progress);
    return reason ? { ...live, queueReason: reason, lastActivity: null } : live;
  }
  getProgress(workOrderId: string): WorkerLiveProgress | null {
    const current = this.jobProgress(this.jobs.get(workOrderId));
    if (current) return current;
    const record = this.liveSidecar(workOrderId);
    return record ? liveProgress(record) : null;
  }
  listProgress(): Readonly<Record<string, WorkerLiveProgress>> {
    const out: Record<string, WorkerLiveProgress> = {};
    for (const [id, job] of this.jobs) {
      const progress = this.jobProgress(job);
      if (progress) out[id] = progress;
    }
    for (const [id, record] of this.liveSidecars()) out[id] ??= liveProgress(record);
    return out;
  }

  canStart(appId: string, store: DaemonStoreApi): boolean {
    return !this.disposed && this.slots.hasRoom(appId, store);
  }

  setMaxConcurrentWorkers(next: number, perApp?: DaemonLocalConfig['perApp']): void {
    this.slots.configure(next, perApp);
  }

  async cancelWorkOrder(id: string, store: DaemonStoreApi): Promise<CancelWorkOrderResult> {
    const job = this.jobs.get(id);
    const home = this.sidecarHome;
    const sidecar = this.liveSidecar(id, store);
    const expectedEpoch = job?.owner.executionEpoch ?? sidecar?.executionEpoch;
    const cancelled = store.atomic(() => {
      const wo = store.getWorkOrder(id);
      if (!wo?.activeRunId || wo.executionEpoch !== expectedEpoch || wo.manualControl) return null;
      const run = store.runs.get(wo.activeRunId);
      if (run?.ownerKind !== 'acp' && run?.ownerKind !== 'sidecar') return null;
      const delivery = store.deliveries.latest(run);
      const irreversible = delivery?.status === 'deploying' || delivery?.pushed || delivery?.deployed;
      const error = irreversible
        ? '已中止后续操作。已经发出的发布命令无法撤回，发布结果会保留在交付记录中。'
        : CANCELLED_ERROR_TEXT;
      const order = transitionWorkOrder(store, {
        id, appId: wo.appId, title: wo.title, track: wo.track, status: 'needs_human', workerError: error,
      }, { expectedEpoch, cancelled: true });
      return { order, irreversible, error };
    });

    // A sidecar may receive SIGTERM after its parent already revoked the same execution.
    job?.controller.abort(new WorkOrderCancelledError());
    if (!cancelled) {
      const workOrder = store.getWorkOrder(id);
      return { cancelled: false, workOrder, message: workOrder ? '工单当前未在运行' : '未找到工单 ' + id };
    }
    const { order, irreversible, error } = cancelled;
    if (irreversible) return { cancelled: true, workOrder: order, message: error };
    const stopped = !home || !sidecar || sidecar.executionEpoch !== expectedEpoch || await signalSidecarWorker(home, sidecar, 'SIGTERM');
    if (job) await Promise.race([job.done.catch(() => {}), Bun.sleep(1000)]);
    if (!stopped || (job && this.jobs.get(id) === job)) {
      return { cancelled: true, workOrder: order, message: '已撤销执行权，后台任务仍在停止中。' };
    }
    const summary = order.worktreePath
      ? await capturePartialWorktreeSummary(order.worktreePath, this.opts.execCmd ?? defaultExecCmd) : null;
    const workOrder = store.atomic(() => {
      const latest = store.getWorkOrder(id);
      if (!summary || latest?.executionEpoch !== order.executionEpoch || latest.workerError !== error) return latest;
      return updateWorkOrderMetadata(store, id, { workerSummary: summary }, order.executionEpoch);
    });
    return { cancelled: true, workOrder, message: '已中止工单 ' + id + ' 的运行' };
  }

  async handoffWorkOrderToRex(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    const home = this.sidecarHome;
    // Check disk without filtering by current run so a lingering stale sidecar cannot race with Rex.
    const sidecar = home ? getLiveSidecarWorker(home, id) : null;
    if (!job && !sidecar) return false;
    const publishing = job?.progress.current?.phase === 'shipping'
      || (sidecar ? isSidecarPublishing(this.opts.store, sidecar) : false);
    if (publishing) {
      throw new Error('正在发布，请完成后再接管');
    }
    job?.controller.abort(new WorkOrderHandedOffError());
    const busy = '后台任务尚未停止，请稍后再接管';
    if (home && sidecar) {
      const currentOwner = this.opts.store ? matchesSidecarOwner(sidecar, this.opts.store.getWorkOrder(id)) : true;
      const stopped = await signalSidecarWorker(home, sidecar, currentOwner ? 'SIGUSR1' : 'SIGTERM');
      if (!stopped) throw new Error(busy);
    }
    if (job) await Promise.race([job.done.catch(() => {}), Bun.sleep(2500)]);
    if (this.jobs.has(id) || (home && getLiveSidecarWorker(home, id))) throw new Error(busy);
    return true;
  }

  async runWorkOrder(wo: WorkOrderRecord, input: StartWorkOrderAcpWorkerOptions): Promise<AcpWorkerRunResult> {
    if (this.disposed) throw new Error('AcpWorkerManager disposed');
    const { id } = wo;
    const { store } = input;
    if (this.isRunning(id, store)) return workerResult(store.getWorkOrder(id) ?? wo, 'already_running');
    const homeDir = resolveHomeDir(input.homeDir ?? this.opts.homeDir);
    const runner = input.runner ?? this.opts.runner ?? 'agy-acp';
    const workerModel = resolveWorkerModel(runner, input.workerModel, wo.track);
    const opts: WorkerOptions = {
      ...this.opts, ...defined(input), store, logger: input.logger, repoRoot: input.repoRoot, homeDir, runner, workerModel,
    };
    const config = this.opts.detachedWorkers;
    const detached = config && !opts.spawnImpl && !opts.execCmd;
    const owner = store.atomic(() => {
      const current = store.getWorkOrder(id);
      if (!current || current.activeRunId || current.manualControl || isTerminalWorkOrderStatus(current.status)
        || wo.executionEpoch !== current.executionEpoch) return null;
      return claimWorkOrderExecution(store, id, {
        expectedEpoch: wo.executionEpoch, ownerKind: detached ? 'sidecar' : 'acp', trigger: input.trigger ?? 'initial',
        status: 'queued', workerModel, workerRunner: runner, acpSessionId: null, sessionRef: null, accountSlot: null,
        ...(current.workerTier ? {} : { workerTier: input.workerTier ?? 'standard' }),
      });
    });
    if (!owner) return workerResult(store.getWorkOrder(id) ?? wo, 'already_running');

    const controller = new AbortController();
    const { signal } = controller;
    const progress = new WorkerProgressTracker(id, workerModel);
    const acquire = () => this.slots.acquire(owner, store, signal);
    const release = () => this.slots.release(owner);
    const task = detached
      ? launchAndWatchDetachedSidecar({
        wo: owner, opts, config, signal, isDisposed: () => this.disposed,
        acquireSlot: acquire,
        onSpawned: () => { progress.current = null; },
      }).finally(release)
      : runAcpWorker({
        wo: owner, opts, signal, accounts: this.accounts, progress,
        acquireSlot: async () => { await acquire(); return release; },
      });
    const done = task.finally(() => {
      if (this.jobs.get(id)?.controller !== controller) return;
      this.jobs.delete(id);
    });
    this.jobs.set(id, { owner, controller, done, progress });
    return done;
  }

  async drain(): Promise<void> {
    while (this.jobs.size || this.getLiveSidecarWorkOrderIds().length) {
      if (this.jobs.size) await Promise.allSettled([...this.jobs.values()].map(job => job.done));
      else await Bun.sleep(250);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    // For a spawned sidecar this only stops the parent watching it.
    for (const job of this.jobs.values()) job.controller.abort(new Error('AcpWorkerManager disposed'));
    await Promise.allSettled([...this.jobs.values()].map(job => job.done));
  }
}

export function createAcpWorkerPlugin(options: AcpWorkerPluginOptions): DaemonPlugin {
  const homeDir = options.homeDir ?? resolveHomeDir();
  const manager = options.workerManager ?? new AcpWorkerManager(options);
  return {
    name: 'acp-worker',
    async dispatch(decision: TriageDecision, ev: DaemonEvent, ctx: DaemonPluginContext): Promise<DispatchResult | void> {
      if (decision.route !== 'auto_acp') return;
      if (ctx.dryRun || options.dryRun) return { outcome: 'dry_run', workOrderId: decision.workOrderId };
      const daemonConfig = options.loadDaemonConfig();
      const { dispatch, triage } = resolvePolicyForApp(daemonConfig, ev.appId);
      const repoRoot = decision.repoRoot ?? resolveRepoRootForApp(ev.appId, {
        globalConfig: options.loadGlobalConfig(), daemonConfig, store: ctx.store, homeDir, workspaceSearchDirs: options.workspaceSearchDirs,
      });
      if (!repoRoot) return { outcome: 'recorded_only', workOrderId: decision.workOrderId };
      const wo = ctx.store.getWorkOrder(decision.workOrderId) ?? transitionWorkOrder(ctx.store, {
        id: decision.workOrderId, appId: ev.appId, title: decision.title, status: decision.status, track: decision.track,
        primaryThreadId: ev.threadId, threadIds: [ev.threadId], triageRoute: decision.route,
        injectedSkills: decision.injectedSkills ?? [],
      });
      if (wo.manualControl || wo.activeRunId || isTerminalWorkOrderStatus(wo.status) || manager.isRunning(wo.id, ctx.store)) return { outcome: 'recorded_only', workOrderId: wo.id };
      const plan = planWorker(dispatch, wo);
      const running = manager.runWorkOrder(wo, {
        ...dispatch, repoRoot, trigger: decision.trigger,
        ...plan, workerModel: decision.workerModel ?? plan.workerModel,
        promptTimeoutMs: dispatch.workerTimeoutMs,
        autoReplyNeedsInfo: triage.autoReplyNeedsInfo,
        ...defined(options), homeDir, store: ctx.store, logger: ctx.logger,
      });
      if (options.awaitCompletion) {
        const res = await running;
        return { outcome: 'acp_completed', workOrderId: wo.id, sessionRef: res.acpSessionId };
      }
      void running.catch(err =>
        ctx.logger.error('Background ACP worker error', { workOrderId: wo.id, error: errMsg(err) }),
      );
      return { outcome: 'acp_started', workOrderId: wo.id };
    },
    async onShipped(wo: WorkOrderRecord, ctx: DaemonPluginContext): Promise<void> {
      if (ctx.dryRun || options.dryRun || !wo.worktreePath) return;
      const repoRoot = resolveRepoRootForApp(wo.appId, {
        globalConfig: options.loadGlobalConfig(), daemonConfig: options.loadDaemonConfig(),
        store: ctx.store, homeDir, workspaceSearchDirs: options.workspaceSearchDirs,
      });
      if (!repoRoot) return;
      await cleanupWorkOrderWorktreeIfSafe(wo, { repoRoot, store: ctx.store, homeDir, execCmd: options.execCmd, logger: ctx.logger });
    },
  };
}

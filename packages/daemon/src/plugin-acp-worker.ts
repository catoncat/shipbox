import type { GlobalShipboxConfig } from '@shipbox/core';
import { loadDaemonGlobalConfig, resolveHomeDir } from './env';
import { AcpRpcClient, isAcpAuthRequiredError, type AcpPromptResult, type AcpSpawnFn } from './acp-client';
import { runCliAgentPrompt, type CliRunnerSpawnFn } from './agent-runner';
import type { ConflictResolvePromptRunner } from './conflict-resolve';
import type { DeployGateRepairRunner } from './deploy-repair';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import {
  classifyModelFamily, detectAcpSoftFailure, QuotaExhaustedError, resolveExecution,
  type ExecutionResolverFn, type ResolvedExecution,
} from './execution';
import { DEFAULT_HIGH_RISK_REVIEW_MODEL, type RiskReviewPromptRunner } from './risk-review';
import type { InboxAdminClient } from './plugin-acp-triage';
import { resolveRepoRootForApp } from './repo';
import {
  DEFAULT_AMP_ORB_MODEL, DEFAULT_MAX_CONCURRENT_WORKERS, DEFAULT_WORKER_IDLE_TIMEOUT_MS, DEFAULT_WORKER_MODELS,
  DEFAULT_WORKER_ORPHANED_TASK_SETTLE_MS, DEFAULT_WORKER_TIMEOUT_MS, MAX_CONCURRENT_WORKERS_LIMIT, resolvePolicyForApp,
  selectWorkerModel,
} from './policy';
import { discoverInstalledSkills, type InstalledSkill } from './skills';
import { emitSelfHealIncident } from './self-heal';
import type {
  AgentRunnerKind, DaemonEvent, DaemonLocalConfig, DaemonLogger, DaemonPlugin, DaemonPluginContext,
  DaemonStoreApi, DispatchResult, SelfHealIncidentHandler, TriageDecision, WorkerLivePhase, WorkerLiveProgress, WorkOrderRecord,
} from './types';
import { probeAgySessionActivity, probeCliRunnerActivity } from './worker-activity';
import {
  CANCELLED_ERROR_TEXT, cleanupWorkOrderWorktreeIfSafe, finalizeWorkerRun, persistWorkerFailure,
  prepareWorkerPromptContext, WorkOrderCancelledError, WorkOrderHandedOffError, WorkerProgressTracker,
  type AcpWorkerRunResult, type CancelWorkOrderResult,
} from './worker-prompt';
import {
  cancelDetachedSidecarWorkOrder, getLiveSidecarWorker, launchAndWatchDetachedSidecar, listLiveSidecarWorkers,
  sidecarRecordToLiveProgress, signalSidecarWorker, type DetachedWorkerConfig,
} from './worker-sidecar';
import { ensureWorktree, readGitHead, resolveWorktreePath, sanitizeWorktreeBranch } from './worktree';

export { detectAcpSoftFailure } from './execution';
export {
  buildWorkerPrompt, cleanupWorkOrderWorktreeIfSafe, extractNoCodeResolution,
  extractWorkerDeferToRequirement, extractWorkerQuestion,
  type AcpWorkerRunResult, type CancelWorkOrderResult, type WorkerDeferToRequirement,
} from './worker-prompt';
export { cleanupWorktreeIfSafe, resolveWorktreePath, type WorktreeCleanupResult } from './worktree';

export type WorkerAccountResolver = (
  modelId: string,
  opts?: {
    readonly bypassCache?: boolean; readonly fallbackGeminiModel?: string;
    readonly activeSlotCounts?: ReadonlyMap<number, number>; readonly excludeSlots?: ReadonlySet<number>;
  },
) => Promise<ResolvedExecution>;

export interface AcpWorkerManagerOptions {
  readonly maxConcurrentWorkers?: number; readonly homeDir?: string; readonly agyBin?: string;
  readonly runner?: AgentRunnerKind; readonly runnerCommand?: string | null;
  readonly execCmd?: ExecCmdFn; readonly spawnImpl?: AcpSpawnFn; readonly cliSpawnImpl?: CliRunnerSpawnFn;
  readonly inbox?: InboxAdminClient | null;
  readonly logger?: DaemonLogger; readonly promptTimeoutMs?: number; readonly idleTimeoutMs?: number; readonly orphanedTaskSettleMs?: number; readonly killGraceMs?: number;
  readonly allowAutoShip?: boolean; readonly autoReplyNeedsInfo?: boolean; readonly shipCommand?: string | null;
  readonly verifyCommand?: string | null; readonly bootstrapCommand?: string | null;
  readonly highRiskReview?: boolean; readonly highRiskReviewModel?: string;
  readonly skillsCatalog?: readonly InstalledSkill[];
  readonly accountResolver?: WorkerAccountResolver;
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly onIncident?: SelfHealIncidentHandler;
  readonly detachedWorkers?: DetachedWorkerConfig;
}

export interface StartWorkOrderAcpWorkerOptions extends Omit<AcpWorkerManagerOptions, 'maxConcurrentWorkers'> {
  readonly repoRoot: string; readonly store: DaemonStoreApi; readonly logger: DaemonLogger;
  readonly workerModel?: string; readonly operatorPrompt?: string; readonly replyOnShip?: boolean;
  readonly workerManager?: AcpWorkerManager;
}

export interface AcpWorkerPluginOptions extends AcpWorkerManagerOptions {
  readonly loadGlobalConfig: () => GlobalShipboxConfig; readonly loadDaemonConfig: () => DaemonLocalConfig;
  readonly workspaceSearchDirs?: readonly string[]; readonly dryRun?: boolean;
  readonly awaitCompletion?: boolean; readonly workerManager?: AcpWorkerManager;
}

const FALLBACK_MODEL_ENV = () => process.env.SHIPBOX_FALLBACK_MODEL?.trim() || null;
const UNSUPPORTED_MODEL_ERR_RE = /unknown model id|unsupported model|model not found|model\b[^.\n]*\bnot available|does not support model/i;

export class AcpWorkerManager {
  private readonly opts: AcpWorkerManagerOptions;
  private maxConcurrent: number;
  private disposed = false;
  private runningCount = 0;
  private waiters: Array<{ readonly workOrderId: string; readonly resolve: () => void; readonly reject: (err: Error) => void }> = [];
  private readonly activeJobs = new Map<string, Promise<AcpWorkerRunResult>>();
  private readonly sidecarWatchJobs = new Map<string, Promise<AcpWorkerRunResult>>();
  private readonly activeClients = new Set<AcpRpcClient>();
  private readonly activeClientByWo = new Map<string, AcpRpcClient>();
  private readonly activeAbortsByWo = new Map<string, AbortController>();
  private readonly progress = new WorkerProgressTracker();
  private readonly cancelledWoIds = new Set<string>();
  private readonly handedOffWoIds = new Set<string>();
  private readonly rexHandoffCounts = new Map<string, number>();
  private readonly activeSlotCounts = new Map<number, number>();
  private slotSelectChain: Promise<void> = Promise.resolve();

  constructor(options: AcpWorkerManagerOptions = {}) {
    this.opts = options;
    const rawMax = options.maxConcurrentWorkers ?? DEFAULT_MAX_CONCURRENT_WORKERS;
    this.maxConcurrent = Math.max(1, Math.min(MAX_CONCURRENT_WORKERS_LIMIT, Math.trunc(rawMax)));
  }

  private sidecarHome(): string | null {
    return this.opts.detachedWorkers?.enabled ? (this.opts.homeDir ?? resolveHomeDir()) : null;
  }

  getInProcessActiveWorkOrderIds(): string[] { return [...this.activeJobs.keys()]; }
  getLiveSidecarWorkOrderIds(): string[] {
    const home = this.sidecarHome();
    return home ? [...listLiveSidecarWorkers(home).keys()] : [];
  }
  beginRexHandoff(workOrderId: string): () => void {
    this.rexHandoffCounts.set(workOrderId, (this.rexHandoffCounts.get(workOrderId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.rexHandoffCounts.get(workOrderId) ?? 0;
      if (cur <= 1) this.rexHandoffCounts.delete(workOrderId);
      else this.rexHandoffCounts.set(workOrderId, cur - 1);
    };
  }
  isRunning(workOrderId: string): boolean {
    if (
      this.activeJobs.has(workOrderId)
      || this.sidecarWatchJobs.has(workOrderId)
      || this.handedOffWoIds.has(workOrderId)
      || this.cancelledWoIds.has(workOrderId)
      || (this.rexHandoffCounts.get(workOrderId) ?? 0) > 0
    ) return true;
    const home = this.sidecarHome();
    return home ? getLiveSidecarWorker(home, workOrderId) !== null : false;
  }
  getActiveWorkOrderIds(): string[] {
    return [...new Set([...this.activeJobs.keys(), ...this.sidecarWatchJobs.keys(), ...this.getLiveSidecarWorkOrderIds()])];
  }
  getMaxConcurrentWorkers(): number { return this.maxConcurrent; }
  getProgress(workOrderId: string): WorkerLiveProgress | null {
    const local = this.progress.get(workOrderId);
    if (local) return local;
    const home = this.sidecarHome();
    const rec = home ? getLiveSidecarWorker(home, workOrderId) : null;
    return rec ? sidecarRecordToLiveProgress(rec) : null;
  }
  listProgress(): Readonly<Record<string, WorkerLiveProgress>> {
    const out: Record<string, WorkerLiveProgress> = { ...this.progress.list() };
    const home = this.sidecarHome();
    if (home) {
      const nowMs = Date.now();
      for (const [id, rec] of listLiveSidecarWorkers(home)) {
        if (!out[id]) out[id] = sidecarRecordToLiveProgress(rec, nowMs);
      }
    }
    return out;
  }

  setMaxConcurrentWorkers(next: number): number {
    if (!Number.isFinite(next)) return this.maxConcurrent;
    this.maxConcurrent = Math.max(1, Math.min(MAX_CONCURRENT_WORKERS_LIMIT, Math.trunc(next)));
    this.pumpWaiters();
    return this.maxConcurrent;
  }

  private pumpWaiters(): void {
    while (!this.disposed && this.runningCount < this.maxConcurrent && this.waiters.length > 0) {
      this.runningCount += 1;
      this.waiters.shift()!.resolve();
    }
  }

  private acquireSlot(workOrderId: string): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('AcpWorkerManager disposed'));
    if (this.handedOffWoIds.has(workOrderId)) return Promise.reject(new WorkOrderHandedOffError());
    if (this.cancelledWoIds.has(workOrderId)) return Promise.reject(new WorkOrderCancelledError());
    if (this.runningCount < this.maxConcurrent) { this.runningCount += 1; return Promise.resolve(); }
    return new Promise<void>((resolve, reject) => { this.waiters.push({ workOrderId, resolve, reject }); });
  }

  private releaseSlot(): void {
    this.runningCount = Math.max(0, this.runningCount - 1);
    if (this.disposed) {
      const disposeErr = new Error('AcpWorkerManager disposed');
      for (const waiter of this.waiters.splice(0, this.waiters.length)) waiter.reject(disposeErr);
      return;
    }
    this.pumpWaiters();
  }

  private releaseAccountSlot(slot: number | null): void {
    if (slot === null) return;
    const cur = this.activeSlotCounts.get(slot) ?? 0;
    if (cur <= 1) this.activeSlotCounts.delete(slot);
    else this.activeSlotCounts.set(slot, cur - 1);
  }

  private async reserveAccount(
    resolveFn: (activeSlotCounts: ReadonlyMap<number, number>) => Promise<ResolvedExecution>,
  ): Promise<ResolvedExecution> {
    const prev = this.slotSelectChain;
    let unlock!: () => void;
    const gate = new Promise<void>(r => { unlock = r; });
    this.slotSelectChain = prev.catch(() => {}).then(() => gate);
    await prev.catch(() => {});
    try {
      const resolved = await resolveFn(new Map(this.activeSlotCounts));
      if (resolved.slot !== null && !resolved.exhausted && resolved.source !== 'exhausted') {
        this.activeSlotCounts.set(resolved.slot, (this.activeSlotCounts.get(resolved.slot) ?? 0) + 1);
      }
      return resolved;
    } finally {
      unlock();
    }
  }

  private async abortActiveWorkOrder(workOrderId: string, err: Error): Promise<void> {
    const waiterIdx = this.waiters.findIndex(w => w.workOrderId === workOrderId);
    if (waiterIdx >= 0) this.waiters.splice(waiterIdx, 1)[0]!.reject(err);
    const ac = this.activeAbortsByWo.get(workOrderId);
    if (ac) {
      this.activeAbortsByWo.delete(workOrderId);
      ac.abort();
    }
    const client = this.activeClientByWo.get(workOrderId);
    if (!client) return;
    this.activeClientByWo.delete(workOrderId);
    this.activeClients.delete(client);
    await client.dispose().catch(() => {});
  }
  async cancelWorkOrder(workOrderId: string, store: DaemonStoreApi): Promise<CancelWorkOrderResult> {
    const job = this.activeJobs.get(workOrderId);
    if (!job) {
      const home = this.sidecarHome();
      if (home) {
        this.cancelledWoIds.add(workOrderId);
        try {
          const sidecarRes = await cancelDetachedSidecarWorkOrder(home, workOrderId, store, CANCELLED_ERROR_TEXT);
          if (sidecarRes) return sidecarRes;
        } finally {
          this.cancelledWoIds.delete(workOrderId);
        }
      }
      const existing = store.getWorkOrder(workOrderId);
      return { cancelled: false, workOrder: existing, message: existing ? `工单 ${workOrderId} 当前未在运行` : `未找到工单 ${workOrderId}` };
    }
    this.cancelledWoIds.add(workOrderId);
    await this.abortActiveWorkOrder(workOrderId, new WorkOrderCancelledError());
    await job.catch(() => {});
    return { cancelled: true, workOrder: store.getWorkOrder(workOrderId), message: `已中止工单 ${workOrderId} 的运行` };
  }
  async handoffWorkOrderToRex(workOrderId: string): Promise<boolean> {
    const job = this.activeJobs.get(workOrderId);
    if (!job) {
      const home = this.sidecarHome();
      const sidecar = home ? getLiveSidecarWorker(home, workOrderId) : null;
      if (!sidecar || !home) {
        const watch = this.sidecarWatchJobs.get(workOrderId);
        if (!watch) return false;
        this.handedOffWoIds.add(workOrderId);
        try {
          await Promise.race([watch.catch(() => {}), Bun.sleep(2500)]);
          if (home) {
            const lateSidecar = getLiveSidecarWorker(home, workOrderId);
            if (lateSidecar && lateSidecar.phase !== 'shipping') {
              await signalSidecarWorker(home, workOrderId, 'SIGUSR1', 3000);
            }
          }
        } finally {
          this.handedOffWoIds.delete(workOrderId);
        }
        return true;
      }
      if (sidecar.phase === 'shipping') return false;
      this.handedOffWoIds.add(workOrderId);
      try {
        await signalSidecarWorker(home, workOrderId, 'SIGUSR1', 3000);
      } finally {
        this.handedOffWoIds.delete(workOrderId);
      }
      return true;
    }
    if (this.progress.get(workOrderId)?.phase === 'shipping') return false;
    this.handedOffWoIds.add(workOrderId);
    await this.abortActiveWorkOrder(workOrderId, new WorkOrderHandedOffError());
    await Promise.race([job.catch(() => {}), Bun.sleep(2500)]);
    return true;
  }
  runWorkOrder(wo: WorkOrderRecord, runOpts: StartWorkOrderAcpWorkerOptions): Promise<AcpWorkerRunResult> {
    if (this.isRunning(wo.id)) {
      return Promise.resolve({ outcome: 'already_running', workOrderId: wo.id, workOrder: wo, worktreePath: wo.worktreePath, acpSessionId: wo.acpSessionId, costCny: null });
    }
    const detached = this.opts.detachedWorkers;
    const requestedModel = resolveWorkerModel(runOpts.runner ?? this.opts.runner, runOpts.workerModel, wo.track);
    this.cancelledWoIds.delete(wo.id); this.handedOffWoIds.delete(wo.id); this.progress.init(wo.id, requestedModel);
    if (detached?.enabled && !runOpts.spawnImpl && !this.opts.spawnImpl && !runOpts.cliSpawnImpl && !this.opts.cliSpawnImpl && !runOpts.accountResolver && !this.opts.accountResolver && !runOpts.execCmd && !this.opts.execCmd) {
      const homeDir = runOpts.homeDir ?? this.opts.homeDir ?? resolveHomeDir();
      const watch = launchAndWatchDetachedSidecar({
        wo, modelLabel: requestedModel || (runOpts.runner ?? this.opts.runner ?? 'agy-acp'), bunPath: detached.bunPath, cliMainPath: detached.cliMainPath,
        store: runOpts.store, logger: runOpts.logger ?? this.opts.logger, isDisposed: () => this.disposed,
        shouldStopWaiting: () => this.disposed || this.cancelledWoIds.has(wo.id) || this.handedOffWoIds.has(wo.id),
        canStartNow: sc => this.runningCount + sc < this.maxConcurrent, onSpawned: () => this.progress.delete(wo.id),
        spec: {
          workOrderId: wo.id, appId: wo.appId, repoRoot: runOpts.repoRoot, homeDir, dbPath: detached.dbPath, baseUrl: detached.baseUrl, adminToken: detached.adminToken,
          runner: runOpts.runner ?? this.opts.runner,
          runnerCommand: runOpts.runnerCommand !== undefined ? runOpts.runnerCommand : this.opts.runnerCommand,
          workerModel: requestedModel, allowAutoShip: runOpts.allowAutoShip ?? this.opts.allowAutoShip ?? false,
          autoReplyNeedsInfo: runOpts.autoReplyNeedsInfo ?? this.opts.autoReplyNeedsInfo ?? false,
          ...(runOpts.operatorPrompt ? { operatorPrompt: runOpts.operatorPrompt } : {}),
          ...(runOpts.replyOnShip ? { replyOnShip: true } : {}),
          shipCommand: runOpts.shipCommand !== undefined ? runOpts.shipCommand : this.opts.shipCommand,
          verifyCommand: runOpts.verifyCommand !== undefined ? runOpts.verifyCommand : this.opts.verifyCommand,
          bootstrapCommand: runOpts.bootstrapCommand !== undefined ? runOpts.bootstrapCommand : this.opts.bootstrapCommand,
          highRiskReview: runOpts.highRiskReview ?? this.opts.highRiskReview,
          highRiskReviewModel: runOpts.highRiskReviewModel ?? this.opts.highRiskReviewModel,
          promptTimeoutMs: runOpts.promptTimeoutMs ?? this.opts.promptTimeoutMs, idleTimeoutMs: runOpts.idleTimeoutMs ?? this.opts.idleTimeoutMs,
          killGraceMs: runOpts.killGraceMs ?? this.opts.killGraceMs, agyBin: runOpts.agyBin ?? this.opts.agyBin,
        },
      }).finally(() => { this.progress.delete(wo.id); this.sidecarWatchJobs.delete(wo.id); this.cancelledWoIds.delete(wo.id); this.handedOffWoIds.delete(wo.id); });
      this.sidecarWatchJobs.set(wo.id, watch);
      return watch;
    }
    const job = this.executeWithSlot(wo, runOpts).finally(() => {
      this.activeJobs.delete(wo.id); this.activeClientByWo.delete(wo.id); this.activeAbortsByWo.delete(wo.id); this.progress.delete(wo.id);
      this.cancelledWoIds.delete(wo.id); this.handedOffWoIds.delete(wo.id);
    });
    this.activeJobs.set(wo.id, job);
    return job;
  }

  private async executeWithSlot(wo: WorkOrderRecord, runOpts: StartWorkOrderAcpWorkerOptions): Promise<AcpWorkerRunResult> {
    const homeDir = runOpts.homeDir ?? this.opts.homeDir ?? resolveHomeDir();
    const execCmd = runOpts.execCmd ?? this.opts.execCmd ?? defaultExecCmd;
    const inbox = runOpts.inbox !== undefined ? runOpts.inbox : (this.opts.inbox ?? null);
    const logger = runOpts.logger ?? this.opts.logger;
    const runnerKind: AgentRunnerKind = runOpts.runner ?? this.opts.runner ?? 'agy-acp';
    const ledger = runnerKind === 'agy-acp' ? runOpts.store.promptLedger : undefined;
    const usdToCny = loadDaemonGlobalConfig(false, homeDir).usdToCny;
    const requestedModel = resolveWorkerModel(runnerKind, runOpts.workerModel, wo.track);
    const promptTimeoutMs = runOpts.promptTimeoutMs ?? this.opts.promptTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
    const idleTimeoutMs = runOpts.idleTimeoutMs ?? this.opts.idleTimeoutMs ?? DEFAULT_WORKER_IDLE_TIMEOUT_MS;
    const orphanedTaskSettleMs = runOpts.orphanedTaskSettleMs ?? this.opts.orphanedTaskSettleMs ?? DEFAULT_WORKER_ORPHANED_TASK_SETTLE_MS;
    const killGraceMs = runOpts.killGraceMs ?? this.opts.killGraceMs;
    const allowAutoShip = runOpts.allowAutoShip ?? this.opts.allowAutoShip ?? false;
    const shipCommand = runOpts.shipCommand !== undefined ? runOpts.shipCommand : this.opts.shipCommand;
    const highRiskReview = runOpts.highRiskReview ?? this.opts.highRiskReview ?? true;
    const highRiskReviewModel = runOpts.highRiskReviewModel ?? this.opts.highRiskReviewModel ?? DEFAULT_HIGH_RISK_REVIEW_MODEL;
    const catalog = runOpts.skillsCatalog ?? this.opts.skillsCatalog ?? discoverInstalledSkills(homeDir);
    const agyBinOverride = runOpts.agyBin ?? this.opts.agyBin;
    const spawnImpl = runOpts.spawnImpl ?? this.opts.spawnImpl;
    const cliSpawnImpl = runOpts.cliSpawnImpl ?? this.opts.cliSpawnImpl;
    const runnerCommand = runOpts.runnerCommand !== undefined ? runOpts.runnerCommand : this.opts.runnerCommand;
    const accountResolver = runOpts.accountResolver ?? this.opts.accountResolver;
    const executionResolver = runOpts.executionResolver ?? this.opts.executionResolver;
    const onIncident = runOpts.onIncident ?? this.opts.onIncident;
    const checkCancelled = () => {
      if (this.handedOffWoIds.has(wo.id)) throw new WorkOrderHandedOffError();
      if (this.cancelledWoIds.has(wo.id)) throw new WorkOrderCancelledError();
      if (this.disposed) throw new Error('AcpWorkerManager disposed');
    };
    const resolveExec = (
      modelId: string,
      opts?: { readonly bypassCache?: boolean; readonly fallbackGeminiModel?: string | null; readonly excludeSlots?: ReadonlySet<number> },
    ): Promise<ResolvedExecution> =>
      this.reserveAccount(async activeSlotCounts => {
        if (accountResolver) {
          return accountResolver(modelId, {
            bypassCache: opts?.bypassCache,
            ...(opts?.fallbackGeminiModel ? { fallbackGeminiModel: opts.fallbackGeminiModel } : {}),
            excludeSlots: opts?.excludeSlots,
            activeSlotCounts,
          });
        }
        if (agyBinOverride || spawnImpl || cliSpawnImpl) {
          return {
            model: modelId, fallbackFromModel: null, bin: agyBinOverride ?? null,
            launcherPath: null, env: undefined, slot: null,
            source: agyBinOverride ? 'override' : 'default',
          };
        }
        return resolveExecution({
          purpose: 'worker',
          model: modelId,
          appId: wo.appId,
          workOrderId: wo.id,
          homeDir,
          binOverride: agyBinOverride,
          fallbackModel: opts?.fallbackGeminiModel ?? FALLBACK_MODEL_ENV(),
          bypassCache: opts?.bypassCache,
          activeSlotCounts,
          excludeSlots: opts?.excludeSlots,
        }, executionResolver);
      });

    let [slotAcquired, executionResolved] = [false, false];
    let reservedAccountSlot: number | null = null;
    let worktreePath: string | null = null;
    let acpSessionId: string | null = wo.acpSessionId;
    let activeAccountSlot: number | null = null;
    let activeModel: string | null = null;
    let client: AcpRpcClient | null = null;

    const releaseClientAndAccount = async () => {
      if (client) {
        const [cur, sid] = [client, acpSessionId];
        client = null;
        this.activeClients.delete(cur);
        if (this.activeClientByWo.get(wo.id) === cur) this.activeClientByWo.delete(wo.id);
        try { if (sid) await cur.closeSession(sid); } catch {}
        try { await cur.dispose(); } catch {}
      }
      if (reservedAccountSlot !== null) { this.releaseAccountSlot(reservedAccountSlot); reservedAccountSlot = null; }
    };
    const release = async () => {
      await releaseClientAndAccount();
      if (slotAcquired) { slotAcquired = false; this.releaseSlot(); }
    };

    try {
      await this.acquireSlot(wo.id);
      slotAcquired = true;
      checkCancelled();

      this.progress.update(wo.id, { phase: 'worktree', lastActivity: '正在准备工作区 worktree' });
      worktreePath = resolveWorktreePath(homeDir, wo.appId, wo.id);
      const branchName = sanitizeWorktreeBranch(wo.id);
      const bootstrapCommand = runOpts.bootstrapCommand !== undefined ? runOpts.bootstrapCommand : this.opts.bootstrapCommand;
      const verifyCommand = runOpts.verifyCommand !== undefined ? runOpts.verifyCommand : this.opts.verifyCommand;
      await ensureWorktree(runOpts.repoRoot, worktreePath, branchName, execCmd, logger, { bootstrapCommand });
      const baseMainHead = await readGitHead(runOpts.repoRoot, execCmd);
      checkCancelled();
      runOpts.store.upsertWorkOrder({
        id: wo.id, appId: wo.appId, title: wo.title, status: 'in_progress', track: wo.track, worktreePath, workerError: null,
      });

      const { primaryThreadId, promptBlocks } = await prepareWorkerPromptContext({
        wo, worktreePath, repoRoot: runOpts.repoRoot, branchName, allowAutoShip,
        operatorPrompt: runOpts.operatorPrompt, homeDir, catalog,
        store: runOpts.store, inbox, logger,
      });

      this.progress.update(wo.id, { phase: 'resolving_account', lastActivity: 'Preparing worker execution' });
      const fallbackModel = FALLBACK_MODEL_ENV();
      // Amp orbs bill the Amp account, so they bypass the agy account slots and quota checks.
      let resolved: ResolvedExecution = runnerKind === 'amp-orb'
        ? { model: requestedModel, fallbackFromModel: null, bin: null, launcherPath: null, env: undefined, slot: null, source: 'default' }
        : await resolveExec(requestedModel, { fallbackGeminiModel: fallbackModel });
      if (resolved.exhausted || resolved.source === 'exhausted') {
        throw new QuotaExhaustedError(requestedModel, classifyModelFamily(requestedModel) === 'claude' ? fallbackModel : null, resolved.exhaustedReason);
      }
      reservedAccountSlot = resolved.slot;
      let [retriedClaudeToGemini, retriedGeminiSlot, retriedUnsupportedModel, retriedAuthSlot] = [false, false, false, false];
      const failedGeminiSlots = new Set<number>();
      let res!: AcpPromptResult;

      if (runnerKind !== 'agy-acp') {
        checkCancelled();
        executionResolved = true;
        activeAccountSlot = resolved.slot;
        activeModel = resolved.model || runnerKind;
        this.progress.update(wo.id, { phase: 'running', accountSlot: activeAccountSlot, model: activeModel, lastActivity: `Running ${runnerKind}` });
        const abortCtrl = new AbortController();
        this.activeAbortsByWo.set(wo.id, abortCtrl);
        const textPrompt = [
          ...promptBlocks.filter(b => b.type === 'text').map(b => b.text),
          ...(runnerKind === 'amp-orb' ? [buildAmpOrbDeliveryNote(branchName, baseMainHead)] : []),
        ].join('\n\n');
        const images = promptBlocks
          .filter((b): b is { readonly type: 'image'; readonly mimeType: string; readonly data: string } => b.type === 'image')
          .map(b => ({ mimeType: b.mimeType, data: b.data }));
        try {
          const cliSlotHome = resolved.env?.HOME ?? homeDir;
          const cliRes = await runCliAgentPrompt({
            runner: runnerKind,
            runnerCommand,
            cwd: worktreePath,
            prompt: textPrompt,
            images,
            model: resolved.model || null,
            bin: resolved.bin,
            env: resolved.env,
            timeoutMs: promptTimeoutMs,
            idleTimeoutMs,
            allowWrite: true,
            signal: abortCtrl.signal,
            onSessionId: sid => {
              if (!sid || sid === acpSessionId) return;
              acpSessionId = sid;
              runOpts.store.upsertWorkOrder({
                id: wo.id, appId: wo.appId, title: wo.title, status: 'in_progress', track: wo.track,
                worktreePath, acpSessionId, sessionRef: acpSessionId, accountSlot: activeAccountSlot, workerModel: activeModel, workerError: null,
              });
            },
            probeActivity: () => probeCliRunnerActivity({
              runner: runnerKind, cwd: worktreePath!, homeDir: cliSlotHome, sessionId: acpSessionId, execCmd,
            }),
            onActivity: snippet => this.progress.update(wo.id, { lastActivity: snippet }),
            logger,
            spawnImpl: cliSpawnImpl,
          });
          acpSessionId = cliRes.sessionId ?? acpSessionId;
          if (runnerKind === 'amp-orb') await pullAmpOrbBranch(worktreePath, branchName, execCmd, logger);
          runOpts.store.upsertWorkOrder({
            id: wo.id, appId: wo.appId, title: wo.title, status: 'in_progress', track: wo.track,
            worktreePath, acpSessionId, sessionRef: acpSessionId, accountSlot: activeAccountSlot, workerModel: activeModel, workerError: null,
          });
          const softFailure = detectAcpSoftFailure(cliRes.text);
          if (softFailure) throw new Error(`Runner error (${activeModel}): ${softFailure}`);
          res = {
            sessionId: cliRes.sessionId ?? '',
            stopReason: 'end_turn',
            text: cliRes.text,
            usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 },
            costCny: cliRes.costUsd !== null ? Math.round(cliRes.costUsd * usdToCny * 10000) / 10000 : null,
            durationMs: cliRes.durationMs,
          };
        } finally {
          this.activeAbortsByWo.delete(wo.id);
        }
      } else {
        while (true) {
          checkCancelled();
          executionResolved = true;
          activeAccountSlot = resolved.slot;
          activeModel = resolved.model;
          this.progress.update(wo.id, { phase: 'starting_acp', accountSlot: activeAccountSlot, model: activeModel, lastActivity: '正在启动 ACP 会话' });

          client = new AcpRpcClient({
            agyBin: resolved.bin ?? agyBinOverride, homeDir, cwd: worktreePath, env: resolved.env,
            includeDefaultCustomizations: true, dangerouslySkipPermissions: true,
            requestTimeoutMs: promptTimeoutMs, killGraceMs, logger, spawnImpl,
          });
          this.activeClients.add(client);
          this.activeClientByWo.set(wo.id, client);

          const retryOnNextSlot = async (reason: string, lastActivity: string, originalErr: unknown): Promise<boolean> => {
            const excludedSlots = new Set(failedGeminiSlots);
            if (activeAccountSlot !== null) excludedSlots.add(activeAccountSlot);
            logger?.warn(reason, {
              appId: wo.appId, workOrderId: wo.id, model: activeModel, accountSlot: activeAccountSlot,
              error: originalErr instanceof Error ? originalErr.message : String(originalErr),
            });
            await releaseClientAndAccount();
            acpSessionId = null;
            this.progress.update(wo.id, { phase: 'resolving_account', lastActivity });
            const nextResolved = await resolveExec(requestedModel, {
              bypassCache: true,
              fallbackGeminiModel: fallbackModel,
              ...(excludedSlots.size > 0 ? { excludeSlots: excludedSlots } : {}),
            });
            if (nextResolved.exhausted || nextResolved.source === 'exhausted') {
              if (isAcpAuthRequiredError(originalErr)) return false;
              throw new QuotaExhaustedError(requestedModel, classifyModelFamily(requestedModel) === 'claude' ? fallbackModel : null, nextResolved.exhaustedReason);
            }
            if (nextResolved.slot === activeAccountSlot && nextResolved.model === activeModel) {
              this.releaseAccountSlot(nextResolved.slot);
              return false;
            }
            resolved = nextResolved;
            reservedAccountSlot = resolved.slot;
            return true;
          };

          await client.initialize();
          let session;
          try {
            session = await client.newSession({ cwd: worktreePath });
          } catch (newSessionErr) {
            if (!retriedAuthSlot && isAcpAuthRequiredError(newSessionErr)) {
              retriedAuthSlot = true;
              if (await retryOnNextSlot('ACP newSession auth_required persisted; re-resolving execution slot once', 'Auth failed on current slot; retrying execution resolution', newSessionErr)) {
                continue;
              }
            }
            throw newSessionErr;
          }
          acpSessionId = session.sessionId;
          if (activeModel.trim()) {
            try {
              await client.setModel(acpSessionId, activeModel);
            } catch (setModelErr) {
              const setModelMsg = setModelErr instanceof Error ? setModelErr.message : String(setModelErr);
              if (!retriedUnsupportedModel && UNSUPPORTED_MODEL_ERR_RE.test(setModelMsg)) {
                retriedUnsupportedModel = true;
                if (await retryOnNextSlot('ACP setModel rejected model; re-resolving execution slot once', 'Model unavailable on current slot; retrying execution resolution', setModelErr)) {
                  continue;
                }
              }
              throw setModelErr;
            }
          }

          runOpts.store.upsertWorkOrder({
            id: wo.id, appId: wo.appId, title: wo.title, status: 'in_progress', track: wo.track,
            worktreePath, acpSessionId, sessionRef: acpSessionId, accountSlot: activeAccountSlot, workerModel: activeModel, workerError: null,
          });

          this.progress.update(wo.id, { phase: 'running', accountSlot: activeAccountSlot, model: activeModel, lastActivity: 'Agent 运行中' });
          const slotHome = resolved.env?.HOME ?? homeDir;
          const activeSid = acpSessionId;
          const activeWt = worktreePath;
          res = await client.prompt(acpSessionId, promptBlocks, {
            billing: ledger && { ledger, orderId: wo.id, phase: 'worker' },
            model: activeModel, timeoutMs: promptTimeoutMs, idleTimeoutMs, orphanedTaskSettleMs, anySessionResetsIdle: true,
            probeActivity: ({ startedAtMs }) => probeAgySessionActivity({
              slotHome, sessionId: activeSid, worktreePath: activeWt, execCmd, promptStartedAtMs: startedAtMs,
            }),
            onActivity: snippet => this.progress.update(wo.id, { lastActivity: snippet }),
          });
          checkCancelled();

          const softFailure = detectAcpSoftFailure(res.text);
          if (!softFailure) break;

          logger?.warn('ACP worker soft failure detected', {
            appId: wo.appId, workOrderId: wo.id, model: activeModel, accountSlot: activeAccountSlot, reason: softFailure,
          });
          const retryFamily = classifyModelFamily(activeModel);
          if ((!retriedClaudeToGemini && retryFamily === 'claude' && fallbackModel) || (!retriedGeminiSlot && retryFamily === 'gemini')) {
            const isClaude = retryFamily === 'claude';
            if (isClaude) retriedClaudeToGemini = true;
            else { retriedGeminiSlot = true; if (activeAccountSlot !== null) failedGeminiSlots.add(activeAccountSlot); }
            await releaseClientAndAccount();
            acpSessionId = null;
            this.progress.update(wo.id, {
              phase: 'resolving_account',
              lastActivity: isClaude ? 'Switching fallback model after quota limit' : 'Retrying execution slot after quota limit',
            });
            const nextResolved = isClaude
              ? await resolveExec(fallbackModel!, { bypassCache: true })
              : await resolveExec(activeModel, { bypassCache: true, excludeSlots: failedGeminiSlots });
            if (nextResolved.exhausted || nextResolved.source === 'exhausted') {
              throw new QuotaExhaustedError(activeModel, isClaude ? fallbackModel : null, nextResolved.exhaustedReason);
            }
            if (!isClaude && (nextResolved.slot === null || failedGeminiSlots.has(nextResolved.slot))) {
              this.releaseAccountSlot(nextResolved.slot);
              throw new Error(`ACP provider error (${activeModel}): ${softFailure}`);
            }
            resolved = nextResolved;
            reservedAccountSlot = resolved.slot;
            continue;
          }
          throw new Error(`ACP provider error (${activeModel}): ${softFailure}`);
        }
      }

      if (slotAcquired) { slotAcquired = false; this.releaseSlot(); }
      checkCancelled();

      const runHotWorkerTurn = (client?.isAlive() && acpSessionId) || runnerKind !== 'agy-acp'
        ? async (input: {
          readonly promptText: string;
          readonly timeoutMs: number;
          readonly idleTimeoutMs: number;
          readonly phase?: WorkerLivePhase;
          readonly activity?: string;
        }): Promise<{ readonly text: string; readonly costCny: number | null }> => {
          checkCancelled();
          if (input.phase || input.activity) {
            this.progress.update(wo.id, {
              ...(input.phase ? { phase: input.phase } : {}),
              accountSlot: activeAccountSlot,
              model: activeModel,
              ...(input.activity ? { lastActivity: input.activity } : {}),
            });
          }
          if (runnerKind !== 'agy-acp') {
            const abortCtrl = new AbortController();
            this.activeAbortsByWo.set(wo.id, abortCtrl);
            try {
              const cliTurnHome = resolved.env?.HOME ?? homeDir;
              const cliRes = await runCliAgentPrompt({
                runner: runnerKind,
                runnerCommand,
                cwd: worktreePath!,
                prompt: input.promptText,
                model: resolved.model || null,
                resumeSessionId: acpSessionId,
                bin: resolved.bin,
                env: resolved.env,
                timeoutMs: input.timeoutMs,
                idleTimeoutMs: input.idleTimeoutMs,
                allowWrite: true,
                signal: abortCtrl.signal,
                onSessionId: sid => {
                  if (!sid || sid === acpSessionId) return;
                  acpSessionId = sid;
                },
                probeActivity: () => probeCliRunnerActivity({
                  runner: runnerKind, cwd: worktreePath!, homeDir: cliTurnHome, sessionId: acpSessionId, execCmd,
                }),
                onActivity: snippet => this.progress.update(wo.id, { lastActivity: snippet }),
                logger,
                spawnImpl: cliSpawnImpl,
              });
              const softFail = detectAcpSoftFailure(cliRes.text);
              if (softFail) throw new Error(`Runner error (${activeModel}): ${softFail}`);
              return {
                text: cliRes.text,
                costCny: cliRes.costUsd !== null ? Math.round(cliRes.costUsd * usdToCny * 10000) / 10000 : null,
              };
            } finally {
              this.activeAbortsByWo.delete(wo.id);
            }
          }
          if (!client || !client.isAlive() || !acpSessionId) throw new Error('原 ACP 会话已关闭，无法继续收尾');
          const turnSlotHome = resolved.env?.HOME ?? homeDir;
          const sid = acpSessionId;
          const wt = worktreePath!;
          const turnRes = await client.prompt(sid, [{ type: 'text', text: input.promptText }], {
            billing: ledger && { ledger, orderId: wo.id, phase: 'repair' },
            model: activeModel ?? '',
            timeoutMs: input.timeoutMs,
            idleTimeoutMs: input.idleTimeoutMs,
            orphanedTaskSettleMs,
            anySessionResetsIdle: true,
            probeActivity: ({ startedAtMs }) => probeAgySessionActivity({
              slotHome: turnSlotHome, sessionId: sid, worktreePath: wt, execCmd, promptStartedAtMs: startedAtMs,
            }),
            onActivity: snippet => this.progress.update(wo.id, { lastActivity: snippet }),
          });
          const softFail = detectAcpSoftFailure(turnRes.text);
          if (softFail) throw new Error(`ACP provider error (${activeModel}): ${softFail}`);
          return { text: turnRes.text, costCny: turnRes.costCny };
        }
        : undefined;

      const runDeployGateRepair: DeployGateRepairRunner | undefined = runHotWorkerTurn
        ? input => runHotWorkerTurn({
          promptText: input.promptText,
          timeoutMs: input.timeoutMs,
          idleTimeoutMs: input.idleTimeoutMs,
          phase: 'running',
          activity: `原会话门禁自修（${activeModel ?? ''}）`,
        })
        : undefined;

      const runConflictResolvePrompt: ConflictResolvePromptRunner | undefined = runHotWorkerTurn
        ? input => runHotWorkerTurn({
          promptText: input.promptText,
          timeoutMs: input.timeoutMs,
          idleTimeoutMs: input.idleTimeoutMs,
          phase: 'resolving_conflict',
          activity: `原会话解冲突（${input.conflictFiles.length} 个文件 · ${activeModel ?? ''}）`,
        })
        : undefined;

      const runRiskReviewPrompt: RiskReviewPromptRunner = async input => {
        checkCancelled();
        const requestedReviewModel = input.model || highRiskReviewModel;
        const reviewResolved = await resolveExec(requestedReviewModel, { fallbackGeminiModel: activeModel ?? fallbackModel });
        if (reviewResolved.exhausted || reviewResolved.source === 'exhausted') {
          throw new QuotaExhaustedError(requestedReviewModel, activeModel ?? fallbackModel, reviewResolved.exhaustedReason);
        }
        const reviewSlot = reviewResolved.slot;
        const reviewModel = reviewResolved.model;
        if (runnerKind !== 'agy-acp') {
          const abortCtrl = new AbortController();
          this.activeAbortsByWo.set(wo.id, abortCtrl);
          try {
            this.progress.update(wo.id, {
              phase: 'running', accountSlot: reviewSlot, model: reviewModel || runnerKind,
              lastActivity: `High-risk diff semantic review (${reviewModel || runnerKind})`,
            });
            const reviewSlotHome = reviewResolved.env?.HOME ?? homeDir;
            let reviewCliSid: string | null = null;
            const cliRes = await runCliAgentPrompt({
              runner: runnerKind, runnerCommand, cwd: input.worktreePath, prompt: input.promptText,
              model: reviewModel || null, bin: reviewResolved.bin, env: reviewResolved.env,
              timeoutMs: input.timeoutMs, idleTimeoutMs: input.idleTimeoutMs, allowWrite: false,
              signal: abortCtrl.signal,
              onSessionId: sid => { reviewCliSid = sid; },
              probeActivity: () => probeCliRunnerActivity({
                runner: runnerKind, cwd: input.worktreePath, homeDir: reviewSlotHome, sessionId: reviewCliSid, execCmd,
              }),
              onActivity: snippet => this.progress.update(wo.id, { lastActivity: snippet }),
              logger, spawnImpl: cliSpawnImpl,
            });
            const softFail = detectAcpSoftFailure(cliRes.text);
            if (softFail) throw new Error(`Runner error (${reviewModel || runnerKind}): ${softFail}`);
            return {
              text: cliRes.text,
              costCny: cliRes.costUsd !== null ? Math.round(cliRes.costUsd * usdToCny * 10000) / 10000 : null,
              model: reviewModel || runnerKind,
            };
          } finally {
            this.activeAbortsByWo.delete(wo.id);
            if (reviewSlot !== null) this.releaseAccountSlot(reviewSlot);
          }
        }
        const prevClient = this.activeClientByWo.get(wo.id);
        let reviewClient: AcpRpcClient | null = null;
        let reviewSid: string | null = null;
        try {
          checkCancelled();
          this.progress.update(wo.id, {
            phase: 'running',
            accountSlot: reviewSlot,
            model: reviewModel,
            lastActivity: `高风险改动发布前语义审查（${reviewModel || 'default'}）`,
          });
          reviewClient = new AcpRpcClient({
            agyBin: reviewResolved.bin ?? agyBinOverride, homeDir, cwd: input.worktreePath, env: reviewResolved.env,
            includeDefaultCustomizations: false, dangerouslySkipPermissions: false,
            requestTimeoutMs: input.timeoutMs, killGraceMs, logger, spawnImpl,
          });
          this.activeClients.add(reviewClient);
          this.activeClientByWo.set(wo.id, reviewClient);
          await reviewClient.initialize();
          reviewSid = (await reviewClient.newSession({ cwd: input.worktreePath })).sessionId;
          if (reviewModel.trim()) await reviewClient.setModel(reviewSid, reviewModel);
          const reviewSlotHome = reviewResolved.env?.HOME ?? homeDir;
          const sid = reviewSid;
          const promptResult = await reviewClient.prompt(sid, [{ type: 'text', text: input.promptText }], {
            billing: ledger && { ledger, orderId: wo.id, phase: 'review' },
            model: reviewModel, timeoutMs: input.timeoutMs, idleTimeoutMs: input.idleTimeoutMs, orphanedTaskSettleMs, anySessionResetsIdle: true,
            probeActivity: ({ startedAtMs }) => probeAgySessionActivity({
              slotHome: reviewSlotHome, sessionId: sid, worktreePath: input.worktreePath, execCmd, promptStartedAtMs: startedAtMs,
            }),
            onActivity: snippet => this.progress.update(wo.id, { lastActivity: snippet }),
          });
          const softFail = detectAcpSoftFailure(promptResult.text);
          if (softFail) throw new Error(`ACP provider error (${reviewModel}): ${softFail}`);
          return { text: promptResult.text, costCny: promptResult.costCny, model: reviewModel };
        } catch (err) {
          checkCancelled();
          throw err;
        } finally {
          if (reviewClient) {
            const cur = reviewClient;
            reviewClient = null;
            this.activeClients.delete(cur);
            if (this.activeClientByWo.get(wo.id) === cur) {
              if (prevClient && this.activeClients.has(prevClient)) this.activeClientByWo.set(wo.id, prevClient);
              else this.activeClientByWo.delete(wo.id);
            }
            try { if (reviewSid) await cur.closeSession(reviewSid); } catch {}
            try { await cur.dispose(); } catch {}
          }
          if (reviewSlot !== null) this.releaseAccountSlot(reviewSlot);
        }
      };

      return await finalizeWorkerRun({
        costsPosted: !!ledger,
        wo, repoRoot: runOpts.repoRoot, homeDir, worktreePath, branchName, baseMainHead,
        acpSessionId, activeAccountSlot, activeModel, modelText: res.text, costCny: res.costCny,
        allowAutoShip, autoReplyNeedsInfo: runOpts.autoReplyNeedsInfo ?? this.opts.autoReplyNeedsInfo ?? false,
        replyOnShip: runOpts.replyOnShip,
        shipCommand, verifyCommand, canAutoShipNow: !this.disposed && !this.cancelledWoIds.has(wo.id) && !this.handedOffWoIds.has(wo.id),
        primaryThreadId, store: runOpts.store, inbox, execCmd, logger, onIncident,
        resolveConflict: runConflictResolvePrompt,
        repairDeployGate: runDeployGateRepair,
        isAborted: () => this.disposed || this.cancelledWoIds.has(wo.id) || this.handedOffWoIds.has(wo.id),
        ...(highRiskReview ? { reviewHighRisk: runRiskReviewPrompt, highRiskReviewModel } : {}),
        onPhaseChange: (phase, lastActivity) => this.progress.update(wo.id, { phase, lastActivity }),
      });
    } catch (err) {
      if (err instanceof WorkOrderHandedOffError || this.handedOffWoIds.has(wo.id)) {
        logger?.info('ACP worker handed off to Rex', { appId: wo.appId, workOrderId: wo.id, acpSessionId });
        const latest = runOpts.store.getWorkOrder(wo.id) ?? wo;
        return { outcome: 'completed', workOrderId: wo.id, workOrder: latest, worktreePath, acpSessionId, costCny: null };
      }
      const wasCancelled = err instanceof WorkOrderCancelledError || this.cancelledWoIds.has(wo.id);
      const errorMsg = wasCancelled ? CANCELLED_ERROR_TEXT : (err instanceof Error ? err.message : String(err));
      logger?.[wasCancelled ? 'warn' : 'error'](wasCancelled ? 'ACP worker run cancelled' : 'ACP worker run failed', { appId: wo.appId, workOrderId: wo.id, error: errorMsg });
      const failRes = await persistWorkerFailure({
        wo, wasCancelled, errorMsg, worktreePath, acpSessionId, executionResolved,
        activeAccountSlot, activeModel, store: runOpts.store, execCmd, logger,
      });
      if (!wasCancelled && !this.disposed && !(err instanceof QuotaExhaustedError) && failRes.outcome === 'failed') {
        const kind = /ACP prompt stalled/i.test(errorMsg) ? 'worker_stalled' : (/timed out after/i.test(errorMsg) ? 'worker_timeout' : 'worker_failed');
        emitSelfHealIncident(onIncident, {
          kind, appId: wo.appId, workOrderId: wo.id, threadId: wo.primaryThreadId ?? wo.threadIds[0] ?? null,
          title: wo.title, targetRepoRoot: runOpts.repoRoot, worktreePath, acpSessionId,
          accountSlot: activeAccountSlot, workerModel: activeModel, error: errorMsg,
        }, logger);
      }
      return failRes;
    } finally { await release(); }
  }

  async drain(): Promise<void> {
    while (this.activeJobs.size > 0 || this.sidecarWatchJobs.size > 0 || this.getLiveSidecarWorkOrderIds().length > 0) {
      const pending = [...this.activeJobs.values(), ...this.sidecarWatchJobs.values()];
      if (pending.length > 0) await Promise.allSettled(pending);
      else await Bun.sleep(250);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const disposeErr = new Error('AcpWorkerManager disposed');
    for (const waiter of this.waiters.splice(0, this.waiters.length)) waiter.reject(disposeErr);
    for (const ac of this.activeAbortsByWo.values()) ac.abort();
    this.activeAbortsByWo.clear();
    const clients = [...this.activeClients];
    this.activeClients.clear();
    this.activeClientByWo.clear();
    await Promise.allSettled(clients.map(c => c.dispose()));
    while (this.activeJobs.size > 0) await Promise.allSettled([...this.activeJobs.values()]);
    // Detached sidecar workers intentionally survive daemon restart; only stop watching them.
    if (this.sidecarWatchJobs.size > 0) await Promise.allSettled([...this.sidecarWatchJobs.values()]);
  }
}

export async function startWorkOrderAcpWorker(wo: WorkOrderRecord, opts: StartWorkOrderAcpWorkerOptions): Promise<AcpWorkerRunResult> {
  const manager = opts.workerManager ?? new AcpWorkerManager(opts);
  return manager.runWorkOrder(wo, opts);
}

export function createAcpWorkerPlugin(options: AcpWorkerPluginOptions): DaemonPlugin {
  const homeDir = options.homeDir ?? resolveHomeDir();
  const manager = options.workerManager ?? new AcpWorkerManager(options);
  return {
    name: 'acp-worker',
    async dispatch(decision: TriageDecision, ev: DaemonEvent, ctx: DaemonPluginContext): Promise<DispatchResult | void> {
      if (decision.route !== 'auto_acp') return;
      if (ctx.dryRun || options.dryRun) return { outcome: 'dry_run', workOrderId: decision.workOrderId };
      const [globalConfig, daemonConfig] = [options.loadGlobalConfig(), options.loadDaemonConfig()];
      const policy = resolvePolicyForApp(daemonConfig, ev.appId);
      const repoRoot = decision.repoRoot ?? resolveRepoRootForApp(ev.appId, {
        globalConfig, daemonConfig, store: ctx.store, homeDir, workspaceSearchDirs: options.workspaceSearchDirs,
      });
      if (!repoRoot) return { outcome: 'recorded_only', workOrderId: decision.workOrderId };
      const wo = ctx.store.getWorkOrder(decision.workOrderId) ?? ctx.store.upsertWorkOrder({
        id: decision.workOrderId, appId: ev.appId, title: decision.title, status: decision.status, track: decision.track,
        primaryThreadId: ev.threadId, threadIds: [ev.threadId], triageRoute: decision.route,
        injectedSkills: decision.injectedSkills ?? [],
      });
      const runOpts: StartWorkOrderAcpWorkerOptions = {
        repoRoot, store: ctx.store, logger: ctx.logger, homeDir, workerManager: manager,
        runner: options.runner ?? (options.spawnImpl ? 'agy-acp' : policy.dispatch.runner),
        runnerCommand: options.runnerCommand !== undefined ? options.runnerCommand : policy.dispatch.runnerCommand,
        workerModel: decision.workerModel ?? selectWorkerModel(policy.dispatch, wo),
        agyBin: options.agyBin, execCmd: options.execCmd, spawnImpl: options.spawnImpl, cliSpawnImpl: options.cliSpawnImpl, inbox: options.inbox,
        promptTimeoutMs: options.promptTimeoutMs ?? policy.dispatch.workerTimeoutMs,
        idleTimeoutMs: options.idleTimeoutMs, killGraceMs: options.killGraceMs,
        allowAutoShip: options.allowAutoShip ?? policy.dispatch.allowAutoShip,
        autoReplyNeedsInfo: options.autoReplyNeedsInfo ?? policy.triage.autoReplyNeedsInfo,
        shipCommand: options.shipCommand !== undefined ? options.shipCommand : policy.dispatch.shipCommand,
        verifyCommand: options.verifyCommand !== undefined ? options.verifyCommand : policy.dispatch.verifyCommand,
        bootstrapCommand: options.bootstrapCommand !== undefined ? options.bootstrapCommand : policy.dispatch.bootstrapCommand,
        highRiskReview: options.highRiskReview ?? policy.dispatch.highRiskReview,
        highRiskReviewModel: options.highRiskReviewModel ?? policy.dispatch.highRiskReviewModel,
        skillsCatalog: options.skillsCatalog, accountResolver: options.accountResolver, executionResolver: options.executionResolver, onIncident: options.onIncident,
      };
      if (options.awaitCompletion) {
        const res = await startWorkOrderAcpWorker(wo, runOpts);
        return { outcome: 'acp_completed', workOrderId: wo.id, sessionRef: res.acpSessionId };
      }
      void startWorkOrderAcpWorker(wo, runOpts).catch(err =>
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
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Amp orbs take Amp model IDs (provider/name); the per-track defaults name agy models, so they fall back. */
function resolveWorkerModel(runner: AgentRunnerKind | undefined, model: string | null | undefined, track: WorkOrderRecord['track']): string {
  const chosen = model?.trim() || '';
  if (runner === 'amp-orb') return chosen.includes('/') ? chosen : DEFAULT_AMP_ORB_MODEL;
  return chosen || DEFAULT_WORKER_MODELS[track];
}

function buildAmpOrbDeliveryNote(branchName: string, baseMainHead: string | null): string {
  return [
    'AMP ORB DELIVERY (overrides the worktree paths above): You run in an Amp orb, not on the Mac, so the local worktree path above does not exist here. Work in your own checkout of this repository:',
    `1. \`git fetch origin && git checkout -B ${branchName} ${baseMainHead ?? 'origin/main'}\` (use origin/main if that commit is not on origin).`,
    `2. Implement, verify, and commit on ${branchName} as described above, then push it: \`git push -f origin HEAD:refs/heads/${branchName}\`.`,
    '3. Do not push main, run `bun run sync`, or deploy. The Shipbox daemon fetches this branch, merges it into main, deploys it, and replies to the feedback.',
    '4. The Shipbox MCP tools are not available here; use the `shipbox` CLI for the same data: `shipbox feedback get <threadId>` instead of feedback_get (downloads screenshots and attachments), `shipbox feedback list --q <text>` for related reports, and `shipbox requirements digest` for the requirement pool.',
  ].join('\n');
}

/** Brings the orb's pushed branch into the local worktree so the normal verify/ship path takes over. */
async function pullAmpOrbBranch(worktreePath: string, branchName: string, execCmd: ExecCmdFn, logger?: DaemonLogger): Promise<void> {
  const fetched = await execCmd('git', ['fetch', 'origin', `+refs/heads/${branchName}`], { cwd: worktreePath });
  if (fetched.exitCode !== 0) {
    logger?.info('Amp orb pushed no branch; treating the run as having no commits', { branchName });
    return;
  }
  const reset = await execCmd('git', ['reset', '--hard', 'FETCH_HEAD'], { cwd: worktreePath });
  if (reset.exitCode !== 0) throw new Error(`Failed to check out the Amp orb branch ${branchName}: ${reset.stderr.trim()}`);
  await execCmd('git', ['push', 'origin', '--delete', branchName], { cwd: worktreePath });
}

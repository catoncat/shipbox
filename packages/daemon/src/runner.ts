import { planWorker } from './model-plan';
import { createDaemonLogger, DAEMON_VERSION, errMsg, loadDaemonGlobalConfig, resolveHomeDir } from './env';
import { AcpTriageSessionPool } from './acp-triage-pool';
import { backUpDaemonIfDue } from './daemon-backup';
import type { ExecCmdFn } from './exec';
import { forgetDeletedFeedback } from './forget';
import type { ExecutionResolveContext } from './execution';
import { IntakeCheck } from './intake-check';
import { ErrorDesk } from './error-desk';
import { createDaemonHooksPlugin } from './hooks';
import { DEFAULT_AVAILABLE_MODELS, startDaemonHttpServer, type DaemonRestartResponse, type CloudFeedbackFilter } from './http-api';
import { configureSplitLimits } from './work-order-split';
import { createAcpTriagePlugin } from './plugin-acp-triage';
import { createInboxAdminClient } from './inbox-client';
import { createConsoleFeedback } from './console-feedback';
import { createRemoteUrlReader } from './remote-url';
import { cleanupWorkOrderWorktreeIfSafe } from './worker-result';
import { AcpWorkerManager, createAcpWorkerPlugin } from './plugin-acp-worker';
import { followIntake } from './intake-followup';
import { PluginBus } from './plugin-bus';
import { createRexAgyCodexPlugin } from './plugin-rex';
import { discoverLiveRexTargets } from './handoff-host';
import type { HandoffHost } from './handoff-window';
import { createModelCatalog, type AvailableModelsSnapshot } from './model-discovery';
import {
  resolveHooksExecution, loadDaemonLocalConfig, resolveDaemonConfigPath, resolveDaemonHttpPort,
  resolvePolicyForApp, saveDaemonLocalConfig,
} from './policy';
import { readCurrentMacosGuiSessionId } from './launchd';
import { DaemonReconciler, listCloudFeedbackSummaries, toCloudFeedbackDetailLite } from './reconciler';
import { WorkRecovery } from './recovery';
import { resolveRepoRootForApp } from './repo';
import { transitionWorkOrder } from './work-order-transitions';
import { evaluateSplitSchedule } from './work-order-split-schedule';
import { serviceKeepsWorkers } from './service';
import { createSetup } from './setup';
import { ShipboxSelfHealer } from './self-heal';
import { repairedAt } from './self-repair';
import {
  dismissSelfHealSession, focusSelfHealSession, readSelfHealStatus, type SelfHealStatusSnapshot,
} from './self-heal-status';
import { createSseClient } from './sse-client';
import { readStartupRevision } from './startup-revision';
import { DaemonStore, resolveDaemonDbPath } from './store';
import { createTelegram, type Telegram } from './telegram';
import type { DaemonEvent, DaemonLocalConfig, DaemonLogger, DaemonPlugin, TriageEngine, WorkOrderRecord } from './types';
import {
  analyzeBacklogInRex, analyzeRequirementsInRex, applyTriageOverride, digestWorkOrderRequirement,
  discussWorkOrderQuestion, researchWorkOrderRequirement, resolveEngineOverride, syncCloudFeedbacksToStore, triageWorkOrderOrFeedback,
} from './inbox-actions';
import { getPendingDiscussion, hasActiveDiscussions, isDiscussionActive } from './investigate';
import {
  attachWorkOrderRex, forwardOperatorNoteToRex, shipBatchAction, shipWorkOrderAction, splitChildPrompt, splitWorkOrderAction, startAnsweredOrders, triggerWorkOrderAcpWorker,
  undoWorkOrderAction,
} from './work-order-actions';
import { hasActiveUndos } from './undo';

export {
  analyzeBacklogInRex, analyzeRequirementsInRex, digestWorkOrderRequirement, syncCloudFeedbacksToStore, triageWorkOrderOrFeedback,
  type AnalyzeBacklogRexOptions, type SyncCloudFeedbacksOptions, type TriageWorkOrderOrFeedbackOptions,
} from './inbox-actions';
export * from './work-order-actions';

export { createDaemonLogger };

export interface RunShipboxDaemonOptions {
  readonly baseUrl: string; readonly adminToken: string; readonly localInbox?: boolean; readonly dbPath?: string; readonly homeDir?: string;
  readonly appId?: string; readonly once?: boolean; readonly dryRun?: boolean; readonly noRex?: boolean;
  readonly httpPort?: number; readonly triageEngine?: TriageEngine; readonly fetchImpl?: typeof fetch;
  readonly execCmd?: ExecCmdFn; readonly extraPlugins?: readonly DaemonPlugin[];
  /** Root used to detect the source checkout this daemon started from. */ readonly startupRevisionRoot?: string;
  /** Shows handoff windows in place of Rex. */
  readonly handoffHost?: HandoffHost | null;
  readonly logger?: DaemonLogger; readonly signal?: AbortSignal;
}

export async function runShipboxDaemon(options: RunShipboxDaemonOptions) {
  const { baseUrl, adminToken, appId, execCmd, fetchImpl, noRex, dryRun, once, signal, handoffHost } = options;
  const runtimeRevision = await readStartupRevision({ root: options.startupRevisionRoot });
  const homeDir = resolveHomeDir(options.homeDir);
  const logger = options.logger ?? createDaemonLogger();
  const dbPath = options.dbPath ?? resolveDaemonDbPath(homeDir);
  const cfgPath = resolveDaemonConfigPath(homeDir);
  const port = resolveDaemonHttpPort(homeDir, options.httpPort, appId);
  const readRemoteUrl = createRemoteUrlReader();
  const engine = resolveEngineOverride(options.triageEngine);
  const loadGlobalConfig = () => loadDaemonGlobalConfig(false, homeDir);
  const readConfig = () => applyTriageOverride(loadDaemonLocalConfig(cfgPath), { engine });
  const resolvePolicy = (app = appId) => resolvePolicyForApp(readConfig(), app);
  const resolveRepoRoot = (app: string) =>
    resolveRepoRootForApp(app, { globalConfig: loadGlobalConfig(), daemonConfig: readConfig(), store, homeDir });
  const resolveDeploymentCheck = (app: string) =>
    resolvePolicy(app).dispatch.deploymentCheckCommand?.trim() || null;
  const executionResolver = (ctx: ExecutionResolveContext) => resolveHooksExecution(cfgPath, ctx.appId ?? appId, ctx, logger);
  const modelCatalog = createModelCatalog({
    homeDir, executionResolver, execCmd, fallbackModels: DEFAULT_AVAILABLE_MODELS,
  });
  const listCloudFeedback = (filter?: CloudFeedbackFilter) => listCloudFeedbackSummaries(baseUrl, adminToken, filter, fetchImpl);
  const inbox = createInboxAdminClient(baseUrl, adminToken, fetchImpl);
  const consoleWidget = createConsoleFeedback({
    baseUrl, inbox, logger, remoteUrl: () => readRemoteUrl(port),
    enabled: () => readConfig().consoleFeedback === true,
  });
  const store = new DaemonStore(dbPath);
  const local = { store, homeDir, logger, execCmd, handoffHost };
  let http: ReturnType<typeof startDaemonHttpServer> | undefined;
  let telegram: Telegram | undefined;

  const makeHealer = (app?: string) => new ShipboxSelfHealer({
    ...local, executionResolver,
    getPolicy: () => resolvePolicy(app).selfHeal,
    getRunner: () => resolvePolicy(app).dispatch.runner,
    getDaemonRepoPaths: () => readConfig().repoPaths,
    getHttpPort: () => http?.port ?? port,
    isRecovering: id => resolvePolicy(id).dispatch.autoRecover,
  });
  const healer = dryRun || noRex ? null : makeHealer();
  const onIncident = healer?.reportIncident.bind(healer);
  const triagePool = new AcpTriageSessionPool({ homeDir, logger, executionResolver });
  const useDetachedWorkers = !once && !dryRun && !execCmd && !fetchImpl && dbPath !== ':memory:';
  const guiSessionId = useDetachedWorkers ? await readCurrentMacosGuiSessionId() : null;
  const workerManager = new AcpWorkerManager({
    ...local, inbox, executionResolver, onIncident,
    // A worker process cannot reach an injected host, and must not open its incidents in Rex instead.
    detachedWorkers: useDetachedWorkers && { noRex: noRex || handoffHost !== undefined, dbPath, baseUrl, adminToken, guiSessionId },
  });
  function syncConcurrency(config: DaemonLocalConfig) {
    configureSplitLimits(config.splitLimits ?? null);
    workerManager.setMaxConcurrentWorkers(resolvePolicyForApp(config, appId).dispatch.maxConcurrentWorkers, config.perApp ?? {});
    return config;
  }
  syncConcurrency(readConfig());
  const shared = { loadGlobalConfig, loadDaemonConfig: () => syncConcurrency(readConfig()), homeDir, dryRun, inbox };
  let cancelCheck: ((workOrderId: string, reason: string) => void) | undefined;
  const bus = new PluginBus({
    store, logger, dryRun, appIdFilter: appId, inbox, onIncident,
    homeDir, execCmd, resolveRepoRoot, resolveDeploymentCheck,
    plugins: [
      {
        name: 'intake-check-cancel',
        async onFeedbackReceived(ev, ctx) {
          if (ctx.dryRun) return;
          for (const id of ctx.store.workOrderIdsForThread(ev.threadId)) cancelCheck?.(id, '收到新的有效反馈消息，原核查已中止');
        },
      },
      createDaemonHooksPlugin({ resolvePolicy, resolveRepoRoot, logger }),
      createAcpTriagePlugin({
        ...shared, triagePool, onIncident,
        discoverLiveTargets: handoffHost === undefined ? undefined : opts => discoverLiveRexTargets({ ...opts, handoffHost }),
      }),
      createAcpWorkerPlugin({ ...shared, execCmd, executionResolver, workerManager, onIncident, awaitCompletion: !!once }),
      createRexAgyCodexPlugin({ ...shared, executionResolver, execCmd, handoffHost, autoWakeRex: noRex ? false : undefined }),
      ...(options.extraPlugins ?? []),
    ],
  });
  const isWorkerActive = (id: string) => workerManager.isRunning(id);
  const paused = () => stopping || !!restart;
  const resumeQueuedWorkOrder = async (wo: WorkOrderRecord): Promise<boolean> => {
    const { mode, triage, dispatch } = resolvePolicy(wo.appId);
    const latest = store.getWorkOrder(wo.id);
    if (!latest || latest.status !== 'queued' || latest.activeRunId || latest.manualControl || workerManager.isRunning(wo.id)) {
      return false;
    }
    let operatorPrompt: string | undefined;
    if (latest.parentId) {
      const parent = store.getWorkOrder(latest.parentId);
      if (!parent || parent.status !== 'coordinating' || parent.manualControl || !parent.splitPlan?.autoDispatch) return false;
      const ev = evaluateSplitSchedule(store, parent).evaluations.get(latest.id);
      if (!ev) return false;
      if (ev.state === 'dependency_dropped') {
        transitionWorkOrder(store, {
          id: latest.id, appId: latest.appId, title: latest.title, track: latest.track,
          status: 'needs_human', workerError: `前置子单 ${ev.blockingDepId ?? ev.blockingDepKey} 未交付或已忽略，无法开始`,
        }, { expectedEpoch: latest.executionEpoch });
        return false;
      }
      // The child stays queued, and the daemon starts it after the restart.
      if (ev.state !== 'ready' || paused()) return false;
      operatorPrompt = splitChildPrompt(parent, latest);
    }
    const allowed = Boolean(latest.parentId && operatorPrompt) || (mode === 'acp-triage' && triage.enabled
      && (latest.track === 'A' ? triage.autoRunBugfix : triage.autonomousDefault));
    const repoRoot = allowed ? resolveRepoRoot(latest.appId) : null;
    if (!allowed || !repoRoot) {
      if (latest.parentId) {
        transitionWorkOrder(store, {
          id: latest.id, appId: latest.appId, title: latest.title, track: latest.track,
          status: 'needs_human', workerError: !repoRoot
            ? '拆分派发恢复失败：应用未绑定仓库或缺少仓库路径' : '拆分派发恢复失败：当前运行策略不允许自动执行',
        }, { expectedEpoch: latest.executionEpoch });
      }
      return false;
    }
    const running = workerManager.runWorkOrder(latest, {
      ...dispatch, repoRoot, trigger: 'initial',
      ...planWorker(dispatch, latest),
      promptTimeoutMs: dispatch.workerTimeoutMs,
      autoReplyNeedsInfo: triage.autoReplyNeedsInfo,
      operatorPrompt,
      homeDir, store, logger, inbox,
    });
    void running.catch(err => {
      logger.error('Resumed queued ACP worker error', { workOrderId: wo.id, error: errMsg(err) });
      if (!latest.parentId) return;
      const current = store.getWorkOrder(latest.id);
      if (current && current.status === 'queued' && !current.activeRunId) {
        transitionWorkOrder(store, {
          id: current.id, appId: current.appId, title: current.title, track: current.track,
          status: 'needs_human', workerError: `拆分派发恢复失败：${errMsg(err).slice(0, 300)}`,
        }, { expectedEpoch: current.executionEpoch });
      }
    });
    return true;
  };
  const automatic: ConstructorParameters<typeof WorkRecovery>[0] & { inbox: typeof inbox } = {
    ...local, inbox, appId, workerManager, resolvePolicy, resolveRepoRoot, paused,
    repairedAt: fault => repairedAt(homeDir, fault),
    onExhausted: healer ? async incident => {
      const { outcome } = await healer.reportIncident(incident);
      return !['failed', 'skipped_busy', 'skipped_rate_limit', 'skipped_quota_exhausted'].includes(outcome);
    } : undefined,
  };
  const recovery = new WorkRecovery(automatic);
  const listApps = () => {
    const { repoPaths, perApp } = readConfig();
    return appId ? [appId] : [...new Set([...Object.keys(repoPaths ?? {}), ...Object.keys(perApp ?? {})])];
  };
  let cachedModels: AvailableModelsSnapshot['modelsByRunner'] = {};
  const errorDesk = inbox.errors ? new ErrorDesk({
    store, inbox: inbox.errors, homeDir, listApps, resolvePolicy, executionResolver,
    listAvailableModels: runner => cachedModels[runner] ?? [],
    paused,
    logger,
  }) : undefined;
  const checks = new IntakeCheck({
    ...automatic, executionResolver, listCloudFeedback, errorDesk, listApps,
  });
  cancelCheck = (id, reason) => { checks.cancelIntakeCheck(id, reason); };
  const reconciler = new DaemonReconciler({
    // Work that already started goes first. Error Desk triages raw errors before heavy Layer 2 code checks run.
    recover: async () => {
      await forgetDeletedFeedback({ ...local, workerManager, resolveRepoRoot });
      // Only the daemon that owns the saved orders backs them up.
      if (useDetachedWorkers) {
        try { backUpDaemonIfDue(homeDir, DAEMON_VERSION); } catch (error) { logger.warn('Could not back up orders and settings', { error: errMsg(error) }); }
      }
      if (!stopping && !restart) await startAnsweredOrders({ ...local, inbox, workerManager });
      await recovery.runOnce();
      await errorDesk?.runOnce();
      await checks.runOnce();
    },
    followIntake: () => followIntake({ ...shared, store, logger, appId, triagePool, resumeQueuedWorkOrder, onIncident }),
    allowIntake: app => {
      const p = resolvePolicy(app);
      return p.mode === 'acp-triage' && p.triage.enabled && p.triage.intakeMode === 'live' && p.triage.autoReplyNeedsInfo;
    },
    ...local, inbox, appId, onIncident, isWorkerActive, resumeQueuedWorkOrder, currentGuiSessionId: guiSessionId,
    resolveRepoRoot, resolveDeploymentCheck, allowAutoShip: app => resolvePolicy(app).dispatch.allowAutoShip,
    listCloudFeedback: filter => listCloudFeedback({ ...filter, source: 'all' }),
  });

  const sse = createSseClient({ baseUrl, adminToken, fetchImpl, logger });
  const startedAtMs = Date.now();
  let sseConnected = false;
  let lastEventAt: string | null = null;
  let eventsSeen = 0;
  let cursor = store.getCursor(appId);
  const summary = () => ({ eventsSeen, cursor: store.getCursor(appId) });
  async function receive(event: DaemonEvent) {
    eventsSeen++;
    lastEventAt = new Date().toISOString();
    if (!dryRun && event.eventType === 'feedback.deleted') {
      for (const id of store.workOrderIdsForThread(event.threadId)) checks.cancelIntakeCheck(id, '反馈已删除，原核查已中止');
    }
    await bus.enqueue(event);
    if (dryRun && !once) cursor = Math.max(cursor, event.id);
  }

  let stopping = signal?.aborted ?? false;
  let stream = new AbortController();
  let restart: { at: string; hot: boolean } | undefined;
  function stop() {
    stopping = true;
    stream.abort();
  }

  function canPreserve(active: string[]) {
    return !active.length || (!workerManager.getInProcessActiveWorkOrderIds().length && serviceKeepsWorkers(homeDir));
  }

  function requestRestart({ drain, cancel }: { drain?: boolean; cancel?: boolean } = {}): DaemonRestartResponse {
    const activeWorkers = workerManager.getActiveWorkOrderIds();
    if (cancel) {
      const state = restart ? 'cancelled' : 'idle';
      restart = undefined;
      if (state === 'cancelled') {
        void startAnsweredOrders({ ...local, inbox, workerManager }).catch(err =>
          logger.warn('Failed starting answered orders after cancelling drain', { error: errMsg(err) }),
        );
      }
      return {
        state, draining: false, requestedAt: null, activeWorkers,
        message: state === 'cancelled' ? '已取消排空重启，恢复接收新反馈' : '当前未处于排空重启状态',
      };
    }
    const requestedAt = restart?.at ?? new Date().toISOString();
    restart = { at: requestedAt, hot: !drain && canPreserve(activeWorkers) };
    stream.abort();
    if (!restart.hot) {
      return {
        state: 'draining', draining: true, requestedAt, activeWorkers,
        message: `已进入排空重启模式，等待 ${activeWorkers.length} 个运行中 ACP 任务完成后自动重启（期间不中断任务、暂停消费新事件）`,
      };
    }
    return {
      state: 'restarting', draining: true, requestedAt, activeWorkers: [],
      preservedWorkers: activeWorkers.length ? activeWorkers : undefined,
      message: activeWorkers.length
        ? `正在热重启，保留 ${activeWorkers.length} 个独立运行中的 ACP 任务，新进程启动后自动接管`
        : '当前无运行中 ACP 任务，正在优雅重启',
    };
  }

  let cached: { at: number; snapshot: SelfHealStatusSnapshot } | undefined;
  const actions = { ...local, inbox, workerManager };
  const cloud = { baseUrl, adminToken, store, homeDir, logger, triagePool, inbox, fetchImpl, triageEngine: engine };
  function serve() {
    void modelCatalog.load({ wait: false }).then(snap => { cachedModels = snap.modelsByRunner; }).catch(() => {});
    return startDaemonHttpServer({
      ...local, port, appId, resolveRepoRoot, resolveDeploymentCheck,
      getRemoteUrl: () => readRemoteUrl(port),
      getConsoleWidget: consoleWidget,
      setup: createSetup({ homeDir, fetchImpl, inbox: { url: baseUrl, adminToken, local: options.localInbox } }),
      createTelegram: readBoard => telegram = createTelegram({ store, homeDir, logger, fetchImpl, readBoard, consoleUrl: () => readRemoteUrl(port) }),
      getRuntimeState: () => ({
        sseConnected, startedAtMs, lastEventAt, draining: !!restart, drainRequestedAt: restart?.at,
        activeWorkers: workerManager.getActiveWorkOrderIds(), runtimeRevision,
      }),
      loadAvailableModels: opts => modelCatalog.load(opts),
      loadConfig: () => syncConcurrency(readConfig()),
      saveConfig: next => {
        saveDaemonLocalConfig(next, cfgPath);
        syncConcurrency(next);
      },
      listCloudFeedback,
      getCloudFeedback: async id => {
        const feedback = await inbox.getFeedback(id);
        return feedback && toCloudFeedbackDetailLite(feedback);
      },
      requestInbox: inbox.request,
      fetchCloudAsset: inbox.downloadAssetBytes,
      fetchCloudScreenshot: inbox.downloadScreenshotBytes,
      createFeedback: inbox.createFeedback,
      uploadAsset: inbox.uploadAsset,
      reviewObservation: inbox.reviewObservation,
      errorInbox: inbox.errors,
      errorDesk,
      replyCloudFeedback: async (threadId, input) => {
        const ok = await inbox.replyFeedback(threadId, input);
        if (ok && !dryRun) for (const id of store.workOrderIdsForThread(threadId)) checks.cancelIntakeCheck(id, '对话已回复，原核查已中止');
        return ok;
      },
      updateCloudFeedbackStatus: inbox.updateFeedbackStatus,
      isWorkerActive,
      isDiscussionActive,
      getPendingDiscussion,
      getWorkerProgress: id => workerManager.getProgress(id),
      listWorkerProgress: () => workerManager.listProgress(),
      onTriageWorkOrder: (id, opts) => {
        if (!dryRun) {
          const wo = store.getWorkOrder(id) ?? store.findWorkOrderForThread(undefined, id);
          if (wo) checks.cancelIntakeCheck(wo.id, '开始重新分诊，原核查已中止');
        }
        return triageWorkOrderOrFeedback({
          ...cloud, id, model: opts?.model, allowAutoDispatch: opts?.dispatch, check:opts?.check, dryRun,
        });
      },
      onRunAcpWorker: (workOrderId, opts) => {
        syncConcurrency(readConfig());
        return triggerWorkOrderAcpWorker({ ...actions, ...opts, workOrderId, background: true });
      },
      onForwardOperatorNoteToRex: (workOrderId, body) => forwardOperatorNoteToRex({ ...actions, workOrderId, body }),
      onCancelAcpWorker: id => workerManager.cancelWorkOrder(id, store),
      onAttachRex: (workOrderId, opts) => attachWorkOrderRex({ ...actions, ...opts, workOrderId }),
      onShipBatch: ids => shipBatchAction(actions, ids),
      onShipWorkOrder: (workOrderId, opts) => shipWorkOrderAction({ ...actions, ...opts, workOrderId }),
      onUndoWorkOrder: workOrderId => void undoWorkOrderAction({ ...local, inbox, workOrderId }),
      onSplitWorkOrder: (workOrderId, opts) => splitWorkOrderAction({ ...actions, ...opts, workOrderId, paused }),
      onSyncInbox: opts => syncCloudFeedbacksToStore({ ...cloud, ...opts, appId: opts?.appId ?? appId }),
      onAnalyzeBacklogRex: opts => analyzeBacklogInRex({ ...local, appId: opts?.appId ?? appId }),
      onDigestWorkOrder: workOrderId => digestWorkOrderRequirement({ ...cloud, workOrderId }),
      onResearchWorkOrder: (workOrderId, opts) => researchWorkOrderRequirement({ ...cloud, ...opts, workOrderId }),
      onDiscussWorkOrder: (workOrderId, opts) => discussWorkOrderQuestion({ ...cloud, ...opts, workOrderId, workerActive: isWorkerActive }),
      onAnalyzeRequirementsRex: opts => analyzeRequirementsInRex({ ...local, inbox, ...opts, appId: opts?.appId ?? appId }),
      onWorkOrderClosed: async wo => {
        const repoRoot = wo.worktreePath && resolveRepoRoot(wo.appId);
        if (repoRoot) return (await cleanupWorkOrderWorktreeIfSafe(wo, { ...local, repoRoot })).workOrder;
      },
      onFocusSelfHeal: () => {
        cached = undefined;
        return focusSelfHealSession(local);
      },
      onDismissSelfHeal: () => {
        cached = undefined;
        return dismissSelfHealSession({ homeDir });
      },
      getSelfHealStatus: async opts => {
        const { enabled, reuseWindowMs } = resolvePolicy().selfHeal;
        if (!opts?.fresh && cached && Date.now() - cached.at < 5000 && cached.snapshot.enabled === enabled) return cached.snapshot;
        const snapshot = await readSelfHealStatus({ ...local, enabled, reuseWindowMs, checkLive: !noRex });
        cached = { at: Date.now(), snapshot };
        return snapshot;
      },
      onTriggerWorkOrderSelfHeal: async id => {
        const wo = store.getWorkOrder(id);
        if (!wo) throw new Error(`WorkOrder '${id}' not found`);
        const result = await (healer ?? makeHealer(wo.appId)).reportIncident({
          kind: wo.status === 'ready_review' ? 'auto_ship_failed' : 'worker_failed',
          appId: wo.appId, workOrderId: id, threadId: wo.primaryThreadId ?? wo.threadIds[0] ?? null,
          title: wo.title, targetRepoRoot: resolveRepoRoot(wo.appId), worktreePath: wo.worktreePath,
          acpSessionId: wo.acpSessionId, accountSlot: wo.accountSlot, workerModel: wo.workerModel,
          error: wo.workerError?.trim() || `手动发起自愈排查（当前状态：${wo.status}）`,
        }, { manual: true, focus: true });
        cached = undefined;
        return result;
      },
      onRequestRestart: requestRestart,
      getRecovery: wo => recovery.view(wo) ?? checks.view(wo),
      listFaults: app => recovery.faults(app),
      onResumeFault: id => {
        const result = recovery.resumeFault(id);
        // Do not make the person wait for the next cycle. The reconciler starts the rest.
        if (result?.resumed.length) void recovery.runOnce().catch(error => logger.warn('Could not resume right away', { error: errMsg(error) }));
        return result;
      },
    });
  }

  try {
    if (once) {
      for (let page = 0; page < 50; page++) {
        const batch = await sse.pollOnce(cursor, { appId, limit: 100, signal });
        for (const event of batch.events) await receive(event);
        if (batch.events.length < 100 || batch.lastEventId <= cursor) break;
        cursor = batch.lastEventId;
      }
      return summary();
    }

    signal?.addEventListener('abort', stop, { once: true });
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    if (!dryRun) {
      await reconciler.reconcileOrphanedWorkers(true);
      reconciler.start();
    }
    if (port > 0) {
      http = serve();
      if (!dryRun) telegram?.start();
      logger.info('shipboxd HTTP API listening', { url: http.url, port: http.port });
    }
    while (!stopping) {
      if (restart) {
        const active = workerManager.getActiveWorkOrderIds();
        if (!hasActiveDiscussions() && !hasActiveUndos() && (!active.length || (restart.hot && canPreserve(active)))) break;
        await Bun.sleep(250);
        continue;
      }
      // Cancel can arrive while the previous stream is finishing an event.
      stream = new AbortController();
      await sse.connectStream({
        getCursor: () => dryRun ? cursor : store.getCursor(appId),
        appId, signal: stream.signal, onEvent: receive,
        onStateChange: connected => { sseConnected = connected; },
      });
    }
    return summary();
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    signal?.removeEventListener('abort', stop);
    reconciler.stop();
    telegram?.stop();
    // Preserve the restart acknowledgement while stopping new requests.
    await http?.close(!restart);
    await errorDesk?.dispose();
    await checks.dispose();
    await workerManager.dispose();
    await triagePool.close();
    store.close();
  }
}

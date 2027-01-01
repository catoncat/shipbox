import path from 'node:path';
import { orderReview } from './order-review';
import { readOwnerHistory } from './work-order-discussions';
import { intakeEnabled } from './intake-step';
import { registerWorkOrderActions } from './http-work-orders';
import { isClosedFeedbackStatus, isUnconfirmedObservation, parseGlobalConfig, saveGlobalConfig, type GlobalShipboxConfig } from '@shipbox/core';
import { ExecutionOwnershipError, transitionWorkOrder } from './work-order-transitions';
import type { DeliveryPeople, FeedbackDiagnostics, FeedbackMessageRecord, FeedbackSummaryItem } from '@shipbox/core';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { assertNotLiveStateInTest, DAEMON_VERSION, errMsg, loadDaemonGlobalConfig, resolveGlobalConfigPath, resolveHomeDir } from './env';
import {
  HttpApiError, buildDetailShots, buildProofShots, countOrders, computeMetricsFromBatch, computeSingleWorkOrderHistory,
  accessGuard, assertRemotePolicyPatch, filterAndSortByBucket, isRemoteRequest, jsonWithEtag, loadBatchHistorySources, optBool, optString, optStringList, parseBucket, proxyBinary,
  buildNoteShots, readAsset, readJsonObject, serializeWorkOrder, toInboxItem,
} from './http-helpers';
import type { PipelineFault, PipelineFaultResumed, WorkOrderRecovery } from './client';
import { workOrderIssue, workOrderTakeover, type ActionContext } from './work-order-eligibility';
import { resolveWorkOrderProofsDir } from './proof-gate';
import { InboxRejectedError, type InboxAdminClient } from './inbox-client';
import { DEFAULT_BOARD_ERROR_WINDOW_DAYS, findErrorFamily, listErrorFamilies, resolveErrorFamily } from './error-families';
import { ErrorDesk } from './error-desk';
import { ERROR_MUTE_MODES, type ErrorMuteMode } from './error-desk-types';
import { promoteErrorFamily } from './intake-sources';
import { mergeDaemonConfig, resolvePolicyForApp, sanitizeDaemonConfigPatch } from './policy';
import { listConfiguredApps } from './repo';
import { cleanOneLine } from './triage-prompt';
import { awaitsRestart, collectWorkOrderThreadIds, importCloudFeedback, syncUntrackedFeedback } from './work-order-state';
import type { RunRequirementDigestResult } from './requirement-digest';
import type { RunRequirementResearchResult } from './requirement-research';
import type { RunSingleFeedbackTriageResult } from './plugin-acp-triage';
import type { AttachWorkOrderInRexResult } from './plugin-rex';
import type { OpenBacklogAnalysisResult } from './handoff-analysis';
import type { AnalyzeRequirementsRexResult } from './inbox-actions';
import type { ShipWorkOrderResult } from './ship';
import type { AttachWorkOrderRexOptions, ShipWorkOrderActionOptions, SplitWorkOrderActionResult, TriggerWorkOrderAcpWorkerOptions } from './work-order-actions';
import type { SelfHealTriggerResult } from './self-heal';
import type { SelfHealDismissResult, SelfHealFocusResult, SelfHealStatusSnapshot } from './self-heal-status';
import { releaseInstall } from './release-install';
import { discoverInstalledSkills } from './skills';
import { createRemoteUrlReader } from './remote-url';
import type { AvailableModelsSnapshot } from './model-discovery';
import { registerData } from './http-data';
import { registerSetup } from './http-setup';
import type { Setup } from './setup';
import { registerTelegram, type ReadBoard, type Telegram } from './telegram';
import { registerWebConsole } from './web-console';
import type { ConsoleWidget } from './console-feedback';
import { deliveryEvidence } from './deployment-receipt';
import { computeInboxOverviewStats } from './work-order-history';
import type { DiscussWorkOrderResult } from './investigate';
import { isUndoing, orderUndo } from './undo';
import { readWorkOrderActivityTimeline } from './worker-timeline';
import {
  WORK_ORDER_STATUSES, type DaemonLocalConfig, type DaemonLogger, type DaemonStoreApi,
  type PendingWorkOrderDiscussion, type TriageDecision, type WorkerLiveProgress, type WorkOrderRecord,
} from './types';

export type { WorkerLiveProgress } from './types';

export const DEFAULT_AVAILABLE_MODELS: readonly string[] = [];

export interface CloudFeedbackFilter {
  readonly appId?: string;
  readonly status?: string;
  readonly kind?: string;
  readonly source?: string;
  readonly limit?: number;
  readonly onPeople?: (counts: DeliveryPeople) => void;
}

export interface CloudFeedbackSummaryLite extends Omit<FeedbackSummaryItem,
  'pageTitle' | 'annotationKind' | 'source' | 'status' | 'route' | 'author' | 'primaryAssetId'> {
  readonly source?: string | null;
  readonly status: string;
  readonly route: string | null;
  readonly author: string | null;
  readonly primaryAssetId: string | null;
}

interface CloudMessage extends Pick<FeedbackMessageRecord, 'id' | 'body' | 'createdAt'> {
  readonly role: string;
  readonly author: string | null;
  readonly quickReplies?: readonly string[];
  readonly evidences?: readonly {
    readonly id?: string; readonly kind?: string; readonly assetId?: string | null;
    readonly ext?: string | null; readonly originalName?: string | null; readonly sizeBytes?: number | null;
    readonly route?: string | null; readonly note?: string | null;
  }[];
}

export interface CloudFeedbackDetailLite extends CloudFeedbackSummaryLite {
  readonly message: string;
  readonly pageTitle?: string | null;
  readonly resolutionNote?: string | null;
  readonly diagnostics?: Partial<FeedbackDiagnostics> | null;
  readonly messages?: readonly CloudMessage[];
}

export interface DaemonRestartResponse {
  readonly state: 'restarting' | 'draining' | 'cancelled' | 'idle';
  readonly draining: boolean;
  readonly activeWorkers: readonly string[];
  readonly preservedWorkers?: readonly string[];
  readonly requestedAt: string | null;
  readonly message: string;
}

type RunOptions = Pick<TriggerWorkOrderAcpWorkerOptions, 'model' | 'runner' | 'workerTier' | 'skills' | 'prompt' | 'replyOnShip' | 'handback'>;
type AttachOptions = Pick<AttachWorkOrderRexOptions, 'forceNew' | 'prompt' | 'autoContinue'>;
type ShipOptions = Pick<ShipWorkOrderActionOptions, 'commitDirty' | 'dryRun' | 'verifyOnly' | 'waitForLock' | 'resolutionNote'>;
type TriageResult = Omit<RunSingleFeedbackTriageResult, 'decision'> & { readonly decision?: TriageDecision };

export interface DaemonHttpServerDeps {
  readonly store: DaemonStoreApi; readonly port: number; readonly homeDir?: string; readonly version?: string;
  readonly appId?: string;
  readonly getRuntimeState: () => {
    readonly sseConnected: boolean; readonly startedAtMs: number; readonly lastEventAt: string | null;
    readonly draining?: boolean; readonly drainRequestedAt?: string | null; readonly activeWorkers?: readonly string[];
    readonly runtimeRevision?: string | null;
  };
  readonly loadConfig: () => DaemonLocalConfig; readonly saveConfig: (cfg: DaemonLocalConfig) => void;
  readonly loadPricing?: () => GlobalShipboxConfig;
  readonly savePricing?: (cfg: GlobalShipboxConfig) => void;
  readonly listAvailableModels?: () => readonly string[];
  readonly loadAvailableModels?: (opts?: { refresh?: boolean; wait?: boolean }) => Promise<AvailableModelsSnapshot>;
  readonly isWorkerActive?: (workOrderId: string) => boolean;
  readonly isDiscussionActive?: (workOrderId: string) => boolean;
  readonly getPendingDiscussion?: (workOrderId: string) => PendingWorkOrderDiscussion | null;
  readonly getRemoteUrl?: () => string | null;
  readonly setup?: Setup;
  readonly requestInbox?: InboxAdminClient['request'];
  readonly createTelegram?: (readBoard: ReadBoard) => Telegram;
  readonly getConsoleWidget?: () => Promise<ConsoleWidget | null>;
  readonly getRecovery?: (wo: WorkOrderRecord) => WorkOrderRecovery | null;
  readonly listFaults?: (appId?: string) => PipelineFault[];
  readonly onResumeFault?: (id: string) => PipelineFaultResumed | null;
  readonly getWorkerProgress?: (workOrderId: string) => WorkerLiveProgress | null;
  readonly listWorkerProgress?: () => Readonly<Record<string, WorkerLiveProgress>>;
  readonly listCloudFeedback?: (filter?: CloudFeedbackFilter) => Promise<CloudFeedbackSummaryLite[]>;
  readonly getCloudFeedback?: (id: string) => Promise<CloudFeedbackDetailLite | null>;
  readonly fetchCloudAsset?: InboxAdminClient['downloadAssetBytes'];
  readonly fetchCloudScreenshot?: InboxAdminClient['downloadScreenshotBytes'];
  readonly createFeedback?: InboxAdminClient['createFeedback'];
  readonly uploadAsset?: InboxAdminClient['uploadAsset'];
  readonly reviewObservation?: InboxAdminClient['reviewObservation'];
  readonly errorInbox?: InboxAdminClient['errors'];
  readonly errorDesk?: ErrorDesk;
  readonly replyCloudFeedback?: InboxAdminClient['replyFeedback'];
  readonly updateCloudFeedbackStatus?: InboxAdminClient['updateFeedbackStatus'];
  readonly onTriageWorkOrder: (id: string, opts?: { model?: string; force?: boolean; dispatch?: boolean; check?: boolean }) => Promise<TriageResult>;
  readonly onRunAcpWorker: (id: string, opts?: RunOptions) => Promise<{ started: boolean; workOrder: WorkOrderRecord }>;
  readonly onForwardOperatorNoteToRex?: (workOrderId: string, body: string) => Promise<{ readonly delivered: boolean; readonly workOrder?: WorkOrderRecord }>;
  readonly onCancelAcpWorker?: (workOrderId: string) => Promise<{ readonly cancelled: boolean; readonly workOrder: WorkOrderRecord | null; readonly message?: string }>;
  readonly onAttachRex: (id: string, opts?: AttachOptions) => Promise<AttachWorkOrderInRexResult>;
  readonly onShipBatch?: (ids: string[]) => ReturnType<typeof import('./customer-batch').shipCustomerBatch>;
  readonly onShipWorkOrder?: (id: string, opts?: ShipOptions) => Promise<ShipWorkOrderResult>;
  readonly onUndoWorkOrder?: (id: string) => void;
  readonly onSplitWorkOrder?: (id: string, opts: {
    action: 'propose' | 'apply' | 'rollback'; plan?: import('./types').SplitProposal;
    mode?: import('./types').SplitMode; idempotencyKey?: string; expectedPlanHash?: string; dispatch?: boolean;
  }) => Promise<SplitWorkOrderActionResult>;
  readonly onSyncInbox?: (opts?: { readonly autoTriage?: boolean; readonly appId?: string }) => Promise<{ readonly imported: number; readonly triaged: number; readonly skipped: number }>;
  readonly onAnalyzeBacklogRex?: (opts?: { appId?: string }) => Promise<OpenBacklogAnalysisResult>;
  readonly onDigestWorkOrder?: (id: string) => Promise<Omit<RunRequirementDigestResult, 'ok'>>;
  readonly onResearchWorkOrder?: (id: string, opts?: { readonly model?: string; readonly prompt?: string }) => Promise<Omit<RunRequirementResearchResult, 'ok'>>;
  readonly onDiscussWorkOrder?: (id: string, opts: { readonly body: string; readonly files?: readonly string[]; readonly model?: string; readonly mayStart?: boolean }) => Promise<DiscussWorkOrderResult>;
  readonly onAnalyzeRequirementsRex?: (opts?: { appId?: string; workOrderId?: string; forceNew?: boolean }) => Promise<AnalyzeRequirementsRexResult>;
  readonly onWorkOrderClosed?: (wo: WorkOrderRecord) => Promise<WorkOrderRecord | void>;
  readonly resolveRepoRoot?: (appId: string) => string | null;
  readonly resolveDeploymentCheck?: (appId: string) => string | null;
  readonly onRequestRestart?: (opts?: { readonly cancel?: boolean; readonly drain?: boolean }) => Promise<DaemonRestartResponse> | DaemonRestartResponse;
  readonly getSelfHealStatus?: (opts?: { readonly fresh?: boolean }) => Promise<SelfHealStatusSnapshot>;
  readonly onFocusSelfHeal?: () => Promise<SelfHealFocusResult>;
  readonly onDismissSelfHeal?: () => Promise<SelfHealDismissResult> | SelfHealDismissResult;
  readonly onTriggerWorkOrderSelfHeal?: (workOrderId: string) => Promise<SelfHealTriggerResult>;
  readonly logger?: DaemonLogger;
}

const rejected = (error: unknown): never => {
  throw error instanceof InboxRejectedError ? new HttpApiError(502, error.code, error.message) : error;
};

export function createDaemonHttpApp(deps: DaemonHttpServerDeps, getActualPort?: () => number): Hono {
  const app = new Hono();
  const resolvePort = () => getActualPort?.() ?? deps.port;
  const localBaseUrl = () => `http://127.0.0.1:${resolvePort()}`;
  const defaultRemoteUrl = createRemoteUrlReader();
  const readRemoteUrl = () => deps.getRemoteUrl ? deps.getRemoteUrl() : defaultRemoteUrl(resolvePort());

  const requireWorkOrder = (id: string, appId?: string): WorkOrderRecord => {
    const wo = deps.store.getWorkOrder(id);
    if (!wo || (appId !== undefined && wo.appId !== appId)) throw new HttpApiError(404, 'not_found', `WorkOrder '${id}' not found`);
    return wo;
  };

  const recoveryOf = (wo: WorkOrderRecord) => deps.getRecovery?.(wo) ?? null;

  const actionContext = (): ActionContext => {
    const { draining = false, activeWorkers } = deps.getRuntimeState();
    return {
      store: deps.store, draining,
      workerActive: deps.isWorkerActive ?? (id => activeWorkers?.includes(id) ?? false),
      discussionActive: deps.isDiscussionActive ?? (id => Boolean(deps.getPendingDiscussion?.(id))),
      undoing: isUndoing,
      checkEnabled: appId => intakeEnabled(resolvePolicyForApp(deps.loadConfig(), appId)),
    };
  };

  type FeedbackIndexEntry = { feedback: Map<string, CloudFeedbackSummaryLite>; people?: DeliveryPeople; fetchedAt: number };
  const feedbackIndexCache = new Map<string, FeedbackIndexEntry>();
  const feedbackIndexInFlight = new Map<string, Promise<FeedbackIndexEntry>>();
  const FEEDBACK_INDEX_TTL_MS = 3_000;

  // Order state is local, so a list that was read before is shown at once and refreshed behind it.
  // Only the first read waits for the cloud, which can take many seconds.
  async function feedbackIndex(appId?: string, onPeople?: CloudFeedbackFilter['onPeople']) {
    const key = appId ?? '';
    const now = Date.now();
    const cached = feedbackIndexCache.get(key);
    if (cached && now - cached.fetchedAt < FEEDBACK_INDEX_TTL_MS) {
      if (cached.people && onPeople) onPeople(cached.people);
      return cached.feedback;
    }

    let pending = feedbackIndexInFlight.get(key);
    if (!pending) {
      pending = (async (): Promise<FeedbackIndexEntry> => {
        const feedback = new Map<string, CloudFeedbackSummaryLite>();
        let people: DeliveryPeople | undefined;
        try {
          const summaries = await deps.listCloudFeedback?.({
            appId,
            source: 'all',
            limit: 200,
            onPeople: p => { people = p; },
          });
          for (const item of summaries ?? []) feedback.set(item.id, item);
          const entry: FeedbackIndexEntry = { feedback, people, fetchedAt: Date.now() };
          feedbackIndexCache.set(key, entry);
          return entry;
        } catch (err) {
          deps.logger?.warn('cloud feedback list unavailable; serving local data', { error: errMsg(err) });
          return { feedback, people, fetchedAt: 0 };
        } finally {
          feedbackIndexInFlight.delete(key);
        }
      })();
      feedbackIndexInFlight.set(key, pending);
    }

    const result = cached ?? await pending;
    if (result.people && onPeople) onPeople(result.people);
    return result.feedback;
  }

  // Read orders, activity and costs together after the network request completes.
  const reviewOf = (wo: WorkOrderRecord) => wo.status === 'ready_review'
    ? orderReview(deps.store, wo, resolvePolicyForApp(deps.loadConfig(), wo.appId).dispatch, deps.resolveRepoRoot)
    : null;

  async function orderList(
    orders: WorkOrderRecord[], feedback: Map<string, CloudFeedbackSummaryLite>, bucket: string, progress = deps.listWorkerProgress?.(),
  ) {
    const history = loadBatchHistorySources(deps.store);
    const actions = actionContext();
    const entries = await Promise.all(orders.map(async wo => {
      const cloud = collectWorkOrderThreadIds(wo).map(id => feedback.get(id)).find(Boolean) ?? null;
      const metrics = computeMetricsFromBatch(wo, cloud, history);
      const live = progress ? progress[wo.id] : deps.getWorkerProgress?.(wo.id);
      const { workOrder } = serializeWorkOrder(
        wo, cloud, live ?? null, metrics, await reviewOf(wo), history.runs.get(wo.id), history.deliveries.get(wo.id), actions, recoveryOf(wo), deps.homeDir,
        history.events.get(wo.id), orderUndo(wo.id, history.events.get(wo.id)),
      );
      return { workOrder, cloud, metrics };
    }));
    return { entries, page: filterAndSortByBucket(entries, bucket) };
  }

  function inboxItems(page: Awaited<ReturnType<typeof orderList>>['page']) {
    const baseUrl = localBaseUrl(), notes = deps.store.operatorNotes.waiting(), { draining } = deps.getRuntimeState();
    return page.map(({ workOrder, cloud }) => toInboxItem(
      workOrder, cloud, baseUrl, notes.get(workOrder.id), Boolean(draining) && notes.has(workOrder.id) && awaitsRestart(deps.store, workOrder),
    ));
  }

  /** The open orders as the console shows them. Null while it is not known who asked a question. */
  const readBoard: ReadBoard = async () => {
    const open = deps.store.listWorkOrders().filter(wo => wo.status !== 'shipped' && wo.status !== 'dropped');
    // Only a question needs the cloud: it goes to the customer or to the owner, whoever wrote the report.
    const asks = open.some(wo => wo.status === 'needs_info');
    const feedback = asks ? await feedbackIndex() : new Map<string, CloudFeedbackSummaryLite>();
    if (asks && !feedbackIndexCache.has('')) return null;
    return { items: inboxItems((await orderList(open, feedback, 'all')).page), faults: deps.listFaults?.() ?? [] };
  };

  const safeCloudDetail = async (threadId: string): Promise<CloudFeedbackDetailLite | null> => {
    try { return await deps.getCloudFeedback?.(threadId) ?? null; } catch (err) {
      deps.logger?.warn('cloud feedback detail unavailable', { threadId, error: errMsg(err) });
      return null;
    }
  };

  app.onError((err, c) => {
    if (err instanceof ExecutionOwnershipError) return c.json({ ok: false, code: 'work_order_changed', error: '工单已变化，请刷新后重试。' }, 409);
    if (err instanceof HttpApiError) return c.json({ ok: false, code: err.code, error: err.message }, err.status);
    deps.logger?.error('daemon http api error', { path: c.req.path, error: errMsg(err) });
    return c.json({ ok: false, code: 'internal_error', error: errMsg(err) || 'Internal server error' }, 500);
  });
  app.notFound(c => c.json({ ok: false, code: 'not_found', error: 'Not found' }, 404));
  app.use('*', accessGuard(deps.loadConfig));
  // The order list is megabytes of text and a phone reads it every few seconds.
  const compressed = compress();
  app.use('*', (c, next) => isRemoteRequest(c) ? compressed(c, next) : next());
  registerWebConsole(app, undefined, { widget: deps.getConsoleWidget });
  if (deps.setup) registerSetup(app, deps.setup);
  if (deps.requestInbox) registerData(app, deps.requestInbox, resolveHomeDir(deps.homeDir));
  const telegram = deps.createTelegram?.(readBoard);
  if (telegram) registerTelegram(app, telegram);

  app.get('/api/health', async c => {
    const rt = deps.getRuntimeState();
    const sh = await deps.getSelfHealStatus?.({ fresh: false }).catch(() => null);
    const progress = deps.listWorkerProgress?.();
    const activeWorkers = rt.activeWorkers ?? Object.keys(progress ?? {});
    const counts = countOrders(deps.store.listWorkOrders(), Object.keys(deps.loadConfig().repoPaths ?? {}), undefined, progress);
    const remoteUrl = readRemoteUrl();
    return c.json({
      ok: true, service: 'shipboxd', version: deps.version ?? DAEMON_VERSION, port: resolvePort(),
      remoteUrl: remoteUrl ?? undefined, usdToCny: loadPricing().usdToCny,
      runtimeRevision: rt.runtimeRevision ?? null,
      sseConnected: rt.sseConnected, cursor: deps.store.getCursor(deps.appId),
      uptimeSec: Math.max(0, Math.floor((Date.now() - rt.startedAtMs) / 1000)),
      lastEventAt: rt.lastEventAt, ...counts,
      draining: Boolean(rt.draining),
      drainRequestedAt: rt.drainRequestedAt || undefined, activeWorkers,
      telegram: telegram && { chat: telegram.read().chat, problem: telegram.read().problem?.code },
      selfHeal: sh ? { enabled: sh.enabled, activeSession: sh.activeSession, recentIncidentCount: sh.recentIncidentCount, lastRepair: sh.lastRepair } : undefined,
    });
  });

  app.get('/api/self-heal', async c => {
    if (!deps.getSelfHealStatus) {
      return c.json({ ok: true, enabled: false, activeSession: null, recentIncidents: [], recentIncidentCount: 0, lastRepair: null });
    }
    const status = await deps.getSelfHealStatus({ fresh: true });
    return c.json({ ok: true, ...status });
  });

  app.post('/api/self-heal/focus', async c => {
    if (!deps.onFocusSelfHeal) throw new HttpApiError(503, 'self_heal_unavailable', 'Self-heal focus is not configured');
    await readJsonObject(c);
    const res = await deps.onFocusSelfHeal();
    if (!res.ok) throw new HttpApiError(404, 'no_active_self_heal', res.message);
    return c.json({ ...res, ok: true });
  });

  app.post('/api/self-heal/dismiss', async c => {
    if (!deps.onDismissSelfHeal) throw new HttpApiError(503, 'self_heal_unavailable', 'Self-heal dismiss is not configured');
    await readJsonObject(c);
    const res = await deps.onDismissSelfHeal();
    if (!res.ok) throw new HttpApiError(500, 'self_heal_dismiss_failed', res.message);
    return c.json({ ...res, ok: true });
  });

  app.post('/api/daemon/restart', async c => {
    if (!deps.onRequestRestart) throw new HttpApiError(503, 'restart_unavailable', 'Graceful restart is not configured');
    const body = await readJsonObject(c);
    const cancel = optBool(body.cancel, 'cancel') ?? false;
    const drain = optBool(body.drain, 'drain') ?? false;
    const res = await deps.onRequestRestart({ cancel, drain });
    return c.json({ ok: true, ...res });
  });

  app.get('/api/inbox', async c => {
    const appId = c.req.query('app')?.trim() || undefined;
    const needle = c.req.query('q')?.trim().toLowerCase() ?? '';
    let deliveryPeople: DeliveryPeople | undefined;
    const feedback = await feedbackIndex(appId, people => { deliveryPeople = people; });
    const orders = deps.store.listWorkOrders();
    // Legacy assistant reports can also have local orders. Preserve their history and costs,
    // but don't offer an unconfirmed observation a second time as an employee task.
    const pending = new Set<string>();
    for (const wo of orders) {
      if (wo.status !== 'needs_human' && wo.status !== 'ready_review') continue;
      const ids = collectWorkOrderThreadIds(wo);
      if (ids.length && ids.every(id => {
        const item = feedback.get(id);
        return item && !isClosedFeedbackStatus(item.status) && isUnconfirmedObservation(item);
      })) pending.add(wo.id);
    }
    const progress = deps.listWorkerProgress?.();
    const daemonConfig = deps.loadConfig();
    const configuredApps = listConfiguredApps({
      daemonConfig,
      globalConfig: deps.homeDir ? loadDaemonGlobalConfig(false, deps.homeDir) : undefined,
      homeDir: deps.homeDir,
    });
    const counts = countOrders(orders.filter(wo => !pending.has(wo.id)), configuredApps, appId, progress);
    const scoped = appId ? orders.filter(w => w.appId === appId) : orders;
    const bucket = parseBucket(c.req.query('bucket'));
    const { entries, page } = await orderList(scoped, feedback, bucket, progress);
    const overview = {
      ...computeInboxOverviewStats(entries), deliveryPeople,
      week: deps.store.runs.ownerLoadSince(new Date(Date.now() - 7 * 86_400_000).toISOString(), appId),
    };
    const items = inboxItems(page
      .filter(({ workOrder, cloud }) => {
        if (bucket === 'actionable' && pending.has(workOrder.id)) return false;
        if (!needle) return true;
        const fields: Array<string | null | undefined> = [
          workOrder.title, workOrder.appId, workOrder.triageReason, workOrder.triageSummary, cloud?.route, cloud?.author,
          workOrder.cloudProgressNote, workOrder.workerModel, workOrder.id, workOrder.topic, workOrder.aiSummary,
          ...workOrder.contributors, ...workOrder.threadIds,
        ];
        for (const tid of workOrder.threadIds) {
          const linked = feedback.get(tid);
          if (linked) fields.push(linked.title, linked.messagePreview, linked.author, linked.route);
        }
        return fields.some(f => typeof f === 'string' && f.toLowerCase().includes(needle));
      }));
    const batchApps = deps.onShipBatch ? configuredApps.filter(id => typeof daemonConfig.agentFind?.[id] === 'object') : [];
    return jsonWithEtag(c, { ok: true, items, ...counts, configuredApps, overview, batchApps });
  });

  app.get('/api/faults', c => jsonWithEtag(c, { ok: true, items: deps.listFaults?.(c.req.query('app')?.trim() || undefined) ?? [] }));

  app.post('/api/faults/:id/resume', c => {
    const result = deps.onResumeFault?.(c.req.param('id'));
    if (!result) throw new HttpApiError(404, 'not_found', '这个故障已经没有停着的工单，请刷新。');
    if (!result.resumed.length) throw new HttpApiError(409, result.blocked[0]!.code, result.blocked[0]!.message);
    return c.json({ ok: true, ...result });
  });

  app.get('/api/work-orders', async c => {
    const appId = c.req.query('app')?.trim() || undefined;
    const raw = c.req.query('status')?.trim();
    const status = WORK_ORDER_STATUSES.find(s => s === raw);
    if (raw && !status) throw new HttpApiError(400, 'invalid_status', `status must be one of: ${WORK_ORDER_STATUSES.join(', ')}`);
    const bucket = parseBucket(c.req.query('bucket'));
    const feedback = await feedbackIndex(appId);
    const orders = deps.store.listWorkOrders({ appId, status });
    const { page } = await orderList(orders, feedback, bucket);
    const items = page.map(entry => entry.workOrder);
    return c.json({ ok: true, items, cursor: deps.store.getCursor(deps.appId) });
  });

  app.get('/api/work-orders/:id', async c => {
    const wo = requireWorkOrder(c.req.param('id'), c.req.query('appId'));
    if (c.req.query('ownerHistoryOnly') === '1') {
      if (!c.req.query('appId')) throw new HttpApiError(400, 'invalid_app', 'appId is required for owner history');
      return c.json({ ok: true, ...readOwnerHistory(deps.store, wo) });
    }
    const threads = collectWorkOrderThreadIds(wo).slice(0, 11);
    const [primaryThread = null, ...others] = await Promise.all(threads.map(safeCloudDetail));
    const linkedThreads = others.filter(t => t !== null);
    const matchedCloud = primaryThread ?? linkedThreads[0] ?? null;
    const liveProgress = deps.getWorkerProgress ? deps.getWorkerProgress(wo.id) : deps.listWorkerProgress?.()[wo.id] ?? null;
    const { metrics, rounds } = computeSingleWorkOrderHistory(deps.store, wo, matchedCloud);
    const baseUrl = localBaseUrl(), events = deps.store.listWorkOrderEvents(wo.id);
    const feedbackShots = buildDetailShots(baseUrl, primaryThread, threads[0] ?? null);
    const proofShots = buildProofShots(baseUrl, wo);
    const withState = (o: WorkOrderRecord) => ({ ...o, issue: workOrderIssue(o), takeover: workOrderTakeover(o), recovery: recoveryOf(o) });
    const parent = wo.parentId ? deps.store.getWorkOrder(wo.parentId) : null;
    const deliveries = deps.store.deliveries.list(wo.id);
    return c.json({
      ok: true, deliveries: deliveries.map(deliveryEvidence), ...serializeWorkOrder(
        wo, matchedCloud, liveProgress, metrics, await reviewOf(wo), deps.store.runs.list(wo.id), deliveries, actionContext(), recoveryOf(wo), deps.homeDir,
        events, orderUndo(wo.id, events),
      ),
      liveProgress,
      metrics, rounds, notes: deps.store.operatorNotes.list(wo.id),
      questions: events.flatMap(e => e.kind === 'owner_asked' && e.summary ? [{ body: e.summary, createdAt: e.createdAt }] : []),
      discussions: deps.store.discussions.list(wo.id),
      pendingDiscussion: deps.getPendingDiscussion?.(wo.id) ?? null,
      primaryThread, linkedThreads,
      splitChildren: deps.store.listChildWorkOrders(wo.id).map(withState),
      parentWorkOrder: parent && withState(parent),
      screenshotUrls: [...feedbackShots, ...buildNoteShots(baseUrl, wo.id, '补充说明图片', deps.store.operatorNotes.list(wo.id)),
        ...buildNoteShots(baseUrl, wo.id, '提问图片', deps.store.discussions.list(wo.id)), ...proofShots],
      proofScreenshots: proofShots,
    });
  });

  app.get('/api/work-orders/:id/proof/:file', async c => {
    const { id, file } = c.req.param();
    if (!/^[a-zA-Z0-9._-]+\.png$/i.test(file)) throw new HttpApiError(400, 'invalid_proof_file', 'Invalid proof screenshot filename');
    const { proof } = requireWorkOrder(id);
    if (!proof?.screenshots.some(s => path.basename(s.file) === file)) {
      throw new HttpApiError(404, 'not_found', 'Proof screenshot not in current proof record');
    }
    const dir = resolveWorkOrderProofsDir(deps.homeDir ?? resolveHomeDir(), id);
    const image = Bun.file(path.join(dir, file));
    if (!await image.exists()) throw new HttpApiError(404, 'not_found', 'Proof screenshot not found');
    return new Response(image, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } });
  });

  app.get('/api/assets/:assetId', c => proxyBinary(c, deps.fetchCloudAsset, c.req.param('assetId'), 'Asset', deps.logger));
  app.get('/api/feedback/:threadId/screenshot', c =>
    proxyBinary(c, deps.fetchCloudScreenshot, c.req.param('threadId'), 'Screenshot', deps.logger));

  app.post('/api/assets', async c => {
    if (!deps.uploadAsset) throw new HttpApiError(503, 'cloud_unavailable', '未连接收件箱');
    const { appId, name, bytes } = await readAsset(c);
    if (!appId) throw new HttpApiError(400, 'invalid_asset', 'appId is required');
    return c.json({ ok: true, assetId: await deps.uploadAsset({ appId, name, bytes }).catch(rejected) }, 201);
  });

  // Persist an initial order immediately so it appears in the console before SSE triage finishes.
  app.post('/api/feedback', async c => {
    if (!deps.createFeedback) throw new HttpApiError(503, 'cloud_unavailable', '未连接收件箱');
    const body = await readJsonObject(c, false);
    const appId = optString(body.appId, 'appId'), message = optString(body.body, 'body');
    if (!appId || !message) throw new HttpApiError(400, 'invalid_feedback', 'appId and body are required');
    if (message.length > 4000) throw new HttpApiError(400, 'body_too_long', 'body must be at most 4000 characters');
    if (body.kind !== 'feedback' && body.kind !== 'requirement') throw new HttpApiError(400, 'invalid_kind', 'kind must be feedback or requirement');
    const id = await deps.createFeedback({
      appId, kind: body.kind, message, clientMessageId: c.req.header('Idempotency-Key'), assetIds: optStringList(body.assetIds, 'assetIds'),
    }).catch(rejected);
    const existing = deps.store.findWorkOrderForThread(appId, id);
    const workOrderId = existing?.id ?? `wo_${id}`;
    if (!existing) {
      const requirement = body.kind === 'requirement';
      const title = cleanOneLine(message, 140) || `Feedback ${id}`;
      transitionWorkOrder(deps.store, {
        id: workOrderId, appId, title, status: requirement ? 'collected' : 'triaging',
        track: requirement ? 'C' : 'B', kind: body.kind, primaryThreadId: id, threadIds: [id],
      });
    }
    return c.json({ ok: true, threadId: id, workOrderId });
  });

  app.get('/api/observations', async c => {
    if (!deps.listCloudFeedback) throw new HttpApiError(503, 'cloud_unavailable', '未连接收件箱');
    const appId = c.req.query('app')?.trim() || undefined;
    const items = await deps.listCloudFeedback({ appId, source: 'observations', limit: 200 });
    return c.json({ ok: true, items: items.map(item => ({
      ...item, workOrderId: deps.store.findWorkOrderForThread(item.appId, item.id)?.id,
    })) });
  });

  app.get('/api/observations/:id', async c => {
    const item = await safeCloudDetail(c.req.param('id'));
    if (!item || !isUnconfirmedObservation(item) || isClosedFeedbackStatus(item.status)) throw new HttpApiError(404, 'not_found', '未找到待核实的线索');
    return c.json({ ok: true, item });
  });

  app.post('/api/observations/:id/review', async c => {
    if (!deps.reviewObservation) throw new HttpApiError(503, 'cloud_unavailable', '未连接收件箱');
    const { decision } = await readJsonObject(c, false);
    if (decision !== 'confirm' && decision !== 'dismiss') throw new HttpApiError(400, 'invalid_decision', 'Expected confirm or dismiss');
    if (!await deps.reviewObservation(c.req.param('id'), decision)) throw new HttpApiError(409, 'not_pending', '线索已处理，请刷新');
    return c.json({ ok: true, decision });
  });

  const errorInbox = () => {
    if (!deps.errorInbox) throw new HttpApiError(503, 'cloud_unavailable', '未连接收件箱');
    return deps.errorInbox;
  };
  const boardErrorDesk = () => deps.errorDesk ?? new ErrorDesk({
    store: deps.store,
    inbox: errorInbox(),
    homeDir: deps.homeDir ?? resolveHomeDir(),
    listApps: () => Object.keys(deps.loadConfig().repoPaths ?? {}),
    resolvePolicy: appId => resolvePolicyForApp(deps.loadConfig(), appId),
    logger: deps.logger ?? { info() {}, warn() {}, error() {} },
  });
  app.get('/api/errors', async c => {
    const appId = c.req.query('app')?.trim();
    const rawDays = c.req.query('days')?.trim();
    let days = DEFAULT_BOARD_ERROR_WINDOW_DAYS;
    if (rawDays !== undefined && rawDays !== '') {
      const parsed = Number(rawDays);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 3650) {
        throw new HttpApiError(400, 'invalid_days', 'days must be a number between 0 and 3650');
      }
      days = parsed;
    }
    const appIds = appId ? [appId] : Object.keys(deps.loadConfig().repoPaths ?? {});
    const maxAgeMs = days > 0 ? days * 24 * 60 * 60 * 1000 : undefined;
    return jsonWithEtag(c, { ok: true, ...await boardErrorDesk().buildBoardView(appIds, { maxAgeMs }) });
  });

  app.post('/api/errors/organize', async c => {
    if (!deps.errorDesk) throw new HttpApiError(503, 'error_desk_unavailable', 'Error desk is not configured');
    const body = await readJsonObject(c);
    const appId = optString(body.appId, 'appId');
    const apps = await deps.errorDesk.organizeNow(appId);
    return c.json({ ok: true, apps });
  });

  app.get('/api/errors/:fingerprint', async c => {
    const sample = (await errorInbox().getError(c.req.param('fingerprint')))?.samples[0];
    if (!sample) throw new HttpApiError(404, 'not_found', '未找到这条报错');
    return c.json({ ok: true, item: sample });
  });

  app.post('/api/errors/:fingerprint/resolve', async c => {
    const body = await readJsonObject(c);
    const rawMode = optString(body.mode, 'mode');
    if (rawMode && rawMode !== 'once' && !(ERROR_MUTE_MODES as readonly string[]).includes(rawMode)) {
      throw new HttpApiError(400, 'invalid_mute_mode', `mode must be once or one of: ${ERROR_MUTE_MODES.join(', ')}`);
    }
    const mode = rawMode && rawMode !== 'once' ? rawMode as ErrorMuteMode : null;
    const extraFamilyIds = optStringList(body.familyIds, 'familyIds') ?? [];
    const customTitle = optString(body.title, 'title');
    const inbox = errorInbox();
    const primary = await findErrorFamily(inbox, c.req.param('fingerprint'));
    if (!primary) throw new HttpApiError(404, 'not_found', '未找到这条报错');

    const targets = [primary];
    if (extraFamilyIds.length > 0) {
      const wanted = new Set(extraFamilyIds.filter(id => id !== primary.id));
      if (wanted.size > 0) {
        const { items } = await listErrorFamilies(inbox, [primary.appId]);
        for (const fam of items) {
          if (wanted.has(fam.id)) targets.push(fam);
        }
      }
    }
    let resolved = 0;
    for (const fam of targets) {
      if (mode) {
        deps.store.errorDesk.mute({
          familyId: fam.id,
          appId: fam.appId,
          fingerprint: fam.fingerprint,
          title: targets.length === 1 && customTitle ? customTitle : fam.title,
          mode,
          release: fam.lastRelease,
        });
      }
      resolved += await resolveErrorFamily(inbox, fam.fingerprint, { keepForRelease: mode === 'release' }) ?? 0;
    }
    return c.json({ ok: true, resolved, muted: mode ? targets.length : 0 });
  });

  app.post('/api/errors/:familyId/unmute', c => {
    const unmuted = deps.store.errorDesk.unmute(c.req.param('familyId'));
    return c.json({ ok: true, unmuted });
  });

  app.post('/api/errors/:fingerprint/promote', async c => {
    const body = await readJsonObject(c);
    const familyIds = optStringList(body.familyIds, 'familyIds');
    const title = optString(body.title, 'title');
    const cause = optString(body.cause, 'cause');
    const family = await findErrorFamily(errorInbox(), c.req.param('fingerprint'));
    if (!family) throw new HttpApiError(404, 'not_found', '未找到这条报错');
    const { workOrder, existing } = promoteErrorFamily(deps.store, family, {
      siblingFamilyIds: familyIds,
      title,
      cause,
    });
    return c.json({ ok: true, workOrderId: workOrder.id, workOrder, existing });
  });

  app.post('/api/sync-inbox', async c => {
    const body = await readJsonObject(c);
    const autoTriage = optBool(body.autoTriage, 'autoTriage'), appId = optString(body.appId, 'appId');
    if (deps.onSyncInbox) return c.json({ ok: true, ...await deps.onSyncInbox({ autoTriage, appId }) });
    const feedbacks = await deps.listCloudFeedback?.({ appId, limit: 200 }) ?? [];
    const triage = (fb: CloudFeedbackSummaryLite) => fb.kind === 'requirement'
      ? undefined : deps.onTriageWorkOrder(importCloudFeedback(deps.store, fb).id);
    const result = await syncUntrackedFeedback(deps.store, feedbacks, autoTriage ? triage : undefined, deps.logger);
    return c.json({ ok: true, ...result });
  });

  app.post('/api/backlog/analyze-rex', async c => {
    if (!deps.onAnalyzeBacklogRex) throw new HttpApiError(503, 'analyze_unavailable', 'Backlog Rex analysis is not configured');
    const body = await readJsonObject(c);
    const appId = optString(body.appId, 'appId');
    return c.json({ ok: true, ...await deps.onAnalyzeBacklogRex({ appId }) });
  });

  app.post('/api/requirements/analyze-rex', async c => {
    if (!deps.onAnalyzeRequirementsRex) throw new HttpApiError(503, 'analyze_unavailable', 'Requirements Rex analysis is not configured');
    const body = await readJsonObject(c);
    const appId = optString(body.appId, 'appId');
    const workOrderId = optString(body.workOrderId, 'workOrderId');
    const forceNew = optBool(body.forceNew, 'forceNew');
    if (workOrderId) requireWorkOrder(workOrderId);
    return c.json({ ok: true, ...await deps.onAnalyzeRequirementsRex({ appId, workOrderId, forceNew }) });
  });

  app.get('/api/work-orders/:id/activity', async c => {
    const wo = requireWorkOrder(c.req.param('id'));
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '', 10);
    const maxMilestones = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(20, rawLimit) : 8;
    const timeline = await readWorkOrderActivityTimeline({
      workOrder: wo, run: deps.store.runs.list(wo.id).at(-1), homeDir: deps.homeDir, maxMilestones,
    });
    return c.json({ ok: true, ...timeline });
  });

  registerWorkOrderActions(app, deps, requireWorkOrder, actionContext);

  const loadPricing = () => (deps.loadPricing ?? (() => loadDaemonGlobalConfig(false, deps.homeDir)))();
  const savePricing = (cfg: GlobalShipboxConfig) => {
    if (deps.savePricing) deps.savePricing(cfg);
    else {
      const configPath = resolveGlobalConfigPath(deps.homeDir);
      assertNotLiveStateInTest(configPath);
      saveGlobalConfig(cfg, configPath);
    }
  };
  const pricingSnapshot = (cfg: GlobalShipboxConfig) => ({
    models: cfg.models,
    fallbackModel: cfg.fallbackModel,
    usdToCny: cfg.usdToCny,
  });

  const policyView = (config: DaemonLocalConfig, appId?: string) => ({
    ok: true, config: { ...config, sourceArchives: undefined }, resolved: resolvePolicyForApp(config, appId),
  });

  app.get('/api/policy', async c => {
    const appId = c.req.query('app')?.trim() || undefined, config = deps.loadConfig();
    const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    const pricing = pricingSnapshot(loadPricing());
    const catalog = deps.loadAvailableModels ? await deps.loadAvailableModels({ refresh, wait: refresh }) : null;
    return c.json({
      ...policyView(config, appId), selfRepairable: !releaseInstall(),
      availableSkills: discoverInstalledSkills(deps.homeDir),
      availableModels: catalog?.availableModels ?? deps.listAvailableModels?.() ?? DEFAULT_AVAILABLE_MODELS,
      ...(catalog ? {
        modelLabels: catalog.modelLabels,
        modelsByRunner: catalog.modelsByRunner,
        modelDiscovery: catalog.modelDiscovery,
      } : {}),
      pricing,
    });
  });

  app.get('/api/pricing', c => c.json({ ok: true, pricing: pricingSnapshot(loadPricing()) }));

  app.patch('/api/pricing', async c => {
    const body = await readJsonObject(c, false);
    const current = loadPricing();
    const rawModels = body.models;
    if (rawModels !== undefined && !Array.isArray(rawModels)) {
      throw new HttpApiError(400, 'invalid_pricing', 'models must be an array');
    }
    if (rawModels && rawModels.length > 200) {
      throw new HttpApiError(400, 'invalid_pricing', 'models has too many entries');
    }
    const nextRaw: Record<string, unknown> = { ...current };
    if (rawModels !== undefined) nextRaw.models = rawModels;
    if (body.fallbackModel !== undefined) nextRaw.fallbackModel = body.fallbackModel;
    if (body.usdToCny !== undefined) nextRaw.usdToCny = body.usdToCny;
    let parsed: GlobalShipboxConfig;
    try {
      parsed = parseGlobalConfig(nextRaw);
    } catch (err) {
      throw new HttpApiError(400, 'invalid_pricing', errMsg(err));
    }
    if (Array.isArray(rawModels) && rawModels.length > 0 && parsed.models.length !== rawModels.length) {
      throw new HttpApiError(400, 'invalid_pricing', 'Each model rule needs match, input, cacheRead and output prices');
    }
    savePricing(parsed);
    return c.json({ ok: true, pricing: pricingSnapshot(parsed) });
  });

  app.patch('/api/policy', async c => {
    const appId = c.req.query('app')?.trim() || undefined;
    const patch = sanitizeDaemonConfigPatch(await readJsonObject(c, false));
    if (isRemoteRequest(c)) assertRemotePolicyPatch(patch);
    const merged = mergeDaemonConfig(deps.loadConfig(), patch);
    for (const [id, local] of Object.entries(patch.perApp ?? {})) {
      if (local.dispatch?.allowAutoShip && !resolvePolicyForApp(merged, id).dispatch.allowAutoShip) {
        throw new HttpApiError(400, 'customer_delivery_unavailable', '请先为此项目设置部署命令和版本查询命令');
      }
    }
    deps.saveConfig(merged);
    return c.json(policyView(merged, appId));
  });

  return app;
}

export function startDaemonHttpServer(deps: DaemonHttpServerDeps) {
  let actualPort = deps.port;
  const app = createDaemonHttpApp(deps, () => actualPort);
  const server = Bun.serve({ hostname: '127.0.0.1', port: deps.port, fetch: app.fetch, idleTimeout: 60 });
  actualPort = server.port ?? deps.port;
  return { server, port: actualPort, url: `http://127.0.0.1:${actualPort}`, close: (force = true) => server.stop(force) };
}

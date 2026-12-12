import type { CorrelatedErrorSummary, FeedbackKind, RequirementPriority } from '@shipbox/core';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  CLOUD_STATUS_SET, HttpApiError, REPLY_STATUS_MAP, WORK_ORDER_STATUS_SET,
  buildDetailShots, computeCounts, computeMetricsFromBatch, computeSingleWorkOrderHistory,
  createLoopbackMutationGuard, errMsg, filterAndSortByBucket, loadBatchHistorySources,
  matchCloudSummary, optBool, optString, optStringList, parseBucketKey, proxyBinary,
  readJsonObject, serializeWorkOrder, sortWorkOrders, toInboxItem,
} from './http-helpers';
import type { InboxAdminClient } from './plugin-acp-triage';
import { isAgentRunnerKind, mergeDaemonConfig, resolvePolicyForApp, sanitizeDaemonConfigPatch } from './policy';
import { collectWorkOrderThreadIds, enqueueCloudSync } from './work-order-state';
import type { RequirementDigestOutput } from './requirement-digest';
import type { SelfHealTriggerResult } from './self-heal';
import type { SelfHealDismissResult, SelfHealFocusResult, SelfHealStatusSnapshot } from './self-heal-status';
import { discoverInstalledSkills } from './skills';
import { computeInboxOverviewStats } from './work-order-history';
import { readWorkOrderActivityTimeline } from './worker-timeline';
import {
  WORK_ORDER_STATUSES,
  type AcpTriageVerdict, type AgentRunnerKind, type DaemonLocalConfig, type DaemonLogger,
  type DaemonStoreApi, type TriageDecision, type WorkerLiveProgress, type WorkOrderRecord, type WorkOrderStatus,
} from './types';

export type { WorkerLiveProgress } from './types';

export const DEFAULT_AVAILABLE_MODELS: readonly string[] = [
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  'claude-haiku-4-5',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gpt-5',
] as const;

const MAX_REPLY_BODY_LEN = 4000;

export interface CloudFeedbackSummaryLite {
  readonly id: string; readonly appId: string; readonly status: string; readonly title: string;
  readonly route: string | null; readonly author: string | null; readonly messagePreview: string;
  readonly hasScreenshot: boolean; readonly primaryAssetId: string | null;
  readonly progressNote?: string | null;
  readonly kind?: FeedbackKind;
  readonly topic?: string | null;
  readonly priority?: RequirementPriority | null;
  readonly aiSummary?: string | null;
  readonly relatedIds?: readonly string[];
  readonly digestUpdatedAt?: string | null;
  readonly contributors?: readonly string[];
  readonly messageCount?: number;
  readonly evidenceCount?: number;
  readonly resolutionNotePreview?: string | null;
  readonly resolvedCommit?: string | null;
  readonly createdAt: string; readonly updatedAt: string;
}

export interface CloudFeedbackDetailLite extends CloudFeedbackSummaryLite {
  readonly message: string;
  readonly pageTitle?: string | null;
  readonly resolutionNote?: string | null;
  readonly diagnostics?: {
    readonly consoleErrors?: readonly { readonly ts?: string; readonly level?: string; readonly message: string }[];
    readonly failedRequests?: readonly {
      readonly ts?: string;
      readonly method?: string;
      readonly path?: string;
      readonly status?: number;
      readonly durationMs?: number;
      readonly requestId?: string;
    }[];
    readonly correlatedErrors?: readonly CorrelatedErrorSummary[];
    readonly captureWarning?: string;
  } | null;
  readonly messages?: readonly {
    readonly id: string; readonly role: string; readonly author: string | null; readonly body: string;
    readonly quickReplies?: readonly string[];
    readonly evidences?: readonly {
      readonly id?: string; readonly kind?: string; readonly assetId?: string | null;
      readonly ext?: string | null; readonly originalName?: string | null; readonly sizeBytes?: number | null;
      readonly route?: string | null; readonly note?: string | null;
    }[];
    readonly createdAt: string;
  }[];
  readonly assetIds?: readonly string[];
}

export interface DaemonRestartResponse {
  readonly state: 'restarting' | 'draining' | 'cancelled' | 'idle';
  readonly draining: boolean;
  readonly activeWorkers: readonly string[];
  readonly preservedWorkers?: readonly string[];
  readonly requestedAt: string | null;
  readonly message: string;
}

export interface DaemonHttpServerDeps {
  readonly store: DaemonStoreApi; readonly port: number; readonly homeDir?: string; readonly version?: string;
  readonly getRuntimeState: () => {
    readonly sseConnected: boolean; readonly startedAtMs: number; readonly lastEventAt: string | null;
    readonly draining?: boolean; readonly drainRequestedAt?: string | null; readonly activeWorkers?: readonly string[];
  };
  readonly loadConfig: () => DaemonLocalConfig; readonly saveConfig: (cfg: DaemonLocalConfig) => void;
  readonly listAvailableModels?: () => readonly string[];
  readonly isWorkerActive?: (workOrderId: string) => boolean;
  readonly getWorkerProgress?: (workOrderId: string) => WorkerLiveProgress | null;
  readonly listWorkerProgress?: () => Readonly<Record<string, WorkerLiveProgress>>;
  readonly listCloudFeedback?: (filter?: { readonly appId?: string; readonly status?: string; readonly kind?: string; readonly limit?: number }) => Promise<CloudFeedbackSummaryLite[]>;
  readonly getCloudFeedback?: (id: string) => Promise<CloudFeedbackDetailLite | null>;
  readonly fetchCloudAsset?: (assetId: string) => Promise<{ readonly bytes: Uint8Array; readonly mime: string } | null>;
  readonly fetchCloudScreenshot?: (threadId: string) => Promise<{ readonly bytes: Uint8Array; readonly mime: string } | null>;
  readonly replyCloudFeedback?: (threadId: string, input: { readonly body: string; readonly status?: string; readonly quickReplies?: readonly string[] }) => Promise<boolean>;
  readonly updateCloudFeedbackStatus?: (threadId: string, input: {
    readonly status?: string; readonly resolutionNote?: string | null; readonly progressNote?: string | null;
    readonly kind?: FeedbackKind; readonly topic?: string | null; readonly priority?: RequirementPriority | null;
    readonly aiSummary?: string | null; readonly relatedIds?: readonly string[] | null; readonly digestUpdatedAt?: string | null;
  }) => Promise<boolean>;
  readonly onTriageWorkOrder: (workOrderId: string, opts?: { readonly model?: string; readonly force?: boolean; readonly dispatch?: boolean }) => Promise<{ readonly workOrder: WorkOrderRecord; readonly verdict: AcpTriageVerdict; readonly costCny: number | null; readonly decision?: TriageDecision }>;
  readonly onRunAcpWorker: (workOrderId: string, opts?: { readonly model?: string; readonly runner?: AgentRunnerKind; readonly skills?: readonly string[]; readonly prompt?: string; readonly replyOnShip?: boolean; readonly handback?: boolean }) => Promise<{ readonly started: boolean; readonly workOrder: WorkOrderRecord }>;
  readonly onCancelAcpWorker?: (workOrderId: string) => Promise<{ readonly cancelled: boolean; readonly workOrder: WorkOrderRecord; readonly message?: string }>;
  readonly onAttachRex: (workOrderId: string, opts?: { readonly forceNew?: boolean; readonly prompt?: string; readonly autoContinue?: boolean }) => Promise<{ readonly outcome: 'resumed_acp' | 'woke_existing' | 'spawned_new'; readonly rexBlockId: string | null; readonly rexWindowId: string | null; readonly acpSessionId: string | null }>;
  readonly onShipWorkOrder?: (workOrderId: string, opts?: { readonly commitDirty?: boolean; readonly dryRun?: boolean; readonly waitForLock?: boolean; readonly shipCommand?: string; readonly resolutionNote?: string }) => Promise<{ readonly ok: boolean; readonly code: string; readonly message: string; readonly workOrder: WorkOrderRecord; readonly merged: boolean; readonly deployed: boolean; readonly deployCommand: string | null; readonly worktreeCleaned: boolean; readonly mainBranch: string | null; readonly outputTail: string | null }>;
  readonly onSyncInbox?: (opts?: { readonly autoTriage?: boolean; readonly appId?: string }) => Promise<{ readonly imported: number; readonly triaged: number; readonly skipped: number }>;
  readonly onAnalyzeBacklogRex?: (opts?: { readonly appId?: string }) => Promise<{ readonly count: number; readonly briefPath: string; readonly sessionId: string | null; readonly windowId: string | null; readonly blockId: string | null }>;
  readonly onChangeWorkOrderKind?: (workOrderId: string, opts: { readonly kind: FeedbackKind; readonly dispatch?: boolean }) => Promise<{ readonly workOrder: WorkOrderRecord; readonly dispatched?: boolean }>;
  readonly onDigestWorkOrder?: (workOrderId: string) => Promise<{ readonly workOrder: WorkOrderRecord; readonly digest: RequirementDigestOutput | null; readonly costCny: number | null; readonly error?: string }>;
  readonly onAnalyzeRequirementsRex?: (opts?: { readonly appId?: string; readonly workOrderId?: string }) => Promise<{ readonly count: number; readonly briefPath: string; readonly sessionId: string | null; readonly windowId: string | null; readonly blockId: string | null }>;
  readonly onWorkOrderClosed?: (wo: WorkOrderRecord) => Promise<WorkOrderRecord | void>;
  readonly onRequestRestart?: (opts?: { readonly cancel?: boolean; readonly drain?: boolean }) => Promise<DaemonRestartResponse> | DaemonRestartResponse;
  readonly getSelfHealStatus?: (opts?: { readonly fresh?: boolean }) => Promise<SelfHealStatusSnapshot>;
  readonly onFocusSelfHeal?: () => Promise<SelfHealFocusResult>;
  readonly onDismissSelfHeal?: () => Promise<SelfHealDismissResult> | SelfHealDismissResult;
  readonly onTriggerWorkOrderSelfHeal?: (workOrderId: string) => Promise<SelfHealTriggerResult>;
  readonly logger?: DaemonLogger;
}

export function createDaemonHttpApp(deps: DaemonHttpServerDeps, getActualPort?: () => number): Hono {
  const app = new Hono();
  const resolvePort = () => getActualPort?.() ?? deps.port;
  const localBaseUrl = () => `http://127.0.0.1:${resolvePort()}`;

  const requireWorkOrder = (id: string): WorkOrderRecord => {
    const wo = deps.store.getWorkOrder(id);
    if (!wo) throw new HttpApiError(404, 'not_found', `WorkOrder '${id}' not found`);
    return wo;
  };

  const resolveProgressLookup = () => {
    if (deps.getWorkerProgress) return (id: string) => deps.getWorkerProgress!(id) ?? null;
    if (deps.listWorkerProgress) {
      const snapshot = deps.listWorkerProgress();
      return (id: string) => snapshot[id] ?? null;
    }
    return () => null;
  };

  const runCloseCleanup = async (workOrder: WorkOrderRecord, contextLabel: string): Promise<WorkOrderRecord> => {
    if (!deps.onWorkOrderClosed) return workOrder;
    try {
      const cleaned = await deps.onWorkOrderClosed(workOrder);
      return cleaned ?? workOrder;
    } catch (err) {
      deps.logger?.warn(`failed to clean worktree after ${contextLabel}`, { workOrderId: workOrder.id, error: errMsg(err) });
      return workOrder;
    }
  };

  const safeCloudSummaries = async (appId?: string): Promise<Map<string, CloudFeedbackSummaryLite>> => {
    const map = new Map<string, CloudFeedbackSummaryLite>();
    if (!deps.listCloudFeedback) return map;
    try {
      for (const s of await deps.listCloudFeedback({ ...(appId ? { appId } : {}), limit: 200 })) map.set(s.id, s);
    } catch (err) {
      deps.logger?.warn('cloud feedback list unavailable; serving local data', { error: errMsg(err) });
    }
    return map;
  };

  const safeCloudDetail = async (threadId: string): Promise<CloudFeedbackDetailLite | null> => {
    if (!deps.getCloudFeedback) return null;
    try { return await deps.getCloudFeedback(threadId); } catch (err) {
      deps.logger?.warn('cloud feedback detail unavailable', { threadId, error: errMsg(err) });
      return null;
    }
  };

  app.onError((err, c) => {
    if (err instanceof HttpApiError) return c.json({ ok: false, code: err.code, error: err.message }, err.status);
    deps.logger?.error('daemon http api error', { path: c.req.path, error: errMsg(err) });
    return c.json({ ok: false, code: 'internal_error', error: errMsg(err) || 'Internal server error' }, 500);
  });
  app.notFound(c => c.json({ ok: false, code: 'not_found', error: 'Not found' }, 404));
  app.use('*', createLoopbackMutationGuard());

  app.get('/api/health', async c => {
    const rt = deps.getRuntimeState();
    const activeWorkers = rt.activeWorkers ?? Object.keys(deps.listWorkerProgress?.() ?? {});
    const sh = deps.getSelfHealStatus ? await deps.getSelfHealStatus({ fresh: false }).catch(() => null) : null;
    const allOrders = deps.store.listWorkOrders();
    const configuredApps = Object.keys(deps.loadConfig().repoPaths ?? {});
    const apps = Array.from(new Set([...configuredApps, ...allOrders.map(w => w.appId)])).sort();
    const countsByApp: Record<string, ReturnType<typeof computeCounts>> = {};
    for (const a of apps) {
      countsByApp[a] = computeCounts(allOrders.filter(w => w.appId === a));
    }
    return c.json({
      ok: true, service: 'shipboxd', version: deps.version ?? '0.4.0', port: resolvePort(),
      sseConnected: rt.sseConnected, cursor: deps.store.getCursor(),
      uptimeSec: Math.max(0, Math.floor((Date.now() - rt.startedAtMs) / 1000)),
      lastEventAt: rt.lastEventAt, counts: computeCounts(allOrders), countsByApp, apps,
      draining: Boolean(rt.draining),
      ...(rt.drainRequestedAt ? { drainRequestedAt: rt.drainRequestedAt } : {}),
      activeWorkers,
      ...(sh ? { selfHeal: { enabled: sh.enabled, activeSession: sh.activeSession, recentIncidentCount: sh.recentIncidentCount } } : {}),
    });
  });

  app.get('/api/self-heal', async c => {
    if (!deps.getSelfHealStatus) {
      return c.json({ ok: true, enabled: false, activeSession: null, recentIncidents: [], recentIncidentCount: 0 });
    }
    const status = await deps.getSelfHealStatus({ fresh: true });
    return c.json({ ok: true, ...status });
  });

  app.post('/api/self-heal/focus', async c => {
    if (!deps.onFocusSelfHeal) throw new HttpApiError(503, 'self_heal_unavailable', 'Self-heal focus is not configured');
    const res = await deps.onFocusSelfHeal();
    if (!res.ok) throw new HttpApiError(404, 'no_active_self_heal', res.message);
    return c.json({ ...res, ok: true });
  });

  app.post('/api/self-heal/dismiss', async c => {
    if (!deps.onDismissSelfHeal) throw new HttpApiError(503, 'self_heal_unavailable', 'Self-heal dismiss is not configured');
    await readJsonObject(c, true);
    const res = await deps.onDismissSelfHeal();
    if (!res.ok) throw new HttpApiError(500, 'self_heal_dismiss_failed', res.message);
    return c.json({ ...res, ok: true });
  });

  app.post('/api/daemon/restart', async c => {
    if (!deps.onRequestRestart) throw new HttpApiError(503, 'restart_unavailable', 'Graceful restart is not configured');
    const body = await readJsonObject(c, true);
    const cancel = optBool(body.cancel, 'cancel') ?? false;
    const drain = optBool(body.drain, 'drain') ?? false;
    const res = await deps.onRequestRestart({ cancel, drain });
    return c.json({ ok: true, ...res });
  });

  app.get('/api/inbox', async c => {
    const bucket = parseBucketKey(c.req.query('bucket'));
    const appId = c.req.query('app')?.trim() || undefined;
    const needle = c.req.query('q')?.trim().toLowerCase() ?? '';
    const allOrders = deps.store.listWorkOrders();
    const configuredApps = Object.keys(deps.loadConfig().repoPaths ?? {});
    const apps = Array.from(new Set([...configuredApps, ...allOrders.map(w => w.appId)])).sort();
    const orders = sortWorkOrders(appId ? deps.store.listWorkOrders({ appId }) : allOrders);
    const cloudById = await safeCloudSummaries(appId);
    const baseUrl = localBaseUrl();
    const getProgress = resolveProgressLookup();
    const historySources = loadBatchHistorySources(deps.store);
    const metricsById = new Map<string, ReturnType<typeof computeMetricsFromBatch>>();
    const overviewEntries = orders.map(wo => {
      const m = computeMetricsFromBatch(wo, matchCloudSummary(wo, cloudById), historySources);
      metricsById.set(wo.id, m);
      return { workOrder: wo, metrics: m };
    });
    const overview = computeInboxOverviewStats(overviewEntries);
    const items = filterAndSortByBucket(orders, bucket, cloudById)
      .map(wo => toInboxItem(wo, cloudById, baseUrl, getProgress(wo.id), metricsById.get(wo.id)))
      .filter(it => {
        if (!needle) return true;
        const fields: Array<string | null | undefined> = [
          it.title, it.appId, it.triageReason, it.triageSummary, it.route, it.author, it.cloudProgressNote, it.workerModel,
          it.workOrderId, it.topic, it.aiSummary, ...it.contributors, ...it.threadIds,
        ];
        for (const tid of it.threadIds) {
          const linked = cloudById.get(tid);
          if (linked) fields.push(linked.title, linked.messagePreview, linked.author, linked.route);
        }
        return fields.some(f => typeof f === 'string' && f.toLowerCase().includes(needle));
      });
    const countsByApp: Record<string, ReturnType<typeof computeCounts>> = {};
    for (const a of apps) {
      countsByApp[a] = computeCounts(allOrders.filter(w => w.appId === a));
    }
    return c.json({ ok: true, items, counts: computeCounts(orders), countsByApp, apps, overview });
  });

  app.get('/api/work-orders', async c => {
    const appId = c.req.query('app')?.trim() || undefined;
    const rawStatus = c.req.query('status')?.trim();
    const status = rawStatus && WORK_ORDER_STATUS_SET.has(rawStatus) ? (rawStatus as WorkOrderStatus) : undefined;
    const rawBucket = c.req.query('bucket');
    const orders = sortWorkOrders(deps.store.listWorkOrders({ ...(appId ? { appId } : {}), ...(status ? { status } : {}) }));
    const cloudById = await safeCloudSummaries(appId);
    const filtered = rawBucket ? filterAndSortByBucket(orders, parseBucketKey(rawBucket), cloudById) : orders;
    const getProgress = resolveProgressLookup();
    const historySources = loadBatchHistorySources(deps.store);
    const items = filtered.map(wo => {
      const cloud = matchCloudSummary(wo, cloudById);
      return serializeWorkOrder(wo, cloud, getProgress(wo.id), computeMetricsFromBatch(wo, cloud, historySources));
    });
    return c.json({ ok: true, items, cursor: deps.store.getCursor() });
  });

  app.get('/api/work-orders/:id', async c => {
    const wo = requireWorkOrder(c.req.param('id'));
    const primaryTid = wo.primaryThreadId ?? wo.threadIds[0] ?? null;
    const primaryThread = primaryTid ? await safeCloudDetail(primaryTid) : null;
    const linkedThreads = (await Promise.all(wo.threadIds.filter(t => t !== primaryTid).slice(0, 10).map(safeCloudDetail)))
      .filter((t): t is CloudFeedbackDetailLite => t !== null);
    const matchedCloud = primaryThread ?? linkedThreads[0] ?? null;
    const liveProgress = resolveProgressLookup()(wo.id);
    const { metrics, rounds } = computeSingleWorkOrderHistory(deps.store, wo, matchedCloud);
    return c.json({
      ok: true, workOrder: serializeWorkOrder(wo, matchedCloud, liveProgress, metrics), liveProgress,
      metrics, rounds,
      primaryThread, linkedThreads, screenshotUrls: buildDetailShots(localBaseUrl(), primaryThread, primaryTid),
    });
  });

  app.get('/api/assets/:assetId', c => proxyBinary(c, deps.fetchCloudAsset ? () => deps.fetchCloudAsset!(c.req.param('assetId')) : undefined, 'Asset', deps.logger));
  app.get('/api/feedback/:threadId/screenshot', c => proxyBinary(c, deps.fetchCloudScreenshot ? () => deps.fetchCloudScreenshot!(c.req.param('threadId')) : undefined, 'Screenshot', deps.logger));

  app.post('/api/sync-inbox', async c => {
    const body = await readJsonObject(c, true);
    const autoTriage = optBool(body.autoTriage, 'autoTriage'), appId = optString(body.appId, 'appId');
    if (deps.onSyncInbox) {
      const res = await deps.onSyncInbox({ ...(autoTriage !== undefined ? { autoTriage } : {}), ...(appId ? { appId } : {}) });
      return c.json({ ok: true, imported: res.imported, triaged: res.triaged, skipped: res.skipped });
    }
    if (!deps.listCloudFeedback) return c.json({ ok: true, imported: 0, triaged: 0, skipped: 0 });
    const tracked = new Set<string>();
    for (const wo of deps.store.listWorkOrders({ ...(appId ? { appId } : {}) })) {
      if (wo.primaryThreadId) tracked.add(wo.primaryThreadId);
      for (const tid of wo.threadIds) tracked.add(tid);
    }
    let imported = 0, triaged = 0, skipped = 0;
    for (const fb of await deps.listCloudFeedback({ ...(appId ? { appId } : {}), limit: 200 })) {
      const woId = `wo_${fb.id}`;
      if (tracked.has(fb.id) || deps.store.getWorkOrder(woId) || fb.status === 'resolved' || fb.status === 'wontfix') { skipped += 1; continue; }
      const isReq = fb.kind === 'requirement';
      deps.store.upsertWorkOrder({
        id: woId, appId: fb.appId, title: fb.title || fb.messagePreview || fb.id,
        kind: isReq ? 'requirement' : 'feedback',
        status: isReq ? 'collected' : 'needs_human', track: isReq ? 'C' : 'A',
        primaryThreadId: fb.id, threadIds: [fb.id], createdAt: fb.createdAt, updatedAt: fb.updatedAt,
      });
      tracked.add(fb.id);
      imported += 1;
      if (autoTriage && !isReq) {
        try { await deps.onTriageWorkOrder(woId); triaged += 1; } catch (err) {
          deps.logger?.warn('auto-triage failed during sync-inbox', { workOrderId: woId, error: errMsg(err) });
        }
      }
    }
    return c.json({ ok: true, imported, triaged, skipped });
  });

  app.post('/api/backlog/analyze-rex', async c => {
    if (!deps.onAnalyzeBacklogRex) throw new HttpApiError(503, 'analyze_unavailable', 'Backlog Rex analysis is not configured');
    const body = await readJsonObject(c, true);
    const appId = optString(body.appId, 'appId');
    const res = await deps.onAnalyzeBacklogRex(appId ? { appId } : undefined);
    return c.json({ ok: true, count: res.count, briefPath: res.briefPath, sessionId: res.sessionId, windowId: res.windowId, blockId: res.blockId });
  });

  app.post('/api/requirements/analyze-rex', async c => {
    if (!deps.onAnalyzeRequirementsRex) throw new HttpApiError(503, 'analyze_unavailable', 'Requirements Rex analysis is not configured');
    const body = await readJsonObject(c, true);
    const appId = optString(body.appId, 'appId');
    const workOrderId = optString(body.workOrderId, 'workOrderId');
    if (workOrderId) requireWorkOrder(workOrderId);
    const res = await deps.onAnalyzeRequirementsRex({
      ...(appId ? { appId } : {}),
      ...(workOrderId ? { workOrderId } : {}),
    });
    return c.json({ ok: true, count: res.count, briefPath: res.briefPath, sessionId: res.sessionId, windowId: res.windowId, blockId: res.blockId });
  });

  app.get('/api/work-orders/:id/activity', async c => {
    const wo = requireWorkOrder(c.req.param('id'));
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '', 10);
    const maxMilestones = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(20, rawLimit) : 8;
    const timeline = await readWorkOrderActivityTimeline({
      workOrder: wo,
      homeDir: deps.homeDir,
      maxMilestones,
    });
    return c.json({ ok: true, ...timeline });
  });

  app.post('/api/work-orders/:id/triage', async c => {
    const wo = requireWorkOrder(c.req.param('id')), body = await readJsonObject(c, true);
    if (wo.manualControl) throw new HttpApiError(409, 'manual_control', '工单已由人工接管，无需重新分诊。');
    const model = optString(body.model, 'model'), force = optBool(body.force, 'force');
    const dispatch = optBool(body.dispatch, 'dispatch') ?? false;
    const res = await deps.onTriageWorkOrder(wo.id, { ...(model ? { model } : {}), ...(force !== undefined ? { force } : {}), ...(dispatch ? { dispatch } : {}) });
    let dispatched = false;
    if (dispatch && res.verdict.route === 'auto_acp' && res.workOrder.status === 'queued') {
      dispatched = (await deps.onRunAcpWorker(wo.id)).started;
    }
    return c.json({ ok: true, workOrder: deps.store.getWorkOrder(wo.id) ?? res.workOrder, verdict: res.verdict, costCny: res.costCny, decision: res.decision ?? null, dispatched });
  });

  app.post('/api/work-orders/:id/run-acp', async c => {
    if (deps.getRuntimeState().draining) {
      throw new HttpApiError(409, 'daemon_draining', '守护进程正在等待进行中任务完成后自动重启，暂不接受新 ACP 任务');
    }
    const wo = requireWorkOrder(c.req.param('id')), body = await readJsonObject(c, true);
    const model = optString(body.model, 'model'), skills = optStringList(body.skills, 'skills');
    const handback = optBool(body.handback, 'handback');
    const prompt = optString(body.prompt, 'prompt'), replyOnShip = optBool(body.replyOnShip, 'replyOnShip');
    const rawRunner = optString(body.runner, 'runner');
    const runner = rawRunner && isAgentRunnerKind(rawRunner) ? rawRunner : undefined;
    if (rawRunner && !runner) throw new HttpApiError(400, 'invalid_runner', `Unknown runner '${rawRunner}'`);
    const res = await deps.onRunAcpWorker(wo.id, {
      ...(handback ? { handback } : {}),
      ...(model ? { model } : {}),
      ...(runner ? { runner } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(prompt ? { prompt } : {}),
      ...(replyOnShip !== undefined ? { replyOnShip } : {}),
    });
    return c.json({ ok: true, started: res.started, workOrder: res.workOrder });
  });

  app.post('/api/work-orders/:id/cancel', async c => {
    if (!deps.onCancelAcpWorker) throw new HttpApiError(503, 'cancel_unavailable', 'WorkOrder worker cancellation is not configured');
    const wo = requireWorkOrder(c.req.param('id'));
    await readJsonObject(c, true);
    const res = await deps.onCancelAcpWorker(wo.id);
    return c.json({ ok: true, cancelled: res.cancelled, workOrder: res.workOrder, ...(res.message ? { message: res.message } : {}) });
  });

  app.post('/api/work-orders/:id/attach-rex', async c => {
    const wo = requireWorkOrder(c.req.param('id')), body = await readJsonObject(c, true);
    const forceNew = optBool(body.forceNew, 'forceNew'), prompt = optString(body.prompt, 'prompt'), autoContinue = optBool(body.autoContinue, 'autoContinue');
    const res = await deps.onAttachRex(wo.id, {
      ...(forceNew !== undefined ? { forceNew } : {}),
      ...(prompt ? { prompt } : {}),
      ...(autoContinue !== undefined ? { autoContinue } : {}),
    });
    return c.json({ ok: true, outcome: res.outcome, rexBlockId: res.rexBlockId, rexWindowId: res.rexWindowId, acpSessionId: res.acpSessionId });
  });

  app.post('/api/work-orders/:id/self-heal', async c => {
    if (!deps.onTriggerWorkOrderSelfHeal) throw new HttpApiError(503, 'self_heal_unavailable', 'Self-heal trigger is not configured');
    const wo = requireWorkOrder(c.req.param('id'));
    await readJsonObject(c, true);
    const res = await deps.onTriggerWorkOrderSelfHeal(wo.id);
    if (res.outcome !== 'spawned_new' && res.outcome !== 'appended_existing') {
      throw new HttpApiError(422, res.outcome, res.reason || `自愈未启动 (${res.outcome})`);
    }
    return c.json({ ok: true, ...res });
  });

  app.post('/api/work-orders/:id/ship', async c => {
    const body = await readJsonObject(c, true);
    if (body.shipCommand !== undefined) {
      throw new HttpApiError(
        400,
        'ship_command_forbidden',
        'shipCommand cannot be passed over HTTP; configure dispatch.shipCommand in local daemon policy or repository package.json',
      );
    }
    if (!deps.onShipWorkOrder) throw new HttpApiError(503, 'ship_unavailable', 'WorkOrder merge & deploy is not configured');
    const wo = requireWorkOrder(c.req.param('id'));
    const commitDirty = optBool(body.commitDirty, 'commitDirty'), dryRun = optBool(body.dryRun, 'dryRun');
    const waitForLock = optBool(body.waitForLock, 'waitForLock'), resolutionNote = optString(body.resolutionNote, 'resolutionNote');
    const res = await deps.onShipWorkOrder(wo.id, {
      ...(commitDirty !== undefined ? { commitDirty } : {}),
      ...(dryRun !== undefined ? { dryRun } : {}),
      ...(waitForLock !== undefined ? { waitForLock } : {}),
      ...(resolutionNote ? { resolutionNote } : {}),
    });
    if (!res.ok) {
      const httpStatus: ContentfulStatusCode = res.code === 'deploy_failed' ? 502 : 409;
      return c.json({ ok: false, error: res.message, code: res.code, workOrder: res.workOrder, deployCommand: res.deployCommand, outputTail: res.outputTail }, httpStatus);
    }
    return c.json(res);
  });

  app.post('/api/work-orders/:id/reply', async c => {
    const wo = requireWorkOrder(c.req.param('id')), payload = await readJsonObject(c, false);
    const replyBody = typeof payload.body === 'string' ? payload.body.trim() : '';
    if (!replyBody || replyBody.length > MAX_REPLY_BODY_LEN) throw new HttpApiError(400, 'invalid_reply_body', `body must be 1..${MAX_REPLY_BODY_LEN} chars`);
    const threadId = wo.primaryThreadId ?? wo.threadIds[0] ?? null;
    if (!threadId) throw new HttpApiError(400, 'no_linked_thread', 'WorkOrder has no linked feedback thread');
    const rawStatus = optString(payload.status, 'status'), mapped = rawStatus ? REPLY_STATUS_MAP[rawStatus] : undefined;
    if (rawStatus && !mapped) throw new HttpApiError(400, 'invalid_status', `Unsupported reply status '${rawStatus}'`);
    const quickReplies = optStringList(payload.quickReplies, 'quickReplies');
    if (!deps.replyCloudFeedback) throw new HttpApiError(503, 'cloud_unavailable', 'Cloud feedback reply is not configured');
    const ok = await deps.replyCloudFeedback(threadId, { body: replyBody, ...(mapped ? { status: mapped.cloud } : {}), ...(quickReplies ? { quickReplies } : {}) });
    if (!ok) throw new HttpApiError(502, 'cloud_reply_failed', 'Failed to deliver reply to cloud feedback inbox');
    const freshWo = deps.store.getWorkOrder(wo.id) ?? wo;
    let workOrder = deps.store.upsertWorkOrder({
      id: freshWo.id, appId: freshWo.appId, title: freshWo.title,
      status: mapped ? mapped.local : freshWo.status, track: freshWo.track,
      ...(mapped?.local === 'shipped' ? { workerError: null } : {}),
    });
    if (mapped && (mapped.local === 'shipped' || mapped.local === 'dropped')) {
      workOrder = await runCloseCleanup(workOrder, 'reply close');
      const secondaryTids = collectWorkOrderThreadIds(workOrder).filter(t => t !== threadId);
      if (secondaryTids.length > 0 && (deps.updateCloudFeedbackStatus || deps.store.enqueueOutbox)) {
        const patchInbox = deps.updateCloudFeedbackStatus
          ? ({ updateFeedbackStatus: (tid, patch) => deps.updateCloudFeedbackStatus!(tid, patch) } as InboxAdminClient)
          : null;
        await enqueueCloudSync({
          store: deps.store, inbox: patchInbox, workOrderId: workOrder.id, threadIds: secondaryTids,
          action: 'update_status', payload: { status: mapped.cloud, resolutionNote: replyBody },
          flushNow: Boolean(patchInbox), logger: deps.logger,
        });
      }
    }
    return c.json({ ok: true, workOrder });
  });

  app.post('/api/work-orders/:id/kind', async c => {
    const wo = requireWorkOrder(c.req.param('id'));
    const body = await readJsonObject(c, false);
    const kind = body.kind === 'feedback' || body.kind === 'requirement' ? body.kind : null;
    if (!kind) throw new HttpApiError(400, 'invalid_kind', 'kind must be feedback or requirement');
    const dispatch = optBool(body.dispatch, 'dispatch');
    if (wo.manualControl && (dispatch || kind === 'requirement')) throw new HttpApiError(409, 'manual_control', '工单已由人工接管，请先交还自动开发。');
    const rt = deps.getRuntimeState();
    const workerActive = Boolean(
      deps.isWorkerActive?.(wo.id)
      || rt.activeWorkers?.includes(wo.id)
      || deps.getWorkerProgress?.(wo.id)
      || deps.listWorkerProgress?.()[wo.id],
    );
    if (kind === 'requirement' && workerActive) {
      throw new HttpApiError(409, 'worker_active', '该工单正在后台执行，请先中止运行后再转入需求池');
    }
    if (kind === 'feedback' && dispatch && rt.draining) {
      throw new HttpApiError(409, 'daemon_draining', '守护进程正在等待进行中任务完成后自动重启，暂不接受新 ACP 任务');
    }
    if (deps.onChangeWorkOrderKind) {
      const res = await deps.onChangeWorkOrderKind(wo.id, { kind, ...(dispatch !== undefined ? { dispatch } : {}) });
      return c.json({ ok: true, workOrder: res.workOrder, ...(dispatch !== undefined ? { dispatched: Boolean(res.dispatched) } : {}) });
    }
    const linkedThreads = collectWorkOrderThreadIds(wo);
    if (linkedThreads.length > 0 && (deps.updateCloudFeedbackStatus || deps.store.enqueueOutbox)) {
      const patchInbox = deps.updateCloudFeedbackStatus
        ? ({ updateFeedbackStatus: (tid, patch) => deps.updateCloudFeedbackStatus!(tid, patch) } as InboxAdminClient)
        : null;
      await enqueueCloudSync({
        store: deps.store, inbox: patchInbox, workOrderId: wo.id, threadIds: linkedThreads,
        action: 'update_status',
        payload: kind === 'requirement' ? { kind: 'requirement', status: 'open' } : { kind: 'feedback' },
        flushNow: Boolean(patchInbox), logger: deps.logger,
      });
    }
    if (kind === 'requirement') {
      const alreadyDigested = wo.kind === 'requirement' && Boolean(wo.triageSummary?.trim());
      const workOrder = deps.store.upsertWorkOrder({
        id: wo.id, appId: wo.appId, title: wo.title, kind: 'requirement', status: 'collected', track: 'C', workerError: null,
      });
      if (deps.onDigestWorkOrder && !alreadyDigested) {
        void deps.onDigestWorkOrder(wo.id).catch(err =>
          deps.logger?.warn('background requirement digest failed after kind switch', { workOrderId: wo.id, error: errMsg(err) }),
        );
      }
      return c.json({ ok: true, workOrder, ...(dispatch !== undefined ? { dispatched: false } : {}) });
    }
    let workOrder = deps.store.upsertWorkOrder({
      id: wo.id, appId: wo.appId, title: wo.title, kind: 'feedback',
      status: dispatch ? 'queued' : 'needs_human',
      track: wo.track === 'C' ? 'B' : wo.track, workerError: null,
    });
    let dispatched = false;
    if (dispatch) {
      const runRes = await deps.onRunAcpWorker(wo.id);
      dispatched = Boolean(runRes.started);
      workOrder = runRes.workOrder;
    }
    return c.json({ ok: true, workOrder, ...(dispatch !== undefined ? { dispatched } : {}) });
  });

  app.post('/api/work-orders/:id/digest', async c => {
    const wo = requireWorkOrder(c.req.param('id'));
    await readJsonObject(c, true);
    if (!deps.onDigestWorkOrder) throw new HttpApiError(503, 'digest_unavailable', 'Requirement digest is not configured');
    const res = await deps.onDigestWorkOrder(wo.id);
    return c.json({
      ok: true, workOrder: res.workOrder, digest: res.digest, costCny: res.costCny,
      ...(res.error ? { error: res.error } : {}),
    });
  });

  app.post('/api/work-orders/:id/status', async c => {
    const wo = requireWorkOrder(c.req.param('id')), payload = await readJsonObject(c, false);
    const status = typeof payload.status === 'string' ? payload.status.trim() : '';
    if (!WORK_ORDER_STATUS_SET.has(status)) throw new HttpApiError(400, 'invalid_status', `status must be one of: ${WORK_ORDER_STATUSES.join(', ')}`);
    const syncCloudStatus = optString(payload.syncCloudStatus, 'syncCloudStatus');
    if (syncCloudStatus && !CLOUD_STATUS_SET.has(syncCloudStatus)) throw new HttpApiError(400, 'invalid_cloud_status', `Unsupported syncCloudStatus '${syncCloudStatus}'`);
    const resolutionNote = optString(payload.resolutionNote, 'resolutionNote');
    let workOrder = deps.store.upsertWorkOrder({
      id: wo.id, appId: wo.appId, title: wo.title, status: status as WorkOrderStatus, track: wo.track,
      ...(status === 'shipped' ? { workerError: null } : {}),
    });
    if (status === 'shipped' || status === 'dropped') workOrder = await runCloseCleanup(workOrder, 'status close');
    if (syncCloudStatus && (deps.updateCloudFeedbackStatus || deps.store.enqueueOutbox)) {
      const linkedThreads = collectWorkOrderThreadIds(workOrder);
      const patchInbox = deps.updateCloudFeedbackStatus
        ? ({ updateFeedbackStatus: (tid, patch) => deps.updateCloudFeedbackStatus!(tid, patch) } as InboxAdminClient)
        : null;
      await enqueueCloudSync({
        store: deps.store, inbox: patchInbox, workOrderId: workOrder.id, threadIds: linkedThreads,
        action: 'update_status', payload: { status: syncCloudStatus, ...(resolutionNote ? { resolutionNote } : {}) },
        flushNow: Boolean(patchInbox), logger: deps.logger,
      });
    }
    return c.json({ ok: true, workOrder });
  });

  app.get('/api/policy', c => {
    const appId = c.req.query('app')?.trim() || undefined, config = deps.loadConfig();
    return c.json({
      ok: true, config, resolved: resolvePolicyForApp(config, appId),
      availableSkills: discoverInstalledSkills(deps.homeDir),
      availableModels: [...(deps.listAvailableModels?.() ?? DEFAULT_AVAILABLE_MODELS)],
    });
  });

  app.patch('/api/policy', async c => {
    const appId = c.req.query('app')?.trim() || undefined;
    const merged = mergeDaemonConfig(deps.loadConfig(), sanitizeDaemonConfigPatch(await readJsonObject(c, false)));
    deps.saveConfig(merged);
    return c.json({ ok: true, config: merged, resolved: resolvePolicyForApp(merged, appId) });
  });

  return app;
}

export function startDaemonHttpServer(deps: DaemonHttpServerDeps) {
  let actualPort = deps.port;
  const app = createDaemonHttpApp(deps, () => actualPort);
  const server = Bun.serve({ hostname: '127.0.0.1', port: deps.port, fetch: app.fetch });
  actualPort = server.port ?? deps.port;
  let closed = false;
  return { server, port: actualPort, url: `http://127.0.0.1:${actualPort}`, close: () => { if (!closed) { closed = true; server.stop(true); } } };
}

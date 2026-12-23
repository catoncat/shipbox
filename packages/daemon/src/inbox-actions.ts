import { isClosedFeedbackStatus, isUnconfirmedObservation, type FeedbackSummaryItem } from '@shipbox/core';
import { isTerminalWorkOrderStatus, transitionWorkOrder } from './work-order-transitions';
import { loadDaemonGlobalConfig, resolveHomeDir } from './env';
import { AcpTriageSessionPool } from './acp-client';
import type { ExecCmdFn } from './exec';
import type { ExecutionResolveContext } from './execution';
import type { CloudFeedbackSummaryLite } from './http-api';
import { HttpApiError } from './http-helpers';
import { resolvePrimaryThreadId, syncUntrackedFeedback } from './work-order-state';
import { runSingleFeedbackTriage } from './plugin-acp-triage';
import { createInboxAdminClient, type InboxAdminClient } from './inbox-client';
import {
  discoverLiveRexTargets, focusExistingRexSession, isRexHandoffRef, latestRexOwnerRef,
  openBacklogAnalysisInRex, openRequirementsAnalysisInRex, rexWindowRef,
  type OpenRequirementsAnalysisResult,
} from './rex-live';
import {
  resolveHooksExecution, loadDaemonLocalConfig, resolveDaemonConfigPath,
  resolvePolicyForApp,
} from './policy';
import { listCloudFeedbackSummaries } from './reconciler';
import { resolveRepoRootForApp } from './repo';
import { runRequirementDigest } from './requirement-digest';
import { runRequirementResearch } from './requirement-research';
import { buildSkillInjectionPrompt, discoverInstalledSkills, resolveSkillsForRoute } from './skills';
import type {
  DaemonEvent, DaemonLocalConfig, DaemonLogger, DaemonStoreApi, TriageEngine,
  TriagePolicyConfig, WorkOrderRecord,
} from './types';

const ACTIVE_SYNC_STATUSES = ['open', 'needs_info', 'in_progress'] as const;

interface CloudActionBaseOptions {
  readonly baseUrl: string; readonly adminToken: string; readonly store: DaemonStoreApi; readonly homeDir?: string;
  readonly logger: DaemonLogger; readonly triagePool?: AcpTriageSessionPool | null; readonly inbox?: InboxAdminClient | null;
  readonly fetchImpl?: typeof fetch; readonly triageEngine?: TriageEngine;
}
export interface SyncCloudFeedbacksOptions extends CloudActionBaseOptions {
  readonly appId?: string; readonly autoTriage?: boolean;
}
export interface TriageWorkOrderOrFeedbackOptions extends CloudActionBaseOptions {
  readonly check?: boolean;
  readonly id: string; readonly model?: string; readonly dryRun?: boolean; readonly allowAutoDispatch?: boolean;
}

export interface AnalyzeBacklogRexOptions {
  readonly store: DaemonStoreApi; readonly appId?: string; readonly homeDir?: string;
  readonly rexBin?: string | null; readonly agentBin?: string; readonly rexLabelBin?: string;
  readonly execCmd?: ExecCmdFn;
}

export function resolveEngineOverride(explicit?: TriageEngine): TriageEngine | undefined {
  if (explicit) return explicit;
  const env = process.env.SHIPBOX_DAEMON_TRIAGE_ENGINE?.trim();
  return env === 'heuristic' || env === 'agy-acp' || env === 'runner' ? env : undefined;
}

export function applyTriageOverride(cfg: DaemonLocalConfig, ov: { readonly engine?: TriageEngine; readonly model?: string }): DaemonLocalConfig {
  if (!ov.engine && !ov.model) return cfg;
  const patch = (t?: Partial<TriagePolicyConfig>): Partial<TriagePolicyConfig> => ({
    ...t, ...(ov.engine ? { engine: ov.engine } : {}), ...(ov.model ? { model: ov.model } : {}),
  });
  const perApp = cfg.perApp ? Object.fromEntries(Object.entries(cfg.perApp).map(([k, v]) => [k, { ...v, triage: patch(v.triage) }])) : undefined;
  return { ...cfg, triage: patch(cfg.triage), ...(perApp ? { perApp } : {}) };
}

function triageContext(opts: CloudActionBaseOptions, model?: string) {
  const { store, logger, triagePool } = opts;
  const homeDir = resolveHomeDir(opts.homeDir);
  const cfgPath = resolveDaemonConfigPath(homeDir);
  const engine = resolveEngineOverride(opts.triageEngine);
  const owned = triagePool === undefined ? new AcpTriageSessionPool({
    homeDir, logger, executionResolver: ctx => resolveHooksExecution(cfgPath, ctx.appId, ctx, logger),
  }) : null;
  return {
    store, homeDir, logger, triagePool: triagePool ?? owned,
    inbox: opts.inbox ?? createInboxAdminClient(opts.baseUrl, opts.adminToken, opts.fetchImpl),
    loadGlobalConfig: () => loadDaemonGlobalConfig(false, homeDir),
    loadDaemonConfig: () => applyTriageOverride(loadDaemonLocalConfig(cfgPath), { engine, model }),
    async [Symbol.asyncDispose]() { await owned?.close(); },
  };
}

function feedbackEvent(fb: CloudFeedbackSummaryLite | FeedbackSummaryItem): DaemonEvent {
  return {
    id: 0, eventType: 'feedback.created', appId: fb.appId, threadId: fb.id, createdAt: fb.createdAt,
    payload: { title: fb.title, route: fb.route ?? '/', author: fb.author ?? '', bodyPreview: fb.messagePreview, kind: fb.kind },
  };
}

export async function syncCloudFeedbacksToStore(opts: SyncCloudFeedbacksOptions) {
  const { baseUrl, adminToken, appId, fetchImpl, store, logger } = opts;
  const byId = new Map<string, CloudFeedbackSummaryLite>();
  for (const status of ACTIVE_SYNC_STATUSES) {
    const items = await listCloudFeedbackSummaries(baseUrl, adminToken, { appId, status, limit: 200 }, fetchImpl);
    for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
  }
  if (!opts.autoTriage) return syncUntrackedFeedback(store, byId.values());
  await using ctx = triageContext(opts);
  return await syncUntrackedFeedback(store, byId.values(), fb =>
    runSingleFeedbackTriage({ ...ctx, event: feedbackEvent(fb), allowAutoDispatch: false }), logger);
}

export async function triageWorkOrderOrFeedback(opts: TriageWorkOrderOrFeedbackOptions) {
  const { store, dryRun, allowAutoDispatch = false } = opts;
  const id = opts.id.trim();
  const wo = store.getWorkOrder(id) ?? store.findWorkOrderForThread(undefined, id);
  if (!dryRun && wo) {
    if (wo.activeRunId || wo.manualControl || ['in_progress', 'verifying', 'queued'].includes(wo.status)) {
      throw new HttpApiError(409, 'work_order_active', '工单正在处理中，不能重新分诊。可以补充要求或先中止运行。');
    }
    if (isTerminalWorkOrderStatus(wo.status)) {
      throw new HttpApiError(409, 'work_order_closed', '工单已结束，如需继续处理请发起返工。');
    }
  }
  await using ctx = triageContext(opts, opts.model?.trim());
  const threadId = wo ? resolvePrimaryThreadId(wo) ?? id : id;
  const feedback = await ctx.inbox.getFeedback(threadId);
  if (feedback && isUnconfirmedObservation(feedback)) {
    throw new HttpApiError(409, 'observation_unconfirmed', '请先核实这条助手线索，再转入反馈。');
  }
  if (!dryRun && isClosedFeedbackStatus(feedback?.status)) {
    throw new HttpApiError(409, 'work_order_closed', '反馈已结束，不能重新分诊。');
  }
  if (!wo && !feedback) throw new Error(`WorkOrder or feedback '${id}' not found`);
  const event: DaemonEvent = wo
    ? { id: 0, eventType: 'feedback.created', appId: wo.appId, createdAt: wo.createdAt, threadId, payload: { title: wo.title } }
    : feedbackEvent(feedback!);
  return await runSingleFeedbackTriage({
    ...ctx, event, feedback, dryRun, continuation:opts.check ? 'check' : undefined, allowAutoDispatch, forceWorkOrderId: wo?.id ?? `wo_${threadId}`,
  });
}

export async function digestWorkOrderRequirement(opts: CloudActionBaseOptions & { readonly workOrderId: string }) {
  const wo = opts.store.getWorkOrder(opts.workOrderId);
  if (!wo) throw new Error(`WorkOrder '${opts.workOrderId}' not found`);
  await using ctx = triageContext(opts);
  const daemonConfig = ctx.loadDaemonConfig();
  const { triage } = resolvePolicyForApp(daemonConfig, wo.appId);
  const repoRoot = resolveRepoRootForApp(wo.appId, {
    globalConfig: ctx.loadGlobalConfig(), daemonConfig, store: ctx.store, homeDir: ctx.homeDir,
  });
  return await runRequirementDigest({
    ...ctx, workOrder: wo, threadId: resolvePrimaryThreadId(wo) ?? wo.id, cwd: repoRoot ?? ctx.homeDir,
    triagePool: triage.engine === 'heuristic' ? null : ctx.triagePool,
    model: triage.model, maxSessionTurns: triage.maxSessionTurns, includeScreenshot: triage.includeScreenshot,
  });
}

export async function researchWorkOrderRequirement(opts: CloudActionBaseOptions & {
  readonly workOrderId: string;
  readonly model?: string;
  readonly prompt?: string;
}) {
  const wo = opts.store.getWorkOrder(opts.workOrderId);
  if (!wo) throw new Error(`WorkOrder '${opts.workOrderId}' not found`);
  await using ctx = triageContext(opts);
  const daemonConfig = ctx.loadDaemonConfig();
  const { triage, dispatch } = resolvePolicyForApp(daemonConfig, wo.appId);
  const repoRoot = resolveRepoRootForApp(wo.appId, {
    globalConfig: ctx.loadGlobalConfig(), daemonConfig, store: ctx.store, homeDir: ctx.homeDir,
  });
  const cfgPath = resolveDaemonConfigPath(ctx.homeDir);
  return await runRequirementResearch({
    workOrder: wo,
    threadId: resolvePrimaryThreadId(wo) ?? wo.id,
    store: ctx.store,
    inbox: ctx.inbox,
    runner: dispatch.runner,
    model: opts.model?.trim() || triage.model || dispatch.workerModelByTrack.C,
    cwd: repoRoot ?? ctx.homeDir,
    homeDir: ctx.homeDir,
    executionResolver: execCtx => resolveHooksExecution(cfgPath, execCtx.appId, execCtx, opts.logger),
    runnerCommand: dispatch.runnerCommand,
    focusPrompt: opts.prompt,
    includeScreenshot: triage.includeScreenshot,
    logger: opts.logger,
  });
}

function analysisTarget(opts: AnalyzeBacklogRexOptions, orders: readonly WorkOrderRecord[], app?: string) {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const cfgPath = resolveDaemonConfigPath(homeDir);
  const globalConfig = loadDaemonGlobalConfig(false, homeDir);
  const daemonConfig = loadDaemonLocalConfig(cfgPath);
  const appId = app || orders[0]?.appId;
  let repoRoot: string | null = null;
  for (const id of new Set([appId, ...orders.map(wo => wo.appId)])) {
    if (!id) continue;
    repoRoot = resolveRepoRootForApp(id, { globalConfig, daemonConfig, store: opts.store, homeDir });
    if (repoRoot) break;
  }
  const target = {
    appId, homeDir, repoRoot: repoRoot ?? process.cwd(),
    rexBin: opts.rexBin, agentBin: opts.agentBin, rexLabelBin: opts.rexLabelBin, execCmd: opts.execCmd,
    executionResolver: (ctx: ExecutionResolveContext) => resolveHooksExecution(cfgPath, appId, ctx),
  };
  return { target, daemonConfig };
}

export async function analyzeBacklogInRex(opts: AnalyzeBacklogRexOptions) {
  const workOrders = opts.store.listOpenWorkOrders(opts.appId);
  const { target, daemonConfig } = analysisTarget(opts, workOrders, opts.appId?.trim());
  const liveTargets = await discoverLiveRexTargets(target);
  const skills = resolveSkillsForRoute({
    route: 'needs_human', policySkills: resolvePolicyForApp(daemonConfig, target.appId).dispatch.injectSkillsByRoute.needs_human,
    catalog: discoverInstalledSkills(target.homeDir),
  });
  return openBacklogAnalysisInRex({ ...target, workOrders, liveTargets, skillPrompt: buildSkillInjectionPrompt(skills) });
}

export type AnalyzeRequirementsRexResult = Omit<OpenRequirementsAnalysisResult, 'briefPath'> & {
  readonly briefPath: string | null;
  readonly outcome: 'woke_existing' | 'spawned_new';
  readonly workOrder?: WorkOrderRecord | null;
};

const requirementRexQueues = new Map<string, Promise<unknown>>();

export async function analyzeRequirementsInRex(opts: AnalyzeBacklogRexOptions & {
  readonly workOrderId?: string;
  readonly forceNew?: boolean;
  readonly inbox?: InboxAdminClient | null;
}): Promise<AnalyzeRequirementsRexResult> {
  if (!opts.workOrderId) {
    const scopedAppId = opts.appId?.trim() || undefined;
    const localRequirements = opts.store.listWorkOrders({ appId: scopedAppId })
      .filter(w => !isTerminalWorkOrderStatus(w.status) && (w.kind === 'requirement' || w.status === 'collected'));
    const { target } = analysisTarget(opts, localRequirements, scopedAppId);
    const digest = await opts.inbox?.getRequirementsDigest?.({ appId: target.appId, limit: 100, historyLimit: 30 }).catch(() => null) ?? null;
    return { ...await openRequirementsAnalysisInRex({ ...target, localRequirements, digest }), outcome: 'spawned_new' };
  }
  const key = opts.workOrderId;
  const previous = requirementRexQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => analyzeSingleRequirementInRex(opts, key));
  requirementRexQueues.set(key, next);
  return next.finally(() => {
    if (requirementRexQueues.get(key) === next) requirementRexQueues.delete(key);
  });
}

async function analyzeSingleRequirementInRex(
  opts: AnalyzeBacklogRexOptions & { readonly forceNew?: boolean; readonly inbox?: InboxAdminClient | null },
  workOrderId: string,
): Promise<AnalyzeRequirementsRexResult> {
  const focusWorkOrder = opts.store.getWorkOrder(workOrderId);
  if (!focusWorkOrder) throw new HttpApiError(404, 'not_found', `WorkOrder '${workOrderId}' not found`);
  if (isTerminalWorkOrderStatus(focusWorkOrder.status)) {
    throw new HttpApiError(409, 'work_order_closed', '该工单已结束，无需再发起 Rex 跟进。');
  }
  if (focusWorkOrder.activeRunId && !isRexHandoffRef(focusWorkOrder.sessionRef)) {
    throw new HttpApiError(409, 'worker_active', '该工单正在后台执行中，暂不能在 Rex 重复跟进。');
  }
  const scopedAppId = opts.appId?.trim() || focusWorkOrder.appId || undefined;
  const localRequirements = opts.store.listWorkOrders({ appId: scopedAppId })
    .filter(w => !isTerminalWorkOrderStatus(w.status) && (w.kind === 'requirement' || w.status === 'collected'));
  const { target } = analysisTarget(opts, localRequirements, scopedAppId);
  if (isRexHandoffRef(focusWorkOrder.sessionRef) || focusWorkOrder.manualControl) {
    const ownerRef = focusWorkOrder.manualControl ? latestRexOwnerRef(opts.store, focusWorkOrder.id) : null;
    const existing = await focusExistingRexSession(target, focusWorkOrder.sessionRef, ownerRef);
    if (existing.state === 'focused') {
      return {
        outcome: 'woke_existing', briefPath: null, count: 1,
        sessionId: existing.sessionId, windowId: existing.windowId, blockId: existing.blockId,
        workOrder: focusWorkOrder,
      };
    }
    if (existing.state === 'open_unfocused') {
      throw new HttpApiError(409, 'rex_session_open', '原 Rex 跟进窗口仍在，请回到 Rex 继续，或关闭原窗口后再重新打开。');
    }
    if (existing.state === 'unknown') {
      throw new HttpApiError(409, 'rex_session_unknown', '无法确认原 Rex 跟进窗口已关闭，请稍后再试。');
    }
    if (focusWorkOrder.manualControl) {
      throw new HttpApiError(409, 'manual_control', '该工单处于人工接管状态，请使用「重新接管」或先交还自动开发。');
    }
  }
  const focusTid = resolvePrimaryThreadId(focusWorkOrder);
  const [digest, focusFeedback] = await Promise.all([
    opts.inbox?.getRequirementsDigest?.({ appId: target.appId, limit: 100, historyLimit: 30 }).catch(() => null) ?? null,
    focusTid && opts.inbox ? opts.inbox.getFeedback(focusTid).catch(() => null) : null,
  ]);
  if (!opts.forceNew && !isRexHandoffRef(focusWorkOrder.sessionRef) && focusFeedback?.status === 'in_progress') {
    throw new HttpApiError(409, 'requirement_in_progress', '该需求已在推进中（未绑定当前 Rex 窗口），请回到原会话继续；如需另开新窗口，请在「更多」菜单选择「在 Rex 新开跟进」。');
  }
  const res = await openRequirementsAnalysisInRex({ ...target, localRequirements, digest, focusWorkOrder, focusFeedback });
  const nextSessionRef = res.blockId ?? rexWindowRef(res.windowId);
  const latest = opts.store.getWorkOrder(focusWorkOrder.id);
  const workOrder = latest && nextSessionRef && latest.executionEpoch === focusWorkOrder.executionEpoch && !isTerminalWorkOrderStatus(latest.status)
    ? transitionWorkOrder(opts.store, {
        id: latest.id, appId: latest.appId, title: latest.title, status: latest.status,
        track: latest.track, kind: latest.kind, sessionRef: nextSessionRef,
      }, { expectedEpoch: latest.executionEpoch, eventKind: 'rex_attached' })
    : latest;
  return { ...res, outcome: 'spawned_new', workOrder };
}

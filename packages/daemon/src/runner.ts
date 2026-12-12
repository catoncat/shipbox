import type { FeedbackStatus } from '@shipbox/core';
import { DAEMON_VERSION, loadDaemonGlobalConfig, resolveHomeDir } from './env';
import { AcpTriageSessionPool } from './acp-client';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import type { ExecutionResolveContext } from './execution';
import { createDaemonHooksPlugin, loadDaemonHooks } from './hooks';
import { startDaemonHttpServer, type CloudFeedbackSummaryLite } from './http-api';
import { HttpApiError } from './http-helpers';
import { listAllLiveRexBlockIds, resolveRexBinary } from './rex-live';
import { createAcpTriagePlugin, createInboxAdminClient, formatFeedbackDiagnosticsLines, runSingleFeedbackTriage, type InboxAdminClient } from './plugin-acp-triage';
import { AcpWorkerManager, cleanupWorkOrderWorktreeIfSafe, createAcpWorkerPlugin, type AcpWorkerRunResult } from './plugin-acp-worker';
import { PluginBus } from './plugin-bus';
import {
  attachWorkOrderInRex, createRexAgyCodexPlugin, discoverLiveRexTargets,
  openBacklogAnalysisInRex, openRequirementsAnalysisInRex,
  type AttachWorkOrderInRexResult,
  type OpenBacklogAnalysisResult, type OpenRequirementsAnalysisResult,
} from './plugin-rex';
import {
  loadDaemonLocalConfig, resolveConfiguredRouteSkills, resolveDaemonConfigPath, resolveDaemonHttpPort,
  resolvePolicyForApp, saveDaemonLocalConfig, selectWorkerModel,
} from './policy';
import { plistHasAbandonProcessGroup } from './launchd';
import { DaemonReconciler, listCloudFeedbackSummaries, toCloudFeedbackDetailLite } from './reconciler';
import { resolveRepoRootForApp } from './repo';
import { runRequirementDigest, type RunRequirementDigestResult } from './requirement-digest';
import { ShipboxSelfHealer } from './self-heal';
import { dismissSelfHealSession, focusSelfHealSession, readSelfHealStatus, type SelfHealStatusSnapshot } from './self-heal-status';
import { shipWorkOrder, type ShipWorkOrderResult } from './ship';
import { listLiveSidecarWorkers } from './worker-sidecar';
import { buildSkillInjectionPrompt, discoverInstalledSkills, resolveSkillsForRoute } from './skills';
import { createSseClient } from './sse-client';
import { DaemonStore, resolveDaemonDbPath } from './store';
import type {
  AcpTriageVerdict, AgentRunnerKind, DaemonEvent, DaemonLocalConfig, DaemonLogger, DaemonPlugin,
  DaemonStoreApi, TriageDecision, TriageEngine, TriagePolicyConfig, WorkOrderRecord,
} from './types';

const ACTIVE_SYNC_STATUSES = ['open', 'needs_info', 'in_progress'] as const;
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function resolveHooksExecution(cfgPath: string, appId: string | null | undefined, ctx: ExecutionResolveContext, logger?: DaemonLogger) {
  const policy = resolvePolicyForApp(loadDaemonLocalConfig(cfgPath), appId ?? undefined);
  const hooksPath = policy.hooksModule ?? policy.policyModule;
  if (!hooksPath) return null;
  try {
    const hooks = await loadDaemonHooks(hooksPath);
    return hooks?.resolveExecution ? await hooks.resolveExecution(ctx) : null;
  } catch (err) {
    logger?.warn('Daemon hooks.resolveExecution failed; falling back to default execution', {
      appId: appId ?? null, error: errMsg(err),
    });
    return null;
  }
}

export function createDaemonLogger(writeLine: (line: string) => void = line => process.stderr.write(`${line}\n`)): DaemonLogger {
  const emit = (level: 'info' | 'warn' | 'error', msg: string, meta?: Readonly<Record<string, unknown>>) =>
    writeLine(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(meta ?? {}) }));
  return { info: (m, x) => emit('info', m, x), warn: (m, x) => emit('warn', m, x), error: (m, x) => emit('error', m, x) };
}

function resolveEngineOverride(explicit?: TriageEngine): TriageEngine | undefined {
  if (explicit) return explicit;
  const env = process.env.SHIPBOX_DAEMON_TRIAGE_ENGINE?.trim();
  return env === 'heuristic' || env === 'agy-acp' || env === 'runner' ? env : undefined;
}

function isAcpWorkerOwned(wo: WorkOrderRecord): boolean {
  if (wo.manualControl || wo.sessionRef?.startsWith('block:')) return false;
  return Boolean(wo.worktreePath || wo.acpSessionId || (!wo.sessionRef && wo.triageRoute === 'auto_acp'));
}

function applyTriageOverride(cfg: DaemonLocalConfig, ov: { readonly engine?: TriageEngine; readonly model?: string }): DaemonLocalConfig {
  if (!ov.engine && !ov.model) return cfg;
  const patch = (t?: Partial<TriagePolicyConfig>): Partial<TriagePolicyConfig> => ({
    ...t, ...(ov.engine ? { engine: ov.engine } : {}), ...(ov.model ? { model: ov.model } : {}),
  });
  const perApp = cfg.perApp ? Object.fromEntries(Object.entries(cfg.perApp).map(([k, v]) => [k, { ...v, triage: patch(v.triage) }])) : undefined;
  return { ...cfg, triage: patch(cfg.triage), ...(perApp ? { perApp } : {}) };
}

async function withTriagePool<T>(
  provided: AcpTriageSessionPool | null | undefined, needPool: boolean, homeDir: string, logger: DaemonLogger,
  fn: (pool: AcpTriageSessionPool | null) => Promise<T>,
): Promise<T> {
  const cfgPath = resolveDaemonConfigPath(homeDir);
  const owned = needPool && provided === undefined
    ? new AcpTriageSessionPool({
      homeDir,
      logger,
      executionResolver: ctx => resolveHooksExecution(cfgPath, ctx.appId, ctx, logger),
    })
    : null;
  try { return await fn(provided !== undefined ? provided : owned); } finally { if (owned) await owned.close(); }
}

function resolveWorkOrderRepo(workOrderId: string, store: DaemonStoreApi, homeDir: string, allowWorktree: boolean) {
  const wo = store.getWorkOrder(workOrderId);
  if (!wo) throw new Error(`WorkOrder '${workOrderId}' not found`);
  const [globalConfig, daemonConfig] = [loadDaemonGlobalConfig(false), loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir))];
  const repoRoot = resolveRepoRootForApp(wo.appId, { globalConfig, daemonConfig, store, homeDir }) ?? (allowWorktree ? wo.worktreePath : null);
  if (!repoRoot) throw new Error(`No repository bound for app '${wo.appId}'. Run 'shipbox daemon bind-repo ${wo.appId} <path>'.`);
  return { wo, repoRoot, daemonConfig, policy: resolvePolicyForApp(daemonConfig, wo.appId) };
}

interface CloudActionBaseOptions {
  readonly baseUrl: string; readonly adminToken: string; readonly store: DaemonStoreApi; readonly homeDir?: string;
  readonly logger: DaemonLogger; readonly triagePool?: AcpTriageSessionPool | null; readonly inbox?: InboxAdminClient | null;
  readonly fetchImpl?: typeof fetch; readonly triageEngine?: TriageEngine;
}
export interface SyncCloudFeedbacksOptions extends CloudActionBaseOptions {
  readonly appId?: string; readonly autoTriage?: boolean;
}
export interface TriageWorkOrderOrFeedbackOptions extends CloudActionBaseOptions {
  readonly id: string; readonly model?: string; readonly dryRun?: boolean; readonly allowAutoDispatch?: boolean;
}
export interface TriggerWorkOrderAcpWorkerOptions {
  readonly workOrderId: string; readonly store: DaemonStoreApi; readonly homeDir?: string; readonly model?: string;
  readonly handback?: boolean; readonly execCmd?: ExecCmdFn;
  readonly runner?: AgentRunnerKind; readonly skills?: readonly string[]; readonly prompt?: string; readonly replyOnShip?: boolean;
  readonly logger: DaemonLogger; readonly workerManager: AcpWorkerManager;
  readonly inbox?: InboxAdminClient | null; readonly background?: boolean;
}
export interface AttachWorkOrderRexOptions {
  readonly workOrderId: string; readonly store: DaemonStoreApi; readonly homeDir?: string;
  readonly forceNew?: boolean; readonly prompt?: string; readonly autoContinue?: boolean;
  readonly workerManager?: AcpWorkerManager; readonly inbox?: InboxAdminClient | null;
  readonly logger: DaemonLogger; readonly execCmd?: ExecCmdFn;
}
export interface AnalyzeBacklogRexOptions {
  readonly store: DaemonStoreApi; readonly appId?: string; readonly homeDir?: string;
  readonly rexBin?: string | null; readonly agentBin?: string; readonly rexLabelBin?: string;
  readonly execCmd?: ExecCmdFn;
}
export interface ShipWorkOrderActionOptions {
  readonly workOrderId: string; readonly store: DaemonStoreApi; readonly logger: DaemonLogger;
  readonly homeDir?: string; readonly commitDirty?: boolean; readonly dryRun?: boolean; readonly waitForLock?: boolean;
  readonly shipCommand?: string; readonly resolutionNote?: string;
  readonly inbox?: InboxAdminClient | null; readonly execCmd?: ExecCmdFn;
}
export interface RunShipboxDaemonOptions {
  readonly baseUrl: string; readonly adminToken: string; readonly dbPath?: string; readonly homeDir?: string;
  readonly appId?: string; readonly once?: boolean; readonly dryRun?: boolean; readonly noRex?: boolean;
  readonly httpPort?: number; readonly triageEngine?: TriageEngine; readonly fetchImpl?: typeof fetch;
  readonly execCmd?: ExecCmdFn; readonly extraPlugins?: readonly DaemonPlugin[];
  readonly logger?: DaemonLogger; readonly signal?: AbortSignal;
}

export async function syncCloudFeedbacksToStore(opts: SyncCloudFeedbacksOptions): Promise<{
  readonly imported: number; readonly triaged: number; readonly skipped: number;
}> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const [cfgPath, engine] = [resolveDaemonConfigPath(homeDir), resolveEngineOverride(opts.triageEngine)];
  const byId = new Map<string, CloudFeedbackSummaryLite>();
  for (const status of ACTIVE_SYNC_STATUSES) {
    const items = await listCloudFeedbackSummaries(opts.baseUrl, opts.adminToken, { ...(opts.appId ? { appId: opts.appId } : {}), status, limit: 200 }, opts.fetchImpl);
    for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
  }
  const tracked = new Set<string>();
  for (const wo of opts.store.listWorkOrders({ ...(opts.appId ? { appId: opts.appId } : {}) })) {
    if (wo.primaryThreadId) tracked.add(wo.primaryThreadId);
    for (const tid of wo.threadIds) tracked.add(tid);
  }
  const inbox = opts.inbox ?? createInboxAdminClient(opts.baseUrl, opts.adminToken, opts.fetchImpl);

  return withTriagePool(opts.triagePool, Boolean(opts.autoTriage), homeDir, opts.logger, async pool => {
    let [imported, triaged, skipped] = [0, 0, 0];
    for (const fb of byId.values()) {
      const woId = `wo_${fb.id}`;
      if (fb.status === 'resolved' || fb.status === 'wontfix' || tracked.has(fb.id) || opts.store.getWorkOrder(woId)) { skipped += 1; continue; }
      const isReq = fb.kind === 'requirement';
      opts.store.upsertWorkOrder({
        id: woId, appId: fb.appId, title: fb.title || fb.messagePreview || fb.id,
        kind: isReq ? 'requirement' : 'feedback',
        status: isReq ? 'collected' : (fb.status === 'needs_info' ? 'needs_info' : 'needs_human'),
        track: isReq ? 'C' : 'B',
        primaryThreadId: fb.id, threadIds: [fb.id], createdAt: fb.createdAt, updatedAt: fb.updatedAt,
      });
      tracked.add(fb.id);
      imported += 1;
      if (!opts.autoTriage) continue;
      const event: DaemonEvent = {
        id: 0, eventType: 'feedback.created', appId: fb.appId, threadId: fb.id, createdAt: fb.createdAt,
        payload: {
          title: fb.title, route: fb.route ?? '/', author: fb.author ?? '', bodyPreview: fb.messagePreview,
          ...(fb.kind ? { kind: fb.kind } : {}),
        },
      };
      try {
        const res = await runSingleFeedbackTriage({
          event, store: opts.store, logger: opts.logger, homeDir, forceWorkOrderId: woId, allowAutoDispatch: false, triagePool: pool, inbox,
          loadGlobalConfig: () => loadDaemonGlobalConfig(false),
          loadDaemonConfig: () => applyTriageOverride(loadDaemonLocalConfig(cfgPath), { engine }),
        });
        if (res.decision.route === 'merge' && res.workOrder.id !== woId) {
          opts.store.deleteWorkOrder?.(woId);
        }
        triaged += 1;
      } catch (err) { opts.logger.warn('Auto-triage failed during cloud sync', { workOrderId: woId, error: errMsg(err) }); }
    }
    return { imported, triaged, skipped };
  });
}

export async function triageWorkOrderOrFeedback(opts: TriageWorkOrderOrFeedbackOptions): Promise<{
  readonly workOrder: WorkOrderRecord; readonly verdict: AcpTriageVerdict; readonly costCny: number | null;
  readonly decision: TriageDecision;
}> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const [cfgPath, engine, trimmedId] = [resolveDaemonConfigPath(homeDir), resolveEngineOverride(opts.triageEngine), opts.id.trim()];
  const baseInbox = opts.inbox ?? createInboxAdminClient(opts.baseUrl, opts.adminToken, opts.fetchImpl);
  const existing = opts.store.getWorkOrder(trimmedId)
    ?? opts.store.listWorkOrders().find(w => w.primaryThreadId === trimmedId || w.threadIds.includes(trimmedId)) ?? null;
  const cachedFb = existing ? null : await baseInbox.getFeedback(trimmedId);
  if (!existing && !cachedFb) throw new Error(`WorkOrder or feedback '${trimmedId}' not found`);
  const forceWorkOrderId = existing ? existing.id : `wo_${cachedFb!.id}`;
  const event: DaemonEvent = existing
    ? { id: 0, eventType: 'feedback.created', appId: existing.appId, createdAt: existing.createdAt, threadId: existing.primaryThreadId ?? existing.threadIds[0] ?? trimmedId, payload: { title: existing.title } }
    : { id: 0, eventType: 'feedback.created', appId: cachedFb!.appId, threadId: cachedFb!.id, createdAt: cachedFb!.createdAt, payload: { title: cachedFb!.title, route: cachedFb!.route, author: cachedFb!.author, bodyPreview: cachedFb!.messagePreview } };
  const inbox: InboxAdminClient = cachedFb ? { ...baseInbox, getFeedback: async qid => (qid === cachedFb.id ? cachedFb : baseInbox.getFeedback(qid)) } : baseInbox;

  return withTriagePool(opts.triagePool, true, homeDir, opts.logger, async pool => {
    const res = await runSingleFeedbackTriage({
      event, store: opts.store, logger: opts.logger, homeDir, dryRun: opts.dryRun, forceWorkOrderId, allowAutoDispatch: opts.allowAutoDispatch ?? false, triagePool: pool, inbox,
      loadGlobalConfig: () => loadDaemonGlobalConfig(false),
      loadDaemonConfig: () => applyTriageOverride(loadDaemonLocalConfig(cfgPath), { engine, model: opts.model?.trim() || undefined }),
    });
    return { workOrder: res.workOrder, verdict: res.verdict, costCny: res.costCny, decision: res.decision };
  });
}

function resolveOrderSkills(
  wo: WorkOrderRecord, daemonConfig: DaemonLocalConfig, homeDir: string,
  fallbackRoute: 'auto_acp' | 'escalate_rex', overrideSkills?: readonly string[],
) {
  const catalog = discoverInstalledSkills(homeDir);
  const route = wo.triageRoute ?? fallbackRoute;
  const configured = resolveConfiguredRouteSkills(daemonConfig, wo.appId, route);
  const policySkills = overrideSkills ?? (wo.injectedSkills.length > 0 ? wo.injectedSkills : configured);
  return { catalog, skills: resolveSkillsForRoute({ route, track: wo.track, catalog, ...(policySkills !== undefined ? { policySkills } : {}) }) };
}

export async function triggerWorkOrderAcpWorker(opts: TriggerWorkOrderAcpWorkerOptions): Promise<{
  readonly started: boolean; readonly workOrder: WorkOrderRecord; readonly result?: AcpWorkerRunResult;
}> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const { wo, repoRoot, daemonConfig, policy } = resolveWorkOrderRepo(opts.workOrderId, opts.store, homeDir, false);
  if (wo.manualControl && !opts.handback) {
    throw new HttpApiError(409, 'manual_control', '工单已由人工接管。请先关闭接管窗口，再确认交还自动开发（--handback）。');
  }
  if (opts.handback) {
    if (wo.sessionRef?.startsWith('block:')) {
      const rex = resolveRexBinary(homeDir);
      const live = rex ? await listAllLiveRexBlockIds(rex, opts.execCmd ?? defaultExecCmd) : null;
      if (!live || live.has(wo.sessionRef)) {
        throw new HttpApiError(409, 'manual_control', live ? '请先关闭该工单的 Rex 接管窗口，再交还自动开发。' : '无法确认 Rex 窗口已关闭，请稍后再试。');
      }
    }
    const latest = opts.store.getWorkOrder(wo.id);
    if (!latest?.manualControl || latest.sessionRef !== wo.sessionRef || latest.updatedAt !== wo.updatedAt) {
      throw new HttpApiError(409, 'work_order_changed', '工单已变化，请刷新后再确认交还。');
    }
  }
  if (opts.workerManager.isRunning(wo.id)) return { started: false, workOrder: opts.store.getWorkOrder(wo.id) ?? wo };
  const { catalog, skills } = resolveOrderSkills(wo, daemonConfig, homeDir, 'auto_acp', opts.skills);
  const resolvedSkillIds = opts.skills === undefined && wo.injectedSkills.length > 0 ? wo.injectedSkills : skills.map(s => s.id);
  const operatorPrompt = [opts.handback ? '人工已交还开发。先检查当前分支的提交和未提交改动，保留已有成果，结合最新反馈继续。' : '', opts.prompt?.trim()].filter(Boolean).join('\n');
  const targetWo = opts.store.upsertWorkOrder({
    id: wo.id, appId: wo.appId, title: wo.title, status: 'queued', track: wo.track,
    injectedSkills: resolvedSkillIds, workerError: null,
    ...(opts.handback ? { manualControl: false, sessionRef: wo.acpSessionId } : {}),
  });
  const job = opts.workerManager.runWorkOrder(targetWo, {
    repoRoot, store: opts.store, logger: opts.logger, homeDir, inbox: opts.inbox ?? null, skillsCatalog: catalog,
    runner: opts.runner ?? policy.dispatch.runner,
    runnerCommand: policy.dispatch.runnerCommand,
    workerModel: opts.model?.trim() || selectWorkerModel(policy.dispatch, targetWo),
    ...(operatorPrompt ? { operatorPrompt } : {}),
    ...(opts.replyOnShip ? { replyOnShip: true } : {}),
    promptTimeoutMs: policy.dispatch.workerTimeoutMs, allowAutoShip: policy.dispatch.allowAutoShip,
    autoReplyNeedsInfo: policy.triage.autoReplyNeedsInfo,
    shipCommand: policy.dispatch.shipCommand, verifyCommand: policy.dispatch.verifyCommand, bootstrapCommand: policy.dispatch.bootstrapCommand,
    highRiskReview: policy.dispatch.highRiskReview, highRiskReviewModel: policy.dispatch.highRiskReviewModel,
  });
  if (opts.background) {
    void job.catch(err => opts.logger.error('Background ACP worker error', { workOrderId: wo.id, error: errMsg(err) }));
    return { started: true, workOrder: targetWo };
  }
  const result = await job;
  return { started: result.outcome !== 'already_running', workOrder: result.workOrder, result };
}

export async function attachWorkOrderRex(opts: AttachWorkOrderRexOptions): Promise<AttachWorkOrderInRexResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const cfgPath = resolveDaemonConfigPath(homeDir);
  const { wo, repoRoot, daemonConfig, policy } = resolveWorkOrderRepo(opts.workOrderId, opts.store, homeDir, true);
  const releaseHandoff = opts.workerManager?.beginRexHandoff(wo.id);
  let handedOffFromWorker = false;
  try {
    handedOffFromWorker = opts.workerManager ? await opts.workerManager.handoffWorkOrderToRex(wo.id) : false;
    const latestWo = opts.store.getWorkOrder(wo.id) ?? wo;
    const takeControl = (sessionRef: string | null) => {
      const current = opts.store.getWorkOrder(wo.id) ?? latestWo;
      const status = current.status === 'ready_review' || current.status === 'shipped' || current.status === 'dropped' ? current.status : 'in_progress';
      opts.store.upsertWorkOrder({
        id: current.id, appId: current.appId, title: current.title, status, track: current.track,
        manualControl: true, sessionRef, workerError: null,
      });
    };

    const hooksPath = policy.hooksModule ?? policy.policyModule;
    if (hooksPath) {
      const hooks = await loadDaemonHooks(hooksPath, repoRoot).catch(() => null);
      if (hooks?.onHandoff) {
        const hookRes = await hooks.onHandoff({
          workOrder: latestWo, repoRoot, worktreePath: latestWo.worktreePath,
          prompt: opts.prompt, forceNew: opts.forceNew, autoContinue: opts.autoContinue, policy,
        });
        if (hookRes?.handled) {
          takeControl(hookRes.targetRef ?? null);
          return { outcome: 'spawned_new', rexWindowId: null, rexBlockId: hookRes.targetRef ?? null, acpSessionId: latestWo.acpSessionId };
        }
      }
    }

    const { skills } = resolveOrderSkills(latestWo, daemonConfig, homeDir, 'escalate_rex');
    const willResumeAcp = !opts.forceNew && Boolean(latestWo.acpSessionId);
    const primaryThreadId = latestWo.primaryThreadId ?? latestWo.threadIds[0] ?? null;
    let diagnosticLines: string[] | undefined;
    if (!willResumeAcp && opts.inbox && primaryThreadId) {
      try {
        const feedback = await opts.inbox.getFeedback(primaryThreadId);
        const formatted = formatFeedbackDiagnosticsLines(feedback);
        if (formatted.length > 0) diagnosticLines = formatted;
      } catch (err) {
        opts.logger.warn('Failed to fetch feedback diagnostics for Rex takeover; continuing without diagnostics', {
          workOrderId: latestWo.id, threadId: primaryThreadId, error: errMsg(err),
        });
      }
    }
    const res = await attachWorkOrderInRex({
      workOrder: latestWo, repoRoot, homeDir, forceNew: opts.forceNew,
      resumePrompt: opts.prompt, autoContinue: opts.autoContinue, handedOffFromWorker,
      allowAutoShip: policy.dispatch.allowAutoShip,
      diagnosticLines,
      skillPrompt: buildSkillInjectionPrompt(skills),
      executionResolver: ctx => resolveHooksExecution(cfgPath, latestWo.appId, ctx, opts.logger),
      execCmd: opts.execCmd,
    });
    takeControl(res.rexBlockId);
    return res;
  } catch (err) {
    if (handedOffFromWorker) {
      const current = opts.store.getWorkOrder(wo.id);
      if (current && (current.status === 'in_progress' || current.status === 'verifying') && !current.sessionRef?.startsWith('block:')) {
        opts.store.upsertWorkOrder({
          id: current.id, appId: current.appId, title: current.title, status: 'needs_human', track: current.track,
          workerError: `移交 Rex 失败：${errMsg(err)}`,
        });
      }
    }
    throw err;
  } finally {
    releaseHandoff?.();
  }
}

export async function shipWorkOrderAction(opts: ShipWorkOrderActionOptions): Promise<ShipWorkOrderResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const { wo, repoRoot, policy } = resolveWorkOrderRepo(opts.workOrderId, opts.store, homeDir, false);
  return shipWorkOrder({
    workOrder: wo, repoRoot, store: opts.store, homeDir, logger: opts.logger,
    shipCommand: opts.shipCommand ?? policy.dispatch.shipCommand,
    commitDirty: opts.commitDirty, dryRun: opts.dryRun, waitForLock: opts.waitForLock, resolutionNote: opts.resolutionNote,
    inbox: opts.inbox ?? null, execCmd: opts.execCmd,
  });
}

export async function analyzeBacklogInRex(opts: AnalyzeBacklogRexOptions): Promise<OpenBacklogAnalysisResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const [globalConfig, daemonConfig] = [loadDaemonGlobalConfig(false), loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir))];
  const workOrders = opts.store.listOpenWorkOrders(opts.appId);
  const primaryAppId = opts.appId?.trim() || workOrders[0]?.appId || null;
  const candidateApps = [...new Set([primaryAppId, ...workOrders.map(w => w.appId)].filter((x): x is string => Boolean(x)))];
  let repoRoot: string | null = null;
  for (const app of candidateApps) {
    repoRoot = resolveRepoRootForApp(app, { globalConfig, daemonConfig, store: opts.store, homeDir });
    if (repoRoot) break;
  }
  const effectiveRepoRoot = repoRoot ?? process.cwd();
  const liveTargets = await discoverLiveRexTargets({
    homeDir, rexBin: opts.rexBin, execCmd: opts.execCmd, appId: primaryAppId ?? undefined, repoRoot: effectiveRepoRoot,
  });
  const configuredSkills = resolveConfiguredRouteSkills(daemonConfig, primaryAppId ?? undefined, 'needs_human');
  const skills = resolveSkillsForRoute({
    route: 'needs_human', ...(configuredSkills !== undefined ? { policySkills: configuredSkills } : {}), catalog: discoverInstalledSkills(homeDir),
  });
  const cfgPath = resolveDaemonConfigPath(homeDir);
  return openBacklogAnalysisInRex({
    workOrders, liveTargets, repoRoot: effectiveRepoRoot, appId: primaryAppId, homeDir,
    rexBin: opts.rexBin, agentBin: opts.agentBin, rexLabelBin: opts.rexLabelBin, execCmd: opts.execCmd,
    executionResolver: ctx => resolveHooksExecution(cfgPath, primaryAppId, ctx),
    skillPrompt: buildSkillInjectionPrompt(skills),
  });
}

export async function digestWorkOrderRequirement(opts: CloudActionBaseOptions & {
  readonly workOrderId: string;
}): Promise<RunRequirementDigestResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const wo = opts.store.getWorkOrder(opts.workOrderId);
  if (!wo) throw new Error(`WorkOrder '${opts.workOrderId}' not found`);
  const [globalConfig, daemonConfig] = [
    loadDaemonGlobalConfig(false),
    applyTriageOverride(loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir)), { engine: resolveEngineOverride(opts.triageEngine) }),
  ];
  const policy = resolvePolicyForApp(daemonConfig, wo.appId);
  const repoRoot = resolveRepoRootForApp(wo.appId, { globalConfig, daemonConfig, store: opts.store, homeDir });
  const inbox = opts.inbox ?? createInboxAdminClient(opts.baseUrl, opts.adminToken, opts.fetchImpl);
  const threadId = wo.primaryThreadId ?? wo.threadIds[0] ?? wo.id;
  return withTriagePool(opts.triagePool, policy.triage.engine !== 'heuristic', homeDir, opts.logger, pool =>
    runRequirementDigest({
      workOrder: wo, threadId, store: opts.store, inbox,
      triagePool: policy.triage.engine === 'heuristic' ? null : pool,
      model: policy.triage.model, cwd: repoRoot ?? homeDir,
      maxSessionTurns: policy.triage.maxSessionTurns,
      includeScreenshot: policy.triage.includeScreenshot,
      logger: opts.logger,
    }));
}

export async function analyzeRequirementsInRex(opts: AnalyzeBacklogRexOptions & {
  readonly workOrderId?: string;
  readonly inbox?: InboxAdminClient | null;
}): Promise<OpenRequirementsAnalysisResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const [globalConfig, daemonConfig] = [loadDaemonGlobalConfig(false), loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir))];
  const focusWorkOrder = opts.workOrderId ? opts.store.getWorkOrder(opts.workOrderId) : null;
  if (opts.workOrderId && !focusWorkOrder) throw new Error(`WorkOrder '${opts.workOrderId}' not found`);
  const scopedAppId = opts.appId?.trim() || focusWorkOrder?.appId || undefined;
  const localRequirements = opts.store.listWorkOrders(scopedAppId ? { appId: scopedAppId } : {})
    .filter(w => w.status !== 'shipped' && w.status !== 'dropped' && (w.kind === 'requirement' || w.status === 'collected'));
  const primaryAppId = scopedAppId || localRequirements[0]?.appId || null;
  const candidateApps = [...new Set([primaryAppId, ...localRequirements.map(w => w.appId)].filter((x): x is string => Boolean(x)))];
  let repoRoot: string | null = null;
  for (const app of candidateApps) {
    repoRoot = resolveRepoRootForApp(app, { globalConfig, daemonConfig, store: opts.store, homeDir });
    if (repoRoot) break;
  }
  const focusTid = focusWorkOrder ? (focusWorkOrder.primaryThreadId ?? focusWorkOrder.threadIds[0] ?? null) : null;
  const [digest, focusFeedback] = await Promise.all([
    opts.inbox?.getRequirementsDigest
      ? opts.inbox.getRequirementsDigest({ ...(primaryAppId ? { appId: primaryAppId } : {}), limit: 100, historyLimit: 30 }).catch(() => null)
      : Promise.resolve(null),
    focusTid && opts.inbox ? opts.inbox.getFeedback(focusTid).catch(() => null) : Promise.resolve(null),
  ]);
  const cfgPath = resolveDaemonConfigPath(homeDir);
  return openRequirementsAnalysisInRex({
    localRequirements, digest, focusWorkOrder, focusFeedback,
    repoRoot: repoRoot ?? process.cwd(), appId: primaryAppId, homeDir,
    rexBin: opts.rexBin, agentBin: opts.agentBin, rexLabelBin: opts.rexLabelBin, execCmd: opts.execCmd,
    executionResolver: ctx => resolveHooksExecution(cfgPath, primaryAppId, ctx),
  });
}

export async function runShipboxDaemon(options: RunShipboxDaemonOptions): Promise<{ readonly eventsSeen: number; readonly cursor: number }> {
  const homeDir = options.homeDir ?? resolveHomeDir();
  const [cfgPath, logger, engine] = [resolveDaemonConfigPath(homeDir), options.logger ?? createDaemonLogger(), resolveEngineOverride(options.triageEngine)];
  const effectiveHttpPort = resolveDaemonHttpPort(homeDir, options.httpPort, options.appId);
  const resolvedDbPath = options.dbPath ?? resolveDaemonDbPath(homeDir);
  const store = new DaemonStore(resolvedDbPath);
  const readDaemonConfig = () => applyTriageOverride(loadDaemonLocalConfig(cfgPath), { engine });
  const inbox = createInboxAdminClient(options.baseUrl, options.adminToken, options.fetchImpl);
  const executionResolver = (ctx: ExecutionResolveContext) => resolveHooksExecution(cfgPath, ctx.appId ?? options.appId, ctx, logger);
  const selfHealer = !options.dryRun && !options.noRex
    ? new ShipboxSelfHealer({
      homeDir, store, logger, execCmd: options.execCmd, executionResolver,
      getPolicy: () => resolvePolicyForApp(readDaemonConfig(), options.appId).selfHeal,
      getDaemonRepoPaths: () => readDaemonConfig().repoPaths,
      getHttpPort: () => httpSrv?.port ?? effectiveHttpPort,
    })
    : null;
  const onIncident = selfHealer ? (incident: Parameters<ShipboxSelfHealer['reportIncident']>[0]) => selfHealer.reportIncident(incident) : undefined;
  const triagePool = new AcpTriageSessionPool({ homeDir, logger, executionResolver });
  const useDetachedSidecars = !options.once && !options.dryRun && !options.execCmd && !options.fetchImpl && resolvedDbPath !== ':memory:';
  const workerManager = new AcpWorkerManager({
    homeDir, inbox, logger, execCmd: options.execCmd, executionResolver, onIncident,
    maxConcurrentWorkers: resolvePolicyForApp(readDaemonConfig(), options.appId).dispatch.maxConcurrentWorkers,
    ...(useDetachedSidecars ? { detachedWorkers: { enabled: true, dbPath: resolvedDbPath, baseUrl: options.baseUrl, adminToken: options.adminToken } } : {}),
  });
  const syncWorkerConcurrency = (cfg: DaemonLocalConfig, logChange = false): number => {
    const prev = workerManager.getMaxConcurrentWorkers();
    const applied = workerManager.setMaxConcurrentWorkers(resolvePolicyForApp(cfg, options.appId).dispatch.maxConcurrentWorkers);
    if (logChange && applied !== prev) logger.info('Updated daemon worker concurrency', { previous: prev, maxConcurrentWorkers: applied });
    return applied;
  };
  const loadDaemonConfig = () => { const cfg = readDaemonConfig(); syncWorkerConcurrency(cfg, true); return cfg; };
  const shared = { loadGlobalConfig: () => loadDaemonGlobalConfig(false), loadDaemonConfig, homeDir, dryRun: options.dryRun };
  const bus = new PluginBus({
    store, logger, dryRun: options.dryRun, appIdFilter: options.appId, inbox, onIncident,
    plugins: [
      createDaemonHooksPlugin({
        resolvePolicy: appId => resolvePolicyForApp(readDaemonConfig(), appId ?? options.appId),
        resolveRepoRoot: appId => resolveRepoRootForApp(appId, { globalConfig: loadDaemonGlobalConfig(false), daemonConfig: readDaemonConfig(), store, homeDir }),
        logger,
      }),
      createAcpTriagePlugin({ ...shared, triagePool, inbox, onIncident }),
      createAcpWorkerPlugin({ ...shared, inbox, execCmd: options.execCmd, executionResolver, workerManager, onIncident, awaitCompletion: Boolean(options.once) }),
      createRexAgyCodexPlugin({ ...shared, inbox, executionResolver, autoWakeRex: options.noRex ? false : undefined, execCmd: options.execCmd }),
      ...(options.extraPlugins ?? []),
    ],
  });
  const reconciler = new DaemonReconciler({
    store, inbox, homeDir, appId: options.appId, execCmd: options.execCmd, logger, onIncident,
    isWorkerActive: id => workerManager.isRunning(id),
    resolveRepoRoot: app => resolveRepoRootForApp(app, { globalConfig: loadDaemonGlobalConfig(false), daemonConfig: readDaemonConfig(), store, homeDir }),
    listCloudFeedback: filter => listCloudFeedbackSummaries(options.baseUrl, options.adminToken, filter, options.fetchImpl),
  });
  const sse = createSseClient({ baseUrl: options.baseUrl, adminToken: options.adminToken, fetchImpl: options.fetchImpl, logger });
  const runtimeCtx = {
    baseUrl: options.baseUrl, adminToken: options.adminToken, store, homeDir, logger, triagePool, inbox,
    fetchImpl: options.fetchImpl, triageEngine: engine,
  };
  let [eventsSeen, sseConnected] = [0, false];
  let lastEventAt: string | null = null;
  let drainRequested = false;
  let drainRequestedAt: string | null = null;
  let preserveDetachedOnRestart = false;
  let shutdownRequested = Boolean(options.signal?.aborted);
  let sseAc: AbortController | null = null;
  let wakeDrainWaiter: (() => void) | null = null;
  let restartExitTimer: ReturnType<typeof setTimeout> | null = null;
  let httpSrv: ReturnType<typeof startDaemonHttpServer> | null = null;
  const startedAtMs = Date.now();
  const clearRestartTimer = () => {
    if (restartExitTimer) { clearTimeout(restartExitTimer); restartExitTimer = null; }
  };
  let cachedSelfHeal: { readonly atMs: number; readonly snapshot: SelfHealStatusSnapshot } | null = null;
  const loadSelfHealStatus = async (opts?: { readonly fresh?: boolean }): Promise<SelfHealStatusSnapshot> => {
    const shPolicy = resolvePolicyForApp(readDaemonConfig(), options.appId).selfHeal;
    const nowMs = Date.now();
    if (!opts?.fresh && cachedSelfHeal && nowMs - cachedSelfHeal.atMs < 5000 && cachedSelfHeal.snapshot.enabled === shPolicy.enabled) {
      return cachedSelfHeal.snapshot;
    }
    const snapshot = await readSelfHealStatus({
      homeDir,
      enabled: shPolicy.enabled,
      reuseWindowMs: shPolicy.reuseWindowMs,
      store,
      execCmd: options.execCmd,
      checkLive: !options.noRex,
    });
    cachedSelfHeal = { atMs: nowMs, snapshot };
    return snapshot;
  };

  try {
    if (options.once) {
      let pollSinceId = store.getCursor(options.appId);
      for (let page = 0; page < 50; page += 1) {
        const batch = await sse.pollOnce(pollSinceId, { appId: options.appId, limit: 100, signal: options.signal });
        if (batch.events.length === 0) break;
        for (const ev of batch.events) { eventsSeen += 1; await bus.enqueue(ev); }
        await bus.drain();
        const nextSinceId = Math.max(pollSinceId, batch.lastEventId);
        if (batch.events.length < 100 || nextSinceId <= pollSinceId) break;
        pollSinceId = nextSinceId;
      }
      return { eventsSeen, cursor: store.getCursor(options.appId) };
    }

    if (!options.dryRun) {
      const appFilter = options.appId ? { appId: options.appId } : {};
      const liveSidecars = listLiveSidecarWorkers(homeDir);
      const candidates = [
        ...store.listWorkOrders({ ...appFilter, status: 'in_progress' }),
        ...store.listWorkOrders({ ...appFilter, status: 'verifying' }),
        ...store.listWorkOrders({ ...appFilter, status: 'queued' }),
      ].filter(isAcpWorkerOwned);
      const adoptedIds = candidates.filter(wo => liveSidecars.has(wo.id)).map(wo => wo.id);
      if (adoptedIds.length > 0) {
        logger.info('Adopted live detached ACP workers across daemon restart', { count: adoptedIds.length, workOrderIds: adoptedIds });
      }
      const orphaned = candidates.filter(wo => !liveSidecars.has(wo.id));
      for (const wo of orphaned) {
        store.upsertWorkOrder({
          id: wo.id, appId: wo.appId, title: wo.title, status: 'needs_human', track: wo.track,
          workerError: 'Interrupted by previous daemon shutdown; ready to retry',
        });
      }
      if (orphaned.length > 0) {
        logger.warn('Reconciled orphaned in-flight WorkOrders from prior daemon run', { count: orphaned.length });
      }
      reconciler.start(15_000);
    }

    if (effectiveHttpPort > 0) {
      httpSrv = startDaemonHttpServer({
        store, port: effectiveHttpPort, homeDir, version: DAEMON_VERSION, logger,
        getRuntimeState: () => ({
          sseConnected, startedAtMs, lastEventAt,
          draining: drainRequested, drainRequestedAt, activeWorkers: workerManager.getActiveWorkOrderIds(),
        }),
        loadConfig: () => loadDaemonLocalConfig(cfgPath),
        saveConfig: next => {
          saveDaemonLocalConfig(next, cfgPath);
          syncWorkerConcurrency(applyTriageOverride(next, { engine }), true);
        },
        listCloudFeedback: filter => listCloudFeedbackSummaries(options.baseUrl, options.adminToken, filter, options.fetchImpl),
        getCloudFeedback: async id => { const d = await inbox.getFeedback(id); return d ? toCloudFeedbackDetailLite(d) : null; },
        fetchCloudAsset: assetId => inbox.downloadAssetBytes(assetId),
        fetchCloudScreenshot: threadId => inbox.downloadScreenshotBytes(threadId),
        replyCloudFeedback: (tid, input) => inbox.replyFeedback(tid, {
          body: input.body, ...(input.status ? { status: input.status as FeedbackStatus } : {}),
          ...(input.quickReplies ? { quickReplies: input.quickReplies } : {}),
        }),
        updateCloudFeedbackStatus: (tid, input) => inbox.updateFeedbackStatus(tid, {
          ...(input.status !== undefined ? { status: input.status as FeedbackStatus } : {}),
          ...(input.resolutionNote !== undefined ? { resolutionNote: input.resolutionNote } : {}),
          ...(input.progressNote !== undefined ? { progressNote: input.progressNote } : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.topic !== undefined ? { topic: input.topic } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.aiSummary !== undefined ? { aiSummary: input.aiSummary } : {}),
          ...(input.relatedIds !== undefined ? { relatedIds: input.relatedIds } : {}),
          ...(input.digestUpdatedAt !== undefined ? { digestUpdatedAt: input.digestUpdatedAt } : {}),
        }),
        isWorkerActive: workOrderId => workerManager.isRunning(workOrderId),
        onTriageWorkOrder: (id, o) => triageWorkOrderOrFeedback({ ...runtimeCtx, id, model: o?.model, allowAutoDispatch: Boolean(o?.dispatch) }),
        onRunAcpWorker: (workOrderId, o) => {
          syncWorkerConcurrency(readDaemonConfig(), true);
          return triggerWorkOrderAcpWorker({
            workOrderId, store, homeDir, model: o?.model, runner: o?.runner, skills: o?.skills,
            handback: o?.handback, execCmd: options.execCmd,
            prompt: o?.prompt, replyOnShip: o?.replyOnShip, logger, workerManager, inbox, background: true,
          });
        },
        getWorkerProgress: workOrderId => workerManager.getProgress(workOrderId),
        listWorkerProgress: () => workerManager.listProgress(),
        onCancelAcpWorker: async workOrderId => {
          const res = await workerManager.cancelWorkOrder(workOrderId, store);
          const fallback = store.getWorkOrder(workOrderId);
          if (!res.workOrder && !fallback) throw new Error(`WorkOrder '${workOrderId}' not found`);
          return { cancelled: res.cancelled, workOrder: (res.workOrder ?? fallback)!, message: res.message };
        },
        onAttachRex: (workOrderId, o) => attachWorkOrderRex({
          workOrderId, store, homeDir, forceNew: o?.forceNew, prompt: o?.prompt, autoContinue: o?.autoContinue,
          workerManager, inbox, logger, execCmd: options.execCmd,
        }),
        onShipWorkOrder: (workOrderId, o) => shipWorkOrderAction({
          workOrderId, store, homeDir, logger, inbox, execCmd: options.execCmd,
          commitDirty: o?.commitDirty, dryRun: o?.dryRun, waitForLock: o?.waitForLock, resolutionNote: o?.resolutionNote,
        }),
        onSyncInbox: o => syncCloudFeedbacksToStore({ ...runtimeCtx, appId: o?.appId ?? options.appId, autoTriage: o?.autoTriage }),
        onAnalyzeBacklogRex: o => analyzeBacklogInRex({ store, appId: o?.appId ?? options.appId, homeDir, execCmd: options.execCmd }),
        onDigestWorkOrder: workOrderId => digestWorkOrderRequirement({ ...runtimeCtx, workOrderId }),
        onAnalyzeRequirementsRex: o => analyzeRequirementsInRex({
          store, inbox, appId: o?.appId ?? options.appId, workOrderId: o?.workOrderId, homeDir, execCmd: options.execCmd,
        }),
        onWorkOrderClosed: async closedWo => {
          if (!closedWo.worktreePath) return closedWo;
          const repoRoot = resolveRepoRootForApp(closedWo.appId, { globalConfig: loadDaemonGlobalConfig(false), daemonConfig: loadDaemonConfig(), store, homeDir });
          if (!repoRoot) return closedWo;
          return (await cleanupWorkOrderWorktreeIfSafe(closedWo, { repoRoot, store, homeDir, execCmd: options.execCmd, logger })).workOrder;
        },
        onFocusSelfHeal: async () => {
          cachedSelfHeal = null;
          return focusSelfHealSession({ homeDir, execCmd: options.execCmd });
        },
        onDismissSelfHeal: () => {
          cachedSelfHeal = null;
          return dismissSelfHealSession({ homeDir });
        },
        getSelfHealStatus: loadSelfHealStatus,
        onTriggerWorkOrderSelfHeal: async workOrderId => {
          const wo = store.getWorkOrder(workOrderId);
          if (!wo) throw new Error(`WorkOrder '${workOrderId}' not found`);
          const healer = selfHealer ?? new ShipboxSelfHealer({
            homeDir, store, logger, execCmd: options.execCmd,
            getPolicy: () => resolvePolicyForApp(readDaemonConfig(), wo.appId).selfHeal,
            getDaemonRepoPaths: () => readDaemonConfig().repoPaths,
            getHttpPort: () => httpSrv?.port ?? effectiveHttpPort,
          });
          const repoRoot = resolveRepoRootForApp(wo.appId, { globalConfig: loadDaemonGlobalConfig(false), daemonConfig: readDaemonConfig(), store, homeDir });
          const res = await healer.reportIncident({
            kind: wo.status === 'ready_review' ? 'auto_ship_failed' : 'worker_failed',
            appId: wo.appId, workOrderId: wo.id, threadId: wo.primaryThreadId ?? wo.threadIds[0] ?? null,
            title: wo.title, targetRepoRoot: repoRoot, worktreePath: wo.worktreePath,
            acpSessionId: wo.acpSessionId, accountSlot: wo.accountSlot, workerModel: wo.workerModel,
            error: wo.workerError?.trim() || `手动发起自愈排查（当前状态：${wo.status}）`,
          }, { manual: true, focus: true });
          cachedSelfHeal = null;
          return res;
        },
        onRequestRestart: opts => {
          const inProcessActive = workerManager.getInProcessActiveWorkOrderIds();
          const detachedActive = workerManager.getLiveSidecarWorkOrderIds().filter(id => !inProcessActive.includes(id));
          const activeWorkers = [...new Set([...inProcessActive, ...detachedActive])];
          if (opts?.cancel) {
            if (!drainRequested) {
              return { state: 'idle', draining: false, activeWorkers, requestedAt: null, message: '当前未处于排空重启状态' };
            }
            drainRequested = false;
            drainRequestedAt = null;
            preserveDetachedOnRestart = false;
            clearRestartTimer();
            logger.info('Cancelled graceful daemon drain-restart', { activeWorkers: activeWorkers.length });
            wakeDrainWaiter?.();
            return { state: 'cancelled', draining: false, activeWorkers, requestedAt: null, message: '已取消排空重启，恢复接收新反馈' };
          }
          if (!drainRequested) {
            drainRequested = true;
            drainRequestedAt = new Date().toISOString();
          }
          const canPreserveDetached = detachedActive.length === 0 || plistHasAbandonProcessGroup(homeDir);
          if (!opts?.drain && inProcessActive.length === 0 && canPreserveDetached) {
            preserveDetachedOnRestart = true;
            clearRestartTimer();
            restartExitTimer = setTimeout(() => { sseAc?.abort(); wakeDrainWaiter?.(); }, 40);
            logger.info('Scheduled immediate hot daemon restart', { preservedWorkers: detachedActive });
            return {
              state: 'restarting', draining: true, activeWorkers: [],
              ...(detachedActive.length > 0 ? { preservedWorkers: detachedActive } : {}),
              requestedAt: drainRequestedAt,
              message: detachedActive.length > 0
                ? `正在零中断热重启（已保留 ${detachedActive.length} 个独立运行中的 ACP Worker 进程，新进程启动后自动接管）`
                : '当前无运行中 ACP 任务，正在优雅重启（将由 launchd 自动拉起新进程）',
            };
          }
          preserveDetachedOnRestart = false;
          sseAc?.abort();
          logger.info('Entered graceful daemon drain-restart mode', { activeWorkers, inProcessActive, detachedActive });
          return {
            state: 'draining', draining: true, activeWorkers, requestedAt: drainRequestedAt,
            message: `已进入排空重启模式，等待 ${activeWorkers.length} 个运行中 ACP 任务完成后自动重启（期间不中断任务、暂停消费新事件）`,
          };
        },
      });
      logger.info('shipboxd HTTP API listening', { url: httpSrv.url, port: httpSrv.port });
    }

    const onAbort = () => {
      shutdownRequested = true;
      clearRestartTimer();
      sseAc?.abort();
      wakeDrainWaiter?.();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    process.on('SIGINT', onAbort);
    process.on('SIGTERM', onAbort);
    let streamCursor = store.getCursor(options.appId);
    try {
      while (!shutdownRequested) {
        sseAc = new AbortController();
        if (drainRequested) sseAc.abort();
        else {
          logger.info('shipboxd starting SSE stream', {
            baseUrl: options.baseUrl, appId: options.appId ?? null, cursor: streamCursor,
            dryRun: Boolean(options.dryRun), noRex: Boolean(options.noRex), httpPort: httpSrv?.port ?? 0,
          });
          await sse.connectStream({
            getCursor: () => (options.dryRun ? streamCursor : store.getCursor(options.appId)),
            appId: options.appId, signal: sseAc.signal,
            onStateChange: connected => { sseConnected = connected; },
            onEvent: async ev => {
              eventsSeen += 1; lastEventAt = new Date().toISOString();
              if (options.dryRun && ev.id > streamCursor) streamCursor = ev.id;
              await bus.enqueue(ev);
            },
          });
        }
        sseConnected = false;
        await bus.drain();
        if (shutdownRequested) break;
        if (!drainRequested) break;
        if (preserveDetachedOnRestart && workerManager.getInProcessActiveWorkOrderIds().length === 0) {
          logger.info('Exiting immediately for hot restart (detached ACP workers preserved)', {
            preservedWorkers: workerManager.getLiveSidecarWorkOrderIds(),
          });
          break;
        }
        if (workerManager.getActiveWorkOrderIds().length > 0) {
          await Promise.race([
            workerManager.drain(),
            new Promise<void>(resolve => { wakeDrainWaiter = resolve; }),
          ]);
          wakeDrainWaiter = null;
        }
        if (shutdownRequested) break;
        if (drainRequested && workerManager.getActiveWorkOrderIds().length === 0) {
          logger.info('All active ACP workers drained; exiting cleanly for restart');
          break;
        }
      }
      return { eventsSeen, cursor: store.getCursor(options.appId) };
    } finally {
      clearRestartTimer(); wakeDrainWaiter = null; sseAc = null;
      process.off('SIGINT', onAbort); process.off('SIGTERM', onAbort); options.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    reconciler.stop(); httpSrv?.close(); await workerManager.dispose(); await triagePool.close(); store.close();
  }
}

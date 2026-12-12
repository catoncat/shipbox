import type {
  FeedbackKind, FeedbackStatus, GlobalShipboxConfig, RequirementPriority, RequirementsDigestResponse,
} from '@shipbox/core';
import { resolveHomeDir } from './env';
import type { AcpContentBlock, AcpTriageSessionPool } from './acp-client';
import { runCliAgentPrompt, type CliRunnerSpawnFn } from './agent-runner';
import { AgentResponseFailureError, detectAcpSoftFailure, QuotaExhaustedError, resolveExecution } from './execution';
import { fetchThreadImageBlocks } from './feedback-media';
import { loadDaemonHooks, type ShipboxDaemonHooks } from './hooks';
import { discoverLiveRexTargets, type LiveRexTarget } from './plugin-rex';
import { resolveConfiguredRouteSkills, resolvePolicyForApp, selectWorkerModel } from './policy';
import { resolveRepoRootForApp } from './repo';
import { enqueueCloudSync, isMergeableWorkOrder } from './work-order-state';
import { buildWorkOrderContext } from './work-order-context';
import { runRequirementDigest } from './requirement-digest';
import { emitSelfHealIncident } from './self-heal';
import { buildSkillInjectionPrompt, discoverInstalledSkills, resolveSkillsForRoute, type InstalledSkill } from './skills';
import {
  buildTriageSystemPrompt, buildTriageUserPrompt, cleanOneLine, formatFeedbackDiagnosticsLines, looksLikeVisibilityOrScopeBug,
  MalformedAcpTriageVerdictError, normalizeVerdictObj, parseAcpTriageVerdictStrict,
  validateAcpTriageVerdictResponse,
  type FeedbackDetail,
} from './triage-prompt';
import type {
  AcpTriageVerdict, DaemonEvent, DaemonLocalConfig, DaemonLogger,
  DaemonPlugin, DaemonPluginContext, DaemonStoreApi,
  PolicyTriageContext, SelfHealIncidentHandler, TriageDecision, TriageRoute,
  WorkOrderRecord, WorkOrderStatus, WorkOrderTrack,
} from './types';

export {
  buildTriageSystemPrompt, buildTriageUserPrompt, formatFeedbackDiagnosticsLines, parseAcpTriageVerdict,
  type FeedbackDetail,
} from './triage-prompt';

export interface InboxReplyInput {
  readonly body: string; readonly role?: 'agent' | 'system'; readonly author?: string;
  readonly status?: FeedbackStatus; readonly quickReplies?: readonly string[];
}
export interface InboxStatusUpdateInput {
  readonly status?: FeedbackStatus;
  readonly resolutionNote?: string | null;
  readonly progressNote?: string | null;
  readonly kind?: FeedbackKind;
  readonly topic?: string | null;
  readonly priority?: RequirementPriority | null;
  readonly aiSummary?: string | null;
  readonly relatedIds?: readonly string[] | null;
  readonly digestUpdatedAt?: string | null;
}
export interface InboxAdminClient {
  getFeedback(id: string): Promise<FeedbackDetail | null>;
  downloadAssetBytes(assetId: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
  downloadScreenshotBytes(threadId: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
  replyFeedback(id: string, input: InboxReplyInput): Promise<boolean>;
  updateFeedbackStatus(id: string, input: InboxStatusUpdateInput): Promise<boolean>;
  getRequirementsDigest?(opts?: {
    readonly appId?: string; readonly limit?: number; readonly historyLimit?: number;
  }): Promise<RequirementsDigestResponse | null>;
}
export interface AcpTriagePluginOptions {
  readonly loadGlobalConfig: () => GlobalShipboxConfig; readonly loadDaemonConfig: () => DaemonLocalConfig;
  readonly triagePool?: AcpTriageSessionPool | null; readonly cliSpawnImpl?: CliRunnerSpawnFn; readonly inbox?: InboxAdminClient | null;
  readonly homeDir?: string; readonly workspaceSearchDirs?: readonly string[]; readonly dryRun?: boolean;
  readonly policyModuleLoader?: (modulePath: string | undefined, baseDir?: string) => Promise<ShipboxDaemonHooks | null>;
  readonly skillsCatalog?: readonly InstalledSkill[];
  readonly discoverLiveTargets?: typeof discoverLiveRexTargets;
  readonly onIncident?: SelfHealIncidentHandler;
}
export interface RunSingleFeedbackTriageOptions extends AcpTriagePluginOptions {
  readonly event: DaemonEvent; readonly store: DaemonStoreApi; readonly logger: DaemonLogger;
  readonly forceWorkOrderId?: string; readonly allowAutoDispatch?: boolean;
}
export interface RunSingleFeedbackTriageResult {
  readonly decision: TriageDecision; readonly workOrder: WorkOrderRecord;
  readonly verdict: AcpTriageVerdict; readonly costCny: number | null;
}

const PROTECTED_REPLY_STATUSES = new Set<WorkOrderStatus>(['ready_review', 'in_progress', 'verifying', 'queued']);
const ACTIVE_WORKER_STATUSES = new Set<WorkOrderStatus>(['in_progress', 'verifying']);

const sumCostCny = (prev: number | null | undefined, delta: number | null): number | null =>
  delta !== null ? Math.round(((prev ?? 0) + delta) * 10_000) / 10_000 : (prev ?? null);

function mergeTriageSummary(existing: WorkOrderRecord | null, newReason: string, isReply: boolean): string {
  const prev = existing?.triageSummary?.trim() ?? '';
  if (!prev) return newReason;
  const hasClusterNotes = (existing?.threadIds.length ?? 0) > 1 || prev.includes('[已聚合 ');
  if (isReply || hasClusterNotes) {
    if (!newReason.trim() || prev.includes(newReason.trim())) return prev;
    return `${prev}\n${newReason.trim()}`;
  }
  return newReason;
}

export function createInboxAdminClient(baseUrl: string, adminToken: string, fetchImpl: typeof fetch = fetch): InboxAdminClient {
  const [root, token] = [baseUrl.trim().replace(/\/+$/, ''), adminToken.trim()];
  const authed = (endpoint: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (init.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    return fetchImpl(`${root}${endpoint}`, { ...init, headers });
  };
  const fetchBytes = async (endpoint: string): Promise<{ bytes: Uint8Array; mime: string } | null> => {
    const res = await authed(endpoint);
    if (!res.ok) return null;
    return { bytes: new Uint8Array(await res.arrayBuffer()), mime: (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() || 'image/png' };
  };
  return {
    getFeedback: async id => { const res = await authed(`/v1/admin/feedback/${encodeURIComponent(id)}`); return res.ok ? (((await res.json()) as { feedback?: FeedbackDetail }).feedback ?? null) : null; },
    downloadAssetBytes: assetId => fetchBytes(`/v1/admin/assets/${encodeURIComponent(assetId)}`),
    downloadScreenshotBytes: threadId => fetchBytes(`/v1/admin/feedback/${encodeURIComponent(threadId)}/screenshot`),
    replyFeedback: async (id, input) => (await authed(`/v1/admin/feedback/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ role: input.role ?? 'agent', author: input.author ?? 'shipboxd', body: input.body, ...(input.status ? { status: input.status } : {}), ...(input.quickReplies?.length ? { quickReplies: [...input.quickReplies] } : {}) }),
    })).ok,
    updateFeedbackStatus: async (id, input) => (await authed(`/v1/admin/feedback/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) })).ok,
    getRequirementsDigest: async (opts = {}) => {
      try {
        const params = new URLSearchParams();
        if (opts.appId?.trim()) params.set('appId', opts.appId.trim());
        if (opts.limit !== undefined) params.set('limit', String(opts.limit));
        if (opts.historyLimit !== undefined) params.set('historyLimit', String(opts.historyLimit));
        const qs = params.toString();
        const res = await authed(`/v1/admin/requirements/digest${qs ? `?${qs}` : ''}`);
        if (!res.ok) return null;
        const data = (await res.json()) as Partial<RequirementsDigestResponse>;
        return {
          appId: typeof data.appId === 'string' ? data.appId : null,
          generatedAt: typeof data.generatedAt === 'string' ? data.generatedAt : new Date().toISOString(),
          requirements: Array.isArray(data.requirements) ? data.requirements : [],
          inFlight: Array.isArray(data.inFlight) ? data.inFlight : [],
          recentHistory: Array.isArray(data.recentHistory) ? data.recentHistory : [],
        };
      } catch {
        return null;
      }
    },
  };
}

async function tryCatch<T>(fn: () => Promise<T>, onError: (msg: string) => void): Promise<T | undefined> {
  try { return await fn(); } catch (err) { onError(err instanceof Error ? err.message : String(err)); return undefined; }
}

function manualTriage(wo: WorkOrderRecord, event: DaemonEvent, repoRoot: string | null, costCny: number | null = null): RunSingleFeedbackTriageResult {
  const forward = event.eventType === 'feedback.replied' && event.payload.role === 'reporter';
  const verdict: AcpTriageVerdict = { route: 'needs_human', title: wo.title, track: wo.track, reason: '工单已由人工接管' };
  return {
    workOrder: wo, verdict, costCny,
    decision: {
      ...verdict, action: forward ? 'dispatch' : 'ignore', workOrderId: wo.id, status: wo.status, repoRoot,
    },
  };
}

export async function runSingleFeedbackTriage(opts: RunSingleFeedbackTriageOptions): Promise<RunSingleFeedbackTriageResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const dryRun = Boolean(opts.dryRun);
  const [globalConfig, daemonConfig] = [opts.loadGlobalConfig(), opts.loadDaemonConfig()];
  const policy = resolvePolicyForApp(daemonConfig, opts.event.appId);
  const repoRoot = resolveRepoRootForApp(opts.event.appId, { globalConfig, daemonConfig, store: opts.store, homeDir, workspaceSearchDirs: opts.workspaceSearchDirs });
  const catalog = opts.skillsCatalog ?? discoverInstalledSkills(homeDir);
  const existing = (opts.forceWorkOrderId ? opts.store.getWorkOrder(opts.forceWorkOrderId) : null)
    ?? opts.store.findOpenWorkOrderForThread(opts.event.appId, opts.event.threadId);
  if (existing?.manualControl) return manualTriage(existing, opts.event, repoRoot);
  const openWorkOrders = opts.store.listOpenWorkOrders(opts.event.appId).filter(isMergeableWorkOrder);
  const candidateOpenWorkOrders = existing ? openWorkOrders.filter(w => w.id !== existing.id) : openWorkOrders;
  const hooksPath = policy.hooksModule ?? policy.policyModule;
  const hooks = hooksPath
    ? (await tryCatch(() => (opts.policyModuleLoader ?? loadDaemonHooks)(hooksPath, repoRoot ?? undefined), error => opts.logger.error('Failed to load hooksModule; continuing with defaults', { appId: opts.event.appId, error }))) ?? null
    : null;
  const feedback = opts.inbox
    ? (await tryCatch(() => opts.inbox!.getFeedback(opts.event.threadId), error => opts.logger.warn('Failed to fetch feedback detail for triage', { threadId: opts.event.threadId, error }))) ?? null
    : null;
  const fallbackTitle = cleanOneLine(existing?.title || feedback?.title || opts.event.payload.title || opts.event.payload.bodyPreview, 140) || `Feedback ${opts.event.threadId}`;
  const payloadKind = opts.event.payload.kind === 'requirement' || opts.event.payload.kind === 'feedback'
    ? opts.event.payload.kind
    : null;
  const resolvedKind: FeedbackKind = feedback?.kind === 'requirement' || feedback?.kind === 'feedback'
    ? feedback.kind
    : (payloadKind ?? (existing?.kind === 'requirement' ? 'requirement' : 'feedback'));
  if (resolvedKind === 'requirement' && feedback?.status !== 'resolved' && feedback?.status !== 'wontfix') {
    const workOrderId = existing?.id ?? opts.forceWorkOrderId ?? `wo_${opts.event.threadId}`;
    const reqTitle = cleanOneLine(feedback?.title || existing?.title || opts.event.payload.title || opts.event.payload.bodyPreview, 140) || fallbackTitle;
    const reqStatus: WorkOrderStatus = existing?.status === 'in_progress' ? 'in_progress' : 'collected';
    const reqReason = '已收录至需求池（免自动派单）';
    const now = new Date().toISOString();
    const verdict: AcpTriageVerdict = { route: 'ignore', track: 'C', title: reqTitle, reason: reqReason };
    let costCny: number | null = null;
    let workOrder: WorkOrderRecord;
    if (!dryRun) {
      workOrder = opts.store.upsertWorkOrder({
        id: workOrderId, appId: opts.event.appId, title: reqTitle, kind: 'requirement',
        status: reqStatus, track: 'C',
        primaryThreadId: existing?.primaryThreadId ?? opts.event.threadId,
        threadIds: [opts.event.threadId],
        triageRoute: null, triageReason: reqReason, workerError: null,
      });
      if (opts.triagePool && policy.triage.engine !== 'heuristic') {
        const digestRes = await runRequirementDigest({
          workOrder, threadId: opts.event.threadId, feedback,
          store: opts.store, inbox: opts.inbox ?? null, triagePool: opts.triagePool,
          model: policy.triage.model, cwd: repoRoot ?? homeDir,
          maxSessionTurns: policy.triage.maxSessionTurns,
          includeScreenshot: policy.triage.includeScreenshot,
          logger: opts.logger,
        });
        if (digestRes.ok) {
          workOrder = digestRes.workOrder;
          costCny = digestRes.costCny;
        }
      }
    } else {
      workOrder = {
        id: workOrderId, appId: opts.event.appId, title: reqTitle, kind: 'requirement',
        status: reqStatus, track: 'C',
        worktreePath: existing?.worktreePath ?? null, sessionRef: existing?.sessionRef ?? null,
        primaryThreadId: existing?.primaryThreadId ?? opts.event.threadId,
        threadIds: [...new Set([...(existing?.threadIds ?? []), opts.event.threadId])],
        triageRoute: null, triageReason: reqReason, triageModel: existing?.triageModel ?? null,
        triageCostCny: existing?.triageCostCny ?? null, triageSummary: existing?.triageSummary ?? null,
        acpSessionId: existing?.acpSessionId ?? null, accountSlot: existing?.accountSlot ?? null,
        workerModel: existing?.workerModel ?? null, workerCostCny: existing?.workerCostCny ?? null,
        injectedSkills: existing?.injectedSkills ?? [], workerSummary: existing?.workerSummary ?? null,
        workerError: null, createdAt: existing?.createdAt ?? now, updatedAt: now,
      };
    }
    return {
      decision: {
        action: 'ignore', workOrderId: workOrder.id, title: workOrder.title,
        track: workOrder.track, status: workOrder.status, repoRoot, reason: reqReason,
      },
      workOrder, verdict, costCny,
    };
  }
  const hookCtx: PolicyTriageContext = { event: opts.event, policy, openWorkOrders: candidateOpenWorkOrders, repoRoot };
  const beforeRes = hooks?.beforeTriage
    ? await tryCatch(async () => hooks!.beforeTriage!(hookCtx), error => opts.logger.warn('policyModule.beforeTriage failed', { appId: opts.event.appId, error }))
    : undefined;

  const model = beforeRes?.model?.trim() || policy.triage.model;
  const allowAutoDispatch = opts.allowAutoDispatch ?? true;
  const pairCandidates = !existing && !opts.forceWorkOrderId && opts.event.eventType === 'feedback.created'
    && allowAutoDispatch && repoRoot && policy.mode === 'acp-triage' && policy.triage.enabled && policy.triage.autonomousDefault
    && opts.store.tryLinkThreadToWorkOrder ? new Map<string, WorkOrderRecord>() : undefined;
  let verdict: AcpTriageVerdict;
  let costCny: number | null = null;
  let triageModel: string | null = null;
  let triageAcpSessionId: string | null = null;
  let triageAccountSlot: number | null = null;
  let triageFailureError: string | null = null;
  let triageFailureDiagnostic: string | null = null;
  let triageEngineAttempted = false;
  let failedTriageCostCny: number | null = null;
  let liveRexTargets: readonly LiveRexTarget[] | null = null;
  const loadLiveTargets = async (): Promise<readonly LiveRexTarget[]> => {
    if (liveRexTargets !== null) return liveRexTargets;
    const discover = opts.discoverLiveTargets ?? discoverLiveRexTargets;
    liveRexTargets = (await tryCatch(
      () => discover({ homeDir, appId: opts.event.appId, repoRoot }),
      error => opts.logger.warn('Failed to discover live Rex targets', { appId: opts.event.appId, error }),
    )) ?? [];
    return liveRexTargets;
  };

  const useCliRunner = policy.triage.engine === 'runner' && policy.dispatch.runner !== 'agy-acp';
  if (beforeRes?.verdict) {
    verdict = normalizeVerdictObj(beforeRes.verdict as unknown as Record<string, unknown>, fallbackTitle);
  } else if (beforeRes?.skipTriage) {
    verdict = { route: 'needs_human', track: 'B', title: fallbackTitle, reason: 'Skipped ACP triage by policy hook' };
  } else if (policy.triage.engine === 'heuristic' || (!useCliRunner && !opts.triagePool)) {
    verdict = {
      route: 'needs_human', track: 'B', title: fallbackTitle,
      reason: policy.triage.engine === 'heuristic' ? 'Heuristic engine active; routed to human review' : 'ACP triage pool unavailable; routed to human review',
    };
  } else {
    const discoveredTargets = policy.triage.autoAppendRex ? await loadLiveTargets() : [];
    const media = policy.triage.includeScreenshot && opts.inbox && feedback
      ? await fetchThreadImageBlocks(opts.inbox, opts.event.threadId, feedback, opts.logger)
      : null;
    const userPromptText = buildTriageUserPrompt({
      event: opts.event, feedback, existingWorkOrder: existing,
      workOrderContext: buildWorkOrderContext({
        store: opts.store, appId: opts.event.appId, threadId: opts.event.threadId, workOrderId: existing?.id,
        query: [feedback?.title ?? fallbackTitle, feedback?.route ?? opts.event.payload.route,
          formatFeedbackDiagnosticsLines(feedback).join(' '), feedback?.message ?? opts.event.payload.bodyPreview]
          .map(value => cleanOneLine(value, 900)).join(' '),
        openWorkOrders: candidateOpenWorkOrders, pairCandidates,
      }),
      availableSkillIds: catalog.map(s => s.id),
      liveRexTargets: discoveredTargets, repoRoot,
      ...(media?.manifestLines.length ? { imageManifestLines: media.manifestLines } : {}),
    });
    const blocks: AcpContentBlock[] = [{ type: 'text', text: userPromptText }];
    if (media?.imageBlocks.length) {
      blocks.push(...media.imageBlocks);
    }
    const triageSkills = policy.triage.injectSkills.length > 0
      ? buildSkillInjectionPrompt(resolveSkillsForRoute({ route: 'needs_human', policySkills: policy.triage.injectSkills, catalog })) : '';
    const promptAppend = [policy.triage.promptAppend, beforeRes?.promptAppend, triageSkills].filter(s => s && s.trim()).join('\n\n');
    const systemPrompt = buildTriageSystemPrompt(promptAppend, policy.triage.autonomousDefault, Boolean(policy.dispatch.economyWorkerModel));
    triageEngineAttempted = true;
    try {
      let responseText = '';
      let responseCostCny: number | null = null;
      let usedModel = model;
      let parsedVerdict: AcpTriageVerdict | null = null;
      let lastFailure: unknown = null;
      const maxAttempts = Math.max(1, policy.triage.maxAttempts);
      const slotFailureCounts = new Map<number, number>();
      const excludedSlots = new Set<number>();
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          if (useCliRunner) {
            const resolved = await resolveExecution({
              purpose: 'triage',
              model,
              appId: opts.event.appId,
              homeDir,
              ...(excludedSlots.size > 0 ? { excludeSlots: excludedSlots } : {}),
            }, hooks?.resolveExecution);
            if (resolved.exhausted || resolved.source === 'exhausted') {
              throw new Error(resolved.exhaustedReason || `Quota exhausted for model ${model || '(default)'}`);
            }
            usedModel = resolved.model;
            const cliRes = await runCliAgentPrompt({
              runner: policy.dispatch.runner,
              runnerCommand: policy.dispatch.runnerCommand,
              cwd: repoRoot ?? homeDir,
              prompt: userPromptText,
              systemPrompt,
              images: media?.imageBlocks.map(b => ({ mimeType: b.mimeType, data: b.data })),
              model: usedModel || null,
              bin: resolved.bin,
              env: resolved.env,
              timeoutMs: 120_000,
              allowWrite: false,
              logger: opts.logger,
              spawnImpl: opts.cliSpawnImpl,
            });
            responseText = cliRes.text;
            responseCostCny = cliRes.costUsd !== null ? Math.round(cliRes.costUsd * globalConfig.usdToCny * 10000) / 10000 : null;
            triageAcpSessionId = cliRes.sessionId;
            triageAccountSlot = resolved.slot;
            const softFailure = detectAcpSoftFailure(responseText);
            if (softFailure) {
              throw new AgentResponseFailureError('soft_failure', softFailure, {
                responseText, model: usedModel, accountSlot: resolved.slot, sessionId: cliRes.sessionId, costCny: responseCostCny,
              });
            }
            const malformed = validateAcpTriageVerdictResponse(responseText);
            if (malformed) {
              throw new AgentResponseFailureError('malformed_response', malformed, {
                responseText, model: usedModel, accountSlot: resolved.slot, sessionId: cliRes.sessionId, costCny: responseCostCny,
              });
            }
          } else {
            const res = await opts.triagePool!.prompt({
              appId: opts.event.appId, cwd: repoRoot ?? homeDir, model,
              systemPromptAppend: systemPrompt, maxSessionTurns: policy.triage.maxSessionTurns, blocks,
              validateResponse: acpRes => validateAcpTriageVerdictResponse(acpRes.text),
              excludeSlots: excludedSlots,
            });
            responseText = res.text;
            responseCostCny = res.costCny;
            usedModel = res.effectiveModel || usedModel;
            triageAcpSessionId = res.sessionId;
            triageAccountSlot = res.accountSlot;
          }
          parsedVerdict = parseAcpTriageVerdictStrict(responseText, fallbackTitle);
          break;
        } catch (err) {
          if (err instanceof QuotaExhaustedError && excludedSlots.size > 0 && lastFailure instanceof AgentResponseFailureError) {
            throw lastFailure;
          }
          lastFailure = err;
          if (err instanceof AgentResponseFailureError) {
            if (err.costCny !== null) failedTriageCostCny = (failedTriageCostCny ?? 0) + err.costCny;
            if (err.accountSlot !== null) {
              triageAccountSlot ??= err.accountSlot;
              triageAcpSessionId ??= err.sessionId;
            }
          }
          const retriable = err instanceof AgentResponseFailureError || err instanceof MalformedAcpTriageVerdictError;
          if (!retriable || attempt >= maxAttempts) throw err;
          if (err instanceof AgentResponseFailureError && err.accountSlot !== null) {
            const count = (slotFailureCounts.get(err.accountSlot) ?? 0) + 1;
            slotFailureCounts.set(err.accountSlot, count);
            if (err.kind === 'soft_failure' || count >= 2) excludedSlots.add(err.accountSlot);
          }
          opts.logger.warn('ACP triage response unusable; retrying with a fresh execution session', {
            appId: opts.event.appId,
            threadId: opts.event.threadId,
            attempt,
            maxAttempts,
            error: err instanceof Error ? err.message : String(err),
            ...(err instanceof AgentResponseFailureError ? {
              kind: err.kind,
              model: err.model,
              accountSlot: err.accountSlot,
              acpSessionId: err.sessionId,
              stopReason: err.stopReason,
              responsePreview: err.responsePreview,
            } : {}),
          });
        }
      }
      if (!parsedVerdict) throw lastFailure instanceof Error ? lastFailure : new Error('ACP triage failed before producing a response');
      verdict = parsedVerdict;
      costCny = responseCostCny;
      triageModel = usedModel || policy.dispatch.runner;
      if (
        verdict.route === 'reply_user'
        && verdict.replyDraft?.status === 'resolved'
        && looksLikeVisibilityOrScopeBug(feedback, opts.event.payload)
      ) {
        opts.logger.info('Blocked Track C resolved closure on visibility/scope feedback; escalating for code/permission inspection', {
          appId: opts.event.appId, threadId: opts.event.threadId, originalReason: verdict.reason,
        });
        verdict = {
          ...verdict,
          route: repoRoot ? 'auto_acp' : 'needs_human',
          track: repoRoot ? 'A' : 'B',
          replyDraft: null,
          reason: cleanOneLine(
            `${verdict.reason}（涉及数据缺失或权限/可见范围，禁止按 Track C 纯使用指导直接结单，转交核查代码与权限）`,
            400,
          ),
          acceptance: verdict.acceptance || '对照提交人角色、分组权限与查询过滤逻辑核查数据可见范围并修复偏差',
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      triageFailureError = msg;
      triageFailureDiagnostic = err instanceof AgentResponseFailureError
        ? [
          msg,
          `kind=${err.kind}`,
          ...(err.model ? [`model=${err.model}`] : []),
          ...(err.accountSlot !== null ? [`accountSlot=${err.accountSlot}`] : []),
          ...(err.sessionId ? [`session=${err.sessionId}`] : []),
          ...(err.stopReason ? [`stopReason=${err.stopReason}`] : []),
          ...(err.responsePreview ? [`responsePreview=${err.responsePreview}`] : []),
        ].join('; ')
        : msg;
      opts.logger.error('ACP triage failed; falling back to needs_human', {
        appId: opts.event.appId,
        threadId: opts.event.threadId,
        error: msg,
        ...(err instanceof AgentResponseFailureError ? {
          kind: err.kind,
          model: err.model,
          accountSlot: err.accountSlot,
          acpSessionId: err.sessionId,
          stopReason: err.stopReason,
          responsePreview: err.responsePreview,
        } : {}),
      });
      verdict = { route: 'needs_human', track: 'B', title: fallbackTitle, reason: `ACP triage unavailable: ${msg.slice(0, 220)}` };
    }
  }

  const after = hooks?.afterTriage
    ? await tryCatch(async () => hooks!.afterTriage!({ ...hookCtx, verdict }), error => opts.logger.warn('policyModule.afterTriage failed', { appId: opts.event.appId, error }))
    : undefined;
  if (after) verdict = normalizeVerdictObj(after as unknown as Record<string, unknown>, fallbackTitle);

  const rawMergeTarget = verdict.route === 'merge' && verdict.mergeIntoWorkOrderId ? opts.store.getWorkOrder(verdict.mergeIntoWorkOrderId) : null;
  const duplicate = rawMergeTarget
    && rawMergeTarget.appId === opts.event.appId
    && rawMergeTarget.id !== existing?.id
    && isMergeableWorkOrder(rawMergeTarget)
    ? rawMergeTarget : null;
  let effectiveRoute: TriageRoute = verdict.route === 'merge' && !duplicate ? 'needs_human' : verdict.route;
  let effectiveTrack: WorkOrderTrack = verdict.route === 'merge' && effectiveRoute === 'needs_human' ? 'B' : verdict.track;
  let matchedRexTarget: LiveRexTarget | null = null;
  let owningRexBlockAlive = false;
  if (effectiveRoute === 'append_rex') {
    const targets = await loadLiveTargets();
    matchedRexTarget = verdict.targetRexBlockId ? (targets.find(t => t.blockId === verdict.targetRexBlockId) ?? null) : null;
    owningRexBlockAlive = Boolean(existing?.sessionRef?.startsWith('block:') && targets.some(t => t.blockId === existing.sessionRef));
    if (!matchedRexTarget) {
      effectiveRoute = 'auto_acp';
      effectiveTrack = verdict.track === 'C' ? 'A' : verdict.track;
    }
  }

  const configuredRouteSkills = resolveConfiguredRouteSkills(daemonConfig, opts.event.appId, effectiveRoute);
  let resolvedSkills = resolveSkillsForRoute({
    route: effectiveRoute, track: effectiveTrack,
    ...(configuredRouteSkills !== undefined ? { policySkills: configuredRouteSkills } : {}),
    extraRecommended: verdict.recommendedSkills, catalog,
  });
  const customSkills = hooks?.selectSkills
    ? await tryCatch(async () => hooks!.selectSkills!({
      event: opts.event, route: effectiveRoute, track: effectiveTrack, verdict, policy,
      defaultSkills: resolvedSkills.map(s => s.id), availableSkillIds: catalog.map(s => s.id),
    }), error => opts.logger.warn('policyModule.selectSkills failed', { appId: opts.event.appId, error }))
    : undefined;
  if (Array.isArray(customSkills)) resolvedSkills = resolveSkillsForRoute({ route: effectiveRoute, track: effectiveTrack, policySkills: customSkills, catalog });
  const injectedSkills = resolvedSkills.map(s => s.id);

  costCny = sumCostCny(failedTriageCostCny, costCny);
  const workOrderId = existing?.id ?? opts.forceWorkOrderId ?? `wo_${opts.event.threadId}`;
  // A takeover can finish while the model, a hook or an inbox reply is pending.
  const checkTakeover = () => {
    const current = opts.store.getWorkOrder(workOrderId);
    if (!current?.manualControl) return null;
    const saved = !dryRun && costCny !== null ? opts.store.upsertWorkOrder({
      id: current.id, appId: current.appId, title: current.title, track: current.track, status: current.status,
      triageCostCny: sumCostCny(current.triageCostCny, costCny),
    }) : current;
    return manualTriage(saved, opts.event, repoRoot, costCny);
  };
  const takeover = checkTakeover();
  if (takeover) return takeover;
  const autoRunAllowedByPolicy = effectiveTrack === 'A' ? policy.triage.autoRunBugfix : policy.triage.autonomousDefault;
  const canAutoRun = allowAutoDispatch && effectiveRoute === 'auto_acp' && autoRunAllowedByPolicy && Boolean(repoRoot);
  const proposed = canAutoRun && verdict.route === 'auto_acp' && verdict.acceptance && verdict.mergeIntoWorkOrderId
    ? pairCandidates?.get(verdict.mergeIntoWorkOrderId) : null;
  const pair = proposed && proposed.track === effectiveTrack && effectiveTrack !== 'C'
    && (proposed.workerTier ?? 'standard') === (verdict.workerTier ?? 'standard')
    && injectedSkills.every(skill => proposed.injectedSkills.includes(skill)) ? proposed : null;
  const mergeTarget = duplicate ?? pair;
  if (mergeTarget) {
    const clusterNote = `[已聚合 ${opts.event.threadId}] ${verdict.title}: ${verdict.reason}${pair ? `\n验收：${verdict.acceptance}` : ''}`;
    let updated: WorkOrderRecord | null;
    if (dryRun) {
      const mergedSummary = mergeTarget.triageSummary ? `${mergeTarget.triageSummary}\n${clusterNote}` : clusterNote;
      const nextCost = sumCostCny(mergeTarget.triageCostCny, costCny);
      updated = { ...mergeTarget, threadIds: [...new Set([...mergeTarget.threadIds, opts.event.threadId])], triageSummary: mergedSummary, triageCostCny: nextCost };
    } else if (opts.store.tryLinkThreadToWorkOrder) {
      updated = opts.store.tryLinkThreadToWorkOrder(mergeTarget.id, opts.event.threadId, {
        ...(pair ? { queuedPairVersion: pair.updatedAt } : {}),
        appendTriageSummary: clusterNote,
        triageCostDeltaCny: costCny,
      });
    } else {
      const freshTarget = opts.store.getWorkOrder(mergeTarget.id);
      if (freshTarget && isMergeableWorkOrder(freshTarget)) {
        const mergedSummary = freshTarget.triageSummary ? `${freshTarget.triageSummary}\n${clusterNote}` : clusterNote;
        const nextCost = sumCostCny(freshTarget.triageCostCny, costCny);
        opts.store.linkThreadToWorkOrder(freshTarget.id, opts.event.threadId);
        updated = opts.store.upsertWorkOrder({
          id: freshTarget.id, appId: freshTarget.appId, title: freshTarget.title,
          status: freshTarget.status, track: freshTarget.track, triageSummary: mergedSummary,
          ...(nextCost !== null ? { triageCostCny: nextCost } : {}),
        });
      } else {
        updated = null;
      }
    }
    if (updated) {
      if (!dryRun && pair) {
        opts.store.recordWorkOrderEvent?.({
          workOrderId: updated.id, kind: 'triage_completed', fromStatus: 'queued', toStatus: 'queued',
          model: triageModel, accountSlot: triageAccountSlot, acpSessionId: triageAcpSessionId, costCny,
          summary: `Paired before dispatch: ${opts.event.threadId}`, error: null,
        });
      }
      if (!dryRun && updated.status === 'in_progress' && (opts.inbox || opts.store.enqueueOutbox)) {
        await enqueueCloudSync({
          store: opts.store, inbox: opts.inbox ?? null, workOrderId: updated.id,
          threadIds: [opts.event.threadId], action: 'update_status',
          payload: { status: 'in_progress', progressNote: '已关联至进行中的修复工单，正在处理中…' },
          flushNow: Boolean(opts.inbox), logger: opts.logger,
        });
      }
      return {
        decision: { action: 'link_existing', workOrderId: updated.id, title: updated.title, track: updated.track, status: updated.status, repoRoot, reason: verdict.reason, route: 'merge', verdict, injectedSkills },
        workOrder: updated, verdict, costCny,
      };
    }
    opts.logger.info('Merge target changed; keeping feedback separate', {
      appId: opts.event.appId, threadId: opts.event.threadId, targetWorkOrderId: mergeTarget.id,
    });
    if (duplicate) {
      effectiveRoute = 'needs_human';
      effectiveTrack = 'B';
    }
  }

  const isReplyEvent = opts.event.eventType === 'feedback.replied';
  const accumulatedCostCny = sumCostCny(existing?.triageCostCny, costCny);

  // Hard invariant: courtesy/no-op reply on ready_review/in_progress/verifying/queued MUST NOT drop, clobber title/summary, or strand worktree
  if (isReplyEvent && existing && effectiveRoute === 'ignore' && PROTECTED_REPLY_STATUSES.has(existing.status)) {
    opts.logger.info('Preserving protected WorkOrder on ignored reply', {
      workOrderId: existing.id, status: existing.status, threadId: opts.event.threadId, reason: verdict.reason,
    });
    const preserved = dryRun
      ? { ...existing, triageCostCny: accumulatedCostCny }
      : opts.store.upsertWorkOrder({
        id: existing.id, appId: existing.appId, title: existing.title, status: existing.status, track: existing.track,
        ...(triageModel ? { triageModel } : {}),
        ...(accumulatedCostCny !== null ? { triageCostCny: accumulatedCostCny } : {}),
      });
    return {
      decision: {
        action: 'ignore', workOrderId: preserved.id, title: preserved.title, track: preserved.track, status: preserved.status,
        repoRoot, reason: verdict.reason, route: 'ignore', verdict, injectedSkills: preserved.injectedSkills,
      },
      workOrder: preserved, verdict, costCny,
    };
  }

  const canAppendRex = allowAutoDispatch && effectiveRoute === 'append_rex' && policy.triage.autoAppendRex && Boolean(matchedRexTarget);
  const canEscalateRex = allowAutoDispatch && effectiveRoute === 'escalate_rex';

  let replyDelivered = false;
  const canAttemptReply = effectiveRoute === 'reply_user' && policy.triage.autoReplyNeedsInfo && Boolean(verdict.replyDraft?.body);
  if (!dryRun && canAttemptReply && opts.inbox) {
    replyDelivered = await opts.inbox.replyFeedback(opts.event.threadId, {
      body: verdict.replyDraft!.body, status: verdict.replyDraft!.status ?? 'needs_info', quickReplies: verdict.replyDraft!.quickReplies,
    }).catch(err => {
      opts.logger.warn('Auto-reply failed; parking WorkOrder in needs_human instead of needs_info', {
        threadId: opts.event.threadId, error: err instanceof Error ? err.message : String(err),
      });
      return false;
    });
    const duringReply = checkTakeover();
    if (duringReply) return duringReply;
  }

  let nextStatus: WorkOrderStatus;
  if (effectiveRoute === 'ignore') {
    nextStatus = 'dropped';
  } else if (effectiveRoute === 'reply_user') {
    if (dryRun ? canAttemptReply : replyDelivered) {
      const replyStatus = verdict.replyDraft?.status;
      nextStatus = replyStatus === 'resolved' ? 'shipped' : (replyStatus === 'wontfix' ? 'dropped' : 'needs_info');
    } else {
      nextStatus = 'needs_human';
    }
  } else if (canEscalateRex || canAutoRun || canAppendRex) {
    nextStatus = existing && ACTIVE_WORKER_STATUSES.has(existing.status) ? existing.status : 'queued';
  } else {
    nextStatus = 'needs_human';
  }

  const preserveExistingTitle = Boolean(isReplyEvent && existing && effectiveRoute === 'ignore');
  const nextTitle = preserveExistingTitle ? existing!.title : verdict.title;
  const summaryEntry = verdict.acceptance ? `${verdict.reason}\n验收：${verdict.acceptance}` : verdict.reason;
  const nextSummary = preserveExistingTitle && existing?.triageSummary
    ? existing.triageSummary
    : mergeTriageSummary(existing, summaryEntry, isReplyEvent);
  const now = new Date().toISOString();
  const baseFields = {
    id: workOrderId, appId: opts.event.appId, title: nextTitle, kind: 'feedback' as const, status: nextStatus, track: effectiveTrack,
    primaryThreadId: existing?.primaryThreadId ?? opts.event.threadId,
    triageRoute: effectiveRoute, triageReason: verdict.reason, triageModel: triageModel ?? existing?.triageModel ?? null,
    triageCostCny: accumulatedCostCny, triageSummary: nextSummary, injectedSkills, workerError: null,
    workerTier: effectiveRoute === 'auto_acp' ? (verdict.workerTier ?? null) : null,
  };
  let workOrder: WorkOrderRecord;
  if (!dryRun) {
    workOrder = opts.store.upsertWorkOrder({ ...baseFields, threadIds: [opts.event.threadId] });
    if (triageEngineAttempted) {
      opts.store.recordWorkOrderEvent?.({
        workOrderId: workOrder.id,
        kind: triageFailureError ? 'triage_failed' : 'triage_completed',
        fromStatus: existing?.status ?? null,
        toStatus: workOrder.status,
        model: triageModel ?? (model || null),
        accountSlot: triageAccountSlot,
        costCny,
        acpSessionId: triageAcpSessionId,
        summary: triageFailureError
          ? `ACP triage failed after ${policy.triage.maxAttempts} attempt(s)`
          : `ACP triage completed: ${effectiveRoute}`,
        error: triageFailureDiagnostic,
      });
    }
    if (triageFailureError) {
      emitSelfHealIncident(opts.onIncident, {
        kind: 'triage_failed', appId: opts.event.appId, workOrderId: workOrder.id,
        threadId: opts.event.threadId, title: workOrder.title, targetRepoRoot: repoRoot,
        workerModel: model, error: triageFailureError, detail: triageFailureDiagnostic,
      }, opts.logger);
    }
    if (effectiveRoute === 'ignore' && policy.triage.autoCloseNoise && (opts.inbox || opts.store.enqueueOutbox)) {
      await enqueueCloudSync({
        store: opts.store, inbox: opts.inbox ?? null, workOrderId: workOrder.id,
        threadIds: [opts.event.threadId], action: 'update_status',
        payload: { status: 'wontfix', resolutionNote: verdict.reason },
        flushNow: Boolean(opts.inbox), logger: opts.logger,
      });
    }
  } else {
    workOrder = {
      ...baseFields, worktreePath: existing?.worktreePath ?? null, sessionRef: existing?.sessionRef ?? null,
      threadIds: [...new Set([...(existing?.threadIds ?? []), opts.event.threadId])],
      acpSessionId: existing?.acpSessionId ?? null, accountSlot: existing?.accountSlot ?? null,
      workerModel: existing?.workerModel ?? null, workerSummary: existing?.workerSummary ?? null,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
  }
  const hasActiveWorker = Boolean(existing && ACTIVE_WORKER_STATUSES.has(existing.status));
  const owningRexBlockId = hasActiveWorker && existing?.sessionRef?.startsWith('block:') ? existing.sessionRef : null;
  const canForwardRexReply = isReplyEvent && canAppendRex && Boolean(owningRexBlockId)
    && (matchedRexTarget!.blockId === owningRexBlockId || !owningRexBlockAlive);
  const shouldDispatch = (canAutoRun || canAppendRex || canEscalateRex) && (!hasActiveWorker || canForwardRexReply);
  return {
    decision: {
      action: shouldDispatch ? 'dispatch' : 'ignore',
      workOrderId: workOrder.id, title: workOrder.title, track: workOrder.track, status: workOrder.status,
      repoRoot, reason: verdict.reason, route: effectiveRoute, verdict, injectedSkills,
      ...(matchedRexTarget ? { targetRexBlockId: matchedRexTarget.blockId, targetRexSessionId: matchedRexTarget.sessionId } : {}),
      workerModel: selectWorkerModel(policy.dispatch, workOrder),
    },
    workOrder, verdict, costCny,
  };
}

export function createAcpTriagePlugin(options: AcpTriagePluginOptions): DaemonPlugin {
  return {
    name: 'acp-triage',
    async triage(ev: DaemonEvent, ctx: DaemonPluginContext): Promise<TriageDecision | null> {
      const daemonConfig = options.loadDaemonConfig();
      const policy = resolvePolicyForApp(daemonConfig, ev.appId);
      const owner = ctx.store.findOpenWorkOrderForThread(ev.appId, ev.threadId);
      if (owner?.manualControl) {
        const repoRoot = resolveRepoRootForApp(ev.appId, { globalConfig: options.loadGlobalConfig(), daemonConfig, store: ctx.store, homeDir: options.homeDir });
        return manualTriage(owner, ev, repoRoot).decision;
      }
      if (policy.mode === 'direct-rex') return null;
      if (policy.mode === 'notify' || !policy.triage.enabled) {
        const dryRun = ctx.dryRun || Boolean(options.dryRun);
        const homeDir = options.homeDir ?? resolveHomeDir();
        const repoRoot = resolveRepoRootForApp(ev.appId, {
          globalConfig: options.loadGlobalConfig(), daemonConfig, store: ctx.store, homeDir, workspaceSearchDirs: options.workspaceSearchDirs,
        });
        const existing = ctx.store.findOpenWorkOrderForThread(ev.appId, ev.threadId);
        const workOrderId = existing?.id ?? `wo_${ev.threadId}`;
        const title = cleanOneLine(existing?.title || ev.payload.title || ev.payload.bodyPreview, 140) || `Feedback ${ev.threadId}`;
        const isReq = ev.payload.kind === 'requirement' || (ev.payload.kind !== 'feedback' && existing?.kind === 'requirement');
        const status: WorkOrderStatus = isReq
          ? (existing?.status === 'in_progress' ? 'in_progress' : 'collected')
          : (existing && existing.status !== 'needs_info' ? existing.status : 'needs_human');
        const track: WorkOrderTrack = isReq ? 'C' : (existing?.track ?? 'B');
        const triageReason = isReq
          ? '已收录至需求池（免自动派单）'
          : (policy.mode === 'notify' ? 'Notify-only mode (no autonomous dispatch)' : 'Triage disabled; parked for human review');
        if (!dryRun) {
          ctx.store.upsertWorkOrder({
            id: workOrderId, appId: ev.appId, title, kind: isReq ? 'requirement' : 'feedback', status, track,
            primaryThreadId: existing?.primaryThreadId ?? ev.threadId, threadIds: [ev.threadId],
            triageRoute: isReq ? null : 'needs_human', triageReason,
          });
        }
        return { action: 'ignore', workOrderId, title, track, status: isReq ? status : 'needs_human', repoRoot, reason: triageReason, ...(isReq ? {} : { route: 'needs_human' as const }) };
      }
      return (await runSingleFeedbackTriage({ ...options, event: ev, store: ctx.store, logger: ctx.logger, dryRun: ctx.dryRun || options.dryRun })).decision;
    },
  };
}

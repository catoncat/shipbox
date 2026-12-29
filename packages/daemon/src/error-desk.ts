import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AcpRpcClient, type AcpContentBlock } from './acp-client';
import { runCliAgentPrompt, type CliRunnerSpawnFn } from './agent-runner';
import { errMsg, loadDaemonGlobalConfig } from './env';
import { DEFAULT_BOARD_ERROR_WINDOW_DAYS, listErrorFamilies, resolveErrorFamily, type ErrorFamily, type ErrorInbox } from './error-families';
import {
  buildErrorDeskPrompt, computeDeskTriggerSignature, countActionableIncidents, DESK_COOLDOWN_MS,
  ERROR_DESK_INSTRUCTIONS, hydrateAppIncidents, MAX_DESK_FAMILIES, parseErrorDeskOutput, shouldRunErrorDesk,
  sortIncidents, UNCOVERED_DESK_COOLDOWN_MS,
} from './error-desk-prompt';
import type { ErrorDeskStatus, ErrorIncident, ErrorIncidentLane, MutedErrorItem } from './error-desk-types';
import { listErrorPrecedents, type ErrorPrecedentSet } from './error-precedents';
import {
  AgentResponseFailureError, defaultExecution, detectAcpSoftFailure, QuotaExhaustedError, resolveExecution,
  type ExecutionResolverFn,
} from './execution';
import { CHECK_BUDGET_SHARE, DAY } from './intake-check-plan';
import { errorOrders, isCoveredByErrorOrder } from './intake-sources';
import { isModelCompatibleWithRunner, normalizeRunnerModel } from './policy';
import { DAILY_BUDGET_FACTOR } from './recovery-plan';
import type { AgentRunnerKind, DaemonLogger, DaemonStoreApi, DispatchPolicyConfig, ResolvedDaemonPolicy } from './types';
import { languageRule } from './worker-protocol';
import { isTerminalWorkOrderStatus } from './work-order-transitions';

const DESK_TIMEOUT_MS = 120_000;
const DESK_IDLE_TIMEOUT_MS = 60_000;
const FASTEST_MODEL_RE = /(?:^|[-_/.])(?:flash-lite|haiku|mini|nano)(?:$|[-_/.])/i;
const CHEAP_FAST_MODEL_RE = /(?:^|[-_/.])(?:flash-lite|flash|haiku|mini|lite|nano)(?:$|[-_/.])/i;

export interface ErrorDeskOptions {
  readonly store: DaemonStoreApi;
  readonly inbox: ErrorInbox;
  readonly homeDir: string;
  readonly listApps: () => readonly string[];
  readonly resolvePolicy: (appId: string) => ResolvedDaemonPolicy;
  readonly listAvailableModels?: () => readonly string[];
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly agyBin?: string;
  readonly spawnImpl?: CliRunnerSpawnFn;
  readonly paused?: () => boolean;
  readonly cooldownMs?: number;
  readonly logger: DaemonLogger;
}

export interface ErrorBoardView {
  readonly items: ErrorFamily[];
  readonly incidents: ErrorIncident[];
  readonly muted: MutedErrorItem[];
  readonly badgeCount: number;
  readonly partial: boolean;
  readonly deskStatus: ErrorDeskStatus;
}

export function errorDeskEnabled(policy: Pick<ResolvedDaemonPolicy, 'mode' | 'triage'>): boolean {
  return policy.mode === 'acp-triage' && policy.triage.enabled && policy.triage.engine !== 'heuristic';
}

/** Prefers explicit economy model, then a cheap fast model from the runner's available catalog, then triage/default. */
export function selectErrorDeskModel(
  dispatch: Pick<DispatchPolicyConfig, 'runner' | 'economyWorkerModel'>,
  triageModel: string,
  availableModels: readonly string[] = [],
): string {
  const compat = (m: string | null | undefined) => {
    const clean = m?.trim() ?? '';
    return clean && isModelCompatibleWithRunner(dispatch.runner, clean) ? clean : '';
  };
  const economy = compat(dispatch.economyWorkerModel);
  if (economy) return economy;
  const catalog = availableModels.map(compat).filter(Boolean);
  const fast = catalog.find(m => FASTEST_MODEL_RE.test(m))
    ?? catalog.find(m => CHEAP_FAST_MODEL_RE.test(m));
  if (fast) return fast;
  return compat(triageModel) || normalizeRunnerModel(dispatch.runner, triageModel);
}

/** Runs a pure-text, zero-tool, zero-checkout prompt on any configured runner. */
export async function runTextOnlyAgent(input: {
  readonly runner: AgentRunnerKind;
  readonly runnerCommand?: string | null;
  readonly model: string;
  readonly appId: string;
  readonly homeDir: string;
  readonly blocks: readonly AcpContentBlock[];
  readonly systemPrompt: string;
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly agyBin?: string;
  readonly spawnImpl?: CliRunnerSpawnFn;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly logger?: DaemonLogger;
}): Promise<{ readonly text: string; readonly costCny: number | null; readonly model: string }> {
  const { runner, homeDir, blocks, systemPrompt, signal, logger } = input;
  const timeoutMs = input.timeoutMs ?? DESK_TIMEOUT_MS;
  const idleTimeoutMs = input.idleTimeoutMs ?? DESK_IDLE_TIMEOUT_MS;
  const requested = normalizeRunnerModel(runner, input.model);
  const account = runner === 'pi' || runner === 'amp-orb'
    ? defaultExecution(requested)
    : await resolveExecution({ purpose: 'triage', model: requested, appId: input.appId, homeDir }, input.executionResolver ?? undefined);
  if (account.exhausted || account.source === 'exhausted') {
    throw new QuotaExhaustedError(requested, null, account.exhaustedReason);
  }
  const model = account.model || requested;
  const emptyDir = mkdtempSync(path.join(tmpdir(), 'shipbox-errdesk-'));
  chmodSync(emptyDir, 0o500);
  try {
    let reply: { text: string; costCny: number | null; sessionId: string | null; stopReason?: string };
    if (runner === 'agy-acp') {
      const env: Record<string, string | undefined> = { ...account.env, REX_BLOCK: undefined, REX_SERVER: undefined };
      const client = new AcpRpcClient({
        writable: false,
        agyBin: input.agyBin ?? account.bin ?? undefined,
        env,
        homeDir,
        mcpServers: [],
        allowedMcpServers: [],
        logger,
        spawnImpl: input.spawnImpl,
      });
      const abort = () => void client.dispose('Error desk run aborted');
      signal?.addEventListener('abort', abort, { once: true });
      try {
        signal?.throwIfAborted();
        await client.openSession({ cwd: emptyDir, model, systemPromptAppend: systemPrompt });
        reply = await client.prompt(blocks, { timeoutMs, idleTimeoutMs });
      } finally {
        signal?.removeEventListener('abort', abort);
        await client.dispose().catch(() => {});
      }
    } else {
      const pricing = loadDaemonGlobalConfig(false, homeDir);
      reply = await runCliAgentPrompt({
        runner,
        runnerCommand: input.runnerCommand,
        cwd: emptyDir,
        blocks,
        systemPrompt,
        model: model || null,
        thinkingLevel: runner === 'pi' ? 'low' : undefined,
        bin: account.bin,
        env: account.env,
        tools: 'none',
        allowWrite: false,
        usdToCny: pricing.usdToCny,
        pricing,
        homeDir,
        timeoutMs,
        idleTimeoutMs,
        signal,
        logger,
        spawnImpl: input.spawnImpl,
      });
    }
    const soft = detectAcpSoftFailure(reply.text);
    if (soft) throw new AgentResponseFailureError('soft_failure', soft, model, account.slot, reply);
    if (!reply.text.trim()) {
      throw new AgentResponseFailureError('malformed_response', 'empty reply', model, account.slot, reply);
    }
    return { text: reply.text, costCny: reply.costCny, model };
  } finally {
    try { chmodSync(emptyDir, 0o700); rmSync(emptyDir, { recursive: true, force: true }); } catch {}
  }
}

/** True when a family already has a live (non-terminal) work order covering it. */
export function hasActiveErrorOrder(store: DaemonStoreApi, familyId: string): boolean {
  const last = errorOrders(store, familyId).at(-1);
  return Boolean(last && !isTerminalWorkOrderStatus(last.status));
}

export class ErrorDesk {
  private job: { readonly appId: string; readonly done: Promise<void> } | null = null;
  private readonly abort = new AbortController();

  constructor(private readonly opts: ErrorDeskOptions) {}

  isEnabled(appId: string): boolean {
    return errorDeskEnabled(this.opts.resolvePolicy(appId));
  }

  /** True when Error Desk is enabled for this app and either running now or has not yet produced a clean snapshot. */
  isPendingForApp(appId: string): boolean {
    if (!this.isEnabled(appId)) return false;
    if (this.job?.appId === appId) return true;
    const snap = this.opts.store.errorDesk.getSnapshot(appId);
    if (!snap) return true;
    // If the latest run errored, don't block Layer 2 forever.
    return false;
  }

  /** Returns the cached Error Desk lane for a family, or null if not classified yet. */
  classifyFamily(appId: string, familyId: string): ErrorIncidentLane | null {
    const snap = this.opts.store.errorDesk.getSnapshot(appId);
    if (!snap) return null;
    for (const inc of snap.incidents) {
      if (inc.familyIds.includes(familyId)) {
        if (inc.lane === 'linked') {
          const wo = inc.linkedWorkOrderId ? this.opts.store.getWorkOrder(inc.linkedWorkOrderId) : null;
          if (!wo || isTerminalWorkOrderStatus(wo.status)) return 'fix';
        }
        return inc.lane;
      }
    }
    return null;
  }

  private overDailyBudget(policy: ResolvedDaemonPolicy): boolean {
    const since = new Date(Date.now() - DAY).toISOString();
    const limit = policy.dispatch.recoverBudgetCny * DAILY_BUDGET_FACTOR * CHECK_BUDGET_SHARE;
    return this.opts.store.runs.automaticCostSince(since) >= limit;
  }

  private filterActiveUnmuted(families: readonly ErrorFamily[], nowMs = Date.now()): ErrorFamily[] {
    const { store } = this.opts;
    return families.filter(f => !isCoveredByErrorOrder(store, f).covered && !store.errorDesk.isMuted(f, nowMs));
  }

  /** Closes inbox rows for families whose terminal work order already ended at or after their last occurrence. */
  private async settleFinishedOrders(families: readonly ErrorFamily[]): Promise<void> {
    const { store, inbox, logger } = this.opts;
    for (const fam of families) {
      const { settleOrder } = isCoveredByErrorOrder(store, fam);
      if (!settleOrder) continue;
      const rejected = settleOrder.status === 'dropped' && settleOrder.triageRoute === 'ignore';
      await resolveErrorFamily(inbox, fam.fingerprint, { keepForRelease: rejected })
        .catch(error => logger.warn('Could not settle finished error in inbox', { workOrderId: settleOrder.id, error: errMsg(error) }));
    }
  }

  /** Runs Error Desk for at most one due app in the background (non-blocking, called by reconciler). */
  async runOnce(): Promise<string | null> {
    if (this.opts.paused?.() || this.job) return null;
    const apps = this.opts.listApps().filter(app => this.isEnabled(app));
    if (!apps.length) return null;
    const nowMs = Date.now();
    const maxAgeMs = DEFAULT_BOARD_ERROR_WINDOW_DAYS * DAY;

    for (const appId of apps) {
      const policy = this.opts.resolvePolicy(appId);
      if (this.overDailyBudget(policy)) continue;
      const snap = this.opts.store.errorDesk.getSnapshot(appId);
      const lastAttempt = Math.max(
        snap?.generatedAt ? Date.parse(snap.generatedAt) || 0 : 0,
        snap?.errorAt ? Date.parse(snap.errorAt) || 0 : 0,
      );
      const cooldownMs = this.opts.cooldownMs ?? DESK_COOLDOWN_MS;
      const minCooldown = Math.min(cooldownMs, UNCOVERED_DESK_COOLDOWN_MS);
      if (lastAttempt > 0 && nowMs - lastAttempt < minCooldown) continue;

      let families: ErrorFamily[];
      try {
        const listed = await listErrorFamilies(this.opts.inbox, [appId], { maxAgeMs, nowMs });
        await this.settleFinishedOrders(listed.items);
        families = this.filterActiveUnmuted(listed.items, nowMs);
      } catch (error) {
        this.opts.logger.warn('Error desk could not list inbox errors', { appId, error: errMsg(error) });
        continue;
      }
      const openOrders = this.opts.store.listOpenWorkOrders(appId);
      const precedents = listErrorPrecedents(this.opts.store, appId, { nowMs });
      if (!shouldRunErrorDesk(snap, families, openOrders, nowMs, { cooldownMs, precedents })) continue;

      const done = this.organizeApp(appId, families, openOrders, snap, precedents).catch(error => {
        this.opts.logger.warn('Error desk run failed', { appId, error: errMsg(error) });
      }).finally(() => {
        if (this.job?.appId === appId) this.job = null;
      });
      this.job = { appId, done };
      return appId;
    }
    return null;
  }

  /** Synchronous on-demand organization (used by manual "重新整理" action and tests). */
  async organizeNow(appId?: string): Promise<readonly string[]> {
    if (this.job) await this.job.done;
    const targets = appId ? [appId] : this.opts.listApps();
    const maxAgeMs = DEFAULT_BOARD_ERROR_WINDOW_DAYS * DAY;
    const nowMs = Date.now();
    const organized: string[] = [];

    for (const target of targets) {
      const listed = await listErrorFamilies(this.opts.inbox, [target], { maxAgeMs, nowMs });
      const families = this.filterActiveUnmuted(listed.items, nowMs);
      if (!families.length) continue;
      const openOrders = this.opts.store.listOpenWorkOrders(target);
      const snap = this.opts.store.errorDesk.getSnapshot(target);
      const precedents = listErrorPrecedents(this.opts.store, target, { nowMs });
      await this.organizeApp(target, families, openOrders, snap, precedents);
      organized.push(target);
    }
    return organized;
  }

  private async organizeApp(
    appId: string,
    families: readonly ErrorFamily[],
    openOrders: readonly ReturnType<DaemonStoreApi['listOpenWorkOrders']>[number][],
    previous: ReturnType<DaemonStoreApi['errorDesk']['getSnapshot']>,
    precedents: ErrorPrecedentSet,
  ): Promise<void> {
    const { store, homeDir, logger } = this.opts;
    const policy = this.opts.resolvePolicy(appId);
    const available = this.opts.listAvailableModels?.() ?? [];
    const model = selectErrorDeskModel(policy.dispatch, policy.triage.model, available);
    const batch = [...families]
      .sort((a, b) => (b.count15m ?? 0) - (a.count15m ?? 0) || b.count - a.count || b.lastSeenAt.localeCompare(a.lastSeenAt))
      .slice(0, MAX_DESK_FAMILIES);
    const prompt = buildErrorDeskPrompt({
      appId,
      families: batch,
      openOrders,
      previousIncidents: previous?.incidents,
      precedents,
    });
    const systemPrompt = `${ERROR_DESK_INSTRUCTIONS}\n${languageRule(policy.dispatch.language)}`;
    let replyModel = model;
    let costCny: number | null = null;
    try {
      const res = await runTextOnlyAgent({
        runner: policy.dispatch.runner,
        runnerCommand: policy.dispatch.runnerCommand,
        model,
        appId,
        homeDir,
        blocks: [{ type: 'text', text: prompt }],
        systemPrompt,
        executionResolver: this.opts.executionResolver,
        agyBin: this.opts.agyBin,
        spawnImpl: this.opts.spawnImpl,
        signal: this.abort.signal,
        logger,
      });
      replyModel = res.model;
      costCny = res.costCny;
      const validFamilies = new Set(batch.map(f => f.id));
      const validOrders = new Set(openOrders.map(o => o.id));
      const validPriorOrders = new Set(precedents.precedents.map(p => p.workOrderId));
      const incidents = parseErrorDeskOutput(res.text, validFamilies, validOrders, validPriorOrders);
      const signature = computeDeskTriggerSignature(families, openOrders, precedents);
      store.errorDesk.saveSnapshot({
        appId,
        triggerSignature: signature,
        incidents,
        model: replyModel,
        costCny,
      });
      store.errorDesk.recordRun({
        appId,
        model: replyModel,
        costCny,
        familyCount: batch.length,
        incidentCount: incidents.length,
      });
      logger.info('Error desk organized app errors', {
        appId, model: replyModel, families: batch.length, incidents: incidents.length, costCny,
      });
    } catch (error) {
      const msg = this.abort.signal.aborted ? errMsg(this.abort.signal.reason) : errMsg(error);
      if (error instanceof AgentResponseFailureError) {
        replyModel = error.model || replyModel;
        costCny = error.costCny;
      }
      store.errorDesk.recordRunError(appId, msg, replyModel || null, costCny, batch.length);
      throw error;
    }
  }

  /** Instant 0-token board view: live inbox facts + active order sync + local mutes + cached Error Desk clusters. */
  async buildBoardView(
    appIds: readonly string[],
    opts: { readonly maxAgeMs?: number; readonly nowMs?: number } = {},
  ): Promise<ErrorBoardView> {
    const nowMs = opts.nowMs ?? Date.now();
    const { items: rawItems, partial } = await listErrorFamilies(this.opts.inbox, appIds, opts);
    const { store } = this.opts;

    const activeItems: ErrorFamily[] = [];
    const byApp = new Map<string, ErrorFamily[]>();
    for (const fam of rawItems) {
      if (isCoveredByErrorOrder(store, fam).covered) continue;
      if (store.errorDesk.isMuted(fam, nowMs)) continue;
      activeItems.push(fam);
      const list = byApp.get(fam.appId) ?? [];
      list.push(fam);
      byApp.set(fam.appId, list);
    }

    const allIncidents: ErrorIncident[] = [];
    const snapshots = store.errorDesk.listSnapshots(appIds);
    const snapshotByApp = new Map(snapshots.map(s => [s.appId, s]));

    for (const [appId, families] of byApp.entries()) {
      const openOrders = store.listOpenWorkOrders(appId);
      const ordersById = new Map(openOrders.map(o => [o.id, o]));
      const hydrated = hydrateAppIncidents(
        appId,
        families,
        snapshotByApp.get(appId) ?? null,
        ordersById,
        id => store.getWorkOrder(id),
        { deskEnabled: this.isEnabled(appId) },
      );
      allIncidents.push(...hydrated);
    }

    const incidents = sortIncidents(allIncidents);
    const muted = store.errorDesk.listMutes(appIds, nowMs);
    const latestSnap = snapshots
      .filter(s => s.generatedAt && !s.error)
      .sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))[0] ?? null;

    return {
      items: activeItems,
      incidents,
      muted,
      badgeCount: countActionableIncidents(incidents),
      partial,
      deskStatus: {
        enabled: appIds.some(app => this.isEnabled(app)),
        organizing: this.job !== null && (!appIds.length || appIds.includes(this.job.appId)),
        lastOrganizedAt: latestSnap?.generatedAt ?? null,
        model: latestSnap?.model ?? null,
      },
    };
  }

  async settle(): Promise<void> {
    await this.job?.done;
  }

  async dispose(): Promise<void> {
    this.abort.abort(new Error('Interrupted by previous daemon shutdown'));
    await this.settle();
  }
}

import { errMsg } from './env';
import { deliveryScope } from './delivery-scope';
import { isSplitParent } from './work-order-split-schedule';
import { canUpgradeResolution, ExecutionOwnershipError, isTerminalWorkOrderStatus, transitionWorkOrder, updateWorkOrderMetadata } from './work-order-transitions';
import { usesCustomer } from './customer-binding';
import { verifyExternalCommitResolution } from './external-resolution';
import { cleanupWorkOrderWorktreeIfSafe, settleInterruptedRun } from './worker-result';
import { existsSync } from 'node:fs';
import { isClosedFeedbackStatus, type FeedbackSummaryItem, reporterNote } from '@shipbox/core';
import type { CloudFeedbackDetailLite, CloudFeedbackFilter, CloudFeedbackSummaryLite } from './http-api';
import type { FeedbackDetail } from './triage-prompt';
import type { InboxAdminClient } from './inbox-client';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { extractUserFacingResolutionNote } from './ship-command';
import { mergedCommitSha, upgradeMergedOnlyOrder } from './ship-recovery';
import { dropSupersededRefs } from './recovery-rebuild';
import { handoffProbe, hostOf, resolveHandoffHost } from './handoff-host';
import { isHandoffRef, latestHandoffOwnerRef, type HandoffHost } from './handoff-window';
import { isRepoShipLockHeld } from './ship-isolated';
import type {
  DaemonLogger, DaemonStoreApi, SelfHealIncidentHandler, WorkOrderRecord,
} from './types';
import { closeWorkOrderAndSyncCloud, flushCloudOutbox, type FlushOutboxResult } from './cloud-outbox';
import {
  applyReportedStatus, clusterResolution, collectWorkOrderThreadIds, isUndoneClosure, readWorkOrderCycleHistory, recordMergedOnlyDelivery, sameExecution,
} from './work-order-state';
import { reconcileWorkOrderTranscriptCosts, type AggregateCostsFn } from './worker-cost';
import { getLiveSidecarWorker, isSidecarPublishing, signalSidecarWorker, type SidecarWorkerRecord } from './worker-sidecar';
import {
  Git, capturePartialWorktreeSummary, findBranchWorktree, findWorkOrderMergeCommit, liveRevisionMatch,
  resolveWorktreePath, sanitizeWorktreeBranch,
} from './worktree';

const DEFAULT_RECONCILE_INTERVAL_MS = 15_000;
const DEFAULT_REX_DEAD_GRACE_MS = 30_000;
const DEFAULT_COST_SYNC_INTERVAL_MS = 30_000;
const CLOSURE_VERIFY_WINDOW_MS = 30 * 86_400_000;
const CLOSURE_VERIFY_RETRY_MS = 5 * 60_000;

const appendNoteOnce = (summary: string | null, note: string): string => {
  const base = summary?.trim() ?? '';
  if (base.includes(note)) return base;
  return base ? `${base}\n\n${note}` : note;
};

function existingWorktree(home: string, wo: WorkOrderRecord) {
  if (wo.worktreePath && existsSync(wo.worktreePath)) return wo.worktreePath;
  const managed = resolveWorktreePath(home, wo.appId, wo.id);
  return existsSync(managed) ? managed : null;
}

type CloudState = Pick<CloudFeedbackSummaryLite, 'id' | 'appId' | 'status' | 'kind' | 'resolvedCommit'> & { readonly updatedAt?: string };

export function normalizeCloudFeedbackSummary(fb: Partial<FeedbackSummaryItem>): CloudFeedbackSummaryLite | null {
  if (!fb?.id || !fb.appId) return null;
  return {
    id: fb.id, appId: fb.appId, status: fb.status ?? 'open', title: fb.title ?? '',
    route: fb.route || null, author: fb.author || null, messagePreview: fb.messagePreview ?? '',
    hasScreenshot: !!fb.hasScreenshot, primaryAssetId: fb.primaryAssetId ?? null, progressNote: fb.progressNote ?? null,
    kind: fb.kind, topic: fb.topic, priority: fb.priority, aiSummary: fb.aiSummary, relatedIds: fb.relatedIds,
    digestUpdatedAt: fb.digestUpdatedAt, contributors: fb.contributors, messageCount: fb.messageCount,
    evidenceCount: fb.evidenceCount, resolutionNotePreview: fb.resolutionNotePreview, resolvedCommit: fb.resolvedCommit,
    source: fb.source, confirmedAt: fb.confirmedAt, createdAt: fb.createdAt ?? '', updatedAt: fb.updatedAt ?? '',
  };
}

export function toCloudFeedbackDetailLite(d: FeedbackDetail): CloudFeedbackDetailLite {
  return {
    ...normalizeCloudFeedbackSummary(d)!, message: d.message, pageTitle: d.pageTitle || null,
    resolutionNote: d.resolutionNote, diagnostics: d.diagnostics,
    messages: d.messages?.map(m => ({
      id: m.id, role: m.role, author: m.author || null, body: m.body, quickReplies: m.quickReplies, createdAt: m.createdAt,
      evidences: m.evidences.map(ev => ({
        id: ev.id, kind: ev.kind, route: ev.route || null, note: ev.note || null,
        assetId: ev.asset?.id ?? (ev as { assetId?: string | null }).assetId ?? null,
        ext: ev.asset?.ext ?? null,
        originalName: ev.asset?.originalName ?? null,
        sizeBytes: ev.asset?.sizeBytes ?? null,
      })),
    })),
  };
}

export async function listCloudFeedbackSummaries(
  baseUrl: string, adminToken: string,
  filter: CloudFeedbackFilter = {},
  fetchImpl: typeof fetch = fetch,
): Promise<CloudFeedbackSummaryLite[]> {
  const params = new URLSearchParams();
  if (filter.onPeople) params.set('deliveryPeople','1');
  if (filter.appId?.trim()) params.set('appId', filter.appId.trim());
  if (filter.status?.trim()) params.set('status', filter.status.trim());
  if (filter.source) params.set('source', filter.source);
  if (filter.kind?.trim()) params.set('kind', filter.kind.trim());
  if (filter.limit !== undefined) params.set('limit', String(filter.limit));
  const qs = params.toString();
  const res = await fetchImpl(`${baseUrl.trim().replace(/\/+$/, '')}/v1/admin/feedback${qs ? `?${qs}` : ''}`, {
    headers: { Authorization: `Bearer ${adminToken.trim()}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`List cloud feedback failed with HTTP ${res.status}`);
  const data = (await res.json()) as { items: FeedbackSummaryItem[]; deliveryPeople?: import('@shipbox/core').DeliveryPeople };
  if (data.deliveryPeople) filter.onPeople?.(data.deliveryPeople);
  return data.items.map(normalizeCloudFeedbackSummary).filter(item => item !== null);
}

export interface DaemonReconcilerOptions {
  readonly followIntake?: () => Promise<void>;
  /** Starts the next automatic recovery step, if one is due. */
  readonly recover?: () => Promise<unknown>;
  readonly allowIntake?: (appId: string) => boolean;
  readonly store: DaemonStoreApi; readonly inbox: InboxAdminClient | null; readonly homeDir: string;
  readonly appId?: string; readonly resolveRepoRoot?: (appId: string) => string | null;
  readonly resolveDeploymentCheck?: (appId: string) => string | null;
  readonly allowAutoShip?: (appId: string) => boolean;
  readonly listCloudFeedback?: (filter?: CloudFeedbackFilter) => Promise<readonly CloudState[]>;
  readonly rexBin?: string | null; readonly rexGraceMs?: number; readonly handoffHost?: HandoffHost | null;
  readonly execCmd?: ExecCmdFn; readonly logger?: DaemonLogger; readonly nowFn?: () => number;
  readonly baseBackoffMs?: number; readonly onIncident?: SelfHealIncidentHandler;
  readonly costSyncIntervalMs?: number; readonly enableCostSync?: boolean;
  readonly aggregateCostsImpl?: AggregateCostsFn;
  readonly isWorkerActive?: (workOrderId: string) => boolean;
  readonly resumeQueuedWorkOrder?: (wo: WorkOrderRecord) => Promise<boolean> | boolean;
  readonly currentGuiSessionId?: string | null;
  readonly stopStaleSidecar?: (record: SidecarWorkerRecord) => Promise<boolean>;
}

export type { FlushOutboxResult };
export interface ReconcileCycleResult {
  readonly outbox: FlushOutboxResult; readonly cloudConverged: number; readonly rexConverged: number; readonly worktreesCleaned: number;
  readonly orphanedWorkersDemoted?: number;
  readonly costsSynced?: number;
}

export class DaemonReconciler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private didInitialCostBackfill = false;
  private lastCostSyncAtMs = -Infinity;
  private lastVerifiedClosureAt = new Map<string, number>();

  constructor(private readonly opts: DaemonReconcilerOptions) {}

  async flushOutboxOnce(limit = 50): Promise<FlushOutboxResult> {
    const { store, inbox, nowFn = Date.now } = this.opts;
    const due = inbox ? store.listDueOutbox(new Date(nowFn()).toISOString(), limit) : [];
    return flushCloudOutbox(due, this.opts);
  }

  async reconcileCloudClosedStatus(): Promise<number> {
    const { store, appId, listCloudFeedback, logger } = this.opts;
    if (!listCloudFeedback) return 0;
    const openWorkOrders = store.listWorkOrders(appId ? { appId } : {}).filter(wo => wo.status !== 'shipped' && wo.status !== 'dropped');
    const cutoffMs = (this.opts.nowFn ?? Date.now)() - CLOSURE_VERIFY_WINDOW_MS;
    const hasVerifiableClosed = Boolean(this.opts.resolveRepoRoot) && store.listWorkOrders(appId ? { appId, status: 'shipped' } : { status: 'shipped' })
      .some(wo => (wo.resolutionKind === 'cloud_resolved' || wo.resolutionKind === 'manual_closed' || wo.resolutionKind === 'merged_only')
        && Math.max(Date.parse(wo.updatedAt) || 0, Date.parse(wo.createdAt) || 0) >= cutoffMs);
    if (openWorkOrders.length === 0 && !hasVerifiableClosed) return 0;

    const list = (filter: CloudFeedbackFilter) => listCloudFeedback({ ...filter, appId, limit: 200 });
    const states = new Map<string, CloudState>();
    try {
      const results = await Promise.all([
        list({ kind: 'requirement' }).catch(() => []), list({ status: 'needs_info' }).catch(() => []),
        list({ status: 'wontfix' }), list({ status: 'resolved' }),
      ]);
      for (const batch of results) for (const item of batch) states.set(item.id, item);
    } catch (error) {
      logger?.warn('Cloud status sync failed', { error: errMsg(error) });
      return 0;
    }
    const pending = new Set(store.listOutbox({ status: 'pending' }).filter(r => r.payload.status || r.payload.kind).map(r => r.workOrderId));
    const observedShaCache = new Map<string, string | null>();
    const verify = async (order: WorkOrderRecord, resolvedCommit: string | null | undefined, allowFetch: boolean) =>
      verifyExternalCommitResolution({
        appId: order.appId, repoRoot: this.opts.resolveRepoRoot?.(order.appId) ?? null, resolvedCommit,
        deploymentCheckCommand: this.opts.resolveDeploymentCheck?.(order.appId) ?? null,
        homeDir: this.opts.homeDir,
        execCmd: this.opts.execCmd,
        fallback: 'cloud_resolved',
        observedShaCache,
        allowFetch,
      });
    let converged = 0;
    for (const wo of openWorkOrders) {
      if (pending.has(wo.id)) continue;
      const ids = collectWorkOrderThreadIds(wo);
      const closed = clusterResolution(ids.map(id => states.get(id)?.status));
      const primary = states.get(ids[0]);
      if ((!primary && !closed) || !sameExecution(wo, store.getWorkOrder(wo.id))) continue;
      try {
        const children = store.listChildWorkOrders(wo.id);
        const hasOpenChildren = children.some(child => !isTerminalWorkOrderStatus(child.status));
        if (closed && hasOpenChildren) {
          logger?.warn('Skipped cloud closure while split children are still open', { workOrderId: wo.id });
          continue;
        }
        if (closed && isUndoneClosure(store, wo.id, ids.map(id => states.get(id)!))) continue;
        if (closed) {
          const commit = closed === 'shipped'
            ? ids.map(id => states.get(id)?.resolvedCommit?.trim()).find(Boolean) ?? null
            : null;
          const verified = closed === 'shipped' ? await verify(wo, commit, true) : undefined;
          if (!sameExecution(wo, store.getWorkOrder(wo.id))) continue;
          applyReportedStatus(store, wo, closed, 'cloud_resolved', undefined, verified);
        } else {
          if (this.opts.isWorkerActive?.(wo.id)) continue;
          if (wo.manualControl || wo.activeRunId) continue;
          if (primary?.kind === 'requirement' && !isClosedFeedbackStatus(primary.status)) {
            if (isSplitParent(store, wo, children) || (wo.kind === 'requirement' && wo.status === 'collected')) continue;
            transitionWorkOrder(store, {
              id: wo.id, appId: wo.appId, title: wo.title, kind: 'requirement', status: 'collected', track: 'C', workerError: null,
            }, { expectedEpoch: wo.executionEpoch });
          } else if (primary?.status === 'needs_info' && wo.kind !== 'requirement' && wo.status !== 'collected' && wo.status !== 'needs_info'
            && wo.status !== 'coordinating' && !hasOpenChildren) {
            applyReportedStatus(store, wo, 'needs_info', 'cloud_resolved');
          } else continue;
        }
      } catch (error) {
        logger?.warn('Skipped one cloud status convergence', { workOrderId: wo.id, error: errMsg(error) });
        continue;
      }
      converged++;
    }
    converged += await this.reconcileClosureVerifications(states, observedShaCache);
    return converged;
  }

  private async reconcileClosureVerifications(
    states: ReadonlyMap<string, CloudState>,
    observedShaCache: Map<string, string | null>,
  ): Promise<number> {
    const { store, appId, logger } = this.opts;
    if (!this.opts.resolveRepoRoot) return 0;
    const nowMs = (this.opts.nowFn ?? Date.now)();
    const cutoffMs = nowMs - CLOSURE_VERIFY_WINDOW_MS;
    const shipped = store.listWorkOrders(appId ? { appId, status: 'shipped' } : { status: 'shipped' });
    const latestDeployedByApp = new Map<string, { id: string; head: string } | null>();
    const latestDeployedFor = (targetAppId: string) => {
      if (latestDeployedByApp.has(targetAppId)) return latestDeployedByApp.get(targetAppId) ?? null;
      const deployed = shipped
        .filter(wo => wo.appId === targetAppId && wo.resolutionKind === 'deployed')
        .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
      for (const order of deployed) {
        const head = mergedCommitSha(store, order);
        if (head) {
          const found = { id: order.id, head };
          latestDeployedByApp.set(targetAppId, found);
          return found;
        }
      }
      latestDeployedByApp.set(targetAppId, null);
      return null;
    };
    let upgraded = 0;
    for (const wo of shipped) {
      if (wo.resolutionKind !== 'cloud_resolved' && wo.resolutionKind !== 'manual_closed' && wo.resolutionKind !== 'merged_only') continue;
      if (Math.max(Date.parse(wo.updatedAt) || 0, Date.parse(wo.createdAt) || 0) < cutoffMs) continue;
      if (deliveryScope(store, wo.id) !== 'ship' || store.operatorNotes.pending(wo.id).length) continue;
      const repoRoot = this.opts.resolveRepoRoot(wo.appId);
      if (!repoRoot || usesCustomer(this.opts.homeDir, wo.appId, repoRoot)) continue;
      const probe = this.opts.resolveDeploymentCheck?.(wo.appId) ?? null;
      const commit = wo.summaryCommitSha?.trim()
        || mergedCommitSha(store, wo)
        || collectWorkOrderThreadIds(wo).map(id => states.get(id)?.resolvedCommit?.trim()).find(Boolean)
        || null;
      if (!commit) continue;
      if (wo.resolutionKind === 'merged_only' && !probe) {
        const latest = latestDeployedFor(wo.appId);
        if (!latest || !existsSync(repoRoot)) continue;
        const cacheKey = `${wo.id}|${commit}|${latest.head}`;
        const lastAt = this.lastVerifiedClosureAt.get(cacheKey);
        if (lastAt !== undefined && nowMs - lastAt < CLOSURE_VERIFY_RETRY_MS) continue;
        this.lastVerifiedClosureAt.set(cacheKey, nowMs);
        try {
          const repo = new Git(repoRoot, this.opts.execCmd ?? defaultExecCmd);
          const match = await liveRevisionMatch(repo, commit, latest.head);
          if (match !== 'exact' && match !== 'descendant') continue;
          const current = store.getWorkOrder(wo.id);
          if (!sameExecution(wo, current) || current.status !== 'shipped' || current.resolutionKind !== 'merged_only'
            || deliveryScope(store, wo.id) !== 'ship' || store.operatorNotes.pending(wo.id).length) continue;
          await upgradeMergedOnlyOrder({
            store, target: current, head: latest.head,
            badge: `[已随同仓后续部署（${latest.id}）一并上线]`,
            preserveUpdatedAt: true, inbox: this.opts.inbox, logger,
          });
          upgraded++;
        } catch (error) {
          logger?.warn('Skipped one merged_only closure upgrade', { workOrderId: wo.id, error: errMsg(error) });
        }
        continue;
      }
      const cacheKey = `${wo.id}|${commit}`;
      const lastAt = this.lastVerifiedClosureAt.get(cacheKey);
      if (lastAt !== undefined && nowMs - lastAt < CLOSURE_VERIFY_RETRY_MS) continue;
      this.lastVerifiedClosureAt.set(cacheKey, nowMs);
      try {
        const verified = await verifyExternalCommitResolution({
          appId: wo.appId, repoRoot, resolvedCommit: commit,
          deploymentCheckCommand: probe,
          homeDir: this.opts.homeDir,
          execCmd: this.opts.execCmd,
          fallback: wo.resolutionKind === 'manual_closed' ? 'manual_closed' : 'cloud_resolved',
          observedShaCache,
          allowFetch: true,
        });
        const current = store.getWorkOrder(wo.id);
        if (!sameExecution(wo, current) || !canUpgradeResolution(current.resolutionKind, verified.resolutionKind)
          || deliveryScope(store, wo.id) !== 'ship' || store.operatorNotes.pending(wo.id).length) continue;
        applyReportedStatus(store, current, 'shipped', current.resolutionKind === 'manual_closed' ? 'manual_closed' : 'cloud_resolved',
          undefined, { resolutionKind: verified.resolutionKind, commitSha: verified.commitSha, verifyClosure: true });
        upgraded++;
      } catch (error) {
        logger?.warn('Skipped one closure verification upgrade', { workOrderId: wo.id, error: errMsg(error) });
      }
    }
    return upgraded;
  }

  async reconcileClosedWorktrees(): Promise<number> {
    const { store, appId, homeDir, resolveRepoRoot } = this.opts;
    if (!resolveRepoRoot) return 0;
    const execCmd = this.opts.execCmd ?? defaultExecCmd;
    const filterBase = appId ? { appId } : {};
    const closedWithWt = [
      ...store.listWorkOrders({ ...filterBase, status: 'shipped' }),
      ...store.listWorkOrders({ ...filterBase, status: 'dropped' }),
    ].filter(wo => Boolean(wo.worktreePath));

    let cleaned = 0;
    for (const wo of closedWithWt) {
      const repoRoot = resolveRepoRoot(wo.appId);
      if (!repoRoot || isRepoShipLockHeld(repoRoot, homeDir)) continue;
      const { cleanup } = await cleanupWorkOrderWorktreeIfSafe(wo, { ...this.opts, repoRoot });
      if (cleanup?.cleaned) {
        cleaned++;
        await dropSupersededRefs(new Git(repoRoot, execCmd), wo.id);
      }
    }
    return cleaned;
  }

  async reconcileRexWorkOrders(): Promise<number> {
    const { store, appId, homeDir, resolveRepoRoot } = this.opts;
    const execCmd = this.opts.execCmd ?? defaultExecCmd;
    const rexOwned = store.listOpenWorkOrders(appId).filter(wo => isHandoffRef(wo.sessionRef) && (
      wo.status === 'in_progress' || (wo.manualControl && (wo.status === 'needs_info' || wo.status === 'ready_review'))
    ));
    const rexFollowed = [
      ...store.listWorkOrders({ ...(appId ? { appId } : {}), status: 'collected' }),
      ...store.listOpenWorkOrders(appId).filter(wo => wo.status === 'needs_human'),
    ].filter(wo => !wo.manualControl && !wo.activeRunId && isHandoffRef(wo.sessionRef));
    if (rexOwned.length === 0 && rexFollowed.length === 0) return 0;

    const host = resolveHandoffHost(this.opts);
    const probe = handoffProbe(host, homeDir);
    const nowMs = (this.opts.nowFn ?? Date.now)();
    const graceMs = Math.max(0, this.opts.rexGraceMs ?? DEFAULT_REX_DEAD_GRACE_MS);
    let converged = 0;

    for (const wo of rexFollowed) {
      if (nowMs - Date.parse(wo.updatedAt) < graceMs) continue;
      if (await probe(wo.sessionRef, null) !== 'closed') continue;
      const current = store.getWorkOrder(wo.id);
      if (!sameExecution(wo, current)) continue;
      transitionWorkOrder(store, {
        id: wo.id, appId: wo.appId, title: current.title, track: current.track,
        kind: current.kind, status: current.status, sessionRef: current.acpSessionId,
      }, { expectedEpoch: wo.executionEpoch });
      converged++;
    }

    for (const wo of rexOwned) {
      const repoRoot = resolveRepoRoot?.(wo.appId) ?? null;
      const branchName = sanitizeWorktreeBranch(wo.id);
      const effectiveWt = existingWorktree(homeDir, wo);
      const repo = repoRoot && existsSync(repoRoot) ? new Git(repoRoot, execCmd) : null;
      const branchWt = effectiveWt ?? (repo ? await findBranchWorktree(repo, branchName) : null);
      const wtDirty = !!branchWt && await new Git(branchWt, execCmd).status() !== '';
      const branchSha = await repo?.rev(branchName) ?? null;
      if (wo.status === 'in_progress' && !wtDirty && repoRoot && repo && branchSha
        && !usesCustomer(homeDir, wo.appId, repoRoot) && !isRepoShipLockHeld(repoRoot, homeDir)) {
        const cycle = readWorkOrderCycleHistory(store, wo.id);
        const merge = cycle.priorShippedShas.has(branchSha) ? null : await findWorkOrderMergeCommit(repoRoot, branchSha, execCmd);
        const reopenedMs = cycle.lastReopenedAt ? Date.parse(cycle.lastReopenedAt) : Number.NaN;
        const staleMerge = Number.isFinite(reopenedMs)
          && merge?.committedAtSec != null && merge.committedAtSec * 1000 <= reopenedMs;
        if (merge && !staleMerge) {
          if (isRepoShipLockHeld(repoRoot, homeDir)) continue;
          const mainBranch = await repo.main(await repo.branch() ?? '');
          const current = store.getWorkOrder(wo.id);
          if (!sameExecution(wo, current)) continue;
          const { workOrder } = await closeWorkOrderAndSyncCloud({
            ...this.opts, workOrder: current, status: 'shipped', resolutionKind: 'merged_only', worktreePath: effectiveWt,
            beforeClose: () => recordMergedOnlyDelivery(store, current, branchSha, mainBranch),
            workerSummary: appendNoteOnce(current.workerSummary, '[检测到分支已合入主分支，自动收敛结单]'),
            updateStatusPayload: { status: 'resolved', resolutionNote: reporterNote('mergedUnconfirmed', { title: current.title }) },
          });
          await cleanupWorkOrderWorktreeIfSafe(workOrder, { ...this.opts, repoRoot });
          converged++;
          continue;
        }
      }
      if (nowMs - Date.parse(wo.updatedAt) < graceMs) continue;
      if (await probe(wo.sessionRef, wo.manualControl ? latestHandoffOwnerRef(store, wo.id) : null) !== 'closed') continue;
      const ahead = !wo.manualControl && !wtDirty && branchSha && repo
        ? Number(await repo.output('rev-list', '--count', `HEAD..${branchName}`)) : 0;
      const partial = !wo.manualControl && wtDirty && effectiveWt ? await capturePartialWorktreeSummary(effectiveWt, execCmd) : null;
      const current = store.getWorkOrder(wo.id);
      if (!sameExecution(wo, current)) continue;
      const closed = `${hostOf(wo.sessionRef, this.opts)?.name ?? 'Rex'} 接管窗口已关闭`;
      const note = ahead > 0 ? `[${closed}，分支 ${branchName} 有 ${ahead} 笔提交待验收]` : partial;
      const error = current.manualControl ? `${closed}，请恢复接管或确认交还自动开发。`
        : wtDirty ? `${closed}，worktree 存在未提交改动，请重新接管提交后上线`
        : `${closed}，尚未检测到待合入提交，请重新接管或重跑`;
      transitionWorkOrder(store, {
        id: wo.id, appId: wo.appId, title: current.title, track: current.track, worktreePath: effectiveWt,
        status: ahead > 0 ? 'ready_review' : 'needs_human', sessionRef: current.manualControl ? current.sessionRef : current.acpSessionId,
        workerError: ahead > 0 ? null : error, workerSummary: note ? appendNoteOnce(current.workerSummary, note) : undefined,
      }, { expectedEpoch: wo.executionEpoch });
      converged++;
    }
    return converged;
  }

  async reconcileOrphanedWorkers(startup = false): Promise<number> {
    const { store, appId, homeDir, resolveRepoRoot, isWorkerActive, currentGuiSessionId, logger } = this.opts;
    if (!isWorkerActive) return 0;
    const execCmd = this.opts.execCmd ?? defaultExecCmd;
    const graceMs = startup ? 0 : this.opts.rexGraceMs ?? DEFAULT_REX_DEAD_GRACE_MS;
    const stopSidecar = this.opts.stopStaleSidecar ?? ((record: SidecarWorkerRecord) =>
      signalSidecarWorker(homeDir, record, 'SIGTERM'));
    let demoted = 0;
    for (const wo of store.listOpenWorkOrders(appId)) {
      const run = wo.activeRunId ? store.runs.get(wo.activeRunId) : null;
      if (run?.ownerKind === 'rex') continue;
      // Split children wait in queued until dispatch; recover auto-dispatch splits after crashes without orphaning them.
      if (wo.parentId && wo.status === 'queued' && !run) {
        const parent = store.getWorkOrder(wo.parentId);
        if (parent?.status === 'coordinating' && !parent.manualControl && parent.splitPlan?.autoDispatch
          && !isWorkerActive(wo.id) && this.opts.resumeQueuedWorkOrder) {
          const resumed = await Promise.resolve(this.opts.resumeQueuedWorkOrder(wo)).catch(err => {
            logger?.warn('Failed to resume queued split child', { workOrderId: wo.id, error: errMsg(err) });
            return false;
          });
          if (resumed) {
            logger?.info('Resumed queued split child', { workOrderId: wo.id, parentId: parent.id, appId: wo.appId });
          }
        }
        continue;
      }
      if (!run) {
        if (wo.manualControl || isHandoffRef(wo.sessionRef)) continue;
        // An order on its way to Rex stays queued until the replayed event hands it over.
        const forRex = wo.triageRoute === 'escalate_rex' || wo.triageRoute === 'append_rex';
        if (wo.status !== 'in_progress' && wo.status !== 'verifying' && (wo.status !== 'queued' || forRex)) continue;
        if (startup && wo.status === 'queued' && wo.triageRoute === 'auto_acp' && !wo.worktreePath
          && !wo.acpSessionId && !isWorkerActive(wo.id) && store.runs.list(wo.id).length === 0 && this.opts.resumeQueuedWorkOrder) {
          const resumed = await Promise.resolve(this.opts.resumeQueuedWorkOrder(wo)).catch(err => {
            logger?.warn('Failed to resume queued work order on startup', { workOrderId: wo.id, error: errMsg(err) });
            return false;
          });
          if (resumed) {
            logger?.info('Resumed queued work order after daemon startup', { workOrderId: wo.id, appId: wo.appId });
            continue;
          }
        }
      }
      if (startup && currentGuiSessionId && run?.ownerKind === 'sidecar') {
        const sidecar = getLiveSidecarWorker(homeDir, wo.id, store);
        if (sidecar?.guiSessionId && sidecar.guiSessionId !== currentGuiSessionId) {
          if (isSidecarPublishing(store, sidecar)) {
            logger?.warn('Keeping stale-session sidecar until active delivery finishes', {
              workOrderId: wo.id, pid: sidecar.pid, sidecarGuiSessionId: sidecar.guiSessionId, currentGuiSessionId,
            });
            continue;
          }
          const latest = store.getWorkOrder(wo.id);
          if (!sameExecution(wo, latest)) continue;
          const effectiveWt = existingWorktree(homeDir, latest);
          const repoRoot = resolveRepoRoot?.(wo.appId) ?? null;
          const err = 'macOS 桌面会话已重置，旧独立 Worker 已安全中止并保留改动，请重试';
          let result;
          try {
            result = await settleInterruptedRun({
              store, wo: latest, worktreePath: effectiveWt, inbox: this.opts.inbox, logger, errorMsg: err,
              repoRoot, onIncident: undefined,
            });
          } catch (error) {
            if (error instanceof ExecutionOwnershipError) continue;
            throw error;
          }
          if (result.outcome !== 'failed') continue;
          const stopped = await stopSidecar(sidecar).catch(() => false);
          const partial = effectiveWt ? await capturePartialWorktreeSummary(effectiveWt, execCmd) : null;
          if (!stopped || partial) store.atomic(() => {
            const after = store.getWorkOrder(wo.id);
            if (!after || after.executionEpoch !== result.workOrder.executionEpoch || after.workerError !== err) return;
            const workerSummary = partial ? appendNoteOnce(after.workerSummary, partial) : after.workerSummary;
            const workerError = stopped ? err : '后台任务尚未停止，请稍后再接管';
            updateWorkOrderMetadata(store, wo.id, { workerSummary, workerError }, after.executionEpoch);
          });
          demoted += 1;
          logger?.warn('Retired detached worker from stale macOS GUI session', {
            workOrderId: wo.id, pid: sidecar.pid, stopped, sidecarGuiSessionId: sidecar.guiSessionId, currentGuiSessionId,
          });
          continue;
        }
      }
      if (isWorkerActive(wo.id) || (this.opts.nowFn ?? Date.now)() - Date.parse(wo.updatedAt) < graceMs) continue;
      const repoRoot = resolveRepoRoot?.(wo.appId) ?? null;
      if (run?.ownerKind === 'manual' && (!repoRoot || isRepoShipLockHeld(repoRoot, homeDir))) continue;
      const effectiveWt = existingWorktree(homeDir, wo);
      const partial = effectiveWt ? await capturePartialWorktreeSummary(effectiveWt, execCmd) : null;
      const latestBeforeDemote = store.getWorkOrder(wo.id);
      if (!sameExecution(wo, latestBeforeDemote) || isWorkerActive(wo.id)) continue;
      const err = startup ? 'Interrupted by previous daemon shutdown; ready to retry'
        : !run && wo.status === 'queued' ? '工单排队后一直没有开工，已转交人工处理。' : '独立 Worker 进程意外退出，已转交人工处理。';
      const result = await settleInterruptedRun({
        store, wo: latestBeforeDemote, worktreePath: effectiveWt, inbox: this.opts.inbox, logger, errorMsg: err,
        repoRoot, onIncident: startup || run?.ownerKind === 'manual' ? undefined : this.opts.onIncident,
        workerSummary: partial ? appendNoteOnce(latestBeforeDemote.workerSummary, partial) : undefined,
      });
      if (result.outcome !== 'failed') continue;
      demoted += 1;
      logger?.warn('Parked interrupted work order', { workOrderId: wo.id, previousStatus: wo.status, error: result.error });
    }
    return demoted;
  }

  async reconcileWorkerCosts(force = false): Promise<number> {
    if (this.opts.enableCostSync === false) return 0;
    const nowMs = (this.opts.nowFn ?? Date.now)();
    const intervalMs = Math.max(0, this.opts.costSyncIntervalMs ?? DEFAULT_COST_SYNC_INTERVAL_MS);
    if (!force && this.didInitialCostBackfill && nowMs - this.lastCostSyncAtMs < intervalMs) return 0;
    const includeAllClosed = !this.didInitialCostBackfill;
    this.didInitialCostBackfill = true;
    this.lastCostSyncAtMs = nowMs;
    return reconcileWorkOrderTranscriptCosts({
      store: this.opts.store, homeDir: this.opts.homeDir, appId: this.opts.appId,
      includeAllClosed, nowFn: this.opts.nowFn, logger: this.opts.logger,
      aggregateCostsImpl: this.opts.aggregateCostsImpl,
    });
  }

  /** Every child is live, so the parent has nothing left to review. A dropped or undeployed child still needs a person. */
  async concludeSplitParents(): Promise<number> {
    const { store, appId, inbox, logger, nowFn, onIncident } = this.opts;
    let concluded = 0;
    for (const wo of store.listWorkOrders(appId ? { appId, status: 'ready_review' } : { status: 'ready_review' })) {
      if (wo.coordinationReason !== 'completion_ready' || wo.manualControl || wo.activeRunId || !this.opts.allowAutoShip?.(wo.appId)) continue;
      const children = store.listChildWorkOrders(wo.id);
      if (!children.length || children.some(child => child.status !== 'shipped' || child.resolutionKind !== 'deployed')) continue;
      if (store.operatorNotes.pending(wo.id).length) continue;
      const resolutionNote = children.map(child => extractUserFacingResolutionNote(child.workerSummary, child.title, true)).join('\n');
      try {
        await closeWorkOrderAndSyncCloud({
          store, inbox, logger, nowFn, onIncident, flushNow: Boolean(inbox),
          workOrder: wo, status: 'shipped', resolutionKind: 'deployed', workerSummary: `USER_SUMMARY: ${resolutionNote}`,
          updateStatusPayload: { status: 'resolved', resolutionNote },
        });
        concluded++;
      } catch (error) {
        logger?.warn('Could not close a split parent', { workOrderId: wo.id, error: errMsg(error) });
      }
    }
    return concluded;
  }

  async reconcileOnce(): Promise<ReconcileCycleResult> {
    if (this.running) return { outbox: { processed: 0, delivered: 0, retried: 0, dead: 0 }, cloudConverged: 0, rexConverged: 0, worktreesCleaned: 0, costsSynced: 0 };
    this.running = true;
    try {
      const outbox = await this.flushOutboxOnce();
      const cloudConverged = await this.reconcileCloudClosedStatus();
      const rexConverged = await this.reconcileRexWorkOrders();
      const orphanedWorkersDemoted = await this.reconcileOrphanedWorkers();
      await this.concludeSplitParents();
      const worktreesCleaned = await this.reconcileClosedWorktrees();
      const costsSynced = await this.reconcileWorkerCosts();
      await this.opts.followIntake?.();
      await this.opts.recover?.();
      return { outbox, cloudConverged, rexConverged, orphanedWorkersDemoted, worktreesCleaned, costsSynced };
    } finally {
      this.running = false;
    }
  }

  start(intervalMs = DEFAULT_RECONCILE_INTERVAL_MS): void {
    if (this.timer) return;
    const safeMs = Math.max(500, Math.trunc(intervalMs));
    this.timer = setInterval(() => {
      void this.reconcileOnce().catch(err => {
        this.opts.logger?.warn('Periodic reconciler cycle failed', { error: errMsg(err) });
      });
    }, safeMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}

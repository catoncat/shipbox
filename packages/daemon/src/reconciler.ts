import { existsSync } from 'node:fs';
import type { FeedbackKind, RequirementPriority } from '@shipbox/core';
import type { CloudFeedbackDetailLite, CloudFeedbackSummaryLite } from './http-api';
import type { FeedbackDetail, InboxAdminClient } from './plugin-acp-triage';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { listAllLiveRexBlockIds, resolveRexBinary } from './rex-live';
import { emitSelfHealIncident } from './self-heal';
import { isRepoShipLockHeld } from './ship-isolated';
import type {
  DaemonLogger, DaemonStoreApi, SelfHealIncidentHandler, WorkOrderStatus,
} from './types';
import {
  closeWorkOrderAndSyncCloud,
  collectWorkOrderThreadIds,
  computeOutboxBackoffMs,
  deliverCloudOutboxPayload,
  enqueueCloudSync,
  resolvePrimaryThreadId,
  type EnqueueCloudSyncOptions,
} from './work-order-state';
import { reconcileWorkOrderTranscriptCosts, type AggregateCostsFn } from './worker-cost';
import { getLiveSidecarWorker } from './worker-sidecar';
import {
  capturePartialWorktreeSummary, cleanupWorktreeIfSafe, isWorkOrderMergedIntoMain,
  resolveWorktreePath, sanitizeWorktreeBranch,
} from './worktree';

export { computeOutboxBackoffMs, enqueueCloudSync, type EnqueueCloudSyncOptions };

const DEFAULT_RECONCILE_INTERVAL_MS = 15_000;
const DEFAULT_REX_DEAD_GRACE_MS = 30_000;
const DEFAULT_COST_SYNC_INTERVAL_MS = 30_000;

const appendNoteOnce = (summary: string | null, note: string): string => {
  const base = summary?.trim() ?? '';
  if (base.includes(note)) return base;
  return base ? `${base}\n\n${note}` : note;
};

function buildAutoConvergeResolutionNote(summary: string | null, title: string): string {
  const explicit = summary?.match(/(?:^|\n)\s*USER_SUMMARY\s*[:：]\s*(.+)/i)?.[1]?.trim();
  if (explicit) {
    const body = explicit.replace(/`/g, '').slice(0, 240);
    return /^(?:已上线|已修复|已优化|已调整)/.test(body) ? body : `已上线：${body}`;
  }
  return `已上线：${title.trim() || '问题已修复并更新'}`;
}

const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const optStringArray = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim()) : undefined;
const optCount = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined;
const optKind = (v: unknown): FeedbackKind | undefined =>
  v === 'requirement' || v === 'feedback' ? v : undefined;
const optPriority = (v: unknown): RequirementPriority | null | undefined =>
  v === 'high' || v === 'medium' || v === 'low' ? v : (v === null ? null : undefined);

export function normalizeCloudFeedbackSummary(raw: unknown): CloudFeedbackSummaryLite | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const [id, appId] = [nonEmpty(o.id), nonEmpty(o.appId)];
  if (!id || !appId) return null;
  const now = new Date().toISOString();
  const kind = optKind(o.kind);
  const priority = optPriority(o.priority);
  const relatedIds = optStringArray(o.relatedIds);
  const contributors = optStringArray(o.contributors);
  const messageCount = optCount(o.messageCount);
  const evidenceCount = optCount(o.evidenceCount);
  return {
    id, appId, status: nonEmpty(o.status) ?? 'open', title: typeof o.title === 'string' ? o.title : '',
    route: nonEmpty(o.route), author: nonEmpty(o.author), messagePreview: typeof o.messagePreview === 'string' ? o.messagePreview : '',
    hasScreenshot: Boolean(o.hasScreenshot), primaryAssetId: nonEmpty(o.primaryAssetId),
    progressNote: nonEmpty(o.progressNote),
    ...(kind !== undefined ? { kind } : {}),
    ...(o.topic !== undefined ? { topic: nonEmpty(o.topic) } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(o.aiSummary !== undefined ? { aiSummary: nonEmpty(o.aiSummary) } : {}),
    ...(relatedIds !== undefined ? { relatedIds } : {}),
    ...(o.digestUpdatedAt !== undefined ? { digestUpdatedAt: nonEmpty(o.digestUpdatedAt) } : {}),
    ...(contributors !== undefined ? { contributors } : {}),
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(evidenceCount !== undefined ? { evidenceCount } : {}),
    ...(o.resolutionNotePreview !== undefined ? { resolutionNotePreview: nonEmpty(o.resolutionNotePreview) } : {}),
    ...(o.resolvedCommit !== undefined ? { resolvedCommit: nonEmpty(o.resolvedCommit) } : {}),
    createdAt: nonEmpty(o.createdAt) ?? now, updatedAt: nonEmpty(o.updatedAt) ?? now,
  };
}

export function toCloudFeedbackDetailLite(d: FeedbackDetail): CloudFeedbackDetailLite {
  return {
    id: d.id, appId: d.appId, status: d.status, title: d.title, route: d.route || null, author: d.author || null,
    messagePreview: d.messagePreview, hasScreenshot: d.hasScreenshot, primaryAssetId: d.primaryAssetId ?? null,
    progressNote: d.progressNote ?? null, resolutionNote: d.resolutionNote ?? null,
    ...(d.kind !== undefined ? { kind: d.kind } : {}),
    ...(d.topic !== undefined ? { topic: d.topic ?? null } : {}),
    ...(d.priority !== undefined ? { priority: d.priority ?? null } : {}),
    ...(d.aiSummary !== undefined ? { aiSummary: d.aiSummary ?? null } : {}),
    ...(d.relatedIds !== undefined ? { relatedIds: [...d.relatedIds] } : {}),
    ...(d.digestUpdatedAt !== undefined ? { digestUpdatedAt: d.digestUpdatedAt ?? null } : {}),
    ...(d.contributors !== undefined ? { contributors: [...d.contributors] } : {}),
    ...(d.messageCount !== undefined ? { messageCount: d.messageCount } : {}),
    ...(d.evidenceCount !== undefined ? { evidenceCount: d.evidenceCount } : {}),
    ...(d.resolutionNotePreview !== undefined ? { resolutionNotePreview: d.resolutionNotePreview ?? null } : {}),
    ...(d.resolvedCommit !== undefined ? { resolvedCommit: d.resolvedCommit ?? null } : {}),
    createdAt: d.createdAt, updatedAt: d.updatedAt, message: d.message, pageTitle: d.pageTitle || null,
    diagnostics: d.diagnostics ?? null,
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
  filter: { readonly appId?: string; readonly status?: string; readonly kind?: string; readonly limit?: number } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<CloudFeedbackSummaryLite[]> {
  const params = new URLSearchParams();
  if (filter.appId?.trim()) params.set('appId', filter.appId.trim());
  if (filter.status?.trim()) params.set('status', filter.status.trim());
  if (filter.kind?.trim()) params.set('kind', filter.kind.trim());
  if (filter.limit !== undefined) params.set('limit', String(filter.limit));
  const qs = params.toString();
  const res = await fetchImpl(`${baseUrl.trim().replace(/\/+$/, '')}/v1/admin/feedback${qs ? `?${qs}` : ''}`, {
    headers: { Authorization: `Bearer ${adminToken.trim()}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`List cloud feedback failed with HTTP ${res.status}`);
  const data = (await res.json()) as { items?: unknown[] };
  return (Array.isArray(data.items) ? data.items : []).map(normalizeCloudFeedbackSummary).filter((x): x is CloudFeedbackSummaryLite => x !== null);
}

export interface DaemonReconcilerOptions {
  readonly store: DaemonStoreApi; readonly inbox: InboxAdminClient | null; readonly homeDir: string;
  readonly appId?: string; readonly resolveRepoRoot?: (appId: string) => string | null;
  readonly listCloudFeedback?: (filter?: { readonly appId?: string; readonly status?: string; readonly kind?: string; readonly limit?: number }) => Promise<readonly { readonly id: string; readonly appId: string; readonly status: string; readonly kind?: FeedbackKind }[]>;
  readonly rexBin?: string | null; readonly rexGraceMs?: number;
  readonly execCmd?: ExecCmdFn; readonly logger?: DaemonLogger; readonly nowFn?: () => number;
  readonly baseBackoffMs?: number; readonly onIncident?: SelfHealIncidentHandler;
  readonly costSyncIntervalMs?: number; readonly enableCostSync?: boolean;
  readonly aggregateCostsImpl?: AggregateCostsFn;
  readonly isWorkerActive?: (workOrderId: string) => boolean;
}

export interface FlushOutboxResult {
  readonly processed: number; readonly delivered: number; readonly retried: number; readonly dead: number;
}
export interface ReconcileCycleResult {
  readonly outbox: FlushOutboxResult; readonly cloudConverged: number; readonly rexConverged: number; readonly worktreesCleaned: number;
  readonly orphanedWorkersDemoted?: number;
  readonly costsSynced?: number;
}

export class DaemonReconciler {
  private readonly opts: DaemonReconcilerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private didInitialCostBackfill = false;
  private lastCostSyncAtMs = -Infinity;

  constructor(options: DaemonReconcilerOptions) { this.opts = options; }

  async flushOutboxOnce(limit = 50): Promise<FlushOutboxResult> {
    const { store, inbox, logger } = this.opts;
    if (!inbox || !store.listDueOutbox) return { processed: 0, delivered: 0, retried: 0, dead: 0 };
    const nowFn = this.opts.nowFn ?? Date.now;
    const due = store.listDueOutbox(new Date(nowFn()).toISOString(), limit);
    let [delivered, retried, dead] = [0, 0, 0];
    for (const row of due) {
      const res = await deliverCloudOutboxPayload(inbox, row.threadId, row.action, row.payload);
      if (res.ok) {
        store.markOutboxDone?.(row.id);
        delivered += 1;
      } else {
        const delayMs = computeOutboxBackoffMs(row.attempts + 1, this.opts.baseBackoffMs);
        const updated = store.markOutboxRetry?.(row.id, new Date(nowFn() + delayMs).toISOString(), res.error) ?? null;
        if (updated?.status === 'dead') {
          dead += 1;
          logger?.error('Cloud outbox entry exhausted retries and marked dead', {
            outboxId: row.id, workOrderId: row.workOrderId, threadId: row.threadId, action: row.action, error: res.error,
          });
          const wo = store.getWorkOrder(row.workOrderId);
          emitSelfHealIncident(this.opts.onIncident, {
            kind: 'outbox_dead', appId: wo?.appId ?? this.opts.appId ?? 'unknown',
            workOrderId: row.workOrderId, threadId: row.threadId, title: wo?.title ?? null,
            error: `Cloud outbox ${row.action} exhausted ${row.maxAttempts} retries: ${res.error}`,
          }, logger);
        } else {
          retried += 1;
          logger?.warn('Cloud outbox retry scheduled', {
            outboxId: row.id, workOrderId: row.workOrderId, threadId: row.threadId, attempts: (updated?.attempts ?? row.attempts + 1), delayMs, error: res.error,
          });
        }
      }
    }
    return { processed: due.length, delivered, retried, dead };
  }

  async reconcileCloudClosedStatus(): Promise<number> {
    const { store, appId, listCloudFeedback, logger } = this.opts;
    if (!listCloudFeedback) return 0;
    const openWorkOrders = store.listWorkOrders(appId ? { appId } : {}).filter(wo => wo.status !== 'shipped' && wo.status !== 'dropped');
    if (openWorkOrders.length === 0) return 0;

    let resolvedItems: readonly { readonly id: string; readonly appId: string; readonly status: string; readonly kind?: FeedbackKind }[];
    let wontfixItems: readonly { readonly id: string; readonly appId: string; readonly status: string; readonly kind?: FeedbackKind }[];
    let needsInfoItems: readonly { readonly id: string; readonly appId: string; readonly status: string; readonly kind?: FeedbackKind }[] = [];
    let requirementItems: readonly { readonly id: string; readonly appId: string; readonly status: string; readonly kind?: FeedbackKind }[] = [];
    try {
      [resolvedItems, wontfixItems] = await Promise.all([
        listCloudFeedback({ ...(appId ? { appId } : {}), status: 'resolved', limit: 200 }),
        listCloudFeedback({ ...(appId ? { appId } : {}), status: 'wontfix', limit: 200 }),
      ]);
      [needsInfoItems, requirementItems] = await Promise.all([
        listCloudFeedback({ ...(appId ? { appId } : {}), status: 'needs_info', limit: 200 }).catch(() => []),
        listCloudFeedback({ ...(appId ? { appId } : {}), kind: 'requirement', limit: 200 }).catch(() => []),
      ]);
    } catch (err) {
      logger?.warn('Reconciler skipped cloud status convergence (cloud unreachable)', { error: errMsg(err) });
      return 0;
    }

    const resolvedIds = new Set(resolvedItems.map(it => it.id));
    const wontfixIds = new Set(wontfixItems.map(it => it.id));
    const needsInfoIds = new Set(needsInfoItems.filter(it => it.status === 'needs_info' && it.kind !== 'requirement').map(it => it.id));
    const requirementIds = new Set(
      requirementItems.filter(it => it.kind === 'requirement' && it.status !== 'resolved' && it.status !== 'wontfix').map(it => it.id),
    );
    const pendingOutboxWoIds = new Set(
      (store.listOutbox?.({ status: 'pending' }) ?? []).filter(r => r.action === 'update_status').map(r => r.workOrderId),
    );

    let converged = 0;
    for (const wo of openWorkOrders) {
      if (pendingOutboxWoIds.has(wo.id)) continue;
      const tids = collectWorkOrderThreadIds(wo);
      if (tids.length === 0) continue;
      const primaryTid = resolvePrimaryThreadId(wo)!;
      const closedTarget: WorkOrderStatus | null = resolvedIds.has(primaryTid) ? 'shipped'
        : wontfixIds.has(primaryTid) ? 'dropped'
          : (tids.every(tid => resolvedIds.has(tid) || wontfixIds.has(tid))
            ? (tids.some(tid => resolvedIds.has(tid)) ? 'shipped' : 'dropped')
            : null);
      if (closedTarget) {
        store.upsertWorkOrder({
          id: wo.id, appId: wo.appId, title: wo.title, status: closedTarget, track: wo.track,
          ...(closedTarget === 'shipped' ? { workerError: null } : {}),
        });
        converged += 1;
        logger?.info('Reconciled local WorkOrder status from cloud', { workOrderId: wo.id, status: closedTarget });
        continue;
      }
      if (requirementIds.has(primaryTid) && !this.opts.isWorkerActive?.(wo.id)) {
        if (wo.kind !== 'requirement' || wo.status !== 'collected') {
          store.upsertWorkOrder({
            id: wo.id, appId: wo.appId, title: wo.title, kind: 'requirement', status: 'collected', track: 'C', workerError: null,
          });
          converged += 1;
          logger?.info('Reconciled local WorkOrder to collected requirement from cloud', { workOrderId: wo.id });
        }
        continue;
      }
      if (wo.status === 'collected' || wo.kind === 'requirement') continue;
      if (wo.status !== 'needs_info' && !this.opts.isWorkerActive?.(wo.id) && needsInfoIds.has(primaryTid)) {
        store.upsertWorkOrder({
          id: wo.id, appId: wo.appId, title: wo.title, status: 'needs_info', track: wo.track,
        });
        converged += 1;
        logger?.info('Reconciled local WorkOrder status from cloud', { workOrderId: wo.id, status: 'needs_info' });
      }
    }
    return converged;
  }

  async reconcileClosedWorktrees(): Promise<number> {
    const { store, appId, homeDir, resolveRepoRoot, logger } = this.opts;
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
      const res = await cleanupWorktreeIfSafe({
        homeDir, repoRoot, worktreePath: wo.worktreePath!, branchName: sanitizeWorktreeBranch(wo.id), execCmd, logger,
      });
      if (res.cleaned) {
        store.upsertWorkOrder({ id: wo.id, appId: wo.appId, title: wo.title, status: wo.status, track: wo.track, worktreePath: null });
        cleaned += 1;
      }
    }
    return cleaned;
  }

  async reconcileRexWorkOrders(): Promise<number> {
    const { store, appId, homeDir, resolveRepoRoot, inbox, logger } = this.opts;
    const execCmd = this.opts.execCmd ?? defaultExecCmd;
    const rexOwned = store.listOpenWorkOrders(appId).filter(wo => wo.sessionRef?.startsWith('block:') && (
      wo.status === 'in_progress' || (wo.manualControl && (wo.status === 'needs_info' || wo.status === 'ready_review'))
    ));
    if (rexOwned.length === 0) return 0;

    const rexBin = this.opts.rexBin !== undefined ? this.opts.rexBin : resolveRexBinary(homeDir);
    let liveBlockIds: Set<string> | null | undefined;
    const getLiveBlockIds = async (): Promise<Set<string> | null> => {
      if (liveBlockIds !== undefined) return liveBlockIds;
      liveBlockIds = rexBin ? await listAllLiveRexBlockIds(rexBin, execCmd) : null;
      return liveBlockIds;
    };

    const nowMs = (this.opts.nowFn ?? Date.now)();
    const graceMs = Math.max(0, this.opts.rexGraceMs ?? DEFAULT_REX_DEAD_GRACE_MS);
    let converged = 0;

    for (const wo of rexOwned) {
      const repoRoot = resolveRepoRoot?.(wo.appId) ?? null;
      const branchName = sanitizeWorktreeBranch(wo.id);
      const managedWt = resolveWorktreePath(homeDir, wo.appId, wo.id);
      const effectiveWt = wo.worktreePath && existsSync(wo.worktreePath)
        ? wo.worktreePath
        : (existsSync(managedWt) ? managedWt : null);

      let wtDirty = false;
      if (effectiveWt) {
        const st = await execCmd('git', ['status', '--porcelain'], { cwd: effectiveWt })
          .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
        wtDirty = st.exitCode !== 0 || st.stdout.trim().length > 0;
      }
      let branchSha: string | null = null;
      if (repoRoot && existsSync(repoRoot)) {
        const br = await execCmd('git', ['rev-parse', '--verify', branchName], { cwd: repoRoot })
          .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
        branchSha = br.exitCode === 0 ? (br.stdout.trim() || null) : null;
      }

      if (
        wo.status === 'in_progress' && repoRoot
        && existsSync(repoRoot)
        && !isRepoShipLockHeld(repoRoot, homeDir)
        && !wtDirty
        && await isWorkOrderMergedIntoMain(repoRoot, wo.id, branchSha, execCmd)
      ) {
        if (isRepoShipLockHeld(repoRoot, homeDir)) continue;
        const latestBeforeClose = store.getWorkOrder(wo.id);
        if (!latestBeforeClose || latestBeforeClose.status !== 'in_progress') continue;
        let cleaned = false;
        if (effectiveWt) {
          cleaned = (await cleanupWorktreeIfSafe({ homeDir, repoRoot, worktreePath: effectiveWt, branchName, execCmd, logger })).cleaned;
        }
        await closeWorkOrderAndSyncCloud({
          store,
          workOrderId: wo.id,
          fallbackWorkOrder: latestBeforeClose,
          status: 'shipped',
          worktreePath: cleaned ? null : effectiveWt,
          workerError: null,
          workerSummary: appendNoteOnce(latestBeforeClose.workerSummary, '[检测到分支已合入主分支，自动收敛结单]'),
          inbox,
          updateStatusPayload: { status: 'resolved', resolutionNote: buildAutoConvergeResolutionNote(latestBeforeClose.workerSummary, latestBeforeClose.title) },
          flushNow: Boolean(inbox),
          logger,
          nowFn: this.opts.nowFn,
          baseBackoffMs: this.opts.baseBackoffMs,
        });
        converged += 1;
        logger?.info('Converged manually merged Rex WorkOrder to shipped', { workOrderId: wo.id, branchName, cleaned });
        continue;
      }

      const updatedMs = Date.parse(wo.updatedAt);
      if (Number.isFinite(updatedMs) && nowMs - updatedMs < graceMs) continue;
      const liveIds = await getLiveBlockIds();
      if (liveIds === null || liveIds.has(wo.sessionRef!)) continue;

      let aheadCount = 0;
      if (repoRoot && existsSync(repoRoot) && branchSha) {
        const rev = await execCmd('git', ['rev-list', '--count', `HEAD..${branchName}`], { cwd: repoRoot })
          .catch(() => ({ exitCode: 1, stdout: '0', stderr: '' }));
        aheadCount = Number.parseInt(rev.stdout.trim(), 10) || 0;
      }
      const latestBeforeDemote = store.getWorkOrder(wo.id);
      if (!latestBeforeDemote || latestBeforeDemote.status !== wo.status || latestBeforeDemote.sessionRef !== wo.sessionRef) {
        continue;
      }
      if (latestBeforeDemote.manualControl) {
        store.upsertWorkOrder({
          id: wo.id, appId: wo.appId, title: latestBeforeDemote.title, track: wo.track, status: 'needs_human',
          sessionRef: null, workerError: 'Rex 接管窗口已关闭，请恢复接管或确认交还自动开发。',
        });
        converged += 1;
        continue;
      }
      const nextSessionRef = latestBeforeDemote.acpSessionId ?? null;
      if (!wtDirty && aheadCount > 0) {
        const note = `[Rex 接管窗口已关闭；检测到分支 ${branchName} 有 ${aheadCount} 笔干净提交，已自动转为待验收可上线]`;
        store.upsertWorkOrder({
          id: latestBeforeDemote.id, appId: latestBeforeDemote.appId, title: latestBeforeDemote.title, status: 'ready_review', track: latestBeforeDemote.track,
          sessionRef: nextSessionRef, worktreePath: effectiveWt, workerError: null,
          workerSummary: appendNoteOnce(latestBeforeDemote.workerSummary, note),
        });
        converged += 1;
        logger?.info('Demoted dead Rex WorkOrder with clean commits to ready_review', { workOrderId: wo.id, aheadCount, worktreePath: effectiveWt });
      } else {
        const partial = wtDirty && effectiveWt ? await capturePartialWorktreeSummary(effectiveWt, execCmd) : null;
        const err = wtDirty
          ? 'Rex 接管窗口已关闭，worktree 存在未提交改动，请重新接管提交后上线'
          : 'Rex 接管窗口已关闭，尚未检测到待合入提交，请重新接管或重跑';
        store.upsertWorkOrder({
          id: latestBeforeDemote.id, appId: latestBeforeDemote.appId, title: latestBeforeDemote.title, status: 'needs_human', track: latestBeforeDemote.track,
          sessionRef: nextSessionRef, worktreePath: effectiveWt, workerError: err,
          ...(partial ? { workerSummary: appendNoteOnce(latestBeforeDemote.workerSummary, partial) } : {}),
        });
        converged += 1;
        logger?.info('Demoted dead Rex WorkOrder to needs_human', { workOrderId: wo.id, wtDirty, aheadCount, worktreePath: effectiveWt });
      }
    }
    return converged;
  }

  async reconcileOrphanedWorkers(): Promise<number> {
    const { store, appId, homeDir, resolveRepoRoot, isWorkerActive, logger } = this.opts;
    if (!isWorkerActive) return 0;
    const execCmd = this.opts.execCmd ?? defaultExecCmd;
    const filterBase = appId ? { appId } : {};
    const candidates = [
      ...store.listWorkOrders({ ...filterBase, status: 'in_progress' }),
      ...store.listWorkOrders({ ...filterBase, status: 'verifying' }),
    ].filter(wo => !wo.manualControl && !wo.sessionRef?.startsWith('block:'));
    if (candidates.length === 0) return 0;

    const nowMs = (this.opts.nowFn ?? Date.now)();
    const graceMs = Math.max(0, this.opts.rexGraceMs ?? DEFAULT_REX_DEAD_GRACE_MS);
    let demoted = 0;

    for (const wo of candidates) {
      if (isWorkerActive(wo.id) || getLiveSidecarWorker(homeDir, wo.id) !== null) continue;
      const updatedMs = Date.parse(wo.updatedAt);
      if (Number.isFinite(updatedMs) && nowMs - updatedMs < graceMs) continue;

      const latest = store.getWorkOrder(wo.id);
      if (!latest || (latest.status !== 'in_progress' && latest.status !== 'verifying')) continue;
      if (latest.manualControl || latest.sessionRef?.startsWith('block:') || isWorkerActive(latest.id) || getLiveSidecarWorker(homeDir, latest.id) !== null) continue;

      const managedWt = resolveWorktreePath(homeDir, latest.appId, latest.id);
      const effectiveWt = latest.worktreePath && existsSync(latest.worktreePath)
        ? latest.worktreePath
        : (existsSync(managedWt) ? managedWt : null);
      const partial = effectiveWt ? await capturePartialWorktreeSummary(effectiveWt, execCmd) : null;
      const latestBeforeDemote = store.getWorkOrder(wo.id);
      if (!latestBeforeDemote || (latestBeforeDemote.status !== 'in_progress' && latestBeforeDemote.status !== 'verifying')) continue;
      if (
        latestBeforeDemote.manualControl || latestBeforeDemote.sessionRef?.startsWith('block:')
        || isWorkerActive(latestBeforeDemote.id)
        || getLiveSidecarWorker(homeDir, latestBeforeDemote.id) !== null
      ) continue;
      const latestUpdatedMs = Date.parse(latestBeforeDemote.updatedAt);
      const checkNowMs = (this.opts.nowFn ?? Date.now)();
      if (Number.isFinite(latestUpdatedMs) && checkNowMs - latestUpdatedMs < graceMs) continue;

      const err = '独立 Worker 进程意外退出（未写入终态），已自动转交人工或自愈处理';
      store.upsertWorkOrder({
        id: latestBeforeDemote.id, appId: latestBeforeDemote.appId, title: latestBeforeDemote.title, status: 'needs_human', track: latestBeforeDemote.track,
        worktreePath: effectiveWt,
        workerError: err,
        ...(partial ? { workerSummary: appendNoteOnce(latestBeforeDemote.workerSummary, partial) } : {}),
      });
      demoted += 1;
      logger?.warn('Demoted orphaned inactive ACP WorkOrder to needs_human', {
        workOrderId: latestBeforeDemote.id, previousStatus: latestBeforeDemote.status, worktreePath: effectiveWt,
      });
      emitSelfHealIncident(this.opts.onIncident, {
        kind: 'worker_failed',
        appId: latestBeforeDemote.appId,
        workOrderId: latestBeforeDemote.id,
        threadId: resolvePrimaryThreadId(latestBeforeDemote),
        title: latestBeforeDemote.title,
        targetRepoRoot: resolveRepoRoot?.(latestBeforeDemote.appId) ?? null,
        worktreePath: effectiveWt,
        acpSessionId: latestBeforeDemote.acpSessionId,
        accountSlot: latestBeforeDemote.accountSlot,
        workerModel: latestBeforeDemote.workerModel,
        error: err,
      }, logger);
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

  async reconcileOnce(): Promise<ReconcileCycleResult> {
    if (this.running) return { outbox: { processed: 0, delivered: 0, retried: 0, dead: 0 }, cloudConverged: 0, rexConverged: 0, worktreesCleaned: 0, costsSynced: 0 };
    this.running = true;
    try {
      const outbox = await this.flushOutboxOnce();
      const cloudConverged = await this.reconcileCloudClosedStatus();
      const rexConverged = await this.reconcileRexWorkOrders();
      const orphanedWorkersDemoted = await this.reconcileOrphanedWorkers();
      const worktreesCleaned = await this.reconcileClosedWorktrees();
      const costsSynced = await this.reconcileWorkerCosts();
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

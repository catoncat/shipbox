import { aggregateCosts, type AggregateCostsOptions, type CostReport, type GlobalShipboxConfig } from '@shipbox/core';
import { loadDaemonGlobalConfig } from './env';
import type { DaemonLogger, DaemonStoreApi, WorkOrderRecord } from './types';

const DEFAULT_RECENT_CLOSED_WINDOW_MS = 10 * 60_000;
const MIN_COST_DELTA_CNY = 0.0001;

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const positiveFinite = (v: number | null | undefined): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

export type AggregateCostsFn = (opts?: AggregateCostsOptions) => Promise<CostReport>;

export interface ReconcileWorkerCostsOptions {
  readonly store: DaemonStoreApi;
  readonly homeDir: string;
  readonly appId?: string;
  readonly includeAllClosed?: boolean;
  readonly recentClosedWindowMs?: number;
  readonly globalConfig?: GlobalShipboxConfig;
  readonly nowFn?: () => number;
  readonly logger?: DaemonLogger;
  readonly aggregateCostsImpl?: AggregateCostsFn;
}

export interface ResolveAgySessionCostOptions {
  readonly homeDir: string;
  readonly globalConfig?: GlobalShipboxConfig;
  readonly logger?: DaemonLogger;
  readonly aggregateCostsImpl?: AggregateCostsFn;
}

function isClosedOrder(wo: WorkOrderRecord): boolean {
  return wo.status === 'shipped' || wo.status === 'dropped';
}

export async function resolveAgySessionCostCny(
  sessionId: string | null | undefined,
  opts: ResolveAgySessionCostOptions,
): Promise<number | null> {
  const clean = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!clean) return null;
  try {
    const aggFn = opts.aggregateCostsImpl ?? aggregateCosts;
    const config = opts.globalConfig ?? loadDaemonGlobalConfig(false);
    const report = await aggFn({
      config,
      agents: ['agy', 'amp'],
      sessionIds: [clean],
      includeChildren: true,
      adapters: { agy: { homeDir: opts.homeDir } },
    });
    const row = report.sessions.find(s => s.sessionId === clean);
    const cny = positiveFinite(row?.cny);
    return cny > 0 ? round4(cny) : null;
  } catch (err) {
    opts.logger?.warn('Failed to resolve AGY transcript cost for session', {
      sessionId: clean,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function reconcileWorkOrderTranscriptCosts(opts: ReconcileWorkerCostsOptions): Promise<number> {
  const nowMs = (opts.nowFn ?? Date.now)();
  const recentWindowMs = Math.max(0, opts.recentClosedWindowMs ?? DEFAULT_RECENT_CLOSED_WINDOW_MS);
  const allOrders = opts.store.listWorkOrders(opts.appId ? { appId: opts.appId } : undefined);
  const candidates = allOrders.filter(wo => {
    const sid = wo.acpSessionId?.trim();
    if (!sid) return false;
    if (!isClosedOrder(wo)) return true;
    if (opts.includeAllClosed || wo.workerCostCny === null || wo.workerCostCny === undefined) return true;
    const updatedMs = Date.parse(wo.updatedAt);
    return Number.isFinite(updatedMs) && nowMs - updatedMs <= recentWindowMs;
  });
  if (candidates.length === 0) return 0;

  const sessionIds = [...new Set(candidates.map(wo => wo.acpSessionId!.trim()))];
  let report: CostReport;
  try {
    const aggFn = opts.aggregateCostsImpl ?? aggregateCosts;
    const config = opts.globalConfig ?? loadDaemonGlobalConfig(false);
    report = await aggFn({
      config,
      agents: ['agy', 'amp'],
      sessionIds,
      includeChildren: true,
      adapters: { agy: { homeDir: opts.homeDir } },
    });
  } catch (err) {
    opts.logger?.warn('Failed to reconcile WorkOrder transcript costs', {
      sessionCount: sessionIds.length,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }

  const bySession = new Map<string, number>();
  for (const row of report.sessions) {
    const cny = positiveFinite(row.cny);
    if (cny > 0) bySession.set(row.sessionId, round4(cny));
  }
  if (bySession.size === 0) return 0;

  let updated = 0;
  for (const wo of candidates) {
    const transcriptCny = bySession.get(wo.acpSessionId!.trim());
    if (transcriptCny === undefined) continue;
    const prev = positiveFinite(wo.workerCostCny);
    const next = round4(Math.max(prev, transcriptCny));
    if (next <= prev + MIN_COST_DELTA_CNY) continue;
    if (opts.store.updateWorkOrderCost) {
      if (opts.store.updateWorkOrderCost(wo.id, next)) updated += 1;
    } else {
      opts.store.upsertWorkOrder({
        id: wo.id, appId: wo.appId, title: wo.title, status: wo.status, track: wo.track,
        workerCostCny: next,
      });
      updated += 1;
    }
  }
  if (updated > 0) {
    opts.logger?.info('Synced WorkOrder workerCostCny from AGY transcripts', {
      updated,
      scannedSessions: sessionIds.length,
    });
  }
  return updated;
}

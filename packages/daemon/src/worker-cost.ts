import { aggregateCosts, isAmpThreadId, readAmpCredits, type AggregateCostsOptions, type CostReport, type GlobalShipboxConfig } from '@shipbox/core';
import { errMsg, loadDaemonGlobalConfig } from './env';
import { findHandoffMessages, isRexContextBloated, pricePrompts } from './prompt-cost';
import type { DaemonLogger, DaemonStoreApi, WorkOrderRecord } from './types';

const WARNED_BLOATED_PROMPTS = new Set<number>();

const DEFAULT_RECENT_CLOSED_WINDOW_MS = 10 * 60_000;
/** A handoff is sent just before its run is claimed. Its session can take some seconds to start. */
const HANDOFF_LEAD_MS = 60_000;
const HANDOFF_WAIT_MS = 5 * 60_000;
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

function isClosedOrder(wo: WorkOrderRecord): boolean {
  return wo.status === 'shipped' || wo.status === 'dropped';
}

export async function reconcileWorkOrderTranscriptCosts(opts: ReconcileWorkerCostsOptions): Promise<number> {
  const nowMs = (opts.nowFn ?? Date.now)();
  const recentWindowMs = Math.max(0, opts.recentClosedWindowMs ?? DEFAULT_RECENT_CLOSED_WINDOW_MS);
  const ledger = opts.store.promptLedger;
  const posted = new Set<string>();
  const config = opts.globalConfig ?? loadDaemonGlobalConfig(false, opts.homeDir);
  const handoffs = ledger.unlinkedHandoffs(opts.includeAllClosed ? 0 : nowMs - recentWindowMs, opts.appId);
  if (handoffs.length) {
    const messages = await findHandoffMessages(handoffs[0]!.start - HANDOFF_LEAD_MS, opts.homeDir, config);
    for (const run of handoffs) {
      messages.some(m => m.orderId === run.orderId && m.at >= run.start - HANDOFF_LEAD_MS && m.at <= run.start + HANDOFF_WAIT_MS
        && ledger.linkHandoff(run.runId, m));
    }
  }
  const prompts = ledger.recent(nowMs - recentWindowMs, nowMs, opts.appId, opts.includeAllClosed);
  if (prompts.length) {
    const { amounts, handedOver, unread } = await pricePrompts(prompts, opts.homeDir, config);
    for (const p of prompts) {
      if (unread.has(p.sessionId)) {
        opts.logger?.warn('Cannot read the Amp thread of a work order; its cost stays unknown until it can be read', {
          workOrderId: p.orderId, sessionId: p.sessionId,
        });
        continue;
      }
      const end = handedOver.get(p);
      if (p.follows) ledger.scanned(p.id, nowMs, end);
      const amount = amounts.get(p);
      const changed = ledger.post(p.id, amount);
      if (changed) posted.add(p.orderId);
      if (p.follows && !p.closed && amount && isRexContextBloated(amount.turns, amount.cny) && !WARNED_BLOATED_PROMPTS.has(p.id)) {
        WARNED_BLOATED_PROMPTS.add(p.id);
        opts.logger?.warn('Rex takeover session context bloat detected; consider /compact or a fresh session', {
          workOrderId: p.orderId,
          sessionId: p.sessionId,
          model: amount.model ?? null,
          turns: amount.turns,
          costCny: amount.cny,
          cnyPerTurn: amount.turns > 0 ? round4(amount.cny / amount.turns) : null,
        });
      }
      // Amp can add the machine time some minutes late, so read once more before leaving a closed window.
      const settling = p.closed && ((p.scannedMs ?? 0) <= p.end || nowMs - p.end > recentWindowMs - 60_000);
      if (isAmpThreadId(p.sessionId) && (changed || settling || p.billedUsd === null)) {
        const usd = await readAmpCredits(p.sessionId, p.start, end ?? p.end).catch(error => {
          opts.logger?.warn('Cannot read Amp credits', { workOrderId: p.orderId, sessionId: p.sessionId, error: errMsg(error) });
          return null;
        });
        if (usd !== null) ledger.setBilled(p.id, usd);
      }
    }
  }
  let updated = posted.size;
  const allOrders = opts.store.listWorkOrders();
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const wo of allOrders) {
    const sid = wo.acpSessionId?.trim();
    if (!sid) continue;
    if (seen.has(sid)) shared.add(sid);
    seen.add(sid);
  }
  const candidates = allOrders.filter(wo => {
    const sid = wo.acpSessionId?.trim();
    if (!sid || shared.has(sid) || (opts.appId && wo.appId !== opts.appId)) return false;
    // A restart must not rewrite the amount of an order that closed long ago.
    if (isClosedOrder(wo)) {
      const updatedMs = Date.parse(wo.updatedAt);
      if (!Number.isFinite(updatedMs) || nowMs - updatedMs > recentWindowMs) return false;
    }
    if (wo.createdAt < ledger.cutoff || ledger.tracked(wo.id)) return false;
    // CLI workers publish the session id before posting their run cost. A whole-session
    // total would be counted again on receipt, and may span several paid retries.
    return !opts.store.runs.list(wo.id).some(run =>
      (run.ownerKind === 'acp' || run.ownerKind === 'sidecar')
      && (run.endedAt === null || (run.acpSessionId?.trim() === sid && run.costCny !== null)));
  });
  if (candidates.length === 0) return updated;

  const sessionIds = [...new Set(candidates.map(wo => wo.acpSessionId!.trim()))];
  let report: CostReport;
  try {
    const aggFn = opts.aggregateCostsImpl ?? aggregateCosts;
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
    return updated;
  }

  const bySession = new Map<string, number>();
  for (const row of report.sessions) {
    const cny = positiveFinite(row.cny);
    if (cny > 0) bySession.set(row.sessionId, round4(cny));
  }
  if (bySession.size === 0) return updated;

  for (const wo of candidates) {
    const transcriptCny = bySession.get(wo.acpSessionId!.trim());
    if (transcriptCny === undefined) continue;
    const prev = positiveFinite(wo.workerCostCny);
    const next = round4(Math.max(prev, transcriptCny));
    if (next <= prev + MIN_COST_DELTA_CNY) continue;
    const written = opts.store.atomic(() => {
      const current = opts.store.getWorkOrder(wo.id);
      if (!current || current.executionEpoch !== wo.executionEpoch || current.acpSessionId !== wo.acpSessionId
        || current.workerCostCny !== wo.workerCostCny || ledger.tracked(wo.id)) return false;
      return opts.store.updateWorkOrderCost(wo.id, next);
    });
    if (written) updated += 1;
  }
  if (updated > 0) {
    opts.logger?.info('Synced WorkOrder workerCostCny from AGY transcripts', {
      updated,
      scannedSessions: sessionIds.length,
    });
  }
  return updated;
}

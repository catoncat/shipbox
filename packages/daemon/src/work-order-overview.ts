import type {
  InboxLeadBucket,
  InboxOverviewHighlight,
  InboxOverviewStats,
  WorkOrderEventKind,
  WorkOrderMetrics,
  WorkOrderRecord,
  WorkOrderStatus,
} from './types';

export interface WorkOrderTransitionInput {
  readonly existing: {
    readonly status: string;
    readonly manualControl?: boolean;
    readonly acpSessionId: string | null;
    readonly sessionRef: string | null;
    readonly workerError: string | null;
    readonly workerCostCny: number | null;
    readonly triageCostCny: number | null;
  } | null;
  readonly next: {
    readonly status: WorkOrderStatus;
    readonly manualControl?: boolean;
    readonly title: string;
    readonly acpSessionId: string | null;
    readonly sessionRef: string | null;
    readonly workerModel: string | null;
    readonly triageModel: string | null;
    readonly accountSlot: number | null;
    readonly workerCostCny: number | null;
    readonly triageCostCny: number | null;
    readonly workerSummary: string | null;
    readonly workerError: string | null;
    readonly triageReason: string | null;
  };
}

export interface PendingWorkOrderEvent {
  readonly kind: WorkOrderEventKind;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
  readonly model: string | null;
  readonly accountSlot: number | null;
  readonly costCny: number | null;
  readonly acpSessionId: string | null;
  readonly summary: string | null;
  readonly error: string | null;
}

export const clipHistoryText = (raw: string | null | undefined, max = 220): string | null => {
  if (!raw) return null;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
};

export function extractConciseResolution(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const text = raw.trim();
  if (!text) return null;
  const userSummaryMatch = /(?:^|\n)\s*USER_SUMMARY\s*[:：]\s*([^\n][\s\S]*?)(?:\n\s*(?:git status:|workerCostCny:|\[已合入|\[无需改代码|\[自动部署|\[待人工|###)|$)/i.exec(text);
  if (userSummaryMatch?.[1]) {
    return clipHistoryText(userSummaryMatch[1].replace(/^已上线[:：]\s*/, ''), 240);
  }
  const headingMatch = /(?:^|\n)###\s*(?:更新说明|用户说明)[^\n]*\n+([^\n#][\s\S]*?)(?:\n\s*(?:###|git status:|workerCostCny:|\[)|$)/i.exec(text);
  if (headingMatch?.[1]) {
    return clipHistoryText(headingMatch[1].replace(/^\s*[-*]\s+/, ''), 240);
  }
  const stripped = text
    .replace(/\ngit status:[\s\S]*$/i, '')
    .replace(/\nworkerCostCny:\s*¥[\d.]+/gi, '')
    .replace(/\[(?:已合入主分支|无需改代码|自动部署失败|待人工合入)[^\]]*\]/g, '')
    .replace(/\[([^\]]+)\]\(file:\/\/[^)]+\)/g, '$1')
    .replace(/###\s+[^\n]+/g, '')
    .replace(/[*`]+/g, '')
    .trim();
  const firstPara = stripped.split(/\n{2,}/).find(p => p.trim().length > 0);
  return clipHistoryText(firstPara?.replace(/^\s*[-*]\s+/, ''), 200);
}

const isClosedStatus = (status: string): boolean => status === 'shipped' || status === 'dropped';
const isRunningStatus = (status: string): boolean => status === 'queued' || status === 'in_progress' || status === 'verifying';

const costDelta = (next: number | null, prev: number | null): number | null => {
  if (next === null || !Number.isFinite(next) || next <= 0) return null;
  const delta = prev !== null && Number.isFinite(prev) && prev > 0 ? next - prev : next;
  return delta > 0.00001 ? Math.round(delta * 10_000) / 10_000 : null;
};

/** Classify an upsertWorkOrder write into an optional append-only work_order_events row. */
export function classifyWorkOrderTransition(input: WorkOrderTransitionInput): PendingWorkOrderEvent | null {
  const { existing, next } = input;
  if (!existing) {
    return {
      kind: 'created',
      fromStatus: null,
      toStatus: next.status,
      model: next.workerModel ?? next.triageModel,
      accountSlot: next.accountSlot,
      costCny: costDelta(next.triageCostCny, null),
      acpSessionId: next.acpSessionId,
      summary: clipHistoryText(next.triageReason || next.title, 240),
      error: clipHistoryText(next.workerError, 240),
    };
  }
  const wDelta = costDelta(next.workerCostCny, existing.workerCostCny);
  const tDelta = costDelta(next.triageCostCny, existing.triageCostCny);

  if (next.manualControl && !existing.manualControl) {
    return {
      kind: 'rex_attached', fromStatus: existing.status, toStatus: next.status,
      model: next.workerModel, accountSlot: next.accountSlot, costCny: null,
      acpSessionId: next.acpSessionId, summary: next.sessionRef, error: null,
    };
  }

  if (existing.status !== next.status) {
    let kind: WorkOrderEventKind = 'status_changed';
    if (next.status === 'shipped') kind = 'shipped';
    else if (next.status === 'dropped') kind = 'dropped';
    else if (isClosedStatus(existing.status) && !isClosedStatus(next.status)) kind = 'reopened';
    else if (existing.status === 'needs_info' && isRunningStatus(next.status)) kind = 'followup_started';
    else if (!isRunningStatus(existing.status) && isRunningStatus(next.status)) kind = 'run_started';
    else if (next.status === 'needs_info') kind = 'needs_info';
    else if (next.status === 'ready_review') kind = next.workerError ? 'ship_failed' : 'ready_review';
    else if (next.status === 'needs_human') kind = next.workerError ? 'run_failed' : 'status_changed';
    else if (existing.status === 'queued' && next.status === 'in_progress') return null;

    const summary = next.status === 'shipped' || next.status === 'ready_review'
      ? extractConciseResolution(next.workerSummary)
      : kind === 'reopened' || kind === 'followup_started' || next.status === 'needs_info'
        ? clipHistoryText(next.triageReason, 240)
        : null;
    return {
      kind,
      fromStatus: existing.status,
      toStatus: next.status,
      model: next.workerModel ?? next.triageModel,
      accountSlot: next.accountSlot,
      costCny: wDelta ?? tDelta,
      acpSessionId: next.acpSessionId,
      summary,
      error: clipHistoryText(next.workerError, 240),
    };
  }

  if (next.acpSessionId && next.acpSessionId !== existing.acpSessionId) {
    return {
      kind: 'run_started',
      fromStatus: existing.status,
      toStatus: next.status,
      model: next.workerModel,
      accountSlot: next.accountSlot,
      costCny: wDelta,
      acpSessionId: next.acpSessionId,
      summary: null,
      error: null,
    };
  }

  if (next.workerError && next.workerError !== existing.workerError) {
    return {
      kind: next.status === 'ready_review' ? 'ship_failed' : 'run_failed',
      fromStatus: existing.status,
      toStatus: next.status,
      model: next.workerModel,
      accountSlot: next.accountSlot,
      costCny: wDelta,
      acpSessionId: next.acpSessionId,
      summary: null,
      error: clipHistoryText(next.workerError, 240),
    };
  }

  if (next.sessionRef?.startsWith('block:') && next.sessionRef !== existing.sessionRef) {
    return {
      kind: 'rex_attached',
      fromStatus: existing.status,
      toStatus: next.status,
      model: next.workerModel,
      accountSlot: next.accountSlot,
      costCny: null,
      acpSessionId: next.acpSessionId,
      summary: next.sessionRef,
      error: null,
    };
  }
  return null;
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0]!;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return Math.round(sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo));
}

const woCost = (wo: WorkOrderRecord): number => {
  const t = typeof wo.triageCostCny === 'number' && Number.isFinite(wo.triageCostCny) && wo.triageCostCny > 0 ? wo.triageCostCny : 0;
  const w = typeof wo.workerCostCny === 'number' && Number.isFinite(wo.workerCostCny) && wo.workerCostCny > 0 ? wo.workerCostCny : 0;
  return t + w;
};

export function computeInboxOverviewStats(
  entries: ReadonlyArray<{ readonly workOrder: WorkOrderRecord; readonly metrics: WorkOrderMetrics }>,
): InboxOverviewStats {
  const shippedLeads: number[] = [];
  const firstShipLeads: number[] = [];
  let shippedCount = 0;
  let openCount = 0;
  let droppedCount = 0;
  let oneShotCount = 0;
  let reworkOrders = 0;
  let totalRounds = 0;
  let totalCostCny = 0;
  let shippedCostSum = 0;
  let shippedWithCost = 0;

  const bucketDefs: Array<{ readonly label: string; readonly maxSec: number; count: number }> = [
    { label: '≤5m', maxSec: 5 * 60, count: 0 },
    { label: '5–15m', maxSec: 15 * 60, count: 0 },
    { label: '15–30m', maxSec: 30 * 60, count: 0 },
    { label: '30–60m', maxSec: 60 * 60, count: 0 },
    { label: '>1h', maxSec: Number.POSITIVE_INFINITY, count: 0 },
  ];

  const highlightPool: InboxOverviewHighlight[] = [];
  for (const { workOrder: wo, metrics: m } of entries) {
    if (wo.status === 'collected') continue;
    const cost = woCost(wo);
    totalCostCny += cost;
    totalRounds += Math.max(1, m.roundCount);
    const hasRework = m.reworkCount > 0 || m.roundCount > 1 || m.retryCount > 0;
    if (hasRework) reworkOrders += 1;

    if (wo.status === 'shipped') {
      shippedCount += 1;
      if (m.reworkCount === 0 && m.retryCount === 0) oneShotCount += 1;
      if (cost > 0) { shippedCostSum += cost; shippedWithCost += 1; }
      if (m.totalLeadSec !== null) {
        shippedLeads.push(m.totalLeadSec);
        const bucket = bucketDefs.find(b => m.totalLeadSec! <= b.maxSec);
        if (bucket) bucket.count += 1;
      }
      if (m.firstShipSec !== null) firstShipLeads.push(m.firstShipSec);
    } else if (wo.status === 'dropped') {
      droppedCount += 1;
    } else {
      openCount += 1;
    }

    if (hasRework || (wo.status === 'shipped' && m.totalLeadSec !== null)) {
      highlightPool.push({
        workOrderId: wo.id,
        appId: wo.appId,
        title: wo.title,
        status: wo.status,
        totalLeadSec: m.totalLeadSec,
        firstShipSec: m.firstShipSec,
        reportedAt: m.reportedAt,
        roundCount: m.roundCount,
        reworkCount: m.reworkCount,
        retryCount: m.retryCount,
        costCny: Math.round(cost * 100) / 100,
      });
    }
  }

  shippedLeads.sort((a, b) => a - b);
  firstShipLeads.sort((a, b) => a - b);
  highlightPool.sort((a, b) =>
    (b.reworkCount - a.reworkCount)
    || (b.roundCount - a.roundCount)
    || (b.retryCount - a.retryCount)
    || ((b.totalLeadSec ?? -1) - (a.totalLeadSec ?? -1))
    || a.workOrderId.localeCompare(b.workOrderId));

  const leadBuckets: InboxLeadBucket[] = bucketDefs.map(b => ({ label: b.label, count: b.count }));
  const avgLeadSec = shippedLeads.length > 0
    ? Math.round(shippedLeads.reduce((acc, v) => acc + v, 0) / shippedLeads.length)
    : null;

  return {
    totalCount: shippedCount + openCount + droppedCount,
    shippedCount,
    openCount,
    droppedCount,
    medianLeadSec: percentile(shippedLeads, 0.5),
    firstShipMedianSec: percentile(firstShipLeads, 0.5),
    p90LeadSec: percentile(shippedLeads, 0.9),
    avgLeadSec,
    oneShotCount,
    oneShotRate: shippedCount > 0 ? Math.round((oneShotCount / shippedCount) * 1000) / 1000 : null,
    reworkOrders,
    totalRounds,
    totalCostCny: Math.round(totalCostCny * 100) / 100,
    avgCostCny: shippedWithCost > 0 ? Math.round((shippedCostSum / shippedWithCost) * 100) / 100 : null,
    leadBuckets,
    highlights: highlightPool.slice(0, 8),
  };
}

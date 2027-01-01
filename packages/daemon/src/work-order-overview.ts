import type { WorkOrderMetrics, WorkOrderRecord } from './types';

export const clipHistoryText = (raw: string | null | undefined, max = 220): string | null => {
  if (!raw) return null;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
};

/** Old runs appended transient delivery errors to the worker's answer, sometimes flattened by history. */
export function cleanDeliverySummary(raw: string | null) {
  if (!raw?.includes('[自动交付暂停：')) return raw;
  return raw.replace(/[ \t\r\n]*\[自动交付暂停：[^\n]*?(?:\](?=\s|$)|$)/gm, '').trim() || null;
}

export function extractConciseResolution(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const text = cleanDeliverySummary(raw)?.trim();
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

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0]!;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return Math.round(sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo));
}

type Entry = { workOrder: WorkOrderRecord & { readonly ownCostCny?: number | null }; metrics: WorkOrderMetrics };

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const money = (amount: number) => Math.round(amount * 100) / 100;

const cost = (wo: Entry['workOrder']) => Math.max(0, wo.triageCostCny ?? 0) + Math.max(0, wo.workerCostCny ?? 0);
const ownCost = (wo: Entry['workOrder']) => typeof wo.ownCostCny === 'number' && Number.isFinite(wo.ownCostCny) ? Math.max(0, wo.ownCostCny) : cost(wo);

function highlight({ workOrder, metrics }: Entry) {
  const { id, appId, title, status, resolutionKind } = workOrder;
  const { totalLeadSec, firstShipSec, reportedAt, roundCount, reworkCount, retryCount } = metrics;
  return {
    workOrderId: id, appId, title, status, resolutionKind, costCny: money(cost(workOrder)), ownCostCny: money(ownCost(workOrder)),
    totalLeadSec, firstShipSec, reportedAt, roundCount, reworkCount, retryCount,
  };
}

export function computeInboxOverviewStats(entries: readonly Entry[]) {
  const rows = entries.filter(e => e.workOrder.status !== 'collected');
  // The historical "shipped" status also covers answers and manual closure.
  const closed = rows.filter(r => r.workOrder.status === 'shipped');
  const deployed = closed.filter(r => r.workOrder.resolutionKind === 'deployed');
  const autoDeployedCount = deployed.filter(e => e.workOrder.triageRoute === 'auto_acp' && e.metrics.firstDispatchedAt !== null).length;
  const assistedDeployedCount = deployed.length - autoDeployedCount;
  const recentDeployments = deployed
    .sort((a, b) => (b.metrics.shippedAt ?? b.workOrder.updatedAt).localeCompare(a.metrics.shippedAt ?? a.workOrder.updatedAt))
    .slice(0, 5)
    .map(({ workOrder: wo, metrics }) => ({
      workOrderId: wo.id, appId: wo.appId, title: wo.title, shippedAt: metrics.shippedAt,
      workerCostCny: wo.workerCostCny, triageCostCny: wo.triageCostCny, ownCostCny: money(ownCost(wo)), proofCount: wo.proof?.screenshots.length ?? 0,
    }));
  const oneShotCount = deployed.filter(r => r.metrics.oneShot).length;
  const droppedCount = rows.filter(r => r.workOrder.status === 'dropped').length;
  const costs = closed.map(r => cost(r.workOrder)).filter(c => c > 0);
  const times = (field: 'totalLeadSec' | 'firstShipSec') =>
    closed.map(r => r.metrics[field]).filter(sec => sec !== null).sort((a, b) => a - b);
  const leads = times('totalLeadSec');
  const ranges = [
    ['≤5m', 300], ['5–15m', 900], ['15–30m', 1800], ['30–60m', 3600], ['>1h', Infinity],
  ] as const;
  let cursor = 0;
  const leadBuckets = ranges.map(([label, limit]) => {
    const start = cursor;
    while (cursor < leads.length && leads[cursor]! <= limit) cursor++;
    return { label, count: cursor - start };
  });
  const highlights = rows
    .filter(({ metrics: m, workOrder }) => m.roundCount > 1 || m.reworkCount || m.retryCount
      || (workOrder.status === 'shipped' && m.totalLeadSec !== null))
    .map(highlight)
    .sort((a, b) => b.reworkCount - a.reworkCount || b.roundCount - a.roundCount || b.retryCount - a.retryCount
      || (b.totalLeadSec ?? -1) - (a.totalLeadSec ?? -1) || a.workOrderId.localeCompare(b.workOrderId))
    .slice(0, 8);

  return {
    totalCount: rows.length,
    shippedCount: closed.length,
    deployedCount: deployed.length,
    autoDeployedCount,
    assistedDeployedCount,
    mergedOnlyCount: closed.filter(r => r.workOrder.resolutionKind === 'merged_only').length,
    answeredCount: closed.filter(r => r.workOrder.resolutionKind === 'answered_no_code').length,
    openCount: rows.length - closed.length - droppedCount,
    droppedCount,
    medianLeadSec: percentile(leads, 0.5),
    firstShipMedianSec: percentile(times('firstShipSec'), 0.5),
    p90LeadSec: percentile(leads, 0.9),
    avgLeadSec: leads.length ? Math.round(sum(leads) / leads.length) : null,
    oneShotCount,
    oneShotRate: deployed.length ? Math.round(oneShotCount / deployed.length * 1000) / 1000 : null,
    reworkOrders: rows.filter(r => r.metrics.reworkCount > 0).length,
    totalRounds: sum(rows.map(r => r.metrics.roundCount)),
    totalCostCny: money(sum(rows.map(r => cost(r.workOrder)))),
    avgCostCny: costs.length ? money(sum(costs) / costs.length) : null,
    totalOwnCostCny: money(sum(rows.map(r => ownCost(r.workOrder)))),
    avgOwnCostCny: costs.length ? money(sum(closed.map(r => ownCost(r.workOrder))) / costs.length) : null,
    leadBuckets, highlights, recentDeployments,
  };
}

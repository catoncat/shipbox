import type { LocalSource } from './delivery-source';
import type { FeedbackKind } from '@shipbox/core';
import { deliveryLabel, resolutionLabel, type DeliverySnapshot, type WorkOrderRecord } from '@shipbox/daemon';

export const DEFAULT_WORK_ORDERS_LIMIT = 20;
export const MAX_WORK_ORDERS_LIMIT = 200;
const COMPACT_TEXT_LIMIT = 240;

export interface CompactWorkOrderRecord extends Omit<WorkOrderRecord, 'triageSummary' | 'workerSummary' | 'workerError'> {
  readonly triageSummaryPreview: string | null;
  readonly triageSummaryTruncated?: boolean;
  readonly workerSummaryPreview: string | null;
  readonly workerSummaryTruncated?: boolean;
  readonly workerErrorPreview: string | null;
  readonly workerErrorTruncated?: boolean;
}

export interface WorkOrdersQueryOptions {
  readonly kind?: FeedbackKind;
  readonly openOnly?: boolean;
  readonly q?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly full?: boolean;
}

export interface PaginatedWorkOrdersResult {
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly count: number;
  readonly hasMore: boolean;
  readonly nextOffset: number | null;
  readonly compact: boolean;
  readonly items: ReadonlyArray<WorkOrderRecord | CompactWorkOrderRecord>;
}

function previewText(raw: string | null | undefined, maxLen = COMPACT_TEXT_LIMIT): {
  readonly text: string | null;
  readonly truncated: boolean;
} {
  const cleaned = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!cleaned) return { text: null, truncated: false };
  if (cleaned.length <= maxLen) return { text: cleaned, truncated: false };
  return { text: `${cleaned.slice(0, maxLen - 1)}…`, truncated: true };
}

export function toCompactWorkOrder(wo: WorkOrderRecord): CompactWorkOrderRecord {
  const { triageSummary, workerSummary, workerError, ...rest } = wo;
  const t = previewText(triageSummary);
  const w = previewText(workerSummary);
  const e = previewText(workerError);
  return {
    ...rest,
    triageSummaryPreview: t.text,
    ...(t.truncated ? { triageSummaryTruncated: true } : {}),
    workerSummaryPreview: w.text,
    ...(w.truncated ? { workerSummaryTruncated: true } : {}),
    workerErrorPreview: e.text,
    ...(e.truncated ? { workerErrorTruncated: true } : {}),
  };
}

export function findWorkOrderByIdOrThread(items: readonly WorkOrderRecord[], rawId: string): WorkOrderRecord | null {
  const id = rawId.trim();
  if (!id) return null;
  const prefixed = id.startsWith('wo_') ? id : `wo_${id}`;
  return items.find(
    wo => wo.id === id || wo.id === prefixed || wo.primaryThreadId === id || wo.threadIds.includes(id),
  ) ?? null;
}

export function filterAndPaginateWorkOrders(
  allItems: readonly WorkOrderRecord[],
  opts: WorkOrdersQueryOptions = {},
): PaginatedWorkOrdersResult {
  const needle = opts.q?.trim().toLowerCase() ?? '';
  const filtered = allItems.filter(wo => {
    if (opts.openOnly && (wo.status === 'shipped' || wo.status === 'dropped')) return false;
    if (opts.kind && wo.kind !== opts.kind) return false;
    if (needle) {
      const hay = [
        wo.id,
        wo.appId,
        wo.title,
        wo.primaryThreadId ?? '',
        ...wo.threadIds,
        wo.triageReason ?? '',
        wo.triageSummary ?? '',
        wo.workerError ?? '',
      ];
      if (!hay.some(v => v.toLowerCase().includes(needle))) return false;
    }
    return true;
  });

  const total = filtered.length;
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.max(1, Math.min(MAX_WORK_ORDERS_LIMIT, opts.limit ?? DEFAULT_WORK_ORDERS_LIMIT));
  const slice = filtered.slice(offset, offset + limit);
  const hasMore = offset + slice.length < total;
  const compact = !opts.full;
  return {
    total,
    offset,
    limit,
    count: slice.length,
    hasMore,
    nextOffset: hasMore ? offset + slice.length : null,
    compact,
    items: compact ? slice.map(toCompactWorkOrder) : slice,
  };
}

export function formatWorkOrderStatus(wo: Pick<WorkOrderRecord, 'status' | 'resolutionKind'>): string {
  return wo.status === 'shipped' ? `shipped (${resolutionLabel(wo.resolutionKind)})` : wo.status;
}

export function formatWorkOrderListLines(page: PaginatedWorkOrdersResult): string {
  if (page.total === 0) return 'No work orders found.\n';
  if (page.items.length === 0) {
    return `No work orders at offset ${page.offset} (total=${page.total}).\n`;
  }
  const rows = page.items.map(
    wo => `${wo.id}  ${wo.appId}  ${formatWorkOrderStatus(wo).padEnd(11)}  track:${wo.track}  ${wo.updatedAt.slice(0, 16).replace('T', ' ')}  threads:[${wo.threadIds.join(',') || '-'}]  ${wo.title}`,
  );
  if (page.hasMore || page.offset > 0) {
    const start = page.offset + 1;
    const end = page.offset + page.count;
    const nextHint = page.nextOffset !== null
      ? ` --offset ${page.nextOffset} --limit ${page.limit} for next page;`
      : '';
    rows.push(`Showing ${start}-${end} of ${page.total} (${nextHint} --id <workOrderId> for full detail)`);
  }
  return `${rows.join('\n')}\n`;
}

export function formatWorkOrderDetailLines(wo: WorkOrderRecord, lastAttempt?: DeliverySnapshot & { head?: string | null; observedSha?: string | null; localSources?: readonly LocalSource[] }): string {
  const lines = [
    `id: ${wo.id}`,
    `appId: ${wo.appId}`,
    `kind: ${wo.kind} | status: ${formatWorkOrderStatus(wo)} | track: ${wo.track}`,
    `title: ${wo.title}`,
    `threads: ${wo.threadIds.join(', ') || '-'} (primary=${wo.primaryThreadId ?? '-'})`,
    `updatedAt: ${wo.updatedAt} | createdAt: ${wo.createdAt}`,
  ];
  if (wo.proof) lines.push(`proof: ${wo.proof.outcome} | commitSha: ${wo.proof.commitSha?.slice(0, 8) ?? '未记录'}`);
  if (lastAttempt) {
    const state = lastAttempt.status === 'succeeded' ? '' : ' | ' + deliveryLabel(lastAttempt);
    lines.push(`上次交付尝试: ${lastAttempt.status} | candidateSha: ${lastAttempt.candidateSha.slice(0, 8)} | proofCommitSha: ${lastAttempt.proofCommitSha?.slice(0, 8) ?? '-'}${state}`);
    if (lastAttempt.head) lines.push(`部署目标: ${lastAttempt.head} | 当次观测: ${lastAttempt.observedSha ?? '未记录'}`);
    for (const source of lastAttempt.localSources ?? []) {
      lines.push(`包含部署目标的本机仓库: ${source.repo} | 父提交: ${source.parents.join(' ') || '-'}`);
    }
  }
  if (wo.worktreePath) lines.push(`worktreePath: ${wo.worktreePath}`);
  if (wo.sessionRef) lines.push(`sessionRef: ${wo.sessionRef}`);
  if (wo.acpSessionId) lines.push(`acpSessionId: ${wo.acpSessionId}`);
  if (wo.triageRoute || wo.triageReason) {
    lines.push(`triage: route=${wo.triageRoute ?? '-'} model=${wo.triageModel ?? '-'} reason=${wo.triageReason ?? '-'}`);
  }
  if (wo.triageSummary) lines.push('', '--- triageSummary ---', wo.triageSummary);
  if (wo.workerSummary) lines.push('', '--- workerSummary ---', wo.workerSummary);
  if (wo.workerError) lines.push('', '--- workerError ---', wo.workerError);
  return `${lines.join('\n')}\n`;
}

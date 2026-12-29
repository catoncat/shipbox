import type { MutedErrorItem } from './error-desk-types';
import { errorFamilyId, isErrorOrder } from './intake-sources';
import { cleanOneLine } from './triage-prompt';
import type { DaemonStoreApi, WorkOrderRecord } from './types';
import { relevance, searchTerms } from './work-order-context';
import { clipHistoryText, extractConciseResolution } from './work-order-overview';

const DAY_MS = 24 * 60 * 60 * 1000;
const NO_ACTION_WINDOW_DAYS = 60;
const FIXED_WINDOW_DAYS = 30;
const SCAN_LIMIT = 200;
const GENERIC_ERROR_REASON_RE = /^\[系统异常\]\s*已出现\s*\d+\s*次/;
const CLOSED_IN_INBOX_REASON = '错误已在收件箱关闭';

export type ErrorPrecedentOutcome = 'no_code' | 'rejected' | 'dismissed' | 'fixed';

export interface ErrorPrecedent {
  readonly workOrderId: string;
  readonly familyId: string;
  readonly outcome: ErrorPrecedentOutcome;
  readonly title: string;
  readonly conclusion: string;
  readonly updatedAt: string;
}

export interface ErrorPrecedentSet {
  readonly precedents: readonly ErrorPrecedent[];
  readonly mutes: readonly MutedErrorItem[];
}

const OUTCOME_LABEL: Record<ErrorPrecedentOutcome, string> = {
  no_code: '调查后无需改代码',
  rejected: '核查不属实/无需处理',
  dismissed: '此前已关闭不处理',
  fixed: '此前已修复上线',
};

function firstProseSummary(raw: string | null | undefined, max = 220): string | null {
  if (!raw) return null;
  const lines = raw.trim().split(/\r?\n/);
  const prose: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (prose.length) break;
      continue;
    }
    // Stop before raw code evidence lines (`path/to/file.ts:12 \`...\``) appended by IntakeCheck.
    if (/^[a-z0-9_./-]+\.[a-z0-9]+(?::\d+)?\s+`/i.test(line)) break;
    prose.push(line);
  }
  return clipHistoryText(prose.join(' '), max);
}

/** Extracts the concise human conclusion of a terminal error work order (preferring USER_SUMMARY / check summary). */
export function extractErrorConclusion(wo: Pick<WorkOrderRecord, 'status' | 'triageReason' | 'triageSummary' | 'workerSummary'>): string {
  if (wo.status === 'shipped') {
    const fromWorker = extractConciseResolution(wo.workerSummary);
    if (fromWorker) return fromWorker;
    const fromSummary = firstProseSummary(wo.triageSummary);
    if (fromSummary) return fromSummary;
  }
  if (wo.status === 'dropped') {
    const fromSummary = firstProseSummary(wo.triageSummary);
    if (fromSummary) return fromSummary;
    const fromWorker = extractConciseResolution(wo.workerSummary);
    if (fromWorker) return fromWorker;
  }
  const reason = wo.triageReason?.trim() ?? '';
  if (reason && reason !== CLOSED_IN_INBOX_REASON && !GENERIC_ERROR_REASON_RE.test(reason)) {
    return clipHistoryText(reason.replace(/^\[核查\]\s*(?:不属实|无需处理)[:：]\s*/, ''), 220) ?? '';
  }
  return '';
}

function classifyPrecedent(wo: WorkOrderRecord): ErrorPrecedentOutcome | null {
  if (!isErrorOrder(wo)) return null;
  if (wo.triageRoute === 'merge' || wo.resolutionKind === 'undone') return null;
  if (wo.status === 'shipped') {
    return wo.resolutionKind === 'answered_no_code' ? 'no_code' : 'fixed';
  }
  if (wo.status === 'dropped') {
    if (wo.triageReason === CLOSED_IN_INBOX_REASON) return null;
    if (wo.triageRoute === 'ignore') return 'rejected';
    return 'dismissed';
  }
  return null;
}

export interface ListErrorPrecedentsOptions {
  readonly excludeWorkOrderId?: string;
  readonly excludeFamilyId?: string;
  readonly query?: string;
  readonly nowMs?: number;
  readonly maxPrecedents?: number;
  readonly maxMutes?: number;
}

/**
 * Reads an app's prior error dispositions directly from `work_orders` and `error_mutes`
 * (single source of truth, zero duplicate state).
 */
export function listErrorPrecedents(
  store: Pick<DaemonStoreApi, 'listWorkOrders' | 'errorDesk'>,
  appId: string,
  opts: ListErrorPrecedentsOptions = {},
): ErrorPrecedentSet {
  const nowMs = opts.nowMs ?? Date.now();
  const maxPrecedents = opts.maxPrecedents ?? 20;
  const maxMutes = opts.maxMutes ?? 15;
  const noActionCutoff = nowMs - NO_ACTION_WINDOW_DAYS * DAY_MS;
  const fixedCutoff = nowMs - FIXED_WINDOW_DAYS * DAY_MS;

  const byFamily = new Map<string, ErrorPrecedent>();
  const orders = store.listWorkOrders({ appId, limit: SCAN_LIMIT });
  for (const wo of orders) {
    if (wo.id === opts.excludeWorkOrderId) continue;
    const outcome = classifyPrecedent(wo);
    if (!outcome) continue;
    const familyId = errorFamilyId(wo);
    if (opts.excludeFamilyId && familyId === opts.excludeFamilyId) continue;
    const updatedMs = Date.parse(wo.updatedAt);
    const cutoff = outcome === 'fixed' ? fixedCutoff : noActionCutoff;
    if (Number.isFinite(updatedMs) && updatedMs < cutoff) continue;

    const conclusion = extractErrorConclusion(wo);
    // Skip silent manual drops that carry no explanation or investigation finding.
    if (outcome === 'dismissed' && !conclusion) continue;

    const existing = byFamily.get(familyId);
    if (existing && existing.updatedAt >= wo.updatedAt) continue;
    byFamily.set(familyId, {
      workOrderId: wo.id,
      familyId,
      outcome,
      title: cleanOneLine(wo.title, 120),
      conclusion,
      updatedAt: wo.updatedAt,
    });
  }

  const all = [...byFamily.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  let selected: ErrorPrecedent[];
  const queryText = opts.query?.trim() ?? '';
  if (queryText) {
    const terms = searchTerms(queryText.slice(0, 1500));
    const scored = all.map(item => ({
      item,
      score: terms.size
        ? relevance(terms, item.title) * 2 + relevance(terms, item.conclusion)
        : 0,
    }));
    const matchedLimit = Math.max(1, Math.ceil(maxPrecedents * 0.6));
    const matched = scored
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt))
      .slice(0, matchedLimit)
      .map(entry => entry.item);
    const pickedIds = new Set(matched.map(p => p.workOrderId));
    // Always fill remaining slots with recent no_code / rejected / dismissed precedents so cross-language matches aren't missed.
    const recentNoAction = all
      .filter(item => !pickedIds.has(item.workOrderId) && item.outcome !== 'fixed')
      .slice(0, Math.max(0, maxPrecedents - matched.length));
    for (const item of recentNoAction) pickedIds.add(item.workOrderId);
    const recentFixed = all
      .filter(item => !pickedIds.has(item.workOrderId))
      .slice(0, Math.max(0, maxPrecedents - matched.length - recentNoAction.length));
    selected = [...matched, ...recentNoAction, ...recentFixed];
  } else {
    // Whole-app Error Desk batch: prioritize no-action precedents first, then recent fixed errors.
    const noActionCap = Math.max(1, Math.round(maxPrecedents * 0.7));
    const noAction = all.filter(p => p.outcome !== 'fixed').slice(0, noActionCap);
    const fixed = all.filter(p => p.outcome === 'fixed').slice(0, Math.max(0, maxPrecedents - noAction.length));
    selected = [...noAction, ...fixed];
  }

  const mutes = store.errorDesk.listMutes([appId], nowMs).slice(0, maxMutes);
  return { precedents: selected, mutes };
}

/** Compact deterministic signature so Error Desk refreshes when a new error disposition or mute is recorded. */
export function precedentTriggerSignature(set?: ErrorPrecedentSet | null): string {
  if (!set || (set.precedents.length === 0 && set.mutes.length === 0)) return '';
  const p = set.precedents.map(item => `${item.workOrderId}:${item.outcome}:${item.updatedAt}`).sort();
  const m = set.mutes.map(item => `${item.familyId}:${item.mode}:${item.mutedAt}`).sort();
  return JSON.stringify({ p, m });
}

function muteLabel(m: MutedErrorItem): string {
  if (m.mode === 'forever') return '永久静音';
  if (m.mode === 'release') return m.mutedRelease && m.mutedRelease !== 'unknown'
    ? `本版本静音(${m.mutedRelease})`
    : '本版本静音';
  return '静音 7 天';
}

export function formatErrorPrecedentsBlock(
  set: ErrorPrecedentSet,
  opts: {
    readonly heading?: string;
    readonly muteHeading?: string;
  } = {},
): string {
  const sections: string[] = [];
  if (set.precedents.length > 0) {
    const heading = opts.heading ?? '既往报错处置记录（同项目其他报错，供参考判断是否为同类无需处理或已修复问题）：';
    const lines = set.precedents.map(p => {
      const date = p.updatedAt.slice(0, 10);
      const summary = p.conclusion ? ` — 结论：${cleanOneLine(p.conclusion, 180)}` : '';
      return `- [${p.workOrderId}] (${OUTCOME_LABEL[p.outcome]} | ${date}) ${cleanOneLine(p.title, 100)}${summary}`;
    });
    sections.push(`${heading}\n${lines.join('\n')}`);
  }
  if (set.mutes.length > 0) {
    const muteHeading = opts.muteHeading ?? '负责人当前已静音的同类报错（同类模式可优先归为已收纳/上游波动，除非近 15 分钟异常蔓延）：';
    const lines = set.mutes.map(m => `- (${muteLabel(m)}) ${cleanOneLine(m.title, 100)}`);
    sections.push(`${muteHeading}\n${lines.join('\n')}`);
  }
  return sections.join('\n\n');
}

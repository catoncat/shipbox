import { cleanOneLine } from './triage-prompt';
import type { DaemonStoreApi, WorkOrderRecord } from './types';
import { isMergeableWorkOrder } from './work-order-state';

const RECENT_DAYS = 14;
const RECENT_SCAN_LIMIT = 100;
const COMMON_TERMS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'fix', 'bug', 'error', 'issue', 'data', 'page', 'api']);

function searchTerms(text: string): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase();
  const terms = new Set((normalized.match(/[a-z][a-z0-9_/-]{2,}/g) ?? []).filter(term => !COMMON_TERMS.has(term)));
  for (const run of normalized.match(/\p{Script=Han}{2,}/gu) ?? []) {
    for (let i = 0; i < run.length - 1; i += 1) terms.add(run.slice(i, i + 2));
  }
  return terms;
}

function relevance(query: ReadonlySet<string>, text: string): number {
  let score = 0;
  for (const term of searchTerms(text)) {
    if (query.has(term)) score += term.length > 2 ? 3 : 1;
  }
  return score;
}

export function buildWorkOrderContext(input: {
  readonly store: DaemonStoreApi;
  readonly appId: string;
  readonly threadId?: string | null;
  readonly workOrderId?: string;
  readonly query: string;
  readonly openWorkOrders?: readonly WorkOrderRecord[];
}): string {
  const query = searchTerms(input.query.slice(0, 3000));
  if (query.size === 0) return '';
  const { store, appId } = input;
  const before = Date.now() - RECENT_DAYS * 86_400_000;
  const open = (input.openWorkOrders ?? store.listOpenWorkOrders(appId)).filter(isMergeableWorkOrder);
  const shipped = store.listWorkOrders({ appId, status: 'shipped', limit: RECENT_SCAN_LIMIT })
    .filter(wo => wo.status === 'shipped' && Date.parse(wo.updatedAt) >= before);
  const rank = (orders: readonly WorkOrderRecord[], limit: number) => orders
    .filter(wo => wo.appId === appId && wo.id !== input.workOrderId
      && (!input.threadId || (wo.primaryThreadId !== input.threadId && !wo.threadIds.includes(input.threadId))))
    .map(wo => ({
      wo,
      score: relevance(query, wo.title) * 2 + relevance(query, (wo.triageSummary ?? wo.triageReason ?? '').slice(0, 350)),
    }))
    .filter(({ score }) => score >= 4)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ wo }) => {
      const threadId = wo.primaryThreadId ?? wo.threadIds[0];
      const scope = cleanOneLine(wo.triageSummary ?? wo.triageReason, 160);
      const summary = wo.status === 'shipped' ? wo.workerSummary : null;
      const result = cleanOneLine(summary?.match(/^\s*USER_SUMMARY\s*[:：]\s*(.+)$/im)?.[1] ?? summary, 160);
      return [
        `- ${wo.id} | ${wo.status}`,
        threadId ? `threadId=${threadId}` : '',
        cleanOneLine(wo.title, 110),
        scope ? `scope=${scope}` : '',
        result ? `result=${result}` : '',
        wo.status === 'shipped' ? `updated=${wo.updatedAt}` : '',
      ].filter(Boolean).join(' | ');
    });
  const active = rank(open, 3);
  const delivered = rank(shipped, 2);
  return [
    ...(active.length ? ['openWorkOrders:', ...active] : []),
    ...(delivered.length ? ['recentlyShippedWorkOrders:', ...delivered] : []),
  ].join('\n');
}

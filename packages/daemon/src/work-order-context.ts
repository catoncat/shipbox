import { cleanOneLine } from './triage-prompt';
import { CONTINUING_RUNNERS } from './runner-models';
import type { DaemonLogger, DaemonStoreApi, WorkOrderRecord } from './types';
import { clipHistoryText } from './work-order-overview';
import { collectWorkOrderThreadIds, isMergeableWorkOrder } from './work-order-state';

const RECENT_DAYS = 14;
const RECENT_SCAN_LIMIT = 100;
const RECENT_FEEDBACK_WINDOW_MS = 86_400_000;
const RECENT_FEEDBACK_SCAN_LIMIT = 30;
const RECENT_FEEDBACK_MAX_ITEMS = 10;
const COMMON_TERMS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'fix', 'bug', 'error', 'issue', 'data', 'page', 'api']);

export function searchTerms(text: string): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase();
  const terms = new Set((normalized.match(/[a-z][a-z0-9_/-]{2,}/g) ?? []).filter(term => !COMMON_TERMS.has(term)));
  for (const run of normalized.match(/\p{Script=Han}{2,}/gu) ?? []) {
    for (let i = 0; i < run.length - 1; i += 1) terms.add(run.slice(i, i + 2));
  }
  return terms;
}

export function relevance(query: ReadonlySet<string>, text: string): number {
  let score = 0;
  for (const term of searchTerms(text)) {
    if (query.has(term)) score += term.length > 2 ? 3 : 1;
  }
  return score;
}

// Only quote explicit, single-line results. The rest may be agent chatter, examples or git diagnostics.
function reportedResults(summary: string | null, forWorker: boolean): string[] {
  if (!summary) return [];
  let result = '', finding = '', verification = '';
  let fenced = false;
  for (const raw of summary.slice(0, 4000).split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(?:```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    if (/^(?:git status|git diff --stat|main HEAD|workerCostCny):/i.test(line)) break;
    const text = line.replace(/^[-*]\s+/, '').replaceAll('**', '');
    const match = /^(USER_SUMMARY|root cause|conclusion|根因|排查结论|结论|验证结果|验证|测试|verification|tests?)\s*[:：]\s*(.+)$/i.exec(text);
    if (!match || /^(?:<.+>|none|null|n\/a|无|todo|tbd)$/i.test(match[2])) continue;
    const value = clipHistoryText(match[2], 160) ?? '';
    if (/^USER_SUMMARY$/i.test(match[1])) result = value;
    else if (/^(?:验证|测试|verification|test)/i.test(match[1])) verification = value;
    else finding = value;
  }
  return [
    result ? `result=${result}` : '',
    forWorker && finding && finding !== result ? `reportedFinding=${finding}` : '',
    forWorker && verification ? `reportedVerification=${verification}` : '',
  ];
}

const MAX_THREADS_WHILE_RUNNING = 5;

/** The worker of this order still edits code and reads new notes before it delivers. */
const takesFollowUps = (wo: WorkOrderRecord) => wo.status === 'in_progress' && Boolean(wo.activeRunId) && !wo.sessionRef?.startsWith('block:')
  && (wo.workerRunner == null || CONTINUING_RUNNERS.has(wo.workerRunner)) && wo.threadIds.length < MAX_THREADS_WHILE_RUNNING;

export function buildWorkOrderContext(input: {
  readonly store: DaemonStoreApi;
  readonly appId: string;
  readonly threadId?: string | null;
  readonly workOrderId?: string;
  readonly worker?: { readonly linkedThreadIds: readonly string[]; readonly logger?: DaemonLogger };
  readonly query: string;
  readonly openWorkOrders?: readonly WorkOrderRecord[];
  readonly pairCandidates?: Map<string, WorkOrderRecord>;
}): string {
  const { store, appId } = input;
  const query = searchTerms(input.query.slice(0, 3000));
  const excludedThreads = new Set(input.worker?.linkedThreadIds);
  if (input.threadId) excludedThreads.add(input.threadId);
  const isExcluded = (wo: WorkOrderRecord) =>
    wo.appId !== appId || wo.id === input.workOrderId
    || collectWorkOrderThreadIds(wo).some(id => excludedThreads.has(id));

  let active: string[] = [];
  let delivered: string[] = [];
  const includedIds = new Set<string>();
  const sources: { id: string; hasGit: boolean }[] = [];

  if (query.size > 0) {
    const before = Date.now() - RECENT_DAYS * 86_400_000;
    const open = (input.openWorkOrders ?? store.listOpenWorkOrders(appId)).filter(isMergeableWorkOrder);
    const shipped = store.listWorkOrders({ appId, status: 'shipped', limit: RECENT_SCAN_LIMIT })
      .filter(wo => wo.status === 'shipped' && Date.parse(wo.updatedAt) >= before);
    const rank = (orders: readonly WorkOrderRecord[], limit: number) => orders
      .filter(wo => !isExcluded(wo))
      .map(wo => ({
        wo,
        score: relevance(query, wo.title) * 2 + relevance(query, (wo.triageSummary ?? wo.triageReason ?? '').slice(0, 350)),
      }))
      // The same page is often described in other words, so a running order is always shown.
      .filter(({ wo, score }) => score >= 4 || (input.pairCandidates && takesFollowUps(wo)))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ wo }) => {
        includedIds.add(wo.id);
        const threadId = wo.primaryThreadId ?? wo.threadIds[0];
        const scope = cleanOneLine(wo.triageSummary ?? wo.triageReason, 160);
        let scopeLine = scope ? `scope=${scope}` : '';
        const acceptance = wo.acceptance || wo.triageSummary?.match(/^验收：(.+)$/m)?.[1];
        if (input.pairCandidates && wo.status === 'queued' && wo.triageRoute === 'auto_acp'
          && !wo.sessionRef && !wo.worktreePath && !wo.acpSessionId && wo.threadIds.length === 1
          && wo.primaryThreadId === wo.threadIds[0] && acceptance && (wo.triageSummary?.length ?? 0) <= 650) {
          input.pairCandidates.set(wo.id, wo);
          scopeLine = `pairable track=${wo.track} acceptance=${cleanOneLine(acceptance, 240)}`;
        } else if (input.pairCandidates && takesFollowUps(wo)) {
          input.pairCandidates.set(wo.id, wo);
          scopeLine = ['running', scopeLine, acceptance && `acceptance=${cleanOneLine(acceptance, 240)}`].filter(Boolean).join(' | ');
        }
        const isShipped = wo.status === 'shipped';
        const git = isShipped && input.worker ? store.getDeliveryGit?.(appId, wo.id) : null;
        if (isShipped) sources.push({ id: wo.id, hasGit: Boolean(git) });
        return [
          `- ${wo.id} | ${wo.status}`,
          threadId ? `threadId=${threadId}` : '',
          cleanOneLine(wo.title, 110),
          scopeLine,
          ...(isShipped ? reportedResults(wo.workerSummary, Boolean(input.worker)) : []),
          git,
          isShipped ? `resolution=${wo.resolutionKind ?? 'unknown'}` : '',
          isShipped ? `updated=${wo.updatedAt}` : '',
        ].filter(Boolean).join(' | ');
      });
    active = rank(open, 3);
    delivered = rank(shipped, 2);
  }

  let recentFeedback24h: string[] = [];
  if (!input.worker) {
    const cutoff = Date.now() - RECENT_FEEDBACK_WINDOW_MS;
    const createdSince = new Date(cutoff).toISOString();
    recentFeedback24h = store.listWorkOrders({ appId, createdSince, limit: RECENT_FEEDBACK_SCAN_LIMIT })
      .filter(wo => !isExcluded(wo) && !includedIds.has(wo.id) && Date.parse(wo.createdAt) >= cutoff)
      .slice(0, RECENT_FEEDBACK_MAX_ITEMS)
      .map(wo => {
        const time = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(wo.createdAt)?.[1] ?? wo.createdAt.slice(11, 16);
        const title = cleanOneLine(wo.title, 90);
        const reason = wo.triageRoute === 'reply_user' || wo.triageRoute === 'ignore'
          ? cleanOneLine(wo.triageReason, 80)
          : '';
        const extraReason = reason && reason !== title ? ` | ${reason}` : '';
        return `- [${time}] ${wo.triageRoute ?? wo.status}/${wo.track} | ${wo.id} | ${title}${extraReason}`;
      });
  }

  if (query.size > 0) {
    input.worker?.logger?.info('Prepared worker handoff', { appId, workOrderId: input.workOrderId, sources });
  }
  return [
    ...(input.pairCandidates?.size ? [
      'For a small complementary change to the same control or behavior that one check can verify together, keep auto_acp and set mergeIntoWorkOrderId to a pairable order of the same track. Specify the new acceptance. Same page alone, independent fixes, conflicting goals or different permissions: leave the ID null.',
      'An order marked running has a worker in its code now. When this report changes, extends or corrects the page or component that order is changing, keep auto_acp, set mergeIntoWorkOrderId to it and specify the new acceptance, so one worker makes both changes. For another page or function, a conflicting goal or different permissions, leave the ID null.',
    ] : []),
    ...(active.length ? ['openWorkOrders:', ...active] : []),
    ...(delivered.length ? ['recentlyShippedWorkOrders:', ...delivered] : []),
    ...(recentFeedback24h.length ? [
      'recentFeedback24h (context for burst/synonym correlation across all routes; never merge into closed/non-open items):',
      ...recentFeedback24h,
    ] : []),
  ].join('\n');
}

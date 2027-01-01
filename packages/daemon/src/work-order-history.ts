import { deploymentIssue } from './deployment-receipt';
import { deliveryLabel, resolutionLabel } from './resolution';
import type {
  CloudOutboxRecord,
  ProcessedEventRecord,
  WorkOrderDelivery,
  WorkOrderEventRecord,
  WorkOrderRecord,
  WorkOrderRound,
  WorkOrderRoundOutcome,
  WorkOrderRoundTrigger,
  WorkOrderRun,
} from './types';
import { legacyRounds } from './work-order-history-legacy';
import { cleanDeliverySummary, clipHistoryText, extractConciseResolution } from './work-order-overview';

export { computeInboxOverviewStats, extractConciseResolution } from './work-order-overview';

export interface HistoryThreadMessage {
  readonly role?: string;
  readonly author?: string | null;
  readonly body?: string;
  readonly createdAt?: string;
}

export interface BuildWorkOrderHistoryInput {
  readonly workOrder: WorkOrderRecord;
  readonly runs?: readonly WorkOrderRun[];
  readonly deliveries?: readonly WorkOrderDelivery[];
  readonly cloudCreatedAt?: string | null;
  readonly cloudResolutionNote?: string | null;
  readonly messages?: readonly HistoryThreadMessage[];
  readonly events?: readonly WorkOrderEventRecord[];
  readonly processedEvents?: readonly ProcessedEventRecord[];
  readonly outbox?: readonly CloudOutboxRecord[];
}

export type RoundFacts = Omit<WorkOrderRound,
  'round' | 'triggerLabel' | 'outcomeLabel' | 'durationSec' | 'triageSec' | 'waitBeforeSec'>;

const triggers: Record<WorkOrderRoundTrigger, string> = {
  initial: '首次反馈', rework: '结单后返工', followup: '用户补充',
  retry: '失败重试', rex: 'Rex 接管', manual: '手动执行', research: '需求预研',
  recover: '自动恢复', rebuild: '自动重做', check: '核查后开工',
};

const outcomes: Record<Exclude<WorkOrderRoundOutcome, 'shipped'>, string> = {
  running: '处理中', queued: '排队中', needs_info: '等用户补充', ready_review: '待审核',
  failed: '执行失败', cancelled: '已中止', dropped: '已忽略', open: '待处理',
  researched: '预研完成',
};

function researchPreview(summary?: string | null): string | null {
  if (!summary) return null;
  const body = summary.replace(/^\[需求预研草稿[^\]]*\]\s*/m, '').trim();
  if (!body) return null;
  const lines = body
    .split(/\r?\n/)
    .map(l => l.replace(/^[#>*\-\s]+/, '').trim())
    .filter(l => l && !/^《?需求预研/.test(l) && !/^工单[:：]/.test(l));
  return clipHistoryText(lines.slice(0, 3).join('；'), 240);
}

function researchRound(event: WorkOrderEventRecord, latestSummary?: string | null, isLatest?: boolean): RoundFacts {
  return {
    runId: null, ownerKind: null, trigger: 'research',
    startedAt: event.createdAt, dispatchedAt: event.createdAt, endedAt: event.createdAt,
    model: event.model, accountSlot: event.accountSlot, acpSessionId: event.acpSessionId,
    outcome: 'researched', error: event.error, costCny: event.costCny,
    resolutionKind: null,
    resultNote: (isLatest ? researchPreview(latestSummary) : null) ?? clipHistoryText(event.summary, 240),
    userNote: null,
    deliveries: [],
  };
}

function earliest(...times: Array<string | null | undefined>): string | null {
  return times.filter((at): at is string => !!at && Number.isFinite(Date.parse(at)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
}

function seconds(from: string, to: string): number {
  return Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
}

function runRound(input: BuildWorkOrderHistoryInput, run: WorkOrderRun, latest: boolean): RoundFacts {
  const wo = input.workOrder;
  const deliveries = (input.deliveries ?? []).filter(d => d.runId === run.runId).map(d => {
    const { candidateSha, proofCommitSha, proofOutcome, status, merged, pushed, deployed } = d;
    const issueCode = deploymentIssue(d);
    const snapshot = { candidateSha, proofCommitSha, proofOutcome, status, merged, pushed, deployed, issueCode };
    return { ...snapshot, label: deliveryLabel(snapshot) };
  });
  const event = input.events?.findLast(e => e.runId === run.runId && e.kind === run.status);
  const current = latest && wo.status === run.status;
  const resolutionKind = run.status === 'shipped'
    ? event?.resolutionKind ?? (current ? wo.resolutionKind : null)
    : null;
  let resultNote = event?.summary ?? null;
  if (!resultNote && current) {
    if (run.status === 'shipped') resultNote = clipHistoryText(input.cloudResolutionNote?.replace(/^已上线[:：]\s*/, ''), 240);
    if (run.status === 'needs_info') resultNote = clipHistoryText(wo.pendingQuestion?.body || wo.triageReason);
    if (run.status === 'dropped') resultNote = clipHistoryText(wo.triageReason);
    if (run.status === 'shipped' || run.status === 'ready_review') resultNote ??= extractConciseResolution(wo.workerSummary);
  }

  return {
    runId: run.runId, ownerKind: run.ownerKind, trigger: run.trigger,
    startedAt: run.startedAt, dispatchedAt: run.startedAt, endedAt: run.endedAt,
    model: run.model, accountSlot: run.accountSlot, acpSessionId: run.acpSessionId,
    outcome: run.status, error: run.error, costCny: run.costCny, billedUsd: run.billedUsd,
    resolutionKind, resultNote, userNote: null,
    decided: input.events?.findLast(e => e.runId === run.runId && e.kind === 'decided')?.summary ?? null,
    deliveries,
  };
}

export function buildWorkOrderHistory(input: BuildWorkOrderHistoryInput) {
  const { workOrder: wo, runs = [] } = input;
  const messages = (input.messages ?? [])
    .filter(m => (m.role === 'reporter' || m.role === 'user') && m.createdAt && Number.isFinite(Date.parse(m.createdAt)))
    .sort((a, b) => Date.parse(a.createdAt!) - Date.parse(b.createdAt!));
  const reportedAt = earliest(input.cloudCreatedAt, messages[0]?.createdAt, wo.createdAt) ?? wo.createdAt;

  // Runs and deliveries arrive in repository order. Session ids can span many
  // executions. Only their run ids link events, charges and attempts.
  const facts = legacyRounds(input, reportedAt, runs[0]);
  const firstLegacyClose = facts.find(r => r.outcome === 'shipped')?.endedAt;
  for (const run of runs) facts.push(runRound(input, run, run === runs.at(-1)));
  const researchEvents = (input.events ?? []).filter(e => e.kind === 'research_completed');
  researchEvents.forEach((ev, idx) => {
    facts.push(researchRound(ev, wo.workerSummary, idx === researchEvents.length - 1));
  });
  if (researchEvents.length > 0) {
    facts.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  }

  const rounds = facts.map((fact, index): WorkOrderRound => {
    const prev = facts[index - 1];
    const start = fact.startedAt;
    const dispatched = fact.dispatchedAt;
    const wait = prev?.endedAt ? seconds(prev.endedAt, start) : 0;
    const note = messages.findLast(m => Date.parse(m.createdAt!) <= Date.parse(dispatched ?? start)
      && (!prev?.endedAt || Date.parse(m.createdAt!) > Date.parse(prev.endedAt)));
    const last = fact.deliveries?.at(-1);
    const failedDelivery = (fact.outcome === 'failed' || fact.outcome === 'ready_review') && last?.issueCode;
    return {
      ...fact,
      resultNote: fact.outcome === 'shipped' ? cleanDeliverySummary(fact.resultNote) : fact.resultNote,
      round: index + 1,
      triggerLabel: triggers[fact.trigger],
      outcomeLabel: fact.outcome === 'shipped' ? resolutionLabel(fact.resolutionKind) : failedDelivery ? last.label : outcomes[fact.outcome],
      durationSec: fact.endedAt ? seconds(start, fact.endedAt) : null,
      triageSec: dispatched ? seconds(index === 0 ? reportedAt : start, dispatched) : null,
      waitBeforeSec: wait || null,
      userNote: fact.userNote ?? clipHistoryText(note?.body),
    };
  });

  // Manual/cloud closure may occur without a worker after the final run ended.
  const last = rounds.at(-1);
  const closedAt = wo.status === 'shipped' || wo.status === 'dropped'
    ? input.events?.findLast(e => e.kind === wo.status)?.createdAt ?? (last?.outcome === wo.status ? last.endedAt : null) ?? wo.updatedAt
    : null;
  const shippedAt = wo.status === 'shipped' ? closedAt : null;
  const firstShippedAt = earliest(
    firstLegacyClose,
    input.events?.find(e => e.kind === 'shipped')?.createdAt ?? runs.find(r => r.status === 'shipped')?.endedAt,
    shippedAt,
  );
  const totalLeadSec = closedAt ? seconds(reportedAt, closedAt) : null;
  const finished = rounds.filter(r => r.durationSec !== null);
  const waits = rounds.reduce((sum, r) =>
    r.trigger === 'followup' || r.trigger === 'rework' ? sum + (r.waitBeforeSec ?? 0) : sum, 0);
  const count = (trigger: WorkOrderRoundTrigger) => rounds.filter(r => r.trigger === trigger).length;
  const reworkCount = count('rework');
  const retryCount = count('retry') + count('recover') + count('rebuild');
  const oneShot = wo.resolutionKind === 'deployed' && runs.length > 0 && !reworkCount && !retryCount
    && !input.deliveries?.some(d => !d.deployed);

  return {
    rounds,
    metrics: {
      reportedAt, firstDispatchedAt: rounds.find(r => r.dispatchedAt)?.dispatchedAt ?? null,
      firstShippedAt, shippedAt, closedAt, totalLeadSec,
      firstShipSec: firstShippedAt ? seconds(reportedAt, firstShippedAt) : null,
      activeWorkSec: finished.length ? finished.reduce((sum, r) => sum + r.durationSec!, 0) : totalLeadSec,
      userWaitSec: waits || (shippedAt ? 0 : null),
      roundCount: rounds.length,
      reworkCount, retryCount, oneShot,
      followupCount: count('followup'),
    },
  };
}

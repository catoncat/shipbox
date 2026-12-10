import type {
  CloudOutboxRecord,
  ProcessedEventRecord,
  WorkOrderEventRecord,
  WorkOrderMetrics,
  WorkOrderRecord,
  WorkOrderRound,
  WorkOrderRoundOutcome,
  WorkOrderRoundTrigger,
  WorkOrderStatus,
} from './types';
import { clipHistoryText, extractConciseResolution } from './work-order-overview';

export { classifyWorkOrderTransition, computeInboxOverviewStats, extractConciseResolution } from './work-order-overview';
export type { PendingWorkOrderEvent, WorkOrderTransitionInput } from './work-order-overview';

export interface HistoryThreadMessage {
  readonly role?: string;
  readonly author?: string | null;
  readonly body?: string;
  readonly createdAt?: string;
}

export interface BuildWorkOrderHistoryInput {
  readonly workOrder: WorkOrderRecord;
  readonly cloudCreatedAt?: string | null;
  readonly cloudResolutionNote?: string | null;
  readonly messages?: readonly HistoryThreadMessage[];
  readonly events?: readonly WorkOrderEventRecord[];
  readonly processedEvents?: readonly ProcessedEventRecord[];
  readonly outbox?: readonly CloudOutboxRecord[];
}

interface Signal {
  readonly ts: number;
  readonly iso: string;
  readonly kind: 'dispatch' | 'rex' | 'shipped' | 'needs_info' | 'failed' | 'dropped' | 'reopened' | 'ready_review' | 'user_msg' | 'agent_msg';
  readonly text: string | null;
  readonly model: string | null;
  readonly accountSlot: number | null;
  readonly costCny: number | null;
  readonly acpSessionId: string | null;
  readonly error: string | null;
  readonly priority: number;
}

interface MutableRound {
  trigger: WorkOrderRoundTrigger;
  startedMs: number;
  startedAt: string;
  dispatchedMs: number | null;
  dispatchedAt: string | null;
  endedMs: number | null;
  endedAt: string | null;
  waitBeforeSec: number | null;
  outcome: WorkOrderRoundOutcome;
  userNote: string | null;
  resultNote: string | null;
  model: string | null;
  accountSlot: number | null;
  costCny: number | null;
  acpSessionId: string | null;
  error: string | null;
}

const DEDUP_WINDOW_MS = 120_000;
const CANCEL_RE = /已手动中止|cancelled|canceled|interrupted by previous daemon shutdown/i;

const TRIGGER_LABELS: Readonly<Record<WorkOrderRoundTrigger, string>> = {
  initial: '首次反馈',
  rework: '上线后返工',
  followup: '用户补充',
  retry: '失败重试',
  rex: 'Rex 接管',
  manual: '手动重跑',
};

const OUTCOME_LABELS: Readonly<Record<WorkOrderRoundOutcome, string>> = {
  running: '修复中',
  queued: '排队中',
  shipped: '已上线',
  needs_info: '等用户补充',
  ready_review: '待上线',
  failed: '执行失败',
  cancelled: '已中止',
  dropped: '已忽略',
  open: '待处理',
};

const parseMs = (iso: string | null | undefined): number => {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
};

const clipText = clipHistoryText;
const isRunningStatus = (status: string): boolean => status === 'queued' || status === 'in_progress' || status === 'verifying';

function collectSignals(input: BuildWorkOrderHistoryInput): Signal[] {
  const raw: Signal[] = [];
  const push = (s: Omit<Signal, 'priority'>, priority: number) => {
    if (s.ts > 0) raw.push({ ...s, priority });
  };

  for (const m of input.messages ?? []) {
    const ts = parseMs(m.createdAt);
    if (!ts) continue;
    const isUser = m.role === 'reporter' || m.role === 'user';
    push({
      ts,
      iso: m.createdAt!,
      kind: isUser ? 'user_msg' : 'agent_msg',
      text: clipText(m.body, 220),
      model: null, accountSlot: null, costCny: null, acpSessionId: null, error: null,
    }, isUser ? 0 : 1);
  }

  for (const ev of input.events ?? []) {
    const ts = parseMs(ev.createdAt);
    if (!ts) continue;
    const base = {
      ts, iso: ev.createdAt, text: ev.summary, model: ev.model,
      accountSlot: ev.accountSlot, costCny: ev.costCny, acpSessionId: ev.acpSessionId, error: ev.error,
    };
    if (ev.kind === 'run_started' || ev.kind === 'followup_started') push({ ...base, kind: 'dispatch' }, 3);
    else if (ev.kind === 'reopened') push({ ...base, kind: 'reopened' }, 2);
    else if (ev.kind === 'shipped') push({ ...base, kind: 'shipped' }, 4);
    else if (ev.kind === 'needs_info') push({ ...base, kind: 'needs_info' }, 3);
    else if (ev.kind === 'ship_failed' || ev.kind === 'run_failed') push({ ...base, kind: 'failed' }, 3);
    else if (ev.kind === 'ready_review') push({ ...base, kind: 'ready_review' }, 3);
    else if (ev.kind === 'dropped') push({ ...base, kind: 'dropped' }, 4);
    else if (ev.kind === 'rex_attached') push({ ...base, kind: 'rex' }, 3);
  }

  for (const pe of input.processedEvents ?? []) {
    const ts = parseMs(pe.processedAt);
    if (!ts) continue;
    const empty = { ts, iso: pe.processedAt, text: null, model: null, accountSlot: null, costCny: null, acpSessionId: null, error: null };
    if (pe.outcome.startsWith('dispatch:')) {
      const isRex = pe.outcome.includes('rex') || pe.outcome.includes('spawned') || pe.outcome.includes('woke');
      push({ ...empty, kind: isRex ? 'rex' : 'dispatch' }, 5);
    } else if (pe.outcome === 'shipped') {
      push({ ...empty, kind: 'shipped' }, 6);
    } else if (pe.eventType === 'feedback.replied' && pe.outcome === 'ignored:reply_role_agent') {
      push({ ...empty, kind: 'agent_msg' }, 6);
    }
  }

  for (const ob of input.outbox ?? []) {
    const ts = parseMs(ob.createdAt);
    if (!ts) continue;
    const st = typeof ob.payload.status === 'string' ? ob.payload.status : '';
    const note = typeof ob.payload.resolutionNote === 'string'
      ? clipText(ob.payload.resolutionNote.replace(/^已上线[:：]\s*/, ''), 240)
      : typeof ob.payload.body === 'string'
        ? clipText(ob.payload.body, 220)
        : null;
    const empty = { ts, iso: ob.createdAt, text: note, model: null, accountSlot: null, costCny: null, acpSessionId: null, error: null };
    if (st === 'resolved') push({ ...empty, kind: 'shipped' }, 5);
    else if (st === 'needs_info') push({ ...empty, kind: 'needs_info' }, 5);
    else if (st === 'wontfix') push({ ...empty, kind: 'dropped' }, 5);
    else if (ob.action === 'reply' && note) push({ ...empty, kind: 'agent_msg' }, 5);
  }

  raw.sort((a, b) => a.ts - b.ts || a.priority - b.priority);

  // Merge duplicate consecutive signals of the same semantic kind within DEDUP_WINDOW_MS.
  const deduped: Signal[] = [];
  for (const sig of raw) {
    if (sig.kind === 'user_msg') {
      deduped.push(sig);
      continue;
    }
    const prevIdx = findRecentSameKind(deduped, sig.kind, sig.ts);
    if (prevIdx >= 0) {
      const prev = deduped[prevIdx]!;
      // Keep the richer text/metadata while updating shipped timestamp to the latest flush if close.
      const keepText = (sig.text && (!prev.text || sig.text.length > prev.text.length)) ? sig.text : prev.text;
      deduped[prevIdx] = {
        ...prev,
        ts: sig.kind === 'shipped' ? Math.max(prev.ts, sig.ts) : prev.ts,
        iso: sig.kind === 'shipped' && sig.ts >= prev.ts ? sig.iso : prev.iso,
        text: keepText,
        model: prev.model ?? sig.model,
        accountSlot: prev.accountSlot ?? sig.accountSlot,
        costCny: prev.costCny ?? sig.costCny,
        acpSessionId: prev.acpSessionId ?? sig.acpSessionId,
        error: prev.error ?? sig.error,
      };
      continue;
    }
    deduped.push(sig);
  }
  return deduped;
}

function findRecentSameKind(list: readonly Signal[], kind: Signal['kind'], ts: number): number {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i]!;
    if (ts - item.ts > DEDUP_WINDOW_MS) break;
    if (item.kind === kind) return i;
  }
  return -1;
}

function outcomeForStatus(status: WorkOrderStatus, workerError: string | null): WorkOrderRoundOutcome {
  if (status === 'shipped') return 'shipped';
  if (status === 'dropped') return 'dropped';
  if (status === 'needs_info') return 'needs_info';
  if (status === 'collected') return 'open';
  if (status === 'ready_review') return workerError ? 'failed' : 'ready_review';
  if (status === 'queued') return 'queued';
  if (status === 'in_progress' || status === 'verifying' || status === 'triaging') return 'running';
  if (workerError) return CANCEL_RE.test(workerError) ? 'cancelled' : 'failed';
  return 'open';
}

export function buildWorkOrderHistory(input: BuildWorkOrderHistoryInput): {
  readonly metrics: WorkOrderMetrics;
  readonly rounds: readonly WorkOrderRound[];
} {
  const { workOrder: wo } = input;
  const signals = collectSignals(input);
  const userMsgs = signals.filter(s => s.kind === 'user_msg');
  const firstUserMsg = userMsgs[0] ?? null;

  const candidateStarts = [
    { ms: parseMs(input.cloudCreatedAt), iso: input.cloudCreatedAt || '' },
    { ms: firstUserMsg?.ts ?? 0, iso: firstUserMsg?.iso ?? '' },
    { ms: parseMs(wo.createdAt), iso: wo.createdAt },
  ].filter(c => c.ms > 0 && c.iso);
  candidateStarts.sort((a, b) => a.ms - b.ms);
  const reportedMs = candidateStarts[0]?.ms ?? parseMs(wo.createdAt);
  const reportedAt = candidateStarts[0]?.iso ?? wo.createdAt;
  const updatedMs = Math.max(reportedMs, parseMs(wo.updatedAt));

  const rounds: MutableRound[] = [];
  let hasShippedOnce = false;
  let firstShippedMs: number | null = null;
  let firstShippedAt: string | null = null;
  let lastShippedMs: number | null = null;
  let lastShippedAt: string | null = null;
  let retryCount = 0;
  let pendingUserMsg: Signal | null = firstUserMsg;

  const startRound = (trigger: WorkOrderRoundTrigger, startMs: number, startIso: string, userNote: string | null): MutableRound => {
    const prev = rounds[rounds.length - 1];
    const waitBeforeSec = prev?.endedMs && startMs > prev.endedMs
      ? Math.max(0, Math.round((startMs - prev.endedMs) / 1000))
      : null;
    const r: MutableRound = {
      trigger,
      startedMs: startMs,
      startedAt: startIso,
      dispatchedMs: null,
      dispatchedAt: null,
      endedMs: null,
      endedAt: null,
      waitBeforeSec,
      outcome: 'open',
      userNote,
      resultNote: null,
      model: null,
      accountSlot: null,
      costCny: null,
      acpSessionId: null,
      error: null,
    };
    rounds.push(r);
    return r;
  };

  let cur = startRound('initial', reportedMs, reportedAt, firstUserMsg?.text ?? null);
  pendingUserMsg = null;

  for (const sig of signals) {
    if (sig.kind === 'user_msg') {
      if (firstUserMsg && sig.ts === firstUserMsg.ts && sig.text === firstUserMsg.text) continue;
      pendingUserMsg = sig;
      // If previous round already ended (shipped / needs_info / failed), open the next round right when user spoke.
      if (cur.endedMs !== null) {
        const trigger: WorkOrderRoundTrigger = hasShippedOnce ? 'rework' : 'followup';
        cur = startRound(trigger, sig.ts, sig.iso, sig.text);
        pendingUserMsg = null;
      }
      continue;
    }

    if (sig.kind === 'agent_msg') {
      // Agent asking clarification mid-round (before shipping) closes that round as needs_info if a follow-up dispatch happens later.
      if (cur.endedMs === null && cur.dispatchedMs !== null && sig.ts > cur.dispatchedMs + 5000) {
        cur.endedMs = sig.ts;
        cur.endedAt = sig.iso;
        cur.outcome = 'needs_info';
        if (sig.text && !cur.resultNote) cur.resultNote = sig.text;
      } else if (cur.endedMs !== null && cur.outcome === 'needs_info' && sig.text && !cur.resultNote) {
        cur.resultNote = sig.text;
      }
      continue;
    }

    if (sig.kind === 'needs_info') {
      if (cur.endedMs === null) {
        cur.endedMs = sig.ts;
        cur.endedAt = sig.iso;
        cur.outcome = 'needs_info';
        if (sig.text) cur.resultNote = sig.text;
      }
      continue;
    }

    if (sig.kind === 'reopened') {
      if (cur.endedMs === null) {
        cur.endedMs = sig.ts;
        cur.endedAt = sig.iso;
      }
      const startSig = pendingUserMsg && sig.ts - pendingUserMsg.ts < 30 * 60_000 ? pendingUserMsg : null;
      cur = startRound(
        hasShippedOnce ? 'rework' : 'followup',
        startSig?.ts ?? sig.ts,
        startSig?.iso ?? sig.iso,
        startSig?.text ?? null,
      );
      pendingUserMsg = null;
      continue;
    }

    if (sig.kind === 'dispatch' || sig.kind === 'rex') {
      const isNewSessionOnActive =
        cur.endedMs === null && cur.dispatchedMs !== null && sig.ts - cur.dispatchedMs > DEDUP_WINDOW_MS;
      if (cur.endedMs !== null || isNewSessionOnActive) {
        if (cur.endedMs === null) {
          cur.endedMs = sig.ts;
          cur.endedAt = sig.iso;
          if (cur.outcome === 'open' || cur.outcome === 'running') cur.outcome = 'failed';
        }
        const prevOutcome = cur.outcome;
        const startSig = pendingUserMsg && sig.ts - pendingUserMsg.ts < 30 * 60_000 ? pendingUserMsg : null;
        const trigger: WorkOrderRoundTrigger = sig.kind === 'rex'
          ? 'rex'
          : prevOutcome === 'failed' || prevOutcome === 'cancelled'
            ? 'retry'
            : hasShippedOnce
              ? 'rework'
              : startSig || prevOutcome === 'needs_info'
                ? 'followup'
                : 'manual';
        if (trigger === 'retry') retryCount += 1;
        cur = startRound(
          trigger,
          startSig?.ts ?? sig.ts,
          startSig?.iso ?? sig.iso,
          startSig?.text ?? null,
        );
        pendingUserMsg = null;
      }
      if (cur.dispatchedMs === null) {
        cur.dispatchedMs = sig.ts;
        cur.dispatchedAt = sig.iso;
      }
      cur.model = sig.model ?? cur.model;
      cur.accountSlot = sig.accountSlot ?? cur.accountSlot;
      cur.acpSessionId = sig.acpSessionId ?? cur.acpSessionId;
      if (sig.costCny !== null) cur.costCny = (cur.costCny ?? 0) + sig.costCny;
      if (cur.outcome === 'open') cur.outcome = 'running';
      continue;
    }

    if (sig.kind === 'failed') {
      retryCount += 1;
      cur.endedMs = sig.ts;
      cur.endedAt = sig.iso;
      cur.error = sig.error ?? sig.text ?? cur.error;
      cur.outcome = cur.error && CANCEL_RE.test(cur.error) ? 'cancelled' : 'failed';
      cur.resultNote = cur.error ?? cur.resultNote;
      cur.model = sig.model ?? cur.model;
      cur.accountSlot = sig.accountSlot ?? cur.accountSlot;
      if (sig.costCny !== null) cur.costCny = (cur.costCny ?? 0) + sig.costCny;
      continue;
    }

    if (sig.kind === 'ready_review') {
      cur.outcome = 'ready_review';
      cur.endedMs = sig.ts;
      cur.endedAt = sig.iso;
      cur.resultNote = sig.text ?? cur.resultNote;
      cur.model = sig.model ?? cur.model;
      cur.accountSlot = sig.accountSlot ?? cur.accountSlot;
      if (sig.costCny !== null) cur.costCny = (cur.costCny ?? 0) + sig.costCny;
      continue;
    }

    if (sig.kind === 'shipped') {
      hasShippedOnce = true;
      if (firstShippedMs === null) {
        firstShippedMs = sig.ts;
        firstShippedAt = sig.iso;
      }
      lastShippedMs = sig.ts;
      lastShippedAt = sig.iso;
      cur.endedMs = sig.ts;
      cur.endedAt = sig.iso;
      cur.outcome = 'shipped';
      if (sig.text && (!cur.resultNote || sig.text.length > cur.resultNote.length)) cur.resultNote = sig.text;
      cur.model = sig.model ?? cur.model;
      cur.accountSlot = sig.accountSlot ?? cur.accountSlot;
      if (sig.costCny !== null) cur.costCny = (cur.costCny ?? 0) + sig.costCny;
      continue;
    }

    if (sig.kind === 'dropped') {
      cur.endedMs = sig.ts;
      cur.endedAt = sig.iso;
      cur.outcome = 'dropped';
      if (sig.text) cur.resultNote = sig.text;
    }
  }

  // Reconcile the final round against current authoritative WorkOrder status.
  const currentOutcome = outcomeForStatus(wo.status, wo.workerError);
  if (wo.status === 'shipped') {
    if (cur.outcome !== 'shipped') {
      cur.outcome = 'shipped';
      cur.endedMs = Math.max(cur.startedMs, updatedMs);
      cur.endedAt = new Date(cur.endedMs).toISOString();
    }
    const shipMs = cur.endedMs ?? updatedMs;
    const shipIso = cur.endedAt ?? wo.updatedAt;
    if (firstShippedMs === null) {
      firstShippedMs = shipMs;
      firstShippedAt = shipIso;
    }
    lastShippedMs = Math.max(lastShippedMs ?? 0, shipMs);
    lastShippedAt = lastShippedMs === shipMs ? shipIso : (lastShippedAt ?? shipIso);
    if (!cur.resultNote) {
      cur.resultNote = clipText(input.cloudResolutionNote?.replace(/^已上线[:：]\s*/, ''), 240)
        ?? extractConciseResolution(wo.workerSummary);
    }
  } else if (wo.status === 'dropped') {
    cur.outcome = 'dropped';
    if (cur.endedMs === null) {
      cur.endedMs = Math.max(cur.startedMs, updatedMs);
      cur.endedAt = wo.updatedAt;
    }
    if (!cur.resultNote) cur.resultNote = clipText(wo.triageReason, 200);
  } else if (isRunningStatus(wo.status)) {
    if (cur.endedMs !== null) {
      cur = startRound(hasShippedOnce ? 'rework' : 'manual', updatedMs, wo.updatedAt, pendingUserMsg?.text ?? null);
    }
    cur.outcome = wo.status === 'queued' ? 'queued' : 'running';
    cur.endedMs = null;
    cur.endedAt = null;
  } else {
    cur.outcome = currentOutcome;
    if (wo.workerError && !cur.error) {
      cur.error = clipText(wo.workerError, 220);
      if (!cur.resultNote) cur.resultNote = cur.error;
    } else if (wo.status === 'ready_review' && !cur.resultNote) {
      cur.resultNote = extractConciseResolution(wo.workerSummary);
    } else if (wo.status === 'needs_info' && !cur.resultNote) {
      cur.resultNote = clipText(wo.triageReason, 200);
    }
  }

  // Attach authoritative provenance to the latest round (and total cost when single round or unsplit).
  cur.model = cur.model ?? wo.workerModel ?? wo.triageModel;
  cur.accountSlot = cur.accountSlot ?? wo.accountSlot;
  cur.acpSessionId = cur.acpSessionId ?? wo.acpSessionId;
  if (rounds.length === 1 && cur.costCny === null) {
    const t = typeof wo.triageCostCny === 'number' && Number.isFinite(wo.triageCostCny) && wo.triageCostCny > 0 ? wo.triageCostCny : 0;
    const w = typeof wo.workerCostCny === 'number' && Number.isFinite(wo.workerCostCny) && wo.workerCostCny > 0 ? wo.workerCostCny : 0;
    if (t + w > 0) cur.costCny = Math.round((t + w) * 10_000) / 10_000;
  }

  // Finalize immutable WorkOrderRound[].
  const finalRounds: WorkOrderRound[] = rounds.map((r, idx) => {
    const durationSec = r.endedMs !== null ? Math.max(0, Math.round((r.endedMs - r.startedMs) / 1000)) : null;
    const triageSec = r.dispatchedMs !== null ? Math.max(0, Math.round((r.dispatchedMs - r.startedMs) / 1000)) : null;
    return {
      round: idx + 1,
      trigger: r.trigger,
      triggerLabel: TRIGGER_LABELS[r.trigger],
      startedAt: r.startedAt,
      dispatchedAt: r.dispatchedAt,
      endedAt: r.endedAt,
      durationSec,
      triageSec,
      waitBeforeSec: r.waitBeforeSec,
      outcome: r.outcome,
      outcomeLabel: OUTCOME_LABELS[r.outcome],
      userNote: r.userNote,
      resultNote: r.resultNote,
      model: r.model,
      accountSlot: r.accountSlot,
      costCny: r.costCny !== null ? Math.round(r.costCny * 10_000) / 10_000 : null,
      acpSessionId: r.acpSessionId,
      error: r.error,
    };
  });

  const reworkCount = finalRounds.filter(r => r.trigger === 'rework').length;
  const followupCount = Math.max(
    Math.max(0, userMsgs.length - 1),
    finalRounds.filter(r => r.trigger === 'followup' || r.trigger === 'rework').length,
  );
  const firstDispatchedAt = finalRounds.find(r => r.dispatchedAt)?.dispatchedAt ?? null;
  const shippedAt = wo.status === 'shipped' ? (lastShippedAt ?? wo.updatedAt) : null;
  const shippedMs = wo.status === 'shipped' ? (lastShippedMs ?? updatedMs) : null;
  const closedAt = wo.status === 'shipped' ? shippedAt : wo.status === 'dropped' ? (cur.endedAt ?? wo.updatedAt) : null;
  const closedMs = closedAt ? Math.max(reportedMs, parseMs(closedAt)) : null;

  const totalLeadSec = closedMs !== null && reportedMs > 0 ? Math.max(0, Math.round((closedMs - reportedMs) / 1000)) : null;
  const firstShipSec = firstShippedMs !== null && reportedMs > 0 ? Math.max(0, Math.round((firstShippedMs - reportedMs) / 1000)) : null;

  let activeSum = 0;
  let hasActiveSample = false;
  let waitSum = 0;
  for (const r of finalRounds) {
    if (r.durationSec !== null) {
      activeSum += r.durationSec;
      hasActiveSample = true;
    }
    if (r.waitBeforeSec !== null && r.waitBeforeSec > 0) {
      waitSum += r.waitBeforeSec;
    }
  }
  const activeWorkSec = hasActiveSample ? activeSum : (totalLeadSec !== null ? totalLeadSec : null);
  const userWaitSec = waitSum > 0 ? waitSum : (shippedMs !== null ? 0 : null);

  return {
    rounds: finalRounds,
    metrics: {
      reportedAt,
      firstDispatchedAt,
      firstShippedAt,
      shippedAt,
      closedAt,
      totalLeadSec,
      firstShipSec,
      activeWorkSec,
      userWaitSec,
      roundCount: finalRounds.length,
      reworkCount,
      retryCount,
      followupCount,
    },
  };
}

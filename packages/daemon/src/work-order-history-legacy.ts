import type { WorkOrderEventRecord, WorkOrderRecord, WorkOrderRoundOutcome, WorkOrderRoundTrigger, WorkOrderRun } from './types';
import type { BuildWorkOrderHistoryInput, RoundFacts } from './work-order-history';
import { clipHistoryText, extractConciseResolution } from './work-order-overview';

type LegacyRound = { -readonly [K in keyof RoundFacts]: RoundFacts[K] };
interface Signal {
  kind: 'start' | 'rex' | 'reopened' | 'user' | 'agent' | 'failed' | 'shipped' | 'ready_review' | 'needs_info' | 'dropped';
  at: string;
  text?: string | null;
  event?: WorkOrderEventRecord;
}

function signals(input: BuildWorkOrderHistoryInput, firstRun?: WorkOrderRun): Signal[] {
  const result: Signal[] = [];
  const cutoff = firstRun ? Date.parse(firstRun.startedAt) : Infinity;
  const firstEvent = firstRun && input.events?.find(e => e.runId === firstRun.runId);
  function push(s: Signal) {
    const ms = Date.parse(s.at);
    if (ms < cutoff || (ms === cutoff && s.event && firstEvent && s.event.id < firstEvent.id)) result.push(s);
  }

  for (const event of input.events ?? []) {
    if (event.runId) continue;
    const { kind, createdAt: at, summary: text } = event;
    if (kind === 'run_started' || kind === 'followup_started') push({ kind: 'start', at, event });
    else if (kind === 'rex_attached') {
      if (event.fromStatus !== 'shipped' && event.fromStatus !== 'dropped') push({ kind: 'rex', at, event });
    } else if (kind === 'run_failed' || kind === 'ship_failed') push({ kind: 'failed', at, text: event.error ?? text, event });
    else if (kind === 'reopened' || kind === 'shipped' || kind === 'needs_info' || kind === 'ready_review' || kind === 'dropped') {
      push({ kind, at, text, event });
    }
  }

  for (const { outcome, processedAt: at } of input.processedEvents ?? []) {
    if (outcome === 'dispatch:acp_started') push({ kind: 'start', at });
    else if (outcome === 'dispatch:woke_existing' || outcome === 'dispatch:spawned_new' || outcome === 'dispatch:appended_rex') {
      push({ kind: 'rex', at });
    } else if (outcome === 'shipped') push({ kind: 'shipped', at });
  }

  for (const { payload, createdAt: at, action, status: delivery } of input.outbox ?? []) {
    if (delivery === 'superseded') continue;
    const { status, resolutionNote, body } = payload;
    const text = typeof resolutionNote === 'string' ? clipHistoryText(resolutionNote.replace(/^已上线[:：]\s*/, ''), 240)
      : typeof body === 'string' ? clipHistoryText(body) : null;
    if (status === 'resolved') push({ kind: 'shipped', at, text });
    else if (status === 'wontfix') push({ kind: 'dropped', at, text });
    else if (status === 'needs_info') push({ kind: 'needs_info', at, text });
    else if (action === 'reply') push({ kind: 'agent', at, text });
  }
  for (const m of input.messages ?? []) {
    if (!m.createdAt) continue;
    const kind = m.role === 'reporter' || m.role === 'user' ? 'user' : 'agent';
    push({ kind, at: m.createdAt, text: clipHistoryText(m.body) });
  }
  return result.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function failure(error?: string | null): WorkOrderRoundOutcome {
  return error && /已手动中止|cancelled|canceled|interrupted by previous daemon shutdown/i.test(error) ? 'cancelled' : 'failed';
}

function currentOutcome({ status, workerError }: WorkOrderRecord): WorkOrderRoundOutcome {
  if (status === 'needs_human' || status === 'ready_review') {
    if (workerError) return failure(workerError);
    return status === 'needs_human' ? 'open' : 'ready_review';
  }
  if (status === 'deferred') return 'deferred';
  if (status === 'collected') return 'open';
  if (status === 'in_progress' || status === 'coordinating' || status === 'verifying' || status === 'triaging') return 'running';
  return status;
}

function nextTrigger(prev: LegacyRound, rex: boolean): WorkOrderRoundTrigger {
  if (prev.outcome === 'shipped') return 'rework';
  if (rex) return 'rex';
  if (prev.outcome === 'failed' || prev.outcome === 'cancelled') return 'retry';
  if (prev.outcome === 'needs_info' || prev.outcome === 'dropped') return 'followup';
  return 'manual';
}

// Old stores have no run ids. Keep completed history before the first recorded
// run. User replies and dispatch notifications alone never add a second run.
export function legacyRounds(input: BuildWorkOrderHistoryInput, reportedAt: string, firstRun?: WorkOrderRun): RoundFacts[] {
  const { workOrder: wo } = input;
  const history = signals(input, firstRun);
  if (firstRun && !history.some(s => ['failed', 'shipped', 'needs_info', 'ready_review', 'dropped'].includes(s.kind))) return [];
  const hasResearch = (input.events ?? []).some(e => e.kind === 'research_completed');
  if (!firstRun && hasResearch && wo.status !== 'deferred' && !wo.workerError
    && !history.some(s => ['start', 'rex', 'failed', 'shipped', 'needs_info', 'ready_review', 'dropped'].includes(s.kind))) {
    return [];
  }
  const rounds: LegacyRound[] = [];
  let pending: Signal | undefined;
  let reopenedAt: string | undefined;
  let lastFailure: Signal | undefined;
  let recordedEnd = false;

  function addCharge(r: LegacyRound, amount: number | null) {
    if (amount !== null) r.costCny = Math.round(((r.costCny ?? 0) + amount) * 10_000) / 10_000;
  }

  function begin(trigger: WorkOrderRoundTrigger, at: string): LegacyRound {
    const r: LegacyRound = {
      trigger, startedAt: pending?.at ?? at, dispatchedAt: null, endedAt: null, outcome: 'open',
      userNote: pending?.text ?? null, resultNote: null, error: null, resolutionKind: null,
      model: null, accountSlot: null, costCny: null, acpSessionId: null,
    };
    rounds.push(r);
    pending = lastFailure = undefined;
    recordedEnd = false;
    return r;
  }

  let r = begin('initial', reportedAt);
  for (const s of history) {
    const { kind, at, event, text } = s;
    if (kind === 'user') {
      if (r.endedAt) pending ??= s;
      else if (!r.dispatchedAt) r.userNote ??= text ?? null;
      continue;
    }
    if (kind === 'agent') {
      if (r.outcome === 'needs_info') r.resultNote ??= text ?? null;
      continue;
    }
    if (kind === 'reopened') {
      if (event && r.endedAt) {
        r.model ??= event.model;
        r.accountSlot ??= event.accountSlot;
        r.acpSessionId ??= event.acpSessionId;
        reopenedAt = at;
      }
      continue;
    }
    if (reopenedAt) {
      // Reopening or updating the cloud status alone is not another execution.
      if (kind === 'dropped' || (kind === 'shipped' && (!event || event.resolutionKind === 'manual_closed'
        || event.resolutionKind === 'cloud_resolved'))) continue;
      r = begin(nextTrigger(r, false), reopenedAt);
      reopenedAt = undefined;
    }
    if (kind === 'start' || kind === 'rex') {
      if (kind === 'rex' && (r.outcome === 'shipped' || r.outcome === 'dropped') && !pending) continue;
      if (r.endedAt) r = begin(nextTrigger(r, kind === 'rex'), at);
      r.dispatchedAt ??= at;
      r.outcome = 'running';
    } else {
      if (kind === 'failed') {
        if (lastFailure && text && text === lastFailure.text && event?.kind !== lastFailure.event?.kind
          && Date.parse(at) - Date.parse(lastFailure.at) <= 10_000) {
          if (event && lastFailure.event?.costCny == null) addCharge(r, event.costCny);
          continue;
        }
        lastFailure = s;
        r.error = text ?? null;
      }
      if (!event && recordedEnd) {
        if (kind === r.outcome) r.resultNote ??= text ?? null;
        continue;
      }
      r.endedAt = at;
      r.outcome = kind === 'failed' ? failure(text) : kind;
      if (kind === 'shipped') r.resolutionKind = event?.resolutionKind ?? null;
      if (text) r.resultNote = text;
      recordedEnd = !!event;
    }
    if (event) {
      r.model = event.model ?? r.model;
      r.accountSlot = event.accountSlot ?? r.accountSlot;
      r.acpSessionId = event.acpSessionId ?? r.acpSessionId;
      addCharge(r, event.costCny);
    }
  }

  if (firstRun || reopenedAt) {
    const completed = rounds.filter(round => round.endedAt !== null);
    // A single old round used the order balance as a fallback. Remove the
    // versioned charges, including late corrections, before using it again.
    const only = completed.length === 1 ? completed[0] : null;
    if (only && only.costCny == null && wo.workerCostCny != null) {
      const known = (input.runs ?? []).reduce((sum, run) => sum + (run.costCny ?? 0), 0);
      const balance = Math.round((wo.workerCostCny - known) * 10_000) / 10_000;
      if (balance > 0) only.costCny = balance;
    }
    return completed;
  }

  const outcome = currentOutcome(wo);
  if ((outcome === 'running' || outcome === 'queued') && r.endedAt) r = begin(nextTrigger(r, false), wo.updatedAt);
  if ((outcome === 'shipped' || outcome === 'dropped') && r.outcome !== outcome) {
    r.endedAt = wo.updatedAt;
    r.error = r.resultNote = null;
  }
  if (!r.error || (outcome !== 'open' && outcome !== 'ready_review')) r.outcome = outcome;
  if (outcome === 'shipped') {
    r.resolutionKind ??= wo.resolutionKind;
    r.resultNote ??= clipHistoryText(input.cloudResolutionNote?.replace(/^已上线[:：]\s*/, ''), 240)
      ?? extractConciseResolution(wo.workerSummary);
  } else if (outcome === 'needs_info' || outcome === 'dropped') r.resultNote ??= clipHistoryText(wo.triageReason);
  else if (outcome === 'deferred') r.resultNote ??= clipHistoryText(wo.deferReason, 240);
  else if (outcome === 'ready_review') r.resultNote ??= extractConciseResolution(wo.workerSummary);
  else if (wo.workerError) r.error ??= clipHistoryText(wo.workerError);
  r.model ??= wo.workerModel ?? wo.triageModel;
  r.accountSlot ??= wo.accountSlot;
  r.acpSessionId ??= wo.acpSessionId;
  if (rounds.length === 1) r.costCny ??= wo.workerCostCny ?? null;
  return rounds;
}

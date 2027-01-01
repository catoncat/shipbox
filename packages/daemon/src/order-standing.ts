// Who an order waits for. The console and notifications share this answer.
// Consoles read it through '@shipbox/daemon/client', so keep this file free of Node APIs.
import type { PipelineFault } from './client';
import type { InboxItem } from './http-helpers';
import { CONSOLE_APP_ID, OWNER_REPLY_AUTHOR } from './inbox-client';
import { CANCELLED_ERROR_TEXT } from './resolution';

export type OrderStanding =
  | { readonly state: 'idea' }
  | { readonly state: 'done' }
  | { readonly state: 'customer'; readonly question: string }
  | {
    readonly state: 'ai';
    readonly doing: 'restart' | 'undoing' | 'live' | 'children' | 'triaging' | 'working' | 'queued' | 'fault' | 'retry' | 'checking' | 'check_later' | 'starting' | 'splitting' | 'new_message';
  }
  /** `reply` answers a question of a worker, `question` decides something. `hand` and `resume` follow from what the owner did. */
  | { readonly state: 'you'; readonly why: 'reply' | 'question'; readonly question: string }
  | { readonly state: 'you'; readonly why: 'hand' | 'resume' | 'fault' | 'issue' | 'ship' | 'look' | 'plan' | 'unchecked' | 'check' | 'judge' | 'fix' };

/** What an agent wrote, without its source prefix, evidence numbers and links to local files. */
export const cleanAgentText = (s: string | null | undefined) => (s ?? '')
  .replace(/^\s*\[[^\]\n]{2,8}\]\s*/, '').replace(/(?:\[\d+\])+/g, '').replace(/\[([^\]]+)\]\(file:[^)]*\)/g, '$1').trim();
export const stripMarkdown = (s: string) => s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*#`>]+/g, '').trim();

/** The owner wrote it, so there is no customer to ask or to answer. Only the owner can open the console. */
export const isOwnOrder = (i: Pick<InboxItem, 'appId' | 'contributors'> & { author?: string | null }) =>
  i.appId === CONSOLE_APP_ID || (i.author ?? i.contributors[0]) === OWNER_REPLY_AUTHOR;
/** Stopped by the owner, which is no failure. */
export const isStoppedByOwner = (i: Pick<InboxItem, 'issue'>) => i.issue?.message === CANCELLED_ERROR_TEXT;
/** Nobody has said yet that it should be done. */
export const isIdea = (i: Pick<InboxItem, 'status'>) => i.status === 'collected';
/** The daemon writes these when no triage ran, so they are no verdict. */
export const isUnjudged = (reason: string | null | undefined) => /^(?:Notify-only mode|Triage disabled|已收录至需求池)/.test(reason ?? '');
/** A split plan that was not carried out yet. */
export const openSplitPlan = (i: Pick<InboxItem, 'splitPlan'>) => i.splitPlan && !i.splitPlan.appliedKey ? i.splitPlan.items : [];

export function orderStanding(i: InboxItem, fault?: Pick<PipelineFault, 'state'>): OrderStanding {
  const live = i.liveProgress, next = i.recovery;
  if (i.startsAfterRestart) return { state: 'ai', doing: 'restart' };
  if (isIdea(i)) return { state: 'idea' };
  if (i.undo?.state === 'running') return { state: 'ai', doing: 'undoing' };
  if (i.status === 'shipped' || i.status === 'dropped') return { state: 'done' };
  if (i.manualControl || i.takeover === 'open') return { state: 'you', why: 'hand' };
  if (live && live.phase !== 'queued') return { state: 'ai', doing: 'live' };
  if (i.status === 'coordinating') return { state: 'ai', doing: 'children' };
  if (i.status === 'triaging') return { state: 'ai', doing: 'triaging' };
  if (i.status === 'in_progress' || i.status === 'verifying') return { state: 'ai', doing: 'working' };
  if (i.status === 'queued') return { state: 'ai', doing: 'queued' };
  if (i.status === 'needs_info') {
    const question = cleanAgentText(i.pendingQuestion?.body) || cleanAgentText(i.nextStep?.issue ?? i.cloudProgressNote);
    return isOwnOrder(i) ? { state: 'you', why: 'reply', question } : { state: 'customer', question };
  }
  if (isStoppedByOwner(i)) return { state: 'you', why: 'resume' };
  if (fault) return fault.state === 'stopped' ? { state: 'you', why: 'fault' } : { state: 'ai', doing: 'fault' };
  if (i.nextStep?.kind === 'retry') return { state: 'ai', doing: 'retry' };
  if (i.issue) return { state: 'you', why: 'issue' };
  if (next?.state === 'checking') return { state: 'ai', doing: 'checking' };
  if (next?.action === 'check') return { state: 'ai', doing: 'check_later' };
  if (i.status === 'ready_review') return { state: 'you', why: i.availableActions.includes('ship') ? 'ship' : 'look' };
  if (next?.action === 'start') return { state: 'ai', doing: 'starting' };
  if (next?.action === 'split') return { state: 'ai', doing: 'splitting' };
  // Words that the last run did not read start the next one within seconds.
  if (next?.state === 'scheduled') return { state: 'ai', doing: 'new_message' };
  if (openSplitPlan(i).length) return { state: 'you', why: 'plan' };
  const judged = isUnjudged(i.triageReason) ? '' : cleanAgentText(i.triageReason);
  // A question from triage can be answered now, without waiting for a check.
  if (next?.reason && !i.nextStep && !(i.triageRoute === 'needs_human' && judged)) return { state: 'you', why: 'unchecked' };
  if (i.nextStep?.kind === 'verify') return { state: 'you', why: 'check' };
  if (i.nextStep) {
    // The brief holds the background of the question, so show it as well.
    const issue = cleanAgentText(i.nextStep.issue), brief = cleanAgentText(i.triageSummary);
    return { state: 'you', why: 'question', question: issue && brief.includes(issue) ? brief : issue || judged };
  }
  if (i.stage === 'intake' || isUnjudged(i.triageReason)) return { state: 'you', why: 'judge' };
  // Triage decided that a person has to look, so turning on automatic work would not start it.
  const waitsForOwner = i.triageRoute === 'needs_human' || i.triageRoute === 'reply_user';
  return waitsForOwner ? { state: 'you', why: 'question', question: judged } : { state: 'you', why: 'fix' };
}

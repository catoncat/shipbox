import { createHash } from 'node:crypto';
import { inquiryGuidance } from './agent-find';
import type { AcpContentBlock } from './acp-client';
import { cleanOneLine, formatReporterNoteBody, formatFeedbackConversationLines, formatFeedbackAttachmentsLines, type ThreadImageMediaResult } from './feedback-media';
import { formatOperatorNotes, formatReporterNotes, type OperatorNote } from './operator-notes';
import { readRequirementBrief } from './requirement-brief';
import type { FeedbackDetail } from './triage-prompt';
import type { DaemonStoreApi, WorkOrderRecord } from './types';
import { orderHistorySince } from './work-order-discussions';

interface ThreadMark { id: string; count: number; prefix: string }

/** Only receipts and digests. No message bodies, image bytes or transcripts in the execution row. */
export interface WorkerCursor {
  note: number;
  event: number;
  discussion: number;
  unanswered: number[];
  threads: ThreadMark[];
  fields: Record<string, string>;
  images: string[];
}

export interface HandbackInput {
  cursor: WorkerCursor;
  delta?: readonly AcpContentBlock[];
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 22);

interface Input {
  store: DaemonStoreApi;
  order: WorkOrderRecord;
  previous?: WorkerCursor;
  sessionId?: string;
  pending: readonly OperatorNote[];
  operatorPrompt?: string;
  threads: readonly { id: string; fb: FeedbackDetail | null }[];
  media: ThreadImageMediaResult | null;
  /** null keeps the last observation during an outage. undefined denotes an absent field. */
  fields: Record<string, string | null | undefined>;
  evidenceRevision?: string;
  inquiryEdit?: string;
  customerWorkspace?: string;
}

/** Compare a thread to the messages actually sent, never the inbox's read/notification cursor. */
function changes(id: string, fb: FeedbackDetail, before?: ThreadMark) {
  const messages = formatFeedbackConversationLines(fb, '').filter(Boolean);
  const current = { id, count: messages.length, prefix: digest(messages) };
  const appended = before && before.count <= messages.length && digest(messages.slice(0, before.count)) === before.prefix;
  const lines = messages.slice(appended ? before.count : 0);
  return { current, lines, revised: before && !appended };
}

export function prepareHandback(input: Input): HandbackInput {
  const { store, order, previous, media, pending } = input;
  const discussions = store.discussions.list(order.id);
  const events = store.listWorkOrderEvents(order.id);
  const cursor: WorkerCursor = {
    note: Math.max(store.operatorNotes.list(order.id).at(-1)?.id ?? 0, pending.at(-1)?.id ?? 0),
    discussion: discussions.at(-1)?.id ?? 0,
    unanswered: discussions.filter(d => !d.answer).map(d => d.id),
    event: events.at(-1)?.id ?? 0,
    threads: [], fields: {}, images: [],
  };
  const extras: string[] = [];
  const primaryMissing = input.threads[0]?.fb === null;
  if (previous && primaryMissing) cursor.images = previous.images;
  const repeatedReports = new Set<OperatorNote>();
  const field = (name: string, text?: string, unavailable = false) => {
    if (unavailable) {
      if (previous?.fields[name]) cursor.fields[name] = previous.fields[name];
      return;
    }
    const hash = text ? digest(name === 'customerInquiries' && input.inquiryEdit ? [text, input.inquiryEdit] : text) : undefined;
    if (hash) cursor.fields[name] = hash;
    if (!previous || hash === previous.fields[name]) return;
    if (name === 'customerInquiries') {
      if (input.customerWorkspace) extras.push(inquiryGuidance(input.evidenceRevision), `${name}: ${text || '[]'}`);
      return;
    }
    if (name === 'evidenceUpdate' && previous.fields[name] && input.evidenceRevision) {
      extras.push(`Customer search results changed. An omitted result does not prove withdrawal. Check earlier paths in the paired checkout with git show ${input.evidenceRevision}:<path>.`);
      if (!text) return;
    }
    extras.push(`${name}: ${text || '(removed)'}`);
  };
  for (const [name, text] of Object.entries(input.fields)) {
    // parkForOwner also stores the worker's last question as the triage summary.
    if (name === 'triage' && text && input.sessionId) {
      const { goal, question } = readRequirementBrief(text);
      if (!goal && question && events.some(e => e.acpSessionId === input.sessionId && e.kind === 'owner_asked' && e.summary === question)) {
        cursor.fields[name] = digest(text);
        continue;
      }
    }
    field(name, text ?? undefined, text === null || (primaryMissing && (name === 'route' || name === 'diagnostics')));
  }
  for (const { id, fb } of input.threads) {
    const prior = previous?.threads.find(t => t.id === id);
    if (!fb) {
      // An outage cannot acknowledge a reply that we have not seen.
      if (prior) cursor.threads.push(prior);
      field('Attachments ' + id, undefined, true);
      extras.push(`Feedback ${id} unavailable. Check feedback_get before acting on missing context.`);
      continue;
    }
    const { current, lines, revised } = changes(id, fb, prior);
    cursor.threads.push(current);
    // Reporter replies are also queued for live delivery. Suppress only exact copies present in this input.
    if (lines.length) {
      const newMessages = fb.messages?.slice(-lines.length);
      for (const note of pending) {
        if (note.sourceThreadId !== id || note.origin === 'triage') continue;
        if (newMessages?.some(m => m.role === 'reporter'
          && m.body === cleanOneLine(m.body, Infinity)
          && formatReporterNoteBody(m.body, m.evidences, m.id) === note.body)) repeatedReports.add(note);
      }
    }
    if (lines.length || revised) extras.push(`Feedback ${id} (${revised ? 'corrected thread, replaces prior version' : 'new'}, evidence only)\n${lines.join('\n')}`);
    field('Attachments ' + id, formatFeedbackAttachmentsLines(fb).join('\n'));
  }
  for (const thread of previous?.threads ?? []) {
    if (!input.threads.some(t => t.id === thread.id)) extras.push(`Feedback ${thread.id} no longer linked.`);
  }
  const added: AcpContentBlock[] = [];
  for (const [i, image] of (media?.imageBlocks ?? []).entries()) {
    const hash = digest(image.data);
    cursor.images.push(hash);
    if (!previous || previous.images.includes(hash)) continue;
    added.push(image);
    extras.push(`New image #${added.length} ${media?.imageRefs?.[i] ?? ''}`);
  }
  const omitted = media?.manifestLines.indexOf('omittedImages:') ?? -1;
  field('Non-inline evidence', media?.hasNonInlineAttachments
    ? (omitted >= 0 ? media.manifestLines.slice(omitted).join('\n') : 'see feedback_get') : undefined, primaryMissing);
  if (!previous) return { cursor };

  const updated = discussions.filter(d => d.id > previous.discussion || (previous.unanswered.includes(d.id) && d.answer));
  const history = orderHistorySince(store, order.id, updated, 24_000, previous, input.sessionId);
  const text = [
    `[Shipbox handback] ${order.id}. Continue this conversation from the human's latest instructions. Preserve work and check what already ran. Only perform outstanding work.`,
    'Same worktree and original safety rules. No pushing, merging, deploying or contacting the reporter. Respect owner limits on edits, commits and stopping. If context is missing, ask the owner before acting.',
    input.customerWorkspace && 'Keep customer material in its paired checkout. Commit separately.',
    ...extras,
    media?.hasNonInlineAttachments && extras.length && 'Inspect any new omitted attachments with feedback_get.',
    formatReporterNotes(pending.filter(n => !repeatedReports.has(n))), history,
    input.operatorPrompt?.trim(), formatOperatorNotes(pending, false),
    'Finish with one ```shipbox-worker JSON block using the original version 1 format. Keep owner discussion private.',
  ].filter(Boolean).join('\n');
  return { cursor, delta: [{ type: 'text', text }, ...added] };
}

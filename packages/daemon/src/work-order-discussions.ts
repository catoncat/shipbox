import type { Database } from 'bun:sqlite';
import { collectWorkOrderThreadIds } from './work-order-state';
import { noteText } from './operator-notes';
import type { DaemonStoreApi, WorkOrderDiscussion, WorkOrderRecord } from './types';

interface DiscussionRow {
  id: number;
  work_order_id: string;
  question: string;
  answer: string;
  model: string | null;
  account_slot: number | null;
  cost_cny: number | null;
  head_sha: string | null;
  files_json: string | null;
  created_at: string;
}

const toDiscussion = (r: DiscussionRow): WorkOrderDiscussion => ({
  id: r.id,
  workOrderId: r.work_order_id,
  question: r.question,
  ...(r.files_json ? { files: JSON.parse(r.files_json) as string[] } : {}),
  answer: r.answer,
  model: r.model,
  accountSlot: r.account_slot,
  costCny: r.cost_cny,
  headSha: r.head_sha,
  createdAt: r.created_at,
});

export interface AskInput {
  readonly workOrderId: string;
  readonly question: string;
  readonly files?: readonly string[];
}

export type DiscussionAnswer = Pick<WorkOrderDiscussion, 'answer'> & Partial<Pick<WorkOrderDiscussion, 'model' | 'accountSlot' | 'costCny' | 'headSha'>>;

export class WorkOrderDiscussionsRepo {
  constructor(private readonly db: Database) {}

  /** Saved before the AI starts, so a crash or a failed answer never loses what the owner said. Asking the same thing again after a failure is the same question. */
  ask({ workOrderId, question, files }: AskInput): WorkOrderDiscussion {
    const last = this.recent(workOrderId, 1)[0];
    const again = last && !last.answer && last.question === question ? last : undefined;
    const now = new Date().toISOString();
    const attached = files?.length ? JSON.stringify(files) : null;
    const row = again
      ? this.db.query<DiscussionRow, [string, string | null, number]>(
        'UPDATE work_order_discussions SET created_at = ?, files_json = COALESCE(?, files_json) WHERE id = ? RETURNING *',
      ).get(now, attached, again.id)!
      : this.db.query<DiscussionRow, [string, string, string, string | null]>(
        "INSERT INTO work_order_discussions (work_order_id, question, answer, created_at, files_json) VALUES (?, ?, '', ?, ?) RETURNING *",
      ).get(workOrderId, question, now, attached)!;
    return toDiscussion(row);
  }

  answer(id: number, { answer, model, accountSlot, costCny, headSha }: DiscussionAnswer): WorkOrderDiscussion {
    return toDiscussion(this.db.query<DiscussionRow, [string, string | null, number | null, number | null, string | null, number]>(
      'UPDATE work_order_discussions SET answer = ?, model = ?, account_slot = ?, cost_cny = ?, head_sha = ? WHERE id = ? RETURNING *',
    ).get(answer, model ?? null, accountSlot ?? null, costCny ?? null, headSha ?? null, id)!);
  }

  /** The message turned out to be work and goes on as a note. */
  withdraw(id: number): void {
    this.db.run('DELETE FROM work_order_discussions WHERE id = ?', [id]);
  }

  list(workOrderId: string): WorkOrderDiscussion[] {
    return this.db.query<DiscussionRow, [string]>(
      'SELECT * FROM work_order_discussions WHERE work_order_id = ? ORDER BY id ASC',
    ).all(workOrderId).map(toDiscussion);
  }

  recent(workOrderId: string, limit = 3): WorkOrderDiscussion[] {
    const safeLimit = Math.max(1, Math.min(20, Math.trunc(limit)));
    return this.db.query<DiscussionRow, [string, number]>(
      'SELECT * FROM work_order_discussions WHERE work_order_id = ? ORDER BY id DESC LIMIT ?',
    ).all(workOrderId, safeLimit).reverse().map(toDiscussion);
  }
}

/** The same order may have several questions, follow-ups and corrections. Keep their sources and times without pairing by proximity. */
export function readOwnerHistory(store: DaemonStoreApi, order: WorkOrderRecord) {
  const { id, appId, title } = order;
  return store.atomic(() => {
    const events = store.listWorkOrderEvents(id)
      .filter(e => ['owner_asked', 'decided', 'shipped', 'reopened', 'dropped'].includes(e.kind))
      .map(({ id: eventId, kind, createdAt, summary, resolutionKind }) => ({
        createdAt, eventId, kind: kind === 'owner_asked' ? 'questionToOwner' : kind === 'decided' ? 'workerChoice' : kind,
        ...(kind === 'owner_asked' || kind === 'decided' ? { text: summary } : { resolutionKind }),
      }));
    const notes = store.operatorNotes.list(id)
      .filter(n => !n.origin || n.origin === 'request' || n.origin === 'merge')
      .map(({ createdAt, id: noteId, body, files, deliveredAt, unconfirmed, origin }) => {
        if (origin === 'merge') return { createdAt, noteId, kind: 'merge' };
        return {
          createdAt, noteId, kind: origin === 'request' ? 'runInstruction' : 'operatorNote', text: body,
          attachmentCount: files?.length, deliveredAt, unconfirmed,
        };
      });
    const discussions = store.discussions.list(id).map(({ createdAt, id: discussionId, question, answer, files }) => ({
      createdAt, discussionId, kind: 'discussion', ownerQuestion: question, agentReply: answer, attachmentCount: files?.length,
    }));
    const ownerHistory = [...events, ...notes, ...discussions].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { id, appId, title, threadIds: collectWorkOrderThreadIds(order), ownerHistory };
  });
}

/** The conversation an idea grew out of is its specification, so it is passed on whole. Only the oldest answers give way when it is too long. */
function discussionEntries(discussions: readonly WorkOrderDiscussion[], maxChars = 24_000) {
  let left = maxChars;
  return discussions.toReversed().map(d => {
    const q = noteText({ body: d.question.trim(), files: d.files });
    const answer = d.answer.trim() || '（没有得到回答）';
    const a = answer.length > left ? `${answer.slice(0, Math.max(0, left))}…` : answer;
    left -= q.length + a.length;
    return { at: d.createdAt, line: `问${d.headSha ? ` @ ${d.headSha.slice(0, 10)}` : ''}：${q}\n答：${a}` };
  }).reverse();
}

export function formatDiscussionContext(discussions: readonly WorkOrderDiscussion[], maxChars?: number): string | null {
  if (!discussions.length) return null;
  const blocks = discussionEntries(discussions, maxChars).map(entry => entry.line);
  return `EARLIER CONVERSATION WITH THE OWNER, oldest first. What the owner says (问) is part of the request, and a later message overrides an earlier one. The answers (答) come from reading the code only, so verify current files before editing:\n${blocks.join('\n\n')}`;
}

/** A new session needs both sides of "go with the recommendation" and the boundary of each closed round. */
export function formatOrderHistory(store: DaemonStoreApi, workOrderId: string, maxDiscussionChars?: number): string | undefined {
  return orderHistorySince(store, workOrderId, store.discussions.recent(workOrderId, 20), maxDiscussionChars);
}

export function orderHistorySince(
  store: DaemonStoreApi, workOrderId: string, discussions: readonly WorkOrderDiscussion[], maxDiscussionChars?: number,
  after?: { note: number; event: number }, sessionId?: string,
): string | undefined {
  const history = discussionEntries(discussions, maxDiscussionChars);
  for (const { id, kind, createdAt: at, summary, resolutionKind, acpSessionId } of store.listWorkOrderEvents(workOrderId)) {
    if (after && id <= after.event) continue;
    if (sessionId && acpSessionId === sessionId && (kind === 'owner_asked' || kind === 'decided')) continue;
    if (kind === 'owner_asked' && summary) history.push({ at, line: 'question to owner ' + JSON.stringify(summary) });
    if (kind === 'decided' && summary) history.push({ at, line: 'worker choice ' + JSON.stringify(summary) });
    if (kind === 'shipped' || kind === 'dropped') history.push({ at, line: 'closed ' + (resolutionKind ?? 'without a recorded resolution') });
    if (kind === 'reopened') history.push({ at, line: kind });
  }
  // The pending queue is sent separately. Keep the original text, including the end of long decisions.
  for (const note of store.operatorNotes.list(workOrderId)) {
    if (!note.deliveredAt || note.origin === 'merge' || note.sourceThreadId || (after && note.id <= after.note)) continue;
    history.push({ at: note.createdAt, line: `owner #${note.id} ${JSON.stringify(note.files?.length ? noteText(note) : note.body)}` });
  }
  if (!history.length) return;
  return [
    'Order history, oldest first. Keep applicable constraints. Later owner decisions supersede earlier ones. In discussions the owner asks (问) and the agent replies (答). Agent suggestions and questions are not approvals. Do not repeat completed work.',
    ...history.sort((a, b) => a.at.localeCompare(b.at)).map(({ at, line }) => `[${at}] ${line}`),
  ].join('\n');
}

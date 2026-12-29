import type { Database } from 'bun:sqlite';
import { noteText } from './operator-notes';
import type { WorkOrderDiscussion } from './types';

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

/** The conversation an idea grew out of is its specification, so it is passed on whole. Only the oldest answers give way when it is too long. */
export function formatDiscussionContext(discussions: readonly WorkOrderDiscussion[], maxChars = 24_000): string | null {
  if (!discussions.length) return null;
  let left = maxChars;
  const blocks = discussions.toReversed().map(d => {
    const q = noteText({ body: d.question.trim(), files: d.files });
    const answer = d.answer.trim() || '（没有得到回答）';
    const a = answer.length > left ? `${answer.slice(0, Math.max(0, left))}…` : answer;
    left -= q.length + a.length;
    return `问${d.headSha ? ` @ ${d.headSha.slice(0, 10)}` : ''}：${q}\n答：${a}`;
  }).reverse();
  return `EARLIER CONVERSATION WITH THE OWNER, oldest first. What the owner says (问) is part of the request, and a later message overrides an earlier one. The answers (答) come from reading the code only, so verify current files before editing:\n${blocks.join('\n\n')}`;
}

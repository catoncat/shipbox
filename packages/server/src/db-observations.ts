import type { Database } from 'bun:sqlite';
import { isClosedFeedbackStatus, type FeedbackSubmissionInput } from '../../core/src/types';
import type { RecordEventInput } from './db-events';
import type { FeedbackRow } from './db-thread-mappers';

export const OBSERVATION_SQL = `(confirmed_at IS NULL AND source IN ('agent', 'external'))`;

// Transport retries use clientMessageId. Separate tool calls can describe the same
// issue, but only a signed reporter and an exact conversation key establish that.
export function findOpenObservation(db: Database, input: FeedbackSubmissionInput, owner: string | null) {
  const extra = input.context?.extra;
  if (!owner?.startsWith('sub:') || extra?.source !== 'agent' || !extra.thread || !extra.observationKey) return null;
  return db.query<FeedbackRow, (string | null)[]>(`
    SELECT * FROM feedback WHERE app_id=? AND reporter_key=? AND route=? AND status='open' AND confirmed_at IS NULL
      AND source='agent'
      AND json_extract(context_json,'$.extra.thread')=?
      AND json_extract(context_json,'$.extra.businessShop') IS ?
      AND json_extract(context_json,'$.extra.observationKey')=? LIMIT 1
  `).get(input.appId, owner, input.route, extra.thread, extra.businessShop ?? null, extra.observationKey);
}

type Claim = { appId: string; owner: string; conversation: string };

// One receipt, one entry into the work queue. Both changes commit with the event.
export function reviewObservation(
  db: Database, recordEvent: (event: RecordEventInput) => void, id: string,
  decision: 'confirm' | 'dismiss', claim?: Claim,
): boolean {
  const row = db.query<FeedbackRow & { thread: string | null }, [string]>(`
    SELECT *, json_extract(context_json,'$.extra.thread') AS thread
    FROM feedback WHERE id=?
  `).get(id);
  if (!row) return false;
  if (claim) {
    if (row.app_id !== claim.appId || row.reporter_key !== claim.owner || !claim.conversation || row.thread !== claim.conversation) return false;
    if (row.source === 'delegated') return true;
    if (row.source !== 'agent') return false;
  } else {
    if (row.source !== 'agent' && row.source !== 'external') return false;
    if (row.confirmed_at) return decision === 'confirm';
  }
  if (!claim && isClosedFeedbackStatus(row.status)) return decision === 'dismiss' && row.status === 'wontfix';
  const now = new Date().toISOString();
  if (decision === 'dismiss') {
    db.run("UPDATE feedback SET status='wontfix', updated_at=? WHERE id=?", [now, id]);
    // Older daemons may already have a work order for this thread.
    recordEvent({
      eventType: 'feedback.updated', appId: row.app_id, threadId: id, createdAt: now,
      payload: { status: 'wontfix', kind: row.kind, source: row.source },
    });
    return true;
  }
  // Ignoring a suggestion does not reject a later request by its owner.
  const status = !row.confirmed_at && row.status === 'wontfix' ? 'open' : row.status;
  db.run(`UPDATE feedback SET confirmed_at=COALESCE(confirmed_at, ?), updated_at=?, status=?,
    context_json=CASE WHEN ? THEN json_set(context_json,'$.extra.source','delegated') ELSE context_json END
    WHERE id=?`, [now, now, status, claim ? 1 : 0, id]);
  if (!row.confirmed_at && status === 'open') {
    recordEvent({
      eventType: 'feedback.created', appId: row.app_id, threadId: id, createdAt: now,
      payload: {
        title: row.title, route: row.route, pageTitle: row.page_title, status, kind: row.kind,
        source: claim ? 'delegated' : row.source, confirmedAt: now,
      },
    });
  }
  return true;
}

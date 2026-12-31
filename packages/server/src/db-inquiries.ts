import type { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { BoundaryValidationError, parseAdminReplyInput, parseAppId } from '../../core/src/validation';
import { signedReporterKey, verifyInquiryRecipient } from '../../core/src/reporter-auth';
import type { FeedbackRow } from './db-thread-mappers';

// Only the recipient sees a pending question. The researcher can still retrieve
// the receipt by ID after completion or expiry, without enqueueing a work order.
export const CURRENT_INQUIRY = "(inquiry_key IS NULL OR created_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days'))";
const DAY = 86400000;
function required(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new BoundaryValidationError('invalid_inquiry', 'Missing or invalid inquiry field');
  return value.trim();
}

function resolveRecipient(db: Database, raw: Record<string, unknown>, appId: string, name: string) {
  if (raw.anchorId !== undefined) {
    if (raw.recipientId !== undefined || raw.recipientAssertion !== undefined) {
      throw new BoundaryValidationError('invalid_inquiry', 'Supply only one recipient source');
    }
    const anchor = required(raw.anchorId, 80);
    const ref = db.query<FeedbackRow, [string, string]>(
      'SELECT * FROM feedback WHERE id=? AND app_id=? AND inquiry_key IS NULL',
    ).get(anchor, appId);
    if (ref?.reporter_key?.startsWith('sub:' + appId + ':') && ref.reporter_name === name) {
      return { reporterKey: ref.reporter_key, route: ref.route.split(/[?#]/)[0] || '/', anchor };
    }
  } else {
    const sub = required(raw.recipientId, 128);
    const token = required(raw.recipientAssertion, 2048);
    const app = db.query<{ reporter_secret: string | null }, [string]>(
      'SELECT reporter_secret FROM apps WHERE app_id=?',
    ).get(appId);
    if (app?.reporter_secret && verifyInquiryRecipient(token, app.reporter_secret, { appId, sub, name })) {
      return { reporterKey: signedReporterKey(appId, sub), route: '/', anchor: undefined };
    }
  }
  throw new BoundaryValidationError('recipient_mismatch', 'A signed recipient matching this app and name is required', 409);
}

export function askReporter(db: Database, raw: Record<string, unknown>, replayKey?: string) {
  const appId = parseAppId(raw.appId);
  const recipient = required(raw.recipient, 80);
  const title = required(raw.title, 100);
  const key = required(replayKey, 100);
  const message = required(raw.body, 600);
  const { author, quickReplies } = parseAdminReplyInput({ body: message, author: raw.author, quickReplies: raw.quickReplies });
  if (quickReplies.length > 4) throw new BoundaryValidationError('invalid_inquiry', 'At most four suggestions');
  const now = new Date().toISOString();
  return db.transaction(() => {
    const { reporterKey, route, anchor } = resolveRecipient(db, raw, appId, recipient);
    const existing = db.query<FeedbackRow, [string, string]>(
      'SELECT * FROM feedback WHERE app_id=? AND inquiry_key=?',
    ).get(appId, key);
    const context = JSON.stringify({ extra: { source: 'inquiry', thread: anchor } });
    if (existing) {
      const msg = db.query<{author:string; quick_replies_json:string}, [string]>(
        "SELECT author,quick_replies_json FROM feedback_messages WHERE thread_id=? AND role='agent'",
      ).get(existing.id);
      if (existing.reporter_key !== reporterKey || existing.reporter_name !== recipient
        || existing.title !== title || existing.message !== message
        || existing.context_json !== context || msg?.author !== author || msg.quick_replies_json !== JSON.stringify(quickReplies))
        throw new BoundaryValidationError('inquiry_conflict', 'Key already used for another question', 409);
      return { id: existing.id, createdAt: existing.created_at, replayed: true };
    }
    if (db.query(`SELECT 1 FROM feedback WHERE app_id=? AND reporter_key=? AND inquiry_key IS NOT NULL
      AND (created_at>? OR (status='needs_info' AND ${CURRENT_INQUIRY})) LIMIT 1`).get(
        appId, reporterKey, new Date(Date.parse(now)-DAY).toISOString(),
      )) throw new BoundaryValidationError('inquiry_pending', 'Wait for the previous question or the next day', 429);
    const id = 'fb_' + randomBytes(12).toString('hex');
    db.run(`INSERT INTO feedback(id, app_id, status, title, message, route, page_title, viewport_json, anchors_json,
      context_json, diagnostics_json, reporter_key, reporter_name, unread_by_reporter, audience_groups_json,
      inquiry_key, created_at, updated_at)
      VALUES (?,?,'needs_info',?,?,?,?,'{"width":0,"height":0,"dpr":1}','[]',?,
        '{"consoleErrors":[],"failedRequests":[]}',?,?,1,'[]',?,?,?)`,
      [id, appId, title, message, route, title, context,
        reporterKey, recipient, key, now, now]);
    db.run(`INSERT INTO feedback_messages(id, thread_id, role, author, body, quick_replies_json, created_at)
      VALUES (?,?,'agent',?,?,?,?)`, ['msg_' + randomBytes(12).toString('hex'), id, author, message, JSON.stringify(quickReplies), now]);
    return { id, createdAt: now, replayed: false };
  }).immediate();
}

import type { Database } from 'bun:sqlite';
import type { AppPlan, FeedbackStatus } from '@shipbox/core';
import { reporterNote } from '../../core/src/reporter-notes';
import { isClosedFeedbackStatus } from '../../core/src/types';
import { BoundaryValidationError } from '../../core/src/validation';
import type { FeedbackRow } from './db-thread-mappers';
import { deliveryFor } from './delivery';

export function stageFollowUp(db: Database, row: FeedbackRow, plan: AppPlan) {
  const ctx = JSON.parse(row.context_json ?? 'null');
  if (
    !row.reporter_key?.startsWith('sub:') ||
    !ctx?.extra?.personalApps ||
    row.kind === 'requirement' ||
    !['user', 'delegated'].includes(row.source) ||
    deliveryFor(db, row.id) ||
    isClosedFeedbackStatus(row.status)
  ) {
    throw new BoundaryValidationError('invalid_follow_up', 'Cannot stage a personal application for this thread', 409);
  }
  db.run('INSERT OR REPLACE INTO pending_app_plans(thread_id,data) VALUES (?,?)', [row.id, JSON.stringify(plan)]);
}

export function cancelFollowUp(db: Database, id: string) {
  db.run('DELETE FROM pending_app_plans WHERE thread_id=?', [id]);
}

// Called inside both completion transactions, including no-code resolution by reply.
export function finishPlatform(db: Database, row: FeedbackRow, status?: FeedbackStatus): string | undefined {
  if (status === 'wontfix') cancelFollowUp(db, row.id);
  if (status !== 'resolved') return;
  const staged = db
    .query<{ data: string }, [string]>('SELECT data FROM pending_app_plans WHERE thread_id=?')
    .get(row.id);
  if (!staged) {
    // A shipped work order can send both a status PATCH and a resolution message.
    const delivery = deliveryFor(db, row.id);
    if (row.status === 'needs_info' && delivery?.afterPlatform && delivery.state === 'offered') {
      return row.progress_note ?? reporterNote('followUpPending');
    }
    return;
  }
  cancelFollowUp(db, row.id);
  if (deliveryFor(db, row.id)) return;
  const plan = JSON.parse(staged.data) as AppPlan;
  db.run('INSERT INTO app_deliveries(thread_id,data) VALUES (?,?)', [
    row.id,
    JSON.stringify({ ...plan, state: 'offered', afterPlatform: true }),
  ]);
  return reporterNote('followUpOffer', { title: plan.title });
}

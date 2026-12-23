import type { Database } from 'bun:sqlite';
import type { AppDelivery } from '../../core/src/delivery';
import { defaultAuthors, reporterNote } from '../../core/src/reporter-notes';
import type { InboxStore } from './db';

export function deliveryFor(db: Database, id: string): AppDelivery | undefined {
  const row = db.query<{ data: string }, [string]>('SELECT data FROM app_deliveries WHERE thread_id=?').get(id);
  return row ? JSON.parse(row.data) : undefined;
}

export function actOnDelivery(
  db: Database,
  store: InboxStore,
  appId: string,
  owner: string,
  id: string,
  body: Record<string, unknown>,
) {
  const row = db
    .query<{ status: string }, string[]>('SELECT status FROM feedback WHERE id=? AND app_id=? AND reporter_key=?')
    .get(id, appId, owner);
  if (!row) return null;
  const delivery = deliveryFor(db, id);
  if (!delivery) return null;
  const conversation = String(body.conversation ?? '').slice(0, 180);
  if (!conversation) return null;
  if (body.action === 'start' && row.status === 'needs_info' && delivery.state === 'offered') {
    delivery.state = 'running';
    delivery.conversation = conversation;
  } else if (delivery.state === 'running' && conversation === delivery.conversation && row.status === 'in_progress') {
    if (body.action === 'created' && typeof body.artifact === 'string' && body.artifact) {
      delivery.state = 'created';
      delivery.artifact = body.artifact.slice(0, 180);
    } else if (body.action === 'failed') delivery.state = 'failed';
    else return null;
  } else return null;
  db.run('UPDATE app_deliveries SET data=? WHERE thread_id=?', [JSON.stringify(delivery), id]);
  const created = delivery.state === 'created',
    failed = delivery.state === 'failed';
  const note = created
    ? reporterNote('appCreated')
    : failed
      ? reporterNote('appFailed')
      : reporterNote('appRunning');
  store.addAdminReply(id, {
    role: 'system',
    author: defaultAuthors.workspace,
    body: note,
    quickReplies: [],
    progressNote: created ? null : note,
    status: created ? 'resolved' : failed ? 'needs_info' : 'in_progress',
  });
  if (failed)
    store.addReporterReply({
      threadId: id,
      appId,
      reporterKey: owner,
      reply: { body: '个人应用生成未完成，请核查能力缺口：' + String(body.reason ?? '').slice(0, 250), items: [] },
    });
  return delivery;
}

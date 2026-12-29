import type { Database } from 'bun:sqlite';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';

/** Everything one reporter sent to one app. An anonymous report has no reporter, so it stands alone. */
export interface Person {
  readonly appId: string;
  readonly reporterKey: string | null;
  readonly name: string | null;
  readonly threadIds: readonly string[];
}

const IN = 'IN (SELECT value FROM json_each(?))';
const ids = (values: readonly string[]) => JSON.stringify(values);

export function findPerson(db: Database, query: { readonly feedbackId: string } | { readonly appId: string; readonly user: string }): Person | null {
  type Row = { id: string; appId: string; key: string | null; name: string | null };
  const fields = 'SELECT id, app_id AS appId, reporter_key AS key, reporter_name AS name FROM feedback';
  const first = 'feedbackId' in query
    ? db.query<Row, [string]>(`${fields} WHERE id = ?`).get(query.feedbackId)
    : db.query<Row, [string, string]>(`${fields} WHERE app_id = ? AND reporter_key = ? ORDER BY created_at DESC LIMIT 1`)
      .get(query.appId, `sub:${query.appId}:${query.user}`);
  if (!first) return null;
  const { appId, key, name } = first;
  const rows = key
    ? db.query<{ id: string }, [string, string]>('SELECT id FROM feedback WHERE app_id = ? AND reporter_key = ? ORDER BY created_at').all(appId, key)
    : [first];
  return { appId, reporterKey: key, name, threadIds: rows.map(row => row.id) };
}

/**
 * Removes feedback with its messages, events and uploads from a data directory, which may be a backup.
 * With a reporter, it also removes what that person wrote in the feedback of others.
 */
export function eraseFeedback(db: Database, dir: string, { appId, reporterKey, threadIds }: Omit<Person, 'name'>): { readonly assetIds: readonly string[]; readonly commented: readonly string[] } {
  const threads = db.query<{ id: string; ext: string | null }, [string, string, string | null]>(
    `SELECT id, screenshot_ext AS ext FROM feedback WHERE id ${IN} OR (app_id = ? AND reporter_key = ?)`,
  ).all(ids(threadIds), appId, reporterKey);
  const gone = ids(threads.map(row => row.id));
  const assets = db.query<{ id: string; ext: string }, [string, string, string | null]>(
    `SELECT id, ext FROM assets WHERE linked_thread_id ${IN} OR (app_id = ? AND reporter_key = ?)`,
  ).all(gone, appId, reporterKey);
  // Files first. If this is interrupted, the rows are still there to try again.
  const uploads = [...assets.map(({ id, ext }) => `assets/${id}.${ext}`), ...threads.flatMap(({ id, ext }) => ext ? `shots/${id}.${ext}` : [])];
  // A backup made before 0.8 is only a database file and has no uploads.
  for (const file of uploads.map(name => path.join(dir, name))) if (existsSync(file)) rmSync(file);
  const files = assets.map(row => row.id);
  // Backups made before 0.8 do not know who wrote a message.
  const knowsAuthor = db.query("SELECT 1 FROM pragma_table_info('feedback_messages') WHERE name = 'author_key'").get();
  const comments = reporterKey && knowsAuthor ? db.query<{ id: string; threadId: string }, [string, string, string]>(
    `SELECT m.id, m.thread_id AS threadId FROM feedback_messages m JOIN feedback f ON f.id = m.thread_id
     WHERE m.author_key = ? AND f.app_id = ? AND m.thread_id NOT ${IN}`,
  ).all(reporterKey, appId, gone) : [];
  const said = ids(comments.map(row => row.id));
  db.transaction(() => {
    db.run(`DELETE FROM feedback_evidences WHERE asset_id ${IN}`, [ids(files)]);
    db.run(`UPDATE feedback SET primary_asset_id = NULL WHERE primary_asset_id ${IN}`, [ids(files)]);
    db.run(`DELETE FROM feedback_messages WHERE id ${IN}`, [said]);
    db.run(`DELETE FROM feedback WHERE id ${IN}`, [gone]);
    db.run(`DELETE FROM assets WHERE id ${IN}`, [ids(files)]);
    db.run(`DELETE FROM events WHERE thread_id ${IN} OR json_extract(payload_json, '$.messageId') ${IN}`, [gone, said]);
    db.run(`UPDATE error_groups SET linked_thread_ids_json = (
        SELECT json_group_array(value) FROM json_each(linked_thread_ids_json) WHERE value NOT ${IN}
      ) WHERE EXISTS (SELECT 1 FROM json_each(linked_thread_ids_json) WHERE value ${IN})`, [gone, gone]);
  })();
  return { assetIds: files, commented: [...new Set(comments.map(row => row.threadId))] };
}

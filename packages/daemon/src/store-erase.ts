import type { Database } from 'bun:sqlite';

/** Stands in for the title of an order whose feedback was deleted. */
export const ERASED_TITLE = '已删除的反馈';

const IN = 'IN (SELECT value FROM json_each(?))';
/** Columns that can quote a customer. What stays is needed for costs, deliveries and undo. */
const TEXT: Readonly<Record<string, readonly string[]>> = {
  work_orders: [
    'triage_reason', 'triage_summary', 'acceptance', 'worker_summary', 'worker_error', 'proof_json', 'split_plan_json', 'split_dedupe_key',
    'pending_question_json', 'outbound_draft', 'coordination_reason', 'next_step_json', 'acp_session_id', 'session_ref',
  ],
  work_order_events: ['summary', 'error'],
  work_order_runs: ['error'],
  work_order_deliveries: ['error'],
};

/** Removes all text about these orders from a daemon database, which may be a backup made by an older version. The bytes go with the next VACUUM. */
export function eraseOrderText(db: Database, orderIds: readonly string[], threadId: string | null) {
  const orders = JSON.stringify(orderIds);
  const columns = (table: string) => new Set(db.query<{ name: string }, [string]>('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name));
  db.transaction(() => {
    for (const [table, names] of Object.entries(TEXT)) {
      const present = columns(table);
      const sets = names.filter(name => present.has(name)).map(name => `${name} = NULL`);
      if (table === 'work_orders') sets.unshift(`title = '${ERASED_TITLE}'`);
      if (sets.length) db.run(`UPDATE ${table} SET ${sets.join(', ')} WHERE ${table === 'work_orders' ? 'id' : 'work_order_id'} ${IN}`, [orders]);
    }
    for (const table of ['work_order_discussions', 'operator_notes', 'cloud_outbox']) {
      if (columns(table).size) db.run(`DELETE FROM ${table} WHERE work_order_id ${IN}`, [orders]);
    }
    if (threadId) {
      db.run('DELETE FROM work_order_threads WHERE thread_id = ?', [threadId]);
      db.run('UPDATE work_orders SET primary_thread_id = (SELECT thread_id FROM work_order_threads WHERE work_order_id = work_orders.id ORDER BY rowid LIMIT 1) WHERE primary_thread_id = ?', [threadId]);
    }
  })();
}
